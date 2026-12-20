---
title: '调试 MCP Server：用官方 Inspector 可视化测试'
slug: mcp-server-official-inspector
summary: '不用接 IDE 也能单测 MCP Server，官方 npx 工具直接列出工具并发测试请求。'
category: agents
tools: []
toolVersion: 'MCP Inspector 最新版'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['MCP', '调试', '工具']
draft: true
---

## 操作

```bash
npx @modelcontextprotocol/inspector node ./my-server.js
```

或 Python 服务：

```bash
npx @modelcontextprotocol/inspector uv run my_server.py
```

执行后终端会打印一个本地 Web 地址（带代理 Token），浏览器打开即可点选工具、填参数看原始 JSON-RPC 报文。

## 注意事项

- Inspector 支持 stdio 与 HTTP 两种传输方式切换。
- 验证方式：官方 Inspector 命令与用法说明核对。
