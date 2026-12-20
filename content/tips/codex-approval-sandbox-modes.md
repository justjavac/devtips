---
title: 'Codex：合理选择审批与沙箱模式'
slug: codex-approval-sandbox-modes
summary: '读代码与跑测试放开自动，执行危险命令保留人工确认，兼顾效率与安全。'
category: ai-tools
tools: ['codex']
toolVersion: 'Codex CLI 最新版'
verifiedAt: 2026-06-03
publishedAt: 2026-06-03
tags: ['codex', '沙箱', '安全']
draft: true
---

## 操作

日常本地开发推荐原则：

1. **默认只读探索**：让 Codex 先只读仓库结构、搜索关键词、读报错日志；
2. **可信命令白名单**：编译、lint、单元测试命令加入自动批准；
3. **网络访问与外发**：保持需要确认或仅在白名单内开启，避免敏感代码外传。

## 注意事项

- 尽量不要在含生产配置或 `.env` 密钥的工作目录开启无限制自动执行。
- 验证方式：Codex CLI 沙箱机制与官方文档核对。
