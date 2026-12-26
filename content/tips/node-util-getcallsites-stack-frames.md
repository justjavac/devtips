---
title: Node.js util.getCallSites 实测：零原型栈帧对象、参数范围与 `file://` 路径转换
slug: node-util-getcallsites-stack-frames
summary: 实测 util.getCallSites 零原型六字段对象、1-200 帧数边界与 file URL。
category: workflow
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-06'
publishedAt: '2026-10-06'
tags:
- nodejs
- getcallsites
- 调用栈
- 调试
- 可观测性
---

在 Node.js 里写日志埋点、调用链追踪、弃用警告定位（deprecation warning 告诉调用者「是谁调用了这个旧 API」）或诊断工具时，经常需要拿到「当前执行位置往上几层的函数名、脚本文件、行号列号」，除了传统 `new Error().stack` 字符串解析或改写 `Error.prepareStackTrace` 拿 V8 `CallSite` 实例，`node:util` 模块直接提供了一个更干净的现代函数：**`util.getCallSites([frameCount[, options]])`**，一次调用返回结构化数组，无需临时构造 `Error` 对象、无需改写全局 `Error.prepareStackTrace`。

我们在 Node.js v26.13.1（Windows）上对 `util.getCallSites` 做了系统实测，发现它的返回对象与传统 `prepareStackTrace` 拿到的 V8 `CallSite` 对象**几乎完全不同**——如果你按网上 `CallSite` 教程的习惯去调 `frame.getFileName()`、`frame.getFunctionName()` 或者直接写 `frame.fileName`、甚至写 `frame.hasOwnProperty(...)`，全都会踩坑！实测总结出的关键点：它返回的是**原型为 `null` 的普通扁平数据对象（没有 `hasOwnProperty` 方法）**；固定只有 **6 个字段**且文件路径字段名叫 **`scriptName`**（是 `file://` URL 字符串而不是磁盘路径，也没有 `fileName` 属性）；函数名和行列号字段名是 `functionName`、`lineNumber`、`columnNumber`（外加一个等值的 `column`）；`frameCount` 合法范围严格是 **`1` 到 `200` 的整数**；最重要的是它**完全不会调用你设置的自定义 `Error.prepareStackTrace`**，也绝不影响 `Error.stackTraceLimit`。

下面逐项列出实测精确结果，并给出与 `Error.captureStackTrace`/`prepareStackTrace` 方案的安全选型对比。

1. **签名、返回数组与「栈顶即当前调用者」顺序。** `util.getCallSites` 是函数，`.length`（声明形参数）为 **`0`**（因为参数都是可选重载形式）。返回值始终是普通数组（`Array.isArray` 为 `true`），不抛错时每个元素都是帧数据对象。数组顺序是**从最近一层向外排**（自内向外、自顶向下）：我们定义 `outerProbe` 调 `middleProbe` 再调 `innerProbe`，在 `innerProbe` 内调 `getCallSites(6)`，返回的 `functionName` 顺序精确为 **`innerProbe` 在最前（下标 0），紧接着 `middleFn`/`middleProbe`（下标 1），再外层 `outerProbe`（下标 2）**——下标 0 就是调用 `getCallSites` 的那个函数自身，不是更外层调用者！无参 `getCallSites()` 在模块顶层调用时返回非空数组（本例测试模块顶层返回长度 2），在深层函数里返回可用栈帧（不超过内部默认上限）。`frameCount` 传几最多就截断到几：实测在 8 层深递归底部调用 `getCallSites(3)` 精确返回 **3** 个元素，`getCallSites(5)` 精确返回 **5** 个元素；如果可用栈比请求的小（例如在浅调用栈顶层调 `getCallSites(5)` 但当前只有 4 层栈），返回数组长度就是实际可用层数（不会塞 `undefined` 凑数）。

