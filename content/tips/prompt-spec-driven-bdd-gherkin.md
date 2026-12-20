---
title: '提示词：用 Given-When-Then 写验收场景'
slug: prompt-spec-driven-bdd-gherkin
summary: '把需求写成 Given-When-Then 场景表，AI 写代码和测试时几乎不跑偏。'
category: prompting
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-07-14
publishedAt: 2026-07-14
tags: ['prompt', 'BDD', '需求']
draft: true
---

## 操作

比自然语言描述更精确的需求格式：

```text
功能：订单 30 分钟未支付自动取消
Scenario 1: 正常超时取消
  Given 一个创建于 31 分钟前、状态为"待支付"的订单
  When 执行超时检查任务
  Then 订单状态变为"已取消"，并触发一次库存释放

Scenario 2: 已支付订单不受影响
  Given 一个创建于 31 分钟前、状态为"已支付"的订单
  When 执行超时检查任务
  Then 订单状态保持"已支付"
```

先让 AI 按这些场景写测试，再实现业务函数。

## 注意事项

- Scenario 数量 3~8 个最实用，覆盖主路径与关键分支即可。
