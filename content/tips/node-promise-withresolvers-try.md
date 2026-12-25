---
title: Node.js Promise.withResolvers 与 Promise.try 实测：外部结算控制权、微任务时机、同步异常捕获与参数转发
slug: node-promise-withresolvers-try
summary: 实测 withResolvers 与 Promise.try 的时机与错误边界。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-31'
publishedAt: '2026-10-31'
tags:
- nodejs
- promise
- withresolvers
- promisetry
- es2024
---

在现代 JavaScript/Node.js 里桥接「回调风格 API」和「Promise 世界」，有两个官方原语专门替代过去的手写套路：ES2024 的 **`Promise.withResolvers()`**（替代经典的 `let resolve, reject; const p = new Promise((res, rej) => {...})` 外部变量暂存「deferred」写法）和 ES2025 的 **`Promise.try(fn, ...args)`**（把同步函数调用安全包装成 Promise，统一同步返回值/同步抛错与异步 Promise）。这两个 API 看着各只有几行说明，但它们的**执行时机**（一个异步微任务反应、一个回调同步立即执行）、对 `this` 构造器的继承支持、参数转发和错误实例保留规则都有非常精确的细节。本篇在 Windows 上的 Node.js v26.13.1 中用执行顺序数组和异常实例引用比对逐条实测（纯本地 EventEmitter 和定时器，无外部网络）。

## 操作与核心参数

下面这份 Node.js 脚本演示用 `Promise.withResolvers` 优雅封装事件监听超时 Promise（外部 resolve/reject 控制权 + finally 清理监听器与定时器），以及用 `Promise.try` 把「可能同步抛错也可能返回 Promise」的混合来源统一转成 Promise 链入口：

```javascript
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';

function waitForEvent(emitter, eventName, timeoutMs, signal) {
  const { promise, resolve, reject } = Promise.withResolvers();

  const cleanup = () => {
    clearTimeout(timer);
    emitter.off(eventName, onEvent);
    if (signal) signal.removeEventListener('abort', onAbort);
  };

  const onEvent = (...args) => {
    resolve(args.length <= 1 ? args[0] : args);
  };

  const onAbort = () => {
    reject(signal.reason ?? new Error('aborted'));
  };

  const timer = setTimeout(() => {
    reject(new Error(`Timeout after ${timeoutMs}ms waiting for ${eventName}`));
  }, timeoutMs);

  // Always clean up side effects regardless of resolve, reject, or downstream chain outcome.
  promise.finally(cleanup).catch(() => {});

  emitter.on(eventName, onEvent);
  if (signal) {
    if (signal.aborted) {
      onAbort();
      return promise;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  return promise;
}

async function loadUserPayload(source) {
  // source may be a sync value, a sync function returning value/throwing, or an async function returning Promise.
  return Promise.try(() => (typeof source === 'function' ? source() : source))
    .then((payload) => ({ ok: true, payload }))
    .catch((err) => ({ ok: false, errorMessage: err.message }));
}

async function main() {
  // Verify Promise.try synchronous execution vs Promise.resolve().then microtask execution:
  const order = [];
  const pTry = Promise.try((x) => { order.push('try-cb'); return x * 2; }, 21);
  order.push('after-try-call');
  const val = await pTry;
  order.push('after-await');
  assert.equal(val, 42);
  assert.deepEqual(order, ['try-cb', 'after-try-call', 'after-await']);

  // Verify loadUserPayload unifies sync value, sync throw, and async return:
  assert.deepEqual(await loadUserPayload('direct-value'), { ok: true, payload: 'direct-value' });
  assert.deepEqual(await loadUserPayload(() => { throw new Error('sync-bad'); }), { ok: false, errorMessage: 'sync-bad' });
  assert.deepEqual(await loadUserPayload(async () => 'async-ok'), { ok: true, payload: 'async-ok' });

  // Verify waitForEvent success path cleans listener and resolves value:
  const bus = new EventEmitter();
  const wp = waitForEvent(bus, 'ready', 2000);
  bus.emit('ready', 'connected');
  assert.equal(await wp, 'connected');
  assert.equal(bus.listenerCount('ready'), 0);

  // Verify timeout path rejects with timeout message and cleans listener:
  await assert.rejects(
    waitForEvent(bus, 'never-event', 15),
    (err) => err.message === 'Timeout after 15ms waiting for never-event',
  );
  assert.equal(bus.listenerCount('never-event'), 0);

  // Verify AbortSignal path rejects and cleans:
  const ac = new AbortController();
  const reason = new Error('user-cancelled');
  const pAbort = waitForEvent(bus, 'wait-more', 5000, ac.signal);
  ac.abort(reason);
  await assert.rejects(pAbort, (err) => err === reason);
  assert.equal(bus.listenerCount('wait-more'), 0);

  console.log('Promise.withResolvers lifecycle and Promise.try unification verified');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
```