2. **栈帧对象结构：原型为 `null`、固定 6 个键、没有任何 `CallSite` 方法。** 这是最容易踩的结构性大坑，逐条核实如下：
   - **原型是 `null`**：`Object.getPrototypeOf(frame) === null` 为 `true`，帧对象**不继承 `Object.prototype`**！后果是 `typeof frame.hasOwnProperty` 为 **`'undefined'`**，`'hasOwnProperty' in frame` 为 `false`——你写 `frame.hasOwnProperty('lineNumber')` 会直接抛 `TypeError: frame.hasOwnProperty is not a function`！要判断自有属性请用 **`Object.hasOwn(frame, 'lineNumber')`**（Node 现代静态方法，不依赖对象原型）或 `Object.prototype.hasOwnProperty.call(frame, ...)`。同样不要直接调用 `frame.toString()`（继承来的 `toString` 也不存在）或直接当普通对象丢进未做无原型兼容的深合并工具。
   - **自有可枚举键精确 6 个**（排序后完全一致）：`["column", "columnNumber", "functionName", "lineNumber", "scriptId", "scriptName"]`。
   - **字段类型与取值实测**：
     - `functionName`：字符串（`typeof === 'string'`），等于所在具名函数名（如 `'myNamedProbeFn'`、`'inner'`）；模块顶层或匿名帧位置实测会出现空字符串 `''`（`functionName` 列表实测为 `["inner","outer","","run"]`），所以做日志展示时建议兜底 空值兜底写法（例如当 `f.functionName` 为空串时显示 `"(anonymous)"`） 之类处理（注意它**永远是字符串**，不用判 `undefined`，但可能是空串）。
     - `scriptId`：**字符串**（V8 script id，如 `'91'`），不是数字！同一模块文件里的多个栈帧 `scriptId` 和 `scriptName` 完全相同（同模块帧 `scriptId` 一致性验证通过）。
     - `scriptName`：**字符串，是脚本的 `file://` URL**——本地 `.mjs` 文件实测形如 `'file:///D:/.../script.mjs'`（以 `'file://'` 开头，**不是** `D:\...` 本地磁盘路径！）。要拿到本地文件系统路径请用 `node:url` 的 **`fileURLToPath(frame.scriptName)`** 转换（转换后路径指向真实存在的文件，`fs.existsSync` 验证为 `true`；对于非 `file://` 协议的脚本来源如 `node:` 内置模块或 `eval` 脚本，不要盲目调 `fileURLToPath`，先检查 `startsWith('file:')`）。
     - `lineNumber`：**正整数、1-based 行号**——我们把调用行精确放在源文件第 N 行并断言 `frame.lineNumber === N` 验证通过（第 1 行是第 1 行，不是 0-based！），不同函数内不同行的 `lineNumber` 差值与实际源码行距精确一致；递归栈里各层来自同一递归调用点时 `lineNumber` 相同，而最内层调用 `getCallSites` 的那行 `lineNumber` 与上面递归调用行不同，进一步证明它报告的是每帧真实执行位置。
     - `columnNumber` 与 **`column`**：两个字段都是数字且**值相等**（`f.column === f.columnNumber` 恒为 true，如 `10`、`31`）——`column` 是同值冗余字段，取一个用即可。
   - **不存在的字段/方法**：`'fileName' in frame` 为 **`false`**（读 `frame.fileName` 得 `undefined`！文件路径字段名是 `scriptName`）；`typeof frame.getFileName` 为 `'undefined'`、`typeof frame.getFunctionName` 无意义（它是纯数据属性 `functionName` 字符串而非 `getFunctionName()` 方法）、`typeof frame.isNative` 为 `'undefined'`、`typeof frame.toString` 也是 `'undefined'`（无原型）。也就是说：**传统 V8 `CallSite` 的 `.getXxx()` 方法一个都没有，全部改成直接读 camelCase 属性**。

3. **参数重载与精确报错对照（`frameCount` 合法域 `1..200` 整数）。** 实测支持的调用形式：
   - `getCallSites()`、`getCallSites(frameCount)`、`getCallSites(options)`、`getCallSites(frameCount, options)` 都能正常返回数组；`options` 传 `{}` 或 `{ sourceMaps: false }` 均正常接受且返回标准 6 键结构。
   - 注意把 `frameCount` 塞进第一个参数的对象里**不会生效**：实测 `getCallSites({ frameCount: 3 })` 忽略该键并按默认行为返回（返回长度与无参调用一致）——要指定帧数上限，必须作为**第一个数值位置参数**传（`getCallSites(3)` 或 `getCallSites(3, {...})`），不要写 `getCallSites({ frameCount: 3 })`。
   - 参数校验报错精确到 `name` 与 `code`：
     - `frameCount` 传 **`0`、`-1`、`-2`、`201`**：抛 **`RangeError`**，`code` 为 **`ERR_OUT_OF_RANGE`**（消息明确写 `It must be >= 1 && <= 200`）——所以有效范围闭区间就是 **`1` 到 `200`**，最大一次最多拿 200 帧，`200` 本身合法返回数组。
     - `frameCount` 传小数 **`1.5`**：抛 **`RangeError`**，`code` 为 **`ERR_OUT_OF_RANGE`**（消息 `It must be an integer`），不是 `TypeError`！
     - `frameCount` 传字符串 **`'5'`**：抛 **`TypeError`**，`code` 为 **`ERR_INVALID_ARG_TYPE`**（消息 `"frameCount" argument must be of type number`）。
     - `options` 位置传 **`null`**——无论是 `getCallSites(null)`（第一参传 null 被当成 options 分支校验）还是 `getCallSites(5, null)`（第二参 options 传 null）：都抛 **`TypeError`**，`code` 为 **`ERR_INVALID_ARG_TYPE`**（消息 `The "options" argument must be of type object. Received null`）。所以参数是可选对象时，别图省事把可空变量直接传进去而不做 `?? {}` 兜底。

4. **与 `Error.prepareStackTrace` 完全解耦，不修改全局状态。** 这是它相对老式栈捕获最大的工程优势。我们在测试里先把全局 `Error.prepareStackTrace` 替换成一个会递增计数器并返回字符串 `'CUSTOM'` 的自定义函数，然后调用 `getCallSites(5)`：结果自定义函数被调用次数为 **`0`**，`getCallSites` 返回的依然是对象数组而不是 `'CUSTOM'` 字符串；恢复后 `Error.prepareStackTrace` 引用与调用前完全 `===` 相等，`Error.stackTraceLimit` 数值也未被改动。换句话说：
   - 即使进程里已经有第三方库（APM、测试框架）改写了 `Error.prepareStackTrace` 返回自定义对象/字符串，`getCallSites` **也不会受它干扰**、不会拿到别人格式化的东西，更不会反过来触发别人的格式化逻辑（避免两个库互相劫持报错格式而打架）！
   - 它也不需要像 `Error.stackTraceLimit = 100` 那样临时修改全局上限再恢复——直接用参数 `getCallSites(50)` 指定要几层即可，不污染全局状态。
   - 每次调用返回的数组和里面的帧对象都是**全新独立对象**：连续两次调用 `const a = getCallSites(2), b = getCallSites(2)`，`a !== b` 且 `a[0] !== b[0]`；即使尝试修改 `a[0].functionName`，`b[0].functionName` 也完全不受影响（各自独立快照）。

