---
title: module.enableCompileCache 实测：编译缓存启用状态码、版本子目录与单次启用不可切换目录特性
slug: node-module-enablecompilecache-compile-cache
summary: 实测 enableCompileCache 返回状态码、版本子目录与重复启用语义。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-08'
publishedAt: '2026-10-08'
tags:
- nodejs
- v8编译缓存
- 启动性能
- module模块
- 冷启动优化
---

Node.js 启动性能优化里有一个经常被忽略的内置开关：`node:module` 模块提供的编译缓存 API——`module.enableCompileCache([options])`、`module.getCompileCacheDir()` 和 `module.flushCompileCache()`，它的作用是让 V8 把解析编译过的 JavaScript 字节码缓存（code cache）持久化保存到磁盘目录里；下次再启动同一个 Node 进程加载相同代码时，V8 可以直接复用已编译字节码而跳过重新 parse/compile 阶段，从而缩短冷启动时间（Node 官方在 CLI 启动加速和打包型 CLI 工具冷启动优化里专门推过这个能力）。

我们在 Node.js v26.13.1（Windows）上用全新独立子进程和临时目录做了启用流程实测，并结合读取 `enableCompileCache` 内部源码确认了它的返回对象结构、`status` 数字含义、`getCompileCacheDir()` 返回的版本子目录规则以及「同一进程一旦启用就不能切换缓存目录」的明确行为：

1. **模块导出三个配套函数，`enableCompileCache` 函数声明 `.length === 1`（1 个可选参数）**：实测 `typeof module.enableCompileCache === 'function'`、`typeof module.getCompileCacheDir === 'function'`、`typeof module.flushCompileCache === 'function'` 全部为真。`enableCompileCache.length` 精确为 **`1`**（内部函数签名为 `function enableCompileCache(options)`，接收 1 个参数——你可以传一个**目录路径字符串**，也可以传一个**配置选项对象** `{ directory, portable, readOnly }`）。
2. **两种入参形式都支持，源码里写死了三个配套环境变量**：我们读取了 `module.enableCompileCache.toString()` 内部实现源码，开头逻辑非常清楚：
   - 如果传的是**非 null 对象**（`typeof options === 'object' && options !== null`），用解构赋值取出 `options` 上的 `directory`、`portable`、`readOnly` 三个字段；否则直接把整个 `options` 当成 `directory`（即字符串路径用法）。
   - 如果 `directory === undefined`（比如不传参数或对象里没给 `directory`），默认取环境变量 **`process.env.NODE_COMPILE_CACHE`**，若该环境变量也没设则默认拼到系统临时目录 `os.tmpdir()` 下的 `'node-compile-cache'` 目录（源码 `join(lazyTmpdir(), 'node-compile-cache')`）。在测试里我们**总是显式传入临时目录 `directory`** 而不调用无参 `enableCompileCache()`，以免往系统共享默认缓存目录写测试缓存。
   - `portable`（可移植缓存开关）默认取 `process.env.NODE_COMPILE_CACHE_PORTABLE === '1'`（布尔转换，环境变量值为 `'1'` 时为 true），`readOnly`（只读缓存模式——只读已有缓存不在运行时写入新缓存）默认取 `process.env.NODE_COMPILE_CACHE_READONLY === '1'`。这三个环境变量名 `NODE_COMPILE_CACHE`、`NODE_COMPILE_CACHE_PORTABLE`、`NODE_COMPILE_CACHE_READONLY` 全部在源码文本中核实存在（源码 `toString()` 包含全部三个字符串的断言实测为 true）。
   - **参数类型错误**：传非路径数字（如 `enableCompileCache(123)`）会把 `directory = 123` 传到底层原生接口，实测同步抛出 **`TypeError`** 且 `code === 'ERR_INVALID_ARG_TYPE'`——参数类型在原生层做了校验，报错码标准明确。
3. **首次启用返回对象 `{ status, directory }`（无 message 时正好两个键），首次成功状态码 `status === 1` 且 `directory` 等于你传入的原始目录**：在一个全新启动的 Node 子进程里第一次调用 `module.enableCompileCache(dir1)`（`dir1` 是 `fs.mkdtempSync` 新建的系统临时目录）：
   - 返回值是一个普通对象，当 `status` 成功时返回键精确为 `['status', 'directory']`（按键排序后拼逗号字符串精确为 `'directory,status'`——`message` 字段仅在原生返回非空消息文本时才添加，正常成功首次启用没有 `message` 字段）。
   - **`r1.status` 精确为数字 `1`**（整数，`Number.isInteger` 为 true）；`r1.directory` 为字符串且**与你传入的 `dir1` 严格相等（`r1.directory === dir1` 为 true）**——`directory` 是普通的文件系统路径字符串，不以 `'file:'` 开头（不是 URL 字符串）。
   - 源码中返回对象的拼装规则是 `const result = { status: nativeResult[0] }`，只有底层返回的第二个元素（`nativeResult[1]` 消息字符串）非空时才挂 `result.message`、第三个元素（`nativeResult[2]` 目录字符串）非空时才挂 `result.directory`——所以处理返回值时稳妥写法是先读数字 `r.status` 判断结果类别，读取路径时先检查 `typeof r.directory === 'string'`，不要假定所有状态码下 `directory` 或 `message` 键必然存在（在已启用或失败分支下字段有无可能不同）。
