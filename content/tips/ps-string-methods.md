---
title: "PowerShell：字符串方法随手用"
slug: ps-string-methods
summary: "ToUpper/Replace/Substring/Trim 等 .NET 字符串方法直接在 PS 里用。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-10-09
publishedAt: 2026-10-09
tags: [powershell, 入门]
---

## 操作

```powershell
"dev tips".ToUpper()          # DEV TIPS
"hello world".Replace("world", "ps")
"  pad  ".Trim()
"file.txt".Split(".")[-1]     # 取扩展名 txt
"a,b,c" -split ","            # 运算符版拆分
"ps" -join "-"                # 连接
```

## 注意事项

- `-split` / `-join` / `-replace` 是 PS 运算符，比 .NET 方法更惯用。
- 已实测：本机各方法输出正确。
