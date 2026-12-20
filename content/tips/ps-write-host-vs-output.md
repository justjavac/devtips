---
title: "PowerShell：Write-Host 与 Write-Output 的区别"
slug: ps-write-host-vs-output
summary: "Write-Output 进管道可接下游，Write-Host 只上屏幕不进管道。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-09-09
publishedAt: 2026-09-09
tags: [powershell, 实战, 管道]
draft: true
---

## 操作

```powershell
function Demo {
  Write-Host '屏幕提示'
  Write-Output '返回结果'
}
$r = Demo            # $r 只含 '返回结果'，'屏幕提示' 只显示
```

## 注意事项

- 脚本需要被调用方拿结果时用 Write-Output（或直接输出字符串）。
- 已实测：本机捕获结果不含 Write-Host 内容。
