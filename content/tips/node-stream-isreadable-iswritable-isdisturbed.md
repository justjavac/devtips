---
title: stream 四个状态谓词：isWritable 的 null 与扰动时机
slug: node-stream-isreadable-iswritable-isdisturbed
summary: 四个流谓词不全是布尔：读懂 null、读取侧扰动标记与错误发射延迟才能判准状态。
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-08-20'
publishedAt: '2026-08-20'
tags:
- nodejs
- stream
- isdisturbed
- isreadable
---

Node.js 的 `node:stream` 模块导出的 isErrored、isReadable、isWritable、isDisturbed 四个状态谓词，返回值并不全是 true 或 false，各自的状态更新时机也跨事件循环节拍，按布尔直觉硬套极易写错分支。

本篇统一按 [isErrored, isReadable, isWritable, isDisturbed] 顺序记录四元组快照，在 Node.js v26.13.1（Windows）实测，并用 `setImmediate` 做跨拍等待基线而不用固定毫秒睡眠。第一条反直觉结论是含 `null`：纯 `Writable` 上 `isReadable` 为 `null`，纯 `Readable` 上 `isWritable` 为 `null`；对 `null`、`undefined`、空对象、字符串、数组、函数 6 种非流输入，四元组统一是 `[false, null, null, false]`，即 `isReadable` 与 `isWritable` 都返回 `null`，`isErrored` 与 `isDisturbed` 都返回 `false`。

为什么非流给 `null`？直接查看本机函数源码文本可见：isReadable 先查流内部覆盖标记，再查对象的 `readable` 属性是否为布尔值，不是布尔就返回 `null`；isWritable 对称地查 `writable` 属性。纯 `Writable` 的 `w.readable` 实测为 `undefined` 故得 `null`；若普通对象写了布尔属性如 `{ readable: true }`，检查继续往下但真实流能力检查不通过，返回 `false`（实测 `[false, false, null, false]`）。所以判断「当前可写」用 `Boolean(isWritable(s))` 或严格等于 `true`，不要写「`isWritable` 严格等于 false 才算不可写」——非流和只读流给的是 `null`，严格比较会漏判。

其余三条规律围绕时间线：isDisturbed 只衡量读取侧是否被消费或中止扰动——push 数据、push(null) 都不改它，同步 `.read()` 同拍立即变 true，挂 `.on('data')` 同步注册当下仍 false、过 tick 才 true；`destroy()` 即使无错也立即让它变 true，而纯写流 `write`/`end` 完全不影响它。isErrored 跟踪内部错误状态而非事件次数：`destroy(err)` 刚同步返回时还是 false（四元组已是 `[false, false, false, true]`），过一个 tick 才变 true；手动 `.emit('error', err)` 等多久都不会让它变 true。纯 `Readable` 的 `push(null)` 未消费时 `isReadable` 仍为 true，直到消费触发 `'end'` 才变 false。

## 操作与核心参数

核心代码用统一 quad 函数按固定顺序采集四个谓词快照，跑五组对照：非流普通对象、纯 `Writable` 新建与 `end` 后、纯 `Readable` 从新建到 push 数据、push null 再到消费触发 `'end'`、以及 `PassThrough` 分别 `destroy(err)` 与手动 `emit('error')` 的同步即刻和过一个 `setImmediate` tick 对比。每组先用 `node:assert/strict` 深度相等硬断言再输出。

错误测试均提前挂 `'error'` 监听器防进程崩溃。最终打印六行 `JSON.stringify` 固定数组（布尔与 `null` 原样输出，无地址或随机值）：非流为 `[false,null,null,false]`，写流结束变 `[false,null,false,false]`，EOF 未消费保持初值而 end 后变 `[false,false,null,true]`，错误销毁 `isErrored` 从 false 变 true，手动 emit 保持 `[false,true,true,false]`。多次运行 stdout 逐字节一致、stderr 为空。

