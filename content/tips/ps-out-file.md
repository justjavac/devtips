---
title: "PowerShell：Out-File 与 > 重定向的区别"
slug: ps-out-file
summary: "Out-File 指定编码与宽度，> 只是快捷重定向，Unicode 日志不乱码。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-09-08
publishedAt: 2026-09-08
tags: [powershell, 实战, 文件管理]
draft: true
---

## 操作

```powershell
Get-Process | Out-File procs.txt -Encoding UTF8
Get-Content log.txt | Out-File copy.txt -Encoding UTF8
Get-Process > procs.txt          # 默认编码，可能乱码或 UTF-16
```

## 注意事项

- PowerShell 的 `>` 本质是 Out-File 的别名形式，5.1 默认输出 UTF-16 或带 BOM，给原生命令传参要留意编码。
- 已实测：本机 Out-File UTF8 输出正常。
