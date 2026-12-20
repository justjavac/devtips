---
title: "Node.js：内置 fetch，不再装 node-fetch"
slug: node-fetch
summary: "Node 18+ 原生支持全局 fetch，GET/POST 一行搞定。"
category: network-security
tools: []
toolVersion: "Node.js 26"
verifiedAt: 2026-09-17
publishedAt: 2026-09-17
tags: [node, 网络, 入门]
draft: true
---

## 操作

```javascript
const res = await fetch('https://api.github.com/zen', {
  headers: { 'User-Agent': 'node' }
});
console.log(res.status);
```

## 注意事项

- 非 2xx 不会抛异常，要检查 `res.ok`；超时用 `AbortSignal.timeout(5000)`。
- 已实测：本机 fetch 正常返回状态码。
