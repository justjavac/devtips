---
title: 'AI 工作流：让 AI 写测试后补"人工业务用例表"'
slug: workflow-qa-manual-acceptance-cases
summary: 'AI 容易漏掉业务规则边界，让它先列输入输出对照表再写测试断言。'
category: workflow
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-04-24
publishedAt: 2026-04-24
tags: ['测试', 'AI工作流', '质量']
draft: true
---

## 操作

先让 AI 产出测试矩阵：

```text
先不要写代码。针对折扣计算规则（满 200 减 30、会员额外 95 折、优惠券不可叠加），
列出边界测试用例表（场景 / 输入价格 / 会员状态 / 预期价格 / 说明），
把临界值（199.99、200、200.01）和规则组合冲突都列全，等我确认后再生成测试代码。
```

## 注意事项

- 测试矩阵人一眼能审核，比直接审 100 行测试代码快得多。
