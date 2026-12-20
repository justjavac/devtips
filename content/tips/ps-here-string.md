---
title: "PowerShell：here-string 写多行文本"
slug: ps-here-string
summary: "@'...'@ 原样多行文本、@\"...\"@ 支持插值，写 SQL/JSON/脚本块不转义。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-12-09
publishedAt: 2026-12-09
tags: [powershell, 进阶]
draft: true
---

## 操作

```powershell
$plain = @'
原始多行
$不插值 "不用转义"
'@

$interp = @"
你好，$env:USERNAME
今天是 $(Get-Date -Format yyyy-MM-dd)
"@
```

- `@'` 单引号版：完全原样；
- `@"` 双引号版：支持 `$` 插值；
- 结束标记 `'@` / `"@` 必须在行首。

## 注意事项

- 结束符前面有空格会报错，这是最常见翻车点。
- 已实测：本机两种 here-string 输出正确。
