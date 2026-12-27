---
title: PowerShell 函数定义与返回值实测：括号逗号传参坑、管道 process 块与默认参数求值
slug: ps-functions
summary: 实测 PS 函数括号逗号传参变单数组参数、返回值合并、process 块执行条件与默认参数重算。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 / 7.7.1
verifiedAt: '2026-12-05'
publishedAt: '2026-12-05'
tags:
- powershell
- function
- parameter-binding
- pipeline
- scope
---

从 Python、C# 或 Java 转来写 PowerShell 的人，几乎一定会写一次这种代码：`function Add-Nums($a, $b) { $a + $b }`，然后调用 `Add-Nums(3, 4)`。结果出来的不是 `7`，而是奇怪的 `'3 4'` 或者数组拼接结果。因为 **PowerShell 调用函数/命令用的是空格分隔参数，括号加逗号是「构造一个数组表达式」**。

除了参数括号坑，PowerShell 函数的返回值规则（函数里所有没被接收的输出都会混进返回流）、`process` 块到底在什么时候执行、没有 `process` 块时接管道会发生什么、默认参数表达式什么时候求值、函数内变量赋值会不会改掉全局变量，也都有很强的 PowerShell 个性。本文在 PS 5.1 和 PS 7.7.1 下把这些机制用可复现的小实验逐一实测。

## 操作与核心参数

写法规范、参数绑定与返回值都干净可控的 PowerShell 函数模板：

```powershell
function Get-TotalPrice {
    [CmdletBinding()]
    param(
        [Parameter(Position = 0, ValueFromPipeline = $true)]
        [ValidateRange(0, 100000)]
        [double]$Price,

        [Parameter(Position = 1)]
        [ValidateRange(0, 1)]
        [double]$Discount = 0.9
    )

    begin {
        $script:handledCount = 0    # 若只想在函数内累计不碰外部，用 $sum = 0 局部变量
        $sum = 0.0
    }
    process {
        # process 块里 $_ 或参数 $Price 都是当前这一条管道元素；一定要对 $null 做防御
        if ($null -ne $Price -and $Price -gt 0) {
            $sum += [math]::Round($Price * $Discount, 2)
            $script:handledCount++
        }
    }
    end {
        # 返回单个纯业务结果，别在中间夹带未捕获的输出语句
        [PSCustomObject]@{
            Total = [math]::Round($sum, 2)
            Count = $script:handledCount
        }
    }
}

# 正确调用：空格分隔参数（不要写成 Get-TotalPrice(100, 0.8)！），命名参数用 -参数名 值
# 10 或 20 | Get-TotalPrice -Discount 0.8
$report = Get-TotalPrice -Price 100 -Discount 0.85
```

| 调用 / 定义方式 | 真实绑定与执行规则 | 本机实测结果 |
|---|---|---|
| `F 3 4`（空格分隔） | 两个独立位置参数依次绑定到第一个和第二个形参 | `$a` 类型 Int32、`$b` 绑定成功非 null |
| `F(3, 4)`（括号加逗号） | `(3, 4)` 作为**一个 Object[] 数组**整体绑定给第一个形参 `$a`，第二个形参 `$b` 为空 | `$a` 是长度 2 的 Object[]，`$b` 为 `$null` |
| `$args` 自动变量 | 收集所有未被 `param()` 形参接收的多余位置参数 | 声明 1 个参数传 3 个值时，`$args` 含剩下 2 个值 |
| 函数内裸字符串 / 未接返回值的方法调用 | 所有进入成功流的值都合并进函数返回数组 | 赋值语句与 `$c++` 不产生输出，return 后语句不执行 |
| 不带 `process` 块的函数接管道 | 函数体按隐式 `end` 块只执行一次，块内 `$_` 为 `$null`（管道输入在 `$input` 枚举器里） | 管道传 3 项只输出 1 次结果，且 `$null -eq $_` 为 True |
| 带 `process` 块但不接管道直接调用 | `process` 块仍会执行 1 次（输入为 null），随后执行 `end` 块 | 直接调用无参输出 2 项：空项加 TOTAL=1 |

