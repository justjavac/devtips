---
title: 'AI 代码评审：一次只审一个维度'
slug: workflow-review-one-dimension
summary: '拆成安全、性能、逻辑三次独立评审，比一句"帮我看看有没有问题"更准。'
category: workflow
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-01-31
publishedAt: 2026-01-31
tags: ['code-review', 'AI工作流', '质量']
draft: true
---

## 操作

对同一个 diff 分三次提问（或开三个独立会话）：

```text
只从【安全】维度审查下面的 diff：注入、越权、密钥泄露、路径穿越。
只列具体可触发的问题，每条给出文件行号、触发条件与修复建议；没有问题就明确说"未发现"。
```

第二轮换"边界条件与并发"，第三轮换"资源释放（句柄/连接/定时器）"。

## 注意事项

- 一次问太泛，AI 容易罗列"建议加注释"之类的套话。
- 要求"给触发条件"能过滤掉一半幻觉问题。
