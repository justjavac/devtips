---
title: "PowerShell：ConvertTo-Html 把数据变成网页报表"
slug: ps-convert-html
summary: "对象列表 | ConvertTo-Html 直接生成 HTML 表格，运维巡检报表零前端。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-09-07
publishedAt: 2026-09-07
tags: [powershell, 实战, 报表]
draft: true
---

## 操作

```powershell
Get-Process | Sort-Object WorkingSet -Descending |
  Select-Object -First 10 Name, CPU, WorkingSet |
  ConvertTo-Html -Title 'Top 10 内存进程' -Head '<style>body{font-family:sans-serif}</style>' |
  Set-Content top.html
```

浏览器打开 top.html 就是一张带标题的表格。

## 注意事项

- 注意属性值里的 `<`/`>` 会被转义，安全。
- 已实测：本机生成的 HTML 表格正常渲染。
