---
title: Node Writable 核心契约：cork、drain 与错误陷阱
slug: node-stream-writable-cork-drain-callback
summary: 吃透 Writable 的 _write 编码转换、cork 同步批写、highWaterMark 背压与错误生命周期。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-09-22'
publishedAt: '2026-09-22'
tags:
- nodejs
- stream
- writable
- backpressure
- async
---

本篇聚焦 Node.js（本机 v26.13.1）`node:stream` 模块中可写流 `Writable` 的自定义 `_write`/`_writev` 契约、`cork`/`uncork` 批处理、背压 `highWaterMark`/`drain` 以及 `end`/`destroy` 错误生命周期，帮你写自定义写入流或正确使用内置可写流时避开那些文档一句话带过、线上却直接卡死或打挂进程的边界。

先说 `_write` 收到的东西和很多人以为的不一样。在非对象模式（默认）下，传给 `write` 的普通字符串会在进入你的 `_write` 实现前自动转成 `Buffer`，第三个编码参数拿到的是字符串 `buffer` 而不是 `utf8`；即使传入的是 `Uint8Array` 也会转成 `Buffer`（但传入原生 `Buffer` 会保留同一引用）。错误输入的处理方式也分两派：`write(null)`、`write(undefined)`、`write(123)`、普通对象或布尔值会在 `write()` 调用的当场**同步抛出** `TypeError`，其中 `null` 专属错误码是 `ERR_STREAM_NULL_VALUES`、其余是 `ERR_INVALID_ARG_TYPE`，而且同步参数校验失败不会随后 emit 流上的 `error` 事件——所以指望挂一个 `error` 监听来兜所有非法 `write` 参数是靠不住的。

`cork` 与 `uncork` 的批处理时序在本机版本上有两个关键实测细节。调用 `cork()` 只是给内部 cork 计数器加一，期间多次 `write` 的数据先攒在 cork 缓冲里，既不调 `_write` 也不调 `_writev`。调用 `uncork()` 时，本机 v26.13.1 实测无论是实现了 `_writev` 还是只有 `_write`，缓冲数据都是**在 `uncork()` 调用内部同步开始冲刷**（日志顺序上 `_writev` 出现在 `uncork()` 返回后的下一行代码之前，而不是等到 `nextTick`），且进入 `_writev` 时 `writableCorked` 属性已经减到 0。`_writev` 收到的数组元素还带有 `callback` 字段。另外 cork 计数按嵌套层数配对减一，少调一次 `uncork` 数据就一直压着；不过最终调用 `end()` 会把 cork 计数强制清零、排空缓冲数据并正常完成 `finish`，这点比很多传言更宽容。

背压和错误生命周期是最容易出生产事故的部分。`write` 返回 false 的条件是未确认数据量达到（大于等于）`highWaterMark` 而非严格大于，且 `_write` 是严格串行的；一旦提前调用了 `end()` 进入结束流程，后面缓冲排空时不再发射 `drain` 事件。在 `end()` 之后继续调用 `write`（write-after-end）不会在调用处同步抛错，而是先异步用错误对象调用写入回调、紧接着再发射 `error` 事件——即使传了回调也必须挂 `error` 监听，否则进程会因未处理的 `error` 事件退出码 1 崩溃。若在 `end()` 后立刻同步写（`finish` 触发之前），还会导致 `finish` 永不触发而卡在 `writableFinished` 为 false。

## 操作与核心参数

这段代码在 Node v26 直接可跑：演示字符串进 `_write` 变 Buffer、写 `null` 同步抛错码、`uncork` 内同步触发 `_writev`、高水位 2 的背压与 `drain` 内调 `end` 流程，以及 write-after-end 先回调后 `error` 的顺序和无监听时子进程崩溃退出码 1。子进程 stderr 只在内存断言。

```javascript
import { Writable } from 'node:stream';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const wEnc = new Writable({ write(c, e, cb) { console.log('in_write_is_buf=' + Buffer.isBuffer(c) + ' enc=' + e); cb(); } });
wEnc.write('hello');
wEnc.end();
await new Promise((r) => wEnc.on('close', r));
try { wEnc.write(null); } catch (e) { console.log('write_null_sync_code=' + e.code); }
const corkLog = [];
const wCork = new Writable({
  write(c, e, cb) { corkLog.push('write:' + c.toString()); cb(); },
  writev(chunks, cb) { corkLog.push('writev:' + chunks.map((x) => x.chunk.toString()).join('+')); cb(); },
});
wCork.cork();
wCork.write('a');
wCork.write('b');
corkLog.push('before_uncork');
wCork.uncork();
corkLog.push('after_uncork');
wCork.end();
await new Promise((r) => wCork.on('close', r));
console.log('cork_order=' + corkLog.join(' > '));
await new Promise((resolve) => {
  const log = [];
  const w = new Writable({ objectMode: true, highWaterMark: 2, write(v, e, cb) { log.push('w' + v); setImmediate(cb); } });
  let drains = 0;
  w.on('drain', () => { drains++; log.push('DRAIN'); w.end(); });
  w.on('finish', () => log.push('FINISH'));
  w.on('close', () => { console.log('bp_rets=' + rets.join(',') + ' drains=' + drains + ' order=' + log.join('>')); resolve(); });
  const rets = [w.write(1), w.write(2), w.write(3)];
});
const wLate = new Writable({ write(c, e, cb) { cb(); } });
wLate.on('error', (e) => console.log('late_stream_error=' + e.code));
wLate.on('finish', () => wLate.write('x', (e) => console.log('late_write_cb_err=' + (e && e.code))));
wLate.end('abc');
await new Promise((r) => wLate.on('close', r));
const td = fs.mkdtempSync(path.join(os.tmpdir(), 'wae-core-'));
try {
  const f = path.join(td, 'crash.mjs');
  const lines = ['import { Writable } from "node:stream";', 'const w = new Writable({ write(c, e, cb) { cb(); } });', 'w.end("abc");', 'w.write("x");'];
  fs.writeFileSync(f, lines.join('\n') + '\n', 'utf8');
  const r = spawnSync(process.execPath, [f], { timeout: 8000, encoding: 'utf8' });
  console.log('child_no_error_listener_status=' + r.status + ' stderr_has_code=' + r.stderr.includes('ERR_STREAM_WRITE_AFTER_END'));
} finally {
  fs.rmSync(td, { recursive: true, force: true });
}
```

| 本机 v26.13.1 实测要点与边界 | 默认行为与接口契约 | 本机 v26.13.1 实测要点与边界 |
|---|---|---|
| `write(chunk[, enc][, cb])` 写入 | 非对象模式将字符串转 `Buffer` 后传给 `_write`；同步校验参数类型 | 传 `null` 同步抛 `ERR_STREAM_NULL_VALUES`；传数字、布尔或普通对象同步抛 `ERR_INVALID_ARG_TYPE` |
| `_write(chunk, encoding, callback)` | 自定义写入实现；必须在完成或失败时调用 callback | 非对象模式 `encoding` 多为 `buffer`；对象模式字符串原样传入且 `encoding` 为 `undefined` |
| `decodeStrings` 构造选项 | 默认 `true`；非对象模式下字符串先解码为字节缓冲再进 `_write` | 设为 `false` 时 `_write` 收到原始字符串，`encoding` 参数为实际字符串编码如 `utf8` |
| `objectMode` 对象模式传输开关选项 | 默认 `false`；开启后流按任意 JS 值对象计数传输而不转 Buffer | 传入字符串与对象保持原值引用，`highWaterMark` 单位变为元素个数而非字节数 |
| `cork()` 与 `uncork()` 及 `_writev` | `cork` 计数加一暂存写请求，`uncork` 减一归零时批量冲刷 | 本机 `uncork` 内同步开始冲刷；未写 `_writev` 则按序逐个调 `_write`；`end` 会清零 cork 强制排空 |
| `highWaterMark` 与 `write` 返回值 | 默认高水位 16384；未确认长度达到高水位时 `write` 返回 false | 阈值为大于等于关系；同步调 `_write` 回调不积压就不背压；`end` 返回流对象本身 |
| `drain` 事件与 `writableNeedDrain` | 背压后内部缓冲排空时触发，供生产者恢复写入 | `drain` 内 `writableNeedDrain` 已为 false；若已提前调用 `end` 进入结束态则不再触发 `drain` |
| `end()`、`destroy()` 与 `emitClose` | `end` 正常写完触发 `finish` 后默认触发 `close`；`destroy` 中止流 | `finish` 时 `closed` 与 `destroyed` 仍为 false；`destroy` 不发 `finish`；关事件开关不影响关标志 |

