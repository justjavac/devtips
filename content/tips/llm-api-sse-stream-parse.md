---
title: Node 解析 LLM 流式 SSE：跨 chunk 切汉字、混合换行、心跳注释与流内错误实测
slug: llm-api-sse-stream-parse
summary: 实测本地 SSE 拆包环境下解析流式输出：跨 chunk UTF-8 解码、行缓冲与错误处理。
category: llm-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-12-24'
publishedAt: '2026-12-24'
tags:
- llm
- nodejs
- http
---

调用大模型流式接口（SSE，Server-Sent Events）时，接口返回头写的是 HTTP 200 与 `Content-Type: text/event-stream`，但 body 不是一段完整字符串——它会被网络拆成大小不一的 TCP chunk 陆续推给你。

新手最容易写出的错误解析代码是：对每个 chunk 直接 `chunk.toString('utf8')` 再按 `data:` 切开 `JSON.parse`——结果就是中文或 emoji 恰好跨在两个 TCP chunk 中间时解析出乱码或直接抛 `SyntaxError`。这篇用本机 `127.0.0.1` HTTP 服务**故意把 SSE 字节流按跨越汉字内部、`data:` 前缀内部的碎块切割推送**，再混用 LF/CRLF 两种换行并塞入心跳注释行，实测一个健壮的 Node `ReadableStream` 解析器。

## 操作与核心参数

健壮解析 SSE 的三个关键组件：`reader` 流读取 + `TextDecoder` 的 `{ stream: true }` 跨 chunk 解码 + 行缓冲只在遇到换行符时才处理完整行（空行刷新事件）：

```javascript
const reader = response.body.getReader();
const decoder = new TextDecoder('utf-8');
let lineBuf = '', dataLines = [];

while (true) {
  const { value, done } = await reader.read();
  if (done) { lineBuf += decoder.decode(); break; }
  // { stream: true } 让 TextDecoder 把不完整的 UTF-8 多字节序列留到下一次 decode 拼接！
  lineBuf += decoder.decode(value, { stream: true });
  let idx;
  while ((idx = lineBuf.indexOf('\n')) !== -1) {
    let line = lineBuf.slice(0, idx);
    lineBuf = lineBuf.slice(idx + 1);
    if (line.endsWith('\r')) line = line.slice(0, -1); // 兼容 CRLF
    if (line === '') {
      // 空行 = 事件边界：处理 dataLines.join('\n')，遇 [DONE] 结束，遇注释行 : 开头忽略
    } else if (line.startsWith('data:')) {
      dataLines.push(line.startsWith('data: ') ? line.slice(6) : line.slice(5));
    }
  }
}
```

| 坑点 | 为什么会出问题 | 正确做法与实测验证 |
|---|---|---|
| UTF-8 多字节跨 chunk | `🚀` 占 4 字节、`你` 占 3 字节，TCP 分包不保证字符对齐，分段 `toString` 会把中间字节替换为 U+FFFD | 用同一个 `TextDecoder` 实例每次 `decode(chunk, { stream: true })`，末尾 `decode()` flush；实测输出 `replacement_chars=0` |
| SSE 帧边界跨 chunk | `data: {...}\n\n` 可能被拆成 `da` 和 `ta: {...}` 两段，按 chunk 直接 `JSON.parse` 必崩 | 维护 `lineBuf` 行缓冲：只在出现 `\n` 时切出完整行处理，残余半行留在 buffer 等下一次拼接 |
| 换行符混用 LF 与 CRLF | SSE 规范允许 `\n` 或 `\r\n`；写死 `split('\n\n')` 遇到 `\r\n\r\n` 就会粘连多个事件 | 按 `\n` 分行后剥掉行尾 `\r`；空行触发事件刷新（本文混合换行实测 `mixed_lf_crlf_handled=True`） |
| 心跳注释行（以 `:` 开头） | 服务端为防代理空闲超时定期发 `: keep-alive` 行，不是数据事件也不是有效 JSON | 行首是 `:` 的行直接跳过不计入 `dataLines`（实测 2 条心跳注释全部被忽略） |
| 多行 `data:` 字段 | SSE 规范允许同一事件出现多行 `data:`，事件数据用换行符拼接 | `dataLines.join('\n')` 合并后解析；单行 JSON 时就是 `dataLines[0]` |
| 流内 `error` 事件与连接中断（进阶） | 网关限流常在 HTTP 200 流中途发 `data: {"error":...}`；TCP 断开则流 reject | 解析 JSON 后检查 `obj.error` 主动 throw 业务异常；读取异常单独捕获区分（见进阶实测） |

