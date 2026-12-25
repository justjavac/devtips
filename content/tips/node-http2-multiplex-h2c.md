---
title: Node.js http2 模块本地实测：单 TCP 连接多路复用铁证、h2c 伪头部、双会话连接计数与 204/201 响应
slug: node-http2-multiplex-h2c
summary: 实测 Node http2 本地明文多路复用单连接特性、伪头部状态码与多会话隔离。
category: network-security
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-11-09'
publishedAt: '2026-11-09'
tags:
- nodejs
- http2
- multiplexing
- network
- testing
---

HTTP/2 相比 HTTP/1.1 最核心的提升就是「在**单条 TCP 连接**上并发跑多个双向数据流（stream）而不用排队等前一个响应结束」（多路复用，解决 HTTP/1.1 队头阻塞）。Node.js 内置 `node:http2` 模块原生实现了服务端和客户端，但很多教程只给代码不讲怎么验证「多路复用真的发生了」或者一上来就需要配 TLS 证书（`createSecureServer` 自签证书麻烦）。其实本地测试可以直接起**明文 h2c**（HTTP/2 cleartext，`http2.createServer()` + `http2.connect('http://...')`），不需要任何证书，用计数器就能直接证明多个并发请求只走了 1 条 TCP 连接！本篇在 Node.js v26.13.1（Windows）上用本地回环实测验证了全部细节。

实测核心结论（全部真实本地 socket 与流事件断言）：

- **5 个（甚至 6 个）并发请求在服务端只触发 1 次 `'connection'` 和 1 次 `'session'` 事件，却触发 5（或 6）次 `'stream'` 事件——这是多路复用最直接的铁证**：本机在 `http2.createServer()` 上同时挂三个事件计数器（底层 TCP `'connection'` 次数、HTTP/2 `'session'` 次数、HTTP/2 `'stream'` 次数），客户端用同一个 `http2.connect` 会话同时并发发出 5 个 GET 请求（不等前一个完成就发后一个，全部 `Promise.all` 一起等）。结果 5 个响应全部以 `:status = 200` 成功返回且各自响应体与自己的路径/参数精确对应，服务端统计计数为 **`tcpConnCount === 1`、`sessionCount === 1`、`streamCount === 5`**——5 条逻辑流共享同一条 TCP 连接与同一份 HTTP/2 会话！进阶测试再开 6 个并发流测同一会话（连接计数仍为 1），随后新起**第二个独立 `http2.connect` 会话**并发发 3 个流，服务端连接数才精确变成 **`tcpConnCount === 2`、`sessionCount === 2`**（每多一个独立 HTTP/2 会话才多一条底层 TCP 连接）——对比清晰铁证如山。

- **本地明文 h2c 完全不需要 TLS 证书，通过伪头部 `:method`、`:path`、`:status` 交互**：服务端 `http2.createServer()`（不带 TLS 选项）监听 `127.0.0.1` 随机端口即可；客户端用 `http2.connect('http://127.0.0.1:' + port)` 连接并等待 `'connect'` 事件（注意连接建立后再发请求，确保会话握手完成）。每个请求通过 `session.request({ ':method': 'GET', ':path': '/xxx' })` 发起——`:method`、`:path`、`:status` 这些**冒号开头的伪头部（pseudo-headers）** 取代 HTTP/1.1 的请求行与状态行（例如普通 HTTP 状态码 404 在 HTTP/2 里放在伪头部 `:status` 里传递，客户端在 `'response'` 回调的头部对象里读 `headers[':status']` 得到数字 **`404`**，不是字符串 `'HTTP/1.1 404'`！）。本机实测服务端收到客户端请求的 `:method` 精确为 `'GET'`（POST 路由收到的 `:method` 精确为 `'POST'`）。

- **普通自定义 header 按 key 读取：请求小写键传自定义 tag、响应自定义 header 值原样带内部空格**：服务端响应里写的自定义 header `'x-custom-header': 'CustomValue'` 在客户端 `response` 回调参数对象里通过 `h['x-custom-header']` 精确读出 `'CustomValue'`；进阶验证自定义响应 header 值 `'a b c'`（含多个空格）往返后保持 `'a b c'` 内部空格完整不变。另外 HTTP/2 伪头部（如 `:status`）与普通 header 在同一个 response headers 对象里返回（可同时读到 `h[':status']` 和 `h['x-custom-header']`）。

