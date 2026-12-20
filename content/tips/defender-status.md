---
title: "Get-MpComputerStatus：查看 Defender 防护状态"
slug: defender-status
summary: "Get-MpComputerStatus 一行看实时防护、病毒库更新时间，脚本巡检用。"
category: network-security
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-09-25
publishedAt: 2026-09-25
tags: [powershell, 安全, 排障]
draft: true
---

## 操作

```powershell
Get-MpComputerStatus | Select-Object AntivirusEnabled, RealTimeProtectionEnabled, AntivirusSignatureLastUpdated
```

## 注意事项

- 第三方杀毒接管时部分字段会显示 False，属正常。
- 已实测：本机正常返回防护状态。
