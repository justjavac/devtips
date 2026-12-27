---
title: PowerShell BitArray 位数组实测：原位修改返回自身 vs Set 返回空、构造重载位数差异与 PowerShell 相等性深坑
slug: ps-bitarray-bitwise-operations
summary: 实测 PowerShell/.NET BitArray 构造、位运算返回引用、比较与越界行为。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-10-22'
publishedAt: '2026-10-22'
tags:
- powershell
- bitarray
- 位运算
- dotnet
- 自动化
---

在 PowerShell 里处理大量开关状态、权限掩码或位图时，.NET 自带的 `[System.Collections.BitArray]` 比用整数手动移位或用 `bool[]` 循环更清晰，但在 PowerShell 5.1 中调用它有几个极易踩的语法与语义陷阱。

最容易翻车的三点是：第一，`And`、`Or`、`Xor`、`Not` 会**原地修改当前对象并返回自身引用**，而 `Set`、`SetAll` 返回 **`$null`**——链式写法写到 `Set` 后面会断链报错；第二，用 `-eq` 比较两个 `BitArray` 在 PowerShell 里不是比较位内容，而是触发集合过滤返回数组，内容完全相反的两个位数组 `-eq` 结果照样是装了两个 `True` 的数组；第三，构造函数重载不同（`byte[]`、`bool[]`、`int[]`）同样传 2 个元素，长度可能分别是 16 位、2 位或 64 位。本文在 Windows PowerShell 5.1.26100 上逐条实测这些行为与异常类型。

## 操作与核心参数

下面核心代码演示正确的打开方式：显式类型化数组构造、区分返回实例与返回 void 的方法、用 `ReferenceEquals` 观察原位修改，以及用循环把位内容拼成 `'1'`/`'0'` 字符串做可靠比较：

```powershell
$flags = [System.Collections.BitArray]::new([bool[]]@($true, $false, $true, $false))
Write-Output ("init length=" + $flags.Length + " tostring=" + $flags.ToString())

$mask = [System.Collections.BitArray]::new([bool[]]@($true, $true, $false, $false))
$ret = $flags.And($mask)
Write-Output ("And returns same ref: " + [object]::ReferenceEquals($flags, $ret))

$rSet = $flags.Set(2, $false)
Write-Output ("Set returns null: " + ($null -eq $rSet))

function Get-BitString([System.Collections.BitArray]$b) {
    $parts = for ($i = 0; $i -lt $b.Length; $i++) {
        if ($b.Get($i)) { '1' } else { '0' }
    }
    return ($parts -join '')
}

$clone = $flags.Clone()
$clone[0] = $false
Write-Output ("clone bit string: " + (Get-BitString $clone))
Write-Output ("original bit string: " + (Get-BitString $flags))
Write-Output ("content equal via bit string: " + ((Get-BitString $flags) -eq (Get-BitString $flags)))
Write-Output ("Equals method on two separate copies: " + $flags.Equals($clone))

$packedBytes = [byte[]]@(0)
$flags.CopyTo($packedBytes, 0)
Write-Output ("packed first byte value: " + $packedBytes[0])
```

| 实测行为细节 | 作用 | 实测行为细节 |
|---|---|---|
| `BitArray(int length)` | 按指定位数创建并全部初始化为 `False` | `Length` 和 `Count` 都等于构造长度；下标访问 `$b[i]` 返回 `System.Boolean` |
| `BitArray(byte[])` | 把字节数组展开成位，长度为字节数 × 8 | **每个字节内最低有效位（LSB）在下标 0**：字节 `5` 解出 `Get(0)=True`、`Get(1)=False`、`Get(2)=True`；字节 `128` 是 `Get(7)=True` |
| `BitArray(bool[])` 与 `BitArray(int[])` | 布尔数组长度等于元素个数；`int[]` 把每个整数当作 32 位字 | 传 `[bool[]]` 2 个元素长度是 `2`；传 `[int[]]@(5, 1)` 两个整数长度却是 `64`（每个整数 32 位、同样 LSB 在前） |
| `And` / `Or` / `Xor` / `Not` | 逐位与、或、异或、取反 | **原地修改调用者本身**，并返回同一个 `BitArray` 实例引用（支持链式）；参数实例不被修改；两边 `Length` 必须相等否则抛内部 `ArgumentException` |
| `Set(i, bool)` 与 `SetAll(bool)` | 设置某一位或全部位为指定值 | 返回 **`$null`（void）**，**不支持链式调用**；`$b.Set(2, $true)` 返回 `$null` 但位已改 |
| `.Clone()` 与 `BitArray(BitArray)` 构造 | 复制位数组 | 创建独立新对象，修改副本的任何位不影响原对象 |
| `Length` 属性 setter | 读取或重设位数 | 改小截掉高位（高索引位丢失），改大在末尾补 `False` 位 |
| `CopyTo(array, index)` | 把位打包拷贝进目标数组（如 `[byte[]]` 或 `[int[]]`） | 按 LSB 打包（两字节示例可精确还原字节值）；目标数组空间不够时抛内部 `ArgumentException` |

