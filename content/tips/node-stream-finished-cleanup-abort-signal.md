---
title: Node.js 流 finished 与 addAbortSignal：监听器残留、自动清理与中止信号实测
slug: node-stream-finished-cleanup-abort-signal
summary: 实测 Node finished 监听器清理、Promise 版差异与中断信号监听。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-09-29'
publishedAt: '2026-09-29'
tags:
- nodejs
- stream
- finished
- abort-signal
---

Node.js 的 `node:stream` 提供两个常被混用的生命周期辅助函数：回调式 `finished` 用来在一个流「结束或出错」时收到一次通知，`addAbortSignal` 用来把 `AbortSignal` 的中止信号绑定到流销毁上，而在 Node.js v26.13.1（Windows）实测中，两者在「完成后监听器是否自动移除」和「错误对象长什么样」上都和很多人的第一直觉不一样，而且回调版 `finished` 与 `node:stream/promises` 里的 `finished` 对 `cleanup` 选项的处理并不相同。

先看最核心的回调版 `finished`：它向目标流注册 `end`、`finish`、`error`、`close` 四个监听器（在本机实测的 `PassThrough`、纯 `Writable` 和纯 `Readable` 上四个监听器增量均为 +1），并返回一个清理函数。它完成回调后**不会自动移除自己注册的监听器**——即便你传入选项对象把 `cleanup` 设为 true 也不会移除，因为回调版 `eos` 内部源码根本没有读取 `options.cleanup`！清理的唯一途径是你自己调用它返回的那个清理函数。另外成功回调的调用方式是 `callback.call(stream)`，也就是回调实参个数为 **0**（`arguments.length` 等于 0，第一个参数 `err` 是 `undefined` 而不是 `null`），而 `this` 指向流本身；只有出错时才会以 1 个实参调用并传入原始 Error 实例。

真正自己实现了 `cleanup` 选项的是 Promise 版的 `node:stream/promises.finished`：源码里先判断 `opts.cleanup` 并用 `validateBoolean` 校验必须是布尔值（传字符串会**同步**抛 `TypeError`，错误码 `ERR_INVALID_ARG_TYPE`），然后在内部回调里先调用 `cleanup()` 再 `resolve()` 或 `reject(err)`。所以给 Promise 版传 `cleanup` 为 true 时，等你的 `await` 或 `then` 接着往下走时，四个监听器增量已经回到 0（成功 resolve 与失败 reject 两条路径都会清干净）；不传或传 false 时监听器则保留为 +1，默认 resolve 值是 `undefined`。

`addAbortSignal` 的行为又是另一套：它返回的就是传入的流对象本身，在中止信号上挂一个 `abort` 监听器，并在流内部通过 `eos` 挂上监听器。默认调用 `controller.abort()` 后，流被 `destroy` 并触发 `error`，收到的错误是新建的 `AbortError` 实例（`name` 为 `AbortError`、`code` 为 `ABORT_ERR`、消息为 `The operation was aborted`），`cause` 属性里才是 `signal.reason`（默认情况下这个 `cause` 是一个 `DOMException`，自定义 `abort` 原因时 `cause` 就是你传进去的原对象而错误本身并不是同一个实例）。好消息是信号上的 `abort` 监听器在正常结束、出错销毁和中止三种情况下都会被自动移除（用 `node:events` 的 `getEventListeners` 实测增量回到 0），不会在长期复用的信号上累积泄漏。

## 操作与核心参数

下面这段核心代码全部使用纯内存流（`PassThrough` 与自定义 `Duplex`），不读写任何文件、不打开网络端口，完整演示：回调式 `finished` 的监听器挂载与返回清理函数、手动调用前后监听器计数对比；回调版与 Promise 版 `cleanup` 选项的相反行为；Promise 版 `cleanup` 开启时成功与失败两种路径的监听器清零；`Duplex` 上 `readable` 设为 false 时只等写侧完成的差异；`finished` 自身的 `signal` 选项中止回调但不销毁流的特性；以及 `addAbortSignal` 的默认中止错误、自定义原因放入 `cause` 和正常结束后信号监听器自动清理。

代码把所有用到的流统一放进数组追踪，在最外层 `finally` 中循环调用 `destroy()` 确保没有任何句柄残留；每个异步等待都用带 `try/finally clearTimeout` 语义的 `Promise.race` 超时兜底（2 秒上限），预期会 reject 的 Promise 立即通过 `.then(onOk, onErr)` 转成结果对象避免任何 unhandled rejection。把代码保存为 `stream_core.mjs` 后用 `node stream_core.mjs` 运行即可，所有输出标签与值均为纯 ASCII。

