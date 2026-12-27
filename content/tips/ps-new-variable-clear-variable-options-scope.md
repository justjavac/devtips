---
title: New-Variable 与 Clear-Variable 选项实测坑
slug: ps-new-variable-clear-variable-options-scope
summary: Clear-Variable 清值留槽，Remove 删除槽位；Constant 加 Force 也删不掉。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-08-22'
publishedAt: '2026-08-22'
tags:
- powershell
- variables
- scope
---

本文在 Windows PowerShell 5.1.26100.10248 内联脚本作用域中实测 New-Variable 与 Clear-Variable 的选项、强制覆盖、清空保留槽位及跨作用域行为，把 ReadOnly 和 Constant 在 -Force 下的本质区别以及删除与清空的分界讲透。

先划清主题边界：用 [int] 类型字面量给变量加类型约束、Set-StrictMode 未定义变量报错语法、私有常量语法和自动变量等内容已有 ps-variables 专文，本篇专攻变量命令行工具三件套里覆盖最薄弱的两环——显式创建变量的 New-Variable（以及它的 Option、Visibility、Description、PassThru 参数）和只清值不删条目的 Clear-Variable，并用 Set-Variable、Remove-Variable、Get-Variable 做精确对照。动手前必须牢记一个作用域前提：PowerShell 的 try、catch、if、foreach 语句块本身不会创建新作用域，所以在脚本文件顶层内联写 try 块调用 New-Variable 时，默认的 -Scope Local 指向的就是脚本作用域；但如果把同样的代码包进函数再用 & 运算符调用脚本块，& 会额外开启一层子作用域，默认 Local 就落进了临时函数作用域，函数一返回变量随之销毁，让人误判命令没生效。因此测默认作用域行为时务必内联在脚本顶层同一作用域执行。

参数层面就有两个高频误解要先纠正。第一，New-Variable 没有 -Type 参数，想加类型约束应使用类型字面量语法而不是编造 -Type；第二，Remove-Variable 没有 -PassThru 参数（只有 New、Set、Clear 支持 -PassThru），误加 -PassThru 会在参数绑定阶段直接报 NamedParameterNotFound 并终止进程写错误流。第三个极易忽略的细节是 -PassThru 返回的是活动 PSVariable 句柄而非不可变快照：它与随后 Get-Variable 取到的对象是同一个引用（ReferenceEquals 为 True），当你随后给变量重新赋值或清空时，先前保存的那个 PSVariable 再读 .Value 也会跟着变！需要保留某一时刻的值快照，应当立刻把标量值赋给一个普通变量保存，而不是留着句柄稍后读属性。

ReadOnly 与 Constant 的差异则是本机实测最值钱的一张底牌。Constant 的枚举数值是独立的 2，二进制里并不包含 ReadOnly 的位 1，于是对 Constant 变量调用 Options.HasFlag(ReadOnly) 返回的是 False——只用 ReadOnly 位去判断变量能不能改会严重误判。行为上 ReadOnly 是「保护锁」：加 -Force 可以清空、改值甚至删除，但 Clear 和 Set 加 -Force 后 ReadOnly 选项本身仍保留；而 Constant 是「会话内铁锁」：无论 Clear、Set、Remove 还是 New 加不加 -Force 都改不动、清不掉、删不掉，只有退出当前 PowerShell 进程才会消失。Clear-Variable 则只把变量槽的值设为 $null 而保留槽位（在 StrictMode 下仍能安全读出 $null），Remove-Variable 才把整个槽位从作用域表里抹掉。本文所有错误验证均用 -ErrorAction Stop 配合内联 try/catch 捕获，只输出异常类名与 FQID 首段纯 ASCII 标识，保证进程干净退出。

## 操作与核心参数

下面这段核心代码在脚本顶层同一作用域内依次演示七件事：New-Variable 加 -PassThru 返回的对象类型、同名重复创建不加 -Force 的报错与保值、Clear-Variable 后槽位仍存在而值为空、清空后普通赋值恢复、ReadOnly 加 -Force 清空后选项仍保留，以及 Constant 在 Clear -Force 和 Remove -Force 下双双失败且原值不变。

阅读输出时重点看四组对照关系：第一行 new_pass_thru 显示类型是 PSVariable、值 42、默认选项 None；第二行 dup_no_force 给出 SessionStateException 加 VariableAlreadyExists 且原值 42 未被 99 覆盖，与后面 ReadOnly 场景区分；第三、四行 after_clear 与 reassign_after_clear 说明清空只动值不动槽位，普通变量清完能直接赋新值；第五行 ro_clear_force 中 value_null 为 True 但 options_still 仍是 ReadOnly，说明强制清空只是本次越过写保护而不是摘下保护锁；最后两行 Constant 的报错 FQID 一个为 VariableNotWritable（清值被拒）、一个为 VariableNotRemovable（移除被拒），值都还是 c0。

```powershell
$ErrorActionPreference = 'Stop'
function Get-DtFq {
    param($ErrRecord)
    $typeName = $ErrRecord.Exception.GetType().Name
    $fqidHead = ($ErrRecord.FullyQualifiedErrorId -split ',')[0]
    return ($typeName + ':' + $fqidHead)
}
try {
    $p = New-Variable -Name dt_core_new -Value 42 -PassThru -ErrorAction Stop
    [Console]::WriteLine("new_pass_thru: " + $p.GetType().Name + " value=" + $p.Value + " options=" + $p.Options)

    $tagDup = ''
    try { New-Variable -Name dt_core_new -Value 99 -ErrorAction Stop | Out-Null } catch { $tagDup = Get-DtFq $_ }
    [Console]::WriteLine("dup_no_force: " + $tagDup + " value_still=" + $dt_core_new)

    $dt_core_clear = 'abc'
    Clear-Variable -Name dt_core_clear -ErrorAction Stop
    $slotStill = $null -ne (Get-Variable -Name dt_core_clear -ErrorAction Stop)
    [Console]::WriteLine("after_clear: value_null=" + ($null -eq $dt_core_clear) + " slot_exists=" + $slotStill)
    $dt_core_clear = 'restored'
    [Console]::WriteLine("reassign_after_clear: " + $dt_core_clear)

    New-Variable -Name dt_core_ro -Value 'hello' -Option ReadOnly -ErrorAction Stop | Out-Null
    Clear-Variable -Name dt_core_ro -Force -ErrorAction Stop
    $roOpt = (Get-Variable -Name dt_core_ro -ErrorAction Stop).Options.ToString()
    [Console]::WriteLine("ro_clear_force: value_null=" + ($null -eq $dt_core_ro) + " options_still=" + $roOpt)

    New-Variable -Name dt_core_const_once -Value 'c0' -Option Constant -ErrorAction Stop | Out-Null
    $tagClrC = ''; try { Clear-Variable -Name dt_core_const_once -Force -ErrorAction Stop } catch { $tagClrC = Get-DtFq $_ }
    $tagRmC = ''; try { Remove-Variable -Name dt_core_const_once -Force -ErrorAction Stop } catch { $tagRmC = Get-DtFq $_ }
    [Console]::WriteLine("const_clear_force: " + $tagClrC + " value=" + $dt_core_const_once)
    [Console]::WriteLine("const_remove_force: " + $tagRmC + " value=" + $dt_core_const_once)
} finally {
    Remove-Variable -Name @('dt_core_new', 'dt_core_clear', 'dt_core_ro', 'dt_core_const_once') -Force -ErrorAction SilentlyContinue
}
```

