---
title: "Get-NetIPAddress：只列有效 IPv4 地址"
slug: get-netipaddress
summary: "Get-NetIPAddress 过滤掉 169.254 与回环地址，脚本拿本机局域网 IP。"
category: network-security
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-09-24
publishedAt: 2026-09-24
tags: [powershell, 网络, 效率]
---

## 操作

```powershell
Get-NetIPAddress -AddressFamily IPv4 |
  Where-Object { $_.IPAddress -notlike '169.254.*' -and $_.InterfaceAlias -notlike 'Loopback*' } |
  Select-Object IPAddress, InterfaceAlias
```

## 注意事项

- 比 ipconfig 输出干净，适合写进自动化脚本。
- 已实测：本机正常返回局域网 IP。