```javascript
import { PassThrough, Duplex, finished, addAbortSignal } from 'node:stream';
import { finished as finishedP } from 'node:stream/promises';
import { getEventListeners } from 'node:events';

const streams = [];
const track = (s) => { streams.push(s); return s; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p, ms, label) => {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Timeout waiting ' + label)), ms);
  });
  return Promise.race([Promise.resolve(p), guard]).finally(() => clearTimeout(timer));
};
const settle = (p) => Promise.resolve(p).then((v) => ({ ok: true, v }), (e) => ({ ok: false, e }));
const errCount = (s) => s.listenerCount('error');
const mkDuplex = () => new Duplex({ read() {}, write(c, e, cb) { cb(); } });

try {
  {
    const s = track(new PassThrough());
    const before = errCount(s);
    let cbArgsLen = -1;
    let cleanupFn = null;
    const cbDone = new Promise((resolve) => {
      cleanupFn = finished(s, (...args) => { cbArgsLen = args.length; resolve(); });
    });
    const duringDelta = errCount(s) - before;
    s.on('data', () => {});
    s.end('hello');
    await withTimeout(cbDone, 2000, 'callback finished');
    await withTimeout(sleep(20), 2000, 'settle');
    const afterDoneDelta = errCount(s) - before;
    cleanupFn();
    const afterManualCleanupDelta = errCount(s) - before;
    console.log('callback_form_error_listener_delta_during =', duringDelta);
    console.log('callback_form_error_listener_delta_after_done =', afterDoneDelta);
    console.log('callback_form_error_listener_delta_after_manual_clean =', afterManualCleanupDelta);
    console.log('callback_form_success_arguments_length =', cbArgsLen);
    console.log('callback_form_return_type_is_function =', typeof cleanupFn === 'function');
  }

  {
    const sc = track(new PassThrough());
    const b1 = errCount(sc);
    let cbCleanupFn = null;
    const pCb = new Promise((resolve) => {
      cbCleanupFn = finished(sc, { cleanup: true }, () => resolve());
    });
    sc.end('x');
    sc.resume();
    await withTimeout(pCb, 2000, 'cb cleanup true');
    await withTimeout(sleep(20), 2000, 'cb cleanup true settle');
    const deltaBeforeManual = errCount(sc) - b1;
    cbCleanupFn();
    console.log('callback_form_cleanup_true_delta_before_manual =', deltaBeforeManual);
    console.log('callback_form_cleanup_true_delta_after_manual =', errCount(sc) - b1);
  }

  {
    const spDef = track(new PassThrough());
    const bDef = errCount(spDef);
    const pDef = finishedP(spDef);
    spDef.end('a');
    spDef.resume();
    const valDef = await withTimeout(pDef, 2000, 'promise default');
    await withTimeout(sleep(20), 2000, 'promise default settle');
    console.log('promise_default_resolve_is_undefined =', valDef === undefined);
    console.log('promise_default_error_listener_delta_after =', errCount(spDef) - bDef);

    const spClean = track(new PassThrough());
    const bClean = errCount(spClean);
    const pClean = finishedP(spClean, { cleanup: true });
    spClean.end('b');
    spClean.resume();
    await withTimeout(pClean, 2000, 'promise cleanup true');
    await withTimeout(sleep(10), 2000, 'promise cleanup settle');
    console.log('promise_cleanup_true_listeners_removed_after =', errCount(spClean) - bClean);

    const sErr = track(new PassThrough());
    const bErr = errCount(sErr);
    const myErr = new Error('demo-fail');
    const pErr = settle(finishedP(sErr, { cleanup: true }));
    sErr.destroy(myErr);
    const rErr = await withTimeout(pErr, 2000, 'promise cleanup reject');
    console.log('promise_cleanup_true_rejects_same_error =', !rErr.ok && rErr.e === myErr);
    console.log('promise_cleanup_true_error_listener_delta_after_reject =', errCount(sErr) - bErr);
  }

  {
    const d = track(mkDuplex());
    let noReadState = 'pending';
    let defState = 'pending';
    finishedP(d, { readable: false }).then(() => { noReadState = 'resolved'; }, () => { noReadState = 'rejected'; });
    finishedP(d).then(() => { defState = 'resolved'; }, () => { defState = 'rejected'; });
    d.end();
    await withTimeout(sleep(50), 2000, 'duplex after end');
    console.log('duplex_readable_false_state_after_end =', noReadState);
    console.log('duplex_default_state_after_end_only =', defState);
    d.push(null);
    d.resume();
    await withTimeout(sleep(50), 2000, 'duplex after push null');
    console.log('duplex_default_after_push_null =', defState);
  }

  {
    const sSig = track(new PassThrough());
    const acFin = new AbortController();
    const sigBase1 = getEventListeners(acFin.signal, 'abort').length;
    const bSig = errCount(sSig);
    const pFinSig = new Promise((resolve) => {
      finished(sSig, { signal: acFin.signal }, (err) => resolve({ name: err?.name, code: err?.code, cause: err?.cause }));
    });
    acFin.abort('reason-x');
    const infoFin = await withTimeout(pFinSig, 2000, 'finished options.signal');
    await withTimeout(sleep(20), 2000, 'finished signal settle');
    console.log('finished_option_signal_err_name =', infoFin.name);
    console.log('finished_option_signal_err_code =', infoFin.code);
    console.log('finished_option_signal_err_cause =', infoFin.cause);
    console.log('finished_option_signal_keeps_stream_alive_and_cleans_listeners =', !sSig.destroyed && (errCount(sSig) - bSig) === 0 && (getEventListeners(acFin.signal, 'abort').length - sigBase1) === 0);
  }

  {
    const s = track(new PassThrough());
    const ac = new AbortController();
    const sigBase = getEventListeners(ac.signal, 'abort').length;
    const ret = addAbortSignal(ac.signal, s);
    const sigDuring = getEventListeners(ac.signal, 'abort').length - sigBase;
    const errP = new Promise((r) => s.once('error', r));
    ac.abort();
    const err = await withTimeout(errP, 2000, 'addAbortSignal error');
    await withTimeout(sleep(20), 2000, 'addAbortSignal settle');
    const sigAfter = getEventListeners(ac.signal, 'abort').length - sigBase;
    console.log('add_abort_signal_returns_same_stream =', ret === s);
    console.log('add_abort_signal_signal_listener_delta_during =', sigDuring);
    console.log('add_abort_signal_signal_listener_delta_after_abort =', sigAfter);
    console.log('add_abort_signal_err_name =', err?.name);
    console.log('add_abort_signal_err_code =', err?.code);
    console.log('add_abort_signal_err_cause_ctor =', err?.cause?.constructor?.name);
    console.log('add_abort_signal_stream_destroyed =', s.destroyed);

    const s2 = track(new PassThrough());
    const ac2 = new AbortController();
    const customReason = new Error('custom-reason-demo');
    addAbortSignal(ac2.signal, s2);
    const errP2 = new Promise((r) => s2.once('error', r));
    ac2.abort(customReason);
    const err2 = await withTimeout(errP2, 2000, 'addAbortSignal custom');
    console.log('add_abort_signal_custom_reason_err_name =', err2?.name);
    console.log('add_abort_signal_custom_reason_cause_is_same =', err2?.cause === customReason);
    console.log('add_abort_signal_custom_reason_err_differs_from_reason =', err2 !== customReason);

    const s3 = track(new PassThrough());
    const ac3 = new AbortController();
    const sigBase3 = getEventListeners(ac3.signal, 'abort').length;
    addAbortSignal(ac3.signal, s3);
    const closeP = new Promise((r) => s3.once('close', r));
    s3.end('ok');
    s3.resume();
    await withTimeout(closeP, 2000, 's3 close');
    await withTimeout(sleep(20), 2000, 's3 settle');
    const sigAfterNormal = getEventListeners(ac3.signal, 'abort').length - sigBase3;
    let lateErrors = 0;
    s3.on('error', () => { lateErrors += 1; });
    ac3.abort();
    await withTimeout(sleep(20), 2000, 'late abort');
    console.log('add_abort_signal_normal_end_signal_listener_delta =', sigAfterNormal);
    console.log('add_abort_signal_late_abort_error_count =', lateErrors);
  }
} finally {
  for (const s of streams) s.destroy();
}
```

| 使用建议 | 本机 v26.13.1 实测行为 | 使用建议 |
|---|---|---|
| 回调版 `finished(stream, cb)` | 挂 `end`、`finish`、`error`、`close` 四个监听器并返回清理函数；完成后监听器保留 | 把返回的函数存下来，完成处理或不需要等待时主动调用一次清理监听器 |
| 回调版的 `cleanup` 选项 | 完全不读取也不校验该选项，传 true 或字符串都不会自动清理监听器 | 不要指望回调版写 `cleanup` 自动清理；需要自动清理改用 Promise 版或手动调返回函数 |
| Promise 版 `finished(stream, opts)` | 返回 Promise，成功 resolve 值为 undefined；`cleanup` 为 true 时在 settle 前先调内部清理函数 | 需要完成后自动摘除监听器时优先用 Promise 版并开启 `cleanup` |
| `readable` 与 `writable` 子集选项 | 在 Duplex 上设 `readable` 为 false 后写侧结束即完成；设 `writable` 为 false 后读侧结束即完成 | 只关心半侧关闭的协议（如写端关流后还要读响应）用该选项避免永久等待对端 |
| `finished` 自身的 `signal` 选项 | 信号中止时清理 `finished` 监听器并以 `AbortError` 调回调，但**不会**销毁流本身 | 只想取消等待不想杀流时用这个选项；回调里若继续用流自己决定后续处理 |
| `addAbortSignal(signal, stream)` | 返回原流对象；中止时销毁流并抛 `AbortError`（`code` 为 `ABORT_ERR`），原原因放在 `cause` 中 | 挂接前流已有业务错误处理监听；捕获 `error` 时看 `cause` 区分业务原因 |

## 长期运行的服务里监听器累积与取消请求后流状态错乱排查

想象你在写一个长时间运行的 Node.js 数据转发或代理服务：每来一批数据就创建几个内存转换流（比如 `PassThrough` 或自定义变换流），用 `finished` 监听完成状态以便释放外部资源，同时希望客户端取消请求时通过 `AbortController` 把相关流一起停掉。压测跑上几千轮后，进程开始打印 `MaxListenersExceededWarning`（某个流或复用的 `AbortSignal` 上监听器数量超标），或者在流早已正常结束之后一调用 `abort()` 就冒出意料之外的 `AbortError`。这个主题最值钱的就是分清下面几种容易混淆的行为。

第一种典型误解来自「我明明给 `finished` 传了 `{ cleanup: true }`，为什么流上的 `error` 监听器还没走」。本机实测回调版 `finished` 在默认参数、传 `{ cleanup: true }` 两种写法下行为一模一样：调用时往流上多加 4 个监听器（`error`、`close`、`end`、`finish` 各 +1），回调触发后这 4 个增量仍然是 +1；只有把 `finished` 的返回值（一个函数）调一下，这 4 个增量才会全部归 0。而 `node:stream/promises` 的 `finished` 是你写 `await finished(s)` 时返回 Promise 的版本——它的源码专门处理了 `opts.cleanup`，在 resolve 之前就把 `eos` 的清理函数执行了。很多开发者从博客或旧代码里看到「`finished` 的 `cleanup` 选项」四个字，没分清自己 import 的是 `node:stream` 还是 `node:stream/promises`，于是写出「传了 true 却完全没生效」的代码。另外 Promise 版如果传了非布尔值（比如字符串），会在函数调用当场同步抛 `ERR_INVALID_ARG_TYPE`，而不是等 Promise reject——用 `try/catch` 包住同步调用才能拦住。

