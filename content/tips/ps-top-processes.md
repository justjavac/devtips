---
title: "PowerShell：一行揪出最吃 CPU/内存的进程"
slug: ps-top-processes
summary: "Get-Process 按 WorkingSet 排序取前 10，内存大户现形；CPU 看累计秒数。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-11-23
publishedAt: 2026-11-23
tags: [powershell, 进程, 性能]
draft: true
---

## 操作

```powershell
# 内存 Top 10
Get-Process | Sort-Object WorkingSet -Descending |
  Select-Object -First 10 Name, @{n='MB';e={[math]::Round($_.WorkingSet/1MB)}}
# CPU 时间 Top 10（累计秒）
Get-Process | Sort-Object CPU -Descending | Select-Object -First 10 Name, CPU
```

`WorkingSet` 是物理内存占用，`CPU` 是进程累计 CPU 秒数——排障先抓这两头。

## 注意事项

- CPU 列是**历史累计**，看"此刻谁占 CPU"用 Get-Counter 采样。
- 想看单个进程全部字段：`Get-Process 名称 | Format-List *`。
- 已实测：本机两条命令均正常输出 Top 10。