| PowerShell 5.1 实测行为与边界 | 参数定义与默认语义 | PowerShell 5.1 实测行为与边界 |
|---|---|---|
| New-Variable 的 Name 与 Value 参数 | Name 指定变量名；Value 设置初值，省略 Value 时变量仍被初始化为空值 | 不带 Value 创建的变量在 StrictMode 下读取也返回 null 不抛未定义异常 |
| New-Variable 的 Option 与 Visibility | Option 对应 ScopedItemOptions 枚举；Visibility 是独立的 PSVariable 属性 | Option Private 使选项为 Private 且 Visibility 仍 Public；两者分属不同机制 |
| New-Variable 的 PassThru 参数 | 默认创建变量不输出管道对象；加 PassThru 才返回创建的 PSVariable | 返回对象与后续 Get-Variable 是同一引用，其 Value 随变量后续改动实时变化 |
| Option 取值 Constant 枚举位 | ScopedItemOptions 数值 None 为 0、ReadOnly 为 1、Constant 为 2、Private 为 4 | Constant 不含 ReadOnly 位，HasFlag(ReadOnly) 为 False 但行为上同样禁止写值 |
| Clear-Variable 的 Name 与 PassThru | 把目标变量值设为 null；PassThru 返回清空后的 PSVariable 句柄 | 变量槽位保留，Get-Variable 与 Test-Path 均确认存在，可随后重新赋值 |
| Clear-Variable 的 Include 与 Exclude | 配合通配符 Name 做批量过滤清空；Force 可越过 ReadOnly 但越不过 Constant | 通配符零匹配即使 ErrorAction Stop 也不报错；排除项原值保持不变 |
| 三者的 Scope 参数与 Force 参数 | Scope 接受 Local、Script、数字 0 或父层数字 1；Force 跳过特定保护检查 | 字符串 0 与 1 等价于数字层级；Force 对 Constant 清空删除新建覆盖全部无效 |

## 脚本模块内只读常量保护与安全清理实战

设想你在编写一个由多个函数协作调用的部署模块脚本：模块内部需要定义一批本进程内不允许误改的常量（例如固定的配置标识、不可覆盖的超时上限），同时用若干普通状态变量记录当前阶段，并且希望在模块重入或阶段性收尾时把这些状态变量重置为空而不破坏变量表结构。如果直接靠赋值语句写常量名，确实也会报错，但你没法在代码里显式控制 ReadOnly、Constant 与描述信息，也没法按通配符批量管理。用 New-Variable 显式声明是更工程化的做法：常量用 Option Constant 创建并各配清晰的 Description 说明用途，只读但允许维护脚本用强制手段刷新的缓存项用 Option ReadOnly，普通运行期状态变量用普通 New-Variable 或直接赋值创建。

落地执行时建议分三步。第一步在模块初始化顶层内联创建变量，每个常量名使用专属命名前缀且绝不重复创建——因为在同一 PowerShell 会话里常量一旦存在就无法改名覆盖或清除，若初始化逻辑可能被重复执行，第二次执行同一个常量名的 New-Variable 就会抛 VariableAlreadyExists（加 -Force 也会变成 VariableNotWritable 失败），所以重入模块前应先判断当前作用域是否已存在该变量再决定是否跳过。第二步阶段性重置运行状态时使用 Clear-Variable 而不是 Remove-Variable：前者保留变量槽位与 Description 元数据，即便外层开启了 Set-StrictMode Latest 也能安全读取回 null 值；若用 Remove-Variable 删掉了槽位，StrictMode 下后续直接读取该变量名就会抛 VariableIsUndefined。

第三步封装排查与清理逻辑时要写对错误分支：捕获错误后按 FullyQualifiedErrorId 逗号前的首段分类——写值类失败（Clear、Set、New -Force 对 Constant 或 ReadOnly）报 VariableNotWritable，而移除条目失败（Remove 对 ReadOnly 不加 -Force 或对 Constant 加 -Force）报 VariableNotRemovable，两者异常类型都是 SessionStateUnauthorizedAccessException，只看异常类型无法区分是清值失败还是删变量失败。脚本退出清理普通与只读变量时，统一写 Remove-Variable 并显式附上 -Force -ErrorAction SilentlyContinue 放到 finally 块中，避免模块顶部设置的 ErrorActionPreference 为 Stop 让清理步骤自身因常量删不掉而抛出终止异常。预期结果是常量纹丝不动、普通与只读临时变量被安全清理且整个脚本退出码为 0、标准错误流为空。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'

function Get-DtFq {
    param($ErrRecord)
    $typeName = $ErrRecord.Exception.GetType().Name
    $fqidHead = ($ErrRecord.FullyQualifiedErrorId -split ',')[0]
    return ($typeName + ':' + $fqidHead)
}

$checks = @()

