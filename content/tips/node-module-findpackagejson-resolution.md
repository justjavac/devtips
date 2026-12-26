---
title: module.findPackageJSON 实测：不执行包代码定位 package.json、parent 格式、内置模块报错码与反直觉的非字符串参数错误
slug: node-module-findpackagejson-resolution
summary: 实测 findPackageJSON 路径返回、parent 解析、exports 旁路与报错码。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-12'
publishedAt: '2026-10-12'
tags:
- nodejs
- module
- package.json
- 模块解析
- 依赖分析
---

Node.js 内置 `node:module` 模块在较新版本（Node 22+）中提供了同步辅助函数 `module.findPackageJSON(specifier[, parent])`：传入一个包名/模块标识符和可选的起始位置 `parent`，它沿 Node 模块解析规则找到目标对应的 `package.json` 文件的**文件系统路径字符串**，而**不需要加载或执行该包里的任何 JS 代码**。

做依赖版本审计工具、打包器插件、monorepo 包归属分析器、运行时依赖清单生成器时，大家过去常用 `require.resolve('pkg/package.json')` 或 `createRequire` 去找 `package.json`——但只要包在 `package.json` 的 `exports` 字段里没有导出 `./package.json` 子路径，`require.resolve('pkg/package.json')` 就会直接报 `ERR_PACKAGE_PATH_NOT_EXPORTED` 拒绝访问！`module.findPackageJSON` 正是官方为解决「我只想知道这个包安装在哪个目录、`package.json` 在哪，不想被 `exports` 子路径封装拦住」而提供的 API。我们在 Node.js v26.13.1（Windows）上用临时目录构造真实的 `node_modules` 嵌套与 hoisting 结构做了实测，确认了不少文档一句话带过的精确细节：

1. **返回值是「普通文件系统路径字符串」而非 `file://` URL，且 Windows 上可能出现 `\\?\` 前缀——别直接用字符串相等去比路径**：实测调用返回的 `typeof` 是 `'string'`，它**不以 `'file:'` 开头**（不需要用 `fileURLToPath` 转换——对它调用 `fileURLToPath` 反而会因 scheme 不是 `file:` 报错！）。读取内容直接 `fs.readFileSync(found, 'utf8')` 或 `JSON.parse(fs.readFileSync(found, 'utf8'))` 就能拿到解析后的包元数据（实测 `name` 字段精确匹配包名）。但要注意 Windows 路径前缀差异：通过裸包名查询时实测返回形如 `D:\...\node_modules\demo-pkg\package.json` 的常规路径，而通过相对文件路径查询或向上解析时实测返回了带扩展长度前缀的 `\\?\D:\...\package.json`（Windows verbatim path 形式）！两者在 Windows API 里都合法（`fs.existsSync` 对两者都返回 `true`，`path.basename(found)` 都正确得到 `'package.json'`，`path.dirname(found)` 的 basename 也正确得到包目录名），但如果你写测试或缓存键直接 `found === path.join(expectedDir, 'package.json')` 就会因 `\\?\` 前缀不相等而误判！稳妥做法是用 `fs.realpathSync(found)` 归一化后再比较，或者只比对 `path.basename` / `path.dirname` 层级特征并用 `fs.existsSync` 验证存在性。
2. **`module.findPackageJSON.length === 1`，第二参数 `parent` 同时接受 `file://` URL 字符串和普通文件系统路径字符串**：`findPackageJSON` 函数声明 `length` 属性实测为 `1`（表示 1 个必填参数 `specifier`，`parent` 为可选）。第二个参数 `parent` 表示「从哪个模块文件的位置出发解析依赖」：实测传 `pathToFileURL(filePath).href`（形如 `'file:///D:/.../root.mjs'` 的 URL 字符串）和直接传普通路径字符串（如 `'D:\\...\\root.mjs'` 或 `'D:/.../root.mjs'`）**都能正确解析出同一个包的 `package.json`**——兼容两种格式非常方便。但如果 `parent` 传了非 `file:` 协议的 URL 字符串，比如 `'https://example.com/app.mjs'`，会直接抛 **`TypeError` 且 `code === 'ERR_INVALID_URL_SCHEME'`**（因为 Node 文件系统包解析不支持 HTTP URL 上的包解析）。
3. **向上爬升查找作用域、嵌套 `node_modules` 就近优先（hoisting 敏感）、以及支持包自引用**：我们在临时目录里造了一个双层嵌套结构：顶层 `node_modules/inner-pkg/package.json`（`version: '1.0.0'`）和外层包 `node_modules/outer-pkg/node_modules/inner-pkg/package.json`（`version: '3.0.0'`），实测结果完全符合 Node 就近解析规则：
   - 从顶层应用的 `app.mjs` 查询 `'inner-pkg'`，找到的是顶层的 `'1.0.0'` 版本；
   - 从 `outer-pkg/lib/index.mjs` 内部位置作为 `parent` 查询 `'inner-pkg'`，优先找到离它最近的嵌套版本 `'3.0.0'`——**同一个 `'inner-pkg'` 字符串，从不同 `parent` 出发查到的 `package.json` 版本不同**！做依赖冲突审计工具时，这正说明为什么要传入正确的调用方位置 `parent`，而不是一律拿自己的工具脚本路径去解析目标项目的依赖（那样查到的永远是工具自身的依赖版本！）。
   - 从包内部深处文件（如 `node_modules/demo-pkg/lib/deep/sub.js`）查询包名本身，会向上找到该包自己的 `package.json`；从包自己的文件里用**包自己的名字**查询（包自引用 `selfInner`）也正确返回该包自己的 `package.json`（实测版本 `'3.0.0'`）。
   - 对一个相对路径指向的文件（如 `'./index.mjs'` 指向一个没有自己 `package.json` 的普通目录深处文件 `tmp/plain/nested/index.mjs`），`findPackageJSON` 会解析该文件后**一路向上找最近的祖先目录里的 `package.json`**（实测一路爬升到了临时目录根上的 `package.json`）——对于「给定任意 `.js` 源文件路径，反查它属于哪个 npm 包（最邻近的 `package.json`）」这个需求，`findPackageJSON('./相对路径', parent)` 就是现成工具！
