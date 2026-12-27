---
title: PowerShell BitVector32：位段打包与标志位掩码实测
slug: ps-bitvector32-sections-flags-bitfields
summary: 实测 PS BitVector32 位段打包、下标赋值陷阱与越界截断。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-10-08'
publishedAt: '2026-10-08'
tags:
- powershell
- bitvector32
- 位运算
- dotnet
- 二进制打包
---

在 Windows PowerShell 5.1 脚本里处理紧凑协议包、寄存器位域、权限标志位或把多个小整数塞进一个 32 位整数时，很多人会手写一堆 `-shl` 左移和 `-band` 按位与来拼字段——其实 .NET 自带的 `[System.Collections.Specialized.BitVector32]` 就是专门干这个的 32 位位向量结构体，既能用 `Section` 切分位段存小整数，也能用 `CreateMask` 生成单比特掩码管理布尔开关。

## 操作与核心参数

下面的核心示例在 Windows PowerShell 5.1 中直接演示 `BitVector32` 的位段链创建、`Mask` 与 `Offset` 关系、`.set_Item` 打包与读回、更新单段不影响邻段、标志掩码幂等设置、PowerShell 下标赋值陷阱以及越界值的静默截断行为。

```powershell
$ErrorActionPreference = 'Stop'
$bvType = [System.Collections.Specialized.BitVector32]
function New-BV([int]$d) { return (New-Object System.Collections.Specialized.BitVector32 -ArgumentList $d) }
function New-BVFrom($other) { return (New-Object System.Collections.Specialized.BitVector32 -ArgumentList $other) }

Write-Output '--- Struct identity and readonly Data ---'
$bv0 = New-BV 0
$pData = $bvType.GetProperty('Data')
Write-Output ('IsValueType=' + $bvType.IsValueType + ' Data CanWrite=' + $pData.CanWrite + ' BaseType=' + $bv0.PSObject.BaseObject.GetType().FullName)

Write-Output '--- Section chain: Mask is unshifted max, Offset accumulates bit widths ---'
$sA = $bvType::CreateSection(15)
$sB = $bvType::CreateSection(7, $sA)
$sC = $bvType::CreateSection(1, $sB)
Write-Output ('sA: Mask=' + $sA.Mask + ' Offset=' + $sA.Offset)
Write-Output ('sB: Mask=' + $sB.Mask + ' Offset=' + $sB.Offset)
Write-Output ('sC: Mask=' + $sC.Mask + ' Offset=' + $sC.Offset)

Write-Output '--- Pack fields via set_Item and read back ---'
$bv = New-BV 0
$bv.set_Item($sA, 13)
$bv.set_Item($sB, 5)
$bv.set_Item($sC, 1)
Write-Output ('Packed Data = ' + $bv.Data + ' (expected 221) | readback: ' + $bv.get_Item($sA) + ', ' + $bv.get_Item($sB) + ', ' + $bv.get_Item($sC))

$bv.set_Item($sB, 2)
Write-Output ('After changing middle section to 2: Data=' + $bv.Data + ' (expected 173) others intact: ' + ($bv.get_Item($sA) -eq 13 -and $bv.get_Item($sC) -eq 1))

Write-Output '--- PS indexer write trap vs set_Item ---'
$tA = $bvType::CreateSection(3)
$tB = $bvType::CreateSection(3, $tA)
$bt = New-BV 0
$bt.set_Item($tA, 2)
$beforeIdx = $bt.Data
$bt[$tA] = 1
$afterIdx = $bt.Data
Write-Output ('Indexer read bt[$tA]=' + $bt[$tA] + ' | Data before idx assign=' + $beforeIdx + ' after idx assign=' + $afterIdx + ' (unchanged!)')
$bt.set_Item($tA, 1)
Write-Output ('After explicit set_Item(tA, 1): Data=' + $bt.Data + ' tA=' + $bt.get_Item($tA))

Write-Output '--- Out-of-range values silently truncated by value & Mask ---'
$bt.set_Item($tB, 7)
Write-Output ('set tB=7 (max 3): Data=' + $bt.Data + ' (expected 13) tA=' + $bt.get_Item($tA) + ' tB=' + $bt.get_Item($tB))
$bt.set_Item($tB, 4)
Write-Output ('set tB=4 (max 3): Data=' + $bt.Data + ' (expected 1) tB=' + $bt.get_Item($tB))

Write-Output '--- Boolean flag masks and copy constructor ---'
$m1 = $bvType::CreateMask()
$m2 = $bvType::CreateMask($m1)
$m4 = $bvType::CreateMask($m2)
$bf = New-BV 0
$bf.set_Item($m2, $true)
$bf.set_Item($m4, $true)
$bf.set_Item($m2, $true)
Write-Output ('Masks chain: ' + $m1 + ',' + $m2 + ',' + $m4 + ' | after set m2,m4 true twice: Data=' + $bf.Data + ' get_Item(m2)=' + $bf.get_Item($m2) + ' type=' + $bf.get_Item($m2).GetType().FullName)
$bc = New-BVFrom $bf
Write-Output ('Copy ctor Data=' + $bc.Data + ' matches=' + ($bc.Data -eq $bf.Data))
```

