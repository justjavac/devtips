---
title: 结构比较器与 Array.BinarySearch 插点实测
slug: ps-structuralcomparisons-array-binarysearch-complement
summary: 结构比较器支持字节数组键去重与锯齿数组递归；BinarySearch 负数返回值须按插点解码。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-12-30'
publishedAt: '2026-12-30'
tags:
- powershell
- dotnet
- arrays
- binarysearch
---

本篇在 Windows PowerShell 5.1 上用纯内存实测拆解 StructuralComparisons 结构比较器与 Array.BinarySearch 的二分查找契约，重点解决数组相等误判、字节键哈希合并失败和负数插点误读三类问题。

在 PowerShell 里比较两个数组，最自然的写法 $a -eq $b 其实根本不是布尔相等判断：当左操作数是数组时，-eq 会退化成元素过滤运算符，返回所有与右侧相等的元素组成的集合。哪怕改用数组自带的 Equals 方法，比较的也只是引用身份而非内容。StructuralComparisons 提供了真正面向内容的 StructuralEqualityComparer 与面向字典序的 StructuralComparer，但它们的行为有不少反直觉边界：一维嵌套锯齿数组可以递归深比较，二维矩形 int[,] 却直接抛参数异常；Equals 遇到长度不等温和返回 False，Compare 遇到长度不等却坚决抛异常。

把 StructuralEqualityComparer 传给非泛型 Hashtable 构造函数，是让 byte[] 这类缓冲区按内容当字典键的标准做法。然而即便比较器配对了，PowerShell 中括号索引语法还会横插一杠：把一个字节数组变量放进 $ht[$bytes] 中括号里，PowerShell 会把它展开成索引器参数列表，结果取回一串空值；只有改用 Item 方法调用才能把数组整体作为单个键传入。这个坑在代码审查时极难肉眼发现，因为索引赋值和 ContainsKey 看起来都正常。

另一半主题 Array.BinarySearch 则是典型的底层契约严格型 API：它不检查输入是否已排序，对乱序数组查存在的值会静默返回负数假阴性；返回值里的 -1 也不表示笼统的未找到，而是插点 0 的取反编码；重复元素直接二分命中中间项，不保证给首个索引。本篇通过反射统计重载分布、实测 4 参窗口的绝对插点夹取、对比参数越界的三类异常链，并组合 Ordinal 与 OrdinalIgnoreCase 比较器、LowerBound 手写循环以及锯齿数组行排序，给出可以直接搬进生产脚本的确定性写法。全程无网络、无文件、无子进程，断言只锁定异常类型 FullName 链而不依赖本地化报错文案。

## 操作与核心参数

这段核心代码串起五组对照：默认 Equals 与结构 Equals 的差异、结构比较器驱动的 Hashtable 合并 byte[] 键及 Item 与中括号取值差别、35 未命中的两种插点公式、重复 20 的 BinarySearch 下标与手写 LowerBound 对比，以及不等长数组调 Compare 的异常类型链。输出全为纯 ASCII 文本，连续运行逐字节一致。

```powershell
$ErrorActionPreference = 'Stop'
$eq = [System.Collections.StructuralComparisons]::StructuralEqualityComparer
$cmp = [System.Collections.StructuralComparisons]::StructuralComparer
$lines = New-Object System.Collections.Generic.List[string]
$a = [int[]]@(1, 2, 3)
$b = [int[]]@(1, 2, 3)
$lines.Add('default_dot_equals=' + [string]$a.Equals($b))
$lines.Add('struct_eq=' + [string]$eq.Equals($a, $b))
$k1 = [byte[]]@(10, 20, 30)
$k2 = [byte[]]@(10, 20, 30)
$ht = [System.Collections.Hashtable]::new($eq)
$ht.Add($k1, 'FIRST')
$ht[$k2] = 'SECOND'
$br = $ht[$k2]
$lines.Add('ht_count=' + $ht.Count + ' item_k1=' + $ht.Item($k1))
$lines.Add('bracket_result_count=' + @($br).Count)
$arr = [int[]]@(10, 20, 30, 40, 50)
$r35 = [System.Array]::BinarySearch($arr, 35)
$pos35 = (-bnot $r35)
$lines.Add('search35_raw=' + $r35 + ' insert_pos=' + $pos35 + ' formula2=' + (-1 - $r35))
$dup = [int[]]@(10, 20, 20, 20, 30)
$rDup = [System.Array]::BinarySearch($dup, 20)
$lo = 0
$hi = $dup.Length
while ($lo -lt $hi) {
  $mid = [int][Math]::Floor(($lo + $hi) / 2)
  if ($dup[$mid] -lt 20) { $lo = $mid + 1 } else { $hi = $mid }
}
$lines.Add('dup_hit_idx=' + $rDup + ' lower_bound_idx=' + $lo)
$x = [int[]]@(1, 2)
$y = [int[]]@(1, 2, 0)
try { $null = $cmp.Compare($x, $y); $lines.Add('diff_len_cmp=NO_ERR') } catch {
  $ex = $_.Exception
  $names = @()
  while ($null -ne $ex) { $names += $ex.GetType().FullName; $ex = $ex.InnerException }
  $lines.Add('diff_len_cmp=' + ($names -join '>'))
}
[Console]::Out.Write(($lines -join "`n") + "`n")
```

