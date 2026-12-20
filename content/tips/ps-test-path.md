---
title: "PowerShell：Test-Path 判断文件是否存在"
slug: ps-test-path
summary: "Test-Path 返回布尔值，-PathType 区分文件和目录，脚本前置检查必备。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-09-06
publishedAt: 2026-09-06
tags: [powershell, 实战, 文件管理]
---

## 操作

```powershell
Test-Path C:\logs                       # 存在即 True
Test-Path C:\logs -PathType Container   # 必须是目录
Test-Path C:\a.txt -PathType Leaf       # 必须是文件
if (-not (Test-Path $out)) { New-Item -ItemType Directory $out }
```

## 注意事项

- 支持通配符，但检查固定路径时别带 `*`，避免误判。
- 已实测：本机判断目录/文件均返回正确布尔值。
