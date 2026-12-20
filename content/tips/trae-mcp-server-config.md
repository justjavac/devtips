---
title: 'TRAE：添加 MCP Server 扩展 Agent 工具箱'
slug: trae-mcp-server-config
summary: '在 TRAE 的 MCP 面板导入 JSON 配置添加第三方 MCP，让 AI 调用外部工具。'
category: agents
tools: ['trae']
toolVersion: 'TRAE 国内版'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['trae', 'MCP', 'AI编程']
draft: true
---

## 操作

在 TRAE 侧边栏打开 MCP 配置面板，手动添加 JSON（参考格式）：

```json
{
  "mcpServers": {
    "context7": {
      "command": "npx",
      "args": ["-y", "@upstash/context7-mcp"]
    }
  }
}
```

保存后确认服务器状态为运行中，再回到对话里让它调用对应工具。

## 注意事项

- 首次通过 npx 启动需要联网下载包，国内网络慢时可先配置 npm 国内镜像源。
- 本机已安装 TRAE 客户端，具体面板按钮位置以当前版本为准。
