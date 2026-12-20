---
title: '提示词：控制回答长度用"字数/条数"而不是"简短点"'
slug: prompt-output-length-limit
summary: '说"控制在 200 字以内""最多列 3 条"比说"说重点"效果好得多。'
category: prompting
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2025-10-24
publishedAt: 2025-10-24
tags: ['prompt', '输出控制', '效率']
draft: true
---

## 操作

| 模糊说法 | 精确说法 |
| --- | --- |
| 简短一点 | 不超过 150 字 |
| 列几个重点 | 最多列 3 条，每条不超过 20 字 |
| 写个简单的脚本 | 不超过 30 行代码，只用内置库 |

## 注意事项

- 中文"字数"对大模型是软约束，偶尔超 10~20% 属正常；代码行数同理。