| API / 重载 / 属性 | 作用与参数契约 | Windows PowerShell 5.1 实测边界 |
|---|---|---|
| StructuralEqualityComparer 属性 | 返回实现 IEqualityComparer 的结构相等比较器单例 | Equals 比内容并支持一维嵌套递归；不等长返回 False，矩形多维数组抛 ArgumentException |
| StructuralComparer 属性 | 返回实现非泛型 IComparer 的字典序比较器单例 | 按首差元素定方向，符号取反；要求两边元素个数相等且元素可相互比较，否则抛参数异常 |
| Hashtable 传比较器构造函数重载 | 构造参数接收 IEqualityComparer 的非泛型哈希表 | byte[] 键按内容合并，Count 保持 1；取值用 Item 方法，中括号会把字节数组拆成多个下标 |
| BinarySearch 两参基础查找重载 | 参数为 array 与 value，要求已按对应顺序升序排列 | 命中返回非负下标；未命中返回插点按位取反负数，查比最小值还小的值返回 -1 代表插点 0 |
| BinarySearch 区间四参查找重载 | 参数为 array、startIndex、length、value | 命中与插点都按原数组绝对下标返回，插点夹在 startIndex 到 startIndex 加 length 的闭区间 |
| BinarySearch 自定义比较器重载 | 额外接收非泛型 IComparer 对象作为排序口径 | 传 StringComparer.Ordinal 等显式比较器结果可跨文化复现；数组必须先用同一比较器排序 |
| BinarySearch 负返回值解码与下界循环 | 插点位置为按位取反运算或算术式 -1 减原始值 | 只取某个重复元素位置用返回下标即可，若需首个匹配下标要自己写双指针下界二分循环 |

## 用内容字节块做缓存键并在有序索引上定位区间

设想你在维护本地分片缓存与索引网关：缓存层收到 byte[] 分片，需要按内容识别重复分片合并计数；索引层保存已排序的整数时间桶数组，既查时间戳是否存在，也在未命中时定位插入或分段路由位置，还经常只查一段范围切片。若直接拿 byte[] 做默认 Hashtable 键，并用 -eq 或数组 Equals 判断内容、把 -1 当统一未找到标记，会在键合并与下标两层同时出错。

落地时分两层处理。键值层用 StructuralEqualityComparer 构造非泛型 Hashtable，让内容相同的 byte[] 合并为同一个键并覆盖更新值；读值统一先赋键变量再调 Item 方法，避开中括号展开数组的坑。相等判断只用 Equals，排序比较才用 Compare 并保证两边等长；二维矩阵先展平或逐行比较，不要直接丢给结构比较器。

查询层统一调用 [System.Array]::BinarySearch，参数数组一律先赋变量。非负返回值表示命中下标，负数用 -bnot 解码插点。区间查询用四参或五参重载并记住结果是绝对下标；需要首个重复值时配 LowerBound 双指针循环。预期结果是缓存键按内容精确去重、插点可预测、参数越界异常类别明确，全程毫秒级完成。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
function Get-ExcChain([scriptblock]$Action) {
  try { $null = & $Action; return 'NO_ERR' } catch {
    $names = @()
    $ex = $_.Exception
    while ($null -ne $ex) { $names += $ex.GetType().FullName; $ex = $ex.InnerException }
    return ($names -join '>')
  }
}
function Run-Val([scriptblock]$Action) {
  try { $v = & $Action; if ($null -eq $v) { return 'NULL' } else { return [string]$v } } catch {
    $names = @()
    $ex = $_.Exception
    while ($null -ne $ex) { $names += $ex.GetType().FullName; $ex = $ex.InnerException }
    return 'ERR:' + ($names -join '>')
  }
}
function Invoke-Check([scriptblock]$Action) {
  try {
    $r = & $Action
    return ($r -is [bool] -and $r)
  } catch {
    return $false
  }
}

$eq = [System.Collections.StructuralComparisons]::StructuralEqualityComparer
$cmp = [System.Collections.StructuralComparisons]::StructuralComparer
$argErr = 'System.Management.Automation.MethodInvocationException>System.ArgumentException'
$runArgErr = 'ERR:' + $argErr

$rTypes = Invoke-Check {
  return ($eq.GetType().FullName -eq 'System.Collections.StructuralEqualityComparer' -and $cmp.GetType().FullName -eq 'System.Collections.StructuralComparer' -and $eq.GetType() -ne $cmp.GetType() -and $eq -is [System.Collections.IEqualityComparer] -and $cmp -is [System.Collections.IComparer])
}

$rDefaultEq = Invoke-Check {
  $a = [int[]]@(1, 2, 3)
  $b = [int[]]@(1, 2, 3)
  $self = $a.Equals($a)
  $cross = $a.Equals($b)
  $refEq = [object]::ReferenceEquals($a, $b)
  $filterCount = @($a -eq $b).Count
  $c = [int[]]@(2, 1, 2)
  $filterTwo = @($c -eq 2).Count
  return ($self -and (-not $cross) -and (-not $refEq) -and $filterCount -eq 0 -and $filterTwo -eq 2)
}

$rEqHashLen = Invoke-Check {
  $a = [int[]]@(1, 2, 3)
  $b = [int[]]@(1, 2, 3)
  $short = [int[]]@(1, 2)
  $oi = [object[]]@(1, 2, 3)
  $oiDiff = [object[]]@(1, 2, 9)
  $h1 = $eq.GetHashCode($a)
  $h2 = $eq.GetHashCode($b)
  $h1Again = $eq.GetHashCode($a)
  return ($eq.Equals($a, $b) -and (-not $eq.Equals($short, $a)) -and $h1 -eq $h2 -and $h1 -eq $h1Again -and $eq.Equals($a, $oi) -and (-not $eq.Equals($a, $oiDiff)))
}

