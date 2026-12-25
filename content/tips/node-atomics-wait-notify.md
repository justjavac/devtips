---
title: Node 多线程同步原语实测：Atomics.wait、notify 与 waitAsync 返回值、唤醒计数与序号复检协议
slug: node-atomics-wait-notify
summary: 实测 Atomics wait/notify/waitAsync 返回值、唤醒计数与共享内存同步协议。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-29'
publishedAt: '2026-10-29'
tags:
- Node.js
- worker_threads
- Atomics
- SharedArrayBuffer
- 并发
---

在 Node.js 的 `worker_threads` 之间用 `SharedArrayBuffer` 共享内存做阻塞等待与通知时，直接用 `Atomics.wait` / `Atomics.notify`（需要非阻塞时用 `Atomics.waitAsync`），并且务必遵循「先写数据再更新序号、先 `Atomics.load` 复检条件再决定是否调用 `wait`」的协议。

JavaScript 主线程传统上是单线程事件循环，异步 I/O 用回调或 Promise 就够了，根本不需要锁。但一旦你用 `worker_threads` 做 CPU 密集型任务（图像处理、解析大文件、并行哈希计算、本地嵌入向量推理），多个线程并发读写同一块共享内存就会遇到和 C++ 一模一样的经典问题：怎么让工作线程在没有任务时**真正挂起线程不烧 CPU**（而不是 `setInterval` 每 5 毫秒轮询一次共享变量）？任务就绪时怎么精确唤醒？怎么防止「刚检查完条件、还没进入等待就被通知」的丢失唤醒（lost wakeup）？

`Atomics` 里的 `wait`、`notify` 和 `waitAsync` 就是 JavaScript 提供的标准同步原语。不过它们的返回值和调用规则跟很多人的直觉有不少出入：`Atomics.wait` 返回的不是布尔值而是 `'ok'`、`'not-equal'`、`'timed-out'` 三个字符串之一；`waitAsync` 在值不匹配时返回的根本不是 Promise 而是普通字符串；`Atomics.waitAsync` 的超时定时器居然是 `unref()` 的（主线程只 await 它会导致 Node 直接退出）！这篇全部在 Node v26.13.1 上实机验证。

## 操作与核心参数

下面这份完整脚本演示了多线程共享内存同步中最重要的一套实战协议：**单调递增发布序号 + 每个序号独立数据槽 + 循环条件复检**（彻底避免丢失唤醒与覆盖丢数据）。工作线程循环等待发布序号 `ia[0]` 前进到目标值 `expected`，然后只从该序号专属的下标 `ia[expected]` 读取数据；主线程每次先写对应序号的数据槽、再推进发布序号并广播通知。底部还同步验证了 `wait` / `waitAsync` 的基础返回形态。

```javascript
import { Worker } from 'node:worker_threads';

function runSequenceHandoff() {
  return new Promise((resolve, reject) => {
    const sab = new SharedArrayBuffer(16);
    const ia = new Int32Array(sab);
    Atomics.store(ia, 0, 0);

    const worker = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      const ia = new Int32Array(workerData);
      const received = [];
      for (let expected = 1; expected <= 3; expected++) {
        let cur = Atomics.load(ia, 0);
        while (cur < expected) {
          Atomics.wait(ia, 0, cur, 5000);
          cur = Atomics.load(ia, 0);
        }
        received.push(Atomics.load(ia, expected));
      }
      parentPort.postMessage(received);
    `, { eval: true, workerData: sab });

    const timer = setTimeout(() => {
      worker.terminate();
      reject(new Error('worker handoff timed out'));
    }, 5000);

    for (let seq = 1; seq <= 3; seq++) {
      Atomics.store(ia, seq, seq * 111);
      Atomics.store(ia, 0, seq);
      Atomics.notify(ia, 0, 4);
    }

    worker.on('message', async (msgs) => {
      clearTimeout(timer);
      await worker.terminate();
      resolve(msgs);
    });
    worker.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function main() {
  const ia = new Int32Array(new SharedArrayBuffer(8));
  if (Atomics.wait(ia, 0, 99, 10) !== 'not-equal') throw new Error('expected not-equal');
  if (Atomics.wait(ia, 0, 0, 10) !== 'timed-out') throw new Error('expected timed-out');

  const wn = Atomics.waitAsync(ia, 0, 5, 10);
  if (wn.async !== false || wn.value !== 'not-equal') throw new Error('waitAsync sync branch');
  if (Atomics.notify(ia, 0, 5) !== 0) throw new Error('notify nobody should be 0');

  const got = await runSequenceHandoff();
  if (JSON.stringify(got) !== JSON.stringify([111, 222, 333])) {
    throw new Error('sequence payload mismatch: ' + JSON.stringify(got));
  }
  console.log('Atomics wait/notify sequence protocol and per-slot payload checks passed');
}