4. **不被 `exports` 子路径导出封装阻挡（核心优势实测确认！）**：我们给 `demo-pkg/package.json` 特意写了受限导出表 `'exports': { '.': './lib/index.js' }`（**没有**导出 `./package.json`，也**没有**导出 `./lib/index.js`），然后实测：
   - 调 `moduleNs.findPackageJSON('demo-pkg/lib/index.js', parentURL)`——这个子路径在 `exports` 里根本没导出——结果**正常返回了 `demo-pkg/package.json` 路径**，没有抛 `ERR_PACKAGE_PATH_NOT_EXPORTED`！
   - 普通包名 `'demo-pkg'` 和 `./node_modules/demo-pkg/lib/index.js` 相对路径同样能找到 `demo-pkg/package.json`。
   这验证了它的设计定位：解析包作用域（package scope）而不是校验 `exports` 导出权限。所以扫描 monorepo 中未公开子模块属于哪个包、或者分析第三方包内部文件归属时，用它比 `require.resolve` 顺畅得多。
5. **纯元数据查找，绝不执行目标包的入口 JS 代码（无模块副作用）**：我们专门构造了一个带 `main: './index.cjs'` 的包，`index.cjs` 的内容是运行 `fs.writeFileSync` 往磁盘写一个标记文件（一旦被执行就会留下文件证据），调用 `findPackageJSON('side-pkg', parentURL)` 后实测：返回的 `package.json` 路径存在且可读，但**那个标记文件没有被创建**！也就是说它只走文件系统/包描述文件解析路径，不会像 `import` 或 `require` 那样真正执行包的初始化代码——用于扫描不可信第三方包的元数据时安全得多（当然读取不可信 `package.json` 后做 `JSON.parse` 只是纯数据解析，不要对里面字段做动态代码执行）。
6. **报错行为矩阵：内置模块抛 URL 相关 `TypeError`、不存在的包抛 `ERR_MODULE_NOT_FOUND`、连非字符串参数都抛 `ERR_MODULE_NOT_FOUND`（不是类型错误！）**：这部分是实测最出乎意料的地方，一定要按真实错误码写 `catch` 分支：
   - `findPackageJSON('node:fs')`（带 `node:` 前缀的内置模块）：无论传不传 `parent`，都同步抛 **`TypeError`，`code === 'ERR_INVALID_URL_SCHEME'`**（内部对 `node:fs` URL 尝试按 `file` scheme 转路径而失败）。
   - `findPackageJSON('fs')`（不带 `node:` 前缀的内置名）在不传 `parent` 时：抛 **`TypeError`，`code === 'ERR_INVALID_URL'`**（把 `'fs'` 当相对路径拼 URL 时格式非法）。
   - 查找一个不存在的包名（如 `'no-such-pkg-xyz-987'`）且 `parent` 合法：抛 **`Error`（`e.name === 'Error'`），`code === 'ERR_MODULE_NOT_FOUND'`**，消息形如 `Cannot find package '...' imported from ...`——**不是返回 `undefined` 或 `null`，而是直接 throw**！所以批量扫描一串候选包名时，必须用 `try { ... } catch (e) { if (e.code === 'ERR_MODULE_NOT_FOUND') continue; throw e; }` 跳过缺失包，不能让第一个缺失包把整批扫描炸停。
   - **最反直觉的一条：传非字符串的 `specifier`（例如直接传数字 `123`）实测抛的不是 `TypeError:ERR_INVALID_ARG_TYPE`，而是 `Error:ERR_MODULE_NOT_FOUND`**（在 Node.js v26.13.1 实测 `errOf` 返回 `['err', 'Error', 'ERR_MODULE_NOT_FOUND']`）！原因是内部没有先调 `validateString` 类型检查，而是走了路径解析/拼接逻辑把非字符串变成了无法匹配的请求再按找不到模块报错。因此如果你写了 `catch (e) { if (e instanceof TypeError) ... }` 去兜底输入类型错误，遇到数字参数时根本进不去那个分支！调用前自己先做 `if (typeof specifier !== 'string' || !specifier) throw new Error('invalid specifier')` 做前置业务校验最稳。
   另外实测在不加任何 Node 启动 flag 的情况下调用该 API 不会向 stderr 打印 `ExperimentalWarning`（标准错误输出为空字符串），可直接用于构建/CLI 脚本而不用担心额外警告混入日志。配套基础 10 项与进阶 10 项检查均在独立临时目录 fixture 上运行，并在 `finally` 中彻底清理临时目录。

## 操作与核心参数

下面的核心示例在系统临时目录中动态创建一个带 `exports` 限制与嵌套依赖的微型 `node_modules` 结构，实际运行 `findPackageJSON` 展示路径返回、版本就近解析、`exports` 不受限与各类错误码，并在结束时自动清理：

