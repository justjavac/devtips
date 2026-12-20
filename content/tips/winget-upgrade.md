---
title: "winget upgrade：看哪些软件能升级"
slug: winget-upgrade
summary: "winget list 看已装软件，winget upgrade 列出可升级项，upgrade --all 全更新。"
category: dev-basics
tools: []
toolVersion: "winget 1.x"
verifiedAt: 2026-12-08
publishedAt: 2026-12-08
tags: [winget, 包管理, 效率]
draft: true
---

## 操作

```bat
winget list                 :: 列出已安装软件
winget upgrade              :: 列出可升级项
winget upgrade --all        :: 全部升级
```

## 注意事项

- 部分软件走自家更新器，winget 查不到可升级项属正常。
- `upgrade --all` 会装一大批东西，先看列表再决定。
- 已实测：本机 `winget list` / `winget upgrade` 正常输出。
