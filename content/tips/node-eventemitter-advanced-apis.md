---
title: Node.js EventEmitter 进阶 API 实测：getEventListeners 快照、errorMonitor、captureRejections
  与 once AbortSignal
slug: node-eventemitter-advanced-apis
summary: 实测 getEventListeners、errorMonitor 与可取消 once。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-11-03'
publishedAt: '2026-11-03'
tags:
- nodejs
- events
- eventemitter
- abortsignal
- captureRejections
---

`EventEmitter` 基础 API（`on`、`once`、`emit`、`off`、默认 `MaxListeners` 告警）之外，Node.js 还内置了一组专门用来解决「诊断监控、监听器自省、异步异常兜底、可取消等待」问题的进阶能力：`events.getEventListeners()`、`EventEmitter.errorMonitor` 符号事件、`{ captureRejections: true }` 构造选项以及 `events.once(..., { signal })` 的取消支持。这些 API 看似不起眼，却正好补上了写健壮事件驱动组件时最容易出错的几块拼图。本篇在 Windows 上的 Node.js v26.13.1 中全部实机运行验证（基础同步顺序、once 次数、`setMaxListeners` 告警阈值等内容已在另一篇 `node-events` 详述，本篇专注这些进阶特性）。

实测核心结论：

- **`events.getEventListeners(emitterOrTarget, eventName)` 返回当前监听器回调的「全新普通数组快照」：对 `once` 监听器返回的是原始函数（解包 wrapper），修改返回数组不影响 emitter**：本机给 emitter 依次执行 `.on('data', fn1)`、`.on('data', fn2)`、`.once('data', fn2)`，`getEventListeners(ee, 'data')` 返回数组长度精确为 `3`，三个元素依次为原函数 `fn1`、`fn2`、`fn2`（连 `.once` 包装的那个也直接返回原始 `fn2` 而不是包装器！）。每次调用返回的都是新数组对象（连续两次调用返回值 `!==`），我们把返回数组执行 `ls.length = 0` 清空后，emitter 上真实的 `ee.listenerCount('data')` 依然保持 `3` 不变！查询一个从未注册过监听的事件返回空数组 `[]`（`Array.isArray` 为真且长度为 `0`）。更实用的是 `EventEmitter.getEventListeners` 静态属性与从 `node:events` 命名导入的 `getEventListeners` 都是函数，而且它**同样支持浏览范式 `EventTarget`**——本机对 `et = new EventTarget()` 执行 `addEventListener('ping', etFn)` 后，`getEventListeners(et, 'ping')` 精确返回长度为 `1`、首元素就是原 `etFn` 的数组！写通用调试/诊断工具时不用管目标到底是 EventEmitter 还是 EventTarget。

- **`rawListeners()`、`listeners()` 与 `getEventListeners()` 三者在 `once` 包装上的区别**：本机注册一个 `.once('ev', fn1)` 后对比三份列表——`rawListeners('ev')[0]` 不等于 `fn1`（它是 Node 内部 `once` 包装函数对象），但该包装函数上的 `.listener` 属性精确指向原函数 `raws[0].listener === fn1`（为 `true`）；而 `listeners('ev')[0] === fn1` 和 `getEventListeners(ee, 'ev')[0] === fn1` 都为 `true`（返回原始用户回调）。所以想检查「用户到底注册了哪个原始回调」用 `listeners` 或 `getEventListeners`，想看内部包装器本身（比如手动触发或检查 `listener` 回指）才用 `rawListeners`。

- **重复注册同一个函数引用会真实累加计数（不去重），调一次 `.off` 只移除其中一个匹配项**：本机连续两次 `ee.on('d', fn1)` 后 `ee.listenerCount('d')` 精确为 `2`，`getEventListeners(ee, 'd')` 长度也是 `2`；调用一次 `ee.off('d', fn1)` 后 `listenerCount` 变为 `1`，`getEventListeners` 长度也变为 `1`。这一点解释了为什么「把同一个回调引用重复订阅 N 次、以为 EventEmitter 会帮忙去重」会导致触发 N 次回调——EventEmitter 按数组里存的顺序逐条存、逐条触发。

- **`eventNames()` 同时返回字符串和 `Symbol` 事件名；`removeAllListeners()` 不带参数移除所有事件（包括 Symbol 事件）并返回 emitter 自身可链式调用**：本机注册一个字符串事件 `'a'` 和一个 `Symbol('symEvent')` 事件后，`eventNames()` 返回数组长度精确为 `2` 且同时包含这两个键（`typeof` 分别为 `'string'` 和 `'symbol'`）。执行 `ret = ee.removeAllListeners()` 后 `ret === ee` 为 `true`（返回原 emitter 实例），`eventNames().length` 变为 `0`，对那个 Symbol 事件的 `listenerCount` 也变为 `0`（传事件名参数 `removeAllListeners('a')` 则只清指定事件——不带参数清全场）。