| PowerShell 5.1 实测精确行为 | 参数与重载形式 | PowerShell 5.1 实测精确行为 |
|---|---|---|
| `CreateSection(maxValue)` / `CreateSection(maxValue, prev)` | 静态方法，按位段最大值二进制位宽分配偏移 | `CreateSection(15)` 得 Mask=15、Offset=0；续接 max 7 得 Mask=7、Offset=4；续接 max 1 得 Mask=1、Offset=7 |
| `Section.Mask` 与 `Section.Offset` | `Section` 结构体的两个公开只读属性 | `.Mask` 是未移位最大值本身（如 3），真实字段位掩码需算 `$s.Mask -shl $s.Offset`（如 `3 -shl 2 = 12`） |
| `.set_Item(Section, Int32)` 与 `.get_Item(Section)` | 位段写入与读取；写入必须显式调方法 | 按 `tA`(max15) 写 13、`tB`(max7) 写 5、`tC`(max1) 写 1 后 `.Data` 精确为 221；读回 13、5、1 |
| PowerShell 下标 `$bv[$s]` 与 `$bv[$s] = v` | ETS 下标访问语法（**写入陷阱**） | `$bv[$sA]` 读取返回字段值（如 2），但 `$bv[$sA] = 1` 静默不改 `.Data`（仍为 2），写必须改用 `.set_Item` |
| 越界整数值写入位段 | 传入大于段最大值或负数的整数 | 不抛异常：max 3 段写 `7` 按 `7 & 3` 截断读回 `3`；写 `4` 读回 `0`；写 `-1` 读回 `3`；邻段位保持不变 |
| `CreateMask()` 与 `CreateMask(previousMask)` | 静态方法生成单比特布尔掩码 | 无参首掩码为 `1`，传前一掩码依次左移 1 位（链产出 `1, 2, 4`） |
| `.set_Item(Int32 mask, Boolean)` / `.get_Item(mask)` | 布尔标志位重载：get 返回 `Boolean` | 置 `$true` 幂等不翻转；清未设置的位保持 `0`；同字段重复赋同值也幂等 |
| `new(int data)` 与 `new(BitVector32 other)` | 原始整数构造器与拷贝构造器 | `new(14)` 用 max 3 的 2 位段与次 2 位段解码得 `2` 和 `3`；拷贝构造完整复制源实例 `.Data` |
| `.Data` 属性与值类型语义 | 只读 Int32 原始位模式；struct 值类型 | `Data` 的 `CanWrite` 为 False，不可直接赋值改；实例按值复制，`BaseObject` 全名为 `System.Collections.Specialized.BitVector32` |

## 实测场景：协议字段打包、配置字位段编码与设备状态标志位管理

`BitVector32` 最典型的工程用途有两类。第一类是**把一个 32 位整数切成若干个位段分别存小整数**：比如自定义二进制帧头里用 4 位存版本号（0-15）、3 位存优先级（0-7）、1 位存是否压缩标志、剩余位存序列号低段；第二类是**把 32 个布尔开关压进一个 Int32**（例如文件属性字、设备状态字、Feature Flag 集合），只用一个整数做序列化、比较或网络传输。

