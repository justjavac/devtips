---
title: stream/consumers 六函数实测：返回容器、BOM 与流锁陷阱
slug: node-stream-consumers-text-json-buffer-consume
summary: 实测 node:stream/consumers 六个消费函数的输入类型、容器返回、BOM 剥离与锁语义。
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-08-12'
publishedAt: '2026-08-12'
tags:
- nodejs
- streams
- consumers
- utf8
- buffer
---

本篇在 Node.js v26.13.1 上纯内存实测内置子模块 node:stream/consumers 的六个流消费函数 text、json、buffer、arrayBuffer、blob、bytes 的导入方式、输入契约、返回容器与边界行为。

把一个流完整读成单个值是日常开发里最高频的需求之一：读响应体、聚合数据块、解析上游推送的一段 JSON。很多人习惯手写异步迭代循环把 chunk 拼起来，但这条朴素写法藏着两个经典暗伤：一是每个 chunk 单独调 toString 再拼接，一旦中文或 emoji 的多字节 UTF-8 序列被切在分块边界中间，就会永久变成替换乱码；二是手写拼接还得自己处理空流、错误监听与类型转换。stream/consumers 正是标准库为「流末尾终端聚合」提供的现成函数集，一行 await 就能拿到目标类型的完整结果。

但六个函数加模块导入方式里藏着不少反直觉细节：node:stream 本身不导出 consumers，静态命名导入会在模块链接阶段直接报 SyntaxError，必须从子路径引入；输入不只收流（同步数组甚至字符串本身都能传），单独传一个 Buffer 却报错；buffer 返回 Buffer 而 bytes 返回纯 Uint8Array，blob 的 MIME 属性默认是空串，json 遇空流直接抛 SyntaxError，而 UTF-8 BOM 会被 text 与 json 自动剥掉（原生 JSON.parse 遇 BOM 字符却报错）。

本篇严格划界在终端消费函数本身：全程不打开文件、不监听端口、不发任何网络请求，所有输入都在内存用 ReadableStream、Readable.from、生成器或数组构造，毫秒级完成且 100% 可重复。不展开 Array.fromAsync、TextDecoder 完整 API、StringDecoder 内部实现或 pipeline 管道转换，聚焦六个导出函数自身的契约与实测数字。

## 操作与核心参数

核心代码用纯内存数据源连续演示五组核心结论：把包含中文和 emoji 的字符串 UTF-8 字节逐字节切成单字节小块流交给 text，验证跨块多字节重组精确还原；验证带 UTF-8 BOM 三字节前缀的输入在 text 和 json 里都被自动剥 BOM；对同一段文本分别调 buffer、arrayBuffer、blob、bytes，用 Buffer.isBuffer、instanceof 与 byteLength 核对四种字节容器类型差异（bytes 不是 Buffer，blob 的 type 为空串）。

最后构造 0 个数据块立即结束的空流，对比 text 正常返回空字符串而 json 以精确消息 Unexpected end of JSON input 的 SyntaxError 拒绝。代码里所有 Promise 拒绝都在 try/catch 中显式接住，不会出现未处理拒绝；标准输出固定为五行英文标签，连续运行逐字节一致，stderr 严格为空。

```javascript
import { text, json, buffer, arrayBuffer, blob, bytes } from 'node:stream/consumers';
import { Readable } from 'node:stream';

const s = 'hi-\u4e16\u754c\ud83c\udf1f';
const raw = Buffer.from(s, 'utf8');
const slices = [];
for (let i = 0; i < raw.length; i++) slices.push(raw.subarray(i, i + 1));
const t = await text(Readable.from(slices));
if (t !== s) throw new Error('utf8 split decode mismatch');
console.log('utf8_split_text_exact_ok');

const bom = Buffer.from([0xef, 0xbb, 0xbf]);
const bomText = await text(Readable.from([Buffer.concat([bom, Buffer.from('abc')])]));
const bomJson = await json(Readable.from([Buffer.concat([bom, Buffer.from('{"k":7}')])]));
if (bomText !== 'abc' || bomJson.k !== 7) throw new Error('bom handling mismatch');
console.log('bom_stripped_text_and_json_ok');

const mk = () => Readable.from([Buffer.from(s, 'utf8')]);
const b = await buffer(mk());
const ab = await arrayBuffer(mk());
const bl = await blob(mk());
const by = await bytes(mk());
if (!Buffer.isBuffer(b) || !(ab instanceof ArrayBuffer) || ab.byteLength !== raw.length) throw new Error('buffer/arrayBuffer mismatch');
if (!(bl instanceof Blob) || bl.type !== '' || bl.size !== raw.length) throw new Error('blob mismatch');
if (!(by instanceof Uint8Array) || Buffer.isBuffer(by) || by.byteLength !== raw.length) throw new Error('bytes mismatch');
console.log('container_types_buffer_bytes_blob_ok');

const emptyText = await text(Readable.from([]));
let emptyJsonErr = null;
try { await json(Readable.from([])); } catch (e) { emptyJsonErr = e; }
if (emptyText !== '' || !(emptyJsonErr instanceof SyntaxError) || emptyJsonErr.message !== 'Unexpected end of JSON input') throw new Error('empty input mismatch');
console.log('empty_text_ok_and_json_syntax_err_ok');
```

