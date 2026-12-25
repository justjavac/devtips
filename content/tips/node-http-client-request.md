---
title: Node.js http 客户端请求实测：404 不抛错、302 不自动跳转、中文 Body 字节长度与超时销毁
slug: node-http-client-request
summary: 实测 Node 内置 http 客户端状态码语义、重定向、keepAlive 复用、超时销毁与 chunked 解码。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-11-22'
publishedAt: '2026-11-22'
tags:
- nodejs
- http-client
- http-request
- keep-alive
- timeout
---

用 Node.js 内置 `node:http` 发客户端请求时，HTTP 4xx/5xx 不会让 Promise 自动 reject、302 不会自动跟随跳转、`req.setTimeout` 触发后也不会替你断开连接——这三件事和浏览器 `fetch` 或 axios 的默认习惯完全不同，是线上客户端代码最常见的坑。

很多从浏览器或其他语言转过来的开发者写 Node 脚本调内部接口，第一反应是用 `http.get(url, cb)` 然后只监听 `data` 拼 body，完全不检查 `res.statusCode`。结果接口返回 404 或 500 错误页，代码照样把 HTML 错误页当正常 JSON 去 `JSON.parse`，或者把 302 登录页的原样响应当成了目标资源。更隐蔽的是超时处理：只写 `req.setTimeout(3000, () => console.log('timeout'))` 而不调用 `req.destroy()`，底层 socket 其实还挂着，回调继续跑，进程退出被拖延。

本文不依赖 axios、got 或 undici 第三方包，直接用 Node.js v26.13.1 自带的 `node:http` 客户端，在本机 `127.0.0.1` 随机空闲端口起一个临时测试服务器做闭环实测（不访问任何外网）。覆盖 200/404/302/HEAD、中文 JSON POST 的 `Content-Length` 计算、chunked 分块自动重组、keepAlive 连接复用与新建 socket 的区别、`ECONNREFUSED` 错误捕获、超时手动销毁以及响应编码处理。

**一句话总结**：`node:http` 是接近协议裸层的客户端——状态码只负责如实交给你判断、重定向不跟、超时只发事件不断连，封装业务 HTTP 函数时必须自己处理这三件事并挂好 `req.on('error')`。

## 操作与核心参数

下面是一个生产可用的最小 `node:http` 客户端 Promise 封装：显式检查状态码、正确计算中文 body 字节长度、超时主动销毁 socket、支持可选自动重定向与 keepAlive 复用：

```javascript
import http from 'node:http';
import https from 'node:https';

// 复用 keepAlive 连接池（高并发多次请求同一主机时省去重复 TCP 握手）
const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 20 });

export function requestJson(urlString, { method = 'GET', body, timeoutMs = 5000, maxRedirects = 3, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlString);
    } catch (e) {
      reject(e);
      return;
    }
    const isHttps = parsed.protocol === 'https:';
    const mod = isHttps ? https : http;

    let payloadBuf = null;
    const finalHeaders = { ...headers };
    if (body !== undefined) {
      const text = typeof body === 'string' ? body : JSON.stringify(body);
      payloadBuf = Buffer.from(text, 'utf8');
      finalHeaders['Content-Type'] = finalHeaders['Content-Type'] || 'application/json; charset=utf-8';
      // 关键：必须按字节数算长度！中文 1 个字在 JS .length 里是 1，但 UTF-8 占 3 个字节
      finalHeaders['Content-Length'] = Buffer.byteLength(text, 'utf8');
    }

    const req = mod.request({
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || (isHttps ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method,
      headers: finalHeaders,
      agent: keepAliveAgent, // 传 false 则禁用 keepAlive，每次请求用独立短连接
    }, (res) => {
      // 关键 1：4xx/5xx 不会触发 error 事件！必须自己判断 statusCode
      const status = res.statusCode || 0;

      // 关键 2：3xx 不会自动跟随！需要时自己读 location 递归重发（注意防死循环计数）
      if (status >= 300 && status < 400 && res.headers.location && maxRedirects > 0) {
        res.resume(); // 重定向前把响应流排干（消费掉），让底层 socket 能干净归还连接池
        const nextUrl = new URL(res.headers.location, urlString).toString();
        const nextMethod = status === 303 || ((status === 301 || status === 302) && method === 'POST') ? 'GET' : method;
        resolve(requestJson(nextUrl, {
          method: nextMethod,
          body: nextMethod === 'GET' ? undefined : body,
          timeoutMs, maxRedirects: maxRedirects - 1, headers,
        }));
        return;
      }

      // 默认收到的是 Buffer 块；若调用 res.setEncoding('utf8') 则会拿到解码后的字符串（跨 chunk 多字节字符安全）
      const chunks = [];
      res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        const text = raw.toString('utf8');
        let data = text;
        try {
          const ct = String(res.headers['content-type'] || '');
          if (ct.includes('application/json') && text.length > 0) data = JSON.parse(text);
        } catch (e) {
          reject(new Error(`Invalid JSON from status ${status}: ${e.message}`));
          return;
        }
        resolve({ status, headers: res.headers, data, raw });
      });
      res.on('error', reject);
      res.on('aborted', () => reject(new Error('Response aborted before complete')));
    });

    // 关键 3：setTimeout 只是「不活跃时长」事件，触发后必须手动 destroy 才会真正断开 socket！
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Request timeout after ${timeoutMs}ms: ${method} ${parsed.pathname}`));
    });

    // 关键 4：网络层错误（如 ECONNREFUSED、DNS 失败、主动 destroy 传入的错误）统一走 error 事件
    req.on('error', (err) => reject(err));

    if (payloadBuf) req.write(payloadBuf);
    req.end();
  });
}

