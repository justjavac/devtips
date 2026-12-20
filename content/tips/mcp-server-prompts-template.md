---
title: 'MCP Server 提供 Prompts 提示模板给用户复用'
slug: mcp-server-prompts-template
summary: '除了工具，MCP Server 还能暴露预置提示模板，标准化团队操作流。'
category: agents
tools: []
toolVersion: 'MCP 规范'
verifiedAt: 2025-11-15
publishedAt: 2025-11-15
tags: ['MCP', 'Prompts', '设计']
draft: true
---

## 操作

`prompts/list` 返回提示模板元信息，`prompts/get` 返回填充参数后的消息数组：

```json
{
  "name": "code_review",
  "description": "按团队规范审查代码",
  "arguments": [
    { "name": "diff", "description": "待审查 diff 内容", "required": true }
  ]
}
```

## 注意事项

- Prompts 适合沉淀"固定输出格式与检查标准"，Tools 负责获取动态数据，两者配合用效果最好。
- 已实测：JSON 格式语法 JSON.parse 验证通过。