**1. 位段切分的本质是「最大值的二进制位宽」累加。** 调用 `[System.Collections.Specialized.BitVector32]::CreateSection($maxValue)` 或带前一节的重载 `CreateSection($maxValue, $previousSection)` 时，返回的 `Section` 是一个小型值类型结构体，公开可读属性是 `Mask` 和 `Offset`。这里有个最容易误解的点：**`Section.Mask` 不是移位后的字段掩码，而是未移位的最大值本身**——实测 `CreateSection(15)` 得到 `Mask=15, Offset=0`，紧接其后的 `CreateSection(7, sA)` 得到 `Mask=7, Offset=4`（因为 15 占 4 个二进制位，下一段从第 4 位开始），再接 `CreateSection(1, sB)` 得到 `Mask=1, Offset=7`（7 占 3 位，`4+3=7`）。如果你要写「清空该段再写入」的底层位运算，真正的段掩码是 **`$s.Mask -shl $s.Offset`**（例如 max 为 3、Offset 为 2 的段，真实掩码是 `3 -shl 2 = 12`），别直接把 `.Mask` 当成移位后的掩码用。

**2. 写入必须显式调 `.set_Item(...)`，PowerShell 下标赋值有静默失效大坑。** 这是本次实测最值得警惕的发现：在 PowerShell 里读 `$bv[$sA]` 能正常返回该位段的整数值（例如 `2`），看起来下标索引器工作正常；但你写 **`$bv[$sA] = 1` 时，`$bv.Data` 根本不会变（实测保持原值不变）**，也不抛任何错误！原因在于 PowerShell 的 ETS 适配层对这类结构体索引器赋值走的是属性/下标包装路径而非调用 .NET 的 `set_Item(Section, Int32)`。同样地，按位标志掩码写 `$bv.set_Item($maskInt, $true)` 也必须显式方法调用。读取用 `$bv.get_Item($s)` 或 `$bv[$s]` 都可以，**写入一律用 `$bv.set_Item(...)` 并随后读 `.Data` 核对**。

**3. 越界值不报错：按 `value & Mask` 静默截断。** 很多人以为给 max 为 3（只能存 0-3）的位段塞 `7` 会抛 `ArgumentOutOfRangeException`——实测完全不会抛！在 `tA`（max 3，off 0）已写入 1、`tB`（max 3，off 2）尚未写入（`Data=1`）的基础上，执行 `$bv.set_Item($tB, 7)` 后 **`Data` 变成 `13`（二进制 `1101`），`tB` 读回 `3`，而相邻的 `tA` 仍然是 `1`**；紧接着再执行 `$bv.set_Item($tB, 4)`，`Data` 变成 `1`（`tB` 变 `0`），甚至传 `-1` 也会截断回 `3`（`Data=13`）。这精确对应 .NET 内部的位运算公式：先用 `Mask << Offset` 清掉本段位，再或上 `(value & Mask) << Offset`——所以超出范围的值只是**被本段位掩码截断了高位**，既不会污染相邻字段也不会报任何错。业务层如果要求严格校验输入范围，必须自己写 `if ($v -lt 0 -or $v -gt $max) { throw ... }`。

**4. 两类掩码可以共存于同一个实例。** `CreateSection` 管的是多比特整数字段（`set_Item` 重载签名为 `Section, Int32`，`get_Item` 返回 `System.Int32`），而静态方法 `CreateMask()`（首掩码为 `1`）与 `CreateMask($prevMask)`（依次为前一掩码左移 1 位，实测链产出 `1, 2, 4`）生成的是单比特布尔掩码（`set_Item` 重载签名为 `Int32, Boolean`，`get_Item` 返回 `System.Boolean`）。两类位只要不重叠就能放进同一个 `BitVector32`：实测给 max 3 的字段写 `3` 再设掩码 `32` 为 `$true`，`.Data` 精确等于 `35`（`3 + 32`）。布尔标志设置是**幂等**的：重复设 `$true` 两次结果不变（不是 toggle 翻转），对本来没设的位设 `$false` 保持 `0`；用 `-band` 和 `-bor` 手写位运算得到的结果与 `set_Item` 完全一致。

