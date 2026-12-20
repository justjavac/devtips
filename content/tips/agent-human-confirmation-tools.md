---
title: 'Agent 安全设计：给工具分"只读 / 可逆写 / 不可逆"三档'
slug: agent-human-confirmation-tools
summary: '不可逆操作强制人工确认，只读操作全自动，Agent 才既好用又安全。'
category: agents
tools: []
toolVersion: '通用 Agent 平台'
verifiedAt: 2025-12-06
publishedAt: 2025-12-06
tags: ['Agent', '安全', '设计']
draft: true
---

## 操作

自定义 MCP 或 Agent 工具时按三档分类：

- **只读**（查文件、搜代码、读数据库 SELECT）：默认放行；
- **可逆写**（新建文件、写草稿、开分支）：允许执行但展示 diff；
- **不可逆**（删除文件/表、发邮件、付款、推生产）：必须在 UI 弹确认框，用户点同意才执行。

## 注意事项

- 不要只靠模型自己判断"这个操作危不危险"，把确认逻辑写死在执行层代码里。
