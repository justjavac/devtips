---
title: "Get-NetRoute：PowerShell 看路由表与接口跃点"
slug: get-netroute
summary: "Get-NetRoute 列出 IPv4 路由，DestinationPrefix 0.0.0.0/0 即默认网关。"
category: network-security
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-12-19
publishedAt: 2026-12-19
tags: [powershell, 路由, 网络]
draft: true
---

## 操作

```powershell
Get-NetRoute -AddressFamily IPv4 | Select-Object DestinationPrefix, NextHop, InterfaceAlias, RouteMetric
Get-NetRoute -DestinationPrefix '0.0.0.0/0'    # 只看默认路由
```

## 注意事项

- 配合 `route print` 交叉验证；RouteMetric 越小优先级越高。
- 已实测：本机正常返回默认路由。