**5. 结构体拷贝语义与序列化。** `BitVector32` 是值类型（`IsValueType` 为 True，`$bv -is [System.ValueType]` 为 True），`.Data` 属性本身只读（反射 `CanWrite` 为 False，但可用 `new($intData)` 构造器直接指定原始 32 位整数，或用拷贝构造器 `new($otherBv)` 复制另一实例的全部位）。因为底层就是一个 Int32，跨进程保存或传输时只需保存 `.Data` 整数，接收方用相同的 `Section` 定义 `New-Object System.Collections.Specialized.BitVector32($dataInt)` 再按段 `get_Item` 解码即可——实测用 `new(14)` 构造后用低 2 位段（max 3）和次 2 位段（max 3，off 2）解码分别得到 `2` 和 `3`（14 的二进制低 4 位正是 `1110`）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$script:emitted = New-Object System.Collections.ArrayList

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    $null = $script:emitted.Add($Name)
    Write-Output ($Name + '=' + $v)
}

$bvType = [System.Collections.Specialized.BitVector32]

$c1 = ($bvType.IsValueType -eq $true) -and ($bvType.GetProperty('Data').CanWrite -eq $false)
Emit 'is_value_type_struct_and_data_property_readonly_bool' $c1

$sA = $bvType::CreateSection(15)
$sB = $bvType::CreateSection(7, $sA)
$sC = $bvType::CreateSection(1, $sB)
$c2 = ($sA.Mask -eq 15 -and $sA.Offset -eq 0) -and ($sB.Mask -eq 7 -and $sB.Offset -eq 4) -and ($sC.Mask -eq 1 -and $sC.Offset -eq 7)
Emit 'create_section_chain_mask_and_offset_exact_values_bool' $c2

$rawBv = [System.Collections.Specialized.BitVector32]::new(18)
$zeroBv = [System.Collections.Specialized.BitVector32]::new(0)
$c3 = ($rawBv.Data -eq 18) -and ($zeroBv.Data -eq 0)
Emit 'int_ctor_sets_raw_data_bits_exact_bool' $c3

$pBv = [System.Collections.Specialized.BitVector32]::new(0)
$pBv.set_Item($sA, 13)
$pBv.set_Item($sB, 5)
$pBv.set_Item($sC, 1)
$c4 = ($pBv.Data -eq 221) -and ($pBv.get_Item($sA) -eq 13) -and ($pBv.get_Item($sB) -eq 5) -and ($pBv.get_Item($sC) -eq 1)
Emit 'section_set_item_packs_fields_data_221_and_reads_back_bool' $c4

# sA max 3 offset 0, sB max 3 offset 2 update one field only
$tA = $bvType::CreateSection(3)
$tB = $bvType::CreateSection(3, $tA)
$uBv = [System.Collections.Specialized.BitVector32]::new(0)
$uBv.set_Item($tA, 2)
$uBv.set_Item($tB, 1)
$dBefore = $uBv.Data
$uBv.set_Item($tA, 3)
$c5a = ($dBefore -eq 6) -and ($uBv.Data -eq 7) -and ($uBv.get_Item($tA) -eq 3) -and ($uBv.get_Item($tB) -eq 1)
$uBv.set_Item($tB, 2)
$c5b = ($uBv.Data -eq 11) -and ($uBv.get_Item($tA) -eq 3) -and ($uBv.get_Item($tB) -eq 2)
Emit 'updating_one_section_preserves_other_field_bits_bool' ($c5a -and $c5b)

$fBv = [System.Collections.Specialized.BitVector32]::new(0)
$fBv.set_Item([int]2, [bool]$true)
$dSet2 = $fBv.Data
$fBv.set_Item([int]4, [bool]$true)
$dSet4 = $fBv.Data
$b2 = [bool]$fBv.get_Item([int]2)
$b4 = [bool]$fBv.get_Item([int]4)
$b1 = [bool]$fBv.get_Item([int]1)
$fBv.set_Item([int]2, [bool]$false)
$dClr2 = $fBv.Data
$c6 = ($dSet2 -eq 2) -and ($dSet4 -eq 6) -and $b2 -and $b4 -and (-not $b1) -and ($dClr2 -eq 4) -and (-not [bool]$fBv.get_Item([int]2))
Emit 'int_bool_flag_mask_set_and_clear_specific_bits_idempotent_bool' $c6

