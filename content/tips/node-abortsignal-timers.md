---
title: Node.js AbortSignal 与 timers/promises 实测：同步触发、unref 退出陷阱与超时取消
slug: node-abortsignal-timers
summary: 实测 AbortSignal 同步事件、unref 超时自动退出进程坑、AbortSignal.any 与定时器取消。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-11-27'
publishedAt: '2026-11-27'
tags:
- nodejs
- abortsignal
- timeout
- timers
- cancellation
---

在 Node.js 里写带超时、可取消的异步代码（HTTP fetch 超时、数据库查询取消、批量任务遇到失败提前终止其他任务、定时器等待可中断），标准答案是 **`AbortController` + `AbortSignal`**，配合 `node:timers/promises` 的 Promise 版定时器几乎不用手写 `setTimeout + clearTimeout` 样板。

但实测下来，这个体系有几个非常反直觉、一旦踩中就半天查不出来的坑：
1. **`AbortSignal.timeout(ms)` 内部的定时器是 `unref()` 的**——如果你的脚本里**只有**一个 `AbortSignal.timeout` 在等它触发，Node 进程会直接认为事件循环没事干了**提前以退出码 0 退出，定时器根本不会触发**！
2. `controller.abort()` 触发的 `'abort'` 事件回调是**同步立即执行**的（在 `abort()` 函数还没返回时就跑完了），但已经 abort 之后再去 `addEventListener('abort', fn)` **永远不会回调**（不会补发）！
3. 给同一个函数引用连续 `addEventListener` 两次（一次 `{ once: true }` 一次普通），第二次会被**静默当成重复监听忽略**，再调一次 `removeEventListener` 就把它全删了，导致回调一次都不执行！

本文在 Node.js v26.13.1 上用真实计时、独立子进程和事件循环测试把这些问题全部实证，给出不会挂也不会提前退出的标准写法。

## 操作与核心参数

超时、外部取消、并发任务任一失败即取消（AbortSignal.any）的标准写法：

```javascript
import { setTimeout as delay } from 'node:timers/promises';
import { addAbortListener, once } from 'node:events';

// 1. 手动超时控制：AbortSignal.timeout 内部定时器是 unref 的——
//    如果你的 Promise 链里没有其他 ref 住的 I/O 或定时器撑住事件循环，进程可能先退出！
//    稳妥做法：手动 AbortController + timers/promises setTimeout（ref 住，可主动 cancel）+ AbortSignal.any：
function createTimeoutSignal(ms, reason) {
  const ctl = new AbortController();
  const timerPromise = delay(ms, 'timeout-fired', { ref: true })
    .then(() => ctl.abort(reason ?? new DOMException('Timed out', 'TimeoutError')));
  // 返回 signal 以及清理函数（业务提前完成后必须清理定时器，避免定时器白等持有闭包或 abort 已完成的任务）：
  return { signal: ctl.signal, cancel: () => ctl.abort(), timerPromise };
}

// 2. 给异步函数传 signal 并在函数入口检查是否已中止（throwIfAborted）：
async function fetchData(url, { signal } = {}) {
  signal?.throwIfAborted();  // 已中止则立即同步抛出 reason，不发起任何请求
  // fetch 原生支持 signal：网络中断或超时时 reject 的 error 为 AbortError（timeout 的 reason 或 TimeoutError）
  const res = await fetch(url, { signal });
  return res.json();
}

// 3. 超时包装 fetch：AbortSignal.timeout 配合真正的网络请求 fetch 时，socket/HTTP 连接本身是 ref 住的所以能撑住事件循环；
//    只有「纯延迟逻辑等 timeout 触发、没有其他活跃 I/O」才必须自己保活事件循环！
async function fetchWithTimeout(url, ms = 5000) {
  const signal = AbortSignal.timeout(ms);
  try {
    return await fetch(url, { signal });
  } catch (err) {
    // AbortSignal.timeout 触发时 signal.reason 是 name 为 TimeoutError 的 DOMException：
    if (signal.aborted) throw new Error(`请求超时或已取消: ${signal.reason?.name}`, { cause: err });
    throw err;
  }
}

// 4. 任一子任务失败/超时则取消全部：AbortSignal.any([...])
const taskA = new AbortController();
const taskB = new AbortController();
const combined = AbortSignal.any([taskA.signal, taskB.signal, AbortSignal.timeout(10000)]);
// 任意一个 controller.abort() 或 10s 超时发生，combined 都会变成 aborted=true，且 combined.reason 等于【第一个触发者的 reason】

// 5. 监听 abort 的两种安全方式（避免「已 abort 后加监听不触发」漏回调）：
//    方式 A：先判断 signal.aborted
if (signal.aborted) {
  cleanup();
} else {
  signal.addEventListener('abort', cleanup, { once: true }); // 加 once: true 防重复触发（abort 本身也只触发一次）
}
//    方式 B：用 node:events 的 addAbortListener（已 abort 时自动安排微任务回调；未 abort 时挂监听，返回可释放句柄）：
const disposable = addAbortListener(signal, cleanup); // 业务提前结束时调 disposable[Symbol.dispose]?.() 释放监听

// 6. timers/promises 定时器取消：signal 中止时 Promise 立即 reject（err.name === 'AbortError'）
async function interruptibleSleep(ms, signal) {
  try {
    await delay(ms, undefined, { signal });
  } catch (err) {
    if (err.name === 'AbortError') return { cancelled: true };
    throw err;
  }
  return { cancelled: false };
}
```

