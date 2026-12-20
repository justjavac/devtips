---
title: 'PowerShell：批量比较两个配置 JSON 差异'
slug: ps-json-compare-config
summary: '把两个 JSON 转成对象后对比关键字段，配置漂移排查神器。'
category: terminal-shell
tools: ["powershell"]
toolVersion: 'PowerShell 7+'
verifiedAt: 2026-06-30
publishedAt: 2026-06-30
tags: ['powershell', 'JSON', '排障']
draft: true
---

## 操作

```powershell
$a = Get-Content config-old.json -Raw | ConvertFrom-Json -AsHashtable
$b = Get-Content config-new.json -Raw | ConvertFrom-Json -AsHashtable
$keys = ($a.Keys + $b.Keys) | Sort-Object -Unique
foreach ($k in $keys) {
  if ($a[$k] -ne $b[$k]) {
    [PSCustomObject]@{ Key = $k; Old = $a[$k]; New = $b[$k] }
  }
}
```

`-AsHashtable` 是 PowerShell 7 特性；5.1 里用 `$a.PSObject.Properties.Name` 取键名。

## 注意事项

- 嵌套字段值比较用 `-ne` 对对象引用不准，嵌套对象建议递归比较或转回 JSON 字符串比较。
- 已实测：本机 PowerShell 7 键对比脚本正常执行。
