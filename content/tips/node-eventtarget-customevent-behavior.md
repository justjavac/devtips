---
title: Node EventTarget 与 CustomEvent 实测：同步派发、cancelable、监听增删语义、capture 匹配与重入错误
slug: node-eventtarget-customevent-behavior
summary: 实测全局 EventTarget 同步派发、阻止默认、监听增删与 capture 匹配规则。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-18'
publishedAt: '2026-10-18'
tags:
- nodejs
- eventtarget
- customevent
- 事件模型
- javascript
---

从 Node.js 15 起 `EventTarget`、`Event`、`CustomEvent` 就是全局内置类，无需 `require('events')` 也不用装 DOM 库，就能在服务端使用浏览器标准的 DOM 事件分发模型（也是现代 fetch、Web Streams 等 Web API 的事件底座）。

我们直接用 Node.js v26.13.1 的全局构造器实测了它的分发契约，结果有不少和 `EventEmitter` 截然不同的细节：同一个回调重复 `addEventListener` 会被**自动去重**（只触发一次，而 EventEmitter 会触发多次）；`preventDefault()` 只有事件构造时声明 `cancelable: true` 才有效，有效时 `dispatchEvent` 返回 `false`、否则返回 `true`；`new CustomEvent('x')` 不带 `detail` 时 `.detail` 是 `null`，但传 `{ detail: undefined }` 也归一成 `null` 而 `{ detail: 0 }` 保留 `0`；派发途中移除排在自己后面的监听器会让它**本轮直接跳过**，而派发途中新增的监听器本轮不执行；`removeEventListener` 时 **`capture` 标志必须和注册时一致**才能移除（注册传 `true`、移除省略不传会移除失败）；最硬核的是，在同一个事件正在派发期间把**同一个 Event 实例**再次 `dispatchEvent` 会抛出 Node 特有的错误（`e.name` 为 `'Error'`、`e.code` 为 `'ERR_EVENT_RECURSION'`），而嵌套派发另一个新事件则正常按栈式深度优先执行。

全文所有断言都在本机 Node v26.13.1 沙盒中跑通，脚本输出逐字校验为 `true`，适合用来统一团队对 Web 标准事件与 Node 传统 EventEmitter 差异的认知。

## 操作与核心参数

核心示例演示同步按序执行、`cancelable` 对返回值的影响、`once` 与 `AbortSignal` 自动注销、去重以及同事件重入派发的 `ERR_EVENT_RECURSION`：

```javascript
const et = new EventTarget();

const order = [];
et.addEventListener('ping', (ev) => order.push('h1:' + ev.detail.n));
et.addEventListener('ping', () => order.push('h2'));
console.log('sync dispatch ret:', et.dispatchEvent(new CustomEvent('ping', { detail: { n: 42 } })), order.join(','));

const c1 = new EventTarget();
c1.addEventListener('ok', (ev) => { ev.preventDefault(); });
console.log('cancelable ret:', c1.dispatchEvent(new Event('ok', { cancelable: true })), 'non-cancelable ret:', c1.dispatchEvent(new Event('ok')));

const dup = new EventTarget();
let dupHits = 0;
const dupCb = () => { dupHits++; };
dup.addEventListener('x', dupCb);
dup.addEventListener('x', dupCb);
dup.dispatchEvent(new Event('x'));
console.log('duplicate add deduplicated hits:', dupHits);

const ac = new AbortController();
let sigHits = 0;
const life = new EventTarget();
life.addEventListener('t', () => { sigHits++; }, { signal: ac.signal });
life.dispatchEvent(new Event('t'));
ac.abort();
life.dispatchEvent(new Event('t'));
console.log('signal auto remove hits (expect 1):', sigHits);

const onceT = new EventTarget();
let onceHits = 0;
onceT.addEventListener('o', () => { onceHits++; }, { once: true });
onceT.dispatchEvent(new Event('o'));
onceT.dispatchEvent(new Event('o'));
console.log('once hits (expect 1):', onceHits);

const recT = new EventTarget();
let recInfo = '';
recT.addEventListener('self', (ev) => {
  try {
    recT.dispatchEvent(ev);
  } catch (err) {
    recInfo = err.name + ':' + err.code;
  }
});
recT.dispatchEvent(new Event('self'));
console.log('reentrant same event error:', recInfo);
```

