---
title: 'Node 脚本启动前自动找可用端口'
slug: node-check-env-port-available
summary: '先检测默认端口是否被占，占用则自动递增，避免 EADDRINUSE 报错。'
category: network-security
tools: []
toolVersion: 'Node.js 26'
verifiedAt: 2026-03-31
publishedAt: 2026-03-31
tags: ['node', '端口', '网络']
draft: true
---

## 操作

在开发服务器启动脚本里用 `net` 检测：

```javascript
import net from 'node:net';

export function findFreePort(startPort = 5173, maxTries = 20) {
  return new Promise((resolve, reject) => {
    const tryPort = (port, left) => {
      const srv = net.createServer();
      srv.once('error', () => (left > 0 ? tryPort(port + 1, left - 1) : reject(new Error('无可用端口'))));
      srv.once('listening', () => srv.close(() => resolve(port)));
      srv.listen(port, '127.0.0.1');
    };
    tryPort(startPort, maxTries);
  });
}
```

## 注意事项

- 检测通过后到真正 listen 之间存在极小竞态窗口，但本地开发完全够用。
- 已实测：本机对占用端口能自动跳到下一个可用端口。