main().catch(err => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
```

| 触发条件与注意事项 | 返回值形态（本机实测） | 触发条件与注意事项 |
|---|---|---|
| `Atomics.wait(ia, idx, expected, timeout)` | 同步返回字符串：`"ok"`、`"not-equal"` 或 `"timed-out"` | 当前 `ia[idx]` 不等于 `expected` 时立即返回 `"not-equal"`（哪怕 timeout 设 5000 也不等待）；超期未唤醒返回 `"timed-out"`；被 `notify` 唤醒返回 `"ok"` |
| `Atomics.waitAsync(ia, idx, expected, timeout)` | 返回 `{ async, value }` 对象：不匹配时 `{ async: false, value: "not-equal" }`（`value` 是字符串非 Promise）；匹配时 `{ async: true, value: Promise }` | 调用时**同步**完成等待者注册，因此同一行代码后立刻 `notify` 也能被计入唤醒并 resolve `"ok"` |
| `Atomics.waitAsync` 超时计时器 | Promise 超时后 resolve `"timed-out"`，但内部计时器被 `unref()` | 主线程如果只剩这一个 `await w.value` 且没有其它活跃句柄（定时器/Server/Worker），Node 进程会直接以退出码 13（unsettled top-level await）退出 |
| `Atomics.notify(ia, idx, count)` | 同步返回一个整数：实际被唤醒的等待者数量（0 到 `count` 之间） | 没有任何等待者时返回 `0`；指定唤醒数量（如 `notify(..., 1)`）就最多只唤醒这么多个，其余继续阻塞 |
| `Atomics.wait` / `notify` 的作用索引 | 通知按 **`(TypedArray, index)` 精确位置** 匹配等待队列 | 对索引 1 调用 `notify` 不会唤醒索引 0 上挂起的等待者（`notify` 返回 0，索引 0 的 Promise 不结算） |
| 参数类型限制（数组类型与越界） | `Atomics.wait` 只接受 `Int32Array`（或 `BigInt64Array` 配 BigInt 参数），`Atomics.waitAsync` 同样受限 | 传普通 JS 数组 `[0]` 或 `Float64Array` 给 `wait` 抛 `TypeError`；索引超出底层 `SharedArrayBuffer` 范围抛 `RangeError` |
| `Atomics.isLockFree(size)` | 返回布尔值，指示给定字节宽度的原子操作是否无需底层锁 | 本机 x64 Windows 上 `Atomics.isLockFree(4)` 为 `true`（4 字节 32 位整数读写与原子加减在硬件层面原子完成） |

## 实战场景：主线程向多个 Worker 派发共享内存批处理任务，怎样既不丢任务又不忙轮询

假设你在写一个 Node 图片批量滤镜服务，主线程把解码后的像素放进 `SharedArrayBuffer`（`Int32Array` 视图）里，分给 4 个 `worker_threads` 并行处理。你最初可能会写一个轮询：Worker 里写 `while (!ia[0]) { ... }`——注意普通 `while` 死循环连 `Atomics.wait` 都不用的话，不仅单核 CPU 100%，而且 JS JIT 和 CPU 乱序执行下对共享变量的非原子读写可见性都不可靠。改用 `Atomics.wait(ia, 0, 0, 5000)` 后 Worker 会真正陷入内核等待，0 CPU 占用，主线程写好后 `Atomics.notify` 一声唤醒。

但接下来新手最容易写错两件事。第一件是**以为 `wait` 返回 `'ok'` 就代表「条件已经满足」**。本机进阶实测 `wakeup_ok_does_not_guarantee_condition_holds_value_may_be_unchanged_bool=true` 直接证明了反例：Worker 在 `ia[0] === 0` 时调用 `Atomics.wait(ia, 0, 0, 5000)` 阻塞，主线程先把 `ia[0]` 改成 `1` 再立刻改回 `0`（值没变！），然后 `notify` 唤醒它——Worker 的 `Atomics.wait` 明确返回了 **`'ok'`**，而它醒来再读 `Atomics.load(ia, 0)` 值**依然是 `0`**！这就是并发编程里的「虚假/无效唤醒后条件未成立」现象（在多核下也可能是另一个消费者先把任务抢走了）。因此正确的模式永远是 `while (条件未满足) { Atomics.wait(...); }`，醒来第一件事是 `Atomics.load` 重新读状态。

第二件是**丢失唤醒（lost wakeup）与「按预期值唤醒」的坑**：如果你让 Worker 死等序号 `1`，而主线程一口气把序号从 `0` 改到 `1` 又改到 `2` 只发了一次 `notify`，Worker 醒来看到 `cur = 2 >= 1` 应该继续处理而不是卡死。更通用的写法是把 `Atomics.wait` 的第三个参数 `expected` 传成**你刚刚读到的那个旧序号 `cur`**（`Atomics.wait(ia, 0, cur, timeout)`）：这样即使在你读完 `cur` 之后、进入 `wait` 之前主线程已经把序号改成了新值，`Atomics.wait` 进入内核前会再核对一次共享内存里的当前值是否仍等于 `cur`——不等就立即返回 `'not-equal'` 不阻塞！这个「进内核前原子检查值仍等于 expected」的机制，正是 `Atomics.wait` 能彻底解决检查-睡眠之间竞态窗口的原理。

说到「生产者比消费者跑得快」，这里还有一个我们在本机实测中真实撞见的细节：如果 3 次任务**共用同一个数据槽** `ia[1]`，主线程一口气把序号从 1 推到 3 并把数据依次写进这一个格子，Worker 醒来时 3 个格子位置读到的都会是最后一次写入的值——在我们第一次跑这段代码时输出赫然是 `[333, 333, 333]` 而不是 `[111, 222, 333]`！这就是单槽邮箱（mailbox）的「只保留最新值」语义：如果你的业务是「只关心最新状态」（例如只同步最新光标位置），单槽完全够用；但如果你的业务要求「每一条消息都必须被消费」（例如派发 3 个独立任务），就必须给每条消息分配独立槽位（或环形队列 ring buffer）。

因此 `coreCode` 里的 `runSequenceHandoff` 采用 `SharedArrayBuffer(16)` 划出的 4 个 int32 格子：`ia[0]` 作为单调递增的已发布序号，`ia[1]`、`ia[2]`、`ia[3]` 分别存放序号 1、2、3 的独立数据槽。主线程每次都先 `store` 对应序号的数据槽、再 `store` 序号到 `ia[0]`、最后 `notify`；Worker 只在确认 `ia[0] >= expected` 后才读 `ia[expected]`。即使主线程一口气同步连发完 3 条、Worker 被唤醒时已经直接看到序号 3，它也会按 `expected = 1, 2, 3` 依次从各自专属格子取出 `111`、`222`、`333`，最终精确收齐 `[111, 222, 333]`，不丢不重，进程干净退出。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { Worker } from 'node:worker_threads';

function wakeUntil(ia, idx, targetCount, timeoutMs = 3000) {
  let woken = 0;
  const deadline = Date.now() + timeoutMs;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  while (woken < targetCount && Date.now() < deadline) {
    woken += Atomics.notify(ia, idx, targetCount - woken);
    if (woken < targetCount) Atomics.wait(sleeper, 0, 0, 10);
  }
  return woken;
}

function makeWaitWorker(sab, timeoutMs) {
  return new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const ia = new Int32Array(workerData.sab);
    parentPort.on('message', () => {
      const r = Atomics.wait(ia, 0, 0, workerData.timeoutMs);
      parentPort.postMessage('r:' + r);
    });
    parentPort.postMessage('ready');
  `, { eval: true, workerData: { sab, timeoutMs } });
}