```javascript
import assert from 'node:assert/strict';
import { Readable, Writable, PassThrough, isErrored, isReadable, isWritable, isDisturbed } from 'node:stream';
const tick = () => new Promise((resolve) => setImmediate(resolve));
const quad = (s) => [isErrored(s), isReadable(s), isWritable(s), isDisturbed(s)];
assert.deepStrictEqual(quad({}), [false, null, null, false]);
const w = new Writable({ write(c, e, cb) { cb(); } });
const qW0 = quad(w);
w.end();
await tick();
const qW1 = quad(w);
const r = new Readable({ read() {} });
const qR0 = quad(r);
r.push('abc');
const qPush = quad(r);
r.push(null);
const qEof = quad(r);
const endP = new Promise((resolve) => r.once('end', resolve));
r.resume();
await endP;
const qEnd = quad(r);
const p1 = new PassThrough();
p1.on('error', () => {});
p1.destroy(new Error('demo'));
const qDestroySync = quad(p1);
await tick();
const qDestroyTick = quad(p1);
const p2 = new PassThrough();
p2.on('error', () => {});
p2.emit('error', new Error('manual'));
const qEmitSync = quad(p2);
await tick();
const qEmitTick = quad(p2);

assert.deepStrictEqual(qDestroySync, [false, false, false, true]);
assert.deepStrictEqual(qDestroyTick, [true, false, false, true]);
assert.deepStrictEqual(qEmitSync, [false, true, true, false]);
assert.deepStrictEqual(qEmitTick, [false, true, true, false]);

console.log('T_NONSTREAM=' + JSON.stringify(quad({})));
console.log('T_W_LIVE_END=' + JSON.stringify([qW0, qW1]));
console.log('T_R_PUSH_EOF=' + JSON.stringify([qR0, qPush, qEof]));
console.log('T_R_END=' + JSON.stringify(qEnd));
console.log('T_DESTROY_TICKS=' + JSON.stringify([qDestroySync, qDestroyTick]));
console.log('T_MANUAL_EMIT=' + JSON.stringify(qEmitTick));
```

| 本机实测触发时机与边界 | 返回语义与类型 | 本机实测触发时机与边界 |
|---|---|---|
| `isErrored(stream)` 第一参 | 返回布尔值，判断内部错误状态标记是否已确立 | 非流恒为 false；`destroy(err)` 同步当下仍 false，错误发射后 tick 才 true；手动 emit 不变 |
| `isReadable(stream)` 第一参 | 流还有可读方向且未消费结束时返回 true，不可读或已结束返回 false，不适用为 null | 非流与纯只写流为 null；push(null) 未消费仍为 true；消费到 end 或 destroy 后变 false |
| `isWritable(stream)` 第一参 | 流还有可写方向且未结束时返回 true，可写方向关闭返回 false，不适用为 null | 非流与纯只读流为 null；纯写流 end 后变 false；双工流 end 只关写端后变 false |
| `isDisturbed(stream)` 第一参 | 返回布尔值，表示读取侧是否已被读取消费或中止销毁扰动 | 非流为 false；写流读写结束不影响它；同步 read 立即 true，on data 下一 tick 才 true |
| 四参数调用 arity 与模块导出引用关系 | 四个导出函数 `.length` 都为 1，各自只接收一个流或待测对象参数 | 命名导出与默认导出对象 `stream.isReadable` 等四个同名属性引用完全相等 |
| 对六种常见非流输入的容错四元组返回矩阵测试 | 对 null、undefined、普通对象、字符串、数组、函数不抛异常 | 六种非流四元组统一 `[false,null,null,false]`；布尔属性伪造对象另走布尔检查分支 |
| 同步拉取与监听器流动等三种消费方式事件源对比 | 区分同步拉取 `.read()`、流动模式 `.on("data")` 与 `pipe` 转发三种消费方式 | 同步 read 同拍翻转 disturbed；on data 同步注册当下未翻转；pipe 后源端 disturbed 变 true |
| `setImmediate` 事件循环节拍等待基线 | 用一次性事件循环检查阶段 Promise 等待内部销毁与流动调度落定 | 本篇所有跨拍断言只等 setImmediate 固定拍数；destroy(err) 的 isErrored 在首拍后即稳定 true |

## 可复用流消费封装中的状态判断排错

考虑防御性封装 `safeConsume(stream)`：上游可能传来全新可读流、已被别人读过一部分的流、只写流，或因封装失误传来普通对象。第一处易错是方向检查：有人写 `isWritable(s)` 严格等于 false 就视为不可写——但只读流和普通对象给的是 `null`，严格比较为假，非可写对象反而漏过。想要布尔语义统一写 `!isWritable(s)` 或 `Boolean(isWritable(s))`；只有业务确实要区分「流有写方向但已关闭（false）」与「无写方向或非流（null）」时才显式判 `=== null`。`isErrored` 与 `isDisturbed` 没有这个问题，它们对测试样本恒返回布尔值。