## 为自定义落盘流实现批处理与背压保护

假设你在写自定义可写流把业务日志批量写入存储后端：上游高频调 `write`，后端支持 `_writev` 批量提交但每次请求是异步的。若不管 `write` 返回值一直写，未确认缓冲会膨胀；多层封装用 `cork()` 漏调 `uncork()` 会让数据压着；若只监听 `finish` 不监听 `error`，存储失败时进程会因未处理 `error` 崩溃或 promise 悬挂。

实现侧要求 `_write` 与 `_writev` 无论成败都调用回调，失败把错误传给回调，并依赖 `_write` 回调推进串行执行。调用侧守背压纪律：`write` 返回 false 立刻暂停生产，在 `drain` 里恢复下一批，全部交完后在未暂停时调 `end()`。

收尾同时监听 `finish`、`error` 与 `close`；不要只靠 write 回调处理错误（后面仍会发射 `error`），也不要在调了 `end` 后死等 `drain`。上线前用隔离子进程测 write-after-end 与 `destroy` 路径。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { Writable, getDefaultHighWaterMark } from 'node:stream';

const results = [];

function withTimeout(promise, ms = 6000) {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('check_timeout_guard')), ms);
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nextTickP = () => new Promise((resolve) => process.nextTick(resolve));
const immP = () => new Promise((resolve) => setImmediate(resolve));

function onceClean(emitter, event, ms = 4000) {
  return withTimeout(new Promise((resolve, reject) => {
    const onEvent = (...args) => { cleanup(); resolve(args); };
    const onErr = (err) => { cleanup(); reject(err); };
    const cleanup = () => {
      emitter.removeListener(event, onEvent);
      if (event !== 'error') emitter.removeListener('error', onErr);
    };
    emitter.on(event, onEvent);
    if (event !== 'error') emitter.on('error', onErr);
  }), ms);
}

async function runCheck(name, fn) {
  let ok = false;
  let errInfo = '';
  try {
    const val = await withTimeout(Promise.resolve().then(fn), 7000);
    ok = val === true;
  } catch (e) {
    ok = false;
    errInfo = e && e.stack ? String(e.stack) : String(e);
  }
  if (!ok && process.env.SANDBOX_DEBUG === '1') {
    process.stderr.write(`DEBUG_FAIL ${name}: ${errInfo}\n`);
  }
  results.push([name, ok]);
}

function expectSyncThrowCode(code, fn) {
  try {
    fn();
  } catch (e) {
    return e && e.code === code && e instanceof TypeError;
  }
  return false;
}

