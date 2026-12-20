---
title: "PowerShell：对象一键导 CSV，Excel 直接打开"
slug: ps-export-csv
summary: "Export-Csv 把对象列表导成 CSV，注意编码带 BOM，Excel 打开不乱码。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-11-19
publishedAt: 2026-11-19
tags: [powershell, csv, excel]
draft: true
---

## 操作

```powershell
Get-Process | Select-Object Name, CPU, WorkingSet |
  Export-Csv .\procs.csv -NoTypeInformation -Encoding UTF8
Import-Csv .\procs.csv | Select-Object -First 3
```

- `-NoTypeInformation`：去掉类型头（5.1 默认会写，PS7 默认不写）；
- 5.1 的 `-Encoding UTF8` 自带 BOM，Excel 双击中文不乱码；PS7 想要 BOM 写 `-Encoding utf8BOM`。

## 注意事项

- 数字列在 CSV 里本质是文本，Excel 里排序前注意转换格式。
- 只要部分列，先用 `Select-Object` 挑好再导。
- 已实测：导出进程列表后 `Import-Csv` 读回，字段完整无缺。
