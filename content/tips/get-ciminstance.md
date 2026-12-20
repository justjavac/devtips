---
title: "Get-CimInstance：PowerShell 查硬件信息"
slug: get-ciminstance
summary: "Get-CimInstance 替代老 wmic，查 CPU、主板、BIOS、内存条型号。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-10-31
publishedAt: 2026-10-31
tags: [powershell, 硬件, 系统信息]
draft: true
---

## 操作

```powershell
Get-CimInstance Win32_Processor | Select-Object Name
Get-CimInstance Win32_BaseBoard | Select-Object Manufacturer, Product
Get-CimInstance Win32_BIOS | Select-Object SMBIOSBIOSVersion
Get-CimInstance Win32_PhysicalMemory | Select-Object Capacity, Speed
```

## 注意事项

- `wmic` 已弃用，新脚本统一用 `Get-CimInstance`。
- 已实测：本机 CPU/主板/BIOS/内存查询正常返回。