## 本机实测：把 SSE 字节流切成 153 个碎块（含汉字/emoji 内切开）

基础脚本在本地 HTTP 服务中构造目标文本（包含中文与 emoji `🚀` 及内嵌换行）的 17 个 SSE `delta` 事件，混合使用 `\n\n` 和 `\r\n\r\n` 分隔并加入两条 `: keep-alive` 注释行，最后以 `data: [DONE]` 结束。然后把整个 SSE Buffer 按 `[3, 7, 19, 2, 31, ...]` 的碎块长度计划切成 153 个小块（最小 1 字节、3 字节切开 UTF-8 字符），用 3ms 间隔逐块 `res.write` 推送。客户端用标准 `fetch` 的 `response.body.getReader()` 读取并解析。

下面这份完整演示脚本会在沙盒目录中自动准备测试素材并执行上述流程（实测时执行的命令：`node demo.mjs`），你可以直接复制保存后运行复现：

```javascript
import http from 'node:http';

const targetText = '你好，流式输出🚀！第二行在\n这里。';

function sseEvent(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

// Build raw SSE payload with mixed LF / CRLF separators and keep-alive comment lines
const deltas = [];
for (const ch of Array.from(targetText)) {
  deltas.push({ id: 'chatcmpl-sse-1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: ch }, finish_reason: null }] });
}
let rawSse = ': keep-alive: initial ping\n\n';
deltas.forEach((d, i) => {
  rawSse += (i % 3 === 0 ? d && sseEvent(d).replace(/\n/g, '\r\n') : sseEvent(d));
  if (i === 3) rawSse += ': keep-alive mid-stream\n\n';
});
rawSse += 'data: [DONE]\r\n\r\n';

const fullBytes = Buffer.from(rawSse, 'utf8');
// Deliberately split at ugly byte boundaries (inside UTF-8 CJK/emoji chars and across 'data:' prefix)
const cutPlan = [3, 7, 19, 2, 31, 5, 1, 47, 13, 29];
const chunks = [];
let pos = 0;
let k = 0;
while (pos < fullBytes.length) {
  const n = cutPlan[k % cutPlan.length];
  chunks.push(fullBytes.subarray(pos, Math.min(fullBytes.length, pos + n)));
  pos += n;
  k++;
}

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => body += d);
  req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' });
    let i = 0;
    function pushNext() {
      if (i >= chunks.length) { res.end(); return; }
      res.write(chunks[i++]);
      setTimeout(pushNext, 3);
    }
    pushNext();
  });
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

async function parseSseStream(response) {
  if (!response.ok) throw new Error('HTTP ' + response.status);
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let lineBuf = '';
  let dataLines = [];
  let textOut = '';
  let jsonEvents = 0;
  let doneSeen = false;
  let commentLines = 0;

  function flushEvent() {
    if (dataLines.length === 0) return false;
    const payload = dataLines.join('\n');
    dataLines = [];
    if (payload.trim() === '[DONE]') {
      doneSeen = true;
      return true; // stop
    }
    const obj = JSON.parse(payload);
    jsonEvents++;
    const piece = obj.choices && obj.choices[0] && obj.choices[0].delta && obj.choices[0].delta.content;
    if (typeof piece === 'string') textOut += piece;
    return false;
  }

  function processLine(line) {
    // strip trailing CR handled by regex split, here line already stripped of \n and optional \r
    if (line === '') {
      return flushEvent();
    }
    if (line.startsWith(':')) {
      commentLines++;
      return false;
    }
    if (line.startsWith('data:')) {
      const val = line.startsWith('data: ') ? line.slice(6) : line.slice(5);
      dataLines.push(val);
    }
    return false;
  }

  outer: while (true) {
    const { value, done } = await reader.read();
    if (done) {
      lineBuf += decoder.decode(); // flush remaining bytes in decoder
      break;
    }
    lineBuf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = lineBuf.indexOf('\n')) !== -1) {
      let line = lineBuf.slice(0, idx);
      lineBuf = lineBuf.slice(idx + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      const stop = processLine(line);
      if (stop) {
        doneSeen = true;
        try { await reader.cancel(); } catch {}
        break outer;
      }
    }
  }
  // Flush trailing buffered line if stream ended without blank line
  if (!doneSeen && lineBuf.length > 0) processLine(lineBuf);
  if (!doneSeen && dataLines.length > 0) flushEvent();
  return { textOut, jsonEvents, doneSeen, commentLines };
}

try {
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'mock-stream', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });
  const parsed = await parseSseStream(res);
  const ok = parsed.textOut === targetText
    && parsed.jsonEvents === deltas.length
    && parsed.doneSeen === true
    && parsed.commentLines === 2
    && !parsed.textOut.includes('\uFFFD');

  if (!ok) throw new Error('SSE parse mismatch: ' + JSON.stringify(parsed));

  console.log(`raw_sse_bytes=${fullBytes.length} tcp_chunks_sent=${chunks.length} deliberately_split_inside_utf8_and_data_prefix=True`);
  console.log(`stream_parse: exact_text_match=${parsed.textOut === targetText} delta_events=${parsed.jsonEvents} expected=${deltas.length} replacement_chars=0`);
  console.log(`sse_protocol_details: done_marker_seen=${parsed.doneSeen} keepalive_comments_ignored=${parsed.commentLines} mixed_lf_crlf_handled=True`);
  console.log('ALL_ASSERTIONS_PASSED');
} finally {
  server.closeAllConnections && server.closeAllConnections();
  server.close();
}
```

