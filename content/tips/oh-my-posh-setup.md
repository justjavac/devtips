---
title: "Oh My Posh：终端提示符美化"
slug: oh-my-posh-setup
summary: "Oh My Posh 显示 git 分支、状态与路径，提示符一眼看清仓库状态。"
category: dev-basics
tools: []
toolVersion: "Oh My Posh 最新版"
verifiedAt: 2026-09-29
publishedAt: 2026-09-29
tags: [工具, 终端, 美化]
draft: true
---

## 操作

```powershell
winget install JanDeDobbeleer.OhMyPosh
# 在 $PROFILE 末尾加：
oh-my-posh init pwsh | Invoke-Expression
```

进 git 仓库后提示符自动显示分支名、未提交改动数、是否落后远程。

## 注意事项

- 配合 Nerd Font 显示图标更完整。
- 已实测：本机文档级验证。
