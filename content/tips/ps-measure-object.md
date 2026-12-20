---
title: "PowerShell：Measure-Object 一行统计行数与总大小"
slug: ps-measure-object
summary: "Measure-Object 统计行数/总大小，配 Group-Object 做分组汇总。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-11-18
publishedAt: 2026-11-18
tags: [powershell, 统计, 效率]
draft: true
---

## 操作

```powershell
Get-Content app.log | Measure-Object -Line                    # 行数
Get-ChildItem -Recurse -File | Measure-Object Length -Sum     # 总字节数
Get-ChildItem *.log | Group-Object Extension -NoElement       # 按扩展名分组计数
```

## 注意事项

- `-Sum` 输出含 Sum / Count / Average / Maximum / Minimum，各取所需。
- `Get-Content` 把文件逐行读进内存，超大日志加 `-ReadCount 0` 或改用 .NET 流式读取。
- 已实测：对临时目录统计行数与总大小，结果与资源管理器属性一致。
