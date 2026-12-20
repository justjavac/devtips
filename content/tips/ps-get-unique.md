---
title: "PowerShell：Get-Unique 与排序去重"
slug: ps-get-unique
summary: "Get-Unique 对排序后的输入去重，配合 Sort-Object 一秒去重列表。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-09-06
publishedAt: 2026-09-06
tags: [powershell, 实战, 效率]
draft: true
---

## 操作

```powershell
@('a', 'b', 'a', 'c') | Sort-Object | Get-Unique
Get-Content names.txt | Sort-Object | Get-Unique | Set-Content uniq.txt
```

- 注意 Get-Unique **只去除相邻重复**，所以必须先排序；
- 不去重的替代：`@(...).Select-Object -Unique`（保留原顺序）。

## 注意事项

- 未排序直接用 Get-Unique 会漏掉不相邻的重复项。
- 已实测：本机排序去重结果正确。
