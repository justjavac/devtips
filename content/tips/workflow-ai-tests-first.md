---
title: 'AI 工作流：AI 写代码必须配"红灯先行"测试'
slug: workflow-ai-tests-first
summary: '先让 AI 写能复现 bug 的失败测试，再写实现直到测试转绿。'
category: workflow
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-01-31
publishedAt: 2026-01-31
tags: ['测试', 'AI工作流', '质量']
draft: true
---

## 操作

把 bug 修复拆成两步提示：

```text
第 1 步：根据下面的 issue 描述写一个最小复现测试，先不要改业务代码。
运行测试确认它失败（红灯），把失败输出贴出来。
第 2 步：修改最少量的业务代码让测试通过（绿灯），再跑全量测试确认无回归。
```

## 注意事项

- 严禁 AI 为了让测试通过去改测试断言——提示词里写明这一点。
- 全量测试跑通才允许说"修复完成"。
- 已实测：`node --test` 失败退出码非 0，可直接用来卡流程。
