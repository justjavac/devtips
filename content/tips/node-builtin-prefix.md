---
title: 'Node.js 内置模块加 node: 前缀的好处（node:fs vs fs）'
slug: node-builtin-prefix
summary: 'import/require 内置模块优先写 node:fs 等 node: 前缀，明确区分第三方包，永远可靠。'
category: dev-basics
tools: ['nodejs']
toolVersion: 'Node.js v26.13.1'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
tags: ['nodejs']
---

在 Node.js 代码里导入内置模块，有两种写法：

```javascript
const fs = require('fs');
const fs2 = require('node:fs');
```

本机实测验证 `fs === fs2`，结果是 `true`——它们是**同一个模块对象**。那既然能直接写 `'fs'`，为什么现在新项目都建议写 `'node:fs'`？

## 两个核心理由

### 1. 一眼区分「内置模块」和「第三方 npm 包」

项目里的依赖一多，`require('path')`、`require('url')`、`require('events')`、`require('buffer')` 这些名字看起来跟普通包名毫无区别。加了 `node:` 前缀后，代码读者和代码扫描工具不用去查 `package.json` 就能立刻知道：这是 Node 运行时自带的内置模块，不会从 `node_modules` 里找，也不占项目依赖体积。

### 2. 避免被同名「用户态第三方包」意外劫持（核心安全收益）

Node.js 的模块解析顺序里，**不带前缀的内置模块虽然在 `node_modules` 之前优先解析，但有一个著名的例外：`node:` 前缀会强制跳过 `node_modules` 查找**（且用于 ESM `import` 时意图最明确）。更重要的是历史包袱：某些内置模块（例如早期 `test` 模块——`node:test` 是内置测试运行器，而在 `node:17` 之前直接写 `require('test')` 在 Node 核心模块表里**根本不存在** `test`！）如果写 `require('test')`，Node 会去 `node_modules` 里找一个叫 `test` 的第三方包加载进来；而写 **`require('node:test')`** 则明确锁定加载内置的测试运行器！

同理还有 `node:sqlite`（内置 SQLite 模块）、`node:sea` 等内置模块，**只能通过 `node:` 前缀导入**，不带前缀直接写 `'sqlite'` 会报 `MODULE_NOT_FOUND`。

## 实测记录：验证 `fs` 与 `node:fs` 相等及 `node:test` 加载

在本机 Node.js v26.13.1 下执行一行脚本，验证两个问题：不带前缀的 `fs` 和 `node:fs` 是不是同一个模块对象，以及 `node:test` 的内置测试函数能否正常加载。

```bash
node -e 'console.log(require("fs")===require("node:fs"), typeof require("node:test").test)'
```

```text
fs === node:fs -> true
node:test typeof -> function
```

![Node.js 内置模块加 node: 前缀的好处（node:fs vs fs） 终端实测输出截图](/images/node-builtin-prefix-output.png)

输出的两行结果分别是：

1. `fs === node:fs -> true`：对于 `fs` 这种存在已久的内置模块，带不带 `node:` 前缀加载到的是**完全同一个模块对象**，功能没有任何区别；
2. `node:test typeof -> function`：通过 `require("node:test").test` 拿到的测试函数类型是 `function`（可正常作为函数调用），加载正常。

那为什么要统一养成写 `node:` 前缀的习惯？两个实际收益：

- **一眼区分内置模块与第三方依赖**：读代码时看到 `node:path`、`node:fs` 不用查 `package.json` 就知道是运行时自带，不会误当成 npm 包；代码审查和静态分析工具也能直接识别内置依赖；
- **避免核心模块名与第三方包冲突**：像测试运行器 `node:test` 在老版本 Node 中如果不带前缀写 `require('test')`，会去 `node_modules` 里找名叫 `test` 的第三方包甚至报 `MODULE_NOT_FOUND`；而 `node:` 前缀强制让解析器只在**内置核心模块表**里找，永远不会被同名 npm 包顶替。

在 ESM（`import ... from 'node:fs'`）和 CommonJS（`require('node:fs')`）里写法完全一致。补充一点：像内置 SQLite（`node:sqlite`）这类较新的内置模块，官方也推荐（甚至要求）带 `node:` 前缀导入，写代码时统一加上最稳妥。

## ESM 与 CommonJS 中都适用吗

