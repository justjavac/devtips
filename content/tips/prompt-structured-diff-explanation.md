---
title: '提示词：解释正则/命令时用"逐段拆解表"'
slug: prompt-structured-diff-explanation
summary: '让 AI 把复杂正则或管道命令拆成片段表格，不再看天书。'
category: prompting
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['prompt', '正则', '效率']
draft: true
---

## 操作

贴上一段看不懂的正则、awk 或 PowerShell 命令，要求：

> 请不要用一大段文字解释，而是输出一张三列表格：【片段原文 | 作用说明 | 如果删掉它会怎样】。逐段按从左到右顺序排列，覆盖整个表达式不留遗漏，最后给出一个具体的输入演示它如何匹配。

## 注意事项

- "如果删掉它会怎样"这一列最能暴露你对哪部分理解有偏差。
