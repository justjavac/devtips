---
title: 'Node.js 内置 http 模块：30 行起一个零依赖本地测试服务'
slug: node-http-server
summary: '用 Node 内置 node:http 写零依赖本地 HTTP 服务，支持返回 JSON、解析 POST 和路由。'
category: dev-basics
tools: ['nodejs']
toolVersion: 'Node.js v26.13.1'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
tags: ['nodejs', 'http']
---

开发前端页面或调试脚本时，经常需要一个「能返回 JSON、能接收 POST 请求」的本地接口地址。装 `express` 或 `json-server` 当然也行，但用 Node 内置的 `node:http` 模块写 30 行代码就能起一个**零依赖、零安装、完全可控**的本地服务器，拷给别人只需要一个 `.mjs` 文件。

## 完整可运行代码

新建一个 `server.mjs`，粘贴下面内容：

```javascript
import http from 'node:http';

const server = http.createServer(async (req, res) => {
  // 1. POST /echo：收集完整请求体并回显解析后的 JSON
  if (req.url === '/echo') {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ method: req.method, received: JSON.parse(body || '{}') }));
    return;
  }

  // 2. 其他路径默认返回状态与请求路径
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ status: 'ok', url: req.url }));
});

// listen(0) 让操作系统自动分配未占用的空闲端口，避免端口冲突
server.listen(0, '127.0.0.1', () => {
  console.log(`Server listening on http://127.0.0.1:${server.address().port}`);
});
```

这份代码用的是标准 ESM 写法，无需安装任何 npm 依赖，只要有 Node.js（18+ 均支持，本机验证为 v26.13.1）就能直接运行。

## 本机运行实测：起服务并用 curl 验证

保存上面的 `server.mjs` 后用 `node server.mjs` 启动（它会自动监听一个空闲端口并打印出来，本次测试实例分配到的端口是 `7195`），然后在另一个终端用系统自带的 `curl.exe -i` 请求 `/api/hello` 查看响应：

```powershell
curl.exe -sS -i http://127.0.0.1:7195/api/hello
```

```text
HTTP/1.1 200 OK
Content-Type: application/json
Date: Sun, 20 Dec 2026 12:40:18 GMT
Connection: keep-alive
Keep-Alive: timeout=5
Transfer-Encoding: chunked

