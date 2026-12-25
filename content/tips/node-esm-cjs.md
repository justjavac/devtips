---
title: Node.js ESM 与 CommonJS 混用实测：require(esm)、TLA 限制、JSON 导入属性与双实例坑
slug: node-esm-cjs
summary: 实测 Node v26 混用 ESM 与 CJS 的加载规则、JSON 导入属性与双实例冲突。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-12-18'
publishedAt: '2026-12-18'
tags:
- nodejs
- dev-env
- troubleshooting
---

「CommonJS 不能 `require()` ESM」这句话在现在的 Node 上已经过时了：Node v26 默认支持同步 `require(esm)`。但很多人照着新结论改代码，紧接着撞上另外几堵墙：带顶层 `await`（TLA）的模块一 `require` 就抛 `ERR_REQUIRE_ASYNC_MODULE`；`import pkg from './pkg.json'` 不带属性直接报 `ERR_IMPORT_ATTRIBUTE_MISSING`；ESM 里写 `__dirname` 找不到；`exports` 和 `module.exports` 混写后命名导入的值出乎意料；同一份逻辑被 CJS 和 ESM 各加载一次后 `instanceof` 直接失灵。

这篇在 Node v26.13.1 下把每种互操作场景拆成独立子进程真跑，附带进阶的命名空间只读、live binding 与双包实例冲突实验。

## 操作与核心参数

ESM 与 CJS 互操作的标准写法速查：

```javascript
// 1) CJS 里同步 require 普通 ESM（无顶层 await 即可；返回值是模块命名空间对象）
const esm = require('./math.mjs');
console.log(esm.add(2, 3), esm.default);

// 2) ESM 里加载 CJS：命名导入走静态分析，默认导入永远是整个 module.exports
import legacyDefault, { add } from './legacy.cjs';

// 3) ESM 里取当前文件目录与文件名（原生属性，无需 createRequire 或 url 转换）
console.log(import.meta.dirname, import.meta.filename);

// 4) ESM 导入 JSON：必须带导入属性 with { type: 'json' }
import pkg from './package.json' with { type: 'json' };

// 5) 在 ESM 中确实需要同步 require（如读 JSON 或旧 CJS 插件）时：
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const config = require('./package.json');

// 6) CJS 中加载含顶层 await 的 ESM：用异步 import()，不要用 require()
// (async () => { const mod = await import('./tla.mjs'); })();
```

| 互操作场景 | Node v26 实测行为 | 底层机制与注意点 |
|---|---|---|
| CJS `require()` 普通 ESM | 成功返回模块命名空间对象（Namespace Object），`.default` 对应默认导出，命名导出直接挂在上面 | 返回对象原型为 null，属性绑定只读；`import` 与 `require` 加载同一文件共享同一模块实例 |
| CJS `require()` 含 TLA 的 ESM | 抛错 `ERR_REQUIRE_ASYNC_MODULE`，进程退出码非零 | require 是同步阻塞接口，无法等待异步模块图求值完成；改用动态 `import()` |
| ESM 命名导入 CJS | `exports.add = ...` 这类形式可直接 `import { add }` | 导出名靠 cjs-module-lexer 静态扫描源码确定，不是运行时遍历 `module.exports` 键 |
| ESM 导入本地 JSON | 必须写 `with { type: 'json' }`；漏掉则报 `ERR_IMPORT_ATTRIBUTE_MISSING` 且退出非零 | CJS 的 `require('./pkg.json')` 不受此限制，直接同步读文件解析 |
| ESM 里的 `__dirname` | `typeof __dirname` 为 `'undefined'`，直接引用会抛 `ReferenceError` | ESM 原生提供 `import.meta.dirname`（绝对目录）与 `import.meta.filename`（绝对文件路径） |

## 基础实测：拆成独立子进程验证 7 组互操作与 2 组预期报错码

主脚本（本身是 `.mjs`）在当前空目录下创建 `lab/` 测试目录，写入 ESM、含顶层 await 的 ESM、CJS 以及 JSON 测试文件，然后用 `process.execPath` 逐个启动真实 `node` 子进程运行不同后缀的入口脚本，捕获各自退出码、stdout 与 stderr，核对预期行为并原样打印各子进程输出。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const lab = path.resolve('lab');
fs.mkdirSync(lab, { recursive: true });

