---
title: 'PowerShell：把 PATH 拆成一行一条方便排查'
slug: ps-env-path-split-view
summary: '把一长串 PATH 按分号拆成列表输出，目录顺序和无效路径一眼可见。'
category: terminal-shell
tools: ["powershell"]
toolVersion: 'PowerShell 5.1 / 7.7'
verifiedAt: 2026-08-26
publishedAt: 2026-08-26
tags: ['powershell', '环境变量', '排障']
draft: true
---

## 操作

```powershell
$env:Path -split ';' | Where-Object { $_ } | ForEach-Object {
  $exists = Test-Path $_
  [PSCustomObject]@{ Path = $_; Exists = $exists }
} | Format-Table -AutoSize
```

输出里 `Exists: False` 的条目就是 PATH 里的"僵尸路径"，可以清理掉让命令查找更干净。

## 注意事项

- 这里看到的是当前会话合并后的 PATH（系统 + 用户）。
- 已实测：本机正常输出并标出失效路径。
