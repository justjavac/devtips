---
title: "git worktree prune：清理残留工作区记录"
slug: git-worktree-prune
summary: "手动删了 worktree 目录？prune 清掉 .git/worktrees 里的残留元数据。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-09-13
publishedAt: 2026-09-13
tags: [git, worktree, 维护]
draft: true
---

## 操作

```bash
git worktree list        # 看到目录已不存在的 prunable 项
git worktree prune       # 清理残留记录
git worktree prune -n    # 先预览会清哪些
```

## 注意事项

- 只删目录本身用 `git worktree remove` 更干净，prune 用于清理误删后的残留。
- 已实测：本机 `git worktree list` / prune 正常。
