---
title: Node process 异常与拒绝事件实测：Monitor 旁路与退出顺序
slug: node-process-uncaught-monitor-rejectionhandled
summary: 接管监听阻止默认致命退出，Monitor 只旁路观察；迟到 catch 配对触发 rejectionHandled。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-09-09'
publishedAt: '2026-09-09'
tags:
- nodejs
- process
- uncaught-exception
- unhandled-rejection
- events
---

在 Node.js 里，`process` 上的 `uncaughtException`、`uncaughtExceptionMonitor`、`unhandledRejection` 与 `rejectionHandled` 并不是「注册了就只是打条日志」的同类型钩子：前两类和拒绝监听在进程生死上的权限完全不同，只有搞清楚谁在纯旁路观察、谁接管了异常、事件按什么顺序配对，才能写出既不误杀进程也不把坏状态进程强行续命的监控代码。

所有致命场景都应该放进独立子进程里测试。本机全部用 `spawnSync` 启动带 `--no-warnings` 和 8 秒超时的子 `node -e` 执行具体的 `throw` 或 `Promise.reject`，父脚本只读取子进程的 `status`、`stdout` 和 `stderr` 做内存断言，从不把子进程 stderr 转发到父进程 stderr，主脚本自身绝不抛出未捕获异常。这样既能精确观察真实退出码和默认栈输出，又能保证主脚本本身退出码为 0、stderr 严格为空且一秒内跑完。`uncaughtException` 监听器与 `unhandledRejection` 监听器都属于「接管型」：默认无监听器的同步 `throw` 和 Node v26 默认策略下的未处理拒绝都会让子进程以退出码 1 终止并往 stderr 打错误栈；一旦注册对应接管监听器，默认崩溃被阻止，子进程退出码变成 0 且 stderr 完全为空，监听器里设置 `process.exitCode` 为 2 则按 2 退出。

`uncaughtExceptionMonitor` 则是「纯旁路观察」的典型代表。只注册它而不注册 `uncaughtException` 时，监视回调确实先执行，拿到错误对象和 `origin` 参数，但回调返回后 Node 照常按原逻辑致命退出：子进程退出码仍为 1，stderr 非空且带原始错误栈与消息。即使同时注册普通 `uncaughtException` 监听器且把 Monitor 写在后面注册，实测触发顺序仍是 Monitor 在前、普通处理在后；多个 Monitor 之间、多个普通监听器之间则各自按注册顺序执行。最有意思的一个细节是 `origin` 参数本身携带了来源分类：普通同步 `throw` 触发 Monitor 时 `origin` 是 `'uncaughtException'`，而未处理 Promise 拒绝在默认致命路径触发同一个 Monitor 时，实测 `origin` 是 `'unhandledRejection'`——监控代码想区分同步崩溃与拒绝崩溃，可以直接读第二个参数。

Promise 拒绝一侧还有两条容易忽视的实测规律。其一是 `'rejectionHandled'` 的配对时机与参数：只有拒绝先被判定为未处理、稍后才补上 `.catch` 时才会先收到 `'unhandledRejection'` 再收到 `'rejectionHandled'`，同一个 Promise 对象贯穿两次回调（可用对象身份相等或 WeakSet 标记核对）；如果同步代码里立刻挂上 `.catch`，两个事件一个都不会发。更细的时间顺序是：`'rejectionHandled'` 不是在调 `.catch` 的同步语句里立刻发出，而是在你传入的 `.catch` 回调本身执行完之后才触发，且回调只收到 1 个参数（那个 Promise），不像 `'unhandledRejection'` 收 `(reason, promise)` 两个参数。其二是退出阶段事件：`beforeExit` 只在事件循环自然排空时触发，允许在里面再挂异步工作并因此触发多次；显式 `process.exit()` 或未捕获致命退出都不会经过 `beforeExit`，但 `exit` 会执行。`exit` 最后按注册顺序同步执行，里面新挂的 `setTimeout` 回调不会再运行，所以 `exit` 里只能做同步收尾。

## 操作与核心参数

下面代码把五组典型场景放进带 `--no-warnings` 和 8 秒超时的子 Node 进程执行：普通 `uncaughtException` 接管存活、Monitor 观察后仍退出 1、`unhandledRejection` 接管收同一 Promise、迟到 catch 的配对事件，以及 `beforeExit` 守卫重排一次的精确序列；断言全过后只打印五行固定摘要。

```javascript
import { spawnSync } from 'node:child_process';

function child(code) {
  const r = spawnSync(process.execPath, ['--no-warnings', '-e', code], {
    encoding: 'utf8', timeout: 8000,
  });
  if (r.error || r.status === null) throw new Error('child spawn failed');
  return r;
}

const uc = child("process.on('uncaughtException', (err, origin) => process.stdout.write('UC:' + origin + ':' + err.message)); throw new Error('BOOM_A');");
const mon = child("process.on('uncaughtExceptionMonitor', (err, origin) => process.stdout.write('MON:' + origin + ':' + err.message)); throw new Error('BOOM_B');");
const ur = child("const t = Promise.reject(new Error('BOOM_D')); process.on('unhandledRejection', (r, p) => process.stdout.write('UR:' + r.message + ':' + (p === t))); setTimeout(() => {}, 30);");
const pair = child("const seq = []; process.on('unhandledRejection', (r, p) => { p.__tag = 'seen'; seq.push('UR'); }); process.on('rejectionHandled', (p) => seq.push('RH:' + p.__tag)); const q = Promise.reject(new Error('BOOM_E')); setTimeout(() => q.catch(() => {}), 20); setTimeout(() => process.stdout.write(seq.join(',')), 80);");
const be = child("let n = 0; const seq = []; process.on('beforeExit', (c) => { n += 1; seq.push('beforeExit#' + n + ':code=' + c); if (n === 1) setTimeout(() => seq.push('timerWork'), 10); }); process.on('exit', (c) => { seq.push('exit:code=' + c); process.stdout.write(seq.join(' | ')); });");

const ok =
  uc.status === 0 && uc.stdout === 'UC:uncaughtException:BOOM_A' && uc.stderr === '' &&
  mon.status === 1 && mon.stdout === 'MON:uncaughtException:BOOM_B' && mon.stderr.includes('BOOM_B') &&
  ur.status === 0 && ur.stdout === 'UR:BOOM_D:true' && ur.stderr === '' &&
  pair.status === 0 && pair.stdout === 'UR,RH:seen' && pair.stderr === '' &&
  be.status === 0 && be.stdout === 'beforeExit#1:code=0 | timerWork | beforeExit#2:code=0 | exit:code=0' && be.stderr === '';

if (!ok) process.exit(1);

console.log(`uc_listener_survives: status=${uc.status} stderr_empty=${uc.stderr === ''}`);
console.log(`monitor_only_still_crashes: status=${mon.status} stack_on_stderr=${mon.stderr.includes('BOOM_B')}`);
console.log(`unhandled_rejection_handled: status=${ur.status} same_promise=true`);
console.log(`late_catch_pair_order: ${pair.stdout}`);
console.log(`before_exit_requeue_once: ${be.stdout}`);
```

