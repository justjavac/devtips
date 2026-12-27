---
title: Node zlib strategy 与 flush 字典机制实测
slug: node-zlib-strategy-full-flush-sync-flush-raw
summary: Z_SYNC_FLUSH 留字典、Z_FULL_FLUSH 清字典；中途分片解压须配 finishFlush。
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-08-13'
publishedAt: '2026-08-13'
tags:
- nodejs
- zlib
- compression
- stream
---

在 Node.js 内置 `node:zlib` 中，`options.strategy` 决定 deflate 匹配与编码策略，流式 `.flush()` 的 flush 模式与解压端 `finishFlush` 决定压缩边界和字典状态；用 raw deflate 配合内存样本做字节级对照，可以准确区分 `Z_SYNC_FLUSH` 与 `Z_FULL_FLUSH` 的本质差异以及中途缓冲为何被默认解压误报 EOF。

本文实验统一选用 `deflateRawSync`、`inflateRawSync`、`createDeflateRaw` 与 `createInflateRaw` 这组 raw deflate 接口，原因是 raw 格式不带 zlib 的两字节封装头和四字节 Adler32 校验尾，压缩产物的第一个字节直接就是 deflate 压缩块的块头：最低位是首块 `BFINAL` 标志，接下来两位是 `BTYPE` 块型。这样一来用 `(b[0] >> 1) & 3` 就能直接读出 `0` 存储块、`1` 固定哈夫曼块、`2` 动态哈夫曼块，不会被外层包装头干扰。封装头格式、CRC 校验和压缩等级调优曲线已有其他专文覆盖，这里只用 `level: 6` 作固定基准，唯一额外讨论的是 `level: 0` 无压缩模式对策略参数的覆盖优先级。

策略实测里有三组最直观的反直觉数字。第一，对重复了 200 遍的英文散文，默认策略只压出 `176` 字节，而 `Z_HUFFMAN_ONLY` 关闭 LZ77 字符串匹配后暴涨到 `12086` 字节，首块 `BFINAL` 为 `0` 但流是完整可解压的。第二，`Z_RLE` 不是泛指的「处理重复数据压缩率高」，实测它只吃距离为 `1` 的单字节连续游程：8192 个相同字节 `'A'` 它能压到和默认一样好的 `26` 字节，但周期为 2 的 `ABAB` 交替模式它压成 `1550` 字节，体积和完全关闭匹配的 `Z_HUFFMAN_ONLY` 一模一样，远差于默认策略的 `27` 字节。第三，`Z_FILTERED` 并不保证改变输出，在这份散文的 1、3、6、9 四个等级下它与默认策略的输出逐字节完全相同。

在流式刷新和解压端，最影响日常排错的结论有三条：其一，单发 `deflateRawSync` 的 `options.flush` 不会给你留下未完结中途流，传四种 `flush` 值产出的都是同一个完整完结流；其二，即使 `Z_SYNC_FLUSH` 的中途缓冲末尾明明有 `00 00 ff ff` 标记，默认 `inflateRawSync` 仍然抛 `Z_BUF_ERROR`（`errno` 为 `-5`，消息 `unexpected end of file`），必须配 `finishFlush` 或改用流式增量 `.flush()` 才能正常解出这一段明文；其三，判断 `SYNC_FLUSH` 与 `FULL_FLUSH` 的差别不能只看 `0000ffff` 尾标记——实测两者在同一段输入上的首段压缩字节完全一样，真正差别是清不清空字典，后续第二段重复数据压缩长度分别是 `21` 与 `59` 字节。

## 操作与核心参数

下面这段 ESM 代码保存为 `.mjs` 即可在 Node.js 中直接运行，全部在内存 `Buffer` 上完成压缩与解压，不打开文件、不连任何 socket、不起外部子进程。它先对比散文样本上默认、`Z_FIXED`、`Z_HUFFMAN_ONLY` 三种策略的精确长度和首块类型位，再用单字节游程 `AAAA...` 与双字节交替 `ABAB...` 验证 `Z_RLE` 只吃距离 `1` 回传的边界；随后演示单发接口传 `flush` 仍得到完结流，以及流式 `Z_SYNC_FLUSH` 中途缓冲的尾标记、默认解压报 `Z_BUF_ERROR` 和指定 `finishFlush` 成功还原第一段明文。

运行后标准输出固定为四行英文标签 `strategy_block_and_length_ok`、`rle_distance_one_boundary_ok`、`oneshot_flush_still_finishes_ok`、`stream_flush_and_finish_flush_ok`。代码里的流式压缩器在 `flush` 回调后继续走到 `.end()` 并等 `'end'` 事件再 resolve，所有断言用 `node:assert/strict` 校验，没有随机输入或环境差异输出，连续多轮运行 stdout 逐字节一致且 stderr 为空。

```javascript
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
const C = zlib.constants;
const rich = Buffer.from('The quick brown fox jumps over the lazy dog. Pack my box with five dozen liquor jugs. 0123456789\n'.repeat(200), 'ascii');
const d = zlib.deflateRawSync(rich, { level: 6 });
const f = zlib.deflateRawSync(rich, { level: 6, strategy: C.Z_FIXED });
const h = zlib.deflateRawSync(rich, { level: 6, strategy: C.Z_HUFFMAN_ONLY });
assert.equal(d.length, 176);
assert.equal(f.length, 269);
assert.equal(h.length, 12086);
assert.equal((f[0] >> 1) & 3, 1);
assert.equal((d[0] >> 1) & 3, 2);
assert.ok(zlib.inflateRawSync(h).equals(rich));
console.log('strategy_block_and_length_ok');
const runA = Buffer.alloc(8192, 0x41);
const altAB = Buffer.from('AB'.repeat(4096), 'ascii');
assert.equal(zlib.deflateRawSync(runA, { level: 6, strategy: C.Z_RLE }).length, 26);
assert.equal(zlib.deflateRawSync(runA, { level: 6, strategy: C.Z_HUFFMAN_ONLY }).length, 1037);
assert.equal(zlib.deflateRawSync(altAB, { level: 6, strategy: C.Z_RLE }).length, 1550);
assert.equal(zlib.deflateRawSync(altAB, { level: 6 }).length, 27);
console.log('rle_distance_one_boundary_ok');
const msg = Buffer.from('hello-flush-payload-1234567890'.repeat(10), 'ascii');
const oneA = zlib.deflateRawSync(msg, { flush: C.Z_SYNC_FLUSH });
assert.ok(oneA.equals(zlib.deflateRawSync(msg)));
assert.notEqual(oneA.subarray(-4).toString('hex'), '0000ffff');
console.log('oneshot_flush_still_finishes_ok');
const mid = await new Promise((resolve, reject) => {
  const s = zlib.createDeflateRaw({ level: 6 });
  const chunks = [];
  const p1 = Buffer.from('PART_ONE_SYNC_FLUSH_MARKER_DATA_0123456789-'.repeat(20), 'ascii');
  s.on('data', (c) => chunks.push(Buffer.from(c)));
  s.on('error', reject);
  s.write(p1);
  s.flush(C.Z_SYNC_FLUSH, () => {
    const mb = Buffer.concat(chunks);
    s.on('end', () => resolve({ mb, p1 }));
    s.end();
  });
});
assert.equal(mid.mb.length, 59);
assert.equal(mid.mb.subarray(-4).toString('hex'), '0000ffff');
assert.throws(() => zlib.inflateRawSync(mid.mb), (e) => e.code === 'Z_BUF_ERROR' && e.errno === -5);
assert.ok(zlib.inflateRawSync(mid.mb, { finishFlush: C.Z_SYNC_FLUSH }).equals(mid.p1));
console.log('stream_flush_and_finish_flush_ok');
```

| 本机实测行为与边界 | 数值与协议角色 | 本机实测行为与边界 |
|---|---|---|
| 五种 `strategy` 常量 | 默认策略 0、`Z_FILTERED` 1、`Z_HUFFMAN_ONLY` 2、`Z_RLE` 3、`Z_FIXED` 4 | `level` 大于 0 时生效；合法数值范围限定为 0 到 4 的整数常量 |
| `flush` 常量组 | 无额外刷新为 `Z_NO_FLUSH`（值 0）；同步 2、完全 3、部分 1、结束 4、块边界 5 | Node 常量表里没有 `Z_DEFAULT_FLUSH` 键（读取为 `undefined`），不要凭名字硬写它 |
| 单发 `deflateRawSync` | 一次性把整段输入压缩成独立完整流并返回 `Buffer` | 选项里传 `Z_SYNC_FLUSH` 等 `flush` 值实测与默认输出相同，仍产出带最终块的完结流 |
| 流式 `.flush(kind, cb)` | 在流尚未 `.end()` 前推进到指定刷新边界并在回调里确认本批字节已发出 | 同步与完全刷新本段末尾带 `0000ffff`；部分与块刷新不带该标记；四者都不破坏后续完结 |
| 解压端 `finishFlush` | `inflateRawSync` 选项，告诉解压器输入字节结束在哪类刷新边界上 | 缺省按 `Z_FINISH` 要求最终块；传对应 flush 常量后未完结中途缓冲可成功解出已有明文 |
| 解压流 `.flush()` 与 `.end()` | `.flush` 推出当前可解数据不要求流完结；`.end()` 声明压缩输入到此结束 | 对未完结压缩段只 `write` 加 `.flush` 能拿到正确明文且不报错；直接 `.end()` 会触发 `Z_BUF_ERROR` |
| `level: 0` 与策略优先级 | 无压缩存储块模式，直接绕过熵编码与匹配策略 | 五种 `strategy` 在 `level: 0` 下产出逐字节相同的存储块流，原始数据每块外加 5 字节头开销 |
| `options.strategy` 校验 | Node 在 JS 参数层先检查类型为 `number` 与取值范围 | 越界整数抛 `RangeError`（`ERR_OUT_OF_RANGE`）；字符串和 `null` 抛 `TypeError`（`ERR_INVALID_ARG_TYPE`） |

