---
title: "PowerShell：Get-ChildItem 递归揪出目录里的大文件"
slug: ps-gci-big-files
summary: "Get-ChildItem -Recurse 配 Length 排序，一行找出目录里最大的 10 个文件。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-11-18
publishedAt: 2026-11-18
tags: [powershell, 文件管理, 磁盘]
draft: true
---

## 操作

```powershell
Get-ChildItem D:\Code -Recurse -File -ErrorAction SilentlyContinue |
  Sort-Object Length -Descending |
  Select-Object -First 10 @{n='MB';e={[math]::Round($_.Length/1MB,1)}}, FullName
```

- `-File` 只留文件（目录没有 Length）；
- `-ErrorAction SilentlyContinue` 跳过无权限目录；
- `@{n=..;e=..}` 自定义列，把字节换算成 MB。

## 注意事项

- 深目录 + 机械盘要跑一阵，先缩小路径范围。
- 想按扩展名统计占用，把排序换成 `Group-Object Extension`。
- 已实测：本机对 D:\Code 递归统计正常返回 Top 10 大文件。
