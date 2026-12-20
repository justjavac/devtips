---
title: "PowerShell：Get-Member 看对象有哪些属性和方法"
slug: ps-get-member
summary: "任何输出 | Get-Member 列出对象的属性与方法，写脚本前先看它。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-10-08
publishedAt: 2026-10-08
tags: [powershell, 入门]
draft: true
---

## 操作

```powershell
Get-Process | Get-Member            # 看进程对象有什么
Get-Date | Get-Member -MemberType Property   # 只看属性
"hello" | Get-Member -MemberType Method      # 字符串有哪些方法
```

## 注意事项

- 属性名写错不报错只出空白——先 Get-Member 确认名字。
- 方法可直接用：`"a,b" -split ","`、`(Get-Date).AddDays(1)`。
- 已实测：本机输出正常。
