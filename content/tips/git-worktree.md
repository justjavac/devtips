---
title: "Git：git worktree 一个仓库开多个工作区"
slug: git-worktree
summary: "git worktree add 给同一仓库开多个工作目录，多分支并行互不干扰。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-11-17
publishedAt: 2026-11-17
tags: [git, worktree, 效率]
---

## 操作

```bash
git worktree add ../devtips-hotfix hotfix/login   # 新目录 + 新分支
git worktree list                                 # 看所有工作区
git worktree remove ../devtips-hotfix             # 用完删掉
```

同一个仓库：主目录里改 bug，旁边的 worktree 里继续开发新功能——不用 stash、不用重新 clone，各工作区甚至可以各装各的 `node_modules`。

## 注意事项

- 同一分支不能同时被两个工作区检出（会报错），各开各的分支即可。
- 删工作区用 `git worktree remove`，直接 `rm` 目录会留下元数据垃圾（再跑 `git worktree prune` 清理）。
- 已实测：`git worktree add/remove/list` 在本仓库完整跑通。