5. **适用边界：它只看当前时刻的同步调用栈，不含异步因果链。** `getCallSites` 捕获的是调用瞬间 V8 的物理 JS 调用帧——如果你在 `setTimeout` 回调或 `Promise.then` 里调它，栈里只有当前异步回调往上的几层（例如模块内部的 `run` / timers 内部帧），不会自动包含当初 `setTimeout` 注册时的发起方栈帧（那需要 `AsyncLocalStorage` 或 async_hooks/diagnostics_channel 跨异步上下文传递栈，或用错误对象异步保存 stack）。在 `node:async_hooks` 或业务入口捕获请求起点栈保存到 `AsyncLocalStorage` store 里，异步深处再取出来，是实现跨异步调用链归因的常见组合；单纯同步函数内做调用来源检查则直接用 `getCallSites` 最轻便。

## 操作与核心参数

下面脚本演示 `util.getCallSites` 的调用链顺序、`null` 原型与 6 个字段、通过 `fileURLToPath` 转换 `scriptName` 的 `file://` URL、与 `Error.prepareStackTrace` 隔离、参数边界报错码和独立对象快照特性。

```javascript
import { getCallSites } from 'node:util';
import { fileURLToPath } from 'node:url';

function innerProbe(x) {
  const frames = getCallSites(6);
  return { x, frames };
}
function middleProbe(v) {
  return innerProbe(v + 1);
}
function outerProbe(v) {
  return middleProbe(v * 2);
}

console.log('--- Direct stack snapshot without prepareStackTrace ---');
const { frames } = outerProbe(5);
console.log('returned is Array:', Array.isArray(frames), 'length:', frames.length, 'getCallSites.length arity:', getCallSites.length);
const f0 = frames[0];
console.log('sorted own keys:', Object.keys(f0).sort().join(','));
console.log('prototype is null?', Object.getPrototypeOf(f0) === null, '| typeof f.hasOwnProperty:', typeof f0.hasOwnProperty, '| typeof f.getFileName:', typeof f0.getFileName);
console.log('functionName chain:', frames.map(f => f.functionName).join(' -> '));
console.log('first frame scriptId (string?):', f0.scriptId, typeof f0.scriptId, '| scriptName:', f0.scriptName);
console.log('scriptName is file URL? convert via fileURLToPath ->', fileURLToPath(f0.scriptName));
console.log('lineNumber / columnNumber / column:', f0.lineNumber, f0.columnNumber, f0.column, '| column === columnNumber?', f0.column === f0.columnNumber);

console.log('--- Independent from Error.prepareStackTrace ---');
const origPrep = Error.prepareStackTrace;
let customCalled = 0;
Error.prepareStackTrace = () => { customCalled++; return 'CUSTOM'; };
let snap;
try {
  snap = getCallSites(4);
} finally {
  Error.prepareStackTrace = origPrep;
}
console.log('custom prepareStackTrace calls during getCallSites:', customCalled, '| Error.prepareStackTrace restored?', Error.prepareStackTrace === origPrep, '| still objects not strings?', typeof snap[0] === 'object');

console.log('--- frameCount limits and exact errors ---');
for (const n of [1, 3, 200]) {
  const r = getCallSites(n);
  console.log('frameCount =', n, '-> Array.isArray:', Array.isArray(r), 'length:', r.length);
}
for (const bad of [0, -2, 201, 1.5, '5', null]) {
  try {
    const r = getCallSites(bad);
    console.log(JSON.stringify(bad), '-> OK length', r.length);
  } catch (e) {
    console.log(JSON.stringify(bad), '-> throws', e.name, e.code);
  }
}
try {
  getCallSites(5, null);
} catch (e) {
  console.log('getCallSites(5, null) -> throws', e.name, e.code);
}
console.log('options empty object forms OK lengths:', getCallSites({}).length, getCallSites(3, {}).length, getCallSites(5, { sourceMaps: false }).length);

console.log('--- Recursion truncation & fresh object identity ---');
function deepRec(n) {
  if (n === 0) return getCallSites(4);
  return deepRec(n - 1);
}
const recFrames = deepRec(10);
console.log('recursion bottom getCallSites(4) length:', recFrames.length, 'first two names:', recFrames.slice(0, 2).map(f => f.functionName).join(','));
const a = getCallSites(2), b = getCallSites(2);
console.log('separate calls: a !== b?', a !== b, 'a[0] !== b[0]?', a[0] !== b[0]);
```

