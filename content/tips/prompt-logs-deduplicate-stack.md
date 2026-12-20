---
title: '上下文：重复报错的堆栈先折叠再喂给 AI'
slug: prompt-logs-deduplicate-stack
summary: '日志里同一个报错刷了几千行？PowerShell 去重统计次数后再贴给 AI。'
category: prompting
tools: []
toolVersion: 'PowerShell 5.1 / 7.7'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['prompt', '日志', '排障']
draft: true
---

## 操作

把几千行重复报错压缩成"前 30 行原文 + 各错误出现次数统计"：

```powershell
$errs = Select-String -Path app.log -Pattern 'ERROR' | ForEach-Object { $_.Line -replace '^\S+\s+\S+\s+', '' }
"匹配行数：" + $errs.Count
$errs | Group-Object | Sort-Object Count -Descending | Select-Object -First 10 Count, Name
```

把统计表 + 每种错误的完整首条记录贴给 AI，上下文瞬间瘦身 99%。

## 注意事项

- 分组前把时间戳前缀去掉，否则每行都不一样无法聚合。
- 已实测：本机去重统计管道正常执行。
