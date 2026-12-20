---
title: "Get-Content -Wait：实时追踪日志"
slug: get-content-wait
summary: "Get-Content -Wait 像 tail -f 一样追日志，-Tail 先看最后 N 行。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-12-02
publishedAt: 2026-12-02
tags: [powershell, 日志, 排障]
draft: true
---

## 操作

```powershell
Get-Content app.log -Wait -Tail 20
```

先看最后 20 行，然后挂住实时输出新增内容——Windows 上的 `tail -f`。`Ctrl + C` 停止。

## 注意事项

- 日志被进程独占锁定时可能读不到，可加 `-ReadCount` 调整读取缓冲。
- 已实测：本机对测试日志追加内容，`-Wait` 实时捕获新增行。