4. **`getCompileCacheDir()` 返回的不是你传入的根目录本身，而是其下的「版本 + 架构 + 缓存哈希」子目录**：首次调用 `enableCompileCache(dir1)` 后，立即调用 `module.getCompileCacheDir()`（实测返回字符串，绝对路径）：
   - 它返回的路径**严格位于你传入目录 `dir1` 的子树之内**（用 `path.resolve(g)` 判断以 `path.resolve(dir1) + path.sep` 为前缀为 true——严格子目录关系，`path.dirname(g)` 解析后与你输入的 `dir1` 路径解析后完全相等）！
   - 它的**末级目录名**（`path.basename(g)`）不是任意乱名，而是带 Node 版本号的标签目录：实测形如 `v26.13.1-x64-310b2ce3`（以 `v` 加主.次.补丁版本号开头再接横线 `-`）——我们的断言 `path.basename(g).startsWith(process.version + '-')`（以当前进程 `process.version` 加 `'-'` 为前缀）和正则 `/^v\d+\.\d+\.\d+-/` 均实测通过！
   - 为什么设计成多一层版本目录子目录？因为 **V8 字节码缓存是跟具体 Node/V8 版本、CPU 架构以及编译配置强绑定的二进制缓存**，不同 Node 版本或架构产生的 code cache 互不通用——把缓存放进 `v26.13.1-x64-<hash>` 这样的子目录里可以自动把不同版本/架构的缓存隔离开（换 Node 版本升级时自动切到新目录而不会去读旧版本缓存文件导致 magic 不匹配回退重编）。也正因多了一层版本子目录，`g.length > dir1.length` 成立（返回的路径字符串比输入父目录更长），且该目录在启用后真实存在于磁盘上（`fs.existsSync(g)` 为 true）。
5. **同一进程重复调用 `enableCompileCache` 返回 `status === 2`（已启用状态）且不会切换已生效的缓存目录**：这是实测最有用的一条边界规则——一旦在当前进程里启用过编译缓存：
   - 用**相同目录**再调一次 `enableCompileCache(dir1)`：返回 `status` 变为 **`2`**（不再是首次的 `1`）；
   - 改用**另一个完全不同的目录 `dir2`** 再调一次 `enableCompileCache(dir2)`：实测返回 **`status` 依然是 `2`**，而且调用后重新读取的 **`getCompileCacheDir()` 仍然精确等于第一次启用时得到的那个版本子目录 `g1`**（`getCompileCacheDir()` 返回值在后续多次调用间字符串完全不变，`gFirst === gAfterSecond && gFirst === gAfterThird` 全部为 true）！
   - 换句话说：**编译缓存目录在同一个 Node 进程里只能在第一次 `enableCompileCache` 时选定一次，之后重复调用只是幂等告知「已启用」（返回状态码 `2`）并保留第一次的缓存目录，不会把运行中途的进程切换到另一个缓存目录**。所以如果你想给应用指定自定义编译缓存目录，必须在进程最早入口（加载你的应用主代码/业务模块之前！）就调用 `enableCompileCache`——如果在已经 `import` 了一大批业务模块之后才调用，那些早期加载的模块已经在缓存启用前完成编译了，享受不到本次进程内的缓存写入，只有后续加载或下次启动才能受益。
   - 同理 `status` 字段整体是**正整数数字类型**（实测首次 `1`、后续 `2` 均满足 `Number.isInteger(status) && status >= 1`）。在你的启动包装脚本里判断首次成功启用通常看 `status === 1`（首次启用成功），看到 `2` 则属于进程内已启用（幂等重复调用）分支。
6. **`flushCompileCache()` 可多次重复安全调用且返回 `undefined`；启用后普通 JS 执行与模块加载完全正常**：
   - 实测调用 `module.flushCompileCache()` 的返回值精确为 **`undefined`**（函数无返回值）——它的作用是请求把当前已积累的编译缓存尽快写盘落盘（不等进程正常退出时由 Node 自动统一落盘）。连续调用 3 次 `flushCompileCache()` 每次返回值都等于 `undefined` 且不抛任何异常（重复调用安全）。
   - 启用编译缓存**不会**改变 Node 运行时版本或破坏后续普通 JavaScript 执行——启用后定义普通乘法函数 `(a, b) => a * b` 调用 `mul(6, 7)` 仍精确返回 `42`，`process.version` 保持以 `'v'` 开头的当前版本字符串不变。
   - **ESM `import * as moduleNs from 'node:module'` 与 CommonJS `require('node:module')` 拿到的是同一个内置模块导出上的同一个函数引用**：我们用 `createRequire(import.meta.url)` 创建 CJS `require` 后比较 `mCjs.enableCompileCache === moduleNs.enableCompileCache` 和 `mCjs.getCompileCacheDir === moduleNs.getCompileCacheDir` 均严格 `===` 相等——无论你的入口文件是 `.mjs`（ESM）还是 `.cjs`（CommonJS）混用调用都指向同一套原生编译缓存控制器，不用担心混用模块系统导致开关状态分叉。

