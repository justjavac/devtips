---
title: transferableAbortController 实测：信号传输与快照
slug: node-util-transferableabortcontroller
summary: 用 structuredClone 与本地端口验证可转移信号的快照语义。
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-08-19'
publishedAt: '2026-08-19'
tags:
- nodejs
- abortsignal
- structuredclone
- async
---

聚焦 `node:util` 导出的 `transferableAbortController()` 工厂，实测它创建的可转移 `AbortSignal` 与 `structuredClone` 和本地 `MessageChannel` 的完整传输契约。

普通的 `AbortController` 与 `AbortSignal` 基础取消、超时取消用法在其他文章中已有介绍，本篇不展开那些周边 API，只研究一个问题：当你想把一个“取消信号”通过消息边界（例如序列化消息对象或 `postMessage` 的 transfer 列表）传出去时，普通 `new AbortController()` 的信号会发生什么，而 `util.transferableAbortController()` 返回的信号为什么需要一套完全不同的传法。直觉上很多人以为 `AbortSignal` 既然是个普通对象就能直接 `structuredClone` 拷一份，或者觉得放进 `transfer` 列表就是终极通用解法——本机实测结果恰好说明普通信号这两条路都走不通：普通信号放进 `transfer` 列表会抛 `DataCloneError`，不放 `transfer` 列表虽然能拷完，但拿到的只是一个什么属性都没有的空 `{}` 对象。

`transferableAbortController()` 解决的就是这个困境。它返回的对象本身依然是货真价实的标准 `AbortController`（原型链、`instanceof`、构造函数名与普通控制器一致），`abort()` 方法、`signal` 上的 `reason`、`throwIfAborted()` 和事件监听行为也和普通信号相同，真正的差别藏在 `signal` 的内部“必须转移（needs transfer）”标记上。带这个内部标记的信号放进 `transfer` 列表可以成功转移到新消息里；反过来，如果你忘了把它列进 `transfer` 列表而直接 `structuredClone`，序列化器不仅不会帮你拷贝，还会抛 `DataCloneError` 明确拒绝。这个规则与普通 `ArrayBuffer` 可拷可转的行为都不完全一样，必须按它自身的契约来使用。

本篇全部验证在 Node.js v26.13.1（Windows）主进程内完成：核心结论用同步全局 `structuredClone` 直接拿结果做断言，本地投递用 `MessageChannel` 配 `events.once` 接收一次消息后关闭双端口完成，全程不创建工作线程。关于“转移后源信号后续调用 `abort` 会不会让克隆体跟着变”，本篇只陈述本地 `structuredClone` 与本地端口投递实测到的结论：克隆体是另一个独立的新信号实例，在 `structuredClone` 下继承的是转移瞬间的状态快照，源后续中止不会联动已克隆实例。真实跨线程消息机制下的行为请以目标传输机制另行实测，不要把快照语义误当成自动联动的远程开关。

## 操作与核心参数

下面核心代码纯同步完成全部关键断言，不依赖任何异步定时器或端口，36 行覆盖四块核心事实：工厂函数 `.length` 为 0 且返回标准 `AbortController`；`abort(myReason)` 后 `reason` 严格等于原对象、`throwIfAborted` 原样抛出该引用、二次 `abort` 幂等不覆盖首因也不重复触发监听；普通信号放 `transfer` 列表抛 `DataCloneError`（`code` 25）而不放 `transfer` 列表克隆成零自有键的普通对象；可转移信号漏传 `transfer` 列表抛带精确消息文本的 `DataCloneError`，正确转移后得到独立新信号实例且源后续 `abort` 不影响它，而已中止源先转移则把中止状态和字符串原因快照保留给克隆体。

运行环境只需 Node 全局自带的 `structuredClone` 与 `node:assert`，不读写任何文件。四行输出全部是固定格式的 ASCII 短行（`true`/`false` 来自断言通过的布尔表达式），连续多次运行结果逐字节一致。

```javascript
import assert from 'node:assert/strict';
import { transferableAbortController } from 'node:util';
const errOf = (fn) => { try { fn(); return null; } catch (e) { return e; } };
assert.equal(typeof transferableAbortController, 'function');
assert.equal(transferableAbortController.length, 0);
const c = transferableAbortController();
assert(c instanceof AbortController && c.constructor.name === 'AbortController');
let fired = 0;
c.signal.addEventListener('abort', () => { fired += 1; });
const myReason = { tag: 'stop_here' };
c.abort(myReason);
let threwSame = false;
try { c.signal.throwIfAborted(); } catch (e) { threwSame = e === myReason; }
c.abort('second_ignored');
assert(c.signal.reason === myReason && fired === 1 && threwSame);
const ord = new AbortController();
const eOrdTr = errOf(() => structuredClone({ s: ord.signal }, { transfer: [ord.signal] }));
assert(eOrdTr && eOrdTr.name === 'DataCloneError' && eOrdTr.code === 25);
const ordCl = structuredClone({ s: ord.signal }).s;
assert(!(ordCl instanceof AbortSignal) && ordCl.aborted === undefined && Object.keys(ordCl).length === 0);
const tc1 = transferableAbortController();
const eNoTr = errOf(() => structuredClone({ s: tc1.signal }));
assert(eNoTr && eNoTr.code === 25);
assert(eNoTr.message === 'Object that needs transfer was found in message but not listed in transferList');
const cl1 = structuredClone({ s: tc1.signal }, { transfer: [tc1.signal] }).s;
assert(cl1 instanceof AbortSignal && cl1 !== tc1.signal && tc1.signal.aborted === false);
tc1.abort('after_transfer');
assert(tc1.signal.aborted === true && cl1.aborted === false && cl1.reason === undefined);
const tc2 = transferableAbortController();
tc2.abort('pre_reason');
const cl2 = structuredClone({ s: tc2.signal }, { transfer: [tc2.signal] }).s;
assert(cl2.aborted === true && cl2.reason === 'pre_reason');
console.log(`factory_len=${transferableAbortController.length} reason_ref_ok=${c.signal.reason === myReason} fired=${fired}`);
console.log(`ord_tr_err=${eOrdTr.name}:${eOrdTr.code} ord_clone_keys=${Object.keys(ordCl).length}`);
console.log(`tac_no_tr_code=${eNoTr.code} cl1_is_sig=${cl1 instanceof AbortSignal} cl1_after_src_abort=${cl1.aborted}`);
console.log(`pre_abort_clone_aborted=${cl2.aborted} reason_kept=${cl2.reason === 'pre_reason'}`);
```