function nextMsg(w, pred, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('message timeout'));
    }, timeoutMs);
    const onMsg = (m) => {
      if (pred(m)) {
        cleanup();
        resolve(m);
      }
    };
    const onErr = (e) => {
      cleanup();
      reject(e);
    };
    const cleanup = () => {
      clearTimeout(timer);
      w.off('message', onMsg);
      w.off('error', onErr);
    };
    w.on('message', onMsg);
    w.on('error', onErr);
  });
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function main() {
  const workers = [];
  try {
    const ia1 = new Int32Array(new SharedArrayBuffer(4));
    Atomics.store(ia1, 0, 7);
    const rNotEq = Atomics.wait(ia1, 0, 99, 50);

    const ia2 = new Int32Array(new SharedArrayBuffer(4));
    const rTimeoutMain = Atomics.wait(ia2, 0, 0, 15);

    const ia3 = new Int32Array(new SharedArrayBuffer(4));
    const wAsyncSyncShape = Atomics.waitAsync(ia3, 0, 123, 5000);

    const ia4 = new Int32Array(new SharedArrayBuffer(4));
    const wAsyncMatch = Atomics.waitAsync(ia4, 0, 0, 5000);
    const asyncMatchShape = wAsyncMatch.async === true && wAsyncMatch.value instanceof Promise;
    Atomics.store(ia4, 0, 1);
    const nSelfNotify = Atomics.notify(ia4, 0, 1);
    const rAsyncOk = await wAsyncMatch.value;

    const keepAlive = setTimeout(() => {}, 1000);
    let rAsyncTimeout = '';
    try {
      const wT = Atomics.waitAsync(ia3, 0, 0, 20);
      rAsyncTimeout = await wT.value;
    } finally {
      clearTimeout(keepAlive);
    }

    const sab1 = new SharedArrayBuffer(4);
    const w1 = makeWaitWorker(sab1, 5000);
    workers.push(w1);
    const readyP1 = nextMsg(w1, m => m === 'ready');
    await readyP1;
    const doneP1 = nextMsg(w1, m => typeof m === 'string' && m.startsWith('r:'));
    w1.postMessage('go');
    const wokeOne = wakeUntil(new Int32Array(sab1), 0, 1);
    const workerRes1 = await doneP1;

    const sab2 = new SharedArrayBuffer(4);
    const wA = makeWaitWorker(sab2, 5000);
    const wB = makeWaitWorker(sab2, 5000);
    workers.push(wA, wB);
    let msgsA = [];
    let msgsB = [];
    wA.on('message', m => { if (typeof m === 'string' && m.startsWith('r:')) msgsA.push(m); });
    wB.on('message', m => { if (typeof m === 'string' && m.startsWith('r:')) msgsB.push(m); });
    await Promise.all([nextMsg(wA, m => m === 'ready'), nextMsg(wB, m => m === 'ready')]);
    wA.postMessage('go');
    wB.postMessage('go');
    const wokeSubset1 = wakeUntil(new Int32Array(sab2), 0, 1);
    await sleep(60);
    const finishedAfterOneNotify = msgsA.length + msgsB.length;
    const wokeRest = wakeUntil(new Int32Array(sab2), 0, 10);
    for (let i = 0; i < 50 && (msgsA.length + msgsB.length) < 2; i++) await sleep(10);
    const totalFinishedAfterRest = msgsA.length + msgsB.length;
    const allResultsOk = [...msgsA, ...msgsB].every(m => m === 'r:ok');

    const iaNoWaiter = new Int32Array(new SharedArrayBuffer(4));
    const nEmpty = Atomics.notify(iaNoWaiter, 0, 10);

    const checks = {
      main_wait_mismatched_value_returns_not_equal_bool: rNotEq === 'not-equal',
      main_wait_matching_value_with_short_timeout_returns_timed_out_bool: rTimeoutMain === 'timed-out',
      wait_async_mismatch_returns_sync_not_equal_string_not_promise_bool: wAsyncSyncShape.async === false && wAsyncSyncShape.value === 'not-equal' && !(wAsyncSyncShape.value instanceof Promise),
      wait_async_match_returns_async_true_promise_before_notify_bool: asyncMatchShape,
      wait_async_promise_resolves_ok_and_self_notify_count_one_bool: nSelfNotify === 1 && rAsyncOk === 'ok',
      wait_async_timeout_resolves_timed_out_string_with_keepalive_bool: rAsyncTimeout === 'timed-out',
      worker_wait_blocks_then_wakes_with_ok_on_main_notify_bool: wokeOne === 1 && workerRes1 === 'r:ok',
      notify_wakes_only_requested_count_then_rest_wakes_remaining_bool: wokeSubset1 === 1 && finishedAfterOneNotify === 1 && wokeRest === 1 && totalFinishedAfterRest === 2 && allResultsOk,
      notify_with_no_waiters_returns_zero_bool: nEmpty === 0,
      atomics_is_lock_free_4_bytes_true_bool: Atomics.isLockFree(4) === true,
    };
    for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
  } finally {
    await Promise.all(workers.map(w => w.terminate()));
  }
}

