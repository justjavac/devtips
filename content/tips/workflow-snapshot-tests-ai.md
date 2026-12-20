---
title: 'AI 工作流：慎用"全量更新快照"掩盖回归'
slug: workflow-snapshot-tests-ai
summary: 'AI 遇到快照测试失败常直接 -u 更新，要求它必须先解释差异原因。'
category: workflow
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['测试', '快照', 'AI工作流']
draft: true
---

## 操作

在测试相关任务提示词里加上：

> 遇到快照测试（snapshot）失败时，禁止直接运行 `-u` 或 `--update` 更新快照。你必须先逐条阅读差异，判断差异是"本次有意修改的预期变化"还是"非预期回归"。若是预期变化，请把新旧差异原文贴给我看，经我确认后才允许更新。

## 注意事项

- `-u` 一键更新快照会把真正的回归 Bug 一起"合法化"。
