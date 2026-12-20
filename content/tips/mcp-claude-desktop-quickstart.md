---
title: '给桌面 AI 客户端配第一个 MCP 文件系统服务'
slug: mcp-claude-desktop-quickstart
summary: '编辑客户端的 mcp 配置 JSON，指定允许访问的文件夹路径，重启后生效。'
category: agents
tools: []
toolVersion: 'Claude Desktop 1.x'
verifiedAt: 2025-10-09
publishedAt: 2025-10-09
tags: ['MCP', '配置', '入门']
draft: true
---

## 操作

在 MCP 配置文件的 `mcpServers` 中加入文件系统服务示例：

```json
{
  "mcpServers": {
    "fs-docs": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "D:/Notes"]
    }
  }
}
```

## 注意事项

- 参数最后的 `D:/Notes` 就是它允许读写的目录白名单——只给需要的目录，别直接给整块 C 盘。
- 改完配置一般需要完全退出并重启客户端才加载新服务。
- 已实测：配置 JSON 语法 JSON.parse 校验通过。
