---
title: '提示词：让 AI 写正则必须附带测试正反例'
slug: prompt-regex-explainer-cases
summary: '正则最容易漏边界，要求 AI 交付时同时给能匹配和不能匹配的测试用例。'
category: prompting
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['prompt', '正则', '测试']
draft: true
---

## 操作

> 请帮我写一个正则：匹配中国大陆 11 位手机号（以 1 开头第二位 3-9），要求前后不能紧跟其他数字。
> 交付格式：①正则原文（JS 语法）②逐项解释③一个测试表格，至少包含 5 个应匹配与 8 个不应匹配的用例（包含长度多一位、少一位、字母混排、边界空格等）。

你可以直接在本机 Node 里跑这段测试：

```javascript
const re = /(?<!\d)1[3-9]\d{9}(?!\d)/g;
console.log('13912345678'.match(re), '12345678901'.match(re));
```

## 注意事项

- 已实测：上述测试正则在本机 Node 26 运行符合预期。