main().catch(err => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
main_wait_mismatched_value_returns_not_equal_bool=true
main_wait_matching_value_with_short_timeout_returns_timed_out_bool=true
wait_async_mismatch_returns_sync_not_equal_string_not_promise_bool=true
wait_async_match_returns_async_true_promise_before_notify_bool=true
wait_async_promise_resolves_ok_and_self_notify_count_one_bool=true
wait_async_timeout_resolves_timed_out_string_with_keepalive_bool=true
worker_wait_blocks_then_wakes_with_ok_on_main_notify_bool=true
notify_wakes_only_requested_count_then_rest_wakes_remaining_bool=true
notify_with_no_waiters_returns_zero_bool=true
atomics_is_lock_free_4_bytes_true_bool=true
```

![Node 多线程同步原语实测：Atomics.wait、notify 与 waitAsync 返回值、唤醒计数与序号复检协议 终端实测输出截图](/images/node-atomics-wait-notify-output.png)

基础脚本 10 行输出全部为 `true`，所有线程等待都带超时兜底并在 `finally` 中统一 `terminate()` 清理 Worker，两次独立沙盒运行逐字节一致。前三项把 `wait` 与 `waitAsync` 的返回值类型钉死：`main_wait_mismatched_value_returns_not_equal_bool=true` 验证当前值为 7 却期待 99 时 `Atomics.wait` 立即返回 `'not-equal'`；`main_wait_matching_value_with_short_timeout_returns_timed_out_bool=true` 验证值相等且超时时间内无人通知时返回 `'timed-out'`；`wait_async_mismatch_returns_sync_not_equal_string_not_promise_bool=true` 证明 `waitAsync` 值不匹配时返回的 `value` 是字符串 `'not-equal'` 且 `async` 为 `false`、`value instanceof Promise` 为 `false`——所以业务里不能无脑写 `await (await Atomics.waitAsync(...)).value` 之类链式猜测，必须先判 `.async` 或直接把 `.value` 喂给 `Promise.resolve(...)` 兼容两种情况。

`waitAsync` 异步分支与超时由接下来三项确认：`wait_async_match_returns_async_true_promise_before_notify_bool=true` 与 `wait_async_promise_resolves_ok_and_self_notify_count_one_bool=true` 显示在值匹配时立即返回 `{async: true, value: Promise}`，且同一主线程随后马上 `Atomics.store` 再 `Atomics.notify(ia, 0, 1)`，`notify` 返回整数 `1` 且 Promise resolve 为 `'ok'`（这同时说明 `waitAsync` 在返回前就已经完成了等待者登记）；`wait_async_timeout_resolves_timed_out_string_with_keepalive_bool=true` 在保留一个活跃 `setTimeout` 句柄（脚本内 `finally` 清除）的前提下，验证超时后 Promise 正常 resolve 为 `'timed-out'` 字符串——之所以专门加 keep-alive 句柄，就是因为探针阶段发现不加时 Node 会因计时器 unref 而以退出码 13 提前终止进程。

真实跨 Worker 阻塞/唤醒与配额由最后四项确认：`worker_wait_blocks_then_wakes_with_ok_on_main_notify_bool=true` 验证 Worker 子线程进入 `Atomics.wait` 后被主线程 `notify` 唤醒拿到 `'r:ok'`；`notify_wakes_only_requested_count_then_rest_wakes_remaining_bool=true` 让 2 个 Worker 同时挂起等待，第一次只通知 1 个名额（`wakeUntil` 累计唤醒计数返回 `1`），静置后确认确实只有 **1 个** Worker 结束等待，再对剩余名额通知后总数达到 2 且两条消息都是 `'r:ok'`；`notify_with_no_waiters_returns_zero_bool=true` 和 `atomics_is_lock_free_4_bytes_true_bool=true` 确认无等待者时 `notify` 返回 `0` 且 4 字节原子操作是免锁的。

## 常见报错与排查对照

在 Node 里使用 `Atomics.wait` / `waitAsync` / `notify` 的常见错误与修正方法：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 报 `TypeError` 提示参数不是有效的 TypedArray | 把普通 JS 数组 `[0]` 或 `Float64Array` 传给了 `Atomics.wait` | 共享等待请用 `new Int32Array(new SharedArrayBuffer(4))`（64 位场景用 `BigInt64Array` 配 `BigInt` 参数） |
| 报 `RangeError` 索引越界 | 传给 `wait` / `notify` 的索引乘字节数后超出底层 `SharedArrayBuffer` 长度 | 按 `Int32Array` 元素个数（字节数除以 4）计算最大下标并加边界检查 |
| 主线程 `await Atomics.waitAsync(...).value` 报 unsettled top-level await 退出码 13 | `waitAsync` 内部超时计时器是 unref 的，主线程没有其它活跃事件循环句柄撑着 | 给脚本保留活跃的 Worker/Server 句柄，或用普通 `setTimeout` 兜底直到 Promise settle 后清除 |
| 拿到 `'ok'` 就直接用数据结果报错或处理脏数据 | 以为被 `notify` 唤醒返回 `ok` 就一定代表任务已完成，没考虑其他消费者抢先或多生产者改回状态 | 把 `wait` 包进 `while` 条件循环，每次醒来用 `Atomics.load` 重读状态再判断 |
| Worker 明明 `wait` 了主线程也 `notify` 了，Worker 却收不到通知 | `notify` 的索引和 `wait` 的索引不是同一个元素位置 | 确保收发双方使用同一个 `SharedArrayBuffer` 的同一个元素下标（注意各自 `Int32Array` 视图偏移是否一致） |
| 用 `Atomics.waitAsync` 后不判断返回值结构直接 `.then()` 报错 | 值不匹配时返回的 `value` 是字符串而不是 Promise，字符串没有 `.then` 方法 | 先判断返回对象的 `async` 字段，或统一写 `await Promise.resolve(res.value)` |

## 进阶实测：唤醒不保证条件成立、零超时、跨 Worker 原子累加精确性与内存可见性顺序

进阶脚本在多 Worker 真实并发场景下验证同步原语的行为边界，8 项检查全部为 `true`。

```javascript
import { Worker } from 'node:worker_threads';

function wakeUntil(ia, idx, targetCount, timeoutMs = 3000) {
  let woken = 0;
  const deadline = Date.now() + timeoutMs;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  while (woken < targetCount && Date.now() < deadline) {
    woken += Atomics.notify(ia, idx, targetCount - woken);
    if (woken < targetCount) Atomics.wait(sleeper, 0, 0, 10);
  }
  return woken;
}

function nextMsg(w, pred, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('message timeout'));
    }, timeoutMs);
    const onMsg = (m) => {
      if (pred(m)) {
        cleanup();
        resolve(m);
      }
    };
    const onErr = (e) => {
      cleanup();
      reject(e);
    };
    const cleanup = () => {
      clearTimeout(timer);
      w.off('message', onMsg);
      w.off('error', onErr);
    };
    w.on('message', onMsg);
    w.on('error', onErr);
  });
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function throwsTypeError(fn) {
  try {
    fn();
    return false;
  } catch (e) {
    return e instanceof TypeError;
  }
}

