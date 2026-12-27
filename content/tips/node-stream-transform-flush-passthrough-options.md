---
title: Node Transform 的 flush、选项命名与背压顺序实测
slug: node-stream-transform-flush-passthrough-options
summary: 构造选项写 transform 与 flush，收尾靠 flush 吐出缓存且回调只调一次。
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-08-06'
publishedAt: '2026-08-06'
tags:
- nodejs
- stream
- transform
---

本篇聚焦 Node 传统 `node:stream` 中 `Transform` 与 `PassThrough` 的自定义转换机制：构造器 `transform`/`flush` 选项、子类 `_transform`/`_flush` 命名差异、`PassThrough` 按块变换边界、跨块半行组帧的收尾冲刷、`decodeStrings` 对 `chunk` 与 `encoding` 参数的控制，以及暂挂转换回调时的队列顺序保证。

自定义转换流最容易混淆的是两套命名：构造器选项写不带下划线的 `transform` 和 `flush`，继承覆写则写带下划线的 `_transform` 和 `_flush`。Node.js v26.13.1 实测两者都正常工作：选项写法对 `'ab'`、`'cd'`、`end('ef')` 输出 `['AB', 'CD', 'EF', '|TAIL_FLUSH']`；子类写法对 `'xy'`、`end('z')` 输出 `['XY', 'Z', '::SUB_FLUSH']`，且 `_transform` 在类原型上而非实例自有属性上。但若在 `extends Transform` 子类里漏下划线写成 `transform` 方法，后果比静默不生效更严重：实测 `end` 时同步抛出 `ERR_METHOD_NOT_IMPLEMENTED`，因为基类 `Transform.prototype._transform` 本身就是未实现的抛错方法。而漏名的 `extends PassThrough` 子类确实会原样透传，因为 `PassThrough` 自己在原型上实现了 `_transform`。

`PassThrough` 是 `Transform` 的子类（`instanceof Transform` 为 True），默认原样转发并保持写入块顺序，但它也接受 `transform` 选项并替换默认透传 `_transform`：逐块反转 `'abc'` 和 `'def'` 得到 `'cba'` 和 `'fed'`，拼接为 `'cbafed'` 而非 `'fedcba'`——chunk 边界不等于业务消息边界。跨块操作必须在转换器里缓存状态：`transform` 用 `parts.pop()` 留下未闭合尾段、推出完整行，再在 `flush` 中把剩余缓存推出并调用 `cb()`。实测 `'line1\nline'`、`'2\npart3_no_new'`、`end('line')` 产出精确为 `['line1\n', 'line2\n', 'part3_no_newline<EOF_TAIL>']`，漏写 `flush` 会让最后跨块拼成的 `'part3_no_newline'` 永远卡在缓存里丢失。

第三组实测涉及 `decodeStrings`、`setEncoding` 和回调背压契约。默认 `decodeStrings` 为 True 时，即便先调 `t.setEncoding('utf8')`，`_transform` 收到的 `chunk` 仍是 `Buffer` 且第二参数 `enc` 精确为 `'buffer'`——所以 `enc + ':' + Buffer.isBuffer(chunk)` 拼出 `'buffer:true'`（`'buffer'` 加冒号加 `'true'`），而下游 `for await` 收到的是字符串 `'hi'`。设 `decodeStrings: false` 后写字符串 `'xy'` 才给字符串 chunk 且 `enc` 为 `'utf8'`（拼出 `'string:utf8:xy'`）；若写 `Buffer`，chunk 仍是 `Buffer` 且 `enc` 为 `'buffer'`。最后，暂存首个块的 `cb` 先不调时，后续写入块不会插队也不会提前进入 `_transform`：实测挂起期间新进入的块列表只有 `['a']`，手动放行后五个块严格按 `'a'` 到 `'e'` 顺序输出。全文流均用 `for await` 消费到自然结束，不制造未捕获错误。

## 操作与核心参数

下面这段 46 行 ESM 代码只用内存流并以 `for await` 消费到自然结束，不写文件、不联网，也不在 `end` 后再 `write`。依次演示构造选项大写加尾缀冲刷、`PassThrough` 自定义 `transform` 按块反转得 `'cbafed'`、跨块行组帧在 `flush` 中吐出无换行残段，以及默认 `decodeStrings` 下 `_transform` 第二参数为 `'buffer'` 而可读端经 `setEncoding('utf8')` 收到字符串的对照。四行输出均为 `JSON.stringify` 的纯 ASCII 标签行，跨轮逐字节一致。