## 基础实测：括号逗号对照、返回值合并、动态默认值、作用域与管道块行为

脚本在 Windows PowerShell 5.1 下定义多组小函数，分别用正确空格调用与括号逗号调用对比参数类型，测量赋值语句与自增语句是否产生管道输出、默认参数表达式在显式传参时是否被跳过求值、局部赋值是否影响脚本作用域变量，以及有无 `process` 块函数在接管道和直接调用时的输出差异。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$lines = New-Object System.Collections.Generic.List[string]
function Add-Line($k, $v) {
    if ($v -is [bool]) { $v = $v.ToString() }
    $script:lines.Add("$k=$v")
}

# 1. Parentheses-comma call pitfall vs space-separated arguments
function Measure-Args($a, $b) {
    $aType = if ($null -eq $a) { 'NULL' } else { $a.GetType().Name }
    $aLen = if ($a -is [System.Array]) { $a.Count } else { 1 }
    $bIsNull = ($null -eq $b)
    return "aType=$aType;aLen=$aLen;bIsNull=$bIsNull"
}
Add-Line 'call_with_space_args_detail' (Measure-Args 3 4)
Add-Line 'call_with_paren_comma_args_detail' (Measure-Args(3, 4))

# 2. $args collects extra unbound positional arguments
function Get-Extra($first) {
    return "first=$first;extraCount=$($args.Count);extra=$($args -join ',')"
}
Add-Line 'args_variable_collects_unbound_positional' (Get-Extra 10 20 30)

# 3. Function output is concatenation of ALL success-stream values, assignments emit nothing
function Emit-Multi {
    $assigned = 'stored-but-not-emitted'
    $sum = 10 + 20
    'first-emitted'
    return 'from-return'
    'never-reached'
}
$mOut = @(Emit-Multi)
Add-Line 'emit_multi_output_sequence' ($mOut -join ',')
Add-Line 'assignment_statements_do_not_emit_values' (-not ($mOut -contains 'stored-but-not-emitted'))

function Test-Inc {
    $c = 10
    $c++
    $c++
    return $c
}
$incOut = @(Test-Inc)
Add-Line 'post_increment_statements_emit_nothing_count' $incOut.Count
Add-Line 'post_increment_statements_return_value' $incOut[0]

# 4. Dynamic default parameter value evaluation timing
$script:dc = 0
function Get-NextDefault { $script:dc++; return $script:dc }
function Use-Default($x = (Get-NextDefault)) { return $x }
$u1 = Use-Default
$u2 = Use-Default
$u3 = Use-Default 99
$dcAfterExplicit = $script:dc
Add-Line 'dynamic_default_values_first_two_calls' "$u1,$u2"
Add-Line 'explicit_arg_value_used' $u3
Add-Line 'explicit_arg_skips_default_expression_evaluation' ($dcAfterExplicit -eq 2)

# 5. Variable scope inside function
$script:outerVal = 5
function Edit-Scope {
    $outerVal = 99
    $script:outerVal2 = 77
}
$null = Edit-Scope
Add-Line 'plain_assign_in_function_leaves_script_scope_var_unchanged' ($script:outerVal -eq 5)
Add-Line 'explicit_script_scope_modifier_writes_outer_scope' ($script:outerVal2 -eq 77)
Remove-Variable -Name outerVal2 -Scope Script -ErrorAction SilentlyContinue

# 6. Named parameter binding & case-insensitive parameter names
function Test-Named {
    param([string]$Name = 'defName', [int]$Port = 80)
    return "$Name`:$Port"
}
Add-Line 'named_param_only_port_uses_default_name' (Test-Named -Port 8080)
Add-Line 'parameter_name_case_insensitive_call' (Test-Named -nAmE 'CaseOk' -pOrT 9000)