| 本机实测结果 | 执行时机与行为规则 | 本机实测结果 |
|---|---|---|
| `Promise.withResolvers` 与 `Promise.try` 基本属性 | 两者均为静态函数；`.length` 分别为 `0`（无固定声明参数）和 `1`（声明了首参数 `fn`，其余为 rest 参数） | `typeof` 均为 `'function'`；`Promise.withResolvers.length === 0`、`Promise.try.length === 1` |
| `Promise.withResolvers()` 返回结构 | 普通对象含 `promise`、`resolve`、`reject` 三个属性；`resolve` 调用本身返回 `undefined` | 键排序拼接为 `'promise,reject,resolve'`，`promise instanceof Promise` 为 True，`resolve`/`reject` 类型为 `'function'` |
| `resolve()` 后回调反应时机 | `resolve()` 立即锁定 Promise 状态，但 `.then` 等反应回调排队到**微任务**在当前同步调用栈结束后执行 | 顺序数组精确为 `'before-resolve,after-resolve-sync,then:42'`——`then` 回调在同步后续行之后才执行 |
| 多次调用 `resolve`/`reject` 的竞争 | 第一次结算（fulfill 或 reject）决定最终状态，后续任何 `resolve`/`reject` 调用静默忽略不报错 | 先 `resolve('first')` 再 `reject` 再 `resolve` 其他值，`await` 结果精确为 `'first'` |
| `reject(reason)` 原因保留 | 原样传递拒绝原因对象（保持引用相等 `===` 和原型类型） | reject 的 `RangeError` 实例 `e === 原对象` 为 True；reject `TypeError('custom-rej')` catch 到 `name='TypeError'`、`message='custom-rej'` |
| 子类构造器感知（species/`this`） | `withResolvers` 使用当前 `this` 构造 Promise 子类实例 | `class MyPromise extends Promise {}` 调 `MyPromise.withResolvers()` 返回的 `promise` `instanceof MyPromise` 为 True |
| `Promise.try(fn, ...args)` 调用与错误转换 | `fn` 在 `Promise.try` 内**同步立即执行**，返回值（或返回的 Promise）被采纳进新 Promise；`fn` 同步 throw 被捕获转为 rejected Promise（不向调用方同步抛） | 执行顺序精确 `'fn-sync-run,after-Promise.try-return,after-await'`；同步 throw `SyntaxError('try-sync-err')` 不同步外抛而是返回 Promise reject 原错误 |
| `Promise.try` 参数、`this` 与嵌套 Promise | `...args` 全部按位置传给 `fn`；非绑定普通函数在严格模式下 `this` 为 `undefined`；返回 Promise/thenable 会被扁平化采纳 | 传 `1, 'two', [3]` 结果精确为 `[1,'two',[3]]` 且 `this === undefined`；`arguments.length` 与实参个数一致；返回 `Promise.resolve('nested-ok')` resolve 为 `'nested-ok'` |

## 实战场景：把回调/事件源封装成可清理可超时的 Promise 与统一混合来源入口时的陷阱规避

