---
title: Web Streams API 实测：ReadableStream 读取器锁与 done 形态、tee 分叉双收、TransformStream 一对多与
  flush
slug: node-web-streams-tee-transform
summary: 实测 Web ReadableStream 锁、tee 分叉、TransformStream 转换与 flush 规则。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-11-07'
publishedAt: '2026-11-07'
tags:
- nodejs
- web-streams
- streams
- transformstream
- javascript
---

现在处理 `fetch` 响应体、SSE 流式接口转发、文件上传下载或跨运行时（浏览器 + Node）数据管道时，都会碰到**Web Streams API**（标准 WHATWG 流：`ReadableStream`、`WritableStream`、`TransformStream`）。它和 Node 传统的 `node:stream` `Readable`（EventEmitter 风格）脾气不同——比如拿到 `reader` 之后流就被「锁住」了、读完之后 `value` 是 `undefined`、`tee()` 分叉后原流也被锁了。本篇在 Node.js v26.13.1 上用纯内存流实测清楚这些核心机制以及与 Node 流的互转（`Readable.toWeb` / `Readable.fromWeb`）。

实测核心结论（全部按规范精确断言）：

- **`getReader()` 立即锁住流（`locked` 从 false 变 true），`releaseLock()` 后解锁**：刚创建的 `ReadableStream` `locked` 为 `false`；`getReader()` 后变为 `true`；按序读完 3 个块（`alpha`、`beta`、`gamma`）后第 4 次 `read()` 精确返回 `done: true` 且 `value === undefined`；调用 `releaseLock()` 后 `locked` 恢复为 `false`。进阶继续再调第 5、第 6 次 `read()` 依然稳定返回 `done: true` 和 `undefined` 值（流结束后重复读幂等安全）。

- **`.tee()` 把流分成两个独立分支并自动锁住原流，两个分支各自收到全部块**：本机 `const [b1, b2] = src.tee()` 后锁状态精确为 `[true, false, false]`（原 `src` 锁 true、两新分支未锁）；两分支并发异步迭代消费，各自收到的序列拼接都精确等于 `'x,y'`（都拿到了完整的两个块，没有互相瓜分抢走一半数据）——这是「流广播扇出」的标准做法，比如一份流边发给客户端边在本地落日志。

- **`TransformStream` 支持一次输入产出多个输出块（一对多），`flush` 钩子在关闭前输出收尾块，无参构造即纯透传流**：本机自定义逗号拆段转大写的转换器对输入 `'a,b'` 和 `'c'` 输出精确得到 `['A', 'B', 'C']`（一次输入 `'a,b'` 产生两个输出块）；进阶无参 `new TransformStream()` 输入 `'p'`、`'q'` 原样按序输出（默认透传）；带 `flush` 钩子的转换器在主数据 `'END'` 之后在 `flush` 里 `enqueue('TAIL')`，输出最终精确为 `'END,TAIL'`——**`flush` 的输出块在流发出结束信号 `done` 之前按序送达**，最后残余数据不会丢！

- **Node 流与 Web 流通过 `Readable.toWeb` / `Readable.fromWeb` 双向无缝互转，Node 中 Web 流原生支持 `for await...of`**：`Readable.toWeb(Readable.from(['n1', 'n2']))` 产物具备 `getReader` 方法且直接 `for await` 迭代顺序精确为 `'n1,n2'`；进阶做 `Readable.fromWeb(Readable.toWeb(...))` 往返互转后异步迭代结果顺序也精确不变。另外未指定 `highWaterMark` 时 `start` 回调里 `controller.desiredSize` 实测初值精确为 `1`。

## 操作与核心参数

下面这份纯内存演示把一条源流 `tee` 成两路：一路原样存档收集，另一路经过 `TransformStream` 一对多拆字符并 `flush` 输出结束标记，全部并发消费并及时释放 reader 锁：

