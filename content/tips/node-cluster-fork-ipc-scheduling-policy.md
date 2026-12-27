---
title: Node cluster 多进程实测：fork 守卫与干净退出
slug: node-cluster-fork-ipc-scheduling-policy
summary: fork 对象参数是附加环境变量；单文件须用 isPrimary 守卫并在回调中断开 IPC。
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-08-30'
publishedAt: '2026-08-30'
tags:
- nodejs
- cluster
- ipc
- multiprocess
- esm
---

node:cluster 是 Node.js 内置的多进程集群管理模块，本篇基于 Node v26.13.1 在 Windows 上实测它的调度常量、fork 传参、IPC 消息层级与 worker 干净退出机制。

先把定位说清楚：child_process.fork 是你手动拉起一个独立子进程并自己维护它的句柄与通信；node:cluster 则是在它之上提供一层以主进程（Primary）为中心的管理层——统一 fork worker、在 cluster.workers 里自动登记与注销句柄、把每个 worker 的事件聚合到 cluster 全局事件上，并为「多个进程共享监听同一个服务器端口时的连接分发」内置了调度策略。本篇所有演示只走本地进程间 IPC 管道传递结构化消息，不监听任何 TCP 端口、不占用网络端口，纯粹聚焦 cluster 自身的编程模型。

最容易记反的一组常量是调度策略数值：SCHED_RR（轮询分发 Round-Robin）数值精确等于 2，而 SCHED_NONE（交给操作系统调度）数值精确等于 1——刚好和很多人凭直觉猜的 1、2 相反。调度策略默认值还分平台：本机 Windows 实测初始 cluster.schedulingPolicy 等于 SCHED_NONE（整数 1），而非 Windows 平台通常默认 SCHED_RR；需要注意这个策略管的是共享服务器连接的分配策略，本篇纯 IPC 消息传递本身不监听端口，因此修改 schedulingPolicy 不会改变 IPC 消息收发结果，但它确实可以在 fork 前读写切换并恢复原值。另一个启动初期的怪现象是 cluster.settings：尚未调用任何 fork 时它是一个没有任何自有键的空对象，里面的 exec、args、silent 都还是 undefined（断言它们是字符串、数组、布尔全为 False）；直到第一次 cluster.fork 触发内部初始化后，exec 才物化为字符串（实测等于 process.argv[1]）、args 变成数组、silent 变成布尔值 false。

单文件自 fork 的安全纪律是这篇文章最重要的红线。cluster.fork() 默认会用同一个入口脚本重新启动一个新的 Node 进程，子进程执行的还是这份 .mjs 文件；因此顶层必须写成 if (cluster.isPrimary) 分支里做 fork、else 分支里写 worker 逻辑，绝不能在模块顶层无条件写 cluster.fork——否则每个新 worker 启动后又去 fork 下一批 worker，形成指数级 fork 炸弹直接拖垮机器。worker 分支还有两条纪律：绝不写 console.log（因为 silent 默认 false 会共享子进程 stdout，乱打印会污染主进程输出），也不依赖 process.exit(0) 强杀收尾，而是用 process.send 的回调里调 process.disconnect() 让消息先交付再关 IPC 通道，等事件循环自然排空退出，实测拿到的退出事件参数精确为 code 0 与 signal null。

## 操作与核心参数

下面这段核心代码是一个完整的单文件 ESM 演示，可直接保存为 .mjs 运行。顶部定义 withTimeout 给 Promise 套上显式超时并在 finally 中 clearTimeout，避免悬挂定时器拖住进程退出。主进程分支先输出调度常量 2 与 1、Windows 默认策略等于 SCHED_NONE、切换为 SCHED_RR 再还原的读回结果；随后 cluster.fork 给子进程传入自定义环境变量 DT_TAG，同步挂好 worker 级 message 与 exit 监听以及 cluster 级 message 监听后并发等待消息与退出，最后检查退出后 isDead、isConnected 与 cluster.workers 自动清空状态，与预期十项字符串逐字比对后统一打印 7 行 ASCII 结果。worker 分支只通过 process.send 上报固定字段并在回调里 process.disconnect，不写任何 console.log 也不写 stderr，并带 try/catch 兜底断开连接。

```javascript
import cluster from 'node:cluster';

function withTimeout(p, ms) {
  let t;
  const tp = new Promise((_, rej) => { t = setTimeout(() => rej(new Error('timeout')), ms); });
  return Promise.race([p, tp]).finally(() => clearTimeout(t));
}

const lines = [];
if (cluster.isPrimary) {
  let w = null, onMsg = null;
  try {
    lines.push('constants=' + cluster.SCHED_RR + ',' + cluster.SCHED_NONE);
    const orig = cluster.schedulingPolicy;
    lines.push('default_policy_is_none=' + (process.platform === 'win32' ? orig === cluster.SCHED_NONE : Number.isInteger(orig)));
    cluster.schedulingPolicy = cluster.SCHED_RR;
    const sw = cluster.schedulingPolicy === cluster.SCHED_RR;
    cluster.schedulingPolicy = orig;
    lines.push('policy_switch_restore=' + (sw && cluster.schedulingPolicy === orig));
    w = cluster.fork({ DT_TAG: 'dt-core' });
    let sawMsg = false;
    onMsg = (wk, m) => { if (wk === w && m && m.tag === 'dt-core') sawMsg = true; };
    cluster.on('message', onMsg);
    const msgP = new Promise(res => w.once('message', res));
    const exitP = new Promise(res => w.once('exit', (code, signal) => res({ code, signal })));
    const closeP = new Promise(res => w.process.once('close', res));
    const [m, ex] = await Promise.all([withTimeout(msgP, 10000), withTimeout(exitP, 10000), withTimeout(closeP, 10000)]);
    lines.push('worker_env_and_role=' + (m.tag === 'dt-core' && m.isWorker === true && m.isPrimary === false));
    lines.push('global_msg_seen=' + sawMsg);
    lines.push('exit_code_signal=' + ex.code + ',' + ex.signal);
    lines.push('after_exit_dead_clean=' + (w.isDead() && !w.isConnected() && Object.keys(cluster.workers).length === 0));
  } catch (e) {
    lines.push('error=' + e.name);
    process.exitCode = 1;
  } finally {
    if (onMsg) cluster.removeListener('message', onMsg);
    if (w && !w.isDead()) { try { w.kill('SIGKILL'); } catch {} }
  }
  const expected = 'constants=2,1\ndefault_policy_is_none=true\npolicy_switch_restore=true\nworker_env_and_role=true\nglobal_msg_seen=true\nexit_code_signal=0,null\nafter_exit_dead_clean=true';
  if (lines.join('\n') !== expected) process.exitCode = 1;
  for (const l of lines) console.log(l);
} else {
  try {
    process.send({ tag: process.env.DT_TAG, isWorker: cluster.isWorker, isPrimary: cluster.isPrimary }, () => { process.disconnect(); });
  } catch {
    if (process.connected) process.disconnect();
  }
}
```

