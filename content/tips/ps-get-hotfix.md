---
title: "Get-HotFix：查看系统装了哪些补丁"
slug: ps-get-hotfix
summary: "Get-HotFix 列出已安装补丁，按日期排序，排查更新问题先看它。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-12-07
publishedAt: 2026-12-07
tags: [powershell, 补丁, 系统管理]
draft: true
---

## 操作

```powershell
Get-HotFix | Sort-Object InstalledOn -Descending | Select-Object -First 10
Get-HotFix -Id KB5034441    # 查某个补丁装没装
```

## 注意事项

- `InstalledOn` 为空的老补丁排最后，属正常现象。
- 卸载补丁：`wusa /uninstall /kb:编号`（需管理员）。
- 已实测：本机正常列出补丁列表并按日期排序。
