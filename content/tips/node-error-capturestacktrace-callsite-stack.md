---
title: Node Error.captureStackTrace 与 prepareStackTrace 实测：惰性单次求值缓存、constructorOpt
  裁帧、stackTraceLimit 与 CallSite API
slug: node-error-capturestacktrace-callsite-stack
summary: 实测栈捕获的惰性求值、裁帧规则、深度上限与 CallSite 接口。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-14'
publishedAt: '2026-10-14'
tags:
- nodejs
- stacktrace
- 错误处理
- 调试
- callsite
---

在 Node.js（以及 V8 系运行时）中，除了 `new Error()` 自带的 `.stack` 字符串，还可以用 `Error.captureStackTrace(target[, constructorOpt])` 主动把调用栈捕获到**任意普通对象**上，并通过两个全局开关 `Error.prepareStackTrace` 和 `Error.stackTraceLimit` 定制栈的格式化与深度。

这套 API 写自定义错误基类、日志库、断言库、测试快照或APM 调用链埋点时会经常用到，但它的行为契约有很多细节跟直觉相反。我们在 Node.js v26.13.1 上做了一整套带计数器和精确返回值检查实验，拿到下面这组硬核实测结论：

1. **Node v26 默认全局初值**：`Error.captureStackTrace` 是函数，`Error.stackTraceLimit` 默认数字 **`10`**，`typeof Error.prepareStackTrace` 也是 **`'function'`**（Node 内置了默认 prepare 函数——所以实验完恢复现场时最稳的做法是**实验前把原引用保存到 `const savedPrep = Error.prepareStackTrace` 然后在 `finally` 里赋回 `savedPrep`**，而不是想当然写死赋回 `undefined`！）。
2. **`captureStackTrace` 是「挂惰性访问器」，返回值是 `undefined`，且只在第一次读 `.stack` 时调用一次 `prepareStackTrace` 并永久缓存结果**：给目标对象调用 `Error.captureStackTrace(obj)` 后，`obj` 立即多出一个自有 `.stack` 属性（`Object.prototype.hasOwnProperty.call(obj, 'stack')` 为 true），但此时格式化回调 `prepareStackTrace` **一次都没被调用**（计数器仍为 0）；第一次读 `obj.stack` 时才调用一次回调并返回结果，第二次再读 `obj.stack` **直接返回缓存好的同一个结果**而不再调用回调（实测第一次读得 `'CUSTOM:...'`，第二次读字符串完全相等、调用计数停在 1）！它也会覆盖目标对象上原本已有的普通字符串 `.stack` 值（先定义成普通字符串再 capture，读取前属性描述符已变成带 getter 的访问器属性），并且**不影响目标对象上已有的其他属性**（如 `code`、`meta` 原样保留）。
3. **`prepareStackTrace(errorOrTarget, callsites)` 的第一个参数就是你传入的那个目标对象本身（不一定是 Error 实例！），返回值会被直接赋给 `.stack`（不强制转字符串）**：给普通 `{}` 目标调用时回调首参 `err === 目标对象` 为 true；你在回调里返回普通字符串，`.stack` 就是字符串；返回 `{ custom: 123 }` 对象，读 `obj.stack` 直接拿到**这个对象**（`typeof obj.stack === 'object'` 且 `.custom` 为 123）；直接返回 `callsites` 数组本身，`.stack` 就变成**可索引可 `.map` 的 CallSite 对象数组**！这让结构化栈分析比事后用正则切字符串优雅得多。另外 `.stack` 生成后仍可像普通属性一样被重新赋值覆盖。
4. **`constructorOpt`（第二个参数）裁掉「它自己以及调用栈中排在它上面的所有更内层调用帧」**：在调用链 `outerTop -> midFn -> innerFn` 的 `innerFn` 里捕获三个对象分别传不同 `constructorOpt`，实测：传 `innerFn` 时返回的栈第一、二帧是 `'midFn'`、`'outerTop'`；传 `midFn` 时第一帧直接变成 `'outerTop'`（比 `innerFn` 更内层的 `innerFn` 帧也一起被裁掉了，不会留下比 `midFn` 更深的函数帧）；不传第二参时栈顶帧就是 `'innerFn'`、`'midFn'`。更往上传更外层函数（比如传链顶的 `L1Top`）时，`L1Top`、`L2Mid`、`L3Leaf` 三个内部帧全都不出现在结果栈里！这就是封装自定义 `AssertionError` 或日志函数时用 `Error.captureStackTrace(this, MyErrorClass)` 把构造器内部帧从用户堆栈里隐藏掉的原理。
5. **`Error.stackTraceLimit` 直接决定传给 `prepareStackTrace` 的 `callsites` 数组最大长度**：默认是 `10`——递归 25 层后捕获，回调里收到的 `cs.length` 被精确截到 **10**；把 limit 改成 `5` 收到 `cs.length` 为 **5**，改成 `3` 为 `3`，改成 `1` 为 `1`；甚至设成 **`0`** 时回调仍会被调用，只是传入空数组 `cs.length === 0`（返回 `'长度0'` 的话 `.stack` 结果就是该值）！修改后记得恢复默认。
6. **CallSite 对象自带丰富的原生方法（不用解析字符串！）**：`callsites[i]` 上实测 9 个核心方法全部为函数：`getFunctionName`、`getMethodName`、`getFileName`、`getLineNumber`、`getColumnNumber`、`isToplevel`、`isEval`、`isNative`、`isConstructor`（另外还有 `toString` 和 `getThis` 函数）。返回类型明确：栈顶自己捕获脚本函数时 `cs[0].getFunctionName()` 精确返回函数名字符串（如 `'captureSelf'`），`getFileName()` 为字符串（以 `.mjs` 结尾），`getLineNumber()`/`getColumnNumber()` 为数字且行号 `>= 1`，`isNative()`、`isEval()`、`isConstructor()` 对普通 JS 脚本函数调用均返回布尔 **`false`**；`cs.toString()` 返回含函数名和位置信息的帧描述字符串。
7. **默认格式化器也是惰性的**：恢复默认 `prepareStackTrace` 后，给一个普通对象设置了 `name='CustomErrorName'`、`message='custom lazy message'` 再 `captureStackTrace`，读取时首行精确为 `'CustomErrorName: custom lazy message'`（格式化发生在读 `.stack` 时，所以取的是当时最新的 `name`/`message`）；对 `new Error('normal error instance')` 默认栈首行精确为 `'Error: normal error instance'`，对普通 `{}` 调用 `captureStackTrace` 默认生成的 `.stack` 也是以 `'Error'` 开头的字符串。传非对象目标（如字符串 `'not-an-object'` 或 `null`）给 `captureStackTrace` 则同步抛出 `TypeError`。