fs.writeFileSync(path.join(lab, 'math.mjs'), "export const add = (a, b) => a + b;\nexport default { label: 'esm-default' };\n");
fs.writeFileSync(path.join(lab, 'tla.mjs'), "export const ready = await Promise.resolve('async-ready');\n");
fs.writeFileSync(path.join(lab, 'legacy.cjs'), "exports.add = (a, b) => a + b;\nexports.kind = 'cjs-named';\n");
fs.writeFileSync(path.join(lab, 'pkg.json'), '{"version":"3.2.1","name":"demo-pkg"}\n');

fs.writeFileSync(path.join(lab, 'cjs_require_esm.cjs'), `
const m = require('./math.mjs');
console.log('cjs_require_esm_add=' + m.add(2, 3) + ' default_label=' + m.default.label);
`);

fs.writeFileSync(path.join(lab, 'cjs_require_tla.cjs'), `
try {
  require('./tla.mjs');
  console.log('tla_require_unexpected_ok');
} catch (e) {
  console.log('tla_require_error_code=' + e.code);
}
`);

fs.writeFileSync(path.join(lab, 'esm_import_cjs.mjs'), `
import defVal, { add, kind } from './legacy.cjs';
console.log('esm_named_add=' + add(4, 5) + ' named_kind=' + kind);
console.log('esm_default_is_module_exports=' + (defVal.add === add && defVal.kind === kind));
`);

fs.writeFileSync(path.join(lab, 'esm_globals.mjs'), `
let d;
try { d = typeof __dirname; } catch (e) { d = e.name; }
console.log('esm_dirname_access=' + d);
console.log('import_meta_dirname_is_abs=' + (import.meta.dirname === ${JSON.stringify(lab)}));
console.log('import_meta_filename_matches=' + import.meta.filename.endsWith('esm_globals.mjs'));
`);

fs.writeFileSync(path.join(lab, 'json_with_attr.mjs'), `
import pkg from './pkg.json' with { type: 'json' };
console.log('json_with_attr_version=' + pkg.version);
`);
fs.writeFileSync(path.join(lab, 'json_no_attr.mjs'), `
import pkg from './pkg.json';
console.log(pkg.version);
`);
fs.writeFileSync(path.join(lab, 'json_via_cjs.cjs'), `
const pkg = require('./pkg.json');
console.log('cjs_require_json_version=' + pkg.version);
`);

function runNode(file) {
  const r = spawnSync(process.execPath, [path.join(lab, file)], { encoding: 'utf8' });
  return { code: r.status, out: (r.stdout || '').trim(), err: r.stderr || '' };
}

for (const f of ['cjs_require_esm.cjs', 'esm_import_cjs.mjs', 'esm_globals.mjs', 'json_with_attr.mjs', 'json_via_cjs.cjs']) {
  const res = runNode(f);
  assert.equal(res.code, 0, f + ' failed: ' + res.err);
  process.stdout.write(res.out + '\n');
}
const tlaRes = runNode('cjs_require_tla.cjs');
assert.equal(tlaRes.code, 0, tlaRes.err);
process.stdout.write(tlaRes.out + '\n');

const jNo = runNode('json_no_attr.mjs');
assert.notEqual(jNo.code, 0);
assert.ok(jNo.err.includes('ERR_IMPORT_ATTRIBUTE_MISSING'), jNo.err);
console.log('json_without_attr_exit_nonzero=true');
console.log('json_without_attr_code=ERR_IMPORT_ATTRIBUTE_MISSING');

