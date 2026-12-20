---
title: '提示词：用代码里的 TODO 注释给 AI 下达精准任务'
slug: prompt-task-scope-comment-contract
summary: '把需求写进目标位置的 TODO 注释，让 AI 只填这一个函数体。'
category: prompting
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['prompt', 'TODO', '开发']
draft: true
---

## 操作

先在代码里写好骨架与注释契约，再让 AI 实现：

```javascript
/**
 * 计算满减优惠后的价格（单位：分）
 * TODO(ai):
 *  - 订单满 20000 减 3000，满 50000 减 10000（按最高档不叠加）
 *  - 负数金额返回 0
 *  - 不修改原对象
 */
function calcDiscount(cents) {
  // AI 只实现这个函数体
}
```

提示 AI："只填写 `calcDiscount` 函数体并通过全部 JSDoc 要求，其他代码一行不动。"

## 注意事项

- 用"分"而不是"元"避免浮点误差，注释里写清楚单位能防止 AI 按元算。
