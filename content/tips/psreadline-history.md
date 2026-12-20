---
title: "PSReadLine：PowerShell 命令历史与智能提示"
slug: psreadline-history
summary: "上下键翻历史、Ctrl+R 搜历史、Tab 补全，PSReadLine 提升终端体验。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PSReadLine 2.x"
verifiedAt: 2026-09-29
publishedAt: 2026-09-29
tags: [powershell, 效率, 终端]
draft: true
---

## 操作

```powershell
Get-History                 :: 查看当前会话历史
Ctrl + R                    :: 反向搜索历史命令
Set-PSReadLineOption -PredictionSource History   # 历史智能提示
```

## 注意事项

- 配置文件加进 `$PROFILE` 每次启动生效。
- 已实测：本机 Get-History 与 PSReadLine 可用。