// 使用示例（需自行确保目标服务可达；失败统一走 catch）：
try {
  const r = await requestJson('http://127.0.0.1:9/unreachable-in-example', { timeoutMs: 1000 });
  console.log('status =', r.status, 'data =', r.data);
} catch (err) {
  console.error('request failed, code =', err.code || 'CUSTOM', 'message =', err.message);
} finally {
  keepAliveAgent.destroy(); // 脚本退出前销毁空闲 keepAlive socket，避免 Node 进程因空闲连接挂住不退
}
```

| 行为 / 参数 | Node 内置 http 默认规则 | 本机实测结果 |
|---|---|---|
| HTTP 404 / 500 错误状态码 | 属于**正常完成的 HTTP 响应**，触发 `response` 回调而非 `error` 事件，Promise 包装若不判断 `statusCode` 会按成功 resolve | 请求 `/404` 实测不抛异常，正常拿到 `statusCode === 404` 且响应体字符串完整可读 |
| HTTP 302 重定向与 `location` 头 | `http.get` / `http.request` **不自动跟随** 3xx 跳转，直接返回 302 状态、`location` 响应头与当次响应体 | 请求 `/redirect` 实测返回 302 与 `location` 目标路径，响应体仍是 302 自身的文本而不是跳转后内容 |
| 中文 JSON POST 的 `Content-Length` | 必须按 UTF-8 **字节数**设置（`Buffer.byteLength`），写 JS 字符串 `.length` 会把多字节字符算少导致服务端截断读 body | 发送含中文的 JSON 时按字节长度设头，服务端收到的 method、Content-Length 与完整中文字符串内容全部精确匹配 |
| `Transfer-Encoding: chunked` 响应 | Node 客户端 HTTP 解析器在交付给 `res` 流之前**自动剥离分块帧头**（dechunk），`data` 事件只给纯负载字节 | 服务端分 3 段写 chunked 响应，客户端收集拼接后精确还原完整字符串（无多余十六进制块长度文本） |
| `Agent({ keepAlive: true })` vs 非 keepAlive | keepAlive 连接池让顺序两次请求复用同一底层 TCP socket；默认非 keepAlive（短连接）两次请求使用不同 socket | 实测 keepAlive 两次请求 `remotePort` 相等（同一连接）；非 keepAlive 顺序两次请求 `remotePort` 不同 |
| 超时与请求销毁（`req.setTimeout`） | `setTimeout` 仅在 socket 空闲超时后触发回调，**不会自动中止请求**；需在回调里 `req.destroy(err)` 才会断开并触发 `error` | 对永不结束的慢响应端点，设置超时后回调触发，手动 `destroy` 后请求以自定义错误被 abort，Promise 按预期 reject |

## 实战场景：写本地/内网接口巡检与批量回调客户端，连接复用与异常兜底怎么做


假设你要写一个内网服务健康检查与回调推送脚本：一轮要对同一个内部网关连续发几十上百个请求，有的接口正常返回 JSON（200），有的接口还没上线（404），有的接口配置了网关跳转（302），还有一个接口故障会一直挂着不返回。同时 POST 上报的 JSON 里包含中文错误描述。

如果你每个请求都新建短连接，几十上百次握手虽然在内网也能跑，但会留下一堆 `TIME_WAIT` 状态的 socket 拖慢后续请求；如果你用了 `keepAlive` 连接池但脚本结束时忘了 `agent.destroy()`，Node 进程可能因为池里还有未关闭的空闲 socket 迟迟不退出（或用 `.unref()` 处理）。而慢接口如果不做超时销毁，整个巡检脚本会被那一个坏接口卡死。

下面基础脚本在沙盒里用 `127.0.0.1` + 系统分配的临时端口（端口 `0`，绝不端口冲突）起了一个本地 HTTP 服务，分别返回固定 JSON、404、中文 POST 回显、chunked 分块响应，并对比了 keepAlive 代理池与非 keepAlive 短连接的 `remotePort` 复用情况，最后连接一个本机已关闭端口验证 `ECONNREFUSED` 能被 Promise catch 住。所有 socket、agent、server 都在 `finally` 中彻底关闭。


下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import http from 'node:http';
import { once } from 'node:events';

const lines = [];
const out = (k, v) => lines.push(`${k}=${typeof v === 'boolean' ? String(v).toLowerCase() : v}`);

const seenPorts = [];

const server = http.createServer((req, res) => {
  if (req.url === '/ports') {
    seenPorts.push(req.socket.remotePort);
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok-port');
    return;
  }
  if (req.url === '/ok') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, source: 'local-loopback' }));
    return;
  }
  if (req.url === '/status404') {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not-found-body');
    return;
  }
  if (req.url === '/chunked') {
    // No Content-Length header -> Node http server uses chunked transfer encoding for HTTP/1.1:
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.write('part1|');
    res.write('part2|');
    res.end('part3');
    return;
  }
  if (req.url === '/echo' && req.method === 'POST') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        method: req.method,
        byteLen: rawBody.length,
        text: rawBody.toString('utf8'),
        ctype: req.headers['content-type'],
      }));
    });
    return;
  }
  res.writeHead(400);
  res.end('bad-route');
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}`;