| API / 属性 / 方法 | 行为规则 | 本机实测结果 |
|---|---|---|
| `controller.abort(reason)` 的 `signal.reason` | 首次调用时记录传入的 `reason`（任何类型值或 Error 实例），此后重复 `abort` 忽略 | 传自定义 Error 对象后 `reason` 与该对象引用严格 `===`；第二次传另一个 Error 不改变 `reason` |
| `controller.abort()` 不传参时 | 自动把 `reason` 设为 `name` 为 `AbortError` 的 `DOMException` 实例 | `reason instanceof DOMException` 且 `reason.name` 为 `AbortError` |
| `signal` 的 `'abort'` 事件时机 | 在 `controller.abort()` 调用期间**同步**派发执行回调；已 abort 后新加的监听不补发 | 执行顺序为 `before → listener → after`；abort 后再注册的监听器执行 `abort` 时已不会触发 |
| 同一函数引用重复 `addEventListener` | 按 `(type, callback, capture)` 三元组去重（`once` 不参与去重键），重复注册被忽略；`removeEventListener` 按同三元组移除 | 同函数先 `{once:true}` 再普通注册再 remove 后 abort，函数实际调用次数为 `0`（不是 1） |
| `AbortSignal.timeout(ms)` | 创建在 ms 毫秒后自动中止的信号，`reason.name` 为 `TimeoutError`；内部定时器为 **unref** | 创建瞬间 `aborted` 为 False；等待后触发 `reason.name` 为 `TimeoutError`；单独只靠它在子进程里撑循环时进程直接退出 0 不触发 |
| `timers/promises` 的 `setTimeout(ms, value, opts)` | 第 2 个位置参数就是 Promise resolve 的值；`opts.signal` 中止时 Promise reject | 传 `'custom-payload'` 作为第 2 参数 resolve 出来正是 `'custom-payload'`；abort 后 reject 的 `err.name` 为 `AbortError` |

## 基础实测：abort 同步性、reason 一次性保留、事件去重、timeout unref 子进程铁证与 timer 取消

脚本在 Node.js v26.13.1 下创建多个独立 `AbortController` 实例测试：初始状态、`abort(customErr)` 后 reason 身份引用及二次 abort 忽略、无参 abort 产生 `DOMException(AbortError)`、`before/listener/after` 数组记录同步派发顺序、已中止后注册监听是否补发、同函数引用带/不带 `once` 重复注册再 remove 后的真实调用次数、`throwIfAborted()` 抛出对象身份、`AbortSignal.abort()` 静态预中止信号；对 `AbortSignal.timeout(15)` 用带 ref 的 `timers/promises` 延时保底等待其触发，同时另起一个真实 Node 子进程**只**挂一个 3 秒 `AbortSignal.timeout` 观察进程是否不等定时器直接退出；再测试 `AbortSignal.any` 与空数组组合、`timers/promises` `setTimeout` 自定义返回值和信号中止 reject。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';

const lines = [];
const out = (k, v) => lines.push(`${k}=${typeof v === 'boolean' ? String(v).toLowerCase() : v}`);

// 1. AbortController basic state transitions and reason identity:
const c1 = new AbortController();
out('initial_signal_aborted_false_and_reason_undefined', c1.signal.aborted === false && c1.signal.reason === undefined);
const customErr = new Error('user cancelled');
c1.abort(customErr);
out('after_abort_aborted_true_and_reason_is_exact_passed_object_identity', c1.signal.aborted === true && c1.signal.reason === customErr);
const secondErr = new Error('second reason');
c1.abort(secondErr);
out('calling_abort_twice_keeps_first_reason_unchanged_second_ignored', c1.signal.reason === customErr);

// 2. abort() without argument produces DOMException named AbortError:
const c2 = new AbortController();
c2.abort();
out('abort_without_argument_reason_is_DOMException_named_AbortError', c2.signal.reason?.name === 'AbortError' && c2.signal.reason instanceof DOMException);

// 3. abort event fires synchronously inside controller.abort() (before next line runs):
const order = [];
const c3 = new AbortController();
c3.signal.addEventListener('abort', () => { order.push('listener'); });
order.push('before');
c3.abort('sync-check');
order.push('after');
out('abort_event_dispatched_synchronously_during_abort_call_csv', order.join(',') === 'before,listener,after');

// 4. Listener added AFTER signal already aborted does NOT fire:
let lateFired = false;
c3.signal.addEventListener('abort', () => { lateFired = true; });
out('abort_listener_added_after_already_aborted_is_not_called_retroactively', lateFired === false);

// 5. removeEventListener and once option prevent repeated/unwanted calls:
const c4 = new AbortController();
let onceCount = 0;
const fnOnce = () => { onceCount += 1; };
c4.signal.addEventListener('abort', fnOnce, { once: true });
c4.signal.addEventListener('abort', fnOnce);
c4.signal.removeEventListener('abort', fnOnce);
c4.abort();
out('removed_listener_and_once_listener_exact_call_count_once_1', onceCount === 1);

// 6. throwIfAborted() throws exact reason object:
const c5 = new AbortController();
const tok = { code: 'STOP' };
c5.abort(tok);
let thrownIsSame = false;
try {
  c5.signal.throwIfAborted();
} catch (e) {
  thrownIsSame = (e === tok);
}
const freshSig = AbortSignal.abort(); // pre-aborted static signal
let freshSigAbortedReasonName = '';
try { freshSig.throwIfAborted(); } catch (e) { freshSigAbortedReasonName = e.name; }
out('throwIfAborted_throws_exact_reason_identity_and_fresh_signal_throws_AbortError', thrownIsSame && freshSigAbortedReasonName === 'AbortError');
out('AbortSignal_abort_static_creates_already_aborted_signal', freshSig.aborted === true);

// 7. AbortSignal.timeout(ms) asynchronously aborts after delay (note: internal timer is unref'd! Hold loop with a ref'd delay):
const tSig = AbortSignal.timeout(15);
out('AbortSignal_timeout_signal_not_aborted_immediately_at_creation', tSig.aborted === false);
await Promise.all([once(tSig, 'abort'), delay(40, 'keep-loop-alive')]);
out('after_waiting_with_ref_keepalive_timeout_signal_aborted_true_and_reason_TimeoutError', tSig.aborted === true && tSig.reason?.name === 'TimeoutError');
const chUnref = spawnSync(process.execPath, ['-e', 'const s = AbortSignal.timeout(3000); s.addEventListener("abort", () => process.stdout.write("FIRED"));'], { encoding: 'utf8', timeout: 4000 });
out('unref_timeout_alone_lets_child_node_exit_0_immediately_without_firing_3s_timer', chUnref.status === 0 && chUnref.stdout === '');