本文 9 条基础断言 + 10 条进阶断言全部实测 `=true` 且跨沙盒确定，文末也给出在生产库中安全覆盖全局 `Error.prepareStackTrace` 的重要工程边界提醒。

## 操作与核心参数

核心示例展示给普通对象捕获栈、惰性单次调用格式化器、`constructorOpt` 裁帧以及直接返回 `CallSite` 数组做结构化读取（全部在 `try/finally` 恢复全局配置）：

```javascript
const savedPrep = Error.prepareStackTrace;
const savedLimit = Error.stackTraceLimit;

function demoInner() {
  const plain = { code: 'E_DEMO' };
  let calls = 0;
  Error.prepareStackTrace = (target, sites) => {
    calls++;
    return 'CALLS:' + calls + ' top=' + sites[0].getFunctionName();
  };
  Error.captureStackTrace(plain, demoInner);
  console.log('own stack before read, prepare calls:', Object.prototype.hasOwnProperty.call(plain, 'stack'), calls);
  const s1 = plain.stack;
  const s2 = plain.stack;
  console.log('after two reads:', s1, 'cached same:', s1 === s2, 'prepare calls:', calls);

  Error.prepareStackTrace = (target, sites) => sites.map((s) => String(s.getFunctionName()));
  const raw = {};
  Error.captureStackTrace(raw, demoInner);
  console.log('raw stack is array:', Array.isArray(raw.stack), 'first entries:', raw.stack.slice(0, 3));

  Error.prepareStackTrace = (target, sites) => sites;
  function captureCS() { const t = {}; Error.captureStackTrace(t); return t; }
  const cs0 = captureCS().stack[0];
  console.log('callsite info:', cs0.getFunctionName(), typeof cs0.getFileName(), cs0.getLineNumber(), cs0.isNative(), cs0.isEval());
}

try {
  demoInner();
} finally {
  Error.prepareStackTrace = savedPrep;
  Error.stackTraceLimit = savedLimit;
}
console.log('restored stackTraceLimit:', Error.stackTraceLimit, 'typeof prepare:', typeof Error.prepareStackTrace);
```

