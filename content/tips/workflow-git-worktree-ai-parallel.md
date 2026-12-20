---
title: 'AI 工作流：用 git worktree 并行跑多个 AI 任务'
slug: workflow-git-worktree-ai-parallel
summary: '两个 AI 任务互不争抢工作区，用 worktree 开两个独立目录并行推进。'
category: workflow
tools: []
toolVersion: 'Git 2.45'
verifiedAt: 2026-02-27
publishedAt: 2026-02-27
tags: ['git', 'worktree', 'AI工作流']
draft: true
---

## 操作

```bash
git worktree add ../proj-task-a -b feature/task-a
git worktree add ../proj-task-b -b feature/task-b
```

一个终端在 `proj-task-a` 里跑 AI 修 bug，另一个终端在 `proj-task-b` 里跑 AI 写新功能，各自独立 commit。

## 注意事项

- 每个 worktree 记得各自安装依赖（或软链 node_modules 时注意构建缓存冲突）。
- 已实测：本机 `git worktree add/remove` 流程正常。