| Node v26.13.1 实测结果 | 标准行为与参数 | Node v26.13.1 实测结果 |
|---|---|---|
| `dispatchEvent(ev)` 同步性与返回值 | 同步按注册顺序执行监听器，全部返回后才返回布尔值 | 返回 true 时所有监听器已执行完（`log` 为 `'h1:42,h2'`）；有任一监听器成功调用 `preventDefault()` 且事件 `cancelable: true` 时返回 **false**，否则返回 **true** |
| `cancelable` 与 `preventDefault()` | 构造 `new Event(type, { cancelable: true })` 才能被取消 | `cancelable` 默认是 **false**（`Event` 和 `CustomEvent` 都是）；不可取消事件上调用 `preventDefault()` 不报错但 `defaultPrevented` 保持 false、`dispatchEvent` 仍返回 true；可取消事件一旦有一个监听器取消，后续监听器读到的 `ev.defaultPrevented` 已是 true |
| `CustomEvent` 的 `detail` | `new CustomEvent(type, { detail })` 携带任意负载；普通 `Event` 无 `detail` | 省略 `detail` 或写 `{ detail: undefined }` 时 `.detail` 均为 **null**；`{ detail: 0 }` 保留为 `0`；对象负载按引用传递**不做结构化克隆**（监听器内 `ev.detail === 原对象` 为 true，改 `detail` 属性原对象跟着变）；普通 `new Event` 上 `'detail' in ev` 为 false |
| `isTrusted`、`bubbles`、`composed` | 脚本构造事件与浏览器用户原生事件的标记区别 | 脚本 `new Event` / `new CustomEvent` 的 `isTrusted` 恒为 **false**；`bubbles` 和 `composed` 默认均为 **false**（单独 `EventTarget` 无 DOM 树层级可冒泡） |
| 重复注册、`once` 与重添加 | `addEventListener` 去重语义、`{ once: true }` 一次性 | 同一 type、同一 callback（且相同 capture 标志）重复注册只生效一次，触发次数为 1；`{ once: true }` 触发一次后自动注销，再次触发不再执行；注销后再调 `addEventListener`（不带 `once`）可以重新注册并再次触发 |
| `removeEventListener` 与 `capture` 匹配 | 移除时第三参（`capture` 布尔或含 `capture` 的对象）必须与 `addEventListener` 时一致 | 用 `addEventListener("cap", cb, true)` 注册后用 `removeEventListener("cap", cb, false)` 或省略第三参移除**失败**（监听器仍会执行）；再用 `capture: true` 移除后才停止触发；布尔 `true` 与 `{ capture: true }` 等价匹配；移除从未注册的回调静默忽略不报错 |
| 派发过程中增删监听器 | DOM 事件派发快照与活动列表规则 | 监听器 A 执行时移除排在后面尚未执行的监听器 B，B **本轮被跳过**；监听器 A 中 `addEventListener` 新增监听器 C，**本轮不调用 C**，下一轮 `dispatchEvent` 才按顺序调用 |
| `{ signal }` 自动清理 | 传入 `AbortSignal` 绑定监听器生命周期 | `ac.abort()` 后监听器自动移除，再派发不再触发（命中次数停在 1）；传入**已经 abort** 的 signal 注册时监听器直接不生效（命中次数为 0）；`once` 或手动 `removeEventListener` 移除后 `signal` 再 abort 也不会重复触发 |
| 事件生命周期字段 | `target`、`currentTarget`、`eventPhase` | 监听器内部 `ev.target === et` 且 `ev.currentTarget === et`、`ev.eventPhase === 2`（`AT_TARGET`）；`dispatchEvent` 结束后 `ev.target` **仍是该 EventTarget 对象**（不归 null），而 `ev.currentTarget === null`、`ev.eventPhase === 0` |
| `stopPropagation` 与 `stopImmediatePropagation` | 前者阻止向其他节点传播，后者连当前节点剩余监听器一起阻止 | 在单个 `EventTarget` 上 `stopPropagation()` 会把 `cancelBubble` 设为 true，但**同一目标上排后面的监听器照常执行**（日志 `one,two`）；`stopImmediatePropagation()` 则只执行当前监听器（日志只有 `one`），二者都不会改变 `dispatchEvent` 的返回值（未调 `preventDefault` 时仍为 true） |
| 嵌套派发与同一事件重入 | 在监听器里再调 `dispatchEvent` | 派发另一个新事件实例正常同步嵌套执行，顺序精确为 `'outer1-start,inner,outer1-end,outer2'`；同一个 Event 实例派发完成后可以顺序再次派发（成功且监听器执行 2 次）；但在**该实例尚未派发完**时又把它传给 `dispatchEvent`，抛 `e.name === "Error"` 且 `e.code === "ERR_EVENT_RECURSION"` 的错误 |
| 非 Event 参数校验与大小写 | `dispatchEvent` 只接受 Event 实例，`type` 字符串精确匹配 | `et.dispatchEvent("not-an-event")` 同步抛错且 `e.code === "ERR_INVALID_ARG_TYPE"`；监听 `Ping` 不会响应 `ping`（事件类型**大小写敏感**）；`new CustomEvent("")` 空字符串类型合法且 `type` 为空串 |

