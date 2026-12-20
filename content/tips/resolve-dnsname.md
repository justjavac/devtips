---
title: "Resolve-DnsName：PowerShell 查 DNS"
slug: resolve-dnsname
summary: "Resolve-DnsName 直接返回 IP 对象，不用解析 nslookup 文本。"
category: network-security
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-09-24
publishedAt: 2026-09-24
tags: [powershell, dns, 排障]
draft: true
---

## 操作

```powershell
Resolve-DnsName github.com -Type A
Resolve-DnsName github.com -Server 1.1.1.1
```

## 注意事项

- 返回的 `IPAddress` 字段可直接传给 `Test-NetConnection`。
- 已实测：本机正常返回解析结果。