| 语义结论与推荐姿势 | 实测返回值或异常 | 语义结论与推荐姿势 |
|---|---|---|
| `transferableAbortController()` | 普通工厂调用（`.length` 为 `0`），返回标准 `AbortController` 实例 | 按函数直接调用、不加 `new`；与普通控制器差别在 `signal` 内部可转移标记 |
| `abort(reason)` 与二次调用 | 首次把 `reason` 原引用写入信号并发一次 `abort` 事件，再次调用不生效 | 自定义对象、`42`、`null` 都原样保留；只有 `undefined` 触发默认原因 |
| 无参 `abort()` 与 `abort(undefined)` 调用 | 生成 `DOMException`（`name` 为 `AbortError`）默认原因 | `throwIfAborted` 抛出的就是 `signal.reason` 同一引用 |
| 普通信号放进 `transfer` 列表 | 抛 `DataCloneError`（码 25），消息为 `Found invalid value in transferList.` | 普通信号不允许通过 transfer 列表转移，无论它当前是否已中止 |
| 普通信号直接 `structuredClone` | 不抛错，返回原型为 `Object.prototype` 的空对象，`aborted` 为 `undefined` | 原型方法、中止状态与 `reason` 全部丢失，裸克隆普通信号没有意义 |
| 可转移信号正确放入 `transfer` | 返回新的 `AbortSignal` 实例（`!==` 源），源信号本身不作废仍可正常用 | 克隆体继承转移当下 `aborted` 与 `reason` 快照，之后与源各自独立 |
| 可转移信号漏放 `transfer` 列表 | 抛 `DataCloneError`（`code` 为 `25`）并提示未列入 `transferList` | 序列化遍历消息发现“必须转移”对象时会强制要求列入 transfer 列表 |

## 本地消息投递里取消信号的跨边界传递改造

假设你正在写一套基于消息传递的任务调度层：主逻辑收到一批后台任务，想给每个任务配一个取消信号，任务执行器通过 `MessageChannel` 端口或内部序列化函数接收任务描述对象（里面除了任务参数还有 `signal` 字段）。起初团队直接用了普通的 `new AbortController()`，把 `{ taskId, signal: ctrl.signal }` 丢给 `structuredClone` 做参数复制，接收端代码里写 `if (received.signal.aborted)` 判断任务是否被取消。结果这个判断从来没报过错，也从来没进入过取消分支——因为拷过来的 `received.signal` 根本不是 `AbortSignal`，而是一个连 `aborted` 属性都没有的普通空对象，`undefined` 转成布尔恰好是 `false`。后来有人改成传 `transfer` 列表，立刻在发送侧同步抛 `DataCloneError`。这就是普通 `AbortSignal` 在 `structuredClone` 下的两难处境。

改造的第一步是把信号来源换成 `transferableAbortController()`，并在每次发送时把它的 `signal` 显式放进 `transfer` 列表（`structuredClone` 的第二个参数传 `{ transfer: [sig] }`，`postMessage` 的第二个参数传 `[sig]`）。用 `MessageChannel` 本地端口投递时，接收端预先挂好 `once(port1, 'message')` 监听再调用 `port2.postMessage`，等 Promise 返回后检查 `received.s instanceof AbortSignal` 为真、引用与源不同但确实是可用的信号实例，最后在 `finally` 里同时关闭 `port1` 和 `port2` 让进程干净退出。如果团队里有人忘了传第二个参数（`transferList`），发送侧会在 `postMessage` 调用当下同步收到 `DataCloneError`，这时应根据错误消息立刻能分辨是漏传列表还是误传了普通 signal。

改造的第二步最容易被忽略：想清楚你到底需要“取消状态快照”还是“后续持续取消联动”。如果业务只是想把“当前是否已经被取消、原因是什么”这个状态随任务一起投递出去，那么 `transferableAbortController` 经 `structuredClone` 转移已经完整满足——源已中止时，克隆信号拿到 `aborted: true` 和对应的 `reason`。但如果任务在接收端跑起来之后，源控制器在将来某个时刻才决定取消，实测 `structuredClone` 转移出来的那个克隆 signal 并不会跟着源一起变成 `aborted: true`（在本篇实测的同步克隆语义下）。这时正确的架构不是反复重发 signal 对象，而是在源 `signal` 上监听 `abort` 事件，事件触发时向接收端发送一条轻量的取消指令消息，接收端收到后调用自己本地的控制器去 `abort(sourceReason)`。本篇进阶脚本里的 `bridgeAbort` 演示了写这类桥接逻辑时必须处理的一个细节：挂监听前先检查源是否已经中止，否则对已经中止过的信号后加监听永远不会触发回调。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { strict as assert } from 'node:assert';
import { transferableAbortController } from 'node:util';
import utilDefault from 'node:util';
import * as utilNs from 'node:util';

function captureError(fn) {
  try {
    fn();
    return null;
  } catch (e) {
    return e;
  }
}

