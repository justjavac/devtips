---
title: 'MCP Server 排查工具调用超时：日志写 stderr'
slug: mcp-timeouts-stderr-logging
summary: 'stdio Server 卡在响应上，80% 是因为往 stdout 写了调试日志或忘了回错误响应。'
category: agents
tools: []
toolVersion: 'MCP stdio'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['MCP', '调试', '排障']
draft: true
---

## 操作

stdio 传输调试三查：

1. `console.log` 是否污染了 stdout？全部改为 `console.error`；
2. 带 `id` 的每个请求是否都**必定**回一条响应（包括抛异常的分支也要回 JSON-RPC `error` 对象）？没回响应客户端只能干等到超时；
3. 启动脚本是否有其他程序把启动提示打印到了 stdout？

异常时也返回响应的标准格式：

```javascript
send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: String(err.message) } });
```

## 注意事项

- JSON-RPC 错误码 `-32601` 表示方法不存在（Method not found）。
- 已实测：本机 stdio 分帧回包逻辑中错误响应格式正常。