第二处是判断「能否从头交给我消费」。`isReadable` 为 true 既可能是全新流，也可能是已被 `.read()` 读走一部分、甚至已 `push(null)` 等消费的流。进阶实验会证明读走一部分后 `isReadable` 仍为 true 而 `isDisturbed` 已是 true。因此想确认读取侧尚未被动过，应同时看 `isReadable(s)` 为 true 且 `isDisturbed(s)` 为 false。反过来也不能把 `isDisturbed` 为 true 当成「已正常读完 EOF」：同步读过一半、`.on('data')` 消费中、被人提前无错 `destroy()` 都会让它为 true。而 `push(null)` 后若还没消费，流虽然不会再产新数据，`isReadable` 仍为 true、`isDisturbed` 仍为 false，此时接手消费依然能读到缓冲里的剩余数据并等到 `'end'`。

第三处是错误断言时机。测试或 finally 里刚写完 `s.destroy(err)` 立刻同步断言 `isErrored(s)` 为 true 会失败：此刻 `isReadable` 与 `isWritable` 已变 false、`isDisturbed` 已变 true，`isErrored` 却仍 false，要等错误发射落定的后续 tick（本篇稳定基线为一个 `setImmediate`）才变 true，且 `.errored` 指向同一 Error 实例、`'error'` 监听器收到一次同一引用。若代码里是手动 `emit('error', e)`，`isErrored` 会一直是 false 而流未必关闭，所以排查「明明进了 error 回调为什么 `isErrored` 是 false」先分清错误触发路径。工程代码还应使用这四个官方谓词而非偷读 `_readableState` 私有字段，避免跨版本内部结构变动。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import assert from 'node:assert/strict';
import streamDefault, { Readable, Writable, PassThrough, isErrored, isReadable, isWritable, isDisturbed } from 'node:stream';

const tick = () => new Promise((resolve) => setImmediate(resolve));
const quad = (s) => [isErrored(s), isReadable(s), isWritable(s), isDisturbed(s)];

async function checkExportsArityDefaultSame() {
  const fns = [isErrored, isReadable, isWritable, isDisturbed];
  return fns.every((f) => typeof f === 'function' && f.length === 1)
    && streamDefault.isErrored === isErrored
    && streamDefault.isReadable === isReadable
    && streamDefault.isWritable === isWritable
    && streamDefault.isDisturbed === isDisturbed;
}

async function checkNonstreamSixMatrix() {
  const inputs = [null, undefined, {}, 'str', [1, 2], () => {}];
  for (const v of inputs) {
    assert.deepStrictEqual(quad(v), [false, null, null, false]);
    assert.strictEqual(isReadable(v), null);
    assert.strictEqual(isWritable(v), null);
  }
  assert.strictEqual(isWritable({}) === false, false);
  assert.strictEqual(isReadable({}) === false, false);
  return true;
}

async function checkPureWritableLifecycle() {
  const w = new Writable({ write(chunk, enc, cb) { cb(); } });
  const q0 = quad(w);
  w.write('a');
  const q1 = quad(w);
  w.end();
  await tick();
  const q2 = quad(w);
  assert.deepStrictEqual(q0, [false, null, true, false]);
  assert.deepStrictEqual(q1, [false, null, true, false]);
  assert.deepStrictEqual(q2, [false, null, false, false]);
  return w.writableEnded === true && w.readable === undefined && w.writable === false;
}

async function checkReadablePushAndEndTimeline() {
  const r = new Readable({ read() {} });
  const snaps = [];
  snaps.push(quad(r));
  r.push('data1');
  snaps.push(quad(r));
  r.push(null);
  snaps.push(quad(r));
  const endP = new Promise((resolve) => r.once('end', resolve));
  r.resume();
  await endP;
  snaps.push(quad(r));
  const endedFlag = r.readableEnded;
  await tick();
  snaps.push(quad(r));
  assert.deepStrictEqual(snaps, [
    [false, true, null, false],
    [false, true, null, false],
    [false, true, null, false],
    [false, false, null, true],
    [false, false, null, true],
  ]);
  return endedFlag === true;
}

async function checkDestroyErrDelayedErrored() {
  const p1 = new PassThrough();
  const seen = [];
  p1.on('error', (e) => seen.push(e));
  const err = new Error('x1');
  p1.destroy(err);
  const immediate = quad(p1);
  await tick();
  const later = quad(p1);
  assert.deepStrictEqual(immediate, [false, false, false, true]);
  assert.deepStrictEqual(later, [true, false, false, true]);
  return seen.length === 1 && seen[0] === err && p1.errored !== null;
}

async function checkManualEmitErrorNoState() {
  const p2 = new PassThrough();
  const seen = [];
  p2.on('error', (e) => seen.push(e));
  const err = new Error('manual_emit');
  p2.emit('error', err);
  const immediate = quad(p2);
  await tick();
  const later = quad(p2);
  assert.deepStrictEqual(immediate, [false, true, true, false]);
  assert.deepStrictEqual(later, [false, true, true, false]);
  return seen.length === 1 && seen[0] === err;
}