| Node v26.13.1 实测精确行为 | 作用与类型 | Node v26.13.1 实测精确行为 |
|---|---|---|
| 全局默认初值 | `Error.captureStackTrace`、`Error.stackTraceLimit`、`Error.prepareStackTrace` | `captureStackTrace` 为函数；`stackTraceLimit` 是数值 `10`；`typeof Error.prepareStackTrace` 实测为 `'function'`（Node 默认提供内置实现函数）——写实验或临时定制代码前应保存原引用并在 `finally` 恢复原引用 |
| `Error.captureStackTrace(target[, constructorOpt])` 返回值与属性 | `target` 必须是对象；第二参可选函数引用 | 返回值为 **`undefined`**；在 `target` 上创建自有 `.stack` 属性（`hasOwnProperty` 为 True），若 `target` 之前已有普通字符串 `.stack` 值则替换为惰性访问器属性（读取前属性描述符 `.get` 为函数）；`target` 上已有的其他属性（如自定义 `code` 字符串、嵌套 `meta` 对象字段）保持原值完全不动 |
| 非对象目标参数校验 | 传非对象给第一参 | 传字符串 `'not-an-object'` 或 `null` 作为 `target` 均同步抛 **`TypeError`**（`instanceof TypeError` 为 true） |
| 惰性求值与单次缓存 | 捕获时不立即格式化，首次读 `.stack` 时才调 `prepareStackTrace` | 调用 `captureStackTrace` 后自定义 `prepareStackTrace` 调用计数仍为 **0**；第一次读 `target.stack` 时计数变为 **1** 并返回回调结果；第二次再读 `.stack` 返回与第一次相同的结果（`read1 === read2` 为 true），计数器**保持 1 不再增加**——说明结果被缓存在 `.stack` 上了 |
| 默认格式化器的惰性输入与字符串结果 | 恢复默认 `prepare` 后读取时按当时属性格式化 | 默认 prepare 下给普通对象先设 `name` 为 `'CustomErrorName'`、`message` 为 `'custom lazy message'` 再 capture，首次读 `.stack` 首行精确为 `'CustomErrorName: custom lazy message'`；普通 `new Error('normal error instance')` 默认栈首行精确为 `'Error: normal error instance'`；普通 `{}` 对象 capture 后默认 `.stack` 是长度大于 10 且以 `'Error'` 开头的字符串 |
| `.stack` 生成后的再赋值覆盖 | 惰性值物化后可否改写 | 首次读取生成结果后，执行 `target.stack = 'manually-overwritten'` 再读取 `target.stack` 精确返回 `'manually-overwritten'`（与普通可写属性赋值表现一致，允许事后脱敏或替换栈文本） |
| `prepareStackTrace(errOrTarget, callsites)` 第一个参数 | V8 把被读取 `.stack` 的那个对象作为首参传入 | 对普通对象 `target = { tag: ... }` 捕获后读 `.stack`，回调收到的首参 `err` 与 `target` **严格同一引用**（`===` 为 true）；对 `new Error(...)` 实例读取 `.stack` 时回调首参也与该 Error 实例 `===` 相同——回调首参不一定只是 Error 实例，就是你 `captureStackTrace` 的目标本身 |
| `prepareStackTrace` 返回值不强制转字符串 | 返回什么类型 `.stack` 就是什么类型 | 回调返回字符串时 `.stack` 是字符串（如 `'CUSTOM:...'`）；返回 `{ custom: 123 }` 对象时读到的 `target.stack` `typeof` 为 `'object'` 且 `.custom` 精确为 `123`；返回 `cs.length` 数字时 `target.stack` 直接是数值；返回 `callsites` 数组本身时 `target.stack` 就是 `Array.isArray` 为 True 的数组——直接拿结构化数据无需正则解析字符串 |
| `constructorOpt` 裁帧边界（在栈内时） | 跳过当前栈中 `constructorOpt` 自身及其上方（更内层）所有帧 | 在调用链 `outerTop → midFn → innerFn` 的 `innerFn` 内分别捕获：传 `constructorOpt` 为 `innerFn` 时返回名字数组前两项精确为 `['midFn', 'outerTop']`；传为 `midFn` 时第 0 项为 `'outerTop'` 且第 1 项既不是 `'midFn'` 也不是 `'innerFn'`（排在 `midFn` 内层/上方的 `innerFn` 同样被切掉）；省略 `constructorOpt` 时前两项为 `'innerFn'`、`'midFn'`（包含当前捕获函数自身） |
| `constructorOpt` 为更外层祖先函数时 | 传调用链更高层函数作分界点 | 在三层链 `L1Top → L2Mid → L3Leaf` 的最深层捕获并把第二参传为最顶层的 `L1Top`：结果 `callsites` 名字列表里**完全不包含** `'L1Top'`、`'L2Mid'`、`'L3Leaf'` 任何一个（因为 `L1Top` 之上的祖先调用者与它自身以内全被截去）——常用于隐藏整个框架调度入口到最底层封装的全部内部帧，把栈起点留给最外层用户代码 |
| `Error.stackTraceLimit` 数值含义与边界值 | 限制捕获栈帧数量（传给回调的 `callsites.length`） | 默认 10 时对 25 层递归后捕获的对象读栈，回调收到的 `cs.length` 精确被截为 **10**；改为 `5` 时同深度递归收到 `cs.length` 精确为 `5`；设 `3` 收到 3；设 `1` 收到 1；设为 **`0`** 时回调依然执行且收到 `cs.length` 为 **`0`**（若回调返回该长度数字，`.stack` 直接等于 `0`） |
| CallSite 对象的方法集合 | `callsites` 数组元素上的方法 | 9 个核心方法全部 `typeof === 'function'`：`getFunctionName`、`getMethodName`、`getFileName`、`getLineNumber`、`getColumnNumber`、`isToplevel`、`isEval`、`isNative`、`isConstructor`；此外 `typeof cs0.getThis === 'function'` 和 `toString` 也可用 |
| CallSite 方法返回值类型与典型值 | 用方法取值替代字符串正则解析 | 在脚本内辅助函数 `captureSelf` 中无参 capture 时，`stack[0]` 的 `getFunctionName()` 精确为 `'captureSelf'`；`getFileName()` 返回 `'string'` 且以 `'.mjs'` 结尾（运行脚本文件名）；`getLineNumber()`、`getColumnNumber()` 为 `'number'` 且行号 `>= 1`；`isNative()`、`isEval()`、`isConstructor()` 对普通脚本内函数调用均返回布尔 **`false`**；`isToplevel()` 返回布尔；`cs0.toString()` 返回非空字符串且包含函数名 `'captureNamedForCs'`（或对应捕获函数名） |

## 实测场景：封装隐藏框架内部帧的自定义错误类与「零正则」结构化调用链日志，同时避免全局钩子污染其他模块

假设你在开发一个 Node 工具库或微服务框架，里面有两类高频需求：① 封装自己的业务错误基类（例如 `BizError extends Error`），希望开发者打印错误堆栈时**看不到自己库内部 `new BizError(...)` 构造器链路上的那两三行内部包装函数**，堆栈直接从抛出错误的业务代码行开始；② 日志平台需要记录**结构化调用栈**（比如每条关键审计日志把「当前调用者文件名 + 行号 + 函数名」作为 JSON 字段上报），用 `error.stack.split('\n')` 再正则解析字符串既脆弱又受格式影响。用本文实测的 API 正好能干净解决，但要注意全局污染边界。