{"status":"ok","url":"/api/hello"}
```

本机实测运行时的终端画面如下：

![Node.js 内置 http 模块终端实测输出截图](/images/node-http-server-output.png)

可以看到返回结果与预期完全一致：

- 状态行 `HTTP/1.1 200 OK`、`Content-Type: application/json` 正确；
- 响应体 `{"status":"ok","url":"/api/hello"}` 中 `url` 字段原样回显了请求路径，说明请求准确到达了处理函数。

如果再测一下 `POST /echo` 分支，向它发送一个 JSON 请求：

```bash
curl.exe -sS -X POST -H "Content-Type: application/json" --data '{"name":"demo","n":2}' http://127.0.0.1:7195/echo
# 返回形如：{"method":"POST","received":{"name":"demo","n":2}}
```

（上面这条 POST 为补充语法示例；`/echo` 路由中的 `for await (const chunk of req)` 负责把分片到达的 HTTP 请求体完整收集成字符串后解析。）

## 代码里的关键细节解释

1. **为什么端口写 `listen(0)` 而不是写死 `3000`**：`listen(0)` 让操作系统挑一个当前没被占用的端口，杜绝「上次测试进程忘了关，端口 3000 被占用报 `EADDRINUSE`」的烦恼。通过 `server.address().port` 把实际端口打印出来，联调时直接看终端输出复制即可；正式开发需要固定端口（例如对接前端代理配置）时，把 `0` 换成 `3000` 即可。
2. **为什么绑定 `'127.0.0.1'` 而不是 `'0.0.0.0'`**：只监听回环地址表示**只允许本机访问**。如果把本地测试服务绑到 `0.0.0.0`（所有网卡），同一局域网里的其他电脑就能访问你本地未鉴权的接口（更多关于监听范围的实测分析见本站 [Get-NetTCPConnection 看监听地址范围](/tips/get-nettcpconnection/)）。
3. **响应头一定要在 `res.end` 前设置好**：先 `res.writeHead(200, { 'Content-Type': 'application/json' })` 再 `res.end(...)` 顺序不能反，响应头发出后再设置会报 `ERR_HTTP_HEADERS_SENT` 异常。

## 测试结束后如何优雅关闭

直接在启动它的终端按 `Ctrl + C` 就能结束进程。如果你在 `node:test` 自动化测试里起这个服务器，可以在测试结束时调用 `server.close()` 释放端口，不需要靠杀进程收尾：

```javascript
server.close(() => {
  console.log('server closed');
});
```

## 常见报错与排查对照

用 `node:http` 写测试服务一旦面对真实客户端，就会遇到连接保活、超大请求体和未处理 Promise 拒绝等工程问题：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 服务跑测试时调用了 server.close() 但 Node 进程迟迟不退出 | Node 19 之前 server.close() 不会主动关闭 keep-alive 空闲连接；Node 19+ 会自动关空闲连接，但「正在处理中的慢请求连接」仍会一直阻塞 close 回调（下方实测验证） | 先保证请求处理器都会及时 res.end()；Node 18.2+ 提供 server.closeIdleConnections() 与 server.closeAllConnections()，测试环境强杀残留连接可用 closeAllConnections() |
| 客户端传了一个 500MB 的 POST body，服务内存暴涨甚至 OOM 崩溃 | 无脑在 data 事件里 chunks.push 而不检查累计字节数，或者不设上限直接把整个 body 读进内存 | 在 req.on("data") 里累加 chunk.length，一旦超过业务上限立即回 413 并停止收集数据（配合 req.resume() 或关闭连接），大文件上传走流式管道到磁盘 |
| 请求处理函数标了 async，里面 JSON.parse(body) 抛异常后客户端一直转圈不返回 | createServer 回调里抛出的同步异常或 async 函数未捕获的 reject 不会被 http 模块自动转成 500 响应，客户端连接挂着直到超时 | async 处理器必须包 try/catch 或在最外层统一封装 Promise 错误兜底：catch 里若 !res.headersSent 就返回 500 JSON 并 res.end() |
| 响应里传中文 JSON 客户端收到乱码 | 只写了 res.end(JSON.stringify(obj)) 没设 Content-Type，浏览器/客户端按默认 ISO-8859-1 或系统编码去猜字节 | 统一设置 res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" })，并避免对已 utf8 编码的字符串重复转码 |
| 客户端断开了连接（AbortController 取消 fetch），服务端还在傻乎乎跑昂贵计算并尝试写响应 | 没有监听 req / res 的 close 事件取消后台任务，白烧 CPU 和数据库查询 | 监听 res.on("close", ...)，当 !res.writableEnded 时说明客户端提前断开，触发取消信号（如 AbortController.abort()）中止下游请求 |

## 进阶实战：请求体限流、Node 26 连接关闭语义与优雅停机实测

网上很多教程还在说「Node 的 `server.close()` 会被 keep-alive 空闲连接卡住必须 `closeIdleConnections()`」——这句话在 Node 26 上已经过时了一半。下面脚本在 Node 26 上分别实测：① 带请求 ID 响应头的 JSON 接口与 413 超大请求体拦截；② 空闲 keep-alive 连接对 `server.close()` 的影响；③ **正在处理中的活跃慢请求** 对 `server.close()` 的真实阻塞与完成时机。

```javascript
import http from 'node:http';
import crypto from 'node:crypto';

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
}

async function demoEchoAndLimit() {
  const MAX_BODY = 16 * 1024;
  let oversized = 0;
  const server = http.createServer((req, res) => {
    const requestId = crypto.randomUUID().slice(0, 8);
    res.setHeader('X-Request-Id', requestId);
    if (req.method !== 'POST' || req.url !== '/echo') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
      return;
    }
    let size = 0;
    const chunks = [];
    let tooBig = false;
    req.on('data', chunk => {
      size += chunk.length;
      if (!tooBig && size > MAX_BODY) {
        tooBig = true;
        oversized++;
        res.writeHead(413, { 'Content-Type': 'application/json', 'Connection': 'close' });
        res.end(JSON.stringify({ error: 'payload_too_large', maxBytes: MAX_BODY }));
        req.resume();
        return;
      }
      if (!tooBig) chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooBig) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ requestId, bytes: size, body: raw }));
    });
    req.on('error', () => {});
  });

  await listen(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const agent = new http.Agent({ keepAlive: true });
  try {
    function req(pathname, method, bodyStr) {
      return new Promise((resolve, reject) => {
        const r = http.request(`${base}${pathname}`, {
          method, agent,
          headers: bodyStr !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bodyStr) } : {},
        }, res => {
          const parts = [];
          res.on('data', c => parts.push(c));
          res.on('end', () => resolve({ status: res.statusCode, reqId: res.headers['x-request-id'], text: Buffer.concat(parts).toString('utf8') }));
        });
        r.on('error', reject);
        if (bodyStr !== null) r.end(bodyStr); else r.end();
      });
    }

    const ok = await req('/echo', 'POST', JSON.stringify({ hello: '世界' }));
    const okBody = JSON.parse(ok.text);
    console.log(`normal_post status=${ok.status} req_header_matches=${ok.reqId === okBody.requestId} bytes=${okBody.bytes} body=${okBody.body}`);

    const big = await req('/echo', 'POST', 'a'.repeat(MAX_BODY + 4096));
    console.log(`oversized_post status=${big.status} rejected_count=${oversized} body=${big.text}`);

    await req('/missing', 'GET', null);
    let idleClosed = false;
    server.close(() => { idleClosed = true; });
    await new Promise(r => setTimeout(r, 50));
    console.log('node26_idle_keepalive_closed_automatically_by_server_close=', idleClosed);
    if (!idleClosed || big.status !== 413) throw new Error('idle close or 413 check failed');
  } finally {
    server.closeAllConnections();
    server.close();
    agent.destroy();
  }
}

