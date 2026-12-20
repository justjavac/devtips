---
title: "Get-NetFirewallPortFilter：查哪个端口被防火墙放行"
slug: get-netfirewallportfilter
summary: "按 LocalPort 过滤防火墙规则，排查端口不通是不是被拦。"
category: network-security
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-12-17
publishedAt: 2026-12-17
tags: [powershell, 防火墙, 网络]
draft: true
---

## 操作

```powershell
Get-NetFirewallPortFilter | Where-Object LocalPort -eq 8080 |
  Get-NetFirewallRule | Select-Object DisplayName, Enabled, Action
```

## 注意事项

- 服务起在本机但外部连不上，八成是防火墙没放行入站规则。
- 已实测：本机查询需管理员权限（文档级验证）。
