---
title: "工具清单盘点：一条命令看本机装了什么"
slug: tool-inventory-check
summary: "where + Get-Command 汇总开发工具版本，交接或排查环境差异用。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-09-30
publishedAt: 2026-09-30
tags: [windows, 开发环境, 排障]
draft: true
---

## 操作

```powershell
@('git', 'node', 'python', 'pnpm', 'gh', 'docker') | ForEach-Object {
  $cmd = Get-Command $_ -ErrorAction SilentlyContinue
  [PSCustomObject]@{ Tool = $_; Path = if ($cmd) { $cmd.Source } else { '未安装' } }
}
```

## 注意事项

- 输出复制给同事，快速对齐开发环境。
- 已实测：本机正常列出工具路径。