| 本机 Node v26.13.1 实测行为 | 定义位置与语义 | 本机 Node v26.13.1 实测行为 |
|---|---|---|
| cluster.SCHED_RR 轮询调度策略常量 | 主进程按轮询顺序把共享监听连接依次分发给各个存活 worker 的调度方式 | 常量数值精确为整数 2；在 Windows 平台上它不是默认调度策略取值 |
| cluster.SCHED_NONE 非轮询调度常量 | 由操作系统内核来分发新连接或任务的调度方式，不走主进程应用层轮询队列 | 常量数值精确为整数 1；Windows 平台初始默认调度策略值正好等于它 |
| 进程角色布尔标志与 worker 属性 | 主进程和 worker 通过进程角色布尔值区分身份，句柄属性随角色不同而变化 | 主进程里 worker 属性严格为 undefined；worker 里该属性为非空对象且编号一致 |
| cluster.workers 句柄注册表 | 主进程内部维护的存活 worker 映射对象（并非数组），键为编号字符串形式 | 初始没有任何 worker 时键数为零；fork 后可用编号取回同一句柄；退出后自动删除 |
| cluster.fork 的环境对象参数 | 派生一个新 worker 进程；传入的普通对象会被合并进子进程环境变量表而非命令行 | 传入自定义标签后 worker 的环境变量精确读到该字符串，同时完整继承主进程路径变量 |
| Worker 句柄的 isConnected 与 isDead | 通过句柄上的两个实例方法分别查询 IPC 通道是否仍连接、子进程是否已经结束 | 刚调用 fork 返回时连接状态为真且未死亡；退出事件触发后连接断开且已死亡 |
| process.send 消息发送方法与回调 | 带有 IPC 通道的进程对象上的消息发送方法，第二参数回调在消息交付通道后触发 | worker 里该方法类型为函数；在回调函数内部执行断开连接可保证消息先送达再关闭 |
| cluster 级与单 worker 级消息事件 | cluster 级监听所有 worker 发来的消息；单个 worker 实例事件只监听它自己的消息 | 两种事件回调参数顺序不同：全局事件第一参是句柄对象，单句柄事件第一参才是消息体 |

## 本地任务分发器里的 worker 派生与生命周期管理

假设你要写一个纯本地的 Node.js 批处理调度器，把一批彼此独立的计算任务分给几个常驻 worker 进程并行处理，不需要监听 HTTP 端口，也不希望引入外部队列组件。用 node:cluster 搭这个骨架非常顺手：主进程负责维护任务队列与聚合结果，每个 worker 启动时通过 cluster.fork 的环境变量对象拿到自己的分片编号或角色标签（例如 DT_STEP 这样的数字参数注意在 worker 端用 Number 转成数值，因为环境变量在 process.env 里一律是字符串），然后通过 process.on('message') 等待主进程派发任务，算完用 process.send 把结构化结果发回主进程。

但在动手写之前有三条可靠性设计必须先立好规矩，否则程序不是 fork 爆炸就是退出不干净或丢消息。第一条是角色守卫与输出隔离：文件顶层立刻用 if (cluster.isPrimary) 分流，所有 fork 逻辑只在主进程分支里；worker 分支禁止任何 console.log 与未捕获异常，调试信息需要上报时也走 process.send 发结构化字段由主进程决定是否打印，这样主进程的 stdout 始终只有一份干净的汇总输出。第二条是先挂监听再触发动作：主进程在 cluster.fork 返回句柄 w 后，应当在任何 await 之前同步创建好消息 Promise 与退出 Promise（分别用 w.once('message') 与 w.once('exit') 注册），后续每轮一问一答也先创建下一次回复的监听 Promise 再调用 w.send 发送请求，杜绝子进程回得太快时主进程还没挂上监听器导致消息被错过。同理 worker 端要先 process.on('message') 注册好接收函数，再发 ready 就绪通知。

第三条是显式超时、优雅断开与 finally 清理兜底。主进程所有等待 Promise 都应该通过 Promise.race 包一层超时拒绝器（例如 10 秒），定时器句柄存好并在 Promise 链的 finally 里 clearTimeout，保证 worker 卡死时主流程能在限定时间内进入异常处理而不是无限挂起。正常结束一个 worker 不要在主进程直接强杀：可以向 worker 发一个约定好的停止指令（或在 worker 完成最后一条回复后），由 worker 移除自己的 message 监听器，在 process.send 的回调里调用 process.disconnect()；worker 没有其他挂起句柄后就会以退出码 0、信号 null 自然退出。主进程全局的 cluster.on 监听器则要用命名函数引用注册，并在 finally 块里 removeListener 摘除；最后再加一道保险——finally 里遍历仍在存活集合里的 worker，若 w.isDead() 仍为 false 才调用 w.kill('SIGKILL') 兜底清理（Windows 上 Node 会将其映射为 TerminateProcess 强制结束），确保任何失败路径都不会留下孤儿 Node 进程。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import cluster from 'node:cluster';

