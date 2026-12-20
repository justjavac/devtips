---
title: 'Skills 和 MCP 到底有什么区别？什么时候用哪个'
slug: agent-skills-vs-mcp-difference
summary: 'Skill 教模型"怎么做事的方法与流程"，MCP 给模型"调用外部系统的工具接口"。'
category: agents
tools: []
toolVersion: '通用 Agent 生态'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['Agent', 'Skills', 'MCP']
draft: true
---

## 操作

一句话区分：

- **Skill**：一本写给模型的**操作手册**（Markdown 指令 + 参考文档 + 本地脚本），模型读到后按步骤执行；
- **MCP**：一套**标准 RPC 接口**，模型通过它调用外部程序/服务（查数据库、操作 GitHub、连浏览器）。

选择建议：

1. 纯靠读项目文件 + 跑几条本地命令就能完成的事 → 写 Skill（零服务成本）；
2. 需要连接外部 SaaS、数据库、浏览器等独立系统 → 做 MCP Server（标准协议、跨客户端通用）。

## 注意事项

- 两者不冲突：很多 Skill 里就写了"使用 xxx MCP 工具查询数据"。