| 本机实测精确行为 | 返回类型与输入契约 | 本机实测精确行为 |
|---|---|---|
| 子路径导入 `node:stream/consumers` | 可命名导入六函数或默认导入导出对象；node:stream 本身无 consumers | 六函数 `.length` 全为 1（只收一个主流参数）；命名空间键多出 default，default 对象键恰为六个函数名 |
| `text(input)` 聚合文本 | 返回 Promise<string>，增量按 UTF-8 解码字节块并拼字符串块 | 收 Web/Node 流、异步生成器、同步数组；自动剥离开头 UTF-8 BOM（3 字节 BOM 加 abc 返回长 3 的 abc） |
| `json(input)` 聚合 JSON | 先解码文本再交 JSON.parse，返回解析出的普通 JS 值 | 原型为普通 Object.prototype；空流抛 SyntaxError（Unexpected end of JSON input） |
| `buffer(input)` 聚合字节 | 返回 Node Buffer（Buffer 是 Uint8Array 子类） | Buffer.isBuffer 为 true 且 instanceof Uint8Array 为 true；空流返回长度 0 的 Buffer |
| `arrayBuffer(input)` 聚合底层缓冲 | 返回标准 ArrayBuffer 实例（不是视图本身） | instanceof ArrayBuffer 为 true，byteLength 等于字节数；用 Buffer.from 包装后转字符串可还原原文 |
| `blob(input)` 聚合 Blob | 返回全局 Blob 实例；不推断 Content-Type MIME | instanceof Blob 为真、size 等于字节数、text() 还原文本，但 `.type` 默认精确为空字符串 `''` |
| `bytes(input)` 聚合纯字节数组 | 返回普通 Uint8Array（与 buffer 的 Buffer 核心区别） | instanceof Uint8Array 为真而 Buffer.isBuffer 为假，可编码拼接字符串块 |

## 消费可能带 BOM 或空体的分块响应

你在 Node 服务端写一个内部数据同步器，上游把导出内容以分块流推来：有的带 UTF-8 BOM 的 JSON，有的多字节中文被分包切碎，偶尔还有长度 0 的空响应。朴素循环对每个 chunk 单独 toString('utf8') 再相加会把跨块汉字拼成乱码；先拼 Buffer 再 toString 又会把 BOM 留在串首让 JSON.parse 报错。

用 stream/consumers 要按语义选函数并区分错误源。明确非空 JSON 直接 `await json(stream)`：增量解码并剥 BOM，多字节跨块不断字。允许为空的响应不要裸调 `json` 再把所有 catch 吞成默认值——源流中断和 JSON 语法错误是两类失败。更稳写法是先 `text(stream)` 拿串，`trim()` 为空返回默认值或 null，非空再 JSON.parse（容忍首尾空白），源流错误原样上抛。

下游只认 Buffer 的老库选 `buffer`；只要求 Uint8Array 的新接口可选 `bytes` 避开 Buffer 子类差异。同一数据要读两次不要重复消费已读流（只会得空串），先 `buffer` 聚合缓存再分派；Web 流不要在锁未释放时交给第二个消费者，否则立即报 ERR_INVALID_STATE。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import streamDefault from 'node:stream';
import * as consumers from 'node:stream/consumers';
import { text, json, buffer, arrayBuffer, blob, bytes } from 'node:stream/consumers';
import { Readable } from 'node:stream';

const sampleText = 'hello-世界🌟';
const mkBytes = (s) => Readable.from([Buffer.from(s, 'utf8')]);
const emptyNode = () => Readable.from([]);

const results = [];
function check(name, cond) {
  results.push([name, cond === true]);
}

{
  const fns = [text, json, buffer, arrayBuffer, blob, bytes];
  const nsKeys = Object.keys(consumers).sort().join(',');
  const defKeys = Object.keys(consumers.default).sort().join(',');
  const ok =
    fns.every((f) => typeof f === 'function' && f.length === 1) &&
    consumers.text === text && consumers.json === json && consumers.buffer === buffer &&
    consumers.arrayBuffer === arrayBuffer && consumers.blob === blob && consumers.bytes === bytes &&
    consumers.default.text === text &&
    nsKeys === 'arrayBuffer,blob,buffer,bytes,default,json,text' &&
    defKeys === 'arrayBuffer,blob,buffer,bytes,json,text';
  check('subpath_exports_and_arity_ok', ok);
}