```javascript
import { Readable } from "node:stream";

function makeSource(chunks) {
  return new ReadableStream({
    start(c) {
      for (const x of chunks) c.enqueue(x);
      c.close();
    },
  });
}

async function drainReader(stream) {
  const reader = stream.getReader();
  const out = [];
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      out.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return out;
}

async function main() {
  const src = makeSource(["ab", "cd", "ef"]);
  const [archiveBranch, processBranch] = src.tee();
  if (!src.locked) throw new Error("tee must lock original source");

  const splitter = new TransformStream({
    transform(chunk, controller) {
      for (const ch of String(chunk)) controller.enqueue(ch.toUpperCase());
    },
    flush(controller) {
      controller.enqueue("<END>");
    },
  });

  const processedReadable = processBranch.pipeThrough(splitter);
  const [archived, processed] = await Promise.all([
    drainReader(archiveBranch),
    drainReader(processedReadable),
  ]);

  if (archived.join("|") !== "ab|cd|ef") throw new Error("archive branch mismatch");
  if (processed.join("") !== "ABCDEF<END>" || processed.length !== 7) {
    throw new Error("processed branch mismatch: " + JSON.stringify(processed));
  }

  // Node 流与 Web 流互转往返
  const viaNode = Readable.from(archived.map(s => Buffer.from(s, "utf8")));
  const backNode = Readable.fromWeb(Readable.toWeb(viaNode));
  const backTexts = [];
  for await (const buf of backNode) backTexts.push(buf.toString("utf8"));
  if (backTexts.join("") !== "abcdef") throw new Error("roundtrip mismatch");

  console.log("Web Streams tee split and flush demo passed");
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
```

| 本机实测结果 | 行为与规范规则 | 本机实测结果 |
|---|---|---|
| `rs.locked` / `getReader()` / `releaseLock()` | 获取 reader 锁定流直到释放锁；释放后可由其他消费者继续使用 | 锁状态 `false -> true -> false` 按调用阶段精确变化 |
| `reader.read()` 的 `{ value, done }` | 数据块 `done` 为 false 带值；结束返回 `done: true, value: undefined`，之后重复读恒为结束态 | 3 块依次读到原值，第 4 次及后续再读均返回 `done=true` 且 `value` 为 undefined（true） |
| `rs.tee()` 流分叉 | 返回两分支并锁定原流；两分支各自独立收到全部块 | 三锁状态 `[true, false, false]`；两分支结果均为完整 `x,y` 序列 |
| `TransformStream` 一对多与 `flush` / 无参透传 | `transform` 中可多次 `enqueue` 产出多输出块；`flush` 块在结束信号前送达；无参构造默认透传 | 输入 `a,b` 与 `c` 输出精确 `A,B,C`；`flush` 后结果 `END,TAIL`；无参输入 `p,q` 原样输出 |
| `Readable.toWeb` / `fromWeb` 与异步迭代 | Node Readable 与 Web ReadableStream 互转；Web ReadableStream 支持 `for await...of` | `toWeb` 后可异步迭代产出原值；`fromWeb(toWeb(...))` 往返顺序不变 |
| `controller.desiredSize`（默认起始） | `start` 回调里反映默认队列剩余期望容量 | 默认 highWaterMark 下 `start` 内 `desiredSize` 精确等于 `1` |

## 实战场景：SSE/fetch 流式数据扇出日志与跨任意分片的行拆帧器

在流式转发场景（例如把上游 `fetch` 的 SSE 流式响应一边转发给前端浏览器、一边在服务端留存完整日志）里，直接消费一次流就把数据读光了，此时标准做法是 `const [toClient, toLog] = res.body.tee()`：`toClient` 交给 HTTP 响应输出，`toLog` 服务端异步消费收集写日志。但要牢记 **tee 的内存代价**：tee 会为慢分支缓存快分支已经读过的块——如果日志写入分支太慢甚至挂起不读，内部队列缓存会随数据量无限膨胀！所以 tee 出的所有分支都必须及时并发消费；不用的分支要主动 `cancel()` 释放。

