---
title: 'Windsurf：让 Cascade 自动读取 Linter 报错自修复'
slug: windsurf-linter-feedback-loop
summary: '开启与编辑器的 Lint 集成，AI 写完代码直接看到红线报错并自动修正。'
category: ai-tools
tools: ['windsurf']
toolVersion: 'Windsurf 最新版'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['windsurf', 'lint', '工作流']
draft: true
---

## 操作

1. 确保项目已在 Windsurf 打开且语言扩展正常（TS/ESLint/Pyright）；
2. 在 Cascade 提示词末尾加上：完成修改后检查打开文件是否有 Lint 报错，如有请自行修复直到无错误；
3. 必要时要求它同时跑 `npm run lint` 命令做二次确认。

## 注意事项

- 自动修复时不要允许它通过加 `// eslint-disable` 或 `// @ts-ignore` 强行压掉报错——提示词里明确禁止。
- 验证方式：官方集成机制核对。