## 实测场景：用位掩码管理一组权限开关并安全做与/或/异或组合运算

假设有 8 个权限开关，需要从持久化的字节（如权限位掩码数值）恢复出开关列表，与一组「禁用掩码」做按位清除（`And`），再追加一组「默认开通掩码」（`Or`），最后把结果打包回字节存储。这里的关键纪律是：先把输入字节用 `[byte[]]` 类型传进构造函数明确长度，把不可变的基准掩码通过构造副本或 `.Clone()` 保护起来再运算（避免 `And`/`Or` 直接改掉你反复要用的原始掩码），并且输出前用循环或 `CopyTo` 转成可读形式。下面完整基础脚本 9 项断言验证了 `int` 构造全零初始化、字节 LSB 映射规则、`And`/`Or`/`Xor`/`Not` 原位修改与引用相等性、`Set`/`SetAll` 返回空值、长度不一致的内部异常类型、`Clone` 与复制构造独立性、`ToString` 默认类型名与枚举产出布尔值，以及 `Length` setter 缩放行为。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

$b8 = [System.Collections.BitArray]::new(8)
$allFalse = $true
for ($i = 0; $i -lt 8; $i++) {
    if ($b8.Get($i)) { $allFalse = $false }
}
$b8[3] = $true
$c1 = ($b8.Length -eq 8) -and ($b8.Count -eq 8) -and $allFalse -and ($b8.Get(3) -eq $true) -and ($b8[3] -is [bool])
Emit 'int_length_constructor_zero_initializes_and_indexer_reads_bool_type_bool' $c1

$bByte5 = [System.Collections.BitArray]::new([byte[]]@(5))
$bByte128 = [System.Collections.BitArray]::new([byte[]]@(128))
$c2 = ($bByte5.Length -eq 8) -and $bByte5.Get(0) -and (-not $bByte5.Get(1)) -and $bByte5.Get(2) -and (-not $bByte5.Get(7)) -and (-not $bByte128.Get(0)) -and $bByte128.Get(7)
Emit 'byte_array_constructor_maps_lsb_of_each_byte_to_lowest_bit_index_bool' $c2

$bA = [System.Collections.BitArray]::new([bool[]]@($true, $false, $true, $false))
$bB = [System.Collections.BitArray]::new([bool[]]@($true, $true, $false, $false))
$rAnd = $bA.And($bB)
$c3 = [object]::ReferenceEquals($bA, $rAnd) -and $bA.Get(0) -and (-not $bA.Get(1)) -and (-not $bA.Get(2)) -and (-not $bA.Get(3)) -and $bB.Get(1)
Emit 'and_mutates_receiver_in_place_returns_same_reference_and_leaves_arg_unchanged_bool' $c3

