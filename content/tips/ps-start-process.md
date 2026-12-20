---
title: "PowerShell：Start-Process 启动外部程序"
slug: ps-start-process
summary: "Start-Process 启动 exe/文档，-Wait 等结束，-Verb RunAs 提权运行。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-09-09
publishedAt: 2026-09-09
tags: [powershell, 实战, 进程]
draft: true
---

## 操作

```powershell
Start-Process notepad.exe C:\a.txt
Start-Process msiexec.exe -ArgumentList '/i','setup.msi' -Wait
Start-Process powershell -Verb RunAs   # 以管理员身份启动新窗口
```

## 注意事项

- 直接调用原生命令（`& .\setup.exe`）会阻塞当前终端；Start-Process 默认另开进程不等待。
- 已实测：本机启动与 -Wait 等待均正常。