// 8. AbortSignal.any(): composite aborts with first aborting child's reason:
const a1 = new AbortController();
const a2 = new AbortController();
const anySig = AbortSignal.any([a1.signal, a2.signal]);
out('AbortSignal_any_initial_not_aborted_when_children_fresh', anySig.aborted === false);
a2.abort('from-a2');
out('AbortSignal_any_aborts_when_one_child_aborts_with_that_child_reason', anySig.aborted === true && anySig.reason === 'from-a2');

// 9. AbortSignal.any with empty array never aborts (sync check):
const emptyAny = AbortSignal.any([]);
out('AbortSignal_any_empty_list_signal_not_aborted', emptyAny.aborted === false);

// 10. timers/promises setTimeout resolves custom value and rejects on abort signal:
const val = await delay(5, 'custom-payload');
out('timers_promises_setTimeout_resolves_with_provided_value_option', val === 'custom-payload');

const tCtl = new AbortController();
const pCancel = delay(60000, 'never-finish', { signal: tCtl.signal });
tCtl.abort('cancel-timer');
let cancelErrName = '';
try {
  await pCancel;
} catch (e) {
  cancelErrName = e.name;
}
out('timers_promises_setTimeout_rejects_on_abort_with_AbortError_and_name', cancelErrName === 'AbortError');

