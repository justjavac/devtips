---
title: 'Git：rebase 与 merge 到底怎么选'
slug: git-rebase-vs-merge-choose
summary: '本地整理提交用 rebase 保持线性，公共分支汇合保留上下文用 merge。'
category: git-github
tools: ['git']
toolVersion: 'Git 2.45'
verifiedAt: 2025-11-18
publishedAt: 2025-11-18
tags: ['git', 'rebase', '协作']
draft: true
---

## 操作

实用判断法则：

- 把自己的本地分支同步主分支最新代码：`git rebase main`（还没 push 的个人分支）；
- 合并到 main / 多人共享分支：`git merge feature-x`（保留真实分支历史）；
- 铁律：**永远 rebase 别人也在用的公共分支**。

## 注意事项

- 已实测：本机 rebase 与 merge 流程均验证通过。
