---
title: 'PowerShell：批量生成 UUID 与命名临时文件'
slug: ps-guid-batch-generate
summary: '[guid]::NewGuid() 生成不重复标识，脚本造测试文件、批量建临时目录神器。'
category: terminal-shell
tools: ["powershell"]
toolVersion: 'PowerShell 5.1 / 7.7'
verifiedAt: 2026-07-29
publishedAt: 2026-07-29
tags: ['powershell', '效率', '脚本']
draft: true
---

## 操作

```powershell
[guid]::NewGuid()                        # 单个 GUID
1..5 | ForEach-Object { [guid]::NewGuid().ToString('N') }   # 无连字符格式
New-Item -ItemType Directory -Name ([guid]::NewGuid().ToString('N')) -Path $env:TEMP
```

## 注意事项

- 去掉连字符可拼 `.ToString('N')`，带大括号用 `'B'`。
- 已实测：本机生成 5 个互不相同的 ID。
