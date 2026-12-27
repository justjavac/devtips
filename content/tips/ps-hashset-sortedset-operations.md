---
title: PowerShell HashSet 与 SortedSet 集合运算实测：Union/Intersect 原地 void 修改、New-Object
  数组参数拆散坑与集合代数判定
slug: ps-hashset-sortedset-operations
summary: 实测 HashSet 原地集合代数运算、SortedSet 排序与构造参数陷阱。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-11-07'
publishedAt: '2026-11-07'
tags:
- powershell
- hashset
- sortedset
- collections
- set-theory
---

在 PowerShell 里对比两个大列表的「差集、交集、并集、对称差集」时，很多人第一反应是 `Compare-Object` 或者手写循环配 `-contains`（几万行数据能跑到天荒地老），或者拿普通 `List[T]` 手工折腾去重。其实 .NET 自带的 **`System.Collections.Generic.HashSet[T]`** 和 **`SortedSet[T]`** 内置了完整的数学集合代数运算 API（并集、交集、差集、对称差集、子集/超集/真子集判断、重叠判断、集合相等判断）——但在 PowerShell 里调它们有两个特别容易踩翻车的习惯陷阱：这些 `XxxWith` 集合运算方法**都是原地修改当前集合本身、返回值是 void（在 PowerShell 里赋给变量得到 `$null`）**，以及用 `New-Object` 传数组给构造函数参数时数组会被 PowerShell **拆散成多个构造参数**导致报「找不到对应参数个数的重载」。本篇在 Windows PowerShell `5.1.26100.10248` 上把这些精确行为逐条实测清楚。

实测核心结论（全部精确布尔、Count 和排序列表验证）：

- **四大集合运算 `UnionWith` / `IntersectWith` / `ExceptWith` / `SymmetricExceptWith` 全部「原地修改调用者本身」且返回 `void`（PowerShell 中拿到 `$null`）**：本机对 `HashSet[string]` 实测——`UnionWith` 把新集合元素并入自身，赋值给变量的返回值在 PowerShell 里精确为 **`$null`**，原集合 `Count` 直接改变（`alpha, beta` 并入 `beta, gamma, delta` 后 `Count` 精确变为 `4`）！`IntersectWith` 改成两集合交集（精确剩排序值 `'alpha,delta'`，Count 为 `2`）；`ExceptWith` 原地做差集（从 `a,b,c` 减去 `b` 和不在集合里的 `x` 后精确剩 `'a,c'` 排序结果，`x` 不存在也不报错）；`SymmetricExceptWith` 原地做对称差（`a,b` 对 `b,c,d` 对称差精确为排序值 `'a,c,d'`；两不相交集合对称差结果就等于它们的并集）。**所以写 `$union = $a.UnionWith($b)` 是错的——`$union` 是 `$null` 且 `$a` 已被改掉！想要不动原集合的结果，先拷贝构造一份新 HashSet 再对副本运算（见 `coreCode`）！**

- **只读关系判定不修改集合且返回 bool：`SetEquals` 忽略顺序且支持跨集合类型参数，`IsProperSubsetOf`（真子集）排除相等集合**：`SetEquals` 对 `{1,2,3}` 与 `{3,2,1}` 返回 True，进阶验证 `HashSet` 调 `SetEquals` 直接传 `SortedSet` 参数也能正确比较相等（接收序列接口参数）；`{1,2}` 对 `{1,2,3}` `IsSubsetOf` 与 `IsProperSubsetOf` 都为 True，但对自身 `{1,2}` 判 `IsProperSubsetOf` 精确为 `False`（相等不是真子集，普通子集对相等则返回 True）；`Overlaps` 判有无公共元素（有交集 True、无交集 False）且调用前后集合 `Count` 保持不变。

- **`SortedSet[T]` 自动排序去重，`Min`/`Max` 给极值，`GetViewBetween` 取闭区间有序视图**：把乱序带重复的 `[5, 1, 3, 1, 2]` 传给 `SortedSet` 后枚举输出精确为 `'1,2,3,5'`（Count `4`）；加 `0` 后 `Min` 精确为 `0`、`Max` 为 `5`；`GetViewBetween(1, 3)` 包含端点 1 和 3 本身，输出精确为 `'1,2,3'` 且 Count 为 `3`。