const checks = [
  ['default_hwm_and_buffer_conversion_ok', async () => {
    if (getDefaultHighWaterMark(false) !== 16384) return false;
    const w0 = new Writable({ write(c, e, cb) { cb(); } });
    if (w0.writableHighWaterMark !== 16384) { w0.destroy(); return false; }
    w0.destroy();

    const seen = [];
    const sharedBuf = Buffer.from('xy');
    const w = new Writable({
      write(chunk, enc, cb) {
        seen.push({
          isBuf: Buffer.isBuffer(chunk),
          ctor: chunk.constructor.name,
          enc,
          text: chunk.toString('utf8'),
          same: chunk === sharedBuf,
        });
        cb();
      },
    });
    const closed = onceClean(w, 'close');
    w.write('abc');
    w.write(Uint8Array.from([65, 66]));
    w.write(sharedBuf);
    w.end();
    await closed;
    if (seen.length !== 3) return false;
    return (
      seen[0].isBuf === true && seen[0].enc === 'buffer' && seen[0].text === 'abc' &&
      seen[1].isBuf === true && seen[1].ctor === 'Buffer' && seen[1].enc === 'buffer' && seen[1].text === 'AB' &&
      seen[2].isBuf === true && seen[2].same === true && seen[2].enc === 'buffer' && seen[2].text === 'xy'
    );
  }],

  ['objectmode_decodestrings_encoding_ok', async () => {
    const seenObj = [];
    const obj = { id: 7 };
    const wObj = new Writable({
      objectMode: true,
      write(c, enc, cb) { seenObj.push([typeof c, c === obj, enc]); cb(); },
    });
    const closedObj = onceClean(wObj, 'close');
    wObj.write('hi');
    wObj.write(obj);
    wObj.end();
    await closedObj;

    const seenDec = [];
    const wDec = new Writable({
      decodeStrings: false,
      write(c, enc, cb) { seenDec.push([typeof c, c, enc]); cb(); },
    });
    const closedDec = onceClean(wDec, 'close');
    wDec.write('hi');
    wDec.end();
    await closedDec;

    return (
      seenObj.length === 2 &&
      seenObj[0][0] === 'string' && seenObj[0][1] === false && seenObj[0][2] === undefined &&
      seenObj[1][0] === 'object' && seenObj[1][1] === true && seenObj[1][2] === undefined &&
      seenDec.length === 1 && seenDec[0][0] === 'string' && seenDec[0][1] === 'hi' && seenDec[0][2] === 'utf8'
    );
  }],

  ['sync_arg_error_codes_no_event_ok', async () => {
    const cases = [
      [null, 'ERR_STREAM_NULL_VALUES'],
      [undefined, 'ERR_INVALID_ARG_TYPE'],
      [123, 'ERR_INVALID_ARG_TYPE'],
      [{}, 'ERR_INVALID_ARG_TYPE'],
      [true, 'ERR_INVALID_ARG_TYPE'],
    ];
    for (const [val, code] of cases) {
      const errs = [];
      const w = new Writable({ write(c, e, cb) { cb(); } });
      w.on('error', (e) => errs.push(e.code));
      if (!expectSyncThrowCode(code, () => w.write(val))) {
        w.destroy();
        return false;
      }
      await wait(10);
      if (errs.length !== 0) { w.destroy(); return false; }
      w.destroy();
    }
    return true;
  }],

  ['cork_writev_sync_flush_items_ok', async () => {
    const log = [];
    let insideCorkWrites = 0;
    const w = new Writable({
      write(chunk, enc, cb) { insideCorkWrites++; log.push('write:' + chunk.toString()); cb(); },
      writev(chunks, cb) {
        insideCorkWrites += chunks.length;
        log.push('writev:' + chunks.map((c) => c.chunk.toString('utf8')).join('+'));
        log.push('meta:' + String(Array.isArray(chunks)) + ':' + String(chunks.length) + ':' + String(Buffer.isBuffer(chunks[0].chunk)) + ':' + chunks[0].encoding + ':' + String(w.writableCorked) + ':' + Object.keys(chunks[0]).sort().join(','));
        cb();
      },
    });
    const closed = onceClean(w, 'close');
    log.push('init_corked=' + w.writableCorked);
    w.cork();
    log.push('corked1=' + w.writableCorked);
    w.write('a');
    w.write('b');
    log.push('before_uncork_flushed=' + insideCorkWrites);
    log.push('before_uncork');
    w.uncork();
    log.push('immediately_after_uncork');
    log.push('corked_after=' + w.writableCorked);
    process.nextTick(() => log.push('in_nextTick'));
    await immP();
    w.end();
    await closed;
    const expectedHead = [
      'init_corked=0',
      'corked1=1',
      'before_uncork_flushed=0',
      'before_uncork',
      'writev:a+b',
      'meta:true:2:true:buffer:0:callback,chunk,encoding',
      'immediately_after_uncork',
      'corked_after=0',
    ];
    return JSON.stringify(log.slice(0, expectedHead.length)) === JSON.stringify(expectedHead)
      && log.indexOf('in_nextTick') > log.indexOf('immediately_after_uncork')
      && insideCorkWrites === 2
      && !log.some((x) => x.startsWith('write:'));
  }],

  ['cork_no_writev_fifo_flush_ok', async () => {
    const log = [];
    const flags = [];
    const w = new Writable({
      write(chunk, enc, cb) {
        flags.push(Buffer.isBuffer(chunk) && enc === 'buffer');
        log.push('impl:' + chunk.toString('utf8'));
        cb();
      },
    });
    const closed = onceClean(w, 'close');
    w.cork();
    w.write('A');
    w.write('B');
    log.push('after_queued_writes_count=' + log.length);
    log.push('before_uncork');
    w.uncork();
    log.push('after_uncork');
    w.end();
    await closed;
    return (
      JSON.stringify(log) === JSON.stringify(['after_queued_writes_count=0', 'before_uncork', 'impl:A', 'impl:B', 'after_uncork'])
      && flags.length === 2 && flags[0] === true && flags[1] === true
    );
  }],

  ['nested_cork_pairing_and_end_flush_ok', async () => {
    const got = [];
    const w = new Writable({ write(c, e, cb) { got.push(c.toString('utf8')); cb(); } });
    w.cork();
    w.cork();
    if (w.writableCorked !== 2) { w.destroy(); return false; }
    w.write('x');
    w.uncork();
    if (w.writableCorked !== 1) { w.destroy(); return false; }
    await immP();
    if (got.length !== 0) { w.destroy(); return false; }
    w.uncork();
    if (w.writableCorked !== 0 || got.join(',') !== 'x') { w.destroy(); return false; }
    w.end();
    await onceClean(w, 'close');

    const w2Got = [];
    const w2 = new Writable({ write(c, e, cb) { w2Got.push(c.toString('utf8')); cb(); } });
    const closed2 = onceClean(w2, 'close');
    w2.cork();
    w2.cork();
    w2.write('z');
    w2.end('tail');
    await closed2;
    return w2.writableCorked === 0 && w2.writableEnded === true && w2.writableFinished === true && w2Got.join('|') === 'z|tail';
  }],

  ['backpressure_hwm2_serial_drain_ok', async () => {
    const order = [];
    let drainCount = 0;
    let finishCount = 0;
    let w1Done = false;
    let serialOk = true;
    let drainLen = -1;
    let drainNeed = null;
    const w = new Writable({
      objectMode: true, highWaterMark: 2,
      write(v, enc, cb) {
        if (v === 2 && !w1Done) serialOk = false;
        order.push('w' + v);
        setImmediate(() => {
          if (v === 1) w1Done = true;
          cb();
        });
      },
    });
    w.on('finish', () => { finishCount++; order.push('FINISH'); });
    const closed = onceClean(w, 'close');
    w.on('drain', () => {
      drainCount++;
      drainLen = w.writableLength;
      drainNeed = w.writableNeedDrain;
      order.push('DRAIN');
      w.end();
    });
    const r1 = w.write(1);
    const lenAfter1 = w.writableLength;
    const r2 = w.write(2);
    const needAfter2 = w.writableNeedDrain;
    const r3 = w.write(3);
    const lenAfter3 = w.writableLength;
    const needAfter3 = w.writableNeedDrain;
    await closed;
    return (
      r1 === true && r2 === false && r3 === false &&
      lenAfter1 === 1 && lenAfter3 === 3 &&
      needAfter2 === true && needAfter3 === true &&
      serialOk === true && drainCount === 1 && finishCount === 1 &&
      drainLen === 0 && drainNeed === false &&
      order.join('>') === 'w1>w2>w3>DRAIN>FINISH' &&
      w.writableFinished === true
    );
  }],

  ['end_early_suppresses_drain_keeps_serial_ok', async () => {
    const order = [];
    let drainCount = 0;
    let finishCount = 0;
    let needBeforeEnd = null;
    const w = new Writable({
      objectMode: true, highWaterMark: 2,
      write(v, enc, cb) {
        order.push('w' + v);
        setImmediate(() => cb());
      },
    });
    w.on('drain', () => { drainCount++; order.push('DRAIN'); });
    w.on('finish', () => { finishCount++; order.push('FINISH'); });
    const closed = onceClean(w, 'close');
    w.write(1);
    w.write(2);
    w.write(3);
    needBeforeEnd = w.writableNeedDrain;
    const retEnd = w.end(4);
    const needRightAfterEnd = w.writableNeedDrain;
    const finishedRightAfterEnd = w.writableFinished;
    await closed;
    return (
      needBeforeEnd === true && needRightAfterEnd === false &&
      finishedRightAfterEnd === false &&
      retEnd === w &&
      drainCount === 0 && finishCount === 1 &&
      order.join('>') === 'w1>w2>w3>w4>FINISH' &&
      w.writableFinished === true
    );
  }],

  ['sync_cb_and_byte_hwm_rules_ok', async () => {
    let drainCount = 0;
    const w = new Writable({
      objectMode: true, highWaterMark: 2,
      write(v, enc, cb) { cb(); },
    });
    w.on('drain', () => { drainCount++; });
    const closed = onceClean(w, 'close');
    const r1 = w.write(1);
    const r2 = w.write(2);
    const r3 = w.write(3);
    const lenNow = w.writableLength;
    const needNow = w.writableNeedDrain;
    w.end();
    await closed;
    if (!(r1 === true && r2 === true && r3 === true && lenNow === 0 && needNow === false && drainCount === 0)) {
      return false;
    }

    const wb1 = new Writable({ highWaterMark: 4, write(c, e, cb) { setImmediate(cb); } });
    wb1.on('error', () => {});
    const ra = wb1.write(Buffer.alloc(3));
    const lenA = wb1.writableLength;
    await immP();
    wb1.destroy();

    const wb2 = new Writable({ highWaterMark: 4, write(c, e, cb) { setImmediate(cb); } });
    wb2.on('error', () => {});
    const rb = wb2.write(Buffer.alloc(4));
    const lenB = wb2.writableLength;
    const needB = wb2.writableNeedDrain;
    await immP();
    wb2.destroy();
    return ra === true && lenA === 3 && rb === false && lenB === 4 && needB === true;
  }],

  ['normal_end_finish_close_flags_ok', async () => {
    const log = [];
    const w = new Writable({ write(c, e, cb) { cb(); } });
    w.on('finish', () => {
      log.push('finish');
      log.push(`f_flags=${w.writableFinished}:${w.writableEnded}:${w.closed}:${w.destroyed}`);
    });
    w.on('close', () => {
      log.push('close');
      log.push(`c_flags=${w.writableFinished}:${w.writableEnded}:${w.closed}:${w.destroyed}`);
    });
    const closed = onceClean(w, 'close');
    w.end('abc');
    await closed;
    await nextTickP();
    return JSON.stringify(log) === JSON.stringify([
      'finish', 'f_flags=true:true:false:false', 'close', 'c_flags=true:true:true:true',
    ]);
  }],
];

for (const [name, fn] of checks) {
  await runCheck(name, fn);
}