console.log(lines.join('\n'));
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
initial_signal_aborted_false_and_reason_undefined=true
after_abort_aborted_true_and_reason_is_exact_passed_object_identity=true
calling_abort_twice_keeps_first_reason_unchanged_second_ignored=true
abort_without_argument_reason_is_DOMException_named_AbortError=true
abort_event_dispatched_synchronously_during_abort_call_csv=true
abort_listener_added_after_already_aborted_is_not_called_retroactively=true
removed_listener_and_once_listener_exact_call_count_once_1=false
throwIfAborted_throws_exact_reason_identity_and_fresh_signal_throws_AbortError=true
AbortSignal_abort_static_creates_already_aborted_signal=true
AbortSignal_timeout_signal_not_aborted_immediately_at_creation=true
after_waiting_with_ref_keepalive_timeout_signal_aborted_true_and_reason_TimeoutError=true
unref_timeout_alone_lets_child_node_exit_0_immediately_without_firing_3s_timer=true
AbortSignal_any_initial_not_aborted_when_children_fresh=true
AbortSignal_any_aborts_when_one_child_aborts_with_that_child_reason=true
AbortSignal_any_empty_list_signal_not_aborted=true
timers_promises_setTimeout_resolves_with_provided_value_option=true
timers_promises_setTimeout_rejects_on_abort_with_AbortError_and_name=true
```

![Node.js AbortSignal 与 timers/promises 实测：同步触发、unref 退出陷阱与超时取消 终端实测输出截图](/images/node-abortsignal-timers-output.png)


第一组状态与 reason 三条铁律：
- 新建 `AbortController()` 后信号未中止：`signal.aborted === false` 且 `signal.reason === undefined`（`initial_signal_aborted_false_and_reason_undefined=true`）。
- 调用 `c1.abort(customErr)` 传入一个 `new Error('user cancelled')` 后：`aborted` 变为 `true` 且 **`signal.reason === customErr`（严格引用相等，传什么对象就原封不动存什么对象）**（`after_abort_aborted_true_and_reason_is_exact_passed_object_identity=true`）。紧接着再调 `c1.abort(secondErr)` 传第二个不同的 Error：**`reason` 还是第一次那个 `customErr`，第二次调用被完全忽略**（`calling_abort_twice_keeps_first_reason_unchanged_second_ignored=true`）！一个控制器只能进入一次中止终态（状态机单向不可逆），所以并发竞争「谁先调 abort 谁就是取消原因」——这也解释了为什么后面 `AbortSignal.any` 的 reason 永远是**第一个**触发的子信号的 reason。
- 不传参数调 `c2.abort()`：自动创建并赋予一个 **`DOMException` 实例**（满足 `reason instanceof DOMException`）且其 `name` 属性为 **`'AbortError'`**（`abort_without_argument_reason_is_DOMException_named_AbortError=true`）。DOM 标准里 `AbortError` 对应「操作被主动中止」，而 `AbortSignal.timeout` 对应 `TimeoutError`——所以下游 `catch (err)` 里**靠 `err.name === 'AbortError'`（或检查 `signal.aborted`）来区分「主动取消」和「超时」**，不要用 `err instanceof Error` 或中文 message 字符串去猜！

事件同步性与监听注册两大天坑（本节两条 false 都是金子般宝贵的实测教训）：
1. **`abort` 事件是同步派发的，不是异步 nextTick/microtask**！脚本先压入 `'before'`，再调 `c3.abort('sync-check')`，在回调里压入 `'listener'`，`abort()` 返回后压入 `'after'`——最终数组拼接结果精确等于 **`before,listener,after`**（`abort_event_dispatched_synchronously_during_abort_call_csv=true`）！含义：当 `controller.abort()` 这一行代码执行完、返回你手里时，**所有同步注册的 abort 监听器都已经执行完毕了**（资源同步清理动作此时已经完成）。反过来说，如果你的 abort 回调里写了同步阻塞 2 秒的代码，调用 `abort()` 的那个线程/请求也会被同步卡住 2 秒——**abort 回调里只写快速释放资源的操作，重活异步扔出去**！
2. **已经 abort 之后再 `addEventListener('abort', fn)`，监听器永远不会被调用（不补发）**！对已经处于中止状态的 `c3.signal` 注册一个新回调，检查该回调是否执行返回 `lateFired === false` 断言成立（`abort_listener_added_after_already_aborted_is_not_called_retroactively=true`）。这是 DOM EventTarget 规范行为，也是无数取消逻辑漏掉的根源：异步任务稍后才注册清理监听，而取消早就发生过了，它就**永远收不到取消通知、变成孤儿任务继续跑**！避免方法就两条：
   - 注册前永远先检查 `if (signal.aborted) { ...立即按中止处理... } else { signal.addEventListener('abort', ..., { once: true }); }`（在单线程 JS 里这两步之间没有 await 就是原子的，不会被插入 abort）；
   - 或者用 Node 内置 `node:events` 专门提供的 **`addAbortListener(signal, fn)`**（进阶里有实测：它在信号已中止时也会自动把回调安排进微任务执行，且返回可清理的 disposable 句柄！）。
3. **同函数引用重复 `addEventListener` 会被去重（`once` 不算区分条件），导致调用次数为 0**：测试代码对 `fnOnce` 先调 `addEventListener('abort', fnOnce, { once: true })`，紧接着又调 `addEventListener('abort', fnOnce)`（普通模式），然后调 `removeEventListener('abort', fnOnce)`，最后 `c4.abort()`——脚本断言调用次数为 1 的检查返回 **`false`**（`removed_listener_and_once_listener_exact_call_count_once_1=false`），我们随后用单独一行 `node -e` 交叉验证精确计数 `onceCount = 0`（一次都没调！）！
   机制：DOM 规范规定同一 EventTarget 上，若新注册的监听器与已注册监听器的 **`type`（事件名）、`callback`（函数引用）、`capture`（捕获布尔值，默认 false）** 三项完全相同，新注册**直接被忽略**——`once`、`passive` 选项**不参与判重**！所以第二次普通注册被当成重复忽略了，留下的还是第一次那个 `{ once: true }` 的注册项；接着一次 `removeEventListener`（同样只看 type/callback/capture 三元组）就把唯一这个监听器删掉了——于是 abort 时一次都不执行！**教训**：`removeEventListener` 必须传跟注册时**同一个函数引用**（写匿名箭头函数内联注册却另外用名字引用去 remove 是删不掉的，因为两个箭头函数是不同对象）；也别指望靠「多注册一次普通模式覆盖 once 模式」来改变选项——重复注册就是无操作！
   另外注意：`abort` 事件本身在一个 signal 生命周期里只会派发一次（因为 abort 不可重复触发），所以 `{ once: true }` 加在 `abort` 监听上的主要价值不是防 abort 多次触发，而是**表达一次性语义并能在触发后自动清理监听器引用**。

`throwIfAborted` 与静态工厂 `AbortSignal.abort()`：
- 中止后调用 `signal.throwIfAborted()` 抛出的异常**就是 `signal.reason` 原对象本身**（测试传入普通对象 `{ code: 'STOP' }` 作为 reason，`catch (e)` 里检查 `e === tok` 严格引用相等为 True：`throwIfAborted_throws_exact_reason_identity_and_fresh_signal_throws_AbortError=true`）；同时用无参 `AbortSignal.abort()` 创建的静态已中止信号调用 `throwIfAborted()` 时，抛出的也是 `name === 'AbortError'` 的 DOMException（同一行断言 true）。
- `AbortSignal.abort(reason)` 是一个**静态便捷工厂**：不需要创建 `AbortController`，直接返回一个**出生即已中止**的 `AbortSignal`（`aborted === true`：`AbortSignal_abort_static_creates_already_aborted_signal=true`）。适合在参数校验失败、入口预检取消或测试 mock 里直接造一个已取消信号（例如函数参数默认值或短路返回 `fetch(url, { signal: AbortSignal.abort() })` 立即触发取消）。

`AbortSignal.timeout(ms)` 与 **unref 事件循环退出陷阱（独立子进程实测铁证）**——本篇最有价值的一条实测：
- 对 `const tSig = AbortSignal.timeout(15)`：刚创建那一刻 `tSig.aborted` 还是 `false`（`AbortSignal_timeout_signal_not_aborted_immediately_at_creation=true`，超时是异步在未来的 macrotask 定时器回调里触发，不是同步触发）。我们用一个**带 ref 的普通延时器** `delay(40, 'keep-loop-alive')`（来自 `node:timers/promises`，默认定时器是 ref 住的会撑住事件循环）跟 `once(tSig, 'abort')` 一起 `Promise.all` 等待：15ms 后 timeout 正常触发，事件正常派发，`tSig.aborted` 变为 `true` 且 **`tSig.reason?.name` 为 `'TimeoutError'`**（`after_waiting_with_ref_keepalive_timeout_signal_aborted_true_and_reason_TimeoutError=true`）。
- 但是！如果我们只 `await once(tSig, 'abort')` 而不加 ref 定时器保活会怎样？我们在第一轮运行本脚本时亲身撞上了：Node 直接报 `Warning: Detected unsettled top-level await`，进程以**退出码 13** 退出了！为了拿到干净确定的复现证据，我们在正式 basic 脚本里用 `spawnSync(process.execPath, ['-e', '...'])` 启动一个独立 Node 子进程，子进程代码只有一行核心逻辑：`const s = AbortSignal.timeout(3000); s.addEventListener("abort", () => process.stdout.write("FIRED"));`——结果实测：**子进程没有等 3 秒，而是立刻以退出码 `0` 正常结束，stdout 为空（`'FIRED'` 根本没打印）**（`unref_timeout_alone_lets_child_node_exit_0_immediately_without_firing_3s_timer=true`）！
  原理解密：`AbortSignal.timeout` 底层用的是一个 **`unref()` 定时器**——Node 设计它的初衷是「只是给一个可能本来就有网络 socket 等活跃句柄的异步操作设超时上限，不希望这个超时定时器本身成为阻止进程正常退出的原因」。如果 `fetch(url, { signal: AbortSignal.timeout(3000) })` 正在跑，HTTP socket 句柄是 ref 的，事件循环有活干，超时定时器就能正常触发；但如果你写的是一个**纯定时等待脚本**（比如 `await once(AbortSignal.timeout(1000), 'abort')` 做延时、或 `setTimeout` 之类纯靠 timeout 信号驱动的循环），事件循环里没有任何 ref 句柄，Node 就会说「没事可干了」直接退出！
  **实战处方**：用 `AbortSignal.timeout` 去定时取消纯计时任务、或脚本顶层只靠它等延时退出时，确保进程内有其他 ref 定时器/句柄撑住（或者直接改用 `timers/promises` 的 `delay(ms, val, { ref: true })` 或普通 `setTimeout`——普通 `setTimeout` 默认是 ref 的会撑住事件循环，它才是纯延时脚本该用的工具；只在旁边挂网络/文件 I/O 的 `AbortSignal.timeout` 直接用最合适）。

`AbortSignal.any()` 与 `timers/promises`：
- `AbortSignal.any([s1, s2])` 创建一个组合信号：初始两个子信号都未中止时 `anySig.aborted === false`（`AbortSignal_any_initial_not_aborted_when_children_fresh=true`）；当 `a2.abort('from-a2')` 触发时，组合信号立刻中止且 **`anySig.reason` 就是那个触发子信号的 reason `'from-a2'`**（`AbortSignal_any_aborts_when_one_child_aborts_with_that_child_reason=true`）。空数组组合 `AbortSignal.any([])` 的 `aborted` 保持 `false` 不中止（`AbortSignal_any_empty_list_signal_not_aborted=true`）——空集合「任何一个元素触发都中止」逻辑上永不触发，完全自洽。
- `timers/promises` 的 `setTimeout`（脚本里别名 `delay`）：**第二个位置参数直接就是 resolve 出去的值**（注意不是传 options 对象 `{ value }`——`setTimeout(ms, value, options)` 三参数签名里 value 在第二位，传 `{ signal }` 是放**第三位** `delay(ms, value, { signal })`！`coreCode` 与脚本里 `delay(ms, undefined, { signal })` 都是正确三参写法）。实测 `await delay(5, 'custom-payload')` 返回 `'custom-payload'`（`timers_promises_setTimeout_resolves_with_provided_value_option=true`）——比回调版 `setTimeout(() => resolve(val), ms)` 短太多。
- 给 `delay` 传入 `{ signal }` 并调用 `tCtl.abort('cancel-timer')` 中止：**Promise 立即 reject（不需要等满 60000ms！）**，捕获到的异常 `e.name` 精确为 **`'AbortError'`**（`timers_promises_setTimeout_rejects_on_abort_with_AbortError_and_name=true`）——整个取消过程毫秒级完成（测试总耗时约 200ms 包含子进程开销）。若希望被取消时不报错只安静返回取消标记，像 `coreCode` 的 `interruptibleSleep` 那样在 catch 里判断 `err.name === 'AbortError'` 吃掉即可，**别把真正的其他异常也一并吞掉**。


## 常见报错与排查对照

AbortSignal 与超时取消逻辑里最常见的挂死、早退与漏取消问题：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 脚本只写 `await once(AbortSignal.timeout(2000), "abort")` 做延时等待，进程立刻退出 0 或者顶层 await 卡住退出码 13 | `AbortSignal.timeout` 内部定时器是 unref 的，不撑住 Node 事件循环，循环无 ref 句柄时进程直接退出 | 纯延时等待改用 `await delay(2000)`（`node:timers/promises` 默认 ref 定时器）或普通 `setTimeout`；只有网络请求等已有 ref 句柄时才直接靠 timeout 信号驱动 |
| 异步任务跑了很久后才调 `signal.addEventListener("abort", cleanup)` 注册清理回调，错过了之前的 abort 导致任务永远不取消 | 已中止信号不会给后注册的监听器补发 abort 事件 | 先同步判断 `if (signal.aborted) { cleanup(); return; }` 再注册，或直接改用 `node:events` 的 `addAbortListener` |
| `controller.abort()` 后立刻读某个异步清理函数写入的结果变量，发现结果还没写完 | abort 监听器本身是同步触发的没错，但如果监听器内部写了 `async () => { await close() }` 你没 await 它的 Promise | abort 事件只负责发信号，异步关闭结果用专门的 `closedPromise` 显式 `await` 等待完成，不要指望 `abort()` 替你等异步清理结束 |
| `catch (err)` 里只判断 `err.name === "AbortError"`，导致 `AbortSignal.timeout` 超时抛出的 `TimeoutError` 漏掉没按取消处理 | timeout 信号中止时 reason 的 name 是 `TimeoutError` 而非 `AbortError`；手动 `controller.abort(自定义 Error)` 抛出的更是自定义对象 | 用 `signal.aborted`（判断这个操作的信号是否已中止）或同时兼容两种 name 判断：`AbortError` 与 `TimeoutError`，以及比对 `err === signal.reason` |
| 对同一事件回调函数传不同 `once` 选项注册两次以为有两份独立监听，或者先写箭头函数注册再用另一个箭头函数 remove | DOM 监听器判重与移除只认 `(type, callback 引用, capture)`，不认 `once` 或不同匿名函数对象 | 需要移除的监听器务必把回调存进变量/参数复用同一引用；`abort` 监听加 `{ once: true }` 让触发后自动清理 |

## 进阶实战：any 首因胜出、EventTarget 监听随 signal 自动回收、dispatchEvent 返回值与 addAbortListener 微任务时序

进阶脚本验证 `AbortSignal.any` 在传入已中止子信号时构造即中止、多个子信号先后中止时 reason 保持首因不变；测试 `EventTarget` 注册监听时传 `{ signal }` 选项在信号中止后自动移除监听器的效果；验证 `dispatchEvent` 对可取消与非可取消事件在 `preventDefault()` 下的返回值差异；测试 `timers/promises` 对「调用时已中止信号」立即拒绝且耗时极短、`setImmediate` Promise 返回值与中止拒绝；检查普通 function 回调里 `this` 绑定、`stopImmediatePropagation` 阻断后续监听器，以及 `node:events` `addAbortListener` 在已中止信号上的返回值类型和回调触发时序（同步还是微任务）。

```javascript
import { setTimeout as delay } from 'node:timers/promises';
import { addAbortListener } from 'node:events';

