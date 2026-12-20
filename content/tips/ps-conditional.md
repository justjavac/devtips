---
title: "PowerShell：条件与短路写法"
slug: ps-conditional
summary: "and/or/not 替代 && || !，三元用 if 当表达式，$null 判断放左边。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-12-09
publishedAt: 2026-12-09
tags: [powershell, 进阶]
draft: true
---

## 操作

```powershell
$a -and $b          # 与
$a -or $b           # 或
-not $a             # 非
($x > 5) ? '大' : '小'     # PS7 三元
if ($x -gt 5) { '大' } else { '小' }   # 5.1 也能当表达式用
$null -eq $value    # 判空，$value 放右边
```

## 注意事项

- PowerShell 的运算符是 `-and` `-or` `-not`，不是 `&&` `||`（PS7 管道里才有 `&&`）。
- 判空统一写 `$null -eq xxx`，避免把 $null 放右边被集合展开坑到。
- 已实测：本机各表达式求值正确。
