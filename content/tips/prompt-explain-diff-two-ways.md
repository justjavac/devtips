---
title: '提示词：看复杂 diff 用"三句话总结 + 逐块白话"'
slug: prompt-explain-diff-two-ways
summary: '接手别人大 PR 时让 AI 先给 30 秒摘要，再按功能块讲解改了哪。'
category: prompting
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-07-17
publishedAt: 2026-07-17
tags: ['prompt', '代码理解', 'Review']
draft: true
---

## 操作

贴入 diff 或给文件列表后：

> 请分两层给我讲这段改动：
> 1. 【电梯演讲】用三句话说明作者想解决什么问题、核心思路是什么；
> 2. 【逐块拆解】把 diff 按功能意图分成 3~5 组（忽略纯格式化变化），每组说明"改了哪个函数、为什么改、可能影响到谁"；
> 3. 最后单独列出你认为**风险最高的 2 处**并说明理由。

## 注意事项

- 大 PR 可先 `git diff --stat` 排除 lock 文件与自动生成代码再喂给 AI。
