---
title: "PowerShell：参数类型、必传与开关"
slug: ps-params
summary: "param 块声明参数类型、[Parameter(Mandatory)] 强制必传、[switch] 开关。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-10-12
publishedAt: 2026-10-12
tags: [powershell, 入门, 函数]
draft: true
---

## 操作

```powershell
function Test-User {
  param(
    [Parameter(Mandatory = $true)]
    [string]$UserName,
    [switch]$VerboseMode,
    [int]$Age = 18
  )
  "user=$UserName age=$Age verbose=$VerboseMode"
}
Test-User -UserName 'alice' -VerboseMode
```

## 注意事项

- 必传参数没给时 PowerShell 会交互提示输入，加 `-ErrorAction Stop` 可改为报错。
- 已实测：本机带类型/默认值/开关调用均正常。