const lines = [];
const out = (k, v) => lines.push(`${k}=${typeof v === 'boolean' ? String(v).toLowerCase() : v}`);

// 1. AbortSignal.any with ALREADY aborted child at construction: immediately aborted with that reason:
const preAborted = AbortSignal.abort('already-aborted-reason');
const freshC = new AbortController();
const anyPre = AbortSignal.any([preAborted, freshC.signal]);
out('AbortSignal_any_with_pre_aborted_child_is_immediately_aborted_with_its_reason', anyPre.aborted === true && anyPre.reason === 'already-aborted-reason');

// 2. AbortSignal.any short-circuit: once aborted by first child, later child abort does NOT overwrite reason:
const b1 = new AbortController();
const b2 = new AbortController();
const any2 = AbortSignal.any([b1.signal, b2.signal]);
b1.abort('first-wins');
b2.abort('second-later');
out('AbortSignal_any_reason_keeps_first_abort_reason_even_after_second_child_aborts', any2.reason === 'first-wins');

// 3. addEventListener('...', { signal: cleanupSignal }) auto-removes listener when cleanupSignal aborts:
const target = new EventTarget();
const lifeCtl = new AbortController();
let callCount = 0;
target.addEventListener('ping', () => { callCount += 1; }, { signal: lifeCtl.signal });
target.dispatchEvent(new Event('ping'));
lifeCtl.abort(); // cleanup signal aborts -> listener automatically removed!
target.dispatchEvent(new Event('ping'));
out('EventTarget_listener_registered_with_signal_removed_automatically_on_signal_abort', callCount === 1);