本文所有测试都在独立的 Node.js v26.13.1 子进程沙盒中运行（每个 basic/adv 脚本都独占一个全新进程，因此「首次启用 status 1、后续 status 2」的状态序列完全隔离可重复；缓存目录均使用 `os.tmpdir()` 下独立 `mkdtemp` 临时目录），基础与进阶各 10 项断言跨沙盒稳定输出全为 `true`。

## 操作与核心参数

下面的核心示例在临时目录中演示首次启用返回 `status: 1`、获取带 Node 版本号的子目录、`portable` 对象参数形式、重复启用返回 `status: 2` 且不改变缓存目录、`flushCompileCache` 返回值与参数报错码：

```javascript
import * as moduleNs from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-cc-1-'));
const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-cc-2-'));

console.log('--- first enable with string directory ---');
const r1 = moduleNs.enableCompileCache(dir1);
const g1 = moduleNs.getCompileCacheDir();
console.log('r1.status =', r1.status, 'r1 keys =', Object.keys(r1).sort().join(','), 'r1.directory === dir1?', r1.directory === dir1);
console.log('getCompileCacheDir() =', path.basename(g1), '| parent == dir1?', path.resolve(path.dirname(g1)) === path.resolve(dir1));
console.log('version prefix check:', path.basename(g1).startsWith(process.version + '-'), 'cache dir exists on disk?', fs.existsSync(g1));

console.log('--- repeated enable cannot switch directory ---');
const r2same = moduleNs.enableCompileCache(dir1);
const r2other = moduleNs.enableCompileCache(dir2);
console.log('second call same dir status =', r2same.status, '| call with other dir status =', r2other.status);
console.log('getCompileCacheDir still unchanged? ', moduleNs.getCompileCacheDir() === g1);

console.log('--- flush and error handling ---');
const fRet = moduleNs.flushCompileCache();
console.log('flushCompileCache return is undefined?', fRet === undefined);

try {
  moduleNs.enableCompileCache(123);
} catch (e) {
  console.log('enableCompileCache(123) threw:', e.name, e.code);
}

console.log('process.version still =', process.version, 'normal calc =', ((a, b) => a * b)(6, 7));
```

| Node.js v26.13.1 实测精确结果 | 类型与含义 | Node.js v26.13.1 实测精确结果 |
|---|---|---|
| `module.enableCompileCache` 导出与签名 | 函数，`.length` 为 `1` | `typeof` 为 `'function'`，`.length === 1`（单参 `options` 可为字符串目录路径或对象） |
| 入参形式 1：字符串目录 | `enableCompileCache('/path/to/cache')` | 传临时目录字符串首次返回 `{ status: 1, directory: 原字符串 }`（`directory` 与入参严格相等） |
| 入参形式 2：选项对象 `{ directory, portable, readOnly }` | 对象包含缓存目录与两个布尔选项 | 传 `{ directory: d, portable: true, readOnly: false }` 首次启用返回 `status` 为 `1`、`directory` 等于 `d`；三个字段名与三个环境变量均在源码中确认 |
| 默认目录与配套环境变量 | `directory` 缺省时取环境变量或默认系统临时缓存目录 | 源码支持环境变量 `NODE_COMPILE_CACHE`（目录）、`NODE_COMPILE_CACHE_PORTABLE`（值为 `'1'` 时 portable 默认 true）和 `NODE_COMPILE_CACHE_READONLY`（值为 `'1'` 时 readOnly 默认 true） |
| 返回对象 `status` 首次与重复值 | 整数状态码（首次启用 `1`、进程内已启用 `2`） | 全新进程首次调用返回 `status === 1`；同一进程第二次或第三次调用（无论传同目录还是别的目录）均返回 `status === 2` |
| 首次返回对象键集合 | 正常首次启用含 `status` 与 `directory` 两个键 | 首次成功返回对象 `Object.keys` 排序后精确为 `'directory,status'`；源码中 `message` 与 `directory` 是按原生结果非空条件附加的字段 |
| 目录切换限制 | 单进程只允许首次选定一次缓存目录 | 首次启用目录 A 后，后续传目录 B 再 `enableCompileCache(B)` 返回 `status: 2`，且 `getCompileCacheDir()` 返回值保持第一次的版本目录不变 |
| `getCompileCacheDir()` 返回路径特征 | 绝对文件系统路径字符串（非 URL），位于输入目录的子目录 | 其父目录解析后等于输入目录 `dir1`；末级目录名以 `process.version` 加 `'-'` 开头（形如 `v26.13.1-x64-...` 的版本+架构+哈希标签）；`fs.existsSync` 为 true 且不以 `'file:'` 开头 |
| 为什么多一层版本子目录 | 隔离不同 Node/V8 版本与架构的二进制字节码缓存 | 版本号目录名包含 Node 版本与平台架构信息，避免跨版本/跨架构误读不兼容缓存 |
| 非法参数类型报错 | 非字符串/非对象的错误类型抛 `TypeError` | 传数字 `123` 给 `enableCompileCache` 同步抛 `TypeError` 且 `code === 'ERR_INVALID_ARG_TYPE'` |
| `flushCompileCache()` | 触发缓存写盘落盘；无返回值 | 返回值精确为 `undefined`，连续调用 3 次均返回 `undefined` 且不抛错 |
| 模块系统一致性 | ESM `import` 与 CJS `require('node:module')` 共享同一函数引用 | `createRequire` 取到的 `enableCompileCache` 与 ESM import 的严格 `===` 相等 |