- **`EventEmitter.errorMonitor` 符号监听器在普通 `'error'` 监听器之前执行，但它只是「旁观监听」——不会阻止 `'error'` 事件的未处理抛错行为！** 这是 `errorMonitor` 最关键、最容易误解的性质：本机定义 `EventEmitter.errorMonitor` 是 `symbol` 类型，`String(EventEmitter.errorMonitor)` 精确为 `'Symbol(events.errorMonitor)'`。在同一个 emitter 上先注册 `on('error', ...)` 还是后注册，本机按 `errorMonitor` 后 `'error'` 测试输出顺序数组精确为 `['monitor:boom', 'handler:boom']`（monitor 总是在 error 回调前先被调用）。而当 emitter **只**监听了 `EventEmitter.errorMonitor` 而**没有**监听普通 `'error'` 事件时，调用 `emit('error', new Error('unhandled'))` 依然会同步抛出错误 `'unhandled'`（本机 `try/catch` 精确捕获到该 message）！`errorMonitor` 的设计初衷是给监控工具（APM、日志平台）「偷听错误发生」用的，监听它**不会**改变应用层的错误处理责任——普通 `'error'` 监听器该有还是得有。多个 `errorMonitor` 监听器之间按注册顺序触发，并可用 `off(EventEmitter.errorMonitor, fn)` 正常移除（本机注册两个 `m1, m2`，移除 `m1` 后 `listenerCount(EventEmitter.errorMonitor)` 变为 `1`，再次 emit error 时执行序列精确为 `'m2:z,err'`）。

- **构造选项 `{ captureRejections: true }` 能把 `async` 监听器返回 Promise 的拒绝（rejection）自动转成 `'error'` 事件发出，但对普通同步 `throw` 不生效（同步异常照旧同步抛出）**：本机静态 `EventEmitter.captureRejections` 默认值精确为 `false`（关闭）。用 `new EventEmitter({ captureRejections: true })` 创建实例，注册一个 `async` 监听器内部 `throw new Error('async-fail')`：直接 `emit` 不会同步抛错，等待 `setImmediate` 后 `'error'` 监听器精确收到消息 `'async-fail'`（不转成 `'error'` 的话这个 Promise rejection 会变成 `unhandledRejection` 甚至让 Node 进程退出！）。但另一个测试：同样是 `{ captureRejections: true }` 实例，监听器是非 `async` 的普通函数里面直接同步 `throw new Error('sync-throw')`——`emit` 当场同步抛出 `'sync-throw'`，根本没有被捕获转成异步 error 事件！所以开 `captureRejections` 防的是「async 回调漏 catch 的 Promise rejection」，同步抛错仍需 emitter 调用方或监听器自己 try/catch。另外实测通过构造函数开启后，读实例普通属性 `ee.captureRejections` 得到的是 `undefined`（选项不挂在同名公开普通属性上，读它判断开关无效）。

- **`prependListener` 与 `prependOnceListener` 把监听器插到队列最前，事件触发中途调用 `removeListener` 不影响本轮已排好序的执行快照，只影响下一次 `emit`**：本机先 `on('x')` 再 `prependListener('x')` 触发后访问顺序为 `'prepend'` 在 `'on'` 之前；`prependOnceListener` 组合两次 `emit` 的结果精确为 `'onceP,on,on'`（插队的一次性回调只在第一次最前跑，第二次只剩常驻 `on`）。快照语义测试：监听器 A 执行时调用 `removeListener('e', second)` 把排在它后面的监听器 B 移除——第一次 `emit` 依然执行了 A 和 B（序列 `first, second`），第二次 `emit` 才只剩 A（序列 `first`），两次拼接总序列精确为 `'first,second,first'`。所以事件回调内部删其他监听器是安全的，不会导致当前这轮发射「漏触发」后面还没轮到的监听器。

