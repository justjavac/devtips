---
title: "PowerShell：时区查看与切换"
slug: ps-timezone
summary: "Get-TimeZone 看当前时区，Set-TimeZone 切换，跨国协作脚本必备。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-09-10
publishedAt: 2026-09-10
tags: [powershell, 时间, 系统管理]
draft: true
---

## 操作

```powershell
Get-TimeZone
Get-TimeZone -ListAvailable | Where-Object Id -like '*China*'
Set-TimeZone -Id 'China Standard Time'      # 需管理员
```

## 注意事项

- 跨时区日志排查时，先看本机时区与服务器时区是否一致。
- 已实测：本机 Get-TimeZone 返回 China Standard Time (UTC+08:00)。