const results = [];
function record(key, fn) {
  fn();
  results.push(key);
}

record('export_signature_and_identity', () => {
  assert.equal(typeof transferableAbortController, 'function');
  assert.equal(transferableAbortController.length, 0);
  assert.equal(utilDefault.transferableAbortController, transferableAbortController);
  assert.equal(utilNs.transferableAbortController, transferableAbortController);
});

record('returns_real_abort_controller_shell', () => {
  const c = transferableAbortController();
  const c2 = transferableAbortController();
  assert.equal(c instanceof AbortController, true);
  assert.equal(Object.getPrototypeOf(c), AbortController.prototype);
  assert.equal(c.constructor.name, 'AbortController');
  assert.equal(typeof c.abort, 'function');
  assert.equal(Object.getPrototypeOf(c.signal), AbortSignal.prototype);
  assert.equal(c.signal instanceof AbortSignal, true);
  assert.notEqual(c, c2);
  assert.notEqual(c.signal, c2.signal);
});

record('initial_signal_state_and_no_throw', () => {
  const c = transferableAbortController();
  const sig = c.signal;
  assert.equal(sig.aborted, false);
  assert.equal(sig.reason, undefined);
  assert.equal(sig.throwIfAborted(), undefined);
  assert.equal('onabort' in sig, true);
  assert.equal(typeof sig.addEventListener, 'function');
  assert.equal(typeof sig.removeEventListener, 'function');
  assert.equal(typeof sig.throwIfAborted, 'function');
});

record('abort_custom_reason_identity_and_event', () => {
  const c = transferableAbortController();
  const sig = c.signal;
  let firedCount = 0;
  let onabortCount = 0;
  let evType = '';
  let targetIsSig = false;
  sig.addEventListener('abort', (ev) => {
    firedCount += 1;
    evType = ev.type;
    targetIsSig = ev.target === sig;
  });
  sig.onabort = () => { onabortCount += 1; };
  const myReason = { tag: 'cancel_reason_1' };
  c.abort(myReason);
  assert.equal(sig.aborted, true);
  assert.equal(sig.reason, myReason);
  assert.equal(firedCount, 1);
  assert.equal(evType, 'abort');
  assert.equal(targetIsSig, true);
  assert.equal(onabortCount, 1);
});

record('throw_if_aborted_exact_reason_values', () => {
  const myReason = { tag: 'exact_obj' };
  const cObj = transferableAbortController();
  cObj.abort(myReason);
  assert.equal(captureError(() => cObj.signal.throwIfAborted()), myReason);

  const cNum = transferableAbortController();
  cNum.abort(42);
  assert.equal(cNum.signal.reason, 42);
  assert.equal(captureError(() => cNum.signal.throwIfAborted()), 42);

  const cNull = transferableAbortController();
  cNull.abort(null);
  assert.equal(cNull.signal.reason, null);
  assert.equal(captureError(() => cNull.signal.throwIfAborted()), null);

  const cUndef = transferableAbortController();
  cUndef.abort(undefined);
  assert.equal(cUndef.signal.reason && cUndef.signal.reason.name, 'AbortError');
});

record('second_abort_idempotent_frozen', () => {
  const c = transferableAbortController();
  const sig = c.signal;
  let firedCount = 0;
  sig.addEventListener('abort', () => { firedCount += 1; });
  const myReason = { tag: 'first_only' };
  c.abort(myReason);
  c.abort('second_reason');
  c.abort();
  assert.equal(sig.reason, myReason);
  assert.equal(firedCount, 1);
});

record('default_abort_reason_domexception', () => {
  const c4 = transferableAbortController();
  c4.abort();
  assert.equal(c4.signal.aborted, true);
  assert.equal(c4.signal.reason.constructor.name, 'DOMException');
  assert.equal(c4.signal.reason.name, 'AbortError');
  assert.equal(c4.signal.reason instanceof DOMException, true);
  assert.equal(captureError(() => c4.signal.throwIfAborted()), c4.signal.reason);
  c4.abort('later_reason_ignored');
  assert.equal(c4.signal.reason.name, 'AbortError');
});

record('ordinary_signal_transfer_list_rejected', () => {
  const ord = new AbortController();
  const e1 = captureError(() => structuredClone({ s: ord.signal }, { transfer: [ord.signal] }));
  assert.notEqual(e1, null);
  assert.equal(e1.name, 'DataCloneError');
  assert.equal(e1.code, 25);
  assert.equal(e1.message, 'Found invalid value in transferList.');
  assert.equal(e1 instanceof DOMException, true);

  ord.abort('ord_reason');
  const e2 = captureError(() => structuredClone({ s: ord.signal }, { transfer: [ord.signal] }));
  assert.notEqual(e2, null);
  assert.equal(e2.name, 'DataCloneError');
  assert.equal(e2.code, 25);
});

record('ordinary_signal_clone_without_transfer_degenerates', () => {
  const ord = new AbortController();
  const cl = structuredClone({ s: ord.signal });
  assert.equal(cl.s instanceof AbortSignal, false);
  assert.equal(cl.s.aborted, undefined);
  assert.equal(Object.keys(cl.s).length, 0);
  assert.equal('aborted' in cl.s, false);
  assert.equal(cl.s === ord.signal, false);
  assert.equal(Object.getPrototypeOf(cl.s), Object.prototype);

  ord.abort('ord_reason');
  const cl2 = structuredClone({ s: ord.signal });
  assert.equal(cl2.s instanceof AbortSignal, false);
  assert.equal(cl2.s.aborted, undefined);
  assert.equal(cl2.s.reason, undefined);
  assert.equal(Object.keys(cl2.s).length, 0);
});

