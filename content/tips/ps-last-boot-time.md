---
title: 'PowerShell：查看系统运行时长与上次启动时间'
slug: ps-last-boot-time
summary: '一条命令看电脑连续开机多久了，排查"没重启所以没生效"类问题。'
category: terminal-shell
tools: ["powershell"]
toolVersion: 'PowerShell 5.1 / 7.7'
verifiedAt: 2026-02-28
publishedAt: 2026-02-28
tags: ['powershell', '系统信息', '排障']
draft: true
---

## 操作

```powershell
$os = Get-CimInstance Win32_OperatingSystem
"上次启动：$($os.LastBootUpTime)  已运行：$((Get-Date) - $os.LastBootUpTime)"
```

Windows 的"快速启动"会让关机再开不完全重置内核状态——如果你以为"已经关机重启过了"，看下这个时间和 Uptime 是否连续就明白了。

## 注意事项

- 开启快速启动时，"关机"不等于完全冷启动；重启才是真正的完整重启。
- 已实测：本机正常返回启动时间与运行时长。