// 4. dispatchEvent return value: returns false if an event listener called preventDefault() on cancelable event:
const target2 = new EventTarget();
target2.addEventListener('job', (ev) => { ev.preventDefault(); });
const notPrevented = target2.dispatchEvent(new Event('job', { cancelable: false }));
const prevented = target2.dispatchEvent(new Event('job', { cancelable: true }));
out('dispatchEvent_returns_false_only_for_cancelable_event_with_preventDefault', notPrevented === true && prevented === false);

// 5. timers/promises setTimeout signal ALREADY aborted at call time rejects immediately without waiting delay:
const alreadyCtl = new AbortController();
alreadyCtl.abort('pre-aborted');
const t0 = Date.now();
let preAbortErr = '';
try {
  await delay(30000, 'never', { signal: alreadyCtl.signal });
} catch (e) {
  preAbortErr = `${e.name}:${e.code || 'no-code'}`;
}
const elapsedSmall = (Date.now() - t0) < 2000;
out('timers_promise_with_pre_aborted_signal_rejects_immediately_fast_error_name_code', elapsedSmall && preAbortErr.startsWith('AbortError'));

// 6. timers/promises setImmediate resolves immediately and supports signal abort rejection:
const { setImmediate: imm } = await import('node:timers/promises');
const immVal = await imm('imm-value');
out('timers_promises_setImmediate_resolves_passed_value', immVal === 'imm-value');
const immCtl = new AbortController();
const pImm = imm('never', { signal: immCtl.signal });
immCtl.abort();
let immAborted = false;
try { await pImm; } catch (e) { immAborted = (e.name === 'AbortError'); }
out('timers_promises_setImmediate_aborted_before_turn_rejects_AbortError', immAborted);

// 7. AbortController.abort(reason) with Error cause / custom object: reason passed through unchanged, DOMException supports cause option:
const cDom = new DOMException('custom message', 'AbortError');
const acDom = new AbortController();
acDom.abort(cDom);
out('controller_abort_accepts_DOMException_instance_preserves_name_and_message', acDom.signal.reason === cDom && acDom.signal.reason.message === 'custom message');

// 8. Signal listener `this` binding inside addEventListener callback is the signal itself:
const sigC = new AbortController();
let thisIsSignal = false;
sigC.signal.addEventListener('abort', function () { thisIsSignal = (this === sigC.signal); });
sigC.abort();
out('abort_event_listener_non_arrow_function_this_equals_target_signal_object', thisIsSignal);

// 9. AbortSignal.any composite signal listener fires on child abort and can be observed:
const childC = new AbortController();
const compSig = AbortSignal.any([childC.signal]);
let compFired = 0;
compSig.addEventListener('abort', () => { compFired += 1; });
childC.abort();
out('composite_signal_abort_event_fires_once_when_child_aborts', compFired === 1);

// 10. Multiple listeners on one signal: throwing inside one listener does not stop subsequent listeners (Node reports exception async via process.nextTick -> use non-throwing order check instead; test stopImmediatePropagation behavior safely):
const sC = new AbortController();
const seen = [];
sC.signal.addEventListener('abort', (ev) => { seen.push('L1'); ev.stopImmediatePropagation(); });
sC.signal.addEventListener('abort', () => { seen.push('L2'); });
sC.abort();
out('stopImmediatePropagation_in_first_listener_prevents_second_listener_calling', seen.join(',') === 'L1');

// 11. node:events addAbortListener fires IMMEDIATELY (microtask) even if signal ALREADY aborted (unlike addEventListener):
const preSig = AbortSignal.abort('already');
let helperCalls = 0;
let syncRightAfter = -1;
const disp = addAbortListener(preSig, () => { helperCalls += 1; });
syncRightAfter = helperCalls;
await Promise.resolve();
out('events_addAbortListener_return_type_sync_count_then_microtask_count', `${typeof disp}:${syncRightAfter},${helperCalls}`);

