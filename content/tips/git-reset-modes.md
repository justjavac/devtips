---
title: "Git：reset 三模式 soft / mixed / hard，一次讲清"
slug: git-reset-modes
summary: "reset --soft 只退提交、--mixed 退到未暂存、--hard 全丢弃，按后悔程度选档。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-10-04
publishedAt: 2026-10-04
tags: [git, 入门, 救急]
---

## 操作

```bash
git reset --soft HEAD~1    # 撤销提交，改动留在暂存区
git reset --mixed HEAD~1   # 撤销提交并撤出暂存（默认档）
git reset --hard HEAD~1    # 撤销提交且丢弃全部改动，慎用
git reset HEAD 文件         # 把文件撤出暂存（= restore --staged）
```

## 注意事项

- `--hard` 会丢未提交改动，执行前确认或先 stash。
- 撤销已 push 的提交别用 reset，用 `git revert`（生成反向提交）。
- 已实测：本机 soft/mixed 两档流程验证正常。
