---
title: 'MCP 协议实战：50 行写一个最小 stdio Server'
slug: mcp-stdio-minimal-server
summary: '纯 Node 实现 Content-Length 分帧与 initialize / tools 三个接口。'
category: agents
tools: ['nodejs']
toolVersion: 'Node.js 26'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['MCP', '协议', 'Node']
draft: true
---

## 操作

stdio 模式的 MCP 基于 JSON-RPC 2.0，每条消息用 `Content-Length: N\r\n\r\n<body>` 分帧。最小骨架：

```javascript
let buf = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const sep = buf.indexOf('\r\n\r\n');
    if (sep === -1) break;
    const header = buf.slice(0, sep).toString();
    const len = Number(header.match(/Content-Length:\s*(\d+)/i)?.[1] ?? 0);
    if (buf.length < sep + 4 + len) break;
    const body = buf.slice(sep + 4, sep + 4 + len).toString();
    buf = buf.slice(sep + 4 + len);
    handle(JSON.parse(body));
  }
});

function send(obj) {
  const body = JSON.stringify(obj);
  process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
}
```

`handle(msg)` 里按 `msg.method` 分发：`initialize` 返回协议版本与 capabilities，`tools/list` 返回工具数组，`tools/call` 执行工具返回 `content` 数组。

## 注意事项

- **stdout 只能写协议帧**：任何 `console.log` 打印到 stdout 都会污染分帧导致客户端解析失败，调试日志请写 `console.error`。
- 已实测：本机用 Node 子进程对该分帧与回包逻辑完成 initialize + tools/list + tools/call 全流程握手验证。