$bOr = [System.Collections.BitArray]::new([bool[]]@($true, $false, $false, $false))
$bOrArg = [System.Collections.BitArray]::new([bool[]]@($false, $true, $false, $false))
$rOr = $bOr.Or($bOrArg)
$orVals = $bOr.Get(0) -and $bOr.Get(1) -and (-not $bOr.Get(2))
$bX = [System.Collections.BitArray]::new([bool[]]@($true, $true, $false, $false))
$bXArg = [System.Collections.BitArray]::new([bool[]]@($true, $false, $true, $false))
$rX = $bX.Xor($bXArg)
$xorVals = (-not $bX.Get(0)) -and $bX.Get(1) -and $bX.Get(2) -and (-not $bX.Get(3))
$bNot = [System.Collections.BitArray]::new([bool[]]@($true, $false, $true, $false))
$rNot = $bNot.Not()
$notVals = (-not $bNot.Get(0)) -and $bNot.Get(1) -and (-not $bNot.Get(2)) -and $bNot.Get(3)
$c4 = [object]::ReferenceEquals($bOr, $rOr) -and $orVals -and [object]::ReferenceEquals($bX, $rX) -and $xorVals -and [object]::ReferenceEquals($bNot, $rNot) -and $notVals
Emit 'or_xor_and_not_all_mutate_in_place_return_same_reference_with_exact_bits_bool' $c4

$bSet = [System.Collections.BitArray]::new(4)
$rSet = $bSet.Set(2, $true)
$rSetAll = $bSet.SetAll($true)
$c5 = ($null -eq $rSet) -and ($null -eq $rSetAll) -and $bSet.Get(2) -and $bSet.Get(0) -and $bSet.Get(1) -and $bSet.Get(3) -and ($bSet.Count -eq 4)
Emit 'set_and_setall_return_null_void_unlike_bitwise_methods_bool' $c5

$bMisA = [System.Collections.BitArray]::new(4)
$bMisB = [System.Collections.BitArray]::new(8)
$innerEx = ''
try {
    $null = $bMisA.And($bMisB)
} catch {
    if ($null -ne $_.Exception.InnerException) { $innerEx = $_.Exception.InnerException.GetType().FullName }
}
$c6 = ($innerEx -eq 'System.ArgumentException')
Emit 'bitwise_operation_on_different_length_arrays_throws_argument_exception_inner_bool' $c6

$bOrig = [System.Collections.BitArray]::new([bool[]]@($true, $false, $true))
$bClone = $bOrig.Clone()
$null = $bClone.Set(0, $false)
$null = $bClone.Set(1, $true)
$bCtorCopy = [System.Collections.BitArray]::new($bOrig)
$null = $bCtorCopy.Not()
$c7 = ($bClone.Get(0) -eq $false) -and $bClone.Get(1) -and $bClone.Get(2) -and ($bOrig.Get(0) -eq $true) -and (-not $bOrig.Get(1)) -and $bOrig.Get(2) -and ($bCtorCopy.Get(0) -eq $false)
Emit 'clone_and_bitarray_copy_constructor_create_independent_copies_bool' $c7

$bStr = [System.Collections.BitArray]::new([bool[]]@($true, $false))
$arrEnum = @($bStr)
$c8 = ($bStr.ToString() -eq 'System.Collections.BitArray') -and ($arrEnum.Count -eq 2) -and ($arrEnum[0] -is [bool]) -and ($arrEnum[0] -eq $true) -and ($arrEnum[1] -eq $false)
Emit 'tostring_returns_type_name_while_pipeline_enumeration_yields_bool_values_bool' $c8

