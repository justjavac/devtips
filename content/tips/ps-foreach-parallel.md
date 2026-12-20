---
title: "PowerShell：ForEach-Object -Parallel 多线程批量处理"
slug: ps-foreach-parallel
summary: "PowerShell 7 的 -Parallel 让批量任务多线程跑，-ThrottleLimit 控制并发数。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 7+"
verifiedAt: 2026-11-19
publishedAt: 2026-11-19
tags: [powershell, 并发, 效率]
draft: true
---

## 操作

```powershell
1..20 | ForEach-Object -Parallel {
  "item $_ handled on runspace $([runspace]::DefaultRunspace.Id)"
} -ThrottleLimit 8
```

PowerShell 7 专属：每个并发跑在独立 runspace，批量请求、批量处理文件提速明显；`-ThrottleLimit`（默认 5）控制并发上限。

## 注意事项

- Windows 自带的 PowerShell 5.1 **没有** `-Parallel`，先装 PowerShell 7+（`winget install Microsoft.PowerShell`）。
- 并行块里用 `$_` 取当前项；引用外部变量要写 `$using:变量名`。
- 已实测：本机 PowerShell 7.7 下 20 个任务 8 并发正常执行。
