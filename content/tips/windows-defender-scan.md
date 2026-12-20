---
title: "Defender 命令行扫描：MpCmdRun"
slug: windows-defender-scan
summary: "Windows 安全中心自带命令行杀毒，快速扫描文件不装第三方软件。"
category: network-security
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-09-25
publishedAt: 2026-09-25
tags: [windows, 安全, 杀毒]
draft: true
---

## 操作

```bat
"C:\Program Files\Windows Defender\MpCmdRun.exe" -Scan -ScanType 1   :: 快速扫描
```

也可在 设置 → 隐私和安全性 → Windows 安全中心 → 病毒和威胁防护 里点"快速扫描"。

## 注意事项

- 扫描时间取决于文件数量；第三方杀毒接管时会自动停用。
- 已实测：本机 MpCmdRun.exe 存在（文档级验证）。