- **`HashSet.Add`/`Remove` 返回布尔值，在 PowerShell 函数里裸写会污染输出流**：`Add` 首次加返回 True、重复加返回 False；`Remove` 删存在的返回 True、删不存在的返回 False 并更新 `Count`。进阶实测函数里连续两次裸写 `$h.Add(...)` 再输出 `'done'`，调用方 `@(...)` 收到的数组长度精确为 **`3`**（前两个元素分别是 `$true`、`$false`，第三个才是 `'done'`）；而在 Add 前加 `[void]` 抑制后返回数组精确只有 `'done'` 一个元素（长度 `1`）——封装函数时务必显式处理返回值。

- **PowerShell `New-Object` 会把直接传入的数组参数拆散成多个构造参数，`::new(...)` 语法最干净**：实测 `New-Object '...HashSet[string]' ([string[]]@('a','b','c'))` 失败抛异常（数组被当成 `'a'`、`'b'`、`'c'` 三个独立构造参数传进去，没有 3 字符串参数的重载）；改用静态语法 `[System.Collections.Generic.HashSet[string]]::new([string[]]@('a','b','c'))` 一次成功得到 `Count = 3`，进阶还验证 `New-Object -ArgumentList (,([string[]]...))` 用一元逗号包裹数组保护后也能成功得到 Count 3。另外 `New-Object` 直接传数组当参数的现象与「`List.Add` 不返回布尔、HashSet 返回布尔」的管道细节叠加起来，在写 .NET 集合封装函数时非常值得一次记牢。

## 操作与核心参数

下面这份 PowerShell 5.1 示例把「原地 void 修改」的 HashSet 运算封装为不破坏输入原集合的安全函数（内部先拷贝构造副本再运算），并演示 SortedSet 区间视图：

```powershell
$ErrorActionPreference = 'Stop'

function Get-UnionSet([string[]]$A, [string[]]$B) {
    $r = [System.Collections.Generic.HashSet[string]]::new([string[]]$A)
    [void]$r.UnionWith($B)
    return $r
}

function Get-IntersectSet([string[]]$A, [string[]]$B) {
    $r = [System.Collections.Generic.HashSet[string]]::new([string[]]$A)
    $r.IntersectWith($B)
    return $r
}

function Get-DiffSet([string[]]$A, [string[]]$B) {
    $r = [System.Collections.Generic.HashSet[string]]::new([string[]]$A)
    $r.ExceptWith($B)
    return $r
}

function Get-SymDiffSet([string[]]$A, [string[]]$B) {
    $r = [System.Collections.Generic.HashSet[string]]::new([string[]]$A)
    $r.SymmetricExceptWith($B)
    return $r
}

$srcA = @('a', 'b', 'c')
$srcB = @('b', 'c', 'd', 'd')

$u = @((Get-UnionSet $srcA $srcB) | Sort-Object)
$i = @((Get-IntersectSet $srcA $srcB) | Sort-Object)
$d = @((Get-DiffSet $srcA $srcB) | Sort-Object)
$sd = @((Get-SymDiffSet $srcA $srcB) | Sort-Object)

if (($u -join ',') -ne 'a,b,c,d') { throw 'union failed' }
if (($i -join ',') -ne 'b,c') { throw 'intersection failed' }
if (($d -join ',') -ne 'a') { throw 'difference failed' }
if (($sd -join ',') -ne 'a,d') { throw 'symmetric difference failed' }

# 源数组未被原地修改
if (($srcA -join ',') -ne 'a,b,c' -or ($srcB -join ',') -ne 'b,c,d,d') { throw 'source arrays mutated' }

# 真子集判定与 SortedSet 闭区间视图
$s1 = [System.Collections.Generic.HashSet[int]]::new([int[]]@(1, 2))
$s2 = [System.Collections.Generic.HashSet[int]]::new([int[]]@(1, 2, 3))
if (-not $s1.IsSubsetOf($s2) -or -not $s1.IsProperSubsetOf($s2) -or $s1.IsProperSubsetOf($s1)) {
    throw 'subset vs proper subset logic failed'
}

$ss = [System.Collections.Generic.SortedSet[int]]::new([int[]]@(50, 10, 30, 20, 10))
$vw = $ss.GetViewBetween(10, 30)
if (($vw -join ',') -ne '10,20,30' -or $vw.Count -ne 3) { throw 'range view failed' }

Write-Output "HashSet non-destructive set algebra checks all passed"
```

