---
title: "PowerShell：空合并与空传播运算符 ?? 与 ?."
slug: ps-null-coalesce
summary: "PowerShell 7 的 ?? 给默认值、?. 安全取属性，空值处理少写一堆 if。"
category: terminal-shell
tools: ["powershell"]
toolVersion: "PowerShell 7+"
verifiedAt: 2026-12-14
publishedAt: 2026-12-14
tags: [powershell, 进阶, 语法]
---

## 操作

```powershell
$port = $env:PORT ?? 8080              # 为空则用默认值
$host = $cfg?.Database?.Host           # 中间任何一环为空都不报错
```

- `??`：左侧为 $null 时取右侧；
- `?.`：对象为空时安全返回 $null（PS7 特性）。

## 注意事项

- Windows 自带的 5.1 不支持这两个运算符，先装 PowerShell 7。
- 已实测：本机 PowerShell 7.7 下输出正确。
