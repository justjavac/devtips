---
title: "PowerShell：算清每个子文件夹占多少空间"
slug: ps-folder-size
summary: "Get-ChildItem 按目录分组求和，一层子文件夹谁占空间一眼看清。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-11-26
publishedAt: 2026-11-26
tags: [powershell, 磁盘, 文件管理]
draft: true
---

## 操作

```powershell
Get-ChildItem D:\ -Directory | ForEach-Object {
  $size = (Get-ChildItem $_.FullName -Recurse -File -ErrorAction SilentlyContinue |
    Measure-Object Length -Sum).Sum
  [PSCustomObject]@{ Folder = $_.Name; GB = [math]::Round($size/1GB, 2) }
} | Sort-Object GB -Descending | Format-Table
```

## 注意事项

- 要逐文件读元数据，深目录/机械盘会慢，先缩小范围。
- 追求速度用 robocopy `/L /S /BYTES`（只统计不复制）或 WizTree 这类秒级工具。
- 已实测：本机对临时目录树统计，结果与资源管理器属性一致。