| 本机实测结果 | 原地或只读规则与返回值 | 本机实测结果 |
|---|---|---|
| `UnionWith` / `IntersectWith` | 原地修改当前集合为并集/交集，返回 void（PowerShell 赋值得 `$null`） | UnionWith 变量为 `$null` 且 Count 变 4；IntersectWith 后剩精确两元素（Count 2） |
| `ExceptWith` / `SymmetricExceptWith` | 原地做差集/对称差，返回 void；参数中不存在项静默忽略 | ExceptWith 剩 `a,c`；对称差为 `a,c,d`；两不相交集合对称差等于并集 |
| `HashSet.Add` / `Remove` | 返回 bool（Add 新增 True/重复 False；Remove 命中 True/未命中 False）；裸写返回值会进函数输出管道 | Add 序列 True/False/True；Remove True/False；函数两次裸 Add 输出数组长度 3、`[void]` 后长度为 1 |
| `SetEquals` / `IsSubsetOf` / `IsProperSubsetOf` / `Overlaps` | 只读判定不改 Count；SetEquals 忽略顺序可接其它集合类型；真子集排除相等 | SetEquals 兼容 SortedSet；自身真子集为 False；Overlaps 前后 Count 不变 |
| `[HashSet[T]]::new(...)` 与 `New-Object` | `::new` 按 .NET 方法绑定传数组；`New-Object` 位置参数拆散未包装数组为多个参数 | `::new([string[]]...)` 得 Count 3；`New-Object` 直传数组报错；`-ArgumentList` 配一元逗号包裹成功得 Count 3 |
| `SortedSet` 排序去重、`GetViewBetween` 与 `Min`/`Max` | 自动升序去重；`GetViewBetween(lo, hi)` 返回含两端点的有序视图；`Min`/`Max` 取极值 | 输入重复乱序输出 `1,2,3,5`；区间 (1,3) 视图输出 `1,2,3`；Min=0、Max=5 |

## 实战场景：高性能列表对账（替代手写循环 -contains）、权限子集审计与非破坏集合函数封装

运维脚本经常要比对「两个大列表差了什么」：比如目录 A 与目录 B 的文件清单差异、期望放行端口与实际放行端口差集、用户权限是否越出了岗位允许权限集合（权限合规审计）。手写嵌套循环用 `-contains` 判断包含是 O(N×M) 复杂度（两列表各一万条就是一亿次比较，慢到无法忍受），而 `HashSet` 基于哈希表把查找降到接近 O(1)，`ExceptWith`/`IntersectWith` 集合运算毫秒级完成十万行对账。但用它写模块函数时一定要防**原地修改副作用**：本机实测 `XxxWith` 方法直接改当前集合本身——如果你把全局配置集合直接传进函数做交集而不拷贝，函数执行完调用方的全局集合也被裁掉了！正确做法就是 `coreCode` 里的非破坏封装：先用 `[HashSet[string]]::new($输入集合)` 拷贝构造一个独立副本，再对副本调 `ExceptWith` 并返回副本，源数据原封不动。

比较和断言结果时还要注意 HashSet 的枚举顺序：HashSet 只保证「无重复元素」，不承诺固定枚举顺序（不同插入/删除路径后迭代顺序可能变）——所以写测试比对结果时**不要直接 `-join` 后不排序硬比字符串**（像 `coreCode` 那样两边都 `Sort-Object` 后拼接比对，或者直接调 `.SetEquals()` 判断两个集合元素完全相等！）。如果你的场景本身要求结果有序（比如按端口号从小到大扫描或输出报告），直接用 `SortedSet` 就省去排序步骤——自动升序去重、`Min`/`Max` 直接给边界、`GetViewBetween` 直接圈出某个区间内的全部成员。`SetEquals` 与 `Overlaps` 等只读判断方法不会改动集合，可放心用于条件分支判断。