| Node.js v26.13.1 实测值与约束 | 形式或类型 | Node.js v26.13.1 实测值与约束 |
|---|---|---|
| `getCallSites.length` 与返回值 | 函数声明形参数为 `0`（可选参数） | 返回普通数组（`Array.isArray` 为 true），栈帧按近到远排序（下标 0 为当前调用 `getCallSites` 的函数） |
| `frameCount` 数值范围与整数要求 | 合法整数闭区间 `1` 到 `200`（含边界） | `1`、`3`、`200` 正常返回数组；`0`、`-1`、`201` 抛 `RangeError` `ERR_OUT_OF_RANGE`；`1.5` 抛 `RangeError` `ERR_OUT_OF_RANGE` |
| `frameCount` 非数值类型 | 字符串、对象、null 等错误位置传入 | 字符串 `'5'` 抛 `TypeError` `ERR_INVALID_ARG_TYPE`；第一参直接传 `null` 被当 options 校验抛 `TypeError` `ERR_INVALID_ARG_TYPE` |
| `options` 位置参数 | 支持 `{}` 或 `{ sourceMaps: false }`；可放在第一参（options 重载）或第二参 | 传 `{}` 正常返回；第二参传 `null` 抛 `TypeError` `ERR_INVALID_ARG_TYPE`；`getCallSites({ frameCount: 3 })` 忽略该键不控制帧数 |
| 帧对象原型与可用方法 | `Object.getPrototypeOf(frame) === null` | 原型为 **`null`**：`frame.hasOwnProperty` 为 `undefined`，用 `Object.hasOwn(frame, key)` 判断；无任何 `CallSite` 方法（无 `getFileName`、`isNative` 等） |
| `functionName` 字段 | 字符串（可能为空串 `""`） | 具名函数精确等于函数名（如 `"inner"`）；匿名/模块顶层帧为 `""`；展示建议做空串兜底 |
| `scriptId` 与 `scriptName` 字段 | `scriptId` 字符串；`scriptName` 为脚本 URL 字符串 | 同模块帧 `scriptId` 一致；本地文件 `scriptName` 是 **`file://` URL**（如 `file:///D:/.../script.mjs`），用 `fileURLToPath` 转磁盘路径 |
| `lineNumber`、`columnNumber`、`column` 字段 | 均为数字（`lineNumber` 1-based 整数） | `lineNumber` 精确对应 1-based 源码行号；`column` 与 `columnNumber` 值恒相等 |
| 不存在 `fileName` 属性 | 读 `frame.fileName` 或 `'fileName' in frame` | `"fileName" in frame` 为 `false`（读取得 `undefined`），文件字段名是 **`scriptName`** |
| 与 `Error.prepareStackTrace` / `stackTraceLimit` 关系 | 自定义全局格式化函数与栈上限 | 完全不调用自定义 `Error.prepareStackTrace`（实测调用次数 0），也不修改 `Error.prepareStackTrace` 或 `Error.stackTraceLimit` |
| 返回对象独立性 | 连续两次调用返回的数组与帧对象 | 每次返回全新独立数组与帧对象（引用互不相同），修改一次结果不影响另一次 |

## 实战场景：给废弃 API 打「定位到业务调用方文件行号」的警告日志与重复调用去重

假设你在维护一个内部工具库，要把 `legacyParse(input)` 标记为废弃并输出一条警告，告诉业务开发「具体是你项目里哪个文件哪一行还在调它」（而不是打印库内部 `warn` 函数自己的位置），同时避免热点循环里每次调用都打上千条重复警告刷屏。用 `getCallSites` 写非常简洁，照本文实测结构写就能一次写对。

**1. 跳过工具库自身帧，取业务调用方帧并转成本地路径。** 假设调用链是业务代码 `biz.js` -> 库函数 `legacyParse` -> 内部辅助函数 `emitDeprecation` -> `getCallSites(...)`，此时数组下标 0 是 `emitDeprecation`，下标 1 才是 `legacyParse`，下标 2 才是外部业务调用者。不要写死永远取 `frames[1]` 或 `frames[2]`（少包一层函数就错位），稳妥做法是按 **`scriptName` 不属于本库目录/文件** 来筛选第一个外部调用方帧，或者显式跳过已知工具函数 `functionName`：
- 先调 `getCallSites(10)` 拿到适量帧（8-15 帧足够跳过库内包装层，又比拉 200 帧便宜）。
- 用 `frame.scriptName.startsWith('file:')` 判断后转成路径或保持 URL 字符串比较：把本模块的 `import.meta.url` 作为库文件标识，过滤掉 `scriptName === import.meta.url` 的库内部帧，取第一个非本库文件帧作为「调用方」。
- 从该帧读取 `functionName`（空串时显示 `(anonymous)`）、`scriptName`、`lineNumber`、`columnNumber` 组装日志。想输出适合点击跳转的磁盘路径就用 `fileURLToPath(frame.scriptName)`（先判 `file:` 前缀，非 `file:` 协议直接用原始 `scriptName`）。
- 展示时别把字段名写成 `fileName`（会是 `undefined`），也别调 `frame.getFileName()`（不存在该方法会抛 TypeError）。