const allOk = results.length === 10 && results.every(([, v]) => v === true);
if (!allOk) process.exit(1);
for (const [k, v] of results) {
  process.stdout.write(`${k}=${v ? 'true' : 'false'}\n`);
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
default_hwm_and_buffer_conversion_ok=true
objectmode_decodestrings_encoding_ok=true
sync_arg_error_codes_no_event_ok=true
cork_writev_sync_flush_items_ok=true
cork_no_writev_fifo_flush_ok=true
nested_cork_pairing_and_end_flush_ok=true
backpressure_hwm2_serial_drain_ok=true
end_early_suppresses_drain_keeps_serial_ok=true
sync_cb_and_byte_hwm_rules_ok=true
normal_end_finish_close_flags_ok=true
```

![Node Writable 核心契约：cork、drain 与错误陷阱 终端实测输出截图](/images/node-stream-writable-cork-drain-callback-output.png)

先看编码转换与同步参数异常三项。`default_hwm_and_buffer_conversion_ok=true` 实测 `new Writable` 默认 `writableHighWaterMark` 是 **16384**（`getDefaultHighWaterMark(false)` 同样为 16384，不要凭旧记忆写别的数值）；非对象模式下 `write` 传字符串 `'abc'` 进入 `_write` 时已是 `Buffer`（`Buffer.isBuffer` 为 true）且 `encoding` 参数为 `'buffer'`，传 `Uint8Array` 字节数组也被转成内容为对应 ASCII 文本的 `Buffer`，而传入现成的 `Buffer` 实例在 `_write` 里保持**同一个对象引用**。`objectmode_decodestrings_encoding_ok=true` 对照另外两种配置：开启 `objectMode` 后字符串不再转 Buffer，`_write` 拿到原始字符串本身且 `encoding` 参数是 `undefined`（不是 `utf8` 也不是 `buffer`），传普通对象则拿到同一对象引用；而设置 `decodeStrings: false`（不开对象模式）时 `_write` 收到字符串 `'hi'` 且 `encoding` 是 `'utf8'`。`sync_arg_error_codes_no_event_ok=true` 给每个被测流预先挂上 `error` 监听后逐一试写非法值，全部在 `write` 调用当场同步抛出 `TypeError`，其中 `null` 的错误码是专属的 `ERR_STREAM_NULL_VALUES`，而 `undefined`、数字 123、空对象和布尔 true 全部是 `ERR_INVALID_ARG_TYPE`；等待 10 毫秒后各流收集到的异步 `error` 事件次数都是 **0**——参数类型错误走同步抛出通道而不走流错误事件通道。

接下来三项验证 `cork` 与 `uncork` 的精确时序。`cork_writev_sync_flush_items_ok=true` 记录了带 `_writev` 实现的完整日志顺序：初始 `writableCorked` 为 0，`cork()` 后变 1；期间写入 `'a'` 和 `'b'` 后两个实现函数被调用的次数仍是 **0**（数据攒在内部缓冲里），且 `writableCorked` 依然为 1（它记录的是 cork 嵌套计数而不是积压块数）。调用 `uncork()` 前后的日志序列精确是：`before_uncork` 在前，紧接着就是 `writev:a+b` 与元数据行，然后才是 `uncork()` 返回后的下一行 `immediately_after_uncork`，最后才轮到 `process.nextTick` 里的日志——证明在本机 v26.13.1 上 **`_writev` 是在 `uncork()` 函数体内同步触发调用的**，而不是推迟到 `nextTick`。元数据还确认 `_writev` 收到的是真数组、长度 2、元素是带有 `callback`、`chunk`、`encoding` 三个键的对象（按字母排序后的键列表精确如此），`chunk` 是 Buffer、`encoding` 是 `buffer`；进入 `_writev` 时 `writableCorked` 已经被减为 0，整个过程中单块 `_write` 一次都没被调用。`cork_no_writev_fifo_flush_ok=true` 测试只实现 `write`（对应底层 `_write`）不实现 `writev` 的流：两个写入请求先压入队列（冲刷计数为 0），调用 `uncork()` 时按 FIFO 顺序先 `A` 后 `B` **同步**逐个调 `_write` 并都在 `uncork()` 返回前执行完毕，收到的都是带 `buffer` 编码标识的 Buffer。`nested_cork_pairing_and_end_flush_ok=true` 同时验证计数配对与 `end` 兜底：连续两次 `cork` 后写 `'x'` 只调一次 `uncork`，`writableCorked` 还剩 1，等到 `setImmediate` 之后已写出数据列表仍是空的；补上第二次 `uncork` 后计数归 0、数据立即写出。而在另一个流上做了两次 `cork` 写 `'z'` 后故意**不调 `uncork` 直接调用 `end('tail')`**，结果 cork 计数被重置为 0，缓冲的 `'z'` 与收尾数据 `'tail'` 按顺序全部写出，正常触发 `finish` 与 `close`，结束时 `writableEnded` 和 `writableFinished` 都为 true——说明漏 `uncork` 不会让 `end()` 死锁，但在调用 `end()` 之前那段等待期数据确实一直卡着不往下游发。

第七到第九项把背压触发、串行写入和 `drain` 条件测透。`backpressure_hwm2_serial_drain_ok=true` 用 `objectMode` 加 `highWaterMark: 2` 和异步 `setImmediate` 延迟回调的 `_write` 连写 1、2、3：第一次 `write` 返回 `true`（未确认长度变 1），第二次返回 **`false`**（未确认长度达到 2，即大于等于高水位就触发背压而不是严格大于），第三次仍返回 `false` 且 `writableLength` 变成 **3**（该属性统计在途未确认加已缓冲的总未处理数），写 2 后 `writableNeedDrain` 即为 true 并保持 true。同时验证 `_write` 严格串行：第 2 个元素的 `_write` 被调用时第 1 个的回调标志已经被置位，绝不会在上一个 `_write` 完成前开始下一个。生产者遵守规则暂停写、在 `drain` 监听里调用 `end()` 后，完整事件顺序是 `w1` 到 `w2` 到 `w3` 再到 `DRAIN` 最后 `FINISH`：`drain` 恰好触发 **1 次**，在 `drain` 回调内部 `writableLength` 已经归零、`writableNeedDrain` 已变回 false，随后 `end` 带来一次 `finish` 正常关闭且 `writableFinished` 为 true。`end_early_suppresses_drain_keeps_serial_ok=true` 做场景 B 对照：同样先积压到 `writableNeedDrain` 为 true，但这次**不等 drain 直接调用 `w.end(4)`**，结果发现 `end()` 返回值是流对象本身（恒等比较为同一对象而非布尔值），紧接着下一行读 `writableNeedDrain` 已经变成 **false**，而 `writableFinished` 在同步返回这一刻仍是 false；后续 4 个元素依然严格按 `w1` 到 `w4` 顺序逐个进入 `_write` 并最终触发一次 `FINISH`，但是 `drain` 事件的触发次数是 **0**——一旦调用 `end` 进入结束流程，排空过程中不再发 `drain`！把「等排空后继续生产」的 `drain` 和「整流写完收尾」的 `finish` 混用，特别是调了 `end` 还死等 `drain` 才执行收尾逻辑，就会永远卡住。`sync_cb_and_byte_hwm_rules_ok=true` 再补两个对照：如果 `_write` 里同步调用 `cb()` 即使高水位设为 2，连写三次返回值也是 `true, true, true`，写完立刻看 `writableLength` 是 0、`writableNeedDrain` 是 false、`drain` 计数为 0——同步回调当场清掉在途计数，根本不产生积压也就谈不上背压。字节模式下把 `highWaterMark` 设为 4 并异步回调时，空流写 3 字节返回 `true`（长度 3），换一个空流第一笔就写 4 字节直接返回 `false`（长度 4 达到阈值）且 `writableNeedDrain` 为 true，再次坐实首次写就能触发背压返回值。

最后一项 `normal_end_finish_close_flags_ok=true` 把正常 `end()` 下的状态标志时间点精确对齐到事件里：事件顺序先 `finish` 后 `close`。在 `finish` 回调执行的瞬间，`writableFinished` 和 `writableEnded` 已经是 true，但 `closed` 和 `destroyed` 还都是 **false**（默认 `autoDestroy` 自动销毁发生在后续阶段）；到 `close` 回调里，`closed` 与 `destroyed` 才都变成 true。所以如果你在某个回调里断言流是否已经自动销毁或关闭，读事件名称对应的阶段标志才不会错判。

## 常见报错与排查对照

下表汇总 Node `Writable` 写入、批处理、背压与结束错误模型中的典型异常码、现象与处理方式，方便对照终端输出定位问题。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 同步抛 TypeError: ERR_STREAM_NULL_VALUES | 向非对象模式可写流调 `write(null)` 触发专门的空值保护检查 | 把 `null` 参数拦在调用前或当场 try/catch；它不会 emit 流 `error` 事件 |
| 同步抛 ERR_INVALID_ARG_TYPE | `write` 传了 undefined、数字、布尔值或普通对象（非对象模式下） | 只传字符串、Buffer 或 Uint8Array；传对象需开启 `objectMode: true` |
| 进程退出码 1 未捕获 ERR_STREAM_WRITE_AFTER_END | `end()` 后又调用 `write` 触发流 `error` 事件，但没有给流挂 `error` 监听 | 始终给可写流挂 `error` 监听；注意 write 回调处理错误后 `error` 事件照样发射 |
| write 传了 callback 处理错误进程仍崩溃 | 误以为写入回调收到错误对象后流就不会发射 `error` 事件 | 两者都会发生：回调先收到错误、随后发射 `error`；必须同时妥善处理 `error` 监听 |
| 业务 Promise 永远卡在等待 `drain` 不返回 | 在缓冲未排空时已调用了 `end()` 进入结束态，后续排空不再发射 `drain` | 恢复写入生产才等 `drain`；已进入结束收尾流程用 `finish` 并结合 `error` 与 `close` |
| 调了 `end()` 但 `finish` 一直没触发 | 在 `end()` 后、`finish` 触发前立即同步调 `write` 触发了 write-after-end 销毁流 | 避免在 `end` 后写入；等待结束务必同时处理 `error` 和 `close` 防止永久挂起 |
| `writev` 没执行或 `_write` 与 `_writev` 混用困惑 | 只实现 `_write` 时 `cork` 攒的数据会退回逐个调 `_write`；嵌套 `cork` 少配一次 `uncork` 数据压着 | 明确批处理需实现 `_writev`；用 try/finally 或封装函数保证 `cork` 与 `uncork` 成对出现 |
| 写了 `emitClose: false` 后监 `close` 永远不触发 | 该选项显式关闭了自动销毁后 `close` 事件的发射，即使内部关闭标志稍后仍会变 true | 用 `finish` 加状态字段跟踪结束；确需外部销毁流时显式调 `destroy` 并处理对应状态 |

## write-after-end 时序、销毁回调与背压状态机

进阶脚本用 `spawnSync` 隔离子进程（超时参数按毫秒传 8000）复现 write-after-end 的真实崩溃与事件顺序，再用事件驱动方式验证 `destroy` 对有队列缓冲回调和自写 `_write` 回调的区分、`emitClose: false` 的状态标志解耦，以及生产者严格按背压暂停恢复时的完整状态机不变量。

```javascript
import { Writable } from 'node:stream';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const results = [];

function withTimeout(promise, ms = 8000) {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('adv_timeout_guard')), ms);
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function onceClean(emitter, event, ms = 4000) {
  return withTimeout(new Promise((resolve, reject) => {
    const onEvent = (...args) => { cleanup(); resolve(args); };
    const onErr = (err) => { cleanup(); reject(err); };
    const cleanup = () => {
      emitter.removeListener(event, onEvent);
      if (event !== 'error') emitter.removeListener('error', onErr);
    };
    emitter.on(event, onEvent);
    if (event !== 'error') emitter.on('error', onErr);
  }), ms);
}