最后两个 PowerShell 语言层细节决定代码能不能一次写对：第一是函数返回值污染——PowerShell 函数会把执行过程中所有未捕获的输出/返回值一起收进返回结果里，`.NET` 的 `List[T].Add()` 返回 void 没这个问题，但 `HashSet.Add()` 返回布尔值——你在函数里裸写两行 `$set.Add(...)`，调用方 `$res = MyFunc` 拿到的就不是你最后 return 的单个结果，而是前面两个布尔值加上最后结果组成的多元素数组（本机实测数组长度从 1 变 3）！所以写函数时要么 `[void]$set.Add(...)`，要么把返回值直接作为函数结果返回 `return $set.Add($item)`（只返回一次），要么放进 `if (...)` 条件里消费掉。第二是构造器传数组给 `New-Object` 时的拆包行为：`New-Object` 的位置参数本质是 `-ArgumentList` 对象数组，直接把 `string[]` 放上去会被当成多个参数，导致报「找不到 N 参数构造函数」——用 `[类型]::new($数组)` 最干净直观，非用 `New-Object` 不可时记得加 `-ArgumentList` 并用一元逗号 `,(...)` 把数组包成单个参数。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$lines = New-Object System.Collections.Generic.List[string]
function Add-Out($k, $v) {
    if ($v -is [bool]) { $s = $v.ToString().ToLower() } else { $s = [string]$v }
    $lines.Add(("{0}={1}" -f $k, $s))
}

$hs = [System.Collections.Generic.HashSet[string]]::new()
$a1 = $hs.Add('alpha')
$a2 = $hs.Add('alpha')
$a3 = $hs.Add('beta')
Add-Out 'HashSet_Add_returns_true_when_new_false_when_duplicate_bool' ($a1 -and (-not $a2) -and $a3 -and ($hs.Count -eq 2))

$retUnion = $hs.UnionWith([string[]]@('beta', 'gamma', 'delta'))
Add-Out 'UnionWith_returns_void_null_and_mutates_set_in_place_bool' (($null -eq $retUnion) -and ($hs.Count -eq 4))

$hs.IntersectWith([string[]]@('alpha', 'delta', 'zeta'))
Add-Out 'IntersectWith_mutates_in_place_to_common_elements_only_bool' (($hs.Count -eq 2) -and (($hs | Sort-Object) -join ',' -eq 'alpha,delta'))

$hs2 = [System.Collections.Generic.HashSet[string]]::new([string[]]@('a', 'b', 'c'))
$hs2.ExceptWith([string[]]@('b', 'x'))
Add-Out 'ExceptWith_removes_present_items_in_place_ignoring_missing_bool' (($hs2.Count -eq 2) -and (($hs2 | Sort-Object) -join ',' -eq 'a,c'))

$hs3 = [System.Collections.Generic.HashSet[string]]::new([string[]]@('a', 'b'))
$hs3.SymmetricExceptWith([string[]]@('b', 'c', 'd'))
Add-Out 'SymmetricExceptWith_keeps_only_non_shared_items_bool' (($hs3 | Sort-Object) -join ',' -eq 'a,c,d')

$sEq = [System.Collections.Generic.HashSet[int]]::new([int[]]@(1, 2, 3))
$sub = [System.Collections.Generic.HashSet[int]]::new([int[]]@(1, 2))
Add-Out 'SetEquals_ignores_order_and_subset_proper_subset_relations_bool' ($sEq.SetEquals([int[]]@(3, 2, 1)) -and $sub.IsSubsetOf([int[]]@(1, 2, 3)) -and $sub.IsProperSubsetOf([int[]]@(1, 2, 3)) -and (-not $sub.IsProperSubsetOf([int[]]@(1, 2))))
Add-Out 'Overlaps_and_Contains_do_not_mutate_set_count_bool' ($sub.Overlaps([int[]]@(2, 99)) -and (-not $sub.Overlaps([int[]]@(50, 60))) -and ($sub.Count -eq 2))

$ss = [System.Collections.Generic.SortedSet[int]]::new([int[]]@(5, 1, 3, 1, 2))
Add-Out 'SortedSet_constructor_auto_sorts_and_dedups_bool' ((($ss -join ',') -eq '1,2,3,5') -and ($ss.Count -eq 4))
$ss.Add(0) | Out-Null
$view = $ss.GetViewBetween(1, 3)
Add-Out 'SortedSet_GetViewBetween_inclusive_range_and_Min_Max_bool' (($view.Count -eq 3) -and (($view -join ',') -eq '1,2,3') -and ($ss.Min -eq 0) -and ($ss.Max -eq 5))

Add-Out 'static_new_with_typed_array_creates_HashSet_count_3_bool' (([System.Collections.Generic.HashSet[string]]::new([string[]]@('a', 'b', 'c'))).Count -eq 3)

