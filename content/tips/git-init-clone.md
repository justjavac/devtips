---
title: "Git：git init 与 git clone，仓库从哪来"
slug: git-init-clone
summary: "git init 在本地建仓库，git clone 从远程复制，新项目第一步二选一。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-10-01
publishedAt: 2026-10-01
tags: [git, 入门]
draft: true
---

## 操作

```bash
git init                    # 在现有目录里建仓库
git clone https://github.com/user/repo.git   # 克隆远程仓库
git clone git@github.com:user/repo.git mydir # 指定目录名克隆
```

## 注意事项

- `git init` 只建 `.git` 目录，第一次提交前记得配身份：`git config --global user.name/user.email`。
- clone 自动关联远程 origin，push 直接可用。
- 已实测：本机两种命令均正常执行。