```javascript
import { Transform, PassThrough } from 'node:stream';

async function collect(r) {
  const out = [];
  for await (const c of r) out.push(Buffer.isBuffer(c) ? c.toString('utf8') : c);
  return out;
}
const t1 = new Transform({
  transform(chunk, enc, cb) { cb(null, chunk.toString('utf8').toUpperCase()); },
  flush(cb) { cb(null, '|TAIL_FLUSH'); },
});
t1.write('ab');
t1.end('cd');
process.stdout.write('opt_upper_flush=' + JSON.stringify(await collect(t1)) + '\n');
const pt = new PassThrough({
  transform(chunk, enc, cb) { cb(null, chunk.toString('utf8').split('').reverse().join('')); },
});
pt.write('abc');
pt.end('def');
process.stdout.write('pt_reverse_chunks=' + JSON.stringify(await collect(pt)) + '\n');
let pending = '';
const lineT = new Transform({
  transform(chunk, enc, cb) {
    pending += chunk.toString('utf8');
    const parts = pending.split('\n');
    pending = parts.pop();
    for (const line of parts) this.push(line + '\n');
    cb();
  },
  flush(cb) {
    if (pending.length > 0) this.push(pending + '<EOF_TAIL>');
    cb();
  },
});
lineT.write('line1\nline');
lineT.end('2\nlast_no_nl');
process.stdout.write('line_flush=' + JSON.stringify(await collect(lineT)) + '\n');
const args = [];
const t2 = new Transform({
  transform(chunk, enc, cb) { args.push(typeof chunk + ':' + enc + ':' + Buffer.isBuffer(chunk)); cb(null, chunk); },
});
t2.setEncoding('utf8');
t2.end('hi');
const r2 = [];
for await (const ch of t2) r2.push(typeof ch + ':' + ch);
process.stdout.write('decodeStrings_default=' + JSON.stringify(args) + ' readable=' + JSON.stringify(r2) + '\n');
```

| 关键坑点与适用建议 | 本机实测行为 | 关键坑点与适用建议 |
|---|---|---|
| `new Transform({ transform, flush })` | 选项函数名为不带下划线的 `transform` 与 `flush`，默认读写均非对象模式 | `callback(null, data)` 会自动把非空 `data` 推给可读端，也可自己 `this.push` 后调空 `cb()` |
| `class T extends Transform` 覆写方法 | 覆写带下划线的 `_transform` 与 `_flush`，实例自身 `hasOwnProperty` 为 False | 漏下划线写成 `transform` 方法不会覆盖基类，调用时同步抛 `ERR_METHOD_NOT_IMPLEMENTED` |
| `PassThrough` 默认与自定义选项 | `instanceof Transform` 为 True，默认原样透传；传 `transform` 选项则替换默认转换 | 逐块反转 `'abc'`、`'def'` 得 `'cbafed'`，证明 chunk 边界不等于业务记录边界 |
| `flush` 回调与空流触发 | 流结束前排空收尾逻辑，本机实测空流直接 `end()` 也会恰好调用一次 `flush` | 无输入写入时 `transform` 不执行但 `flush` 照跑；末尾无论是否 push 都必须调用 `cb()` |
| `decodeStrings: true`（默认）与 `enc` | 写字符串进 `_transform` 时 `chunk` 是 `Buffer`，第二参数 `enc` 精确为 `'buffer'` | 不要依赖 `enc` 当 `'utf8'` 解码字符串，处理字节时显式写 `chunk.toString('utf8')` |
| `decodeStrings: false` 的输入类型 | 写字符串 `'xy'` 时 `typeof chunk` 为 `'string'` 且 `enc` 为 `'utf8'` | 若写入的本来就是 `Buffer`，`chunk` 仍为 `Buffer` 且 `enc` 为 `'buffer'` |
| `setEncoding` 与可读端块类型 | 默认 `decodeStrings` 下调用 `t.setEncoding('utf8')` 后 `for await` 收到 `'string'` | 它只影响可读端输出类型，不会把进入 `_transform` 的 `chunk` 变回字符串 |
| 暂挂 `_transform` 回调的背压 | 首个 `cb` 未调期间后续写入块排队，连 `_transform` 都不会提前进入 | 手动放行后严格按先进先出顺序输出；每个 `_transform` 的 `cb` 必须恰好调用一次 |

## 日志采集器按行解析与末尾残行保留改造

设想你在写日志采集转发器：上游通过 `write` 不断送来字符串或 `Buffer`，块长任意，一行日志可能被切在两个写入块之间，也可能多块挤在一起，最后一行结束时还常常没有换行符。初版用 `new PassThrough({ transform })` 对每个块直接 `split` 换行后立刻推出，跨块半行被切成两条碎片，末尾无换行残段也在流结束时丢失——这和逐块反转得到 `'cbafed'` 同因，都是把 chunk 边界当成了记录边界。

正确做法是维护跨块缓存：放在闭包变量 `let pending = ''` 或实例 `this.buf` 上（本机两种都验证通过）。每次 `transform` 把 `chunk` 按 UTF-8 拼入缓存后 `split('\n')`，用 `pending = parts.pop()` 留下最后一段未闭合尾巴，对其余完整行循环 `this.push(line + '\n')` 后调 `cb()`；`flush` 里若缓存非空就 `this.push` 剩余残段并清空缓存，最后调 `cb()`。实测 `'line1\nline'`、`'2\npart3_no_new'`、`end('line')` 精确产出 `'line1\n'`、`'line2\n'` 和跨三块拼成的 `'part3_no_newline<EOF_TAIL>'`，末行不再丢失。

