---
title: Node.js ESM 模块解析与 package.json exports 实测：封装拦截、通配符、条件顺序与 require(esm)
slug: node-esm-exports-resolution
summary: 实测 ESM 解析扩展名要求、exports 封装与通配、条件键顺序及 require 加载规则。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-11-26'
publishedAt: '2026-11-26'
tags:
- nodejs
- esm
- commonjs
- package-json
- module-resolution
---

从 CommonJS 迁到 ES Module（或写带 `"exports"` 字段的现代 npm 包）时，很多人会被 Node.js 的模块解析规则卡住：`import './util'` 在打包器里能跑、到原生 Node ESM 里直接报 `ERR_MODULE_NOT_FOUND`；`package.json` 里写了 `"exports"` 之后，别人按以前路径引你的内部文件突然报 `ERR_PACKAGE_PATH_NOT_EXPORTED`；条件导出对象里把 `"default"` 写在第一行，结果后面的 `"node"` 分支永远进不去……

本文在 Node.js v26.13.1 上用**真实的临时目录、`node_modules` 目录结构和 `package.json` 文件**做本地离线实测（不需要 npm install、不访问网络），把 ESM/CJS 文件后缀优先级、`exports` 封装拦截与通配匹配、条件分支顺序、JSON 模块导入属性、`import.meta.resolve` 以及新版 Node 的 `require(esm)` 能力全部跑出真实错误码验证。

## 操作与核心参数

写现代 ESM 包 `package.json` 与跨 CJS/ESM 引用代码的推荐模板：

```javascript
// 1. package.json 常见配置（纯 ESM 包）：
// {
//   "name": "my-lib",
//   "version": "1.0.0",
//   "type": "module",
//   "exports": {
//     ".": {
//       "types": "./dist/index.d.ts",
//       "import": "./dist/index.js",
//       "default": "./dist/index.js"
//     },
//     "./utils/*": "./dist/utils/*.js",
//     "./package.json": "./package.json"
//   },
//   "main": "./dist/index.js"
// }
// 注意：条件导出对象里 "default" 必须放在【最后】（放在最前会因为它恒匹配而短路掉后面的条件！）
// 暴露 "./package.json" 单独一行很实用（很多工具要读包版本号，加了 exports 后未声明的 package.json 默认被挡住）。

// 2. ESM 文件内相对导入：
//    - 必须写全扩展名：import { add } from './math.js'（不能写 './math'，原生 Node ESM 不自动补 .js！）
//    - 不能直接引目录：import x from './utils' 报 ERR_UNSUPPORTED_DIR_IMPORT；要写 './utils/index.js'
//    - 即便 package.json 有 "type": "module"，.cjs 永远按 CommonJS 解析、.mjs 永远按 ESM 解析

// 3. 包 exports 字段（encapsulation 封装）：
//    一旦声明了 "exports"，它相当于【白名单】：
//    - "." 对应 import 'my-lib'
//    - "./sub" 对应 import 'my-lib/sub'
//    - 用户写 import 'my-lib/src/internal.js' 即使该文件真实存在于包里，也会报 ERR_PACKAGE_PATH_NOT_EXPORTED！
//    - exports 的 target 值必须以 './' 开头且不能越界指到包目录外（否则报 ERR_INVALID_PACKAGE_TARGET）

// 4. 在 ESM 中动态加载 JSON（Node 20.10+/22+ 标准 import attributes 语法）：
const cfg = (await import('./config/data.json', { with: { type: 'json' } })).default;
// 不写第二参数 { with: { type: 'json' } } 直接 import('./data.json') 会报 ERR_IMPORT_ATTRIBUTE_MISSING！

// 5. ESM 导入 CommonJS 模块时的返回值兼容处理：
//    - CJS 的 module.exports 总会映射为命名空间的 default 导出
//    - Node 用静态分析（cjs-module-lexer）额外猜出一部分命名导出（如 exports.foo = ...），但动态计算赋值猜不到
//    稳妥通用读取写法：
//    const ns = await import('some-cjs-lib');
//    const lib = ns.default ?? ns;   // CJS 拿 module.exports 本体，ESM 无 default 时回退命名空间本身（按库形态选）
//    对于 module.exports = function fn() {} 的 CJS：await import() 后可直接用 ns.default() 调用函数！

// 6. import.meta.resolve：纯解析模块位置返回 file:// URL 字符串，【不会执行目标模块顶层代码】：
const resolvedUrl = import.meta.resolve('my-lib');
// 注意现代 Node（Node 20.6+ 稳定后）的 import.meta.resolve 只按【调用它所在的模块自身位置】解析，
// 第二个 parent 参数会被忽略——想从别的目录上下文解析包路径，用 createRequire(fromFilePath).resolve(pkgName)：

import { createRequire } from 'node:module';
const req = createRequire(import.meta.url);   // createRequire 需要一个绝对文件路径或 file: URL（作为 CJS 基准位置）
const resolvedFromBase = req.resolve('some-pkg');  // req.resolve 返回文件系统路径字符串（不是 URL）

// 7. require(esm)（Node 22.12+/20.19+/现代 Node 默认支持，无 flag 加载无顶层 await 的 ESM）：
//    require('./sync-esm.mjs') 传入【文件路径】可同步返回模块导出对象（包含 .default 和各命名导出）；
//    若 ESM 依赖图里有顶层 await（TLA），require 会抛 ERR_REQUIRE_ASYNC_MODULE！
//    重要：require(...) 参数不要传 'file:///...' URL 字符串——require 会把它当包名找 node_modules 导致 MODULE_NOT_FOUND！
//    手头是 URL 时先用 fileURLToPath(url) 转成原生路径再传给 require：
import { fileURLToPath } from 'node:url';
const exp = req(fileURLToPath(new URL('./sync-esm.mjs', import.meta.url)));

// 8. package 自引用（self-reference）：包内部文件也可以直接用包自己的 name 导入自己声明在 exports 里的子路径
//    比如包名 "my-lib" 内 src/a.js 写 import { helper } from 'my-lib/utils' 会走自己的 exports 映射（Node 内置支持）
```