{
  const stNs = await import('node:stream');
  const ok =
    !('consumers' in stNs) &&
    typeof stNs.consumers === 'undefined' &&
    typeof streamDefault.consumers === 'undefined';
  check('node_stream_no_consumers_export_ok', ok);
}

{
  const ws = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode('abc'));
      c.enqueue(new TextEncoder().encode('def'));
      c.close();
    },
  });
  const r1 = await text(ws);
  const r2 = await text(Readable.from([Buffer.from('ab'), 'cd', Buffer.from('ef')]));
  async function* ag() { yield 'g1-'; yield 'g2'; }
  const r3 = await text(ag());
  const r4 = await text(['x', 'y']);
  const r5 = await text('plain-string');
  const ok = r1 === 'abcdef' && r2 === 'abcdef' && r3 === 'g1-g2' && r4 === 'xy' && r5 === 'plain-string';
  check('text_various_input_sources_ok', ok);
}

{
  const t1 = await text(mkBytes(sampleText));
  const j1 = await json(Readable.from([Buffer.from('{"a":', 'utf8'), Buffer.from('1,"b":[2,3]}', 'utf8')]));
  const j2 = await json(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"ok":true}')); c.close(); } }));
  const j3 = await json(Readable.from([' \n  {"ok":true} \n ']));
  const ok =
    t1 === sampleText && typeof t1 === 'string' &&
    j1.a === 1 && Array.isArray(j1.b) && j1.b.length === 2 && j1.b[0] === 2 && j1.b[1] === 3 &&
    Object.getPrototypeOf(j1) === Object.prototype &&
    j2.ok === true && j3.ok === true;
  check('text_and_json_return_shapes_ok', ok);
}

{
  const rBuf = await buffer(mkBytes(sampleText));
  const rAB = await arrayBuffer(mkBytes(sampleText));
  const rB = await blob(mkBytes(sampleText));
  const rBytes = await bytes(mkBytes(sampleText));
  const byteLen = Buffer.byteLength(sampleText, 'utf8');
  const ok =
    Buffer.isBuffer(rBuf) && rBuf instanceof Uint8Array && rBuf.length === byteLen && rBuf.toString('utf8') === sampleText &&
    rAB instanceof ArrayBuffer && rAB.byteLength === byteLen && Buffer.from(rAB).toString('utf8') === sampleText &&
    rB instanceof Blob && rB.size === byteLen && (await rB.text()) === sampleText && rB.type === '' &&
    rBytes instanceof Uint8Array && !Buffer.isBuffer(rBytes) && rBytes.constructor.name === 'Uint8Array' &&
    rBytes.byteLength === byteLen && Buffer.from(rBytes).toString('utf8') === sampleText;
  check('five_binary_containers_types_ok', ok);
}

{
  const t = await text(emptyNode());
  const b = await buffer(emptyNode());
  const ab = await arrayBuffer(emptyNode());
  const bl = await blob(emptyNode());
  const by = await bytes(emptyNode());
  let jErr = null;
  try { await json(emptyNode()); } catch (e) { jErr = e; }
  const ok =
    t === '' && b.length === 0 && ab.byteLength === 0 && bl.size === 0 && by.byteLength === 0 &&
    jErr !== null && jErr instanceof SyntaxError && jErr.name === 'SyntaxError' &&
    jErr.code === undefined && jErr.message === 'Unexpected end of JSON input';
  check('empty_streams_and_json_error_ok', ok);
}

{
  const raw = Buffer.from(sampleText, 'utf8');
  const chunks = [];
  for (let i = 0; i < raw.length; i++) chunks.push(raw.subarray(i, i + 1));
  const rT = await text(Readable.from(chunks));
  const naive = chunks.map((c) => c.toString('utf8')).join('');
  const jRaw = Buffer.from(JSON.stringify({ msg: sampleText }), 'utf8');
  const jChunks = [];
  for (let i = 0; i < jRaw.length; i++) jChunks.push(jRaw.subarray(i, i + 1));
  const rJ = await json(Readable.from(jChunks));
  const ok =
    rT === sampleText &&
    naive.includes(String.fromCharCode(0xfffd)) &&
    rJ.msg === sampleText;
  check('utf8_1byte_chunks_reassembled_ok', ok);
}

{
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const chunks = [Buffer.concat([bom, Buffer.from('abc', 'utf8')])];
  const rBomT = await text(Readable.from(chunks));
  const naiveBom = Buffer.concat(chunks).toString('utf8');
  const jBom = await json(Readable.from([Buffer.concat([bom, Buffer.from('{"k":9}', 'utf8')])]));
  let parseBomErr = null;
  try { JSON.parse(String.fromCharCode(0xfeff) + '{"a":1}'); } catch (e) { parseBomErr = e; }
  const ok =
    rBomT === 'abc' && rBomT.length === 3 && rBomT.charCodeAt(0) === 0x61 &&
    naiveBom.length === 4 && naiveBom.charCodeAt(0) === 0xfeff &&
    jBom !== null && jBom.k === 9 &&
    parseBomErr instanceof SyntaxError;
  check('utf8_bom_stripped_vs_native_ok', ok);
}