$bResize = [System.Collections.BitArray]::new([bool[]]@($true, $false, $true, $true))
$bResize.Length = 2
$lenAfterShrink = $bResize.Length
$bResize.Length = 5
$newBitsFalse = (-not $bResize.Get(2)) -and (-not $bResize.Get(4))
$c9 = ($lenAfterShrink -eq 2) -and ($bResize.Length -eq 5) -and ($bResize.Get(0) -eq $true) -and (-not $bResize.Get(1)) -and $newBitsFalse
Emit 'length_property_setter_truncates_or_extends_with_false_bits_bool' $c9
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
int_length_constructor_zero_initializes_and_indexer_reads_bool_type_bool=true
byte_array_constructor_maps_lsb_of_each_byte_to_lowest_bit_index_bool=true
and_mutates_receiver_in_place_returns_same_reference_and_leaves_arg_unchanged_bool=true
or_xor_and_not_all_mutate_in_place_return_same_reference_with_exact_bits_bool=true
set_and_setall_return_null_void_unlike_bitwise_methods_bool=true
bitwise_operation_on_different_length_arrays_throws_argument_exception_inner_bool=true
clone_and_bitarray_copy_constructor_create_independent_copies_bool=true
tostring_returns_type_name_while_pipeline_enumeration_yields_bool_values_bool=true
length_property_setter_truncates_or_extends_with_false_bits_bool=true
```

![PowerShell BitArray 位数组实测：原位修改返回自身 vs Set 返回空、构造重载位数差异与 PowerShell 相等性深坑 终端实测输出截图](/images/ps-bitarray-bitwise-operations-output.png)

前两行验证初始化和字节位序：`int_length_constructor_zero_initializes_and_indexer_reads_bool_type_bool=true` 确认 `new BitArray(8)` 长度与 `Count` 均为 `8`、初始全为 `False`，且 `$b[3] = $true` 后通过索引器读到的是原生 `bool` 类型。`byte_array_constructor_maps_lsb_of_each_byte_to_lowest_bit_index_bool=true` 明确了最容易搞反的位序：从 `[byte[]]` 构造时**字节内低位在前**，`byte 5`（二进制末三位 `101`）对应 `Get(0)=True`、`Get(1)=False`、`Get(2)=True`，`byte 128`（`0x80`）对应 `Get(7)=True` 而 `Get(0)=False`——写自定义位协议映射时一定要按这个 LSB 约定对齐。

第 3~6 行把方法返回值与修改语义拆清楚：`and_mutates_receiver_in_place_returns_same_reference_and_leaves_arg_unchanged_bool`（对应断言键 `and_mutates_receiver_in_place_returns_same_reference_and_leaves_arg_unchanged_bool=true`）实测 `$rAnd = $bA.And($bB)` 中 `[object]::ReferenceEquals($bA, $rAnd)` 为 `true`，`$bA` 的位被直接改掉而参数 `$bB` 保持不变；`or_xor_and_not_all_mutate_in_place_return_same_reference_with_exact_bits_bool=true` 证明 `Or`、`Xor`、`Not` 同样返回自身引用并原地改值，所以 `And(...).Or(...)` 链式能跑。但紧接着 `set_and_setall_return_null_void_unlike_bitwise_methods_bool=true` 展示不一致点：`$b.Set(2, $true)` 和 `$b.SetAll($true)` 的返回值都是 `$null`——一旦写出 `$b.SetAll($false).Set(0, $true)` 就会因对 `$null` 调方法抛 `InvokeMethodOnNull`！`bitwise_operation_on_different_length_arrays_throws_argument_exception_inner_bool=true` 则指出跨长度位运算报错的形式：PowerShell 把 .NET 方法异常包成外层方法调用异常，`$_.Exception.InnerException.GetType().FullName` 才是 `'System.ArgumentException'`。

最后三行是拷贝、打印与尺寸：`clone_and_bitarray_copy_constructor_create_independent_copies_bool=true` 确认 `.Clone()` 和 `new BitArray($other)` 都产生互不干扰的副本。`tostring_returns_type_name_while_pipeline_enumeration_yields_bool_values_bool=true` 揭示一个常见迷惑现象：**直接对 `BitArray` 调 `.ToString()` 只输出 `'System.Collections.BitArray'` 类型名**（它没重写 `ToString`），但在 PowerShell 管道或 `@($b)` 枚举时会逐位展开成 `System.Boolean` 元素。`length_property_setter_truncates_or_extends_with_false_bits_bool=true` 验证把 `Length` 从 4 改成 2 会截断，再改成 5 会扩回 5 位且新增索引位为 `False`。

## 常见报错与排查对照

在 PowerShell 里使用 `BitArray` 最容易踩的六个坑和对应处理方法如下：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 写出 `$b.SetAll($true).Set(0, $false)` 报「不能对 Null 值表达式调用方法」 | `Set` / `SetAll` 是 void 方法返回 `$null`，不像 `And`/`Not` 那样返回自身 | 拆成两行顺序语句 `$b.SetAll($true)` 再 `$b.Set(0, $false)`；链式只用于 `And`/`Or`/`Xor`/`Not` |
| 用 `if ($b1 -eq $b2)` 判断两个位数组是否相同，把完全不同的两个位数组也判成相等 | PowerShell 的 `-eq` 对左侧可枚举集合执行的是**元素过滤**而非整体相等比较（实测对相反内容的位数组也返回含多个 `True` 的数组）；而 `.Equals` 又是引用比较 | 自己循环比较每一位，或先把两个位数组分别转成 `'1010'` 形式的位字符串再比较字符串是否相等 |
| 打印 `$b` 或 `Write-Host $b` 想查看哪些位开了，结果只看到一串类型名或 True/False 挤在一起 | `.ToString()` 只返回类型全名；PowerShell 输出流会把集合逐项展开 | 用 `@($b).ForEach({ if ($_){1}else{0} }) -join ''` 拼成紧凑的 `0`/`1` 字符串打印（或用循环读取 `Get`） |
| 以为传 `[1, 0, 1]` 得到 3 个位，结果 `Length` 变成 96 | 整数数组字面量 `[1,0,1]` 是 `int[]`，触发的是 `BitArray(int[])` 重载（每个 int 展开为 32 位，共 96 位）而不是按元素布尔化 | 要几位就传 `[bool[]]` 布尔数组（长度严格等于元素数）；若只想设置少数几位再手调，用 `new BitArray(期望位数)` |
| 越界访问时一会儿报错一会儿静默返回空值，异常处理逻辑对不上 | 四种写法行为不同：`.Get`/`.Set` 方法抛包装 `ArgumentOutOfRangeException` 的内部异常；下标读取 `$b[99]` 静默返回 `$null`；下标写入 `$b[99]=...` 直接抛 `ArgumentOutOfRangeException` | 优先用 `.Get(i)` / `.Set(i, val)` 并访问前先检查 `0 -le $i -lt $b.Length` 边界；不要依赖 `$b[99]` 是否报错做越界检测 |
| 多线程并行脚本里共享一个 `BitArray` 同时改不同位，出现丢更新或状态错乱 | `IsSynchronized` 为 `False`，实例本身不支持并发写线程安全 | 并行修改时在外层用 `[System.Threading.Monitor]` 锁 `$b.SyncRoot`（`try/finally` 配对 `Exit`），或每个工作单元各自持有独立 `BitArray` 最后合并 |

## 进阶验证：构造重载位数对比、PowerShell `-eq` 过滤陷阱实证、`CopyTo` 位打包数学与四种越界行为矩阵

进阶部分用可复现的小实验把进阶脚本读者最容易误判的行为全部量化：验证 `byte[]`/`bool[]`/`int[]` 构造长度差异、证明 `-eq` 返回的不是布尔值而是过滤后的数组并给出可靠的位字符串比较函数、实测 `CopyTo` 到字节/整数/小目标数组的精确结果与异常、列出 `.Get`/`.Set`/下标读/下标写四种越界方式各自的精确异常类型与内层类型，以及 `Monitor` 锁 `SyncRoot` 和逐位公式对照。

```powershell
$ErrorActionPreference = 'Stop'

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