try {
    $okMeta = $false
    try {
        $ncmd = Get-Command New-Variable
        $ccmd = Get-Command Clear-Variable
        $nParamsOk = $true
        foreach ($p in @('Name', 'Value', 'Description', 'Option', 'PassThru', 'Scope', 'Visibility', 'Force')) {
            if (-not $ncmd.Parameters.ContainsKey($p)) { $nParamsOk = $false }
        }
        $cParamsOk = $true
        foreach ($p in @('Name', 'Scope', 'Force', 'PassThru', 'Include', 'Exclude')) {
            if (-not $ccmd.Parameters.ContainsKey($p)) { $cParamsOk = $false }
        }
        $okMeta = (
            (-not $ncmd.Parameters.ContainsKey('Type')) -and
            $nParamsOk -and
            $cParamsOk -and
            (-not $ccmd.Parameters.ContainsKey('Option')) -and
            (-not $ccmd.Parameters.ContainsKey('Visibility')) -and
            (-not $ccmd.Parameters.ContainsKey('Description'))
        )
    } catch { $okMeta = $false }
    $checks += [pscustomobject]@{ Key = 'new_and_clear_param_metadata'; Ok = [bool]$okMeta }

    $okPt = $false
    try {
        $outPlain = New-Variable -Name dt_nv_plain -Value 42 -ErrorAction Stop
        $p = New-Variable -Name dt_nv_pt -Value 42 -PassThru -ErrorAction Stop
        $pd = New-Variable -Name dt_nv_desc -Value 'hello' -Description 'my_desc' -Option ReadOnly -Visibility Public -PassThru -ErrorAction Stop
        $okPt = (
            ($null -eq $outPlain) -and
            ($dt_nv_plain -eq 42) -and
            ($p.GetType().Name -eq 'PSVariable') -and
            ($p.Name -eq 'dt_nv_pt') -and
            ($p.Value -eq 42) -and
            ($p.Options.ToString() -eq 'None') -and
            ($p.Visibility.ToString() -eq 'Public') -and
            [string]::IsNullOrEmpty($p.Description) -and
            ($dt_nv_pt -eq 42) -and
            ($pd.Options.ToString() -eq 'ReadOnly') -and
            ($pd.Visibility.ToString() -eq 'Public') -and
            ($pd.Description -eq 'my_desc') -and
            ($dt_nv_desc -eq 'hello')
        )
    } catch { $okPt = $false }
    $checks += [pscustomobject]@{ Key = 'new_variable_passthru_and_properties'; Ok = [bool]$okPt }

    $okDup = $false
    try {
        New-Variable -Name dt_nv_dup -Value 42 -ErrorAction Stop | Out-Null
        $tag = ''
        try {
            New-Variable -Name dt_nv_dup -Value 99 -ErrorAction Stop | Out-Null
        } catch {
            $tag = Get-DtFq $_
        }
        $valBeforeForce = $dt_nv_dup
        $f = New-Variable -Name dt_nv_dup -Value 100 -Force -PassThru -ErrorAction Stop
        $okDup = (
            ($tag -eq 'SessionStateException:VariableAlreadyExists') -and
            ($valBeforeForce -eq 42) -and
            ($f.Value -eq 100) -and
            ($dt_nv_dup -eq 100) -and
            ($f.Options.ToString() -eq 'None')
        )
    } catch { $okDup = $false }
    $checks += [pscustomobject]@{ Key = 'duplicate_name_force_overwrite'; Ok = [bool]$okDup }

    $okEnum = $false
    try {
        $vc = New-Variable -Name dt_c_bit -Value 'cv' -Option Constant -PassThru -ErrorAction Stop
        $vro = New-Variable -Name dt_ro_bit -Value 'rv' -Option ReadOnly -PassThru -ErrorAction Stop
        $okEnum = (
            ([int]([System.Management.Automation.ScopedItemOptions]::None) -eq 0) -and
            ([int]([System.Management.Automation.ScopedItemOptions]::ReadOnly) -eq 1) -and
            ([int]([System.Management.Automation.ScopedItemOptions]::Constant) -eq 2) -and
            ([int]([System.Management.Automation.ScopedItemOptions]::Private) -eq 4) -and
            ([int]([System.Management.Automation.ScopedItemOptions]::AllScope) -eq 8) -and
            ($vc.Options.ToString() -eq 'Constant') -and
            ([int]$vc.Options -eq 2) -and
            (-not $vc.Options.HasFlag([System.Management.Automation.ScopedItemOptions]::ReadOnly)) -and
            ($vc.Options.HasFlag([System.Management.Automation.ScopedItemOptions]::Constant)) -and
            ($vro.Options.HasFlag([System.Management.Automation.ScopedItemOptions]::ReadOnly))
        )
    } catch { $okEnum = $false }
    $checks += [pscustomobject]@{ Key = 'scoped_item_options_enum_and_flags'; Ok = [bool]$okEnum }

    $okClear = $false
    try {
        $dt_cv_p = 'abc'
        $cv = Clear-Variable -Name dt_cv_p -PassThru -ErrorAction Stop
        $cvType = $cv.GetType().Name
        $cvName = $cv.Name
        $cvValNullAtClear = ($null -eq $cv.Value)
        $still = Get-Variable -Name dt_cv_p -ErrorAction Stop
        $sameRef = [object]::ReferenceEquals($cv, $still)
        $vo = Get-Variable -Name dt_cv_p -ValueOnly -ErrorAction Stop
        $isNullAfterClear = ($null -eq $dt_cv_p)
        $dt_cv_p = 'restored'
        $cvLiveViewUpdated = ($cv.Value -eq 'restored')
        $dt_cv_np = 'xyz'
        $outNoPt = Clear-Variable -Name dt_cv_np -ErrorAction Stop
        $okClear = (
            ($cvType -eq 'PSVariable') -and
            ($cvName -eq 'dt_cv_p') -and
            $cvValNullAtClear -and
            $sameRef -and
            ($null -ne $still) -and
            ($null -eq $vo) -and
            $isNullAfterClear -and
            ($dt_cv_p -eq 'restored') -and
            $cvLiveViewUpdated -and
            ($null -eq $outNoPt) -and
            ($null -eq (Get-Variable -Name dt_cv_np -ErrorAction Stop).Value)
        )
    } catch { $okClear = $false }
    $checks += [pscustomobject]@{ Key = 'clear_keeps_slot_and_null_value'; Ok = [bool]$okClear }

    $okMiss = $false
    try {
        $tag = ''
        try {
            Clear-Variable -Name dt_no_such_var_xyz -ErrorAction Stop
        } catch {
            $tag = Get-DtFq $_
        }
        $wOk = $true
        try {
            Clear-Variable -Name 'dt_nomatch_zzz*' -ErrorAction Stop
        } catch {
            $wOk = $false
        }
        New-Variable -Name dt_wc_keep -Value 'keepv' -ErrorAction Stop | Out-Null
        New-Variable -Name dt_wc_drop -Value 'dropv' -ErrorAction Stop | Out-Null
        Clear-Variable -Name 'dt_wc_*' -Exclude '*keep*' -ErrorAction Stop
        $keepVal = (Get-Variable -Name dt_wc_keep -ErrorAction Stop).Value
        $dropVal = (Get-Variable -Name dt_wc_drop -ErrorAction Stop).Value
        $okMiss = (
            ($tag -eq 'ItemNotFoundException:VariableNotFound') -and
            $wOk -and
            ($keepVal -eq 'keepv') -and
            ($null -eq $dropVal)
        )
    } catch { $okMiss = $false }
    $checks += [pscustomobject]@{ Key = 'clear_missing_literal_vs_wildcard'; Ok = [bool]$okMiss }

    $okRo = $false
    try {
        New-Variable -Name dt_ro_a -Value 'hello' -Option ReadOnly -ErrorAction Stop | Out-Null
        $tClr = ''
        try { Clear-Variable -Name dt_ro_a -ErrorAction Stop } catch { $tClr = Get-DtFq $_ }
        $valAfterClr = $dt_ro_a
        $tSet = ''
        try { Set-Variable -Name dt_ro_a -Value 'x' -ErrorAction Stop } catch { $tSet = Get-DtFq $_ }
        $tRm = ''
        try { Remove-Variable -Name dt_ro_a -ErrorAction Stop } catch { $tRm = Get-DtFq $_ }
        $valAfterRm = $dt_ro_a

        New-Variable -Name dt_ro_b -Value 'hello2' -Option ReadOnly -ErrorAction Stop | Out-Null
        $cvf = Clear-Variable -Name dt_ro_b -Force -PassThru -ErrorAction Stop
        $existsAfterClearF = ($null -ne (Get-Variable -Name dt_ro_b -ErrorAction SilentlyContinue))
        $optAfterClearF = (Get-Variable -Name dt_ro_b -ErrorAction Stop).Options.ToString()
        $nullAfterClearF = ($null -eq $dt_ro_b)
        $tReassign = ''
        try { $dt_ro_b = 'manual' } catch { $tReassign = Get-DtFq $_ }
        Set-Variable -Name dt_ro_b -Value 'z' -Force -ErrorAction Stop
        $valAfterSetF = $dt_ro_b
        $optAfterSetF = (Get-Variable -Name dt_ro_b -ErrorAction Stop).Options.ToString()
        Remove-Variable -Name dt_ro_b -Force -ErrorAction Stop
        $goneAfterRmF = ($null -eq (Get-Variable -Name dt_ro_b -ErrorAction SilentlyContinue))

        $okRo = (
            ($tClr -eq 'SessionStateUnauthorizedAccessException:VariableNotWritable') -and
            ($valAfterClr -eq 'hello') -and
            ($tSet -eq 'SessionStateUnauthorizedAccessException:VariableNotWritable') -and
            ($tRm -eq 'SessionStateUnauthorizedAccessException:VariableNotRemovable') -and
            ($valAfterRm -eq 'hello') -and
            ($cvf.GetType().Name -eq 'PSVariable') -and
            $existsAfterClearF -and
            ($optAfterClearF -eq 'ReadOnly') -and
            $nullAfterClearF -and
            ($tReassign -eq 'SessionStateUnauthorizedAccessException:VariableNotWritable') -and
            ($valAfterSetF -eq 'z') -and
            ($optAfterSetF -eq 'ReadOnly') -and
            $goneAfterRmF
        )
    } catch { $okRo = $false }
    $checks += [pscustomobject]@{ Key = 'readonly_force_matrix_clear_set_remove'; Ok = [bool]$okRo }

    $okConst = $false
    try {
        New-Variable -Name dt_c_noforce -Value 'c0' -Option Constant -ErrorAction Stop | Out-Null
        New-Variable -Name dt_c_clrforce -Value 'c0' -Option Constant -ErrorAction Stop | Out-Null
        New-Variable -Name dt_c_setforce -Value 'c0' -Option Constant -ErrorAction Stop | Out-Null
        New-Variable -Name dt_c_rmforce -Value 'c0' -Option Constant -ErrorAction Stop | Out-Null
        New-Variable -Name dt_c_newforce -Value 'c0' -Option Constant -ErrorAction Stop | Out-Null

        $t1 = ''; try { Clear-Variable -Name dt_c_noforce -ErrorAction Stop } catch { $t1 = Get-DtFq $_ }
        $t2 = ''; try { Clear-Variable -Name dt_c_clrforce -Force -ErrorAction Stop } catch { $t2 = Get-DtFq $_ }
        $t3 = ''; try { Set-Variable -Name dt_c_setforce -Value 'c1' -Force -ErrorAction Stop } catch { $t3 = Get-DtFq $_ }
        $t4 = ''; try { Remove-Variable -Name dt_c_rmforce -Force -ErrorAction Stop } catch { $t4 = Get-DtFq $_ }
        $t5 = ''; try { New-Variable -Name dt_c_newforce -Value 'c9' -Force -ErrorAction Stop | Out-Null } catch { $t5 = Get-DtFq $_ }

        $okConst = (
            ($t1 -eq 'SessionStateUnauthorizedAccessException:VariableNotWritable') -and
            ($t2 -eq 'SessionStateUnauthorizedAccessException:VariableNotWritable') -and
            ($t3 -eq 'SessionStateUnauthorizedAccessException:VariableNotWritable') -and
            ($t4 -eq 'SessionStateUnauthorizedAccessException:VariableNotRemovable') -and
            ($t5 -eq 'SessionStateUnauthorizedAccessException:VariableNotWritable') -and
            ($dt_c_noforce -eq 'c0') -and
            ($dt_c_clrforce -eq 'c0') -and
            ($dt_c_setforce -eq 'c0') -and
            ($dt_c_rmforce -eq 'c0') -and
            ($dt_c_newforce -eq 'c0')
        )
    } catch { $okConst = $false }
    $checks += [pscustomobject]@{ Key = 'constant_force_matrix_all_operations'; Ok = [bool]$okConst }

    $okRmSlot = $false
    try {
        New-Variable -Name dt_rm_norm -Value 7 -ErrorAction Stop | Out-Null
        $outRm = Remove-Variable -Name dt_rm_norm -ErrorAction Stop
        $gSilent = Get-Variable -Name dt_rm_norm -ErrorAction SilentlyContinue
        $tagRmStop = ''
        try { Get-Variable -Name dt_rm_norm -ErrorAction Stop | Out-Null } catch { $tagRmStop = Get-DtFq $_ }

        New-Variable -Name dt_clr_slot -Value 8 -ErrorAction Stop | Out-Null
        Clear-Variable -Name dt_clr_slot -ErrorAction Stop
        $gClrScope = Get-Variable -Name dt_clr_slot -Scope Local -ErrorAction Stop

        $okRmSlot = (
            ($null -eq $outRm) -and
            ($null -eq $gSilent) -and
            ($tagRmStop -eq 'ItemNotFoundException:VariableNotFound') -and
            ($null -ne $gClrScope) -and
            ($null -eq $gClrScope.Value)
        )
    } catch { $okRmSlot = $false }
    $checks += [pscustomobject]@{ Key = 'remove_deletes_slot_vs_clear_keeps'; Ok = [bool]$okRmSlot }

    $okScope = $false
    try {
        New-Variable -Name dt_outer_only -Value 'OUTER' -Scope Local -ErrorAction Stop | Out-Null
        function Test-DtScope {
            New-Variable -Name dt_outer_only -Value 'INNER' -Scope Local | Out-Null
            $inLocal = Get-Variable -Name dt_outer_only -Scope Local -ValueOnly
            New-Variable -Name dt_inner_only -Value 7 -Scope Local | Out-Null
            $inInner = Get-Variable -Name dt_inner_only -Scope Local -ValueOnly
            Clear-Variable -Name dt_outer_only -Scope Local -ErrorAction Stop
            $afterClearLocal = Get-Variable -Name dt_outer_only -Scope Local -ValueOnly
            $parentOuter = Get-Variable -Name dt_outer_only -Scope 1 -ValueOnly
            return [pscustomobject]@{
                InLocal = $inLocal
                InInner = $inInner
                AfterClearIsNull = ($null -eq $afterClearLocal)
                ParentOuter = $parentOuter
            }
        }
        $sr = Test-DtScope
        $outerAfter = Get-Variable -Name dt_outer_only -Scope Local -ValueOnly
        $innerLeft = Get-Variable -Name dt_inner_only -Scope Local -ErrorAction SilentlyContinue
        $okScope = (
            ($sr.InLocal -eq 'INNER') -and
            ($sr.InInner -eq 7) -and
            $sr.AfterClearIsNull -and
            ($sr.ParentOuter -eq 'OUTER') -and
            ($outerAfter -eq 'OUTER') -and
            ($dt_outer_only -eq 'OUTER') -and
            ($null -eq $innerLeft)
        )
    } catch { $okScope = $false }
    $checks += [pscustomobject]@{ Key = 'scope_local_shadow_and_scope1_parent'; Ok = [bool]$okScope }
} finally {
    $cleanupNames = @(
        'dt_nv_plain', 'dt_nv_pt', 'dt_nv_desc', 'dt_nv_dup',
        'dt_c_bit', 'dt_ro_bit', 'dt_cv_p', 'dt_cv_np',
        'dt_wc_keep', 'dt_wc_drop',
        'dt_ro_a', 'dt_ro_b',
        'dt_c_noforce', 'dt_c_clrforce', 'dt_c_setforce', 'dt_c_rmforce', 'dt_c_newforce',
        'dt_rm_norm', 'dt_clr_slot', 'dt_outer_only', 'dt_inner_only'
    )
    Remove-Variable -Name $cleanupNames -Force -ErrorAction SilentlyContinue
}