async function checkDestroyCleanMarksDisturbed() {
  const r3 = new Readable({ read() {} });
  r3.destroy();
  const immediate = quad(r3);
  await tick();
  const later = quad(r3);
  assert.deepStrictEqual(immediate, [false, false, null, true]);
  assert.deepStrictEqual(later, [false, false, null, true]);
  return r3.destroyed === true && isErrored(r3) === false;
}

async function checkFlowingDataDisturbedTiming() {
  const r4 = new Readable({ read() {} });
  r4.push('abc');
  const d0 = isDisturbed(r4);
  const got = [];
  r4.on('data', (c) => got.push(c.toString()));
  const d1 = isDisturbed(r4);
  await tick();
  const d2 = isDisturbed(r4);
  return d0 === false && d1 === false && d2 === true && got.join('') === 'abc';
}

async function checkSyncReadDisturbedImmediate() {
  const p = new PassThrough();
  p.write('abc');
  const before = isDisturbed(p);
  const chunk = p.read();
  const after = isDisturbed(p);
  p.destroy();
  return before === false && after === true && String(chunk) === 'abc';
}

async function checkDuplexEndHalfClose() {
  const pt = new PassThrough();
  const q0 = quad(pt);
  pt.end();
  await tick();
  const q1 = quad(pt);
  assert.deepStrictEqual(q0, [false, true, true, false]);
  return q1[0] === false && q1[1] === true && q1[2] === false && q1[3] === false && pt.writableEnded === true;
}

const CHECKS = [
  ['exports_arity_default_same', checkExportsArityDefaultSame],
  ['nonstream_six_matrix', checkNonstreamSixMatrix],
  ['pure_writable_lifecycle', checkPureWritableLifecycle],
  ['readable_push_and_end_timeline', checkReadablePushAndEndTimeline],
  ['destroy_err_delayed_errored', checkDestroyErrDelayedErrored],
  ['manual_emit_error_no_state', checkManualEmitErrorNoState],
  ['destroy_clean_marks_disturbed', checkDestroyCleanMarksDisturbed],
  ['flowing_data_disturbed_timing', checkFlowingDataDisturbedTiming],
  ['sync_read_disturbed_immediate', checkSyncReadDisturbedImmediate],
  ['duplex_end_half_close', checkDuplexEndHalfClose],
];

async function main() {
  const results = [];
  for (const [key, fn] of CHECKS) {
    let ok = false;
    try {
      ok = (await fn()) === true;
    } catch {
      ok = false;
    }
    results.push([key, ok]);
  }
  if (results.length !== 10 || !results.every(([, v]) => v === true)) {
    for (const [k, v] of results) {
      if (v !== true) process.stdout.write('FAILED ' + k + '\n');
    }
    process.exit(1);
  }
  process.stdout.write(results.map(([k]) => k + '=true').join('\n') + '\n');
}