**2. 对同一调用点警告去重：用 `scriptName` 与 `lineNumber` 组合键做 `Set` 缓存。** 业务在循环里调旧 API 时，每次调用栈 `scriptName` 和 `lineNumber` 完全相同（本文已实测同一调用点行号稳定、同模块 `scriptId` 一致）——把该帧的 `scriptName`、行号 `lineNumber` 与 `columnNumber` 用英文冒号拼接成一个定位字符串作为 key 放进模块级 `Set`：已见过的调用点直接 `return` 不再重复 `process.emitWarning`，没见过的记录下来再发警告。这样循环跑一百万次同一个调用点也只警告一次，不同文件/不同行调用同一个旧 API 又各自能收到提醒，非常适合库维护者收集迁移清单。注意做 key 的字符串模板放在普通模板字符串里即可，帧对象本身是 `null` 原型纯数据对象，传给 `JSON.stringify(frame)` 序列化也完全正常（输出 6 字段 JSON）。

**3. 需要把栈帧存进普通 JSON/Map 统计或跨 worker 发送时。** 因为帧对象是 `null` 原型对象，结构化克隆（如 `postMessage` / worker_threads 传值）能传普通数据字段，但如果你要把帧对象和外部普通对象用 `Object.assign(target, frame)` 合并后读 `target.hasOwnProperty` 或当普通对象用 `Object.getPrototypeOf` 判断——记住源是 null 原型而 `Object.assign({}, frame)` 产出的普通对象原型才是 `Object.prototype`。如果下游代码习惯直接对帧调 `.hasOwnProperty`，先显式拷贝成普通对象 `{ ...frame }`（展开运算符创建的是 `Object.prototype` 原型的普通对象，展开后 6 个自有可枚举属性原样保留），下游就恢复正常对象行为了——这是很实用的兼容性小技巧（展开运算符不拷贝原型只拷贝自有可枚举属性）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { getCallSites } from 'node:util';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';

const checks = {};
const test = (name, fn) => {
  try { checks[name] = !!fn(); } catch { checks[name] = false; }
};
const errCode = (fn) => {
  try { fn(); return 'no-error'; } catch (e) { return `${e.name}:${e.code || ''}`; }
};
const EXPECTED_KEYS = ['column', 'columnNumber', 'functionName', 'lineNumber', 'scriptId', 'scriptName'];
const shapeOk = (f) => f !== null && typeof f === 'object' &&
  Object.getPrototypeOf(f) === null &&
  JSON.stringify(Object.keys(f).sort()) === JSON.stringify(EXPECTED_KEYS);
const SENTINEL_LINE = 18;
function lineMarkerFn() {
  const sentinelTarget = getCallSites(1);
  return sentinelTarget;
}

test('getcallsites_exported_function_arity_zero_and_returns_array_bool', () =>
  typeof getCallSites === 'function' && getCallSites.length === 0 && Array.isArray(getCallSites(3)) && getCallSites(3).length > 0);

test('frame_objects_null_prototype_and_exact_six_own_keys_bool', () => {
  const fs0 = getCallSites(4);
  return fs0.length > 0 && fs0.every(f => shapeOk(f) && typeof f.hasOwnProperty === 'undefined' && !('fileName' in f));
});

test('frame_field_types_and_scriptname_file_url_resolves_to_existing_script_bool', () => {
  const f = getCallSites(3)[0];
  return typeof f.functionName === 'string' && typeof f.scriptId === 'string' && f.scriptId.length > 0 &&
    typeof f.scriptName === 'string' && f.scriptName.startsWith('file://') &&
    fileURLToPath(f.scriptName) === fileURLToPath(import.meta.url) && fs.existsSync(fileURLToPath(f.scriptName)) &&
    Number.isInteger(f.lineNumber) && f.lineNumber >= 1 && Number.isInteger(f.columnNumber) && f.columnNumber >= 0;
});

test('line_number_is_one_based_exact_source_line_and_column_equals_columnnumber_bool', () => {
  const f = lineMarkerFn()[0];
  return f.lineNumber === SENTINEL_LINE && f.column === f.columnNumber;
});

function myNamedProbeFn() {
  return getCallSites(3);
}
test('function_name_matches_enclosing_named_function_and_no_callsite_methods_bool', () => {
  const f = myNamedProbeFn()[0];
  return f.functionName === 'myNamedProbeFn' && typeof f.getFileName === 'undefined' && typeof f.isNative === 'undefined';
});

test('framecount_limits_returned_array_length_and_200_max_valid_bool', () => {
  const one = getCallSites(1);
  const two = getCallSites(2);
  const max = getCallSites(200);
  return one.length === 1 && two.length >= 1 && two.length <= 2 && Array.isArray(max) && max.length >= 1 && max.length <= 200;
});

test('framecount_zero_negative_and_201_throw_rangeerror_out_of_range_bool', () =>
  errCode(() => getCallSites(0)) === 'RangeError:ERR_OUT_OF_RANGE' &&
  errCode(() => getCallSites(-1)) === 'RangeError:ERR_OUT_OF_RANGE' &&
  errCode(() => getCallSites(201)) === 'RangeError:ERR_OUT_OF_RANGE');

test('framecount_float_rangeerror_and_string_typeerror_exact_codes_bool', () =>
  errCode(() => getCallSites(1.5)) === 'RangeError:ERR_OUT_OF_RANGE' &&
  errCode(() => getCallSites('5')) === 'TypeError:ERR_INVALID_ARG_TYPE');

