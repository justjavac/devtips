---
title: "Get-NetAdapter：网卡状态与速度"
slug: get-netadapter
summary: "Get-NetAdapter 列出所有网卡及链路速度，千兆只跑百兆先查这里。"
category: network-security
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-10-31
publishedAt: 2026-10-31
tags: [powershell, 网络, 硬件]
draft: true
---

## 操作

```powershell
Get-NetAdapter | Select-Object Name, InterfaceDescription, Status, LinkSpeed
Get-NetAdapterAdvancedProperty -Name '以太网' -RegistryKeyword '*SpeedDuplex'
```

## 注意事项

- 千兆网线/网口只协商出 100Mbps，多半是水晶头线序或线材问题。
- 已实测：本机正常列出网卡与链路速度。