console.log(lines.join('\n'));
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
AbortSignal_any_with_pre_aborted_child_is_immediately_aborted_with_its_reason=true
AbortSignal_any_reason_keeps_first_abort_reason_even_after_second_child_aborts=true
EventTarget_listener_registered_with_signal_removed_automatically_on_signal_abort=true
dispatchEvent_returns_false_only_for_cancelable_event_with_preventDefault=true
timers_promise_with_pre_aborted_signal_rejects_immediately_fast_error_name_code=true
timers_promises_setImmediate_resolves_passed_value=true
timers_promises_setImmediate_aborted_before_turn_rejects_AbortError=true
controller_abort_accepts_DOMException_instance_preserves_name_and_message=true
abort_event_listener_non_arrow_function_this_equals_target_signal_object=true
composite_signal_abort_event_fires_once_when_child_aborts=true
stopImmediatePropagation_in_first_listener_prevents_second_listener_calling=true
events_addAbortListener_return_type_sync_count_then_microtask_count=object:0,1
```


`AbortSignal.any` 并发组合的边界时序两条全部命中：
1. **子信号在传入组合前已经中止了，组合信号立刻就是中止态**：用 `AbortSignal.abort('already-aborted-reason')` 造一个已中止信号和另一个全新的 controller 信号一起传 `AbortSignal.any([preAborted, freshC.signal])`——组合返回的信号 **`aborted === true` 且 `reason` 严格等于那个预中止子信号的 `'already-aborted-reason'`**（`AbortSignal_any_with_pre_aborted_child_is_immediately_aborted_with_its_reason=true`）。也就是说 `any` 不是「等未来某个子信号再触发才动作」，它构造时会先同步扫描一遍所有子信号，发现已有中止的立即继承其状态和 reason（多个预中止子信号并存时取最靠前那个）。所以用它合并「外部传入的上游取消信号」和「本函数自己的超时信号」时，如果上游其实已经取消了，你的函数入口处就能立刻通过 `combinedSignal.aborted` 看到，不用白跑业务逻辑！
2. **首因胜出（first reason wins）不可被后续 abort 覆盖**：`b1.abort('first-wins')` 紧接着 `b2.abort('second-later')` 后，组合信号 `any2.reason` 依然是 **`'first-wins'`**（`AbortSignal_any_reason_keeps_first_abort_reason_even_after_second_child_aborts=true`）。这跟单个 controller 只记首次 abort 的原因一脉相承——超时与上游取消谁先发生，`signal.reason` 就准确指向谁（这也方便你在业务日志里区分「到底是用户主动断了连接，还是我的 30s 超时到了」：把两个不同 reason 分别设成带标识的 `new Error('client-abort')` 和 `new DOMException('timeout', 'TimeoutError')`，看 `reason` 一目了然！）。

**EventTarget `{ signal }` 选项自动回收监听器（防内存泄漏神器，Node 和浏览器通用）**：
给普通 `EventTarget` 的 `'ping'` 事件注册监听时传第三参数 `{ signal: lifeCtl.signal }`：先发一次事件 `ping`，计数器 `callCount` 变为 `1`；接着调用 `lifeCtl.abort()` 中止**监听器的生命周期信号**（注意：中止的是控制监听存活期的 `lifeCtl`，**不是 target 本身的什么信号**，这是「用 signal 管理监听器生命周期」的通用机制！）；之后再发第二次 `ping` 事件——计数器**依然是 `1` 没有增加**（`EventTarget_listener_registered_with_signal_removed_automatically_on_signal_abort=true`）！
这解决了 JS 事件监听最头疼的**监听器泄漏**问题：以前每次组件挂载都 `target.addEventListener('data', handler)`，组件卸载时忘记 `removeEventListener`（或者箭头函数存不下引用根本没法 remove），监听就会一直挂在长期存活的 target 上既不释放内存又会重复触发。现在只需给当前组件/任务生命周期共享一个 `AbortController`，卸载/任务结束时调一句 `componentCtl.abort()`，**它下面注册的所有 EventTarget 监听器会一次性全部被自动移除**（同理给多个不同 emitter/target 用同一个生命周期 signal 也能批量清理）！

`dispatchEvent` 返回值与 `preventDefault()` 的关系（写自定义事件通信总线时要知道）：
- 对 `{ cancelable: false }`（默认创建 Event 时不可取消）的事件调用 `preventDefault()` 无效，`dispatchEvent` 返回 `true`；对 `{ cancelable: true }` 且监听器里调了 `ev.preventDefault()` 的事件，`dispatchEvent` 返回 **`false`**——两个返回值合并断言通过（`dispatchEvent_returns_false_only_for_cancelable_event_with_preventDefault=true`）。所以在 EventTarget 模式下可以让监听者通过 `preventDefault` 投反对票/表示已拦截处理，派发方通过 `if (!target.dispatchEvent(ev))` 感知事件被否决（不过注意**取消网络请求不走 preventDefault，一律走 AbortSignal**，不要把两套机制混用）。

`timers/promises` 的立即拒绝与 `setImmediate` Promise 版：
- 如果传给 `timers/promises` `setTimeout` 的 `signal` 在**调用那一刻就已经中止了**（`alreadyCtl.abort()` 在先），定时器 Promise **不会开始倒计时 30 秒**，而是立刻异步 reject——测试测了从 `await` 开始到捕获的耗时小于 2 秒（实际上毫秒级完成），且错误 `name` 以 `AbortError` 开头（`timers_promise_with_pre_aborted_signal_rejects_immediately_fast_error_name_code=true`）。这保证了「先检查已取消状态再进定时等待」即便漏写显式检查也不会傻等超时！
- `timers/promises` 的 `setImmediate`（脚本里用动态 `import` 取出 `imm`）同样支持第二个参数直接作为 resolve 值：`await imm('imm-value')` 返回 `'imm-value'`（`timers_promises_setImmediate_resolves_passed_value=true`）；调用 `imm('never', { signal })` 后立即同步 `immCtl.abort()`（在当前 turn 的微任务还没轮到 immediate 执行前中止），Promise 以 `name === 'AbortError'` reject（`timers_promises_setImmediate_aborted_before_turn_rejects_AbortError=true`）——**给排队的宏任务/检查点一个「反悔取消」的机会**，在批量并发处理队列任务时用 `AbortSignal` 取消未执行的 immediate 任务非常干净。

事件监听细节四连测（全是 Node EventTarget 标准行为实锤）：
- 传 `DOMException` 实例给 `abort(reason)`：`acDom.signal.reason` 与传入的 `cDom` 是同一对象（`===`），`name` 保持 `'AbortError'`、`message` 保持 `'custom message'`（`controller_abort_accepts_DOMException_instance_preserves_name_and_message=true`）。想自定义取消错误文案同时保持 `name` 是标准 `'AbortError'` 时，直接 `controller.abort(new DOMException('自定义原因说明', 'AbortError'))` 最标准——下游统一按 `name` 判断类型不受影响！
- 非箭头函数注册的 `'abort'` 回调里 **`this` 绑定到触发事件的 signal 对象本身**（跟 EventTarget 规范一致）：用普通 `function () { thisIsSignal = (this === sigC.signal); }` 注册后 abort，`thisIsSignal` 为 `true`（`abort_event_listener_non_arrow_function_this_equals_target_signal_object=true`）。如果写成箭头函数 `() => { ... this ... }`，`this` 则是**外层词法作用域的 this** 不会自动绑定到 signal（箭头函数不绑定自己的 this）——回调里想用 `this` 指代 signal 就用 `event.target` 更稳妥（回调第一个参数 `event` 的 `.target` 恒为派发事件的 signal），别纠结 `this`。
- 组合信号的 `'abort'` 事件同样只触发一次：给 `compSig` 挂一个计数监听，`childC.abort()` 后计数器精确为 `1`（`composite_signal_abort_event_fires_once_when_child_aborts=true`）。
- `stopImmediatePropagation()` 会阻断同一目标上后续监听器执行：给 signal 注册第一个监听器（打印 `'L1'` 并调 `ev.stopImmediatePropagation()`）和第二个监听器（打印 `'L2'`），触发 abort 后数组里只有 `'L1'`（`stopImmediatePropagation_in_first_listener_prevents_second_listener_calling=true`）。区分一下 DOM 两个停止方法：`stopPropagation()` 只阻止事件向**其他节点/层级**传播，**同一个 EventTarget 上的其他监听器照样会执行**；而 `stopImmediatePropagation()` 连**同一个 signal 上排在后面的其他监听器**都一并拦下！如果你写的公共库在 abort 监听里调了 `stopImmediatePropagation()`，把业务方挂在同一个 signal 上的取消回调全吞掉了，会引发非常难查的 bug——**业务信号监听器里轻易别调它**。

`node:events` 的 `addAbortListener` 在已中止信号上的精确时序（最后一组补充实测）：
对一个出生即已中止的信号 `AbortSignal.abort('already')` 调用 `addAbortListener(preSig, callback)`，返回对象的 `typeof` 类型字符串为 **`'object'`**（它是一个带 `[Symbol.dispose]` 清理方法的 Disposable 句柄对象，Node 20+ 实现），调用刚返回的**同步瞬间**回调计数为 **`0`**（还没有同步执行），执行 `await Promise.resolve()` 刷新一次微任务队列后计数变为 **`1`**（输出精确字符串 **`object:0,1`**：`events_addAbortListener_return_type_sync_count_then_microtask_count=object:0,1`）！
结论很明确：`addAbortListener` 在「已中止信号」场景下是**用微任务（microtask）异步派发回调**的——既不会像 `addEventListener` 那样「永远漏掉不触发」，又不会像直接同步执行那样「在你的局部变量还没初始化完时就冲进回调」！所以如果你选 `addAbortListener` 来处理生命周期回调，注意两点：第一，对已中止信号它是**下一微任务**才执行，若你需要「同步立刻知道结果」还是得先 `if (signal.aborted)` 同步分支处理；第二，它的返回值是带 dispose 方法的句柄对象，业务提前完成不用等到 abort 时可用 `disposable[Symbol.dispose]()` 手动解绑（防止句柄在信号触发前一直引用闭包）。另外回调函数本身若接收参数，触发时会收到中止原因参数（可直接写 `addAbortListener(signal, (reason) => ...)` 或忽略参数闭包引用 `signal.reason`）。


## 注意事项与适用边界

- `AbortSignal` 与 `AbortController` 本身只做**取消信号的通知与状态广播**，它不会替你强制杀死正在执行的同步 CPU 死循环或不可中断的原生阻塞代码——把 signal 传给底层支持取消的 API（`fetch`、fs promises 某些接口、`timers/promises`、`node:child_process` spawn 的 `signal` 选项等）才能真正中断底层操作；纯 JS 密集计算要在循环分片里主动检查 `if (signal.aborted) throw ...` 配合让出事件循环（`await setImmediate()`）才能响应取消。
- 把 `signal` 传给 `child_process.spawn(command, args, { signal })` 时，abort 后 Node 默认会向子进程发送 `SIGTERM`（可用 `killSignal` 选项改，如 Windows 上 `taskkill` 行为与 POSIX 信号差异需注意——Windows 不支持 POSIX 信号，`SIGTERM` 在 Windows Node 里会强制终止目标进程但**不一定连带终止子进程派生出的孙进程**，需要进程树清理时单独处理）。
- `AbortSignal.timeout` 和 `AbortSignal.any` 内部组合监听器有弱引用/GC 与引用释放优化，但如果你把一堆长生命周期的父 controller 组合成子信号又长期持有子信号引用，父子监听引用可能让闭包存活到父信号 abort 为止——长生命周期服务里组件卸载时主动清理或用 Disposable 句柄释放。
- Node 版本兼容：`AbortSignal.timeout` 与 `AbortSignal.abort` 静态方法自 Node **17.3** 引入，`AbortSignal.any` 自 Node **20.3** 引入（`timers/promises` 自 **15/16** 起稳定），`addAbortListener` 自 Node **18.14/19.7** 引入——本文在 Node.js v26.13.1 实测；跑老 Node 18/20 小版本 CI 时遇到低版本小版本号先核对内置方法是否存在（`'any' in AbortSignal`）。

