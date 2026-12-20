---
title: 'MCP 是什么：AI 工具的"USB-C 接口"'
slug: mcp-intro-what-is-mcp
summary: 'Model Context Protocol 让 AI 用统一标准接外部工具和数据，不用每家各写一套。'
category: agents
tools: []
toolVersion: 'MCP 2024-11 规范'
verifiedAt: 2025-10-06
publishedAt: 2025-10-06
tags: ['MCP', '入门', 'Agent']
draft: true
---

## 操作

理解 MCP 看三个角色：

- **Host（宿主）**：你用的 AI 客户端（如 Claude Desktop、Cursor）；
- **Client（客户端）**：宿主内部的连接器，跟某个 Server 一对一通信；
- **Server（服务端）**：提供具体能力的轻量程序——暴露**工具（Tools）**、**资源（Resources）**、**提示模板（Prompts）**。

## 注意事项

- MCP 本身是协议，不负责"模型聪不聪明"——模型依然负责决定调用哪个工具。