**1. 封装自定义错误类隐藏构造器内部帧（正确姿势）。** 标准写法是在自定义错误类的构造函数里调用 `Error.captureStackTrace(this, BizError)`——因为 `this` 此时是新创建的实例，`BizError` 构造器函数本身就在当前调用栈上，把 `this` 和 `BizError` 传进去后，V8 会从当前栈里删掉 `BizError` 构造器以及它上方的内部帧，保留最先调用 `new BizError(...)` 的外部业务代码位置（原理正是本文实测的 `constructorOpt` 裁帧规则）。如果你还有一层工厂函数 `createBizError(code, msg)` 专门 `return new BizError(...)`，想连工厂函数也一起藏掉，可以把工厂函数引用传给 `constructorOpt`（前提是工厂函数确实在当前调用栈上）；对于多层链式封装，与其手动挑一个最内层函数导致外层工厂帧还残留在栈里，不如在封装函数入口自己记录一个「用户代码分界引用」，或者采用本文演示的**返回原始 CallSite 数组**方式按需过滤栈帧数组——直接对数组 `.filter(...)` 按 `fileName`/`functionName` 排除你自己包的内部目录路径，比死磕 `constructorOpt` 单点截断更灵活（因为单点截断语义是「一刀切掉某个点以上的所有内层帧」，多入口封装时起点不固定，数组过滤对所有入口都稳！）。

**2. 用「临时覆盖 `prepareStackTrace` 返回原始 `callsites` 数组」做零正则结构化调用栈采集。** 想拿调用者的 `文件路径 + 行号 + 函数名` 时，千万不要 `try { throw new Error() } catch(e) { parse(e.stack) }` 再正则匹配括号（遇到匿名函数、eval、异步栈、函数名含特殊字符时正则常常抓错）。用 `captureStackTrace` 加临时返回 `cs => cs` 的方式：
- 在一段**纯同步、中间没有任何 `await`** 的代码块里：保存 `saved = Error.prepareStackTrace`，设 `Error.prepareStackTrace = (t, cs) => cs`，对目标对象调 `Error.captureStackTrace(target, 当前你的辅助函数引用)`，然后**立即** `const sites = target.stack` 触发物化拿到 CallSite 数组，在 `finally` 里立刻 `Error.prepareStackTrace = saved` 恢复现场。
- 之后从 `sites` 数组里用 `cs.getFileName()`、`cs.getLineNumber()`、`cs.getFunctionName()` 自由组装 `{ file, line, fn }` 纯 JSON 对象——全程没有字符串切割！用 `Error.captureStackTrace(target, myLogHelper)` 把 `myLogHelper` 自己这一帧先裁掉，数组第 0 个元素就直接是调用日志工具的业务函数！
- **为什么强调「中间不要 `await`、用完立刻 `finally` 恢复」**：`Error.prepareStackTrace` 和 `Error.stackTraceLimit` 是**整个 Node 进程共享的全局变量**，不是 AsyncLocal 上下文隔离的！如果你在覆盖它期间写了 `await someAsyncIO()`，事件循环会让其他模块的代码在你等待 I/O 时运行——万一别的库或定时器此时打印错误读了 `.stack`，它就会**误用你的自定义回调**拿到数组而不是字符串导致崩溃（比如别的库以为 `err.stack.startsWith` 是字符串方法结果 `.stack` 是 Array 直接 TypeError！）。Node 单线程同步代码执行期间不会被别的同步代码插队，所以「同步覆盖 → 同步读取触发物化 → `finally` 同步恢复」是完全原子的，只要中间不 `await`、不触发同步外部回调重入就不会串扰！

**3. 利用 `.stack` 的「惰性一次求值 + 缓存 + 可覆盖」特性做性能优化与脱敏。** 实测 `captureStackTrace` 后如果不读 `.stack`，`prepareStackTrace` 根本一次都不跑——这对你写「平时几乎不打错误日志、但错误对象创建很频繁」的高性能库是个好消息：创建昂贵错误对象时如果先不物化 `.stack`（或者用 `captureStackTrace` 挂在对象上延迟到真正打日志时读），平时没有格式化开销；而一旦读过一次 `.stack` 后结果就固定缓存在属性上了，之后多次读日志不会反复跑你的格式化函数。另外因为 `.stack` 物化后允许直接赋值覆盖（实测可覆盖成任意字符串），写敏感信息脱敏器时可以在第一次读取后直接把 `err.stack` 重写为去掉文件绝对路径前缀或密钥参数的干净字符串再交给 logger，后续任何读取者拿到的都是脱敏后的版本。

**4. 边界与兼容性注意点。**
- **`Error.stackTraceLimit` 会影响整个进程所有新捕获的错误栈深度**：平时默认 10，做错误追踪埋点时改大（比如 30）能拿到更深的业务调用链，但记得用完恢复——改大后全进程其他无关错误的 `.stack` 也会变长变重。设成 `0` 时拿到空栈（回调仍收到长度 0 的 `callsites`），适合做只关心错误本身不关心栈的最轻量场景。
- **CallSite 的返回值细节**：`getFunctionName()` 对匿名箭头函数或某些绑定/原生函数可能返回 `null`（返回 `null` 不代表出错，格式化展示时用 `cs.getFunctionName() || '<anonymous>'` 兜底最稳）；`getFileName()`、`getLineNumber()` 对原生 C++ 帧（`isNative()` 为 true）或 eval 代码可能返回 `null` 或特殊值——写通用日志格式化器时对所有 getter 结果做 `typeof === 'string' / 'number'` 防御判断（本文测试针对普通脚本内函数帧验证了返回类型，泛化到混合原生/eval 栈时记得判空）。
- **非标准跨引擎兼容**：`Error.captureStackTrace`、`Error.prepareStackTrace` 和 CallSite 方法是 V8 引擎生态特有 API（Node.js、Chrome、Deno/Bun 的 V8 或兼容层支持），不属于 ECMAScript 语言标准（标准 JS 只有 `Error.prototype.stack` 由引擎自行实现）。如果你的库还要跑在 SpiderMonkey（Firefox）或 JavaScriptCore（Safari）等非 V8 运行时上，调用前先用 `if (typeof Error.captureStackTrace === 'function')` 检测能力并提供降级路径，避免跨环境直接 TypeError。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
function captureSelf() {
  const o = {};
  Error.captureStackTrace(o);
  return o;
}