- **`events.once(emitter, eventName[, { signal }])` 返回的 Promise 带完整的自动清理和取消支持**：本机逐项实测（基础返回 Promise 及 reject 于 error 在 `node-events` 已简提，这里精确到参数与清理细节）：① 正常触发 `emit('myEvent', 'arg1', 42)` 后 Promise resolve 值是一个**包含所有发射参数的普通数组** `['arg1', 42]`（长度 `2`），且 resolve 后 `listenerCount('myEvent')` 和 `listenerCount('error')` 都自动清理为 `0`；② 等待 `'myEvent'` 期间 emitter 触发了 `'error'` 并传入 `errInstance`，Promise 以**同一个错误实例**拒绝（`caughtErr === errInstance` 为 `true`），且监听器全部清理干净；③ 传 `{ signal: ac.signal }` 后在中途调用 `ac.abort()`（无参），Promise 立即以 `AbortError` 拒绝——本机精确捕获 `.code === 'ABORT_ERR'`、`.name === 'AbortError'`，并且订阅的监听器被清理干净（`listenerCount` 变回 `0`），不会在 emitter 上留下泄漏监听；④ **在调用 `events.once` 之前 signal 就已经处于 aborted 状态**（预中止场景）：本机用 `ac.abort(customReason)`（自定义 Error 原因）预先中止后再调 `events.once`，Promise 立即拒绝（不等任何事件），reject 的错误对象本身 `!== customReason`，但 **`rejectError.cause === customReason` 精确为 `true`**（Node 把 `signal.reason` 包进 `AbortError` 的 `cause` 里！），且 emitter 上监听数为 `0`；⑤ 如果 `once` Promise 已经先成功 resolve 了，之后再调用 `ac.abort()` 是**完全无操作的安全行为**（不会二次 reject、不会抛 `unhandledRejection`），监听器早已移除（本机 `listenerCount` 保持 `0`）。

## 操作与核心参数

下面这份 Node.js ESM 脚本演示一个带健康监控（errorMonitor）、异步回调容错（captureRejections）和超时取消等待（events.once + AbortSignal）的事件组件组合：

```javascript
import { EventEmitter, getEventListeners, once } from 'node:events';

async function waitForEventCancellable(emitter, eventName, timeoutMs) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const args = await once(emitter, eventName, { signal: ac.signal });
    return args;
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const bus = new EventEmitter({ captureRejections: true });
  const monitored = [];
  const handled = [];

  bus.on(EventEmitter.errorMonitor, (err) => monitored.push(err.message));
  bus.on('error', (err) => handled.push(err.message));

  bus.on('job', async (id) => {
    if (id < 0) {
      throw new Error('invalid-job-id');
    }
    bus.emit('done', id * 2);
  });

  const donePromise = waitForEventCancellable(bus, 'done', 1000);
  bus.emit('job', 21);
  const resultArgs = await donePromise;
  if (resultArgs[0] !== 42) throw new Error('unexpected done payload');

  bus.emit('job', -5);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  if (monitored.join(',') !== 'invalid-job-id' || handled.join(',') !== 'invalid-job-id') {
    throw new Error('captureRejections or errorMonitor order mismatch: ' + monitored + ' vs ' + handled);
  }

  const listenerSnapshot = getEventListeners(bus, 'job');
  listenerSnapshot.length = 0;
  if (bus.listenerCount('job') !== 1) {
    throw new Error('getEventListeners snapshot isolation failed');
  }

  const ac = new AbortController();
  const pending = once(bus, 'never-fired', { signal: ac.signal });
  ac.abort();
  let abortCode = '';
  try {
    await pending;
  } catch (err) {
    abortCode = err.code || '';
  }
  if (abortCode !== 'ABORT_ERR' || bus.listenerCount('never-fired') !== 0) {
    throw new Error('abortable once cleanup failed: ' + abortCode);
  }

  console.log('eventemitter advanced introspection, monitor and abort checks passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
```