## 实时压缩流分片解压与断点恢复选型

在实时日志推送或长连接交互压缩系统里，发送端往往希望「每产生一批消息就立即压缩并发出去，让接收端马上解压看到内容，但整条压缩连接还要继续保持，以便后续消息继续利用前面的重复词表」。发送端开发者如果用 `deflateRawSync(chunk, { flush: Z_SYNC_FLUSH })` 循环压每一批再拼起来发，会发现每个分片都是独立完结的 deflate 流（或者接收端按流拼接解错），达不到「一条连续流里按消息边界刷新」的效果。正确接口是持有一个长期存活的 `zlib.createDeflateRaw()` 实例：先 `.write(batch1)`，再 `.flush(zlib.constants.Z_SYNC_FLUSH, callback)`，在回调触发时把目前为止收集到的压缩字节发给接收端，之后继续往同一个实例写下一批。

接收端怎么消费这批中途压缩字节是最常见的第二个坑。实测拿到 `Z_SYNC_FLUSH` 刷新后的中途缓冲（本机样例长 `59` 字节、末尾 4 字节 hex 恰为 `0000ffff`），直接调 `zlib.inflateRawSync(midBuf)` 会抛 `code` 为 `Z_BUF_ERROR`、`errno` 为 `-5`、消息为 `'unexpected end of file'` 的错误——明明末尾带着同步刷新标记、数据完好无损，为什么报意外 EOF？因为单发解压器缺省的 `finishFlush` 要求是 `Z_FINISH`，它在找 `BFINAL` 最终块，找不到就认为输入流提前断了。两种解法对应两种架构：如果每批在接收端是独立分片交给一次性函数处理，给 `inflateRawSync` 传第二个参数，把 `finishFlush` 设为发送端使用的 flush 常量（如 `Z_SYNC_FLUSH`），实测四种刷新模式都能精确还原出 `860` 字节原始输入；如果接收端本身也是一个长期流式解压器，更贴近管道的做法是每收到一批压缩字节就 `.write` 进 `createInflateRaw()` 然后调 `.flush(Z_SYNC_FLUSH, cb)` 拿增量明文，在对端真正完结前不要调解压流的 `.end()`。

什么时候该把 `Z_SYNC_FLUSH` 换成 `Z_FULL_FLUSH`？关键在于能否接受「后续块引用前面的字典」带来的耦合。`SYNC_FLUSH` 保留字典，压缩率明显更好：我们的双段实验里第二段完全相同的模式数据只占了 `21` 字节，整条流合计 `85` 字节。`FULL_FLUSH` 清空字典，第二段退回独立编码的 `59` 字节，整条流合计 `123` 字节，体积大约多出四成多，但它换来的是刷新点之后的压缩上下文与之前历史解耦——如果场景要求某个分段之后能从干净字典状态独立接续（比如分段落盘、随机访问索引点、故障隔离边界，或者希望避免跨上下文引用历史数据的安全敏感场景），多付这点压缩率代价是有明确收益的。

选型之后还要把策略和数据特征匹配起来，不能靠参数名猜效果。如果你的数据是日志文本或源码这类多字符短语重复的内容，`Z_HUFFMAN_ONLY` 会放弃最值钱的 LZ77 距离引用（我们样本上从 `176` 暴涨到 `12086` 字节），而 `Z_RLE` 在这种文本上也几乎退化到同等水平；只有当业务数据天然是长串单字节重复游程（例如大块零填充、固定字节掩码流）时，`Z_RLE` 才能以 `26` 字节的成绩追平默认策略同时减少搜索开销。相反如果数据是 `ABAB` 这类周期大于 1 的交替结构，`Z_RLE` 会退化到 `1550` 字节。评估策略最稳妥的流程就是照本文方法准备三类自己的代表性真实样本，先跑 `deflateRawSync` 对比长度与往返解压正确性，再用流式双段测试验证所选 flush 模式的字典行为，确认无误后再上线，全程不需要改动任何封装协议头逻辑。

最后给一条生产排障检查顺序：看到解压报 `Z_BUF_ERROR` 时先判断错误码和 `errno`——这里是 `-5` 加 `unexpected end of file`，通常意味着「输入还没到最终完结块」，优先核对发送端是不是只做了 flush 没做 finish、接收端是不是误用默认 `inflateRawSync` 或提前调了流式解压器的 `.end()`，而不是急着断定数据损坏；再核对发送端有没有误用一次性 `deflateRawSync` 传 `flush` 选项来模拟流式刷新；最后确认自定义 `strategy` 传的是 `0` 到 `4` 的整数常量且当前 `level` 不是强制无压缩的 `0`。按这三步排查，比盲目加大内存上限或改压缩等级有效得多。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import zlib from 'node:zlib';

const C = zlib.constants;
const btypeOf = (b) => (b[0] >> 1) & 3;
const bfinalOf = (b) => b[0] & 1;
const stratNames = ['Z_DEFAULT_STRATEGY', 'Z_FILTERED', 'Z_HUFFMAN_ONLY', 'Z_RLE', 'Z_FIXED'];
const richText = Buffer.from(('The quick brown fox jumps over the lazy dog. Pack my box with five dozen liquor jugs. 0123456789\n').repeat(200), 'ascii');

function makeLcg(n) {
  let seed = 123456789;
  const buf = Buffer.alloc(n);
  for (let i = 0; i < n; i++) {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    buf[i] = (seed >>> 16) & 0xff;
  }
  return buf;
}

function captureMidFlush(flushKind) {
  return new Promise((resolve, reject) => {
    const d = zlib.createDeflateRaw({ level: 6 });
    const chunks = [];
    d.on('data', (c) => chunks.push(Buffer.from(c)));
    d.on('error', reject);
    const part1 = Buffer.from('PART_ONE_SYNC_FLUSH_MARKER_DATA_0123456789-'.repeat(20), 'ascii');
    const part2 = Buffer.from('PART_TWO_AFTER_FLUSH_MORE_PAYLOAD_ABCDEF'.repeat(15), 'ascii');
    d.write(part1);
    d.flush(flushKind, () => {
      const midBuf = Buffer.concat(chunks);
      d.write(part2);
      d.on('end', () => {
        const whole = Buffer.concat(chunks);
        const tail = whole.subarray(midBuf.length);
        const wholeOk = zlib.inflateRawSync(whole).equals(Buffer.concat([part1, part2]));
        resolve({ midBuf, whole, tail, part1, part2, wholeOk });
      });
      d.end();
    });
  });
}

const results = [];
const push = (k, v) => results.push([k, Boolean(v)]);

const stratVals = stratNames.map((n) => n + ':' + C[n]).join(',');
const flushOrder = ['Z_NO_FLUSH', 'Z_DEFAULT_FLUSH', 'Z_PARTIAL_FLUSH', 'Z_SYNC_FLUSH', 'Z_FULL_FLUSH', 'Z_FINISH', 'Z_BLOCK'];
const flushVals = flushOrder.map((n) => n + ':' + (C[n] === undefined ? 'ABSENT' : String(C[n]))).join(',');
push('constants_values_exact', stratVals === 'Z_DEFAULT_STRATEGY:0,Z_FILTERED:1,Z_HUFFMAN_ONLY:2,Z_RLE:3,Z_FIXED:4'
  && flushVals === 'Z_NO_FLUSH:0,Z_DEFAULT_FLUSH:ABSENT,Z_PARTIAL_FLUSH:1,Z_SYNC_FLUSH:2,Z_FULL_FLUSH:3,Z_FINISH:4,Z_BLOCK:5'
  && !Object.prototype.hasOwnProperty.call(C, 'Z_DEFAULT_FLUSH')
  && typeof process.versions.zlib === 'string' && process.versions.zlib.length > 0);