function Get-ErrKind([scriptblock]$sb) {
    try {
        $null = & $sb
        return 'none'
    } catch {
        $o = $_.Exception.GetType().FullName
        $i = ''
        if ($null -ne $_.Exception.InnerException) { $i = $_.Exception.InnerException.GetType().FullName }
        return ($o + '/' + $i)
    }
}

function Get-BitsKey([System.Collections.BitArray]$b) {
    $sb = New-Object System.Text.StringBuilder
    for ($i = 0; $i -lt $b.Length; $i++) {
        if ($b.Get($i)) { [void]$sb.Append('1') } else { [void]$sb.Append('0') }
    }
    return $sb.ToString()
}

$bIntArr = [System.Collections.BitArray]::new([int[]]@(5, 1))
$c1 = ($bIntArr.Length -eq 64) -and ($bIntArr.Count -eq 64) -and $bIntArr.Get(0) -and $bIntArr.Get(2) -and (-not $bIntArr.Get(3)) -and (-not $bIntArr.Get(31)) -and $bIntArr.Get(32) -and (-not $bIntArr.Get(33))
Emit 'int_array_constructor_treats_each_int_as_32_bit_lsb_first_word_bool' $c1

$bFromBytes2 = [System.Collections.BitArray]::new([byte[]]@(1, 2))
$bFromBools2 = [System.Collections.BitArray]::new([bool[]]@($true, $false))
$bFromInts2 = [System.Collections.BitArray]::new([int[]]@(1, 2))
$c2 = ($bFromBytes2.Length -eq 16) -and ($bFromBools2.Length -eq 2) -and ($bFromInts2.Length -eq 64)
Emit 'constructor_overload_byte_bool_int_arrays_yield_different_bit_lengths_bool' $c2