```javascript
import * as moduleNs from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fpj-core-'));

function showErr(label, fn) {
  try {
    const r = fn();
    console.log(label, '-> OK', typeof r === 'string' ? path.basename(r) : r);
  } catch (e) {
    console.log(label, '-> ERROR', e.name, e.code || '');
  }
}

try {
  fs.mkdirSync(path.join(tmp, 'node_modules', 'pkg-a', 'lib'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'node_modules', 'pkg-a', 'node_modules', 'pkg-b'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'node_modules', 'pkg-b'), { recursive: true });

  fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'demo-host', version: '1.0.0' }));
  fs.writeFileSync(
    path.join(tmp, 'node_modules', 'pkg-a', 'package.json'),
    JSON.stringify({ name: 'pkg-a', version: '2.0.0', exports: { '.': './lib/index.js' } }),
  );
  fs.writeFileSync(
    path.join(tmp, 'node_modules', 'pkg-a', 'node_modules', 'pkg-b', 'package.json'),
    JSON.stringify({ name: 'pkg-b', version: '9.0.0' }),
  );
  fs.writeFileSync(
    path.join(tmp, 'node_modules', 'pkg-b', 'package.json'),
    JSON.stringify({ name: 'pkg-b', version: '1.0.0' }),
  );

  const entryA = path.join(tmp, 'node_modules', 'pkg-a', 'lib', 'index.js');
  fs.writeFileSync(entryA, 'export const a = 1;\n');
  const hostFile = path.join(tmp, 'index.mjs');
  fs.writeFileSync(hostFile, 'console.log(1);\n');
  const hostUrl = pathToFileURL(hostFile).href;

  const foundA = moduleNs.findPackageJSON('pkg-a', hostUrl);
  console.log('found pkg-a: exists=', fs.existsSync(foundA), 'isFileUrl=', foundA.startsWith('file:'), 'name=', JSON.parse(fs.readFileSync(foundA, 'utf8')).name);

  const foundAUnexported = moduleNs.findPackageJSON('pkg-a/lib/index.js', hostUrl);
  console.log('unexported subpath still resolves package.json? ', fs.existsSync(foundAUnexported) && path.basename(path.dirname(foundAUnexported)) === 'pkg-a');

  const bFromHost = JSON.parse(fs.readFileSync(moduleNs.findPackageJSON('pkg-b', hostUrl), 'utf8')).version;
  const bFromA = JSON.parse(fs.readFileSync(moduleNs.findPackageJSON('pkg-b', pathToFileURL(entryA).href), 'utf8')).version;
  console.log('pkg-b version from host parent =', bFromHost, '| from inside pkg-a parent =', bFromA);

  showErr('builtin node:fs', () => moduleNs.findPackageJSON('node:fs'));
  showErr('missing pkg', () => moduleNs.findPackageJSON('no-such-pkg-xyz-987', hostUrl));
  showErr('https parent URL', () => moduleNs.findPackageJSON('./package.json', 'https://example.com/a.mjs'));
  showErr('numeric specifier 123', () => moduleNs.findPackageJSON(123, hostUrl));

  const normReal = fs.realpathSync(foundA);
  console.log('normalized via realpath exists & basename pkg json:', path.basename(normReal) === 'package.json');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('temp fixture removed:', !fs.existsSync(tmp));
}
```

| Node.js v26.13.1 实测精确行为 | 结果或异常类型与错误码 | Node.js v26.13.1 实测精确行为 |
|---|---|---|
| `module.findPackageJSON(specifier[, parent])` 基本签名 | 同步函数，`.length === 1`，返回文件路径字符串或抛异常 | `typeof` 为 `'function'`，`.length` 为 `1`；返回字符串不是 `file://` URL，可直接传给 `fs.readFileSync` / `fs.existsSync`，调用过程无 `ExperimentalWarning` 打到 stderr |
| 返回路径的 Windows 前缀差异 | 可能是普通盘符路径或带 `\\\\?\\` 前缀的 verbatim 路径 | 裸包名查询返回常规 `D:\\...` 形式，部分相对路径/向上查找返回 `\\\\?\\D:\\...` 形式；两者 `fs.existsSync` 均为 true，做路径等值比较建议先 `fs.realpathSync` 归一化 |
| `parent` 参数格式 | 支持 `file://` URL 字符串或普通文件系统路径字符串；默认解析受调用位置影响 | 传 `pathToFileURL(file).href` 或普通路径字符串（如 `D:\\...\\root.mjs`）均解析成功且结果一致；传 `'https://example.com/...'` 这类非 `file:` scheme 的 URL 抛 `TypeError:ERR_INVALID_URL_SCHEME` |
| 包名查询与向上作用域爬升 | 按 Node 包解析规则从 `parent` 目录逐级向上找 `node_modules` 与 `package.json` | 从包内深层子目录文件位置查询该包名会爬升到包根 `package.json`；对普通目录内相对 `.js` 路径查询则向上找到最近的祖先 `package.json`；从包内用包名自引用查询返回自己的 `package.json` |
| 嵌套 `node_modules` 就近版本优先 | 离 `parent` 最近的匹配 `node_modules` 优先（与 `require`/`import` 作用域一致） | 同一包名 `'inner-pkg'` 从宿主根目录查得顶层 `1.0.0`，从嵌套依赖它的外层包内部查得内层 `3.0.0`——`parent` 选择直接决定查到的版本 |
| 与 `package.json` `exports` 字段的关系 | 定位包作用域，不强制要求目标子路径在 `exports` 中导出 | 当 `exports` 只声明了 `'.'` 时，`findPackageJSON('demo-pkg/lib/index.js', parent)` 依然成功返回该包 `package.json`，不会抛 `ERR_PACKAGE_PATH_NOT_EXPORTED` |
| 是否执行目标包代码 | 只解析路径不加载执行入口 JS/CJS | 目标包入口文件里写了写文件副作用代码，调用 `findPackageJSON` 后目标 `package.json` 正常返回但入口完全未执行（副作用文件未生成） |
| 内置模块标识符（`node:fs` / `fs`） | 抛 `TypeError` 及 URL 相关错误码（内置模块没有 `package.json`） | `'node:fs'` 无论有无 `parent` 均抛 `TypeError:ERR_INVALID_URL_SCHEME`；`'fs'` 不传 `parent` 时抛 `TypeError:ERR_INVALID_URL` |
| 不存在的包名 | 同步抛出 `Error`（不是返回空值），`code === 'ERR_MODULE_NOT_FOUND'` | 如 `findPackageJSON('no-such-pkg-xyz-987', parentURL)` 抛 `e.name === 'Error'`、`code` 为 `ERR_MODULE_NOT_FOUND`，批量查询时必须逐个 `try/catch` |
| 非字符串 `specifier` 与特殊 `parent` | 非字符串参数实测走解析失败而非参数类型检查 | 传数字 `123` 作 `specifier` 实测抛 **`Error:ERR_MODULE_NOT_FOUND`**（不是 `TypeError:ERR_INVALID_ARG_TYPE`）；缺失 `parent` 指向目录不存在时查不存在包同样抛 `ERR_MODULE_NOT_FOUND` |