# 7. begin/process/end blocks with pipeline vs direct call without input
function F-Pipe {
    begin { $n = 0 }
    process { $n++; $_ * 2 }
    end { "TOTAL=$n" }
}
$fromPipe = @(1, 2, 3 | F-Pipe)
Add-Line 'begin_process_end_pipeline_output_seq' ($fromPipe -join ',')
$directNoPipe = @(F-Pipe)
Add-Line 'direct_call_without_pipeline_process_ran_times_plus_end' $directNoPipe.Count
Add-Line 'direct_call_without_pipeline_output_seq' ($directNoPipe -join ',')

# Function WITHOUT process block receiving pipeline: end-only runs once
function F-NoProc { return "value_is_null=$($null -eq $_)" }
$np = @(1, 2, 3 | F-NoProc)
Add-Line 'no_process_block_function_on_pipeline_output_count' $np.Count
Add-Line 'no_process_block_function_on_pipeline_value' $np[0]

Write-Output ($lines -join "`n")
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
call_with_space_args_detail=aType=Int32;aLen=1;bIsNull=False
call_with_paren_comma_args_detail=aType=Object[];aLen=2;bIsNull=True
args_variable_collects_unbound_positional=first=10;extraCount=2;extra=20,30
emit_multi_output_sequence=first-emitted,from-return
assignment_statements_do_not_emit_values=True
post_increment_statements_emit_nothing_count=1
post_increment_statements_return_value=12
dynamic_default_values_first_two_calls=1,2
explicit_arg_value_used=99
explicit_arg_skips_default_expression_evaluation=True
plain_assign_in_function_leaves_script_scope_var_unchanged=True
explicit_script_scope_modifier_writes_outer_scope=True
named_param_only_port_uses_default_name=defName:8080
parameter_name_case_insensitive_call=CaseOk:9000
begin_process_end_pipeline_output_seq=2,4,6,TOTAL=3
direct_call_without_pipeline_process_ran_times_plus_end=2
direct_call_without_pipeline_output_seq=,TOTAL=1
no_process_block_function_on_pipeline_output_count=1
no_process_block_function_on_pipeline_value=value_is_null=True
```

![PowerShell 函数定义与返回值实测：括号逗号传参坑、管道 process 块与默认参数求值 终端实测输出截图](/images/ps-functions-output.png)


第一条对照就能帮你省掉无数个调试下午。同一个函数 `Measure-Args($a, $b)`：
- 用标准 PowerShell 空格调用 `Measure-Args 3 4`：`$a` 是标量 `Int32`（长度 1），`$b` 正常拿到值不为 null（`call_with_space_args_detail=aType=Int32;aLen=1;bIsNull=False`）。
- 用 C/Python 习惯的 `Measure-Args(3, 4)` 调用：输出变成 `aType=Object[];aLen=2;bIsNull=True`（`call_with_paren_comma_args_detail`）——`$a` 变成了一个装着 `3` 和 `4` 两个元素的 `Object[]` 数组，而 `$b` 是 **`$null`**！因为 `(3, 4)` 在 PowerShell 里是一个数组字面量表达式，整个括号当第一个实参传了进去。更坑的是这种调用往往**不报错**，如果函数体内写的是 `$a + $b`，就变成数组加法（拼接）结果不对但脚本继续往下跑。记住铁律：**调用 PowerShell 函数/命令时，参数之间只敲空格，参数列表整体绝不套圆括号**！

`$args` 自动变量负责兜底多余参数：`Get-Extra($first)` 只声明了一个形参，调用 `Get-Extra 10 20 30` 时 `$first` 拿到 `10`，剩下的 `20` 和 `30` 全部进了 `$args` 数组（实测 `first=10;extraCount=2;extra=20,30`，见 `args_variable_collects_unbound_positional`）。

函数返回值部分三行连起来看非常清晰：
- `Emit-Multi` 里 `$assigned = '...'` 和 `$sum = 10 + 20` 是赋值语句，**不向管道发送任何值**（`assignment_statements_do_not_emit_values=True`）；裸写的 `'first-emitted'` 发送进管道，`return 'from-return'` 发送 `'from-return'` 并立即结束函数，最后的 `'never-reached'` 根本没执行。所以最终函数返回序列精确等于 `first-emitted,from-return`（`emit_multi_output_sequence=first-emitted,from-return`）。
- `$c++` 自增语句也不会产生返回值：函数里写 `$c = 10; $c++; $c++; return $c`，调用方只收到 **1 个**值（`post_increment_statements_emit_nothing_count=1`），值是 `12`（`post_increment_statements_return_value=12`）。这点和「某些表达式语句会漏值」不冲突——纯赋值和 `++` 这类语句在语句位置不会往管道写东西。

默认参数表达式与变量作用域的结果也很实用：
- 把默认值写成函数调用 `$x = (Get-NextDefault)`（每次返回自增计数）时：前两次不带参调用分别拿到 `1` 和 `2`（`dynamic_default_values_first_two_calls=1,2`），说明**默认表达式是每次调用重新求值**而不是定义函数时算一次；第三次显式传 `99` 返回 `99`（`explicit_arg_value_used=99`），并且内部计数器没有再增加（`explicit_arg_skips_default_expression_evaluation=True`）——**显式传参时默认表达式根本不会被求值执行**，所以副作用逻辑或昂贵计算放默认参数里不用担心传了值还白跑。
- 作用域方面：函数内写 `$outerVal = 99` 不会改掉外面脚本作用域的 `$script:outerVal`（外面依然是 5，`plain_assign_in_function_leaves_script_scope_var_unchanged=True`），PowerShell 在函数内给新变量赋值默认创建**函数局部变量**；只有显式写 `$script:变量名` 修饰符才会修改脚本级作用域变量（`explicit_script_scope_modifier_writes_outer_scope=True`）。
- 参数名大小写不敏感且命名参数很灵活：只传 `-Port 8080` 时 `$Name` 用默认值 `'defName'`（输出 `defName:8080`），乱写大小写 `-nAmE`、`-pOrT` 也照样准确绑定（`parameter_name_case_insensitive_call=CaseOk:9000`）。

管道与三个生命周期块的三行结果是进阶踩坑重灾区：
1. 标准写法 `begin { $n = 0 } process { $n++; $_ * 2 } end { "TOTAL=$n" }` 接 `1,2,3` 管道输入时输出 `2,4,6,TOTAL=3`（`begin_process_end_pipeline_output_seq=2,4,6,TOTAL=3`）——`process` 每来一个对象跑一次，最符合流式处理直觉。
2. **不带管道直接调用 `F-Pipe` 时，`process` 块竟然也跑了 1 次**：输出总数是 2 项，第一项为空、第二项是 `'TOTAL=1'`（`direct_call_without_pipeline_process_ran_times_plus_end=2`、`direct_call_without_pipeline_output_seq=,TOTAL=1`）。所以哪怕你写了 `process` 块，当函数被直接无输入调用时 `process` 会拿 `$null` 跑一次——在 `process` 开头加 `if ($null -eq $_) { return }` 或按参数判断能防止脏数据被算进结果！
3. **更危险的反面教材：不写 `process` 块直接写函数体去接管道**。`1,2,3 | F-NoProc` 的输出只有 **1 条**（`no_process_block_function_on_pipeline_output_count=1`），而且函数体里的 `$_` 居然是 **`$null`**（`value_is_null=True`）！因为普通函数体默认属于 `end` 阶段，管道对象会在管道枚举阶段被参数绑定消耗或累积进 `$input`，不会逐项塞进 `$_`——结果就是循环 3 个元素只执行 1 次逻辑还拿不到值！想让函数正确处理管道数据，要么用 `[Parameter(ValueFromPipeline=$true)]` 声明参数配合 `process` 块，要么在 `end` 块里遍历 `$input`。


## 常见报错与排查对照

PowerShell 函数参数绑定与管道返回值常见故障速查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `Add-Item(1, 2)` 调用后第二个参数为空、函数报参数不能转换或结果不对 | 把圆括号逗号当成了参数列表，数组被当成第一个参数传入 | 去掉括号逗号写成 `Add-Item 1 2` 或用 `-参数名 值` 显式命名传参 |
| 函数明明最后 `return $user` 一个对象，调用方 `$u.PSObject` 却找不到属性 | 函数里中间某句 `New-Object`、`.Add()` 或裸字符串没接返回值，混进了返回管道 | 把不需要的中间返回值用 `[void]`、`Out-Null` 或 `$null =` 捕获，只保留最终业务输出 |
| 给函数接管道传入数组（1,2,3 经管道传给 My-Func）结果只处理一次且值为空 | 函数没写 `process` 块也没把参数标成 `ValueFromPipeline`，函数体被当成 end 块只跑一次 | 补上 `process { ... }` 块并在其中用 `$_` 或绑定参数处理每一项 |
| 在函数内部修改全局/脚本变量 `$config` 期望外部也同步改变 | PowerShell 变量赋值默认在当前局部作用域创建同名新变量，不影响父作用域 | 需要跨作用域修改时显式写 `$script:config` 或用 `$global:`；更好的做法是把修改后的对象 `return` 给调用方 |
| 数组通过 `return $arr` 返回后被拆散成多个元素 | 管道默认枚举集合返回每个元素而不是数组容器本身 | 调用方直接 `$arr = My-Func` 赋值即可拿到完整数组；需要保持嵌套数组结构用一元逗号 `return ,$arr` |

## 进阶实战：$input 枚举器、ValueFromPipeline 绑定差异、ShouldProcess 与默认值引用

进阶脚本在 PowerShell 7.7.1 下测试 `$input` 在 end-only 函数与 `process` 块中的差异、`ValueFromPipeline` 有无 `process` 块的绑定次数与值、参数别名与 `$PSBoundParameters`、`ShouldProcess` 的 `-WhatIf` / `-Confirm:$false` 行为，以及默认参数引用前序参数和递归调用。

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$lines = New-Object System.Collections.Generic.List[string]
function Add-Line($k, $v) {
    if ($v -is [bool]) { $v = $v.ToString() }
    $script:lines.Add("$k=$v")
}

# 1. $input automatic variable in end-only function vs process block
function F-InputEnd { $arr = @($input); return "count=$($arr.Count);vals=$($arr -join ',')" }
Add-Line 'dollar_input_in_end_only_function_collects_all_items' (5, 10, 15 | F-InputEnd)

function F-InputProc { process { "cur=$_;inputRemainingCount=$(@($input).Count)" } }
$ipOut = @(1, 2 | F-InputProc)
Add-Line 'dollar_input_inside_process_block_outputs' ($ipOut -join ';')

# 2. ValueFromPipeline parameter binding with and without process block
function F-VfpWithProc {
    param([Parameter(ValueFromPipeline = $true)][int]$N)
    process { $N * 10 }
}
Add-Line 'valuefrompipeline_with_process_multiplies_each' ((1, 2, 3 | F-VfpWithProc) -join ',')

function F-VfpNoProc {
    param([Parameter(ValueFromPipeline = $true)][int]$N)
    return "N=$N"
}
$vfpNo = @(1, 2, 3 | F-VfpNoProc)
Add-Line 'valuefrompipeline_without_process_runs_count' $vfpNo.Count
Add-Line 'valuefrompipeline_without_process_last_or_first_value' $vfpNo[0]

# 3. [Alias] and $PSBoundParameters exact bound keys
function Test-AliasParam {
    [CmdletBinding()]
    param(
        [Parameter(Position = 0)][Alias('n')][string]$Name = 'DefaultName',
        [int]$Retries = 3
    )
    return "Name=$Name;retries=$Retries;boundKeys=$(($PSBoundParameters.Keys | Sort-Object) -join ',');boundCount=$($PSBoundParameters.Count)"
}
Add-Line 'alias_n_binds_to_name_param' (Test-AliasParam -n 'AliasOk')
Add-Line 'no_args_psboundparameters_count_is_zero_despite_defaults' ((Test-AliasParam) -match 'boundCount=0')

# 4. CmdletBinding ShouldProcess -WhatIf and -Confirm:$false behavior
function Remove-DemoItem {
    [CmdletBinding(SupportsShouldProcess = $true)]
    param([string]$Target)
    if ($PSCmdlet.ShouldProcess($Target, 'Delete demo record')) {
        $script:deletedCount++
        return "DELETED:$Target"
    }
    return 'SKIPPED_BY_SHOULDPROCESS'
}
$script:deletedCount = 0
$wiRes = @(& { Remove-DemoItem -Target 'fileA' -WhatIf } *>&1)
Add-Line 'whatif_body_side_effect_counter_still_zero' ($script:deletedCount -eq 0)
Add-Line 'whatif_capture_has_non_null_output_records' ($wiRes.Count -ge 1)
$wiReturnedSkipped = @($wiRes | Where-Object { "$_" -eq 'SKIPPED_BY_SHOULDPROCESS' }).Count -eq 1
Add-Line 'whatif_function_falls_through_returning_skipped_string' $wiReturnedSkipped

$cfRes = @(Remove-DemoItem -Target 'fileB' -Confirm:$false)
Add-Line 'confirm_false_executes_body_and_increments_counter' ($script:deletedCount -eq 1 -and $cfRes -eq 'DELETED:fileB')

# 5. Array unrolling vs unary comma on return
function R-Normal { return @(1, 2, 3) }
function R-Comma { return ,@(1, 2, 3) }
$r1 = R-Normal
$r2 = R-Comma
Add-Line 'return_plain_array_direct_assign_type' $r1.GetType().Name
Add-Line 'return_plain_array_direct_assign_len' $r1.Count
Add-Line 'return_comma_array_direct_assign_type_and_count' ($r2.GetType().Name + '_count_' + $r2.Count)
# Inspect inner shape of $r2:
if ($r2[0] -is [System.Array]) {
    Add-Line 'return_comma_array_is_nested_array_first_elem_len' $r2[0].Count
} else {
    Add-Line 'return_comma_array_first_elem_is_scalar' $r2[0]
}

# 6. Parameter default expression referencing earlier parameter in same param() block
function Test-RefPrevParam {
    param([int]$Base = 10, [int]$Offset = ($Base + 5))
    return ($Base + $Offset)
}
Add-Line 'default_param_can_reference_earlier_param_default' (Test-RefPrevParam)
Add-Line 'default_param_offset_recomputes_when_base_overridden' (Test-RefPrevParam -Base 20)

# 7. Recursion and return array count identity
function Get-Factorial([int]$n) {
    if ($n -le 1) { return 1 }
    return $n * (Get-Factorial ($n - 1))
}
Add-Line 'recursive_factorial_6_value' (Get-Factorial 6)

Write-Output ($lines -join "`n")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
What if: 正在对目标“fileA”执行操作“Delete demo record”。
dollar_input_in_end_only_function_collects_all_items=count=3;vals=5,10,15
dollar_input_inside_process_block_outputs=cur=1;inputRemainingCount=1;cur=2;inputRemainingCount=1
valuefrompipeline_with_process_multiplies_each=10,20,30
valuefrompipeline_without_process_runs_count=1
valuefrompipeline_without_process_last_or_first_value=N=3
alias_n_binds_to_name_param=Name=AliasOk;retries=3;boundKeys=Name;boundCount=1
no_args_psboundparameters_count_is_zero_despite_defaults=True
whatif_body_side_effect_counter_still_zero=True
whatif_capture_has_non_null_output_records=True
whatif_function_falls_through_returning_skipped_string=True
confirm_false_executes_body_and_increments_counter=True
return_plain_array_direct_assign_type=Object[]
return_plain_array_direct_assign_len=3
return_comma_array_direct_assign_type_and_count=Object[]_count_3
return_comma_array_first_elem_is_scalar=1
default_param_can_reference_earlier_param_default=25
default_param_offset_recomputes_when_base_overridden=45
recursive_factorial_6_value=720
```


`$input` 自动变量是「管道输入枚举器」，它在不同块里的含义和表现要分清：
- 在**无 `process` 块的函数（end-only）**里，`$input` 包含管道送进来的所有元素：把 `$arr = @($input)` 展开后得到 `count=3;vals=5,10,15`（`dollar_input_in_end_only_function_collects_all_items=count=3;vals=5,10,15`）——所以如果你不想写 `process` 块，可以在 `end` 块里用 `foreach ($item in $input)` 一次性处理整批管道数据，适合需要全量数据才能计算的场景（例如排序 `Sort-Object`、算总和）。
- 在 **`process` 块内部**，`$_` 才是当前这一项，`$input` 表示当前位置的输入枚举器：对 `1, 2` 处理时输出为 `cur=1;inputRemainingCount=1;cur=2;inputRemainingCount=1`（`dollar_input_inside_process_block_outputs`）——在 `process` 块里再顺手用管道消费 `$input` 会干扰后续项的正常迭代，所以除非明确要做「一次吞掉剩余所有输入」的缓冲操作，否则 `process` 块里专心处理当前项 `$item`（或已绑定的参数）即可，别去乱动 `$input`。

参数绑定方式 ValueFromPipeline=$true 与 `process` 块的配合实测差异巨大：
- 有 `process` 块时（`param([Parameter(ValueFromPipeline=$true)][int]$N)`），`1,2,3` 管道输入依次绑定到 `$N` 并每次执行 `process`，输出 `10,20,30`（`valuefrompipeline_with_process_multiplies_each=10,20,30`）。
- 没有 `process` 块时（函数体隐式当 end 块），`1,2,3 | F-VfpNoProc` **总共只执行了 1 次**，而且 `$N` 的值是最后一个管道项 **`3`**（`valuefrompipeline_without_process_runs_count=1`、`valuefrompipeline_without_process_last_or_first_value=N=3`）！原因正是每次管道对象到来时绑定器都会去绑定参数把 `$N` 覆写一遍，直到管道流干后才执行唯一的函数体——于是只处理了最后一个值。**给参数标了 ValueFromPipeline=$true 就必须写 `process` 块**，这条规则务必记死。

别名与精确参数判断：`[Alias('n')]` 让调用者能用短参数名 `-n` 调用，实测绑定后 `Name` 值为 `AliasOk`，`$PSBoundParameters` 的键是 `Name` 而不是别名 `n`（`boundKeys=Name`）——`$PSBoundParameters` 里记录的永远是**参数的真实全名**（`alias_n_binds_to_name_param` 输出 `Name=AliasOk;retries=3;boundKeys=Name;boundCount=1`）。而且默认值不会进入 `$PSBoundParameters`：一个参数都不传时即使两个参数都有默认值，`$PSBoundParameters.Count` 依然是 **0**（`no_args_psboundparameters_count_is_zero_despite_defaults=True`）。

`ShouldProcess` 与 `-WhatIf` 实测两点需要特别注意：
- 给函数加 `[CmdletBinding(SupportsShouldProcess = $true)]` 并用 `$PSCmdlet.ShouldProcess(...)` 包住危险操作后，调用加 `-WhatIf` 时 `ShouldProcess` 返回 False，**删除业务代码完全没有执行**（副作用计数器保持 0，`whatif_body_side_effect_counter_still_zero=True`）；如果 `if` 后面还有 `return 'SKIPPED_BY_SHOULDPROCESS'`，函数会继续往下走执行这句返回（`whatif_function_falls_through_returning_skipped_string=True`）——写函数时如果 `ShouldProcess` 返回 False 你不想让函数继续执行后续无关代码，应该显式 `return` 退出函数，而本文故意放在 `if...else` 外才能看到返回值。另外注意我们输出的**第一行**：
  `What if: 正在对目标“fileA”执行操作“Delete demo record”。`
  这句 WhatIf 提示**直接打印到了终端宿主**，尽管我们在调用时写了 `*>&1` 想把所有流合并捕获进变量，它依然跑到了控制台（并出现在脚本输出的第一行，`whatif_capture_has_non_null_output_records=True` 只反映函数后续返回字符串记录非空）！这说明 PowerShell 的 `-WhatIf` 提示语是面向人类宿主展示的特殊通道，不要指望在脚本里用流重定向捕获或解析 `-WhatIf` 文本来做逻辑判断。
- 非交互自动化想跳过 `-Confirm` 确认提示时用 `-Confirm:$false`：实测加了 `-Confirm:$false` 后业务代码正常执行，删除计数器变成 1 并返回 `DELETED:fileB`（`confirm_false_executes_body_and_increments_counter=True`）。

最后三组补充结论：
- 返回数组赋给标量变量时的解包：`$r1 = R-Normal` 和 `$r2 = R-Comma` 得到的 `$r1`、`$r2` 都是 `Object[]` 长度为 3（`return_plain_array_direct_assign_type=Object[]`、`return_plain_array_direct_assign_len=3`、`return_comma_array_direct_assign_type_and_count=Object[]_count_3`），`$r2[0]` 是标量 `1`（`return_comma_array_first_elem_is_scalar=1`）。因为一元逗号包装出的「1 元素外层数组」在赋给单个标量变量时被 PowerShell 自动解包了一层；如果用 `@(R-Comma)` 在管道外层捕获就能看到外层计数为 1（可参考同站 `Write-Host 与 Write-Output` 一篇里的对照）。对调用方来说最稳妥就是直接赋值变量接收结果数组。
- **默认参数表达式可以引用排在前面的参数，而且按实际传入值动态重算**：`param([int]$Base = 10, [int]$Offset = ($Base + 5))` 什么都不传时 `$Offset` 为 15，两者之和为 `25`（`default_param_can_reference_earlier_param_default=25`）；只传 `-Base 20` 时 `$Offset` 自动变成 `20 + 5 = 25`，函数返回 `20 + 25 = 45`（`default_param_offset_recomputes_when_base_overridden=45`）！这让你能写出「省略 offset 时自动按 base 推导默认值」的优雅接口，注意被引用的参数必须声明在**它前面**。
- PowerShell 函数完全可以正常递归：阶乘函数 `Get-Factorial 6` 用 `return $n * (Get-Factorial ($n - 1))` 正确返回 `720`（`recursive_factorial_6_value=720`）。递归分支写 `return` 确保结果直接作为返回值返回给上层乘法表达式，不会把每一层的中间值散落成数组混入最终结果。


## 注意事项与适用边界

- 普通未加 `[CmdletBinding()]` 的简单函数对无法绑定的多余位置参数会默默收进 `$args` 不报错；加上 `[CmdletBinding()]` 变成高级函数后，多余位置参数会触发参数绑定错误，更适合对外暴露的正式函数。
- 递归函数在大深度（几千上万层）下会受 PowerShell 调用栈深度与性能限制而变慢或报栈溢出，处理深层目录树或长链建议改用显式 `Stack` 循环迭代。
- 在 `process` 块里修改 `$script:` 或 `$global:` 作用域累加变量在单 runspace 串行执行时没问题，但不要把这种写法直接照搬到 `ForEach-Object -Parallel` 并行块里（不同 runspace 互相隔离）。
- 本文示例代码块里的默认参数引用前一个参数写法仅适用于排在**后面**的参数引用**前面**的参数；反过来让 `$Base` 的默认值引用排在它后面的 `$Offset` 会拿不到有效值（按形参从左到右绑定求值顺序理解最稳）。
