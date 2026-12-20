---
title: "certutil -hashfile：系统自带的文件哈希工具"
slug: certutil-hash
summary: "certutil -hashfile 文件 SHA256 算哈希，不装任何工具校验下载完整性。"
category: network-security
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-11-24
publishedAt: 2026-11-24
tags: [windows, 哈希, 安全]
draft: true
---

## 操作

```bat
certutil -hashfile setup.exe SHA256
certutil -hashfile big.iso MD5
```

官网给的 SHA256 往这一对比，下载有没有被篡改、有没有下坏立刻知道。支持 MD5、SHA1、SHA256、SHA512 等算法。

## 注意事项

- 输出第二行是哈希值（空格分组显示），对比时忽略空格与大小写。
- PowerShell 里更顺手的是 `Get-FileHash`（默认 SHA256）。
- 已实测：本机对临时文件计算 SHA256，与 .NET 计算结果一致。