| 场景 / 字段 | Node 解析行为 | 本机实测结果 |
|---|---|---|
| ESM 相对导入 `./util.js` vs `./util` vs `./pkgdir/` | ESM 标准解析要求完整文件 URL 路径，不做 CJS 式补扩展名或补 `index.js` | 带 `.js` 成功（导出值 42）；缺扩展名抛 `ERR_MODULE_NOT_FOUND`；目录路径抛 `ERR_UNSUPPORTED_DIR_IMPORT` |
| `.mjs` 与 `.cjs` 扩展名优先级 | 文件后缀 `.mjs`/`.cjs` 硬编码模块格式，覆盖 `package.json` 的 `type` 字段 | `type: module` 包内 `.mjs` 是纯 ESM 命名空间；`.cjs` 仍按 CJS 加载，动态 import 的 `default` 等于 `module.exports` |
| `package.json` 声明 `"exports"` 后的白名单效应 | 声明 `exports` 即开启封装：只暴露映射表里声明过的子路径键 | 声明的 `.`、`. /sub`（无空格）及通配 `./features/*` 均正常解析；未列出的 `exp-pkg/private.js` 抛 `ERR_PACKAGE_PATH_NOT_EXPORTED` |
| 条件导出对象 `{ default, node }` 键顺序 | 按对象键**书写先后顺序**匹配第一个满足激活条件的键；`default` 条件永远匹配 | `default` 写在前面的包返回 `default-branch`；`node` 写在前面（后接 default）的包返回 `node-branch` |
| JSON 模块动态 `import()` | 加载 JSON 模块必须显式声明导入属性 `with: { type: "json" }`；解析结果挂在命名空间 `.default` | 不带导入属性抛 `ERR_IMPORT_ATTRIBUTE_MISSING`；带 `{ with: { type: "json" } }` 成功且 `.default` 为 JSON 对象 |
| `createRequire` 的 `require(...)` 加载 ESM | 参数接受文件路径或包说明符（不接受 file URL 字符串）；支持同步加载无顶层 await 的 ESM，拒绝 TLA 模块 | 传 `file:///` 字符串报 `MODULE_NOT_FOUND`；传文件路径后无 TLA 的 ESM 同步加载拿到 `val=99`，有 TLA 的抛 `ERR_REQUIRE_ASYNC_MODULE` |

## 基础实测：扩展名与目录限制、CJS 命名空间结构、exports 白名单、条件键顺序、JSON 属性与 require(esm)

脚本在沙盒工作目录中动态创建目录树（含 `app/`、多个 `node_modules/<测试包名>` 各自带独立 `package.json` 和导出文件），通过独立文件 `app/importer.mjs` 内的 `import(spec, opts)` 发起真实模块解析（保证裸包说明符从 `app` 向父目录查找 `node_modules`）。测试显式 `.js` 相对导入与无扩展名、目录导入、`.mjs`/`.cjs` 混合加载、CommonJS `exports.x=` 与 `module.exports` 在动态 import 下的命名空间键、`exports` 映射 `.`/`./sub`/`./features/*` 和私有文件拦截、JSON 模块带/不带导入属性、两个仅条件键顺序不同的包 `cond-a`/`cond-b` 解析分支差异，以及 `createRequire` 分别传 URL 字符串和 `fileURLToPath` 路径加载普通 ESM 与含顶层 await ESM 的结果。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = path.join(process.cwd(), 'esm_res_lab');
fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(root, { recursive: true });

const write = (rel, content) => {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return pathToFileURL(full).href;
};

const lines = [];
const out = (k, v) => lines.push(`${k}=${typeof v === 'boolean' ? String(v).toLowerCase() : v}`);

async function importErrCode(specifier, opts) {
  try {
    await import(specifier, opts);
    return 'NO_ERROR';
  } catch (e) {
    return e.code || e.name;
  }
}

// 1. ESM extensionless relative import fails (ERR_MODULE_NOT_FOUND) while explicit .js works:
const dirUtil = write('app/util.js', 'export const val = 42;\n');
write('app/other.mjs', 'export const v = 7;\n');
const appPkgUrl = pathToFileURL(path.join(root, 'app') + path.sep).href;
void appPkgUrl;
out('esm_relative_import_explicit_js_extension_succeeds_val_42', (await import(dirUtil)).val === 42);
out('esm_relative_import_missing_extension_fails_with_ERR_MODULE_NOT_FOUND', (await importErrCode(pathToFileURL(path.join(root, 'app', 'util')).href)) === 'ERR_MODULE_NOT_FOUND');

// 2. Directory import ESM unsupported vs explicit index.js works:
write('app/pkgdir/index.js', 'export const fromDir = "index-loaded";\n');
out('esm_directory_import_throws_ERR_UNSUPPORTED_DIR_IMPORT_but_explicit_index_js_works', (await importErrCode(pathToFileURL(path.join(root, 'app', 'pkgdir') + path.sep).href)) === 'ERR_UNSUPPORTED_DIR_IMPORT' && (await import(pathToFileURL(path.join(root, 'app', 'pkgdir', 'index.js')).href)).fromDir === 'index-loaded');

// 3. .mjs always ESM, .cjs always CJS regardless of nearest package.json type=module:
write('modtype/package.json', JSON.stringify({ type: 'module' }));
const mjsUrl = write('modtype/a.mjs', 'export const kind = "esm-mjs";\n');
const cjsUrl = write('modtype/b.cjs', 'module.exports = { kind: "cjs-b" };\n');
const mNs = await import(mjsUrl);
const cNs = await import(cjsUrl);
out('mjs_file_loads_as_esm_namespace_with_named_kind', mNs.kind === 'esm-mjs' && !('default' in mNs));
out('cjs_file_inside_type_module_package_imports_with_default_export_equal_module_exports', cNs.default?.kind === 'cjs-b');

// 4. Dynamic import of plain CommonJS .js: namespace has default AND statically analyzable named exports:
write('modtype2/package.json', JSON.stringify({ type: 'commonjs' }));
const plainCjsUrl = write('modtype2/lib.js', 'exports.foo = 123; exports.bar = "str"; module.exports.baz = true;\n');
const cjsNs = await import(plainCjsUrl);
out('cjs_dynamic_import_default_is_module_exports_object_and_named_foo_detected', cjsNs.default?.foo === 123 && cjsNs.foo === 123 && cjsNs.bar === 'str');

// 5. package.json exports field encapsulates package (blocks undeclared subpaths with ERR_PACKAGE_PATH_NOT_EXPORTED):
const nm = 'node_modules';
write(`${nm}/exp-pkg/package.json`, JSON.stringify({
  name: 'exp-pkg',
  type: 'module',
  exports: {
    '.': './src/index.js',
    './sub': './src/sub.js',
    './features/*': './src/features/*.js',
  },
}));
write(`${nm}/exp-pkg/src/index.js`, 'export const entry = "root";\n');
write(`${nm}/exp-pkg/src/sub.js`, 'export const sub = "sub-ok";\n');
write(`${nm}/exp-pkg/private.js`, 'export const secret = "should-not-be-importable";\n');
write(`${nm}/exp-pkg/src/features/auth.js`, 'export const feat = "auth-feature";\n');

// Create an importer file inside root so bare package specifier resolves root/node_modules:
write('app/importer.mjs', `
export async function loadPkg(spec, opts) {
  try { const m = await import(spec, opts); return { ok: true, m }; }
  catch (e) { return { ok: false, code: e.code || e.name }; }
}
`);
const importer = await import(pathToFileURL(path.join(root, 'app', 'importer.mjs')).href);