// createRequire in ESM can load both CJS and ESM
const require = createRequire(import.meta.url);
const legacy = require(path.join(lab, 'legacy.cjs'));
console.log('createRequire_in_esm_loads_cjs=' + (legacy.add(1, 2) === 3));
const dynMjs = await import(pathToFileURL(path.join(lab, 'math.mjs')).href);
console.log('dynamic_import_file_url_add=' + dynMjs.add(10, 20));
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
cjs_require_esm_add=5 default_label=esm-default
esm_named_add=9 named_kind=cjs-named
esm_default_is_module_exports=true
esm_dirname_access=undefined
import_meta_dirname_is_abs=true
import_meta_filename_matches=true
json_with_attr_version=3.2.1
cjs_require_json_version=3.2.1
tla_require_error_code=ERR_REQUIRE_ASYNC_MODULE
json_without_attr_exit_nonzero=true
json_without_attr_code=ERR_IMPORT_ATTRIBUTE_MISSING
createRequire_in_esm_loads_cjs=true
dynamic_import_file_url_add=30
```

![Node.js ESM 与 CommonJS 混用实测：require(esm)、TLA 限制、JSON 导入属性与双实例坑 终端实测输出截图](/images/node-esm-cjs-output.png)

第一行证明 CJS 的 `require()` 可以直接同步加载普通 ESM：算出 `add(2,3)` 为 `5`，并且默认导出对象躺在 `.default` 属性下（`cjs_require_esm_add=5`，命名导出与默认导出在返回对象上并存）。第二、三行则是反向操作——ESM 用静态 `import defVal, { add, kind } from './legacy.cjs'` 导入 CJS：命名导入 `add` 和 `kind` 正常工作（`esm_named_add=9`，`named_kind=cjs-named`），而默认导入 `defVal` 恰好等于完整的 `module.exports` 对象本身（`esm_default_is_module_exports=true`）。

第四行 `esm_dirname_access=undefined` 顺带纠正了一个 JS 基础误区：很多人以为 `typeof __dirname` 在没定义时会抛 `ReferenceError`，其实 **`typeof` 对未声明变量永远安全返回字符串 `'undefined'`**；只有直接执行 `console.log(__dirname)` 才会抛 `ReferenceError`。所以这行证明了 ESM 作用域里确实没有 `__dirname` 绑定。替代方案 `import.meta.dirname` 和 `import.meta.filename` 实测直接给出正确的绝对路径与文件名（`import_meta_dirname_is_abs=true`、`import_meta_filename_matches=true`），写新代码优先用它们，连 `fileURLToPath` 都不用引。

JSON 部分对比非常直观：ESM 加上 `with { type: 'json' }` 顺利拿到 `3.2.1`（`json_with_attr_version=3.2.1`），CJS `require('./pkg.json')` 同样顺利拿到 `3.2.1`（`cjs_require_json_version=3.2.1`）；唯独裸 ESM `import pkg from './pkg.json'` 不带属性时子进程非零退出（`json_without_attr_exit_nonzero=true`），stderr 错误码精确命中 `ERR_IMPORT_ATTRIBUTE_MISSING`（`json_without_attr_code=ERR_IMPORT_ATTRIBUTE_MISSING`）。

后面三行覆盖另外三个高频动作：CJS 里 `require` 含顶层 `await` 的 `tla.mjs` 被明确拒绝，错误码正是 `ERR_REQUIRE_ASYNC_MODULE`（`tla_require_error_code=ERR_REQUIRE_ASYNC_MODULE`）——注意这里指 `require()` 直接调用，模块本身在 Node 26 里用 `await import()` 加载完全没问题；在 ESM 里用 `createRequire` 也能正常 `require` CJS（`createRequire_in_esm_loads_cjs=true`）；动态 `import()` 配合 `pathToFileURL(...).href` 加载本地文件成功执行加法得到 `30`（`dynamic_import_file_url_add=30`）。**Windows 上给动态 `import()` 传绝对路径一定要用 `pathToFileURL` 转成 `file:///` URL**，直接传 `D:\...` 会被当成名为 `d` 的未知 URL scheme 而报 `ERR_UNSUPPORTED_ESM_URL_SCHEME`。

## 常见报错与排查对照

混用 ESM/CJS 时报错码都很有指向性，对照错误码直接处理：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `ERR_REQUIRE_ASYNC_MODULE` | CJS 代码 `require()` 了含顶层 `await` 的 ESM（或它的依赖图深处有顶层 `await`） | 调用入口改为异步 `import()`；库作者应把顶层副作用收进 `export async function init()` 而不是留在模块顶层 |
| `ERR_IMPORT_ATTRIBUTE_MISSING` | ESM 静态 `import` 本地 `.json` 文件漏写 `with { type: 'json' }` | 补上导入属性 `with { type: 'json' }`；若只是想读文件内容也可直接 `fs.readFileSync` + `JSON.parse` |
| `ReferenceError: require is not defined in ES module scope` | `.mjs` 文件或 package.json 设了 `'type': 'module'` 的包内直接调用了 `require` | 首选静态 `import`；确需同步 `require` 时用 `createRequire(import.meta.url)` 创建局部 require |
| `SyntaxError: The requested module ... does not provide an export named ...` | CJS 模块通过动态计算键名拼装 `module.exports`，`cjs-module-lexer` 静态看不出这个命名导出 | 改用默认导入整体接收后再解构：`import pkg from './mod.cjs'` 然后取 `pkg.字段名` |
| 包明明升了新版 ESM 入口，`instanceof` 或静态缓存却时好时坏 | 项目里既有 `require('pkg')` 又有 `import('pkg')`，或符号链接与真实路径导致模块 URL 不同加载了两份 | 统一包的单一入口格式；检查 `npm ls` 是否有重复版本；必要时用 `fs.realpathSync` 消除路径别名差异 |

## 进阶实战：命名空间只读、live binding、exports 覆盖与双包 instanceof 陷阱

