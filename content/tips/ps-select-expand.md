---
title: "Select-Object -ExpandProperty 与 -Property 的区别"
slug: ps-select-expand
summary: "ExpandProperty 展开成纯值列表，Property 保留带列名的对象，管道里差别很大。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: [powershell, 入门, 语法]
draft: true
---

## 操作

```powershell
Get-Process | Select-Object -ExpandProperty Name     # 输出一列名字符串
Get-Process | Select-Object Name                     # 输出带 Name 列的对象
(Get-Process | Select-Object -First 1 -ExpandProperty Name).GetType()   # String
```

## 注意事项

- 后续命令只想要字符串时用 `-ExpandProperty`，否则拿到的是对象还得再取属性。
- 已实测：本机两种输出类型符合预期。
