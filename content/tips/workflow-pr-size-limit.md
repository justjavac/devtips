---
title: 'AI 工作流：控制单次 PR 规模不超过 400 行'
slug: workflow-pr-size-limit
summary: '大需求拆成多个小 PR 逐个合入，人类 Review 和 AI 审查都更准。'
category: workflow
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-03-31
publishedAt: 2026-03-31
tags: ['code-review', 'PR', 'AI工作流']
draft: true
---

## 操作

下达需求时限定改动规模：

> 把下面的需求拆成 3 个按顺序合入的独立 PR，每个 PR 净改动控制在 400 行以内（含测试），每个 PR 单独可构建、可测试通过。先给我拆分计划。

## 注意事项

- 拆分顺序建议：先加底层工具与类型 → 接入核心逻辑（开关关闭）→ 打开开关与界面入口。
- 已实测：`git diff --shortstat` 可用来核对行数规模。