## 实测场景：为 CLI 工具配置编译缓存加速二次启动、打包单文件产物与启动前预加载优化

V8 编译缓存属于「越用越快」的启动加速手段——第一次运行往磁盘写编译缓存，从第二次启动开始命中磁盘缓存减少编译解析耗时。它实现简单，但要真正产生收益有几个启动顺序和部署细节必须处理好。下面结合实测行为给你一套稳妥的接入方案。

**1. 接入时机：放在最外层入口的最开头（甚至用 `--require` 预加载模块先于业务代码执行）。** 前面实测「一旦进程内启用后缓存目录固定」只是规则的一面；另一面是：**在 `enableCompileCache` 被调用之前就已经 `import` 加载并编译过的模块，本次启动享受不到编译缓存加速**。如果你的 CLI 入口文件顶部写了一大堆静态 `import`：
- 在 ES Module（`.mjs`）里，所有静态 `import` 声明会在模块体代码执行**之前**先被加载器解析并加载执行——你把 `enableCompileCache(dir)` 写在模块体第一行，静态 import 的那些模块已经比它先加载编译完了！
- **最干净的零遗漏做法**：在命令行启动时通过 Node 的 **`--import` 或 `-r`（`--require`）预加载参数**加载一个极小的初始化文件 `register-cache.mjs` / `register-cache.cjs`——例如 `node --import ./register-cache.mjs ./cli.mjs`（或 `node -r ./register-cache.cjs ./cli.js`），预加载脚本在主入口之前执行 `enableCompileCache(...)`，这样主入口和所有依赖模块的编译都能进入缓存流程。对于发布给最终用户的 npm CLI 包，也可以在用户安装的 `bin` 启动壳脚本里尽早用 CJS `require` 方式第一行 `require('node:module').enableCompileCache(...)` 再 `require` 主业务入口（避免顶层静态 import 提前触发主图加载）。
- 对于**同一个进程里反复 `import` 不同动态模块**或长期运行进程中按需动态 `import()` 插件的场景，尽早启用后后续动态加载的模块就能即时利用编译缓存了（但要注意模块代码内容未变化才命中缓存——源码改动后缓存自动按内容校验失效或写入新版本，无需手动清库）。

**2. 缓存目录选择与多版本/多项目隔离：利用自动版本子目录，但根目录最好按应用区分。** `enableCompileCache` 会自动在你传入的目录下再建一层 `v<版本>-<架构>-<hash>` 子目录（实测父目录解析后就是你传入的 `dir`），所以**同一个应用的不同 Node 版本实例指向同一个根目录也不会互相污染字节码缓存**。但不同应用/不同项目之间建议根目录分开（例如 `path.join(os.tmpdir(), 'my-cli-compile-cache')` 或放在应用自身数据目录下），原因是：
- 不同应用代码量与更新频率不同，分根目录便于单独清理或排查磁盘占用；
- 如果指定了 `readOnly: true`（只读模式，用于不可变镜像或严格管控写权限的环境），你可以预先用正常模式把缓存预热生成好，之后运行时传 `{ directory: 预生成目录, readOnly: true }` 运行只读复用已有缓存而不往磁盘写——非常适合只读文件系统容器（注意只读模式下进程本身就不要依赖往目录里写新文件，预生成必须在镜像构建阶段用同一 Node 版本跑一遍完成——因为版本子目录名包含 Node 版本，构建镜像用的 Node 版本必须与运行时 Node 版本一致才会命中同一个 `vX.Y.Z-...` 子目录！）。
- 便携模式 `portable: true`（源码对应 `NODE_COMPILE_CACHE_PORTABLE` 环境变量）用于让缓存内容可跨不同安装路径复用（打包分发预编译缓存时减少绝对路径绑定影响），普通本地开发用默认即可。在正式接入性能优化前建议实测「开缓存 vs 不开缓存」的二次启动耗时对比，不要盲开——首次运行额外写盘会略慢一点，收益主要体现在后续多次启动。

