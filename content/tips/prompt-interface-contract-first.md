---
title: '提示词：先定 TypeScript 接口契约，再让 AI 填实现'
slug: prompt-interface-contract-first
summary: '多人/多模块协作时先让 AI 只写类型定义，接口定了再分头写代码。'
category: prompting
tools: []
toolVersion: 'TypeScript'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['prompt', 'TypeScript', '架构']
draft: true
---

## 操作

```text
请只做第一步：根据下面的需求设计 TypeScript 类型定义与函数签名（.d.ts 或 types.ts），
包含入参、返回值、错误类型（联合类型或 Result 类型）以及 2 个调用示例。
不要写任何函数体实现。我确认接口签名后，再让你写实现与测试。
需求：……
```

## 注意事项

- 接口先定下来后，前端、后端、测试 mock 可以并行生成，不再互相等。
