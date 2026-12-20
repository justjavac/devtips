---
title: "PowerShell：Get-Counter 实时采样 CPU 占用"
slug: ps-get-counter
summary: "Get-Counter 按秒采样性能计数器，一行看总 CPU，一行抓进程瞬时占用。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-11-23
publishedAt: 2026-11-23
tags: [powershell, 性能, 监控]
draft: true
---

## 操作

```powershell
# 每秒采一次总 CPU，连采 5 次
Get-Counter '\Processor(_Total)\% Processor Time' -SampleInterval 1 -MaxSamples 5
# 抓所有进程的瞬时 CPU 并排序
Get-Counter '\Process(*)\% Processor Time' -MaxSamples 1 |
  Select-Object -Expand CounterSamples |
  Sort-Object CookedValue -Descending | Select-Object -First 5
```

## 注意事项

- 计数器路径在中文系统同样用英文写法，通用。
- `CookedValue` 是算好的百分比，`RawValue` 是原始计数，别看错列。
- 已实测：本机采样正常返回百分比数值。