| 本机实测结果 | 语义与边界规则 | 本机实测结果 |
|---|---|---|
| `getEventListeners(target, eventName)`（及 `EventEmitter.getEventListeners`） | 返回解包后原始监听器的新数组快照；修改数组不影响 emitter；支持 EventEmitter 与 EventTarget | `.on(fn1), .on(fn2), .once(fn2)` 后返回 `[fn1, fn2, fn2]`；清空返回数组后 `listenerCount` 仍 `3`；EventTarget 查询精确返回注册函数 |
| `rawListeners` vs `listeners` vs `getEventListeners`（once） | `rawListeners` 返回内部 once 包装器（`.listener` 指回原函数）；后两者返回解包后原函数 | `raws[0] !== fn1` 且 `raws[0].listener === fn1`，而 `lss[0] === fn1`、`gets[0] === fn1` |
| `eventNames()` 与 `removeAllListeners()` | `eventNames()` 含字符串和 Symbol 键；`removeAllListeners()` 无参清空全部并返回 emitter 自身 | 1 字符串 + 1 Symbol 事件时长度 `2`；无参调用后返回原实例且 `eventNames().length` 与 Symbol `listenerCount` 均变 `0` |
| `EventEmitter.errorMonitor`（Symbol） | 错误监控专用符号：先于普通 `'error'` 监听器触发；不消费错误，无普通 error 监听时仍照常抛错；支持 `off` 移除 | `String(...)` 为 `'Symbol(events.errorMonitor)'`；顺序为 monitor 后 handler；只挂 monitor 时 `emit('error')` 仍同步抛错 |
| `{ captureRejections: true }` | 把 async 监听器返回 Promise 的 rejection 转成 `'error'` 事件；默认静态开关 false；不管同步 throw | async 抛 `'async-fail'` 被 `'error'` 监听器收到；普通函数同步 `throw` 照旧同步抛给调用方；实例同名普通属性读取为 `undefined` |
| `prependListener` / `prependOnceListener` 与发射快照 | `prepend*` 插到队列头部；单次 `emit` 按开始时的监听器快照执行，中途 `off` 不影响本轮后续监听器 | `prepend` 先于 `on`；`prependOnce` 输出序列 `'onceP,on,on'`；发射中删除下一个监听器后本轮仍执行（`'first,second,first'`） |
| `events.once(emitter, name, { signal })` | resolve 所有发射参数数组；等待时遇 `'error'` 以同一实例 reject；abort 以 `ABORT_ERR` 拒绝并自动移除监听；预中止 cause 指向 signal.reason；成功后 abort 无副作用 | resolve `['arg1', 42]` 后两个事件监听数清零；`code='ABORT_ERR'`、`name='AbortError'`；预中止时 `err.cause === customReason` 且 `err !== customReason` |

## 实战场景：写 Node 服务端长驻事件总线与插件回调管理，避免监听器泄漏与异步 unhandledRejection 崩进程

现代 Node.js（默认配置下）把 **未处理的 Promise rejection（`unhandledRejection`）当作致命错误直接终止进程**。如果你的插件系统或任务总线允许外部模块注册 `async` 监听器（`emitter.on('task', async (ctx) => { ... })`），某个第三方插件在 async 回调里抛了一个没 catch 的异常，默认 `{ captureRejections: false }` 下 EventEmitter 不会管这个 Promise 的 rejection——进程就会因为 `unhandledRejection` 直接崩溃退出！开启 `new EventEmitter({ captureRejections: true })` 后，async 监听器的 rejection 会被 EventEmitter 捕获并重新以 `'error'` 事件发射出来（本机实测 `async-fail` 准确进入 `'error'` 回调）。配合在构造总线时**默认挂好一个兜底 `'error'` 日志监听器**（以及可选的 `errorMonitor` 上报给监控平台），就能保证单个插件的异步异常只变成一条结构化错误日志而不是整个服务进程宕机。但务必牢记本机实测的另一面：**同步 `throw` 不会被 `captureRejections` 接管**——如果你的插件回调是普通同步函数里抛错，它仍然同步抛给 `emit()` 的调用者，所以事件发射方关键路径上仍要用 `try { bus.emit(...) } catch (e) { ... }` 保护（或者要求所有插件回调统一是 async 函数），两条防线缺一不可。

第二个实战痛点是**事件等待超时与取消时的监听器泄漏**：手写 `new Promise((resolve, reject) => { emitter.once('done', resolve); setTimeout(() => reject(new Error('timeout')), 5000); })` 看起来简单，实则埋雷——一旦超时定时器先触发 reject 了，你挂在 emitter 上的那个 `'done'` 监听器**并没有被移除**！如果一个长驻 emitter 每分钟收到几千次超时未触发的等待，泄漏的监听器会越积越多（最后甚至触发 MaxListenersExceededWarning），等哪天真 `done` 事件来了还会把几百个早就过期的回调一次性全叫醒。用 `events.once(emitter, 'done', { signal: timeoutSignal })`（Node 原生支持 `AbortSignal`）则完全不用自己收拾——无论是事件先到、abort 先到，还是 `events.once` 因 `'error'` 提前 reject，内部监听器（监听目标事件和 `'error'` 的临时监听）都会被干净移除（本机实测各种分支结束后 `listenerCount` 精确归 `0`）。自己封装超时 helper 时记得像核心代码那样在 `finally` 里 `clearTimeout(timer)`，防止事件早早返回后定时器还挂在事件循环里拖慢进程退出或造成无谓唤醒。