第二种误解是「`finished` 的回调第一个参数肯定是个错误对象或 `null`」。实测在 Node v26.13.1 上正常成功时 `finished` 是执行 `callback.call(stream)`，也就是**一个参数都不传**（`arguments.length` 等于 0）：如果你给回调第一个参数写了默认参数值表达式，成功时 `err` 会拿到默认值而不是报错，但如果你用「严格等于 `null`」的条件分支判断「成功」，条件永远不成立（因为 `err` 是 `undefined`）！出错时才会传 1 个参数，而且传进来的就是流原始触发的那个 Error 实例（`err` 与 `myErr` 严格相等的结果为 true）。Promise 版成功时 `await finishedP(s)` 的返回值是 `undefined`，失败时 reject 的也是同一个原始 Error 实例。

第三种混淆是把 `finished` 的 `signal` 选项和 `addAbortSignal` 当成同一件事。实测 `finished(s, { signal }, cb)` 在信号中止时：回调收到 `AbortError`（`code` 为 `ABORT_ERR`，`cause` 等于 `signal.reason`），`finished` 自己的流监听器和信号上的 `abort` 监听器都被清掉了，但**流本身没有被 destroy**（`s.destroyed` 仍是 false）。相反 `addAbortSignal(signal, s)` 的使命就是「信号一中止就销毁流」：它会主动 `stream.destroy(abortError)`，把流彻底关掉。如果你的业务是「取消上游读取但还想保留转换流做别的事」用前者；如果是「取消请求必须整条流链路作废」用后者。对于后者还要记住自定义中止原因并不会原样作为 `error` 事件抛出来——`ac.abort(myErr)` 触发后流发出的错误仍是新建的 `AbortError`（`err` 与 `myErr` 不是同一个实例），你的 `myErr` 被放在 `err.cause` 里（严格相等）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { PassThrough, Readable, Writable, finished, addAbortSignal } from 'node:stream';
import { finished as finishedP } from 'node:stream/promises';
import { getEventListeners } from 'node:events';

let unhandledCount = 0;
process.on('unhandledRejection', () => { unhandledCount += 1; });

const checks = {};
const test = async (name, fn) => {
  try { checks[name] = !!(await fn()); } catch { checks[name] = false; }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p, ms, tag) => {
  let t;
  return Promise.race([
    Promise.resolve(p),
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error('timeout:' + tag)), ms); }),
  ]).finally(() => clearTimeout(t));
};
const settle = (p) => Promise.resolve(p).then((v) => ({ ok: true, v }), (e) => ({ ok: false, e }));
const streamCounts = (s) => ({
  error: s.listenerCount('error'),
  close: s.listenerCount('close'),
  end: s.listenerCount('end'),
  finish: s.listenerCount('finish'),
});
const diffCounts = (a, b) => ({
  error: b.error - a.error,
  close: b.close - a.close,
  end: b.end - a.end,
  finish: b.finish - a.finish,
});
const allFour = (d, n) => d.error === n && d.close === n && d.end === n && d.finish === n;
const capSyncCode = (fn) => {
  try { fn(); return 'NO_ERR'; } catch (e) { return e.code || e.name; }
};

await test('finished_returns_cleanup_fn_attaches_four_listeners_manual_cancel_before_end', async () => {
  const s = new PassThrough();
  try {
    const base = streamCounts(s);
    let calls = 0;
    const cleanup = finished(s, () => { calls += 1; });
    const during = diffCounts(base, streamCounts(s));
    const retFn = typeof cleanup === 'function';
    cleanup();
    const afterClean = diffCounts(base, streamCounts(s));
    s.end('x');
    s.resume();
    await withTimeout(sleep(30), 2000, 'manual cancel');
    const afterEnd = diffCounts(base, streamCounts(s));
    return retFn && allFour(during, 1) && allFour(afterClean, 0) && allFour(afterEnd, 0) && calls === 0;
  } finally {
    s.destroy();
  }
});

await test('finished_cleanup_true_option_ignored_listeners_stay_until_manual_cleanup', async () => {
  const s = new PassThrough();
  try {
    const base = streamCounts(s);
    let info = null;
    let cleanup = null;
    const doneP = new Promise((resolve) => {
      cleanup = finished(s, { cleanup: true }, function (...args) {
        info = { argsLen: args.length, errUndef: args[0] === undefined, errNull: args[0] === null, thisIsS: this === s, calls: (info?.calls || 0) + 1 };
        resolve();
      });
    });
    const during = diffCounts(base, streamCounts(s));
    let buf = '';
    s.on('data', (c) => { buf += c.toString(); });
    s.end('abc');
    await withTimeout(doneP, 2000, 'cb done');
    await withTimeout(sleep(20), 2000, 'settle');
    const after = diffCounts(base, streamCounts(s));
    cleanup();
    const afterManualClean = diffCounts(base, streamCounts(s));
    return allFour(during, 1) && allFour(after, 1) && allFour(afterManualClean, 0) && info.argsLen === 0 && info.errUndef === true
      && info.errNull === false && info.thisIsS === true && info.calls === 1 && buf === 'abc' && s.destroyed === true;
  } finally {
    s.destroy();
  }
});

await test('finished_default_two_arg_keeps_listeners_and_manual_cleanup_removes_all_four', async () => {
  const s = new PassThrough();
  try {
    const base = streamCounts(s);
    let cleanup = null;
    const doneP = new Promise((resolve) => {
      cleanup = finished(s, function (...args) { resolve({ argsLen: args.length }); });
    });
    const during = diffCounts(base, streamCounts(s));
    let text = '';
    s.on('data', (c) => { text += c.toString(); });
    s.end('hello');
    const r = await withTimeout(doneP, 2000, 'default two arg');
    await withTimeout(sleep(20), 2000, 'default settle');
    const afterFinish = diffCounts(base, streamCounts(s));
    const flagBeforeClean = { ...r };
    cleanup();
    const afterClean = diffCounts(base, streamCounts(s));
    return allFour(during, 1) && allFour(afterFinish, 1) && allFour(afterClean, 0)
      && flagBeforeClean.argsLen === 0 && text === 'hello'
      && s.writableFinished === true && s.readableEnded === true && s.destroyed === true;
  } finally {
    s.destroy();
  }
});

await test('finished_on_error_passes_same_error_one_arg_and_keeps_listeners_until_cleanup', async () => {
  const s = new PassThrough();
  try {
    const myErr = new Error('custom-boom-err');
    myErr.code = 'E_CUSTOM_BOOM';
    const base = streamCounts(s);
    let info = null;
    const doneP = new Promise((resolve) => {
      finished(s, function (err) {
        info = { argsLen: arguments.length, same: err === myErr, code: err.code, thisIsS: this === s };
        resolve();
      });
    });
    s.destroy(myErr);
    await withTimeout(doneP, 2000, 'err cb');
    await withTimeout(sleep(20), 2000, 'err settle');
    const after = diffCounts(base, streamCounts(s));
    return info.argsLen === 1 && info.same === true && info.code === 'E_CUSTOM_BOOM' && info.thisIsS === true && allFour(after, 1) && s.destroyed === true;
  } finally {
    s.destroy();
  }
});

await test('promises_finished_returns_promise_resolves_undefined_keeps_listeners', async () => {
  const s = new PassThrough();
  try {
    const base = streamCounts(s);
    const p = finishedP(s);
    const isPromise = p instanceof Promise && typeof p.then === 'function';
    const during = diffCounts(base, streamCounts(s));
    let data = '';
    s.on('data', (c) => { data += c.toString(); });
    s.end('hi');
    const val = await withTimeout(p, 2000, 'finishedP');
    await withTimeout(sleep(10), 2000, 'finishedP settle');
    const after = diffCounts(base, streamCounts(s));
    return isPromise && val === undefined && data === 'hi' && allFour(during, 1) && allFour(after, 1) && s.destroyed === true;
  } finally {
    s.destroy();
  }
});

