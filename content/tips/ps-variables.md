---
title: "PowerShell：变量与字符串插值"
slug: ps-variables
summary: "变量以 $ 开头，双引号字符串内直接插值，单引号是原样字符串。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 5.1 / 7.7"
verifiedAt: 2026-10-09
publishedAt: 2026-10-09
tags: [powershell, 入门]
draft: true
---

## 操作

```powershell
$name = "devtips"
"你好，$name"        # 插值：你好，devtips
'你好，$name'        # 单引号原样：你好，$name
"路径：$HOME\docs"   # 可拼接
```

## 注意事项

- 复杂表达式插值用 `$(...)`："和是 $(1+2)"。
- 单双引号差别是新手最常踩的坑。
- 已实测：本机插值与原样输出均正确。
