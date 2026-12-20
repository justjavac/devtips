---
title: 'AI 工作流：让 AI 给 PR 风险分级并标出重点审查区'
slug: workflow-pr-describe-risk-level
summary: 'AI 先标出改动里最需要人看的高风险代码，Reviewer 把时间花在刀刃上。'
category: workflow
tools: []
toolVersion: 'Git 2.45'
verifiedAt: 2026-07-23
publishedAt: 2026-07-23
tags: ['code-review', 'PR', 'AI工作流']
draft: true
---

## 操作

让 AI 为 PR 生成一段"Reviewer 导读"贴在描述顶部：

> 根据以下 diff 输出 Reviewer 导读：
> 1. 风险等级（高/中/低）及一句话理由（依据：是否涉及鉴权、金额、数据迁移、并发、删数据操作）；
> 2. 建议优先审查的 3 个代码位置（`文件:行号` + 一句话说明要盯什么）；
> 3. 纯机械性变更（重命名、格式化、依赖版本 bump）列表——这部分可快速扫过。

## 注意事项

- 涉数据库迁移、鉴权、支付的 PR 即使标"中低"也必须人工细审。