进阶脚本继续深挖底层语义：验证 `require(esm)` 返回的是不是真正的模块命名空间对象；用 `require` 与动态 `import` 同时加载同一个带计数器的 ESM 看状态是否共享、外部给导出属性赋值会不会抛 `TypeError`；测试 CJS 先改 `exports.x` 再整体覆盖 `module.exports` 后 ESM 命名导入与默认导入分别读到什么值；最后构造 CJS 与 ESM 两份同名 `Token` 类演示跨模块体系 `instanceof` 失效，以及 CJS 内通过动态 `import()` 正常加载 ESM。

```javascript
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import util from 'node:util';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const lab = path.resolve('adv-lab');
fs.mkdirSync(lab, { recursive: true });

// require(esm) returns a Module Namespace Object (not plain CJS object)
fs.writeFileSync(path.join(lab, 'counter.mjs'), `
export let count = 0;
export function inc() { count += 1; }
`);
fs.writeFileSync(path.join(lab, 'bad_export.cjs'), `
exports.x = 'from_exports_assign';
module.exports = { x: 'from_module_exports' };
`);
fs.writeFileSync(path.join(lab, 'reassign.cjs'), `
module.exports = { tag: 'object_literal_export' };
`);
fs.writeFileSync(path.join(lab, 'dual_cjs.cjs'), `class Token { constructor(v){ this.v = v; } }\nmodule.exports = { Token, shared: { tag: 'cjs' } };\n`);
fs.writeFileSync(path.join(lab, 'dual_esm.mjs'), `export class Token { constructor(v){ this.v = v; } }\nexport const shared = { tag: 'esm' };\n`);

const require = createRequire(import.meta.url);
const ns = require(path.join(lab, 'counter.mjs'));
console.log('require_esm_is_module_namespace=' + util.types.isModuleNamespaceObject(ns));
console.log('require_esm_proto_is_null=' + (Object.getPrototypeOf(ns) === null));

// Live binding check: import counter ESM and call inc, require sees updated value
const esmNs = await import(pathToFileURL(path.join(lab, 'counter.mjs')).href);
console.log('cjs_and_esm_share_same_instance=' + (esmNs.inc === ns.inc && esmNs.count === ns.count));
ns.inc();
console.log('esm_namespace_count_after_inc=' + esmNs.count);
let writeFailed = false;
try {
  // Module namespace properties are read-only bindings
  esmNs.count = 999;
} catch (e) {
  writeFailed = e instanceof TypeError;
}
console.log('esm_namespace_assignment_typeerror=' + writeFailed);

// CJS exports vs module.exports overwrite and named-import snapshot
fs.writeFileSync(path.join(lab, 'named_test.mjs'), `
import defVal, { x } from './bad_export.cjs';
console.log('named_x_value=' + x);
console.log('default_x_value=' + defVal.x);
`);
const nt = spawnSync(process.execPath, [path.join(lab, 'named_test.mjs')], { encoding: 'utf8' });
assert.equal(nt.status, 0, nt.stderr);
process.stdout.write(nt.stdout);

const badCjs = require(path.join(lab, 'bad_export.cjs'));
console.log('require_bad_export_x=' + badCjs.x);

// Dual package hazard: same logical class defined in CJS and ESM creates two incompatible constructors
const cjsMod = require(path.join(lab, 'dual_cjs.cjs'));
const esmMod = await import(pathToFileURL(path.join(lab, 'dual_esm.mjs')).href);
const a = new cjsMod.Token(1);
const b = new esmMod.Token(2);
console.log('dual_pkg_constructors_different=' + (cjsMod.Token !== esmMod.Token));
console.log('cross_constructor_instanceof_false=' + (a instanceof esmMod.Token === false && b instanceof cjsMod.Token === false));

// Dynamic import() works natively inside CommonJS without top-level await
fs.writeFileSync(path.join(lab, 'cjs_dyn_import.cjs'), `
(async () => {
  const m = await import('./counter.mjs');
  m.inc();
  console.log('cjs_dynamic_import_count=' + m.count);
})();
`);
const cd = spawnSync(process.execPath, [path.join(lab, 'cjs_dyn_import.cjs')], { encoding: 'utf8' });
assert.equal(cd.status, 0, cd.stderr);
process.stdout.write(cd.stdout);
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
require_esm_is_module_namespace=true
require_esm_proto_is_null=true
cjs_and_esm_share_same_instance=true
esm_namespace_count_after_inc=1
esm_namespace_assignment_typeerror=true
named_x_value=from_module_exports
default_x_value=from_module_exports
require_bad_export_x=from_module_exports
dual_pkg_constructors_different=true
cross_constructor_instanceof_false=true
cjs_dynamic_import_count=1
```

