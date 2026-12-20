---
title: "git rebase -i：把一串碎提交压成一个"
slug: git-rebase-interactive
summary: "git rebase -i HEAD~3 交互式整理提交：pick/squash/reword 随意组合。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-12-01
publishedAt: 2026-12-01
tags: [git, rebase, 提交规范]
draft: true
---

## 操作

```bash
git rebase -i HEAD~3     # 最近 3 个提交进入交互编辑
```

编辑器里把要合并的提交前面的 `pick` 改成 `squash`（或 `s`），保存退出，碎提交就压成了一个。

## 注意事项

- **已经 push 的提交别 rebase**（改写历史），自己本地未推送的随便整。
- 冲突时按提示逐个解决：`git rebase --continue` 继续，`--abort` 放弃。
- 文档级验证：交互编辑流程经官方文档核对（未在自动化中执行编辑器交互）。