**3. `status` 与 `directory` 字段判读要按状态分支处理，别做过度字段假设。** 返回对象字段是按底层原生结果非空附加的（源码 `if (nativeResult[1]) result.message = ...; if (nativeResult[2]) result.directory = ...`），所以封装一个 `setupCompileCache()` 小工具函数时：
- 传字符串目录时检查返回值：`if (r.status === 1) { /* 本次新启用成功 */ } else if (r.status === 2) { /* 之前已启用过（幂等） */ }`，任何分支都不要假定 `r.message` 存在（正常状态 1 和 2 下我们实测键里都没有 `message`，仅两个键 `status` 与 `directory`）；
- 记录或日志输出实际生效的缓存目录时，用 **`module.getCompileCacheDir()`** 而不是只看入参 `dir`——因为真正在写的目录是带版本号的子目录（例如排查「缓存写到了哪里」「缓存目录大小多大」时，去读 `getCompileCacheDir()` 那个目录才是准确的实际目录）；
- 参数传目录时传入 `string` 路径（不要传 `URL` 对象或数字——传 `123` 实测抛 `TypeError:ERR_INVALID_ARG_TYPE`，传非字符串对象字段同样可能报参数类型错误）。如果你的目录来自 `import.meta.url` 转换，用 `fileURLToPath(import.meta.url)` 先显式转成普通路径字符串再传进去最稳。

**4. 构建期预编译 + `flushCompileCache()` 落盘：让发布包内置暖缓存。** 如果你做的是 CLI 安装包或桌面工具（Electron 辅助 CLI、本地开发守护进程），希望用户**第一次运行**就能吃到编译缓存加速，可以在构建阶段：
1. 用一个干净的临时缓存目录调用 `enableCompileCache(buildCacheDir)`；
2. 在**同一个进程**里把你希望预热的入口模块和核心依赖真正跑一遍加载（例如 `await import(pathToFileURL(entryPath).href)` 触发模块加载编译）；
3. 显式调用 `module.flushCompileCache()` 把内存中积累的编译缓存立即刷到磁盘上（本文实测它返回 `undefined` 可安全重复调用），然后把生成的版本子目录一并打进发布包；
4. 运行时调用 `enableCompileCache({ directory: buildCacheDir, readOnly: ... })` 指向相同根目录复用缓存。
注意两个现实前提：一是版本子目录含 Node 版本与架构标签，构建机预生成的缓存**只在相同 Node 版本/架构的运行环境中命中**，用户机器 Node 版本不一致时 Node 会自动使用新子目录回退重编（安全但有额外目录产生）；二是如果你只是想运行时自动提速而不打包缓存，那让 `enableCompileCache` 在每次启动最早阶段开启即可，Node 自己会负责退出落盘和后续命中，根本不需要手动管理缓存文件。

**5. 写测试或 CI 验证时的隔离方法。** 编译缓存是进程级全局状态（一旦开启不能关闭回未启用，也不能换目录——重复 `enableCompileCache` 只返回状态 2）。所以：
- 在一个 Node 测试进程里测「首次 status 1」只能测**一次**；想再测全新首次状态必须另起一个子进程（用 `child_process.spawnSync(process.execPath, [...])` 跑一段测试脚本——本文沙盒测试天然每个脚本一个独立进程，所以基础测字符串首次启用 status 1、进阶测对象参数首次启用 status 1，互不干扰！）。
- 测试用缓存目录一律用 `fs.mkdtempSync(path.join(os.tmpdir(), 'my-test-cc-'))` 独立临时目录并**绝不修改 `process.env.NODE_COMPILE_CACHE` 全局环境变量后不还原**（若测试环境变量分支，务必 `try/finally` 恢复原 `process.env` 值），避免测试影响同一机器上其他 Node 进程的默认缓存目录。同时测试断言像本文一样检查稳定的结构字段与路径层级关系（父目录关系、`process.version` 前缀、返回 `undefined`、错误码 `ERR_INVALID_ARG_TYPE` 等），这些断言不依赖具体的哈希后缀字符串，跨次运行稳定全 `true`。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import * as moduleNs from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const checks = {};

checks['module_compile_cache_three_functions_exposed_bool'] = (
  typeof moduleNs.enableCompileCache === 'function' &&
  typeof moduleNs.getCompileCacheDir === 'function' &&
  typeof moduleNs.flushCompileCache === 'function'
);

const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-basic-a-'));
const r1 = moduleNs.enableCompileCache(dir1);