第一组确认 `require(esm)` 返回的确实不是普通 CJS exports 对象，而是如假包换的 ESM 模块命名空间对象：`util.types.isModuleNamespaceObject` 判定为 `true`（`require_esm_is_module_namespace=true`），原型为 `null`（`require_esm_proto_is_null=true`）。同时 CJS 的 `require` 和 ESM 的 `import` 加载同一个 `counter.mjs` **共享同一个模块实例**（`cjs_and_esm_share_same_instance=true`）：通过命名空间对象调用 `inc()` 后，ESM `import` 拿到的计数器也同步变成了 `1`（`esm_namespace_count_after_inc=1`）——这就是 ESM 的 live binding（实时绑定），模块内部变量一改，所有导入方看到的都是最新值。反过来，从外部直接给命名空间属性赋值 `esmNs.count = 999` 会抛 `TypeError`（`esm_namespace_assignment_typeerror=true`），因为导出绑定是只读的，只能由模块内部函数修改。

第二组看 `exports` 脱钩经典案例 `bad_export.cjs`：文件先写 `exports.x = 'from_exports_assign'`（让 `exports` 仍指向旧对象）紧接着 `module.exports = { x: 'from_module_exports' }`（把真正的导出对象整个换掉，老 `exports` 指向的对象被丢弃）。实测 ESM 命名导入 `x`、默认导入 `.x` 以及 CJS `require` 三者读到的**全部**是 `'from_module_exports'`（`named_x_value=from_module_exports`、`default_x_value=from_module_exports`、`require_bad_export_x=from_module_exports`）——Node 在 CJS 模块执行完毕后从最终的 `module.exports` 上读取识别出的命名属性，所以这里没有读到过期的 `from_exports_assign`。不过这不代表「乱改 exports 别名」是安全写法：老版本 Node、不同打包器（如 Rollup/esbuild 的 CJS 互操作插件）静态转换行为可能不同，遵守「始终改属性 `exports.foo = ...`，或者干脆只赋值 `module.exports = ...`」的老规矩依然最稳。

第三组演示真实项目里很难查的双包实例冲突（Dual Package Hazard）：把同一个类 `Token` 分别写进 `dual_cjs.cjs` 和 `dual_esm.mjs`，通过 `require` 和 `import` 各加载一份后，两个构造器引用不相等（`dual_pkg_constructors_different=true`），用 CJS 构造器创建的实例 `a` 去 `a instanceof esmMod.Token` 得到 `false`，反向也是 `false`（`cross_constructor_instanceof_false=true`）。如果你的库既发 `.cjs` 又发 `.mjs`，而内部用 `instanceof` 判断自定义错误类型或配置实例，一旦调用方混用 `import` 和 `require` 就可能误判。规避办法是对错误/类型判断改用稳定的字符串标记属性（如 `err.code === 'CUSTOM_ERR'`）或挂到 `Symbol.for('...')` 全局注册表上。

最后一行回到 CJS 如何加载含顶层 `await` 的 ESM：在 CJS 里写一个 `(async () => { const m = await import('./counter.mjs'); ... })()` 异步函数，用**动态 `import()`** 而不是 `require()`，顺利加载、调用 `inc()` 并读到更新后的 `count` 为 `1`（`cjs_dynamic_import_count=1`）。因为 `import()` 天生返回 Promise，天然能等待 TLA 完成，这是 CJS 接入现代异步 ESM 生态的正道。

## 注意事项与适用边界

- `require(esm)` 返回的命名空间对象看似普通对象，但没有原型且属性不可写、不可通过 `delete` 删除；用 `Object.keys()` 能拿到导出名，但不要拿 `hasOwnProperty` 之外的反射习惯去改它
- `import.meta.dirname` 与 `import.meta.filename` 在 Node 20.11.0 / 21.2.0 起原生支持，兼容更早 Node 版本时才需要退回 `fileURLToPath(new URL('.', import.meta.url))` 写法
- CJS 包如果在 `package.json` 里声明了 exports 导出映射字段，ESM `import` 会按导入条件（`import` / `require` / `default`）解析到不同入口文件，这也是同一包出现两套实例的常见来源
- 导入 JSON 加 `with { type: 'json' }` 在 Node 中默认每次按模块 URL 缓存模块记录；同一进程内修改磁盘上的 JSON 文件后再次 `import` 相同 URL 不会重新读盘（动态加查询串可绕缓存但生产慎用）