const richOuts = stratNames.map((n) => zlib.deflateRawSync(richText, { level: 6, strategy: C[n] }));
const lensOk = JSON.stringify(richOuts.map((b) => b.length)) === JSON.stringify([176, 176, 12086, 12086, 269]);
const btOk = JSON.stringify(richOuts.map(btypeOf)) === JSON.stringify([2, 2, 2, 2, 1]);
const bfOk = JSON.stringify(richOuts.map(bfinalOf)) === JSON.stringify([1, 1, 0, 0, 1]);
const rtOk = richOuts.every((b) => zlib.inflateRawSync(b).equals(richText));
push('richtext_five_strategies_lens_blocks', lensOk && btOk && bfOk && rtOk && richOuts[2].equals(richOuts[3]));

const smallTxt = Buffer.from('abcdeabcdeXYZ12345-hello-world-abcabcabc-9876543210\n'.repeat(8), 'ascii');
const smHuff = zlib.deflateRawSync(smallTxt, { level: 6, strategy: C.Z_HUFFMAN_ONLY });
const smDef = zlib.deflateRawSync(smallTxt, { level: 6, strategy: C.Z_DEFAULT_STRATEGY });
push('small_text_default_fixed_block', smHuff.length === 260 && btypeOf(smHuff) === 2 && bfinalOf(smHuff) === 1
  && smDef.length === 52 && btypeOf(smDef) === 1 && bfinalOf(smDef) === 1
  && zlib.inflateRawSync(smHuff).equals(smallTxt) && zlib.inflateRawSync(smDef).equals(smallTxt));

const lv0Bufs = [C.Z_DEFAULT_STRATEGY, C.Z_FILTERED, C.Z_HUFFMAN_ONLY, C.Z_RLE, C.Z_FIXED].map(
  (s) => zlib.deflateRawSync(richText, { level: 0, strategy: s }),
);
push('level_zero_overrides_all_strategies', richText.length === 19400 && lv0Bufs.every((b) => b.length === 19405 && btypeOf(b) === 0 && bfinalOf(b) === 1 && b.equals(lv0Bufs[0]) && zlib.inflateRawSync(b).equals(richText)));

const filtChecks = [1, 3, 6, 9].map((lv) => {
  const a = zlib.deflateRawSync(richText, { level: lv, strategy: C.Z_DEFAULT_STRATEGY });
  const b = zlib.deflateRawSync(richText, { level: lv, strategy: C.Z_FILTERED });
  return a.equals(b) && a.length === (lv <= 3 ? 263 : 176);
});
push('zfiltered_matches_default_four_levels', filtChecks.every(Boolean));

const randBuf = makeLcg(8192);
const runA = Buffer.alloc(8192, 0x41);
const altAB = Buffer.alloc(8192);
for (let i = 0; i < altAB.length; i++) altAB[i] = (i % 2 === 0) ? 0x41 : 0x42;
const matrixExpected = {
  rand: [8197, 8197, 8197, 8197, 8197],
  runA: [26, 26, 1037, 26, 56],
  altAB: [27, 27, 1550, 1550, 57],
};
const btExpected = { rand: [0, 0, 0, 0, 0], runA: [2, 2, 2, 2, 1], altAB: [2, 2, 2, 2, 1] };
let matrixOk = true;
for (const [tag, buf] of [['rand', randBuf], ['runA', runA], ['altAB', altAB]]) {
  stratNames.forEach((n, idx) => {
    const out = zlib.deflateRawSync(buf, { level: 6, strategy: C[n] });
    if (out.length !== matrixExpected[tag][idx] || btypeOf(out) !== btExpected[tag][idx] || !zlib.inflateRawSync(out).equals(buf)) matrixOk = false;
  });
}
push('three_data_profiles_strategy_lens', matrixOk);

const errCases = [
  [-1, 'RangeError', 'ERR_OUT_OF_RANGE', 'The value of "options.strategy" is out of range. It must be >= 0 and <= 4. Received -1'],
  [99, 'RangeError', 'ERR_OUT_OF_RANGE', 'The value of "options.strategy" is out of range. It must be >= 0 and <= 4. Received 99'],
  ['2', 'TypeError', 'ERR_INVALID_ARG_TYPE', 'The "options.strategy" property must be of type number. Received type string (\'2\')'],
  [null, 'TypeError', 'ERR_INVALID_ARG_TYPE', 'The "options.strategy" property must be of type number. Received null'],
];
let argErrOk = true;
for (const [val, ename, ecode, emsg] of errCases) {
  try {
    zlib.deflateRawSync(richText, { strategy: val });
    argErrOk = false;
  } catch (e) {
    if (e.name !== ename || e.code !== ecode || e.message !== emsg) argErrOk = false;
  }
}
push('strategy_invalid_range_and_type_errors', argErrOk);

const s1 = zlib.deflateRawSync(runA, { level: 6, strategy: C.Z_FILTERED });
const f15 = zlib.deflateRawSync(runA, { level: 6, strategy: 1.5 });
const f25 = zlib.deflateRawSync(runA, { level: 6, strategy: 2.5 });
const f35 = zlib.deflateRawSync(runA, { level: 6, strategy: 3.5 });
const s2 = zlib.deflateRawSync(runA, { level: 6, strategy: C.Z_HUFFMAN_ONLY });
const s3 = zlib.deflateRawSync(runA, { level: 6, strategy: C.Z_RLE });
push('strategy_float_truncates_verified', f15.equals(s1) && f25.equals(s2) && f25.length === 1037 && f35.equals(s3) && f35.length === 26);

const msgFlush = Buffer.from('hello-flush-payload-1234567890'.repeat(10), 'ascii');
const oneDefault = zlib.deflateRawSync(msgFlush);
const oneFlushModes = [C.Z_SYNC_FLUSH, C.Z_FULL_FLUSH, C.Z_FINISH, C.Z_BLOCK].map((f) => zlib.deflateRawSync(msgFlush, { flush: f }));
push('oneshot_flush_option_finishes_stream', msgFlush.length === 300 && oneFlushModes.every((b) => b.equals(oneDefault) && b.length === 37 && b.subarray(-4).toString('hex') !== '0000ffff' && zlib.inflateRawSync(b).equals(msgFlush)));

const msSync = await captureMidFlush(C.Z_SYNC_FLUSH);
const msFull = await captureMidFlush(C.Z_FULL_FLUSH);
const defMidFails = [msSync.midBuf, msFull.midBuf].every((mb) => {
  try {
    zlib.inflateRawSync(mb);
    return false;
  } catch (e) {
    return e.code === 'Z_BUF_ERROR' && e.errno === -5 && e.message === 'unexpected end of file';
  }
});
push('mid_sync_and_full_tail_marker', msSync.midBuf.length === 59 && msFull.midBuf.length === 59
  && msSync.midBuf.subarray(-4).toString('hex') === '0000ffff' && msFull.midBuf.subarray(-4).toString('hex') === '0000ffff'
  && msSync.midBuf.subarray(-8).toString('hex') === 'f14a01000000ffff' && msSync.wholeOk && msFull.wholeOk && defMidFails
  && msSync.midBuf.equals(msFull.midBuf));

