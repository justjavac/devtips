---
title: 'AI 工作流：给 AI 的 Bug 报告标准模板'
slug: workflow-issue-repro-pack
summary: '把内部 Bug 整理成四段式最小复现包交给 AI，修一次准一次。'
category: workflow
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['bug', 'AI工作流', '排障']
draft: true
---

## 操作

把下面模板填好直接发给 AI 编程助手：

```text
【预期行为】点击保存后，草稿列表顶部出现新草稿
【实际行为】页面无反应，控制台报 Uncaught TypeError: Cannot read properties of undefined (reading 'id')
【最小复现步骤】
1. 打开 /drafts 页面
2. 在标题为空的情况下点击"保存"
【环境与近期变更】Chrome 131；今天上午刚升级了表单组件库
【约束】先写复现测试确认红灯，再改最少代码修复，不要重构表单组件。
```

## 注意事项

- 注明"近期变更"常常直接指向根因（升级依赖、改配置、改数据结构）。