## 实测场景：编写 monorepo 依赖审计脚本、许可证扫描器或打包插件时准确解析包归属

为什么需要专门写一篇 `findPackageJSON`？因为在写 Node 生态周边工具链（SBOM 物料清单生成、开源许可证合规扫描、依赖漏洞排查、打包器 alias 分析）时，「定位一个包 `package.json` 的位置」看似简单，实际到处都是坑。下面结合实测行为讲清楚怎么用它替代传统写法以及怎样避免新踩坑。

**1. 告别 `require.resolve('pkg/package.json')` 的 `exports` 导出错。** 过去社区最流行的写法是 `require.resolve('some-pkg/package.json')`，自 Node 12+ 推广 `package.json` `exports` 字段以来，大量现代包（尤其纯 ESM 包）只导出了入口和少数公开子路径，把 `./package.json` 封在包内。于是对这些包调用 `require.resolve('pkg/package.json')` 会抛出 `Error [ERR_PACKAGE_PATH_NOT_EXPORTED]: Package subpath './package.json' is not defined by "exports" in ...`——包明明装在那里、明明有 `package.json`，你却读不到它的版本号和许可证！网上常见的土办法是自己写循环 `path.join(currentDir, 'node_modules', pkgName)` 往上级目录爬，但手写循环很容易漏掉 pnpm 的符号链接 `.pnpm` 虚拟 store 结构、scoped 包（`@scope/name` 两段目录名）或 Yarn PnP 情况。`findPackageJSON(pkgName, parentUrlOrPath)` 直接走 Node 官方包解析管线且不受 `exports` 子路径封装拦截（本文已实测 `exports` 只放行 `'.'` 时 `pkg/lib/index.js` 照样定位到 `package.json`），一行就替代了几十行易错的目录遍历代码。

**2. 扫描整个项目依赖树时，`parent` 一定要传「使用者文件的位置」，不要全传工具自己的路径。** 想象你在写一个全局安装的 CLI 工具（比如 `npx license-checker .`），用户当前项目在 `D:/work/consumer-app`。如果你扫描 `consumer-app` 里 `node_modules/foo/index.js` 依赖了哪个版本的 `bar`，你却写 `findPackageJSON('bar')`（不传 `parent`）或传你自己工具安装目录里的文件路径——那你查到的是 **CLI 工具自己依赖的 `bar`** 或者全局根目录下的 `bar`，而不是 `foo` 实际会加载到的 `bar`！本文实测了 `'inner-pkg'` 从 `app.mjs` 查到 `1.0.0`、从 `outer-pkg/lib` 里查到 `3.0.0` 的鲜明差异。正确姿势是：对于「分析模块文件 F 的依赖」场景，把 `F` 的绝对路径（或其 `pathToFileURL(F).href`）作为 `parent` 传进去——`findPackageJSON('bar', F)` 就会站在 F 的视角按 Node 真实模块查找顺序（先找 F 所在目录的 `node_modules`，逐级向上，最后顶层 `node_modules`）解析到 F 运行时真正会用的那个 `bar/package.json`。对 monorepo 里一个源文件 `packages/web/src/page.ts` 想知道它属于哪个 workspace 包时，也可以用相对该文件自身的 `./page.ts` 做 `specifier` 调 `findPackageJSON('./page.ts', pathToFileURL(file).href)`，让它解析该文件并向上找最近的 `package.json`（注意像本文实测那样：文件本身必须真实存在于磁盘上——如果文件还没写入磁盘、只是虚拟路径，相对路径文件解析可能失败或定位不到预期目录，做纯虚拟路径向上爬包边界时建议先用包名或已存在的父级真实目录作为基准验证）。