await test('promises_finished_rejects_with_exact_same_error_instance', async () => {
  const s = new PassThrough();
  try {
    const myErr = new Error('promise-fail');
    const p = settle(finishedP(s));
    s.destroy(myErr);
    const r = await withTimeout(p, 2000, 'finishedP reject');
    return r.ok === false && r.e === myErr && r.e.message === 'promise-fail';
  } finally {
    s.destroy();
  }
});

await test('finished_on_pure_writable_and_pure_readable_listener_set_and_completion', async () => {
  const w = new Writable({ write(c, e, cb) { cb(); } });
  try {
    const wb = streamCounts(w);
    let wInfo = null;
    const wDone = new Promise((resolve) => {
      finished(w, function (...args) { wInfo = { argsLen: args.length, thisIsW: this === w }; resolve(); });
    });
    const wDuring = diffCounts(wb, streamCounts(w));
    w.end('w-data');
    await withTimeout(wDone, 2000, 'writable done');
    await withTimeout(sleep(10), 2000, 'writable settle');
    const wAfter = diffCounts(wb, streamCounts(w));
    const wOk = allFour(wDuring, 1) && allFour(wAfter, 1) && wInfo.argsLen === 0 && wInfo.thisIsW && w.writableFinished === true;

    const r = Readable.from(['r1', 'r2']);
    try {
      const rb = streamCounts(r);
      const rp = finishedP(r);
      const rDuring = diffCounts(rb, streamCounts(r));
      let out = '';
      r.on('data', (c) => { out += c.toString(); });
      const rVal = await withTimeout(rp, 2000, 'readable done');
      await withTimeout(sleep(10), 2000, 'readable settle');
      const rAfter = diffCounts(rb, streamCounts(r));
      return wOk && rVal === undefined && out === 'r1r2' && allFour(rDuring, 1) && allFour(rAfter, 1);
    } finally {
      r.destroy();
    }
  } finally {
    w.destroy();
  }
});

await test('finished_error_false_skips_error_listener_and_signal_option_aborts_callback_only', async () => {
  const s1 = new PassThrough();
  try {
    const b1 = streamCounts(s1);
    const c1 = finished(s1, { error: false }, () => {});
    const d1 = diffCounts(b1, streamCounts(s1));
    c1();
    const d1After = diffCounts(b1, streamCounts(s1));
    const part1 = d1.error === 0 && d1.close === 1 && d1.end === 1 && d1.finish === 1 && allFour(d1After, 0);

    const s2 = new PassThrough();
    try {
      const ac = new AbortController();
      const sigBase = getEventListeners(ac.signal, 'abort').length;
      const b2 = streamCounts(s2);
      let cbInfo = null;
      const cbDone = new Promise((resolve) => {
        finished(s2, { signal: ac.signal }, function (err) {
          cbInfo = { name: err?.name, code: err?.code, cause: err?.cause, argsLen: arguments.length };
          resolve();
        });
      });
      const sigMid = getEventListeners(ac.signal, 'abort').length - sigBase;
      const sMid = diffCounts(b2, streamCounts(s2));
      ac.abort('opt-abort-reason');
      await withTimeout(cbDone, 2000, 'finished signal abort');
      await withTimeout(sleep(20), 2000, 'finished signal settle');
      const sigAfter = getEventListeners(ac.signal, 'abort').length - sigBase;
      const sAfter = diffCounts(b2, streamCounts(s2));
      const part2 = sigMid === 1 && allFour(sMid, 1) && cbInfo.name === 'AbortError' && cbInfo.code === 'ABORT_ERR'
        && cbInfo.cause === 'opt-abort-reason' && cbInfo.argsLen === 1 && s2.destroyed === false
        && sigAfter === 0 && allFour(sAfter, 0);
      return part1 && part2;
    } finally {
      s2.destroy();
    }
  } finally {
    s1.destroy();
  }
});

await test('finished_invalid_args_exact_codes_and_late_on_closed_stream_nexttick_zero_args', async () => {
  const codeNonStream = capSyncCode(() => finished({}, () => {}));
  const sTmp1 = new PassThrough(), sTmp2 = new PassThrough(), sTmp3 = new PassThrough();
  try {
    const codeBadCb = capSyncCode(() => finished(sTmp1, {}));
    const codeBadOpt = capSyncCode(() => finished(sTmp2, 'bad-options', () => {}));
    const codeBadSig = capSyncCode(() => finished(sTmp3, { signal: 123 }, () => {}));
    if (codeNonStream !== 'ERR_INVALID_ARG_TYPE' || codeBadCb !== 'ERR_INVALID_ARG_TYPE'
      || codeBadOpt !== 'ERR_INVALID_ARG_TYPE' || codeBadSig !== 'ERR_INVALID_ARG_TYPE') return false;
  } finally {
    sTmp1.destroy(); sTmp2.destroy(); sTmp3.destroy();
  }

  const s = new PassThrough();
  try {
    const closeP = new Promise((r) => s.once('close', r));
    s.end('z');
    s.resume();
    await withTimeout(closeP, 2000, 'pre close');
    let syncFlag = true;
    let res = null;
    finished(s, function (...args) { res = { argsLen: args.length, syncFlag, thisIsS: this === s }; });
    const calledSynchronously = res !== null;
    syncFlag = false;
    await withTimeout(sleep(20), 2000, 'late nexttick');
    return codeNonStream === 'ERR_INVALID_ARG_TYPE' && calledSynchronously === false
      && res && res.argsLen === 0 && res.syncFlag === false && res.thisIsS === true;
  } finally {
    s.destroy();
  }
});

await test('add_abort_signal_identity_listener_count_default_abort_error_and_signal_cleanup', async () => {
  const s = new PassThrough();
  try {
    const ac = new AbortController();
    const sigBase = getEventListeners(ac.signal, 'abort').length;
    const ret = addAbortSignal(ac.signal, s);
    const sigMid = getEventListeners(ac.signal, 'abort').length - sigBase;
    const errListenerByAbortSig = s.listenerCount('error');
    const errP = new Promise((r) => s.once('error', r));
    ac.abort();
    const err = await withTimeout(errP, 2000, 'abort err');
    await withTimeout(sleep(20), 2000, 'abort settle');
    const sigAfter = getEventListeners(ac.signal, 'abort').length - sigBase;
    return ret === s && sigMid === 1 && errListenerByAbortSig === 1 && s.listenerCount('error') === 1
      && err?.name === 'AbortError' && err?.code === 'ABORT_ERR' && err?.constructor?.name === 'AbortError'
      && err?.message === 'The operation was aborted'
      && err?.cause?.constructor?.name === 'DOMException' && err?.cause?.name === 'AbortError'
      && s.destroyed === true && s.closed === true && ac.signal.aborted === true && sigAfter === 0;
  } finally {
    s.destroy();
  }
});