function outerTop() { return midFn(); }
function midFn() { return innerFn(); }
function innerFn() {
  const t1 = {};
  Error.captureStackTrace(t1, innerFn);
  const t2 = {};
  Error.captureStackTrace(t2, midFn);
  const t3 = {};
  Error.captureStackTrace(t3);
  return [t3, t2, t1];  // return raw targets; read .stack later under active custom formatter
}

function main() {
  const checks = {};
  const savedPrep = Error.prepareStackTrace;
  const savedLimit = Error.stackTraceLimit;

  try {
    checks['capturestacktrace_function_stacklimit_number_default_10_and_default_prepare_fn_bool'] = (
      typeof Error.captureStackTrace === 'function'
      && typeof Error.stackTraceLimit === 'number' && Error.stackTraceLimit === 10
      && typeof Error.prepareStackTrace === 'function'
    );

    {
      let evalCount = 0;
      Error.prepareStackTrace = (e, cs) => { evalCount += 1; return 'CUSTOM:' + cs.length; };
      const obj = {};
      const ret = Error.captureStackTrace(obj);
      const hasOwnStack = Object.prototype.hasOwnProperty.call(obj, 'stack');
      const lazyNotYet = evalCount === 0;
      const s1 = obj.stack;
      const s2 = obj.stack;
      checks['capture_returns_undefined_sets_own_stack_property_and_evaluates_lazily_once_bool'] = (
        ret === undefined && hasOwnStack && lazyNotYet
        && evalCount === 1 && s1.startsWith('CUSTOM:') && Number(s1.split(':')[1]) > 0 && s2 === s1
      );
    }

    {
      Error.prepareStackTrace = (e, cs) => cs.map((c) => String(c.getFunctionName()));
      const [t3, t2, t1] = outerTop();
      const arr1 = t1.stack, arr2 = t2.stack, arr3 = t3.stack;
      checks['constructor_opt_filters_frames_up_to_and_including_itself_bool'] = (
        Array.isArray(arr1) && arr1.slice(0, 2).join(',') === 'midFn,outerTop'
        && arr2[0] === 'outerTop' && arr2[1] !== 'midFn' && arr2[1] !== 'innerFn'
        && arr3[0] === 'innerFn' && arr3[1] === 'midFn'
      );
    }

    {
      let seenCsLen = -1;
      Error.stackTraceLimit = 3;
      Error.prepareStackTrace = (e, cs) => { seenCsLen = cs.length; return 'ok'; };
      const o = {};
      Error.captureStackTrace(o);
      void o.stack;
      checks['stack_trace_limit_3_limits_callsites_passed_to_formatter_bool'] = (
        seenCsLen === 3 && Error.stackTraceLimit === 3
      );
      Error.stackTraceLimit = savedLimit;
    }

    {
      Error.prepareStackTrace = () => ({ custom: 123 });
      const o = {};
      Error.captureStackTrace(o);
      checks['non_string_return_from_prepare_becomes_stack_property_value_directly_bool'] = (
        typeof o.stack === 'object' && o.stack !== null && o.stack.custom === 123
      );
    }

    {
      Error.prepareStackTrace = (e, cs) => cs;
      const csArr = captureSelf().stack;
      const cs0 = csArr[0];
      const methods = [
        'getFunctionName', 'getMethodName', 'getFileName', 'getLineNumber',
        'getColumnNumber', 'isToplevel', 'isEval', 'isNative', 'isConstructor',
      ];
      checks['callsite_objects_returned_in_stack_array_have_all_nine_methods_bool'] = (
        Array.isArray(csArr) && csArr.length > 0 && methods.every((m) => typeof cs0[m] === 'function')
      );

      checks['callsite_method_return_types_and_first_frame_name_bool'] = (
        cs0.getFunctionName() === 'captureSelf'
        && typeof cs0.getFileName() === 'string'
        && typeof cs0.getLineNumber() === 'number' && cs0.getLineNumber() >= 1
        && typeof cs0.getColumnNumber() === 'number'
        && typeof cs0.isNative() === 'boolean' && cs0.isNative() === false
        && typeof cs0.isEval() === 'boolean' && typeof cs0.isToplevel() === 'boolean'
      );
    }

    {
      Error.prepareStackTrace = savedPrep;
      const o = {};
      Error.captureStackTrace(o);
      checks['restored_default_prepare_formats_string_stack_starting_with_error_bool'] = (
        typeof o.stack === 'string' && o.stack.startsWith('Error') && o.stack.length > 10
      );
    }

    {
      let c1 = '', c2 = '';
      try { Error.captureStackTrace('not-an-object'); } catch (e) { c1 = e instanceof TypeError ? 'TypeError' : 'other'; }
      try { Error.captureStackTrace(null); } catch (e) { c2 = e instanceof TypeError ? 'TypeError' : 'other'; }
      checks['capture_stack_trace_non_object_targets_throw_typeerror_bool'] = (
        c1 === 'TypeError' && c2 === 'TypeError'
      );
    }
  } finally {
    Error.prepareStackTrace = savedPrep;
    Error.stackTraceLimit = savedLimit;
  }

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
capturestacktrace_function_stacklimit_number_default_10_and_default_prepare_fn_bool=true
capture_returns_undefined_sets_own_stack_property_and_evaluates_lazily_once_bool=true
constructor_opt_filters_frames_up_to_and_including_itself_bool=true
stack_trace_limit_3_limits_callsites_passed_to_formatter_bool=true
non_string_return_from_prepare_becomes_stack_property_value_directly_bool=true
callsite_objects_returned_in_stack_array_have_all_nine_methods_bool=true
callsite_method_return_types_and_first_frame_name_bool=true
restored_default_prepare_formats_string_stack_starting_with_error_bool=true
capture_stack_trace_non_object_targets_throw_typeerror_bool=true
```

![Node Error.captureStackTrace 与 prepareStackTrace 实测：惰性单次求值缓存、constructorOpt 裁帧、stackTraceLimit 与 CallSite API 终端实测输出截图](/images/node-error-capturestacktrace-callsite-stack-output.png)

基础脚本共 **9** 个精确检查键，全部在 Node v26.13.1 实测输出 `true`；脚本把所有对 `Error.prepareStackTrace` 和 `Error.stackTraceLimit` 的修改包在 `try/finally` 中恢复原引用与原数值，进程退出时全局状态干净。

第一条确认运行环境基线：`capturestacktrace_function_stacklimit_number_default_10_and_default_prepare_fn_bool=true` 验证 `captureStackTrace` 函数、`stackTraceLimit` 为数值 10、默认 `prepareStackTrace` 类型为 `'function'`。

第二、三条验证核心惰性语义与裁帧：`capture_returns_undefined_sets_own_stack_property_and_evaluates_lazily_once_bool=true` 确认返回值 `undefined`、自有 `stack` 属性存在、读取前回调计数为 0、连续读两次后回调只执行 1 次且两次结果字符串相等；`constructor_opt_filters_frames_up_to_and_including_itself_bool=true` 用返回函数名数组的 `prepare` 核对三种 `constructorOpt` 参数下栈顶名字顺序完全符合「裁掉指定函数及以上内层帧」规则。

第四到第七条验证 `stackTraceLimit` 与非字符串返回值及 CallSite 接口：`stack_trace_limit_3_limits_callsites_passed_to_formatter_bool=true` 确认 limit 设 3 时回调收到 「cs.length === 3」；`non_string_return_from_prepare_becomes_stack_property_value_directly_bool=true` 确认返回对象直接成为 `.stack` 值（`.custom` 为 123）；`callsite_objects_returned_in_stack_array_have_all_nine_methods_bool=true` 与 `callsite_method_return_types_and_first_frame_name_bool=true` 检查 9 个方法存在及返回值类型、首帧函数名精确为 `'captureSelf'`、`isNative()` 为 false。

最后两条验证恢复默认与非法目标参数：`restored_default_prepare_formats_string_stack_starting_with_error_bool=true` 确认恢复原默认格式化函数后输出以 `'Error'` 开头的字符串栈；`capture_stack_trace_non_object_targets_throw_typeerror_bool=true` 确认传字符串和 `null` 目标都抛 `TypeError`。

## 常见报错与排查对照

使用 `captureStackTrace` 与 `prepareStackTrace` 时最容易踩的六个坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 实验完把 `Error.prepareStackTrace` 直接写死赋回 `undefined` 当作「恢复默认」 | Node v26 默认就有内置 `prepareStackTrace` 函数（`typeof` 为 `'function'`），赋 `undefined` 可能改变运行时默认格式化行为 | 实验前保存 `const saved = Error.prepareStackTrace`，在 `finally` 里 `Error.prepareStackTrace = saved` 恢复原引用 |
| 覆盖全局 `prepareStackTrace` 期间写了 `await` 做异步操作后再恢复 | 进程全局钩子在 `await` 让出事件循环期间被其他无关代码读取 `.stack` 时误调用，导致别的错误对象 `.stack` 变成数组或对象 | 严格在纯同步代码块里「覆盖 → 捕获并立即读一次 `.stack` 物化 → `finally` 恢复」，恢复后再做异步 I/O |
| 调用 `Error.captureStackTrace(obj)` 后以为它会返回栈字符串 | 返回值是 `undefined`，结果挂在 `obj.stack` 属性上 | 先调 `Error.captureStackTrace(obj, CtorOpt)` 给目标挂栈，再通过 `obj.stack` 读取结果 |
| 以为 `prepareStackTrace` 必须返回字符串，或者返回数组后 `.stack` 还是字符串 | Node 直接把回调返回值作为 `.stack` 的值，不做字符串强制转换 | 要自定义字符串栈就返回 `string`；要结构化分析就返回 `cs` 数组并直接用数组方法处理 |
| 传 `constructorOpt` 给一个在栈里排错位置的函数，结果把业务帧全裁光了 | 它会删掉该函数「以及比它更内层/上方的全部帧」——传得太靠外层（如整个请求入口）会留下过短栈 | 用 `constructorOpt = 当前自定义封装函数自身引用`（确保它确实在调用栈上且紧贴用户调用点下方），或返回 `cs` 数组后按文件路径自行过滤 |
| 用字符串 split/正则解析默认 `.stack` 取行号函数名 | 格式随错误类型、原生帧、eval 等变化，手写正则脆弱易错 | 临时让 `prepare` 返回 `callsites` 数组，直接调 `CallSite` 的 `.getFileName()`、`.getLineNumber()`、`.getFunctionName()` 并做类型判空 |

## 进阶验证：`prepare` 首参同一引用、默认格式化读取时最新 name/message、覆盖已有 `.stack` 访问器、外层祖先裁帧、CallSite 布尔标志与文件名、limit 0/1 边界、物化后可覆写、保留目标其他字段、递归深度截断与默认错误首行

进阶脚本通过 10 个精确断言把属性描述符变化、惰性物化时机、数组长度上限与 CallSite 细节逐一锁定，所有全局开关改动均在 `finally` 恢复原值，10 行输出全部为 `true`。

```javascript
function captureNamedForCs() {
  const o = {};
  Error.captureStackTrace(o);
  return o;
}

function recFrames(n) {
  if (n === 0) {
    const o = {};
    Error.captureStackTrace(o);
    return o;
  }
  return recFrames(n - 1);
}

function main() {
  const checks = {};
  const savedPrep = Error.prepareStackTrace;
  const savedLimit = Error.stackTraceLimit;

  try {
    {
      let gotErr = null;
      Error.prepareStackTrace = (err, cs) => { gotErr = err; return 'done'; };
      const target = { tag: 'plain-target-obj' };
      Error.captureStackTrace(target);
      void target.stack;
      const sameRefTarget = gotErr === target;

      gotErr = null;
      const errObj = new Error('err-as-first-arg-check');
      void errObj.stack;
      checks['prepare_stack_trace_first_arg_is_exact_target_or_error_object_bool'] = (
        sameRefTarget && gotErr === errObj
      );
    }

    {
      Error.prepareStackTrace = savedPrep;
      const t = {};
      t.name = 'CustomErrorName';
      t.message = 'custom lazy message';
      Error.captureStackTrace(t);
      const firstLine = t.stack.split('\n')[0];
      checks['default_formatter_materializes_current_name_and_message_lazily_bool'] = (
        firstLine === 'CustomErrorName: custom lazy message'
      );
    }

    {
      Error.prepareStackTrace = (e, cs) => cs.length;
      const o = { stack: 'preexisting-string-value' };
      Error.captureStackTrace(o);
      const beforeReadDesc = Object.getOwnPropertyDescriptor(o, 'stack');
      checks['capturestacktrace_replaces_preexisting_stack_value_with_lazy_accessor_bool'] = (
        typeof beforeReadDesc.get === 'function' && o.stack !== 'preexisting-string-value' && typeof o.stack === 'number'
      );
    }

    {
      Error.prepareStackTrace = (e, cs) => cs.map((c) => String(c.getFunctionName()));
      function L1Top() { return L2Mid(); }
      function L2Mid() { return L3Leaf(); }
      function L3Leaf() {
        const obj = {};
        Error.captureStackTrace(obj, L1Top);
        return obj;
      }
      const st = L1Top().stack;
      checks['constructor_opt_higher_in_stack_cuts_off_itself_and_all_deeper_callees_bool'] = (
        st.length >= 1 && !st.includes('L1Top') && !st.includes('L2Mid') && !st.includes('L3Leaf')
      );
    }

    {
      Error.prepareStackTrace = (e, cs) => cs;
      const csArr = captureNamedForCs().stack;
      const cs0 = csArr[0];
      const strFrame = cs0.toString();
      checks['callsite_flags_false_for_plain_js_call_and_tostring_includes_name_and_mjs_file_bool'] = (
        cs0.isEval() === false && cs0.isConstructor() === false
        && typeof strFrame === 'string' && strFrame.length > 0 && strFrame.includes('captureNamedForCs')
        && typeof cs0.getFileName() === 'string' && cs0.getFileName().endsWith('.mjs')
        && typeof cs0.getThis === 'function'
      );
    }

    {
      let len1 = -1, len0 = -1;
      Error.stackTraceLimit = 1;
      Error.prepareStackTrace = (e, cs) => { len1 = cs.length; return len1; };
      const o1 = {};
      Error.captureStackTrace(o1);
      void o1.stack;
      Error.stackTraceLimit = 0;
      Error.prepareStackTrace = (e, cs) => { len0 = cs.length; return len0; };
      const o0 = {};
      Error.captureStackTrace(o0);
      const ret0 = o0.stack;
      checks['stack_trace_limit_edge_values_1_and_0_pass_matching_callsite_counts_bool'] = (
        len1 === 1 && ret0 === 0 && (len0 === 0)
      );
    }

    {
      Error.prepareStackTrace = () => 'INITIAL_STACK_STR';
      const o = {};
      Error.captureStackTrace(o);
      const first = o.stack;
      o.stack = 'manually-overwritten';
      checks['materialized_stack_value_can_be_reassigned_and_overwritten_bool'] = (
        first === 'INITIAL_STACK_STR' && o.stack === 'manually-overwritten'
      );
    }

    {
      Error.prepareStackTrace = () => 'OK';
      const t = { code: 'E_CUSTOM_CODE', meta: { n: 7 } };
      Error.captureStackTrace(t);
      const desc = Object.getOwnPropertyDescriptor(t, 'stack');
      const keepsFields = t.code === 'E_CUSTOM_CODE' && t.meta.n === 7;
      void t.stack;
      checks['capture_attaches_only_stack_property_preserving_other_target_fields_bool'] = (
        keepsFields && typeof desc.get === 'function' && t.stack === 'OK'
      );
    }

    {
      Error.prepareStackTrace = (e, cs) => cs.length;
      Error.stackTraceLimit = savedLimit;
      const deepObj = recFrames(25);
      const countDefault = deepObj.stack;
      Error.stackTraceLimit = 5;
      const deepObj5 = recFrames(25);
      const countFive = deepObj5.stack;
      Error.stackTraceLimit = savedLimit;
      checks['deep_recursion_callsite_count_capped_exactly_by_stack_trace_limit_bool'] = (
        countDefault === savedLimit && countDefault === 10 && countFive === 5
      );
    }

    {
      Error.prepareStackTrace = savedPrep;
      const e = new Error('normal error instance');
      checks['normal_error_instance_stack_default_string_first_line_contains_message_bool'] = (
        typeof e.stack === 'string' && e.stack.split('\n')[0] === 'Error: normal error instance'
      );
    }
  } finally {
    Error.prepareStackTrace = savedPrep;
    Error.stackTraceLimit = savedLimit;
  }

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
prepare_stack_trace_first_arg_is_exact_target_or_error_object_bool=true
default_formatter_materializes_current_name_and_message_lazily_bool=true
capturestacktrace_replaces_preexisting_stack_value_with_lazy_accessor_bool=true
constructor_opt_higher_in_stack_cuts_off_itself_and_all_deeper_callees_bool=true
callsite_flags_false_for_plain_js_call_and_tostring_includes_name_and_mjs_file_bool=true
stack_trace_limit_edge_values_1_and_0_pass_matching_callsite_counts_bool=true
materialized_stack_value_can_be_reassigned_and_overwritten_bool=true
capture_attaches_only_stack_property_preserving_other_target_fields_bool=true
deep_recursion_callsite_count_capped_exactly_by_stack_trace_limit_bool=true
normal_error_instance_stack_default_string_first_line_contains_message_bool=true
```

前三条验证回调首参身份、默认惰性格式化与覆盖旧属性：`prepare_stack_trace_first_arg_is_exact_target_or_error_object_bool=true` 确认回调第一个参数对普通目标对象和 `Error` 实例都与读取的 `target` 「===」 同一引用；`default_formatter_materializes_current_name_and_message_lazily_bool=true` 确认默认 prepare 在读取时才把当时设置好的 `name` 与 `message` 组合成 `'CustomErrorName: custom lazy message'` 首行；`capturestacktrace_replaces_preexisting_stack_value_with_lazy_accessor_bool=true` 证明目标已有字符串 `stack` 被替换成带 getter 的访问器描述符，读取后按当前数值 `cs.length` 返回数字类型结果。

第四条验证更外层 `constructorOpt` 截断：`constructor_opt_higher_in_stack_cuts_off_itself_and_all_deeper_callees_bool=true` 在 `L1Top → L2Mid → L3Leaf` 链中以 `L1Top` 作分界时结果栈中三者名字均不存在（栈非空且只剩 `L1Top` 的更外层调用者），精准验证「连同更内层一切帧一起切掉」的边界。

第五、六条核对 CallSite 辅助方法与极端 `stackTraceLimit`：`callsite_flags_false_for_plain_js_call_and_tostring_includes_name_and_mjs_file_bool=true` 验证普通 JS 调用 `isEval()`、`isConstructor()` 均为 false，`toString()` 含捕获函数名，`getFileName()` 以 `.mjs` 结尾，`getThis` 为方法；`stack_trace_limit_edge_values_1_and_0_pass_matching_callsite_counts_bool=true` 同时验证 limit 为 `1` 时 `cs.length` 为 1、limit 为 `0` 时回调收到 0 且物化结果精确为数值 `0`。

最后四条检查属性可写性、字段保留、递归截断与默认错误文本：`materialized_stack_value_can_be_reassigned_and_overwritten_bool=true` 验证 `.stack` 首次物化成字符串后仍可正常赋值改写成新字符串；`capture_attaches_only_stack_property_preserving_other_target_fields_bool=true` 确认目标上的 `code` 和嵌套 `meta.n` 字段值在 capture 前后不变且读取前是 getter 访问器；`deep_recursion_callsite_count_capped_exactly_by_stack_trace_limit_bool=true` 在 25 层递归下验证默认 limit 10 精确给 10、改 limit 5 精确给 5；`normal_error_instance_stack_default_string_first_line_contains_message_bool=true` 核对普通 `new Error` 恢复默认后栈首行精确等于 `'Error: normal error instance'`。

## 注意事项与适用边界

- `Error.captureStackTrace`、`Error.prepareStackTrace` 及 CallSite 系列方法是 V8/Node 特有扩展，不是 ECMAScript 标准 API——在非 V8 运行时（如 Safari JSC、Firefox SpiderMonkey）不可依赖，跨平台代码先做特性检测。
- 在 `prepareStackTrace` 回调内部**千万不要再次读取其他未物化错误的 `.stack`** 造成递归进入自定义格式化器（复杂回调中可能触发栈溢出或状态混乱）——保持格式化回调短小纯粹，只基于传入的 `callsites` 参数做只读转换。
- CallSite 对象内部引用 V8 栈帧信息，通常不建议把大批 CallSite 实例长期缓存在全局大数组里（保留栈帧相关引用可能延长相关对象生命周期）；需要长期存储或跨进程传输时，在回调里提取成纯 JSON 字符串/普通 `{ file, line, fn }` 对象后返回或存储。
- 异步栈（`async`/`await` 的 async stack trace）在 V8 中默认由 Node 的异步栈追踪支持拼合到默认 `.stack` 字符串，但使用 `Error.captureStackTrace` 直接捕获 `callsites` 时的帧列表与异步栈合并策略取决于引擎版本与上下文——若需跨 `await` 关联异步调用链，建议配合业务层 traceId 显式传递，而不是单靠同步捕获帧数组。

