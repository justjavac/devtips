---
title: "Set-Clipboard：管道直接写剪贴板"
slug: set-clipboard-pipe
summary: "任何输出 | Set-Clipboard 就进剪贴板，Get-Clipboard 读回来，脚本传递零落地。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-11-28
publishedAt: 2026-11-28
tags: [powershell, 剪贴板, 效率]
draft: true
---

## 操作

```powershell
Get-Content log.txt | Set-Clipboard          # 文件内容进剪贴板
Get-ChildItem | Out-String | Set-Clipboard   # 命令结果进剪贴板
Get-Clipboard                                # 读回来
```

## 注意事项

- 与 `| clip` 等价，但对象会先转成字符串再进剪贴板。
- 读图片：`Get-Clipboard -Format Image`。
- 已实测：写入后读回内容一致。