若下游要直接收对象，可设 `readableObjectMode: true` 加 `writableObjectMode: false`（默认两侧均为 False，非对象可读端推普通对象会报参数类型错）。本机实测此组合下写入 `'abc'` 和 `end('defgh')` 在 `_transform` 里仍是 `Buffer`（默认 `decodeStrings: true`），可经 `cb(null, { len, text, wasBuffer })` 推出普通对象，下游 `for await` 拿到两个 `typeof` 为 `'object'` 的项、`len` 分别为 `3` 和 `5`。解析失败时在回调里把错误传给 `cb(err)`，不要在流外裸抛异常。 消费端统一用 `for await` 读到自然结束，写入严格先 `write` 后最后一次 `end`——`end()` 后再 `write()` 会触发 `ERR_STREAM_WRITE_AFTER_END`。不要主动调带错误的 `destroy(err)` 去强制收尾，避免未捕获异常打断进程；本篇所有流都自然读完且 stderr 为 `0` 字节。若只需在透传末尾附加统计尾缀而不改主体，`new PassThrough({ flush })` 就是已验证的轻量写法：对 `'ab'` 实测输出 `['ab', '|PT_FLUSH']`，透传与收尾附加互不干扰。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { Transform, PassThrough } from 'node:stream';

async function collectChunks(readable) {
  const chunks = [];
  for await (const c of readable) {
    chunks.push(typeof c === 'string' ? c : Buffer.isBuffer(c) ? c.toString('utf8') : c);
  }
  return chunks;
}

