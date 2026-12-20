---
title: "PowerShell：Write-Progress 进度条"
slug: ps-progress
summary: "长循环里用 Write-Progress 显示进度与完成百分比，体验立刻专业。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-10-14
publishedAt: 2026-10-14
tags: [powershell, 进阶, 效率]
draft: true
---

## 操作

```powershell
$files = Get-ChildItem . -File
$total = $files.Count
for ($i = 0; $i -lt $total; $i++) {
  $pct = [int](($i / $total) * 100)
  Write-Progress -Activity '处理中' -Status $files[$i].Name -PercentComplete $pct
}
Write-Progress -Activity '处理中' -Completed
```

## 注意事项

- `-Completed` 收尾清除进度条，不留残影。
- 已实测：本机进度条参数计算与输出正常。