{
  let e1 = null;
  try { await json(Readable.from(['{"broken":'])); } catch (e) { e1 = e; }
  const ok =
    e1 !== null && e1 instanceof SyntaxError && e1.name === 'SyntaxError' &&
    e1.code === undefined && typeof e1.message === 'string' && e1.message.length > 0 &&
    /^[\x20-\x7E]+$/.test(e1.message);
  check('broken_json_syntax_error_no_code_ok', ok);
}

{
  const rU8 = await bytes(Readable.from(['ab', 'cd']));
  const dv = new DataView(Uint8Array.from([65, 66, 67]).buffer);
  const rDv = await buffer([dv]);
  const ok =
    rU8 instanceof Uint8Array && !Buffer.isBuffer(rU8) &&
    Buffer.from(rU8).toString('utf8') === 'abcd' &&
    Buffer.isBuffer(rDv) && rDv.length === 3 && rDv.toString('utf8') === 'ABC';
  check('bytes_string_and_dataview_input_ok', ok);
}

if (results.length !== 10 || new Set(results.map((r) => r[0])).size !== 10 || !results.every((r) => r[1] === true)) {
  throw new Error('BASIC_CHECK_FAILED: ' + results.filter((r) => r[1] !== true).map((r) => r[0]).join(','));
}
for (const [name] of results) {
  console.log(name + '=true');
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
subpath_exports_and_arity_ok=true
node_stream_no_consumers_export_ok=true
text_various_input_sources_ok=true
text_and_json_return_shapes_ok=true
five_binary_containers_types_ok=true
empty_streams_and_json_error_ok=true
utf8_1byte_chunks_reassembled_ok=true
utf8_bom_stripped_vs_native_ok=true
broken_json_syntax_error_no_code_ok=true
bytes_string_and_dataview_input_ok=true
```

![stream/consumers 六函数实测：返回容器、BOM 与流锁陷阱 终端实测输出截图](/images/node-stream-consumers-text-json-buffer-consume-output.png)

前两行把导入与输入契约讲清。`subpath_exports_and_arity_ok=true` 验证从子路径 `node:stream/consumers` 命名导入的六个函数全是 function 且 `.length` 全为 1——只收一个主参数，无第二回调位置，结果用 `await` 取。命名空间 `Object.keys` 排序是七键（六函数加 `'default'`），多出的 default 是 CJS 互操作属性；`consumers.default.text === text` 为 true，default 对象键恰为干净六函数名，默认导入或命名解构均可。`node_stream_no_consumers_export_ok=true` 用动态 `await import('node:stream')` 确认 `'consumers' in stNs` 为 false、`typeof stNs.consumers` 为 `'undefined'`，默认导出对象上该属性也是 undefined——命名空间、命名导出、默认对象都不挂 consumers；若写静态命名导入 consumers 在链接阶段就抛 SyntaxError。`text_various_input_sources_ok=true` 测五类输入：Web `ReadableStream` 分块 abc、def 得 `'abcdef'`；Node 流混合 Buffer 与字符串块（ab、cd、ef）也得 `'abcdef'`；异步生成器得 `'g1-g2'`；同步数组 `['x', 'y']` 得 `'xy'`（支持同步可迭代）；直接传 `'plain-string'` 返回原串（长度 12，因字符串迭代单字符再拼回，非实用场景）。

`text_and_json_return_shapes_ok=true` 验证 `text` 精确还原含中文 emoji 的样例文本；`json` 把两段字节块拼合解析出 `.a` 为 1、`.b` 为数组 `[2, 3]`，`Object.getPrototypeOf` 精确是 `Object.prototype`（普通原型非 null 原型）；`json` 也收 Web 字节流，首尾带空格换行的 JSON 同样解析成功。`five_binary_containers_types_ok=true` 对齐四个字节容器（均按 UTF-8 字节数核对）：`buffer` 的 `Buffer.isBuffer` 与 `instanceof Uint8Array` 都为 true（Buffer 是子类），`.length` 为字节数；`arrayBuffer` 是标准 `ArrayBuffer` 实例（不是视图），`instanceof ArrayBuffer` 为 true、`.byteLength` 相等、`Buffer.from` 包装可还原；`blob` 是全局 `Blob` 实例、`.size` 相等、`await blob.text()` 还原原文，但 `.type` 精确为空串 `''`（不猜 MIME，需类型自行包装）；`bytes` 返回纯 Uint8Array：`instanceof Uint8Array` 为 true、`Buffer.isBuffer` 为 false、`constructor.name` 为 `'Uint8Array'`。选型：文本 text、JSON json、Buffer 选 buffer、ArrayBuffer 选 arrayBuffer、Blob 选 blob、纯 Uint8Array 选 bytes——buffer 与 bytes 别混，只认 Buffer 的老 API 对纯 Uint8Array 可能不接受。

`empty_streams_and_json_error_ok=true` 验证空流上 `text` 得 `''`、其余四函数返回长度 0 的空容器不报错，唯独 `json` reject：`instanceof SyntaxError`、`name` 为 `'SyntaxError'`、`code` 为 `undefined`（无 Node 码）、`message` 精确 `'Unexpected end of JSON input'`。`utf8_1byte_chunks_reassembled_ok=true` 做铁证：UTF-8 字节切 1 字节小片后，朴素循环逐片 `toString('utf8')` 拼接确实含 `0xFFFD` 替换符（检查为 true），而 `text` 与原文完全相等；JSON 逐字节切碎给 `json`，`.msg` 同样精确还原——增量解码暂存跨块未齐字节，拼齐才出字符。`utf8_bom_stripped_vs_native_ok=true` 给三面反差：BOM 三字节加 abc 经 `text` 长度 3、首码位十六进制 `'61'` 且等于 `'abc'`，朴素 `Buffer.concat` 后 `toString('utf8')` 长度 4、首码位 `0xfeff`（Buffer.toString 留 BOM，增量解码剥 BOM）；BOM 加 JSON 给 `json` 解析出 `k` 为 9；而以 `String.fromCharCode(0xfeff)` 开头的 JS 字符串交原生 `JSON.parse` 抛 `SyntaxError`。故带 BOM JSON 字节流用 `json` 省心，`text` 读后做首字符匹配要记得 BOM 已剥。

最后两行看解析错误与补充块输入。`broken_json_syntax_error_no_code_ok=true` 确认坏 JSON 文本让 `json` reject 原生 `SyntaxError`、`code` 为 `undefined`、message 为非空纯 ASCII——直接透出 JSON.parse 错误，没包成 ERR_ 码的 Node 错误（V8 详细文案随版本变，断言类型与 code 最稳）。结合空流可知 `json` 的格式失败同属无 code SyntaxError，排障时应与后文的源流原始错误区分处理：前者是内容格式坏，后者是上游数据中断。`bytes_string_and_dataview_input_ok=true` 验证两个补充输入：`bytes` 对字符串块流（ab、cd）编码拼成 `'abcd'` 的纯 Uint8Array 且非 Buffer；`DataView` 框住字节 65、66、67 放进数组传给 `buffer` 得 `Buffer` 长 3、文本 `'ABC'`——DataView 属于 `ArrayBufferView`，与 Uint8Array、Buffer 一样是合法二进制视图块。归纳块契约即：迭代出的每个块须为字符串或 ArrayBuffer/ArrayBufferView，满足即可在六个函数间按目标容器自由选用。

## 常见报错与排查对照

下表整理了在 Node v26 中使用 node:stream/consumers 时最容易遇到的导入报错、参数校验 TypeError、JSON 语法错误与流状态错误，按错误类型和错误码给出直接可用的修法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 静态从 node:stream 导入 consumers 报 SyntaxError | node:stream 不提供名为 consumers 的导出，ESM 模块链接阶段直接失败 | 改从 `node:stream/consumers` 子路径做命名导入或默认导入；检查命名空间请用动态 import |
| 把 Buffer 直接传给 text 报 ERR_INVALID_ARG_TYPE | Buffer 同时是可迭代字节数字容器，迭代出的数字元素不满足二进制块类型 | 要聚合 Buffer 内容直接用 `buffer(stream)`；若已有多个 Buffer 就包成数组 `[buf1, buf2]` 传入 |
| 数字数组传入报 ArrayBufferView 类型错误 | 可迭代元素逐个校验：非字符串块必须是 ArrayBuffer 或 ArrayBufferView，数字不行 | 错误消息里 Received type number 后的数字就是出错的元素值；传字节请用 Uint8Array 视图而非裸数字 |
| 空响应调 json 抛 Unexpected end of JSON input | 空流聚合出空字符串，JSON.parse 空串原生抛 SyntaxError 且无 `.code` | 可能为空的响应先用 `text` 读成字符串判 trim 为空给默认值，或确认非空才调 `json` |
| 手写 chunk.toString 拼接出乱码 | 多字节 UTF-8 字符被切在两个 chunk 边界，单块硬解码产生 U+FFFD 替换符 | 改用 `text` 或 `json` 做增量解码；若手动拼字节用 `buffer` 聚合并一次性解码 |
| 同时给两条消费者读同一条 Web 流报错 | 流已被外部 reader 锁定（locked 为 true），再消费抛 TypeError 且 code 为 ERR_INVALID_STATE | 确保同一时刻只有一个 reader 或消费者，用完在 finally 里 releaseLock；多方共享先聚合缓冲 |
| 第二次消费同一 Node 流拿到空字符串 | 流游标已消费到底不会自动回卷也不报错，第二次迭代立即结束得 0 块 | 不要把流当可重读集合；需要多次使用时先聚合成 Buffer 或数组缓存，或用分支复制机制 |

## 错误透传同一性与流锁重用边界对照

进阶脚本聚焦最影响排障与状态正确性的深层契约：裸 Buffer 与 Buffer 数组输入的正反对比、null 与普通对象报错细节、源流中途报错时原始 Error 实例的同一性透传、JSON 解析错误与源流错误的分界、Web 流消费后自动解锁与已锁立即拒绝、重复消费耗尽流与生成器、带偏移子视图与生成器中途抛错同一性。

所有异常拒绝 Promise 都显式 await 并 try/catch 接住；重复消费探测统一套带超时的 `raceGuard`（Promise.race 配 500ms 定时器返回哨兵串，finally 里 clearTimeout 防句柄残留）；已锁测试的手动 reader 在 finally 里 releaseLock 并取消流，确保退出时无残留句柄、stderr 为空。

```javascript
import * as consumers from 'node:stream/consumers';
import { text, json, buffer } from 'node:stream/consumers';
import { Readable } from 'node:stream';

const results = [];
function check(name, cond) {
  results.push([name, cond === true]);
}

async function raceGuard(factory, ms) {
  let timer = null;
  try {
    return await Promise.race([
      factory(),
      new Promise((resolve) => { timer = setTimeout(() => resolve('GUARD_TIMEOUT_NO_SETTLE'), ms); }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function makeFailStream(sentinel) {
  let sent = false;
  return new Readable({
    read() {
      if (sent) return;
      sent = true;
      this.push(Buffer.from('partial-data'));
      this.destroy(sentinel);
    },
  });
}

{
  let eBuf = null;
  let eNum = null;
  try { await text(Buffer.from('rawbuf')); } catch (e) { eBuf = e; }
  try { await text([65, 66]); } catch (e) { eNum = e; }
  const okArr = await text([Buffer.from('ab'), Buffer.from('cd')]);
  const expMsg = (n) => 'The "input" argument must be an instance of ArrayBuffer or ArrayBufferView. Received type number (' + n + ')';
  const ok =
    eBuf !== null && eBuf instanceof TypeError && eBuf.code === 'ERR_INVALID_ARG_TYPE' && eBuf.message === expMsg(114) &&
    eNum !== null && eNum instanceof TypeError && eNum.code === 'ERR_INVALID_ARG_TYPE' && eNum.message === expMsg(65) &&
    okArr === 'abcd';
  check('bare_buffer_vs_buffer_array_input_ok', ok);
}

{
  let eNull = null;
  let eObj = null;
  try { await text(null); } catch (e) { eNull = e; }
  try { await text({ a: 1 }); } catch (e) { eObj = e; }
  const ok =
    eNull !== null && eNull instanceof TypeError && eNull.code === undefined &&
    eNull.message === "Cannot read properties of null (reading 'Symbol(Symbol.asyncIterator)')" &&
    eObj !== null && eObj instanceof TypeError && eObj.code === undefined &&
    eObj.message === 'stream is not async iterable';
  check('null_and_non_iterable_object_errors_ok', ok);
}

{
  const sentinel = new Error('SENTINEL_SOURCE_FAILURE');
  sentinel.customTag = 'MY_ERR_TAG_123';
  const errs = [];
  for (const fn of [consumers.text, consumers.json, consumers.buffer]) {
    try { await fn(makeFailStream(sentinel)); } catch (e) { errs.push(e); }
  }
  const ok =
    errs.length === 3 &&
    errs.every((e) => e === sentinel && e.customTag === 'MY_ERR_TAG_123' && e.message === 'SENTINEL_SOURCE_FAILURE' && !(e instanceof SyntaxError));
  check('source_error_identity_all_three_ok', ok);
}

{
  const sentinel = new Error('SENTINEL_JSON_STREAM_ERR');
  let sent = false;
  const partialJsonStream = new Readable({
    read() {
      if (sent) return;
      sent = true;
      this.push(Buffer.from('{"a":'));
      this.destroy(sentinel);
    },
  });
  let eStream = null;
  try { await json(partialJsonStream); } catch (e) { eStream = e; }
  let eParse = null;
  try { await json(Readable.from(['{"a":'])); } catch (e) { eParse = e; }
  const ok =
    eStream === sentinel &&
    eParse !== null && eParse instanceof SyntaxError && eParse.name === 'SyntaxError' &&
    eParse.code === undefined && eParse !== eStream;
  check('json_stream_error_vs_parse_error_ok', ok);
}

{
  const ws = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('xy')); c.close(); } });
  const before = ws.locked;
  const r = await text(ws);
  const after = ws.locked;
  const ok = before === false && after === false && r === 'xy';
  check('web_stream_unlocked_after_consume_ok', ok);
}

{
  const ws = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('locked')); } });
  const reader = ws.getReader();
  let e = null;
  let lockedDuring = ws.locked;
  try {
    await text(ws);
  } catch (err) {
    e = err;
  } finally {
    reader.releaseLock();
  }
  await ws.cancel();
  const ok =
    lockedDuring === true &&
    e !== null && e.name === 'TypeError' && e.code === 'ERR_INVALID_STATE' &&
    ws.locked === false;
  check('already_locked_web_stream_rejected_ok', ok);
}