main().catch(() => {
  process.stdout.write('MAIN_FAILED\n');
  process.exit(1);
});
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
exports_arity_default_same=true
nonstream_six_matrix=true
pure_writable_lifecycle=true
readable_push_and_end_timeline=true
destroy_err_delayed_errored=true
manual_emit_error_no_state=true
destroy_clean_marks_disturbed=true
flowing_data_disturbed_timing=true
sync_read_disturbed_immediate=true
duplex_end_half_close=true
```

![stream 四个状态谓词：isWritable 的 null 与扰动时机 终端实测输出截图](/images/node-stream-isreadable-iswritable-isdisturbed-output.png)

basic 前两项锁定导出与 `null` 基线。`exports_arity_default_same=true` 验证四个函数都是 `'function'` 且 `.length` 为 1，默认导出对象上的四个同名方法 `stream.isX` 与命名导出 `===` 引用相等，CJS 解构与 ESM 导入拿到同一函数。`nonstream_six_matrix=true` 对 `[null, undefined, {}, 'str', [1, 2], () => {}]` 逐个调用不抛错，`quad` 全部等于 `[false, null, null, false]`，并严格验证 `isReadable({})` 和 `isWritable({})` 均为 `null`、而 `isWritable({})` 严格等于 `false` 这个表达式结果为 false——专治「把 null 当 false 严格比较」的误判。

`pure_writable_lifecycle=true` 追踪纯写流三拍：新建为 `[false, null, true, false]`（`w.readable` 实测是 `undefined`）；`w.write('a')` 后仍相同；`w.end()` 等一个 tick 后变 `[false, null, false, false]`，`w.writableEnded` 为 true，全程 `isDisturbed` 一直 false，证明它不管写入侧。`readable_push_and_end_timeline=true` 五个快照中，初始、push 数据后、push(null) 后三拍全是 `[false, true, null, false]`——数据在缓冲未算消费，EOF 信号推入也未消费完；随后 `resume()` 消费到 `'end'` 回调那一刻立即采样为 `[false, false, null, true]` 且 `r.readableEnded` 为 true，再过 tick 仍稳定不变。

中间两项是最震撼的错误对照。`destroy_err_delayed_errored=true` 给 `PassThrough` 挂好监听器后 `destroy(new Error('x1'))`：同步下一行采样精确为 `[false, false, false, true]`（可读可写已 false、disturbed 已 true，唯独 errored 还 false）；过一个 `setImmediate` tick 后变 `[true, false, false, true]`，监听器恰好调用 1 次且收到同一 Error 引用，`p1.errored` 非 null。`manual_emit_error_no_state=true` 手动 `emit('error', ...)`：同步与过 tick 后都保持 `[false, true, true, false]`，监听器虽收到一次同一实例，流内部错误状态却完全没变。

最后四项补全销毁、消费节拍与双工半关闭。`destroy_clean_marks_disturbed=true` 纯 `Readable` 无参 `destroy()` 同步与 tick 后都是 `[false, false, null, true]`：无错销毁不置 `isErrored`，但立即置 `isDisturbed` 并关读取能力。`flowing_data_disturbed_timing=true` 测得注册前 `d0` false、`.on('data')` 注册同步当下 `d1` false、过 tick 后 `d2` true 且收到数据为 `'abc'`；对照 `sync_read_disturbed_immediate=true` 在 `PassThrough` 写 `'abc'` 后同步 `.read()` 取到 `'abc'` 的同一拍 `isDisturbed` 已是 true。`duplex_end_half_close=true` 显示双工初始 `[false, true, true, false]`，`pt.end()` 过 tick 后四项依次为 false、true、false、false（写关读开未读故未扰动）且 `writableEnded` 为 true。

## 常见报错与排查对照

下表汇总使用这四个谓词最常见的八类误判、触发原因与正确写法。排查时先核对四元组顺序、null 与 false 差异，以及采样点是在同步执行中还是后续事件循环 tick。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| isWritable 判断不可写却漏放普通对象 | 普通对象和只读流上 isWritable 返回 null，严格等于 false 的比较结果为 false | 改用 !isWritable(s) 或 Boolean 真值判断；要区分不适用时才单独判 === null |
| destroy 报错后立刻断言 isErrored 失败 | destroy(err) 同步返回时内部错误发射尚未完成，errorEmitted 状态还是 false | 在 error 事件回调里判断，或等待 setImmediate tick 后再读 isErrored |
| 手动 emit 错误后 isErrored 仍是 false | 手动 EventEmitter emit 只通知监听器，不设置内部错误发射与 errored 状态 | 业务错误销毁走标准 destroy(err) 路径；不要用 isErrored 统计 error 事件次数 |
| 测错误流导致进程未捕获崩溃退出 | 给流 destroy(err) 或 emit error 前没有挂任何 error 事件监听器 | 所有预期错误实验先挂 on(error) 监听器再触发，并断言回调次数与参数身份 |
| push(null) 后马上判断流不可读 | push(null) 只写入 EOF 标记，未消费完前 isReadable 与 readableEnded 都未翻转 | 等真正触发 end 事件后再判结束；不要拿 push(null) 当消费完成信号 |
| 以为 isDisturbed 为 true 就是读完了 | disturbed 表示读取侧被读过或被 destroy 中止扰动，读一半或提前销毁也会变 true | 结合 isReadable 与 readableEnded 判断是否正常消费完，勿把 disturbed 当完成态 |
| 用 on(data) 注册后同步断言已扰动失败 | 流动模式从注册监听器到真正推送消费数据跨异步调度步骤 | 同步断言放在 read() 调用后；测 on(data) 时等 setImmediate 或数据回调后再断言 |
| 把只写流写完后的 disturbed 当成异常 | isDisturbed 只跟踪读取侧扰动，纯 Writable 写入和 end 都不改变它 | 判断写流状态用 isWritable 与 writableEnded；只对可读方向用 isDisturbed 判消费 |

## 严格 null 矩阵、双层销毁与管道双侧时间线

进阶脚本做十个组合验证：已结束写流与只读流/非流在 `isWritable` 上的三态矩阵、双工流干净销毁后两方向同时 false、`isErrored` 与 `isDisturbed` 恒布尔而另两者跨 boolean 和 null、`.errored` 与传入 Error 身份一致，以及手动 emit 后再无错 `destroy()` 的两阶段表现。

随后进入完整消费链：`pipe` 跑完后源读侧与目标写侧的四元组对照、读 2 字节再销毁的快照链、带未读缓冲 `PassThrough` 从写后 end 到 `.read()` 再到 `'end'` 的三拍时间线、push(null) 后不消费跨 tick 看 `readableEnded` 不变，以及带布尔 `readable`/`writable` 属性的普通对象如何被识别为非可用流。

```javascript
import assert from 'node:assert/strict';
import { Readable, Writable, PassThrough, isErrored, isReadable, isWritable, isDisturbed } from 'node:stream';