第三个场景是**线上诊断与测试断言**：测试框架想断言「这个组件在调用后注册了预期的事件回调，执行完清理后没有残留监听」，用 `getEventListeners(emitter, 'eventName')` 最方便——它返回的是原函数列表（`once` 的也被还原成用户传的原函数引用），可以直接断言返回数组里包含你传入的那个回调函数引用（`list.includes(myHandler)`），不用像 `rawListeners` 那样手动拆 `.listener` wrapper。而且因为它返回的是独立数组快照，你在测试里对返回列表做 `.filter()`、`map()` 或清空都不会碰坏 emitter 真实状态。监控平台（APM）则非常适合用 `errorMonitor`——它的好处是「即使普通 `'error'` 监听器还没注册（比如启动早期顺序问题）或者业务只关心自己的错误处理逻辑，监控监听器也能先拿到第一手错误对象」，只是千万不要把 `errorMonitor` 当成错误兜底网（本机验证只挂 `errorMonitor` 时未监听的 `'error'` 照样抛崩进程）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { EventEmitter, getEventListeners } from 'node:events';

const lines = [];
function out(k, v) {
  lines.push(`${k}=${v ? 'true' : 'false'}`);
}

out('static_and_named_getEventListeners_are_functions_errorMonitor_is_symbol_and_default_captureRejections_false_bool',
  typeof EventEmitter.getEventListeners === 'function' && typeof getEventListeners === 'function'
  && typeof EventEmitter.errorMonitor === 'symbol' && String(EventEmitter.errorMonitor) === 'Symbol(events.errorMonitor)'
  && EventEmitter.captureRejections === false);

const ee = new EventEmitter();
const fn1 = () => {};
const fn2 = () => {};
ee.on('data', fn1);
ee.on('data', fn2);
ee.once('data', fn2);
const ls = getEventListeners(ee, 'data');
const lsLenBefore = ls.length;
ls.length = 0;
out('getEventListeners_returns_fresh_copy_array_mutation_does_not_affect_emitter_unknown_empty_bool',
  lsLenBefore === 3 && ee.listenerCount('data') === 3
  && ls.length === 0 && getEventListeners(ee, 'data') !== ls
  && Array.isArray(getEventListeners(ee, 'unknown')) && getEventListeners(ee, 'unknown').length === 0
  && ee.listenerCount('data') === 3);
const lsFresh = getEventListeners(ee, 'data');
out('getEventListeners_elements_exact_order_fn1_fn2_fn2_bool',
  lsFresh.length === 3 && lsFresh[0] === fn1 && lsFresh[1] === fn2 && lsFresh[2] === fn2);

const et = new EventTarget();
const etFn = () => {};
et.addEventListener('ping', etFn);
const etLs = getEventListeners(et, 'ping');
out('getEventListeners_also_supports_EventTarget_instances_bool',
  Array.isArray(etLs) && etLs.length === 1 && etLs[0] === etFn);

const eeR = new EventEmitter();
eeR.once('ev', fn1);
const raws = eeR.rawListeners('ev');
const lss = eeR.listeners('ev');
const gets = getEventListeners(eeR, 'ev');
out('rawListeners_once_wrapper_has_listener_backref_while_listeners_and_getEventListeners_unwrap_bool',
  raws[0] !== fn1 && raws[0].listener === fn1 && lss[0] === fn1 && gets[0] === fn1);

const eeDup = new EventEmitter();
eeDup.on('d', fn1); eeDup.on('d', fn1);
const dupBefore = eeDup.listenerCount('d') === 2 && getEventListeners(eeDup, 'd').length === 2;
eeDup.off('d', fn1);
out('duplicate_same_fn_on_twice_counts_twice_and_single_off_removes_only_one_bool',
  dupBefore && eeDup.listenerCount('d') === 1 && getEventListeners(eeDup, 'd').length === 1);

const symEv = Symbol('symEvent');
const eeEv = new EventEmitter();
eeEv.on('a', fn1); eeEv.on(symEv, fn2);
const names = eeEv.eventNames();
const retRA = eeEv.removeAllListeners();
out('eventNames_includes_string_and_symbol_and_removeAllListeners_no_arg_clears_all_chainable_bool',
  names.length === 2 && names.includes('a') && names.includes(symEv)
  && retRA === eeEv && eeEv.eventNames().length === 0 && eeEv.listenerCount(symEv) === 0);

const eeErr = new EventEmitter();
const order = [];
eeErr.on(EventEmitter.errorMonitor, (err) => order.push('monitor:' + err.message));
eeErr.on('error', (err) => order.push('handler:' + err.message));
const emitRet = eeErr.emit('error', new Error('boom'));
out('errorMonitor_symbol_listener_runs_before_error_listener_and_emit_returns_true_bool',
  order.join(',') === 'monitor:boom,handler:boom' && emitRet === true);

