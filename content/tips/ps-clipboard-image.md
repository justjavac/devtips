---
title: "PowerShell：把图片放进剪贴板"
slug: ps-clipboard-image
summary: "Set-Clipboard -Path 把文件复制到剪贴板，聊天软件里直接 Ctrl+V 发文件。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-09-10
publishedAt: 2026-09-10
tags: [powershell, 剪贴板, 效率]
draft: true
---

## 操作

```powershell
Set-Clipboard -Path C:\shot.png
```

之后到微信、QQ、浏览器输入框里直接 `Ctrl + V`，发送的就是图片/文件本身，不用打开窗口拖来拖去。

## 注意事项

- 仅写文本用 `Set-Clipboard "text"`；读剪贴板内容用 `Get-Clipboard`。
- 已实测：本机 Set-Clipboard -Path 正常写入。
