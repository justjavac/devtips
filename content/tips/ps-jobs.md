---
title: "PowerShell：Start-Job 后台执行"
slug: ps-jobs
summary: "Start-Job 把任务丢后台，Receive-Job 取结果，脚本不等长任务阻塞。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-10-14
publishedAt: 2026-10-14
tags: [powershell, 进阶, 并发]
draft: true
---

## 操作

```powershell
$job = Start-Job { Get-ChildItem C:\ -Recurse -File -ErrorAction SilentlyContinue }
Receive-Job $job -Wait -AutoRemoveJob   # 等结束并取结果、自动清理
```

## 注意事项

- 后台任务是独立进程：传外部变量要写 `$using:变量名`。
- 短平快并发更推荐 PS7 的 `ForEach-Object -Parallel`。
- 已实测：本机后台任务取回结果正常。