{
  const once = Readable.from(['only-once']);
  const t1 = await text(once);
  const t2 = await raceGuard(() => text(once), 500);
  const ok = t1 === 'only-once' && t2 === '';
  check('reconsume_consumed_node_stream_empty_ok', ok);
}

{
  const agOnce = (async function* () { yield 'A'; yield 'B'; })();
  const t1 = await text(agOnce);
  const t2 = await raceGuard(() => text(agOnce), 500);
  const ok = t1 === 'AB' && t2 === '';
  check('reconsume_exhausted_generator_empty_ok', ok);
}

{
  const u8 = new Uint8Array([0, 65, 66, 67, 0]).subarray(1, 4);
  const b = await buffer([u8]);
  const ab = await consumers.arrayBuffer([u8]);
  const by = await consumers.bytes([u8]);
  const ok =
    Buffer.isBuffer(b) && b.length === 3 && b.toString('utf8') === 'ABC' &&
    ab instanceof ArrayBuffer && ab.byteLength === 3 && Buffer.from(ab).toString('utf8') === 'ABC' &&
    by instanceof Uint8Array && !Buffer.isBuffer(by) && by.byteLength === 3 && Buffer.from(by).toString('utf8') === 'ABC';
  check('subarray_view_offset_length_respected_ok', ok);
}

