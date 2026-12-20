---
title: "Git：git status 与 git add，工作区状态一目了然"
slug: git-status-add
summary: "git status 随时看状态，git add 把改动送进暂存区，提交前必查组合。"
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
git status            # 看工作区/暂存区状态
git add 文件名         # 暂存指定文件
git add .             # 暂存当前目录全部改动
git restore --staged 文件名   # 把文件撤出暂存区（不丢改动）
```

## 注意事项

- status 里红的是未暂存、绿的是已暂存，跟着提示走不会错。
- 误 add 了文件用 `restore --staged` 撤回，改动还在工作区。
- 已实测：本仓库 add / restore --staged 流程验证正常。