if (results.length !== 10 || new Set(results.map(([k]) => k)).size !== 10 || !results.every(([, v]) => v === true)) {
  console.error('FAILED CHECKS', JSON.stringify(results.filter(([, v]) => !v)));
  process.exit(1);
}
process.stdout.write(results.map(([k]) => k + '=true\n').join(''));
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
constants_values_exact=true
richtext_five_strategies_lens_blocks=true
small_text_default_fixed_block=true
level_zero_overrides_all_strategies=true
zfiltered_matches_default_four_levels=true
three_data_profiles_strategy_lens=true
strategy_invalid_range_and_type_errors=true
strategy_float_truncates_verified=true
oneshot_flush_option_finishes_stream=true
mid_sync_and_full_tail_marker=true
```

![Node zlib strategy 与 flush 字典机制实测 终端实测输出截图](/images/node-zlib-strategy-full-flush-sync-flush-raw-output.png)

basic 第一行 `constants_values_exact=true` 固定了常量表与运行时 zlib 标识。五种策略常量在 `zlib.constants` 上的数值依次是：`Z_DEFAULT_STRATEGY` 为 `0`、`Z_FILTERED` 为 `1`、`Z_HUFFMAN_ONLY` 为 `2`、`Z_RLE` 为 `3`、`Z_FIXED` 为 `4`，值域正好落在连续整数 `0` 到 `4`。flush 相关常量实测为：`Z_NO_FLUSH` 是 `0`，`Z_PARTIAL_FLUSH` 是 `1`，`Z_SYNC_FLUSH` 是 `2`，`Z_FULL_FLUSH` 是 `3`，`Z_FINISH` 是 `4`，`Z_BLOCK` 是 `5`。特别注意名字最像默认值的 `Z_DEFAULT_FLUSH` **在常量对象上根本不存在**——读取值是 `undefined`，脚本同时断言了 `Object.prototype.hasOwnProperty.call(C, 'Z_DEFAULT_FLUSH')` 为假；平时「不做额外中途刷新」对应的正常常量名就是值为 `0` 的 `Z_NO_FLUSH`，凭直觉写 `Z_DEFAULT_FLUSH` 会拿到 `undefined` 传进参数。脚本只断言 `process.versions.zlib` 是非空字符串以保证对环境更稳（本机参考值标识为 `1.3.2.1-motley-456ae73` 这类带定制后缀的版本串，其他 Node 版本不要硬编码该后缀）。

第二行 `richtext_five_strategies_lens_blocks=true` 用固定输入把五种策略压缩效果和块头位一次性钉死。输入 `'The quick brown fox jumps over the lazy dog. Pack my box with five dozen liquor jugs. 0123456789\n'` 重复 200 遍（ASCII 总长精确 `19400` 字节），在 `level: 6` 下五种策略的压缩长度依次精确为 `176`、`176`、`12086`、`12086`、`269`；对应的第一个字节 `BFINAL` 位（`b[0] & 1`）依次是 `1`、`1`、`0`、`0`、`1`，`BTYPE`（`(b[0] >> 1) & 3`）依次是 `2`、`2`、`2`、`2`、`1`，且五份输出经 `inflateRawSync` 往返解压全部与原始输入 `equals` 相等。读这组数字有三个要点：第一，`Z_HUFFMAN_ONLY` 把体积从 `176` 放大到 `12086`，直观证明「重复字符串距离回溯（LZ77）」才是压缩重复散文的主力，哈夫曼熵编码只负责给符号分配变长码、不负责引用前文重复片段；第二，它的 `firstBfinal` 是 `0` 而默认与固定策略是 `1`，因为前者的输出被拆成了多个压缩块、第一块后面还有后续块，而 `b[0]` 的 `BFINAL` 描述的是**流里第一个块**而不是整条流最后一块，`BFINAL` 为 `0` 绝不代表流没写完（往返完整解压成功就是铁证）；第三，`Z_FIXED` 强制固定哈夫曼码表所以 `BTYPE` 精确为 `1`（比特位 `01`），长度 `269` 比动态哈夫曼默认的 `176` 大，因为没有按输入词频定制码表，但仍远小于放弃 LZ 匹配的 `12086`。

这一行还额外断言了 `richOuts[2].equals(richOuts[3])` 为真，即在这份英文散文样本上 `Z_HUFFMAN_ONLY` 与 `Z_RLE` 压缩结果**逐字节完全相同**，不只是长度碰巧相等。原因是 `Z_RLE` 的回溯策略只允许距离为 `1` 的匹配（也就是连续重复同一个字节形成的游程），英文散文里的重复单位是单词和短语、出现位置距离很远，连续出现同一个字符的场景极少，所以游程策略在找不到距离 `1` 匹配时几乎退化成纯哈夫曼编码。再看第三行 `small_text_default_fixed_block=true`：换小输入 `'abcdeabcdeXYZ12345-hello-world-abcabcabc-9876543210\n'` 重复 8 遍后，`Z_HUFFMAN_ONLY` 长度是 `260`、首块 `BTYPE` 为 `2`、`BFINAL` 为 `1`；而 `Z_DEFAULT_STRATEGY` 长度只有 **`52` 字节**，首块 `BTYPE` 精确是 **`1`（固定哈夫曼块）**、`BFINAL` 为 `1`，两者往返解压都相等。这打破了「默认策略永远产 BTYPE 值为 2 的动态哈夫曼块」的死板印象：zlib 会按输入估算块成本自适应选型——小数据专门传输一张动态哈夫曼码表的描述开销可能比省下来的位还多，于是默认策略直接选固定码表块把体积压到 `52` 字节。

第四行 `level_zero_overrides_all_strategies=true` 验证了 `level: 0` 与 `strategy` 的优先级关系，而且我们比参考单点测试更进一步，把五种策略（`0` 到 `4` 全测）在 `level: 0` 下全部跑了一遍：五个输出 `Buffer` 两两通过 `.equals(lv0Bufs[0])` 逐字节相等，长度都精确为 **`19405`**，首块 `BTYPE` 全为 **`0`（stored 无压缩存储块）**，`BFINAL` 为 `1`，往返解压全部还原 `19400` 字节原文。字节账一目了然：输入 `19400` 加上 `5` 字节存储块开销（1 字节块头标志加 2 字节 `LEN` 长度加 2 字节按位取反的 `NLEN`）正好是 `19405`。这证明 `level: 0`（无压缩等级）直接让压缩器走存储块路径，彻底忽略 `strategy`——哪怕你同时指定 `Z_FIXED` 或 `Z_HUFFMAN_ONLY` 也不会产生哈夫曼编码块。所以 `strategy` 只在真正压缩的 `level` 大于 `0` 时才有意义，配置压缩参数时若用户选了「关闭压缩」就不该再让策略参数参与预期计算。

第五行 `zfiltered_matches_default_four_levels=true` 诚实地记录了 `Z_FILTERED` 的适用边界。对 `richText` 分别在 `level` 取 `1`、`3`、`6`、`9` 时对比默认策略与 `Z_FILTERED`：四档输出两两 `.equals()` 全部为真（逐字节相同），长度分别为 `1` 和 `3` 档下的 `263`（两者一致）、`6` 和 `9` 档下的 `176`（两者一致）。`Z_FILTERED` 的设计初衷是面向经过预测/滤波差分处理、具有特定匹配特征的数据（例如图像滤波残差一类分布）调整策略倾向，但「针对某类数据设计」不等于「在任何输入上都产出与默认不同的字节流」。在本文这份自然英文散文上它四档都与默认逐字节相同，提醒我们做压缩参数调优时必须拿自己的真实数据实测，不能看到策略名字里有 `FILTERED` 就想当然认为换了它一定更省空间或字节一定不同。

第六行 `three_data_profiles_strategy_lens=true` 把三种典型 8192 字节数据特征放进五策略矩阵里交叉验证，所有 15 个组合的往返解压相等与首块 `BTYPE` 全部断言通过。输入构造完全确定：固定种子 `123456789` 的线性同余伪随机数发生器（每步用 `Math.imul(seed, 1103515245)` 做 32 位整数乘法再加 `12345` 后转无符号 32 位整数，取高段 `(seed >>> 16) & 0xff`）生成高熵字节 `rand_lcg`；`Buffer.alloc(8192, 0x41)` 生成全是 `'A'` 的单字节长游程 `single_run_A`；偶数位 `0x41` 奇数位 `0x42` 交替生成 `ABAB...` 双字节周期样本 `alt_AB`。实测长度矩阵是：伪随机样本五种策略全部 **`8197`** 字节（`8192 + 5` 存储块开销）且首块 `BTYPE` **全为 `0`**；单字节游程上五策略长度依次为 **`26`、`26`、`1037`、`26`、`56`**，首块 `BTYPE` 依次为 `[2, 2, 2, 2, 1]`；双字节交替上长度依次为 **`27`、`27`、`1550`、`1550`、`57`**，首块 `BTYPE` 同样为 `[2, 2, 2, 2, 1]`。

把第六行这三行数据横着看，五种策略的性格立刻全部立体起来。高熵伪随机数据上所有策略殊途同归变成 `8197` 字节存储块：压缩器尝试后发现熵编码/匹配不划算（压了反而更大），干脆回退为不压缩直接存储原字节，首块 `BTYPE` 为 `0` 就是证据，此时讨论 `strategy` 优劣没有意义。单字节游程与双字节交替两组对比则精确解剖了 `Z_HUFFMAN_ONLY` 和 `Z_RLE`：对 `8192` 个 `'A'`，默认策略用距离 `1` 引用只要 `26` 字节，`Z_HUFFMAN_ONLY` 关闭匹配只能给每个 `'A'` 编哈夫曼字面码，体积涨到 `1037`（约千字节量级的单比特/字符码流再加码表块结构开销）；`Z_RLE` 对 `'A'` 长游程同样压到 **`26`** 字节，说明它处理距离 `1` 连续游程的能力毫不逊色。可是一旦换成周期为 `2` 的 `'ABAB'`（相邻字节永远不同，不存在距离 `1` 的同字节游程），`Z_RLE` 立刻崩到 **`1550`** 字节——和 `Z_HUFFMAN_ONLY` 的 `1550` 长度完全一样，而默认策略只要 **`27`**！这组对照用数字铁证了 `Z_RLE` 的能力边界就是「距离 1」，对周期 `2` 乃至更远的模式无能为力。`Z_FIXED` 在游程和交替样本上分别是 `56` 和 `57` 字节且首块 `BTYPE` 稳定为 `1`，比对应动态块（`26` 和 `27`）略大，原因是固定码表不是针对该字节分布最优，但 LZ 匹配仍在工作所以仍然极小。

第七行 `strategy_invalid_range_and_type_errors=true` 检查了参数校验层的错误类型、错误码与消息原文。传 `-1` 或 `99`（超出 `0` 到 `4` 范围）同步抛 `RangeError`，错误 `.name` 为 `'RangeError'`、`.code` 为 `'ERR_OUT_OF_RANGE'`，`.message` 分别精确等于 `'The value of "options.strategy" is out of range. It must be >= 0 and <= 4. Received -1'` 和把末尾换成 `Received 99` 的同模板英文句子——报错文本直接写明了合法范围是 `>= 0 and <= 4`，说明校验在 Node 的 JS 参数检查层就完成了，不会把非法整数漏进底层原生流才报模糊的 `stream error`。传字符串 `'2'` 或 `null` 则抛 `TypeError`（`.name` 为 `'TypeError'`），`.code` 都是 `'ERR_INVALID_ARG_TYPE'`，消息分别为 `'The "options.strategy" property must be of type number. Received type string (\'2\')'` 与 `'The "options.strategy" property must be of type number. Received null'`。数字字符串 `'2'` 不会被自动转型成数字接受，严格检查类型为 `number`；`null` 同样被拒。工程上统一传 `zlib.constants` 里的整数常量，别从字符串配置原样塞值而不转整数。

第八行 `strategy_float_truncates_verified=true` 把一个容易测出「假结论」的浮点参数问题用判别性样本查清了。如果只传 `strategy: 1.5` 在 `richText` 散文样本上测，只会看到它正常返回 `OK`、长度 `176`、且同时等于默认策略 `0` 和 `Z_FILTERED` 策略 `1` 的输出——因为策略 `0` 和 `1` 在散文样本上本来就输出相同字节，这个结果无法分辨 `1.5` 到底被当成了 `0` 还是 `1`！所以我们换用策略间输出差异巨大的 `runA`（8192 个 `'A'`，策略 `1` 长 26、策略 `2` 长 `1037`、策略 `3` 长 `26` 但与策略 `1` 字节内容不同）来判别，runner 硬断言了三项：传 `1.5` 的输出 `.equals` 整数策略 `1` 的输出为真；传 `2.5` 的输出 `.equals` 整数策略 `2` 的输出为真且长度精确是 `1037`；传 `3.5` 的输出 `.equals` 整数策略 `3` 的输出为真且长度精确是 `26`。

这三个判别实验共同支持精确表述：在本机 Node v26.13.1 上，正的有限小数值策略参数经校验后在底层做了整数化截断，`1.5`、`2.5`、`3.5` 分别表现得与整数 `1`、`2`、`3` 逐字节一致（即向零取整截去小数部分）。我们在补充探针里还顺手测了特殊数值分支：`NaN` 传进去也不抛错并完成了压缩（在 `runA` 上输出与策略 `0` 相等，该样本上策略 `0` 与 `1` 本身字节也相同）；而 `Infinity` 与 `-Infinity` 抛 `RangeError`（码同样是 `ERR_OUT_OF_RANGE`），但消息模板换成了 `'The value of "options.strategy" is out of range. It must be a finite number. Received Infinity'`（以及 `Received -Infinity`），多了「必须是有限数」的分支判断；布尔值 `true` 则抛 `TypeError`（`ERR_INVALID_ARG_TYPE`），消息写明收到 `type boolean (true)`。尽管小数值当前会被截断而不报错，这属于隐式转换行为而非接口鼓励的用法，代码里仍应显式写 `0` 到 `4` 的整数常量，避免未来版本收紧校验或读者误读。

第九行 `oneshot_flush_option_finishes_stream=true` 揭穿了单发辅助函数上 `flush` 选项的常见错觉。用固定输入 `'hello-flush-payload-1234567890'` 重复 10 遍（精确 `300` 字节），分别调用默认 `zlib.deflateRawSync(msgFlush)` 和传 `{ flush: f }`（`f` 依次取 `Z_SYNC_FLUSH`、`Z_FULL_FLUSH`、`Z_FINISH`、`Z_BLOCK`）做单发压缩：四种指定 `flush` 的返回 `Buffer` 与完全不传 `flush` 的默认输出**全部逐字节 `.equals()` 相等**，长度都精确是 **`37`** 字节，末 4 字节十六进制都不是 `'0000ffff'`（末尾 4 字节实测为 `45920500` 所在的完结尾部），并且直接拿默认 `zlib.inflateRawSync(b)` 解压四者都成功还原出全部 `300` 字节且与原文 `equals`。原因在接口语义本身：`deflateRawSync` 是一次性完整流辅助函数，它内部把整段输入写完后会走完整结束流程、产出带 `BFINAL` 最终块的独立完结 deflate 流再返回；往它的选项里塞 `flush: Z_SYNC_FLUSH` 并不会让它停在半路留下未完结流。所以想要真实的中途刷新边界字节，必须改用流式接口 `createDeflateRaw` 配合 `.write()` 与 `.flush(kind, cb)` 抓取回调时刻的中间产物，不能用单发 `deflateRawSync` 模拟。

第十行 `mid_sync_and_full_tail_marker=true` 正是用流式接口抓到了真正的中途刷新产物。压缩器 `createDeflateRaw({ level: 6 })` 先写入第一段 `part1`（字符串模板重复 20 次，原始长度精确 **`860`** 字节——以 runner 实测 `part1.length` 和解压还原长度 `860` 为准），调用 `d.flush(flushKind, cb)`；在 flush 回调触发时把当前累计收到的压缩块拼成 `midBuf` 快照，此时还没调 `.end()`，随后继续往同一个实例写第二段 `part2` 并 `.end()` 完结整条流，在 `'end'` 事件里拼出完整 `whole` 并验证默认 `inflateRawSync(whole)` 完整还原 `part1 + part2`（`wholeOk` 为真）。结果 `Z_SYNC_FLUSH` 与 `Z_FULL_FLUSH` 的中途快照长度都精确是 **`59`** 字节，末 4 字节 hex 都是 **`'0000ffff'`**，末 8 字节 hex 都是 `'f14a01000000ffff'`。这个 `00 00 ff ff` 是 deflate 字节对齐后的空存储块（empty stored block）尾部签名：`LEN` 为 `0x0000`、取反的 `NLEN` 为 `0xffff`，前面补了块头和对齐位。

第十行还有两项对照把直觉纠正得很彻底。第一，脚本断言了 `msSync.midBuf.equals(msFull.midBuf)` 为真——在这份第一段样本上，`Z_SYNC_FLUSH` 与 `Z_FULL_FLUSH` 刷出的首段压缩字节**连每一个字节都完全相同**，长度都是 `59`、尾 8 字节 hex 也一样。所以网上常见的「`FULL_FLUSH` 比 `SYNC_FLUSH` 多写一个标记或尾字节」说法在本样本上被证伪：两者在「发不发 `00 00 ff ff` 同步刷新尾标记」这一点上没有区别，真正区别是刷完之后**清不清空压缩字典**，这要等后续第二段数据的压缩行为才能看出来。第二，尽管 `midBuf` 末尾明明带着 `0000ffff` 同步标记，脚本对两份中途缓冲调用默认 `zlib.inflateRawSync(mb)` 都按预期失败，错误 `code` 为 `'Z_BUF_ERROR'`、`errno` 为 `-5`、消息精确为 `'unexpected end of file'`——`00 00 ff ff` 是同步对齐标记，不是表示流结束、标志位为 1 的最终块，默认 `inflateRawSync` 要求完结流所以照样报 EOF。

## 常见报错与排查对照

下面这张排查表围绕 `node:zlib` 策略参数与流式刷新/解压边界整理，覆盖了参数类型与范围报错、精度或配置优先级误判、中途缓冲解压报 `Z_BUF_ERROR`、压缩策略效果不及预期以及常数名称误写等问题。注意区分 `Z_BUF_ERROR`（缓冲区或输入尚未达到期望的完结边界）与压缩数据本身损坏时的错误码：本文反复出现的 `Z_BUF_ERROR` 在配上合适的 `finishFlush` 或改增量解压后都能完整还原原文。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 解压中途缓冲抛 `Z_BUF_ERROR`，消息 `unexpected end of file`（`errno` 为 `-5`） | 对尚未写出最终 `BFINAL` 块的中途压缩分片用了默认 `inflateRawSync`（缺省 `finishFlush` 为 `Z_FINISH`） | 单发分片解压显式传 `finishFlush` 为发送端 flush 常量；长流改用 `createInflateRaw` 配合 `.write` 加 `.flush` |
| 读取 `Z_DEFAULT_FLUSH` 传给选项后行为异常或拿到 `undefined` | Node 的 `zlib.constants` 没有定义 `Z_DEFAULT_FLUSH` 这个键，默认不额外刷新对应的是 `Z_NO_FLUSH` | 把不额外刷新的常量名写成 `zlib.constants.Z_NO_FLUSH`（值为 `0`） |
| `strategy` 传 `-1` 或 `99` 抛 `ERR_OUT_OF_RANGE` | Node 参数校验规定 `options.strategy` 合法整数范围为 `0` 到 `4` | 改用五种 `Z_*` 策略整数常量之一；若传非有限数如 `Infinity` 也会报同类码但消息要求 finite |
| `strategy` 传 `'2'` 字符串或 `null` 抛 `ERR_INVALID_ARG_TYPE` | 参数要求严格的 `number` 类型，数字字符串和 `null` 不做隐式数值化 | 从环境变量或 JSON 字符串读取后用整数解析并校验范围，或直接引用 `zlib.constants` 常量 |
| 配置了 `strategy` 却压出纯存储块（`btype` 为 `0`）且长度比原数据大几字节 | 同时设置了 `level: 0`（无压缩模式覆盖 `strategy`），或输入是不可压缩的高熵数据自动回退 stored 块 | 确认基准压缩 `level` 大于 `0`（如 `6`）；对高熵随机数据出现 stored 块回退属正常自适应行为 |
| 单发 `deflateRawSync` 传 `{ flush: Z_SYNC_FLUSH }` 后没有 `0000ffff` 尾 | 一次性压缩函数总是把输入完整完结成带 `BFINAL` 最终块的独立流，`flush` 选项不会改变这一结果 | 改用流式 `createDeflateRaw()`，先 `.write` 再 `.flush(kind, cb)`，在 flush 回调里截取当前已产出字节 |
| 对实时解压流喂完一批后调 `.end()` 报 `Z_BUF_ERROR` | `.end()` 表示压缩字节流彻底结束并检查最终块，对端只做了 sync flush 还没完结整条流 | 在会话进行中用 `.write` 加 `.flush(Z_SYNC_FLUSH, cb)` 收取增量明文，只在会话真正结束时再 `.end()` |
| 用了 `Z_RLE` 后周期交替数据压缩率反而暴跌 | `Z_RLE` 只匹配距离为 `1` 的单字节游程，对周期为 `2` 的 `ABAB` 交替无法引用回溯 | 周期大于 `1` 的重复模式改用默认策略或普通匹配策略；用 `Z_RLE` 前先确认数据以同字节连续游程为主 |

## 增量解压续传、字典保留的字节账与缓冲边界

进阶脚本在 basic 的单发策略与同步刷新尾标记之上，把四种中途 flush 模式的字节尾特征和 `finishFlush` 解压全部做全对照，并在流式解压端演示三种生命周期：边收边刷新后还能接着喂剩余压缩字节正常完结、只喂中途分片就调 `.end()` 触发预期错误事件、只 `flush` 不 `end` 取到明文后显式 `destroy()` 清理。最后一部分用双段重复模式压缩把字典保留与清空算成一笔精确到 5 字节差额的账。

脚本中所有压缩与解压流都挂接了 `'error'` 监听并确保 Promise 只 resolve 一次：正常完结的流等待 `'end'` 事件，提前终止测试的流在回调内显式 `destroy()` 释放资源。所有断言先汇总成十个布尔键再统一输出，确保 Node 进程退出前没有任何未处理异常或流状态告警写进 stderr。

```javascript
import zlib from 'node:zlib';