{
  const sAsync = new Error('ERR_ASYNC_GEN_ITER');
  async function* agFail() { yield 'x'; throw sAsync; }
  let eA = null;
  try { await text(agFail()); } catch (e) { eA = e; }

  const sSync = new Error('ERR_SYNC_GEN_ITER');
  function* sgFail() { yield 'a'; throw sSync; }
  let eS = null;
  try { await buffer(sgFail()); } catch (e) { eS = e; }

  const ok = eA === sAsync && eS === sSync;
  check('generator_midway_error_identity_ok', ok);
}

if (results.length !== 10 || new Set(results.map((r) => r[0])).size !== 10 || !results.every((r) => r[1] === true)) {
  throw new Error('ADV_CHECK_FAILED: ' + results.filter((r) => r[1] !== true).map((r) => r[0]).join(','));
}
for (const [name] of results) {
  console.log(name + '=true');
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
bare_buffer_vs_buffer_array_input_ok=true
null_and_non_iterable_object_errors_ok=true
source_error_identity_all_three_ok=true
json_stream_error_vs_parse_error_ok=true
web_stream_unlocked_after_consume_ok=true
already_locked_web_stream_rejected_ok=true
reconsume_consumed_node_stream_empty_ok=true
reconsume_exhausted_generator_empty_ok=true
subarray_view_offset_length_respected_ok=true
generator_midway_error_identity_ok=true
```

前两行解释「Buffer 直传报错、Buffer 数组却成功」。`bare_buffer_vs_buffer_array_input_ok=true` 同时断言三点：直接 `text(Buffer.from('rawbuf'))` 抛 `TypeError` 且 `code` 为 `'ERR_INVALID_ARG_TYPE'`，message 精确到 Received type number (114)（114 是字母 r 字节码，前缀要求 ArrayBuffer 或 ArrayBufferView）；数字数组 `[65, 66]` 同样 TypeError 加该 code，尾段 Received type number (65)；而 Buffer 数组 `[Buffer.from('ab'), Buffer.from('cd')]` 给同一 `text` 返回 `'abcd'`。成因是消费者按可迭代协议消费输入：Buffer 的迭代器逐个吐单字节数字而非整 Buffer，数字块过二进制视图校验时即失败，所以即便在 `text` 里报错文案也写 ArrayBufferView——非字符串块共用模板。`null_and_non_iterable_object_errors_ok=true` 验证 `text(null)` 抛 `TypeError` 且 `code` 为 `undefined`（无 Node 码），message 精确含 Cannot read properties of null 与 `'Symbol(Symbol.asyncIterator)'`；普通对象 `{ a: 1 }` 同样 TypeError 加 `code` 为 `undefined`，message 精确 `'stream is not async iterable'`——虽然支持同步数组，非迭代对象报错文案写的却是 async iterable，匹配日志以实测原文为准。

这三行划清生产者错误与解析错误的分界。`source_error_identity_all_three_ok=true` 让自定义 `Readable` 第一次 read 先 push `'partial-data'`（非合法 JSON）再 `destroy(sentinelErr)`：分别交给 `text`、`json`、`buffer`，三者捕获的异常 `e === sentinelErr` 严格相等（同一实例引用），自定义属性 `customTag` 与 `message` 原样保留，且 json 那个异常 `instanceof SyntaxError` 为 false。说明源流报错时原实例被原封不动 reject：不包外壳、不改文案、不丢自定义字段或业务 code。`json_stream_error_vs_parse_error_ok=true` 做直接对照：源流在 destroy 前 push 半截 JSON 前缀时，`json` 拒绝的仍是源流原始 sentinel 而非 SyntaxError；而同样半截 JSON 放在正常读完的数据流里，才拒绝新生的 `SyntaxError`（`code` 为 `undefined`）且对象不同。catch 到 SyntaxError 说明数据到齐但格式坏，catch 到源流原始错误说明上游中断，二者应分开告警。`generator_midway_error_identity_ok=true` 把同一性扩展到生成器：异步生成器 yield 后 throw 的错误被 `text` 原样 reject（严格同一引用），同步生成器 yield 后 throw 的错误被 `buffer` 同样原样 reject——只要错误来自数据生产者，各入口一律透传原实例。

接下来三行验证锁状态与视图切片。`web_stream_unlocked_after_consume_ok=true` 确认 Web 流消费前 `locked` 为 false，`text` 拿到 `'xy'` 后 `locked` 仍为 false：消费者内部获取 reader 并在完成后释放锁，流对象恢复未锁状态（数据虽已读完，后续需要未锁的操作不再被锁挡住）。`already_locked_web_stream_rejected_ok=true` 先手动 `getReader()` 使 `locked` 为 true 再传给 `text`，立即 reject：错误 `name` 精确 `'TypeError'` 且 `code === 'ERR_INVALID_STATE'`（带 ERR_ 码的 TypeError，与无 code 错误区分）；finally 里释放手动 reader 后 `locked` 恢复 false，再 `await cancel()` 清理残留数据。这就是同一 Web 流不能给两个消费者并发读的原因：第二个直接以 ERR_INVALID_STATE 失败而非分抢数据。`subarray_view_offset_length_respected_ok=true` 用 `subarray(1, 4)`（框住 `[0, 65, 66, 67, 0]` 中间 ABC 三字节，byteOffset 为 1）放数组分别交给 `buffer`、`arrayBuffer`、`bytes`：三者长度都精确 3、内容都精确 `'ABC'`，未把底层 ArrayBuffer 前后哨兵 0 字节读入——消费者按视图 byteOffset 与 byteLength 切取，而非整段底层缓冲全读。

最后两行聚焦重复消费的静默结果与超时护栏。`reconsume_consumed_node_stream_empty_ok=true` 对同一条 Node 流首次 `text` 得 `'only-once'`，第二次对同一对象再调并套护栏：在超时前正常完成且返回精确 `''`（不是异常也不是护栏哨兵串）。`reconsume_exhausted_generator_empty_ok=true` 对同一异步生成器实例连调两次 `text`：首得 `'AB'`，第二次同样在超时前完成且精确 `''`——生成器游标已到完成态，二次迭代立即结束产出 0 块。`raceGuard` 细节值得保留：Promise.race 让业务 Promise 与 500ms 定时器竞争，超时 resolve 固定哨兵字符串（若真触发测试会因不等于空串而立刻失败），finally 里 `clearTimeout` 清理定时器，既防实现挂起拖垮 runner，又防句柄残留延迟退出。三类重用对比记牢：耗尽 Node 流再读得空串（静默）、耗尽生成器再读得空串（静默）、已锁 Web 流再读报 ERR_INVALID_STATE（显式拒绝）。前两种静默得空最隐蔽：先后把同一条流交给校验和消费两步，后者不报错只拿到空数据；多方共享时应先 `buffer` 聚合缓存再分派，或显式设计分支，别把流当可重读集合。

## 注意事项与适用边界

- 导入入口必须是子路径 `node:stream/consumers`，`node:stream` 不导出 consumers；模块空间里的 default 键只是 CJS 互操作产物，默认导入或命名导入函数即可。
- bytes 返回纯 Uint8Array 而 buffer 返回 Buffer，严格 `instanceof` 或只认 Buffer 的老 API 对两者表现不同；blob 默认 `.type` 为空字符串，别默认它有 MIME 类型。
- json 遇空流抛无 code 的 SyntaxError（Unexpected end of JSON input），遇 BOM 字节流却能容错；可能为空的响应体建议先 text 判空再决定是否 JSON.parse。
- 流与生成器都是有状态单次游标：重复消费已耗尽的 Node 流或生成器只静默得空串，传已锁 Web 流则报 ERR_INVALID_STATE；多方共享数据请先缓冲再分发。