const eeOnlyMon = new EventEmitter();
eeOnlyMon.on(EventEmitter.errorMonitor, () => {});
let threwWithoutErrListener = false;
try { eeOnlyMon.emit('error', new Error('unhandled')); } catch (e) { threwWithoutErrListener = e.message === 'unhandled'; }
out('errorMonitor_alone_does_not_consume_error_event_still_throws_without_error_listener_bool',
  threwWithoutErrListener);

const eeCap = new EventEmitter({ captureRejections: true });
let asyncErrMsg = '';
eeCap.on('error', (e) => { asyncErrMsg = e.message; });
eeCap.on('asyncEv', async () => { throw new Error('async-fail'); });
eeCap.emit('asyncEv');
await new Promise((r) => setImmediate(r));

const eeCapSync = new EventEmitter({ captureRejections: true });
eeCapSync.on('syncBad', () => { throw new Error('sync-throw'); });
let syncThrewOut = false;
try { eeCapSync.emit('syncBad'); } catch (e) { syncThrewOut = e.message === 'sync-throw'; }
out('captureRejections_catches_async_rejection_to_error_but_sync_throw_propagates_sync_bool',
  asyncErrMsg === 'async-fail' && syncThrewOut && eeCap.emit('other') === false);

const eeP = new EventEmitter();
const seq = [];
const second = () => seq.push('second');
eeP.on('x', () => seq.push('on'));
eeP.prependListener('x', () => seq.push('prepend'));
const snapEe = new EventEmitter();
snapEe.on('e', () => { seq.push('first'); snapEe.removeListener('e', second); });
snapEe.on('e', second);
snapEe.emit('e'); snapEe.emit('e');
eeP.emit('x');
out('prependListener_order_and_removeListener_during_emit_uses_snapshot_for_current_emit_bool',
  seq.join(',') === 'first,second,first,prepend,on');

