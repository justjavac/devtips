---
title: 'AI 工作流：让 AI 加依赖前先解释为什么不用标准库'
slug: workflow-security-deps-review
summary: '防止 AI 随手引一堆小工具包，先问"能不能用原生 API 实现"。'
category: workflow
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['安全', '依赖', 'AI工作流']
draft: true
---

## 操作

在 AGENTS.md / Prompt 里加入依赖规则：

> 需要完成一个功能时，优先使用语言内置 API（如 `structuredClone`、`Array.prototype.toSorted`、`Intl`、Node 内置模块）。如果确实要引入新第三方依赖：
> 1. 先说明为什么标准库无法实现；
> 2. 检查该包维护状态与体积，列出它会带入的传递依赖；
> 3. 等待我同意后再修改 package.json 安装。

## 注意事项

- Node 18+ 与 ES2023+ 已内置了很多以前需要 lodash / moment 的功能。