if (Object.keys(checks).length !== 10) throw new Error('Expected 10 keys, got ' + Object.keys(checks).length);
if (unhandledCount !== 0) throw new Error('Unhandled rejections observed: ' + unhandledCount);
for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
finished_returns_cleanup_fn_attaches_four_listeners_manual_cancel_before_end=true
finished_cleanup_true_option_ignored_listeners_stay_until_manual_cleanup=true
finished_default_two_arg_keeps_listeners_and_manual_cleanup_removes_all_four=true
finished_on_error_passes_same_error_one_arg_and_keeps_listeners_until_cleanup=true
promises_finished_returns_promise_resolves_undefined_keeps_listeners=true
promises_finished_rejects_with_exact_same_error_instance=true
finished_on_pure_writable_and_pure_readable_listener_set_and_completion=true
finished_error_false_skips_error_listener_and_signal_option_aborts_callback_only=true
finished_invalid_args_exact_codes_and_late_on_closed_stream_nexttick_zero_args=true
add_abort_signal_identity_listener_count_default_abort_error_and_signal_cleanup=true
```

![Node.js 流 finished 与 addAbortSignal：监听器残留、自动清理与中止信号实测 终端实测输出截图](/images/node-stream-finished-cleanup-abort-signal-output.png)

基础脚本 10 个键全部为 true，下面按函数与机制分组解释每个键对应的真实观测值：

- 回调版 `finished` 的监听器生命周期：`finished_returns_cleanup_fn_attaches_four_listeners_manual_cancel_before_end` 确认返回值是函数类型、挂载期间 `error`/`close`/`end`/`finish` 四个监听器增量都为 1，在流结束前手动调用一次返回函数后增量立刻归零，随后流正常结束回调一次也没有触发（计数保持 0，证明手动清理同时把内部回调换成了空操作）；`finished_cleanup_true_option_ignored_listeners_stay_until_manual_cleanup` 在回调版传 `cleanup` 为 true，证明成功回调在流销毁后只执行一次、实参个数为 0、`err` 是 `undefined` 而非 `null`、`this` 是流本身，回调后四个监听器增量仍为 1，手动调返回清理函数后才全部变 0；`finished_default_two_arg_keeps_listeners_and_manual_cleanup_removes_all_four` 用两参数默认调用重复验证保留到手动清理的规律，并核对流结束时 `writableFinished`、`readableEnded` 与 `destroyed` 全为 true。
- 出错回调与 Promise 版默认行为：`finished_on_error_passes_same_error_one_arg_and_keeps_listeners_until_cleanup` 给流 `destroy` 一个带自定义 `code` 的 Error，回调收到实参个数 1、错误对象与原始实例严格相等、`code` 精确匹配、`this` 为流，出错后默认监听器增量同样保留为 1（未自动移除）；`promises_finished_returns_promise_resolves_undefined_keeps_listeners` 确认 `stream/promises` 的 `finished` 返回原生 Promise 实例、成功 resolve 值与 `undefined` 严格相等、数据读取完整为预期文本，且默认情况下监听器增量在 Promise resolve 后仍为 1；`promises_finished_rejects_with_exact_same_error_instance` 验证 Promise 版失败 reject 的错误就是传入 `destroy` 的那个实例（没有包装成新 Error）。
- 纯单向流与选项细节：`finished_on_pure_writable_and_pure_readable_listener_set_and_completion` 分别测纯 `Writable` 和 `Readable.from`：两者在挂载时四个监听器增量都为 1（即便纯 `Writable` 也会挂上 `end` 监听器，回调照样 0 实参触发、`writableFinished` 为 true），`Readable` 消费数据后 Promise resolve 为 `undefined` 且监听器保留；`finished_error_false_skips_error_listener_and_signal_option_aborts_callback_only` 验证前半段 `error` 选项为 false 时不挂 `error` 监听器（`error` 增量为 0，其余三个为 1）且返回函数能把这三个也清到 0，后半段测试 `finished` 自身的 `signal` 选项：信号挂接时信号上 `abort` 监听器增量为 1、流上四个监听器增量为 1，`abort` 后回调收到 `name` 为 `AbortError`、`code` 为 `ABORT_ERR`、`cause` 等于传入字符串 reason，并且信号监听器增量归 0、流监听器增量全部归 0，而流本身 `destroyed` 仍为 false（未被销毁）；`finished_invalid_args_exact_codes_and_late_on_closed_stream_nexttick_zero_args` 核对非流对象、缺回调、字符串 options、非法 `options.signal` 四种错误参数全部同步抛出 `code` 为 `ERR_INVALID_ARG_TYPE` 的 `TypeError`，并验证流已关闭后再挂 `finished` 时回调不同步执行（调用后立刻看仍未触发），而是在随后的异步 tick 触发且实参个数为 0、`this` 为流。
- `addAbortSignal` 基本契约：`add_abort_signal_identity_listener_count_default_abort_error_and_signal_cleanup` 验证返回值与流严格相等、挂接后信号上 `abort` 监听器增量为 1、流自身 `error` 监听器已被内部加上 1 个、默认 `abort()` 后收到错误的构造函数名与 `name` 都是 `AbortError`、`code` 为 `ABORT_ERR`、消息为 `The operation was aborted`、`cause` 是 `name` 为 `AbortError` 的 `DOMException`，以及流 `destroyed` 与 `closed` 均为 true、信号监听器增量归 0（一次性 `once` 用户监听器触发后移除，内部那个 `error` 监听器仍在计数为 1）。

## 常见报错与排查对照

处理 `finished` 与 `addAbortSignal` 的问题时，先区分你用的是 `node:stream` 还是 `node:stream/promises`，再看错误是流原始错误、`finished` 生成的中止错误还是信号原因包装错误。常见现象对照如下：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 传了 `cleanup` 为 true，回调后流上监听器数量仍没减少 | 用了 `node:stream` 的回调式 `finished`，它不读取 `cleanup` 选项；或没调用返回的清理函数 | 把 `finished` 返回的函数保存下来并在处理完主动调用，或改用 `node:stream/promises` 的 `finished` |
| 判断首参严格等于 null 的成功分支永远进不去 | 成功时 `finished` 用 0 个参数调用回调，第一个参数值是 `undefined` 而不是 `null` | 改为判断首参等于 `undefined`、按实参个数判断或直接检查 `arguments.length` |
| 信号 `abort` 后流销毁了，但没按预期收到自定义 Error 实例 | `addAbortSignal` 统一抛新建 `AbortError`，自定义原因放在错误的 `cause` 属性里 | 检查错误的 `name`/`code` 判断中止，并在需要业务原因时读取 `err.cause`（可能为 Error 或 DOMException） |
| 用 `addAbortSignal` 后以为取消等待不会断流，结果流提前关了 | `addAbortSignal` 的设计目标就是中止时销毁流；不想销毁流的是 `finished` 的 `signal` 选项 | 只想中止 `finished` 回调等待而不销毁流时改用 `finished(stream, { signal }, cb)` |
| 流报错前没挂 `error` 监听，调用 `destroy(err)` 后进程直接崩溃退出 | Node 流在没有 `error` 监听器时收到错误事件会按未捕获异常抛出（`addAbortSignal` 内部虽挂 1 个，但手动先销毁再监听顺序易错） | 在 `destroy(err)` 之前先挂好 `error` 监听或 `finished`（`error` 选项默认开启），确保错误事件总有人接收 |
| 给 `addAbortSignal` 传 `null` 信号或普通对象时报错行为不一致 | 传 `null` 时内部执行属性 `in` 运算直接抛原生 `TypeError`（无 `ERR_INVALID_ARG_TYPE` 码），传普通对象 `{}` 才由参数校验抛带码错误 | 调用前用 `signal instanceof AbortSignal` 显式校验信号，并对参数错误码做兼容处理 |

## 进阶实测：Duplex 半侧完成、已出错流补挂回调与多次注册独立清理

进阶脚本深入基础篇之外的高阶与异常边界：用自定义读写互不影响的 `Duplex`（`read` 空实现、`write` 立即回调）精确验证 `readable` 与 `writable` 两个子集开关在回调版和 Promise 版上的一致效果；验证在流完成前调用返回清理函数且连续调用两次（幂等性）后回调是否被彻底取消；确认 Promise 版 `cleanup` 在 reject 路径和同步参数校验上的精确行为；测量同一流上挂两个 `finished` 实例时监听器叠加与各自独立清理。

后半部分专门压测状态时机边界：流已经因错误关闭之后再补挂 `finished` 时它额外加的 `nop` 错误监听器与 nextTick 回调、自定义中止原因在 `addAbortSignal` 中的 `cause` 映射、正常结束与业务错误销毁两条路径后 `AbortSignal` 上监听器计数（用 `node:events` 的 `getEventListeners` 精确计数）以及晚到的 `abort()` 是否产生多余错误事件，还有已中止信号同步销毁流、已结束流补挂 `addAbortSignal` 后监听器延迟回收，以及 `addAbortSignal` 对 `null` 与 `{}` 等不同非法参数抛出的错误码差异。全部流在 `finally` 中统一销毁，脚本末尾还断言整个运行过程 `unhandledRejection` 计数为 0。

```javascript
import { PassThrough, Duplex, finished, addAbortSignal } from 'node:stream';
import { finished as finishedP } from 'node:stream/promises';
import { getEventListeners } from 'node:events';