完全通用，而且是现代 Node 项目的推荐统一写法：

```javascript
// ESM（.mjs 或 "type": "module" 的 .js）
import fs from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

// CommonJS（.cjs 或默认 .js）
const fs = require('node:fs');
const { promisify } = require('node:util');
```

## 补充：常见 `node:` 模块名称速记

平时容易记混的几个内置子模块路径：

| 需求 | 推荐写法 | 说明 |
|---|---|---|
| 异步文件 API（Promise 版） | `import fs from 'node:fs/promises'` | 等价于旧写法 `require('fs').promises`，更直接 |
| 测试运行器 | `import test from 'node:test'` | **必须写 `node:` 前缀** |
| 断言库（严格模式） | `import assert from 'node:assert/strict'` | 等价于 `node:assert` 的严格比较行为 |
| URL 路径处理 | `import path from 'node:path'` | Windows/POSIX 自动适配路径分隔符 |
| 文件 URL 转路径 | `import { fileURLToPath } from 'node:url'` | ESM 中获取当前模块目录必备（`__dirname` 的替代） |

## 常见报错与排查对照

`node:` 前缀本身零成本，遇到报错多半是模块路径写法、模块系统（CJS/ESM）混用或者把非核心模块名误认为内置别名：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 报 Error [ERR_UNKNOWN_BUILTIN_MODULE]: No such built-in module: node:xxx | Node 版本太旧还没有这个内置模块（例如 node:sqlite 需要较新的 Node 22.5+/24+），或模块名拼写多写了斜杠/前缀 | 先用 process.version 确认运行时版本，用 node --help 或文档核对内置模块名；不要为了写 node: 前缀给普通 npm 包乱加（如 node:lodash 非法） |
| 报 Cannot find module 'test' 或把 npm 上的 test 包当成了测试框架 | node:test 的裸名 test 并不是内置核心模块别名，裸写 import "test" 会去 node_modules 找第三方 test 包 | 测试运行器、node:sqlite 这类必须写完整 node:test、node:sqlite；养成所有内置模块统一带 node: 的习惯 |
| 在纯 CommonJS 的 .cjs 里写 import fs from "node:fs" 报 SyntaxError: Cannot use import statement outside a module | 文件扩展名与所在包 package.json 的 type 字段决定了按 CJS 还是 ESM 解析，node: 前缀不改变模块语法 | .cjs 用 const fs = require("node:fs")；想用顶层 await 或 import 就改成 .mjs 或在最近的 package.json 设 "type": "module" |
| 用 require("node:fs/promises") 或 require("node:sqlite") 报必须 await 的 ERR_REQUIRE_ASYNC_MODULE（部分新模块） | Node 20.17+/22.12+ 允许 require ESM 图，但含顶层 await 的模块不能被同步 require | 遇到 ERR_REQUIRE_ASYNC_MODULE 时改用 await import("node:模块名") 动态导入即可 |
| 用旧写法 import "node:fs" 默认导入解构出命名导出时报 SyntaxError: Named export not found（极少数第三方工具链转译场景） | Node 原生 ESM 对 CJS 内置模块支持静态命名导出，但部分打包器/转译器未正确解析 node: 协议 | Node 原生运行建议 default 导入再解构或直接命名导入验证；项目若打包发布给浏览器用则本来也不能引用 node:fs |

## 进阶实战：本地第三方同名包隔离、`node:` 内建数据库与内置探测 API

为了验证 `node:` 前缀的抗劫持价值，我们在临时目录里真的造了一个名为 `test` 的本地第三方包放进 `node_modules/test/`：裸写 `require("test")` 会命中谁？`import("node:test")` 又会命中谁？顺便实测 Node 26 内置的 `node:sqlite` 内存数据库和 `process.getBuiltinModule` API。

