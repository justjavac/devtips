---
title: '上下文：给 AI 看表格数据先限制前 20 行 + 列统计'
slug: context-large-table-truncation
summary: 'CSV 别整个塞进对话，先给表头、前 20 行、总行数和字段取值分布。'
category: prompting
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-08-20
publishedAt: 2026-08-20
tags: ['prompt', 'CSV', '上下文']
draft: true
---

## 操作

PowerShell 一行提取 CSV 概况：

```powershell
$rows = Import-Csv data.csv
"总行数：$($rows.Count)，列名：$($rows[0].PSObject.Properties.Name -join ', ')"
$rows | Select-Object -First 20 | ConvertTo-Csv -NoTypeInformation
```

把这两段结果贴给 AI 让它写解析脚本，然后在你本地跑全量。

## 注意事项

- 同时让它写"防御脏数据"逻辑（空行、多余空格、千分位逗号）。
- 已实测：`Import-Csv` + `ConvertTo-Csv` 在本机 PowerShell 正常执行。
