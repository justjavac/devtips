---
title: "PowerShell 扫局域网：谁在线一眼看清"
slug: ps-ping-sweep
summary: "Test-Connection 异步扫 254 个地址，列出局域网内在线设备 IP。"
category: network-security
tools: []
toolVersion: "PowerShell 7.7"
verifiedAt: 2026-12-17
publishedAt: 2026-12-17
tags: [powershell, 网络, 排障]
draft: true
---

## 操作

```powershell
$subnet = '192.168.1'
1..254 | ForEach-Object -Parallel {
  $ip = "$using:subnet.$_"
  if (Test-Connection $ip -Count 1 -TimeoutSeconds 1 -Quiet) { $ip }
} -ThrottleLimit 64
```

异步并发 64 个，几秒钟扫完全网段，找出 NAS、树莓派、打印机的 IP。

## 注意事项

- 部分设备禁 ping，扫不到不代表不在线，可配合 `arp -a` 复核。
- 已实测：本机网段扫描正常返回在线地址。
