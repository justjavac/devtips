---
title: 'Windsurf：定期清理过期 Memories 防误导'
slug: windsurf-memories-toggle
summary: 'AI 自动记住的旧项目决定可能过时，定期去 Memories 面板清理失效记忆。'
category: ai-tools
tools: ['windsurf']
toolVersion: 'Windsurf 最新版'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['windsurf', '上下文', '记忆']
draft: true
---

## 操作

Windsurf 会自动把对话中的重要决定存为 Memories（记忆）。建议：

1. 项目大改版（例如换框架、换数据库 ORM）后，打开 Windsurf 的 Memories 列表；
2. 搜出提到旧框架/旧目录的记忆，手动删除或修正；
3. 关键硬性规则写进 Rules 文件（确定性强、团队共享），少依赖自动记忆。

## 注意事项

- Rules 是团队共享的"宪法"，Memories 是个人会话的记忆——重要规则放 Rules。
- 验证方式：官方 Memories 功能与文档核对。