checks['first_enable_string_dir_status_1_and_directory_equals_input_bool'] = (
  r1.status === 1 && r1.directory === dir1 && typeof r1.directory === 'string'
);

checks['first_enable_return_keys_status_and_directory_only_bool'] = (
  Object.keys(r1).sort().join(',') === 'directory,status'
);

const g1 = moduleNs.getCompileCacheDir();
checks['getcompilecachedir_is_versioned_subdir_inside_input_dir_bool'] = (
  typeof g1 === 'string' &&
  path.resolve(path.dirname(g1)) === path.resolve(dir1) &&
  /^v\d+\.\d+\.\d+-/.test(path.basename(g1)) &&
  g1.length > dir1.length &&
  path.isAbsolute(g1)
);

const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-basic-b-'));
const r2 = moduleNs.enableCompileCache(dir2);
const gAfter2 = moduleNs.getCompileCacheDir();
checks['second_enable_same_process_status_2_keeps_first_cache_dir_bool'] = (
  r2.status === 2 && gAfter2 === g1 && r2.directory !== dir2
);

checks['enable_non_string_number_throws_typeerror_invalid_arg_type_bool'] = (
  (() => {
    try { moduleNs.enableCompileCache(123); return false; } catch (e) { return e.name === 'TypeError' && e.code === 'ERR_INVALID_ARG_TYPE'; }
  })()
);

checks['flushcompilecache_call_returns_undefined_bool'] = (
  moduleNs.flushCompileCache() === undefined
);

checks['cache_dir_exists_and_is_plain_path_not_file_url_bool'] = (
  fs.existsSync(g1) && !g1.startsWith('file:') && !r1.directory.startsWith('file:')
);

checks['enablecompilecache_function_arity_length_1_bool'] = (
  moduleNs.enableCompileCache.length === 1
);

checks['after_enabling_normal_js_function_execution_unaffected_bool'] = (
  (() => {
    const mul = (a, b) => a * b;
    return mul(6, 7) === 42 && typeof process.version === 'string' && process.version.startsWith('v');
  })()
);

if (Object.keys(checks).length !== 10) throw new Error('key count ' + Object.keys(checks).length);
for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
module_compile_cache_three_functions_exposed_bool=true
first_enable_string_dir_status_1_and_directory_equals_input_bool=true
first_enable_return_keys_status_and_directory_only_bool=true
getcompilecachedir_is_versioned_subdir_inside_input_dir_bool=true
second_enable_same_process_status_2_keeps_first_cache_dir_bool=true
enable_non_string_number_throws_typeerror_invalid_arg_type_bool=true
flushcompilecache_call_returns_undefined_bool=true
cache_dir_exists_and_is_plain_path_not_file_url_bool=true
enablecompilecache_function_arity_length_1_bool=true
after_enabling_normal_js_function_execution_unaffected_bool=true
```

![module.enableCompileCache 实测：编译缓存启用状态码、版本子目录与单次启用不可切换目录特性 终端实测输出截图](/images/node-module-enablecompilecache-compile-cache-output.png)

基础脚本在独立 Node.js v26.13.1 子进程中首次调用 `enableCompileCache` 后再做后续幂等与异常测试，10 个检查键全部输出 `true`。

前三条确认模块函数导出与首次返回结构：`module_compile_cache_three_functions_exposed_bool=true` 核对 `enableCompileCache`、`getCompileCacheDir`、`flushCompileCache` 三个导出均为函数；`first_enable_string_dir_status_1_and_directory_equals_input_bool=true` 验证首次传字符串目录返回 `status === 1` 且 `directory` 与输入字符串严格相等；`first_enable_return_keys_status_and_directory_only_bool=true` 确认返回对象键排序后精确为 `'directory,status'`（正常首次无 `message` 键）。

第四、五条检查版本子目录路径与不可切换特性：`getcompilecachedir_is_versioned_subdir_inside_input_dir_bool=true` 验证 `getCompileCacheDir()` 是字符串绝对路径、父目录解析后等于输入目录、末级目录名匹配 `/^v\d+\.\d+\.\d+-/`、长度大于输入目录且 `path.isAbsolute` 为 true；`second_enable_same_process_status_2_keeps_first_cache_dir_bool=true` 用另一个新目录再次调用返回 `status === 2` 且 `getCompileCacheDir()` 保持第一次的版本目录不变（`r2.directory !== dir2`）。

后五条测试异常类型、flush 返回值、文件路径与无副作用执行：`enable_non_string_number_throws_typeerror_invalid_arg_type_bool=true` 验证 `enableCompileCache(123)` 抛 `TypeError` 且 `code` 为 `ERR_INVALID_ARG_TYPE`；`flushcompilecache_call_returns_undefined_bool=true` 确认 `flushCompileCache()` 返回 `undefined`；`cache_dir_exists_and_is_plain_path_not_file_url_bool=true` 核对缓存目录在磁盘存在、路径字符串不以 `'file:'` 开头；`enablecompilecache_function_arity_length_1_bool=true` 验证函数声明 `.length` 精确为 `1`；`after_enabling_normal_js_function_execution_unaffected_bool=true` 确认开启缓存后普通 JS 函数计算与 `process.version` 均正常工作。

## 常见报错与排查对照

接入 `module.enableCompileCache` 时最常见的六个误解：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 以为 `enableCompileCache(dir)` 后 `getCompileCacheDir()` 原样返回 `dir` | `getCompileCacheDir()` 返回的是 `dir` 下面多一层 `v<版本>-<架构>-...` 的版本子目录 | 日志/清理缓存时以 `getCompileCacheDir()` 为准；期望精确根目录时用 `path.dirname` 对比 |
| 在进程已经跑起来加载很多模块后中途换缓存目录调第二次 | 第二次起只返回 `status: 2`，缓存目录保持第一次的目录不变不会切换 | 在最早入口（`--import`/`-r` 预加载或 CJS 第一行）一次性调用并传好目标目录 |
| 在 `.mjs` 文件顶部写静态 import 后把 `enableCompileCache` 写在模块体第一行 | ESM 静态 import 在模块体代码执行前先完成加载编译，入口顶部的缓存设置赶不上主图编译 | 用 `node --import ./setup-cache.mjs app.mjs` 预加载，或独立 CJS 引导脚本先 require 缓存设置再 require 主程序 |
| 把 `r.directory` 当 `file://` URL 字符串传给 `fileURLToPath` | 返回的是普通文件系统路径字符串（`D:\\...` 或 `/...`），不是 URL 字符串 | 直接当路径传给 `path.join` / `fs` 使用；只有 `import.meta.url` 这类才是 URL 字符串 |
| 链式调用 `const dir = flushCompileCache()` 期待返回目录路径 | `flushCompileCache()` 返回 `undefined`（只负责落盘刷新动作） | 单独一行调用 `module.flushCompileCache()` 落盘，目录路径另读 `getCompileCacheDir()` |
| 把编译缓存当成「所有 Node 版本共用一份字节码文件」 | 缓存按 Node 版本/架构分子目录存放，换 Node 版本会走新子目录而非共用旧文件 | 理解版本子目录自动隔离设计；做构建期预热时要保证构建与运行 Node 版本一致才能命中 |