function onceCloseOnly(emitter, ms = 5000) {
  return withTimeout(new Promise((resolve) => {
    const onClose = () => { cleanup(); resolve(); };
    const cleanup = () => { emitter.removeListener('close', onClose); };
    emitter.on('close', onClose);
  }), ms);
}

async function runCheck(name, fn) {
  let ok = false;
  let errInfo = '';
  try {
    const val = await withTimeout(Promise.resolve().then(fn), 10000);
    ok = val === true;
    if (!ok) errInfo = 'returned_non_true:' + String(val);
  } catch (e) {
    ok = false;
    errInfo = e && e.stack ? String(e.stack) : String(e);
  }
  if (!ok && process.env.SANDBOX_DEBUG === '1') {
    process.stderr.write(`DEBUG_FAIL ${name}: ${errInfo}\n`);
  }
  results.push([name, ok]);
}

let childSeq = 0;
function runChild(td, codeLines, timeoutMs = 8000) {
  childSeq++;
  const f = path.join(td, `child_${childSeq}.mjs`);
  fs.writeFileSync(f, codeLines.join('\n') + '\n', 'utf8');
  return spawnSync(process.execPath, [f], { timeout: timeoutMs, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
}

const checks = [
  ['child_wae_crash_exit1_with_and_without_cb', async () => {
    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'wae-crash-'));
    try {
      const rNoCb = runChild(td, [
        'import { Writable } from "node:stream";',
        'const w = new Writable({ write(c, e, cb) { cb(); } });',
        'w.end("abc");',
        'w.write("x");',
      ]);
      if (rNoCb.error || rNoCb.status !== 1 || rNoCb.signal !== null) return false;
      if (!rNoCb.stderr.includes('ERR_STREAM_WRITE_AFTER_END')) return false;

      const rWithCb = runChild(td, [
        'import { Writable } from "node:stream";',
        'const w = new Writable({ write(c, e, cb) { cb(); } });',
        'w.end("abc");',
        'w.write("x", (e) => { console.log("CB_RAN " + (e && e.code)); });',
        'console.log("AFTER_SYNC");',
      ]);
      if (rWithCb.error || rWithCb.status !== 1 || rWithCb.signal !== null) return false;
      if (!rWithCb.stderr.includes('ERR_STREAM_WRITE_AFTER_END')) return false;
      const outLines = rWithCb.stdout.trim().split(/\r?\n/);
      return outLines[0] === 'AFTER_SYNC' && outLines[1] === 'CB_RAN ERR_STREAM_WRITE_AFTER_END';
    } finally {
      fs.rmSync(td, { recursive: true, force: true });
    }
  }],

  ['child_wae_in_finish_cb_and_error_order', async () => {
    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'wae-finish-'));
    try {
      const r = runChild(td, [
        'import { Writable } from "node:stream";',
        'const events = [];',
        'const w = new Writable({ write(c, e, cb) { cb(); } });',
        'let syncThrew = false;',
        'let retVal = null;',
        'w.on("error", (e) => events.push("ERR_EV:" + e.code));',
        'w.on("close", () => {',
        '  events.push("CLOSE_EV");',
        '  setImmediate(() => {',
        '    const state = { finished: w.writableFinished, ended: w.writableEnded, destroyed: w.destroyed, errored: w.errored && w.errored.code };',
        '    console.log(JSON.stringify({ events, syncThrew, retVal, state }));',
        '  });',
        '});',
        'w.on("finish", () => {',
        '  events.push("IN_FINISH");',
        '  try { retVal = w.write("x", (e) => { events.push(e ? "CB_ERR:" + e.code : "CB_OK"); }); } catch (e) { syncThrew = true; }',
        '  events.push("AFTER_W");',
        '});',
        'w.end("abc");',
      ]);
      if (r.error || r.status !== 0 || r.stderr !== '') return false;
      const data = JSON.parse(r.stdout.trim());
      const wantEvents = [
        'IN_FINISH', 'AFTER_W', 'CB_ERR:ERR_STREAM_WRITE_AFTER_END',
        'ERR_EV:ERR_STREAM_WRITE_AFTER_END', 'CLOSE_EV',
      ];
      return (
        JSON.stringify(data.events) === JSON.stringify(wantEvents) &&
        data.syncThrew === false && data.retVal === false &&
        data.state.finished === true && data.state.ended === true &&
        data.state.destroyed === true && data.state.errored === 'ERR_STREAM_WRITE_AFTER_END'
      );
    } finally {
      fs.rmSync(td, { recursive: true, force: true });
    }
  }],

  ['child_wae_nocb_and_uncaught_hook_paths', async () => {
    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'wae-nocb-'));
    try {
      const rNoCb = runChild(td, [
        'import { Writable } from "node:stream";',
        'const out = [];',
        'const w = new Writable({ write(c, e, cb) { cb(); } });',
        'w.on("error", (e) => out.push("ERR_EV " + e.code));',
        'w.on("close", () => { setImmediate(() => { out.push("STATE " + w.writableFinished + " " + w.destroyed); console.log(out.join(" | ")); }); });',
        'w.on("finish", () => { w.write("x"); out.push("AFTER_W_NOCB"); });',
        'w.end("abc");',
      ]);
      if (rNoCb.status !== 0 || rNoCb.stderr !== '') return false;
      if (rNoCb.stdout.trim() !== 'AFTER_W_NOCB | ERR_EV ERR_STREAM_WRITE_AFTER_END | STATE true true') return false;

      const rHook = runChild(td, [
        'import { Writable } from "node:stream";',
        'const out = [];',
        'process.on("uncaughtException", (e) => {',
        '  out.push("UNCAUGHT " + e.code);',
        '  console.log(out.join(" | "));',
        '});',
        'const w = new Writable({ write(c, e, cb) { cb(); } });',
        'w.on("finish", () => { w.write("x", (e) => { out.push(e ? "CB_ERR " + e.code : "CB_OK"); }); });',
        'w.end("abc");',
      ]);
      if (rHook.status !== 0 || rHook.stderr !== '') return false;
      return rHook.stdout.trim() === 'CB_ERR ERR_STREAM_WRITE_AFTER_END | UNCAUGHT ERR_STREAM_WRITE_AFTER_END';
    } finally {
      fs.rmSync(td, { recursive: true, force: true });
    }
  }],

  ['child_immediate_wae_blocks_finish_event', async () => {
    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'wae-immediate-'));
    try {
      const r = runChild(td, [
        'import { Writable } from "node:stream";',
        'const ev = [];',
        'let finishCount = 0;',
        'const w = new Writable({ write(c, e, cb) { cb(); } });',
        'w.on("finish", () => { finishCount++; ev.push("FINISH_EV"); });',
        'w.on("error", (e) => ev.push("ERR_EV:" + e.code));',
        'w.on("close", () => {',
        '  ev.push("CLOSE_EV");',
        '  setImmediate(() => {',
        '    console.log(JSON.stringify({ ev, finishCount, ended: w.writableEnded, finished: w.writableFinished, destroyed: w.destroyed, errored: w.errored && w.errored.code }));',
        '  });',
        '});',
        'w.end("abc");',
        'let syncThrew = false;',
        'let ret = null;',
        'try { ret = w.write("late", (e) => { ev.push(e ? "LATE_CB:" + e.code : "LATE_CB_OK"); }); } catch (e) { syncThrew = true; }',
        'ev.push("SYNC_DONE ret=" + ret + " syncThrew=" + syncThrew);',
      ]);
      if (r.error || r.status !== 0 || r.stderr !== '') return false;
      const data = JSON.parse(r.stdout.trim());
      const expectedEv = [
        'SYNC_DONE ret=false syncThrew=false',
        'LATE_CB:ERR_STREAM_WRITE_AFTER_END',
        'ERR_EV:ERR_STREAM_WRITE_AFTER_END',
        'CLOSE_EV',
      ];
      return (
        JSON.stringify(data.ev) === JSON.stringify(expectedEv) &&
        data.finishCount === 0 && data.ended === true && data.finished === false &&
        data.destroyed === true && data.errored === 'ERR_STREAM_WRITE_AFTER_END'
      );
    } finally {
      fs.rmSync(td, { recursive: true, force: true });
    }
  }],

  ['destroy_err_vs_clean_and_write_cb_err', async () => {
    const passed = new Error('manual_boom');
    const log = [];
    const w = new Writable({ write(c, e, cb) { setTimeout(cb, 20); } });
    w.on('error', (e) => log.push('ERR:' + e.message + ':' + (e === passed)));
    w.on('close', () => log.push('CLOSE'));
    let finishCount = 0;
    w.on('finish', () => { finishCount++; });
    w.write('a', () => {});
    const closeP1 = onceCloseOnly(w);
    w.destroy(passed);
    await closeP1;
    await wait(35);
    if (log.join(',') !== 'ERR:manual_boom:true,CLOSE' || finishCount !== 0) return false;
    if (w.destroyed !== true || w.errored !== passed || w.closed !== true || w.writableEnded !== false) return false;

    const wClean = new Writable({ write(c, e, cb) { cb(); } });
    const cleanEv = [];
    wClean.on('error', (e) => cleanEv.push('ERR:' + e.message));
    wClean.on('finish', () => cleanEv.push('FINISH'));
    wClean.on('close', () => cleanEv.push('CLOSE'));
    const cleanClosed = onceClean(wClean, 'close');
    wClean.destroy();
    await cleanClosed;
    if (cleanEv.join(',') !== 'CLOSE' || wClean.errored !== null || wClean.destroyed !== true || wClean.writableEnded !== false) {
      return false;
    }

    const boom = new Error('disk_full');
    const ev = [];
    const wCbErr = new Writable({
      objectMode: true, highWaterMark: 10,
      write(v, e, cb) { setImmediate(() => cb(v === 1 ? boom : undefined)); },
    });
    wCbErr.on('error', (e) => ev.push('EV_ERR:' + (e === boom)));
    wCbErr.on('close', () => ev.push('EV_CLOSE'));
    wCbErr.on('finish', () => ev.push('EV_FINISH'));
    const closeP2 = onceCloseOnly(wCbErr);
    wCbErr.write(1, (e) => ev.push('CB1:' + (e === boom)));
    wCbErr.write(2, (e) => ev.push('CB2:' + (e && e.message)));
    await closeP2;
    await wait(30);
    return ev.join(',') === 'CB1:true,CB2:disk_full,EV_ERR:true,EV_CLOSE' && wCbErr.errored === boom && wCbErr.writableFinished === false;
  }],

  ['destroy_queued_callbacks_gated_order', async () => {
    const runQueuedCase = async (withError) => {
      let startFirst;
      const firstStarted = new Promise((r) => { startFirst = r; });
      const passed = new Error('kill_now');
      const cbMap = {};
      const streamErrors = [];
      const w = new Writable({
        objectMode: true, highWaterMark: 10,
        write(v, e, cb) {
          if (v === 1) startFirst();
          setTimeout(() => cb(), 30);
        },
      });
      w.on('error', (e) => streamErrors.push(e));
      let closedSeen = false;
      let doneResolve;
      const doneP = new Promise((r) => { doneResolve = r; });
      const maybeDone = () => {
        if (closedSeen && ('cb2' in cbMap) && ('cb3' in cbMap)) doneResolve();
      };
      w.write(1, (e) => { cbMap.cb1 = e; });
      w.write(2, (e) => { cbMap.cb2 = e; maybeDone(); });
      w.write(3, (e) => { cbMap.cb3 = e; maybeDone(); });
      w.on('close', () => { closedSeen = true; maybeDone(); });
      await firstStarted;
      w.destroy(withError ? passed : undefined);
      await withTimeout(doneP, 3000);
      await wait(35);
      if (withError) {
        return (
          streamErrors.length === 1 && streamErrors[0] === passed &&
          cbMap.cb2 === passed && cbMap.cb3 === passed
        );
      }
      return (
        streamErrors.length === 0 &&
        Boolean(cbMap.cb2) && cbMap.cb2.code === 'ERR_STREAM_DESTROYED' &&
        Boolean(cbMap.cb3) && cbMap.cb3.code === 'ERR_STREAM_DESTROYED'
      );
    };
    if ((await runQueuedCase(true)) !== true) return false;
    return (await runQueuedCase(false)) === true;
  }],

  ['destroy_inflight_never_cb_and_write_cb_order', async () => {
    let started = false;
    let startResolve;
    const startedP = new Promise((r) => { startResolve = r; });
    const w = new Writable({
      write(v, e, cb) { started = true; startResolve(); },
    });
    const errs = [];
    w.on('error', (e) => errs.push(e));
    const closed = onceClean(w, 'close');
    let userCbCalled = false;
    w.write('x', () => { userCbCalled = true; });
    await startedP;
    w.destroy();
    await closed;
    await wait(30);
    if (!(userCbCalled === false && errs.length === 0 && w.destroyed === true)) return false;

    const order = [];
    let cbArgNoErr = false;
    let needDrainInCb = null;
    const w2 = new Writable({
      objectMode: true, highWaterMark: 1,
      write(v, e, cb) { setImmediate(() => cb()); },
    });
    w2.on('drain', () => order.push('DRAIN'));
    w2.on('finish', () => order.push('FINISH'));
    w2.on('close', () => order.push('CLOSE'));
    const closed2 = onceClean(w2, 'close');
    w2.write('only', (e) => {
      cbArgNoErr = (e === null || e === undefined);
      needDrainInCb = w2.writableNeedDrain;
      order.push('USER_WRITE_CB');
    });
    w2.end();
    await closed2;
    const idxCb = order.indexOf('USER_WRITE_CB');
    const idxFin = order.indexOf('FINISH');
    const idxClose = order.indexOf('CLOSE');
    return (
      cbArgNoErr === true && needDrainInCb === false &&
      idxCb > -1 && idxFin > idxCb && idxClose > idxFin &&
      order.filter((x) => x === 'FINISH').length === 1 &&
      w2.writableFinished === true && w2.destroyed === true
    );
  }],

  ['emit_close_false_internal_closed_flag_ok', async () => {
    const w = new Writable({ write(c, e, cb) { cb(); }, emitClose: false });
    let closeCount = 0;
    let closedInFinish = null;
    let finishedInFinish = null;
    w.on('close', () => { closeCount++; });
    w.on('finish', () => { closedInFinish = w.closed; finishedInFinish = w.writableFinished; });
    const finP = onceClean(w, 'finish');
    w.end();
    await finP;
    await wait(35);
    return (
      closeCount === 0 && closedInFinish === false && finishedInFinish === true &&
      w.closed === true && w.writableFinished === true && w.destroyed === true
    );
  }],

  ['producer_pause_resume_backpressure_ok', async () => {
    const total = 12;
    let next = 0;
    let drainCount = 0;
    let cbCount = 0;
    let maxLen = 0;
    let wroteWhilePaused = false;
    let paused = false;
    let drainNeedAllFalse = true;
    let finishCount = 0;
    const seen = [];
    const w = new Writable({
      objectMode: true, highWaterMark: 3,
      write(v, e, cb) { seen.push(v); setImmediate(() => cb()); },
    });
    w.on('error', () => {});
    w.on('finish', () => { finishCount++; });
    const closed = onceClean(w, 'close');
    w.on('drain', () => {
      drainCount++;
      if (w.writableNeedDrain !== false) drainNeedAllFalse = false;
      paused = false;
      pump();
    });
    function pump() {
      while (next < total) {
        if (paused) wroteWhilePaused = true;
        const v = next++;
        const ok = w.write(v, (e) => { if (!e) cbCount++; });
        if (w.writableLength > maxLen) maxLen = w.writableLength;
        if (!ok) { paused = true; return; }
      }
      if (next >= total && !paused) w.end();
    }
    pump();
    await closed;
    return (
      cbCount === total && maxLen <= 3 && maxLen === 3 &&
      wroteWhilePaused === false && drainNeedAllFalse === true &&
      drainCount >= 1 && drainCount <= total &&
      seen.join(',') === Array.from({ length: total }, (_, i) => String(i)).join(',') &&
      finishCount === 1 && w.writableFinished === true && w.writableNeedDrain === false
    );
  }],

  ['multi_batch_cork_and_async_writev_end_ok', async () => {
    const order = [];
    const w = new Writable({
      write(c, e, cb) { order.push('w:' + c.toString('utf8')); cb(); },
      writev(chunks, cb) { order.push('v:' + chunks.map((x) => x.chunk.toString('utf8')).join('')); cb(); },
    });
    const closed = onceClean(w, 'close');
    w.cork();
    w.write('a1');
    w.write('a2');
    w.uncork();
    w.write('b0');
    w.cork();
    w.write('b1');
    w.write('b2');
    w.uncork();
    w.end();
    await closed;
    if (order.join('|') !== 'v:a1a2|w:b0|v:b1b2') return false;

    const ev = [];
    let vcbDone = false;
    let finishAfterVcb = false;
    const w2 = new Writable({
      write(c, e, cb) { cb(); },
      writev(chunks, cb) {
        ev.push('v_start:' + chunks.length + ':corked=' + w2.writableCorked);
        setTimeout(() => {
          ev.push('v_cb');
          vcbDone = true;
          cb();
        }, 25);
      },
    });
    w2.on('finish', () => { finishAfterVcb = vcbDone; ev.push('finish'); });
    const closed2 = onceClean(w2, 'close');
    w2.cork();
    w2.write('a');
    w2.write('b');
    w2.end();
    ev.push('after_end_sync');
    await closed2;
    return (
      ev.join('>') === 'v_start:2:corked=0>after_end_sync>v_cb>finish' &&
      finishAfterVcb === true && w2.writableFinished === true
    );
  }],
];