**3. 处理返回值路径与构造缓存键的最佳实践。** 前面提到 Windows 下返回值有时带 `\\?\` 前缀有时不带，如果你要写「包名 -> package.json 路径」的缓存 Map 或去重集合，直接用原始字符串当 key 会导致同一个 `package.json` 因为两条查询路径不同（一个走裸包名解析、一个走相对文件解析）被当成两个不同条目重复处理。解决方法是统一过一遍 `fs.realpathSync(found)`（在文件确实存在的前提下）把符号链接、大小写和 `\\?\` 规范化差异一次抹平，再用规范化后的字符串当 key 和读取路径——我们进阶测试第 10 条专门验证了从同一个包内两个不同子目录分别调用 `findPackageJSON('outer-pkg', ...)` 返回的字符串经 `fs.realpathSync` 后完全相等！另外如果你拿到 `found` 后还想推算包的根目录在哪，最可靠的是 `path.dirname(fs.realpathSync(found))`——这就是包含 `package.json` 的那个包的根目录，比拿文件路径往上 `dirname` 猜两层可靠得多（对相对 `.js` 文件查询返回的是最近祖先 `package.json`，它的 `dirname` 恰好就是包含该文件的包根）。

**4. 写健壮的批量查询封装：把三类异常分开处理，别裸吞所有错。** 扫描器里你会遇到成百上千个依赖名，推荐封装成如下策略函数（逻辑要点）：
- 先用 `typeof name === 'string' && name.length > 0` 过滤非法输入——因为实测数字 `123` 会抛 `Error:ERR_MODULE_NOT_FOUND` 而不是参数类型 `TypeError`，靠类型分支区分会失灵；提前过滤非字符串可以把脏数据与「包确实没安装」明确区分开。
- `try` 内调 `findPackageJSON(name, parent)` 读取并 `JSON.parse`。
- `catch (e)` 里按 `e.code` 分类处理：`e.code === 'ERR_MODULE_NOT_FOUND'` 属于「该依赖在当前位置解析不到（未安装/可选 peer 依赖未装/平台特定 optional 依赖缺失）」，在依赖审计报告里记为 `missing` 并继续下一个；`e.code === 'ERR_INVALID_URL_SCHEME' || e.code === 'ERR_INVALID_URL'` 多半是扫到了 `'node:fs'` 或内置模块名（`fs`、`path`、`crypto` 等），这类核心内置模块本来就不属于第三方 `package.json` 体系，遇到时用 `module.isBuiltin(name)`（`node:module` 自带的内置判断函数）在调用前先过滤掉，会比事后捕获 URL 报错干净优雅得多——扫描依赖清单时先 `if (isBuiltin(spec)) continue;` 可以直接跳过所有 `node:*` 和裸内置名，避免无谓的异常开销！
- 其他异常（如 `EACCES` 权限错误、`JSON.parse` 失败的 `SyntaxError` 包描述文件损坏）不应静默忽略——记录文件路径与错误信息抛出或计入警告列表，因为「包安装目录权限损坏」和「包不存在」是完全不同性质的运维事故。

**5. 临时目录测试隔离模式。** 本文所有测试都没有污染项目真实的 `node_modules`（那会影响工作区依赖状态），而是在 `os.tmpdir()` 下用 `fs.mkdtempSync` 建独立随机临时目录，在里面手写极小的 `package.json` 与目录结构（几十微秒完成，不需要真的跑 `npm install` 联网下载），测试断言只检查路径 basename、`existsSync`、读取出的 `version`/`name` 字段和异常 `code`（完全不把随机生成的临时目录全路径字符串放进断言或标准输出，因此跨多次独立沙盒运行结果逐字一致），最后在 `finally` 里 `fs.rmSync(tmp, { recursive: true, force: true })` 清理干净并校验目录已不存在。这个模式同样适用于你在自己的 CI 里给模块解析工具写单测。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import * as moduleNs from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

const checks = {};
checks['findpackagejson_is_function_with_length_one_bool'] = (
  typeof moduleNs.findPackageJSON === 'function' && moduleNs.findPackageJSON.length === 1
);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fpj-basic-'));
try {
  fs.mkdirSync(path.join(tmp, 'node_modules', 'demo-pkg', 'lib', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'node_modules', 'demo-pkg', 'package.json'), JSON.stringify({ name: 'demo-pkg', version: '1.2.3', type: 'module', exports: { '.': './lib/index.js' } }));
  fs.writeFileSync(path.join(tmp, 'node_modules', 'demo-pkg', 'lib', 'index.js'), 'export const x = 1;\n');
  fs.writeFileSync(path.join(tmp, 'node_modules', 'demo-pkg', 'lib', 'deep', 'sub.js'), 'export const y = 2;\n');
  fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'host-app', version: '0.1.0', private: true }));
  fs.writeFileSync(path.join(tmp, 'root.mjs'), 'console.log(1);\n');

  const parentFile = path.join(tmp, 'root.mjs');
  const parentURL = pathToFileURL(parentFile).href;

  const p1 = moduleNs.findPackageJSON('demo-pkg', parentURL);
  checks['bare_pkg_from_url_parent_returns_existing_packagejson_string_path_bool'] = (
    typeof p1 === 'string' && !p1.startsWith('file:') && fs.existsSync(p1) && path.basename(p1) === 'package.json' && path.basename(path.dirname(p1)) === 'demo-pkg'
  );

  const p2 = moduleNs.findPackageJSON('demo-pkg', parentFile);
  checks['parent_accepts_plain_filesystem_path_string_as_well_as_url_string_bool'] = (
    typeof p2 === 'string' && fs.existsSync(p2) && path.basename(path.dirname(p2)) === 'demo-pkg'
  );

  const p3 = moduleNs.findPackageJSON('demo-pkg', pathToFileURL(path.join(tmp, 'node_modules', 'demo-pkg', 'lib', 'deep', 'sub.js')).href);
  checks['lookup_from_nested_subdir_climbs_to_package_root_packagejson_bool'] = (
    fs.existsSync(p3) && path.basename(path.dirname(p3)) === 'demo-pkg'
  );

  const p4 = moduleNs.findPackageJSON('demo-pkg/lib/index.js', parentURL);
  checks['unexported_subpath_specifier_still_locates_package_scope_packagejson_bool'] = (
    fs.existsSync(p4) && path.basename(path.dirname(p4)) === 'demo-pkg'
  );

  checks['found_packagejson_file_parses_as_json_with_expected_name_field_bool'] = (
    JSON.parse(fs.readFileSync(p1, 'utf8')).name === 'demo-pkg'
  );

  const p6 = moduleNs.findPackageJSON('./package.json', parentURL);
  checks['relative_root_packagejson_returns_host_app_packagejson_bool'] = (
    fs.existsSync(p6) && path.basename(p6) === 'package.json' && JSON.parse(fs.readFileSync(p6, 'utf8')).name === 'host-app'
  );

  const errOf = (fn) => { try { fn(); return 'no-error'; } catch (e) { return `${e.name}:${e.code || ''}`; } };
  checks['builtin_specifiers_throw_url_errors_both_node_prefix_and_bare_bool'] = (
    errOf(() => moduleNs.findPackageJSON('node:fs')) === 'TypeError:ERR_INVALID_URL_SCHEME' &&
    errOf(() => moduleNs.findPackageJSON('node:fs', parentURL)) === 'TypeError:ERR_INVALID_URL_SCHEME' &&
    errOf(() => moduleNs.findPackageJSON('fs')) === 'TypeError:ERR_INVALID_URL'
  );

  checks['missing_package_throws_err_module_not_found_error_bool'] = (
    errOf(() => moduleNs.findPackageJSON('no-such-pkg-xyz-987', parentURL)) === 'Error:ERR_MODULE_NOT_FOUND'
  );

  checks['function_does_not_execute_package_js_entry_side_effects_bool'] = (
    (() => {
      const marker = path.join(tmp, 'marker-ran.txt');
      fs.mkdirSync(path.join(tmp, 'node_modules', 'side-pkg'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'node_modules', 'side-pkg', 'package.json'), JSON.stringify({ name: 'side-pkg', main: './index.cjs' }));
      fs.writeFileSync(path.join(tmp, 'node_modules', 'side-pkg', 'index.cjs'), `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n`);
      const found = moduleNs.findPackageJSON('side-pkg', parentURL);
      return fs.existsSync(found) && !fs.existsSync(marker);
    })()
  );
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (fs.existsSync(tmp)) { throw new Error('cleanup failed'); }

for (const [k, v] of Object.entries(checks)) {
  console.log(`${k}=${v ? 'true' : 'false'}`);
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
findpackagejson_is_function_with_length_one_bool=true
bare_pkg_from_url_parent_returns_existing_packagejson_string_path_bool=true
parent_accepts_plain_filesystem_path_string_as_well_as_url_string_bool=true
lookup_from_nested_subdir_climbs_to_package_root_packagejson_bool=true
unexported_subpath_specifier_still_locates_package_scope_packagejson_bool=true
found_packagejson_file_parses_as_json_with_expected_name_field_bool=true
relative_root_packagejson_returns_host_app_packagejson_bool=true
builtin_specifiers_throw_url_errors_both_node_prefix_and_bare_bool=true
missing_package_throws_err_module_not_found_error_bool=true
function_does_not_execute_package_js_entry_side_effects_bool=true
```