- **请求体流式收发与特殊状态码（404、201、204）行为精确**：客户端 POST 写字符串 `'hello-h2-body'` 再 `.end()`，服务端在 stream 上监听 `'data'`/`'end'` 收全文本后回写 `'echo:...'`，客户端拿到的响应体精确为 `'echo:hello-h2-body'`（UTF-8 中文负载 `'中文h2负载'` 同样按字节完整往返无损坏，响应体字节数精确等于 `Buffer.byteLength(中文负载, 'utf8')`，且响应头里回传的 `x-byte-len` 数字与字节数完全一致）；状态码 `:status` 返回 `201` 客户端读到数字 `201`，而 **`204 No Content` 状态码**下客户端收到 `:status` 为数字 `204` 且响应体字节数精确为 `0`（无 body 是 204 语义标准行为）。

- **会话流控设置与优雅关闭**：客户端 `session` 上的 `localSettings` 与 `remoteSettings` 属性对象的 `initialWindowSize` 都是 `'number'` 类型数值（流控窗口大小设置项开箱可读）；客户端调用 `session.close()` 后 `'close'` 事件触发，且 `session.closed` 布尔属性变为 **`true`**（本机两个会话关闭后 `closed` 均为 true），服务端随后调用 `server.close()` 并等 `'close'` 事件正常完成全部释放——测试脚本用 `try/finally` 或显式关闭所有句柄就不会残留进程挂起。

## 操作与核心参数

下面这份可直接运行的本地 h2c 客户端-服务端演示，展示了一个小型复用会话请求池：在单条连接上并发请求多个资源、按路径分发响应、读取自定义与伪头部，并在结束后干净关闭连接不挂起进程：