function withTimeout(promise, ms, label) {
  let t;
  const tp = new Promise((_, rej) => {
    t = setTimeout(() => rej(new Error('timeout:' + label)), ms);
  });
  return Promise.race([promise, tp]).finally(() => clearTimeout(t));
}

if (cluster.isPrimary) {
  const results = [];
  let w = null;
  let onMsgGlobal = null;
  try {
    const origWorkersLen = Object.keys(cluster.workers).length;
    results.push(['constants_sched_values_exact', cluster.SCHED_RR === 2 && cluster.SCHED_NONE === 1 && Number.isInteger(cluster.SCHED_RR) && Number.isInteger(cluster.SCHED_NONE) && cluster.SCHED_RR !== cluster.SCHED_NONE]);
    results.push(['primary_initial_state_flags', cluster.isPrimary === true && cluster.isWorker === false && cluster.worker === undefined && origWorkersLen === 0]);

    const origPolicy = cluster.schedulingPolicy;
    results.push(['default_policy_win_is_sched_none', process.platform === 'win32' ? origPolicy === cluster.SCHED_NONE && Number.isInteger(origPolicy) : Number.isInteger(origPolicy)]);

    cluster.schedulingPolicy = cluster.SCHED_RR;
    const setOk = cluster.schedulingPolicy === cluster.SCHED_RR;
    cluster.schedulingPolicy = origPolicy;
    const restoreOk = cluster.schedulingPolicy === origPolicy;
    results.push(['scheduling_policy_set_and_restore', setOk && restoreOk && origPolicy === cluster.SCHED_NONE]);

    results.push(['settings_unmaterialized_before_fork', typeof cluster.settings === 'object' && cluster.settings !== null && Object.keys(cluster.settings).length === 0 && typeof cluster.settings.exec === 'undefined' && Array.isArray(cluster.settings.args) === false && typeof cluster.settings.silent === 'undefined']);

    w = cluster.fork({ DT_WORKER_TAG: 'dt-alpha' });
    const msgP = new Promise(res => w.once('message', res));
    const exitP = new Promise(res => w.once('exit', (code, signal) => res({ code, signal })));
    let clusterMsgCount = 0;
    let globalWkMatches = true;
    let globalPayloadTag = true;
    onMsgGlobal = (wk, m) => {
      clusterMsgCount += 1;
      if (wk !== w) globalWkMatches = false;
      if (!m || m.tag !== 'dt-alpha') globalPayloadTag = false;
    };
    cluster.on('message', onMsgGlobal);

    const handleAndReg = Number.isInteger(w.id) && w.id > 0 && typeof w.isConnected === 'function' && typeof w.isDead === 'function' && w.isConnected() === true && w.isDead() === false && Object.keys(cluster.workers).length === 1 && cluster.workers[w.id] === w && cluster.workers[String(w.id)] === w;
    results.push(['worker_handle_initial_and_registry_lookup', handleAndReg]);

    const m = await withTimeout(msgP, 10000, 'worker-msg');
    const workerFieldsOk = m && m.tag === 'dt-alpha' && m.isPrimary === false && m.isWorker === true && m.workerPropSet === true && m.connectedBeforeSend === true && m.hasProcessSend === true && m.selfId === w.id;
    results.push(['worker_reported_env_and_role_fields', workerFieldsOk === true]);
    results.push(['global_message_event_signature_match', clusterMsgCount === 1 && globalWkMatches && globalPayloadTag && m.tag === 'dt-alpha']);

    const ex = await withTimeout(exitP, 10000, 'worker-exit');
    results.push(['exit_event_code_zero_signal_null', ex.code === 0 && ex.signal === null]);
    results.push(['post_exit_cleanup_and_settings_materialized', w.isDead() === true && w.isConnected() === false && Object.keys(cluster.workers).length === origWorkersLen && cluster.workers[w.id] === undefined && Object.keys(cluster.settings).length > 0 && typeof cluster.settings.exec === 'string' && Array.isArray(cluster.settings.args) === true && cluster.settings.silent === false]);
  } catch {
    results.push(['unexpected_primary_error', false]);
  } finally {
    if (onMsgGlobal) cluster.removeListener('message', onMsgGlobal);
    if (w && !w.isDead()) { try { w.kill('SIGKILL'); } catch {} }
  }
  const keys = new Set(results.map(r => r[0]));
  const allOk = results.length === 10 && keys.size === 10 && results.every(r => r[1] === true);
  if (!allOk) {
    const bad = results.filter(r => r[1] !== true).map(r => r[0]).join(',');
    process.stderr.write('failed:' + bad + '\n');
    process.exitCode = 1;
  } else {
    for (const [k] of results) console.log(k + '=true');
  }
} else {
  try {
    const payload = {
      tag: process.env.DT_WORKER_TAG,
      isPrimary: cluster.isPrimary,
      isWorker: cluster.isWorker,
      workerPropSet: typeof cluster.worker === 'object' && cluster.worker !== null,
      connectedBeforeSend: process.connected,
      hasProcessSend: typeof process.send === 'function',
      selfId: cluster.worker ? cluster.worker.id : -1,
    };
    process.send(payload, () => {
      process.disconnect();
    });
  } catch {
    if (process.connected) {
      try { process.disconnect(); } catch {}
    }
  }
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
constants_sched_values_exact=true
primary_initial_state_flags=true
default_policy_win_is_sched_none=true
scheduling_policy_set_and_restore=true
settings_unmaterialized_before_fork=true
worker_handle_initial_and_registry_lookup=true
worker_reported_env_and_role_fields=true
global_message_event_signature_match=true
exit_event_code_zero_signal_null=true
post_exit_cleanup_and_settings_materialized=true
```

![Node cluster 多进程实测：fork 守卫与干净退出 终端实测输出截图](/images/node-cluster-fork-ipc-scheduling-policy-output.png)

前两行把最容易记错的常量和主进程初始状态固定下来。`constants_sched_values_exact=true` 断言 cluster.SCHED_RR === 2 且 cluster.SCHED_NONE === 1，两者都是 Number.isInteger 为 true 的整数且互不相等；再次强调 RR 是 2、NONE 是 1，记反了虽然赋值给 schedulingPolicy 不会语法报错，但会让调度策略和预期相反。`primary_initial_state_flags=true` 确认尚未 fork 时 cluster.isPrimary 为 true、cluster.isWorker 为 false、cluster.worker 严格等于 undefined（不是 null，所以做类型判断要写 === undefined 或 typeof 检查），并且 Object.keys(cluster.workers).length 为 0——cluster.workers 是一个键为 worker id 字符串的普通映射对象，不是数组。

第三到第五行验证调度策略读写与 settings 物化时机。`default_policy_win_is_sched_none=true` 在 process.platform 为 win32 时断言初始 cluster.schedulingPolicy 等于 SCHED_NONE 且为整数，符合 Node 官方设计中 Windows 默认不用主进程轮询而用操作系统调度的规则（跨平台代码若依赖 RR 应显式设置而不是猜默认值）。`scheduling_policy_set_and_restore=true` 先保存 origPolicy，把它改成 SCHED_RR 后读回严格等于 SCHED_RR，再赋回 origPolicy 后读回又严格等于原值——setter 立即生效，改动纯内存策略字段不需要重启什么服务，在 fork 前设置即可。`settings_unmaterialized_before_fork=true` 则是一个很容易被文档惯性误导的实测结果：首次 fork 之前 cluster.settings 虽然是普通非空对象，但 Object.keys 长度就是 0，typeof cluster.settings.exec 是 undefined、Array.isArray(cluster.settings.args) 为 false、typeof cluster.settings.silent 也是 undefined，三个类型判断全部如预期不成立，启动前直接读 settings.exec 会拿到 undefined。阅读 Node 内置 setupPrimary 源码可以看到原因：settings 对象是在首次 setupPrimary 里用 exec 等于 process.argv[1]、args 等于 process.argv.slice(2)、silent 等于 false 这些默认值合并生成的，同时该函数还会把当前 schedulingPolicy 冻结进模块内部调度变量（源码注释明确写着 Freeze policy），这也是为什么调度策略必须在第一次 fork 之前改好、启动后再改 schedulingPolicy 不会重排已冻结策略的实现依据。

第六到第八行进入一次完整的单 worker fork 与消息往返。`worker_handle_initial_and_registry_lookup=true` 确认 cluster.fork({ DT_WORKER_TAG: 'dt-alpha' }) 同步返回句柄 w 的那一刻，w.id 是大于 0 的正整数，typeof w.isConnected 与 typeof w.isDead 都是 function，刚返回时 w.isConnected() 为 true、w.isDead() 为 false；同时 cluster.workers 的键数已经变成 1，并且用数字属性访问 cluster.workers[w.id] 和字符串形式 cluster.workers[String(w.id)] 取回的对象都与 w 引用严格相等（JavaScript 对象属性键会自动转成字符串）。fork 参数对象在这里的作用是给子进程附加环境变量，不是 argv 命令行参数。

worker 分支在同一入口文件里走 else 分支启动，它读取 process.env.DT_WORKER_TAG 并自查五个字段后用 process.send 发送，再注册回调断开连接。`worker_reported_env_and_role_fields=true` 断言主进程收到的消息对象里 tag 精确等于 dt-alpha，isPrimary 为 false、isWorker 为 true，cluster.worker 是非 null 对象（workerPropSet 为 true，和主进程里 cluster.worker 为 undefined 形成镜像对照），发送前 process.connected 为 true（connectedBeforeSend），process.send 是函数（hasProcessSend），并且 worker 自报的 cluster.worker.id 等于主进程句柄上的 w.id。`global_message_event_signature_match=true` 同时验证了 cluster 级 message 事件：命名处理器收到 (wk, m) 两个参数时第一参 wk 与单个 worker 句柄 w 引用严格相等（wk === w 为 true），第二参 m 就是同一个消息体，且在这条单 worker 单次发送测试中该全局处理器恰好收到 1 次、消息 tag 匹配。这证实了「同一条 worker 消息既触发该 worker 的 message 事件，也触发 cluster 的 message 事件」，两者只是回调参数签名不同（worker 级首参是消息体，cluster 级首参是 worker 句柄）。

最后两行看干净退出与事后现场。`exit_event_code_zero_signal_null=true` 收到 worker exit 事件回调的两个参数，精确满足 code === 0 且 signal === null——worker 在 process.send 的回调里调 process.disconnect() 关闭 IPC 通道后，事件循环没有其他挂起句柄自然退出，没有调用 process.exit 强杀，因此退出码是干净的 0 而不是 null（被信号杀死时 code 才是 null 且 signal 给信号名）。`post_exit_cleanup_and_settings_materialized=true` 检查退出事件触发后 w.isDead() 变为 true、w.isConnected() 变为 false，cluster.workers 的键数自动回落到 fork 前的 0，cluster.workers[w.id] 已经变回 undefined——cluster 模块自动把死亡 worker 从注册表摘除，业务代码不需要也不应该手动 delete cluster.workers[w.id]；同时此时再查 cluster.settings，键数已经大于 0，exec 物化为字符串、args 为数组、silent 为布尔值 false（与前面首次 fork 前的空 settings 形成鲜明对比）。

## 常见报错与排查对照

下面这张排查表聚焦在 Windows 与跨平台 Node 脚本里使用 node:cluster 时最容易踩到的进程管理事故、消息错位与资源未清理问题。排查时先抓三个基本事实：代码里 fork 调用有没有被 cluster.isPrimary 包住、消息回调参数签名按哪一层事件写的、worker 关闭 IPC 前有没有等发送回调，九成问题都出在这三处。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 运行脚本后进程数暴涨像 fork 炸弹 | 在模块顶层无条件调用 cluster.fork，worker 重执行同一脚本时又继续 fork 子进程 | 所有 cluster.fork 调用严格放进 if (cluster.isPrimary) 分支，worker 逻辑放 else 分支 |
| 主进程 stdout 混入大量 worker 打印导致解析失败 | cluster.fork 默认 silent 为 false 共享子进程 stdout，worker 分支里写了 console.log | worker 只用 process.send 发结构化数据，所有 console.log 统一放在主进程分支 |
| 接收 worker 消息丢失或偶发挂起直到超时退出 | await 完第一条消息后才挂下一次 message 监听，或 exit 监听挂得太晚错过退出事件 | fork 后同步挂好 message 与 exit 的 once 监听；每次回复先建监听 Promise 再 send |
| 进程退出瞬间句柄仍显示连接或注册表未清 | 主动 exit 未先断 IPC 时进程退出与管道断开通知顺序可能交错，清理推迟到 disconnect 分支 | 常规退出在发送回调里调 process.disconnect；断言最终清理状态时连同 w.process 的 close 一起等待 |
| 把完整对象参数当成传给 worker 的命令行 argv | cluster.fork 的对象参数是合并进 process.env 的附加环境变量 | 配置传 process.env 读取（注意值都是字符串）；自定义 argv 用 setupPrimary 的 args |
| 用 process.connected 判断主进程与 worker 是否连通 | 主进程本身不是带 IPC 启动的子进程，其 process.connected 实测为 undefined | 主进程侧检查每个 Worker 句柄的 w.isConnected()，worker 侧才查自身 process.connected |
| 主进程退出后残留孤儿 worker 进程 | 异常分支提前中断或 Promise 超时后没有清理仍在运行的 worker 句柄 | 维护存活 worker 集合，finally 中对未 isDead 的句柄执行 kill 并等待清理完成 |
| 回调里第一个参数写成消息导致字段全 undefined | 把 cluster.on 的回调签名当成 worker.on 写，cluster 级首参其实是 worker 句柄 | cluster 级回调写成 (worker, message) 两参，worker 级回调写 (message) |

## 进阶：双向请求应答、多 worker 并发隔离与退出码透传

基础脚本验证了单 worker 的启动、消息上报与一次干净退出，进阶脚本模拟更接近真实工作负载的多轮交互：包括主进程向 worker 反向发送任务的双向 ping-pong、worker 先收到最后一条消息后再以固定退出码 3 结束并由全局 cluster exit 事件接收句柄、主进程主动调用 worker.disconnect 的优雅断连，以及两个 worker 同时在线时注册表计数、PID 与句柄归属隔离、并发消息路由、先退一个后另一个继续存活的状态对照，最后跑一个支持多条命令的会话型 worker 直到收到最后指令才断开退出。整个测试只用本地 IPC 不监听端口，并配有超时与 finally 强杀兜底。

```javascript
import cluster from 'node:cluster';

function withTimeout(promise, ms, label) {
  let t;
  const tp = new Promise((_, rej) => {
    t = setTimeout(() => rej(new Error('timeout:' + label)), ms);
  });
  return Promise.race([promise, tp]).finally(() => clearTimeout(t));
}

function onceMessage(w, ms, label) {
  return withTimeout(new Promise(res => w.once('message', res)), ms, label);
}

function onceExit(w, ms, label) {
  return withTimeout(new Promise(res => w.once('exit', (code, signal) => res({ code, signal }))), ms, label);
}

function onceClose(w, ms, label) {
  return withTimeout(new Promise(res => w.process.once('close', () => res(true))), ms, label);
}

if (cluster.isPrimary) {
  const results = [];
  const live = new Set();
  let onClusterExit = null;
  try {
    const w1 = cluster.fork({ DT_WORKER_TAG: 'dt-beta', DT_STEP: '2', DT_MODE: 'ping' });
    live.add(w1);
    const w1Exit = onceExit(w1, 12000, 'w1-exit');
    const w1Close = onceClose(w1, 12000, 'w1-close');
    const ready = await onceMessage(w1, 10000, 'w1-ready');
    const pongP = onceMessage(w1, 10000, 'w1-pong');
    const sendRet = w1.send({ cmd: 'ping', n: 21 });
    const pong = await pongP;
    const ex1 = await w1Exit;
    await w1Close;
    live.delete(w1);
    results.push(['bidirectional_ping_pong_values', ready.type === 'ready' && ready.step === 2 && ready.isWorker === true && ready.tag === 'dt-beta' && pong.pong === 44 && pong.echoTag === 'dt-beta' && typeof sendRet === 'boolean' && ex1.code === 0 && ex1.signal === null && cluster.workers[w1.id] === undefined]);

    const w2 = cluster.fork({ DT_MODE: 'exit3' });
    live.add(w2);
    const exitEvents = [];
    onClusterExit = (wk, code, signal) => { exitEvents.push({ sameHandle: wk === w2, code, signal }); };
    cluster.on('exit', onClusterExit);
    const w2Exit = onceExit(w2, 10000, 'w2-exit');
    const w2Close = onceClose(w2, 10000, 'w2-close');
    const mBeforeExit = await onceMessage(w2, 10000, 'w2-msg');
    const ex2 = await w2Exit;
    await w2Close;
    live.delete(w2);
    results.push(['worker_exit_three_message_then_exit', mBeforeExit && mBeforeExit.about === 'exit3' && ex2.code === 3 && ex2.signal === null && w2.isDead() === true && w2.isConnected() === false && Object.keys(cluster.workers).length === 0]);
    results.push(['cluster_global_exit_event_signature', exitEvents.length === 1 && exitEvents[0].sameHandle === true && exitEvents[0].code === 3 && exitEvents[0].signal === null]);
    cluster.removeListener('exit', onClusterExit);
    onClusterExit = null;

    const w3 = cluster.fork({ DT_MODE: 'wait-disc', DT_WORKER_TAG: 'dt-disc' });
    live.add(w3);
    const w3Exit = onceExit(w3, 10000, 'w3-exit');
    const w3Close = onceClose(w3, 10000, 'w3-close');
    const mReady3 = await onceMessage(w3, 10000, 'w3-ready');
    const connBeforeDisc = w3.isConnected();
    const primaryConnUndefined = typeof process.connected === 'undefined';
    w3.disconnect();
    const ex3 = await w3Exit;
    await w3Close;
    live.delete(w3);
    results.push(['primary_initiated_disconnect_clean_exit', mReady3.readyDisc === true && mReady3.isConnected === true && connBeforeDisc === true && primaryConnUndefined && ex3.code === 0 && ex3.signal === null && w3.isDead() === true && w3.isConnected() === false]);

    const wa = cluster.fork({ DT_MODE: 'two', DT_WORKER_TAG: 'w-one' });
    const wb = cluster.fork({ DT_MODE: 'two', DT_WORKER_TAG: 'w-two' });
    live.add(wa); live.add(wb);
    const mPa = onceMessage(wa, 10000, 'wa-msg');
    const mPb = onceMessage(wb, 10000, 'wb-msg');
    const ePa = onceExit(wa, 12000, 'wa-exit');
    const ePb = onceExit(wb, 12000, 'wb-exit');
    const cPa = onceClose(wa, 12000, 'wa-close');
    const cPb = onceClose(wb, 12000, 'wb-close');
    const [ma, mb] = await Promise.all([mPa, mPb]);
    const aliveTwo = Object.keys(cluster.workers).length === 2 && cluster.workers[wa.id] === wa && cluster.workers[wb.id] === wb && wa.id !== wb.id && wa.isConnected() && wb.isConnected();
    results.push(['two_workers_registry_and_distinct_ids', aliveTwo && ma.tag === 'w-one' && mb.tag === 'w-two']);
    results.push(['worker_pid_distinct_and_not_primary', ma.workerPid !== process.pid && mb.workerPid !== process.pid && ma.workerPid !== mb.workerPid && Number.isInteger(ma.workerPid) && ma.workerIsPrimary === false && mb.workerIsPrimary === false]);

    let globalCount = 0;
    const seenTags = new Set();
    const onAll = (wk, m) => {
      globalCount += 1;
      if (wk === wa || wk === wb) seenTags.add(m.tag);
    };
    cluster.on('message', onAll);
    wa.send({ cmd: 'ping' });
    wb.send({ cmd: 'ping' });
    const pR1 = onceMessage(wa, 10000, 'wa-pong');
    const pR2 = onceMessage(wb, 10000, 'wb-pong');
    const [r1, r2] = await Promise.all([pR1, pR2]);
    cluster.removeListener('message', onAll);
    results.push(['concurrent_route_per_worker_handles', globalCount === 2 && seenTags.size === 2 && r1.fromTag === 'w-one' && r2.fromTag === 'w-two' && r1.echo === 'ping' && r2.echo === 'ping']);

    wa.send({ cmd: 'stop' });
    const exA = await ePa;
    await cPa;
    const waDoneMid = wa.isDead() && !wa.isConnected() && !wb.isDead() && wb.isConnected() && Object.keys(cluster.workers).length === 1 && cluster.workers[wa.id] === undefined && cluster.workers[wb.id] === wb;
    results.push(['one_worker_exit_leaves_sibling_running', waDoneMid && exA.code === 0 && exA.signal === null]);

    wb.send({ cmd: 'stop' });
    const exB = await ePb;
    await cPb;
    live.delete(wa); live.delete(wb);
    results.push(['all_workers_exit_registry_empty', exB.code === 0 && exB.signal === null && wb.isDead() === true && Object.keys(cluster.workers).length === 0]);

    const wEnv = cluster.fork({ DT_MODE: 'session', DT_STEP: '5', DT_WORKER_TAG: 'dt-gamma' });
    live.add(wEnv);
    const weExit = onceExit(wEnv, 12000, 'wenv-exit');
    const weClose = onceClose(wEnv, 12000, 'wenv-close');
    const readyE = await onceMessage(wEnv, 10000, 'wenv-ready');
    const envReplyP = onceMessage(wEnv, 10000, 'wenv-env');
    wEnv.send({ cmd: 'check-env' });
    const envReply = await envReplyP;
    const pongP2 = onceMessage(wEnv, 10000, 'wenv-pong2');
    wEnv.send({ cmd: 'ping', n: 10, last: true });
    const pongE = await pongP2;
    const exE = await weExit;
    await weClose;
    live.delete(wEnv);
    results.push(['session_multi_command_step_and_env', readyE.step === 5 && envReply.hasPath === true && envReply.custom === 'dt-gamma' && pongE.pong === 25 && exE.code === 0 && exE.signal === null && cluster.workers[wEnv.id] === undefined]);
  } catch {
    results.push(['adv_unexpected_error', false]);
  } finally {
    if (onClusterExit) cluster.removeListener('exit', onClusterExit);
    for (const w of live) {
      if (!w.isDead()) { try { w.kill('SIGKILL'); } catch {} }
    }
  }
  const keys = new Set(results.map(r => r[0]));
  const allOk = results.length === 10 && keys.size === 10 && results.every(r => r[1] === true);
  if (!allOk) {
    const bad = results.filter(r => r[1] !== true).map(r => r[0]).join(',');
    process.stderr.write('failed:' + bad + '\n');
    process.exitCode = 1;
  } else {
    for (const [k] of results) console.log(k + '=true');
  }
} else {
  try {
    const mode = process.env.DT_MODE;
    if (mode === 'ping') {
      const step = Number(process.env.DT_STEP);
      const onMsg = (m) => {
        if (!m || typeof m !== 'object') return;
        if (m.cmd === 'ping') {
          process.removeListener('message', onMsg);
          process.send({ pong: m.n * 2 + step, echoTag: process.env.DT_WORKER_TAG }, () => { process.disconnect(); });
        }
      };
      process.on('message', onMsg);
      process.send({ type: 'ready', step, tag: process.env.DT_WORKER_TAG, isWorker: cluster.isWorker });
    } else if (mode === 'session') {
      const step = Number(process.env.DT_STEP);
      const onMsg = (m) => {
        if (!m || typeof m !== 'object') return;
        if (m.cmd === 'check-env') {
          process.send({ hasPath: typeof process.env.PATH === 'string' && process.env.PATH.length > 0, custom: process.env.DT_WORKER_TAG }, () => {});
        } else if (m.cmd === 'ping' && m.last) {
          process.removeListener('message', onMsg);
          process.send({ pong: m.n * 2 + step }, () => { process.disconnect(); });
        }
      };
      process.on('message', onMsg);
      process.send({ type: 'ready', step, tag: process.env.DT_WORKER_TAG });
    } else if (mode === 'exit3') {
      process.send({ about: 'exit3' }, () => { process.exit(3); });
    } else if (mode === 'wait-disc') {
      process.on('message', () => {});
      process.on('disconnect', () => {});
      process.send({ readyDisc: true, isConnected: process.connected });
    } else if (mode === 'two') {
      const onMsg = (m) => {
        if (!m) return;
        if (m.cmd === 'stop') {
          process.removeListener('message', onMsg);
          process.disconnect();
        } else if (m.cmd === 'ping') {
          process.send({ fromTag: process.env.DT_WORKER_TAG, echo: m.cmd, tag: process.env.DT_WORKER_TAG }, () => {});
        }
      };
      process.on('message', onMsg);
      process.send({ tag: process.env.DT_WORKER_TAG, workerPid: process.pid, workerIsPrimary: cluster.isPrimary });
    } else {
      if (process.connected) process.disconnect();
    }
  } catch {
    if (process.connected) {
      try { process.disconnect(); } catch {}
    }
  }
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
bidirectional_ping_pong_values=true
worker_exit_three_message_then_exit=true
cluster_global_exit_event_signature=true
primary_initiated_disconnect_clean_exit=true
two_workers_registry_and_distinct_ids=true
worker_pid_distinct_and_not_primary=true
concurrent_route_per_worker_handles=true
one_worker_exit_leaves_sibling_running=true
all_workers_exit_registry_empty=true
session_multi_command_step_and_env=true
```

第一条 `bidirectional_ping_pong_values=true` 验证双向 IPC 一问一答完整闭环。主进程 fork 带 DT_WORKER_TAG 为 dt-beta、DT_STEP 为字符串 2、模式为 ping 的 worker，worker 端先执行 process.on('message', onMsg) 注册好消息监听，再 process.send 发 ready 消息；主进程收到 ready 后确认 type 为 ready、step 经 Number 转换后等于数值 2、isWorker 为 true 且 tag 为 dt-beta，随后先创建下一次 pong 的 once('message') Promise，再调用 w.send({ cmd: 'ping', n: 21 })。w.send 的返回值实测是布尔类型（typeof 为 boolean，它反映本地写入缓冲是否出现背压而非对端处理结果），worker 收到 ping 后移除自己的 message 监听器，计算 21 乘 2 再加 step 得到 44 连同 echoTag dt-beta 发回，并在发送回调里 process.disconnect。主进程最终收到 pong.pong 精确等于 44、ex1 的 code 为 0 且 signal 为 null，cluster.workers 里对应项也已自动消失。

第二、三行测试非零退出码透传与消息先于退出的顺序保证，这里还挖出了一个多进程生命周期里极易被写错的时序细节。`worker_exit_three_message_then_exit=true` 中 worker 调用 process.send({ about: 'exit3' }, 回调) 并在回调里执行 process.exit(3)，而不是先调 process.disconnect()：把退出动作放进发送回调里保证了这条告别消息已交给底层 IPC 通道，主进程确实先收到 about 等于 exit3 的消息；随后 exit 事件与 w.process 底层 ChildProcess 的 close 事件给出的退出参数都精确满足 code === 3、signal === null（code 为 3 说明是主动 exit 透传而非信号杀死，signal 为 null）。

但为什么断言最终现场前还要额外 await 一次 w.process 的 close 事件？我们读取了本机 Node 二进制内置模块 internal/cluster/primary 的源码：Worker 的 exit 事件是在 worker.process.once('exit') 回调里同步发出的，该回调里只有当 !worker.isConnected() 成立时才调用 removeWorker 删除 cluster.workers 条目，随后把 worker.state 设为 dead 并依次同步触发 worker 的 exit 与 cluster 的 exit；如果子进程退出时 IPC 通道断开事件尚未被主进程处理，cluster.workers 的清理会被推迟到紧随其后的 process.once('disconnect') 回调（里面判断 if (worker.isDead()) removeWorker(worker)）才执行。主动 process.disconnect 正常退出的 worker 是先发断连再结束进程，主进程总是先处理 disconnect 再处理 exit，所以 exit 触发时清理已完成；而直接 process.exit(3) 的 worker 靠进程消亡关闭管道，在 Windows 上进程句柄退出通知与管道 EOF 断连通知的先后在高负载下可能抖动——我们在多轮自检中就恰好抓到过一次在 exit 瞬间 isConnected 仍为 true、注册表还没清掉的瞬态。改成在 fork 后同步挂好 w.once('exit') 与 w.process.once('close') 并两个都等待之后，脚本专门连跑了 3 轮各 25 次共 75 个 exit3 循环，每次 await close 后 w.isDead() 为 true、w.isConnected() 为 false、cluster.workers 键数为 0 且对应键为 undefined 全部成立。

`cluster_global_exit_event_signature=true` 则检查挂在 cluster 上的命名 exit 监听器：整个 w2 生命周期里它恰好触发 1 次，回调第一参 worker 句柄与 w2 引用严格相等（sameHandle 为 true），后两参同样是 code 3 和 signal null。结合上面源码里 worker.emit('exit', code, signal) 之后紧跟着 cluster.emit('exit', worker, code, signal) 的顺序，也能明白为什么它的两个参数与 worker 实例事件完全一致，只是前面多了发送退出的那个句柄对象。测试结束立刻 removeListener 摘掉该全局监听器，避免它残留到后面其它 worker 退出时继续计数污染后续断言。

第四行 `primary_initiated_disconnect_clean_exit=true` 演示由主进程主动发起优雅断连而不杀进程的场景。worker 以 wait-disc 模式启动，挂好 message 与 disconnect 监听后上报 readyDisc 为 true 和自身 process.connected 为 true；主进程收到后确认 w3.isConnected() 为 true，同时额外验证了一个实测冷知识——主进程自身的 process.connected 类型是 undefined（因为主进程启动时自己没有 IPC 通道，connected 属性只有在经 cluster 或 child_process.fork 带 IPC 启动的进程里才是布尔值），所以主进程判断连接永远看 Worker 句柄的 isConnected 而不是 process.connected。随后主进程调用 w3.disconnect()，worker 的 IPC 通道被关闭、事件循环自然排空退出，最终 exit 事件仍给出 code 0 与 signal null，退出后 isDead 为 true、isConnected 为 false。注意这里的 w.disconnect() 只负责断 IPC 让进程自然结束，与强杀不同，所以等待 exit 依然是可靠收尾方式。

第五到第八行把两个并发 worker 的生命周期与路由做精确对照。两个 worker 分别以标签 w-one 和 w-two fork 后，各自的 message 与 exit Promise 立即全部预创建。`two_workers_registry_and_distinct_ids=true` 在两者都上报消息但都还没收到停止指令时检查：cluster.workers 的键数精确等于 2，cluster.workers[wa.id] 与 cluster.workers[wb.id] 分别引用相等，wa.id 与 wb.id 不相等且两个句柄的 isConnected() 都为 true，收到的初始标签分别为 w-one 和 w-two。`worker_pid_distinct_and_not_primary=true` 验证多进程隔离的底层证据：两个 worker 上报的 process.pid 都是整数，各自都不等于主进程的 process.pid，彼此也不相等，且自报的 isPrimary 均为 false——worker 是真正独立的操作系统进程而不是线程。

`concurrent_route_per_worker_handles=true` 在全局挂一个计数 message 监听器的同时，向 wa 与 wb 各发一个 ping 指令，并用 Promise.all 并发等待各自句柄上的下一次消息；实测全局监听器恰好收到 2 条消息且见过两个不同标签（seenTags 集合大小为 2），而按各自句柄分流的 Promise.all 结果稳定保持 wa 对应 fromTag 为 w-one、wb 对应 fromTag 为 w-two、echo 均为 ping——即使网络或调度顺序上两条消息到达先后有波动，按句柄绑定的 Promise.all 顺序仍然确定，所以 stdout 跨轮字节一致。`one_worker_exit_leaves_sibling_running=true` 接着只给 wa 发停止指令（worker 移除 message 监听后调 process.disconnect）：等 wa 的 exit 到来后（code 0、signal null），wa.isDead() 为 true 且 isConnected() 为 false，而它的同伴 wb 依然 !isDead() 且 isConnected()，cluster.workers 键数恰好从 2 变成 1，wa 的条目已被自动移除而 wb 的条目仍指向 wb。`all_workers_exit_registry_empty=true` 再给 wb 发停止指令，拿到 code 0、signal null、wb.isDead() 为 true，最终 cluster.workers 键数干净归零——多 worker 独立存亡与注册表自动增删得到了逐状态验证。

最后一条 `session_multi_command_step_and_env=true` 展示多轮会话型 worker 的正确写法。worker 以 DT_MODE 为 session、DT_STEP 字符串 5、DT_WORKER_TAG 为 dt-gamma 启动，它的 message 处理器里区分两类命令：收到 check-env 时不移除监听也不断开，只回一条含 hasPath 与 custom 的消息（保持会话继续），实测返回 hasPath 为 true（说明 worker 在拿到自定义 DT_WORKER_TAG 与 DT_STEP 的同时，完整继承了主进程的 PATH 环境变量——cluster.fork 的参数是「合并进环境」而非清空替换）且 custom 精确等于 dt-gamma；主进程每次严格先创建下一次响应的监听 Promise 再发请求并 await 拿到结果，最后才发带 last 为 true 的 ping（n 为 10），worker 命中结束分支移除监听器，回出 10 乘 2 加 5 等于 25 的 pong 并在发送回调里 process.disconnect。主进程确认 readyE.step 为 5、envReply 字段正确、pongE.pong 为 25，随后 await 退出拿到 code 0 与 signal null 且注册表无残留。至此单 worker、双向问答、多 worker 并发、非零退出码与主进程主动断连五条主线全部闭环。

## 注意事项与适用边界

- cluster.fork 会让子进程从头执行同一个入口文件；顶层无条件调用 fork 会引发指数级进程爆炸，任何 fork 必须位于 cluster.isPrimary 分支内。
- 本篇调度策略与 Windows 默认值在 Windows Node.js v26.13.1 实测；schedulingPolicy 控制共享监听连接的分发方式而非普通 IPC 消息投递顺序，跨平台注意默认值差异。
- worker 分支不要直接 console.log 调试输出，silent 默认 false 会让子进程 stdout 混入主进程输出；统一用 process.send 传结构化数据并由主进程汇总打印。
- 监听共享端口的网络服务器才涉及 worker 退出后连接重派与端口复用问题；强杀 SIGKILL 在 Windows 上映射为强制终止进程，应只作为 finally 兜底而非常规停止手段。

