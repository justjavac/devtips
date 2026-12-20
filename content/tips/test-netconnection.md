---
title: "网络：Test-NetConnection 测端口通不通"
slug: test-netconnection
summary: "Test-NetConnection 测 TCP 连通性，-Port 指定端口，比 ping 更接近真相。"
category: network-security
tools: []
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-11-22
publishedAt: 2026-11-22
tags: [网络, powershell, 排障]
---

## 操作

```powershell
Test-NetConnection example.com -Port 443
Test-NetConnection 192.168.1.10 -Port 22 -InformationLevel Quiet   # 只回 True/False
```

ping 通不代表端口通（防火墙常只拦端口）。这个直接测 TCP 握手；脚本里用 `-InformationLevel Quiet` 拿布尔值做判断。

## 注意事项

- 需要 PowerShell 4+（Win 8 / Server 2012 起自带）。
- 输出里 `TcpTestSucceeded` 才是端口结果，`PingSucceeded` 只是附带。
- 已实测：本机对 443 端口测试正常返回，Quiet 模式返回布尔值。
