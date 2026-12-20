---
title: '提示词：让 AI 重构时"只拆函数不改逻辑"'
slug: prompt-refactor-small-functions
summary: '把"优化这段代码"换成"纯结构重构"，避免行为被悄悄改掉。'
category: prompting
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-05-21
publishedAt: 2026-05-21
tags: ['prompt', '重构', '代码质量']
draft: true
---

## 操作

对比两种说法：

> 帮我优化这个函数。（结果：AI 顺手改了边界处理，引出了新 Bug）

改成：

> 对以下函数做**纯结构重构**：只把过长的代码块拆成命名清晰的小函数、消除重复片段。**严格保持所有分支、返回值、异常类型、副作用顺序与原有逻辑完全一致**，不增删任何功能。请给出重构后代码和拆分点说明。

## 注意事项

- 重构前后最好各跑一遍同一组测试用例对比。