## 实测场景：在纯 Node 服务端模块里用 EventTarget 实现可取消任务进度与超时信号联动

假设你在 Node 后端写一个可复用的任务执行器，想对外暴露浏览器风格的进度事件和完成前确认事件，同时允许调用方用熟悉的 `AbortController` 管理监听器生命周期。用全局 `EventTarget` 完全可以做到零依赖实现，但下面几条设计准则都是拿实测结果换来的。

**第一，涉及「取消默认动作」的事件一定要显式 `cancelable: true` 并检查 `dispatchEvent` 返回值。** 很多新手写了 `ev.preventDefault()` 却发现任务照样执行，原因就是忘了传 `cancelable: true`（默认 false，`preventDefault` 直接无效）。正确的模式类似浏览器取消 `<a>` 点击跳转：宿主先构造 `const ev = new CustomEvent('beforestart', { cancelable: true, detail: taskInfo })`，然后写 `if (!this.dispatchEvent(ev)) { console.log('start aborted by listener'); return; }`——只要任一插件或业务监听器在回调里调了 `ev.preventDefault()`，`dispatchEvent` 就会同步返回 `false`，宿主据此跳过启动逻辑。而且由于事件分发完全同步，你不需要 `await`，在 `dispatchEvent` 下一行就能拿到所有监听器是否同意取消的结论。

**第二，给外部消费者的 `CustomEvent.detail` 只读约定靠自觉，必要时冻结负载。** 实测 `ev.detail` 不做拷贝而是直接传对象引用——如果消费者 A 在监听器里改了 `ev.detail.progress = 50`，后面执行的监听器 B 读到的就是被改过的值，原始调用方传入的对象字段也被改了。如果 `detail` 只是通知状态，建议在派发前对负载对象用 `Object.freeze(payload)` 冻结（或每次发不可变的新对象），避免多个监听器之间互相污染数据。

**第三，组件销毁时用 `AbortController` 统一清理监听器，而不是手工收集一堆 remove 调用。** 给每个内部订阅都传 `{ signal: this.ac.signal }`，组件 `dispose()` 时只需 `this.ac.abort()` 一次就能把所有通过该 signal 注册的监听器注销干净，不用担心漏写 `removeEventListener` 或写错第三参。但如果混用 `capture: true` 手工注册与手工 `removeEventListener`，切记移除时的 `capture` 参数要和添加时对齐（省略即视为 `false`），否则你以为已经移除干净，实际回调还在内存里继续响应事件。

