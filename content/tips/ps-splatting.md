---
title: "PowerShell：splatting @{} 展开参数，命令行不再超长"
slug: ps-splatting
summary: "把参数装进哈希表再 @ 展开传给命令，长命令可读、可条件拼装。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-12-09
publishedAt: 2026-12-09
tags: [powershell, 进阶, 效率]
---

## 操作

```powershell
$params = @{
  Path = 'C:\logs'
  Filter = '*.log'
  Recurse = $true
  ErrorAction = 'SilentlyContinue'
}
Get-ChildItem @params          # @ 展开整包参数
```

还能按条件拼装：

```powershell
if ($deep) { $params.Recurse = $true }
Get-ChildItem @params
```

## 注意事项

- 哈希表的 key 必须和参数名完全一致。
- 已实测：本机 splatting 执行正常。
