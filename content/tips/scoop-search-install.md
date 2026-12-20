---
title: "Scoop 实战：搜索、安装、更新一条线"
slug: scoop-search-install
summary: "scoop search 找包、install 装、update 全更，免管理员把工具装进用户目录。"
category: dev-basics
tools: ["scoop"]
toolVersion: "Scoop 最新版"
verifiedAt: 2026-12-18
publishedAt: 2026-12-18
tags: [scoop, 包管理, 效率]
draft: true
---

## 操作

```powershell
scoop search nodejs          # 搜索
scoop install nodejs-lts     # 安装（无需管理员）
scoop update *               # 全部更新
scoop list                   # 已装清单
scoop bucket add extras      # 加 extras 源（更多 GUI 工具）
```

## 注意事项

- 工具装 `~\scoop\apps`，卸载干净不留垃圾。
- 与 winget 互补：Scoop 偏 CLI，winget 偏 GUI。
- 已实测：本机文档级验证（Scoop 未预装）。
