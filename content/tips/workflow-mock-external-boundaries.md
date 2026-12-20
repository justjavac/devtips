---
title: 'AI 工作流：明确告诉 AI 哪里该 Mock、哪里不该 Mock'
slug: workflow-mock-external-boundaries
summary: '单元测试只 Mock 外部网络/时间/随机数，不要把自己写的核心业务函数也 Mock 了。'
category: workflow
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['测试', 'Mock', 'AI工作流']
draft: true
---

## 操作

在测试提示词中写清边界：

```text
Mock 策略约束：
- 只允许 Mock 外部副作用：HTTP 请求、数据库连接、文件读写、当前时间、随机数；
- 本仓库内部的纯函数与业务计算模块必须调用真实实现，不要 Mock 它们；
- 每个 Mock 用完后必须清理（afterEach 中 restore/reset），避免污染后续测试。
```

## 注意事项

- AI 很容易把被测函数的内部依赖全 Mock 掉，最后测试只验证了 Mock 自己。
