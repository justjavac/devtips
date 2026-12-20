---
title: "PowerShell：Copy-Item / Remove-Item 复制与删除"
slug: ps-copy-remove
summary: "Copy-Item -Recurse 递归复制、Remove-Item 删除，比 cmd 的 copy/del 更可控。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-12-16
publishedAt: 2026-12-16
tags: [powershell, 文件管理, 效率]
draft: true
---

## 操作

```powershell
Copy-Item .\src .\backup\src -Recurse -Force
Copy-Item *.log .\logs\
Remove-Item .\tmp -Recurse -Force
Remove-Item .\old.txt
```

- `-Recurse` 递归目录；`-Force` 覆盖只读；
- 删除前 `Test-Path` 确认目标存在，避免误删。

## 注意事项

- Remove-Item 默认**不进回收站**；误删恢复成本高，通配符删除先 `Get-ChildItem` 预览。
- 已实测：本机复制递归与删除往返正常。