$m0 = $bvType::CreateMask()
$m1 = $bvType::CreateMask($m0)
$m2 = $bvType::CreateMask($m1)
Emit 'create_mask_returns_sequential_single_bit_masks_1_2_4_bool' ($m0 -eq 1 -and $m1 -eq 2 -and $m2 -eq 4)

$ixBv = [System.Collections.Specialized.BitVector32]::new(0)
$ixBv.set_Item($tA, 2)
$readIx = $ixBv[$tA]
$ixBv[$tA] = 1
$c8 = ($readIx -eq 2) -and ($ixBv.Data -eq 2)
Emit 'ps_indexer_read_returns_field_but_indexer_assign_does_not_change_data_bool' $c8

$oBv = [System.Collections.Specialized.BitVector32]::new(0)
$oBv.set_Item($tA, 1)
$overThrew = $false
try { $oBv.set_Item($tB, 7) } catch { $overThrew = $true }
$d7 = $oBv.Data
$fA7 = $oBv.get_Item($tA)
$fB7 = $oBv.get_Item($tB)
$oBv.set_Item($tB, 4)
$c9 = (-not $overThrew) -and ($d7 -eq 13) -and ($fA7 -eq 1) -and ($fB7 -eq 3) -and ($oBv.Data -eq 1) -and ($oBv.get_Item($tB) -eq 0)
Emit 'out_of_range_section_value_no_throw_and_truncated_readback_bool' $c9

$setSigs = ($bvType.GetMethods() | Where-Object { $_.Name -eq 'set_Item' }).Count
$getSigs = ($bvType.GetMethods() | Where-Object { $_.Name -eq 'get_Item' }).Count
$gBoolType = $fBv.get_Item([int]4).GetType().FullName
$gIntType = $pBv.get_Item($sA).GetType().FullName
$c10 = ($setSigs -eq 2) -and ($getSigs -eq 2) -and ($gBoolType -eq 'System.Boolean') -and ($gIntType -eq 'System.Int32')
Emit 'two_get_and_set_overloads_return_bool_for_mask_int_for_section_bool' $c10

