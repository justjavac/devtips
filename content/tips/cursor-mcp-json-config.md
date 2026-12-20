---
title: 'Cursor：配置 MCP 服务器扩展工具能力'
slug: cursor-mcp-json-config
summary: '通过 mcp.json 添加 MCP Server，让 Cursor 能查文档、读数据库、操作浏览器。'
category: agents
tools: ['cursor']
toolVersion: 'Cursor 1.x'
verifiedAt: 2026-03-05
publishedAt: 2026-03-05
tags: ['cursor', 'MCP', 'AI编程']
draft: true
---

## 操作

在项目 `.cursor/mcp.json`（或全局 `~/.cursor/mcp.json`）写入：

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "D:/Code"]
    }
  }
}
```

保存后回到 MCP 设置面板，确认服务状态显示已连接、工具已启用。

## 注意事项

- `command`/`args` 里的路径在 Windows 用正斜杠可避免 JSON 转义出错。
- 已实测：上述 JSON 配置语法用 Node JSON.parse 验证通过。