$bCmp1 = [System.Collections.BitArray]::new([bool[]]@($true, $false, $true, $false))
$bCmpSame = [System.Collections.BitArray]::new([bool[]]@($true, $false, $true, $false))
$bCmpDiff = [System.Collections.BitArray]::new([bool[]]@($false, $true, $false, $true))
$eqDiffResult = $bCmp1 -eq $bCmpDiff
$eqSameResult = $bCmp1 -eq $bCmpSame
$c3 = (-not $bCmp1.Equals($bCmpSame)) -and (-not $bCmp1.Equals($bCmpDiff)) -and ($eqDiffResult -isnot [bool]) -and (@($eqDiffResult).Count -gt 1) -and (@($eqSameResult).Count -gt 1)
Emit 'equals_is_reference_identity_and_dash_eq_returns_filtered_array_not_equality_bool' $c3

$c4 = ((Get-BitsKey $bCmp1) -eq '1010') -and ((Get-BitsKey $bCmp1) -eq (Get-BitsKey $bCmpSame)) -and ((Get-BitsKey $bCmp1) -ne (Get-BitsKey $bCmpDiff))
Emit 'explicit_bit_string_key_helper_compares_bitarray_contents_reliably_bool' $c4

$bPack = [System.Collections.BitArray]::new([byte[]]@(5, 128))
$dstB2 = [byte[]]@(0, 0)
$bPack.CopyTo($dstB2, 0)
$dstI1 = [int[]]@(0)
$bPack.CopyTo($dstI1, 0)
$smallCopyErr = Get-ErrKind { $bPack.CopyTo([byte[]]@(0), 0) }
$c5 = ($dstB2[0] -eq 5) -and ($dstB2[1] -eq 128) -and ($dstI1[0] -eq 32773) -and ($smallCopyErr -eq 'System.Management.Automation.MethodInvocationException/System.ArgumentException')
Emit 'copyto_packs_lsb_into_bytes_or_int_words_and_rejects_short_destination_bool' $c5

$bIdx = [System.Collections.BitArray]::new(4)
$errGet = Get-ErrKind { $bIdx.Get(99) }
$errSet = Get-ErrKind { $bIdx.Set(99, $true) }
$errIdxRead = Get-ErrKind { $bIdx[99] }
$errIdxWrite = Get-ErrKind { $bIdx[99] = $true }
$idxReadNull = $null -eq $bIdx[99]
$c6 = ($errGet -eq 'System.Management.Automation.MethodInvocationException/System.ArgumentOutOfRangeException') -and ($errSet -eq 'System.Management.Automation.MethodInvocationException/System.ArgumentOutOfRangeException') -and ($errIdxRead -eq 'none') -and $idxReadNull -and ($errIdxWrite -eq 'System.ArgumentOutOfRangeException/')
Emit 'out_of_range_access_behaves_differently_for_get_set_indexer_read_indexer_write_bool' $c6

$c7 = ($null -eq $bIdx.GetType().GetMethod('LeftShift'))
Emit 'bitarray_in_powershell_dotnet_has_no_leftshift_method_bool' $c7