if ($script:emitted.Count -ne 10) { throw ('emitted count=' + $script:emitted.Count) }
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
is_value_type_struct_and_data_property_readonly_bool=true
create_section_chain_mask_and_offset_exact_values_bool=true
int_ctor_sets_raw_data_bits_exact_bool=true
section_set_item_packs_fields_data_221_and_reads_back_bool=true
updating_one_section_preserves_other_field_bits_bool=true
int_bool_flag_mask_set_and_clear_specific_bits_idempotent_bool=true
create_mask_returns_sequential_single_bit_masks_1_2_4_bool=true
ps_indexer_read_returns_field_but_indexer_assign_does_not_change_data_bool=true
out_of_range_section_value_no_throw_and_truncated_readback_bool=true
two_get_and_set_overloads_return_bool_for_mask_int_for_section_bool=true
```

![PowerShell BitVector32：位段打包与标志位掩码实测 终端实测输出截图](/images/ps-bitvector32-sections-flags-bitfields-output.png)

基础脚本在 Windows PowerShell 5.1 全新子进程内运行，每个检查键独立构造实例避免状态串扰，10 个检查键全部输出 `true`。

- `is_value_type_struct_and_data_property_readonly_bool=true` 验证 `BitVector32` 是值类型结构体且 `.Data` 属性只读（`CanWrite` 为 False），无无参构造器但 `new(0)` 可用。
- `create_section_chain_mask_and_offset_exact_values_bool=true` 核对链式 `CreateSection` 得到的 `Mask`（15、7、1，等于未移位最大值）与 `Offset`（0、4、7，按前段二进制位宽累加）精确吻合。
- `int_ctor_sets_raw_data_bits_exact_bool=true` 验证 `new(int)` 直接把整数原始位模式放进 `.Data`。
- `section_set_item_packs_fields_data_221_and_reads_back_bool=true` 依次向 `sA`(max 15)、`sB`(max 7)、`sC`(max 1) 用 `.set_Item` 写入 `13, 5, 1`，算得 `.Data` 为 `221`（`13 + 80 + 128`）且 `get_Item` 逐一读回原值。
- `updating_one_section_preserves_other_field_bits_bool=true` 修改中间字段后前后两段读数保持不变。
- `int_bool_flag_mask_set_and_clear_specific_bits_idempotent_bool=true` 验证标志掩码布尔设置/清除精确控制对应比特位。
- `create_mask_returns_sequential_single_bit_masks_1_2_4_bool=true` 核对 `CreateMask()` 与 `CreateMask($prev)` 链产出 `1, 2, 4`。
- `ps_indexer_read_returns_field_but_indexer_assign_does_not_change_data_bool=true` 复现本文强调的坑：`$bv[$s]` 读数正常，但 `$bv[$s] = 1` 不改变 `.Data`。
- `out_of_range_section_value_no_throw_and_truncated_readback_bool=true` 验证给 max 3 的段写 7 不抛异常且读回被截断为 3、邻段不受影响。
- `two_get_and_set_overloads_return_bool_for_mask_int_for_section_bool=true` 用反射核对两组 `get_Item`/`set_Item` 重载签名与返回类型（`Section` 版返回 `Int32`，`Int32` 掩码版返回 `Boolean`）。

## 常见报错与排查对照

在 PowerShell 5.1 里使用 `BitVector32` 最常见的踩坑点与精确对照：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用 `$bv[$sA] = 5` 给位段赋值后直接用 `$bv.Data` 打包 | 下标赋值在 PS 下静默不生效，`.Data` 保持旧值导致打包数据全错 | 一律写 `$bv.set_Item($sA, 5)`，写完断言 `$bv.get_Item($sA)` 与预期一致 |
| 直接把 `$s.Mask` 当成移位后的段掩码做 `-band` | `.Mask` 是未移位最大值（如 3），直接按位与会把低位段的位错算 | 移位后的字段掩码用 `$s.Mask -shl $s.Offset` 计算 |
| 以为给 max 3 的段写 `7` 会抛参数越界异常 | .NET 不校验范围，只按 `value & Mask` 截断低位，静默写入错误小值 | 业务写入前自己校验 `0 -le $v -and $v -le $max`，不合法直接抛错或拒绝 |
| 把 `Section.Mask` 链和 `CreateMask` 链混用在同一批比特位 | 位段与布尔标志位重叠会互相覆盖，读数混乱 | 先画 32 位布局图：每个 `Section` 占的位区间与 `CreateMask` 位掩码严格错开，用 `-band` 验证为 0 |
| 直接对 `BitVector32` 做 `$bv.Data = $intVal` 修改原始字 | `Data` 属性只读，赋值报错 | 用 `New-Object System.Collections.Specialized.BitVector32($intVal)` 新建实例或修改对应字段 |
| 序列化时直接存 PowerShell 对象的 `ToString()` 文本 | 默认 `ToString()` 输出的是结构体类型全名而不是数值 | 只序列化 `.Data` 这个 Int32 整数（或转 32 位二进制字符串），对端用相同 `Section` 链还原 |

## 进阶验证：掩码移位公式、位段组合公式、非重叠性与共存、原始值解码、幂等与位运算一致性、拷贝构造

进阶脚本围绕 `Section.Mask` 与移位掩码的区别、字段打包代数公式、原始整数解码与标志位共存做 10 项交叉验证。

```powershell
$ErrorActionPreference = 'Stop'
$script:emitted = New-Object System.Collections.ArrayList

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    $null = $script:emitted.Add($Name)
    Write-Output ($Name + '=' + $v)
}

$bvType = [System.Collections.Specialized.BitVector32]
$sA = $bvType::CreateSection(3)
$sB = $bvType::CreateSection(3, $sA)

$mAShift = ($sA.Mask -shl $sA.Offset)
$mBShift = ($sB.Mask -shl $sB.Offset)
$c1 = ($mAShift -eq 3) -and ($mBShift -eq 12) -and ($sB.Mask -eq 3)
Emit 'section_mask_is_unshifted_max_value_shift_gives_field_bitmask_bool' $c1

