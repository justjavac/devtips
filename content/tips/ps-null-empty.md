---
title: "PowerShell：空值与 $null 判断"
slug: ps-null-empty
summary: "$null、空字符串、空数组不是一回事，判空与判 IsNullOrWhiteSpace。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-10-13
publishedAt: 2026-10-13
tags: [powershell, 入门, 语法]
---

## 操作

```powershell
$null -eq $x                            # 严格判 $null
[string]::IsNullOrWhiteSpace($s)        # 空或纯空白
$s -eq ''                               # 空字符串
```

- 判空统一把 `$null` 放左边：`$null -eq $value`；
- 空数组：`-not $arr` 或 `$arr.Count -eq 0`。

## 注意事项

- `$null` 放右边遇到集合展开可能得到多个结果，养成左置习惯。
- 已实测：本机各判空输出正确。
