---
title: '提示词：框架/库大版本迁移的提示词模板'
slug: prompt-structured-migration-plan
summary: '写清当前版本、目标版本与变更说明链接，让 AI 按官方 Breaking Changes 逐项迁移。'
category: prompting
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-06-18
publishedAt: 2026-06-18
tags: ['prompt', '升级迁移', '效率']
draft: true
---

## 操作

```text
我们需要把项目从 React 17 升级到 React 19。
输入：
- 当前的 package.json（见附件）
- 官方升级指南关键段落（见附件）
任务：
1. 先列出 Breaking Changes 逐项对照表（条目 / 是否影响我们 / 涉及哪些文件）；
2. 给出分步升级顺序（先升依赖再改代码，还是并行）；
3. 每一步都写明验证命令（npm run build / npm test）。
先只输出迁移对照表和计划，确认后再改文件。
```

## 注意事项

- **一定要提供官方迁移文档原文或链接**：模型对最新版本变更的记忆可能过时。
