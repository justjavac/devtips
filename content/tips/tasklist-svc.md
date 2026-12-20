---
title: "tasklist /svc：看 svchost 里到底跑了哪些服务"
slug: tasklist-svc
summary: "tasklist /svc 列出每个 svchost 进程承载的服务，一眼看穿服务宿主。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-11-23
publishedAt: 2026-11-23
tags: [windows, 服务, 进程]
draft: true
---

## 操作

```bat
tasklist /svc
tasklist /svc /fi "imagename eq svchost.exe"
```

满屏的 svchost.exe 分不清谁是谁？`/svc` 把每个进程里承载的服务名列出来——哪个服务卡死要处理哪个，先看清楚再动手。PowerShell 等价：

```powershell
Get-Service | Where-Object Status -eq 'Running'
```

## 注意事项

- 结束一个 svchost 会连带杀掉里面所有服务，确认服务名再操作。
- 配合 `sc query 服务名` 查看具体服务状态与依赖。
- 已实测：本机 `tasklist /svc` 正常列出服务宿主对应关系。