function eq(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

async function checkTransformOptUpperFlush() {
  const t = new Transform({
    transform(chunk, encoding, callback) {
      callback(null, chunk.toString('utf8').toUpperCase());
    },
    flush(callback) {
      callback(null, '|TAIL_FLUSH');
    },
  });
  t.write('ab');
  t.write('cd');
  t.end('ef');
  const chunks = await collectChunks(t);
  return eq(chunks, ['AB', 'CD', 'EF', '|TAIL_FLUSH']) && chunks.join('') === 'ABCDEF|TAIL_FLUSH' && t.readableObjectMode === false && t.writableObjectMode === false;
}

async function checkPushMultiAndFilter() {
  const t = new Transform({
    transform(chunk, enc, cb) {
      const str = chunk.toString('utf8');
      if (str === 'skip') { cb(); return; }
      for (const part of str.split(',')) {
        if (part) this.push('<' + part + '>');
      }
      cb();
    },
    flush(cb) {
      this.push('|END');
      cb();
    },
  });
  t.write('a,b');
  t.write('skip');
  t.end('c');
  const chunks = await collectChunks(t);
  return eq(chunks, ['<a>', '<b>', '<c>', '|END']) && chunks.join('') === '<a><b><c>|END';
}

async function checkSubclassTransformFlush() {
  class UpperTailTransform extends Transform {
    _transform(chunk, encoding, cb) {
      cb(null, chunk.toString('utf8').toUpperCase());
    }
    _flush(cb) {
      this.push('::SUB_FLUSH');
      cb();
    }
  }
  const st = new UpperTailTransform();
  st.write('xy');
  st.end('z');
  const chunks = await collectChunks(st);
  return (
    eq(chunks, ['XY', 'Z', '::SUB_FLUSH']) &&
    chunks.join('') === 'XYZ::SUB_FLUSH' &&
    Object.prototype.hasOwnProperty.call(st, '_transform') === false &&
    typeof st._transform === 'function'
  );
}

async function checkPassthroughDefaultIdentity() {
  const pt = new PassThrough();
  pt.write('hello ');
  pt.end('world');
  const chunks = await collectChunks(pt);
  return pt instanceof Transform && typeof pt._transform === 'function' && eq(chunks, ['hello ', 'world']) && chunks.join('') === 'hello world';
}

async function checkPassthroughTransformOption() {
  const pt = new PassThrough({
    transform(chunk, enc, cb) {
      cb(null, Buffer.from(chunk.toString('utf8').split('').reverse().join('')));
    },
  });
  pt.write('abc');
  pt.end('def');
  const chunks = await collectChunks(pt);
  return eq(chunks, ['cba', 'fed']) && chunks.join('') === 'cbafed' && chunks.join('') !== 'fedcba';
}

async function checkLineFramingFlushTail() {
  const t = new Transform({
    transform(chunk, enc, cb) {
      this.buf = (this.buf || '') + chunk.toString('utf8');
      const parts = this.buf.split('\n');
      this.buf = parts.pop();
      for (const line of parts) {
        this.push(line + '\n');
      }
      cb();
    },
    flush(cb) {
      if (this.buf && this.buf.length > 0) this.push(this.buf + '<EOF_TAIL>');
      this.buf = '';
      cb();
    },
  });
  t.write('line1\nline');
  t.write('2\npart3_no_new');
  t.end('line');
  const chunks = await collectChunks(t);
  return eq(chunks, ['line1\n', 'line2\n', 'part3_no_newline<EOF_TAIL>']) && chunks.join('') === 'line1\nline2\npart3_no_newline<EOF_TAIL>';
}

async function checkLineFramingClosureState() {
  let pending = '';
  const t = new Transform({
    transform(chunk, enc, cb) {
      pending += chunk.toString('utf8');
      const parts = pending.split('\n');
      pending = parts.pop();
      for (const line of parts) {
        this.push(line + '\n');
      }
      cb();
    },
    flush(cb) {
      if (pending.length > 0) this.push(pending);
      pending = '';
      cb();
    },
  });
  t.write('alpha\nbe');
  t.write('ta\ngamma');
  t.end();
  const chunks = await collectChunks(t);
  return eq(chunks, ['alpha\n', 'beta\n', 'gamma']) && chunks.join('') === 'alpha\nbeta\ngamma' && pending === '';
}

async function checkAsymObjectModeObjects() {
  const t = new Transform({
    readableObjectMode: true,
    writableObjectMode: false,
    transform(chunk, enc, cb) {
      const isBuf = Buffer.isBuffer(chunk);
      const s = chunk.toString('utf8');
      cb(null, { len: s.length, text: s, wasBuffer: isBuf });
    },
  });
  t.write('abc');
  t.end('defgh');
  const items = await collectChunks(t);
  return (
    items.length === 2 &&
    items.every(x => typeof x === 'object' && x !== null && x.wasBuffer === true) &&
    items[0].len === 3 && items[0].text === 'abc' &&
    items[1].len === 5 && items[1].text === 'defgh' &&
    t.readableObjectMode === true && t.writableObjectMode === false
  );
}

async function checkSetEncodingReadableOnly() {
  const encs = [];
  const exactArgs = [];
  const t = new Transform({
    transform(chunk, enc, cb) {
      encs.push(enc + ':' + Buffer.isBuffer(chunk));
      exactArgs.push(enc + '|' + chunk.toString('utf8'));
      cb(null, chunk);
    },
  });
  t.setEncoding('utf8');
  t.write('hi');
  t.end();
  const r = [];
  for await (const ch of t) r.push(typeof ch + ':' + ch);
  return eq(encs, ['buffer:true']) && eq(exactArgs, ['buffer|hi']) && eq(r, ['string:hi']);
}

async function checkDecodeStringsFalseString() {
  const encs = [];
  const t = new Transform({
    decodeStrings: false,
    transform(chunk, enc, cb) {
      encs.push(typeof chunk + ':' + enc + ':' + chunk);
      cb(null, chunk);
    },
  });
  t.end('xy');
  const r = [];
  for await (const ch of t) r.push(ch.toString('utf8'));
  return eq(encs, ['string:utf8:xy']) && eq(r, ['xy']);
}

const checks = [
  ['transform_opt_upper_flush', checkTransformOptUpperFlush],
  ['push_multi_and_filter', checkPushMultiAndFilter],
  ['subclass_transform_flush', checkSubclassTransformFlush],
  ['passthrough_default_identity', checkPassthroughDefaultIdentity],
  ['passthrough_transform_option', checkPassthroughTransformOption],
  ['line_framing_flush_tail', checkLineFramingFlushTail],
  ['line_framing_closure_state', checkLineFramingClosureState],
  ['asym_object_mode_objects', checkAsymObjectModeObjects],
  ['set_encoding_readable_only', checkSetEncodingReadableOnly],
  ['decode_strings_false_string', checkDecodeStringsFalseString],
];

const results = [];
for (const [name, fn] of checks) {
  try {
    results.push([name, (await fn()) === true]);
  } catch {
    results.push([name, false]);
  }
}
const failed = results.filter(([, ok]) => !ok).map(([name]) => name);
if (failed.length > 0) {
  process.stderr.write('basic failed checks: ' + failed.join(',') + '\n');
  process.exit(1);
}
process.stdout.write(results.map(([name]) => name + '=true').join('\n') + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
transform_opt_upper_flush=true
push_multi_and_filter=true
subclass_transform_flush=true
passthrough_default_identity=true
passthrough_transform_option=true
line_framing_flush_tail=true
line_framing_closure_state=true
asym_object_mode_objects=true
set_encoding_readable_only=true
decode_strings_false_string=true
```

![Node Transform 的 flush、选项命名与背压顺序实测 终端实测输出截图](/images/node-stream-transform-flush-passthrough-options-output.png)

基础脚本前两条标记对比构造选项下两种数据推送方式。`transform_opt_upper_flush=true` 验证 `new Transform` 传 `transform` 与 `flush` 选项（键名都不带下划线）时，把输入逐块 `toUpperCase()` 经 `callback(null, ...)` 推出，并在 `flush` 里以 `callback(null, '|TAIL_FLUSH')` 追加尾数据：依次 `write('ab')`、`write('cd')`、`end('ef')` 后收集块精确为 `['AB', 'CD', 'EF', '|TAIL_FLUSH']`、拼接为 `'ABCDEF|TAIL_FLUSH'`，且实例默认 `readableObjectMode` 与 `writableObjectMode` 均为 `false`。`push_multi_and_filter=true` 演示手动 `this.push` 加空 `cb()` 的灵活性：对 `'a,b'` 拆分后循环推入 `'<a>'`、`'<b>'` 再调无参 `cb()`，对 `'skip'` 什么都不推直接 `cb()` 实现整块过滤丢弃，在 `flush` 里用 `this.push('|END')` 后 `cb()`，最终收集块精确为 `['<a>', '<b>', '<c>', '|END']`——一次输入对应零个、一个或多个输出块完全由转换器逻辑决定。

接着两条标记对照子类写法和 `PassThrough` 家族身份。`subclass_transform_flush=true` 定义 `extends Transform` 子类并覆写 `_transform` 与 `_flush`（方法名带下划线），对 `'xy'` 和 `end('z')` 收集到精确数组 `['XY', 'Z', '::SUB_FLUSH']`、拼接 `'XYZ::SUB_FLUSH'`，同时断言 `Object.prototype.hasOwnProperty.call(st, '_transform')` 为 False 而 `typeof st._transform` 为 `'function'`——方法定义在原型链上而非实例自有属性上。`passthrough_default_identity=true` 与 `passthrough_transform_option=true` 把 `PassThrough` 的两面摆在一起：前者 `instanceof Transform` 为 True、`typeof pt._transform` 为 `'function'`，写入 `'hello '` 与 `'world'` 原样收到块 `['hello ', 'world']`（保持写入块边界透传）；后者给 `PassThrough` 传了自定义 `transform` 选项逐块反转，块变成 `['cba', 'fed']`、拼接精确为 `'cbafed'` 且不等于 `'fedcba'`——选项 `transform` 覆盖了默认透传实现，而分块处理的边界特征也原样暴露出来。

`line_framing_flush_tail=true` 和 `line_framing_closure_state=true` 从两个实现细节验证跨块行组帧的可靠性。前者把缓存挂在实例 `this.buf` 上，输入 `'line1\nline'`、`'2\npart3_no_new'`、`end('line')` 后，`parts.pop()` 每次都把未闭合尾部留在 `this.buf` 等下一块拼接，只有完整的 `'line1\n'` 和 `'line2\n'` 在 `transform` 阶段推出，剩余跨块尾段在 `flush` 里追加 `'<EOF_TAIL>'` 推出，收集块精确为 `['line1\n', 'line2\n', 'part3_no_newline<EOF_TAIL>']`、拼接精确为 `'line1\nline2\npart3_no_newline<EOF_TAIL>'`。后者改用纯闭包变量 `pending` 而不挂 `this` 属性，输入 `'alpha\nbe'`、`'ta\ngamma'`、`end()` 后收集块为 `['alpha\n', 'beta\n', 'gamma']`、拼接为 `'alpha\nbeta\ngamma'`，且流结束后闭包缓存已清空为 `''`——闭包写法避免了把内部缓冲暴露成公开实例字段，封装性更好。

最后四条钉准对象模式与编码参数事实。`asym_object_mode_objects=true` 在非对称模式 `readableObjectMode: true`、`writableObjectMode: false` 下写入 `'abc'` 和 `end('defgh')`，收到 `2` 个 `typeof` 为 `'object'` 的项且 `wasBuffer` 全为 True、`len` 分别为 `3` 和 `5`、文本对应原串，实例标志一 True 一 False。`set_encoding_readable_only=true` 记录 `_transform` 的 `enc + ':' + Buffer.isBuffer(chunk)` 精确为 `['buffer:true']`，并核对 `enc` 本身就是 `'buffer'`（不是空串）、内容为 `'hi'`，而可读端 `setEncoding('utf8')` 后 `for await` 收到 `['string:hi']`。`decode_strings_false_string=true` 验证 `decodeStrings: false` 写 `'xy'` 时记录精确为 `'string:utf8:xy'`，可读端经 `.toString('utf8')` 收集为 `['xy']`。

## 常见报错与排查对照

下面八行排查表覆盖自定义 `Transform` 与 `PassThrough` 最常见的静默错写与异常现场：漏下划线方法名、忘调回调卡死、`PassThrough` 按块变换误解、编码参数空预期、`end` 后写入以及非对象模式推对象。每行给出可操作的定位和修正手段。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 继承 `Transform` 抛 `ERR_METHOD_NOT_IMPLEMENTED` | 子类把转换方法写成不带下划线的 `transform` 导致未覆盖基类 | 把子类方法名改成 `_transform`，收尾方法改成 `_flush`，与构造选项键名区分开 |
| `for await` 一直悬挂不结束 | _transform 或 `flush` 中忘记调用回调 `cb()` | 确保每条分支（含过滤丢弃分支）都恰好调用一次 `cb`，`flush` 末尾也必须调 `cb()` |
| 最后一行无换行日志被静默丢弃 | 半行缓存在内存里但未写 `_flush` 或 `flush` 收尾推送 | 在 `flush` 中检查剩余缓存并 `this.push` 剩余内容后再调 `cb()` |
| 整段字符串反转或解析结果不对 | 在 `transform` 里按单个 chunk 处理却假设它是完整消息 | 像行组帧一样在闭包或实例字段里跨块累积缓存，只在分隔符齐全时切出记录 |
| `_transform` 第二参数拿到字符串 `buffer` | 默认 `decodeStrings: true` 把字符串转成 Buffer，编码提示为 `buffer` | 处理字节时直接显式 `chunk.toString("utf8")`，不要拿 `enc` 猜编码；需要原字符串时设 `decodeStrings: false` |
| 可读端推普通对象报参数类型错误 | 默认 `readableObjectMode` 为 False，可读端只接受字节或字符串 | 显式传 `readableObjectMode: true` 或 `objectMode: true` 后再推送普通对象 |
| 流报 `ERR_STREAM_WRITE_AFTER_END` | 调用 `t.end()` 之后又继续调用 `t.write()` 写数据 | 先写完所有数据再调 `end(lastChunk)`，异步产出数据时等待流回调或排空信号再结束 |
| 主动 `destroy(err)` 触发进程崩溃 | 销毁流时带了 Error 参数却没有配套错误监听或捕获消费 | 正常演示与消费路径让流自然结束并全程 `for await` 读完；错误路径用 `cb(err)` 交由流契约传递 |

## 漏名实测、`PassThrough` 边界与手动背压门控

进阶脚本深入验证十组容易靠文档字面误解的机制：漏写下划线方法名在 `Transform` 与 `PassThrough` 子类上的真实差异、空流是否触发 `flush`、转换与冲刷回调调用次数、`decodeStrings: false` 下写入 `Buffer` 的参数形态、双侧 `objectMode` 与非对象可读端原始块类型、`PassThrough` 单独传 `flush` 选项或 `transform` 选项的组合行为，以及用纯手动门控（不依赖 sleep 计时）证明背压期间队列块不提前进入转换、放行后严格按序输出。

```javascript
import { Transform, PassThrough } from 'node:stream';

async function collectRaw(readable) {
  const chunks = [];
  for await (const c of readable) chunks.push(c);
  return chunks;
}

async function collectStrings(readable) {
  const chunks = await collectRaw(readable);
  return chunks.map(c => typeof c === 'string' ? c : Buffer.isBuffer(c) ? c.toString('utf8') : c);
}

function eq(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

async function checkWrongMethodNameBehavior() {
  class WrongT extends Transform {
    transform(chunk, enc, cb) { cb(null, 'CHANGED'); }
  }
  const w = new WrongT();
  w.on('error', () => {});
  let code = '';
  try {
    w.end('xy');
  } catch (e) {
    code = e.code || '';
  }
  w.destroy();
  class WrongPT extends PassThrough {
    transform(chunk, enc, cb) { cb(null, 'CHANGED'); }
  }
  const wpt = new WrongPT();
  wpt.end('xy');
  const ptChunks = await collectStrings(wpt);
  return code === 'ERR_METHOD_NOT_IMPLEMENTED' && eq(ptChunks, ['xy']);
}

async function checkEmptyStreamFlushRunsOnce() {
  let flushCount = 0;
  const t = new Transform({
    transform(chunk, enc, cb) { cb(null, chunk); },
    flush(cb) {
      flushCount += 1;
      cb(null, '|TAIL_ONLY');
    },
  });
  t.end();
  const chunks = await collectStrings(t);
  return flushCount === 1 && eq(chunks, ['|TAIL_ONLY']);
}

async function checkCallbackCountsPerChunk() {
  let tCount = 0;
  let fCount = 0;
  const t = new Transform({
    transform(chunk, enc, cb) { tCount += 1; cb(null, chunk.toString('utf8')); },
    flush(cb) { fCount += 1; cb(); },
  });
  t.write('1');
  t.write('2');
  t.end('3');
  const chunks = await collectStrings(t);
  return tCount === 3 && fCount === 1 && eq(chunks, ['1', '2', '3']);
}

async function checkDecodeStringsFalseBufferInput() {
  const args = [];
  const t = new Transform({
    decodeStrings: false,
    transform(chunk, enc, cb) {
      args.push(typeof chunk + ':' + enc + ':' + chunk.toString('utf8'));
      cb(null, chunk);
    },
  });
  t.end(Buffer.from('zz'));
  const chunks = await collectStrings(t);
  return eq(args, ['object:buffer:zz']) && eq(chunks, ['zz']);
}

async function checkObjectModeBothSides() {
  const t = new Transform({
    objectMode: true,
    transform(chunk, enc, cb) {
      cb(null, { doubled: chunk * 2, encWasString: typeof enc === 'string' });
    },
  });
  t.end(21);
  const items = await collectRaw(t);
  return t.readableObjectMode === true && t.writableObjectMode === true && items.length === 1 && items[0].doubled === 42;
}

async function checkRawReadableChunksAreBuffers() {
  const t = new Transform({
    transform(chunk, enc, cb) { cb(null, 'OUT_' + chunk.toString('utf8')); },
  });
  t.end('in');
  const raw = await collectRaw(t);
  return raw.length === 1 && Buffer.isBuffer(raw[0]) && raw[0].toString('utf8') === 'OUT_in';
}

async function checkDeferredReleaseFifoOrder() {
  let releaseFirst = null;
  let firstSeen = '';
  const t = new Transform({
    transform(chunk, enc, cb) {
      if (!releaseFirst) {
        firstSeen = chunk.toString('utf8');
        releaseFirst = () => { cb(null, 'FIRST:' + firstSeen); };
      } else {
        cb(null, 'LATER:' + chunk.toString('utf8'));
      }
    },
  });
  t.write('alpha');
  const captured = releaseFirst;
  t.write('beta');
  t.end('gamma');
  const cp = collectStrings(t);
  const hadHeldCallback = typeof captured === 'function';
  captured();
  const chunks = await cp;
  return firstSeen === 'alpha' && hadHeldCallback && eq(chunks, ['FIRST:alpha', 'LATER:beta', 'LATER:gamma']);
}

async function checkDeferredQueueNotEnteredEarly() {
  const entered = [];
  let releaseFirst = null;
  const t = new Transform({
    transform(chunk, enc, cb) {
      const s = chunk.toString('utf8');
      entered.push(s);
      if (entered.length === 1) {
        releaseFirst = () => cb(null, 'out:' + s);
      } else {
        cb(null, 'out:' + s);
      }
    },
  });
  t.write('a');
  const cp = collectStrings(t);
  t.write('b');
  t.write('c');
  t.write('d');
  t.end('e');
  await new Promise(resolve => setImmediate(resolve));
  const beforeRelease = entered.slice();
  releaseFirst();
  const chunks = await cp;
  return (
    eq(beforeRelease, ['a']) &&
    eq(entered, ['a', 'b', 'c', 'd', 'e']) &&
    eq(chunks, ['out:a', 'out:b', 'out:c', 'out:d', 'out:e'])
  );
}

async function checkPassThroughFlushOptionWorks() {
  const pt = new PassThrough({
    flush(cb) { cb(null, '|PT_FLUSH'); },
  });
  pt.end('ab');
  const chunks = await collectStrings(pt);
  return eq(chunks, ['ab', '|PT_FLUSH']);
}

async function checkPassThroughCustomTransformOverridesDefault() {
  const pt = new PassThrough({
    transform(chunk, enc, cb) { cb(null, Buffer.from(chunk.toString('utf8') + '!')); },
  });
  pt.write('a');
  pt.end('b');
  const chunks = await collectStrings(pt);
  return pt instanceof Transform && eq(chunks, ['a!', 'b!']);
}

const checks = [
  ['wrong_method_name_behavior', checkWrongMethodNameBehavior],
  ['empty_stream_flush_runs_once', checkEmptyStreamFlushRunsOnce],
  ['callback_counts_per_chunk', checkCallbackCountsPerChunk],
  ['decode_strings_false_buffer_input', checkDecodeStringsFalseBufferInput],
  ['object_mode_both_sides', checkObjectModeBothSides],
  ['raw_readable_chunks_are_buffers', checkRawReadableChunksAreBuffers],
  ['deferred_release_fifo_order', checkDeferredReleaseFifoOrder],
  ['deferred_queue_not_entered_early', checkDeferredQueueNotEnteredEarly],
  ['passthrough_flush_option_works', checkPassThroughFlushOptionWorks],
  ['passthrough_custom_transform_overrides_default', checkPassThroughCustomTransformOverridesDefault],
];

const results = [];
for (const [name, fn] of checks) {
  try {
    results.push([name, (await fn()) === true]);
  } catch {
    results.push([name, false]);
  }
}
const failed = results.filter(([, ok]) => !ok).map(([name]) => name);
if (failed.length > 0) {
  process.stderr.write('adv failed checks: ' + failed.join(',') + '\n');
  process.exit(1);
}
process.stdout.write(results.map(([name]) => name + '=true').join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
wrong_method_name_behavior=true
empty_stream_flush_runs_once=true
callback_counts_per_chunk=true
decode_strings_false_buffer_input=true
object_mode_both_sides=true
raw_readable_chunks_are_buffers=true
deferred_release_fifo_order=true
deferred_queue_not_entered_early=true
passthrough_flush_option_works=true
passthrough_custom_transform_overrides_default=true
```

前四条测准命名、生命周期与输入类型。`wrong_method_name_behavior=true` 纠错价值最高：`extends Transform` 子类只写不带下划线的 `transform` 方法并调 `end('xy')`，同步抛出的异常码精确为 `'ERR_METHOD_NOT_IMPLEMENTED'`（挂空错误监听并无参 `destroy()` 清理，stderr 零字节）；而同样漏名的 `extends PassThrough` 子类输入 `'xy'` 收集结果为 `['xy']`——`PassThrough` 自身原型实现了透传 `_transform`，漏名未覆盖它便走透传。可见「漏下划线静默透传」只对已实现 `_transform` 的子类成立，直接 `extends Transform` 漏名是硬报错。`empty_stream_flush_runs_once=true` 验证零次 `write` 直接 `t.end()` 时 `flush` 仍恰好调 `1` 次并产出 `['|TAIL_ONLY']`。`callback_counts_per_chunk=true` 对三次写入测得 `transform` 恰调 `3` 次、`flush` 恰调 `1` 次，输出 `['1', '2', '3']`。`decode_strings_false_buffer_input=true` 验证 `decodeStrings: false` 写入 `Buffer` 时记录为 `'object:buffer:zz'`（仍是 Buffer 且 `enc` 为 `'buffer'`）——它只阻止字符串转 Buffer，不把 Buffer 变字符串。

中间两条标记区分对象模式的两侧与原始可读块形态。`object_mode_both_sides=true` 用 `objectMode: true` 同时打开读写两侧对象模式后调用 `t.end(21)`，在 `_transform` 里直接收到数值 `21`（不是 `Buffer`）并推出 `{ doubled: 42 }` 普通对象，确认实例 `readableObjectMode` 与 `writableObjectMode` 都为 True、收到对象项数为 `1` 且 `.doubled` 精确等于 `42`——双侧对象模式下你可以自由传递任意 JS 值而不受字节编码规则约束。`raw_readable_chunks_are_buffers=true` 在未开任何对象模式、未调用 `setEncoding` 的默认 `Transform` 中让转换回调执行 `cb(null, 'OUT_' + ...)`，对 `'in'` 输入得到的原始可读块数组长度为 `1`，且该元素 `Buffer.isBuffer` 为 True、`toString('utf8')` 后为 `'OUT_in'`——这从底层证明了非对象模式的可读侧传的是字节 Buffer，字符串只有经过编码解码器或 `setEncoding` 才在消费端呈现为字符串。

接下来两条手动背压标记把「单任务在飞、先进先出」用无 sleep 竞态的方式实证。`deferred_release_fifo_order=true` 复现经典门控：闭包里保存 `releaseFirst` 与 `firstSeen`，第一块 `'alpha'` 进入 `_transform` 时记录 `firstSeen` 并把回调包装进 `releaseFirst` 暂存不调，后续块直接回调 `'LATER:'` 前缀；同步执行 `t.write('alpha')` 后立刻确认捕获到的释放函数 `typeof` 为 `'function'`（`hadHeldCallback` 为 True），接着 `t.write('beta')` 和 `t.end('gamma')`，启动 `collectStrings` 消费后调用保存的释放函数并 `await` 完成，最终块数组精确为 `['FIRST:alpha', 'LATER:beta', 'LATER:gamma']`、`firstSeen` 精确为 `'alpha'`。`deferred_queue_not_entered_early=true` 把观察点推进到 `_transform` 入口本身：第一块 `'a'` 的回调被挂起后，继续写入 `'b'`、`'c'`、`'d'` 并 `end('e')`，先启动消费再让出一个立即调度点（`setImmediate`，无固定延时 sleep），在释放首块之前检查 `entered` 切片——数组精确只有 `['a']`，说明后四个块虽然已写入，却连 `_transform` 函数体都还没进入，而是整齐排在可写端内部队列里等待当前转换回调归还。随后调用 `releaseFirst()` 并等消费完成，`entered` 变为精确的 `['a', 'b', 'c', 'd', 'e']`，输出块精确为 `['out:a', 'out:b', 'out:c', 'out:d', 'out:e']`，没有任何插队或乱序。

最后两条 `PassThrough` 组合标记收尾验证构造选项的继承组合。`passthrough_flush_option_works=true` 只给 `new PassThrough` 传 `flush` 选项（不传自定义 `transform`）后调用 `end('ab')`，收集块精确为 `['ab', '|PT_FLUSH']`——主体数据依然走 `PassThrough` 自带的默认透传 `_transform`，而你传的 `flush` 选项在末尾正常追加执行，二者互不冲突。`passthrough_custom_transform_overrides_default=true` 只传自定义 `transform`（给每块末尾加 `!`）时，写入 `'a'` 和 `end('b')` 收集到 `['a!', 'b!']`，同时确认实例 `instanceof Transform` 为 True——`PassThrough` 构造器同样完整支持 `Transform` 选项体系，`transform` 选项替换它的默认透传函数，而 `flush` 选项与它各自的实现正交组合。

## 注意事项与适用边界

- 每个 `_transform` 回调必须恰好调用一次：调 `0` 次会让流永久卡住，调两次及以上违反流契约触发回调状态错误；过滤丢弃某块时调无参 `cb()` 而不是不调。
- 区分选项键 `transform`/`flush` 与子类方法 `_transform`/`_flush`：`extends Transform` 漏下划线会在写入时抛 `ERR_METHOD_NOT_IMPLEMENTED`。
- 流 chunk 边界不等于业务记录边界，跨块解析要在闭包或实例状态里缓存残段并在 `flush` 中排空；`flush` 末尾无论是否推送数据都必须调用它的回调 `cb`。
- 默认 `decodeStrings` 下 `chunk` 是 Buffer、`enc` 为 `'buffer'`，UTF-8 解码请显式 `chunk.toString('utf8')`，别依赖 `enc`。

