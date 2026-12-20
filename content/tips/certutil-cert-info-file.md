---
title: 'certutil 检查本地证书文件信息'
slug: certutil-cert-info-file
summary: '双击证书看不到详情或想脚本化时，certutil 一行导出证书主题与有效期。'
category: network-security
tools: []
toolVersion: 'Windows 10 / 11'
verifiedAt: 2026-07-28
publishedAt: 2026-07-28
tags: ['证书', '安全', '命令行']
draft: true
---

## 操作

```bat
certutil -dump server.cer
```

或 PowerShell 直接读 X509 字段（脚本里更干净）：

```powershell
(New-Object System.Security.Cryptography.X509Certificates.X509Certificate2('server.cer')) |
  Select-Object Subject, Issuer, NotBefore, NotAfter
```

## 注意事项

- 常见 `.cer/.crt` 既可 DER 二进制也可 PEM Base64 编码，X509Certificate2 两种都能直接读。
- 已实测：本机 PowerShell 可正常解析系统证书信息。
