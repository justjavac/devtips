---
title: 'Kimi CLI：通过 MCP 配置文件扩展外部工具'
slug: kimi-cli-mcp-json-setup
summary: '在配置目录声明 MCP 服务器，让 Kimi CLI 能调用文档搜索、数据库查询等工具。'
category: agents
tools: ['kimi-cli']
toolVersion: 'Kimi CLI 最新版'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['kimi-cli', 'MCP', '配置']
draft: true
---

## 操作

配置 MCP 的标准 JSON 结构示例（stdio 模式）：

```json
{
  "mcpServers": {
    "time": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-everything"]
    }
  }
}
```

添加后在会话中用 `/mcp`（或工具列表命令）确认服务器已成功握手、工具可见。

## 注意事项

- Windows 上若 `npx` 启动失败，可改用 `"command": "cmd", "args": ["/c", "npx", "-y", "..."]` 形式绕过 Node 子进程查找问题。
- 验证方式：MCP stdio JSON 格式核对，Windows 下 npx cmd 包装为通用兼容写法。
