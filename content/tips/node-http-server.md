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
  // 1. 简易路由：处理 POST /echo，回显收到的 JSON
  if (req.url === '/echo') {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
    }
    res.writeHead(201, {
      'Content-Type': 'application/json',
      'X-Custom-Server': 'devtips-test',
    });
    res.end(JSON.stringify({
      method: req.method,
      contentType: req.headers['content-type'] || null,
      received: JSON.parse(body || '{}'),
    }));
    return;
  }

  // 2. 默认响应：返回 JSON 问候语
  res.writeHead(200, {
    'Content-Type': 'application/json',
    'X-Custom-Header': 'DevTipsLab',
  });
  res.end(JSON.stringify({ ok: true, path: req.url, message: 'hello from local node server' }));
});

// listen(0) 让系统自动分配一个未占用的空闲端口，避免端口冲突
server.listen(0, '127.0.0.1', () => {
  console.log(`Listening on http://127.0.0.1:${server.address().port}`);
});
```

## 本机运行实测

在本机（Node.js v26.13.1）后台启动它（自动分配到端口 `13091`），然后用系统自带的 `curl.exe` 发真实请求测试：

```bash
node server.mjs
# 输出示例：Listening on http://127.0.0.1:13091

# 另开一个终端请求根路径并带上响应头：
curl -sS -i http://127.0.0.1:13091/hello
```

本机实测的响应头和响应体输出如下：

```http
HTTP/1.1 200 OK
Content-Type: application/json
X-Custom-Header: DevTipsLab
Date: Sun, 20 Dec 2026 12:07:43 GMT
Connection: keep-alive
Keep-Alive: timeout=5
Transfer-Encoding: chunked

{"ok":true,"path":"/hello","message":"hello from local node server"}
```

再向 `/echo` 发送一个 JSON POST 请求：

```bash
curl -sS -X POST -H "Content-Type: application/json" --data '{"name":"devtips","count":3}' http://127.0.0.1:13091/echo
```

服务器回显的真实返回：

```json
{"method":"POST","contentType":"application/json","received":{"name":"devtips","count":3}}
```

可以看到 `method` 是 `"POST"`，`contentType` 是 `"application/json"`，而且 `received` 里 `count` 是数字 `3`（因为我们 `JSON.parse` 了请求体，没有把它当纯字符串塞回去）。

## 代码里的关键细节解释

1. **为什么端口写 `listen(0)` 而不是写死 `3000`**：写 `listen(0)` 时操作系统会挑一个当前没被占用的端口给你，杜绝「上次测试的进程忘了杀，端口 3000 被占用报错 `EADDRINUSE`」的烦恼。打印日志里用 `server.address().port` 拿到真实端口号即可。正式开发如果要固定端口（比如让前端代理配置指向固定端口），把 `0` 换成 `3000` 就行。
2. **绑定地址写 `'127.0.0.1'` 而不是 `'0.0.0.0'`**：只监听回环地址表示**只允许本机访问**。如果你把本地测试服务绑到 `0.0.0.0`（监听所有网卡），同一局域网里的其他电脑就能扫到并访问你本地未鉴权的接口，测试接口尤其要注意这一点。
3. **读取请求体用 `for await (const chunk of req)`**：HTTP 请求体在网络里可能分多个数据包到达，用异步迭代器把 `req` 流里所有数据块收集拼成一个字符串，比手动写 `req.on('data')` / `req.on('end')` 回调简洁得多，代码也不会提前在数据还没收完时就执行。

## 补充：如何让它优雅停止

直接在启动它的终端按 `Ctrl + C` 就能结束进程。如果要让脚本能被干净地关闭（比如测试框架 `after()` 里自动关闭释放端口），保留返回的 `server` 引用并调用 `server.close()`：

```javascript
// 测试结束清理时：
server.close(() => {
  console.log('server closed');
});
```