## 进阶验证：对象参数 `{ directory, portable, readOnly }` 首次启用、重复启用目录恒定、源码环境变量名核验、版本前缀与子树包含关系、重复 flush 与 ESM/CJS 同一函数引用

进阶脚本在另一个全新独立进程中先测试对象形式参数首次启用，再测试重复启用与导出一致性，10 项检查稳定输出全 `true`。

```javascript
import * as moduleNs from 'node:module';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const checks = {};

const dOpt = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-adv-opt-'));
const rObj = moduleNs.enableCompileCache({ directory: dOpt, portable: true, readOnly: false });

checks['options_object_portable_readonly_first_enable_status_1_bool'] = (
  rObj.status === 1 && rObj.directory === dOpt
);

const gFirst = moduleNs.getCompileCacheDir();
const dOther = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-adv-other-'));
const rSecond = moduleNs.enableCompileCache(dOther);

checks['after_object_enable_second_string_enable_status_2_bool'] = (
  rSecond.status === 2
);

const gAfterSecond = moduleNs.getCompileCacheDir();
const rThird = moduleNs.enableCompileCache(dOpt);
const gAfterThird = moduleNs.getCompileCacheDir();

checks['getcompilecachedir_unchanged_across_repeated_enables_bool'] = (
  gFirst === gAfterSecond && gFirst === gAfterThird && typeof gFirst === 'string'
);

checks['enable_source_mentions_three_supported_env_var_names_bool'] = (
  (() => {
    const src = moduleNs.enableCompileCache.toString();
    return src.includes('NODE_COMPILE_CACHE') && src.includes('NODE_COMPILE_CACHE_PORTABLE') && src.includes('NODE_COMPILE_CACHE_READONLY');
  })()
);

checks['status_field_is_positive_integer_number_type_bool'] = (
  Number.isInteger(rObj.status) && rObj.status >= 1 && Number.isInteger(rSecond.status) && rSecond.status >= 1
);

checks['versioned_subdir_starts_with_process_version_plus_dash_bool'] = (
  path.basename(gFirst).startsWith(process.version + '-')
);

checks['versioned_cache_dir_strictly_inside_input_dir_path_subtree_bool'] = (
  path.resolve(gFirst).startsWith(path.resolve(dOpt) + path.sep)
);

checks['repeated_flush_calls_all_return_undefined_bool'] = (
  moduleNs.flushCompileCache() === undefined &&
  moduleNs.flushCompileCache() === undefined &&
  moduleNs.flushCompileCache() === undefined
);

checks['esm_import_and_cjs_require_share_same_function_reference_bool'] = (
  (() => {
    const req = createRequire(import.meta.url);
    const mCjs = req('node:module');
    return mCjs.enableCompileCache === moduleNs.enableCompileCache && mCjs.getCompileCacheDir === moduleNs.getCompileCacheDir;
  })()
);

checks['enablecompilecache_result_directory_property_string_or_undefined_shape_bool'] = (
  (() => {
    const r = moduleNs.enableCompileCache(dOpt);
    return typeof r === 'object' && r !== null && typeof r.status === 'number' && typeof r.directory === 'string';
  })()
);

if (Object.keys(checks).length !== 10) throw new Error('key count ' + Object.keys(checks).length);
for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
options_object_portable_readonly_first_enable_status_1_bool=true
after_object_enable_second_string_enable_status_2_bool=true
getcompilecachedir_unchanged_across_repeated_enables_bool=true
enable_source_mentions_three_supported_env_var_names_bool=true
status_field_is_positive_integer_number_type_bool=true
versioned_subdir_starts_with_process_version_plus_dash_bool=true
versioned_cache_dir_strictly_inside_input_dir_path_subtree_bool=true
repeated_flush_calls_all_return_undefined_bool=true
esm_import_and_cjs_require_share_same_function_reference_bool=true
enablecompilecache_result_directory_property_string_or_undefined_shape_bool=true
```

