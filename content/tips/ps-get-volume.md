---
title: "Get-Volume：磁盘卷信息一屏看完"
slug: ps-get-volume
summary: "Get-Volume 列出各盘符容量、剩余、文件系统，比\"此电脑\"更适合脚本。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-12-07
publishedAt: 2026-12-07
tags: [powershell, 磁盘, 系统管理]
draft: true
---

## 操作

```powershell
Get-Volume | Where-Object DriveLetter | Select-Object DriveLetter,
  @{n='SizeGB';e={[math]::Round($_.Size/1GB)}},
  @{n='FreeGB';e={[math]::Round($_.SizeRemaining/1GB,1)}}
Get-Disk | Select-Object Number, FriendlyName, @{n='GB';e={[math]::Round($_.Size/1GB)}}
```

## 注意事项

- `Get-Disk` 看物理盘，`Get-Volume` 看逻辑卷，分区问题两个对着看。
- 已实测：本机正常列出各卷容量与剩余空间。
