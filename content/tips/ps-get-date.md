---
title: "Get-Date：格式化时间的正确姿势"
slug: ps-get-date
summary: "Get-Date -Format 自定义时间格式，文件名时间戳、日志命名都用它。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-12-07
publishedAt: 2026-12-07
tags: [powershell, 时间, 效率]
draft: true
---

## 操作

```powershell
Get-Date -Format "yyyy-MM-dd HH:mm:ss"
Get-Date -Format "yyyyMMdd-HHmmss"     # 文件名安全格式
(Get-Date).AddDays(-7)                 # 7 天前
Get-Date -UFormat %s                   # Unix 时间戳
```

## 注意事项

- 格式串区分大小写：`MM` 是月、`mm` 是分、`HH` 是 24 小时制、`hh` 是 12 小时制——写错差 12 小时。
- 已实测：本机各格式输出正确。