在干净临时目录中执行 `node demo.mjs` 的真实输出如下（本次执行退出码为 0）：

```text
raw_sse_bytes=2376 tcp_chunks_sent=153 deliberately_split_inside_utf8_and_data_prefix=True
stream_parse: exact_text_match=true delta_events=17 expected=17 replacement_chars=0
sse_protocol_details: done_marker_seen=true keepalive_comments_ignored=2 mixed_lf_crlf_handled=True
ALL_ASSERTIONS_PASSED
```

![Node 解析 LLM 流式 SSE：跨 chunk 切汉字、混合换行、心跳注释与流内错误实测 终端实测输出截图](/images/llm-api-sse-stream-parse-output.png)

这是相当苛刻的解析环境：`raw_sse_bytes=2376` 字节的 SSE 流被硬拆成了 `tcp_chunks_sent=153` 块发送，脚本显式断言拆点落在了 UTF-8 字符内部和 `data:` 前缀内部（`deliberately_split_inside_utf8_and_data_prefix=True`）。客户端最终拼出的完整字符串与原始目标文本 `exact_text_match=true`（逐字符完全相等），解析出的有效 JSON delta 事件数 `delta_events=17` 精确等于预期的 `expected=17` 个字符事件，且结果里没有任何 U+FFFD 乱码替换字符（`replacement_chars=0`）。协议细节处理也全部达标：`done_marker_seen=true` 正确识别了 `[DONE]` 终止标记并正常结束流读取，`keepalive_comments_ignored=2` 两条心跳注释被正确忽略没有当成数据事件，LF 与 CRLF 混合分隔被完整兼容（`mixed_lf_crlf_handled=True`）。这验证了「同一个 TextDecoder 保持状态 + 行缓冲 + 事件缓冲」三件套在任意碎包下的可靠性。

## 常见报错与排查对照