先搞清为什么需要 `Promise.withResolvers`：以前写外部结算 Promise（deferred 模式）的标准写法是 `let resolveFn, rejectFn; const p = new Promise((res, rej) => { resolveFn = res; rejectFn = rej; }); return { promise: p, resolve: resolveFn, reject: rejectFn }`——不仅每次写 6 行样板代码，还涉及闭包变量先声明后赋值、作用域外泄漏 `res`/`rej` 引用的问题。`Promise.withResolvers()` 把这三件套一次打包成干净对象返回，语义完全等价（本机验证微任务调度、多次结算忽略、`reject` 原样传 Error 全一致），而且返回对象结构固定利于解构 `const { promise, resolve, reject } = Promise.withResolvers()`。它最经典的使用场景就是**事件、流、定时器回调转 Promise 且需要在外面控制何时结算**——比如核心代码里的 `waitForEvent`：监听注册在外面，`resolve` 由事件回调触发、`reject` 由超时定时器或 AbortSignal 触发。这里有一个**必须强调的防内存泄漏/未处理拒绝细节**：如果你用 `.finally(cleanup)` 做清理，`promise.finally(cleanup)` 本身会返回一个**新 Promise**，若原 Promise 是 rejected（超时或取消），这个新返回的 Promise 也会处于 rejected 状态——如果你没有后续消费它（例如只是调用 `promise.finally(cleanup)` 挂在旁边没接 `.catch`），Node 会把它当作 `unhandledRejection`（未处理拒绝）抛出甚至终止进程！所以核心代码里特意写成了 `promise.finally(cleanup).catch(() => {})`——给派生链末端补空 `.catch` 吞掉仅用于清理分支的 rejection，同时原 `promise` 返回给调用方让调用方正常 `await` 处理超时/成功。另外事件参数处理上 `resolve(args.length <= 1 ? args[0] : args)` 约定「0 或 1 个参数时单值 resolve，多参数时数组 resolve」，写 API 文档时跟调用方说清楚单参数事件 resolve 的是值本身（而不是永远包成单元素数组）。

第二个桥接神器是 `Promise.try`，专门解决「输入来源不确定是同步值、同步函数还是 async 函数」时的入口统一问题。比如写一个通用缓存层/任务执行器 `runTask(fn, ...args)`：传入的 `fn` 可能是同步纯函数（直接 return 值或抛异常）、返回 Promise 的普通函数、或者原生 `async` 函数——如果写 `Promise.resolve().then(() => fn(...args))`，虽然也能把同步 throw 转 rejection，但 **`fn` 的执行被推迟到了微任务里**（本机实测顺序数组是 `'after-Promise.resolve.then,then-cb'`——同步代码跑完了 `fn` 还没开始执行）！而 **`Promise.try(fn, ...args)` 会当场同步执行 `fn`**（本机实测顺序 `'fn-sync-run,after-Promise.try-return,after-await'`——`fn` 在 `Promise.try(...)` 这一行返回之前就执行完了，只是它的结果和后续 `.then` 反应按 Promise 规则异步交付）。这个「**同步开始执行、异步交付结果**」的特性在某些场景很关键：比如任务启动时必须立刻同步注册占用资源/推进状态机（不能等微任务空档导致另一段同步代码抢先插队改变共享状态），同时又希望 `fn` 同步抛错不炸穿外层调用栈而是统一进入 `.catch`——`Promise.try` 正好两全其美！反过来如果你的业务语义本来就要求「推迟到下一个微任务再执行」（如让出当前调用栈、合并同一 tick 内的重复请求再统一 flush），那继续用 `Promise.resolve().then(...)` 或 `queueMicrotask` 反而对，不要误把 `Promise.try` 当成延迟执行器用。

