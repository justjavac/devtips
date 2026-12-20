---
title: '提示词：把长篇文档转成可勾选的验收 Checklist'
slug: prompt-doc-to-checklist-qa
summary: '产品 PRD 或 RFC 太长？让 AI 提炼成"可测试的验收条件"清单。'
category: prompting
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['prompt', 'PRD', '验收']
draft: true
---

## 操作

> 请阅读下面的需求文档，把它转换成一份 QA 验收清单表格，列名为：`编号 | 功能点 | 前置条件 | 操作步骤 | 预期结果 | 优先级(P0/P1/P2)`。
> 要求：
> - 每条预期结果必须可客观判断（不能写"体验流畅""显示正常"）；
> - 文档中写得不明确的地方单独汇总到"歧义清单"供我确认，不要自行脑补。

## 注意事项

- 产出的"歧义清单"通常比清单本身更有价值，能提前暴露产品需求漏洞。
