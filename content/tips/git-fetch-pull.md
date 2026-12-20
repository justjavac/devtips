---
title: "Git：fetch 与 pull 的区别，别再把 pull 当下载"
slug: git-fetch-pull
summary: "fetch 只下载不动工作区，pull = fetch + merge；想先看变化就用 fetch。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-10-06
publishedAt: 2026-10-06
tags: [git, 远程, 入门]
draft: true
---

## 操作

```bash
git fetch origin          # 下载远程更新，不动当前工作区
git log HEAD..origin/main # 看远程比本地多了什么
git pull                  # = fetch + merge（直接合进当前分支）
git pull --rebase         # = fetch + rebase（历史更线性）
```

## 注意事项

- 本地有未提交改动时 pull 容易冲突，先 commit/stash 再拉。
- 已实测：本机 fetch 与 pull --rebase 流程正常。