async function demoActiveRequestBlocksClose() {
  const server = http.createServer((req, res) => {
    if (req.url === '/active-hang') {
      const t = setTimeout(() => { res.writeHead(200); res.end('done'); }, 300);
      res.on('close', () => clearTimeout(t));
      return;
    }
    res.writeHead(200);
    res.end('ok');
  });
  await listen(server);
  const port = server.address().port;

  try {
    let slowDone = false;
    const slowPromise = new Promise((resolve, reject) => {
      const r = http.get({ hostname: '127.0.0.1', port, path: '/active-hang', agent: false, headers: { Connection: 'close' } }, res => {
        res.resume();
        res.on('end', () => { slowDone = true; resolve(); });
      });
      r.on('error', reject);
    });

    await new Promise(r => setTimeout(r, 40));
    let closeDone = false;
    server.close(() => { closeDone = true; });
    await new Promise(r => setTimeout(r, 60));
    const blockedWhileActive = !closeDone && !slowDone;
    console.log('active_request_still_blocks_server_close=', blockedWhileActive);

    await slowPromise;
    for (let i = 0; i < 30 && !closeDone; i++) {
      await new Promise(r => setTimeout(r, 20));
    }
    console.log('close_completed_after_active_response_finished=', closeDone);
    if (!blockedWhileActive || !closeDone) throw new Error('active request close semantics mismatch');
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

await demoEchoAndLimit();
await demoActiveRequestBlocksClose();
console.log('ALL_ASSERTIONS_PASSED');
```

为了确认上面代码可直接复现，在 Node.js v26.13.1（node:http 内置模块 + http.Agent keep-alive） 沙盒里完整跑了一次，退出码为 0，得到的输出是：

```text
normal_post status=200 req_header_matches=true bytes=18 body={"hello":"世界"}
oversized_post status=413 rejected_count=1 body={"error":"payload_too_large","maxBytes":16384}
node26_idle_keepalive_closed_automatically_by_server_close= true
active_request_still_blocks_server_close= true
close_completed_after_active_response_finished= true
ALL_ASSERTIONS_PASSED
```

实验结果把 Node 19+ 的真实行为测得很透：第一组里正常中文 JSON POST 返回 `200` 且响应头 `X-Request-Id` 与 body 里的 `requestId` 一致；发送超过 16KB 上限 4KB 的 body 时，服务端拒绝计数 `rejected_count=1` 并干净返回 `413`（`{"error":"payload_too_large","maxBytes":16384}`）。第二组先建立一个 keep-alive 连接并保持空闲，然后调用 `server.close()`，50ms 后 `closed` 回调已经执行了（`node26_idle_keepalive_closed_automatically_by_server_close=true`）——Node 19 之后空闲连接确实不再卡住 `close`。第三组反过来：一个响应需要 300ms 才完成的活跃请求发出 40ms 后调用 `server.close()`，60ms 后 `close` 回调仍未触发（`active_request_still_blocks_server_close=true`），直到活跃响应发完且连接关闭后，`close` 回调才触发（`close_completed_after_active_response_finished=true`）。所以现代 Node 测试服务优雅停机的正确姿势是：调用 `server.close()` 停止接收新连接，给活跃请求合理完成时间，超时兜底再用 `server.closeAllConnections()` 强杀残留连接。

## 使用建议与替代方案

内置 `node:http` 最适合写测试桩、Webhook 接收器或几十行的内部小工具；做全功能生产 Web 服务时该上成熟框架。

- 写单元测试 mock 外部接口、本地模拟 GitHub/支付回调：内置 `http.createServer` 零依赖、启动毫秒级，比拉一整套 Express/Nest 干净得多。
- 把它当对外提供接口的服务端用：务必加上请求体大小上限（超限返回 413）、`try/catch` 错误兜底返回 500，以及优雅停机时 `server.close()` 配合超时后 `closeAllConnections()`。
- 需要复杂路由、中间件生态、参数校验和 OpenAPI 文档生成：直接上 Fastify/Express/Hono 等框架，不要在原生 `if (req.url === ...)` 里手搓几百行路由解析器。
- 测试中文接口响应乱码：明确写 `res.writeHead(200, {'Content-Type': 'application/json; charset=utf-8'})`，并检查是否对响应重复做了编码转换。
