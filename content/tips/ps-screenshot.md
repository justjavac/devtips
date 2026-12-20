---
title: "PowerShell 三行截全屏存 PNG，可挂计划任务"
slug: ps-screenshot
summary: "System.Drawing 三行截全屏存 PNG，无第三方工具，可嵌进任何脚本。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-11-28
publishedAt: 2026-11-28
tags: [powershell, 截图, 自动化]
draft: true
---

## 操作

```powershell
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen(0, 0, 0, 0, $bmp.Size)
$bmp.Save("C:\shot.png"); $g.Dispose(); $bmp.Dispose()
```

## 注意事项

- 多显示器：遍历 `[System.Windows.Forms.Screen]::AllScreens`，或用 `SystemInformation.VirtualScreen` 截整个虚拟屏。
- 锁屏/无交互会话时截到的是黑图，挂计划任务注意运行账户。
- 已实测：本机截取主屏 PNG 成功，图像内容正确。
