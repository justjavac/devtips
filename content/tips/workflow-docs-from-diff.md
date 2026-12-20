---
title: 'AI 工作流：PR 合并前自动生成变更说明'
slug: workflow-docs-from-diff
summary: '让 AI 根据 diff 写面向人的 CHANGELOG 与 PR 描述，少写套路话。'
category: workflow
tools: []
toolVersion: 'Git 2.45'
verifiedAt: 2026-05-29
publishedAt: 2026-05-29
tags: ['文档', 'PR', 'AI工作流']
draft: true
---

## 操作

```bash
git diff origin/main...HEAD > pr.diff
```

把 `pr.diff` 交给 AI，并附带约束：

> 基于这份 diff 写 PR 描述，分三节：①改了什么（用户能感知的行为变化，不超过 3 条）②实现要点（只写值得 Reviewer 注意的设计决策）③验证方式（跑过哪些测试）。不要写"修复了一些 Bug""优化了代码"这类空话。如有破坏性变更请单独高亮。

## 注意事项

- 写完后把"验证方式"里的测试与你自己实际跑过的情况核对一遍。