if ($checks.Count -ne 10) { throw ('Expected 10 checks, got ' + $checks.Count) }
$seen = @{}
foreach ($c in $checks) {
    if (-not $c.Ok) { throw ('Check failed: ' + $c.Key) }
    if ($c.Key -notmatch '^[a-z][a-z0-9_]*$') { throw ('Bad key: ' + $c.Key) }
    if ($seen.ContainsKey($c.Key)) { throw ('Duplicate key: ' + $c.Key) }
    $seen[$c.Key] = $true
}
foreach ($c in $checks) { [Console]::WriteLine($c.Key + '=true') }
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
new_and_clear_param_metadata=true
new_variable_passthru_and_properties=true
duplicate_name_force_overwrite=true
scoped_item_options_enum_and_flags=true
clear_keeps_slot_and_null_value=true
clear_missing_literal_vs_wildcard=true
readonly_force_matrix_clear_set_remove=true
constant_force_matrix_all_operations=true
remove_deletes_slot_vs_clear_keeps=true
scope_local_shadow_and_scope1_parent=true
```

![New-Variable 与 Clear-Variable 选项实测坑 终端实测输出截图](/images/ps-new-variable-clear-variable-options-scope-output.png)

第一行 `new_and_clear_param_metadata=true` 先把参数表核对清楚：New-Variable 的常用参数包含 Name、Value、Description、Option、PassThru、Scope、Visibility、Force，但 Parameters 集合里不含 Type（ContainsKey("Type") 为 False）；Clear-Variable 有 Name、Scope、Force、PassThru、Include、Exclude，却没有 Option、Visibility 和 Description——这与它的职责完全吻合：Clear 只负责把值清成 null，不接受也不修改选项与描述。第二行 `new_variable_passthru_and_properties=true` 验证返回对象与默认值：不加 -PassThru 的 New-Variable 赋值给变量得到 null（管道无输出），加 -PassThru 返回 PSVariable，Name 正确、Value 为 42、Options 为 None、Visibility 为 Public、Description 为空；带 -Description my_desc -Option ReadOnly 创建的变量 Options 显示 ReadOnly、描述为 my_desc，直接 $变量名 取值即得初值。

第三、四行 `duplicate_name_force_overwrite=true` 与 `scoped_item_options_enum_and_flags=true` 揭示冲突规则与枚举位的反直觉点。同名变量已存在时，New-Variable 不加 -Force 抛 SessionStateException、FQID 首段为 VariableAlreadyExists，原值 42 保持不变；加 -Force 后成功把值更新为 100。枚举数值方面，None、ReadOnly、Constant、Private、AllScope 的整数值精确为 0、1、2、4、8；Constant 变量的 Options 字符串为 Constant、整数为 2，HasFlag(Constant) 为 True，但 HasFlag(ReadOnly) 精确返回 False——因为 Constant 是独立的枚举值 2 而不是按位或上 1，仅凭 ReadOnly 位判断可写性必然漏判常量。第 5 行 `clear_keeps_slot_and_null_value=true` 演示清空语义并顺带实锤了活句柄性质：Clear-Variable 加 -PassThru 返回 PSVariable，在清空当下读它的 Value 为 null，与随后 Get-Variable 取到的对象是 ReferenceEquals 为 True 的同一引用；Get-Variable 不加 ValueOnly 仍拿得到对象，加 ValueOnly 返回 null，直接读变量值也为 null；随后把变量重新赋值为 restored，不仅直接读变量得到 restored，先前保存的那个 PSVariable 句柄再读 .Value 也跟着变成了 restored！不加 -PassThru 的 Clear-Variable 本身不输出对象，但目标槽位同样被保留且值为空。

第 6、7 行 `clear_missing_literal_vs_wildcard=true` 与 `readonly_force_matrix_clear_set_remove=true` 覆盖了缺失目标与 ReadOnly 矩阵。Clear-Variable 对字面量不存在的变量名抛 ItemNotFoundException、FQID 为 VariableNotFound；但对零匹配的通配符即便指定 -ErrorAction Stop 也安静成功不报错，配合 -Exclude 过滤时 keep 项保留 keepv、其余匹配项值被清为 null。ReadOnly 变量组里：Clear 不加 -Force 报 VariableNotWritable 且值仍 hello；Set 不加 -Force 同样报 VariableNotWritable；Remove 不加 -Force 则报 VariableNotRemovable（注意 FQID 从 Writable 变成 Removable，但异常类型都是 SessionStateUnauthorizedAccessException）。对另一 ReadOnly 变量执行 Clear -Force 成功把值清成 null，槽位仍存在且 Options 仍为 ReadOnly；此时直接写变量赋值失败报 VariableNotWritable（锁还在！），改用 Set-Variable -Force 才能写入 z 且 Options 依然为 ReadOnly，最后用 Remove-Variable -Force 才能把条目彻底删掉（Get-Variable 返回 null）。

第 8、9、10 行 `constant_force_matrix_all_operations=true`、`remove_deletes_slot_vs_clear_keeps=true` 与 `scope_local_shadow_and_scope1_parent=true` 收尾三组核心边界。Constant 组对五个不同专属名字分别测了 Clear、Clear -Force、Set -Force、Remove -Force、New -Force：全部失败，写值类四个均为 VariableNotWritable，Remove 为 VariableNotRemovable，每个常量值都仍是 c0。普通变量直接 Remove-Variable 不加 -Force 即成功且无输出，之后 Get-Variable 静默模式返回 null、Stop 模式抛 VariableNotFound；而 Clear-Variable 后的变量用 -Scope Local 查依然拿得到对象（值为 null）。最后一组作用域链在函数内先 New-Variable 同名局部变量遮蔽外层（不抛 VariableAlreadyExists，因为 Local 表里原本没有同名项），读到 INNER 和局部变量 7；Clear-Variable -Scope Local 后本地变量值变 null，而 -Scope 1 父作用域读到的仍是 OUTER；函数退出后脚本外层变量依旧 OUTER 未受污染，函数内私有变量在脚本作用域已查不到（返回 null）。

## 常见报错与排查对照

下表汇总了变量创建、清空、删除与作用域操作中最典型的七类报错或异常现象，三列依次为现象与错误标识、常见触发原因、可操作的解决办法。所有 FQID 与异常类型均取自本机 PowerShell 5.1 实跑 catch 块里的 Exception.GetType().Name 与 FullyQualifiedErrorId 首段，不含任何本地化的中文 Message 文本，适合直接写进错误处理脚本的匹配分支与日志字段。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| SessionStateException:VariableAlreadyExists | 同一作用域已存在同名变量却再次 New-Variable 且未加 -Force（含 ReadOnly 同名） | 改用 Set-Variable 更新普通变量；确需替换选项时用 New-Variable -Force（常量除外） |
| ItemNotFoundException:VariableNotFound | Clear-Variable 或带 Stop 的 Get-Variable 查询字面量不存在的变量名 | 查询前用 Get-Variable 静默模式判空；批量匹配用通配符（零匹配不报错） |
| SessionStateUnauthorizedAccessException:VariableNotWritable | 对 ReadOnly 无 -Force 改值或清空，或对 Constant 任何写值与强制清空 | ReadOnly 按场景加 -Force 或换名；Constant 只能换变量名或重启会话进程 |
| SessionStateUnauthorizedAccessException:VariableNotRemovable | Remove-Variable 不加 -Force 删 ReadOnly，或对 Constant 加 -Force 删条目 | ReadOnly 加 -Force 可删；Constant 无法在本进程删除，避免在清理函数里硬删 |
| NamedParameterNotFound（参数绑定阶段） | 给 Remove-Variable 误传 -PassThru，或给 New-Variable 误传 -Type 参数 | 跨版本脚本先用 Get-Command 的 Parameters.ContainsKey 检查参数是否存在 |
| StrictMode 下读取报 VariableIsUndefined | 变量槽位已被 Remove-Variable 删除或从未创建，StrictMode 禁止读未定义名 | 改用 Clear-Variable 保留槽位，或先 New-Variable 初始化后再进入严格模式逻辑 |
| ParameterBindingException:InputObjectNotBound | 把裸字符串通过管道传给 Clear-Variable 或 Remove-Variable（按值绑定关闭） | 用 foreach 语句循环显式传 -Name，或传 Get-Variable 对象利用 Name 属性按名绑定 |

## 跨作用域私有语义与活句柄机制解析

进阶脚本针对高级脚本编写与自动化测试框架中最容易踩中的八个深层机制做集中验证：Option Private 与 Visibility Private 两个名字相似但存储位置完全不同的设置在跨作用域查询中的真实表现；New-Variable -Force 与 Set-Variable -Force 在覆盖 ReadOnly 变量时对 Options 的不同处理；以及 StrictMode 下四种变量槽位状态、Test-Path 对 Variable 驱动器的判定口径、Clear-Variable 是否修改底层被引用对象、管道按值与按属性名绑定的不对称规则，还有常量同名重建为何永远无法成功。

这些结论全部来自脚本顶层内联调用与受控子作用域只读查询的组合实验，错误均在内联 try/catch 中以 -ErrorAction Stop 捕获，只输出纯 ASCII 的类型名和 FQID 首段。理解它们之后，你在编写模块作用域隔离、测试清理钩子或跨版本兼容层时就能做到精确预期。

```powershell
$ErrorActionPreference = 'Stop'

