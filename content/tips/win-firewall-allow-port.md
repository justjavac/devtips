---
title: 'Windows 防火墙：放行本地开发端口入站'
slug: win-firewall-allow-port
summary: '局域网内手机访问电脑开发服务器打不开？用命令行放行 TCP 端口。'
category: network-security
tools: []
toolVersion: 'Windows 10 / 11'
verifiedAt: 2026-04-29
publishedAt: 2026-04-29
tags: ['防火墙', '网络', '开发环境']
draft: true
---

## 操作

管理员 PowerShell 执行：

```powershell
New-NetFirewallRule -DisplayName "Dev Server 5173" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 5173
```

用完想清理掉：

```powershell
Remove-NetFirewallRule -DisplayName "Dev Server 5173"
```

## 注意事项

- 只给必要的开发端口放行，不要图省事关闭整个防火墙。
- 命令需管理员权限；只读查询规则（Get-NetFirewallRule）已实测可用。