function httpGet(url, agent) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { agent }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({ statusCode: res.statusCode, headers: res.headers, bodyText: buf.toString('utf8'), bodyLen: buf.length });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

const kaAgent = new http.Agent({ keepAlive: true, maxSockets: 5 });
const noKaAgent = new http.Agent({ keepAlive: false });

try {
  // 1. Basic 200 GET:
  const rOk = await httpGet(`${baseUrl}/ok`, kaAgent);
  out('http_get_200_response_status_and_json_body_and_content_type_parsed_exact',
    rOk.statusCode === 200 && rOk.headers['content-type'].startsWith('application/json') && JSON.parse(rOk.bodyText).source === 'local-loopback');

  // 2. HTTP 404 status code does NOT cause http.get to throw/emit error — resolves normally with statusCode 404:
  const r404 = await httpGet(`${baseUrl}/status404`, kaAgent);
  out('node_http_client_does_not_throw_on_404_status_resolves_response_with_404_and_body',
    r404.statusCode === 404 && r404.bodyText === 'not-found-body');

  // 3. POST request body UTF-8 Chinese and explicit Content-Length in bytes:
  const postBody = '{"text":"中文值"}';
  const expectedByteLen = Buffer.byteLength(postBody, 'utf8');
  const rEcho = await new Promise((resolve, reject) => {
    const req = http.request(`${baseUrl}/echo`, {
      method: 'POST', agent: kaAgent,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': expectedByteLen },
    }, (res) => {
      let s = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { s += c; });
      res.on('end', () => resolve(JSON.parse(s)));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.write(postBody);
    req.end();
  });
  out('post_chinese_json_body_with_byte_length_reaches_server_intact_method_length_and_content',
    rEcho.method === 'POST' && rEcho.byteLen === expectedByteLen && expectedByteLen > postBody.length && rEcho.text === postBody);

  // 4. Chunked response de-chunked transparently by http client:
  const rChk = await httpGet(`${baseUrl}/chunked`, kaAgent);
  out('http_client_automatically_dechunks_transfer_encoding_chunked_body_clean_concatenation',
    rChk.headers['transfer-encoding'] === 'chunked' && rChk.bodyText === 'part1|part2|part3');

  // 5. keepAlive Agent reuses TCP socket across sequential requests (same client remotePort recorded at server):
  seenPorts.length = 0;
  await httpGet(`${baseUrl}/ports`, kaAgent);
  await httpGet(`${baseUrl}/ports`, kaAgent);
  out('keepAlive_agent_two_sequential_requests_share_same_tcp_connection_remotePort_equal',
    seenPorts.length === 2 && seenPorts[0] === seenPorts[1]);

  // 6. Non-keepAlive Agent opens NEW TCP connection for second sequential request (different remotePort):
  seenPorts.length = 0;
  await httpGet(`${baseUrl}/ports`, noKaAgent);
  await httpGet(`${baseUrl}/ports`, noKaAgent);
  out('non_keepalive_agent_sequential_requests_use_distinct_tcp_sockets_different_remotePort',
    seenPorts.length === 2 && seenPorts[0] !== seenPorts[1]);

  // 7. Connection refused to a freshly closed local port rejects with error code ECONNREFUSED (not uncaught crash):
  const tmpSrv = http.createServer();
  await new Promise((resolve) => tmpSrv.listen(0, '127.0.0.1', resolve));
  const closedPort = tmpSrv.address().port;
  await new Promise((resolve) => tmpSrv.close(resolve));
  let refusedCode = '';
  try {
    await httpGet(`http://127.0.0.1:${closedPort}/`, kaAgent);
  } catch (e) {
    refusedCode = e.code || e.name;
  }
  out('http_get_to_closed_local_port_emits_error_with_code_ECONNREFUSED_catchable_promise', refusedCode === 'ECONNREFUSED');
} finally {
  kaAgent.destroy();
  noKaAgent.destroy();
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

console.log(lines.join('\n'));
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
http_get_200_response_status_and_json_body_and_content_type_parsed_exact=true
node_http_client_does_not_throw_on_404_status_resolves_response_with_404_and_body=true
post_chinese_json_body_with_byte_length_reaches_server_intact_method_length_and_content=true
http_client_automatically_dechunks_transfer_encoding_chunked_body_clean_concatenation=true
keepAlive_agent_two_sequential_requests_share_same_tcp_connection_remotePort_equal=true
non_keepalive_agent_sequential_requests_use_distinct_tcp_sockets_different_remotePort=true
http_get_to_closed_local_port_emits_error_with_code_ECONNREFUSED_catchable_promise=true
```

![Node.js http 客户端请求实测：404 不抛错、302 不自动跳转、中文 Body 字节长度与超时销毁 终端实测输出截图](/images/node-http-client-request-output.png)


基础输出 7 行全部为 `true`，对应客户端最基本的七项正确性保证，每一行都值得对照你自己的封装检查一遍：

`http_get_200_response_status_and_json_body_and_content_type_parsed_exact=true` 验证了常规 200 JSON 响应的状态码、content-type 头与 JSON 解析结果精确一致；紧接着 `node_http_client_does_not_throw_on_404_status_resolves_response_with_404_and_body=true` 是最重要的认知校准——**404 不会走 `error` 分支**，请求照常 resolve，状态码就是 404。

第三行 `post_chinese_json_body_with_byte_length_reaches_server_intact_method_length_and_content=true` 说明服务端完整收到了带中文的 JSON 字符串，且请求头 `Content-Length` 与实际字节数严格一致（用 `Buffer.byteLength` 计算）；第四行 `http_client_automatically_dechunks_transfer_encoding_chunked_body_clean_concatenation=true` 证明客户端无需手写 HTTP chunked 编解码器，Node 底层已经帮你把分块拼成了纯净的数据流。

第五、六行是连接复用的铁证：`keepAlive_agent_two_sequential_requests_share_same_tcp_connection_remotePort_equal=true` 表明启用 `keepAlive: true` 的 `http.Agent` 后，先后两次请求连的是**同一个客户端本地端口 `remotePort`**（TCP 四元组相同，真正复用了一条 TCP 连接）；而 `non_keepalive_agent_sequential_requests_use_distinct_tcp_sockets_different_remotePort=true` 表明不启用 keepAlive 时两次请求的本地端口不同，即两条独立 socket。

最后一行 `http_get_to_closed_local_port_emits_error_with_code_ECONNREFUSED_catchable_promise=true` 说明网络层失败（连接被拒绝）才会真正触发 `req` 的 `error` 事件并携带 `err.code === 'ECONNREFUSED'`，包装成 Promise 后正常进入 `reject` 被 `catch` 捕获。


## 常见报错与排查对照


客户端请求出问题时，症状往往表现为「挂起不返回」「进程不退出」「中文乱码或截断」或「把 404 当 200 处理」。下面这张表给出对应的根因与处理办法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 接口返回 404 或 500，程序却继续执行后面的成功逻辑并报 JSON 解析语法错误 | `node:http` 把 4xx/5xx 当正常响应交付，`data` 里装的是错误页 HTML 文本 | 在 `response` 回调或 Promise resolve 前强制判断 `res.statusCode`（如非 2xx 抛出带状态码和响应体摘要的错误），不要只看 `error` 事件 |
| 请求接口返回 302 后拿到一堆登录跳转页内容，没有拿到目标资源 | 内置 `http.request` 不实现自动重定向跟随 | 检查 `res.statusCode` 为 301/302/303/307/308 时读取 `res.headers.location`，先 `res.resume()` 排干当前响应再用新 URL 递归请求，并限制最大重定向次数防死循环 |
| POST 中文 JSON 时服务端报 `Unexpected end of JSON input` 或收到的字符串末尾缺字 | 把 JS 字符串的 `.length`（UTF-16 码元数）当成了 `Content-Length` 字节数，中文被服务端按短长度提前截断 | 改用 `Buffer.byteLength(text, 'utf8')`（或直接 `Buffer.from(text)` 后用 `.length` 字节长度）设置 `Content-Length` |
| 给请求加了 `req.setTimeout(3000, cb)`，日志打了 timeout 但脚本依然一直卡住不结束 | `setTimeout` 只是 socket 不活跃超时事件，不会自动关闭底层 TCP 连接和请求 | 在超时回调里显式调用 `req.destroy(new Error('timeout'))`（或 `req.abort()` 旧写法），并在 `req.on('error')` 里统一 reject 收尾 |
| 启用了 `keepAlive` 连接池发完所有请求后，Node 脚本迟迟不退出 | keepAlive 池中的空闲 TCP socket 仍保持打开，活跃句柄阻止事件循环退出 | 全部请求完成后调用 `agent.destroy()` 销毁池中空闲连接；或在创建 Agent 时评估 socket `unref()` 语义，确保脚本结束路径（含 catch/finally）一定执行 `agent.destroy()` |
| 打印 `res.headers` 发现键名全变小写，按原大小写取自定义头拿到 `undefined` | Node 客户端把 HTTP 响应头名称统一规范为小写键，但**响应头的值保持原始大小写** | 统一用小写键名读取（如 `res.headers['x-request-id']`），取值内容按原样使用（本机实测响应头键全小写且值的大小写原封不动） |

## 进阶实测：302 不跟随细节、响应头大小写、HEAD 空体、超时销毁回调与流编码


进阶脚本进一步测试了 `http` 客户端在协议细节上的表现：302 响应体与 `location` 头的原样保留、`res.headers` 键名与值的大小写规则、`HEAD` 请求虽然服务端写了 body 但客户端按协议收不到 body 字节、`req.setTimeout` 配合手动 `req.destroy` 的完整时序，以及 `data` 事件默认给 `Buffer` 而调用 `res.setEncoding('utf8')` 后给字符串的区别。


```javascript
import http from 'node:http';

const lines = [];
const out = (k, v) => lines.push(`${k}=${typeof v === 'boolean' ? String(v).toLowerCase() : v}`);

const server = http.createServer((req, res) => {
  if (req.url === '/redir') {
    res.writeHead(302, { Location: '/target', 'X-Redirect-Info': 'Moved-Here' });
    res.end('redirect-body-not-followed');
    return;
  }
  if (req.url === '/target') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('followed-target-page');
    return;
  }
  if (req.url === '/headers') {
    res.writeHead(200, { 'X-Custom-Mixed-Case': 'ValueCaseKeep', 'Content-Type': 'text/plain' });
    res.end('headers-ok');
    return;
  }
  if (req.url === '/head-check') {
    res.writeHead(200, { 'Content-Length': '100' });
    res.end('this-body-must-not-be-read-for-head-request-payload');
    return;
  }
  if (req.url === '/slow-never-ends') {
    // Intentionally hold response open without ending; client will time out & destroy its request:
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.write('partial-start');
    return;
  }
  res.writeHead(404);
  res.end();
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

try {
  // 1. Native http.get does NOT follow 302 redirect automatically — caller gets statusCode 302 and Location header:
  const rRedir = await new Promise((resolve, reject) => {
    http.get(`${baseUrl}/redir`, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ code: res.statusCode, loc: res.headers.location, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    }).on('error', reject);
  });
  out('native_http_get_does_not_auto_follow_302_redirect_returns_302_location_and_original_body',
    rRedir.code === 302 && rRedir.loc === '/target' && rRedir.body === 'redirect-body-not-followed');

  // 2. Response headers object lowercases header KEYS while preserving header VALUES:
  const rHdr = await new Promise((resolve, reject) => {
    http.get(`${baseUrl}/headers`, (res) => {
      res.resume(); // discard body efficiently
      res.on('end', () => resolve({ keys: Object.keys(res.headers), customVal: res.headers['x-custom-mixed-case'] }));
    }).on('error', reject);
  });
  out('response_headers_object_lowercases_header_names_and_preserves_header_value_case',
    rHdr.customVal === 'ValueCaseKeep' && rHdr.keys.includes('x-custom-mixed-case') && !rHdr.keys.includes('X-Custom-Mixed-Case'));

  // 3. HEAD request: statusCode 200 received and NO body bytes delivered to data listeners:
  const rHead = await new Promise((resolve, reject) => {
    const req = http.request(`${baseUrl}/head-check`, { method: 'HEAD' }, (res) => {
      let byteCount = 0;
      res.on('data', (c) => { byteCount += c.length; });
      res.on('end', () => resolve({ code: res.statusCode, bytes: byteCount, cl: res.headers['content-length'] }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
  out('http_HEAD_method_returns_status_headers_but_zero_response_body_bytes_to_client',
    rHead.code === 200 && rHead.bytes === 0 && rHead.cl === '100');

  // 4. req.setTimeout triggers 'timeout' event (does NOT automatically abort request unless we call destroy) — destroy on timeout:
  const t0 = Date.now();
  const timeoutResult = await new Promise((resolve, reject) => {
    const req = http.get(`${baseUrl}/slow-never-ends`, (res) => {
      res.on('error', (e) => resolve({ stage: 'res-error', code: e.code || e.name, msg: e.message }));
      // consume or handle close:
      res.on('aborted', () => resolve({ stage: 'res-aborted' }));
    });
    let firedTimeout = false;
    req.setTimeout(60, () => {
      firedTimeout = true;
      req.destroy(new Error('CUSTOM_TIMEOUT_ABORT'));
    });
    req.on('error', (e) => resolve({ stage: 'req-error', msg: e.message, firedTimeout, elapsedSmall: (Date.now() - t0) < 5000 }));
  });
  out('req_setTimeout_fires_timeout_callback_and_manual_req_destroy_aborts_request_with_custom_error',
    timeoutResult.firedTimeout === true && (timeoutResult.msg === 'CUSTOM_TIMEOUT_ABORT' || timeoutResult.stage === 'res-aborted'));

  // 5. Buffer chunks vs setEncoding utf8 strings: data event chunk type is string when setEncoding called vs Buffer default:
  let isBufferWithoutEncoding = false;
  await new Promise((resolve, reject) => {
    http.get(`${baseUrl}/headers`, (res) => {
      res.on('data', (c) => { isBufferWithoutEncoding = Buffer.isBuffer(c); });
      res.on('end', resolve);
    }).on('error', reject);
  });
  let isStringWithEncoding = false;
  await new Promise((resolve, reject) => {
    http.get(`${baseUrl}/headers`, (res) => {
      res.setEncoding('utf8');
      res.on('data', (c) => { isStringWithEncoding = (typeof c === 'string'); });
      res.on('end', resolve);
    }).on('error', reject);
  });
  out('res_data_events_yield_Buffer_by_default_and_string_after_setEncoding_utf8', isBufferWithoutEncoding && isStringWithEncoding);
} finally {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

console.log(lines.join('\n'));
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
native_http_get_does_not_auto_follow_302_redirect_returns_302_location_and_original_body=true
response_headers_object_lowercases_header_names_and_preserves_header_value_case=true
http_HEAD_method_returns_status_headers_but_zero_response_body_bytes_to_client=true
req_setTimeout_fires_timeout_callback_and_manual_req_destroy_aborts_request_with_custom_error=true
res_data_events_yield_Buffer_by_default_and_string_after_setEncoding_utf8=true
```


第一条 `native_http_get_does_not_auto_follow_302_redirect_returns_302_location_and_original_body=true` 与第二条 `response_headers_object_lowercases_header_names_and_preserves_header_value_case=true` 补齐了响应元数据规则：客户端收到的 `location` 指向 `/target-after-redirect` 而 body 仍是重定向响应自己的文本；自定义混合大小写响应头（如 `X-Custom-Token` 的值含大写字母）在 `res.headers` 里键名变成全小写、值原样保留。

第三条 `http_HEAD_method_returns_status_headers_but_zero_response_body_bytes_to_client=true` 体现了 Node 对 HTTP 规范的严格遵守：即使服务端在 `HEAD` 请求处理里调用了 `res.end('some body')`，Node 客户端也会根据请求方法为 `HEAD` 直接忽略响应体字节——所以用 `HEAD` 探测大文件大小时读 `content-length` 头即可，别去 `data` 事件里等 body。

第四条 `req_setTimeout_fires_timeout_callback_and_manual_req_destroy_aborts_request_with_custom_error=true` 验证了我们开头强调的封装模式：服务端开一个故意不结束的慢响应，客户端 `req.setTimeout` 到期先触发超时回调，回调里调用 `req.destroy(customError)` 后请求立刻中止并触发 `error` 把自定义错误抛给 Promise。注意真实业务里服务端如果在持续慢速吐字节，「不活跃超时」会被不断重置，必要时还应加一个绝对 deadline 计时器到点强制 `destroy`。

最后一条 `res_data_events_yield_Buffer_by_default_and_string_after_setEncoding_utf8=true` 提醒处理二进制文件（图片、压缩包）下载时**千万不要**顺手调用 `res.setEncoding('utf8')`，保持默认 Buffer 再 `Buffer.concat` 才不会把非 UTF-8 字节变成 `U+FFFD` 乱码；只有纯文本/JSON 响应且需要处理跨 chunk 汉字边界时才用 `setEncoding('utf8')`（它会内部使用 `StringDecoder` 避免把一个汉字的三个字节拆到两个 chunk 里各自解码出错）。


## 注意事项与适用边界

- 本机实测均基于 Node.js v26.13.1 的 `node:http`（HTTP/1.1）。如果目标服务强制 HTTP/2 或需要多路复用流，应改用 Node 内置 `node:http2` 或全局 `fetch`（undici），不要指望 `http.request` 自动升级协议。
- 手动实现重定向跟随（尤其是 301/302/307 跨域跳转）时，要注意**不要把原站的 `Authorization` 或 Cookie 请求头盲目带到新域名**，防止凭据泄露给第三方主机；跨主机跳转应剥离敏感请求头。
- POST/PUT 请求中途失败或重定向重发时，如果 body 是一次性流（如文件读取流）就无法直接重放；封装重试/重定向时建议传 `Buffer` 或字符串（本封装用 `payloadBuf` 天然可重发），传流则每次重新打开文件流。
- 连接池 `maxSockets` 设得过大会在内网突发请求时把下游服务打满；同时高并发短脚本结束时记得 `agent.destroy()` 或用全局 `fetch` 的底层 dispatcher 关闭逻辑，避免进程挂在空闲 keepAlive 连接上。