const C = zlib.constants;
const btypeOf = (b) => (b[0] >> 1) & 3;

function captureMidFlush(flushKind) {
  return new Promise((resolve, reject) => {
    const d = zlib.createDeflateRaw({ level: 6 });
    const chunks = [];
    d.on('data', (c) => chunks.push(Buffer.from(c)));
    d.on('error', reject);
    const part1 = Buffer.from('PART_ONE_SYNC_FLUSH_MARKER_DATA_0123456789-'.repeat(20), 'ascii');
    const part2 = Buffer.from('PART_TWO_AFTER_FLUSH_MORE_PAYLOAD_ABCDEF'.repeat(15), 'ascii');
    d.write(part1);
    d.flush(flushKind, () => {
      const midBuf = Buffer.concat(chunks);
      d.write(part2);
      d.on('end', () => {
        const whole = Buffer.concat(chunks);
        const tail = whole.subarray(midBuf.length);
        const wholeOk = zlib.inflateRawSync(whole).equals(Buffer.concat([part1, part2]));
        resolve({ midBuf, whole, tail, part1, part2, wholeOk });
      });
      d.end();
    });
  });
}

function twoSegmentsWithFlush(flushKind) {
  return new Promise((resolve, reject) => {
    const d = zlib.createDeflateRaw({ level: 6 });
    const segs = [];
    let current = [];
    d.on('data', (c) => current.push(Buffer.from(c)));
    d.on('error', reject);
    const pattern = Buffer.from('ABCDEFGH12345678-REPEATED-PATTERN-XYZ'.repeat(60), 'ascii');
    d.write(pattern);
    d.flush(flushKind, () => {
      segs.push(Buffer.concat(current));
      current = [];
      d.write(pattern);
      d.end();
    });
    d.on('end', () => {
      segs.push(Buffer.concat(current));
      const whole = Buffer.concat(segs);
      resolve({
        seg1Len: segs[0].length,
        seg2Len: segs[1].length,
        totalLen: whole.length,
        roundtripEq: zlib.inflateRawSync(whole).equals(Buffer.concat([pattern, pattern])),
      });
    });
  });
}

