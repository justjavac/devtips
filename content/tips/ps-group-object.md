---
title: "Group-Object 分组统计：按任意属性分桶计数"
slug: ps-group-object
summary: "Group-Object 按属性分组并计数，日志等级、文件类型分布秒出。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: [powershell, 统计, 效率]
draft: true
---

## 操作

```powershell
Get-ChildItem -File | Group-Object Extension | Sort-Object Count -Descending
Get-Content app.log | Group-Object { $_.Split(' ')[0] }     # 按行首单词分组
```

## 注意事项

- 分组键支持脚本块，灵活取日志级别、日期等任意片段。
- 已实测：本机按扩展名分组统计正常。