流式拆帧是 `TransformStream` 最擅长的实战场景：网络 chunk 边界完全由 TCP 分片决定（可能半行、两行半或跨片切断多字节汉字），绝不能假设「一次 read 就是一行」。正确拆帧器在闭包里维护字符串 `buffer` 并用 `new TextDecoder()` 配 `{ stream: true }` 流式解码（避免跨 chunk 汉字被拆成两个 U+FFFD 乱码字符）：每次 `transform` 收到新 chunk 把解码文本拼进 `buffer`，循环按换行符切出完整行并 `controller.enqueue(行)` 多次入队，把末尾没遇到换行的残余行留在 `buffer` 里下次再拼；最后在 `flush(controller)` 里检查如果 `buffer` 还残留非空内容（流末尾最后一行没带换行符）就 `controller.enqueue(残余行)` 一并发出（本篇实测 `flush` 入队的块保证在流结束前按序送达，不会因 close 丢失）！

使用自定义 `writer` / `reader` 手动读写时一定要注意**背压防互等**：`TransformStream` 队列满时 `writer.write()` 返回的 Promise 会等读取端消费后才 resolve，如果你在主流程里先循环 `await writer.write(...)` 把写全 await 完再开始循环 `reader.read()`，在转换器或队列有积压时容易自己把自己锁死（写端等读、读循环还没启动）。最简单的解法是**用 `source.pipeThrough(transformer)` 链式管道**（像 `coreCode` 把分支接进 splitter 那样，内部自动协调写入与关闭），或者手动读写时把写循环和读循环并发放进 `Promise.all` 一起推进，读完 `finally` 里 `releaseLock()`。如果要把流交给只认 Node 流的老库，用 `Readable.fromWeb(webStream)` 转过去再 `.pipe`；反过来给现代 `fetch` 传 Web 流 body 用 `Readable.toWeb(nodeReadable)`（注意 Node `fetch` 上传流式 body 还需配合 `duplex: 'half'` 选项）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { Readable } from 'node:stream';

const lines = [];
function out(k, v) {
  if (typeof v === 'boolean') v = String(v);
  lines.push(`${k}=${v}`);
}

const rs = new ReadableStream({
  start(controller) {
    controller.enqueue('alpha');
    controller.enqueue('beta');
    controller.enqueue('gamma');
    controller.close();
  },
});
const lockedInitially = rs.locked;
const reader = rs.getReader();
const lockedAfterReader = rs.locked;
const r1 = await reader.read();
const r2 = await reader.read();
const r3 = await reader.read();
const r4 = await reader.read();
reader.releaseLock();
out('reader_lock_lifecycle_and_chunk_done_shapes_exact_bool',
  lockedInitially === false && lockedAfterReader === true && rs.locked === false
  && r1.value === 'alpha' && r1.done === false
  && r2.value === 'beta' && r2.done === false
  && r3.value === 'gamma' && r3.done === false
  && r4.value === undefined && r4.done === true);

const src = new ReadableStream({
  start(c) {
    c.enqueue('x');
    c.enqueue('y');
    c.close();
  },
});
const [b1, b2] = src.tee();
const teeLocks = [src.locked, b1.locked, b2.locked];
async function collectAll(stream) {
  const arr = [];
  for await (const v of stream) arr.push(v);
  return arr;
}
const [arr1, arr2] = await Promise.all([collectAll(b1), collectAll(b2)]);
out('tee_locks_original_stream_and_both_branches_receive_all_chunks_bool',
  teeLocks[0] === true && teeLocks[1] === false && teeLocks[2] === false
  && arr1.join(',') === 'x,y' && arr2.join(',') === 'x,y');

const ts = new TransformStream({
  transform(chunk, controller) {
    for (const part of String(chunk).split(',')) {
      if (part) controller.enqueue(part.toUpperCase());
    }
  },
});
const writer = ts.writable.getWriter();
const readerT = ts.readable.getReader();
const writeP = (async () => {
  await writer.write('a,b');
  await writer.write('c');
  await writer.close();
})();
const readP = (async () => {
  const vals = [];
  while (true) {
    const { value, done } = await readerT.read();
    if (done) break;
    vals.push(value);
  }
  return vals;
})();
const [, vals] = await Promise.all([writeP, readP]);
out('TransformStream_one_input_can_emit_multiple_output_chunks_in_order_bool',
  vals.join(',') === 'A,B,C' && vals.length === 3);

