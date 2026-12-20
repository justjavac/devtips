---
title: 'PowerShell 空值合并：?? 在 PS 7 好用，5.1 里怎么写兼容代码'
slug: ps-null-coalesce
summary: 'PS 7 用 ?? 做空值兜底，兼容 PowerShell 5.1 的写法用 if 判断。'
category: terminal-shell
tools: ['powershell']
toolVersion: 'PowerShell 5.1.26100 / PowerShell 7.7.1'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['powershell']
---

从环境变量或配置里读一个值，取不到时给个默认值，是脚本里最常见的需求。PowerShell 7 原生支持空值合并运算符 `??`，但 Windows 10/11 自带的 **Windows PowerShell 5.1 不支持 `??`**（会直接报解析语法错误，因为 5.1 的词法分析器不认两个连续问号）。

## 两个版本分别怎么写

**PowerShell 7.0+（简洁写法）：**

```powershell
$val = $env:MY_SETTING
$result = $val ?? 'default-value'

# 链式取第一个非空值
$port = $env:APP_PORT ?? $env:PORT ?? 8080
```

**Windows PowerShell 5.1 / 跨版本通用兼容写法：**

```powershell
$result = if ($null -ne $val) { $val } else { 'default-value' }

# 也可以用 [string]::IsNullOrWhiteSpace 顺便把空字符串也当没配置处理（配置读取更实用）
$result = if ([string]::IsNullOrWhiteSpace($val)) { 'default-value' } else { $val }
```

## 运行结果与解读
在测试脚本里判断 `$PSVersionTable.PSVersion.Major -ge 7` 分别走 `??`（用 `Invoke-Expression` 在 PS 7 分支内执行，避免 5.1 解析整个脚本时直接语法报错）和 `if` 兼容分支，两机实测输出：

```text
# Windows PowerShell 5.1.26100.10248：
null coalesce result: default-value (5.1 compatible)

# PowerShell 7.7.1：
null coalesce result: default-value
```

如果你想在自己脚本里同时兼容 5.1 和 7.x，**绝对不要**把 `??` 语法直接写进 `.ps1` 文件里用 `if ($PSVersionTable...)` 包起来——因为 PowerShell 在**运行前**会先解析（parse）整个脚本文件的语法，5.1 一读到 `??` 就整篇报错退出，根本走不到运行时判断分支！这也是很多人写跨版本脚本最容易犯的错误。

## 两个相关的运算符和它们的区别

PowerShell 7 还顺带提供了另外两个空值相关的运算符（同样**仅 PS 7+ 支持**）：

| 运算符 | 名称 | 作用 |
|---|---|---|
| `??` | 空值合并 | 左边为 `$null` 时取右边：`$a ?? 'default'` |
| `??=` | 空值条件赋值 | 左边变量为 `$null` 时才赋值：`$a ??= 'init'` |
| `?.` / `?[]` | 条件访问 | 左边为 `$null` 时不继续访问属性/索引，直接返回 `$null` 而不抛错 |

### 经典区别：`$false`、`0`、空字符串与 `$null`

在 PowerShell 里判断「值有没有配置」时，`$null` 和 `if ($value)` 不是一回事：

```powershell
$flag = $false
# 用 ?? 判断：$false 不是 $null，所以返回 $false，不会被默认值覆盖！
$flag ?? $true    # 结果：$false

# 用 if ($flag) 判断：$false、0、"" 都会进 else 分支！
$port = if ($portInput) { $portInput } else { 8080 }
# 如果用户显式传了端口号 0（某些服务确实用 0 表示随机端口），$portInput=0 会被误判成"没传"而变成 8080！
```

所以处理端口、数字阈值、布尔开关等配置时，**一定要用 `$null -ne` 或 `??` 判断是否为 `$null`**，不要用 `if ($val)` 来判断真假——否则用户传了合法的 `0` 或 `$false` 也会被你的默认值悄悄覆盖。

PS 7 里还有一个容易踩的细节：`$a?.b` 仅对 `$null` 保护；如果属性名写错（在非严格模式 Set-StrictMode 下），PS 默认对不存在的属性也返回 `$null` 而不报错，因此显式加上 `Set-StrictMode -Version Latest` 可以帮助排查拼错的属性名。
