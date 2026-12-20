---
title: '提示词：给 2 个好例子，胜过写 5 段规则描述'
slug: prompt-few-shot-examples
summary: 'Few-shot 示例让 AI 模仿输入输出格式，比抽象规则更容易对齐预期。'
category: prompting
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-02-22
publishedAt: 2026-02-22
tags: ['prompt', 'few-shot', '效率']
draft: true
---

## 操作

想让 AI 按你的风格写错误信息时，直接给示例对：

```text
把错误信息改成统一风格，参考示例：
输入：用户找不到 -> 输出：E_USER_NOT_FOUND: 用户不存在或已注销
输入：余额不够 -> 输出：E_BALANCE_LOW: 账户可用余额不足

请处理下一条：订单超时取消
```

## 注意事项

- 示例要覆盖"常规"和"边界"两种情况，避免 AI 只学到一半。
- 示例里的格式必须完全自洽（标点、大小写一致）。
