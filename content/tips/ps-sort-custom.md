---
title: "Sort-Object 自定义排序：-Property 脚本块"
slug: ps-sort-custom
summary: "Sort-Object 的属性写脚本块，数字列按数值排、嵌套字段也能排。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: [powershell, 效率]
draft: true
---

## 操作

```powershell
Get-ChildItem -File | Sort-Object { $_.Length } -Descending      # 按字节大小
Get-ChildItem -File | Sort-Object { [int]($_.BaseName -replace '\D','') }   # 文件名里的数字按数值排
```

## 注意事项

- 默认按字符串字典序排，`[int]` 转换后才是数值序（file2 在 file10 前）。
- 已实测：本机数值排序输出正确。
