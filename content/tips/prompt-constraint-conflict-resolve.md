---
title: '提示词：约束互相冲突时指定优先级顺序'
slug: prompt-constraint-conflict-resolve
summary: '写明"安全>正确性>性能>简洁"，AI 遇到两难时不再自作主张。'
category: prompting
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['prompt', '约束', '架构']
draft: true
---

## 操作

```text
本次改动的决策优先级从高到低依次为：
1. 不破坏现有公开 API 契约
2. 不引入新的安全漏洞（宁可在边界做严格拒绝）
3. 保持可测试性
4. 代码简洁与性能（在保证以上三点前提下追求）

如果为了满足高优先级约束而必须牺牲低优先级目标（例如无法同时做到简洁），
请保留高优先级方案并向我说明原因，不要悄悄违反约束。
```

## 注意事项

- 没写优先级时，AI 经常为了"代码漂亮"删掉看似冗余的校验。