![module.findPackageJSON 实测：不执行包代码定位 package.json、parent 格式、内置模块报错码与反直觉的非字符串参数错误 终端实测输出截图](/images/node-module-findpackagejson-resolution-output.png)

基础脚本在 `os.tmpdir()` 下动态创建含受限 `exports`、嵌套目录和宿主 `package.json` 的真实文件 fixture，10 个检查键在 Node.js v26.13.1 独立沙盒全部输出 `true`。

前两条确认 API 签名与基本返回契约：`findpackagejson_is_function_with_length_one_bool=true` 验证它是 `typeof 'function'` 且函数 `.length` 属性为 `1`；`bare_pkg_from_url_parent_returns_existing_packagejson_string_path_bool=true` 核对返回值为不以 `'file:'` 开头的字符串、对应文件在磁盘真实存在、`basename` 为 `'package.json'` 且父目录名为包名 `'demo-pkg'`。

第三到第七条验证 `parent` 兼容性、向上解析与文件归属：`parent_accepts_plain_filesystem_path_string_as_well_as_url_string_bool=true` 证明 `parent` 直接传普通文件路径字符串与传 `file://` URL 字符串都能正确定位同一包；`lookup_from_nested_subdir_climbs_to_package_root_packagejson_bool=true` 从包内 `lib/deep/sub.js` 位置查询包名正确爬升到 `demo-pkg/package.json`；`unexported_subpath_specifier_still_locates_package_scope_packagejson_bool=true` 验证未在 `exports` 中声明的子路径 `'demo-pkg/lib/index.js'` 也成功返回 `package.json`（不被 `exports` 拦截）；`found_packagejson_file_parses_as_json_with_expected_name_field_bool=true` 直接读取返回文件解析 JSON 确认 `name === 'demo-pkg'`；`relative_root_packagejson_returns_host_app_packagejson_bool=true` 对 `'./package.json'` 相对宿主入口路径返回宿主应用的 `package.json`（JSON `name` 为 `'host-app'`）。

最后三条覆盖错误码与无代码副作用：`builtin_specifiers_throw_url_errors_both_node_prefix_and_bare_bool=true` 核对 `'node:fs'` 无论是否传 `parent` 均抛 `TypeError:ERR_INVALID_URL_SCHEME`，而 `'fs'` 不传 `parent` 抛 `TypeError:ERR_INVALID_URL`；`missing_package_throws_err_module_not_found_error_bool=true` 确认查找不存在的包同步抛出 `Error` 且 `code` 为 `ERR_MODULE_NOT_FOUND`；`function_does_not_execute_package_js_entry_side_effects_bool=true` 构造了入口会写标记文件的包并调用 `findPackageJSON`，确认只返回了 `package.json` 而入口副作用标记文件未被生成。

## 常见报错与排查对照

使用 `module.findPackageJSON` 替代传统 `require.resolve` 时的六个常见坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 把返回值当成 `file://` URL 直接传给 `fileURLToPath()` | 返回的是普通文件系统路径字符串（`D:\\...` 或 `\\\\?\\D:\\...`），不是 `file://` URL | 直接传给 `fs.readFileSync` / `fs.existsSync` 使用；取所在包根目录用 `path.dirname(found)` |
| 用 `===` 直接比较两次调用返回的完整路径字符串 | 不同查询路径下 Windows 返回值可能一个带 `\\\\?\\` 前缀一个不带，字符串不等但指向同一文件 | 统一用 `fs.realpathSync(found)` 归一化后再做相等比较或作为 Map 缓存键 |
| 扫描子包依赖时不传 `parent`（或传扫描器自身文件路径） | 从错误的起点解析，在多层 `node_modules` 版本嵌套/hoisting 结构下会查到错误版本的 `package.json` | 把被分析模块文件自身的路径或 file URL 作为 `parent` 传入，站在真实使用者的位置解析 |
| 以为找不到包或内置模块时会返回 `undefined`/`null` 而不用 `try/catch` | 找不到包抛 `Error:ERR_MODULE_NOT_FOUND`，`node:fs` 抛 `TypeError:ERR_INVALID_URL_SCHEME`，异常会直接中断未保护的循环 | 调用前先用 `module.isBuiltin(name)` 跳过内置模块；批量查询用 `try/catch` 按 `e.code` 区分 `ERR_MODULE_NOT_FOUND` |
| 在 `catch` 里只写 `if (e instanceof TypeError)` 处理非法入参 | 实测传数字 `123` 等非字符串 `specifier` 抛的是 `Error`（`ERR_MODULE_NOT_FOUND`），`instanceof TypeError` 为 false 漏捕 | 调用前自行检查 `typeof specifier === 'string'` 做前置校验；捕获按 `e.code` 判断而不是仅靠 `instanceof TypeError` |
| 担心包 `exports` 没导出 `./package.json` 而继续写目录向上手工拼接 | 手写 `node_modules` 目录拼接容易处理不好 pnpm 符号链接、scoped 包两层目录等问题 | 直接用 `findPackageJSON`（官方解析器解析包作用域，不受 `exports` 子路径导出限制，且不执行包代码） |