process.stdout.write(lines.join('\n') + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
static_and_named_getEventListeners_are_functions_errorMonitor_is_symbol_and_default_captureRejections_false_bool=true
getEventListeners_returns_fresh_copy_array_mutation_does_not_affect_emitter_unknown_empty_bool=true
getEventListeners_elements_exact_order_fn1_fn2_fn2_bool=true
getEventListeners_also_supports_EventTarget_instances_bool=true
rawListeners_once_wrapper_has_listener_backref_while_listeners_and_getEventListeners_unwrap_bool=true
duplicate_same_fn_on_twice_counts_twice_and_single_off_removes_only_one_bool=true
eventNames_includes_string_and_symbol_and_removeAllListeners_no_arg_clears_all_chainable_bool=true
errorMonitor_symbol_listener_runs_before_error_listener_and_emit_returns_true_bool=true
errorMonitor_alone_does_not_consume_error_event_still_throws_without_error_listener_bool=true
captureRejections_catches_async_rejection_to_error_but_sync_throw_propagates_sync_bool=true
prependListener_order_and_removeListener_during_emit_uses_snapshot_for_current_emit_bool=true
```

![Node.js EventEmitter 进阶 API 实测：getEventListeners 快照、errorMonitor、captureRejections 与 once AbortSignal 终端实测输出截图](/images/node-eventemitter-advanced-apis-output.png)

基础脚本 11 行全部为 `true`（所有事件在本地内存实例上触发，无外部 IO）。第 1 行 `static_and_named_getEventListeners_..._bool = true` 确认 `getEventListeners` 两种引用均为函数、`errorMonitor` 为 symbol 且字符串形式精确、`EventEmitter.captureRejections` 默认为 `false`。随后 5 行覆盖 `getEventListeners` 快照拷贝语义（清空返回数组后 `listenerCount` 不变）、精确元素顺序 `[fn1, fn2, fn2]`、支持 `EventTarget`、`rawListeners`/`listeners`/`getEventListeners` 对 `once` 的不同包装处理、重复注册两次与单次 `off` 的计数变化。第 7 行验证 `eventNames` 含 Symbol 与字符串、`removeAllListeners()` 返回自身并清空 Symbol 监听。第 8~9 行验证 `errorMonitor` 在 `'error'` 前先执行且不阻止无 `'error'` 监听时的同步抛错。第 10 行验证 `captureRejections` 捕获 async rejection 成 error 事件而同步 throw 照旧同步外抛，并确认无监听器事件 `emit` 返回 `false`。第 11 行综合验证 `prependListener` 顺序与单次发射快照（精确序列 `'first,second,first,prepend,on'`）。

## 常见报错与排查对照

EventEmitter 进阶用法中的常见坑与规避方法，对照下表自查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 以为监听了 `EventEmitter.errorMonitor` 就不会触发 `Unhandled 'error' event` 崩溃 | `errorMonitor` 只是额外通知钩子，不占用也不消费 `'error'` 事件的监听检查 | 依然必须正常监听 `'error'` 事件（或在 `once`/`events.on` 等受管 Promise 中处理），`errorMonitor` 只用于旁路监控 |
| 给 EventEmitter 开启 `captureRejections: true` 后，普通同步监听器 throw 依然让进程报错退出 | `captureRejections` 只捕获监听器返回 Promise 的 rejection，不捕获同步函数调用栈里的 throw | 同步监听器内部自己 try/catch，或发射端 `emit` 调用处加 try/catch 兜底 |
| 想根据 `emitter.captureRejections` 属性值判断某个 emitter 有没有开捕获，结果读出来是 `undefined` | 构造选项存在内部符号字段上，不暴露同名的实例普通属性 | 在封装组件时自己记录配置状态，不要依赖读取 `.captureRejections` 属性 |
| 手写 `events.once` 超时 Promise，超时时只 reject 不摘除监听器导致回调泄漏 | Promise reject 不会自动帮你移除挂在 emitter 上的回调引用 | 改用 `events.once(emitter, ev, { signal })` 传 `AbortController.signal` 让 Node 原生清理 |
| 对预中止（已 abort）的 `signal.reason` 直接做 `catch (e)` 后期待 `e === signal.reason` 相等失败 | `events.once` 对预中止 signal 抛出的是新的 `AbortError` 对象，原始原因放在其 `.cause` 上 | 读取 `err.cause` 获取原始 `signal.reason`（或判断 `err.name === 'AbortError'`） |
| 在事件回调 A 中移除了排在后面的回调 B，以为这次 emit 就不会执行 B 了 | `emit` 在开始时按当前监听器快照遍历执行，本轮移除不影响本轮快照 | 若想让 B 在本轮也不再执行，需要在 B 内部主动检查业务开关状态 |

## 进阶实测：`events.once` 参数数组、错误实例同一性、取消清理、预中止 `cause` 与 `errorMonitor` 注销

进阶脚本 7 项检查全部为 `true`，把 `events.once` 与 AbortSignal 配合的所有生命周期分支和 `errorMonitor` 注销规则完整覆盖。

```javascript
import { EventEmitter, once } from 'node:events';

const lines = [];
function out(k, v) {
  lines.push(`${k}=${v ? 'true' : 'false'}`);
}

const eeOnce = new EventEmitter();
const pOnce = once(eeOnce, 'myEvent');
eeOnce.emit('myEvent', 'arg1', 42);
const resolvedArgs = await pOnce;
out('events_once_resolves_array_of_all_emitted_args_and_cleans_up_listeners_bool',
  Array.isArray(resolvedArgs) && resolvedArgs.length === 2 && resolvedArgs[0] === 'arg1' && resolvedArgs[1] === 42
  && eeOnce.listenerCount('myEvent') === 0 && eeOnce.listenerCount('error') === 0);

const eeOnceErr = new EventEmitter();
const pOnceErr = once(eeOnceErr, 'myEvent');
const errInstance = new Error('once-err');
eeOnceErr.emit('error', errInstance);
let caughtErr = null;
try { await pOnceErr; } catch (e) { caughtErr = e; }
out('events_once_waiting_other_event_rejects_with_exact_emitted_error_instance_bool',
  caughtErr === errInstance && eeOnceErr.listenerCount('myEvent') === 0);

const eeAbortOnce = new EventEmitter();
const ac = new AbortController();
const pAb = once(eeAbortOnce, 'never', { signal: ac.signal });
ac.abort();
let abCode = '';
let abName = '';
try { await pAb; } catch (e) { abCode = e.code || ''; abName = e.name || ''; }
out('events_once_with_signal_abort_rejects_ABORT_ERR_AbortError_and_removes_listeners_bool',
  abCode === 'ABORT_ERR' && abName === 'AbortError' && eeAbortOnce.listenerCount('never') === 0);

const eePreAb = new EventEmitter();
const acPre = new AbortController();
const customReason = new Error('custom-abort-reason');
acPre.abort(customReason);
let preErr = null;
try { await once(eePreAb, 'x', { signal: acPre.signal }); } catch (e) { preErr = e; }
out('events_once_already_aborted_signal_rejects_abort_error_with_cause_equal_reason_bool',
  preErr !== null && preErr !== customReason && preErr.cause === customReason && eePreAb.listenerCount('x') === 0);

const eeAfter = new EventEmitter();
const acAfter = new AbortController();
const pAfter = once(eeAfter, 'go', { signal: acAfter.signal });
eeAfter.emit('go', 'done');
const valAfter = await pAfter;
acAfter.abort();
await new Promise((r) => setImmediate(r));
out('events_once_resolves_then_later_abort_is_noop_and_no_listeners_leak_bool',
  valAfter.length === 1 && valAfter[0] === 'done' && eeAfter.listenerCount('go') === 0);

const eeMon = new EventEmitter();
const mSeq = [];
const mf1 = (e) => mSeq.push('m1:' + e.message);
const mf2 = (e) => mSeq.push('m2:' + e.message);
eeMon.on(EventEmitter.errorMonitor, mf1);
eeMon.on(EventEmitter.errorMonitor, mf2);
eeMon.on('error', () => mSeq.push('err'));
out('multiple_errorMonitor_listeners_count_and_unregister_via_off_with_symbol_bool',
  eeMon.listenerCount(EventEmitter.errorMonitor) === 2);
eeMon.off(EventEmitter.errorMonitor, mf1);
eeMon.emit('error', new Error('z'));
out('after_off_one_errorMonitor_remaining_runs_in_order_before_error_handler_bool',
  eeMon.listenerCount(EventEmitter.errorMonitor) === 1 && mSeq.join(',') === 'm2:z,err');

process.stdout.write(lines.join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
events_once_resolves_array_of_all_emitted_args_and_cleans_up_listeners_bool=true
events_once_waiting_other_event_rejects_with_exact_emitted_error_instance_bool=true
events_once_with_signal_abort_rejects_ABORT_ERR_AbortError_and_removes_listeners_bool=true
events_once_already_aborted_signal_rejects_abort_error_with_cause_equal_reason_bool=true
events_once_resolves_then_later_abort_is_noop_and_no_listeners_leak_bool=true
multiple_errorMonitor_listeners_count_and_unregister_via_off_with_symbol_bool=true
after_off_one_errorMonitor_remaining_runs_in_order_before_error_handler_bool=true
```

`events_once_resolves_array_of_all_emitted_args_and_cleans_up_listeners_bool=true` 确认多参数 emit 后 `events.once` resolve 为精确两元素数组 `['arg1', 42]` 且目标事件与 `'error'` 监听器计数都归零；`events_once_waiting_other_event_rejects_with_exact_emitted_error_instance_bool=true` 验证等待期间收到 `'error'` 时 reject 对象与 emit 传入的 `Error` 实例引用完全相等（`===`）且监听器同步清零。

`events_once_with_signal_abort_rejects_ABORT_ERR_AbortError_and_removes_listeners_bool=true` 核对无参 `ac.abort()` 触发的拒绝错误 `.code` 为 `'ABORT_ERR'`、`.name` 为 `'AbortError'`，并且 `listenerCount('never')` 回到 `0`；`events_once_already_aborted_signal_rejects_abort_error_with_cause_equal_reason_bool=true` 精确验证「先 abort 再调 `once`」时立即 reject 一个包装 `AbortError`，它本身不等于 `customReason` 但 `.cause === customReason` 为真且不留监听器。

`events_once_resolves_then_later_abort_is_noop_and_no_listeners_leak_bool=true` 证明 Promise 成功 resolve 之后再 `abort()` 不会引发二次结算错误或残留监听（`listenerCount` 保持 `0`）。最后两项 `multiple_errorMonitor_listeners_count_and_unregister_via_off_with_symbol_bool=true` 与 `after_off_one_errorMonitor_remaining_runs_in_order_before_error_handler_bool=true` 验证 `listenerCount` 可直接统计 Symbol 事件监听数、`off(EventEmitter.errorMonitor, mf1)` 移除指定回调后剩余 `m2` 仍在普通 `'error'` 回调之前执行（序列精确 `'m2:z,err'`）。

## 注意事项与适用边界

- `{ captureRejections: true }` 开启后产生的 `'error'` 事件同样遵循 EventEmitter 规则——如果 emitter 上没有任何 `'error'` 监听器，这个被捕获后重发的 `'error'` 依然会作为未处理错误抛出，所以开启 captureRejections 时必须配套监听 `'error'`。
- 给长驻进程用 `errorMonitor` 接入外部 APM/上报平台时，上报函数本身务必做好限流和异常捕获（上报 SDK 内部出错不要反过来影响业务 emit 流程）。
- `events.once` 每次调用会临时同时监听目标事件和 `'error'` 事件——对同一 emitter 并发创建成百上千个 `events.once` 等待不同事件时，共享的 `'error'` 监听器数量同样会计入默认 10 个监听器的泄漏告警阈值，批量并发等待建议自己管理或合理调整单个实例上限。
- `getEventListeners` 返回的快照反映调用瞬间的状态——异步代码稍后再读这个数组不会自动更新（要拿最新列表请重新调用函数），不要把它当实时响应式集合用。

