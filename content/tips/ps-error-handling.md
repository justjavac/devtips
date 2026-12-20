---
title: "PowerShell：try / catch 错误处理"
slug: ps-error-handling
summary: "try 包住危险操作、catch 捕获异常，ErrorAction Stop 把错误变成可捕获。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-10-12
publishedAt: 2026-10-12
tags: [powershell, 入门, 排障]
---

## 操作

```powershell
try {
  Get-Content .\missing.txt -ErrorAction Stop
}
catch {
  "捕获异常：$($_.Exception.Message)"
}
finally {
  '无论成败都执行'
}
```

## 注意事项

- 很多 cmdlet 默认是**非终止错误**，不加 `-ErrorAction Stop` 不会进 catch。
- 脚本级用 `$ErrorActionPreference = 'Stop'` 统一收紧。
- 已实测：本机捕获缺失文件异常并输出消息。
