---
title: "winver / ver / Get-ComputerInfo：查系统版本三件套"
slug: winver-ver
summary: "winver 看版本号，ver 看内部版本，Get-ComputerInfo 看全套系统信息。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-12-05
publishedAt: 2026-12-05
tags: [windows, 系统信息, 版本]
draft: true
---

## 操作

```bat
winver          :: 弹窗显示 Windows 版本（如 23H2）
ver             :: cmd 一行显示内部版本号
```

```powershell
Get-ComputerInfo | Select-Object OsName, OsVersion, OsBuildNumber
```

## 注意事项

- winver 弹窗适合截图；ver 适合脚本里判断版本。
- 已实测：本机 `ver` 输出 10.0.26300，Get-ComputerInfo 返回完整信息。