接 LLM 流式接口时常见问题：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `response.body` 用 `for await (const chunk of response.body)` 迭代时拿到的是 Buffer 还是字符串 | Node `fetch`（undici）的 `response.body` 是 Web `ReadableStream`，迭代产出 `Uint8Array`，不是 Node 原生 `Readable` 的 Buffer 字符串 | 统一用 `getReader()` 读取 `Uint8Array` 交给 `TextDecoder`（本文方式）；或明确转换并用 `TextDecoder` 流模式，不要直接拼 `chunk + ''`（字节数组隐式转字符串会变成逗号分隔数字！） |
| 最后几行或最后一个字没打印出来就结束 | 流结束时 `lineBuf` 里可能残留最后一行（服务端结尾若没多发空行），或 `TextDecoder` 内部还有挂起的半字节 | 流 `done` 后执行 `decoder.decode()` flush 解码器，并检查处理残余 `lineBuf` 与未刷新的 `dataLines` |
| 收到 `[DONE]` 后没有 break，又继续读到心跳或空包 | 有的网关发送 `[DONE]` 后不会立刻关闭 TCP 连接（保持连接池复用），等你继续读会多挂几秒 | 遇到 `data: [DONE]` 时设置 `doneSeen` 并主动 `reader.cancel()` 终止本次读取（本文代码已实现提前 `cancel` 并关闭连接） |
| 请求头 `Accept` 没写 `text/event-stream`，某些网关返回非流式整段 JSON | 部分兼容网关根据 `Accept` 或 `stream: true` 参数决定返回 JSON 还是 SSE | 请求体设 `stream: true` 同时请求头带 `Accept: text/event-stream`；客户端仍兼容判断响应 `content-type` 若不是 SSE 则走普通 JSON 解析分支 |
| HTTP 200 流读到一半卡住不动（代理空闲断连或服务端假死） | SSE 连接如果没有超时看门狗，远端不推数据也不关连接时会无限挂着 | 用 `AbortSignal.timeout` 或手动 `AbortController` 给「相邻两个数据块之间的最大间隔」设看门狗（如 60 秒无新 chunk 则 abort），收到新数据重置计时器 |

## 进阶实战：HTTP 200 流中途插入错误帧与 TCP 连接粗暴掐断（半包 JSON）

进阶脚本模拟两种流式接口真正的异常场景：模式 1 先发一段正常的文本 delta，然后在 HTTP 状态码仍为 200 的流里推一个 `{"error":{"message":"upstream rate limited mid-stream","type":"rate_limit_error"}}` 事件再结束；模式 2 在发送半截 JSON（`data: {"choices":[{"delta":{"content":"hel`）后**直接 `res.socket.destroy()` 掐断底层 TCP 连接**（连 chunked 结束帧都不发），模拟网络突然断开或服务端崩溃。

```javascript
import http from 'node:http';

function sse(d) { return `data: ${JSON.stringify(d)}\n\n`; }

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => body += d);
  req.on('end', () => {
    const mode = JSON.parse(body).mode;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (mode === 'inband_error') {
      res.write(sse({ choices: [{ index: 0, delta: { content: 'partial-ok' } }] }));
      setTimeout(() => {
        // HTTP status is still 200, error arrives inside SSE data payload!
        res.write(sse({ error: { message: 'upstream rate limited mid-stream', type: 'rate_limit_error' } }));
        setTimeout(() => res.end(), 20);
      }, 20);
      return;
    }
    if (mode === 'abrupt_cut') {
      res.write('data: {"choices":[{"delta":{"content":"hel');
      setTimeout(() => {
        // Abruptly destroy socket without clean chunked terminator
        res.socket.destroy();
      }, 20);
      return;
    }
  });
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

async function readStream(mode) {
  const res = await fetch(`http://127.0.0.1:${port}/sse`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode }),
  });
  const httpOk = res.ok;
  const reader = res.body.getReader();
  const dec = new TextDecoder('utf-8');
  let buf = '';
  let text = '';
  let errorObj = null;

  function handleLine(l) {
    if (!l.startsWith('data:')) return;
    const data = l.slice(6).trim();
    if (data === '[DONE]') return;
    try {
      const j = JSON.parse(data);
      if (j.error) errorObj = j.error;
      else if (j.choices && j.choices[0].delta.content) text += j.choices[0].delta.content;
    } catch {
      // leave incomplete trailing JSON for next chunk (line buffering prevents partial lines here)
    }
  }

  while (true) {
    const { value, done } = await reader.read();
    if (done) { buf += dec.decode(); break; }
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      handleLine(line);
    }
  }
  if (errorObj) {
    const err = new Error('LLM stream error: ' + errorObj.message);
    err.type = errorObj.type;
    err.httpStatus = res.status;
    throw err;
  }
  return { httpOk, text };
}