let unhandledCount = 0;
process.on('unhandledRejection', () => { unhandledCount += 1; });

const checks = {};
const test = async (name, fn) => {
  try { checks[name] = !!(await fn()); } catch { checks[name] = false; }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p, ms, tag) => {
  let t;
  return Promise.race([
    Promise.resolve(p),
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error('timeout:' + tag)), ms); }),
  ]).finally(() => clearTimeout(t));
};
const streamCounts = (s) => ({
  error: s.listenerCount('error'),
  close: s.listenerCount('close'),
  end: s.listenerCount('end'),
  finish: s.listenerCount('finish'),
});
const diffCounts = (a, b) => ({
  error: b.error - a.error,
  close: b.close - a.close,
  end: b.end - a.end,
  finish: b.finish - a.finish,
});
const allFour = (d, n) => d.error === n && d.close === n && d.end === n && d.finish === n;
const mkManualDuplex = () => new Duplex({
  read() {},
  write(chunk, enc, cb) { cb(); },
});
const capSyncCode = (fn) => {
  try { fn(); return 'NO_ERR'; } catch (e) { return e.code || e.name; }
};
const capSyncCodeSafe = capSyncCode;
const capSyncNameAndCode = (fn) => {
  try { fn(); return 'NO_ERR'; } catch (e) { return `${e.name}:${e.code}`; }
};

await test('duplex_readable_false_resolves_on_writable_end_while_default_stays_pending', async () => {
  const d = mkManualDuplex();
  try {
    let cbNoRead = 'pending', pNoRead = 'pending', pDef = 'pending';
    finished(d, { readable: false }, (err) => { cbNoRead = err === undefined ? 'resolved' : 'err'; });
    finishedP(d, { readable: false }).then(() => { pNoRead = 'resolved'; }, () => { pNoRead = 'rejected'; });
    finishedP(d).then(() => { pDef = 'resolved'; }, () => { pDef = 'rejected'; });
    d.end();
    await withTimeout(sleep(60), 2500, 'duplex after end');
    const mid = cbNoRead === 'resolved' && pNoRead === 'resolved' && pDef === 'pending';
    d.push(null);
    d.resume();
    await withTimeout(sleep(60), 2500, 'duplex after push null');
    return mid && cbNoRead === 'resolved' && pNoRead === 'resolved' && pDef === 'resolved';
  } finally {
    d.destroy();
  }
});

await test('duplex_writable_false_resolves_on_readable_end_while_default_stays_pending', async () => {
  const d = mkManualDuplex();
  try {
    let cbNoWrite = 'pending', pNoWrite = 'pending', pDef = 'pending';
    finished(d, { writable: false }, (err) => { cbNoWrite = err === undefined ? 'resolved' : 'err'; });
    finishedP(d, { writable: false }).then(() => { pNoWrite = 'resolved'; }, () => { pNoWrite = 'rejected'; });
    finishedP(d).then(() => { pDef = 'resolved'; }, () => { pDef = 'rejected'; });
    d.push(null);
    d.resume();
    await withTimeout(sleep(60), 2500, 'duplex after push null only');
    const mid = cbNoWrite === 'resolved' && pNoWrite === 'resolved' && pDef === 'pending';
    d.end();
    await withTimeout(sleep(60), 2500, 'duplex after end too');
    return mid && cbNoWrite === 'resolved' && pNoWrite === 'resolved' && pDef === 'resolved';
  } finally {
    d.destroy();
  }
});

await test('manual_cleanup_before_completion_cancels_callback_and_is_idempotent', async () => {
  const s = new PassThrough();
  try {
    const base = streamCounts(s);
    let calls = 0;
    const cleanup = finished(s, () => { calls += 1; });
    const during = diffCounts(base, streamCounts(s));
    cleanup();
    cleanup();
    const afterClean = diffCounts(base, streamCounts(s));
    s.end('payload');
    s.resume();
    await withTimeout(sleep(40), 2500, 'after cancelled end');
    const afterEnd = diffCounts(base, streamCounts(s));
    return allFour(during, 1) && allFour(afterClean, 0) && allFour(afterEnd, 0) && calls === 0 && s.destroyed === true;
  } finally {
    s.destroy();
  }
});

await test('promises_finished_cleanup_true_removes_listeners_and_validates_boolean_option', async () => {
  const s = new PassThrough();
  try {
    const base = streamCounts(s);
    const p = finishedP(s, { cleanup: true });
    const during = diffCounts(base, streamCounts(s));
    let text = '';
    s.on('data', (c) => { text += c.toString(); });
    s.end('promise-data');
    const val = await withTimeout(p, 2500, 'prom cleanup true');
    await withTimeout(sleep(10), 2500, 'prom settle');
    const after = diffCounts(base, streamCounts(s));
    const resolveOk = val === undefined && text === 'promise-data' && allFour(during, 1) && allFour(after, 0) && s.destroyed === true;
    if (!resolveOk) return false;

    const sErr = new PassThrough();
    try {
      const bErr = streamCounts(sErr);
      const myErr = new Error('promise-cleanup-err');
      let deltasInsideCatch = null;
      const pErr = finishedP(sErr, { cleanup: true }).then(
        () => { deltasInsideCatch = 'unexpected-resolve'; },
        (e) => { deltasInsideCatch = { same: e === myErr, d: diffCounts(bErr, streamCounts(sErr)) }; },
      );
      sErr.destroy(myErr);
      await withTimeout(pErr, 2500, 'prom cleanup true reject');
      const rejectOk = deltasInsideCatch && deltasInsideCatch.same === true && allFour(deltasInsideCatch.d, 0);

      const sOpt = new PassThrough();
      try {
        const sOpt2 = new PassThrough();
        try {
          const promBadThrowsSync = capSyncCodeSafe(() => finishedP(sOpt, { cleanup: 'yes' })) === 'ERR_INVALID_ARG_TYPE';
          let cbCleanupFn = null;
          const cbAccepted = (() => {
            try { cbCleanupFn = finished(sOpt2, { cleanup: 'yes' }, () => {}); return typeof cbCleanupFn === 'function'; }
            catch { return false; }
          })();
          const cbListenersBeforeManual = sOpt2.listenerCount('error');
          if (cbCleanupFn) cbCleanupFn();
          const cbListenersAfterManual = sOpt2.listenerCount('error');
          return rejectOk && promBadThrowsSync && cbAccepted && cbListenersBeforeManual === 1 && cbListenersAfterManual === 0;
        } finally {
          sOpt2.destroy();
        }
      } finally {
        sOpt.destroy();
      }
    } finally {
      sErr.destroy();
    }
  } finally {
    s.destroy();
  }
});

await test('two_finished_registrations_independent_cleanup_removes_only_its_own', async () => {
  const s = new PassThrough();
  try {
    const base = streamCounts(s);
    let aCount = 0, bCount = 0;
    const cleanA = finished(s, function (...args) { if (args.length === 0 && this === s) aCount += 1; });
    const cleanB = finished(s, function (...args) { if (args.length === 0 && this === s) bCount += 1; });
    const during = diffCounts(base, streamCounts(s));
    s.end('both');
    s.resume();
    await withTimeout(new Promise((r) => s.once('close', r)), 2500, 'both close');
    await withTimeout(sleep(20), 2500, 'both settle');
    const afterBoth = diffCounts(base, streamCounts(s));
    cleanA();
    const afterCleanA = diffCounts(base, streamCounts(s));
    cleanB();
    const afterCleanB = diffCounts(base, streamCounts(s));
    return allFour(during, 2) && allFour(afterBoth, 2) && allFour(afterCleanA, 1) && allFour(afterCleanB, 0)
      && aCount === 1 && bCount === 1;
  } finally {
    s.destroy();
  }
});