record('transferable_signal_transfer_snapshot_matrix', () => {
  const tcF = transferableAbortController();
  const rF = structuredClone({ s: tcF.signal }, { transfer: [tcF.signal] });
  assert.equal(rF.s instanceof AbortSignal, true);
  assert.notEqual(rF.s, tcF.signal);
  assert.equal(rF.s.aborted, false);
  assert.equal(rF.s.reason, undefined);
  assert.equal(tcF.signal.aborted, false);

  const tcNo = transferableAbortController();
  const eNo = captureError(() => structuredClone({ s: tcNo.signal }));
  assert.notEqual(eNo, null);
  assert.equal(eNo.name, 'DataCloneError');
  assert.equal(eNo.code, 25);
  assert.equal(eNo.message, 'Object that needs transfer was found in message but not listed in transferList');

  const tcA = transferableAbortController();
  tcA.abort('fixed_pre_reason');
  const rA = structuredClone({ s: tcA.signal }, { transfer: [tcA.signal] });
  assert.equal(rA.s instanceof AbortSignal, true);
  assert.equal(rA.s.aborted, true);
  assert.equal(typeof rA.s.reason, 'string');
  assert.equal(rA.s.reason, 'fixed_pre_reason');
  assert.equal(tcA.signal.aborted, true);
});

