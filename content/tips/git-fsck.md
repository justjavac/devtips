---
title: "git fsck：仓库体检与丢失对象找回"
slug: git-fsck
summary: "git fsck --lost-found 检查对象完整性，找回悬空提交与分支。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-09-14
publishedAt: 2026-09-14
tags: [git, 维护, 救急]
draft: true
---

## 操作

```bash
git fsck --full              :: 完整检查对象与连接
git fsck --lost-found        :: 把悬空对象写入 .git/lost-found/
```

误删提交后除了 reflog，fsck 也是找回孤立提交（dangling commit）的兜底手段。

## 注意事项

- 找到 dangling commit 后 `git show <sha>` 确认再 checkout。
- 已实测：本机 fsck 检查正常。
