---
title: 'AI 工作流：要求每个功能点单独提交'
slug: workflow-atomic-commits-per-task
summary: '让 AI 每完成一个独立小目标就 git commit，出问题能精准回退。'
category: workflow
tools: []
toolVersion: 'Git 2.45'
verifiedAt: 2026-02-28
publishedAt: 2026-02-28
tags: ['git', '提交规范', 'AI工作流']
draft: true
---

## 操作

在开始改造前给 AI 加一句规则：

> 每完成一个可独立验证的子任务并跑通测试后，用一条 Conventional Commits 提交（如 `feat: ...` / `refactor: ...`）。未经我允许不要 push。

这样它改坏了第 5 步时，你只需 `git reset --hard` 回到第 4 步的干净节点，而不是面对一整团混合 diff。

## 注意事项

- 养成先审查 diff 再提交的习惯，避免把临时调试代码也 commit 进去。
- 已实测：`git log --oneline` 可快速定位子任务边界。