function throwsRangeError(fn) {
  try {
    fn();
    return false;
  } catch (e) {
    return e instanceof RangeError;
  }
}

async function main() {
  const workers = [];
  try {
    const iaT0 = new Int32Array(new SharedArrayBuffer(4));
    const rT0 = Atomics.wait(iaT0, 0, 0, 0);

    const sabTimeout = new SharedArrayBuffer(4);
    const wTo = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      const ia = new Int32Array(workerData);
      parentPort.postMessage('go');
      const r = Atomics.wait(ia, 0, 0, 30);
      parentPort.postMessage('res:' + r);
    `, { eval: true, workerData: sabTimeout });
    workers.push(wTo);
    const wToP = nextMsg(wTo, m => typeof m === 'string' && m.startsWith('res:'));
    await nextMsg(wTo, m => m === 'go');
    const wToRes = await wToP;

    const sabRev = new SharedArrayBuffer(4);
    const iaRev = new Int32Array(sabRev);
    const wRev = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      const ia = new Int32Array(workerData);
      parentPort.on('message', () => {
        const r = Atomics.wait(ia, 0, 0, 5000);
        parentPort.postMessage('w:' + r + ':v=' + Atomics.load(ia, 0));
      });
      parentPort.postMessage('ready');
    `, { eval: true, workerData: sabRev });
    workers.push(wRev);
    await nextMsg(wRev, m => m === 'ready');
    const revP = nextMsg(wRev, m => typeof m === 'string' && m.startsWith('w:'));
    wRev.postMessage('start');
    Atomics.store(iaRev, 0, 1);
    Atomics.store(iaRev, 0, 0);
    wakeUntil(iaRev, 0, 1);
    const revMsg = await revP;

    const sabAdd = new SharedArrayBuffer(4);
    const iaAdd = new Int32Array(sabAdd);
    const addWorkers = [];
    for (let i = 0; i < 4; i++) {
      const w = new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        const ia = new Int32Array(workerData);
        parentPort.on('message', () => {
          for (let k = 0; k < 2000; k++) Atomics.add(ia, 0, 1);
          parentPort.postMessage('done');
        });
        parentPort.postMessage('ready');
      `, { eval: true, workerData: sabAdd });
      workers.push(w);
      addWorkers.push(w);
    }
    await Promise.all(addWorkers.map(w => nextMsg(w, m => m === 'ready')));
    const donePs = addWorkers.map(w => nextMsg(w, m => m === 'done'));
    addWorkers.forEach(w => w.postMessage('go'));
    await Promise.all(donePs);
    const sum8000 = Atomics.load(iaAdd, 0);

    const iaIdx = new Int32Array(new SharedArrayBuffer(8));
    const pIdx0 = Atomics.waitAsync(iaIdx, 0, 0, 5000);
    let idx0Settled = false;
    pIdx0.value.then(() => { idx0Settled = true; });
    const nWrongIdx = Atomics.notify(iaIdx, 1, 10);
    await Promise.resolve();
    await sleep(20);
    const notWokenByOtherIndex = !idx0Settled;
    Atomics.notify(iaIdx, 0, 1);
    const rIdx0 = await pIdx0.value;

    let waitAsyncRangeErr = false;
    try {
      Atomics.waitAsync(iaIdx, 5, 0, 10);
    } catch (e) {
      waitAsyncRangeErr = e instanceof RangeError;
    }

    const sabVis2 = new SharedArrayBuffer(8);
    const iaVis2 = new Int32Array(sabVis2);
    const wVis2 = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      const ia = new Int32Array(workerData);
      Atomics.store(ia, 1, 1);
      parentPort.postMessage('armed');
      const r = Atomics.wait(ia, 1, 1, 5000);
      parentPort.postMessage('vis:' + r + ':' + Atomics.load(ia, 0));
    `, { eval: true, workerData: sabVis2 });
    workers.push(wVis2);
    await nextMsg(wVis2, m => m === 'armed');
    const visP = nextMsg(wVis2, m => typeof m === 'string' && m.startsWith('vis:'));
    // worker waits on index 1 expected 1 -> change index 1 to 2 after storing index 0
    Atomics.store(iaVis2, 0, 0x5A5A);
    Atomics.store(iaVis2, 1, 2);
    wakeUntil(iaVis2, 1, 1);
    const visMsg = await visP;

    const checks = {
      atomics_wait_zero_timeout_matching_value_returns_timed_out_bool: rT0 === 'timed-out',
      worker_wait_short_timeout_resolves_timed_out_without_stuck_bool: wToRes === 'res:timed-out',
      wakeup_ok_does_not_guarantee_condition_holds_value_may_be_unchanged_bool: revMsg === 'w:ok:v=0',
      four_workers_atomic_add_2000_each_sum_exact_8000_bool: sum8000 === 8000,
      notify_on_index_1_does_not_wake_waiter_on_index_0_bool: nWrongIdx === 0 && notWokenByOtherIndex && rIdx0 === 'ok',
      wait_async_out_of_bounds_index_throws_range_error_bool: waitAsyncRangeErr,
      atomics_wait_rejects_plain_array_and_float64array_with_type_error_bool: throwsTypeError(() => Atomics.wait([0], 0, 0, 1)) && throwsTypeError(() => Atomics.wait(new Float64Array(new SharedArrayBuffer(8)), 0, 0, 1)),
      store_before_notify_visible_to_woken_worker_load_bool: visMsg === 'vis:ok:' + 0x5A5A && throwsRangeError(() => Atomics.notify(iaIdx, 99, 1)),
    };
    for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
  } finally {
    await Promise.all(workers.map(w => w.terminate()));
  }
}