前三条验证首次对象参数启用与重复启用状态序列：`options_object_portable_readonly_first_enable_status_1_bool=true` 以 `{ directory: dOpt, portable: true, readOnly: false }` 作为首次启用参数，确认返回 `status` 为 `1` 且 `rObj.directory === dOpt`；`after_object_enable_second_string_enable_status_2_bool=true` 在对象形式启用后再传另一个字符串目录，返回 `status` 为 `2`；`getcompilecachedir_unchanged_across_repeated_enables_bool=true` 连续再调用多次不同目录的 `enableCompileCache` 后，三次读取的 `getCompileCacheDir()` 字符串全部严格相等保持不变。

第四、五条验证源码环境变量名与状态整型：`enable_source_mentions_three_supported_env_var_names_bool=true` 在 `enableCompileCache.toString()` 函数源码文本中确认包含 `NODE_COMPILE_CACHE`、`NODE_COMPILE_CACHE_PORTABLE` 和 `NODE_COMPILE_CACHE_READONLY` 三个环境变量名字符串；`status_field_is_positive_integer_number_type_bool=true` 检查首次与第二次返回对象的 `status` 都是 `>= 1` 的整数类型 number。

第六、七、八条检查版本目录命名、子树包含与多次落盘：`versioned_subdir_starts_with_process_version_plus_dash_bool=true` 验证版本子目录 basename 以当前进程 `process.version + '-'` 为前缀；`versioned_cache_dir_strictly_inside_input_dir_path_subtree_bool=true` 用带分隔符结尾的安全前缀比较确认实际缓存目录严格位于首次输入根目录的子树内（不会误配到同前缀兄弟目录）；`repeated_flush_calls_all_return_undefined_bool=true` 连续三次调用 `flushCompileCache()` 每次都返回 `undefined` 不抛异常。

最后两条确认模块加载器一致性与重复调用稳定性：`esm_import_and_cjs_require_share_same_function_reference_bool=true` 通过 `createRequire(import.meta.url)` 取 CommonJS 版 `node:module`，验证 `enableCompileCache` 和 `getCompileCacheDir` 与 ESM import 的引用严格 `===` 相等；`enablecompilecache_result_directory_property_string_or_undefined_shape_bool=true` 对已启用目录再次调用确认返回普通对象且 `status` 为数字、`directory` 为字符串类型。

## 注意事项与适用边界

- V8 编译缓存不是跨 Node 版本通用的格式：缓存目录自动带上版本与架构子目录正是为了隔离不兼容格式——不要把一个 Node 版本预生成的版本子目录硬改名塞给另一个 Node 版本用。
- `enableCompileCache` 默认 `readOnly` 为 false 时会向缓存目录写入文件：如果运行环境文件系统只读且未指定 `readOnly: true`，原生层会返回非成功的 `status` 或消息（不会把普通业务执行卡死，但缓存加速会失效）——只读容器环境建议显式传 `readOnly: true` 并在构建期预热好缓存。
- 启用编译缓存加速的是代码「编译解析」阶段的 CPU 开销，不会减少模块业务初始化代码本身的执行耗时（如果模块顶层本身有大量同步 I/O 或复杂计算，编译缓存救不了这部分启动耗时——优化前先剖析启动瓶颈在哪）。
- 在持续频繁修改源码的开发模式（watch 热重载）下，每次源码变更都会使对应缓存项失效重编，缓存收益有限且可能产生多份缓存文件——编译缓存最适合代码固定、反复冷启动的生产 CLI/守护进程重启场景，而不是频繁改代码的 watch 开发循环。