function Get-DtFqAdv {
    param($ErrRecord)
    $typeName = $ErrRecord.Exception.GetType().Name
    $fqidHead = ($ErrRecord.FullyQualifiedErrorId -split ',')[0]
    return ($typeName + ':' + $fqidHead)
}

$checks = @()

try {
    $okPriv = $false
    try {
        $po = New-Variable -Name dt_opt_p -Value 22 -Option Private -PassThru -ErrorAction Stop
        $pv = New-Variable -Name dt_vis_p -Value 11 -Visibility Private -PassThru -ErrorAction Stop
        function Get-DtChildLookup {
            $g1 = Get-Variable -Name dt_vis_p -ErrorAction SilentlyContinue
            $g2 = Get-Variable -Name dt_opt_p -ErrorAction SilentlyContinue
            return [pscustomobject]@{
                VisFound = ($null -ne $g1)
                OptFound = ($null -ne $g2)
            }
        }
        $child = Get-DtChildLookup
        $selfVis = ($null -ne (Get-Variable -Name dt_vis_p -ErrorAction SilentlyContinue))
        $selfOpt = ($null -ne (Get-Variable -Name dt_opt_p -ErrorAction SilentlyContinue))
        $okPriv = (
            ($po.Options.ToString() -eq 'Private') -and
            ($po.Visibility.ToString() -eq 'Public') -and
            ($pv.Visibility.ToString() -eq 'Private') -and
            ($pv.Options.ToString() -eq 'None') -and
            $selfVis -and $selfOpt -and
            $child.VisFound -and
            (-not $child.OptFound)
        )
    } catch { $okPriv = $false }
    $checks += [pscustomobject]@{ Key = 'option_private_vs_visibility_private_across_scopes'; Ok = [bool]$okPriv }

    $okForceDiff = $false
    try {
        New-Variable -Name dt_ro_nf -Value 'r0' -Option ReadOnly -ErrorAction Stop | Out-Null
        $tDup = ''
        try { New-Variable -Name dt_ro_nf -Value 'r1' -ErrorAction Stop | Out-Null } catch { $tDup = Get-DtFqAdv $_ }
        $valAfterDup = (Get-Variable -Name dt_ro_nf -ErrorAction Stop).Value

        Set-Variable -Name dt_ro_nf -Value 'r_set' -Force -ErrorAction Stop
        $optAfterSetF = (Get-Variable -Name dt_ro_nf -ErrorAction Stop).Options.ToString()
        $valAfterSetF = $dt_ro_nf

        $nf = New-Variable -Name dt_ro_nf -Value 'r2' -Force -PassThru -ErrorAction Stop
        $optAfterNewF = (Get-Variable -Name dt_ro_nf -ErrorAction Stop).Options.ToString()
        $valAfterNewF = $dt_ro_nf
        Set-Variable -Name dt_ro_nf -Value 'r3' -ErrorAction Stop
        $valAfterPlainSet = $dt_ro_nf

        $okForceDiff = (
            ($tDup -eq 'SessionStateException:VariableAlreadyExists') -and
            ($valAfterDup -eq 'r0') -and
            ($optAfterSetF -eq 'ReadOnly') -and
            ($valAfterSetF -eq 'r_set') -and
            ($nf.GetType().Name -eq 'PSVariable') -and
            ($optAfterNewF -eq 'None') -and
            ($valAfterNewF -eq 'r2') -and
            ($valAfterPlainSet -eq 'r3')
        )
    } catch { $okForceDiff = $false }
    $checks += [pscustomobject]@{ Key = 'new_force_resets_options_vs_set_force_keeps'; Ok = [bool]$okForceDiff }

    $okPtAll = $false
    try {
        $pNew = New-Variable -Name dt_pt_all -Value 1 -PassThru -ErrorAction Stop
        $tNew = $pNew.GetType().Name
        $vNewAtCall = $pNew.Value
        $pSet = Set-Variable -Name dt_pt_all -Value 2 -PassThru -ErrorAction Stop
        $tSet = $pSet.GetType().Name
        $vSetAtCall = $pSet.Value
        $pNewLiveValue = $pNew.Value
        $sameRefNewSet = [object]::ReferenceEquals($pNew, $pSet)
        $pClr = Clear-Variable -Name dt_pt_all -PassThru -ErrorAction Stop
        $tClr = $pClr.GetType().Name
        $vClrIsNull = ($null -eq $pClr.Value)
        $pSetLiveNullToo = ($null -eq $pSet.Value)
        New-Variable -Name dt_rm_pt_chk -Value 3 -ErrorAction Stop | Out-Null
        $hasRmPt = (Get-Command Remove-Variable).Parameters.ContainsKey('PassThru')
        $outRm = Remove-Variable -Name dt_rm_pt_chk -ErrorAction Stop
        $okPtAll = (
            ($tNew -eq 'PSVariable') -and ($vNewAtCall -eq 1) -and
            ($tSet -eq 'PSVariable') -and ($vSetAtCall -eq 2) -and
            ($pNewLiveValue -eq 2) -and $sameRefNewSet -and
            ($tClr -eq 'PSVariable') -and $vClrIsNull -and $pSetLiveNullToo -and
            (-not $hasRmPt) -and
            ($null -eq $outRm) -and
            ($null -eq (Get-Variable -Name dt_rm_pt_chk -ErrorAction SilentlyContinue))
        )
    } catch { $okPtAll = $false }
    $checks += [pscustomobject]@{ Key = 'passthru_presence_across_all_four_cmdlets'; Ok = [bool]$okPtAll }

    $okStrict = $false
    try {
        function Test-DtStrictSlots {
            Set-StrictMode -Version Latest
            New-Variable -Name dt_st_noval -ErrorAction Stop | Out-Null
            $rNoVal = 'ERR'
            try { if ($null -eq $dt_st_noval) { $rNoVal = 'NULL_OK' } } catch { $rNoVal = Get-DtFqAdv $_ }

            New-Variable -Name dt_st_clr -Value 'x' -ErrorAction Stop | Out-Null
            Clear-Variable -Name dt_st_clr -ErrorAction Stop
            $rClr = 'ERR'
            try { if ($null -eq $dt_st_clr) { $rClr = 'NULL_OK' } } catch { $rClr = Get-DtFqAdv $_ }

            New-Variable -Name dt_st_rem -Value 1 -ErrorAction Stop | Out-Null
            Remove-Variable -Name dt_st_rem -Force -ErrorAction Stop
            $rRem = 'NO_ERR'
            try { $unused = $dt_st_rem } catch { $rRem = Get-DtFqAdv $_ }

            $rNever = 'NO_ERR'
            try { $unused2 = $dt_st_never } catch { $rNever = Get-DtFqAdv $_ }

            return [pscustomobject]@{
                NoVal = $rNoVal
                Clr = $rClr
                Rem = $rRem
                Never = $rNever
            }
        }
        $st = Test-DtStrictSlots
        $okStrict = (
            ($st.NoVal -eq 'NULL_OK') -and
            ($st.Clr -eq 'NULL_OK') -and
            ($st.Rem -eq 'RuntimeException:VariableIsUndefined') -and
            ($st.Never -eq 'RuntimeException:VariableIsUndefined')
        )
    } catch { $okStrict = $false }
    $checks += [pscustomobject]@{ Key = 'strictmode_cleared_vs_never_defined_slots'; Ok = [bool]$okStrict }

    $okTestPath = $false
    try {
        New-Variable -Name dt_tp_x -Value $null -ErrorAction Stop | Out-Null
        $tpInitial = Test-Path -Path 'Variable:dt_tp_x'
        $voSlot = Get-Variable -Name dt_tp_x -ValueOnly -ErrorAction SilentlyContinue
        $voMissing = Get-Variable -Name dt_tp_missing_2 -ValueOnly -ErrorAction SilentlyContinue
        $objSlot = Get-Variable -Name dt_tp_x -ErrorAction SilentlyContinue
        $objMissing = Get-Variable -Name dt_tp_missing_2 -ErrorAction SilentlyContinue

        Clear-Variable -Name dt_tp_x -ErrorAction Stop
        $tpAfterClear = Test-Path -Path 'Variable:dt_tp_x'
        Remove-Variable -Name dt_tp_x -Force -ErrorAction Stop
        $tpAfterRemove = Test-Path -Path 'Variable:dt_tp_x'
        $tpNever = Test-Path -Path 'Variable:dt_tp_never_created_2'

        $okTestPath = (
            $tpInitial -and ($null -eq $voSlot) -and ($null -eq $voMissing) -and
            ($null -ne $objSlot) -and ($null -eq $objMissing) -and
            $tpAfterClear -and
            (-not $tpAfterRemove) -and
            (-not $tpNever)
        )
    } catch { $okTestPath = $false }
    $checks += [pscustomobject]@{ Key = 'testpath_variable_drive_distinguishes_slot_existence'; Ok = [bool]$okTestPath }

    $okObjRef = $false
    try {
        $obj = [pscustomobject]@{ Tag = 'orig' }
        New-Variable -Name dt_obj_ref -Value $obj -ErrorAction Stop | Out-Null
        $sameBefore = [object]::ReferenceEquals($dt_obj_ref, $obj)
        Clear-Variable -Name dt_obj_ref -ErrorAction Stop
        $varIsNullAfter = ($null -eq $dt_obj_ref)
        $slotStillThere = ($null -ne (Get-Variable -Name dt_obj_ref -ErrorAction SilentlyContinue))
        $okObjRef = (
            $sameBefore -and
            $varIsNullAfter -and
            $slotStillThere -and
            ($obj.Tag -eq 'orig')
        )
    } catch { $okObjRef = $false }
    $checks += [pscustomobject]@{ Key = 'clear_variable_does_not_mutate_referenced_object'; Ok = [bool]$okObjRef }

    $okPipe = $false
    try {
        New-Variable -Name dt_pp_s -Value 10 -ErrorAction Stop | Out-Null
        $tStrPipe = ''
        try { 'dt_pp_s' | Clear-Variable -ErrorAction Stop } catch { $tStrPipe = Get-DtFqAdv $_ }
        $valStrPipe = $dt_pp_s

        New-Variable -Name dt_pp_o -Value 20 -ErrorAction Stop | Out-Null
        $cap = @(Get-Variable -Name dt_pp_o | Clear-Variable -PassThru -ErrorAction Stop)

        New-Variable -Name dt_pp_r -Value 30 -ErrorAction Stop | Out-Null
        Get-Variable -Name dt_pp_r | Remove-Variable -ErrorAction Stop
        $rmGone = ($null -eq (Get-Variable -Name dt_pp_r -ErrorAction SilentlyContinue))

        New-Variable -Name dt_pp_c -Value 40 -ErrorAction Stop | Out-Null
        $tRmStr = ''
        try { 'dt_pp_c' | Remove-Variable -ErrorAction Stop } catch { $tRmStr = Get-DtFqAdv $_ }

        $cAttrs = (Get-Command Clear-Variable).Parameters['Name'].Attributes
        $byVal = $false; $byProp = $false
        foreach ($a in $cAttrs) {
            if ($a.PSObject.Properties['ValueFromPipeline'] -and $a.ValueFromPipeline) { $byVal = $true }
            if ($a.PSObject.Properties['ValueFromPipelineByPropertyName'] -and $a.ValueFromPipelineByPropertyName) { $byProp = $true }
        }

        $okPipe = (
            ($tStrPipe -eq 'ParameterBindingException:InputObjectNotBound') -and
            ($valStrPipe -eq 10) -and
            ($cap.Count -eq 1) -and
            ($cap[0].GetType().Name -eq 'PSVariable') -and
            ($null -eq $dt_pp_o) -and
            $rmGone -and
            ($tRmStr -eq 'ParameterBindingException:InputObjectNotBound') -and
            ($dt_pp_c -eq 40) -and
            (-not $byVal) -and $byProp
        )
    } catch { $okPipe = $false }
    $checks += [pscustomobject]@{ Key = 'pipeline_by_property_name_vs_by_value_string'; Ok = [bool]$okPipe }

    $okMetaKeep = $false
    try {
        New-Variable -Name dt_desc_keep -Value 'v0' -Description 'keep_me' -Option ReadOnly -ErrorAction Stop | Out-Null
        Clear-Variable -Name dt_desc_keep -Force -ErrorAction Stop
        $g1 = Get-Variable -Name dt_desc_keep -ErrorAction Stop
        $d1 = $g1.Description; $o1 = $g1.Options.ToString(); $vis1 = $g1.Visibility.ToString()
        $n1 = $null -eq $g1.Value
        Set-Variable -Name dt_desc_keep -Value 'v1' -Force -ErrorAction Stop
        $g2 = Get-Variable -Name dt_desc_keep -ErrorAction Stop
        $okMetaKeep = (
            ($d1 -eq 'keep_me') -and ($o1 -eq 'ReadOnly') -and ($vis1 -eq 'Public') -and $n1 -and
            ($g2.Description -eq 'keep_me') -and ($g2.Options.ToString() -eq 'ReadOnly') -and ($g2.Value -eq 'v1')
        )
    } catch { $okMetaKeep = $false }
    $checks += [pscustomobject]@{ Key = 'metadata_description_survives_clear_and_force_set'; Ok = [bool]$okMetaKeep }

    $okScopeStr = $false
    try {
        New-Variable -Name dt_sc_str0 -Value 5 -Scope '0' -ErrorAction Stop | Out-Null
        Clear-Variable -Name dt_sc_str0 -Scope '0' -ErrorAction Stop
        $gZero = Get-Variable -Name dt_sc_str0 -Scope 0 -ErrorAction Stop

        New-Variable -Name dt_sc_par -Value 11 -ErrorAction Stop | Out-Null
        New-Variable -Name dt_sc_scr -Value 22 -ErrorAction Stop | Out-Null
        function Test-DtScopeStrings {
            Clear-Variable -Name dt_sc_scr -Scope 'Script' -ErrorAction Stop
            Clear-Variable -Name dt_sc_par -Scope '1' -ErrorAction Stop
            return $true
        }
        $fnOk = Test-DtScopeStrings
        $gPar = Get-Variable -Name dt_sc_par -ErrorAction Stop
        $gScr = Get-Variable -Name dt_sc_scr -ErrorAction Stop

        $okScopeStr = (
            ($null -ne $gZero) -and ($null -eq $gZero.Value) -and
            $fnOk -and
            ($null -eq $gPar.Value) -and ($null -eq $gScr.Value) -and
            ($dt_sc_par -eq $null) -and ($dt_sc_scr -eq $null)
        )
    } catch { $okScopeStr = $false }
    $checks += [pscustomobject]@{ Key = 'scope_string_zero_one_and_script_targeting'; Ok = [bool]$okScopeStr }

    $okConstDup = $false
    try {
        New-Variable -Name dt_cd_once -Value 'a' -Option Constant -ErrorAction Stop | Out-Null
        $tDupC = ''
        try { New-Variable -Name dt_cd_once -Value 'b' -Option Constant -ErrorAction Stop | Out-Null } catch { $tDupC = Get-DtFqAdv $_ }
        $tForceC = ''
        try { New-Variable -Name dt_cd_once -Value 'c' -Force -Option Constant -ErrorAction Stop | Out-Null } catch { $tForceC = Get-DtFqAdv $_ }
        $optC = (Get-Variable -Name dt_cd_once -ErrorAction Stop).Options.ToString()
        $okConstDup = (
            ($tDupC -eq 'SessionStateException:VariableAlreadyExists') -and
            ($tForceC -eq 'SessionStateUnauthorizedAccessException:VariableNotWritable') -and
            ($dt_cd_once -eq 'a') -and
            ($optC -eq 'Constant')
        )
    } catch { $okConstDup = $false }
    $checks += [pscustomobject]@{ Key = 'constant_same_name_recreate_never_succeeds'; Ok = [bool]$okConstDup }
} finally {
    $cleanupNames = @(
        'dt_opt_p', 'dt_vis_p', 'dt_ro_nf', 'dt_pt_all', 'dt_rm_pt_chk',
        'dt_tp_x', 'dt_obj_ref', 'dt_pp_s', 'dt_pp_o', 'dt_pp_r', 'dt_pp_c',
        'dt_desc_keep', 'dt_sc_str0', 'dt_sc_par', 'dt_sc_scr'
    )
    Remove-Variable -Name $cleanupNames -Force -ErrorAction SilentlyContinue
}

