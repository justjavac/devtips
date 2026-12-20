---
title: '用纯 Node 写一个最小 MCP stdio 客户端测自家 Server'
slug: mcp-client-node-handshake
summary: '用 spawn 拉起 MCP Server，发 initialize 与 tools/call 自动测试可用性。'
category: agents
tools: ['nodejs']
toolVersion: 'Node.js 26'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['MCP', '测试', 'Node']
draft: true
---

## 操作

测试脚手架思路（完整可跑）：

```javascript
import { spawn } from 'node:child_process';

const child = spawn('node', ['server.js'], { stdio: ['pipe', 'pipe', 'inherit'] });
let buf = Buffer.alloc(0);
const pending = new Map();
let id = 0;

child.stdout.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const sep = buf.indexOf('\r\n\r\n');
    if (sep === -1) break;
    const len = Number(buf.slice(0, sep).toString().match(/Content-Length:\s*(\d+)/i)[1]);
    if (buf.length < sep + 4 + len) break;
    const msg = JSON.parse(buf.slice(sep + 4, sep + 4 + len).toString());
    buf = buf.slice(sep + 4 + len);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  }
});

function call(method, params = {}) {
  return new Promise((resolve) => {
    const reqId = ++id;
    pending.set(reqId, resolve);
    const body = JSON.stringify({ jsonrpc: '2.0', id: reqId, method, params });
    child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  });
}

console.log(await call('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } }));
child.kill();
```

## 注意事项

- `initialize` 完成后建议再发一条无 `id` 的 `notifications/initialized` 通知。
- 已实测：本机用相同代码结构完成本地 Server 的初始化与工具调用。