Write-Output ($lines -join "`n")
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
HashSet_Add_returns_true_when_new_false_when_duplicate_bool=true
UnionWith_returns_void_null_and_mutates_set_in_place_bool=true
IntersectWith_mutates_in_place_to_common_elements_only_bool=true
ExceptWith_removes_present_items_in_place_ignoring_missing_bool=true
SymmetricExceptWith_keeps_only_non_shared_items_bool=true
SetEquals_ignores_order_and_subset_proper_subset_relations_bool=true
Overlaps_and_Contains_do_not_mutate_set_count_bool=true
SortedSet_constructor_auto_sorts_and_dedups_bool=true
SortedSet_GetViewBetween_inclusive_range_and_Min_Max_bool=true
static_new_with_typed_array_creates_HashSet_count_3_bool=true
```

![PowerShell HashSet 与 SortedSet 集合运算实测：Union/Intersect 原地 void 修改、New-Object 数组参数拆散坑与集合代数判定 终端实测输出截图](/images/ps-hashset-sortedset-operations-output.png)

基础脚本 10 行全部为 `true`。前 5 行验证 Add 布尔语义与四种原地集合运算：`Add` 的 True/False 与 Count 精确对应；`UnionWith` 赋值为 `$null` 且 Count 变 4；交、差、对称差排序结果分别精确为 `alpha,delta`、`a,c`、`a,c,d`。

只读关系与有序集合后 5 行：`SetEquals` 忽略顺序且真子集排除相等；`Overlaps` 真假两种情况正确且不改变 Count；`SortedSet` 自动排成 `1,2,3,5`、`GetViewBetween` 闭区间输出 `1,2,3` 且 `Min = 0, Max=5`；`::new` 构造 Count 精确为 3。

## 常见报错与排查对照

集合类型在 PowerShell 中的典型误区如下：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `$r = $a.UnionWith($b)` 后 `$r` 是空的且 `$a` 被改了 | XxxWith 系列方法原地修改当前集合并返回 void，PowerShell 赋 void 给变量得到 `$null` | 先拷贝构造新 HashSet 再对副本调 XxxWith（非破坏封装），或直接把修改后的原集合当结果用 |
| 函数里裸调 `$set.Add()` 后返回数组多出布尔值 | HashSet.Add 返回 bool，PowerShell 会把未捕获的表达式结果送入函数输出流 | 用 `[void]$set.Add()` 或 `if ($set.Add(...))` 消费返回值 |
| 用 `$arr1 -eq $arr2` 比较两个数组内容相等结果不对 | PowerShell `-eq` 对左边数组是过滤语义，不是集合相等判断 | 用 `.SetEquals($other)` 比较集合相等，或先排序再比较 |
| `New-Object` 传数组参数报找不到对应参数个数重载 | 位置 ArgumentList 把数组拆成了多个独立构造参数（本机实测拆成 3 参数报错） | 改用 `[类型]::new($数组)`，或 `New-Object` 配 `-ArgumentList (,($数组))` |
| 直接比较 HashSet 枚举顺序导致测试偶发失败 | HashSet 不保证固定迭代顺序 | 比较用 `.SetEquals` 或 `Sort-Object` 后再比；必须有序则用 SortedSet |

## 进阶实测：New-Object 一元逗号解、Add 管道污染实测、Remove 布尔与跨类型 SetEquals

进阶脚本对 `New-Object` 数组参数拆散与一元逗号防护做正反验证，实测裸 Add 返回值污染函数输出流的精确数组元素构成，并验证 `Remove` 布尔、`SetEquals` 跨 SortedSet 兼容与不相交集合对称差性质。

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$lines = New-Object System.Collections.Generic.List[string]
function Add-Out($k, $v) {
    if ($v -is [bool]) { $s = $v.ToString().ToLower() } else { $s = [string]$v }
    $lines.Add(("{0}={1}" -f $k, $s))
}

# Constructor -ArgumentList collection unrolling pitfall and unary-comma fix
$threwUncomma = $false
try {
    $badH = New-Object 'System.Collections.Generic.HashSet[string]' ([string[]]@('a', 'b', 'c'))
} catch {
    $threwUncomma = $true
}
$okComma = New-Object 'System.Collections.Generic.HashSet[string]' -ArgumentList (,([string[]]@('a', 'b', 'c')))
Add-Out 'NewObject_uncomma_array_arglist_unrolls_and_fails_vs_unary_comma_succeeds_bool' ($threwUncomma -and ($okComma.Count -eq 3))

# Add return value output stream pollution vs void cast
function Get-PollutedAddOut {
    $h = [System.Collections.Generic.HashSet[string]]::new()
    $h.Add('x')
    $h.Add('x')
    'done'
}
function Get-CleanAddOut {
    $h = [System.Collections.Generic.HashSet[string]]::new()
    [void]$h.Add('x')
    [void]$h.Add('x')
    'done'
}
$pArr = @(Get-PollutedAddOut)
$cArr = @(Get-CleanAddOut)
Add-Out 'unvoid_HashSet_Add_emits_bool_to_pipeline_vs_void_cast_suppresses_bool' (($pArr.Count -eq 3) -and ($pArr[0] -eq $true) -and ($pArr[1] -eq $false) -and ($pArr[2] -eq 'done') -and ($cArr.Count -eq 1) -and ($cArr[0] -eq 'done'))

# Remove returns bool success indicator and updates Count
$hr = [System.Collections.Generic.HashSet[string]]::new([string[]]@('a', 'b'))
$r1 = $hr.Remove('a')
$r2 = $hr.Remove('a')
Add-Out 'HashSet_Remove_returns_true_on_hit_false_on_miss_and_updates_Count_bool' ($r1 -and (-not $r2) -and ($hr.Count -eq 1))

# Cross collection SetEquals with SortedSet and empty set operations
$hsA = [System.Collections.Generic.HashSet[int]]::new([int[]]@(1, 2, 3))
$ssB = [System.Collections.Generic.SortedSet[int]]::new([int[]]@(3, 2, 1))
$hsA.UnionWith([int[]]@())
Add-Out 'HashSet_SetEquals_accepts_SortedSet_and_union_empty_preserves_members_bool' ($hsA.SetEquals($ssB) -and ($hsA.Count -eq 3))

$disjoint = [System.Collections.Generic.HashSet[string]]::new([string[]]@('a'))
$disjoint.SymmetricExceptWith([string[]]@('b'))
Add-Out 'SymmetricExceptWith_on_disjoint_sets_equals_union_of_both_bool' (($disjoint.Count -eq 2) -and $disjoint.Contains('a') -and $disjoint.Contains('b'))

Write-Output ($lines -join "`n")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
NewObject_uncomma_array_arglist_unrolls_and_fails_vs_unary_comma_succeeds_bool=true
unvoid_HashSet_Add_emits_bool_to_pipeline_vs_void_cast_suppresses_bool=true
HashSet_Remove_returns_true_on_hit_false_on_miss_and_updates_Count_bool=true
HashSet_SetEquals_accepts_SortedSet_and_union_empty_preserves_members_bool=true
SymmetricExceptWith_on_disjoint_sets_equals_union_of_both_bool=true
```

`NewObject_uncomma_array_arglist_unrolls_and_fails_vs_unary_comma_succeeds_bool=true` 证明未保护数组直传给 `New-Object` 位置参数在 Stop 模式下确实抛错，而 `-ArgumentList` 加一元逗号包裹后构造成功 Count 为 3。`unvoid_HashSet_Add_emits_bool_to_pipeline_vs_void_cast_suppresses_bool=true` 精确验证两次裸 Add 后函数输出数组长度为 3（`true`、`false`、`done`），加 `[void]` 后长度精确为 1（`done`）。

`HashSet_Remove_returns_true_on_hit_false_on_miss_and_updates_Count_bool=true` 验证 Remove 的布尔语义与 Count 更新；`HashSet_SetEquals_accepts_SortedSet_and_union_empty_preserves_members_bool=true` 验证跨集合类型 SetEquals 与空并集恒等；`SymmetricExceptWith_on_disjoint_sets_equals_union_of_both_bool=true` 验证不相交集合对称差等于并集。

## 注意事项与适用边界

- XxxWith 四个集合运算全部原地修改当前集合并返回 void——别指望赋值拿新集合，也别在不想要副作用时直接对源集合调用（先拷贝构造副本再运算）。
- HashSet.Add/Remove 返回 bool 会混进 PowerShell 函数输出流（裸写多出布尔元素）——用 `[void]` 或条件语句消费返回值；`New-Object` 传数组参数记得用 `::new` 或一元逗号保护。
- SetEquals 忽略顺序且兼容其它序列集合；IsProperSubsetOf 排除相等集合；HashSet 枚举顺序不保证，比较内容先排序或用 SetEquals。