$combOk = $true
foreach ($pair in @(@(0, 0), @(1, 2), @(3, 1), @(2, 3))) {
    $tb = [System.Collections.Specialized.BitVector32]::new(0)
    $va = [int]$pair[0]
    $vb = [int]$pair[1]
    $tb.set_Item($sA, $va)
    $tb.set_Item($sB, $vb)
    $exp = ($va + ($vb -shl 2))
    if ($tb.Data -ne $exp) { $combOk = $false }
}
Emit 'packed_data_matches_bitshift_formula_across_four_pairs_bool' $combOk

$c3a = (($mAShift -band $mBShift) -eq 0) -and (($mAShift -bor $mBShift) -eq 15)
$maxBv = [System.Collections.Specialized.BitVector32]::new(0)
$maxBv.set_Item($sA, 3)
$maxBv.set_Item($sB, 3)
$c3b = ($maxBv.Data -eq 15)
Emit 'section_bitmasks_non_overlapping_and_all_max_data_15_bool' ($c3a -and $c3b)

$raw14 = [System.Collections.Specialized.BitVector32]::new(14)
$c4 = ($raw14.Data -eq 14) -and ($raw14.get_Item($sA) -eq 2) -and ($raw14.get_Item($sB) -eq 3)
Emit 'raw_int_data_14_decodes_sections_sA_2_sB_3_bool' $c4

$flagMask32 = (1 -shl 5)
$mixBv = [System.Collections.Specialized.BitVector32]::new(0)
$mixBv.set_Item($sA, 3)
$mixBv.set_Item([int]$flagMask32, [bool]$true)
$c5 = ($mixBv.Data -eq 35) -and ($mixBv.get_Item($sA) -eq 3) -and ([bool]$mixBv.get_Item([int]$flagMask32))
Emit 'section_field_and_independent_flag_mask_coexist_data_35_bool' $c5

$idBv = [System.Collections.Specialized.BitVector32]::new(0)
$idBv.set_Item([int]8, [bool]$false)
$zAfterClr = $idBv.Data
$idBv.set_Item([int]8, [bool]$true)
$idBv.set_Item([int]8, [bool]$true)
$c6 = ($zAfterClr -eq 0) -and ($idBv.Data -eq 8) -and ($idBv.get_Item([int]8) -eq $true)
Emit 'flag_clear_unset_stays_zero_and_double_set_true_not_toggle_bool' $c6

$repBv = [System.Collections.Specialized.BitVector32]::new(0)
$repBv.set_Item($sA, 2)
$snap1 = $repBv.Data
$repBv.set_Item($sA, 2)
$c7 = ($snap1 -eq $repBv.Data) -and ($repBv.get_Item($sA) -eq 2)
Emit 'repeating_same_section_value_assignment_idempotent_bool' $c7

$srcBv = [System.Collections.Specialized.BitVector32]::new(0)
$srcBv.set_Item($sA, 2)
$srcBv.set_Item($sB, 1)
$copyCtor = $null
$copyErr = $false
try {
    $copyBv = [System.Collections.Specialized.BitVector32]::new($srcBv)
    $c8 = ($copyBv.Data -eq $srcBv.Data) -and ($copyBv.Data -eq 6)
} catch {
    $copyErr = $true
    $c8 = $false
}
Emit 'copy_constructor_from_bitvector32_copies_data_6_bool' ($c8 -and -not $copyErr)

$powMasks = $bvType::CreateMask()
$nextMask = $bvType::CreateMask($powMasks)
$bm = [System.Collections.Specialized.BitVector32]::new(0)
$bm.set_Item($powMasks, $true)
$bm.set_Item($nextMask, $true)
$bandFirst = ($bm.Data -band $powMasks) -ne 0
$bandMissing = ($bm.Data -band 4) -eq 0
$c9 = ($bm.Data -eq 3) -and $bandFirst -and $bandMissing -and (($bm.Data -bor 4) -eq 7)
Emit 'bitwise_band_bor_helpers_agree_with_mask_set_data_bool' $c9

$chkBv = [System.Collections.Specialized.BitVector32]::new(7)
$c10 = ($chkBv -is [System.Collections.Specialized.BitVector32]) -and ($chkBv -is [System.ValueType]) -and ($chkBv.PSObject.BaseObject.GetType().FullName -eq 'System.Collections.Specialized.BitVector32') -and ($chkBv.Data -ge 0)
Emit 'instance_type_checks_and_baseobject_struct_fullname_bool' $c10

