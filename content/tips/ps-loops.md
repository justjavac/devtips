---
title: "PowerShell：for / foreach / while 循环"
slug: ps-loops
summary: "for 数字循环、foreach 遍历集合、while 条件循环，continue/break 控制。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-10-11
publishedAt: 2026-10-11
tags: [powershell, 入门, 循环]
draft: true
---

## 操作

```powershell
for ($i = 0; $i -lt 3; $i++) { $i }
@('a','b') | ForEach-Object { $_.ToUpper() }
foreach ($x in @('a','b')) { $x }
$i = 0; while ($i -lt 3) { $i++ }
```

- 管道里用 `ForEach-Object`（或 `%`），自带 `$_` 当前项；
- 语句块里用 `foreach (...)`，性能略好。

## 注意事项

- 循环内跳过用 `continue`，跳出用 `break`。
- 已实测：本机三种循环均正常执行。
