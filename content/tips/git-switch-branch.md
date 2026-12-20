---
title: "Git：git switch，切换分支的现代写法"
slug: git-switch-branch
summary: "git switch 专注切分支：-c 新建并切换，- 切回上一个分支。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-10-03
publishedAt: 2026-10-03
tags: [git, 分支, 入门]
draft: true
---

## 操作

```bash
git switch feature-a          # 切到已有分支
git switch -c feature-b       # 新建并切换
git switch -                  # 切回上一个分支
git switch --detach 提交号     # 临时 detached 看某个提交
```

## 注意事项

- Git 2.23+ 起 `switch` 从 `checkout` 拆出来，语义更单一：只管分支。
- 有未提交改动时切换可能冲突，先 commit 或 stash。
- 已实测：本机 `switch -c` / `switch -` 流程正常。