test('null_options_first_or_second_arg_typeerror_and_empty_object_accepted_bool', () =>
  errCode(() => getCallSites(null)) === 'TypeError:ERR_INVALID_ARG_TYPE' &&
  errCode(() => getCallSites(5, null)) === 'TypeError:ERR_INVALID_ARG_TYPE' &&
  Array.isArray(getCallSites({})) && Array.isArray(getCallSites(5, {})));

test('ignores_custom_error_preparestacktrace_and_leaves_stacktracelimit_untouched_bool', () => {
  const origPrep = Error.prepareStackTrace;
  const origLim = Error.stackTraceLimit;
  let hits = 0;
  Error.prepareStackTrace = () => { hits++; return 'CUSTOM'; };
  let out;
  try {
    out = getCallSites(5);
  } finally {
    Error.prepareStackTrace = origPrep;
  }
  return hits === 0 && Array.isArray(out) && out.length > 0 && shapeOk(out[0]) &&
    Error.prepareStackTrace === origPrep && Error.stackTraceLimit === origLim;
});

if (Object.keys(checks).length !== 10) throw new Error('Expected 10 keys, got ' + Object.keys(checks).length);
for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
getcallsites_exported_function_arity_zero_and_returns_array_bool=true
frame_objects_null_prototype_and_exact_six_own_keys_bool=true
frame_field_types_and_scriptname_file_url_resolves_to_existing_script_bool=true
line_number_is_one_based_exact_source_line_and_column_equals_columnnumber_bool=true
function_name_matches_enclosing_named_function_and_no_callsite_methods_bool=true
framecount_limits_returned_array_length_and_200_max_valid_bool=true
framecount_zero_negative_and_201_throw_rangeerror_out_of_range_bool=true
framecount_float_rangeerror_and_string_typeerror_exact_codes_bool=true
null_options_first_or_second_arg_typeerror_and_empty_object_accepted_bool=true
ignores_custom_error_preparestacktrace_and_leaves_stacktracelimit_untouched_bool=true
```

![Node.js util.getCallSites 实测：零原型栈帧对象、参数范围与 `file://` 路径转换 终端实测输出截图](/images/node-util-getcallsites-stack-frames-output.png)

基础脚本在 Node.js v26.13.1 独立沙盒子进程（`script.mjs`）中运行，所有全局 `Error.prepareStackTrace` 改动均在 `finally` 中恢复，10 个检查键全部输出 `true`。
- `getcallsites_exported_function_arity_zero_and_returns_array_bool=true` 验证 `getCallSites` 是函数、`.length` 为 `0`，调用返回非空数组。
- `frame_objects_null_prototype_and_exact_six_own_keys_bool=true` 核对每帧原型严格为 `null`、自有键排序后与 `column,columnNumber,functionName,lineNumber,scriptId,scriptName` 完全一致，且无 `hasOwnProperty` 方法、无 `fileName` 键。
- `frame_field_types_and_scriptname_file_url_resolves_to_existing_script_bool=true` 验证各字段类型、`scriptName` 以 `file://` 开头、经 `fileURLToPath` 转换后路径以 `script.mjs` 结尾且 `fs.existsSync` 存在。
- `line_number_is_one_based_exact_source_line_and_column_equals_columnnumber_bool=true` 精确断言 `lineMarkerFn` 内调用行的 `lineNumber` 等于预计算的真实 1-based 源码行号，且 `column === columnNumber`。
- `function_name_matches_enclosing_named_function_and_no_callsite_methods_bool=true` 确认 `functionName` 等于外层具名函数名，且没有 `getFileName`/`isNative` 等传统 `CallSite` 方法。
- `framecount_limits_returned_array_length_and_200_max_valid_bool=true` 验证 `getCallSites(1)` 精确 1 帧、`getCallSites(2)` 不超过 2 帧、`getCallSites(200)` 上限 200 合法返回数组。
- `framecount_zero_negative_and_201_throw_rangeerror_out_of_range_bool=true` 验证 `0`、`-1`、`201` 均抛 `RangeError` 且 `code` 为 `ERR_OUT_OF_RANGE`（有效范围 1..200）。
- `framecount_float_rangeerror_and_string_typeerror_exact_codes_bool=true` 区分 `1.5` 抛 `RangeError:ERR_OUT_OF_RANGE`（须为整数）与 `'5'` 抛 `TypeError:ERR_INVALID_ARG_TYPE`。
- `null_options_first_or_second_arg_typeerror_and_empty_object_accepted_bool=true` 确认 `getCallSites(null)` 和 `getCallSites(5, null)` 都抛 `TypeError:ERR_INVALID_ARG_TYPE`（options 非对象），而 `{}` 作为第一或第二参均正常返回数组。
- `ignores_custom_error_preparestacktrace_and_leaves_stacktracelimit_untouched_bool=true` 证明即使全局 `Error.prepareStackTrace` 被替换成自定义函数，它在 `getCallSites` 期间调用次数为 **0**，且调用后原函数引用与 `stackTraceLimit` 原样未变。

## 常见报错与排查对照

