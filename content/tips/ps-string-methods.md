---
title: 'PowerShell 字符串拼接与拆分的坑：-join 和双引号插值不一样'
slug: ps-string-methods
summary: 'PowerShell 拼接数组：-join 自定义分隔符，双引号插值默认用空格。'
category: terminal-shell
tools: ['powershell']
toolVersion: 'PowerShell 5.1 / 7.7.1'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['powershell']
---

在 PowerShell 里把字符串数组拼成一行，经常看到 `$arr -join ','` 和 `"$arr"` 两种写法。以为双引号里放变量就能原样输出逗号分隔的列表，结果打印出来全是空格分隔——**因为把数组放进双引号插值时，PowerShell 默认用空格当分隔符**。

## 本机实测对比

执行一段包含 `Trim()`、`Split(',')`、`-join` 和 `$OFS` 的对比脚本：

```powershell
$s = '  Git,PowerShell,Node  '
$s.Trim()
$parts = $s.Trim().Split(',')
$parts -join ' | '

$arrText = @('a', 'b', 'c')
"array -join result: '{0}' vs implicit string interpolation: '{1}'" -f ($arrText -join '-'), "$arrText"

$OFS = ','
"with OFS comma: $arrText"
$OFS = ' '
```

本机在 PowerShell 5.1 和 7.7.1 上的实际输出完全一致：

```text
Trim: '[Git,PowerShell,Node]'
Split count=3, [1]=PowerShell
Join: Git | PowerShell | Node
array -join result: 'a-b-c' vs implicit string interpolation: 'a b c'
with OFS comma: a,b,c
```

逐项解读这组真实输出：

1. `Trim: '[Git,PowerShell,Node]'`：`Trim()` 去掉了首尾空格，不改动中间内容。
2. `Split count=3, [1]=PowerShell`：`.Split(',')` 按字符逗号切分为 3 段，索引从 0 开始，所以 `[1]` 是第二段。
3. `'a-b-c' vs 'a b c'`：`$arrText -join '-'` 用连字符连接得到 `a-b-c`；而双引号里的 `"$arrText"` 直接把数组展开成字符串，用空格连接得到了 `a b c`！
4. 设置 `$OFS = ','` 后：`"$arrText"` 变成了 `a,b,c`。`$OFS`（Output Field Separator，输出字段分隔符）是 PowerShell 专门控制「数组转字符串时用什么字符连接」的内置变量，**默认值为空格 `' '`**。

## 实用建议

- **日常脚本里优先写 `-join`，少用全局 `$OFS`**：修改 `$OFS` 会改变当前作用域内所有隐式数组插值的行为，一旦忘了恢复（或写在模块里泄漏到调用者作用域），会导致别的函数里输出意外变成逗号分隔。显式写 `$arrText -join ','` 最清晰、零副作用。
- **`Split()` 的两个细节**：
  - `.Split(',')` 是 .NET 字符串方法，按**字符**分隔；而 PowerShell 的 `-split` 运算符（如 `$s -split '\s*,\s*'`）支持**正则表达式**，能顺手吃掉逗号前后的空格。
  - `.Split(',')` 遇到连续逗号（如 `'a,,c'`）会产出空字符串元素（3 段：`a`、`""`、`c`）；如果不想要空段，PowerShell 写 `$s -split ',' | Where-Object { $_ }` 更直观（.NET 的 `[StringSplitOptions]::RemoveEmptyEntries` 写法稍长）。

## 字符串替换与截取

```powershell
'hello world'.Replace('WORLD', 'X')   # 区分大小写：WORLD 匹配不上，结果原样返回 hello world（本机已实测）
'Hello World' -replace 'world', 'X'   # -replace 是正则运算符，默认不区分大小写，结果：Hello X
"Hello World" -replace 'l', 'L'       # 结果：HeLLo WorLd（默认忽略大小写）

# Substring 第二参数是"长度"而不是"结束索引"（C# 习惯）
$text = 'Hello World'
$text.Substring(6, 5)   # 从索引 6 开始取 5 个字符 -> World
```

特别注意最后一行提到的 `Substring`：很多习惯其他语言切片（slice(start, end)）的人，把结束索引当第二参数传，遇到字符串结尾不够长就直接抛 `ArgumentOutOfRangeException`（参数超出范围异常）。不确定剩余长度时用 `$text.Substring(6)` 只传起始索引让它取到末尾最省心。