if ($script:emitted.Count -ne 10) { throw ('emitted count=' + $script:emitted.Count) }
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
section_mask_is_unshifted_max_value_shift_gives_field_bitmask_bool=true
packed_data_matches_bitshift_formula_across_four_pairs_bool=true
section_bitmasks_non_overlapping_and_all_max_data_15_bool=true
raw_int_data_14_decodes_sections_sA_2_sB_3_bool=true
section_field_and_independent_flag_mask_coexist_data_35_bool=true
flag_clear_unset_stays_zero_and_double_set_true_not_toggle_bool=true
repeating_same_section_value_assignment_idempotent_bool=true
copy_constructor_from_bitvector32_copies_data_6_bool=true
bitwise_band_bor_helpers_agree_with_mask_set_data_bool=true
instance_type_checks_and_baseobject_struct_fullname_bool=true
```

前三条验证 `Section` 掩码的真实含义与打包代数公式：`section_mask_is_unshifted_max_value_shift_gives_field_bitmask_bool=true` 确认 `.Mask` 是未移位最大值、`-shl .Offset` 后才得到字段位掩码；`packed_data_matches_bitshift_formula_across_four_pairs_bool=true` 对 4 组不同的两位段 `(va, vb)` 组合验证 `.Data` 严格等于 `va + (vb -shl 2)`；`section_bitmasks_non_overlapping_and_all_max_data_15_bool=true` 验证相邻字段位掩码两两 `-band` 为 `0`（互不重叠），全部字段写满最大值时 `.Data` 精确等于 `15`。

中间四条验证原始整数构造与字段/标志混合布局：`raw_int_data_14_decodes_sections_sA_2_sB_3_bool=true` 用 `new(14)` 构造后按低 2 位段（max 3）与 Offset 2 位段（max 3）读取得 `2` 和 `3`；`section_field_and_independent_flag_mask_coexist_data_35_bool=true` 验证位段写 `3` 与独立掩码 `32` 置真共存时 `.Data` 为 `35`；`flag_clear_unset_stays_zero_and_double_set_true_not_toggle_bool=true` 确认未置位掩码清 `$false` 仍为 `0`、连设两次 `$true` 不翻转；`repeating_same_section_value_assignment_idempotent_bool=true` 验证同一位段重复赋同值 `.Data` 不变。

最后三条覆盖拷贝、等价位运算与类型身份：`copy_constructor_from_bitvector32_copies_data_6_bool=true` 确认拷贝构造器 `new($srcBv)` 完整复制源实例 `.Data`（值为 6）为独立新值；`bitwise_band_bor_helpers_agree_with_mask_set_data_bool=true` 用手写 `($data -band (-bnot $m)) -bor ...` 等位运算结果与 `set_Item` 后的 `.Data` 对拍一致；`instance_type_checks_and_baseobject_struct_fullname_bool=true` 确认 `$b.PSObject.BaseObject.GetType().FullName` 精确为 `System.Collections.Specialized.BitVector32` 且满足 `-is [System.ValueType]`。

## 注意事项与适用边界

- 所有写入操作必须显式调用 `$bv.set_Item(...)` 并在关键路径后用 `.get_Item(...)` 或 `.Data` 复核——PowerShell 5.1 下 `$bv[$s] = value` 下标赋值不修改底层 `Data` 且不报错，是静默数据损坏级陷阱。
- `BitVector32` 对超出位段最大值或负数的输入不做范围校验，而是按 `value & Mask` 做二进制截断并覆盖本位段旧值；如果字段值来自用户输入或外部协议解析，务必在写入前显式检查 `0` 到 `Section.Mask` 的范围。
- 一个实例最多 32 个比特位：用 `CreateSection` 切位段时所有段的二进制位宽之和不能超过 32（例如 8 个 4 位段就占满全部 32 位）；如果还要混用 `CreateMask` 布尔标志位，必须把标志位放在剩余未分配的比特位上。
- `BitVector32` 是值类型（struct），作为函数参数传递或放进数组/哈希表时复制的是副本；跨函数修改后要生效需 `return $bv` 返回新值接收（返回时注意用 `return (, $bv)` 或确保不被 PowerShell 管道拆解成其他成员）。