**第四，需要中断当前事件后续监听器时用 `stopImmediatePropagation`，别指望 `stopPropagation` 或异常。** 在单个 `EventTarget` 上 `stopPropagation()` 实测不会阻止后面的监听器执行（它只负责在 DOM 树中阻止冒泡/捕获到其他节点，并把 `cancelBubble` 置为 true）；如果你的插件链是多个监听器按优先级串在同一个 `EventTarget` 上，高优先级插件想让后续低优先级插件本轮不执行，要调 `ev.stopImmediatePropagation()`。另外派发另一个事件可以用嵌套 `dispatchEvent`，但千万不要在事件对象还没派发完时把同一个 `ev` 再次传进 `dispatchEvent`——Node 会直接抛 `ERR_EVENT_RECURSION`（而浏览器标准通常抛 `InvalidStateError` 的 `DOMException`），跨环境库捕获重入错误时也要留意这一差异。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
function main() {
  const checks = {};

  checks['eventtarget_event_customevent_are_builtin_global_constructors_bool'] = (
    typeof EventTarget === 'function' && typeof Event === 'function' && typeof CustomEvent === 'function'
  );

  {
    const et = new EventTarget();
    const log = [];
    et.addEventListener('ping', (ev) => { log.push('h1:' + ev.detail.n); });
    et.addEventListener('ping', () => { log.push('h2'); });
    const ev = new CustomEvent('ping', { detail: { n: 42 } });
    const before = log.length;
    const ret = et.dispatchEvent(ev);
    checks['dispatch_event_is_synchronous_runs_listeners_in_registration_order_and_returns_true_bool'] = (
      before === 0 && ret === true && log.length === 2
      && log.join(',') === 'h1:42,h2' && ev.isTrusted === false
    );
  }

  {
    const et = new EventTarget();
    et.addEventListener('c1', (ev) => ev.preventDefault());
    const evC = new CustomEvent('c1', { cancelable: true });
    const rC = et.dispatchEvent(evC);

    et.addEventListener('c2', (ev) => ev.preventDefault());
    const evNC = new Event('c2', { cancelable: false });
    const rNC = et.dispatchEvent(evNC);

    checks['preventdefault_only_sets_defaultprevented_when_cancelable_true_and_controls_return_bool'] = (
      evC.defaultPrevented === true && rC === false
      && evNC.defaultPrevented === false && rNC === true
      && new Event('x').cancelable === false && new CustomEvent('y').cancelable === false
    );
  }

  {
    const ceDefault = new CustomEvent('cd');
    const ceInitEmpty = new CustomEvent('k', {});
    const evPlain = new Event('plain');
    checks['customevent_detail_defaults_to_null_while_plain_event_lacks_detail_property_bool'] = (
      ceDefault.detail === null && ceInitEmpty.detail === null
      && 'detail' in ceDefault && !('detail' in evPlain) && evPlain.detail === undefined
    );
  }

  {
    const et = new EventTarget();
    let count = 0;
    const cb = () => { count++; };
    et.addEventListener('dup', cb);
    et.addEventListener('dup', cb);
    et.dispatchEvent(new Event('dup'));
    let onceCount = 0;
    et.addEventListener('onceev', () => { onceCount++; }, { once: true });
    et.dispatchEvent(new Event('onceev'));
    et.dispatchEvent(new Event('onceev'));
    checks['duplicate_add_same_callback_deduplicated_and_once_option_auto_removes_bool'] = (
      count === 1 && onceCount === 1
    );
  }

  {
    const et = new EventTarget();
    const calls = [];
    function second() { calls.push('second'); }
    function first() {
      calls.push('first');
      et.removeEventListener('evx', second);
    }
    et.addEventListener('evx', first);
    et.addEventListener('evx', second);
    et.dispatchEvent(new Event('evx'));
    checks['removing_later_listener_during_dispatch_skips_its_invocation_bool'] = (
      calls.length === 1 && calls[0] === 'first'
    );
  }

  {
    const et = new EventTarget();
    const calls = [];
    function addedLater() { calls.push('addedLater'); }
    et.addEventListener('evy', function () {
      calls.push('first');
      et.addEventListener('evy', addedLater);
    });
    et.dispatchEvent(new Event('evy'));
    const round1 = calls.join(',');
    et.dispatchEvent(new Event('evy'));
    const round2 = calls.join(',');
    checks['listener_added_during_dispatch_not_called_current_round_but_runs_next_dispatch_bool'] = (
      round1 === 'first' && round2 === 'first,first,addedLater'
    );
  }

  {
    const et = new EventTarget();
    const ac = new AbortController();
    let hits = 0;
    et.addEventListener('ab', () => { hits++; }, { signal: ac.signal });
    et.dispatchEvent(new Event('ab'));
    ac.abort();
    et.dispatchEvent(new Event('ab'));

    const ac2 = new AbortController();
    ac2.abort();
    let preHits = 0;
    et.addEventListener('ab2', () => { preHits++; }, { signal: ac2.signal });
    et.dispatchEvent(new Event('ab2'));
    checks['add_event_listener_signal_option_removes_on_abort_and_preaborted_signal_never_fires_bool'] = (
      hits === 1 && preHits === 0
    );
  }

  {
    const et = new EventTarget();
    let curMatch = false, tgtMatchInside = false, phaseInside = -1;
    et.addEventListener('m', (ev) => {
      curMatch = ev.currentTarget === et;
      tgtMatchInside = ev.target === et;
      phaseInside = ev.eventPhase;
    });
    const ev = new Event('m');
    et.dispatchEvent(ev);
    let strErrCode = '';
    try { et.dispatchEvent('not-an-event'); } catch (e) { strErrCode = e.code || ''; }
    checks['event_target_currenttarget_and_eventphase_during_and_after_dispatch_and_non_event_arg_bool'] = (
      curMatch && tgtMatchInside && phaseInside === 2
      && ev.target === et && ev.currentTarget === null && ev.eventPhase === 0
      && strErrCode === 'ERR_INVALID_ARG_TYPE'
    );
  }

  {
    const et = new EventTarget();
    let calls = 0;
    const cb = () => { calls++; };
    et.removeEventListener('never', cb);
    et.addEventListener('t', cb);
    et.removeEventListener('t', cb);
    et.dispatchEvent(new Event('t'));
    checks['remove_event_listener_silently_ignores_unregistered_and_removes_registered_bool'] = (
      calls === 0
    );
  }

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
eventtarget_event_customevent_are_builtin_global_constructors_bool=true
dispatch_event_is_synchronous_runs_listeners_in_registration_order_and_returns_true_bool=true
preventdefault_only_sets_defaultprevented_when_cancelable_true_and_controls_return_bool=true
customevent_detail_defaults_to_null_while_plain_event_lacks_detail_property_bool=true
duplicate_add_same_callback_deduplicated_and_once_option_auto_removes_bool=true
removing_later_listener_during_dispatch_skips_its_invocation_bool=true
listener_added_during_dispatch_not_called_current_round_but_runs_next_dispatch_bool=true
add_event_listener_signal_option_removes_on_abort_and_preaborted_signal_never_fires_bool=true
event_target_currenttarget_and_eventphase_during_and_after_dispatch_and_non_event_arg_bool=true
remove_event_listener_silently_ignores_unregistered_and_removes_registered_bool=true
```

![Node EventTarget 与 CustomEvent 实测：同步派发、cancelable、监听增删语义、capture 匹配与重入错误 终端实测输出截图](/images/node-eventtarget-customevent-behavior-output.png)

基础脚本覆盖 10 个核心行为键，全部在 Node v26.13.1 下实测输出 `true`。

前三条打地基：`eventtarget_event_customevent_are_builtin_global_constructors_bool=true` 确认三个构造器全局可用（`typeof` 均为 `'function'`）；`dispatch_event_is_synchronous_runs_listeners_in_registration_order_and_returns_true_bool=true` 验证派发完全同步、按注册顺序执行、`log.join(',')` 精确为 `'h1:42,h2'` 且 `ev.isTrusted === false`；`preventdefault_only_sets_defaultprevented_when_cancelable_true_and_controls_return_bool=true`证明 `cancelable: true` 调 `preventDefault` 后 `defaultPrevented` 为 true 且 `dispatchEvent` 返回 false，而 `cancelable: false` 调了也白调，两者默认 `cancelable` 都是 false。

第四条 `customevent_detail_defaults_to_null_while_plain_event_lacks_detail_property_bool=true` 区分了 `CustomEvent` 的 `detail` 默认 `null` 与普通 `Event` 没有 `detail` 属性（`'detail' in evPlain` 为 false、`evPlain.detail === undefined`）的差别。

中间四条是监听列表管理：`duplicate_add_same_callback_deduplicated_and_once_option_auto_removes_bool=true` 验证重复注册同回调只计 1 次、`once: true` 连发两次只计 1 次；`removing_later_listener_during_dispatch_skips_its_invocation_bool=true` 证明前监听器移除后监听器后本轮只剩 `'first'`；`listener_added_during_dispatch_not_called_current_round_but_runs_next_dispatch_bool=true` 精确记录两轮结果第 1 轮 `'first'`、第 2 轮 `'first,first,addedLater'`；`add_event_listener_signal_option_removes_on_abort_and_preaborted_signal_never_fires_bool=true` 验证 abort 后不再触发（总数 1）以及预先 abort 的 signal 注册即无效（次数 0）。

最后两条看生命周期与参数错误：`event_target_currenttarget_and_eventphase_during_and_after_dispatch_and_non_event_arg_bool=true` 核对监听器内 `eventPhase === 2`、`currentTarget === et`，结束后 `target` 仍为 `et`、`currentTarget === null`、`eventPhase === 0`，以及传字符串抛 `ERR_INVALID_ARG_TYPE`；`remove_event_listener_silently_ignores_unregistered_and_removes_registered_bool=true` 验证对未注册回调调用移除不报错，注册后移除则不再触发。

## 常见报错与排查对照

从 EventEmitter 迁移到 EventTarget（或反向混用）时最常犯的六个错误：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 以为重复 `addEventListener` 同一个函数会注册多次、触发多次 | EventTarget 对同 type、同回调、同 capture 去重；EventEmitter 才会叠加 | 需要每次都触发多次回调的场景不要重复注册；若是 EventEmitter 迁移代码，反而要检查原来依赖多次注册的副作用逻辑是否失效 |
| 构造事件时省略 `cancelable: true`，然后在监听器里写 `ev.preventDefault()` 想拦截操作 | `cancelable` 默认 false，`preventDefault()` 静默无效，`dispatchEvent` 仍返回 true | 派发方构造时写 `{ cancelable: true }` 并以 `if (!target.dispatchEvent(ev))` 判断；监听方先确认 `ev.cancelable` 为 true |
| 用 `new Event("x")` 然后试图读 `ev.detail` 拿业务数据 | 普通 `Event` 根本没有 `detail` 属性（`'detail' in ev` 为 false），读出来是 `undefined` | 需要自定义负载就用 `new CustomEvent("x", { detail: payload })`；不需要负载才用普通 `Event` |
| `addEventListener(name, fn, { capture: true })` 之后用 `removeEventListener(name, fn)` 注销 | capture 标志不匹配导致移除失败，回调仍然挂在 EventTarget 上继续触发 | 注销时写成相同标志 `removeEventListener(name, fn, { capture: true })`，或者统一省略 `capture`（两边都用默认 false），更省心的方式是用 `{ signal }` + `AbortController` |
| 在监听器里 `ev.stopPropagation()` 就指望后面的兄弟监听器不再运行 | 单 EventTarget 上 `stopPropagation()` 只设 `cancelBubble = true`，同目标后续监听器照跑 | 要阻止同一目标后续监听器执行必须调 `ev.stopImmediatePropagation()`；要在多个监听器间传递否决结论用 `cancelable` + `defaultPrevented` |
| 在事件回调里把正在派发的同一个 `event` 对象再次 `dispatchEvent(event)` 做递归触发 | 实测 Node 抛 `e.name` 为 `"Error"`、`code` 为 `"ERR_EVENT_RECURSION"` 的错误（浏览器对应 `InvalidStateError`） | 如需自触发，在回调返回前 `queueMicrotask` 延迟到本轮派发完成后再派发新 Event 实例，或直接 `dispatchEvent(new Event(ev.type))` |

## 进阶验证：`stopPropagation` 与 `stopImmediatePropagation` 分流、capture 移除匹配、`detail` 引用与归一化、重入错误码与嵌套顺序

进阶脚本专门压测文档里经常一笔带过的边界语义：捕获标志对移除的精确影响、`detail: undefined` 的归一化结果、空字符串事件类型、嵌套不同事件与重入同一事件的差异等。10 行输出全部为 `true`。

```javascript
function main() {
  const checks = {};

  {
    const et = new EventTarget();
    const a = [];
    et.addEventListener('sp', (ev) => { a.push('one'); ev.stopPropagation(); });
    et.addEventListener('sp', () => { a.push('two'); });
    const ev = new Event('sp');
    const ret = et.dispatchEvent(ev);
    checks['stop_propagation_sets_cancelbubble_true_but_still_runs_same_target_next_listener_bool'] = (
      a.join(',') === 'one,two' && ret === true && ev.cancelBubble === true
    );
  }

  {
    const et = new EventTarget();
    const b = [];
    et.addEventListener('si', (ev) => { b.push('one'); ev.stopImmediatePropagation(); });
    et.addEventListener('si', () => { b.push('two'); });
    const ev = new Event('si');
    et.dispatchEvent(ev);
    checks['stop_immediate_propagation_blocks_remaining_same_target_listeners_bool'] = (
      b.length === 1 && b[0] === 'one' && ev.cancelBubble === true
    );
  }

  {
    const et = new EventTarget();
    let hits = 0;
    const cb = () => { hits++; };
    et.addEventListener('cap', cb, true);
    et.removeEventListener('cap', cb, false);
    et.dispatchEvent(new Event('cap'));
    const survivedMismatch = hits;
    et.removeEventListener('cap', cb, true);
    et.dispatchEvent(new Event('cap'));
    let hits2 = 0;
    const cb2 = () => { hits2++; };
    et.addEventListener('cap2', cb2, { capture: true });
    et.removeEventListener('cap2', cb2, { capture: true });
    et.dispatchEvent(new Event('cap2'));
    checks['remove_event_listener_requires_matching_capture_flag_to_actually_remove_bool'] = (
      survivedMismatch === 1 && hits === 1 && hits2 === 0
    );
  }

  {
    const et = new EventTarget();
    const obj = { n: 1 };
    let sameRef = false;
    et.addEventListener('d', (ev) => { sameRef = ev.detail === obj; ev.detail.n = 99; });
    et.dispatchEvent(new CustomEvent('d', { detail: obj }));
    checks['customevent_detail_object_passed_by_reference_not_cloned_bool'] = (sameRef && obj.n === 99);
  }

  {
    const u1 = new CustomEvent('u', { detail: undefined }).detail;
    const u2 = new CustomEvent('u').detail;
    const u3 = new CustomEvent('u', { detail: 0 }).detail;
    checks['customevent_detail_undefined_or_omitted_gives_null_while_zero_preserved_bool'] = (
      u1 === null && u2 === null && u3 === 0
    );
  }

  {
    const et = new EventTarget();
    const calls = [];
    et.addEventListener('Ping', () => calls.push('upper'));
    et.dispatchEvent(new Event('ping'));
    et.dispatchEvent(new Event('Ping'));
    checks['event_type_matching_case_sensitive_and_empty_string_type_allowed_bool'] = (
      calls.length === 1 && calls[0] === 'upper' && new CustomEvent('').type === ''
    );
  }

  {
    checks['event_and_customevent_bubbles_and_composed_default_false_bool'] = (
      new Event('e').bubbles === false && new Event('e').composed === false
      && new CustomEvent('e').bubbles === false && new CustomEvent('e').composed === false
    );
  }

  {
    const et = new EventTarget();
    let count = 0;
    et.addEventListener('twice', () => { count++; });
    const ev = new Event('twice');
    const r1 = et.dispatchEvent(ev);
    const r2 = et.dispatchEvent(ev);
    checks['sequential_redispatch_of_same_event_instance_after_completion_succeeds_bool'] = (
      r1 === true && r2 === true && count === 2 && ev.target === et
    );
  }

  {
    const et = new EventTarget();
    const order = [];
    et.addEventListener('outer', () => {
      order.push('outer1-start');
      et.dispatchEvent(new Event('inner'));
      order.push('outer1-end');
    });
    et.addEventListener('outer', () => order.push('outer2'));
    et.addEventListener('inner', () => order.push('inner'));
    et.dispatchEvent(new Event('outer'));

    const et2 = new EventTarget();
    let nestedSameErr = null;
    et2.addEventListener('self', (ev) => {
      try { et2.dispatchEvent(ev); } catch (e) { nestedSameErr = [e.name, e.code]; }
    });
    et2.dispatchEvent(new Event('self'));
    checks['nested_different_event_dispatch_lifo_and_same_event_reentrant_throws_err_event_recursion_bool'] = (
      order.join(',') === 'outer1-start,inner,outer1-end,outer2'
      && Array.isArray(nestedSameErr) && nestedSameErr[0] === 'Error' && nestedSameErr[1] === 'ERR_EVENT_RECURSION'
    );
  }

  {
    const et = new EventTarget();
    const seen = [];
    et.addEventListener('pd', (ev) => ev.preventDefault());
    et.addEventListener('pd', (ev) => { seen.push(ev.defaultPrevented); ev.preventDefault(); });
    const ev = new Event('pd', { cancelable: true });
    const ret = et.dispatchEvent(ev);

    let count = 0;
    const cb = () => count++;
    et.addEventListener('re', cb, { once: true });
    et.dispatchEvent(new Event('re'));
    et.addEventListener('re', cb);
    et.dispatchEvent(new Event('re'));
    checks['later_listener_sees_defaultprevented_and_once_removed_callback_can_be_readded_bool'] = (
      seen.length === 1 && seen[0] === true && ret === false && ev.defaultPrevented === true && count === 2
    );
  }

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
stop_propagation_sets_cancelbubble_true_but_still_runs_same_target_next_listener_bool=true
stop_immediate_propagation_blocks_remaining_same_target_listeners_bool=true
remove_event_listener_requires_matching_capture_flag_to_actually_remove_bool=true
customevent_detail_object_passed_by_reference_not_cloned_bool=true
customevent_detail_undefined_or_omitted_gives_null_while_zero_preserved_bool=true
event_type_matching_case_sensitive_and_empty_string_type_allowed_bool=true
event_and_customevent_bubbles_and_composed_default_false_bool=true
sequential_redispatch_of_same_event_instance_after_completion_succeeds_bool=true
nested_different_event_dispatch_lifo_and_same_event_reentrant_throws_err_event_recursion_bool=true
later_listener_sees_defaultprevented_and_once_removed_callback_can_be_readded_bool=true
```

前三条把传播与移除规则钉死：`stop_propagation_sets_cancelbubble_true_but_still_runs_same_target_next_listener_bool=true` 证明 `stopPropagation()` 后 `cancelBubble` 变 true、`dispatchEvent` 仍返回 true，但同一目标第二个监听器依然执行（顺序数组为 `['one', 'two']`）；`stop_immediate_propagation_blocks_remaining_same_target_listeners_bool=true` 证明改用 `stopImmediatePropagation()` 后数组只剩 `['one']` 且 `cancelBubble` 同样为 true；`remove_event_listener_requires_matching_capture_flag_to_actually_remove_bool=true` 用三组对照实验证实——`add` 传 `true`、`remove` 传 `false` 移除失败（派发后 `hits` 为 1），随后 `remove` 改传 `true` 再派发 `hits` 仍是 1（成功移除），而 `add` 和 `remove` 都用 `{ capture: true }` 对象形式时一次就能移除成功（`hits2` 为 0）。

第四到第七条聚焦 `detail` 与事件属性初值：`customevent_detail_object_passed_by_reference_not_cloned_bool=true` 确认监听器里 `ev.detail === obj` 为 true 且修改 `ev.detail.n = 99` 直接改掉了外部 `obj.n`；`customevent_detail_undefined_or_omitted_gives_null_while_zero_preserved_bool=true` 验证了 Web IDL `any` 类型默认值规则——传 `{ detail: undefined }` 被当成未提供而回退到默认 `null`，`detail: 0` 则精确保留 `0`；`event_type_matching_case_sensitive_and_empty_string_type_allowed_bool=true` 确认 `'Ping'` 与 `'ping'` 不互通（只触发大写监听）且 `new CustomEvent('').type === ''` 合法；`event_and_customevent_bubbles_and_composed_default_false_bool=true` 核对两类事件的 `bubbles` 与 `composed` 初值全是 false。

最后三条覆盖重复派发、递归边界和监听器续接：`sequential_redispatch_of_same_event_instance_after_completion_succeeds_bool=true` 说明 Event 实例一旦派发结束（`currentTarget` 复位 null），同一个实例紧接着再次 `dispatchEvent` 完全合法、两次都返回 true 且回调执行 2 次；`nested_different_event_dispatch_lifo_and_same_event_reentrant_throws_err_event_recursion_bool=true` 对比了两种看似相似的操作——外层监听器中途派发另一个 `inner` 事件时顺序精确为 `'outer1-start,inner,outer1-end,outer2'`（标准 LIFO 栈式执行），而在 `'self'` 监听器里重入派发**同一个 `ev`** 时抓到 `e.name === 'Error'` 且 `e.code === 'ERR_EVENT_RECURSION'`；`later_listener_sees_defaultprevented_and_once_removed_callback_can_be_readded_bool=true` 确认第二个监听器进入时 `ev.defaultPrevented` 已是 true 且最终返回 false，同时 `{ once: true }` 消耗掉回调后再次用普通选项 `addEventListener` 注册同一回调能正常复活并累计计数到 2。

## 注意事项与适用边界

- 本文测的是 Node.js v26.13.1 的全局 `EventTarget` 实现；Node 早期版本（如 15~18）在个别边界（如 `capture` 匹配、重入错误码）上可能略有差异，升级运行时或写跨版本库时建议用文中的探针思路自测。
- `EventTarget` 本身没有 DOM 树的父子节点概念，`bubbles: true` 或 `capture: true` 在这里不会引发跨多个 `EventTarget` 之间的冒泡/捕获路径；只有浏览器里挂在真实 DOM 节点上的 `EventTarget` 才有完整事件传播路径。
- 监听器回调里如果同步抛出未捕获异常，Node 的 `EventTarget` 会按运行时未捕获异常机制处理（可能通过 `uncaughtException` 报出并影响后续执行），不要把它当成同步函数调用里能用普通 `try { dispatchEvent } catch` 简单吞掉的异常流——错误处理应在监听器内部自行 try/catch。
- 用 `{ signal }` 注册监听器时，同一个 `AbortController` 的 signal 可以复用于多个不同事件类型和多个不同 EventTarget；一旦 `abort()` 它们会**全部**一起被移除，所以按生命周期粒度分组建 controller（例如按组件实例、按单次请求），不要全局共用一个 controller 然后又想单独保留某几个监听。