| Node v26.13.1 实测退出与顺序 | 触发条件与回调参数 | Node v26.13.1 实测退出与顺序 |
|---|---|---|
| `uncaughtException` 事件监听 | 未捕获异常被抛出时调用，参数为 `(err, origin)`，同步 throw 的 origin 为固定字符串 | 监听器接管后默认崩溃被阻止，子进程退出码为 0、stderr 严格为空；可用 `process.exitCode` 改退出码 |
| `uncaughtExceptionMonitor` 事件监听 | 未捕获异常进入处理流程时先调用的纯旁路观察钩子，同样收 `(err, origin)` | 只注册它时回调先跑，但进程仍按默认逻辑退出码 1 死亡且 stderr 带完整错误栈与原始消息 |
| `origin` 第二参数的来源取值分类与含义 | 标识本次异常来源类型，本机实测同步 throw 与默认未处理拒绝给出不同字符串 | 同步 throw 时为 `'uncaughtException'`；默认致命未处理拒绝触发 Monitor 时为 `'unhandledRejection'` |
| `unhandledRejection` 事件监听 | Promise 被拒绝且在检测点仍无处理时触发，参数为 `(reason, p)` 两个值 | 接管后默认致命终止被取消，子进程退出码 0、stderr 空；`p` 与最初被拒绝的 Promise 引用完全相等 |
| `rejectionHandled` 事件监听 | 先前触发过未处理拒绝的 Promise 后来补上 `.catch` 等处理时触发 | 回调只收 1 个 Promise 参数且与之前同一个对象；时机在业务 catch 回调执行完之后，立即挂 catch 则不触发 |
| `process.on` 与 `removeListener` | 按注册顺序保存监听器并可移除指定函数引用，`listenerCount` 查当前数量 | 多个 Monitor 之间、多个普通监听器之间均按注册顺序调用；移除某函数后只剩其余监听器执行 |
| `process.exitCode` 属性赋值 | 设置进程自然退出或接管后退出时使用的退出码数值 | 自然排空时 `beforeExit` 与 `exit` 回调收到的 code 实参都等于所设值，最终进程退出码与之相同 |
| `beforeExit` 与 `exit` 事件 | 自然排空触发前者且可重挂异步工作；`exit` 在退出前最后同步执行 | `beforeExit` 受守卫重排一次会触发 2 次；显式 `exit()` 与致命 throw 跳过 `beforeExit` 但仍跑 `exit` |

## 给生产服务接崩溃监控与临时未处理拒绝降噪


设想你在给一个长期运行的 Node.js 后端服务接入运行时健康监控，团队提了两个需求：第一，进程里一旦出现未捕获异常或走到致命退出的未处理 Promise 拒绝，监控模块要尽可能把异常消息、来源类型和进程临终事件记录下来发给告警系统；第二，业务代码里经常有一类「Promise 先 reject 了、但下游在下一个定时任务或异步流程里才补上 `.catch`」的写法，值班同事不想把这种随后已经被业务处理掉的「临时未挂载」当成永久未处理泄漏来半夜报警。最初有同事建议直接监听 `uncaughtException` 并把异常吞掉让进程继续跑，同时在 `unhandledRejection` 监听器里立刻发送高优告警——这套方案上线后往往制造两类新事故：进程虽然没死，但 `throw` 语句后面的初始化步骤被整段跳过，后续定时器在半成品状态上继续跑；或者告警刚发出去，业务迟到的 `.catch` 生效了，留下一堆误报工单。

按本篇实测行为调整架构会清晰得多。对未捕获异常部分，把「上报崩溃现场」交给 `'uncaughtExceptionMonitor'`：本机实测它先执行、能拿到 `err` 和 `origin` 两个参数（同步 throw 时 `origin` 为 `'uncaughtException'`，默认未处理拒绝致命时 `origin` 为 `'unhandledRejection'`），随后进程仍然按退出码 1 正常死亡并把原始错误栈打到 stderr，监控模块不需要自己重新 `throw` 也不用调 `process.exit` 去「假装崩溃」。注意 Monitor 回调本身务必保持短小、同步、内部用 `try/catch` 自保且不抛错，绝对不要在回调里再抛异常——本机实测在 `uncaughtException` 处理器里抛出异常会让进程以退出码 7 终止（内部异常处理器运行时失败），监控代码本身绝不能成为二次崩溃源。对确实需要接管并做优雅收尾的 `uncaughtException` 监听器，要清醒认识到接管后进程不会死、`throw` 后面的同步代码也不会恢复执行（本机实测 `throw` 后的标记未出现，但先前挂好的定时器在监听器之后照样触发了），所以接管场景应记录状态并尽快通过受控流程退出或重启实例，而不是若无其事地继续跑所有业务。

