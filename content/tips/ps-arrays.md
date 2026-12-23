---
title: 'PowerShell 数组陷阱：为什么 $a += $item 在循环里很慢'
slug: ps-arrays
summary: 'PowerShell 固定数组用 += 每次都在内存重建新数组，循环追加请用 List<T>。'
category: terminal-shell
tools: ['powershell']
toolVersion: 'PowerShell 5.1 / 7.7.1'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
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

## 常见报错与排查对照

PowerShell 数组和 List 的坑大多不是「性能慢」，而是输出流被意外污染或引用语义和直觉不符：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 函数返回的数组里莫名多出 True、False 或整数索引，元素个数对不上 | 调用了带返回值的集合方法却没丢弃返回值：List[T].Remove 和 HashSet[T].Add 返回 bool，ArrayList.Add 返回 int 索引 | 对这些方法加 [void]$list.Remove(...) 或 $null = $set.Add(...)（List[T].Add 本身返回 void，可以裸调用） |
| 用 $b = $a; $b[0] = 99 修改副本后，$a[0] 也跟着变成了 99 | PowerShell 变量赋值对数组是复制「引用」指向同一个底层数组对象，并没有克隆内容 | 需要独立副本时用 $b = $a.Clone() 或 $b = @($a)（仅复制数组容器）再改元素 |
| 越界访问 $arr[10] 不报错而是拿到 $null，后面计算出一串诡异结果 | PowerShell 默认对越界索引宽松返回 $null，不会抛出 IndexOutOfRangeException | 在脚本或模块顶部加 Set-StrictMode -Version Latest 让越界和拼错的属性尽早暴露 |
| 把数组拼进双引号字符串后变成 "a b c"，分隔符不受控制 | 双引号插值 "$arr" 按内置变量 $OFS 拼接数组元素，$OFS 默认是半角空格 | 显式使用 ($arr -join ",") 或 [string]::Join(",", $arr)，不要依赖默认 $OFS |
| 嵌套数组 @(1,2),@(3,4) 赋值后变成扁平的 1,2,3,4 四个元素 | PowerShell 管道和返回值传递会默认展开（unroll）外层数组 | 用一元逗号包一层 @(,$pair) 或在函数里用 Write-Output -NoEnumerate $pair 保持二维结构 |

## 进阶实战：返回值污染对照与保序去重流水线

下面脚本把 `.Remove()` 返回值污染函数输出流的完整过程跑出来，并用 `HashSet[string]` 的 `Add()` 返回值特性写出「既去重又保留首次出现顺序」的惯用写法（如果直接用 `Select-Object -Unique` 排序或哈希集合无序性，顺序就不受控了）。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function Get-DirtyRemove {
    $list = [System.Collections.Generic.List[string]]::new()
    $list.Add('alpha')
    $list.Add('beta')
    $list.Remove('alpha')
    return $list
}

function Get-CleanRemove {
    $list = [System.Collections.Generic.List[string]]::new()
    $list.Add('alpha')
    $list.Add('beta')
    [void]$list.Remove('alpha')
    return $list
}

$dirty = @(Get-DirtyRemove)
$clean = @(Get-CleanRemove)
Write-Output ("dirty_return_count={0} items=[{1}]" -f $dirty.Count, ($dirty -join ', '))
Write-Output ("clean_return_count={0} items=[{1}]" -f $clean.Count, ($clean -join ', '))
if ($dirty.Count -ne 2 -or $clean.Count -ne 1) { throw 'List.Remove pipeline pollution check failed' }

$raw = @('node', 'git', 'node', 'curl', 'git', 'uv', 'node')
$seen = [System.Collections.Generic.HashSet[string]]::new()
$unique = [System.Collections.Generic.List[string]]::new()
foreach ($x in $raw) {
    if ($seen.Add($x)) { $unique.Add($x) }
}
Write-Output ("dedup_keep_order=[{0}]" -f ($unique -join ', '))
if ($unique.Count -ne 4) { throw 'HashSet dedup count mismatch' }

$nums = @(10, 20, 30)
$single = $nums[0]
$outOfRange = $nums[9]
Write-Output ("index_0_type={0} value={1}" -f $single.GetType().Name, $single)
Write-Output ("index_9_is_null={0}" -f ($null -eq $outOfRange))

$wrapped = ,$single
$plain = @($single)
Write-Output ("comma_wrap_count={0} at_count={1}" -f $wrapped.Count, $plain.Count)

$merged = $nums + 40
$numsCopy = $nums.Clone()
Write-Output ("plus_creates_new_array old_len={0} new_len={1}" -f $nums.Count, $merged.Count)
$numsCopy[0] = 999
Write-Output ("clone_is_independent original_0={0} copy_0={1}" -f $nums[0], $numsCopy[0])
Write-Output 'ALL_ASSERTIONS_PASSED'
```

脚本放进临时目录隔离运行（PowerShell 7.7.1（示例语法兼容 Windows PowerShell 5.1）），执行结果为退出码 0，输出内容原样贴在下面：

```text
dirty_return_count=2 items=[True, beta]
clean_return_count=1 items=[beta]
dedup_keep_order=[node, git, curl, uv]
index_0_type=Int32 value=10
index_9_is_null=True
comma_wrap_count=1 at_count=1
plus_creates_new_array old_len=3 new_len=4
clone_is_independent original_0=10 copy_0=999
ALL_ASSERTIONS_PASSED
```

第 1 组对比非常典型：`Get-DirtyRemove` 里 `$list.Remove("alpha")` 返回了布尔值 `$true` 并进入输出流，导致函数返回 `[True, beta]` 两个元素（`dirty_return_count=2`）；加上 `[void]` 后 `$clean` 才是干净的 `beta` 单元素（`clean_return_count=1`）。第 2 组 `if ($seen.Add($x)) { $unique.Add($x) }` 利用了 `HashSet.Add` 在元素已存在时返回 `$false`、新加入时返回 `$true` 的特性，一次遍历就完成了保序去重，结果 `[node, git, curl, uv]` 与首次出现顺序完全一致。最后提醒一点：`.Clone()` 对数组只是浅拷贝——`int[]` 这类值类型数组改副本不影响原数组（如输出所示），但如果元素是 `PSCustomObject` 或哈希表，副本里改对象属性依然会改到原对象。

## 实战选型与边界补充

PowerShell 数组和 .NET List 的选择，主要看「循环里追加多少次」和「返回值会不会污染管道」这两件事。

- 循环处理几百条以内的小数据、或者管道直接 `foreach` 收集对象：用 `$result = foreach (...) { ... }` 让 PowerShell 自动收集输出，代码最短也最符合 PowerShell 习惯。
- 循环要追加几千几万次元素：用 `[System.Collections.Generic.List[T]]`（`.Add()` 返回 void 不污染输出）或先收集再 `.ToArray()`，别用固定数组 `+=` 反复重建内存。
- 需要在循环里 `.Remove()` 或 `HashSet.Add()` 做集合运算：记住这两个方法返回 `bool`，必须加 `[void]` 或放进 `if` 条件判断，否则 `True/False` 会混进函数返回数组里。
- 数组元素是 PSCustomObject 等引用类型且要修改副本：`.Clone()` 只是浅拷贝容器，改元素属性仍会改到原对象，需要深拷贝时逐元素重建对象。
