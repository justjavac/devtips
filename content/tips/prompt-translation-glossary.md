---
title: '提示词：技术翻译给一份"术语表"保持一致'
slug: prompt-translation-glossary
summary: '文档翻译时附术语对照表，避免同一个英文词前后翻出四种中文叫法。'
category: prompting
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-06-21
publishedAt: 2026-06-21
tags: ['prompt', '翻译', '文档']
draft: true
---

## 操作

> 请将下面的英文文档翻译成中文，遵循以下术语对照（保留不译或固定译法）：
> - Context → 上下文（不译作"语境"）
> - Hook → Hook（保留英文）
> - Repository → 仓库
> - Commit → 提交
> - Rollback → 回滚
> 要求：代码块、命令、文件名、URL 一律保持原文不翻译；Markdown 格式原样保留。

## 注意事项

- 翻译完用搜索检查高频术语有没有漏网的其他译法。