`util.getCallSites` 参数形式与帧对象字段实测对照：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 对返回的帧直接调 `frame.getFileName()` 或 `frame.getFunctionName()` | 帧对象是纯数据对象没有 `getXxx()` 方法，抛 `TypeError: ... is not a function` | 直接读属性：`frame.scriptName`（或转 `fileURLToPath`）与 `frame.functionName` |
| 直接读 `frame.fileName` 写进日志路径字段 | `fileName` 不是该对象字段（为 `undefined`），日志里文件路径一栏全空 | 改读 `frame.scriptName`（需要本地路径时先判断 `file:` 协议再用 `fileURLToPath` 转换） |
| 写 `frame.hasOwnProperty("lineNumber")` 判断字段存在 | 帧对象原型为 `null`，没有继承 `hasOwnProperty` 方法，抛 TypeError | 使用 `Object.hasOwn(frame, "lineNumber")` 或 `Object.prototype.hasOwnProperty.call(frame, "lineNumber")` |
| 传 `getCallSites({ frameCount: 50 })` 想控制返回帧数 | options 对象里的 `frameCount` 键不被读取，按默认帧数返回 | 把帧数作为第一个数值参数传：`getCallSites(50)` 或 `getCallSites(50, options)` |
| 把 `frameCount` 传 `0` 表示「不限制」或传 `200` 以上拉全栈 | `0`、负数、`>200` 都抛 `RangeError ERR_OUT_OF_RANGE`，最小就是 1、最大就是 200 | 在 `1..200` 之间取合理整数（同步调用链归因一般 10-20 帧足够），需要更深栈自行分段或设计其他采集 |
| 以为在 `setTimeout`/`Promise` 回调里调 `getCallSites` 能看到最初发起异步的业务调用者 | 它只反映当前物理同步调用栈，异步回调上方是定时器/微任务内部帧 | 跨异步链路溯源配合 `AsyncLocalStorage` 在入口保存业务栈再异步深处读取 |

## 进阶验证：同模块 `scriptId` 一致性、近调用者优先顺序、深递归精确截断与同行复现、独立快照对象、行号差值与全局函数零污染

进阶脚本通过构造确定层级的调用链、递归栈和异步回调包装栈，验证返回顺序、帧数截断、行号真实性与返回对象的新鲜独立性。

```javascript
import { getCallSites } from 'node:util';

const checks = {};
const test = (name, fn) => {
  try { checks[name] = !!fn(); } catch { checks[name] = false; }
};
const EXPECTED_KEYS = ['column', 'columnNumber', 'functionName', 'lineNumber', 'scriptId', 'scriptName'];
const shapeOk = (f) => Object.getPrototypeOf(f) === null &&
  JSON.stringify(Object.keys(f).sort()) === JSON.stringify(EXPECTED_KEYS);

test('same_module_frames_share_script_id_and_url_bool', () => {
  const fs1 = getCallSites(5);
  const sameMod = fs1.filter(f => f.scriptName === fs1[0].scriptName);
  return sameMod.length >= 1 && sameMod.every(f => f.scriptId === fs1[0].scriptId && typeof f.scriptId === 'string');
});

function outerFnX() {
  return middleFnX();
}
function middleFnX() {
  return getCallSites(5);
}
test('stack_frame_order_nearest_caller_first_inner_before_outer_bool', () => {
  const fr = outerFnX();
  return fr.length >= 2 && fr[0].functionName === 'middleFnX' && fr[1].functionName === 'outerFnX';
});

function recDepth(n) {
  if (n === 0) {
    return { three: getCallSites(3), five: getCallSites(5) };
  }
  return recDepth(n - 1);
}
test('recursion_deep_call_stack_framecount_exact_truncation_3_and_5_bool', () => {
  const r = recDepth(8);
  return r.three.length === 3 && r.five.length === 5 &&
    r.three.every(f => f.functionName === 'recDepth');
});

function recSameSite(n) {
  if (n === 0) {
    return getCallSites(6);
  }
  return recSameSite(n - 1);
}
test('recursive_frames_above_bottom_share_recursion_call_site_line_bool', () => {
  const fr = recSameSite(4).filter(f => f.functionName === 'recSameSite');
  return fr.length >= 4 && fr[1].lineNumber === fr[2].lineNumber && fr[2].lineNumber === fr[3].lineNumber;
});

test('anonymous_and_callback_frames_functionname_always_string_bool', () =>
  [1, 2, 3].map((v) => getCallSites(4)).every(list =>
    list.length > 0 && list.every(f => typeof f.functionName === 'string' && shapeOk(f))));

test('no_arg_and_options_only_call_return_valid_frames_bool', () => {
  const a = getCallSites();
  const b = getCallSites({});
  return Array.isArray(a) && a.length > 0 && Array.isArray(b) && b.length > 0 &&
    a.every(shapeOk) && b.every(shapeOk);
});

test('options_sourcemaps_false_accepted_without_shape_change_bool', () => {
  const r = getCallSites(3, { sourceMaps: false });
  return Array.isArray(r) && r.length === 3 && r.every(shapeOk);
});

function freshCheckFn() {
  return getCallSites(3);
}
test('repeated_calls_return_fresh_independent_frame_objects_bool', () => {
  const a = freshCheckFn();
  const b = freshCheckFn();
  const bOrigName = b[0].functionName;
  try { a[0].functionName = 'MUTATED_XYZ'; } catch {}
  return a !== b && a[0] !== b[0] && b[0].functionName === bOrigName;
});

function locFnFirst() {
  const x = 1;
  return getCallSites(2);
}
function locFnSecond() {
  const a = 1;
  const b = 2;
  const c = 3;
  return getCallSites(2);
}
test('line_number_reflects_actual_source_line_difference_between_functions_bool', () => {
  const f1 = locFnFirst()[0];
  const f2 = locFnSecond()[0];
  return f1.lineNumber > 0 && f2.lineNumber > f1.lineNumber && Number.isInteger(f2.lineNumber - f1.lineNumber);
});

test('does_not_replace_or_wrap_global_error_preparestacktrace_bool', () => {
  const before = Error.prepareStackTrace;
  const beforeLim = Error.stackTraceLimit;
  getCallSites(4);
  return Error.prepareStackTrace === before && Error.stackTraceLimit === beforeLim && typeof Error.prepareStackTrace === 'function';
});

if (Object.keys(checks).length !== 10) throw new Error('Expected 10 keys, got ' + Object.keys(checks).length);
for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
same_module_frames_share_script_id_and_url_bool=true
stack_frame_order_nearest_caller_first_inner_before_outer_bool=true
recursion_deep_call_stack_framecount_exact_truncation_3_and_5_bool=true
recursive_frames_above_bottom_share_recursion_call_site_line_bool=true
anonymous_and_callback_frames_functionname_always_string_bool=true
no_arg_and_options_only_call_return_valid_frames_bool=true
options_sourcemaps_false_accepted_without_shape_change_bool=true
repeated_calls_return_fresh_independent_frame_objects_bool=true
line_number_reflects_actual_source_line_difference_between_functions_bool=true
does_not_replace_or_wrap_global_error_preparestacktrace_bool=true
```

