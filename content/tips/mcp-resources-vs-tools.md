---
title: 'MCP 核心概念：Resources、Tools、Prompts 怎么分工'
slug: mcp-resources-vs-tools
summary: 'Resources 是模型可读的数据，Tools 是可执行动作，Prompts 是预置提示模板。'
category: agents
tools: []
toolVersion: 'MCP 2025-06 规范'
verifiedAt: 2025-11-03
publishedAt: 2025-11-03
tags: ['MCP', '入门', '协议']
draft: true
---

## 操作

按"谁来决定使用"理解三者：

| 原语 | 类比 | 谁触发 |
| --- | --- | --- |
| Resources | 文件/文档（只读资料） | 应用/用户选择挂载进上下文 |
| Tools | 函数调用（能执行动作） | 模型自主决定调用 |
| Prompts | 预设指令模板 | 用户主动选择触发 |

## 注意事项

- 只读查询数据优先做成 Resource 或无副作用 Tool；有写操作必须做成 Tool 并考虑确认机制。
- 验证方式：MCP 协议规范定义核对。
