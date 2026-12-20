---
title: "PowerShell：ConvertTo-Json 一行把对象变 JSON"
slug: ps-convert-json
summary: "ConvertTo-Json/From-Json 互转对象与 JSON，调 API 拼请求体不再手写字符串。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-11-19
publishedAt: 2026-11-19
tags: [powershell, json, api]
---

## 操作

```powershell
@{name='devtips'; tags=@('git','ps')} | ConvertTo-Json -Compress
'{"a":1}' | ConvertFrom-Json | Select-Object -Expand a
Invoke-RestMethod https://api.github.com/users/justjavac | ConvertTo-Json -Depth 3
```

- `-Compress` 单行输出（默认带缩进）；
- `-Depth` 控制嵌套层数，默认只有 2 层，深层数据记得加大；
- 调 REST API 优先 `Invoke-RestMethod`，响应自动解析成对象。

## 注意事项

- `ConvertFrom-Json -AsHashtable` 是 PS7 特性，5.1 用 `Select-Object -Expand` 取字段。
- 日期会被转成 .NET DateTime，序列化格式与 JavaScript 有差异。
- 已实测：本机 5.1 / 7.7 下对象互转正常，GitHub API 请求成功返回 JSON。
