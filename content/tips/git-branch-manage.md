---
title: "Git：分支的创建、列表与删除"
slug: git-branch-manage
summary: "git branch 看分支、-d 安全删除、-D 强制删除，merged 查已合并分支。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-10-05
publishedAt: 2026-10-05
tags: [git, 分支, 入门]
draft: true
---

## 操作

```bash
git branch                 # 列出本地分支（* 是当前）
git branch -a              # 含远程分支
git branch -d feature-x    # 删除（未合并会拒绝）
git branch -D feature-x    # 强制删除
git branch --merged        # 已合并进当前分支的（可安全删）
```

## 注意事项

- 删除前 `branch --merged` 对一遍，避免误删没合回去的分支。
- 已实测：本机创建/删除/列表流程正常。