if ($checks.Count -ne 10) { throw ('Expected 10 checks, got ' + $checks.Count) }
$seen = @{}
foreach ($c in $checks) {
    if (-not $c.Ok) { throw ('Check failed: ' + $c.Key) }
    if ($c.Key -notmatch '^[a-z][a-z0-9_]*$') { throw ('Bad key: ' + $c.Key) }
    if ($seen.ContainsKey($c.Key)) { throw ('Duplicate key: ' + $c.Key) }
    $seen[$c.Key] = $true
}
foreach ($c in $checks) { [Console]::WriteLine($c.Key + '=true') }
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
option_private_vs_visibility_private_across_scopes=true
new_force_resets_options_vs_set_force_keeps=true
passthru_presence_across_all_four_cmdlets=true
strictmode_cleared_vs_never_defined_slots=true
testpath_variable_drive_distinguishes_slot_existence=true
clear_variable_does_not_mutate_referenced_object=true
pipeline_by_property_name_vs_by_value_string=true
metadata_description_survives_clear_and_force_set=true
scope_string_zero_one_and_script_targeting=true
constant_same_name_recreate_never_succeeds=true
```

第一行 `option_private_vs_visibility_private_across_scopes=true` 拆开了两个极易混淆的属性。用 -Option Private 创建的变量，PSVariable.Options 是 Private 而 .Visibility 仍是默认的 Public；它在创建所在作用域里用 Get-Variable 能找到，但到子函数里调用默认 Get-Variable 查询时返回 null（找不到）。反过来用 -Visibility Private 创建的变量，.Visibility 变成 Private 而 .Options 仍是 None，在本机 PS 5.1 实测中它不仅本作用域能找到，连子函数里默认 Get-Variable 也照样能找到它。所以 ScopedItemOptions.Private 作用域项标志和 Visibility 属性不是一回事，更不能凭印象断言「Visibility Private 会让 Get-Variable 查不到」。第二行 `new_force_resets_options_vs_set_force_keeps=true` 揭示了三种覆盖路径的巨大差异：对已存在 ReadOnly 变量执行 New-Variable 不加 -Force 报的是 SessionStateException 加 VariableAlreadyExists（先查存在性，还没轮到可写性检查），原值 r0 不变；随后用 Set-Variable -Force 改值成功，但 Options 仍是 ReadOnly（保护锁保留）；再用 New-Variable -Force（不带 -Option）覆盖时成功了，但 Options 变成了 None——它相当于按新参数重新生成变量对象，默认选项把原来的 ReadOnly 冲掉了！证据是紧接着不加 -Force 的 Set-Variable 也能直接把值改成 r3。

第三行 `passthru_presence_across_all_four_cmdlets=true` 同时验证了三件事：New、Set、Clear 三个 cmdlet 加 -PassThru 都在调用当下返回 PSVariable 对象（分别在各自时刻取到值 1、2 和 null）；而同一变量句柄在活动视图机制下保持同步——执行完 Set -PassThru 后，前一个 New -PassThru 句柄的 .Value 也已变成 2，两个句柄 ReferenceEquals 为 True；执行完 Clear -PassThru 后，所有句柄读到的 .Value 都变成 null。而 Remove-Variable 在 Parameters 里根本没有 PassThru 键，普通变量不加 -Force 删除成功且无输出对象。第 4、5 行 `strictmode_cleared_vs_never_defined_slots=true` 和 `testpath_variable_drive_distinguishes_slot_existence=true` 联手解决「值为空」与「不存在」的辨别难题。在函数内部开启 Set-StrictMode Latest 后：不带 Value 创建的变量读取返回 null 不抛错；赋值后再 Clear-Variable 清空的变量读取同样返回 null 不抛错；而经 Remove-Variable 删掉槽位的变量和从未创建的变量，读取时双双抛出 RuntimeException 且 FQID 首段为 VariableIsUndefined。第 5 行进一步证明：当变量被显式设为 null 或被 Clear 清空时，Get-Variable -ValueOnly -ErrorAction SilentlyContinue 返回的 null 与「变量根本不存在」时返回的 null 完全无法区分；而不带 -ValueOnly 的 Get-Variable（返回 PSVariable 对象本身判空）与 Test-Path 检查 Variable: 路径都能准确区分——实测变量值为 null 时 Test-Path 为 True，Clear 后仍为 True，Remove 后才变 False。

第 6 行 `clear_variable_does_not_mutate_referenced_object=true` 澄清了「清空」的作用对象：把一个 Tag 属性为 orig 的自定义对象赋给变量后，Clear-Variable 只是把变量槽里的引用置为 null（槽位仍存在），原对象本身的 Tag 属性依然是 orig——它不是调用对象上的 Clear 方法去清空集合或属性，所以共享引用该对象的其他变量完全不受影响。第 7 行 `pipeline_by_property_name_vs_by_value_string=true` 展示了管道绑定的非对称陷阱：元数据检查显示 Clear-Variable 的 -Name ValueFromPipeline 为 False 而 ValueFromPipelineByPropertyName 为 True（Remove、Set、New 同样如此，唯独 Get-Variable 两者都为 True）。于是裸字符串通过管道喂给 Clear 或 Remove 都抛 ParameterBindingException 加 InputObjectNotBound（目标变量值原封不动没变），但 Get-Variable 输出的 PSVariable 对象因为有 .Name 属性可按属性名绑定，管道传给 Clear -PassThru 正常返回一个已清空的 PSVariable，管道传给 Remove-Variable 也能顺利删掉变量槽。

最后三行 `metadata_description_survives_clear_and_force_set=true`、`scope_string_zero_one_and_script_targeting=true` 与 `constant_same_name_recreate_never_succeeds=true` 做工程收尾确认。带 Description keep_me、Option ReadOnly 的变量经 Clear -Force 后，描述仍是 keep_me、Options 仍是 ReadOnly、Visibility 仍是 Public、值为 null；再经 Set -Force 改值为 v1 后，描述、ReadOnly 选项照旧保留。作用域参数写法上，字符串 0 与数字 0 等价（在当前作用域创建再清空后，用 -Scope 0 查到槽位且值为 null）；函数内 Clear-Variable 使用 -Scope Script 精确清空脚本作用域变量、使用 -Scope 1 精确清空直接父作用域变量，两者执行后变量槽仍存在于脚本作用域而值为 null。最后一个常量边界再次敲响警钟：已创建的 Constant 同名变量第二次不带 Force 执行 New-Variable -Option Constant 报 VariableAlreadyExists（值仍为 a），第三次带 -Force -Option Constant 也报 VariableNotWritable，Options 始终是 Constant——同一进程里常量名是永久占坑的，测试和模块代码都必须保证常量名唯一且只建一次。

## 注意事项与适用边界

- 测默认 Local 作用域行为时把命令内联在脚本顶层执行，不要包进函数再用 & 调用脚本块：& 会额外开启子作用域，使默认 Local 落到临时函数作用域里。
- PassThru 和 Get-Variable 返回的是同一个活动 PSVariable 引用，读取 .Value 看到的是变量当前最新值；需要某一刻的历史快照应立即把值赋给普通变量保存。
- 自动测试脚本里不要给 New-Variable 加 -WhatIf 来探测输出：PS 5.1 的 WhatIf 提示直接经 Host 以本地 GBK 编码写控制台，流重定向拦不住且会破坏纯文本解析。
- 同一 PowerShell 进程里 Constant 一旦创建就永久占住变量名，任何 Remove -Force 或 New -Force 都无效；测试脚本必须为每个常量案例分配唯一变量名。