const modes = [
  ['sync', C.Z_SYNC_FLUSH],
  ['full', C.Z_FULL_FLUSH],
  ['partial', C.Z_PARTIAL_FLUSH],
  ['block', C.Z_BLOCK],
];
const mids = {};
for (const [tag, fk] of modes) mids[tag] = await captureMidFlush(fk);

const results = [];
const push = (k, v) => results.push([k, Boolean(v)]);

push('mid_partial_and_block_no_marker', mids.partial.midBuf.length === 55 && mids.partial.midBuf.subarray(-4).toString('hex') === 'f14a0102'
  && mids.partial.midBuf.subarray(-8).toString('hex') === 'aa745429f14a0102'
  && mids.block.midBuf.length === 54 && mids.block.midBuf.subarray(-4).toString('hex') === '29f14a01'
  && mids.block.midBuf.subarray(-8).toString('hex') === '3aaa745429f14a01'
  && mids.partial.wholeOk && mids.block.wholeOk);

let finOptOk = true;
let defErrOk = true;
for (const [tag, fk] of modes) {
  const mb = mids[tag].midBuf;
  try {
    const d1 = zlib.inflateRawSync(mb, { finishFlush: fk });
    if (d1.length !== 860 || !d1.equals(mids[tag].part1)) finOptOk = false;
  } catch {
    finOptOk = false;
  }
  try {
    zlib.inflateRawSync(mb);
    defErrOk = false;
  } catch (e) {
    if (!(e.code === 'Z_BUF_ERROR' && e.errno === -5 && e.message === 'unexpected end of file')) defErrOk = false;
  }
}
push('mid_flush_finish_option_restores_part1', finOptOk);
push('all_mid_buffers_default_zbuf_error', defErrOk && mids.partial.part1.length === 860 && mids.block.part1.length === 860);

const twoStage = await new Promise((resolve) => {
  const inf = zlib.createInflateRaw();
  const firstOut = [];
  const secondOut = [];
  let sink = firstOut;
  let hadErr = null;
  inf.on('data', (c) => sink.push(Buffer.from(c)));
  inf.on('error', (e) => { hadErr = String(e.code || e.name); });
  inf.write(mids.sync.midBuf);
  inf.flush(C.Z_SYNC_FLUSH, () => {
    const p1 = Buffer.concat(firstOut);
    sink = secondOut;
    inf.write(mids.sync.tail);
    inf.end();
    inf.on('end', () => {
      resolve({ p1ok: p1.equals(mids.sync.part1), p1len: p1.length, p2ok: Buffer.concat(secondOut).equals(mids.sync.part2), hadErr });
    });
  });
});
push('inflate_stream_two_stage_flush_then_end', twoStage.p1ok && twoStage.p1len === 860 && twoStage.p2ok && twoStage.hadErr === null);

const endErrInfo = await new Promise((resolve) => {
  const inf = zlib.createInflateRaw();
  let got = null;
  inf.on('data', () => {});
  inf.on('error', (e) => {
    got = { code: e.code, errno: e.errno, msg: e.message };
    inf.destroy();
    resolve(got);
  });
  inf.write(mids.sync.midBuf);
  inf.end();
});
push('inflate_stream_end_on_unfinished_errors', endErrInfo.code === 'Z_BUF_ERROR' && endErrInfo.errno === -5 && endErrInfo.msg === 'unexpected end of file');

const syncNoEnd = await new Promise((resolve) => {
  const inf = zlib.createInflateRaw();
  const outs = [];
  let hadErr = null;
  inf.on('data', (c) => outs.push(Buffer.from(c)));
  inf.on('error', (e) => { hadErr = String(e.code || e.name); });
  inf.write(mids.sync.midBuf);
  inf.flush(C.Z_SYNC_FLUSH, () => {
    const got = Buffer.concat(outs);
    inf.destroy();
    resolve({ eq: got.equals(mids.sync.part1), len: got.length, hadErr });
  });
});
push('inflate_stream_flush_only_without_end', syncNoEnd.eq && syncNoEnd.len === 860 && syncNoEnd.hadErr === null);

