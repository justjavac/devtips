---
title: "Git：git stash -u，未跟踪的新文件一起收"
slug: git-stash-include-untracked
summary: "git stash 默认不管未跟踪文件，加 -u 把新文件也一起收进 stash。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-11-16
publishedAt: 2026-11-16
tags: [git, stash, 效率]
---

## 操作

```bash
git stash -u            # 已跟踪修改 + 未跟踪新文件，全收
git stash -u -m "wip"   # 顺便写条备注
git stash pop           # 恢复（含未跟踪文件）
```

切分支前工作区有一堆没 `git add` 过的新文件？不加 `-u` 它们会留在工作区跟着你切来切去，加了 `-u` 才是真的"全收"。

## 注意事项

- 默认 `git stash` 只收已跟踪文件，新文件原样留在原地——很多人因此以为 stash 把文件弄丢了。
- `-a` / `--all` 更狠：连 `.gitignore` 忽略的文件也收，基本用不上，慎用。
- 已实测：本仓库新建未跟踪文件后 `git stash -u` 将其收走，`git stash pop` 完整还原。
