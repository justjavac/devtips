---
title: "Git：git diff 基础，看工作区与暂存区的差异"
slug: git-diff-basics
summary: "git diff 看未暂存改动，--cached 看已暂存，两者分清提交不漏东西。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-10-02
publishedAt: 2026-10-02
tags: [git, 入门, diff]
draft: true
---

## 操作

```bash
git diff                 # 工作区 vs 暂存区（未 add 的改动）
git diff --cached        # 暂存区 vs 仓库（已 add 的改动）
git diff HEAD            # 工作区 vs 仓库（全部改动）
git diff 分支A 分支B      # 两个分支的差异
```

## 注意事项

- 提交前跑一遍 `diff --cached`，确认进提交的正是你想进的内容。
- 概览用 `--stat`（本站另篇）。
- 已实测：本机 diff 各形态输出正常。
