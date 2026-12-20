---
title: "PowerShell：函数定义与返回值"
slug: ps-functions
summary: "function 关键字定义函数，参数直接空格传，输出值自动作为返回。"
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
function Get-Greeting {
  param([string]$Name = 'World')
  "Hello, $Name"
}
Get-Greeting 'DevTips'     # Hello, DevTips
Get-Greeting               # Hello, World
```

## 注意事项

- 调用函数**不用括号**：`Get-Greeting 'DevTips'` 而不是 `Get-Greeting('DevTips')`。
- 已实测：本机带默认值调用与传参调用均正常。