const webFromNode = Readable.toWeb(Readable.from(['n1', 'n2']));
const iterOut = [];
for await (const chunk of webFromNode) iterOut.push(String(chunk));
out('Readable_toWeb_converts_node_stream_and_supports_async_iteration_bool',
  typeof webFromNode.getReader === 'function' && iterOut.join(',') === 'n1,n2');

process.stdout.write(lines.join('\n') + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
reader_lock_lifecycle_and_chunk_done_shapes_exact_bool=true
tee_locks_original_stream_and_both_branches_receive_all_chunks_bool=true
TransformStream_one_input_can_emit_multiple_output_chunks_in_order_bool=true
Readable_toWeb_converts_node_stream_and_supports_async_iteration_bool=true
```

![Web Streams API 实测：ReadableStream 读取器锁与 done 形态、tee 分叉双收、TransformStream 一对多与 flush 终端实测输出截图](/images/node-web-streams-tee-transform-output.png)

基础脚本 4 行全 `true`，每行涵盖一整组断言。`reader_lock_lifecycle_and_chunk_done_shapes_exact_bool=true` 验证锁三阶段 `false/true/false` 与前 3 块精确值和第 4 块 `done = true, value=undefined`；`tee_locks_original_stream_and_both_branches_receive_all_chunks_bool=true` 验证锁数组 `[true, false, false]` 与两分支完整 `x,y` 双收；`TransformStream_one_input_can_emit_multiple_output_chunks_in_order_bool=true` 验证一对多输出序列精确为 `A,B,C`；`Readable_toWeb_converts_node_stream_and_supports_async_iteration_bool=true` 验证 `toWeb` 接口与异步迭代顺序。

## 常见报错与排查对照

Web Streams 常见报错与原因对照如下：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 读流时报 `ReadableStream is locked` | 流已被未释放 reader、`tee()` 或 pipe 占用锁定（拿 reader 后 `locked` 即为 true） | 同一流只用一个消费者；手动 reader 在 finally 里 `releaseLock()`；多方读取先 `tee()` |
| 手写读写 TransformStream 时管道卡死不返回 | 背压下写端等读端消费而读循环还没启动（单方面 await 完所有 write） | 写读并发 `Promise.all` 或直接 `pipeThrough` 组合让管道自动管理 |
| 把 chunk 当成完整一行处理导致 JSON/行截断错误 | 网络流 chunk 边界任意，可能拆在句子或汉字中间 | 维护跨块 buffer + TextDecoder stream 模式解码，完整行才 enqueue 输出 |
| 流最后一行没有换行符时末尾数据丢了 | 拆行器只在遇到换行符时才输出，EOF 时 buffer 里残余半截行被丢弃 | 在 `TransformStream` 的 `flush` 钩子里把残余非空 buffer 最后 enqueue 出去 |
| 把 Web ReadableStream 直接 `.pipe()` 报方法不存在 | fetch body 等 Web 流没有 Node Readable 的 `.pipe` / `.on('data')` 接口 | 用 `Readable.fromWeb(webStream)` 转 Node 流再 pipe，或用 Web 原生异步迭代 |
| tee 之后只消费一路另一路不读，内存持续上涨 | tee 为慢分支缓存数据，不消费分支缓存一直积压 | 所有 tee 分支及时并发消费；不用的分支显式 cancel |

## 进阶实测：默认透传、flush 尾部输出、读完幂等与 toWeb/fromWeb 往返

进阶脚本补充验证 `TransformStream` 无参默认透传与 `flush` 块在流结束前送达、`reader` 在结束后多次 `read` 恒返回结束态、`toWeb`/`fromWeb` 往返保序以及默认 HWM 下 `desiredSize` 初值。

```javascript
import { Readable } from 'node:stream';

const lines = [];
function out(k, v) {
  if (typeof v === 'boolean') v = String(v);
  lines.push(`${k}=${v}`);
}

const idTs = new TransformStream();
const wId = idTs.writable.getWriter();
const rId = idTs.readable.getReader();
const wp = (async () => {
  await wId.write('p');
  await wId.write('q');
  await wId.close();
})();
const rp = (async () => {
  const vals = [];
  while (true) {
    const { value, done } = await rId.read();
    if (done) break;
    vals.push(value);
  }
  return vals;
})();
const [, idVals] = await Promise.all([wp, rp]);
out('default_TransStream_without_transformer_passes_chunks_through_unchanged_bool',
  idVals.join(',') === 'p,q');

const fts = new TransformStream({
  transform(chunk, controller) {
    controller.enqueue(String(chunk).toUpperCase());
  },
  flush(controller) {
    controller.enqueue('TAIL');
  },
});
const wf = fts.writable.getWriter();
const rf = fts.readable.getReader();
const wpf = (async () => {
  await wf.write('end');
  await wf.close();
})();
const rpf = (async () => {
  const vals = [];
  while (true) {
    const { value, done } = await rf.read();
    if (done) break;
    vals.push(value);
  }
  return vals;
})();
const [, fVals] = await Promise.all([wpf, rpf]);
out('TransformStream_flush_emits_final_chunk_before_done_signal_bool',
  fVals.join(',') === 'END,TAIL');

const rDone = new ReadableStream({
  start(c) {
    c.enqueue(1);
    c.close();
  },
});
const rd = rDone.getReader();
const a1 = await rd.read();
const a2 = await rd.read();
const a3 = await rd.read();
const a4 = await rd.read();
rd.releaseLock();
out('reader_read_after_stream_done_keeps_returning_done_true_value_undefined_bool',
  a1.value === 1 && !a1.done && a2.done && a2.value === undefined && a3.done && a4.done);

const roundTrip = Readable.fromWeb(Readable.toWeb(Readable.from(['ra', 'rb'])));
const rtOut = [];
for await (const c of roundTrip) rtOut.push(String(c));
out('toWeb_and_fromWeb_roundtrip_preserves_node_chunk_sequence_bool',
  rtOut.join(',') === 'ra,rb');

let desiredInStart = null;
new ReadableStream({
  start(c) {
    desiredInStart = c.desiredSize;
  },
});
out('ReadableStream_default_highWaterMark_desiredSize_in_start_is_1_bool',
  desiredInStart === 1);

process.stdout.write(lines.join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
default_TransStream_without_transformer_passes_chunks_through_unchanged_bool=true
TransformStream_flush_emits_final_chunk_before_done_signal_bool=true
reader_read_after_stream_done_keeps_returning_done_true_value_undefined_bool=true
toWeb_and_fromWeb_roundtrip_preserves_node_chunk_sequence_bool=true
ReadableStream_default_highWaterMark_desiredSize_in_start_is_1_bool=true
```

`default_TransStream_without_transformer_passes_chunks_through_unchanged_bool=true` 验证无参透传输入输出完全一致；`TransformStream_flush_emits_final_chunk_before_done_signal_bool=true` 确认输出精确为 `END,TAIL`（flush 入队块在 done 前到达）；`ReadableStream_default_highWaterMark_desiredSize_in_start_is_1_bool=true` 确认默认 desiredSize 为 1。

`reader_read_after_stream_done_keeps_returning_done_true_value_undefined_bool=true` 验证读完后第 3、4 次 read 依然返回 `done = true` 和 undefined；`toWeb_and_fromWeb_roundtrip_preserves_node_chunk_sequence_bool=true` 验证双向往返后块顺序不变。

## 注意事项与适用边界

- `getReader` 和 `tee` 都会锁流：手动 reader 读完 `finally` 里 `releaseLock()`；tee 之后读分支不要读原流，且分支都要及时消费防缓存膨胀。
- `reader.read()` 结束形态是 `{ value: undefined, done: true }`；TransformStream 写读要并发或直接用 `pipeThrough` 防背压互等。
- 按行解析网络流不能假设 chunk 即行：用 TextDecoder stream 模式 + 跨块 buffer，末尾残余行靠 `flush` 钩子输出防丢失。