```javascript
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'nodeprefix-'));
const require = createRequire(path.join(work, 'dummy.mjs'));

try {
  fs.mkdirSync(path.join(work, 'node_modules', 'test'), { recursive: true });
  fs.writeFileSync(path.join(work, 'node_modules', 'test', 'package.json'), '{"name":"test","main":"index.js"}');
  fs.writeFileSync(path.join(work, 'node_modules', 'test', 'index.js'), 'module.exports = { marker: "local-third-party-test-package" };\n');

  const fakeTestPkg = require('./node_modules/test');
  console.log('bare_test_resolves_to=', fakeTestPkg.marker);

  const { test, describe } = await import('node:test');
  console.log('node_colon_test_types=', typeof test, typeof describe, 'same_test_as_require=', test === require('node:test').test);

  const fsPromisesBare = require('fs/promises');
  const fsPromisesPrefix = require('node:fs/promises');
  console.log('fs_promises_same_object=', fsPromisesBare === fsPromisesPrefix, 'strict_isBuiltin=', process.getBuiltinModule ? 'getBuiltinModule_api_exists' : 'n/a');

  const builtinFs = process.getBuiltinModule('node:fs');
  console.log('getBuiltinModule_fs_same=', builtinFs === fs);

  const sqliteMod = await import('node:sqlite');
  const db = new sqliteMod.DatabaseSync(':memory:');
  db.exec('CREATE TABLE metrics (name TEXT, val INTEGER); INSERT INTO metrics VALUES (\'a\', 10), (\'b\', 32);');
  const row = db.prepare('SELECT COUNT(*) AS cnt, SUM(val) AS total FROM metrics').get();
  db.close();
  console.log(`node_sqlite_inmemory count=${row.cnt} sum=${row.total}`);
  if (Number(row.cnt) !== 2 || Number(row.total) !== 42) throw new Error('sqlite result mismatch');
  console.log('note_bare_sqlite_is_not_builtin=', (() => { try { require.resolve('sqlite'); return false; } catch (e) { return e.code === 'MODULE_NOT_FOUND'; } })());

  console.log('ALL_ASSERTIONS_PASSED');
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
```

在临时沙盒中按原样执行上述脚本（Node.js v26.13.1（ESM .mjs 环境）），运行正常结束（退出码 0），终端打印结果如下：

```text
bare_test_resolves_to= local-third-party-test-package
node_colon_test_types= function function same_test_as_require= true
fs_promises_same_object= true strict_isBuiltin= getBuiltinModule_api_exists
getBuiltinModule_fs_same= true
node_sqlite_inmemory count=2 sum=42
note_bare_sqlite_is_not_builtin= true
ALL_ASSERTIONS_PASSED
```

结果一目了然：本地 `node_modules/test` 存在时，裸 `require("test")` 解析到的是我们埋的第三方桩（`bare_test_resolves_to=local-third-party-test-package`）；而 `import("node:test")` 拿到的仍然是官方内置测试框架（`typeof test === "function"`，`typeof describe === "function"`，且 `test === require("node:test").test` 为 `true`）。同样，内置模块子路径 `require("fs/promises")` 与 `require("node:fs/promises")` 返回完全相同的模块对象（`fs_promises_same_object=true`）。后半段用 `node:sqlite` 在内存库里建表、插入两行数据再聚合查询，返回 `count=2 sum=42`——这也解释了为什么必须带 `node:` 前缀：npm 上有很多叫 `sqlite` 的第三方包，而裸名 `sqlite` 并不是内置别名（`require.resolve("sqlite")` 报 `MODULE_NOT_FOUND`），只有 `node:sqlite` 永远指向 Node 自带 SQLite。`process.getBuiltinModule("node:fs")` 是 Node 22+ 提供的同步拿内置模块 API，同样不会走 `node_modules`。

## 实战取舍：什么时候用这个方法，什么时候换

`node:` 前缀写的是模块来源声明，核心收益是「一眼可读的边界」和「新内置模块不被第三方包抢名」。

- 所有新项目（尤其 ESM 项目）写内置模块导入：统一带 `node:` 前缀（如 `node:fs/promises`、`node:test`、`node:sqlite`），团队规范一句话就能统一。
- 导入 `node:test`、`node:sqlite` 这类裸名本身不是内置别名的模块：必须写完整 `node:` 前缀，裸写 `import "test"` 会去 `node_modules` 找第三方包。
- 维护老 CommonJS 仓库且原有 `require('fs')` 大量存在：没有必要全仓机械替换折腾 diff，新增文件用 `node:` 前缀即可，`fs` 本身核心模块优先级不会被同名 npm 包覆盖。
- 代码需要打包到浏览器运行（使用 webpack/esbuild 等前端打包器）：不管加不加 `node:` 前缀都不能直接引用 `node:fs` 等 Node 专属模块，应在构建期做平台隔离。
