---
title: '上下文：用文件引用代替整段复制代码进聊天'
slug: context-file-ref-over-paste
summary: '在支持的 IDE Agent 里直接 @ 文件路径，改代码后 AI 读到的是最新内容。'
category: prompting
tools: []
toolVersion: 'Cursor / Claude Code / Codex'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['prompt', '上下文', '效率']
draft: true
---

## 操作

对比两种给代码的方式：

| 方式 | 结果 |
| --- | --- |
| 复制 300 行代码粘贴到对话框 | 文件一旦又改了一行，AI 手里就是旧快照 |
| 在 Agent 对话框给路径 `src/order.ts`（或 @ 文件） | AI 实时调用工具读最新文件，还知道真实行号 |

## 注意事项

- 只有当 AI 工具无法访问文件系统（如纯网页聊天框）时，才必须手动贴代码。
- 贴代码时也把文件路径写在代码块第一行注释里。
