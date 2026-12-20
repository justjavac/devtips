---
title: "PowerShell：Select-String 是真正的 grep"
slug: select-string
summary: "Select-String 支持完整正则，搜内容、取匹配、上下文行全都有。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-12-02
publishedAt: 2026-12-02
tags: [powershell, 搜索, 正则]
draft: true
---

## 操作

```powershell
Get-ChildItem -Recurse -Filter *.md | Select-String "verifiedAt" | Select-Object -First 5
Select-String -Path app.log -Pattern "ERROR" -Context 2,2   # 前后各 2 行上下文
```

比 findstr 强在：完整 .NET 正则、结果带行号/文件名/匹配文本的**对象**输出，直接接管道继续处理。

## 注意事项

- 结果对象的 `LineNumber`、`Line`、`Path`、`Matches` 属性随取随用。
- 已实测：本仓库搜索 verifiedAt 正常返回匹配行。
