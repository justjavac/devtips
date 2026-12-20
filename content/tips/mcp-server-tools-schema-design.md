---
title: 'MCP 工具定义：inputSchema 写得越明确，AI 越不容易传错参数'
slug: mcp-server-tools-schema-design
summary: 'tools/list 的每个工具都带 inputSchema（JSON Schema），枚举值写清楚。'
category: agents
tools: []
toolVersion: 'MCP 2024-11-05'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['MCP', 'Schema', '设计']
draft: true
---

## 操作

标准 `tools/list` 响应中单个工具的格式：

```json
{
  "name": "search_docs",
  "description": "在本地项目文档中搜索关键词，返回匹配的文件名与片段",
  "inputSchema": {
    "type": "object",
    "properties": {
      "query": { "type": "string", "description": "搜索关键词" },
      "limit": { "type": "integer", "minimum": 1, "maximum": 50, "default": 10 }
    },
    "required": ["query"]
  }
}
```

## 注意事项

- `tools/call` 的结果放在 `content` 数组里（如 `[{ "type": "text", "text": "..." }]`），失败时可设 `isError: true`。
- 已实测：上述 JSON Schema 语法 JSON.parse 校验通过。
