---
title: "Git：git remote 管理远程仓库"
slug: git-remote
summary: "git remote -v 看远程地址，add 添加、rename 改名、remove 删除。"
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
git remote -v                  # 查看远程地址
git remote add upstream https://github.com/原版仓库.git   # 加第二远程
git remote rename origin upstream-old
git remote remove upstream-old
```

## 注意事项

- fork 工作流常用双远程：origin 指自己 fork，upstream 指原版。
- 已实测：本仓库 `git remote -v` 正常显示 origin。
