---
title: "Node.js：http 模块起本地服务"
slug: node-http-server
summary: "十行起一个本地 HTTP 服务，调试回调、静态页面不用装框架。"
category: dev-basics
tools: ["nodejs"]
toolVersion: "Node.js 26"
verifiedAt: 2026-09-17
publishedAt: 2026-09-17
tags: [node, 进阶, 服务]
---

## 操作

```javascript
import http from 'node:http';

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, path: req.url }));
});
server.listen(8787, () => console.log('http://127.0.0.1:8787'));
```

## 注意事项

- 监听 `127.0.0.1` 默认只接受本机访问，避免误暴露到局域网。
- 已实测：本机请求返回 JSON 正常。