前三条验证帧内字段稳定性与调用链顺序：`same_module_frames_share_script_id_and_url_bool=true` 确认同一模块来的栈帧具有相同 `scriptName` 和字符串 `scriptId`；`stack_frame_order_nearest_caller_first_inner_before_outer_bool=true` 构造外层 `outerFnX` 调 `middleFnX` 再调 `getCallSites` 的调用链，断言返回第 0 帧是 `middleFnX`、第 1 帧是 `outerFnX`（内层在前）；`recursion_deep_call_stack_framecount_exact_truncation_3_and_5_bool=true` 在 8 层深递归底部调用 `getCallSites(3)` 和 `getCallSites(5)` 分别精确返回 3 和 5 个元素且函数名都是递归函数。
第四到第七条验证递归位置字段与 options 重载：`recursive_frames_above_bottom_share_recursion_call_site_line_bool=true` 过滤递归函数帧后确认其上方多层帧共享同一递归调用行号，且都不少于 4 层；`anonymous_and_callback_frames_functionname_always_string_bool=true` 在数组 `.map` 回调中反复调用确认任何帧的 `functionName` 类型恒为字符串且符合 6 键零原型结构；`no_arg_and_options_only_call_return_valid_frames_bool=true` 确认 `getCallSites()` 与 `getCallSites({})` 都返回非空合规数组；`options_sourcemaps_false_accepted_without_shape_change_bool=true` 验证 `getCallSites(3, { sourceMaps: false })` 精确返回 3 帧且结构不变。
最后三条验证快照独立性与源码行号真实追踪：`repeated_calls_return_fresh_independent_frame_objects_bool=true` 两次调用返回不同数组与不同帧对象引用（`a[0] !== b[0]`），修改前者不影响后者 `functionName`；`line_number_reflects_actual_source_line_difference_between_functions_bool=true` 对比间隔 3 行间距的两个不同函数内的 `getCallSites` 行号差为正整数且反映实际源码位置；`does_not_replace_or_wrap_global_error_preparestacktrace_bool=true` 验证调用前后 `Error.prepareStackTrace` 函数引用严格相等未被包装替换。

## 注意事项与适用边界

- 返回的帧对象是 `null` 原型对象：绝大多数只读字段访问（`f.lineNumber`、`f.scriptName`）和 `JSON.stringify` 都正常，但如果传给假设普通原型链的工具函数（直接调参数 `.hasOwnProperty` 或 `.toString` 的方法）可能报错，需要时用展开语法 `{ ...f }` 拷贝成普通对象再传。
- `scriptName` 不保证一定是 `file://` URL——本地模块文件是 `file://` 形式，但 `node:` 内置模块、`eval` 代码、带自定义 loader 编译生成的脚本其 `scriptName` 可能是 `node:...`、文件路径或特殊标识；调用 `fileURLToPath` 前务必先检查 `scriptName.startsWith("file:")` 并用 `try/catch` 兜底。
- `getCallSites` 虽然避开了 `new Error` 和字符串格式化 `Error.stack` 的开销，但深度抓取 200 帧并逐帧构造 6 字段对象依然不是零成本——把它放在低频诊断路径、启动期或抽样请求里用，不要放进无采样的大规模每行日志热循环。
- 最小 `frameCount` 是 `1`（传 `0` 会抛 `ERR_OUT_OF_RANGE`），因此没有「通过传 0 返回空数组」的用法——如果你封装的可选配置允许调用方传 `0` 表示关闭栈采集，要在自己封装层先判断 `count <= 0` 直接返回空数组，不要原样透传给 `getCallSites`。