const tick = () => new Promise((resolve) => setImmediate(resolve));
const quad = (s) => [isErrored(s), isReadable(s), isWritable(s), isDisturbed(s)];

async function checkIswritableNullStrictMatrix() {
  const w = new Writable({ write(c, e, cb) { cb(); } });
  w.end();
  await tick();
  const r = new Readable({ read() {} });
  assert.strictEqual(isWritable(w), false);
  assert.strictEqual(isWritable(w) === null, false);
  assert.strictEqual(isWritable(r), null);
  assert.strictEqual(isWritable(r) === false, false);
  assert.strictEqual(isWritable({}), null);
  assert.strictEqual(isWritable({}) === false, false);
  assert.strictEqual(Boolean(isWritable(r)), false);
  assert.strictEqual(Boolean(isWritable({})), false);
  assert.strictEqual(Boolean(isWritable(w)), false);
  r.destroy();
  return true;
}

async function checkIsreadableDirectionMatrix() {
  const w = new Writable({ write(c, e, cb) { cb(); } });
  const r = new Readable({ read() {} });
  const pt = new PassThrough();
  assert.strictEqual(isReadable(w), null);
  assert.strictEqual(isReadable(r), true);
  assert.strictEqual(isReadable(pt), true);
  assert.strictEqual(isWritable(pt), true);
  pt.destroy();
  await tick();
  assert.deepStrictEqual(quad(pt), [false, false, false, true]);
  w.destroy();
  r.destroy();
  return isReadable(w) === null;
}

async function checkIsErroredAlwaysBoolean() {
  const samples = [null, undefined, {}, 'x', 123, new Readable({ read() {} }), new Writable({ write(c, e, cb) { cb(); } })];
  const wErr = new PassThrough();
  wErr.on('error', () => {});
  wErr.destroy(new Error('be'));
  samples.push(wErr);
  await tick();
  for (const s of samples) {
    if (typeof isErrored(s) !== 'boolean' || typeof isDisturbed(s) !== 'boolean') return false;
  }
  const typesR = samples.map((s) => typeof isReadable(s));
  const typesW = samples.map((s) => typeof isWritable(s));
  wErr.destroy();
  return typesR.includes('object') && typesW.includes('object') && typesR.includes('boolean') && typesW.includes('boolean');
}

async function checkDestroyErrListenerAndProp() {
  const p = new PassThrough();
  const seen = [];
  const err = new Error('eid');
  p.on('error', (e) => seen.push(e));
  p.destroy(err);
  const syncFlag = isErrored(p);
  await tick();
  await tick();
  return syncFlag === false && isErrored(p) === true && p.errored === err && seen.length === 1 && seen[0] === err;
}

async function checkManualEmitThenCleanDestroy() {
  const p = new PassThrough();
  const seen = [];
  const err = new Error('manual_only');
  p.on('error', (e) => seen.push(e));
  p.emit('error', err);
  await tick();
  await tick();
  const afterTwoTicks = quad(p);
  p.destroy();
  await tick();
  assert.deepStrictEqual(afterTwoTicks, [false, true, true, false]);
  assert.deepStrictEqual(quad(p), [false, false, false, true]);
  return seen.length === 1 && seen[0] === err && isErrored(p) === false;
}

async function checkPipeConsumptionTwoSides() {
  const src = Readable.from(['ab', 'cd']);
  const chunks = [];
  const dst = new Writable({ write(c, e, cb) { chunks.push(c.toString()); cb(); } });
  const before = [quad(src), quad(dst)];
  src.pipe(dst);
  await new Promise((resolve) => dst.once('finish', resolve));
  await tick();
  assert.deepStrictEqual(before, [[false, true, null, false], [false, null, true, false]]);
  assert.deepStrictEqual(quad(src), [false, false, null, true]);
  assert.deepStrictEqual(quad(dst), [false, null, false, false]);
  return chunks.join('') === 'abcd' && src.readableEnded === true && dst.writableEnded === true;
}

