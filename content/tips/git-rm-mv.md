---
title: "Git：git rm 与 git mv，版本库里的删除和改名"
slug: git-rm-mv
summary: "git rm 删除并停止跟踪，git mv 改名，工作区与版本库同步更新。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-10-04
publishedAt: 2026-10-04
tags: [git, 入门]
draft: true
---

## 操作

```bash
git rm 文件          # 删除文件并停止跟踪
git rm --cached 文件 # 停止跟踪但保留磁盘文件（常用于误 add）
git mv 旧名 新名      # 改名（git 会识别为 rename，保留历史）
```

## 注意事项

- 手动 `del` 已跟踪的文件后，git 会显示 deleted，用 `git add -A` 或 `git rm` 同步。
- 已实测：本机 rm / mv / rm --cached 流程验证正常。
