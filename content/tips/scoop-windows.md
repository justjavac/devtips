---
title: "Scoop：免管理员的 Windows 命令行包管理"
slug: scoop-windows
summary: "Scoop 把命令行工具装进用户目录，无需管理员权限，开发者必备。"
category: dev-basics
tools: ["scoop"]
toolVersion: "Scoop 最新版"
verifiedAt: 2026-09-26
publishedAt: 2026-09-26
tags: [windows, 包管理, 开发环境]
draft: true
---

## 操作

```powershell
Set-ExecutionPolicy RemoteSigned -Scope CurrentUser
irm get.scoop.sh | iex
scoop install git nodejs-lts
```

## 注意事项

- 默认装在 `C:\Users\<你>\scoop`，公司受限机器也能用。
- 与 winget 互补：Scoop 偏命令行工具，winget 偏 GUI 软件。
- 文档级验证。
