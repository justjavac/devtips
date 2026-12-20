---
title: 'Node.js 内置 http 模块：30 行起一个零依赖本地测试服务'
slug: node-http-server
summary: '用 Node 内置 node:http 写零依赖本地 HTTP 服务，支持返回 JSON、解析 POST 和路由。'
category: dev-basics
tools: ['nodejs']
toolVersion: 'Node.js v26.13.1'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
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
