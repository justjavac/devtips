---
title: "PowerShell：类型与强制转换"
slug: ps-types
summary: "PowerShell 变量类型自动推断，[int][string][datetime] 可显式转换。"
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
[int]"42" + 1              # 字符串转数字再相加
[string]42                 # 数字转字符串
[datetime]"2026-10-09"     # 字符串转日期
$n.GetType().Name          # 查看变量类型
```

## 注意事项

- 转换失败会抛异常，用户输入建议先 `-as` 试转。
- 已实测：本机各转换输出正确。
