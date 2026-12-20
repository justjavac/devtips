---
title: 'Cursor：Ask、Manual、Agent 模式分别怎么用'
slug: cursor-mode-selection-guide
summary: '只问问题用 Ask 模式（不改文件），读项目分析用 Plan/Ask，动手改代码才切 Agent。'
category: ai-tools
tools: ['cursor']
toolVersion: 'Cursor 1.x'
verifiedAt: 2026-08-06
publishedAt: 2026-08-06
tags: ['cursor', '模式', '效率']
draft: true
---

## 操作

按场景选模式：

| 模式 | 适用场景 |
| --- | --- |
| Ask / 问答 | 只想读懂代码、问架构、查报错原因，不希望它改任何文件 |
| Plan / 规划 | 大改动前先要一份分步实施计划，确认方案再执行 |
| Agent | 明确的小步执行任务（写函数、修测试、补类型） |

## 注意事项

- 不确定改动范围时，先用只读模式把方案聊清楚再切 Agent，能省下大量回滚时间。
- 验证方式：官方交互模式机制核对。
