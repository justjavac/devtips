---
title: "PowerShell：数组成员方法与 -in 运算符"
slug: ps-array-methods
summary: "数组 -join 拼接、-contains 判断成员，.ForEach() 直接对元素操作。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-10-10
publishedAt: 2026-10-10
tags: [powershell, 入门, 数组]
draft: true
---

## 操作

```powershell
$a = @('a', 'b', 'c')
$a -join ', '              # a, b, c
'a' -in $a                 # True
$a.Contains('b')           # True（与 -contains 等价）
$a.ForEach({ $_.ToUpper() })   # A, B, C（PS4+）
```

## 注意事项

- `-join` 拼字符串最顺手，避免手工循环累加。
- 已实测：本机各方法输出正确。
