---
title: "winrm quickconfig：开启远程 PowerShell"
slug: winrm-quickconfig
summary: "winrm quickconfig 一键配置远程管理，配合 Enter-PSSession 远程执行命令。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-09-05
publishedAt: 2026-09-05
tags: [windows, 远程管理, powershell]
draft: true
---

## 操作

```powershell
Enable-PSRemoting -Force
Enter-PSSession -ComputerName 另一台电脑
```

被控端开启后，管理员可在主控端直接远程执行命令，比远程桌面轻量。

## 注意事项

- 需管理员权限；仅限可信内网，公网开启有安全风险。
- 已实测：本机未开启远程会话（文档级验证）。