```javascript
import http2 from "node:http2";

function createDemoServer() {
  const server = http2.createServer();
  server.on("stream", (stream, headers) => {
    const path = headers[":path"];
    if (path === "/api/info") {
      stream.respond({ ":status": 200, "content-type": "application/json", "x-served-by": "h2-local" });
      stream.end(JSON.stringify({ path, protocol: "h2" }));
    } else if (path === "/api/echo" && headers[":method"] === "POST") {
      const chunks = [];
      stream.on("data", (c) => chunks.push(Buffer.from(c)));
      stream.on("end", () => {
        const buf = Buffer.concat(chunks);
        stream.respond({ ":status": 200, "content-type": "application/octet-stream" });
        stream.end(buf);
      });
    } else {
      stream.respond({ ":status": 404 });
      stream.end("not found");
    }
  });
  return server;
}

function requestOnSession(session, path, { method = "GET", body } = {}) {
  return new Promise((resolve, reject) => {
    const req = session.request({ ":method": method, ":path": path });
    const chunks = [];
    let status = 0;
    let headers = {};
    req.on("response", (h) => {
      status = h[":status"];
      headers = h;
    });
    req.on("data", (c) => chunks.push(Buffer.from(c)));
    req.on("end", () => resolve({ status, headers, body: Buffer.concat(chunks) }));
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function main() {
  const server = createDemoServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  // 1. 建立单个明文 h2c 会话（URL 用 http://，不用 https://，本地免证书）
  const session = http2.connect(`http://127.0.0.1:${port}`);
  try {
    await new Promise((resolve, reject) => {
      session.once("connect", resolve);
      session.once("error", reject);
    });

    // 2. 在同一 session 上并发发 3 个请求（多路复用：不会串行排队）
    const paths = ["/api/info", "/api/missing", "/api/info"];
    const results = await Promise.all(paths.map((p) => requestOnSession(session, p)));
    if (results[0].status !== 200 || results[1].status !== 404 || results[2].status !== 200) {
      throw new Error("unexpected statuses: " + results.map((r) => r.status).join(","));
    }
    const parsed = JSON.parse(results[0].body.toString("utf8"));
    if (parsed.path !== "/api/info" || results[0].headers["x-served-by"] !== "h2-local") {
      throw new Error("json or custom header mismatch");
    }

    // 3. POST 二进制负载回显完整（用 Buffer 避免编码损失）
    const payload = Buffer.from([0, 1, 2, 0, 255, 254]);
    const echoRes = await requestOnSession(session, "/api/echo", { method: "POST", body: payload });
    if (echoRes.status !== 200 || !echoRes.body.equals(payload)) {
      throw new Error("POST binary echo mismatch");
    }

    console.log("http2 h2c local multiplex demo passed");
  } finally {
    // 4. 先关会话再关服务器，保证无残留句柄
    session.close();
    await new Promise((resolve) => session.once("close", resolve));
    server.close();
    await new Promise((resolve) => server.once("close", resolve));
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
```

| 本机实测结果 | 行为与协议规则 | 本机实测结果 |
|---|---|---|
| `http2.createServer()`（不带 TLS 选项，h2c）与 `http2.connect(url)` | 创建明文 HTTP/2 服务端与客户端会话；客户端连接地址写 `http://` 即可（不要写 `https://` 否则协议不匹配） | 本地 `127.0.0.1` 随机端口免证书直接完成握手并发请求，5 个请求全部正常拿到响应并干净关闭（true） |
| `:method`、`:path`（请求伪头部）与 `:status`（响应伪头部） | HTTP/2 用冒号前缀伪头部替代 HTTP/1.1 请求行/状态行；`:status` 在 JS 中读出的值是数字状态码 | 服务端收到 GET 请求 `:method` 精确为 `'GET'`、POST 为 `'POST'`；404 响应在客户端 `h[':status']` 读到数字 `404` 且 body 精确为 `not-found-body` |
| 多路复用：单 `session` 并发多个 `session.request()` | 同一 HTTP/2 会话内多个 stream 并发共享底层**同一条 TCP 连接**，各自独立收发互不串数据 | 5 个并发请求与进阶 6 个并发请求在服务端均只统计到 `tcpConnCount === 1` 和 `sessionCount === 1`，各自响应体精确对应参数 |
| 多会话 `http2.connect` 多次连接同一服务器 | 每个独立客户端会话各自建立一条底层 TCP 连接（同服务端可维护多个会话） | 第 1 个会话跑 6 流后连接数为 `1`；再开第 2 个会话跑 3 流后连接数精确变为 `2`、服务端会话数 `2`（true） |
| 自定义普通 header（如 `x-custom-header`） | 普通 header 名与自定义值跨流传递，响应 headers 对象与伪头部一起返回；自定义值内部空格原样保留 | 客户端读到 `h['x-custom-header']` 精确为 `CustomValue`；进阶自定义值 `'a b c'` 内部空格完整保留 |
| 特殊状态码 `:status = 204`（No Content）与 `201` | `204` 语义为成功无响应体；`201` 表示已创建（可带响应体） | `204` 客户端读到 `:status` 为 `204` 且响应体字节数为 `0`；`201` 配合 POST 中文原始字节回显字节数与 `Buffer.byteLength` 完全相等 |
| `session.localSettings` / `session.remoteSettings` 与 `session.close()` / `.closed` | `localSettings`/`remoteSettings` 暴露本端与对端协商的 HTTP/2 设置对象（含流控窗口 `initialWindowSize`）；`close()` 触发 `close` 事件后 `.closed` 为 true | `localSettings.initialWindowSize` 与 `remoteSettings.initialWindowSize` 均为 `number`；关闭后会话 `.closed` 为 `true` 且 `close` 事件正常触发 |

## 实战场景：写基于 HTTP/2 的内部 RPC / 微服务客户端时避免把请求写成串行排队与连接泄漏

HTTP/2 客户端最大的性能红利是「一个会话并发复用多条流」，但很多代码把它写成了伪并发：比如在循环里写 `await doOneRequest(session, path)` 串行 `await`——每个请求都等上一个完整收完才发下一个，结果把 HTTP/2 多路复用活生生用成了 HTTP/1.1 单连接排队！要吃到多路复用红利，必须像本篇脚本那样**先把所有请求 Promise 创建出来并发发起**（`paths.map(p => request(session, p))` 再 `Promise.all` 一起等待），让多个 `ClientHttp2Stream` 同时在同一条 TCP 连接上交错传输帧。反过来也不要走另一个极端「每个请求都 `http2.connect` 新建一个 session 用完即关」——那等于每个请求都重新建一条 TCP 连接加 HTTP/2 握手，彻底丢掉了连接复用意义（本机实测第二个独立 session 连上去后服务端 TCP 连接数立刻从 1 涨到 2）；生产实践应该是「一个上游 host 复用一个长生命周期 session 对象，所有请求共享它并发发流」，只有在连接故障重建或主动隔离场景下才新建 session。

调试本地 HTTP/2 服务时经常踩的一个网络坑是「拿 `fetch` 或普通 `http.request`（HTTP/1.1）去连 `http2.createServer()` 起的 h2c 明文服务然后一直报错/挂起」：Node 内置 `http2.createServer()`（非 secure）监听的是纯 HTTP/2 优先（prior-knowledge h2c）协议，客户端握手一上来发的是 HTTP/2 连接前言帧而不是 HTTP/1.1 文本请求行——普通 `node:http` 客户端和未启用 HTTP/2 的 `fetch` 默认说 HTTP/1.1，两边语言不通！测 `node:http2` 服务端请直接用 `node:http2` 客户端（`http2.connect`）连，或者用支持 `--http2-prior-knowledge` 的 curl 命令行工具验证。

写 HTTP/2 流处理代码时注意两个与 `node:http` 不同的细节：第一，HTTP/2 是**多路复用二进制分帧**协议，不要依赖任意 chunk 边界去拆业务消息——TCP/TLS 层会把多个 stream 的 DATA 帧交错发给接收方，你的代码必须按每个 `ClientHttp2Stream` 实例各自的 `'data'` 事件收集自己的数据、等**本流自己的 `'end'`** 事件再组装完整响应体（本机脚本每个请求 Promise 内各自维护独立的 `chunks` 数组，`end` 时才 `Buffer.concat` 组装返回，所以 5 个并发流响应体互不串台）；第二，自定义 header 名称在 HTTP/2 规范里要求**小写**（伪头部也都带冒号小写），代码里统一写小写 header 名（如 `'x-custom-header'`）读取也最稳妥，避免兼容性问题。会话关闭时用 `session.close()` 触发 HTTP/2 GOAWAY 优雅关闭（拒绝新流但让进行中的流收尾——所以生产代码里关闭 session 前要确认当前活跃流已完成，测试收尾放在 `Promise.all` 全部完成后调用最干净），比直接 `session.destroy()` 粗暴断连更礼貌。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import http2 from 'node:http2';

const lines = [];
function out(k, v) {
  if (typeof v === 'boolean') v = String(v);
  lines.push(`${k}=${v}`);
}

const safety = setTimeout(() => { process.stderr.write('h2 basic timeout\n'); process.exit(2); }, 20000);
safety.unref?.();

let tcpConnCount = 0;
let sessionCount = 0;
let streamCount = 0;
let allMethodsGet = true;

const server = http2.createServer();
server.on('connection', () => { tcpConnCount++; });
server.on('session', () => { sessionCount++; });
server.on('stream', (stream, headers) => {
  streamCount++;
  if (headers[':method'] !== 'GET' && headers[':path'] !== '/echo-post') allMethodsGet = false;
  const p = headers[':path'];
  if (p === '/status-404') {
    stream.respond({ ':status': 404, 'content-type': 'text/plain' });
    stream.end('not-found-body');
    return;
  }
  if (p === '/echo-post') {
    let body = '';
    stream.setEncoding('utf8');
    stream.on('data', (c) => { body += c; });
    stream.on('end', () => {
      stream.respond({ ':status': 200, 'content-type': 'text/plain' });
      stream.end('echo:' + body);
    });
    return;
  }
  stream.respond({ ':status': 200, 'x-custom-header': 'CustomValue' });
  stream.end('ok:' + (headers['x-client-tag'] || 'none'));
});

await new Promise((res, rej) => {
  server.once('error', rej);
  server.listen(0, '127.0.0.1', res);
});
const port = server.address().port;

const client = http2.connect('http://127.0.0.1:' + port);
await new Promise((res, rej) => {
  client.once('connect', res);
  client.once('error', rej);
});

function doReq(opts, bodyStr) {
  return new Promise((resolve, reject) => {
    const req = client.request(opts);
    const chunks = [];
    let status = 0;
    let customHeader = '';
    req.on('response', (h) => {
      status = h[':status'];
      customHeader = h['x-custom-header'] || '';
    });
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => resolve({ status, customHeader, body: Buffer.concat(chunks).toString('utf8') }));
    req.on('error', reject);
    if (bodyStr !== undefined) req.write(bodyStr);
    req.end();
  });
}

