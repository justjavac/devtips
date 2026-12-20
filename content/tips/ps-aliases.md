---
title: "PowerShell：别名速查，ls / cd / cat 都能用"
slug: ps-aliases
summary: "PowerShell 内置 ls/cat/cd 等别名，写脚本用全名，交互随便敲。"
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
ls            # Get-ChildItem
cat file.txt  # Get-Content
cd / pwd      # Set-Location / 当前位置
man / help    # Get-Help
echo / write  # Write-Output
del / rm      # Remove-Item
```

## 注意事项

- 写脚本建议用完整命令名（可读性），交互随便敲别名。
- `Get-Alias` 可查任意别名对应的真实命令。
- 已实测：本机常用别名均可执行。
