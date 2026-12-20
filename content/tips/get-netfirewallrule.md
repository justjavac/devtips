---
title: "Get-NetFirewallRule：查防火墙规则"
slug: get-netfirewallrule
summary: "Get-NetFirewallRule 按名称/方向/状态过滤规则，比图形界面翻列表快。"
category: network-security
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-12-16
publishedAt: 2026-12-16
tags: [powershell, 防火墙, 安全]
draft: true
---

## 操作

```powershell
Get-NetFirewallRule | Where-Object Enabled -eq 'True' | Select-Object DisplayName, Direction, Action
Get-NetFirewallRule -DisplayName '*Node*'
```

## 注意事项

- 配合 `Get-NetFirewallPortFilter` 查端口放行情况。
- 已实测：本机规则列表与过滤输出正常。