await test('late_finished_on_already_errored_stream_adds_nop_error_listener_nexttick_exact_err', async () => {
  const s = new PassThrough();
  const noopKeep = () => {};
  s.on('error', noopKeep);
  try {
    const e0 = new Error('early-err-123');
    const closeP = new Promise((r) => s.once('close', r));
    s.destroy(e0);
    await withTimeout(closeP, 2500, 'early error close');
    const beforeAttach = s.listenerCount('error');
    let res = null;
    let syncFlag = true;
    const cleanup = finished(s, function (err) {
      res = { argsLen: arguments.length, same: err === e0, thisIsS: this === s, sawSyncFlagTrue: syncFlag };
    });
    const duringDelta = s.listenerCount('error') - beforeAttach;
    const calledSync = res !== null;
    syncFlag = false;
    await withTimeout(sleep(20), 2500, 'late errored cb');
    const afterCbDelta = s.listenerCount('error') - beforeAttach;
    cleanup();
    const afterCleanDelta = s.listenerCount('error') - beforeAttach;
    return duringDelta === 1 && calledSync === false && afterCbDelta === 1 && afterCleanDelta === 0
      && res !== null && res.argsLen === 1 && res.same === true && res.thisIsS === true
      && res.sawSyncFlagTrue === false && s.listenerCount('error') >= 1;
  } finally {
    s.removeListener('error', noopKeep);
    s.destroy();
  }
});

await test('add_abort_signal_custom_reason_wrapped_in_cause_fresh_abort_error_instance', async () => {
  const s = new PassThrough();
  try {
    const ac = new AbortController();
    const myReason = new Error('custom-why-adv');
    const sigBase = getEventListeners(ac.signal, 'abort').length;
    addAbortSignal(ac.signal, s);
    const sigMid = getEventListeners(ac.signal, 'abort').length - sigBase;
    const errP = new Promise((r) => s.once('error', r));
    ac.abort(myReason);
    const err = await withTimeout(errP, 2500, 'custom abort');
    await withTimeout(sleep(20), 2500, 'custom abort settle');
    const sigAfter = getEventListeners(ac.signal, 'abort').length - sigBase;
    return sigMid === 1 && sigAfter === 0 && err !== myReason && err?.name === 'AbortError'
      && err?.code === 'ABORT_ERR' && err?.message === 'The operation was aborted'
      && err?.cause === myReason && s.destroyed === true;
  } finally {
    s.destroy();
  }
});

await test('add_abort_signal_removes_signal_abort_listener_on_normal_end_and_on_error_destroy', async () => {
  const s1 = new PassThrough();
  try {
    const ac1 = new AbortController();
    const b1 = getEventListeners(ac1.signal, 'abort').length;
    addAbortSignal(ac1.signal, s1);
    const mid1 = getEventListeners(ac1.signal, 'abort').length - b1;
    const close1 = new Promise((r) => s1.once('close', r));
    s1.end('ok');
    s1.resume();
    await withTimeout(close1, 2500, 's1 close');
    await withTimeout(sleep(20), 2500, 's1 settle');
    const after1 = getEventListeners(ac1.signal, 'abort').length - b1;
    let lateErr1 = 0;
    const lateH1 = () => { lateErr1 += 1; };
    s1.on('error', lateH1);
    ac1.abort();
    await withTimeout(sleep(20), 2500, 'late abort 1');
    s1.removeListener('error', lateH1);
    const partA = mid1 === 1 && after1 === 0 && lateErr1 === 0;

    const s2 = new PassThrough();
    try {
      const ac2 = new AbortController();
      const b2 = getEventListeners(ac2.signal, 'abort').length;
      addAbortSignal(ac2.signal, s2);
      const bizErr = new Error('biz-fail-42');
      const errs = [];
      s2.on('error', (e) => errs.push(e));
      const close2 = new Promise((r) => s2.once('close', r));
      s2.destroy(bizErr);
      await withTimeout(close2, 2500, 's2 close');
      await withTimeout(sleep(20), 2500, 's2 settle');
      const midAfterErr = getEventListeners(ac2.signal, 'abort').length - b2;
      ac2.abort();
      await withTimeout(sleep(20), 2500, 'abort after biz err');
      const partB = midAfterErr === 0 && errs.length === 1 && errs[0] === bizErr;
      return partA && partB;
    } finally {
      s2.destroy();
    }
  } finally {
    s1.destroy();
  }
});

await test('add_abort_signal_already_aborted_signal_sync_destroy_async_error_zero_signal_listeners', async () => {
  const s = new PassThrough();
  try {
    const ac = new AbortController();
    ac.abort();
    const sigBase = getEventListeners(ac.signal, 'abort').length;
    const errP = new Promise((r) => s.once('error', r));
    const ret = addAbortSignal(ac.signal, s);
    const destroyedSync = s.destroyed;
    const sigRightAfterAttach = getEventListeners(ac.signal, 'abort').length - sigBase;
    const err = await withTimeout(errP, 2500, 'already aborted err');
    await withTimeout(sleep(20), 2500, 'already aborted settle');
    const sigFinal = getEventListeners(ac.signal, 'abort').length - sigBase;
    return ret === s && destroyedSync === true && sigRightAfterAttach === 0 && sigFinal === 0
      && err?.name === 'AbortError' && err?.code === 'ABORT_ERR' && err?.cause?.name === 'AbortError';
  } finally {
    s.destroy();
  }
});

await test('add_abort_signal_on_already_finished_stream_disposes_and_invalid_args_codes', async () => {
  const cNull = capSyncNameAndCode(() => addAbortSignal(null, new PassThrough()));
  const cObj = capSyncNameAndCode(() => addAbortSignal({}, new PassThrough()));
  const cUndef = capSyncNameAndCode(() => addAbortSignal(undefined, new PassThrough()));
  const cNum = capSyncNameAndCode(() => addAbortSignal(123, new PassThrough()));

  const s = new PassThrough();
  try {
    const closeP = new Promise((r) => s.once('close', r));
    s.end('done');
    s.resume();
    await withTimeout(closeP, 2500, 'already finished close');
    const ac = new AbortController();
    const sigBase = getEventListeners(ac.signal, 'abort').length;
    const ret = addAbortSignal(ac.signal, s);
    const imm = getEventListeners(ac.signal, 'abort').length - sigBase;
    await withTimeout(sleep(30), 2500, 'late attach cleanup');
    const later = getEventListeners(ac.signal, 'abort').length - sigBase;
    let lateErrs = 0;
    const h = () => { lateErrs += 1; };
    s.on('error', h);
    ac.abort();
    await withTimeout(sleep(20), 2500, 'late abort on done stream');
    s.removeListener('error', h);
    return cNull === 'TypeError:undefined' && cObj === 'TypeError:ERR_INVALID_ARG_TYPE'
      && cUndef === 'TypeError:ERR_INVALID_ARG_TYPE' && cNum === 'TypeError:ERR_INVALID_ARG_TYPE'
      && ret === s && imm === 1 && later === 0 && lateErrs === 0;
  } finally {
    s.destroy();
  }
});