const five = await Promise.all(['t1', 't2', 't3', 't4', 't5'].map((tag) =>
  doReq({ ':method': 'GET', ':path': '/mux/' + tag, 'x-client-tag': tag })
));
out('five_concurrent_requests_all_status_200_and_matching_bodies_bool',
  five.every((r, i) => r.status === 200 && r.body === 'ok:t' + (i + 1) && r.customHeader === 'CustomValue'));

out('multiplexed_streams_share_single_tcp_connection_and_session_on_server_bool',
  tcpConnCount === 1 && sessionCount === 1 && streamCount === 5 && allMethodsGet);

const r404 = await doReq({ ':method': 'GET', ':path': '/status-404' });
out('http2_pseudo_header_status_404_and_body_exact_bool',
  r404.status === 404 && r404.body === 'not-found-body');

const rPost = await doReq({ ':method': 'POST', ':path': '/echo-post' }, 'hello-h2-body');
out('http2_POST_request_body_echoed_exact_and_status_200_bool',
  rPost.status === 200 && rPost.body === 'echo:hello-h2-body');

out('http2_settings_objects_expose_numeric_flow_control_values_bool',
  typeof client.localSettings.initialWindowSize === 'number' && typeof client.remoteSettings.initialWindowSize === 'number');

client.close();
await new Promise((res) => client.once('close', res));
server.close();
await new Promise((res) => server.once('close', res));

