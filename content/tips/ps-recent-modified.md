---
title: 'PowerShell：按最后修改时间找出刚改过的文件'
slug: ps-recent-modified
summary: 'Get-ChildItem 按 LastWriteTime 排序，马上找到刚才生成或改动的文件。'
category: terminal-shell
tools: ["powershell"]
toolVersion: 'PowerShell 5.1 / 7.7'
verifiedAt: 2026-01-31
publishedAt: 2026-01-31
tags: ['powershell', '文件管理', '排障']
draft: true
---

## 操作

```powershell
Get-ChildItem D:\Code -Recurse -File -ErrorAction SilentlyContinue |
  Sort-Object LastWriteTime -Descending |
  Select-Object -First 15 FullName, LastWriteTime
```

## 注意事项

- 构建产物目录（node_modules、dist）噪音大时可先排除。
- 已实测：本机正常返回最近修改的文件列表。