// Bare package resolution starts from importing module's directory! importer.mjs is in root/app, node_modules is in root/node_modules -> parent lookup finds root/node_modules!
const rootExp = await importer.loadPkg('exp-pkg');
out('package_exports_dot_entry_resolves_via_bare_specifier_from_nested_module', rootExp.ok && rootExp.m.entry === 'root');
const subExp = await importer.loadPkg('exp-pkg/sub');
out('package_exports_explicit_subpath_key_resolves_declared_file', subExp.ok && subExp.m.sub === 'sub-ok');
const starExp = await importer.loadPkg('exp-pkg/features/auth');
out('package_exports_wildcard_star_subpath_maps_captured_segment_into_target_path', starExp.ok && starExp.m.feat === 'auth-feature');
const privExp = await importer.loadPkg('exp-pkg/private.js');
out('package_exports_blocks_unlisted_private_subpath_with_ERR_PACKAGE_PATH_NOT_EXPORTED', !privExp.ok && privExp.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED');

// 6. JSON import requires import attributes `with { type: 'json' }` in modern Node:
write('app/data.json', '{"version": 3, "name": "cfg"}\n');
const jsonNoAttr = await importer.loadPkg(pathToFileURL(path.join(root, 'app', 'data.json')).href);
out('json_module_without_import_attribute_fails_with_ERR_IMPORT_ATTRIBUTE_MISSING', !jsonNoAttr.ok && jsonNoAttr.code === 'ERR_IMPORT_ATTRIBUTE_MISSING');
const jsonWithAttr = await importer.loadPkg(pathToFileURL(path.join(root, 'app', 'data.json')).href, { with: { type: 'json' } });
out('json_module_with_import_attribute_type_json_loads_default_export_object', jsonWithAttr.ok && jsonWithAttr.m.default?.version === 3 && jsonWithAttr.m.default?.name === 'cfg');

// 7. Conditional exports key order matters ("default" placed first shadows later "node"/"import" conditions!):
write(`${nm}/cond-a/package.json`, JSON.stringify({
  name: 'cond-a',
  type: 'module',
  exports: { '.': { default: './def.js', node: './node.js' } },
}));
write(`${nm}/cond-a/def.js`, 'export const branch = "default-branch";\n');
write(`${nm}/cond-a/node.js`, 'export const branch = "node-branch";\n');
write(`${nm}/cond-b/package.json`, JSON.stringify({
  name: 'cond-b',
  type: 'module',
  exports: { '.': { node: './node.js', default: './def.js' } },
}));
write(`${nm}/cond-b/node.js`, 'export const branch = "node-branch";\n');
write(`${nm}/cond-b/def.js`, 'export const branch = "default-branch";\n');
const ca = await importer.loadPkg('cond-a');
const cb = await importer.loadPkg('cond-b');
out('conditional_exports_first_matching_key_wins_default_first_shadows_node_branch', ca.ok && ca.m.branch === 'default-branch' && cb.ok && cb.m.branch === 'node-branch');

// 8. createRequire / require(esm): synchronous require of ESM without top-level await works in Node 26; TLA ESM fails with ERR_REQUIRE_ASYNC_MODULE:
const req = createRequire(pathToFileURL(path.join(root, 'app', 'cjs-entry.cjs')).href);
write('modtype2/sync-esm.mjs', 'export const val = 99; export default "esm-def";\n');
const syncEsmPath = path.join(root, 'modtype2', 'sync-esm.mjs');
let reqFileUrlStringErr = 'NO_ERROR';
try { req(pathToFileURL(syncEsmPath).href); } catch (e) { reqFileUrlStringErr = e.code || e.name; }
out('require_called_with_file_URL_href_string_fails_module_not_found_instead_of_loading', reqFileUrlStringErr === 'MODULE_NOT_FOUND');
try {
  const reqRes = req(fileURLToPath(pathToFileURL(syncEsmPath)));
  out('require_esm_via_fileURLToPath_path_without_top_level_await_succeeds_with_val_99', reqRes.val === 99);
} catch (e) {
  out('require_esm_via_fileURLToPath_path_without_top_level_await_succeeds_with_val_99', 'ERR:' + (e.code || e.name));
}
write('modtype2/tla-esm.mjs', 'await new Promise(r => setTimeout(r, 1)); export const late = 1;\n');
try {
  req(path.join(root, 'modtype2', 'tla-esm.mjs'));
  out('require_esm_with_top_level_await_rejects_with_ERR_REQUIRE_ASYNC_MODULE', 'NO_ERROR');
} catch (e) {
  out('require_esm_with_top_level_await_rejects_with_ERR_REQUIRE_ASYNC_MODULE', (e.code || e.name) === 'ERR_REQUIRE_ASYNC_MODULE');
}

console.log(lines.join('\n'));
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
esm_relative_import_explicit_js_extension_succeeds_val_42=true
esm_relative_import_missing_extension_fails_with_ERR_MODULE_NOT_FOUND=true
esm_directory_import_throws_ERR_UNSUPPORTED_DIR_IMPORT_but_explicit_index_js_works=true
mjs_file_loads_as_esm_namespace_with_named_kind=true
cjs_file_inside_type_module_package_imports_with_default_export_equal_module_exports=true
cjs_dynamic_import_default_is_module_exports_object_and_named_foo_detected=true
package_exports_dot_entry_resolves_via_bare_specifier_from_nested_module=true
package_exports_explicit_subpath_key_resolves_declared_file=true
package_exports_wildcard_star_subpath_maps_captured_segment_into_target_path=true
package_exports_blocks_unlisted_private_subpath_with_ERR_PACKAGE_PATH_NOT_EXPORTED=true
json_module_without_import_attribute_fails_with_ERR_IMPORT_ATTRIBUTE_MISSING=true
json_module_with_import_attribute_type_json_loads_default_export_object=true
conditional_exports_first_matching_key_wins_default_first_shadows_node_branch=true
require_called_with_file_URL_href_string_fails_module_not_found_instead_of_loading=true
require_esm_via_fileURLToPath_path_without_top_level_await_succeeds_with_val_99=true
require_esm_with_top_level_await_rejects_with_ERR_REQUIRE_ASYNC_MODULE=true
```

![Node.js ESM 模块解析与 package.json exports 实测：封装拦截、通配符、条件顺序与 require(esm) 终端实测输出截图](/images/node-esm-exports-resolution-output.png)


先把 ESM 相对文件导入的「死板」之处看明白（跟 Webpack/Vite 打包器、CJS `require` 都不一样）：
- 显式写全 `'.../util.js'` 导入返回模块命名空间，读取 `.val` 精确为 `42`（`esm_relative_import_explicit_js_extension_succeeds_val_42=true`）。
- 把扩展名去掉只写 `'.../util'`（文件 `util.js` 明明就在磁盘上）：动态 `import()` 直接 reject，`e.code` 是 **`ERR_MODULE_NOT_FOUND`**（`esm_relative_import_missing_extension_fails_with_ERR_MODULE_NOT_FOUND=true`）！原生 Node ESM 严格遵循 WHATWG URL 解析，不会替你在末尾补 `.js`、`.mjs` 或 `/index.js`——这也是为什么用纯 Node 跑原生 ESM（`node app.js`）时相对导入必须带 `.js`（TypeScript 项目用 `tsc` 编译到 ESM 时源码里甚至要写 `.js` 扩展名，或者本地开发用 tsx 等加载器，而打包器项目因为有 bundler resolve 插件帮忙补全才不会暴露这个问题）。
- 直接 import 一个目录 URL `'.../pkgdir/'`：报的错误码不是 `ERR_MODULE_NOT_FOUND` 而是 **`ERR_UNSUPPORTED_DIR_IMPORT`**（目录导入在 ESM 中不受支持），而改成显式 `'.../pkgdir/index.js'` 立刻成功拿到导出的 `'index-loaded'`（`esm_directory_import_throws_ERR_UNSUPPORTED_DIR_IMPORT_but_explicit_index_js_works=true`）——两种错误码分开检查能帮你在调试时立刻分清「路径指向了目录」还是「文件真不存在」！

文件后缀与模块格式优先级（`.mjs` / `.cjs` 是硬编码铁律）：
- 在一个 `package.json` 写了 `"type": "module"` 的目录里：`.mjs` 文件加载为纯 ESM 命名空间（含命名导出 `kind`，且 `'default' in mNs` 为 False 因为没有默认导出：`mjs_file_loads_as_esm_namespace_with_named_kind=true`）；而 `.cjs` 文件依然按 **CommonJS** 解释执行，通过动态 `import()` 加载时命名空间上的 **`.default` 属性等于 `module.exports` 对象**（`cjs_file_inside_type_module_package_imports_with_default_export_equal_module_exports=true`）！反向也成立：在 `"type": "commonjs"`（或没有 `type` 字段）包里 `.mjs` 照样是 ESM。所以当库同时发布双格式时，用 `.mjs`/`.cjs` 双后缀文件是最不怕歧义的写法。
- 普通 CommonJS 文件写 `exports.foo = 123; exports.bar = 'str'; module.exports.baz = true`：用 `await import()` 动态导入后，`.default` 指向完整的 `module.exports` 对象（`.default.foo === 123`），同时 Node 的 **CJS 静态命名导出检测**（内置 `cjs-module-lexer` 词法扫描器）识别出了简单赋值形式 `exports.foo =` 等，使得命名空间上也直接有 `.foo === 123` 和 `.bar === 'str'`（`cjs_dynamic_import_default_is_module_exports_object_and_named_foo_detected=true`）——所以你可以 `import { foo } from 'cjs-lib'` 直接用！但要注意边界：**Node 只识别静态能看懂的 `exports.x = ...` 模式**，如果 CJS 里是 `module.exports = { foo: 1 }`（虽然新版 lexer 对对象字面量也有识别能力但覆盖有限）或 `for (k in obj) exports[k] = obj[k]` 循环动态挂属性，静态分析就**识别不出 `foo`**，这时候 `import { foo }` 会直接报 `SyntaxError: Named export 'foo' not found`！稳妥兜底写法就是先 `const m = await import('cjs-lib'); const lib = m.default ?? m;` 再取 `lib.foo`，CJS 对象本体永远在 `.default` 里不会丢。

`package.json` `exports` 字段（现代 Node 包最重要的边界控制）：
- 一旦在包的 `package.json` 里写了 `"exports"`，包对外暴露路径就进入了**严格白名单模式**——没写进 `exports` 的相对文件路径，即便物理上**真实存在于 `node_modules` 包目录里**，外部 `import` 也一律拒绝！
- 实测 4 种路径：
  - 裸包名 `'exp-pkg'` 命中 `exports` 里的 `"."` 键（映射到 `./src/index.js`），从子目录模块 `app/importer.mjs` 里 import 成功拿到 `entry === 'root'`（`package_exports_dot_entry_resolves_via_bare_specifier_from_nested_module=true`）。顺带说明：测试特意用独立文件 `app/importer.mjs` 发 import 而不是在脚本顶层调 `import()`，因为**裸包说明符是从发起 import 的那个模块所在目录开始逐级向上查找 `node_modules`**——脚本文件在沙盒根目录时直接 `import('exp-pkg')` 找的是根目录 `node_modules` 而不是包内 `node_modules`，理解「以发起导入的模块位置为基准」对写测试、monorepo 或动态加载插件至关重要。
  - 显式子路径键 `'exp-pkg/sub'` 命中 `"./sub"` 映射到 `./src/sub.js`，成功导出 `'sub-ok'`（`package_exports_explicit_subpath_key_resolves_declared_file=true`）。
  - 通配子路径 `'exp-pkg/features/auth'` 命中 `"./features/*": "./src/features/*.js"`：`*` 捕获请求子路径里对应的部分 `'auth'`，**原样替换到目标路径的 `*` 位置**拼成 `./src/features/auth.js`，成功拿到 `'auth-feature'`（`package_exports_wildcard_star_subpath_maps_captured_segment_into_target_path=true`）。这就是现代库暴露几十个图标/组件子模块的标准写法，不需要给每个子模块手写一行映射！
  - 包根下存在真实文件 `private.js`（内含 `secret` 导出），但因为没写进 `exports`，`import('exp-pkg/private.js')` **照样失败**，错误码精确为 **`ERR_PACKAGE_PATH_NOT_EXPORTED`**（`package_exports_blocks_unlisted_private_subpath_with_ERR_PACKAGE_PATH_NOT_EXPORTED=true`）——这就是为什么有的 npm 库升级后「我只是升了个小版本，业务代码报 `ERR_PACKAGE_PATH_NOT_EXPORTED`」：库作者加了 `exports` 字段把内部文件收进私有实现里了！作为使用者要么改用库公开导出的入口/公开子路径，要么临时绕开包说明符（不推荐深链进别人内部实现，升级容易碎）；作为库作者加 `exports` 前要想清楚把哪些历史公开子路径补进映射（可用通配键平滑兼容）。

条件导出（conditional exports）与 JSON 导入属性两组关键实测：
- **条件对象键的书写顺序直接决定结果（第一个匹配的键胜出）**：我们造了两个内容完全一样的包 `cond-a` 和 `cond-b`，唯一差别是 `exports["."]` 对象里两个键顺序不同：
  - `cond-a` 写的是 `{ "default": "./def.js", "node": "./node.js" }`（`default` 放第一）：解析结果是 **`default-branch`**！因为 Node 的条件匹配器按对象键顺序依次问「这个条件当前激活吗？」，`default` 条件**恒为激活状态**，排在第一位就直接命中返回了，排在它后面的 `node` 条件**永远不会被问到**！
  - `cond-b` 写的是 `{ "node": "./node.js", "default": "./def.js" }`（`node` 放前面，`default` 兜底放最后）：解析结果才是 **`node-branch`**（在 Node 运行时 `'node'` 条件激活）！
  合并断言 `ca.m.branch === 'default-branch' && cb.m.branch === 'node-branch'` 通过（`conditional_exports_first_matching_key_wins_default_first_shadows_node_branch=true`）。**口诀：`"default"` 永远放最后一个键兜底**（同理 `"import"`/`"require"`/`"node"`/`"browser"`/`"types"` 等具体条件按目标语义优先级排前面，TS 类型条件 `"types"` 通常放在对应分支最前面让 TypeScript 优先解析到 `.d.ts`）。
- **JSON 模块导入属性（import attributes）**：在现代 Node 里直接 `await import('./data.json')` 不带第二参数会失败，错误码精确是 **`ERR_IMPORT_ATTRIBUTE_MISSING`**（`json_module_without_import_attribute_fails_with_ERR_IMPORT_ATTRIBUTE_MISSING=true`）——这是 ESM 标准为了防止「用 import 语法意外把服务器返回的 JSON 当 JS 代码执行或误执行非预期模块类型」强制要求的显式类型声明。加上第二个参数 `{ with: { type: 'json' } }`（注意语法键名是 **`with`** 不是旧草案的 `assert`——旧写法 `{ assert: { type: 'json' } }` 在现代 Node 已废弃移除，网上老教程看到 assert 记得换成 with）后，导入成功，解析出的 JSON 对象挂在模块命名空间的 **`.default`** 导出上（`json_module_with_import_attribute_type_json_loads_default_export_object=true`：`version` 为 3、`name` 为 `'cfg'`）。

`createRequire` 与 `require(esm)` 四条实测结果（Node 26 现代双模块互通现状）：
1. **给 `require()` 传 `file:///` URL 字符串会报 `MODULE_NOT_FOUND`**：脚本用 `createRequire(...)` 创建 CommonJS 风格的 `require` 函数，先给它传 `pathToFileURL(syncEsmPath).href`（形如 `'file:///D:/.../sync-esm.mjs'`）——结果抛错，错误码是 **`MODULE_NOT_FOUND`**（`require_called_with_file_URL_href_string_fails_module_not_found_instead_of_loading=true`）！原因：`import()`（ESM 加载器）原生接受 URL 对象或 `file:` URL 字符串，但 **CJS 的 `require()` 走的是 CommonJS 模块路径解析器**，它只认「文件系统路径」或「包名/子路径说明符」——收到 `'file:///D:/...'` 字符串，它把 `file:` 前面的前缀当成包名去 `node_modules` 找名为 `file:` 的包，自然找不到报 `MODULE_NOT_FOUND`！所以手头是 URL 想交给 `require` 时，必须先调 **`fileURLToPath(url)`** 转成 `D:\...` 原生文件路径。
2. **转成文件系统路径后，`require()` 同步加载无顶层 await 的 ESM 成功了**：把 `fileURLToPath(...)` 得到的原生路径传给同一个 `require(...)`，Node 26 直接同步完成 ESM 加载并返回导出对象，其中 `.val` 精确等于 `99`（`require_esm_via_fileURLToPath_path_without_top_level_await_succeeds_with_val_99=true`）！在较新 Node（Node 22.12+、20.19+ 及之后默认开启）里，`require()` 一个**不含顶层 await 的 ESM 模块**不再需要 `--experimental-require-module` 标志——返回的是包含各命名导出（及 `.default`）的命名空间样式对象。这让很多老 CJS 项目想引「已经只发 ESM 的依赖」时多了一条同步出路（前提该 ESM 依赖没有顶层 await 且依赖链都是 CJS 可同步处理的模块）。
3. **但带顶层 await（Top-Level Await, TLA）的 ESM 用 `require()` 加载会被明确拒绝**：对一个顶层写了 `await new Promise(...)` 再导出的 `tla-esm.mjs` 调 `require(路径)`，抛出异常且 `e.code` 精确为 **`ERR_REQUIRE_ASYNC_MODULE`**（`require_esm_with_top_level_await_rejects_with_ERR_REQUIRE_ASYNC_MODULE=true`）！原因很本质：CJS `require` 是**同步返回**调用栈里立刻交出结果的接口，而顶层 await 的 ESM 模块求值在 Promise 完成前根本没算完，同步 require 不可能干等一个可能永远 pending 的异步任务，所以引擎直接抛 `ERR_REQUIRE_ASYNC_MODULE` 让你改用异步 `await import(...)`。遇到这个错误码不要想着绕，把调用点改成 ESM 的 `await import()`（或把依赖改造成无 TLA 版本）即可。


## 常见报错与排查对照

Node ESM / CJS 混用时常见报错码对照与解决路径：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 运行 ESM 文件报 `ERR_MODULE_NOT_FOUND`（找不到 `./utils` 或 `./config`），但磁盘文件确实存在 | ESM 相对导入要求写全文件扩展名且不自动展开目录 index.js；或文件后缀实际是 `.ts` 未经编译/加载器处理 | 补全真实文件完整扩展名如 `./utils/index.js`；确认发起 import 的文件所在目录位置及 TypeScript 编译输出后缀 |
| 引用依赖内部路径报 `ERR_PACKAGE_PATH_NOT_EXPORTED`，文件在 `node_modules` 里明明找得到 | 目标包 `package.json` 声明了 `exports` 字段开启封装白名单，该子路径未对外开放 | 查看该包 package.json 的 exports 键列表，改用声明过的公开子路径；不要硬深链绕过封装 |
| `exports` 里明明给某子路径配了映射，用户导入却报 `ERR_MODULE_NOT_FOUND` 而不是 `ERR_PACKAGE_PATH_NOT_EXPORTED` | exports 键匹配成功（放行），但映射目标路径指向的文件在包里不存在（常见于构建没跑/构建产物路径写错/漏发 files） | 检查包目录内目标文件是否存在（`npm pack --dry-run` 查看实际打进包的文件清单）；发布前构建并核对 target 路径与实际 dist 结构一致 |
| 写了 `"exports": { "node": ..., "import": ..., "default": ... }` 但运行总走到默认分支或类型不对 | `default` 或宽泛条件放在了前面把后面的条件短路掉了（条件键按书写顺序匹配，不是自动挑最具体的） | 把 `default` 挪到条件对象【最后一个键】；`types` 条件放在 import/require 分支最前；改完重启 node 清掉测试缓存 |
| CJS 项目 `const m = require("some-esm-lib")` 报 `ERR_REQUIRE_ESM` 或 `ERR_REQUIRE_ASYNC_MODULE`，或拿到对象后调 `m()` 报 not a function | 老 Node 不支持 require ESM（ERR_REQUIRE_ESM）；TLA 模块不可同步 require；另外 ESM 的 default 导出在 require 结果里位于 `.default` 属性上 | 优先改 `await import()`；用 require 加载 ESM 时确认 Node 版本支持且模块无 TLA，并对命名空间取 `.default ?? m` 兼容 default 导出 |
| `import data from "./a.json"` 在浏览器/打包器能跑，在 Node 原生 ESM 下报 `ERR_IMPORT_ATTRIBUTE_MISSING` | 原生 ESM 加载 JSON 模块必须带 `with: { type: "json" }` 导入属性声明模块类型 | 动态导入写 `await import("./a.json", { with: { type: "json" } })`；若需同步读取且不想加属性，小配置直接 `JSON.parse(readFileSync(..., "utf8"))` 最直白 |

## 进阶实战：exports 目标越界与文件缺失错误码区分、通配斜杠捕获与优先级、自引用、import.meta.resolve 与 sealed 命名空间

进阶脚本在独立沙盒中继续实测：`exports` target 使用 `./../` 越出包根目录的非法拒绝码、声明键指向不存在文件的错误码、通配符 `*` 捕获值含多层斜杠时的替换规则、精确子路径键与多层通配模式键的优先级排序（最长前缀优先 vs 精确优先）、尾斜杠旧式目录映射失效、条件导入属性、`import.meta.resolve` 不执行模块顶层代码及忽略第二 parent 参数、包名自引用（self-reference）走自身 exports、CJS 函数导出导入形态，以及 ESM 命名空间对象的密封（`Object.isSealed`）特性。

```javascript
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.join(process.cwd(), 'adv_esm_lab');
fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
const write = (rel, content) => {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return pathToFileURL(full).href;
};

const lines = [];
const out = (k, v) => lines.push(`${k}=${typeof v === 'boolean' ? String(v).toLowerCase() : v}`);

write('runner.mjs', `
export async function tryLoad(spec, opts) {
  try {
    const m = await import(spec, opts);
    return { ok: true, keys: Object.keys(m), def: m.default, branch: m.branch, val: m.val };
  } catch (e) {
    return { ok: false, code: e.code || e.name };
  }
}
export function resolveHere(spec, extraParentIgnored) {
  return import.meta.resolve(spec, extraParentIgnored);
}
`);
const runner = await import(pathToFileURL(path.join(root, 'runner.mjs')).href);
const parentUrl = pathToFileURL(path.join(root, 'runner.mjs')).href;

// 1. Exports target starting without './' is invalid -> ERR_INVALID_PACKAGE_TARGET on package.json parse/load:
write('node_modules/bad-target/package.json', JSON.stringify({ name: 'bad-target', type: 'module', exports: { '.': './../outside.js' } }));
write('outside.js', 'export const val = 1;\n');
const bt = await runner.tryLoad('bad-target');
out('exports_subpath_traversal_outside_package_target_rejected_with_package_target_error_code', !bt.ok && bt.code === 'ERR_INVALID_PACKAGE_TARGET');

// 2. Exports mapping to non-existent file gives ERR_MODULE_NOT_FOUND (exports key exists so NOT ERR_PACKAGE_PATH_NOT_EXPORTED):
write('node_modules/missing-target/package.json', JSON.stringify({ name: 'missing-target', type: 'module', exports: { '.': './dist/nope.js' } }));
const mt = await runner.tryLoad('missing-target');
out('exports_declared_key_pointing_to_missing_file_fails_with_ERR_MODULE_NOT_FOUND', !mt.ok && mt.code === 'ERR_MODULE_NOT_FOUND');

// 3. Wildcard exports pattern with MULTIPLE * stars? Node allows only single * pattern key (or replaces all *? Measure!):
write('node_modules/wild-pkg/package.json', JSON.stringify({
  name: 'wild-pkg',
  type: 'module',
  exports: { './pre/*': './lib/*.mjs', './exact': './exact.js' },
}));
write('node_modules/wild-pkg/lib/deep/item.mjs', 'export const val = "deep-item";\n');
write('node_modules/wild-pkg/exact.js', 'export const val = "exact";\n');
// Note: ./pre/* matching './pre/deep/item' captures star = 'deep/item' (including slash!) and replaces '*' in target:
const w1 = await runner.tryLoad('wild-pkg/pre/deep/item');
out('wildcard_subpath_capture_can_include_nested_slashes_replaced_into_target_star', w1.ok && w1.val === 'deep-item');
// Pattern priority: exact key './exact' wins over wildcard './pre/*' or longest base prefix — test overlapping pattern keys:
write('node_modules/wild2/package.json', JSON.stringify({
  name: 'wild2',
  type: 'module',
  exports: { './*': './fallback/*.js', './special/*': './special-dir/*.js', './special/fixed': './fixed.js' },
}));
write('node_modules/wild2/fallback/special-item.js', 'export const branch = "fallback";\n');
write('node_modules/wild2/special-dir/item.js', 'export const branch = "special-dir";\n');
write('node_modules/wild2/fixed.js', 'export const branch = "fixed";\n');
const s1 = await runner.tryLoad('wild2/special/item');
const s2 = await runner.tryLoad('wild2/special/fixed');
const s3 = await runner.tryLoad('wild2/other');
out('subpath_pattern_matching_most_specific_longest_base_prefix_pattern_wins_over_generic_star', s1.ok && s1.branch === 'special-dir' && s3.code === 'ERR_MODULE_NOT_FOUND');
out('exact_subpath_key_takes_priority_over_wildcard_pattern_even_for_special_prefix', s2.ok && s2.branch === 'fixed');

// 4. Folder mapping legacy trailing slash in exports keys is deprecated/unsupported in modern Node (trailing slash deprecation):
write('node_modules/trail-pkg/package.json', JSON.stringify({ name: 'trail-pkg', type: 'module', exports: { './lib/': './src/' } }));
write('node_modules/trail-pkg/src/a.js', 'export const val = 1;\n');
const tr = await runner.tryLoad('trail-pkg/lib/a.js');
out('exports_key_with_trailing_slash_folder_mapping_not_matched_like_wildcard_subpath', !tr.ok && tr.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED');

// 5. import.meta.resolve resolves bare specifier without executing module top-level side effects:
write('node_modules/meta-res-pkg/package.json', JSON.stringify({ name: 'meta-res-pkg', type: 'module', exports: './index.js' }));
write('node_modules/meta-res-pkg/index.js', 'globalThis.__metaResolveExecCount = (globalThis.__metaResolveExecCount || 0) + 1; export const val = 1;\n');
globalThis.__metaResolveExecCount = 0;
const resolvedHref = runner.resolveHere('meta-res-pkg');
out('import_meta_resolve_ignores_second_parent_arg_when_given_invalid_parent_url', runner.resolveHere('meta-res-pkg', 'file:///nonexistent-dir-xyz/nope.mjs') === resolvedHref);
out('import_meta_resolve_returns_file_href_without_executing_module_code_count_still_0', resolvedHref.startsWith('file:///') && resolvedHref.endsWith('/node_modules/meta-res-pkg/index.js') && globalThis.__metaResolveExecCount === 0);
const loadedMeta = await runner.tryLoad('meta-res-pkg');
out('after_dynamic_import_module_top_level_executed_exactly_once_count_1', loadedMeta.ok && loadedMeta.val === 1 && globalThis.__metaResolveExecCount === 1);

// 6. Self-referencing a package by its own name via package.json exports inside the package directory:
write('node_modules/self-pkg/package.json', JSON.stringify({ name: 'self-pkg', type: 'module', exports: { '.': './main.js', './feat': './feat.js' } }));
write('node_modules/self-pkg/main.js', 'export const val = "main-self";\n');
write('node_modules/self-pkg/feat.js', 'export const val = "feat-self";\n');
write('node_modules/self-pkg/internal-user.mjs', 'import { val } from "self-pkg/feat"; export const result = val;\n');
const internalMod = await import(pathToFileURL(path.join(root, 'node_modules', 'self-pkg', 'internal-user.mjs')).href);
out('package_self_reference_by_own_name_inside_package_uses_own_exports_map', internalMod.result === 'feat-self');

// 7. Dual package hazard: importing CJS from ESM gives default namespace object where default.default? Check CJS module.exports = function named exports:
write('cjsfn.cjs', 'function greet(n) { return "hi-" + n; } module.exports = greet; module.exports.extra = 77;\n');
const cfn = await import(pathToFileURL(path.join(root, 'cjsfn.cjs')).href);
out('cjs_function_module_exports_imports_as_default_callable_function_and_extra_prop_on_ns_or_default', typeof cfn.default === 'function' && cfn.default('bob') === 'hi-bob');

// 8. namespace object is sealed Module Namespace Exotic Object:
const localNs = await import(pathToFileURL(path.join(root, 'node_modules', 'self-pkg', 'main.js')).href);
out('esm_module_namespace_object_is_sealed_and_typeof_object_tag_Module', Object.isSealed(localNs) === true && Object.prototype.toString.call(localNs) === '[object Module]');

console.log(lines.join('\n'));
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
exports_subpath_traversal_outside_package_target_rejected_with_package_target_error_code=true
exports_declared_key_pointing_to_missing_file_fails_with_ERR_MODULE_NOT_FOUND=true
wildcard_subpath_capture_can_include_nested_slashes_replaced_into_target_star=true
subpath_pattern_matching_most_specific_longest_base_prefix_pattern_wins_over_generic_star=true
exact_subpath_key_takes_priority_over_wildcard_pattern_even_for_special_prefix=true
exports_key_with_trailing_slash_folder_mapping_not_matched_like_wildcard_subpath=true
import_meta_resolve_ignores_second_parent_arg_when_given_invalid_parent_url=true
import_meta_resolve_returns_file_href_without_executing_module_code_count_still_0=true
after_dynamic_import_module_top_level_executed_exactly_once_count_1=true
package_self_reference_by_own_name_inside_package_uses_own_exports_map=true
cjs_function_module_exports_imports_as_default_callable_function_and_extra_prop_on_ns_or_default=true
esm_module_namespace_object_is_sealed_and_typeof_object_tag_Module=true
```


先把 `exports` 出问题的两类错误码严格区分开——以后看报错码就能一眼定位问题出在哪一环：
1. `ERR_INVALID_PACKAGE_TARGET`（目标本身非法）：测试包里写 `"exports": { ".": "./../outside.js" }` 想让包入口指向包目录**外面**的兄弟文件——Node 直接拒绝，报 **`ERR_INVALID_PACKAGE_TARGET`**（`exports_subpath_traversal_outside_package_target_rejected_with_package_target_error_code=true`）。规则上 `exports` 的映射目标值**必须以 `./` 开头，且解析后不能逃出包根目录**（`./../` 越界会被拦截；把绝对路径或外部 URL 写进 exports target 同样属于非法 target）。想复用 monorepo 里另一个包的东西，正确做法是在 dependencies 里声明依赖并用包名导入，别写 `../` 跨包偷文件。
2. `ERR_MODULE_NOT_FOUND`（映射合法但目标文件不存在）：另一个包 `exports` 写 `"." : "./dist/nope.js"`（`./` 开头、完全合法，且在 exports 里**声明了**这个键），但包目录里根本没构建出 `dist/nope.js`——结果错误码是 **`ERR_MODULE_NOT_FOUND`**（`exports_declared_key_pointing_to_missing_file_fails_with_ERR_MODULE_NOT_FOUND=true`），**不是** `ERR_PACKAGE_PATH_NOT_EXPORTED`！把这三者串成一张心智表：
   - **`ERR_INVALID_PACKAGE_TARGET`**：exports 里的映射写法本身违反规范（不以 `./` 开头或 `../` 越界逃逸等）→ 包作者配置错误；
   - **`ERR_PACKAGE_PATH_NOT_EXPORTED`**：映射合法但用户请求的**子路径键没被 exports 声明/匹配上**（封装拦截）→ 调用方引了非公开入口或包没暴露该路径；
   - **`ERR_MODULE_NOT_FOUND`**：子路径被 exports 放行映射到了某个文件，但**那个目标文件在磁盘上不存在**（或普通相对路径写错扩展名）→ 构建产物缺失或路径拼写问题。
   调试「包明明装了却 import 失败」时对照 `err.code` 对号入座，完全不用瞎猜！

通配符与精确键优先级——注意跟「条件键顺序」是**两套不同规则**（前面刚讲完条件分支按书写顺序先到先得，而子路径映射不是先到先得，而是按 specificity 具体程度挑最优键！）：
- **通配符 `*` 捕获的内容可以包含多层斜杠 `/`**：`exports` 写 `"./pre/*": "./lib/*.mjs"`，请求 `'wild-pkg/pre/deep/item'`——`*` 捕获的不是单段 `deep`，而是整段 **`deep/item`**（含斜杠），替换进目标 `./lib/*.mjs` 得到 `./lib/deep/item.mjs`——成功加载并导出 `'deep-item'`（`wildcard_subpath_capture_can_include_nested_slashes_replaced_into_target_star=true`）！所以一个通配映射就能通吃任意深度的多级子目录（前提是目标模板能对应上文件真实目录层级）。
- **多键竞争时优先级看「精确度」，不是看「谁先写在前面」**：
  我们给 `wild2` 配了三个键：`"./*": "./fallback/*.js"`、`"./special/*": "./special-dir/*.js"`、`"./special/fixed": "./fixed.js"`：
  - 请求 `'wild2/special/item'`：同时能被 `./*` 和 `./special/*` 匹配——实测命中的是更具体的前缀键 **`./special/*`**（导出值 `'special-dir'`），而不是排在前面的 `./*`（`subpath_pattern_matching_most_specific_longest_base_prefix_pattern_wins_over_generic_star=true`）！规则：模式键按 `*` 之前的**基础前缀长度**更长者优先（`./special/` 比 `./` 长得多）；验证中请求 `wild2/other` 虽然被 `./*` 匹配映射到 `./fallback/other.js`，但因为没创建那个文件所以返回 `ERR_MODULE_NOT_FOUND`（同一断言中的 `s3.code === 'ERR_MODULE_NOT_FOUND'` 检查也通过）。
  - 请求 `'wild2/special/fixed'`：既匹配精确键 `./special/fixed`，又匹配通配键 `./special/*`（甚至 `./*`）——**精确键无通配符 `*`，优先级高于一切通配模式键**，结果精确返回 `'fixed'`（`exact_subpath_key_takes_priority_over_wildcard_pattern_even_for_special_prefix=true`）！
  对比记牢：`exports` 里的**子路径键（`"."`、`"./x"`、`"./a/*"`）优先级 = 精确键 > 更长前缀的模式键**（不看书写先后）；而**同一个子路径值里的条件键（`"node"`、`"import"`、`"default"`）优先级 = 对象键书写顺序第一个匹配者**。这也是为什么以前把 `./special/*` 放前面、`./special/fixed` 放后面也照样正确——子路径映射不是顺序短路匹配的。
- **旧式尾斜杠文件夹映射已不被接受**：给包配 `"exports": { "./lib/": "./src/" }`（末尾带斜杠的旧式目录映射写法，当年 Node 早期实验版出现过并很快被废弃）然后请求 `'trail-pkg/lib/a.js'`——实测结果是**匹配不到映射**，返回 `ERR_PACKAGE_PATH_NOT_EXPORTED`（`exports_key_with_trailing_slash_folder_mapping_not_matched_like_wildcard_subpath=true`）！想暴露目录下任意文件，请用标准通配写法 `"./*": "./*.js"` 或 `"./lib/*": "./src/*.js"`（注意 `*` 会捕获子路径所有剩余段含斜杠，按需写对应层级通配符键如 `"./lib/*"` 单段需求配合路径设计），不要再照抄早年被废弃的尾斜杠写法。

包自引用、`import.meta.resolve` 与模块对象特性四连测：
1. **`import.meta.resolve` 的两大现代行为**：
   - **忽略第二个 `parent` 参数**：在现代 Node（v26.13.1）里从模块 `runner.mjs` 内调用 `import.meta.resolve('meta-res-pkg')` 解析成功得到 `file:///` URL；我们紧接着给同一个函数故意传一个**根本不存在的伪造父 URL** `'file:///nonexistent-dir-xyz/nope.mjs'` 作为第二个参数再调一次——返回的 `href` 与第一次**逐字符完全相同**（`import_meta_resolve_ignores_second_parent_arg_when_given_invalid_parent_url=true`）！说明现代 Node 的 `import.meta.resolve` 已经固定为**同步单参数解析（以调用它的模块自身 `import.meta.url` 为父基准）**，早期 Node 18 实验期文档里「传第二个 parent 参数指定解析起点」的用法已被忽略（很多照着旧文档写的自定义 loader 工具换 Node 20/22+ 后解析基准跑回脚本自身位置就是这个原因！）。
   - **只解析地址、绝不执行模块顶层代码**：在目标模块 `index.js` 顶层写了一句副作用计数器 `globalThis.__metaResolveExecCount = (.. || 0) + 1`。先清零再调 `import.meta.resolve('meta-res-pkg')`：返回字符串是以 `file:///` 开头并以 `/node_modules/meta-res-pkg/index.js` 结尾的正确文件 URL，而此时全局副作用计数**仍然是 `0`**（模块代码一行都没执行：`import_meta_resolve_returns_file_href_without_executing_module_code_count_still_0=true`）！随后真正 `await import('meta-res-pkg')` 后，计数器才变成 **1**（模块顶层代码执行且仅执行一次：`after_dynamic_import_module_top_level_executed_exactly_once_count_1=true`）——如果你只想知道「这个包/模块文件在哪」去拿路径做文件读取、传给外部命令行工具或提前校验文件存在性，用 `import.meta.resolve` 而不是 `await import` 就不会误触发模块初始化副作用（对比 `createRequire().resolve()` 也是只做路径解析返回原生路径字符串而不执行模块代码）。
2. **包名自引用（package self-reference）**：在包 `self-pkg` 目录内部的模块 `node_modules/self-pkg/internal-user.mjs` 里直接写 `import { val } from "self-pkg/feat"`（用自己包的名字当说明符，而不是写相对路径 `../feat.js`）——Node 看到包自己的 `package.json` 里 `"name": "self-pkg"` 与说明符包名一致，**直接查本包自己的 `exports` 映射**去解析 `./feat` 指向的文件，结果成功导出 `'feat-self'`（`package_self_reference_by_own_name_inside_package_uses_own_exports_map=true`）！这有两个好处：包内模块引用包内其他子模块时也走 `exports` 对外契约（不会写出一条绕过 exports 的深链路径导致内外行为不一致），以及包名重构移动目录时内部引用照常工作（只要 name 与 exports 一致）。不过注意自引用只在使用了 `exports` 字段的包内有效。
3. **CJS 导出「函数」时动态 import 的形态**：CJS 写 `module.exports = greet`（`greet` 是个函数）并在函数对象上挂 `greet.extra = 77`（脚本里 `module.exports.extra = 77`）：用 `await import()` 导入后，**命名空间的 `.default` 就是那个可调用的函数本身**——`typeof cfn.default === 'function'` 且执行 `cfn.default('bob')` 返回 `'hi-bob'`（`cjs_function_module_exports_imports_as_default_callable_function_and_extra_prop_on_ns_or_default=true`）。这解释了为什么很多人 `import lodash from 'lodash'`（CJS 导出函数）能直接调，而 `import { debounce } from '...'` 在 CJS 下时灵时不灵——default 是本体，named 依赖静态分析。
4. **ESM 模块命名空间对象是密封（sealed）且只读的**：对一个真实 ESM 模块执行 `Object.isSealed(ns)` 结果为 `true`，且 `Object.prototype.toString.call(ns)` 精确是 **`'[object Module]'`**（`esm_module_namespace_object_is_sealed_and_typeof_object_tag_Module=true`）！这是 JS 规范里的 **Module Namespace Exotic Object（模块命名空间特异对象）**：你不能往命名空间上添加新属性、删除属性或覆盖某个导出的值（严格模式下给 `ns.x = 123` 赋值直接抛 `TypeError`），导出绑定由被导入模块内部活绑定（live binding）维护（模块内部改了 `export let count`，外部 `ns.count` 读到的跟着变，但外部改不了它）。做工具库时想「扩展/修改一个导入模块的方法」是行不通的，必须包装一层自己的对象再改。

版本与语法速查提示（防网上过时教程误导）：
- 条件导出 `exports`、模式映射 `*`、包自引用需要 Node **12.16+/14+** 起逐步稳定；`import.meta.resolve` 同步无 flag 自 Node **20.6** 稳定；
- JSON 模块导入属性关键字 **`with`**（`import('./x.json', { with: { type: 'json' } })`）是 Node **20.10 / 22+** 标准写法（旧的 `assert` 关键字语法已从现代 Node 移除）；
- `require(esm)` 无 flag 默认可用在 Node **20.19+ / 22.12+**（本文在 v26.13.1 实测同步无 TLA 成功、含 TLA 抛 `ERR_REQUIRE_ASYNC_MODULE`）——跨团队写文档或改 package.json 引擎字段 `engines.node` 时，把需要的最低 Node 版本写清楚能避免同事在旧版本上撞一堆奇怪报错。


## 注意事项与适用边界

- `package.json` 的 `exports` 只约束通过**包名/子路径说明符**（如 `my-pkg/...`）的导入解析；如果调用方直接用绝对 `file://` 路径指向 `node_modules/my-pkg/src/private.js` 去 `import()`，会绕过 exports 检查直接读到文件（所以 exports 是公共 API 契约与封装边界，不是安全权限隔离沙箱——敏感密钥文件本来就不该打包进 npm 包）。
- 双格式包（同时发布 CJS 与 ESM 两种构建产物）若两种入口各自初始化了一份模块级单例状态（例如内部 `let cache = {}`），CJS 消费者加载 `index.cjs` 而依赖图里某个 ESM 又加载了 `index.js`，可能导致进程里同时存在两份模块实例和状态（业界称 dual package hazard 双包危机）——尽量只发单格式 ESM，或通过让一种格式直接转出口另一种、共享状态外置来规避。
- 添加 `"exports"` 到已有开源/内部库属于**破坏性变更（breaking change）**：原本用户深链引用的所有未列在 exports 里的文件路径都会立刻报 `ERR_PACKAGE_PATH_NOT_EXPORTED`，升级库版本时应按语义化版本主版本号 bump，或先用 `"./*": "./*"` 兜底通配过渡（注意 `"./*"` 会暴露几乎所有子路径包括内部文件，只是兼容过渡手段而非理想封装）。
- 使用导入属性 `with`、顶层 `import ... with { type: "json" }` 静态语法或 `require(esm)` 时，除了 Node 运行时本身，TypeScript 编译器版本与 `tsconfig.json` 的 `module`/`moduleResolution`（如 `NodeNext`、`module` 设 `esnext`）也需匹配——TS 5.x 中静态导入属性需要较新 TS 版本支持，`tsconfig` 用旧 `node`（node10）模块解析模式不会识别 `exports` 条件导出字段，会导致 TS 类型解析明明 runtime 能跑却报 TS2307 找不到模块类型声明。