async function checkPartialConsumeThenDestroy() {
  const r = new Readable({ read() {} });
  r.push('abcdef');
  const d0 = isDisturbed(r);
  const part = r.read(2);
  const qPart = quad(r);
  const endedPart = r.readableEnded;
  r.destroy();
  const qDestroy = quad(r);
  assert.deepStrictEqual(qPart, [false, true, null, true]);
  assert.deepStrictEqual(qDestroy, [false, false, null, true]);
  return d0 === false && String(part) === 'ab' && endedPart === false;
}

async function checkPassThroughUnreadToEndTimeline() {
  const pt = new PassThrough();
  pt.write('abc');
  pt.end();
  await tick();
  const s1 = quad(pt);
  const v = pt.read();
  const s2 = quad(pt);
  pt.resume();
  if (!pt.readableEnded) {
    await new Promise((resolve) => pt.once('end', resolve));
  }
  await tick();
  const s3 = quad(pt);
  assert.deepStrictEqual(s1, [false, true, false, false]);
  assert.deepStrictEqual(s2, [false, true, false, true]);
  assert.deepStrictEqual(s3, [false, false, false, true]);
  return String(v) === 'abc' && pt.readableEnded === true;
}

async function checkPushNullUnconsumedReadableEnded() {
  const r = new Readable({ read() {} });
  r.push('abc');
  r.push(null);
  const syncFlag = r.readableEnded;
  const syncQuad = quad(r);
  await tick();
  const laterFlag = r.readableEnded;
  assert.deepStrictEqual(syncQuad, [false, true, null, false]);
  assert.deepStrictEqual(quad(r), [false, true, null, false]);
  r.destroy();
  return syncFlag === false && laterFlag === false;
}

async function checkBooleanPropDuckObjectBoundary() {
  const onlyReadable = { readable: true };
  const onlyWritable = { writable: true };
  const bothProps = { readable: true, writable: true };
  assert.deepStrictEqual(quad(onlyReadable), [false, false, null, false]);
  assert.deepStrictEqual(quad(onlyWritable), [false, null, false, false]);
  assert.deepStrictEqual(quad(bothProps), [false, false, false, false]);
  assert.deepStrictEqual(quad({}), [false, null, null, false]);
  return true;
}

const CHECKS = [
  ['iswritable_null_strict_matrix', checkIswritableNullStrictMatrix],
  ['isreadable_direction_matrix', checkIsreadableDirectionMatrix],
  ['is_errored_always_boolean', checkIsErroredAlwaysBoolean],
  ['destroy_err_listener_and_prop', checkDestroyErrListenerAndProp],
  ['manual_emit_then_clean_destroy', checkManualEmitThenCleanDestroy],
  ['pipe_consumption_two_sides', checkPipeConsumptionTwoSides],
  ['partial_consume_then_destroy', checkPartialConsumeThenDestroy],
  ['passthrough_unread_to_end_timeline', checkPassThroughUnreadToEndTimeline],
  ['push_null_unconsumed_readable_ended', checkPushNullUnconsumedReadableEnded],
  ['boolean_prop_duck_object_boundary', checkBooleanPropDuckObjectBoundary],
];

async function main() {
  const results = [];
  for (const [key, fn] of CHECKS) {
    let ok = false;
    try {
      ok = (await fn()) === true;
    } catch {
      ok = false;
    }
    results.push([key, ok]);
  }
  if (results.length !== 10 || !results.every(([, v]) => v === true)) {
    for (const [k, v] of results) {
      if (v !== true) process.stdout.write('FAILED ' + k + '\n');
    }
    process.exit(1);
  }
  process.stdout.write(results.map(([k]) => k + '=true').join('\n') + '\n');
}

