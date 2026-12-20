---
title: "PowerShell：数组基础，索引、切片与遍历"
slug: ps-arrays
summary: "数组用逗号声明、方括号取元素，-1 取最后一个，.. 切片。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-10-10
publishedAt: 2026-10-10
tags: [powershell, 入门, 数组]
---

## 操作

```powershell
$a = @('a', 'b', 'c')
$a[0]        # a
$a[-1]       # c（倒数第一个）
$a[0..1]     # 切片：a, b
$a.Count     # 3
```

## 注意事项

- 单元素数组用 `@(...)` 强制数组形态，管道结果可能拆成标量。
- 已实测：本机索引与切片输出正确。