out('http2_client_session_and_server_close_events_clean_bool', client.closed === true);

clearTimeout(safety);
process.stdout.write(lines.join('\n') + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
five_concurrent_requests_all_status_200_and_matching_bodies_bool=true
multiplexed_streams_share_single_tcp_connection_and_session_on_server_bool=true
http2_pseudo_header_status_404_and_body_exact_bool=true
http2_POST_request_body_echoed_exact_and_status_200_bool=true
http2_settings_objects_expose_numeric_flow_control_values_bool=true
http2_client_session_and_server_close_events_clean_bool=true
```

![Node.js http2 模块本地实测：单 TCP 连接多路复用铁证、h2c 伪头部、双会话连接计数与 204/201 响应 终端实测输出截图](/images/node-http2-multiplex-h2c-output.png)

基础脚本 6 行全部为 `true`，带 20 秒安全兜底计时器防异常挂起，全部在 `127.0.0.1` 随机端口本地闭环完成。第 1 行 `five_concurrent_requests_all_status_200_and_matching_bodies_bool=true` 验证同一个客户端 session 上并发发出的 5 个请求全部收到 `:status = 200`、自定义响应头 `x-custom-header` 精确为 `CustomValue`、且每个响应体精确为 `'ok:t1'`~`'ok:t5'`（与发送时的 `x-client-tag` 一一对应互不串数据）。第 2 行 `multiplexed_streams_share_single_tcp_connection_and_session_on_server_bool=true` 给出多路复用的核心铁证：服务端在全部 5 个响应完成后统计到的底层 TCP `'connection'` 事件次数精确为 `1`、HTTP/2 `'session'` 次数为 `1`、HTTP/2 `'stream'` 次数为 `5`，且所有非 POST 请求服务端收到的 `:method` 均为 `'GET'`。

特殊状态与 POST 回显三行：`http2_pseudo_header_status_404_and_body_exact_bool=true` 确认服务端对 `/status-404` 返回 `:status` 404 后客户端在响应头伪头部字段读到数字 `404` 且响应体精确为 `'not-found-body'`；`http2_POST_request_body_echoed_exact_and_status_200_bool=true` 确认客户端 POST 写入 `'hello-h2-body'` 后服务端收全请求体并回写，客户端收到状态 `200` 和精确回显文本 `'echo:hello-h2-body'`。

设置对象与关闭收尾两行：`http2_settings_objects_expose_numeric_flow_control_values_bool=true` 验证客户端会话 `localSettings.initialWindowSize` 与 `remoteSettings.initialWindowSize` 都是数字类型（流控设置正常协商可读）；`http2_client_session_and_server_close_events_clean_bool=true` 确认 `client.close()` 后 `'close'` 事件正常触发、客户端会话 `.closed` 属性精确为 `true`，且服务端 `server.close()` 的 `'close'` 事件也正常完成——整个脚本退出码为 `0` 无任何残留句柄。

## 常见报错与排查对照

本地测试和开发 `node:http2` 服务/客户端时的常见报错与挂起原因，对照下表处理：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用全局 `fetch("http://127.0.0.1:...")` 或 `http.get` 去连 `http2.createServer()` 的本地明文服务，请求报错或卡住 | `http2.createServer()` 起的是纯 HTTP/2（prior-knowledge h2c）明文协议端点；`fetch`/`http.request` 默认发 HTTP/1.1 请求行，协议前言不匹配 | 测试 `http2.createServer` 请直接用 `http2.connect("http://...")` 客户端连；或用 `curl --http2-prior-knowledge` 测试 |
| `session.request()` 后一直没有响应回调，脚本挂着不退出 | 忘了调用 `req.end()`（请求流不结束服务端不知道请求体发完了，尤其 POST 在等服务端结束事件时才响应），或连接/流上有未处理的 error | 每个请求最后务必调用 `req.end()`（无 body 的 GET 也要调）；给 `req` 和 `session` 挂 error 监听并在 Promise 里 reject |
| 脚本逻辑全跑完了但 Node 进程一直不退出 | HTTP/2 session 或底层 socket 句柄未关闭（session 默认保持空闲连接不断开），`server` 也没 close | 结束时调用 `session.close()` 等待 `close` 事件，再 `server.close()` 等待 `close` 事件；测试代码务必在 `finally` 中保证清理执行 |
| 在客户端响应头里找 `statusCode` 属性或字符串状态行，拿到 `undefined` | `node:http2` 不用 HTTP/1.1 的 `response.statusCode` 字段，状态码放在响应头部对象的伪头部键 `headers[':status']` 里且是数字 | 在 `req.on("response", (headers) => ...)` 回调参数里直接读 `headers[':status']`（数值类型） |
| 多个并发请求收到的响应体内容串在一起或张冠李戴 | 在模块全局作用域用同一个共享变量 `chunks` 累积所有流的数据，而不是每个请求/流各自维护局部缓冲数组 | 把 `chunks` 数组、`status` 变量定义在**每个请求独立的闭包/Promise 执行函数内部**，各自只监听本 `req` 实例的 data/end |
| 客户端连 `https://` 自签服务报证书错误或连明文 h2c 失败 | 把 `http2.connect` 的 URL scheme 写错：连 `createServer`（无 TLS）要写 `http://`；连 `createSecureServer`（TLS）要写 `https://` 且自签证书需配 `ca` 或测试环境 `NODE_TLS_REJECT_UNAUTHORIZED=0`（仅限测试） | 明文 h2c 保持 `http://` + `http2.createServer()` 最简单；生产加密 HTTP/2 用 `createSecureServer` 配有效证书 |

## 进阶实测：双会话连接数精确递增、204 无响应体、201 中文原始字节与含空格响应头

进阶脚本在更复杂的多会话与特殊响应语义下继续压测：同一会话 6 并发流保持单 TCP 连接、再开第二个独立会话后连接数精确变 2 且会话数变 2、HTTP/2 伪头部状态码 204 的零字节响应体、状态码 201 下中文 UTF-8 POST 原始字节完整往返及字节长度自定义头回传，以及含多个空格的自定义响应头值完整性。

```javascript
import http2 from 'node:http2';

const lines = [];
function out(k, v) {
  if (typeof v === 'boolean') v = String(v);
  lines.push(`${k}=${v}`);
}

const safety = setTimeout(() => { process.stderr.write('h2 adv timeout\n'); process.exit(2); }, 20000);
safety.unref?.();

let tcpConnCount = 0;
let sessionCount = 0;
let sawPostMethod = false;

const server = http2.createServer();
server.on('connection', () => { tcpConnCount++; });
server.on('session', () => { sessionCount++; });
server.on('stream', (stream, headers) => {
  const p = headers[':path'];
  if (p === '/status-204') {
    stream.respond({ ':status': 204 });
    stream.end();
    return;
  }
  if (p === '/echo-utf8') {
    if (headers[':method'] === 'POST') sawPostMethod = true;
    const chunks = [];
    stream.on('data', (c) => chunks.push(Buffer.from(c)));
    stream.on('end', () => {
      const raw = Buffer.concat(chunks);
      stream.respond({ ':status': 201, 'x-meta-info': 'a b c', 'x-byte-len': String(raw.length) });
      stream.end(raw);
    });
    return;
  }
  stream.respond({ ':status': 200 });
  stream.end('m-ok');
});

await new Promise((res, rej) => {
  server.once('error', rej);
  server.listen(0, '127.0.0.1', res);
});
const port = server.address().port;

function doReqOn(session, opts, bodyStr) {
  return new Promise((resolve, reject) => {
    const req = session.request(opts);
    const chunks = [];
    let status = 0;
    let meta = '';
    let byteLenHdr = '';
    req.on('response', (h) => {
      status = h[':status'];
      meta = h['x-meta-info'] || '';
      byteLenHdr = h['x-byte-len'] || '';
    });
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => resolve({ status, meta, byteLenHdr, buf: Buffer.concat(chunks) }));
    req.on('error', reject);
    if (bodyStr !== undefined) req.write(bodyStr);
    req.end();
  });
}

const s1 = http2.connect('http://127.0.0.1:' + port);
await new Promise((res, rej) => { s1.once('connect', res); s1.once('error', rej); });

const six1 = await Promise.all(Array.from({ length: 6 }, () => doReqOn(s1, { ':method': 'GET', ':path': '/m' })));
out('six_concurrent_streams_on_session1_ok_over_single_tcp_connection_bool',
  six1.every((r) => r.status === 200 && r.buf.toString('utf8') === 'm-ok') && tcpConnCount === 1);

const s2 = http2.connect('http://127.0.0.1:' + port);
await new Promise((res, rej) => { s2.once('connect', res); s2.once('error', rej); });
const three2 = await Promise.all(Array.from({ length: 3 }, () => doReqOn(s2, { ':method': 'GET', ':path': '/m' })));
out('second_session_adds_second_tcp_connection_and_serves_3_streams_bool',
  three2.every((r) => r.status === 200 && r.buf.toString('utf8') === 'm-ok') && tcpConnCount === 2 && sessionCount === 2);

const r204 = await doReqOn(s1, { ':method': 'GET', ':path': '/status-204' });
out('http2_status_204_no_content_delivered_with_0_body_bytes_bool',
  r204.status === 204 && r204.buf.length === 0);

const zhBody = '中文h2负载';
const rZh = await doReqOn(s1, { ':method': 'POST', ':path': '/echo-utf8' }, zhBody);
out('http2_POST_utf8_chinese_raw_bytes_roundtrip_and_byte_length_header_bool',
  rZh.status === 201 && rZh.buf.toString('utf8') === zhBody && Number(rZh.byteLenHdr) === Buffer.byteLength(zhBody, 'utf8')
  && rZh.buf.length === Buffer.byteLength(zhBody, 'utf8') && sawPostMethod);

out('http2_custom_response_header_value_preserves_interior_spaces_bool', rZh.meta === 'a b c');

const p1Close = new Promise((res) => s1.once('close', res));
const p2Close = new Promise((res) => s2.once('close', res));
s1.close();
s2.close();
await Promise.all([p1Close, p2Close]);
server.close();
await new Promise((res) => server.once('close', res));
out('both_sessions_close_and_server_close_cleanly_bool', s1.closed === true && s2.closed === true);

clearTimeout(safety);
process.stdout.write(lines.join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
six_concurrent_streams_on_session1_ok_over_single_tcp_connection_bool=true
second_session_adds_second_tcp_connection_and_serves_3_streams_bool=true
http2_status_204_no_content_delivered_with_0_body_bytes_bool=true
http2_POST_utf8_chinese_raw_bytes_roundtrip_and_byte_length_header_bool=true
http2_custom_response_header_value_preserves_interior_spaces_bool=true
both_sessions_close_and_server_close_cleanly_bool=true
```

多路复用与多会话边界三行把「会话 vs 连接」关系测得透透的：`six_concurrent_streams_on_session1_ok_over_single_tcp_connection_bool=true` 验证第 1 个会话上 6 个并发请求全部以 `200` 和正确响应体 `'m-ok'` 完成后，服务端 `tcpConnCount` 依然精确保持为 `1`（6 个并发流共享一条 TCP 连接）；紧接着新建第 2 个独立 `http2.connect` 会话并发跑 3 个流全部成功后，`second_session_adds_second_tcp_connection_and_serves_3_streams_bool=true` 确认服务端 `tcpConnCount` 精确涨到 `2` 且 `sessionCount` 也精确等于 `2`——证明「一个 HTTP/2 会话绑定一条 TCP 连接，同一会话内的并发流才复用该连接，跨会话各自独立连接」的传输模型。

状态码与原始字节往返三行：`http2_status_204_no_content_delivered_with_0_body_bytes_bool=true` 验证服务端 `stream.respond({ ':status': 204 })` 后客户端收到状态码数字 `204` 且响应体 `Buffer` 长度精确为 `0`（No Content 语义下不会有任何 DATA 负载字节）；`http2_POST_utf8_chinese_raw_bytes_roundtrip_and_byte_length_header_bool=true` 客户端用 `POST` 发送中文字符串负载（UTF-8 字节流）到 `/echo-utf8` 路由，服务端原样收齐原始字节后回写 `Buffer` 并以自定义响应头回传原始字节长度，客户端断言响应状态为 `201`、回传响应体字节数与 `Buffer.byteLength(负载, 'utf8')` 及解码文本全部完全一致，同时服务端标记确认收到请求的 `:method` 伪头部精确为 `'POST'`；`http2_custom_response_header_value_preserves_interior_spaces_bool=true` 验证自定义响应头 `'x-meta-info'` 值 `'a b c'` 中的两个内部空格跨 HTTP/2 HPACK 头部压缩编码后完整无损保留。

最后 `both_sessions_close_and_server_close_cleanly_bool=true` 确认两个客户端会话并发调用 `close()` 后都各自触发 `'close'` 事件且 `.closed` 属性均为 `true`，服务端随后 `close()` 的 `'close'` 事件也正常触发，全部网络句柄干净释放退出码 `0`。

## 注意事项与适用边界

- 本地测试 `http2.createServer()` 起的是明文 h2c（prior-knowledge）服务，要用 `http2.connect('http://...')` 客户端连；普通 `fetch`/`http.request` 默认 HTTP/1.1 连不上，也别把 URL 写成 `https://`。
- 多路复用红利要靠同一 session 上并发发起多个流（先创建 Promise 再 `Promise.all`，不要循环里 `await` 串行）；同一会话内流共享 1 条 TCP 连接（实测 6 流 1 连接），不同 session 各自独立 TCP 连接（开第 2 会话变 2 连接）。
- HTTP/2 状态码读响应头对象伪头部 `headers[':status']`（数字值），没有 HTTP/1.1 的 `statusCode` 属性；`204` 响应体为 0 字节；自定义 header 名统一用小写、值内部空格原样保留。
- 每个并发流的请求/响应缓冲必须在各自闭包内独立收集（不能共享全局 chunks 数组串数据），请求最后必须 `req.end()`；脚本结束先 `session.close()` 等 close 再 `server.close()` 防进程挂起。