assert.equal(results.length, 10);
assert.equal(new Set(results).size, 10);
for (const k of results) {
  console.log(`${k}=true`);
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
export_signature_and_identity=true
returns_real_abort_controller_shell=true
initial_signal_state_and_no_throw=true
abort_custom_reason_identity_and_event=true
throw_if_aborted_exact_reason_values=true
second_abort_idempotent_frozen=true
default_abort_reason_domexception=true
ordinary_signal_transfer_list_rejected=true
ordinary_signal_clone_without_transfer_degenerates=true
transferable_signal_transfer_snapshot_matrix=true
```

![transferableAbortController 实测：信号传输与快照 终端实测输出截图](/images/node-util-transferableabortcontroller-output.png)

前三行 `export_signature_and_identity=true`、`returns_real_abort_controller_shell=true` 与 `initial_signal_state_and_no_throw=true` 确认这个 API 的外壳身份。`transferableAbortController` 命名导出、`util` 默认导出的同名属性和命名空间对象的同名属性指向同一个函数引用，`typeof` 为 `'function'`，`.length` 精确为 `0`——说明它是零形参工厂函数，正确调用方式是 `transferableAbortController()`。每次调用返回的控制器满足 `instanceof AbortController` 为真、`Object.getPrototypeOf(c)` 严格等于 `AbortController.prototype`、`constructor.name` 为 `'AbortController'`，`c.signal` 的原型也严格等于 `AbortSignal.prototype`；连续调用两次返回的控制器和信号都是互不相同的独立实例。新建后未中止时信号 `aborted` 为 `false`、`reason` 为 `undefined`，直接调用 `sig.throwIfAborted()` 不抛异常且返回 `undefined`，同时 `'onabort' in sig` 为真、`addEventListener`、`removeEventListener` 和 `throwIfAborted` 方法齐全。

第 4 到第 7 行 `abort_custom_reason_identity_and_event=true`、`throw_if_aborted_exact_reason_values=true`、`second_abort_idempotent_frozen=true` 和 `default_abort_reason_domexception=true` 讲清取消原因与事件语义。用自定义对象 `myReason` 调用 `c.abort(myReason)` 后，`sig.aborted` 变 `true`，`sig.reason` 与 `myReason` 严格同一引用（`===`），`addEventListener('abort', ...)` 注册的监听器触发恰好 1 次、事件 `ev.type` 为 `'abort'`、`ev.target === sig` 为真；同时给 `sig.onabort` 属性赋的回调函数也独立执行了 1 次（说明两种方式都会收到同一个 abort 事件派发）。调用 `sig.throwIfAborted()` 抛出的异常值就是 `myReason` 本身，不会被包装成新的 `Error`。脚本还测试了特殊 reason 值：传数字 `42` 时 `reason` 为 `42` 且抛出值 `=== 42`；传 `null` 时 `abort(null)` 并不会当成“没传参”，`reason` 严格等于 `null` 且 `throwIfAborted` 抛出的就是 `null`；只有传 `undefined`（或省略参数）才走默认原因逻辑。幂等测试连续调用三次 `abort`（首因 `myReason`、第二次字符串、第三次无参），最终 `sig.reason` 仍是第一个 `myReason` 对象，监听器触发次数保持 `1` 不再增长。默认 `abort()` 生成的 `reason` 的 `constructor.name` 为 `'DOMException'`、`instanceof DOMException` 为真、`.name` 精确为 `'AbortError'`，`throwIfAborted` 抛出的对象与 `signal.reason` 引用相等；事后再调 `abort('later_reason_ignored')` 也不会把已冻结的 `AbortError` 替换掉。

第 8、9 行 `ordinary_signal_transfer_list_rejected=true` 与 `ordinary_signal_clone_without_transfer_degenerates=true` 组成普通信号在 `structuredClone` 下的失败双拼图。A1 分支把 `new AbortController().signal` 放进 `{ transfer: [ord.signal] }` 调用 `structuredClone`：同步抛异常，`e.name` 精确为 `'DataCloneError'`，数字属性 `e.code === 25`，`e instanceof DOMException` 为真，且 `e.message` 精确等于 `'Found invalid value in transferList.'`（注意末尾带英文句点）；把这个普通信号先 `abort('ord_reason')` 变成已中止状态后再放进 `transfer` 列表，依然抛 `DataCloneError`（`code` 仍为 25）。A2 分支不带 `transfer` 列表直接 `structuredClone({ s: ord.signal })`：不抛任何异常，但返回的 `cl.s` 原型严格等于 `Object.prototype`，`instanceof AbortSignal` 为假、`aborted` 是 `undefined`、连 `'aborted' in cl.s` 都是假、`Object.keys(cl.s).length` 为 `0` 且与源引用不同。更关键的是即使源信号已经 `abort('ord_reason')` 中止过，`cl2.s` 的 `aborted` 仍然是 `undefined`、`reason` 也是 `undefined`、自有可枚举键数为 `0`——普通信号的中止状态与原因在普通值拷贝里一个字段都不会保留。这也解释了为什么接收端写 `if (received.signal.aborted)` 会静默失效：属性不存在返回 `undefined` 而不是抛异常。

最后一行 `transferable_signal_transfer_snapshot_matrix=true` 把可转移信号的正确与错误姿势合在一组对照里。未中止的可转移信号 `tcF.signal` 放进 `{ transfer: [tcF.signal] }` 转移后，克隆结果 `rF.s` 满足 `instanceof AbortSignal` 为真、与源引用不同（新实例）、初始 `aborted` 为 `false` 且 `reason` 为 `undefined`，同时源 `tcF.signal.aborted` 仍为 `false`。如果漏掉第二个参数直接对可转移信号 `structuredClone({ s: tcNo.signal })`，则抛出 `DataCloneError`，`code` 为 `25`，且 `e.message` 精确等于 `'Object that needs transfer was found in message but not listed in transferList'`——注意这句消息末尾没有句点，与前面普通信号放进 transfer 列表的报错文本不同。已提前 `abort('fixed_pre_reason')` 的可转移信号通过 `transfer` 列表转移后，克隆体 `rA.s` 是真正的 `AbortSignal` 实例，`aborted` 为 `true`，`reason` 类型为 `'string'` 且内容精确等于 `'fixed_pre_reason'`，源信号的 `aborted` 依然保持 `true` 不被修改。把 A1、A2、B1、B2 四格放在一起就能一句话记住契约：普通信号不能 transfer 也不能克隆出语义；可转移 signal 必须 transfer，transfer 后得到带当下快照的新信号。

## 常见报错与排查对照

`DataCloneError` 是这套 API 使用中最常见的报错，而且多种不同原因都会抛出 `code` 为 `25` 的同名错误，必须靠具体消息文本或代码位置区分。下表汇总本机实测的报错文本与处理方法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `DataCloneError:25` 消息 `Found invalid value in transferList.` | 不可转移对象（如普通 `AbortSignal`）被放进了 transfer 列表 | 改用 `transferableAbortController()` 的信号，并确保列表里都是合法可转移项 |
| `DataCloneError:25` 提示未列入 `transferList` | 可转移信号出现在消息体里，但调用时漏传 `transfer` 列表选项 | 调用 `structuredClone` 或 `postMessage` 时显式把该 signal 放进 transfer 列表 |
| `DataCloneError:25` 提示 duplicate `AbortSignal` | 同一个 signal 对象在 `transfer` 列表数组里重复列了两次 | 对 transfer 列表去重，确保每个信号实例只出现一次 |
| 克隆后判断 `received.signal.aborted` 永远不成立 | 源用的是普通信号直接克隆，结果退化成没有 `aborted` 属性的普通对象 | 先验证 `received.signal instanceof AbortSignal`，并改用可转移信号传输 |
| 源 `abort` 后远端克隆信号 `aborted` 仍为假 | `structuredClone` 转移得到独立新实例，快照之后不与源自动同步 | 在源 `abort` 事件里向目标发送取消消息，由目标本地控制器触发 `abort` |
| 对已中止源信号补挂监听却不触发回调 | DOM 事件不会给事件派发完成后才注册的监听器补发历史事件 | 挂监听前先检查 `signal.aborted`，已中止则立即执行取消动作 |
| 脚本输出完成后进程迟迟不退出运行 | `MessageChannel` 端口仍在事件循环中保持活跃引用 | 用 `try/finally` 对 `port1` 与 `port2` 都调用 `.close()` 关闭端口 |

## 快照独立性验证与手动取消桥接实战

进阶脚本把基础传输矩阵往组合场景推进：先验证转移完成后源控制器再 `abort` 对克隆体毫无影响、而源自身的监听与状态完全正常；对比 `ArrayBuffer` 转移时源缓冲区被分离清零而可转移 signal 不作废的差异；收集三种不同触发条件的 `DataCloneError` 精确消息文本并核对 transfer 列表对未引用项的校验；再验证同一信号在消息图多处引用时共享同一个克隆实例、对象类型 `reason` 在克隆中的引用变化，以及本地 `MessageChannel` 真投递与手动取消桥接模式。

脚本只使用 `structuredClone`、`MessageChannel` 与 `events.once`，不创建工作线程，异步端口用 `try/finally` 双关闭保证事件循环干净退出。下面分四段对照十行 `=true` 输出逐条讲解。

```javascript
import { strict as assert } from 'node:assert';
import { transferableAbortController } from 'node:util';
import { MessageChannel } from 'node:worker_threads';
import { once } from 'node:events';

function captureError(fn) {
  try {
    fn();
    return null;
  } catch (e) {
    return e;
  }
}

const results = [];
function record(key, fn) {
  fn();
  results.push(key);
}

record('post_transfer_source_abort_not_linked', () => {
  const tcL = transferableAbortController();
  let srcFired = 0;
  tcL.signal.addEventListener('abort', () => { srcFired += 1; });
  const linked = structuredClone({ s: tcL.signal }, { transfer: [tcL.signal] }).s;
  tcL.abort('after_transfer_src');
  assert.equal(tcL.signal.aborted, true);
  assert.equal(tcL.signal.reason, 'after_transfer_src');
  assert.equal(linked.aborted, false);
  assert.equal(linked.reason, undefined);
  assert.equal(captureError(() => linked.throwIfAborted()), null);
  assert.equal(srcFired, 1);
});

record('pre_transfer_snapshot_and_default_reason', () => {
  const tcS = transferableAbortController();
  tcS.abort('pre_snap_str');
  const cs = structuredClone({ s: tcS.signal }, { transfer: [tcS.signal] }).s;
  assert.equal(cs.aborted, true);
  assert.equal(cs.reason, 'pre_snap_str');
  assert.equal(typeof cs.abort, 'undefined');

  const tcD = transferableAbortController();
  tcD.abort();
  const cd = structuredClone({ s: tcD.signal }, { transfer: [tcD.signal] }).s;
  assert.equal(cd.aborted, true);
  assert.equal(cd.reason.constructor.name, 'DOMException');
  assert.equal(cd.reason.name, 'AbortError');
});

record('arraybuffer_detach_contrast_signal_alive', () => {
  const ab = new ArrayBuffer(16);
  const abCl = structuredClone({ ab }, { transfer: [ab] });
  assert.equal(ab.byteLength, 0);
  assert.equal(abCl.ab.byteLength, 16);

  const tc = transferableAbortController();
  const tcCl = structuredClone({ s: tc.signal }, { transfer: [tc.signal] });
  assert.equal(tc.signal.aborted, false);
  assert.equal(tcCl.s.aborted, false);
  tc.abort('src_still_usable');
  assert.equal(tc.signal.aborted, true);
  assert.equal(tc.signal.reason, 'src_still_usable');
  assert.equal(tcCl.s.aborted, false);
});

record('data_clone_error_messages_distinguish_causes', () => {
  const ord = new AbortController();
  const e1 = captureError(() => structuredClone({ s: ord.signal }, { transfer: [ord.signal] }));
  const tc = transferableAbortController();
  const e2 = captureError(() => structuredClone({ s: tc.signal }));
  const tcDup = transferableAbortController();
  const e3 = captureError(() => structuredClone({ s: tcDup.signal }, { transfer: [tcDup.signal, tcDup.signal] }));
  for (const e of [e1, e2, e3]) {
    assert.notEqual(e, null);
    assert.equal(e.name, 'DataCloneError');
    assert.equal(e.code, 25);
    assert.equal(e instanceof DOMException, true);
  }
  assert.equal(e1.message, 'Found invalid value in transferList.');
  assert.equal(e2.message, 'Object that needs transfer was found in message but not listed in transferList');
  assert.equal(e3.message, 'Transfer list contains duplicate AbortSignal');
  assert.equal(e1.message !== e2.message && e2.message !== e3.message && e1.message !== e3.message, true);
});

record('transfer_list_validates_unreferenced_entries', () => {
  const tc = transferableAbortController();
  const ord = new AbortController();
  const err = captureError(() => structuredClone({ s: tc.signal }, { transfer: [tc.signal, ord.signal] }));
  assert.notEqual(err, null);
  assert.equal(err.name, 'DataCloneError');
  assert.equal(err.code, 25);
  assert.equal(err.message, 'Found invalid value in transferList.');
  assert.equal(tc.signal.aborted, false);
});

record('nested_graph_transfer_internal_identity', () => {
  const tcN = transferableAbortController();
  const src = tcN.signal;
  const out = structuredClone(
    { a: src, b: [src], c: { inner: src }, wrap: { list: [src] } },
    { transfer: [src] },
  );
  assert.equal(out.a instanceof AbortSignal, true);
  assert.equal(out.a === out.b[0], true);
  assert.equal(out.b[0] === out.c.inner, true);
  assert.equal(out.c.inner === out.wrap.list[0], true);
  assert.notEqual(out.a, src);
  assert.equal(src.aborted, false);
});

record('object_reason_reference_vs_clone_copy', () => {
  const myObj = { code: 17, tag: 'stop' };
  const localC = transferableAbortController();
  localC.abort(myObj);
  assert.equal(localC.signal.reason, myObj);

  const tcObj = transferableAbortController();
  tcObj.abort(myObj);
  const cl = structuredClone({ s: tcObj.signal }, { transfer: [tcObj.signal] }).s;
  assert.equal(cl.aborted, true);
  assert.notEqual(cl.reason, myObj);
  assert.equal(cl.reason.code, 17);
  assert.equal(cl.reason.tag, 'stop');
  assert.equal(tcObj.signal.reason, myObj);
});

async function messageChannelCheck() {
  const { port1, port2 } = new MessageChannel();
  try {
    port1.start();
    const pMsg = once(port1, 'message');
    const srcC = transferableAbortController();
    const sigSrc = srcC.signal;
    port2.postMessage({ s: sigSrc }, [sigSrc]);
    assert.equal(sigSrc.aborted, false);
    const [received] = await pMsg;
    assert.equal(received.s instanceof AbortSignal, true);
    assert.notEqual(received.s, sigSrc);
    assert.equal(received.s.aborted, false);
    assert.equal(sigSrc.aborted, false);

    const tcNo = transferableAbortController();
    const eMiss = captureError(() => port2.postMessage({ s: tcNo.signal }));
    assert.notEqual(eMiss, null);
    assert.equal(eMiss.name, 'DataCloneError');
    assert.equal(eMiss.code, 25);
  } finally {
    port1.close();
    port2.close();
  }
}

await messageChannelCheck();
results.push('message_channel_delivery_and_validation');

function bridgeAbort(src, dstCtrl) {
  if (src.aborted) {
    dstCtrl.abort(src.reason);
    return 'already';
  }
  src.addEventListener('abort', () => dstCtrl.abort(src.reason), { once: true });
  return 'listening';
}

record('manual_abort_bridge_with_initial_state_check', () => {
  const srcA = transferableAbortController();
  const dstA = new AbortController();
  assert.equal(bridgeAbort(srcA.signal, dstA), 'listening');
  assert.equal(dstA.signal.aborted, false);
  srcA.abort('bridge_stop_1');
  assert.equal(dstA.signal.aborted, true);
  assert.equal(dstA.signal.reason, 'bridge_stop_1');

  const srcB = transferableAbortController();
  srcB.abort('pre_done');
  const naiveDst = new AbortController();
  srcB.signal.addEventListener('abort', () => naiveDst.abort(srcB.signal.reason));
  assert.equal(naiveDst.signal.aborted, false);

  const dstB = new AbortController();
  assert.equal(bridgeAbort(srcB.signal, dstB), 'already');
  assert.equal(dstB.signal.aborted, true);
  assert.equal(dstB.signal.reason, 'pre_done');
});

record('repeat_transfers_independent_snapshots', () => {
  const tcM = transferableAbortController();
  const src = tcM.signal;
  const c1 = structuredClone({ s: src }, { transfer: [src] }).s;
  const c2 = structuredClone({ s: src }, { transfer: [src] }).s;
  assert.equal(c1 instanceof AbortSignal && c2 instanceof AbortSignal, true);
  assert.notEqual(c1, c2);
  assert.notEqual(c1, src);
  assert.notEqual(c2, src);

  tcM.abort('after_two_transfers');
  assert.equal(src.aborted, true);
  assert.equal(c1.aborted, false);
  assert.equal(c2.aborted, false);
  assert.equal(c1.reason, undefined);
  assert.equal(c2.reason, undefined);

  const c3 = structuredClone({ s: src }, { transfer: [src] }).s;
  assert.equal(c3.aborted, true);
  assert.equal(c3.reason, 'after_two_transfers');
  assert.equal(src.aborted, true);
});

assert.equal(results.length, 10);
assert.equal(new Set(results).size, 10);
for (const k of results) {
  console.log(`${k}=true`);
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
post_transfer_source_abort_not_linked=true
pre_transfer_snapshot_and_default_reason=true
arraybuffer_detach_contrast_signal_alive=true
data_clone_error_messages_distinguish_causes=true
transfer_list_validates_unreferenced_entries=true
nested_graph_transfer_internal_identity=true
object_reason_reference_vs_clone_copy=true
message_channel_delivery_and_validation=true
manual_abort_bridge_with_initial_state_check=true
repeat_transfers_independent_snapshots=true
```

前三行 `post_transfer_source_abort_not_linked=true`、`pre_transfer_snapshot_and_default_reason=true` 和 `arraybuffer_detach_contrast_signal_alive=true` 把“快照”与“源存活”两件事讲透。第一个实验先让未中止的 `tcL.signal` 通过 `structuredClone` 带 `transfer` 列表转移出克隆体 `linked`（此刻两边 `aborted` 都是 `false`），随后调用源控制器 `tcL.abort('after_transfer_src')`：源信号 `aborted` 变为 `true` 且 `reason` 为 `'after_transfer_src'`，源上预先注册的 `abort` 监听器也确实触发了一次（`srcFired` 计数为 1）；但是已经转移出来的 `linked` 信号 `aborted` 依然是 `false`、`reason` 依然是 `undefined`，对它调用 `throwIfAborted()` 不抛异常（捕获辅助函数返回 `null`）。第二个实验反过来先中止源再转移：字符串原因 `'pre_snap_str'` 在克隆体上完整保留为 `aborted: true` 和相同字符串，并且克隆体上 `typeof cs.abort` 是 `'undefined'`——再次提醒：跨边界传来的只是 `signal` 这一端，控制器 `abort` 方法并没有跟着过来，接收方不能拿这个克隆 signal 自己去触发取消。默认 `abort()` 产生的 `DOMException` 原因经过转移后，克隆体的 `reason` 构造器名仍是 `'DOMException'`、`name` 仍为 `'AbortError'`。第三个实验用同一段代码对比 `ArrayBuffer` 和可转移 signal 的“转移”含义：16 字节的 `ArrayBuffer` 放进 `transfer` 列表 `structuredClone` 后，源 `ab.byteLength` 从 16 直接变成 **0**（源内存被 detach 分离），新缓冲区拿到 16；而可转移 signal 转移后源 `aborted` 仍为 `false`，随后调用 `tc.abort('src_still_usable')` 源控制器照样能正常中止、正常写入 `reason`，只是克隆体 `tcCl.s.aborted` 不受干扰地保持 `false`。所以这里的 `transferable` 指的是“能进入 transfer 列表通过序列化契约”，不是“把源对象掏空搬走”。

第 4、5 行 `data_clone_error_messages_distinguish_causes=true` 与 `transfer_list_validates_unreferenced_entries=true` 专门训练对 `DataCloneError` 的精确分诊能力。三种触发方式抛出的异常全部满足 `name === 'DataCloneError'`、`code === 25`、`instanceof DOMException` 为真，但三句 `message` 两两不同且逐字精确匹配：把普通 signal 塞进 transfer 列表得到 `'Found invalid value in transferList.'`（末尾有句点）；把可转移 signal 放进消息体却漏传 transfer 列表得到 `'Object that needs transfer was found in message but not listed in transferList'`（末尾无句点）；把同一个可转移 signal 在 transfer 数组里写两遍 `[sig, sig]` 得到 `'Transfer list contains duplicate AbortSignal'`。这第三条是写代码合并多个 transfer 列表时特别容易出现的情况——两个模块各自把同一个 signal 塞进数组，concat 之后就重复了。第 5 行还证明了一个容易忽视的验证时机：消息体里只放了可转移的 `tc.signal`，但 `transfer` 列表传的是 `[tc.signal, ord.signal]`，那个普通信号 `ord.signal` 根本没有被消息体引用，序列化器依然会因为 transfer 列表里混入了非法项而拒绝整个操作并抛 `'Found invalid value in transferList.'`（同时源 `tc.signal` 的 `aborted` 保持 `false`，失败发生在序列化阶段，未对源产生副作用）。因此拼接 transfer 列表时既要检查必填项有没有漏，也要检查多余项和重复项。

第 6、7 行 `nested_graph_transfer_internal_identity=true` 与 `object_reason_reference_vs_clone_copy=true` 区分两种“引用相等”问题，避免读者把快照理解混。第 6 行在同一个消息对象里把同一个源信号 `src` 放了四处：`a` 直接属性、`b` 数组元素、`c.inner` 嵌套属性、`wrap.list` 深层数组元素，`transfer` 列表里只列一次 `[src]`。转移结果里 `out.a === out.b[0]`、`out.b[0] === out.c.inner`、`out.c.inner === out.wrap.list[0]` 全部为真——在**同一次** `structuredClone` 调用内部，消息图里指向同一源对象的多个引用会映射到**同一个**克隆出来的信号实例（序列化器维护对象引用记忆表），同时 `out.a !== src`（它与源信号仍是两个不同对象）且源 `aborted` 仍为 `false`。第 7 行讨论 `reason` 是对象时的引用身份：在同一进程内直接 `localC.abort(myObj)` 时，信号上的 `reason` 严格等于原对象 `myObj`（同一引用）；但如果先把 `tcObj.abort(myObj)` 中止再经 `structuredClone` 转移，`cl.reason !== myObj` 变成 `true`——因为整个消息（包括信号上的 `reason`）都要经过结构化克隆按值拷贝，跨拷贝后对象引用不会延续，不过属性内容完整保留（`cl.reason.code` 为 `17`、`cl.reason.tag` 为 `'stop'`），而源信号上的 `tcObj.signal.reason` 仍然指向最初的 `myObj`。一句话总结：本地取消保留 `reason` 引用，跨 `structuredClone` 边界保留 `reason` 的值快照。

最后三行 `message_channel_delivery_and_validation=true`、`manual_abort_bridge_with_initial_state_check=true` 与 `repeat_transfers_independent_snapshots=true` 验证异步本地端口投递与正确的应用层模式。`messageChannelCheck` 创建 `new MessageChannel()` 后先用 `port1.start()` 启动接收端口，并在投递前提前执行 `once(port1, 'message')` 拿到消息 Promise（先挂好一次性等待，杜绝消息先到而监听未挂的竞态），随后 `port2.postMessage({ s: sigSrc }, [sigSrc])` 把可转移 signal 放进第二参数 `transferList` 投递。同步 `postMessage` 返回后源 `sigSrc.aborted` 仍是 `false`，`await` 收到 `[received]` 后检查 `received.s instanceof AbortSignal` 为真、`received.s !== sigSrc`（是另一个新实例）、`received.s.aborted` 为 `false` 且源信号仍未被改动。在同一对端口上测试漏传 `transferList` 的 `port2.postMessage({ s: tcNo.signal })`，通过同步异常捕获确认它当场抛出 `DataCloneError` 且 `code` 为 25；`finally` 块里 `port1.close()` 与 `port2.close()` 同时关闭两个端口，因此脚本打印完十行后能立即自然退出且退出码为 0。第 9 行演示 `bridgeAbort` 桥接函数：它先判断 `if (src.aborted)`，已中止则立刻 `dstCtrl.abort(src.reason)` 并返回 `'already'`，否则用 `{ once: true }` 挂一次性 `abort` 监听返回 `'listening'`。实测源未中止时桥接建立后 `dstA.signal.aborted` 先为 `false`，源 `srcA.abort('bridge_stop_1')` 后目标本地控制器信号变 `true` 且 `reason` 精确为 `'bridge_stop_1'`；而当源在桥接前就已 `abort('pre_done')` 时，只挂监听不做状态检查的朴素写法得到的 `naiveDst.signal.aborted` 保持 `false`（监听永远收不到已经发生的事件），走 `bridgeAbort` 则立即返回 `'already'` 并把 `dstB` 置为 `aborted: true`、`reason` 为 `'pre_done'`。最后一行再强调源可重复转移与快照时间点：`tcM.signal` 在未中止时连续做两次独立 `structuredClone` 转移得到 `c1` 和 `c2`（两个不同实例、都不是源本身），随后源 `abort('after_two_transfers')` 后 `c1` 和 `c2` 仍保持未中止且 `reason` 为 `undefined`；此时第三次从源转移得到的 `c3` 则拿到已中止快照（`aborted: true`、`reason` 为 `'after_two_transfers'`），源本身依然存活且保持 `aborted: true`。这说明每次 `structuredClone` 都是独立给源拍一张当下的“状态照片”：源可以反复拍，照片与照片之间互不影响，也不会随着源继续变化。

## 注意事项与适用边界

- 本篇关于源后续 `abort` 不联动克隆体的结论严格来自本地 `structuredClone` 与本地端口实测；真实跨线程取消请通过显式消息通知目标端本地控制器，并按所用传输机制实测。
- 可转移 signal 放进 `transfer` 列表后源信号不会作废，但同一个信号在单次调用的 `transfer` 数组里只能列一次，重复列同一实例会抛 `DataCloneError` 拒绝整个序列化。
- 通过克隆收到的 `AbortSignal` 只是信号端没有配套控制器，接收方不能直接调用 `.abort`；若要在接收端主动取消，应由接收方创建并持有自己的 `AbortController`。
- 把自定义对象作为 `reason` 传入时，同进程 `abort` 保留原引用，而跨 `structuredClone` 边界后克隆体拿到的是按值拷贝的新对象，接收方应按属性快照而非引用相等来读取原因。

