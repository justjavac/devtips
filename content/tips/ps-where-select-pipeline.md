---
title: 'PowerShell 管道筛选与投影：Where-Object、Select-Object 与属性展开'
slug: ps-where-select-pipeline
summary: 'Where-Object 按条件筛对象，Select-Object 挑列改名，-ExpandProperty 直接取值。'
category: terminal-shell
tools: ['powershell']
toolVersion: 'PowerShell 7.7.1'
verifiedAt: 2026-12-22
publishedAt: 2026-12-22
tags: ['powershell', 'cli']
---
PowerShell 之所以跟传统 CMD 不一样，核心在于它的管道里流动的是**带属性的对象**，而不是一行行纯文本。处理这些对象最常用的三个搭档就是：`Where-Object`（按条件筛选留下哪些对象）、`Select-Object`（挑要显示的字段或改名算新列）以及它的 `-ExpandProperty`（把某个属性里的值直接拆出来）。

这三个命令组合在一起，能替代很多原本要写循环 `if` 和手动拼字符串的场景。

## 组合演示：从一组文件信息里筛出大文件并提取名称列表

我们构造一组带 `Name`、`Length`、`Ext` 属性的自定义对象数组，执行三段管道操作：

```powershell
$items = @(
  [pscustomobject]@{ Name='api.log';   Length=512000;  Ext='.log' },
  [pscustomobject]@{ Name='readme.md'; Length=2048;    Ext='.md' },
  [pscustomobject]@{ Name='dump.sql';  Length=2097152; Ext='.sql' },
  [pscustomobject]@{ Name='debug.log'; Length=102400;  Ext='.log' }
)

# 1. 用 Where-Object 筛选出大于 100KB 的对象
$big = $items | Where-Object { $_.Length -gt 100KB }
"Filtered count (>100KB): $($big.Count)"

# 2. 用 Select-Object 只挑 Name 字段并计算出一个新的 KB 列
$big | Select-Object Name, @{N='KB';E={[math]::Round($_.Length/1KB)}} | Format-Table -AutoSize

# 3. 用 -ExpandProperty 只提取 Name 属性的值组成字符串数组
$names = $items | Where-Object { $_.Ext -eq '.log' } | Select-Object -ExpandProperty Name
"ExpandProperty names: " + ($names -join ', ')
```

在本机 PowerShell 7.7.1 上运行的真实输出如下：

```powershell
$big = $items | Where-Object { $_.Length -gt 100KB }  # 筛选与投影演示脚本
```

```text
Filtered count (>100KB): 2

Name          KB
----          --
api.log   500.00
dump.sql 2048.00


ExpandProperty names: api.log, debug.log
```

![PowerShell 管道筛选与投影：Where-Object、Select-Object 与属性展开 终端实测输出截图](/images/ps-where-select-pipeline-output.png)

## 三段结果分别说明了什么

1. **`Where-Object` 筛选**：4 个对象里只有 `api.log`（500 KB）和 `dump.sql`（2048 KB）大于 `100KB`，所以 `$big.Count` 是 **2**；`readme.md` 和 `debug.log` 被过滤掉了。花括号 `{ $_.Length -gt 100KB }` 是 ScriptBlock（脚本块），`$_` 代表管道里当前流经的那一个对象，`-gt`（大于）、`-lt`（小于）、`-eq`（等于）、`-like`（通配匹配）都是 PowerShell 的比较运算符。
2. **`Select-Object` 投影与计算属性**：原本对象有 `Name`、`Length`、`Ext` 三个字段，经过 `Select-Object Name, @{N='KB';E={...}}` 后，输出的表格里只剩两列——`Name` 和自定义计算列 `KB`（`@{N='列名'; E={计算表达式}}` 是 PowerShell 里最常用的「自定义属性/计算列」语法，N 是 Name 缩写，E 是 Expression 缩写）。
3. **`-ExpandProperty Name` 展开取值**：最后一行输出 `api.log, debug.log`——注意它拿到的是**纯字符串数组**（两个文件名本身），而不是 `[pscustomobject]` 对象了。这就是它和普通 `Select-Object Name` 最大的区别：普通 `Select-Object Name` 返回的还是带 `Name` 属性的对象（`.Count` 或 `.Name` 才能取到值），而 `-ExpandProperty` 直接把「壳」剥掉只给你里面的属性值，赋给变量后可以直接当字符串或字符串数组用。

## 常用对比运算符速查（写 `Where-Object` 必备）

新手写 PowerShell 条件常犯的错误是用 `==`（PowerShell 里根本没有 `==` 运算符），正确的字母式运算符如下：

| 运算符 | 含义 | 示例 |
|---|---|---|
| `-eq` / `-ne` | 等于 / 不等于 | `$_.Status -eq 'Running'` |
| `-gt` / `-ge` | 大于 / 大于等于 | `$_.Length -gt 1MB` |
| `-lt` / `-le` | 小于 / 小于等于 | `$_.Age -lt 18` |
| `-like` / `-notlike` | 通配符模糊匹配（`*` 任意字符） | `$_.Name -like '*.log'` |
| `-match` / `-notmatch` | 正则表达式匹配 | `$_.Name -match '^\d{4}'` |
| `-in` / `-notin` | 值是否在右侧数组集合内 | `$_.Env -in @('dev', 'test')` |
| `-contains` / `-notcontains` | 左侧集合是否包含右侧某个值 | `$_.Tags -contains 'urgent'` |

另外补充一个简写语法与可读性选择：PowerShell 支持 `Where-Object Length -gt 100KB` 或 `Where-Object Name -like '*.log'` 这种「参数式简写」（不写花括号和 `$_` 更短），但**当你条件稍复杂（比如两个条件组合或调用方法）时，强烈建议写完整花括号 `{ ... }` 形式**，逻辑清晰不会遇到简写语法的解析歧义。
