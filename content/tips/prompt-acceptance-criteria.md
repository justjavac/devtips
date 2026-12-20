---
title: '提示词：把"修好它"改成可验收的任务书'
slug: prompt-acceptance-criteria
summary: '给 AI 下任务时写清输入、预期输出与验收标准，返工率直线下降。'
category: prompting
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-01-21
publishedAt: 2026-01-21
tags: ['prompt', '任务拆解', '效率']
draft: true
---

## 操作

模糊指令：

> 优化一下这个函数

可验收任务书：

```text
目标：把 sortItems 的时间复杂度从 O(n²) 降到 O(n log n)。
约束：保持函数签名不变；不新增外部依赖；不改变返回值的稳定性排序语义。
验收：1) node --test test/sort.test.js 全部通过；2) 不修改测试断言；3) 给出复杂度说明。
```

## 注意事项

- 验收标准尽量写成"能跑的命令"而不是形容词（"快一点""更清晰"）。
- 大任务先让 AI 复述理解，再确认它没理解偏。
- 已实测：本机 `node --test` 命令可直接作为验收条件运行。