对 Promise 拒绝降噪部分，利用 `'unhandledRejection'` 与 `'rejectionHandled'` 的对象身份配对来维护「待确认拒绝表」。在 `'unhandledRejection'` 回调里不要立刻对外发高优告警，而是把 Promise 对象作为键放进一个 `WeakMap`（测试脚本里用自定义属性 `p.__tag` 只是为了直接验证同一个对象身份，生产代码更推荐 `WeakMap` 或 `WeakSet` 避免污染 Promise 实例本身），记录触发时间与错误摘要并安排一个短延迟确认窗口；当 `'rejectionHandled'` 触发时，回调收到的那 1 个参数就是原先那个 Promise，从表里查到对应记录并把它标记为「已自行补上处理」、撤销待告警任务。注意本机实测 `'rejectionHandled'` 在业务 `.catch` 回调跑完之后才执行，因此如果 `.catch` 里会恢复业务状态，`rejectionHandled` 到达时业务侧清理动作已经落地。同时务必记住 `'unhandledRejection'` 监听器本身也是接管型的：子进程实测注册后默认退出码 1 会变成 0、stderr 不再打未处理栈，如果你的目标只是观察而不改变默认致命行为，就不能毫无评估地常驻这个监听器；先确认服务期望的未处理拒绝策略与启动参数，再决定把报警、优雅关闭还是进程退出放在哪一层。


下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { spawnSync } from 'node:child_process';

function runChild(code, extraArgs = []) {
  return spawnSync(process.execPath, ['--no-warnings', ...extraArgs, '-e', code], {
    encoding: 'utf8', timeout: 8000, windowsHide: true,
  });
}

function baseOk(r) {
  return !!r && !r.error && r.status !== null && typeof r.stdout === 'string' && typeof r.stderr === 'string';
}

function runCheck(fn) {
  try {
    return fn() === true;
  } catch {
    return false;
  }
}

function checkUncaughtListenerSurvives() {
  const code = "process.on('uncaughtException', (err, origin) => { process.stdout.write('UC cb errMsg=' + err.message + ' origin=' + origin); }); throw new Error('BOOM_MARK_A');";
  const r = runChild(code);
  return baseOk(r) && r.status === 0 && r.stdout === 'UC cb errMsg=BOOM_MARK_A origin=uncaughtException' && r.stderr === '';
}

function checkUncaughtListenerExitCodeOverride() {
  const code = "process.on('uncaughtException', (err) => { process.stdout.write('UC_SET_EXIT2:' + err.message); process.exitCode = 2; }); throw new Error('BOOM_EXIT2');";
  const r = runChild(code);
  return baseOk(r) && r.status === 2 && r.stdout === 'UC_SET_EXIT2:BOOM_EXIT2' && r.stderr === '';
}

function checkMonitorOnlyStillCrashes() {
  const code = "process.on('uncaughtExceptionMonitor', (err, origin) => { process.stdout.write('MON cb origin=' + origin + ' msg=' + err.message); }); throw new Error('BOOM_MARK_B');";
  const r = runChild(code);
  return baseOk(r) && r.status === 1 && r.stdout === 'MON cb origin=uncaughtException msg=BOOM_MARK_B' && r.stderr.length > 0 && r.stderr.includes('BOOM_MARK_B') && r.stderr.includes('Error');
}

function checkMonitorBeforeHandlerAndMonitorOrder() {
  const c1 = "process.on('uncaughtException', (err, origin) => { process.stdout.write('UC:' + origin + ';'); }); process.on('uncaughtExceptionMonitor', (err, origin) => { process.stdout.write('MON:' + origin + ';'); }); throw new Error('BOOM');";
  const c2 = "process.on('uncaughtExceptionMonitor', () => { process.stdout.write('MON1;'); }); process.on('uncaughtExceptionMonitor', () => { process.stdout.write('MON2;'); }); throw new Error('BOOM_MULTI');";
  const r1 = runChild(c1);
  const r2 = runChild(c2);
  const ok1 = baseOk(r1) && r1.status === 0 && r1.stdout === 'MON:uncaughtException;UC:uncaughtException;' && r1.stderr === '';
  const ok2 = baseOk(r2) && r2.status === 1 && r2.stdout === 'MON1;MON2;' && r2.stderr.length > 0 && r2.stderr.includes('BOOM_MULTI');
  return ok1 && ok2;
}

function checkDefaultUnhandledRejectionFatal() {
  const code = "Promise.reject(new Error('BOOM_MARK_C')); setTimeout(() => {}, 50);";
  const r = runChild(code);
  return baseOk(r) && r.status === 1 && r.stdout === '' && r.stderr.length > 0 && r.stderr.includes('BOOM_MARK_C') && r.stderr.includes('Error');
}

function checkUnhandledRejectionListenerArgs() {
  const code = "const target = Promise.reject(new Error('BOOM_D')); process.on('unhandledRejection', (reason, p) => { process.stdout.write('UR:' + reason.message + ':' + (typeof p.then === 'function') + ':' + (p === target)); }); setTimeout(() => {}, 40);";
  const r = runChild(code);
  return baseOk(r) && r.status === 0 && r.stdout === 'UR:BOOM_D:true:true' && r.stderr === '';
}

function checkRejectionHandledLateCatchPair() {
  const code = "const seq = []; let saved; process.on('unhandledRejection', (r, p) => { saved = p; p.__tag = 'seen'; seq.push('UR'); }); process.on('rejectionHandled', (p) => { seq.push('RH:' + p.__tag + ':' + (p === saved) + ':' + (p === q)); }); const q = Promise.reject(new Error('BOOM_E')); setTimeout(() => { q.catch(() => {}); }, 20); setTimeout(() => { process.stdout.write(seq.join(',')); }, 80);";
  const r = runChild(code);
  return baseOk(r) && r.status === 0 && r.stdout === 'UR,RH:seen:true:true' && r.stderr === '';
}

function checkImmediateCatchNoRejectionEvents() {
  const code = "const seq = []; process.on('unhandledRejection', () => seq.push('UR')); process.on('rejectionHandled', () => seq.push('RH')); const q = Promise.reject(new Error('IMM')); q.catch(() => seq.push('C')); setTimeout(() => { process.stdout.write(seq.join(',') + ':n=' + seq.length); }, 50);";
  const r = runChild(code);
  return baseOk(r) && r.status === 0 && r.stdout === 'C:n=1' && r.stderr === '';
}