$rJagged = Invoke-Check {
  $j1 = [object[]]@([int[]]@(1, 2), 'x')
  $j2 = [object[]]@([int[]]@(1, 2), 'x')
  $j3 = [object[]]@([int[]]@(1, 3), 'x')
  $in1 = $j1[0]
  $in2 = $j2[0]
  $innerSameRef = [object]::ReferenceEquals($in1, $in2)
  $h1 = $eq.GetHashCode($j1)
  $h2 = $eq.GetHashCode($j2)
  return ($eq.Equals($j1, $j2) -and (-not $eq.Equals($j1, $j3)) -and $h1 -eq $h2 -and (-not $innerSameRef))
}

$rRectThrows = Invoke-Check {
  $m1 = New-Object 'int[,]' 2, 2
  $m2 = New-Object 'int[,]' 2, 2
  $vals = @(1, 2, 3, 4)
  for ($i = 0; $i -lt 4; $i++) {
    $row = [int][Math]::Floor($i / 2)
    $col = $i % 2
    $null = $m1.SetValue($vals[$i], $row, $col)
    $null = $m2.SetValue($vals[$i], $row, $col)
  }
  $eqRes = Run-Val { $eq.Equals($m1, $m2) }
  $hashRes = Run-Val { $eq.GetHashCode($m1) }
  return ($eqRes -eq $runArgErr -and $hashRes -eq $runArgErr)
}

$rLexSigns = Invoke-Check {
  $x = [int[]]@(1, 999)
  $y = [int[]]@(2, 0)
  $same1 = [int[]]@(1, 2)
  $same2 = [int[]]@(1, 2)
  $sa = [string[]]@('a')
  $sb = [string[]]@('b')
  $c1 = $cmp.Compare($x, $y)
  $c2 = $cmp.Compare($y, $x)
  $c3 = $cmp.Compare($same1, $same2)
  $c4 = $cmp.Compare($sa, $sb)
  return ($c1 -lt 0 -and $c2 -gt 0 -and $c3 -eq 0 -and $c4 -lt 0 -and $c1 -eq (-1 * $c2))
}

$rCmpErrors = Invoke-Check {
  $p1 = [int[]]@(1, 2)
  $p2 = [int[]]@(1, 2, 0)
  $ti = [int[]]@(1)
  $ts = [string[]]@('a')
  $lenRes = Run-Val { [string]($cmp.Compare($p1, $p2)) }
  $typeRes = Run-Val { [string]($cmp.Compare($ti, $ts)) }
  $lenEq = $eq.Equals($p1, $p2)
  return ($lenRes -eq $runArgErr -and $typeRes -eq $runArgErr -and (-not $lenEq))
}

$rByteKeys = Invoke-Check {
  $k1 = [byte[]]@(10, 20, 30)
  $k2 = [byte[]]@(10, 20, 30)
  $k3 = [byte[]]@(10, 20, 31)
  $htDef = [System.Collections.Hashtable]::new()
  $htDef[$k1] = 'A'
  $htDef[$k2] = 'B'
  $htEq = [System.Collections.Hashtable]::new($eq)
  $htEq.Add($k1, 'VAL_A')
  $htEq[$k2] = 'VAL_B'
  $br = $htEq[$k2]
  $nonNullBr = @($br | Where-Object { $null -ne $_ }).Count
  return ($htDef.Count -eq 2 -and $htDef.Item($k1) -eq 'A' -and $htDef.Item($k2) -eq 'B' -and $htEq.Count -eq 1 -and $htEq.ContainsKey($k2) -and $htEq.Item($k1) -eq 'VAL_B' -and $htEq.Item($k2) -eq 'VAL_B' -and (-not $htEq.ContainsKey($k3)) -and @($br).Count -eq 3 -and $nonNullBr -eq 0)
}

$rBsMeta = Invoke-Check {
  $bsMethods = @([System.Array].GetMethods() | Where-Object { $_.Name -eq 'BinarySearch' })
  $arities = @()
  foreach ($m in $bsMethods) { $arities += $m.GetParameters().Count }
  $arityCounts = ($arities | Group-Object | Sort-Object Name | ForEach-Object { $_.Name + 'x' + $_.Count }) -join ','
  return ($bsMethods.Count -eq 8 -and $arityCounts -eq '2x2,3x2,4x2,5x2')
}

$rBsComplement = Invoke-Check {
  $arr = [int[]]@(10, 20, 30, 40, 50)
  $r30 = [System.Array]::BinarySearch($arr, 30)
  $r10 = [System.Array]::BinarySearch($arr, 10)
  $r50 = [System.Array]::BinarySearch($arr, 50)
  $r35 = [System.Array]::BinarySearch($arr, 35)
  $r5 = [System.Array]::BinarySearch($arr, 5)
  $r99 = [System.Array]::BinarySearch($arr, 99)
  $p35 = (-bnot $r35)
  $p5 = (-bnot $r5)
  $p99 = (-bnot $r99)
  $arithOk = ($p35 -eq (-1 - $r35)) -and ($p5 -eq (-1 - $r5)) -and ($p99 -eq (-1 - $r99))
  $roundTrip = ((-bnot $p35) -eq $r35) -and ((-bnot $p5) -eq $r5) -and ((-bnot $p99) -eq $r99)
  return ($r30 -eq 2 -and $r10 -eq 0 -and $r50 -eq 4 -and $r35 -eq -4 -and $r5 -eq -1 -and $r99 -eq -6 -and $p35 -eq 3 -and $p5 -eq 0 -and $p99 -eq $arr.Length -and $arithOk -and $roundTrip -and $r30.GetType().FullName -eq 'System.Int32')
}