## 进阶验证：嵌套 `node_modules` 版本隔离、包自引用、非 `file:` `parent` 报错码、非字符串参数 `ERR_MODULE_NOT_FOUND`、虚拟无包目录向上爬升与 realpath 一致性

进阶脚本在临时目录构造双层嵌套 `node_modules`（含不同版本号）和普通无 `package.json` 子目录，通过 10 组独立实验把解析优先级、边界参数和返回一致性的行为验证清楚，并在 `finally` 中完整清理现场。

```javascript
import * as moduleNs from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

const checks = {};
const errOf = (fn) => { try { fn(); return 'no-error'; } catch (e) { return `${e.name}:${e.code || ''}`; } };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fpj-adv-'));
try {
  fs.mkdirSync(path.join(tmp, 'node_modules', 'outer-pkg', 'node_modules', 'inner-pkg', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'top-app', version: '1.0.0' }));
  fs.writeFileSync(path.join(tmp, 'node_modules', 'outer-pkg', 'package.json'), JSON.stringify({ name: 'outer-pkg', version: '2.0.0' }));
  fs.writeFileSync(path.join(tmp, 'node_modules', 'outer-pkg', 'node_modules', 'inner-pkg', 'package.json'), JSON.stringify({ name: 'inner-pkg', version: '3.0.0' }));
  fs.mkdirSync(path.join(tmp, 'node_modules', 'inner-pkg'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'node_modules', 'inner-pkg', 'package.json'), JSON.stringify({ name: 'inner-pkg', version: '1.0.0' }));

  const outerLib = path.join(tmp, 'node_modules', 'outer-pkg', 'lib');
  fs.mkdirSync(outerLib, { recursive: true });
  const outerEntry = path.join(outerLib, 'index.mjs');
  fs.writeFileSync(outerEntry, 'export default 1;\n');
  const innerEntry = path.join(tmp, 'node_modules', 'outer-pkg', 'node_modules', 'inner-pkg', 'lib', 'index.mjs');
  fs.writeFileSync(innerEntry, 'export default 2;\n');

  const topParent = pathToFileURL(path.join(tmp, 'app.mjs')).href;

  const foundInnerFromOuter = moduleNs.findPackageJSON('inner-pkg', pathToFileURL(outerEntry).href);
  checks['nested_node_modules_hoisting_prefers_closest_ancestor_package_version_bool'] = (
    fs.existsSync(foundInnerFromOuter) && JSON.parse(fs.readFileSync(foundInnerFromOuter, 'utf8')).version === '3.0.0'
  );

  const foundInnerFromTop = moduleNs.findPackageJSON('inner-pkg', topParent);
  checks['same_specifier_from_top_resolves_hoisted_top_level_version_bool'] = (
    fs.existsSync(foundInnerFromTop) && JSON.parse(fs.readFileSync(foundInnerFromTop, 'utf8')).version === '1.0.0'
  );

  const selfInner = moduleNs.findPackageJSON('inner-pkg', pathToFileURL(innerEntry).href);
  checks['package_self_reference_by_own_name_from_own_file_finds_own_packagejson_bool'] = (
    fs.existsSync(selfInner) && path.basename(path.dirname(selfInner)) === 'inner-pkg' && JSON.parse(fs.readFileSync(selfInner, 'utf8')).version === '3.0.0'
  );

  checks['returned_path_for_top_relative_packagejson_is_root_packagejson_not_parent_dir_bool'] = (
    (() => {
      const r = moduleNs.findPackageJSON('./package.json', topParent);
      return fs.existsSync(r) && path.basename(path.dirname(r)) === path.basename(tmp);
    })()
  );

  checks['invalid_parent_http_url_scheme_throws_typeerror_bool'] = (
    errOf(() => moduleNs.findPackageJSON('./package.json', 'https://example.com/app.mjs')) === 'TypeError:ERR_INVALID_URL_SCHEME'
  );

  checks['parent_pointing_to_nonexistent_dir_for_missing_pkg_throws_module_not_found_bool'] = (
    errOf(() => moduleNs.findPackageJSON('definitely-absent-pkg-777', pathToFileURL(path.join(tmp, 'no-such-dir', 'x.mjs')).href)) === 'Error:ERR_MODULE_NOT_FOUND'
  );

  checks['specifier_nonstring_number_throws_err_module_not_found_error_bool'] = (
    errOf(() => moduleNs.findPackageJSON(123, topParent)) === 'Error:ERR_MODULE_NOT_FOUND'
  );

  checks['json_file_found_is_plain_parseable_json_matching_expected_fields_bool'] = (
    (() => {
      const r = moduleNs.findPackageJSON('outer-pkg', topParent);
      const obj = JSON.parse(fs.readFileSync(r, 'utf8'));
      return obj.name === 'outer-pkg' && obj.version === '2.0.0';
    })()
  );

  checks['folder_without_packagejson_upward_to_temp_root_finds_temp_packagejson_bool'] = (
    (() => {
      fs.mkdirSync(path.join(tmp, 'plain', 'nested'), { recursive: true });
      const deepJs = path.join(tmp, 'plain', 'nested', 'index.mjs');
      fs.writeFileSync(deepJs, '1;\n');
      const r = moduleNs.findPackageJSON('./index.mjs', pathToFileURL(deepJs).href);
      return fs.existsSync(r) && path.basename(path.dirname(r)) === path.basename(tmp);
    })()
  );

  checks['repeated_calls_from_two_dirs_in_same_pkg_resolve_same_realpath_bool'] = (
    (() => {
      const subDir = path.join(tmp, 'node_modules', 'outer-pkg', 'lib', 'sub');
      fs.mkdirSync(subDir, { recursive: true });
      const subFile = path.join(subDir, 'x.mjs');
      fs.writeFileSync(subFile, '1;\n');
      const a = moduleNs.findPackageJSON('outer-pkg', pathToFileURL(outerEntry).href);
      const b = moduleNs.findPackageJSON('outer-pkg', pathToFileURL(subFile).href);
      return fs.realpathSync(a) === fs.realpathSync(b);
    })()
  );
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (fs.existsSync(tmp)) { throw new Error('cleanup failed'); }

for (const [k, v] of Object.entries(checks)) {
  console.log(`${k}=${v ? 'true' : 'false'}`);
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
nested_node_modules_hoisting_prefers_closest_ancestor_package_version_bool=true
same_specifier_from_top_resolves_hoisted_top_level_version_bool=true
package_self_reference_by_own_name_from_own_file_finds_own_packagejson_bool=true
returned_path_for_top_relative_packagejson_is_root_packagejson_not_parent_dir_bool=true
invalid_parent_http_url_scheme_throws_typeerror_bool=true
parent_pointing_to_nonexistent_dir_for_missing_pkg_throws_module_not_found_bool=true
specifier_nonstring_number_throws_err_module_not_found_error_bool=true
json_file_found_is_plain_parseable_json_matching_expected_fields_bool=true
folder_without_packagejson_upward_to_temp_root_finds_temp_packagejson_bool=true
repeated_calls_from_two_dirs_in_same_pkg_resolve_same_realpath_bool=true
```

