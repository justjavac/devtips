---
title: "PowerShell：Get-ScheduledTask 查看与管理计划任务"
slug: ps-scheduled-tasks
summary: "Get-ScheduledTask 列计划任务并按状态筛选，禁用/启用一行搞定。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-11-25
publishedAt: 2026-11-25
tags: [powershell, 计划任务, 系统管理]
draft: true
---

## 操作

```powershell
Get-ScheduledTask | Where-Object State -eq 'Ready' |
  Select-Object TaskName, TaskPath
Get-ScheduledTask -TaskName "任务名" | Disable-ScheduledTask
Get-ScheduledTask -TaskName "任务名" | Enable-ScheduledTask
```

比在 taskschd.msc 里翻树快，脚本里还能批量处理。

## 注意事项

- 禁用/启用需要对应权限；系统任务建议先 `Export-ScheduledTask` 备份。
- `Get-ScheduledTaskInfo` 查看上次运行结果与下次运行时间。
- 已实测：本机任务列表与状态筛选正常输出。
