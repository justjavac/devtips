---
title: 'AI 工作流：多个 AI 分支并行后合并冲突的预防'
slug: workflow-merge-conflict-prevent-parallel
summary: '多路 AI 同时干活时约定"按文件/目录分工"，减少合代码时大面积冲突。'
category: workflow
tools: []
toolVersion: 'Git 2.45'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['git', '多Agent', 'AI工作流']
draft: true
---

## 操作

并行派发 2~3 个 AI 任务时，在各自任务里加"文件所有权边界"：

> 你的任务是实现模块 B。你只允许创建/修改 `src/modules/b/**` 下的文件；如果确实需要改公共路由文件 `src/router.ts`，不要直接改，而是在最终报告中列出你建议追加的代码片段，由主负责人统一合并。

公共入口文件（路由表、导出 index）由一个窗口最后统一改，冲突率骤降。

## 注意事项

- 搭配 `git worktree` 使用效果更佳（本站另篇）。
