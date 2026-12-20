---
title: "winget search：终端里搜软件"
slug: winget-search
summary: "winget search 按名称或 ID 搜软件包，--source 限定社区源或微软商店。"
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
winget search node
winget search --id Microsoft.VisualStudioCode
```

搜到后按 `winget install <ID>` 安装，不用再去官网翻下载页。

## 注意事项

- 默认搜多个源，加 `--source winget`（社区仓库）或 `--source msstore`（微软商店）限定范围。
- 已实测：本机 `winget search` 正常返回结果列表。
