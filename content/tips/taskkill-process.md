---
title: "taskkill：按 PID 或进程名结束任务"
slug: taskkill-process
summary: "taskkill /pid 或 /im 结束进程，/f 强制，/t 连带子进程。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-12-15
publishedAt: 2026-12-15
tags: [windows, 进程, 排障]
draft: true
---

## 操作

```bat
taskkill /pid 1234 /f /t
taskkill /im notepad.exe /f
```

- `/pid` 按进程 ID；`/im` 按映像名（可带通配符）；
- `/f` 强制结束（可能丢未保存数据）；`/t` 连子进程一起杀。

## 注意事项

- 结束后想确认进程消失，配合 `tasklist /fi "pid eq 1234"` 复查。
- 已实测：本机临时进程 taskkill /pid /f 结束正常。