if (Object.keys(checks).length !== 10) throw new Error('Expected 10 keys, got ' + Object.keys(checks).length);
if (unhandledCount !== 0) throw new Error('Unhandled rejections observed: ' + unhandledCount);
for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
duplex_readable_false_resolves_on_writable_end_while_default_stays_pending=true
duplex_writable_false_resolves_on_readable_end_while_default_stays_pending=true
manual_cleanup_before_completion_cancels_callback_and_is_idempotent=true
promises_finished_cleanup_true_removes_listeners_and_validates_boolean_option=true
two_finished_registrations_independent_cleanup_removes_only_its_own=true
late_finished_on_already_errored_stream_adds_nop_error_listener_nexttick_exact_err=true
add_abort_signal_custom_reason_wrapped_in_cause_fresh_abort_error_instance=true
add_abort_signal_removes_signal_abort_listener_on_normal_end_and_on_error_destroy=true
add_abort_signal_already_aborted_signal_sync_destroy_async_error_zero_signal_listeners=true
add_abort_signal_on_already_finished_stream_disposes_and_invalid_args_codes=true
```

进阶 10 个键全部输出 true，背后精确数值与源码机制对应如下：

- Duplex 半侧完成与清理函数取消语义：`duplex_readable_false_resolves_on_writable_end_while_default_stays_pending` 在读写状态可独立控制的自定义 `Duplex` 上只调 `end()`（写侧完成、读侧未推 `null`），60ms 后回调版与 Promise 版带 `readable` 为 false 的回调和 Promise 都已进入 `resolved`，而默认 `finishedP(d)` 仍处于 `pending`；等再执行 `push(null)` 并消费数据后默认版本才跟着变为 `resolved`。`duplex_writable_false_resolves_on_readable_end_while_default_stays_pending` 做完全对称的反向验证：只 `push(null)` 结束读侧而不结束写侧时，`writable` 为 false 的版本先完成、默认版本继续等待，直到再调 `end()` 才两边一起完成；`manual_cleanup_before_completion_cancels_callback_and_is_idempotent` 在流结束前连续调用两次返回的清理函数，确认监听器增量立刻全部归零、函数幂等无副作用，随后流正常结束并销毁后回调计数依然是 0（源码里清理函数直接把闭包变量 `callback` 替换为 `nop` 并摘除事件监听）；`promises_finished_cleanup_true_removes_listeners_and_validates_boolean_option` 固定 Promise 版的三项结论——`cleanup` 为 true 时成功 resolve 后四个监听器增量已经为 0，失败 reject 的 `.then` 拒绝回调里四个监听器增量也**已经是 0**（因为 `cleanup()` 在 `reject` 之前就执行了）且 reject 的就是同一个原始 Error 实例；非布尔 `cleanup` 值让 Promise 版在调用时同步抛 `ERR_INVALID_ARG_TYPE`，而同样非布尔的 `cleanup` 传给回调版 `finished` 却被照单全收（不抛错、返回函数、手动调函数照样把监听器清回 0），把两版源码差异彻底坐实。
- 多实例独立清理与已出错流晚挂载：`two_finished_registrations_independent_cleanup_removes_only_its_own` 在同一个流上先后挂两个 `finished` 回调，四个监听器增量叠加为 2，流关闭后两个回调各自恰好执行 1 次且实参个数均为 0；接着只调用第一个返回的清理函数，四个监听器增量精确从 2 变成 1（只移除了第一组注册的监听器，第二组毫发无损），再调第二个清理函数才全部回到 0；`late_finished_on_already_errored_stream_adds_nop_error_listener_nexttick_exact_err` 测试流已经带着 `early-err-123` 销毁并关闭（事先已挂了一个常驻 `error` 监听防未捕获异常）后再补挂 `finished`：调用瞬间回调还没执行（同步标志位验证非同步），但流的 `error` 监听器数量相比挂载前多了 **1**（对应源码在内部判断结果非 undefined 且选项 `error` 不为 false 的分支里额外挂上的 `nop` 监听器，用来吞掉后续可能的迟到错误）；随后回调在异步阶段执行，收到 1 个参数、`err` 与流早先的错误实例严格相等、`this` 为流，回调后这 1 个额外监听器仍保留着，直到手动调用返回的 `cleanup()` 后才移除回到挂载前计数（常驻监听器仍在）。
- 中止信号监听生命周期精确计数：`add_abort_signal_custom_reason_wrapped_in_cause_fresh_abort_error_instance` 验证挂接时信号 `abort` 监听器增量为 1，`ac.abort(myReason)` 后流收到的错误不是 `myReason` 本身（两者不是同一实例），但 `err.name` 为 `AbortError`、`err.code` 为 `ABORT_ERR`、消息固定为 `The operation was aborted` 且 `err.cause` 严格等于 `myReason`（指向同一个自定义原因对象），流销毁后信号监听器增量归 0；`add_abort_signal_removes_signal_abort_listener_on_normal_end_and_on_error_destroy` 分别验证正常结束路径和先遇业务错误路径：正常 `end` 加消费数据到 `close` 后信号监听器增量从 1 回到 0（之后晚调 `abort()` 流上错误事件计数为 0，没有多余报错）；另一条流上先 `destroy(bizErr)` 触发业务错误时信号监听器增量也自动回到 0，随后再对信号调 `abort()` 流上也不会再收到第二个 `AbortError`（收集到的错误数组长度恰好为 1 且唯一元素就是 `bizErr`）；`add_abort_signal_already_aborted_signal_sync_destroy_async_error_zero_signal_listeners` 测试信号在传给 `addAbortSignal` **之前**就已经 `abort()` 的场景：因为内部在信号 `aborted` 属性为 true 的分支里直接同步调用销毁而不注册事件监听，所以 `addAbortSignal` 一返回流 `destroyed` 就已经是 true（同步销毁），信号上的监听器增量从始至终都是 0（挂接后立刻看是 0、稳定后也是 0），而 `error` 事件是异步发出的，回调正常收到 `AbortError`（`code` 为 `ABORT_ERR`、`cause` 名字也是 `AbortError`）；`add_abort_signal_on_already_finished_stream_disposes_and_invalid_args_codes` 先让流正常走完 `end` 和 `close` 再挂 `addAbortSignal`：挂载后瞬间信号监听器增量为 1（`addAbortListener` 先挂上），但内部 `eos` 检测到流已完成而异步触发回调执行清理，30ms 后信号监听器增量归 0，之后晚调 `abort()` 也不再对流产生错误；该键最后还核对了四种非法信号的精确错误码——传 `null` 返回 `TypeError` 但 `code` 为 `undefined`（`null` 的 `typeof` 值是 object，逃过了类型判断后进入对 `aborted` 属性的 `in` 运算从而抛原生异常），而传 `{}`、`undefined`、`123` 都稳定抛出 `code` 为 `ERR_INVALID_ARG_TYPE` 的 `TypeError`。

## 注意事项与适用边界

- 所有基于 `finished` 的测试和封装都必须给流留出消费数据的通道：普通 `Readable` 或 `PassThrough` 处于暂停模式时如果没有 `data` 监听器、`pipe` 或 `resume()` 消费数据，`end` 事件可能迟迟不触发，进而让依赖读侧完成的 `finished` 一直挂起；测试或脚本里务必配超时清理机制（如 `AbortSignal.timeout` 或带 `clearTimeout` 的 `Promise.race`），并在结束后 `destroy()` 所有不再使用的流。
- 手动调用 `finished` 返回的清理函数前，如果你同时用 `error: false` 选项关掉了它内部的 `error` 监听，务必确保流上另有你自己的 `error` 监听器存在——一旦 `error` 监听器为 0 且流被 `destroy(err)` 或写入触发错误，Node 会把错误当作未捕获异常抛出导致进程退出；清理函数调用顺序上建议先保留自己的业务监听，只调 `finished` 返回的函数移除它注册的那部分监听。
- `getEventListeners` 来自 `node:events` 模块，统计 `EventEmitter` 监听器与 `EventTarget`（含 `AbortSignal`）监听器都可用，但要注意它只返回当前实际注册的函数列表快照；内部库用 `addAbortListener` 包装的监听器同样能被计数到，不过不要仅因为某时刻计数未归零就断定泄漏，像本文这样在 `close` 事件后再等一个 `setImmediate` 或短定时器观察稳定状态，结果更可靠。
- 不要混淆 `AbortSignal.reason` 与流抛出的错误实例：在 Node v26.13.1 中无论 `addAbortSignal` 还是 `finished` 的 `signal` 选项，中止时回调/事件收到的 `err` 都是新建的 `AbortError`（`code` 为 `ABORT_ERR`，固定英文消息），原始 `abort(reason)` 传入的原因统一挂在 `err.cause` 上；如果你的错误处理逻辑按错误对象与自定义异常实例严格相等来比对业务错误，中止分支里应该改为读取并比对 `err.cause`。