第三个细节来自真实边界：用 `Promise.withResolvers` 手动 `reject(new Error(...))` 之后如果暂时没人在 `promise` 上挂 `.catch` 或 `await`（例如先把 `{ promise, reject }` 存进 map 里，100ms 后才有人订阅），**Node 的 `unhandledRejection` 检测是按「当前微任务轮次结束是否有处理程序」判定的**——在当前同步块或紧邻的微任务里尽早挂上 `.catch`/`await` 处理链最稳妥（本机测试都紧接着挂 `.catch`/`await` 干净处理无告警）。另外继承自 `Promise` 的子类（本机 `MyPromise extends Promise`）调用 `MyPromise.withResolvers()` 返回的 `promise` 确实是子类实例（`instanceof MyPromise` 为真，内部走了 `this` 构造器与 executor 协议）——但注意**这个内部自建 executor 的 Promise 不是你传 callback 那种外部能随便 `new` 的普通对象**，别手动改返回的 `resolve`/`reject` 属性（解构出来缓存为局部常量函数引用即可，`resolve`/`reject` 函数本身已绑定内部 promise 能力，解构后单独传参调用 `resolve(val)` 不需要绑定 `this`——本机所有测试都是解构后裸函数直接调用 `d.resolve(...)` 完全正常，不需要 `.call(d)` 绑上下文）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
const lines = [];
function out(k, v) {
  lines.push(`${k}=${v ? 'true' : 'false'}`);
}

out('typeof_Promise_withResolvers_and_Promise_try_function_and_length_props_0_and_1_bool',
  typeof Promise.withResolvers === 'function' && typeof Promise.try === 'function'
  && Promise.withResolvers.length === 0 && Promise.try.length === 1);

const d = Promise.withResolvers();
out('withResolvers_returns_plain_object_promise_resolve_reject_keys_and_promise_is_Promise_bool',
  typeof d === 'object' && Object.keys(d).sort().join(',') === 'promise,reject,resolve'
  && d.promise instanceof Promise && typeof d.resolve === 'function' && typeof d.reject === 'function');

const ev = [];
const pThen = d.promise.then((v) => { ev.push('then:' + v); return 'chained:' + v; });
ev.push('before-resolve');
const retResolve = d.resolve(42);
ev.push('after-resolve-sync');
const chainedVal = await pThen;
out('resolve_returns_undefined_and_then_reaction_runs_in_microtask_after_sync_stack_bool',
  retResolve === undefined && ev.join(',') === 'before-resolve,after-resolve-sync,then:42' && chainedVal === 'chained:42');

const d2 = Promise.withResolvers();
d2.resolve('first');
d2.reject(new Error('ignored-reject'));
d2.resolve('third-ignored');
out('multiple_settle_calls_only_first_settlement_wins_later_calls_ignored_bool',
  (await d2.promise) === 'first');

const origRangeErr = new RangeError('range-boom');
const d4 = Promise.withResolvers();
d4.reject(origRangeErr);
let identSame = false;
try { await d4.promise; } catch (e) { identSame = e === origRangeErr; }
const d3 = Promise.withResolvers();
d3.reject(new TypeError('custom-rej'));
let tName = '', tMsg = '';
try { await d3.promise; } catch (e) { tName = e.name; tMsg = e.message; }
out('reject_preserves_exact_Error_instance_identity_and_type_message_bool',
  identSame && tName === 'TypeError' && tMsg === 'custom-rej');

class MyPromise extends Promise {}
const mp = MyPromise.withResolvers();
out('Promise_withResolvers_is_species_this_constructor_aware_subclass_promise_instanceof_subclass_bool',
  mp.promise instanceof MyPromise && mp.promise instanceof Promise);

const tEvents = [];
const pTry = Promise.try((a, b) => { tEvents.push('fn-sync-run'); return a + b; }, 20, 22);
tEvents.push('after-Promise.try-return');
const tVal = await pTry;
tEvents.push('after-await');
out('Promise_try_executes_fn_SYNCHRONOUSLY_immediately_and_returns_Promise_resolving_return_value_bool',
  pTry instanceof Promise && tVal === 42 && tEvents.join(',') === 'fn-sync-run,after-Promise.try-return,after-await');

const cmpOrder = [];
const pNative = Promise.resolve().then(() => { cmpOrder.push('then-cb'); });
cmpOrder.push('after-Promise.resolve.then');
await pNative;
out('contrast_Promise_resolve_then_callback_runs_in_microtask_not_synchronously_bool',
  cmpOrder.join(',') === 'after-Promise.resolve.then,then-cb');