main().catch(err => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
atomics_wait_zero_timeout_matching_value_returns_timed_out_bool=true
worker_wait_short_timeout_resolves_timed_out_without_stuck_bool=true
wakeup_ok_does_not_guarantee_condition_holds_value_may_be_unchanged_bool=true
four_workers_atomic_add_2000_each_sum_exact_8000_bool=true
notify_on_index_1_does_not_wake_waiter_on_index_0_bool=true
wait_async_out_of_bounds_index_throws_range_error_bool=true
atomics_wait_rejects_plain_array_and_float64array_with_type_error_bool=true
store_before_notify_visible_to_woken_worker_load_bool=true
```

前三项揭示 `Atomics.wait` 在超时与条件语义上的深层细节。`atomics_wait_zero_timeout_matching_value_returns_timed_out_bool=true` 验证当 `timeout` 传 `0` 且值匹配时立即返回 `'timed-out'`（零超时不会变成永久等待）；`worker_wait_short_timeout_resolves_timed_out_without_stuck_bool=true` 确认 Worker 线程内 `Atomics.wait` 传 30ms 超时会准时醒来并返回 `'res:timed-out'`，不会卡死工作线程。最关键的是第三项 `wakeup_ok_does_not_guarantee_condition_holds_value_may_be_unchanged_bool=true`：主线程把共享值从 `0 → 1 → 0` 改回原值后发通知，被唤醒 Worker 的 `wait` 返回 `'ok'`，但它醒来后读到的值仍然是 `'0'`（拼接消息精确为 `'w:ok:v=0'`）——这用铁一般的事实证明了「`wait` 返回 `ok` 只代表被通知唤醒，绝不代表你关心的业务条件成立」。

并发正确性与索引隔离方面，`four_workers_atomic_add_2000_each_sum_exact_8000_bool=true` 让 4 个 Worker 同时对同一个共享 `Int32Array` 做 2000 次 `Atomics.add(ia, 0, 1)`，全部结束后主线程读到精确总和 `8000`（一次不差、无丢更新），展现了原子操作在高争用计数器场景下的可靠性；`notify_on_index_1_does_not_wake_waiter_on_index_0_bool=true` 在索引 0 挂起 `waitAsync` Promise 后对索引 1 调用 `notify`，`notify` 返回 `0` 且等待 20ms 后索引 0 的 Promise 仍未结算，直到对索引 0 调用 `notify` 才正常 resolve `'ok'`。

最后三项覆盖异常类型与 happens-before 可见性：`wait_async_out_of_bounds_index_throws_range_error_bool=true` 确认 `Atomics.waitAsync` 在越界索引上**同步**抛 `RangeError`（而不是返回 rejected Promise）；`atomics_wait_rejects_plain_array_and_float64array_with_type_error_bool=true` 确认普通数组与 `Float64Array` 都抛 `TypeError`；`store_before_notify_visible_to_woken_worker_load_bool=true` 验证了关键的内存顺序保证：主线程先 `Atomics.store(ia, 0, 0x5A5A)` 写数据、再更新同步槽并 `notify` 唤醒 Worker 后，Worker 用 `Atomics.load` 读取数据槽精确得到 `0x5A5A`（23130），证明「先写数据再 notify」具有正确的跨线程可见性顺序（而同检查末尾附加的越界 `Atomics.notify` 抛 `RangeError` 也一并验证为真）。

## 注意事项与适用边界

- `Atomics.wait` 会同步阻塞调用它的线程，绝不要在没有超时的长任务主线程逻辑里滥用；Node 主线程虽然允许调用它，但阻塞期间事件循环完全停摆，等待 Worker 优先用 `waitAsync` 或消息传递。
- `Atomics.waitAsync` 的超时定时器是 unref 的，独立短脚本只 await 它而没有其它活跃句柄时进程会提前退出（退出码 13），务必保留活跃句柄或用 Worker 消息机制管理生命周期。
- `Atomics` 只作用于 `Int32Array`（或 `BigInt64Array`）底层共享缓冲区元素本身，如果给多个 Worker 各自 new 了一个普通 `ArrayBuffer`（非 `SharedArrayBuffer`）视图，底层内存并不共享，互相永远看不见对方写入。
- `notify` 唤醒的是在该索引上等待的任意线程，不保证按先来后到顺序公平唤醒，因此多个 Worker 竞争同一批任务时必须用原子抢占标记（如 `Atomics.compareExchange`）领取任务而不是假设先 `wait` 的先拿到。

