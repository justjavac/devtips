---
title: "Git：git merge 合并分支"
slug: git-merge
summary: "git merge 分支名 把目标分支并入当前分支，快进与三方合并自动选择。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-10-05
publishedAt: 2026-10-05
tags: [git, 合并, 入门]
draft: true
---

## 操作

```bash
git switch main
git merge feature-x          # 把 feature-x 合进 main
git merge --no-ff feature-x  # 保留合并提交（可视化分支史）
```

快进（fast-forward）只在无分叉时发生；有并行提交时自动三方合并并生成 merge 提交。

## 注意事项

- 合并前先切到**接收方**分支，并保证它是最新的。
- 冲突时见冲突解决篇。
- 已实测：本机快进与三方合并均验证正常。