$results = [ordered]@{
  comparer_types_and_interfaces = $rTypes
  default_array_eq_is_reference = $rDefaultEq
  struct_eq_hash_and_length_rules = $rEqHashLen
  jagged_arrays_recursive_equality = $rJagged
  rectangular_multidim_throws_argument = $rRectThrows
  lexicographic_compare_signs = $rLexSigns
  compare_unequal_len_and_type_throw = $rCmpErrors
  byte_array_keys_hashtable_structural = $rByteKeys
  binarysearch_overloads_eight_arities = $rBsMeta
  binarysearch_complement_insertion = $rBsComplement
}
$falseKeys = @($results.Keys | Where-Object { $results[$_] -ne $true })
if ($results.Count -ne 10 -or $falseKeys.Count -ne 0) {
  throw ('checks failed: ' + ($falseKeys -join ','))
}
foreach ($k in $results.Keys) {
  Write-Output ($k + '=true')
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
comparer_types_and_interfaces=true
default_array_eq_is_reference=true
struct_eq_hash_and_length_rules=true
jagged_arrays_recursive_equality=true
rectangular_multidim_throws_argument=true
lexicographic_compare_signs=true
compare_unequal_len_and_type_throw=true
byte_array_keys_hashtable_structural=true
binarysearch_overloads_eight_arities=true
binarysearch_complement_insertion=true
```

![结构比较器与 Array.BinarySearch 插点实测 终端实测输出截图](/images/ps-structuralcomparisons-array-binarysearch-complement-output.png)

先看 `comparer_types_and_interfaces=true` 与 `default_array_eq_is_reference=true` 揭示的基础错位。StructuralComparisons 的两个静态属性返回不同运行时类型：StructuralEqualityComparer 的类型 FullName 是 System.Collections.StructuralEqualityComparer，实现非泛型 IEqualityComparer；StructuralComparer 的类型 FullName 是 System.Collections.StructuralComparer，实现非泛型 IComparer，二者 Type 对象不相等。普通数组实例直接调 Equals 走的是 Object 默认引用相等：两个分别创建的 [int[]]@(1,2,3) 引用不同，ReferenceEquals 为 False，a.Equals(b) 为 False，只有 a.Equals(a) 为 True。而写 $a -eq $b 更隐蔽：左侧是数组时 -eq 是过滤运算符，含义是挑出与右侧相等的左侧元素，两个不同数组比较结果不是布尔 False 而是 0 个元素的输出集合，@(...) 计数为 0；对 [int[]]@(2,1,2) 写 -eq 2 则筛出 2 个元素。若把 $a -eq $b 直接放进 if 条件，筛出空数组时当假、筛出非空匹配元素时又当真——判断数组内容相等绝不能用 -eq 返回值当布尔。

`struct_eq_hash_and_length_rules=true` 与 `jagged_arrays_recursive_equality=true` 验证了结构相等的真实边界。内容相同的两个独立 int[] 调 $eq.Equals 返回 True，GetHashCode 相等且同一数组两次计算哈希不变（哈希整数本身不硬编码，只比较相等关系）。长度 2 对长度 3 的不等长数组调 Equals 温和返回 False 不抛错。跨静态类型也能相等：int[] 的 (1,2,3) 与 object[] 里装箱的 (1,2,3) 结构相等返回 True，因为逐位置比元素值而非数组类型标签；改一个元素值则变 False。嵌套递归同样成立：$j1 与 $j2 的外层 object[] 各自持有引用不同的内层 int[]（ReferenceEquals 确认 False），内层值都是 (1,2) 配字符串 x 时 $eq.Equals 返回 True 且嵌套结构哈希相等；内层改成 (1,3) 则返回 False。只要每层容器都是一维数组，比较器就逐层按元素内容递归展开，不看内层数组引用身份。

反直觉边界集中在 `rectangular_multidim_throws_argument=true`、`lexicographic_compare_signs=true` 与 `compare_unequal_len_and_type_throw=true`。两个 2 乘 2 矩形 int[,] 填入相同 1、2、3、4（用 SetValue 赋值并用 $null 吞掉返回值）后，$eq.Equals 与 $eq.GetHashCode 在 Run-Val 下双双返回 ERR 加异常链，核心链精确是 MethodInvocationException 接 System.ArgumentException（完整前缀为 System.Management.Automation）。原因是数组实现 IStructuralEquatable 时要求秩为 1，int[,] 秩为 2 触发参数校验；锯齿数组外层秩 1、内层也秩 1，所以每层都合法。字典序 Compare 按首差元素定方向：(1,999) 对 (2,0) 小于 0，999 远大于 0 也无关，第二位根本轮不到比；交换顺序后大于 0，两方向值精确互为相反数；相同内容返回 0；字符串数组 a 对 b 小于 0。但前缀 (1,2) 对 (1,2,0) 调 Compare 不会把短的排前面，而是抛同样的 ArgumentException 链；int[] 的 1 与 string[] 的 a 跨类型比大小也抛 ArgumentException 链。结构字典序面向固定长度元组设计，不支持变长前缀排序。

第七行 `byte_array_keys_hashtable_structural=true` 是最实用的键去重场景。两个内容相同的 byte[]（10,20,30）与末字节不同的第三键（10,20,31）分别测试：默认 Hashtable 用前两个键依次存 A、B 后 Count 为 2，Item 分别取回 A 和 B，说明默认按引用哈希把同内容不同对象当成了两个键。传入 $eq 构造的 Hashtable 先 Add 第一键再对第二等值键做索引器赋值后 Count 为 1，ContainsKey 对第二副本返回 True，Item 传任一等值键都取到最新值 VAL_B，对第三键 ContainsKey 为 False。但把 $k2 这个 byte[] 变量直接写进 $htEq[$k2] 中括号取值时，拿到的是长度为 3 的 Object[] 且 3 个元素全为 null——中括号索引语法把数组变量展开成多下标参数列表去解析了，而 .Item($k2) 方法调用把 $k2 作为单个 object 键传入立即精确命中。最后 `binarysearch_overloads_eight_arities=true` 与 `binarysearch_complement_insertion=true` 切入二分查找：反射统计 [System.Array] 的 BinarySearch 精确 8 个重载，参数个数分布拼接精确为 2x2,3x2,4x2,5x2（2 到 5 参各 2 个，覆盖非泛型 Array 与泛型 T[] 家族）。有序数组 [10,20,30,40,50] 查 30、10、50 返回 2、0、4（System.Int32）；查 35、5、99 原始返回 -4、-1、-6，用按位取反（-bnot）与算术式（-1 减原值）两种公式都解码出 3、0、5，反向取反插点也精确还原负数。切记查比最小值还小的 5 返回 -1 代表「插在下标 0」而不是通用未找到码，查 99 解码得 5 正好等于 Length 追加位置。

## 常见报错与排查对照

下表汇总结构比较与二分查找在 PowerShell 5.1 中最常踩到的异常类型链与静默错误现象。第一列异常链均按 .Exception 逐层取 InnerException 的 FullName 用大于号连接得出，不受系统显示语言影响。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用 $a -eq $b 判断数组内容相等误进分支 | PowerShell 对左数组的 -eq 是元素过滤而非相等判断 | 改用结构相等比较器的 Equals 方法并先赋好数组变量再传参 |
| int[,] 矩形数组调结构 Equals 或哈希抛错 | 异常链末端为 System.ArgumentException，多维数组秩不是 1 | 二维矩阵先展平为一维 int[] 再比较，或写逐行比较循环 |
| 不同长度数组调 StructuralComparer.Compare 报错 | 链末端 ArgumentException：结构字典序要求元素个数相同 | 需要变长排序时包自定义比较器补长度决胜，不要直接传不等长数组 |
| byte[] 键用中括号 $ht[$bytes] 取值得到空数组 | PowerShell 中括号把字节数组展开成多个索引参数 | 改用 $ht.Item($bytes) 方法取值，或用 set_Item 方法更新值 |
| BinarySearch 查比最小元素还小的值返回 -1 | 返回 -1 代表插点为 0，并非通用的未找到错误码 | 先判断返回值是否非负区分命中，负数统一用 -bnot 解码插点 |
| 区间越界只 catch ArgumentOutOfRangeException 漏接 | startIndex 加 length 超尾抛 ArgumentException 而非其派生类 | 按完整异常类型链记录并统一捕获参数异常基类分支处理 |
| 数组含目标值但 BinarySearch 返回负数 | 输入数组未按所用比较器升序排列导致二分剪枝错误 | 先用 Array.Sort 按同一比较器排序，或临时改用 IndexOf 线性查 |

## 进阶实测：区间绝对下标、异常链分裂与比较器一致性

进阶部分聚焦 BinarySearch 高级重载与边界：四参窗口返回绝对索引还是相对偏移、三类参数错误各自落在哪个异常类型、重复元素为何不能当首个、未排序或比较器顺序不一致怎样静默漏报。同时把 StructuralComparer 直接传给 BinarySearch 和 Array.Sort，观察不等长键触发的三层异常包装链，并用七个覆盖边界与内部点的探测值核对插点左右元素的分割不变量。

```powershell
$ErrorActionPreference = 'Stop'
function Get-ExcChain([scriptblock]$Action) {
  try { $null = & $Action; return 'NO_ERR' } catch {
    $names = @()
    $ex = $_.Exception
    while ($null -ne $ex) { $names += $ex.GetType().FullName; $ex = $ex.InnerException }
    return ($names -join '>')
  }
}
function Run-Val([scriptblock]$Action) {
  try { $v = & $Action; if ($null -eq $v) { return 'NULL' } else { return [string]$v } } catch {
    $names = @()
    $ex = $_.Exception
    while ($null -ne $ex) { $names += $ex.GetType().FullName; $ex = $ex.InnerException }
    return 'ERR:' + ($names -join '>')
  }
}
function Invoke-Check([scriptblock]$Action) {
  try {
    $r = & $Action
    return ($r -is [bool] -and $r)
  } catch {
    return $false
  }
}
function Get-LowerBound($Items, $Target) {
  $lo = 0
  $hi = $Items.Length
  while ($lo -lt $hi) {
    $mid = [int][Math]::Floor(($lo + $hi) / 2)
    if ($Items[$mid] -lt $Target) { $lo = $mid + 1 } else { $hi = $mid }
  }
  return $lo
}

$argChain = 'System.Management.Automation.MethodInvocationException>System.ArgumentException'
$aoorChain = 'System.Management.Automation.MethodInvocationException>System.ArgumentOutOfRangeException'
$anChain = 'System.Management.Automation.MethodInvocationException>System.ArgumentNullException'

$rRangeWindow = Invoke-Check {
  $arr = [int[]]@(10, 20, 30, 40, 50)
  $rHit = [System.Array]::BinarySearch($arr, 1, 3, 30)
  $rMiss = [System.Array]::BinarySearch($arr, 1, 3, 15)
  $rBelow = [System.Array]::BinarySearch($arr, 2, 3, 15)
  $rAbove = [System.Array]::BinarySearch($arr, 1, 3, 99)
  $pMiss = (-bnot $rMiss)
  $pBelow = (-bnot $rBelow)
  $pAbove = (-bnot $rAbove)
  $rtOk = ((-bnot $pMiss) -eq $rMiss) -and ((-bnot $pBelow) -eq $rBelow) -and ((-bnot $pAbove) -eq $rAbove)
  return ($rHit -eq 2 -and $rMiss -eq -2 -and $rBelow -eq -3 -and $rAbove -eq -5 -and $pMiss -eq 1 -and $pBelow -eq 2 -and $pAbove -eq 4 -and $rtOk -and $pBelow -ge 2 -and $pBelow -le 5 -and $pAbove -le (1 + 3))
}

$rRangeExcSplit = Invoke-Check {
  $arr = [int[]]@(10, 20, 30, 40, 50)
  $e1 = Get-ExcChain { [System.Array]::BinarySearch($arr, 4, 3, 30) }
  $e2 = Get-ExcChain { [System.Array]::BinarySearch($arr, 1, 99, 30) }
  $e3 = Get-ExcChain { [System.Array]::BinarySearch($arr, -1, 2, 30) }
  $e4 = Get-ExcChain { [System.Array]::BinarySearch($null, 1) }
  return ($e1 -eq $argChain -and $e2 -eq $argChain -and $e3 -eq $aoorChain -and $e4 -eq $anChain -and $e1 -ne $e3)
}

$rComparerOverloads = Invoke-Check {
  $arr = [int[]]@(10, 20, 30, 40, 50)
  $cmpDef = [System.Collections.Comparer]::Default
  $v35 = 35
  $r3 = [System.Array]::BinarySearch($arr, $v35, $cmpDef)
  $r5In = [System.Array]::BinarySearch($arr, 1, 3, $v35, $cmpDef)
  $r5Left = [System.Array]::BinarySearch($arr, 2, 3, 15, $cmpDef)
  $p5Left = (-bnot $r5Left)
  return ($r3 -eq -4 -and $r5In -eq -4 -and $r5Left -eq -3 -and $p5Left -eq 2 -and (-bnot $p5Left) -eq $r5Left)
}

$rDupLowerBound = Invoke-Check {
  $dup = [int[]]@(10, 20, 20, 20, 30)
  $r = [System.Array]::BinarySearch($dup, 20)
  $lb = Get-LowerBound $dup 20
  $lbLow = Get-LowerBound $dup 5
  $lbHigh = Get-LowerBound $dup 99
  $lbAfterLastDup = Get-LowerBound $dup 21
  $countBeforeLb = @($dup[0..($lb - 1)] | Where-Object { $_ -lt 20 }).Count
  return ($r -eq 2 -and $r -ge 0 -and $dup[$r] -eq 20 -and $lb -eq 1 -and $lbLow -eq 0 -and $lbHigh -eq $dup.Length -and $lbAfterLastDup -eq 4 -and $countBeforeLb -eq ($lb - 0) -and $dup[$lb] -ge 20)
}

$rUnsortedFalseNeg = Invoke-Check {
  $u = [int[]]@(40, 10, 30, 20)
  $idxOf = [System.Array]::IndexOf($u, 20)
  $chain = Get-ExcChain { [System.Array]::BinarySearch($u, 20) }
  $rb = [System.Array]::BinarySearch($u, 20)
  $badPos = (-bnot $rb)
  return ($idxOf -eq 3 -and $u[3] -eq 20 -and $u[0] -gt $u[1] -and $chain -eq 'NO_ERR' -and $rb -eq -3 -and $rb -lt 0 -and $badPos -eq 2 -and (-bnot $badPos) -eq $rb)
}

$rStringComparers = Invoke-Check {
  $strArr = [string[]]@('a', 'b', 'c')
  $ord = [System.StringComparer]::Ordinal
  $oic = [System.StringComparer]::OrdinalIgnoreCase
  $tb = 'B'
  $rOrd = [System.Array]::BinarySearch($strArr, $tb, $ord)
  $rOic = [System.Array]::BinarySearch($strArr, $tb, $oic)
  $ordSorted = [string[]]@('B', 'a')
  $rSameCmpSorted = [System.Array]::BinarySearch($ordSorted, $tb, $ord)
  $badSorted = [string[]]@('a', 'b', 'B', 'C')
  $rWrongOrder = [System.Array]::BinarySearch($badSorted, $tb, $ord)
  $idxOfBad = [System.Array]::IndexOf($badSorted, $tb)
  return ($rOrd -eq -1 -and (-bnot $rOrd) -eq 0 -and $rOic -eq 1 -and $strArr[$rOic] -eq 'b' -and ($ord.Compare('B', 'a') -lt 0) -and $rSameCmpSorted -eq 0 -and $rWrongOrder -eq -1 -and $idxOfBad -eq 2)
}

$rStringWindowAndMismatch = Invoke-Check {
  $strArr = [string[]]@('a', 'b', 'c')
  $ord = [System.StringComparer]::Ordinal
  $oic = [System.StringComparer]::OrdinalIgnoreCase
  $tb = 'B'
  $r5 = [System.Array]::BinarySearch($strArr, 0, 2, $tb, $ord)
  $s2 = [string[]]@('B', 'a')
  $rSameWithOic = [System.Array]::BinarySearch($s2, $tb, $oic)
  return ($r5 -eq -1 -and (-bnot $r5) -eq 0 -and $rSameWithOic -eq 0)
}

$rJaggedSortSearch = Invoke-Check {
  $cmp = [System.Collections.StructuralComparisons]::StructuralComparer
  $j = [int[][]]@([int[]]@(30, 0), [int[]]@(10, 0), [int[]]@(20, 0))
  [System.Array]::Sort($j, $cmp)
  $needle = [int[]]@(20, 0)
  $missNeedle = [int[]]@(25, 0)
  $rHit = [System.Array]::BinarySearch($j, $needle, $cmp)
  $rMiss = [System.Array]::BinarySearch($j, $missNeedle, $cmp)
  $pMiss = (-bnot $rMiss)
  return ($j[0][0] -eq 10 -and $j[1][0] -eq 20 -and $j[2][0] -eq 30 -and $rHit -eq 1 -and $rMiss -eq -3 -and $pMiss -eq 2 -and (-bnot $pMiss) -eq $rMiss)
}

$rJaggedLenMismatchWrap = Invoke-Check {
  $cmp = [System.Collections.StructuralComparisons]::StructuralComparer
  $jarr = [int[][]]@([int[]]@(10, 0), [int[]]@(20, 0), [int[]]@(30, 0))
  $needle3 = [int[]]@(20, 0, 0)
  $chain = Get-ExcChain { [System.Array]::BinarySearch($jarr, $needle3, $cmp) }
  $directCmpChain = Get-ExcChain { $x = [int[]]@(20, 0); $null = $cmp.Compare($x, $needle3); $null = 0 }
  $expectedWrap = 'System.Management.Automation.MethodInvocationException>System.InvalidOperationException>System.ArgumentException'
  $expectedDirect = 'System.Management.Automation.MethodInvocationException>System.ArgumentException'
  return ($chain -eq $expectedWrap -and $directCmpChain -eq $expectedDirect -and $chain -ne $directCmpChain)
}

$rSortedInvariantAfterInsertPos = Invoke-Check {
  $arr = [int[]]@(5, 15, 25, 35)
  $okAll = $true
  foreach ($probe in @(0, 5, 10, 15, 25, 40, 50)) {
    $r = [System.Array]::BinarySearch($arr, $probe)
    if ($r -ge 0) {
      if ($arr[$r] -ne $probe) { $okAll = $false }
    } else {
      $pos = (-bnot $r)
      $leftOk = ($pos -eq 0 -or $arr[$pos - 1] -lt $probe)
      $rightOk = ($pos -eq $arr.Length -or $arr[$pos] -gt $probe)
      $compOk = ((-1 - $pos) -eq $r)
      if (-not ($leftOk -and $rightOk -and $compOk)) { $okAll = $false }
    }
  }
  return $okAll
}

$results = [ordered]@{
  range_window_absolute_insertion = $rRangeWindow
  range_param_exception_type_split = $rRangeExcSplit
  comparer_overloads_three_five_args = $rComparerOverloads
  duplicate_lower_bound_helper = $rDupLowerBound
  unsorted_array_silent_false_negative = $rUnsortedFalseNeg
  string_comparers_ordinal_rules = $rStringComparers
  string_window_and_oic_index = $rStringWindowAndMismatch
  jagged_sort_search_structural_cmp = $rJaggedSortSearch
  binarysearch_wraps_comparer_argument_err = $rJaggedLenMismatchWrap
  insertion_pos_neighbors_invariant = $rSortedInvariantAfterInsertPos
}
$falseKeys = @($results.Keys | Where-Object { $results[$_] -ne $true })
if ($results.Count -ne 10 -or $falseKeys.Count -ne 0) {
  throw ('checks failed: ' + ($falseKeys -join ','))
}
foreach ($k in $results.Keys) {
  Write-Output ($k + '=true')
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
range_window_absolute_insertion=true
range_param_exception_type_split=true
comparer_overloads_three_five_args=true
duplicate_lower_bound_helper=true
unsorted_array_silent_false_negative=true
string_comparers_ordinal_rules=true
string_window_and_oic_index=true
jagged_sort_search_structural_cmp=true
binarysearch_wraps_comparer_argument_err=true
insertion_pos_neighbors_invariant=true
```

区间与参数校验看 `range_window_absolute_insertion=true`、`range_param_exception_type_split=true`、`comparer_overloads_three_five_args=true`。在 [10,20,30,40,50] 上调四参 BinarySearch 传 (1,3,30)，窗口是索引 1、2、3 的值 20、30、40，命中 30 返回绝对下标 2 而不是相对偏移；同窗口查 15 返回 -2 解码绝对插点 1；窗口 (2,3,15) 中目标比最小值 30 还小，返回 -3 解码插点 2 恰为 startIndex；窗口外上方目标 (1,3,99) 返回 -5 解码插点 4 恰为 startIndex 加 length，且每个解码位置再取反都能还原原负数——插点永远夹在闭区间 [startIndex, startIndex+length] 内。异常分裂更要命：startIndex=4 本身非负合法但加 length=3 到 7 超总长 5，异常链是 MethodInvocationException 接 ArgumentException；length=99 超尾同样 ArgumentException 链；而 startIndex=-1 自身为负时报 MethodInvocationException 接 ArgumentOutOfRangeException；数组引用为 $null 时报接 ArgumentNullException。「单参数值越界」与「区间组合超尾」异常类别不同，只 catch ArgumentOutOfRangeException 会漏掉超尾组合（在 .NET 里 ArgumentOutOfRangeException 与 ArgumentNullException 才继承自 ArgumentException 基类）。比较器三参 ($arr, val35, Comparer.Default) 得 -4，五参 (1,3,val35) 也得 -4，五参窗口 (2,3,15) 得 -3 解码插点 2，三参与五参都干净走非泛型 IComparer 重载。

接着看 `duplicate_lower_bound_helper=true`、`unsorted_array_silent_false_negative=true`、`string_comparers_ordinal_rules=true`。在 [10,20,20,20,30] 里 20 在下标 1、2、3，BinarySearch 查 20 精确返回 2：初始中点下标恰好落在中间的 20 上就直接返回，不会再向左找首个。若业务要首个匹配，用 LowerBound 循环维护半开区间 [lo, hi)（初始 lo 为 0、hi 为 Length），中点元素小于目标则 lo 取 mid 加 1，否则 hi 取 mid：脚本实测目标 20 得下标 1、目标 5 得 0、目标 99 得 Length 5、目标 21 跳过全部 20 得 4，且 lb 左侧均小于目标、lb 处大于等于目标的邻域不变量成立。未排序数组 [40,10,30,20] 含 20 于下标 3（IndexOf 返回 3），BinarySearch 查 20 却不抛任何异常（Get-ExcChain 返回 NO_ERR）而直接返回 -3，解码插点 2 也无意义——二分拿中间元素当有序基准剪掉了包含 20 的分支，静默漏报无告警。字符串比较器刻意避开区域不确定性：在 ["a","b","c"] 查 "B" 时 StringComparer.Ordinal 返回 -1，因为按 Ordinal 规则 B 的码元 66 小于 a 的 97（Ordinal.Compare 实测小于 0），插点为 0；OrdinalIgnoreCase 返回命中下标 1 对应 "b"。按 Ordinal 排序的 ["B","a"] 用 Ordinal 查 B 命中下标 0；而未按 Ordinal 排序的 ["a","b","B","C"] 用 Ordinal 查 B，IndexOf 在下标 2 能找到，BinarySearch 却返回 -1 漏报——纯粹是物理顺序与比较器顺序不一致，与区域设置无关。

下面三组 `string_window_and_oic_index=true`、`jagged_sort_search_structural_cmp=true`、`binarysearch_wraps_comparer_argument_err=true` 展示组合威力与异常包装深度。字符串五参窗口 (strArr, 0, 2, B, Ordinal) 只看 a 与 b，B 仍排在 a 前返回 -1 解码插点 0；对 Ordinal 有序数组 ["B","a"] 改用 OrdinalIgnoreCase 查 B，首元素忽略大小写即相等，命中下标 0。把 StructuralComparer 当非泛型 IComparer 传给 Array.Sort 和 BinarySearch：锯齿数组初始三行 (30,0)、(10,0)、(20,0) 经 Sort 后首元素精确变为 10、20、30；传已赋变量的 needle 数组与 $cmp 调 BinarySearch，查 [20,0] 命中下标 1，查 [25,0] 返回 -3 解码插点 2。这里重载解析干净的关键是参数全部先赋变量避免内联数组解包，且 StructuralComparer 只实现非泛型 IComparer，因此匹配非泛型 BinarySearch(Array, object, IComparer) 分支。最有价值的是异常链对比：用长度 3 的 needle [20,0,0] 查每行长度 2 的 $jarr 时，Get-ExcChain 返回三层链 System.Management.Automation.MethodInvocationException 接 System.InvalidOperationException 再接 System.ArgumentException；而在同一个 $cmp 上直接 Compare 这两个不等长数组，异常链只有两层 MethodInvocationException 接 ArgumentException，没有中间层。原因是 .NET 的 BinarySearch 内部二分循环会把比较器抛出的异常捕获包装成 InvalidOperationException，PowerShell 反射调用静态方法时再在外面套一层 MethodInvocationException。所以在 BinarySearch 自定义比较器报错时只读一层 InnerException 看到的只是 InvalidOperationException，必须沿 InnerException 链走到底才能看到 ArgumentException 根因。

最后一行 `insertion_pos_neighbors_invariant=true` 给出可复用的验证模板：对升序 [5,15,25,35] 探测 0、5、10、15、25、40、50 七个值（覆盖小于最小值、精确命中、中间穿插、大于最大值），凡 r 非负就验证 arr[r] 等于目标；凡 r 为负就算 pos 等于 -bnot r 并同时验证：pos 为 0 或 arr[pos-1] 严格小于目标、pos 等于 Length 或 arr[pos] 严格大于目标、且 -1 减 pos 精确等于 r。七组探测全部成立，说明解码插点不仅公式正确，还满足「左小右大」的分割不变量——这是用负数插点做有序插入、分段路由或区间定位最可靠的理论保证。全文与脚本所有断言都基于异常类型 FullName 链、整数返回值与结构不变量，不读取也不比对 .Message 本地化文本，因此在不同宿主显示语言或区域配置下跨临时目录重跑都能保持逐字节一致。

## 注意事项与适用边界

- 数组参数传给 Compare、Equals 或 BinarySearch 前先赋给变量再调用，避免 PowerShell 把内联数组字面量展开成多个参数导致重载绑定歧义。
- 方法调用异常外层常包 MethodInvocationException，BinarySearch 还会给比较器异常多套 InvalidOperationException，需遍历完整 InnerException 链。
- 字符串默认比较受区域设置影响，跨机器精确断言下标时应显式传 StringComparer.Ordinal 或 OrdinalIgnoreCase，并让排序与查询使用同一比较器。
- Hashtable 结构键更新用索引器赋值或 set_Item 覆盖，取值固定用 Item 方法；用 Add 重复加入等值键会走重复键冲突而非更新原值。

