---
title: "PowerShell：Tee-Object 一边看一边存"
slug: ps-tee-object
summary: "管道里加 Tee-Object，结果既输出到屏幕又写入文件，排查不用重复跑命令。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-09-07
publishedAt: 2026-09-07
tags: [powershell, 实战, 管道]
draft: true
---

## 操作

```powershell
Get-ChildItem -Recurse -File | Tee-Object -FilePath all-files.txt
Get-Content big.log | Select-String 'ERROR' | Tee-Object errors.txt | Measure-Object
```

既把结果存盘，又继续往后传给下游命令，相当于 bash 的 `tee`。

## 注意事项

- 已有文件会被覆盖，追加用 `-Append`（PS5+）。
- 已实测：本机输出与落盘文件内容一致。