for (const [name, fn] of checks) {
  await runCheck(name, fn);
}

const allOk = results.length === 10 && results.every(([, v]) => v === true);
if (!allOk) process.exit(1);
for (const [k, v] of results) {
  process.stdout.write(`${k}=${v ? 'true' : 'false'}\n`);
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
child_wae_crash_exit1_with_and_without_cb=true
child_wae_in_finish_cb_and_error_order=true
child_wae_nocb_and_uncaught_hook_paths=true
child_immediate_wae_blocks_finish_event=true
destroy_err_vs_clean_and_write_cb_err=true
destroy_queued_callbacks_gated_order=true
destroy_inflight_never_cb_and_write_cb_order=true
emit_close_false_internal_closed_flag_ok=true
producer_pause_resume_backpressure_ok=true
multi_batch_cork_and_async_writev_end_ok=true
```

前四项把 write-after-end 的不同触发位置与错误处理组合彻底拆清，全部在独立 `.mjs` 子进程文件中执行并由父进程用 `spawnSync` 捕获结果（超时参数统一传毫秒值 `8000`，子进程 stderr 只在父进程内存里断言子串而不向外打印）。第一项 `child_wae_crash_exit1_with_and_without_cb=true` 证明：不带回调也不挂 `error` 监听地在 `end` 后写数据，子进程收到退出码 **1**、不是被信号杀死，stderr 包含 `ERR_STREAM_WRITE_AFTER_END`；更关键的是**即使给 `write` 传了处理错误的 callback**，只要没给流挂 `error` 监听，子进程依然以退出码 **1** 崩溃，而且子进程标准输出前两行依次是同步代码末尾打印的 `AFTER_SYNC` 和回调里打印的 `CB_RAN ERR_STREAM_WRITE_AFTER_END`——回调确实先用错误对象执行了，随后流仍发射 `error` 事件把进程打死。所谓「我传了 callback 接住错误就安全」在本机完全不成立。第二项 `child_wae_in_finish_cb_and_error_order=true` 在 `finish` 事件回调里做 write-after-end 并挂好 `error` 监听（以 `close` 后的微任务汇总结果，不靠固定睡眠等待），子进程正常退出码 0 且 stderr 为空：五个事件严格依次是进入 `finish`、执行完 `write` 后的下一行同步代码、异步写入回调收到错误、流 `error` 事件收到错误、`close` 事件——精确证明 `write` **不同步抛异常**且同步返回值是 **false**，异步错误先回调、后 `error` 事件、再 `close`。结束时状态里 `writableFinished` 仍为 true（因为 `finish` 早已正常完成过）、`writableEnded` 为 true、`destroyed` 为 true，而 `w.errored` 属性被写入了错误对象（其 `code` 为 write-after-end 错误码）。第三项 `child_wae_nocb_and_uncaught_hook_paths=true` 补齐两个旁支：在 `finish` 里不传回调调用 write（但有 `error` 监听）时只有 `error` 事件报错然后 `close`，结束后 `writableFinished` 仍为 true；传了回调但不挂流 `error` 监听、改用 `process.on('uncaughtException')` 全局钩子观察时，日志顺序依然是先回调收到错误、后未捕获异常钩子收到同一个错误码——再次证明错误回调不拦截 `error` 发射，全局未捕获异常钩子只是观测手段而非推荐的业务错误处理方案。

第四项 `child_immediate_wae_blocks_finish_event=true` 测出与「在 `finish` 里写」截然不同的高危后果：调用 `w.end('abc')` 后**立刻同步**调 `w.write`（此刻 `finish` 尚未发射），同步同样不抛异常且返回 false，随后同样依次触发写入回调错误、流 `error` 事件和 `close` 事件（子进程状态 0、stderr 干净），但是 **`finish` 事件的触发次数是 0**！在 `close` 之后的汇总检查中，`w.writableEnded` 为 true，而 `w.writableFinished` 却是 **false** 且再也不会变 true（流已被错误提前销毁，`w.errored` 记录了错误）。这就是全站反复出现的真实坑：如果调用方只 await 一个 `finish` 事件的 Promise 而不同时处理 `error` 或 `close`，遇到这种竞态晚写错误时 Promise 会永久挂起。对比第二项可见，`finish` 是否已经成功发射过决定了写后错误是「已完成后再报错」还是「中止完成流程」。

第五到第七项深入 `destroy`、自定义 `_write` 错误回调与挂起回调的行为边界。`destroy_err_vs_clean_and_write_cb_err=true` 把三种情况一次测全：第一，流上有一笔异步 `_write` 在途时调 `destroy` 并传入自建错误对象，流严格按先 `error` 后 `close` 发射事件，传给 `error` 事件监听器的正是**同一个错误对象引用**，`finish` 从不触发，之后 `w.destroyed`、`w.closed` 为 true、`w.errored` 与传入错误同一引用，而 `w.writableEnded` 仍是 **false**（`destroy` 不会替你设置 `writableEnded`）；第二，无参干净调用 `w.destroy()` 只发射 `close`，不发射 `error` 和 `finish`，`w.errored` 是 `null`（不是 undefined），`writableEnded` 同样保持 false；第三，自定义 `_write` 主动调用自己的回调并传入错误对象时（模拟后端写入失败），流的行为与外部 `destroy` 不同——先把所有相关写入的用户回调用该错误对象依次调完（第 1 笔回调收到的错误与传入对象引用全等，第 2 笔收到对应错误消息），然后才发射流 `error` 事件（同一对象）和 `close`，同样不发 `finish` 且 `w.errored` 记录该错误、`writableFinished` 保持 false。`destroy_queued_callbacks_gated_order=true` 用门控信号量精确区分了「正在 `_write` 里处理的元素」和「还在内部缓冲队列里未开始的元素」：等第一笔 `_write` 被调用、确认后面两笔还在队列里后再调 `destroy`。传入错误销毁时，流发射一次含该错误对象的 `error` 事件，同时**队列中未开始的两笔写入回调也都会被调用，且收到的是同一个错误对象引用**；无参干净 `destroy()` 时不发射流 `error` 事件，但队列中未开始的两笔写入回调依然会收到错误对象，其错误码是 `ERR_STREAM_DESTROYED`——Node 会替你把还没交给 `_write` 的排队请求回调全部结清，不会让调用方对着排队回调干等。`destroy_inflight_never_cb_and_write_cb_order=true` 则补上了硬币的另一面：如果自定义 `_write` 拿到数据后**故意永远不调它的 `callback`**，调 `destroy()` 后正常触发 `close`、无流错误，但等再久这笔在途写入的用户回调也不会被调用（等待 30 毫秒后标志仍为 false）！原因是回调的完成责任在 `_write` 实现者手里，Node 无法替你完成一笔连你自己的回调都没调的在途写入——所以写自定义 `_write`/`_writev` 必须用 `try/finally` 或统一收尾逻辑保证回调一定会被调用，特别是超时和取消分支。该键后半段还验证了单笔写入的用户回调收到空错误参数、回调内 `writableNeedDrain` 已经恢复为 false、用户回调先于 `finish`、`finish` 先于 `close` 且各只一次。

最后三项覆盖选项开关、真实背压生产循环与跨批次批写。`emit_close_false_internal_closed_flag_ok=true` 验证构造参数 `emitClose: false` 配合 `end()` 的效果：`close` 事件监听计数始终为 0，但 `finish` 正常发射且回调里 `w.closed` 还是 false、`writableFinished` 已是 true；等过 35 毫秒再读，`w.closed` 却变成了 **true**，`w.destroyed` 也是 true。这清楚地说明 `emitClose: false` 只是关闭了对外发射 `close` 事件这个动作，内部关闭状态字段依然会被置真——所以「`w.closed` 为 true」不等于「`close` 事件已经发射过」。`producer_pause_resume_backpressure_ok=true` 模拟完整的生产者背压纪律：高水位设为 3 的对象模式下异步 `_write`，生产者每次写前检查是否处于暂停标志、写完立即更新最大缓冲长度并在 `write` 返回 false 时立刻置暂停退出循环、`drain` 里核对 `writableNeedDrain` 已归 false 后清暂停标志继续推进剩余数据，全部 12 个元素交完且未暂停时调用 `end`。最终结果 12 个用户写入回调全部无错完成、流里收到的元素序列严格是 0 到 11 顺序原值、整个过程中观测到的最大 `writableLength` 恰好是 3 没有越过阈值、暂停期间零写入、`drain` 触发次数落在有效区间内（探针同构脚本实测为 4 个批次周期）、每次 `drain` 内 `writableNeedDrain` 都为 false，最后 `finish` 恰好一次且收尾时 `writableFinished` 为 true、`writableNeedDrain` 为 false。`multi_batch_cork_and_async_writev_end_ok=true` 把 `cork` 的两个剩余工程疑问收尾：其一，跨多批 `cork` 中间穿插未 `cork` 的普通写入时，已 `uncork` 释放的批次按严格全局 FIFO 顺序下发（实测日志为 `_writev` 批 `a1a2`、单块 `_write` 写 `b0`、再 `_writev` 批 `b1b2` 的精确序列，不会把已释放批次和后续写重排）；其二，自定义 `_writev` 异步延迟回调时若流仍处于 cork 状态就调 `end()`，实测 `_writev` 的启动是在 `end()` 调用内同步发生的（日志里 `v_start` 在 `after_end_sync` 之前且长度 2、`writableCorked` 已为 0），但 `'finish'` 事件会一直等到异步 `_writev` 的回调被调用之后才发射（`finish` 回调里检查 `vcbDone` 因果标志严格为 true）——`finish` 尊重最后一个批次的真实完成回调，这也意味着自定义 `_writev` 漏调回调同样会让 `finish` 永远等不到。

## 注意事项与适用边界

- write-after-end 即使传了写入回调也会再发射流 `error` 事件；始终给 Writable 挂 `error` 监听，不要用全局未捕获异常钩子替代流级错误处理。
- `finish` 只代表正常完成路径，错误提前销毁（含 `end` 后立刻写导致的 write-after-end）不会触发它；等待结束须同时考虑 `error` 与 `close`。
- 自定义 `_write` 或 `_writev` 必须保证每次调用最终都执行一次回调；在途 `_write` 若漏调回调，即使外部调 `destroy` 该写入回调也不会被触发。
- 调用 `end()` 后缓冲排空不再发射 `drain`；把 `drain` 仅用于恢复继续生产数据，把 `finish` 与状态标志用于判断正常写完。