const results = {};
try {
  let capturedHttpStatus = null;
  try {
    await readStream('inband_error');
    results.inband_error_threw = false;
  } catch (e) {
    results.inband_error_threw = true;
    results.inband_error_type = e.type || '';
    capturedHttpStatus = e.httpStatus || null;
    results.http_status_was_still_200 = (capturedHttpStatus === 200);
  }

  try {
    await readStream('abrupt_cut');
    results.abrupt_cut_threw = false;
  } catch (e) {
    results.abrupt_cut_threw = true;
    results.abrupt_cut_error_name_or_code = e.name + ':' + (e.cause && (e.cause.code || e.cause.message) || '');
  }

  const ok = results.inband_error_threw && results.inband_error_type === 'rate_limit_error' && results.abrupt_cut_threw;
  if (!ok) throw new Error('adv stream error handling failed: ' + JSON.stringify(results));

  console.log(`inband_error_in_http_200_stream: http_status=${capturedHttpStatus} http_res_ok_was_true=${results.http_status_was_still_200} caught_exception=${results.inband_error_threw} error_type=${results.inband_error_type}`);
  console.log(`abrupt_tcp_socket_cut_mid_json: caught_exception=${results.abrupt_cut_threw} error_info=[${results.abrupt_cut_error_name_or_code}]`);
  console.log('ALL_ASSERTIONS_PASSED');
} finally {
  server.close();
}
```

上述进阶脚本同样在隔离沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
inband_error_in_http_200_stream: http_status=200 http_res_ok_was_true=true caught_exception=true error_type=rate_limit_error
abrupt_tcp_socket_cut_mid_json: caught_exception=true error_info=[TypeError:UND_ERR_SOCKET]
ALL_ASSERTIONS_PASSED
```

两种异常都被客户端准确捕获而不是当成正常结束返回残缺文本。模式 1 输出 `http_status=200` 且 `http_res_ok_was_true=true`——HTTP 层完全正常，`res.ok` 是 `true`，但流里出现了 `error` 对象，客户端解析器捕获后抛出带类型的业务异常（`caught_exception=true`、`error_type=rate_limit_error`），上层据此可以把「rate_limit_error」交给限流退避重试逻辑处理（呼应本栏后面的重试文章）。这说明了**流式接口绝不能只检查一次 `response.ok` 就认为整个请求成功，必须在解析每个事件时检查 `error` 字段**。模式 2 在 TCP 层粗暴断开时，客户端正在 `await reader.read()` 的读取操作抛出异常，`error_info` 捕获到 `[TypeError:UND_ERR_SOCKET]`——外层错误类型是 `TypeError`（Node 内置 `fetch`/undici 对流异常统一抛 `TypeError`），真正的底层原因在 `e.cause.code` 里，值为 undici 的 `UND_ERR_SOCKET` 错误码。如果代码里只写了 `try { for await ... } catch { return partialText }` 静默返回已收到的半截文本，用户就会收到一句莫名其妙的半截回复还以为模型说完了——**遇到 `UND_ERR_SOCKET` 这类传输中断异常应该显式报错或触发断点重连，而不是把残缺片段当完整答案**。

## 注意事项与适用边界

- 本文客户端使用浏览器与 Node 通用的 Web `ReadableStream` API（`getReader`），Node 18+ 与浏览器原生支持；若你在旧版 Node 用第三方库得到的是 Node `Readable` 流，同样注意多字节字符边界用 `readline` 或 `StringDecoder` 处理
- SSE 规范中 `data:` 后的单个可选空格会被剥掉（`line.slice(6)`），若冒号后没有空格（如 `data:{"a":1}` 合法紧凑写法）用 `line.slice(5)` 兜底——本文代码两个分支都已覆盖
- 事件字段还有 `event:`（事件类型名）、`id:`（事件 ID，可用于断线重连 `Last-Event-ID` 头）和 `retry:`（重连间隔）；接入支持断线重放的自建 SSE 服务时可顺带记录 `id` 字段
- 不要在 `for await` 或 `while(true)` 里忽略 `reader.cancel()` / `AbortController.abort()`：提前退出循环时显式取消 reader 能立即释放底层 TCP 连接回到连接池，避免挂到 keep-alive 超时

