---
title: "PowerShell：-match 正则匹配与自动捕获"
slug: ps-regex-match
summary: "-match 正则判断真假并自动填充 $Matches，分组直接提取内容。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-10-13
publishedAt: 2026-10-13
tags: [powershell, 入门, 正则]
draft: true
---

## 操作

```powershell
'abc-123' -match '(\d+)'     # True
$Matches[1]                  # 123（第 1 个捕获组）
$Matches[0]                  # 123（整体匹配）
```

- 不匹配：`-notmatch`；`-like` 是通配符（`*`、`?`），更简单。

## 注意事项

- `$Matches` 是自动变量，每次匹配会被覆盖，取完及时保存。
- 已实测：本机分组提取输出 123。