function checkBeforeExitSingleRequeueAndExitOrder() {
  const code = "let n = 0; const seq = []; process.on('beforeExit', (code) => { n += 1; seq.push('beforeExit#' + n + ':code=' + code); if (n === 1) { setTimeout(() => { seq.push('timerWork'); }, 10); } }); process.on('exit', (code) => { seq.push('exit:code=' + code); process.stdout.write(seq.join(' | ')); });";
  const r = runChild(code);
  return baseOk(r) && r.status === 0 && r.stdout === 'beforeExit#1:code=0 | timerWork | beforeExit#2:code=0 | exit:code=0' && r.stderr === '';
}

function checkExitCode3BeforeExitAndExitCodes() {
  const code = "const seq = []; process.exitCode = 3; process.on('beforeExit', (c) => { seq.push('BE:' + c); }); process.on('exit', (c) => { seq.push('EX:' + c); process.stdout.write(seq.join('|')); });";
  const r = runChild(code);
  return baseOk(r) && r.status === 3 && r.stdout === 'BE:3|EX:3' && r.stderr === '';
}

const checks = [
  ['uncaught_exception_handler_keeps_process_alive', checkUncaughtListenerSurvives],
  ['uncaught_exception_listener_exitcode_override', checkUncaughtListenerExitCodeOverride],
  ['uncaught_exception_monitor_observes_but_process_dies', checkMonitorOnlyStillCrashes],
  ['monitor_precedes_uncaught_handler_and_order_kept', checkMonitorBeforeHandlerAndMonitorOrder],
  ['default_unhandled_rejection_fatal_status1_stderr', checkDefaultUnhandledRejectionFatal],
  ['unhandled_rejection_listener_gets_reason_and_promise', checkUnhandledRejectionListenerArgs],
  ['rejection_handled_late_catch_pairs_same_promise', checkRejectionHandledLateCatchPair],
  ['immediate_catch_same_turn_no_unhandled_events', checkImmediateCatchNoRejectionEvents],
  ['before_exit_requeue_once_sequence_with_exit_last', checkBeforeExitSingleRequeueAndExitOrder],
  ['exitcode_3_passed_to_before_exit_and_exit', checkExitCode3BeforeExitAndExitCodes],
];
const results = checks.map(([name, fn]) => [name, runCheck(fn)]);
if (results.length !== 10 || !results.every(([, v]) => v === true)) {
  for (const [name, v] of results) process.stdout.write(name + '=' + String(v) + '\n');
  process.exit(1);
}
for (const [name] of results) process.stdout.write(name + '=true\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
uncaught_exception_handler_keeps_process_alive=true
uncaught_exception_listener_exitcode_override=true
uncaught_exception_monitor_observes_but_process_dies=true
monitor_precedes_uncaught_handler_and_order_kept=true
default_unhandled_rejection_fatal_status1_stderr=true
unhandled_rejection_listener_gets_reason_and_promise=true
rejection_handled_late_catch_pairs_same_promise=true
immediate_catch_same_turn_no_unhandled_events=true
before_exit_requeue_once_sequence_with_exit_last=true
exitcode_3_passed_to_before_exit_and_exit=true
```

![Node process 异常与拒绝事件实测：Monitor 旁路与退出顺序 终端实测输出截图](/images/node-process-uncaught-monitor-rejectionhandled-output.png)


前三行建立同步异常接管与旁路观察的根本对照。`uncaught_exception_handler_keeps_process_alive=true` 的子进程注册 `uncaughtException` 后抛出消息为固定标记的错误，回调写出消息与 `origin`，实测子进程 `status` 为 0、`stdout` 精确等于固定回调文本、`stderr` 严格等于空字符串——默认致命退出和栈打印都被监听器接管了，且第二参数 `origin` 值精确为 `'uncaughtException'`。`uncaught_exception_listener_exitcode_override=true` 演示接管后如何主动决定退出状态：监听器里设置 `process.exitCode = 2` 后子进程最终 `status` 为 2、`stdout` 为固定标记且 `stderr` 依然为空。第三行 `uncaught_exception_monitor_observes_but_process_dies=true` 只注册 `uncaughtExceptionMonitor`：监视回调照样执行并输出包含 `'uncaughtException'` 来源的标记，但子进程随后以 `status` 为 1 退出，`stderr` 长度大于 0 且同时包含原始错误标记与 `'Error'` 字样。前两行与第三行放在一起就是一句话：普通监听器改变进程命运，Monitor 只让你看一眼临终现场再看着它按原样死去。

第四行核对混合注册与多监听器的触发顺序。`monitor_precedes_uncaught_handler_and_order_kept=true` 跑两个子进程：第一个故意先注册普通 `uncaughtException`、后注册 `uncaughtExceptionMonitor`，抛错后子进程标准输出却是 Monitor 标记在前、普通监听器标记在后（顺序为 Monitor 先、UC 后），子进程退出码 0 且 stderr 为空；第二个注册两个 Monitor 而不注册普通处理器，输出精确是两个 Monitor 按注册先后拼接的固定串，随后进程以退出码 1 死亡且 stderr 包含错误标记。也就是说 Node 在决定要不要把异常交给接管监听器之前，先把所有 `uncaughtExceptionMonitor` 跑完；同类型监听器内部保持注册顺序。第五、第六行转向未处理 Promise 拒绝的默认命运与接管：`default_unhandled_rejection_fatal_status1_stderr=true` 在不注册任何处理器的子进程里制造拒绝并留一个短定时器给检测机会，实测 `status` 为 1、`stdout` 为空字符串、`stderr` 非空且含错误标记与 `'Error'`——Node v26 默认策略下未处理拒绝就是致命事件，不要停留在「只警告一声」的旧印象。`unhandled_rejection_listener_gets_reason_and_promise=true` 注册 `unhandledRejection` 后回调收到两个参数：第一个是原因 Error（`reason.message` 为预期文本），第二个 `p` 满足 `typeof p.then === 'function'` 且与最初 `Promise.reject` 返回的变量 `===` 引用相等；子进程以 0 退出、`stderr` 为空、标准输出精确为固定拼接结果，说明拒绝原因与 Promise 本体一起交给监听器接管处理。

第七、第八行对比迟到 `.catch` 与立即 `.catch` 的事件差异。`rejection_handled_late_catch_pairs_same_promise=true` 先注册两个事件监听器，在 `'unhandledRejection'` 回调里给 Promise 对象写上测试标记 `__tag` 为固定字符串，再对同一个 Promise 延迟 20 毫秒挂上 `.catch`：结果子进程退出码 0、stderr 为空，`stdout` 精确为 `UR,RH:seen:true:true`——先触发未处理拒绝、后触发已处理事件，RH 里读到的标记正是先前写在同一个对象上的值，且 RH 的参数与未处理拒绝回调保存的对象以及原始 `q` 三者引用完全相等。对照项 `immediate_catch_same_turn_no_unhandled_events=true` 则相反：Promise 创建后同步立刻调用 `.catch` 处理，两个 process 监听器仍然事先挂着，结果子进程以 0 退出、stderr 为空、输出里只有 `.catch` 回调标记和数量 1，完全没有触发未处理拒绝或已处理事件。原因很直观：Node 检测未处理拒绝是在当前同步执行与微任务阶段让出之后，同一轮里就挂好 `.catch` 根本不会进入未处理名单。

最后两行验证 `beforeExit` 与 `exit` 在自然排空时的重入与退出码传递。`before_exit_requeue_once_sequence_with_exit_last=true` 在子进程里注册两个事件并用计数器 `n` 守卫只在第一次 `beforeExit` 里 `setTimeout` 重排一次工作：最终 `stdout` 精确等于 `beforeExit#1:code=0 | timerWork | beforeExit#2:code=0 | exit:code=0` 字符串，`beforeExit` 触发两次（间隔中间夹着实测定时器工作），`exit` 只触发一次排在最后，子进程退出码 0、stderr 为空。`exitcode_3_passed_to_before_exit_and_exit=true` 设置 `process.exitCode = 3` 后不调用 `process.exit` 而是让事件循环自然排空：子进程退出码精确为 3，`beforeExit` 和 `exit` 收到的回调参数 `code` 都是 3，拼接输出精确为固定文本且 stderr 为空——回调里的 `code` 实参就是最终退出码，并不恒为 0。


## 常见报错与排查对照

Node 进程事件排障最容易踩的坑是把接管型监听当纯日志钩子用、混淆两个拒绝事件的参数数量，或在退出钩子里挂不会执行的异步任务。下表按子进程实测退出码与输出特征整理常见现象与处理办法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 只挂 Monitor 测试后期望进程不死 | 把 uncaughtExceptionMonitor 当成接管钩子，实际它只是崩溃前旁路通知 | 要记录崩溃但让进程按原逻辑死就用 Monitor；接管存活必须显式评估普通监听器风险 |
| 接管 uncaughtException 后业务状态异常 | 以为监听器像 try/catch 一样回到 throw 下一行继续执行，实际当前同步栈被中止 | 接管后只做收尾或重启准备，不要让事件循环在不确定的中间状态上继续跑业务 |
| 读取异常 message 得到 undefined | 业务或第三方代码 throw 了字符串等非 Error 值，err 没有 message 属性 | 先用 instanceof Error 判断或用 String 转换取值，origin 参数仍可正常区分来源 |
| 在异常监听器里抛新错导致退出码变 7 | 异常处理函数自身再次抛出未捕获异常，触发内部处理器运行时失败 | 监控与处理回调内部加 try/catch 保底，写文件或上报逻辑失败时只做降级记录 |
| 未处理拒绝监听挂上后进程不再退出 | unhandledRejection 与 uncaughtException 一样属于接管型监听器，改变了默认退出码 1 的命运 | 只想观察就谨慎评估是否注册；必须注册时明确由监听器负责记录并决定是否恢复退出 |
| 在 rejectionHandled 里按两个参数解构 | 把 rejectionHandled 签名当成 unhandledRejection 的 (reason, promise) 形式 | rejectionHandled 回调只传 1 个 Promise 对象；拒绝原因在之前的 unhandledRejection 阶段按对象关联 |
| 在 exit 回调里挂定时器收尾 | 事件循环在 exit 阶段已停止调度新异步工作，setTimeout 回调不会再执行 | exit 中只做同步日志与同步写入；需要异步收尾就放在 beforeExit 自然排空阶段并防重入 |
| cleanup 全写在 beforeExit 导致漏跑 | 显式 process.exit 或未捕获致命异常退出都不会触发 beforeExit | 区分只适用于自然排空的任务与必须同步执行的 exit 收尾，不要把两者混为一谈 |

## 来源标记、微任务时序与退出分支边界进阶

进阶脚本继续在隔离子进程里验证十组更细粒度行为：`origin` 对同步 throw 与默认拒绝的区分、多监听器顺序与 `removeListener`、非 Error 的 throw 值与拒绝原因、`throw` 中止同步栈但定时器继续、处理器内抛错退出码 7、迟到 catch 的完整微任务顺序与 `catch` 返回新 Promise、`beforeExit` 在显式退出与致命异常下的跳过、`exit` 监听器同步顺序与定时器抑制、只对迟到处理 Promise 触发配对，以及多个未处理拒绝的按序派发。

```javascript
import { spawnSync } from 'node:child_process';

function runChild(code, extraArgs = []) {
  return spawnSync(process.execPath, ['--no-warnings', ...extraArgs, '-e', code], {
    encoding: 'utf8', timeout: 8000, windowsHide: true,
  });
}

function baseOk(r) {
  return !!r && !r.error && r.status !== null && typeof r.stdout === 'string' && typeof r.stderr === 'string';
}

function runCheck(fn) {
  try {
    return fn() === true;
  } catch {
    return false;
  }
}

function checkMonitorOriginThrowVsDefaultRejection() {
  const c1 = "process.on('uncaughtExceptionMonitor', (err, origin) => { process.stdout.write('MON:' + origin + ':' + (err && err.message)); }); throw new Error('BOOM_M1');";
  const c2 = "process.on('uncaughtExceptionMonitor', (err, origin) => { process.stdout.write('MON:' + origin + ':' + (err && err.message)); }); Promise.reject(new Error('BOOM_M2')); setTimeout(() => {}, 50);";
  const r1 = runChild(c1);
  const r2 = runChild(c2);
  const ok1 = baseOk(r1) && r1.status === 1 && r1.stdout === 'MON:uncaughtException:BOOM_M1' && r1.stderr.includes('BOOM_M1') && r1.stderr.length > 0;
  const ok2 = baseOk(r2) && r2.status === 1 && r2.stdout === 'MON:unhandledRejection:BOOM_M2' && r2.stderr.includes('BOOM_M2') && r2.stderr.length > 0;
  return ok1 && ok2;
}

function checkMultipleUncaughtListenersOrderAndRemoval() {
  const c1 = "const s = []; process.on('uncaughtException', () => s.push('UC1')); process.on('uncaughtException', () => { s.push('UC2'); process.stdout.write(s.join(';') + ';'); }); throw new Error('BOOM');";
  const c2 = "let cnt = -1; const fn1 = () => process.stdout.write('UC1;'); const fn2 = () => { process.stdout.write('UC2;cnt=' + cnt + ';'); }; process.on('uncaughtException', fn1); process.on('uncaughtException', fn2); process.removeListener('uncaughtException', fn1); cnt = process.listenerCount('uncaughtException'); throw new Error('BOOM');";
  const r1 = runChild(c1);
  const r2 = runChild(c2);
  const ok1 = baseOk(r1) && r1.status === 0 && r1.stdout === 'UC1;UC2;' && r1.stderr === '';
  const ok2 = baseOk(r2) && r2.status === 0 && r2.stdout === 'UC2;cnt=1;' && r2.stderr === '';
  return ok1 && ok2;
}

function checkNonErrorThrowAndRejectionValues() {
  const c1 = "process.on('uncaughtException', (err, origin) => { process.stdout.write('type=' + typeof err + ' msg=' + (err && err.message) + ' str=' + String(err) + ' origin=' + origin); }); throw 'plainstr';";
  const c2 = "process.on('unhandledRejection', (r, p) => { process.stdout.write('UR_TYPE:' + typeof r + ':' + String(r) + ';'); }); Promise.reject('str_reason'); setTimeout(() => {}, 30);";
  const r1 = runChild(c1);
  const r2 = runChild(c2);
  const ok1 = baseOk(r1) && r1.status === 0 && r1.stdout === 'type=string msg=undefined str=plainstr origin=uncaughtException' && r1.stderr === '';
  const ok2 = baseOk(r2) && r2.status === 0 && r2.stdout === 'UR_TYPE:string:str_reason;' && r2.stderr === '';
  return ok1 && ok2;
}

function checkThrowAbortsSyncStackEventLoopContinues() {
  const code = "setTimeout(() => { process.stdout.write('TIMER_LATER;'); }, 20); process.stdout.write('BEFORE;'); process.on('uncaughtException', () => { process.stdout.write('UC;'); }); throw new Error('BOOM'); process.stdout.write('AFTER_THROW;');";
  const r = runChild(code);
  return baseOk(r) && r.status === 0 && r.stdout === 'BEFORE;UC;TIMER_LATER;' && r.stderr === '';
}

function checkThrowInsideUncaughtHandlerExitCode7() {
  const code = "process.on('uncaughtException', () => { process.stdout.write('H1;'); throw new Error('BOOM_IN_HANDLER'); }); throw new Error('BOOM_ORIG');";
  const r = runChild(code);
  return baseOk(r) && r.status === 7 && r.stdout === 'H1;' && r.stderr.length > 0 && r.stderr.includes('BOOM_IN_HANDLER');
}

function checkRejectionHandledOrderAfterCatchCallbackAndArgc() {
  const code = "const seq = []; let target; process.on('unhandledRejection', (r, p) => { target = p; p.__tag = 'T'; seq.push('UR'); }); process.on('rejectionHandled', (...args) => { const p = args[0]; seq.push('RH:' + p.__tag + ':' + (p === target) + ':argc=' + args.length); }); const q = Promise.reject(new Error('BOOM_R')); setTimeout(() => { const chained = q.catch(() => { seq.push('CATCH_FN'); }); seq.push('AFTER_ATTACH:chainDiff=' + (chained !== q)); }, 30); setTimeout(() => { process.stdout.write(seq.join('>')); }, 100);";
  const r = runChild(code);
  return baseOk(r) && r.status === 0 && r.stdout === 'UR>AFTER_ATTACH:chainDiff=true>CATCH_FN>RH:T:true:argc=1' && r.stderr === '';
}

function checkBeforeExitSkippedExplicitExitAndFatalExitStillRuns() {
  const c1 = "process.on('beforeExit', () => { process.stdout.write('BE;'); }); process.on('exit', (c) => { process.stdout.write('EX:' + c + ';'); }); process.exit(0);";
  const c2 = "process.on('beforeExit', () => { process.stdout.write('BE;'); }); process.on('exit', (c) => { process.stdout.write('EX:' + c + ';'); }); throw new Error('BOOM_EXIT');";
  const r1 = runChild(c1);
  const r2 = runChild(c2);
  const ok1 = baseOk(r1) && r1.status === 0 && r1.stdout === 'EX:0;' && r1.stderr === '';
  const ok2 = baseOk(r2) && r2.status === 1 && r2.stdout === 'EX:1;' && r2.stderr.length > 0 && r2.stderr.includes('BOOM_EXIT');
  return ok1 && ok2;
}

function checkExitListenersOrderAndTimersSuppressed() {
  const code = "process.on('exit', (c) => { setTimeout(() => process.stdout.write('BAD;'), 1); process.stdout.write('EX1:' + c + ';'); }); process.on('exit', (c) => { process.stdout.write('EX2:' + c + ';'); });";
  const r = runChild(code);
  return baseOk(r) && r.status === 0 && r.stdout === 'EX1:0;EX2:0;' && r.stderr === '';
}

function checkOnlyLateHandledPromiseProducesRejectionHandled() {
  const code = "const seq = []; let p2Events = 0; let q1 = null; let q2 = null; process.on('unhandledRejection', (r, p) => { if (p === q1) seq.push('UR1'); else if (p === q2) { seq.push('UR2'); p2Events += 1; } }); process.on('rejectionHandled', (p) => { if (p === q1) seq.push('RH1'); else if (p === q2) { seq.push('RH2'); p2Events += 1; } }); q1 = Promise.reject(new Error('LATE')); q2 = Promise.reject(new Error('NOW')); q2.catch(() => {}); setTimeout(() => { q1.catch(() => {}); }, 20); setTimeout(() => { process.stdout.write(seq.join(',') + '|p2Events=' + p2Events + '|distinct=' + (q1 !== q2)); }, 80);";
  const r = runChild(code);
  return baseOk(r) && r.status === 0 && r.stdout === 'UR1,RH1|p2Events=0|distinct=true' && r.stderr === '';
}

function checkTwoUnhandledRejectionsDeliveredInOrder() {
  const code = "const out = []; process.on('unhandledRejection', (r, p) => { out.push(r.message); }); const a = Promise.reject(new Error('R_ONE')); const b = Promise.reject(new Error('R_TWO')); setTimeout(() => { process.stdout.write(out.join(',') + ':cnt=' + process.listenerCount('unhandledRejection')); }, 50);";
  const r = runChild(code);
  return baseOk(r) && r.status === 0 && r.stdout === 'R_ONE,R_TWO:cnt=1' && r.stderr === '';
}

const checks = [
  ['monitor_origin_distinguishes_throw_and_default_rejection', checkMonitorOriginThrowVsDefaultRejection],
  ['multiple_uncaught_listeners_order_and_removal', checkMultipleUncaughtListenersOrderAndRemoval],
  ['non_error_throw_and_rejection_reason_values_preserved', checkNonErrorThrowAndRejectionValues],
  ['throw_aborts_sync_stack_but_timers_still_run_after_uc', checkThrowAbortsSyncStackEventLoopContinues],
  ['throw_inside_uncaught_handler_causes_exit_code_7', checkThrowInsideUncaughtHandlerExitCode7],
  ['rejection_handled_after_catch_fn_new_promise_argc_1', checkRejectionHandledOrderAfterCatchCallbackAndArgc],
  ['before_exit_skipped_on_explicit_exit_and_uncaught_exit', checkBeforeExitSkippedExplicitExitAndFatalExitStillRuns],
  ['exit_listeners_sync_order_and_exit_timer_suppressed', checkExitListenersOrderAndTimersSuppressed],
  ['only_late_caught_promise_emits_rejection_handled', checkOnlyLateHandledPromiseProducesRejectionHandled],
  ['two_unhandled_rejections_delivered_order_and_count', checkTwoUnhandledRejectionsDeliveredInOrder],
];
const results = checks.map(([name, fn]) => [name, runCheck(fn)]);
if (results.length !== 10 || !results.every(([, v]) => v === true)) {
  for (const [name, v] of results) process.stdout.write(name + '=' + String(v) + '\n');
  process.exit(1);
}
for (const [name] of results) process.stdout.write(name + '=true\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
monitor_origin_distinguishes_throw_and_default_rejection=true
multiple_uncaught_listeners_order_and_removal=true
non_error_throw_and_rejection_reason_values_preserved=true
throw_aborts_sync_stack_but_timers_still_run_after_uc=true
throw_inside_uncaught_handler_causes_exit_code_7=true
rejection_handled_after_catch_fn_new_promise_argc_1=true
before_exit_skipped_on_explicit_exit_and_uncaught_exit=true
exit_listeners_sync_order_and_exit_timer_suppressed=true
only_late_caught_promise_emits_rejection_handled=true
two_unhandled_rejections_delivered_order_and_count=true
```


前两行把来源标识与监听器管理讲细。`monitor_origin_distinguishes_throw_and_default_rejection=true` 分别跑两个只注册 `uncaughtExceptionMonitor` 的子进程：第一个同步抛出标记错误，回调输出里 `origin` 为 `'uncaughtException'`，随后进程退出码为 1 且 stderr 含该错误标记；第二个制造一个未处理 Promise 拒绝并用短定时器留出检测时间，Monitor 回调同样执行了，但 `origin` 参数精确是 `'unhandledRejection'` 而不是 `'uncaughtException'`，随后进程照样以退出码 1 终止且 stderr 含对应拒绝错误标记。这个区分对监控上报非常实用：同样是一个纯旁路 Monitor，你在回调里就能按来源标签把「同步代码抛异常」与「Promise 拒绝走到默认致命路径」打成不同类别。`multiple_uncaught_listeners_order_and_removal=true` 验证普通 `uncaughtException` 监听器的顺序与移除：注册两个回调按注册顺序执行，子进程输出精确为两个标记顺序拼接、退出码 0、stderr 空；另一子进程注册两个函数后用 `process.removeListener` 移除第一个再抛出异常，抛出前用 `listenerCount` 查到数量已降为 1，最终只有第二个函数执行并输出包含计数 1 的固定标记，退出码 0、stderr 空。

第三、第四行澄清「接管的边界」：能改生死，但不能复原执行流，也不能假设拿到的一定是 Error。`non_error_throw_and_rejection_reason_values_preserved=true` 在两个子进程里分别 `throw` 一个普通字符串和 `Promise.reject` 一个普通字符串：同步 throw 的 `uncaughtException` 回调里 `typeof err` 是 `'string'`、`err.message` 读出 `'undefined'` 字样（即值 `undefined`）、`String(err)` 是原始字符串且 `origin` 仍是 `'uncaughtException'`，子进程退出 0、stderr 空；拒绝监听回调里原因参数 `typeof` 也是 `'string'` 且文本与原始拒绝值一致，退出 0、stderr 空。所以写日志时直接访问 `err.message` 或 `reason.stack` 而不做类型检查会丢掉真实原因甚至引出二次报错。`throw_aborts_sync_stack_but_timers_still_run_after_uc=true` 更关键：子进程先挂一个 20 毫秒定时器，再同步输出前导标记、抛出异常、然后在 `throw` 下一行写「不会执行」的标记；结果子进程退出码 0、stderr 空，输出是前导标记接 UC 回调标记再接后来的定时器标记，唯独 `throw` 之后的同步标记完全没出现。这证明 `uncaughtException` 监听器并不是包在 `throw` 外面的 `try/catch`——抛点所在的当前同步调用栈被整个放弃，但进程因监听器而未死，事件循环随后继续执行已排队的定时器与 IO，半成品状态继续推进正是接管后最危险的后遗症。

第五、第六行聚焦异常处理器自身的健壮性与拒绝配对的精确微任务顺序。`throw_inside_uncaught_handler_causes_exit_code_7=true` 让 `uncaughtException` 回调先写一个标记再抛出新的 Error：子进程退出码精确为 7（不是普通的 1，也不是原异常的码），`stdout` 只含第一处标记，`stderr` 非空且包含回调里新抛出的错误标记。任何放进 `uncaughtException` 或 Monitor 里的序列化、上报代码都必须自己捕获异常，否则就是亲手把进程送进退出码 7。`rejection_handled_after_catch_fn_new_promise_argc_1=true` 把一个完整事件序列按 `>` 拼接后精确比对：`UR` 在最前；30 毫秒定时器里同步调用 `q.catch(...)` 后紧跟着的同步语句输出 `AFTER_ATTACH` 并且附带的比较为真（chainDiff=true，证明 `.catch` 返回的是一条新的链式 Promise 而不是原 `q` 本身）；再往后才轮到用户 `.catch` 回调里的标记 `CATCH_FN`；最后才出现 `RH:T:true:argc=1`——`RH` 里读到了先前挂在同一个 Promise 上的 `T` 标记、确认与之前保存的是同一对象（第一个 true），并且用剩余参数统计确认 `rejectionHandled` 监听器收到参数个数精确为 1（最后的 argc=1）。也就是说如果你关心「业务 catch 有没有先跑」，答案是先跑了；想拿拒绝原因得自己在 UR 阶段用 WeakMap 关联保存，RH 只负责把 Promise 本体交给你。

第七、第八行对比 `beforeExit` 和 `exit` 在不同退出路径上的覆盖范围。`before_exit_skipped_on_explicit_exit_and_uncaught_exit=true` 跑两个子进程：第一个注册两事件后显式调用 `process.exit(0)`，结果 `beforeExit` 标记完全没出现，`exit` 写出 `EX:0;`，退出码 0、stderr 为空；第二个未注册异常处理器而直接抛错，同样跳过 `beforeExit`，但 `exit` 执行并写出 `EX:1;`，子进程退出码 1 且 stderr 非空含错误标记。也就是说 `exit` 的覆盖面比 `beforeExit` 宽得多，自然排空之外的显式退出和致命异常退出都会经过 `exit`，只是绕过了 `beforeExit`。`exit_listeners_sync_order_and_exit_timer_suppressed=true` 注册两个 `exit` 监听器，第一个里面先 `setTimeout` 排一个写标记定时器再写 `EX1` 标记，第二个写 `EX2` 标记：结果子进程退出码 0、stderr 为空，`stdout` 精确等于两个标记按顺序拼接的固定字符串，而定时器标记彻底没有出现——`exit` 监听器按注册顺序同步执行，新排的异步定时任务在退出前不会再有机会运行，收尾必须同步完成。

最后两行把 `rejectionHandled` 的配对条件与多拒绝派发补齐。`only_late_caught_promise_emits_rejection_handled=true` 同时创建两个不同的 Promise 并都 `reject`：`q1` 留到 20 毫秒定时器里才补 `.catch`，`q2` 在同一轮同步立刻挂 `.catch`；两个 process 监听器都按 Promise 引用身份区分是哪一条对象，最终输出精确为 `UR1,RH1|p2Events=0|distinct=true`——只有被迟到处理的 `q1` 产生了 UR 与 RH 一对事件，`q2` 的事件计数为 0，且两个 Promise 确实不是同一引用。`two_unhandled_rejections_delivered_order_and_count=true` 连续制造两个不同消息的未处理拒绝并只注册一个 `unhandledRejection` 监听器：监听器按拒绝产生顺序依次收到两条原因，最后输出消息顺序拼接结果与 `listenerCount` 等于 1 的固定组合串，子进程退出码 0、stderr 为空——接管状态下多个拒绝会在事件循环里依次交给同一监听器，不需要担心监听器内部顺序颠倒。所有十个场景在父脚本里都检查了 `r.error` 为空和 `r.status !== null`，8 秒超时兜底保证任何意外死循环都会直接暴露为断言失败而不是假通过。


## 注意事项与适用边界

- 测试致命事件放进带 utf8 编码与不超过 8 秒超时的 spawnSync 子进程；子 stderr 含代码帧与行号，只断言为空或含固定错误子串，不整串比对也不转发父 stderr。
- 生产代码处理拒绝配对时推荐用 WeakMap 或 WeakSet 以 Promise 对象为键存关联信息，而不要像测试脚本那样直接给 Promise 赋自定义属性名；弱引用集合不会为了关联标记而额外阻止已完成 Promise 被垃圾回收。
- 给 beforeExit 重挂异步工作必须带一次性计数守卫或明确的任务完成条件，本机脚本用计数限制只重排一次并在外层 spawnSync 配超时保险；若在 beforeExit 里无条件每次再挂定时器，事件循环永远不会自然排空。
- 本文实测基于 Node.js v26.13.1 默认拒绝策略（子进程带 --no-warnings 避免警告混入 stderr）；若环境改过未处理拒绝启动配置，默认退出码与 stderr 需按实际配置重核。

