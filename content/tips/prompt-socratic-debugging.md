---
title: '提示词：让 AI 反问你 3 个问题再给方案'
slug: prompt-socratic-debugging
summary: '需求模糊时要求 AI 先提问澄清关键歧义，比强行给一个错方案省时间。'
category: prompting
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-04-16
publishedAt: 2026-04-16
tags: ['prompt', '需求澄清', '效率']
draft: true
---

## 操作

当你的想法还很粗时加这句：

```text
在开始写方案前，先判断当前需求里最关键的 3 个未知点（会影响技术选型或数据结构的），
把它们整理成选择题（A/B/C 选项 + 推荐项）向我提问，我回答后你再开始动手。
```

## 注意事项

- 一次最多问 3~4 个问题，问十几道选择题人会直接烦掉。
- 问题要聚焦"会影响实现方向的"，别问无关紧要的细节。
