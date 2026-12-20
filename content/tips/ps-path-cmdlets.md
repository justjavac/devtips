---
title: "PowerShell：路径处理三件套 Join / Split / Resolve"
slug: ps-path-cmdlets
summary: "Join-Path 拼路径、Split-Path 拆目录、Resolve-Path 解析绝对路径，不写手拼字符串。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-09-06
publishedAt: 2026-09-06
tags: [powershell, 实战, 文件管理]
draft: true
---

## 操作

```powershell
Join-Path $env:USERPROFILE 'docs\a.txt'   # 拼路径（自动处理反斜杠）
Split-Path 'C:\a\b.txt' -Parent           # 取目录部分
Split-Path 'C:\a\b.txt' -Leaf             # 取文件名 b.txt
Resolve-Path .\src                        # 相对路径转绝对路径
```

## 注意事项

- 手动拼路径时末尾多一个 `\` 是常见 bug，Join-Path 自动规避。
- 已实测：本机三条命令输出正确。