let explicitFinishErr = false;
try {
  zlib.inflateRawSync(mids.sync.midBuf, { finishFlush: C.Z_FINISH });
} catch (e) {
  explicitFinishErr = e.code === 'Z_BUF_ERROR' && e.errno === -5 && e.message === 'unexpected end of file';
}
push('explicit_z_finish_equals_default_expectation', explicitFinishErr);

const pat = Buffer.from('ABCDEFGH12345678-REPEATED-PATTERN-XYZ'.repeat(60), 'ascii');
const onceLen = zlib.deflateRawSync(pat, { level: 6 }).length;
const doubleContig = zlib.deflateRawSync(Buffer.concat([pat, pat]), { level: 6 }).length;
const twoIndSum = onceLen * 2;
const sSyncDict = await twoSegmentsWithFlush(C.Z_SYNC_FLUSH);
const sFullDict = await twoSegmentsWithFlush(C.Z_FULL_FLUSH);
push('dictionary_sync_keeps_21_full_resets_59', sSyncDict.seg1Len === 64 && sSyncDict.seg2Len === 21 && sSyncDict.totalLen === 85 && sSyncDict.roundtripEq
  && sFullDict.seg1Len === 64 && sFullDict.seg2Len === 59 && sFullDict.totalLen === 123 && sFullDict.roundtripEq);

push('dictionary_baseline_byte_budget', onceLen === 59 && doubleContig === 69 && twoIndSum === 118
  && sSyncDict.totalLen === 85 && sFullDict.totalLen === 123
  && doubleContig < sSyncDict.totalLen && sSyncDict.totalLen < twoIndSum && twoIndSum < sFullDict.totalLen
  && sFullDict.seg2Len === onceLen && sFullDict.seg1Len - onceLen === 5 && onceLen * 2 + 5 === sFullDict.totalLen);

const richFixedSrc = Buffer.from(('The quick brown fox jumps over the lazy dog. Pack my box with five dozen liquor jugs. 0123456789\n').repeat(200), 'ascii');
const fixedRich = zlib.deflateRawSync(richFixedSrc, { level: 6, strategy: C.Z_FIXED });
const fixedRun = zlib.deflateRawSync(Buffer.alloc(8192, 0x41), { level: 6, strategy: C.Z_FIXED });
const altBuf = Buffer.alloc(8192);
for (let i = 0; i < altBuf.length; i++) altBuf[i] = (i % 2 === 0) ? 0x41 : 0x42;
const fixedAlt = zlib.deflateRawSync(altBuf, { level: 6, strategy: C.Z_FIXED });
const infX = zlib.createInflateRaw();
let infDestroyClean = false;
infX.on('error', () => {});
infX.on('close', () => { infDestroyClean = true; });
infX.destroy();
await new Promise((r) => setImmediate(r));
push('fixed_strategy_btype_and_destroy_clean', btypeOf(fixedRich) === 1 && fixedRich.length === 269
  && btypeOf(fixedRun) === 1 && fixedRun.length === 56 && btypeOf(fixedAlt) === 1 && fixedAlt.length === 57
  && zlib.inflateRawSync(fixedRich).equals(richFixedSrc) && infDestroyClean === true);

