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

## 实测记录：Trim、Split 索引与大小写替换对照

一条组合命令把去首尾空格、按逗号拆分成数组、输出「元素个数 | 第二段」、用自定义连接符拼回以及大小写敏感替换一口气跑了一遍，观察每个步骤的真实返回。

```powershell
$p=('  git,node,python  ').Trim().Split(','); "$($p.Count) | $($p[1])"; $p -join ' -> '; 'hello world'.Replace('WORLD','X')
```

```text
3 | node
git -> node -> python
hello world
```

![PowerShell 字符串拼接与拆分的坑：-join 和双引号插值不一样 终端实测输出截图](/images/ps-string-methods-output.png)

逐项对照输出结果：

| 步骤 | 实测输出 | 原理解释 |
|---|---|---|
| `$p.Count` 和 `$p[1]`（打印为 `3 \| node`） | `3` 和 `node` | 拆成了 3 段，数组索引从 0 开始，所以索引 `1` 取到的是第 2 段 `node` |
| `$p -join ' -> '` | `git -> node -> python` | `-join` 运算符用指定的分隔符把数组拼成一个字符串 |
| `'hello world'.Replace('WORLD','X')` | `hello world`（原样未变） | .NET 字符串的 `.Replace()` 方法**区分大小写**，找不到大写的 `WORLD` |

两个顺手记住的区别：如果想要「不区分大小写」替换，用 PowerShell 的 `-replace` 运算符（它是正则运算符，默认忽略大小写）；如果想把数组放进双引号字符串里输出分隔列表，记得它的默认分隔符是空格而不是逗号，显式写 `-join ','` 最可控。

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