main().catch(() => {
  process.stdout.write('MAIN_FAILED\n');
  process.exit(1);
});
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
iswritable_null_strict_matrix=true
isreadable_direction_matrix=true
is_errored_always_boolean=true
destroy_err_listener_and_prop=true
manual_emit_then_clean_destroy=true
pipe_consumption_two_sides=true
partial_consume_then_destroy=true
passthrough_unread_to_end_timeline=true
push_null_unconsumed_readable_ended=true
boolean_prop_duck_object_boundary=true
```

前三项钉死类型与方向。`iswritable_null_strict_matrix=true` 区分三种「不可写」：已 `end` 的纯写流 `isWritable` 严格 `=== false`；纯只读流和 `{}` 严格 `=== null`；三者经 `Boolean(...)` 转换统一为 false。`isreadable_direction_matrix=true` 验证纯写流 `isReadable` 为 null、纯可读流和双工流为 true，`PassThrough` 无错销毁过 tick 后 `quad` 精确为 `[false, false, false, true]`。`is_errored_always_boolean=true` 在包含 `null`、`undefined`、普通对象、字符串、数字 123、活流和已错销毁流的样本上断言 `isErrored` 与 `isDisturbed` 的 `typeof` 恒为 `'boolean'`，同时 `isReadable`/`isWritable` 返回类型同时覆盖 `'boolean'` 和 `'object'`（`typeof null` 就是 `'object'`），所以写类型守卫必须用 `=== null` 显式区分，不能只看 `typeof`。

接下来两项锁定错误身份与后续销毁。`destroy_err_listener_and_prop=true` 调 `destroy(err)` 同步读到 `isErrored` 为 false，连过两个 tick 后变 true、`p.errored === err` 同一实例、监听器只调 1 次且参数同一引用，状态落定后稳定。`manual_emit_then_clean_destroy=true` 先手动 emit 错误，等两个 tick 四元组仍是 `[false, true, true, false]`；随后调无错 `p.destroy()` 再过 tick 变为 `[false, false, false, true]`——流被销毁、disturbed 变 true，但 `isErrored` 仍 false！这说明手动 emit 的错误既不当下置位，也不会潜伏到后续销毁时改标志；`isErrored` 只读内部错误槽，不记录事件历史。

中间两项拆解管道与部分消费。`pipe_consumption_two_sides=true` 用 `Readable.from` 经 `pipe` 接 `Writable`，启动前两元组为 `[false, true, null, false]` 与 `[false, null, true, false]`；等目标 `'finish'` 加 tick 后源端变 `[false, false, null, true]`，目标写端却是 `[false, null, false, false]`（disturbed 仍 false）——同一管道让上游读侧扰动翻转、下游写侧保持不变，拼接数据为 `'abcd'` 且两端 ended 属性为 true。`partial_consume_then_destroy=true` push `'abcdef'` 后先确认 `d0` false，`read(2)` 得 `'ab'` 时 `quad` 为 `[false, true, null, true]` 且 `readableEnded` 为 false，再 `destroy()` 变 `[false, false, null, true]`——清晰展示「未动 → 部分消费已扰动但未结束 → 销毁后仍扰动但不可读」三阶段。

最后三项收尾缓冲与鸭子判定。`passthrough_unread_to_end_timeline=true` 写 `'abc'` 加 `end()` 未读时快照 `[false, true, false, false]`；同步 `.read()` 取出 `'abc'` 后变 `[false, true, false, true]`（已读故 disturbed 真，尚未 end 故 readable 真）；`resume()` 至 `'end'` 过 tick 变 `[false, false, false, true]`。`push_null_unconsumed_readable_ended=true` 在 push 数据和 null 后故意不消费：同步和过一个 `setImmediate` tick 后 `r.readableEnded` 都仍是 false、`quad` 保持 `[false, true, null, false]`——光等时间不会让缓冲自动排空，`'end'` 要消费侧读完才发。`boolean_prop_duck_object_boundary=true` 验证布尔属性对象的边界：仅带 `{ readable: true }` 的普通对象四元组为 `[false, false, null, false]`，仅 `writable: true` 为 `[false, null, false, false]`，两者都给布尔值为 `[false, false, false, false]`，而空对象为 `[false, null, null, false]`——有布尔属性就继续查真实流能力，不过则给 false；属性非布尔才提前给 null。另实测只伪造原型缺内部状态的对象会让谓词抛 TypeError，勿拿原型链伪装流。

## 注意事项与适用边界

- 判断流「当前可写」用 `Boolean(isWritable(s))` 或严格等于 `true`；不要用 `isWritable(s) === false` 拦非流，因为非流给的是 `null`。
- `destroy(err)` 后立刻同步读 `isErrored` 会得到 `false`，等一个 `setImmediate` tick 或在 `error` 回调里再读；测错误前必须先挂 `error` 监听器。
- `isDisturbed` 为 true 只代表读取侧被消费过或被 destroy 中止，不代表读完了 EOF；手动 `emit("error")` 也不会让 `isErrored` 变 true。
- 谓词对 `{}`、`null` 等普通非流容错返回固定值，但对只伪造原型缺内部状态的对象可能抛 TypeError；业务代码请用官方谓词替代读私有字段。