if (results.length !== 10 || new Set(results.map(([k]) => k)).size !== 10 || !results.every(([, v]) => v === true)) {
  console.error('FAILED CHECKS', JSON.stringify(results.filter(([, v]) => !v)));
  process.exit(1);
}
process.stdout.write(results.map(([k]) => k + '=true\n').join(''));
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
mid_partial_and_block_no_marker=true
mid_flush_finish_option_restores_part1=true
all_mid_buffers_default_zbuf_error=true
inflate_stream_two_stage_flush_then_end=true
inflate_stream_end_on_unfinished_errors=true
inflate_stream_flush_only_without_end=true
explicit_z_finish_equals_default_expectation=true
dictionary_sync_keeps_21_full_resets_59=true
dictionary_baseline_byte_budget=true
fixed_strategy_btype_and_destroy_clean=true
```

进阶第一行 `mid_partial_and_block_no_marker=true` 补齐了四种中途 flush 模式的后两种精确字节档案。`Z_PARTIAL_FLUSH` 产生的中途快照长度精确是 **`55`** 字节，末 4 字节 hex 为 `'f14a0102'`、末 8 字节 hex 为 `'aa745429f14a0102'`；`Z_BLOCK` 产生的中途快照长度最短，精确是 **`54`** 字节，末 4 字节 hex 为 `'29f14a01'`、末 8 字节 hex 为 `'3aaa745429f14a01'`。两者的末 4 字节都**不是** `'0000ffff'`，末尾仍是压缩数据自身的位流字节而不是附加的空存储块对齐尾——所以它们比 `SYNC_FLUSH`/`FULL_FLUSH` 的 `59` 字节分别短了 `4` 字节和 `5` 字节，长度排序为 `Z_BLOCK`（54）< `Z_PARTIAL_FLUSH`（55）< `Z_SYNC_FLUSH` 与 `Z_FULL_FLUSH`（59）。尽管中途字节形态不同，四种模式在回调后继续写 `part2` 并 `.end()` 完结后，用普通默认 `inflateRawSync` 解压整条完整流都能完整还原两段拼接（两个 `wholeOk` 都为真），证明中途 refresh 只影响当前输出推送节奏与边界结构，不会损坏后续流的可拼接性。

第二、三行 `mid_flush_finish_option_restores_part1=true` 与 `all_mid_buffers_default_zbuf_error=true` 把四种中途缓冲在单发解压器上的「默认失败、指定 `finishFlush` 成功」做了全矩阵验证，而不是只测一种 `Z_SYNC_FLUSH`。对于全部四种模式，默认省略 `finishFlush` 调 `inflateRawSync(mb)` 都抛错，且每一个都满足 `e.code === 'Z_BUF_ERROR'`、`e.errno === -5`、`e.message === 'unexpected end of file'`——四种刷新模式在「缺最终块时报什么错」上完全一致，连带 `0000ffff` 尾的同步和完全刷新也毫不例外。而在给 `inflateRawSync` 传入 `{ finishFlush: fk }`（`fk` 分别取对应的那一种 flush 常量）后，四种模式**全部成功返回**，解压结果长度都精确等于 `part1` 原长度 `860` 字节，且 `.equals(part1)` 逐字节相等全部为真。这里顺带把错误码含义划清：`Z_BUF_ERROR`（`-5`）在这个语境下是「输入相对于期望的完结模式还没给够数据」，与压缩字节被篡改导致的 `Z_DATA_ERROR` 属于不同问题（数据损坏类错误属于 `node:zlib` 编码与校验主题的领地，这里一句话区分不展开）。

第七行 `explicit_z_finish_equals_default_expectation=true` 补了一个因果闭环实验：在解压同一个 `Z_SYNC_FLUSH` 中途缓冲时，显式传 `{ finishFlush: C.Z_FINISH }` 与完全不传选项的默认调用抛出一模一样的错误——同样捕获到 `Z_BUF_ERROR`、`-5` 与 `'unexpected end of file'`。这就直接证明了「默认 `inflateRawSync` 失败」的症结就是它内部的结束要求等价于 `Z_FINISH`（期待带 `BFINAL` 最终块的完整流），而不是 `Z_SYNC_FLUSH` 的数据缺了什么，也不是 `0000ffff` 标记没写对。另外在我们的补充探针里还试过一个「不完全配对」的组合：拿 `Z_PARTIAL_FLUSH` 的中途缓冲却传 `finishFlush: Z_SYNC_FLUSH` 给 `inflateRawSync`，它同样没有报错并返回了 `860` 字节的解压结果。这说明 `finishFlush` 的更准确心智模型是「放宽解压器对非 `Z_FINISH` 边界的完成要求，让当前给到的输入段能收尾解出明文」，而不只是机械的字节格式解码器；不过在工程代码里养成显式传入与发送端一致的 flush 常量的习惯，可读性和维护意图仍然最清楚。

第四行 `inflate_stream_two_stage_flush_then_end=true` 展示了生产中最实用的「长期解压流先增量刷新、再继续接收并正常完结」完整闭环。测试从同一份 `Z_SYNC_FLUSH` 压缩产物里把流拆成两段：中途快照 `midBuf` 和后续完结部分 `tail`（`whole` 去掉前 `midBuf.length` 字节后的剩余部分）。我们创建流式解压器 `inf = zlib.createInflateRaw()`，把输出按两个收集桶分开：先 `inf.write(midBuf)` 并调用 `inf.flush(C.Z_SYNC_FLUSH, cb)`（**此时故意不调 `.end()`**），在 flush 回调里汇总第一个桶的输出，得到 `p1`：长度精确为 `860` 且与原始 `part1` 逐字节 `equals` 为真；随后在同一个 flush 回调里把输出收集目标切到第二个桶，继续 `inf.write(tail)` 再调用 `inf.end()`，等 `'end'` 事件触发后检查第二个桶拼出的字节与原始 `part2` **完全相等**，且整个过程中记录的 `'error'` 事件标志 `hadErr` 始终为 `null`。这个结果证明流式解压器的内部状态在 `.flush()` 之后保持连续，后续压缩字节可以无缝接着喂进去完成整条流的最终解压——实时双向压缩通道完全可以按「收到一批、write 加 flush 取明文」的节奏循环，直到对端真正结束再 `.end()`。

第五行 `inflate_stream_end_on_unfinished_errors=true` 和第六行 `inflate_stream_flush_only_without_end=true` 把流式解压端 `.end()` 与 `.flush()` 的分工从两个方向钉死了。第五行故意把一个只包含中途分片 `midBuf`（未完结流）的新解压器 `inf.write` 后直接 `.end()`：此时会触发 `'error'` 事件，事件里捕获到的对象字段精确为 `code` 是 `'Z_BUF_ERROR'`、`errno` 是 `-5`、`message` 是 `'unexpected end of file'`；事件处理器里记录完这三个字段后调用 `inf.destroy()` 销毁流并 resolve 结果，全程错误被监听器妥善接住，没有任何未捕获异常逃逸到 stderr。第六行走相反路径：同样只 `write` 中途分片，但不调 `.end()` 而是调 `inf.flush(Z_SYNC_FLUSH, cb)`，在回调里拿到的输出长度是 `860` 字节且与 `part1` 逐字节相等、`hadErr` 为 `null`（没有任何错误事件触发），随后在回调里显式 `inf.destroy()` 释放底层句柄。两者对比说明：`.flush(kind, cb)` 的语义是「把当前缓冲里在指定刷新边界内能解出的原始数据立即推给我」，不检查流是否最终化；`.end()` 的语义是「声明压缩输入字节就到此为止并做完结确认」，遇到缺最终块的非完结流自然报 `Z_BUF_ERROR`。只要记住「会话进行中只用 `.flush()` 收数据，绝不对未完结分片调 `.end()`」，这类误报就能彻底避免。

第八行 `dictionary_sync_keeps_21_full_resets_59=true` 给出了全篇最硬核的字典保留对照实验。实验用一段高度重复、适合 LZ 距离回溯的模式数据 `pattern`（固定文本模板重复 60 次），在**同一个** `createDeflateRaw({ level: 6 })` 流实例里：先写入第一次 `pattern` 并调用 `.flush(flushKind, cb)`，flush 回调里记录第一段压缩字节 `seg1`；接着清空收集器，往**同一个流**再写入**一模一样**的第二次 `pattern` 并调用 `.end()` 完结，在 `'end'` 事件里拿到第二段新增压缩字节 `seg2` 和整条流总长，同时验证整条流默认解压等于两份 `pattern` 拼接（`roundtripEq` 两种模式都是真）。结果两组数字是：`Z_SYNC_FLUSH` 下 `seg1Len` 为 **`64`**、`seg2Len` 只有 **`21`**、`totalLen` 为 **`85`**；`Z_FULL_FLUSH` 下 `seg1Len` 同样为 **`64`**、`seg2Len` 却是 **`59`**、`totalLen` 达到 **`123`**。

这两组数字为什么能一锤定音地证明字典保留与清空？关键在于第一段（`seg1Len` 两边都是 `64`）和输入（两次写的 `pattern` 完全相同）都严格一致，唯一变量就是 flush 模式本身！`Z_SYNC_FLUSH` 刷出了位流和 `0000ffff` 边界，但**保留了压缩滑动窗口里的历史字典**，于是第二段一模一样的 `pattern` 几乎不用再逐个编码字面量，直接大量用指向第一段历史位置的回溯引用表达，压出来只占 **`21`** 字节。而 `Z_FULL_FLUSH` 把压缩字典清空了，压缩器从第二段开始面对的就像一片空白历史，不能再回头引用第一段字节，只能把 `pattern` 当成全新数据重新独立编码，于是第二段涨到 **`59`** 字节——接近 `21` 字节的三倍。再结合 basic 已经证明的「第一段中途缓冲连字节都完全相等」，就得到了一句极易记住的结论：**`0000ffff` 尾标记说明这次刷新了位流边界，但完全不能告诉你字典有没有被重置；要知道字典状态，就看刷新后下一段重复数据的压缩增量。**

第九行 `dictionary_baseline_byte_budget=true` 把基准压缩长度拉进来，算出了一笔分毫不差、甚至能解释「为什么 full-flush 总字节比两次独立压缩拼接还多」的账。脚本直接测了三个基准量：`onceLen = deflateRawSync(pattern, { level: 6 }).length` 精确为 **`59`** 字节（单独压一份 `pattern` 的干净独立流长度）；`doubleContig = deflateRawSync(Buffer.concat([pattern, pattern]), { level: 6 }).length` 精确为 **`69`** 字节（不中途刷新、连续压两份 `pattern` 的总长）；`twoIndependentSum = onceLen * 2` 精确为 **`118`** 字节（各自独立压一次再简单拼接两段字节流的总长）。横向不等式链 `69 < 85 < 118 < 123` 全部成立：连续不刷新总字节最少（69，第二份背靠背直接引用第一份），流式 `SYNC_FLUSH` 次之（85），两次独立压缩拼接再次之（118，虽然第二份也不能引用第一份，但没有中途刷新边界开销），流式 `FULL_FLUSH` 总字节反而最大（123）。

为什么 `FULL_FLUSH` 流式总字节 `123` 会比两个独立流拼起来的 `118` 还多出 5 字节？脚本断言了三个精确等式把这个差额解释得严丝合缝。第一，`sFullDict.seg2Len === onceLen`（`59 === 59`）——`FULL_FLUSH` 后第二段压缩长度**恰好等于**把这份数据单独用 `deflateRawSync` 压一次的长度，从数值上独立佐证了字典已被彻底重置、没借用任何前文引用。第二，`sFullDict.seg1Len - onceLen === 5`（`64 - 59 = 5`）——第一段在普通一次性压缩里只要 `59` 字节，在这次流式写入后多调了一次中途 `flush` 刷出了额外边界结构，使第一段压缩字节从 `59` 变成了 `64`，多出的正是 **`5`** 字节的刷新边界开销。第三，`onceLen * 2 + 5 === sFullDict.totalLen`（`59 × 2 + 5 = 123`）——也就是说把两份干净独立流 `59 + 59 = 118` 拼起来，和「先流式写一份并额外刷一次边界（64），再清空字典独立重编码第二份（59）」相比，差的恰好就是第一次多刷的那 5 字节边界开销。一笔字节账从输入、分段长度、独立基准到总长度全部闭合，没有任何模糊解释空间。

第十行 `fixed_strategy_btype_and_destroy_clean=true` 把 `Z_FIXED` 的块头不变量和流清理收尾一起做了确认。在三份长度和分布都不同的样本上——英文散文大样本（长 `269`）、8192 字节单字节 `'A'` 游程（长 `56`）、8192 字节 `ABAB` 交替（长 `57`）——`Z_FIXED` 压缩输出的首块 `BTYPE` 全部稳定是 **`1`**（固定哈夫曼块），长度分别精确是 `269`、`56`、`57`，且第一份散文输出往返解压与原文 `equals` 为真。前两块还可以和默认动态策略（散文 `176`、游程 `26`、交替 `27`）对照出稳定规律：`Z_FIXED` 因为码表写死不用传输动态码表描述，但码字分配不针对具体样本优化，在这三组样本上都比自适应默认策略略大；它的价值在于确定使用固定码表块型、省去动态树构造和传输决策，而不是保证最小体积。同一行脚本末尾还验证了一个容易忽视的资源管理细节：对一个刚 `createInflateRaw()` 创建、尚未写入任何数据或尚未调 `.end()` 的空闲解压流直接调用 `destroy()`（预先挂好 `'error'` 和 `'close'` 监听），经过一个 `setImmediate` 调度拍后 `'close'` 事件正常触发（标志位 `infDestroyClean` 变为 `true`），过程没有 `'error'` 触发也没有报错栈泄到 stderr。这说明在需要提前中止解压任务的场景里，主动 `destroy()` 是干净释放流资源的可靠收尾方式，不会留下悬挂句柄阻止 Node 进程正常退出。

## 注意事项与适用边界

- 判断 flush 类型或字典状态时别只看 `0000ffff` 尾：`SYNC_FLUSH` 与 `FULL_FLUSH` 首段压缩字节实测完全相同，区别在字典是否清空，要用后续段增量字节或压缩率验证。
- 未完结分片用默认 `inflateRawSync` 或给解压流调 `.end()` 会报 `Z_BUF_ERROR`（`-5`），属缺最终块，配 `finishFlush` 或改 `.flush` 即可。
- `strategy` 始终传 `zlib.constants` 的 `0` 到 `4` 整数常量；字符串或 `null` 会抛 `TypeError`，`level: 0` 时策略不生效。
- 流式测试或封装代码里必须给压缩与解压流挂 `'error'` 监听并明确收尾：正常走完 `.end()` 与 `'end'` 事件，提前结束则显式 `destroy()`，避免未处理错误事件把堆栈打到 stderr。

