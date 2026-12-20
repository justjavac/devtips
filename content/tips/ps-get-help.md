---
title: "PowerShell：Get-Help 与 Get-Command，自学第一课"
slug: ps-get-help
summary: "Get-Command 找命令，Get-Help 看用法，-Examples 直接给例子。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-10-08
publishedAt: 2026-10-08
tags: [powershell, 入门]
draft: true
---

## 操作

```powershell
Get-Command *service*       # 名字含 service 的命令
Get-Help Get-Process        # 命令帮助
Get-Help Get-Process -Examples   # 直接看例子
Update-Help                 # 首次用先更新帮助（需联网）
```

## 注意事项

- 5.1 首次 Get-Help 可能只有概要，跑 `Update-Help -Force` 后就有完整内容。
- 已实测：本机两条命令正常输出。
