---
title: '提示词：交付前让 AI 列出"它自己假设了什么"'
slug: prompt-assumptions-audit
summary: '很多 Bug 源于 AI 默默脑补了需求里没有的条件，让它把假设摊开。'
category: prompting
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-08-15
publishedAt: 2026-08-15
tags: ['prompt', '需求澄清', '防坑']
draft: true
---

## 操作

在 AI 写完代码交差时追加一句：

> 在给出最终代码前，请单独列出你在本次实现中做出的**全部隐含假设**（例如：假设输入不为 null、假设时间单位是毫秒、假设并发量为单实例、假设浏览器支持某 API）。按"假设风险从高到低"排列，我确认这些假设是否成立。

## 注意事项

- 对线上业务代码，这一步经常能提前拦住一个重大线上事故。
