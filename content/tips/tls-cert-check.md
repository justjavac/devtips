---
title: "PowerShell 查 HTTPS 证书有效期"
slug: tls-cert-check
summary: "SslStream 连目标 443 端口读证书，到期时间、颁发者一目了然。"
category: network-security
tools: []
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-12-19
publishedAt: 2026-12-19
tags: [powershell, 证书, 安全]
draft: true
---

## 操作

```powershell
$tcp = New-Object System.Net.Sockets.TcpClient('github.com', 443)
$ssl = New-Object System.Net.Security.SslStream($tcp.GetStream(), $false, { $true })
$ssl.AuthenticateAsClient('github.com')
$cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($ssl.RemoteCertificate)
"到期：$($cert.NotAfter)  颁发者：$($cert.Issuer)"
$ssl.Dispose(); $tcp.Close()
```

## 注意事项

- 证书快到期是 HTTPS 报错的常见根因，巡检脚本可定期跑这个。
- 已实测：本机对 github.com 正常读出证书信息。
