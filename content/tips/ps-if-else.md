---
title: "PowerShell：if / elseif / else 分支"
slug: ps-if-else
summary: "PowerShell 的 if 支持分支、elseif 与当表达式用，赋值一步到位。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-10-11
publishedAt: 2026-10-11
tags: [powershell, 入门, 语法]
draft: true
---

## 操作

```powershell
$env_name = if ($IsLinux) { 'linux' } elseif ($env:OS -eq 'Windows_NT') { 'win' } else { 'other' }
if ($n -gt 10) { "大" } else { "小" }
```

注意：PowerShell 的 `&&` / `||` 在 7 之前**不是**条件与或非，条件判断用 `-and` `-or`。

## 注意事项

- `if (...)` 赋值当表达式用很省行数，可读性也好。
- 已实测：本机各分支求值正确。
