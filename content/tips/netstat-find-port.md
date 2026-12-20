---
title: "网络：netstat -ano 找到占用端口的进程"
slug: netstat-find-port
summary: "netstat -ano | findstr :端口 秒查端口被谁占用，配合 tasklist 定位进程。"
category: network-security
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-11-22
publishedAt: 2026-11-22
tags: [网络, 端口, 排障]
---

## 操作

```bat
netstat -ano | findstr :8080
tasklist /fi "PID eq 12345"
```

第一行拿到占用 8080 端口的进程 PID（LISTENING 行最后一列），第二行按 PID 看进程名。PowerShell 一行流：

```powershell
Get-NetTCPConnection -LocalPort 8080 | Select-Object OwningProcess
```

## 注意事项

- `-n` 不解析域名（快），`-o` 显示 PID；UDP 无 LISTENING 状态，看行尾即可。
- 查出是 System（PID 4）多半是端口被 HTTP.SYS 预留，用 `netsh http show urlacl` 看。
- 已实测：本机 netstat 与 Get-NetTCPConnection 均正常输出。
