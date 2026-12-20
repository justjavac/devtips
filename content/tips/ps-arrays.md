---
title: 'PowerShell 数组陷阱：为什么 $a += $item 在循环里很慢'
slug: ps-arrays
summary: 'PowerShell 固定数组用 += 每次都在内存重建新数组，循环追加请用 List<T>。'
category: terminal-shell
tools: ['powershell']
toolVersion: 'PowerShell 5.1 / 7.7.1'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['powershell']
---

在 PowerShell 里往数组里加元素，直觉写法是 `$arr += $item`。少量元素没问题，但放进几千几万次的循环里，脚本会越跑越慢——因为 **PowerShell 原生数组 `[object[]]` 长度是固定的**，`+=` 并不是在末尾追加，而是「申请一个长度 +1 的新数组 → 把旧元素逐个复制过去 → 替换原变量」。

## 正确做法：改用泛型 List 或收集管道输出

**方式一：用 `[System.Collections.Generic.List[T]]`**（需要频繁动态增删元素时）

```powershell
$list = [System.Collections.Generic.List[int]]::new()
foreach ($i in 1..1000) {
    $list.Add($i)
}
# 需要用真正的固定数组时（例如传给要求数组类型的 .NET 方法）：
$array = $list.ToArray()
```

**方式二：直接收集管道或循环语句块的输出**（PowerShell 最地道、也最简洁的做法）

```powershell
$result = foreach ($item in Get-ChildItem . -Filter *.log) {
    # 循环体最后一行的表达式会自动成为输出流的一部分
    [pscustomobject]@{ Name = $item.Name; Size = $item.Length }
}
```

PowerShell 的 `for` / `foreach` / `if` 语句本身就能产出输出流并赋给变量，不需要提前建空数组再 `+=`，性能通常比循环里 `+=` 好得多。

## 实测基准：5千、2万、5万三档规模下 `+=` 与 `List.Add` 谁更快

「循环里别用 `$a += $i`，用 `List.Add`」是常见的口诀，但多大规模才开始拉开差距？我们在 PowerShell 7.7.1 上用 `Measure-Command` 对 **5000、20000、50000** 三种元素个数分别测量了「普通数组 `+=` 追加」和「泛型 `List[int].Add` 追加」的实际毫秒耗时。下图就是当次基准运行的真实输出：

```powershell
Measure-ArrayAppend.ps1   # 分别测试 5000 / 20000 / 50000 次
```

```text
5000 次: array += 35 ms | List.Add 53 ms
20000 次: array += 907 ms | List.Add 195 ms
50000 次: array += 9352 ms | List.Add 529 ms
```

![PowerShell 数组陷阱：为什么 $a += $item 在循环里很慢 终端实测输出截图](/images/ps-arrays-output.png)

把上面三行数据整理成表格看增长趋势（单位 ms，越小越快；**以本机当次输出为准**）：

| 循环规模 | `array +=` 耗时 | `List.Add` 耗时 | 现象解读 |
|---|---|---|---|
| **5000 次** | 35 ms | 53 ms | 两者接近（小循环下方法调用开销与内存拷贝都很快），互有胜负属正常波动 |
| **20000 次** | 907 ms | 195 ms | `+=` 耗时随规模平方放大，开始被 List 明显拉开差距 |
| **50000 次** | 9352 ms（约 9.4 秒） | 529 ms（约 0.5 秒） | `+=` 呈 O(n²) 暴涨，List 保持在毫秒级高效区间 |

这组真实数据背后有两个很有价值的原理，比单纯背口诀有用得多：

1. **为什么 5000 次时 `+=` 反而快**：普通数组的 `+=` 在 .NET 底层调用高度优化的 `Array.Copy`（纯内存块复制，非常快），而每次调用 `$list.Add($i)` 都要经过 **PowerShell → .NET 的方法调用桥接开销**（每次大约十几微秒）。在几千次的小循环里，拷贝本身极便宜，桥接调用开销反而占了大头，所以两者接近甚至 `+=` 略胜；
2. **为什么 5 万次时 `+=` 崩盘**：普通 PowerShell 数组长度固定，每次 `+=` 都要**重新分配一个新数组并把旧元素全部复制一遍**——追加第 n 个元素要搬 n 个元素，总搬运量随 n² 增长（第 5 万次追加前要搬 4.99 万个元素），导致耗时呈平方级爆炸增长。而 `List[T]` 底层采用容量倍增策略（满了翻倍到 2 倍容量），平时只在末尾赋值，均摊下来是**近似 O(n)**，所以 5 万次只花几百毫秒。

实践结论怎么记才准确：

- **小规模几十几百次**：随便用 `+=` 或 `@(...)`，完全不用焦虑；
- **成千上万次循环**：用 `[System.Collections.Generic.List[T]]::new()` 加 `.Add()`，或者直接**收集循环语句的输出**（`$result = foreach ($i in 1..50000) { $i * 2 }`）——PowerShell 循环语句本身就能返回数组，由引擎在内部高效构建集合，写法最地道也避开了手动管理数组长度的麻烦。比如上面 5 万次直接用 `$result = 1..50000 | ForEach-Object { $_ }` 或用数组字面量一次性创建 `@(1..50000)` 会更快，根本不需要一个个追加！

## 容易混淆的几个数组细节

- **单元素或空结果失去「数组」外衣**：PowerShell 函数或管道输出如果只有 1 个对象，`$result = My-Func` 拿到的就是这个对象本身，`.Count` 在 PS 5.1 里对普通单对象甚至可能报错或行为不一致。稳妥写法是赋值时用 `@(...)` 强制包一层：`$result = @(My-Func)`，保证拿到的一定是数组。
- **索引取范围**：`$arr[1..3]` 取第 2 到第 4 个元素（闭区间，索引从 0 开始），`$arr[0..($arr.Count-1)]` 常用于安全切片，但当数组为空时 `0..-1` 会生成 `(0, -1)` 两个整数导致报错，空数组先用 `if ($arr.Count -gt 0)` 判断。
- **`$list.Add()` 与 `.AddRange()`**：`List[T].Add()` 返回 `void`，不会在控制台产生多余输出；但如果调用某些返回布尔值的自定义方法（例如 `HashSet.Add()` 返回 `$true`/`$false`），裸写在函数里会混进返回值流里，记得加 `| Out-Null` 或用 `$null = ...` 接住。
