---
title: "PowerShell：Import-Csv 过滤与汇总"
slug: ps-import-csv
summary: "Import-Csv 读表格成对象，Where 筛选 + Measure 求和，不用开 Excel。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-09-08
publishedAt: 2026-09-08
tags: [powershell, 实战, csv]
draft: true
---

## 操作

```powershell
Import-Csv sales.csv | Where-Object { $_.Region -eq '华北' } |
  Measure-Object -Property Amount -Sum
```

- 列名直接当属性访问；导出用 `Export-Csv -NoTypeInformation -Encoding UTF8`。
- 数字列记得 `[double]$_.Amount` 转换后再算。

## 注意事项

- 5.1 的 Export-Csv UTF8 自带 BOM，Excel 打开中文不乱码。
- 已实测：本机导入-筛选-求和结果正确。