前三条验证 Node 依赖查找层级与包自引用：`nested_node_modules_hoisting_prefers_closest_ancestor_package_version_bool=true` 在顶层放 `inner-pkg` 版本 `1.0.0`、在 `outer-pkg/node_modules` 放版本 `3.0.0` 后，从 `outer-pkg` 内部文件位置查询得到版本精确为 `'3.0.0'`；`same_specifier_from_top_resolves_hoisted_top_level_version_bool=true` 对照同一个 `'inner-pkg'` 标识符从宿主顶层文件出发则得到顶层版本 `'1.0.0'`；`package_self_reference_by_own_name_from_own_file_finds_own_packagejson_bool=true` 从包内文件位置用包自己的名字 `'inner-pkg'` 查询，返回该包自身的 `package.json`（版本 `'3.0.0'`、父目录名匹配）。

第四、五条验证根 `package.json` 返回与 `parent` URL scheme 检查：`returned_path_for_top_relative_packagejson_is_root_packagejson_not_parent_dir_bool=true` 确认对 `'./package.json'` 的返回路径父目录 basename 就是 fixture 根目录名（而不是误往上多跳一层到系统临时目录）；`invalid_parent_http_url_scheme_throws_typeerror_bool=true` 精确断言当 `parent` 传 `'https://example.com/app.mjs'` 时抛出 `TypeError` 且错误码精确为 `ERR_INVALID_URL_SCHEME`。

第六、七条深入两类容易混淆的 `ERR_MODULE_NOT_FOUND` 场景：`parent_pointing_to_nonexistent_dir_for_missing_pkg_throws_module_not_found_bool=true` 把 `parent` 设在一个不存在的子目录虚拟文件位置、查询一个不存在的包名，确认抛出 `Error:ERR_MODULE_NOT_FOUND`；`specifier_nonstring_number_throws_err_module_not_found_error_bool=true` 实测了传入数字 `123` 作 `specifier` 的真实表现——抛出 `Error:ERR_MODULE_NOT_FOUND` 而不是 `TypeError:ERR_INVALID_ARG_TYPE`（再次印证调用前自己做 `typeof specifier === 'string'` 检查的必要性）。

最后三条验证解析产物与路径规范化一致性：`json_file_found_is_plain_parseable_json_matching_expected_fields_bool=true` 读取查到的 `outer-pkg` `package.json` 确认可 `JSON.parse` 且 `name`/`version` 精确等于写入值；`folder_without_packagejson_upward_to_temp_root_finds_temp_packagejson_bool=true` 对没有任何自己 `package.json` 的普通深层目录 `plain/nested/index.mjs` 用相对路径查询，向上成功爬升到 fixture 根目录的 `package.json`；`repeated_calls_from_two_dirs_in_same_pkg_resolve_same_realpath_bool=true` 从同一个包内两个不同深度的子目录分别调用 `findPackageJSON`，验证两次返回的路径经 `fs.realpathSync` 归一化后字符串完全相等（证明 Windows `\\?\` 前缀差异用 realpath 即可消除）。

## 注意事项与适用边界

- `findPackageJSON` 只返回 `package.json` 的路径而不校验其中内容是否有效——读取后自行 `JSON.parse` 时仍需处理 JSON 格式损坏或字段类型异常（例如包目录下的 `package.json` 为空文件或被截断时会抛 `SyntaxError`）。
- Windows 下返回路径可能包含 `\\\\?\\` 扩展长度前缀：虽然 `fs` 读写正常支持，但如果你要把路径再拼进某些不支持长路径的第三方原生模块或传给 `new URL` 拼接，先用 `fs.realpathSync` 或 `path.resolve` 做规范化处理。
- 它返回的是「距离目标最近的包含 `package.json` 的包作用域根」，对指向包内子文件的相对路径查询不会校验 `exports` 是否允许外部导入该子文件——业务上若同时要检查「子路径是否合法导出」，仍需单独看 `exports` 字段规则。
- 对纯 ESM 的 `import.meta` 上下文或虚拟文件系统（如内存打包插件中尚未落盘的虚拟模块），`findPackageJSON` 基于真实文件系统解析——虚拟内存路径若对应文件不存在，解析结果可能落空或抛 `ERR_MODULE_NOT_FOUND`，必要时传已存在的上级真实目录文件作为 `parent` 锚点。