$bSync = [System.Collections.BitArray]::new(4)
$monitorDone = $false
try {
    [System.Threading.Monitor]::Enter($bSync.SyncRoot)
    $bSync.Set(1, $true)
    $monitorDone = $bSync.Get(1)
} finally {
    [System.Threading.Monitor]::Exit($bSync.SyncRoot)
}
$c8 = (-not $bSync.IsReadOnly) -and (-not $bSync.IsSynchronized) -and ($null -ne $bSync.SyncRoot) -and $monitorDone
Emit 'icollection_not_thread_safe_flags_and_monitor_lock_on_syncroot_works_bool' $c8

$b12 = [System.Collections.BitArray]::new(12)
$b12.Set(0, $true)
$b12.Set(8, $true)
$b12.Set(11, $true)
$dst2 = [byte[]]@(0, 0)
$b12.CopyTo($dst2, 0)
$c9 = ($dst2[0] -eq 1) -and ($dst2[1] -eq 9) -and ($b12.Length -eq 12)
Emit 'non_byte_aligned_12bit_bitarray_packs_into_two_bytes_with_zero_trailing_bits_bool' $c9

$origArrA = [bool[]]@($true, $false, $true, $false, $true, $false, $true, $false)
$origArrB = [bool[]]@($true, $true, $false, $false, $true, $true, $false, $false)
$bArrA = [System.Collections.BitArray]::new($origArrA)
$bArrB = [System.Collections.BitArray]::new($origArrB)
$bForOr = [System.Collections.BitArray]::new($origArrA)
$bForXor = [System.Collections.BitArray]::new($origArrA)
$null = $bForOr.Or($bArrB)
$null = $bForXor.Xor($bArrB)
$matchAll = $true
for ($i = 0; $i -lt 8; $i++) {
    if ($bForOr.Get($i) -ne ($origArrA[$i] -or $origArrB[$i])) { $matchAll = $false }
    if ($bForXor.Get($i) -ne ($origArrA[$i] -bxor $origArrB[$i])) { $matchAll = $false }
    if ($bArrB.Get($i) -ne $origArrB[$i]) { $matchAll = $false }
}
$c10 = $matchAll
Emit 'or_and_xor_match_boolean_formulas_elementwise_and_do_not_mutate_argument_bool' $c10
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
int_array_constructor_treats_each_int_as_32_bit_lsb_first_word_bool=true
constructor_overload_byte_bool_int_arrays_yield_different_bit_lengths_bool=true
equals_is_reference_identity_and_dash_eq_returns_filtered_array_not_equality_bool=true
explicit_bit_string_key_helper_compares_bitarray_contents_reliably_bool=true
copyto_packs_lsb_into_bytes_or_int_words_and_rejects_short_destination_bool=true
out_of_range_access_behaves_differently_for_get_set_indexer_read_indexer_write_bool=true
bitarray_in_powershell_dotnet_has_no_leftshift_method_bool=true
icollection_not_thread_safe_flags_and_monitor_lock_on_syncroot_works_bool=true
non_byte_aligned_12bit_bitarray_packs_into_two_bytes_with_zero_trailing_bits_bool=true
or_and_xor_match_boolean_formulas_elementwise_and_do_not_mutate_argument_bool=true
```

前四条聚焦构造与相等性陷阱：`int_array_constructor_treats_each_int_as_32_bit_lsb_first_word_bool=true` 用 `[int[]]@(5, 1)` 构造出 `Length` 设为 `64` 的位数组——第一个整数 `5` 的位 0 和位 2 为 True、位 3 和位 31 为 False，第二个整数 `1` 占据索引 32~63 且位 32 为 True、位 33 为 False。`constructor_overload_byte_bool_int_arrays_yield_different_bit_lengths_bool=true` 直接对比同样传 2 个元素的三种数组：字节数组长度 16 位、布尔数组长度 2 位、整数数组长度 64 位——**选错参数类型构造结果长度相差 8 倍甚至 32 倍**。`equals_is_reference_identity_and_dash_eq_returns_filtered_array_not_equality_bool`（对应键 `equals_is_reference_identity_and_dash_eq_returns_filtered_array_not_equality_bool=true`）是本次实测最反直觉的发现：`.Equals` 对内容完全相同的两个实例返回 `False`（引用相等）；而 `$b1 -eq $bDiff`（两数组四位完全相反！）的结果**不是布尔类型**，而是一个包含多个元素的 `Object[]` 数组——`-eq` 把左侧 `BitArray` 当集合做过滤了，跟「两个位数组是否相等」毫无关系。所以第 4 条 `explicit_bit_string_key_helper_compares_bitarray_contents_reliably_bool=true` 给出了正确方案：用 `StringBuilder` 循环把各位拼成 `'1010'` 字符串键，相同内容键精确相等、相反内容键不相等，干净可靠。

第 5~8 行是打包、越界与线程属性：`copyto_packs_lsb_into_bytes_or_int_words_and_rejects_short_destination_bool=true` 把 16 位 `[byte[]]@(5, 128)` 分别 `CopyTo` 到 2 字节数组和 1 整数数组——字节数组精确还原为 `5` 和 `128`，整数数组第 0 个元素是 `32773`（即 `128 * 256 + 5 = 32773` 的 32 位小端打包值），而目标字节数组只有 1 字节时抛出内部类型为 `System.ArgumentException` 的包装异常。`out_of_range_access_behaves_differently_for_get_set_indexer_read_indexer_write_bool=true` 给出四种访问的精确异常矩阵：`.Get(99)` 和 `.Set(99, $true)` 的外层都是 `MethodInvocationException`、内层都是 `System.ArgumentOutOfRangeException`；**下标读取 `$b[99]` 完全不报错而是返回 `$null`**（和 PowerShell 普通数组越界返回空一致）；**下标写入 `$b[99] = $true` 直接抛外层类型本身就是 `System.ArgumentOutOfRangeException`、内层为 `$null` 的异常**。`bitarray_in_powershell_dotnet_has_no_leftshift_method_bool=true` 通过反射 `GetMethod('LeftShift')` 确认此 .NET 版本没有位移方法（不要按某些新语言习惯直接写 `.LeftShift()`）。`icollection_not_thread_safe_flags_and_monitor_lock_on_syncroot_works_bool=true` 确认 `IsReadOnly` 设为 `False`、`IsSynchronized` 设为 `False`、`SyncRoot` 非空，并实测在 `Monitor.Enter($b.SyncRoot)` 加锁与 `finally` 中 `Monitor.Exit` 保护的代码块里调用 `Set` 正常完成并置位。

最后两条验证非整字节打包与代数公式一致性：`non_byte_aligned_12bit_bitarray_packs_into_two_bytes_with_zero_trailing_bits_bool=true` 构造 12 位数组并点亮位 0、位 8、位 11，`CopyTo` 进 2 字节数组后第 1 字节是 `1`（位 0），第 2 字节是 `9`（位 8 对应第 2 字节 bit 0 即 `1`，位 11 对应第 2 字节 bit 3 即 `8`，相加为 `9`），末尾不足一整字节的填充位全部干净为 0。`or_and_xor_match_boolean_formulas_elementwise_and_do_not_mutate_argument_bool`（对应键 `or_and_xor_match_boolean_formulas_elementwise_and_do_not_mutate_argument_bool=true`）用两组 8 位布尔数组在循环里独立计算 `-or` 和 `-bxor` 真值表与 `BitArray.Or`/`Xor` 结果逐位比对，同时确认参数位数组在整个过程中未被改动。

## 注意事项与适用边界

- `BitArray` 在 .NET 命名空间是 `System.Collections`（非泛型旧集合类），不是 `System.Collections.Generic` 下的类型；如需类型化泛型位集合可按需选其他结构，但标准库做位掩码用 `BitArray` 足够轻量。
- 把 `BitArray` 存进 hashtable 或数组里反复取出做运算时，注意它是引用类型——只要不 `.Clone()` 就始终改的是同一个实例，函数参数传递同样按引用生效。
- PowerShell 管道会把 `BitArray` 自动枚举成多个布尔元素（如 `Measure-Object` 数的是位数而非一个对象）；想作为单个参数传递请写 `,$b` 逗号防枚举或用显式参数。
- 所有与字节序相关的位索引约定以本文实测为准：索引 0 永远是每字节最低位（数值 1 的位），跨字节边界连续编号。