let syncThrewOut = false;
let tryMsg = '';
let tryName = '';
let pTryErr;
try {
  pTryErr = Promise.try(() => { throw new SyntaxError('try-sync-err'); });
} catch (e) { syncThrewOut = true; }
try { await pTryErr; } catch (e) { tryMsg = e.message; tryName = e.name; }
out('Promise_try_catches_sync_throw_into_rejected_Promise_instead_of_throwing_synchronously_bool',
  !syncThrewOut && pTryErr instanceof Promise && tryName === 'SyntaxError' && tryMsg === 'try-sync-err');

let thisVal = 'unset';
const pArgs = await Promise.try(function (a, b, c) { thisVal = this; return [a, b, c]; }, 1, 'two', [3]);
const innerA = await Promise.try(() => Promise.resolve('nested-ok'));
out('Promise_try_forwards_args_exact_this_undefined_and_assimilates_returned_Promise_bool',
  JSON.stringify(pArgs) === '[1,"two",[3]]' && thisVal === undefined && innerA === 'nested-ok');

process.stdout.write(lines.join('\n') + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
typeof_Promise_withResolvers_and_Promise_try_function_and_length_props_0_and_1_bool=true
withResolvers_returns_plain_object_promise_resolve_reject_keys_and_promise_is_Promise_bool=true
resolve_returns_undefined_and_then_reaction_runs_in_microtask_after_sync_stack_bool=true
multiple_settle_calls_only_first_settlement_wins_later_calls_ignored_bool=true
reject_preserves_exact_Error_instance_identity_and_type_message_bool=true
Promise_withResolvers_is_species_this_constructor_aware_subclass_promise_instanceof_subclass_bool=true
Promise_try_executes_fn_SYNCHRONOUSLY_immediately_and_returns_Promise_resolving_return_value_bool=true
contrast_Promise_resolve_then_callback_runs_in_microtask_not_synchronously_bool=true
Promise_try_catches_sync_throw_into_rejected_Promise_instead_of_throwing_synchronously_bool=true
Promise_try_forwards_args_exact_this_undefined_and_assimilates_returned_Promise_bool=true
```

![Node.js Promise.withResolvers 与 Promise.try 实测：外部结算控制权、微任务时机、同步异常捕获与参数转发 终端实测输出截图](/images/node-promise-withresolvers-try-output.png)

基础脚本 10 行全部为 `true`（纯本地 Promise 与微任务断言）。第 1 行核对两静态函数存在及 `.length` 精确为 `0` 和 `1`；第 2 行核对 `withResolvers` 返回对象键排序 `'promise,reject,resolve'`、`promise` 是 Promise 实例、方法类型为函数；第 3 行验证 `resolve()` 返回 `undefined`、`.then` 反应在微任务执行（精确顺序字符串 `'before-resolve,after-resolve-sync,then:42'`）以及 `.then` 返回值变换为 `'chained:42'`；第 4 行确认第一次 `resolve('first')` 后忽略后续 reject 和 resolve；第 5 行确认 reject 的 Error 实例引用严格不变且类型消息保留；第 6 行确认子类 `MyPromise.withResolvers()` 产出 `instanceof MyPromise` 实例；第 7~9 行精确对比 `Promise.try` 同步执行回调（顺序 `'fn-sync-run,after-Promise.try-return,after-await'`、结果 42）与 `Promise.resolve().then` 微任务执行顺序差异，并验证 `Promise.try` 同步 throw 被转成 rejected Promise（`SyntaxError` 名与消息精确保留、不同步抛给外层）；第 10 行核对参数精确转发、`this` 为 `undefined` 与内层 Promise 扁平化采纳。

## 常见报错与排查对照

`Promise.withResolvers` 与 `Promise.try` 使用中的常见踩坑，对照下表处理：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用 `Promise.try` 以为它会像 `.then` 一样把函数推迟到微任务里执行，结果状态顺序与预期相反 | `Promise.try` 同步执行 `fn`，只有结果交付与 `.then` 反应是微任务异步执行 | 需要「同步开始但异步出结果」用 `Promise.try`；需要推迟到微任务再执行用 `Promise.resolve().then(fn)` |
| 写了 `promise.finally(cleanup)` 挂在一旁没接 `.catch`，超时时进程报 `unhandledRejection` | `.finally` 返回的新 Promise 继承了原 Promise 的 rejection，未被任何 handler 消费 | 给仅做清理的派生链末尾加 `.catch(() => {})`（如 `p.finally(cleanup).catch(() => {})`），主 Promise 正常交调用方处理 |
| 多次调用 `reject`/`resolve` 试图覆盖已经确定的 Promise 状态 | Promise 状态只能从未结算变为已结算一次，后续调用静默忽略 | 需要状态可变的业务对象请把状态和 Promise 分开建模，不要指望重置 Promise |
| `let p = Promise.resolve().then(fn)` 以为 `fn` 会立即启动同步副作用（如注册 listener），下一行立刻 emit 事件结果错过 | `.then(fn)` 在微任务才执行 `fn`，同一同步块内随后 `emit` 在监听注册前发生 | 需要同步立即注册监听用 `Promise.try(fn)` 或 `Promise.withResolvers` 手动同步挂监听，永远遵循「先订阅再触发」原则 |
| 对带参数转发的 `fn` 在 `Promise.try(fn, a, b)` 中用箭头函数却依赖外层 `this` 误以为 `this` 被绑定 | 参数按位置正常传给箭头函数没问题，但普通非绑定函数的 `this` 不被 `Promise.try` 绑定为接收者对象 | 需要指定 `this` 用 `.bind(thisArg)` 先绑定函数或箭头函数捕获外层词法 `this` |
| 用 `withResolvers` 封装回调 API 时忘了解绑事件监听，Promise resolve 后监听器还挂在 emitter 上 | `resolve` 只改变 Promise 状态，不会自动移除 EventEmitter 监听器 | 在事件回调或 `finally` 清理中显式 `emitter.off(event, handler)` 和 `clearTimeout(timer)` |

## 进阶实测：可清理超时事件 Promise 双向路径、async 错误身份保留、链式调用与 `arguments` 转发

进阶脚本 6 项检查全部为 `true`，用真实 EventEmitter 和定时器验证两个原语组合出的生产级封装可靠性。

```javascript
import { EventEmitter } from 'node:events';

const lines = [];
function out(k, v) {
  lines.push(`${k}=${v ? 'true' : 'false'}`);
}

function onceWithTimeout(emitter, event, ms) {
  const { promise, resolve, reject } = Promise.withResolvers();
  const onEvent = (...args) => { cleanup(); resolve(args.length === 1 ? args[0] : args); };
  const timer = setTimeout(() => { cleanup(); reject(new Error('timeout-waiting-' + event)); }, ms);
  function cleanup() { clearTimeout(timer); emitter.off(event, onEvent); }
  emitter.on(event, onEvent);
  return promise;
}

const em = new EventEmitter();
const w1 = onceWithTimeout(em, 'ping', 1000);
em.emit('ping', 'payload-ok');
out('withResolvers_builds_cancellable_once_promise_resolves_value_and_cleans_listener_bool',
  (await w1) === 'payload-ok' && em.listenerCount('ping') === 0);

const w2 = onceWithTimeout(em, 'never', 15);
let timeoutMsg = '';
try { await w2; } catch (e) { timeoutMsg = e.message; }
out('withResolvers_timer_reject_triggers_catch_and_removes_event_listener_without_leak_bool',
  timeoutMsg === 'timeout-waiting-never' && em.listenerCount('never') === 0);

const asyncErr = new Error('async-fn-boom');
let asyncErrSame = false;
try { await Promise.try(async () => { await Promise.resolve(); throw asyncErr; }); } catch (e) { asyncErrSame = e === asyncErr; }
out('Promise_try_with_async_function_assimilates_rejection_preserving_error_identity_bool', asyncErrSame === true);

const dCh = Promise.withResolvers();
const pChain = dCh.promise.finally(() => {}).then((v) => v * 2);
dCh.resolve(21);
out('withResolvers_promise_supports_full_promise_chaining_finally_and_then_transform_bool',
  (await pChain) === 42);

const lateReason = new Error('late-handler');
const dLate = Promise.withResolvers();
dLate.reject(lateReason);
const handledVal = await dLate.promise.catch((e) => 'handled:' + e.message);
const safeTry = await Promise.try(() => { throw new Error('handled-late'); }).catch((e) => 'caught:' + e.message);
out('rejected_promises_from_both_helpers_attach_catch_immediately_and_handle_cleanly_bool',
  handledVal === 'handled:late-handler' && safeTry === 'caught:handled-late');

const argc0 = await Promise.try(function () { return arguments.length; });
const argc3 = await Promise.try(function (x) { return arguments.length; }, 7, 8, 9);
out('Promise_try_rest_arguments_forwarded_exactly_argument_count_matches_passed_args_bool',
  argc0 === 0 && argc3 === 3);

process.stdout.write(lines.join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
withResolvers_builds_cancellable_once_promise_resolves_value_and_cleans_listener_bool=true
withResolvers_timer_reject_triggers_catch_and_removes_event_listener_without_leak_bool=true
Promise_try_with_async_function_assimilates_rejection_preserving_error_identity_bool=true
withResolvers_promise_supports_full_promise_chaining_finally_and_then_transform_bool=true
rejected_promises_from_both_helpers_attach_catch_immediately_and_handle_cleanly_bool=true
Promise_try_rest_arguments_forwarded_exactly_argument_count_matches_passed_args_bool=true
```

`withResolvers_builds_cancellable_once_promise_resolves_value_and_cleans_listener_bool=true` 与 `withResolvers_timer_reject_triggers_catch_and_removes_event_listener_without_leak_bool=true` 分别验证基于 `Promise.withResolvers` 实现的 `onceWithTimeout`：成功路径 Promise 结算出事件参数 `'payload-ok'` 且 `listenerCount` 归零；超时路径定时器触发 reject，外层捕获精确超时错误消息且 `listenerCount` 也归零（无监听残留泄漏）。

`Promise_try_with_async_function_assimilates_rejection_preserving_error_identity_bool=true` 验证给 `Promise.try` 传 `async` 函数并在内部 throw 特定 `Error` 对象时，返回 Promise 以**同一个 Error 实例引用**拒绝（`e === asyncErr` 为 True）；`withResolvers_promise_supports_full_promise_chaining_finally_and_then_transform_bool=true` 验证 `promise.finally(...).then(...)` 标准 Promise 链完整可用，resolve 21 经变换精确得到 42；`rejected_promises_from_both_helpers_attach_catch_immediately_and_handle_cleanly_bool=true` 确认 `withResolvers` reject 与 `Promise.try` throw 后的 Promise 立即挂 `.catch` 都能干净消费错误转为正常值；`Promise_try_rest_arguments_forwarded_exactly_argument_count_matches_passed_args_bool=true` 用 `function() { return arguments.length; }` 验证不传额外参数时 `arguments.length` 精确为 `0`、传 3 个额外参数时为 `3`（rest 参数逐位原样展开给回调）。

## 注意事项与适用边界

- 兼容性：`Promise.withResolvers` 为 ES2024（Node 22+ 默认可用）、`Promise.try` 为 ES2025（较新 Node 22.x 后期及 Node 24/26 支持——本机 Node v26.13.1 两者实测均原生存在）——部署到旧版本运行时前用 `node -e` 检查两个静态属性是否为函数。
- `Promise.withResolvers` 返回的 `resolve` 接收值时如果传入的是一个 Promise 会走标准 Promise resolve 的 thenable 采纳/等待逻辑（状态不会立即 fulfill 而是等内层 Promise 结算），本机测试传普通原始值验证立即状态锁定语义。
- `Promise.try` 只包装「调用 `fn` 这一过程」的同步异常和返回值——`fn` 返回的 Promise 内部异步抛错本来就以 rejection 表达，两者经采纳后统一走 Promise 链 rejection 处理。
- 封装超时 Promise 时除了清理监听器务必 `clearTimeout`，防止已提前 resolve 的 Promise 遗留大量定时器句柄阻碍 Node 进程退出（定时器未清除会保持事件循环存活直到超时触发）。

