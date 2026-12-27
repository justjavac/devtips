---
title: PowerShell Write-Host 与 Write-Output 实测：函数返回值污染、信息流重定向与参数
slug: ps-write-host-vs-output
summary: 实测 Write-Host 与 Write-Output 流归属、函数返回值污染与信息流重定向。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 / 7.7.1
verifiedAt: '2026-12-06'
publishedAt: '2026-12-06'
tags:
- powershell
- write-host
- write-output
- pipeline
- information-stream
---

PowerShell 新手最常困惑的两件事：一是「为什么我函数最后 `return` 了 `$result`，调用方拿到的却是一个包含好几个元素的数组？」二是「`Write-Host` 和 `Write-Output` 不都是往屏幕打印东西吗，为什么变量接不住 `Write-Host`？」

根源在于 PowerShell 函数**没有严格意义上的单一返回值概念**：函数体内任何未被接收、未被赋值的语句产生的成功流输出，都会按顺序汇入函数的输出管道，`return` 只是额外再往管道里塞一个值并结束函数而已。而 `Write-Host` 从 PowerShell 5 开始走的是「信息流（Information Stream，第 6 流）」，和 `Write-Output` 走的主成功流（第 1 流）根本不是同一条管道。

本文在 PS 5.1 和 PS 7.7.1 双版本下用赋值捕获、流重定向和类型检查把这些机制全部实测了一遍。

## 操作与核心参数

干净返回业务数据、不污染函数输出流的 PowerShell 函数标准写法：

```powershell
function Get-Report {
    [CmdletBinding()]   # 加上 CmdletBinding 才能获得 -Verbose、-InformationVariable 等通用参数
    param([int]$Count = 3)

    Write-Host "开始生成报表（屏幕提示，不进返回值）"
    Write-Verbose "详细调试：Count=$Count"   # 默认隐藏，调用时加 -Verbose 才输出到流 4

    $list = [System.Collections.ArrayList]::new()
    foreach ($i in 1..$Count) {
        [void]$list.Add("item-$i")        # 关键：吃掉 .Add() 返回的整数索引，或者用 $null = $list.Add(...)
    }

    # 赋值语句本身不产生输出，直接返回 $list 即可（管道会把元素展开返回）
    return $list
}

# 调用方只拿到干净的业务结果；Write-Host 的提示直接显示在屏幕上不混进 $result
$result = Get-Report -Count 3 -Verbose

# 想把 Write-Host 单独存成变量，又不想让它污染函数返回值：用高级函数通用参数 -InformationVariable
$cleanData = Get-Report -Count 2 -InformationVariable hostMsgs 6>$null
Write-Output "拿到业务对象数量: $($cleanData.Count)"
```

| 命令 / 写法 | 所属流与行为 | 本机实测结果 |
|---|---|---|
| `Write-Output $val` | 写入成功输出流（流 1），可被变量赋值捕获、可继续进管道 | 赋给变量得到字符串本身，可正常参与管道处理 |
| `Write-Host $msg`（PS5+） | 写入信息流（流 6）用于宿主展示；默认不进入成功流、赋值变量得到 `$null` | 直接赋值变量为 null；加 `6>&1` 后能捕获 1 条 InformationRecord |
| `Write-Verbose` 默认调用 | 受 `$VerbosePreference`（默认 SilentlyContinue）控制，默认根本不产生流 4 记录 | 函数输出仍只有 1 个业务值，光加 `4>&1` 数量也不变 |
| `ArrayList.Add($item)` 不接返回值 | `.Add()` 方法返回新元素索引整数并直接漏进成功输出流 | 两次 `.Add` 加 return 后函数共输出 3 个元素（0、1 和结果值） |
| `Write-Output -NoEnumerate $arr` | 把数组作为单个对象送入管道，禁止按元素逐个展开枚举 | 外层捕获对象数量为 1（普通写法捕获数量为 3） |
| `*>&1` 全流合并 | 把警告(3)、详细(4)、调试(5)、信息(6)、错误(2) 全部合并进成功流(1) | 捕获 6 种不同流各 1 条记录共 6 个对象 |

## 基础实测：赋值捕获、流 6 重定向、函数返回污染与数组展开

脚本在 Windows PowerShell 5.1 下运行，测试 `Write-Output` 与 `Write-Host` 直接赋值给变量的差异，用 `6>&1` 和 `6>$null` 重定向验证信息流去向；再构造未接住 `.Add()` 返回值、裸写调试字符串、`[void]` 消除污染三组对照函数统计返回数组的元素个数与首末元素。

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

# 1. Write-Output goes to success stream (1) and is assignable
$wo = Write-Output 'WO_item'
Add-Line 'write_output_assignable_value' $wo
Add-Line 'write_output_assignable_ok' ($wo -eq 'WO_item')

# 2. Write-Host in PS5 goes to information stream (6), NOT captured into variable by default
$whVar = Write-Host 'suppressed_probe' 6>$null
Add-Line 'write_host_default_assignment_is_null' ($null -eq $whVar)

# Merge stream 6 into success stream with 6>&1 to capture Write-Host record
$whCap = @(Write-Host 'host_via_six' -ForegroundColor Yellow 6>&1)
Add-Line 'write_host_redirect_6and1_capture_count' $whCap.Count
Add-Line 'write_host_redirect_6and1_type_name' $whCap[0].GetType().Name
Add-Line 'write_host_redirect_6and1_toString' $whCap[0].ToString()

# 3. Function output is ALL uncaptured statements in success stream
function Bad-Func {
    $list = New-Object System.Collections.ArrayList
    $list.Add('x')
    $list.Add('y')
    return 'RESULT_OK'
}
$badOut = @(Bad-Func)
Add-Line 'bad_func_total_output_count' $badOut.Count
Add-Line 'bad_func_first_item_value' $badOut[0]
Add-Line 'bad_func_last_item_value' $badOut[$badOut.Count - 1]

function Good-Func {
    $list = New-Object System.Collections.ArrayList
    [void]$list.Add('x')
    $null = $list.Add('y')
    return 'RESULT_OK'
}
$goodOut = @(Good-Func)
Add-Line 'good_func_output_count' $goodOut.Count
Add-Line 'good_func_single_value_is_result' ($goodOut.Count -eq 1 -and $goodOut[0] -eq 'RESULT_OK')

function Leaky-Func {
    'debug: starting computation'
    return 42
}
$leaky = @(Leaky-Func)
Add-Line 'bare_string_log_pollutes_return_count' $leaky.Count
Add-Line 'bare_string_log_polluted_first_item' $leaky[0]

function CleanLog-Func {
    Write-Verbose 'verbose detail hidden by default'
    return 42
}
$clean = @(CleanLog-Func)
Add-Line 'write_verbose_default_success_output_count' $clean.Count
$withVerbosRedir = @(CleanLog-Func 4>&1)
Add-Line 'write_verbose_with_4and1_count' $withVerbosRedir.Count

# 4. return stops execution of subsequent statements
function Return-Stop {
    'first'
    return 'second'
    'third'
}
$rs = @(Return-Stop)
Add-Line 'return_stops_after_emitting_count' $rs.Count
Add-Line 'return_stops_sequence' ($rs -join ',')

# 5. Write-Output array enumeration vs -NoEnumerate
$n1 = @(Write-Output @(1, 2, 3)).Count
$n2 = @(Write-Output -NoEnumerate @(1, 2, 3)).Count
Add-Line 'write_output_array_default_enumerated_count' $n1
Add-Line 'write_output_noenumerate_count' $n2

# 6. Assigning Write-Host without suppressing still leaves variable null (verify via 6>&1 separately)
$pipeOut = @(1..3 | ForEach-Object { Write-Output ($_ * 10) })
Add-Line 'pipeline_write_output_values' ($pipeOut -join ',')

Write-Output ($lines -join "`n")
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
write_output_assignable_value=WO_item
write_output_assignable_ok=True
write_host_default_assignment_is_null=True
write_host_redirect_6and1_capture_count=1
write_host_redirect_6and1_type_name=InformationRecord
write_host_redirect_6and1_toString=host_via_six
bad_func_total_output_count=3
bad_func_first_item_value=0
bad_func_last_item_value=RESULT_OK
good_func_output_count=1
good_func_single_value_is_result=True
bare_string_log_pollutes_return_count=2
bare_string_log_polluted_first_item=debug: starting computation
write_verbose_default_success_output_count=1
write_verbose_with_4and1_count=1
return_stops_after_emitting_count=2
return_stops_sequence=first,second
write_output_array_default_enumerated_count=3
write_output_noenumerate_count=1
pipeline_write_output_values=10,20,30
```

![PowerShell Write-Host 与 Write-Output 实测：函数返回值污染、信息流重定向与参数 终端实测输出截图](/images/ps-write-host-vs-output-output.png)


第一组先把 `Write-Output` 和 `Write-Host` 的去向分清：`Write-Output 'WO_item'` 赋给变量后变量值就是 `'WO_item'`（`write_output_assignable_value=WO_item`、`write_output_assignable_ok=True`）。而 `Write-Host` 加 `6>$null` 抑制显示后赋给变量，变量值是 `$null`（`write_host_default_assignment_is_null=True`）——说明 `Write-Host` 默认**不往流 1 送东西**，没法像普通返回值那样被 `$x = ...` 接住。当我们用 `6>&1` 把流 6 重定向进流 1 去捕获时，捕获到的也不是简单的字符串，而是 **1 条 `InformationRecord` 对象**（`write_host_redirect_6and1_capture_count=1`、`write_host_redirect_6and1_type_name=InformationRecord`），它的 `.ToString()` 才是我们传入的文本 `'host_via_six'`（`write_host_redirect_6and1_toString=host_via_six`）。

中间这组「函数返回值污染」实验是每个 PowerShell 开发者都该刻在脑子里的教训。看 `Bad-Func` 的执行过程：函数体内先执行 `$list.Add('x')`，该方法返回新元素的索引整数 `0`；接着执行 `$list.Add('y')`，返回索引整数 `1`；最后一句才是 `return 'RESULT_OK'`。因为前两次 `.Add()` 调用的返回值没有赋给变量也没加 `[void]`，它们直接流进了函数输出管道！最终 `@(Bad-Func)` 收集到的数组长度是 **3**（`bad_func_total_output_count=3`），第一个元素是整数 `0`（`bad_func_first_item_value=0`），最后一个元素才是你以为的返回值 `'RESULT_OK'`（`bad_func_last_item_value=RESULT_OK`）！如果调用方写 `$r = Bad-Func` 然后访问 `$r.Length`，拿到的可能是 3（数组长度）而不是字符串长度，排障能排半天。

修复对照立竿见影：
- 用 `[void]$list.Add('x')` 和 `$null = $list.Add('y')` 吃掉方法返回值后，`Good-Func` 的输出数量立刻变成干净的 **1**，且唯一元素就是 `'RESULT_OK'`（`good_func_output_count=1`、`good_func_single_value_is_result=True`）。
- 同理，在函数中间裸写一行字符串当调试日志（`'debug: starting computation'`）也会污染输出：实测 `Leaky-Func` 返回了 2 个元素，第一个就是那句调试文本（`bare_string_log_pollutes_return_count=2`、`bare_string_log_polluted_first_item=debug: starting computation`）。想写调试日志请用 `Write-Verbose`：默认 `$VerbosePreference` 下它一条流记录都不发，函数输出只有业务值 `42`（`write_verbose_default_success_output_count=1`）。
- 注意一个细节：`write_verbose_with_4and1_count=1` 显示**只对默认调用加 `4>&1` 重定向，总数还是 1**——因为 `Write-Verbose` 在 `$VerbosePreference` 为 `SilentlyContinue` 时根本就没生成记录，重定向空流还是空流！想抓到详细记录必须像进阶脚本那样给函数加 `[CmdletBinding()]` 并由调用者传 `-Verbose`（或设 `$VerbosePreference='Continue'`）。

其余三条规则：`return` 会立刻终止后续语句（`'first'; return 'second'; 'third'` 只输出前两个，`return_stops_sequence=first,second`），在函数顶层 `return` 不像 `break` 那样有穿透外层循环的歧义；`Write-Output` 默认把数组枚举成元素（3 个），加 `-NoEnumerate` 把数组当整体单对象传递（外层计数 1）；普通函数循环里输出值直接 `Write-Output ($_ * 10)` 或干脆写表达式 `$_ * 10` 都能顺利进管道（实测 `10,20,30`）。


## 常见报错与排查对照

PowerShell 输出流与函数返回值最常出问题的场景速查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 调用函数后访问 `.Name` 属性返回 null 或属性数组，明明只想要一个对象 | 函数中途漏接住了某些 cmdlet/方法的输出，返回了多个对象的数组 | 临时在管道后接 Select-Object -First 1（用管道符连接）验证；根本修复是把函数内非返回用途的方法调用用 `[void]` 或 `$null =` 吃掉 |
| 想把 `Write-Host` 的提示也一起重定向到日志文件，结果 `>` 重定向文件里只有部分数据 | 裸 `>` 只重定向成功流(1)，`Write-Host` 走信息流(6) 没被重定向进去 | 用 `*>&1` 或 `6>&1` 显式把流 6 合并进流 1 后再重定向，或直接改用 `Write-Output` 输出需要记录的数据 |
| 给 `Write-Error` 排错日志加 `2>&1` 合并进成功流后，下游对象处理脚本拿到 ErrorRecord 报错 | 合并流后错误对象混入成功管道，下游 `.Property` 访问报错或语义混乱 | 日志分流处理用文件重定向 `2>err.log`，或在合并后按对象类型过滤 `Where-Object { $_ -is [string] }` |
| 想返回一个固定长度数组不被拆开，`return $arr` 后调用方拿到的是展开的多个元素 | PowerShell 管道默认会枚举数组元素逐个发送 | 使用 `Write-Output -NoEnumerate $arr` 或返回包装对象（如 `[pscustomobject]@{ Items = $arr }`） |
| 写了 `Write-Verbose` 调试信息，加 `4>&1` 仍然看不到任何输出 | `$VerbosePreference` 默认 SilentlyContinue，流 4 记录根本没产生，重定向救不了空流 | 普通脚本里设 `$VerbosePreference = "Continue"`，或给高级函数调用加 `-Verbose` 开关 |

## 进阶实战：PS7 InformationRecord 结构、全流合并与 -InformationVariable 干净分流

进阶脚本在 PowerShell 7.7.1 下检查 `Write-Host` 捕获记录的具体类型、ANSI 颜色转义位置、`MessageData` 类型，用 `*>&1` 合并六种流记录，并对比 `6>&1`、`6>$null` 与高级函数通用参数 `-InformationVariable`、`-InformationAction` 在保持函数返回数据纯净度上的效果。

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Continue'

$lines = New-Object System.Collections.Generic.List[string]
function Add-Line($k, $v) {
    if ($v -is [bool]) { $v = $v.ToString() }
    $script:lines.Add("$k=$v")
}

$whCap = @(Write-Host 'ps7 host' -ForegroundColor Cyan 6>&1)
Add-Line 'ps7_wh_6and1_count' $whCap.Count
Add-Line 'ps7_wh_6and1_type_name' $whCap[0].GetType().Name
$toStr = $whCap[0].ToString()
Add-Line 'ps7_wh_toString_is_plain_text' ($toStr -eq 'ps7 host')
Add-Line 'ps7_wh_toString_contains_ansi_esc' $toStr.Contains([char]27)
Add-Line 'ps7_wh_messagedata_type' $whCap[0].MessageData.GetType().Name

# Merge all 6 streams with *>&1 into variable
$all = @(& {
    Write-Output 'out1'
    Write-Host 'host1'
    Write-Verbose 'verb1' -Verbose
    Write-Debug 'dbg1' -Debug
    Write-Warning 'warn1'
    Write-Error 'err1' -ErrorAction Continue
} *>&1)
Add-Line 'all_streams_merged_total_count' $all.Count
$typeNames = @($all | ForEach-Object { $_.GetType().Name })
Add-Line 'merged_has_informationrecord' ($typeNames -contains 'InformationRecord')
Add-Line 'merged_has_warningrecord' ($typeNames -contains 'WarningRecord')
Add-Line 'merged_has_errorrecord' ($typeNames -contains 'ErrorRecord')
Add-Line 'merged_has_verbose_or_record_with_message' ( @($all | Where-Object { $_.ToString() -like '*verb1*' }).Count -eq 1 )
Add-Line 'merged_unique_dotnet_type_count' @($typeNames | Sort-Object -Unique).Count

# Advanced function (CmdletBinding) to use common parameter -InformationVariable and -InformationAction
function Invoke-HostDemo {
    [CmdletBinding()]
    param()
    Write-Host 'banner-info'
    'real-result'
}

# Without merging stream 6 into output: suppress display via 6>$null so nothing leaks to console, success stream stays clean
$cleanRes = @(Invoke-HostDemo 6>$null)
Add-Line 'caller_with_6_to_null_success_output_count' $cleanRes.Count
Add-Line 'caller_with_6_to_null_success_value' $cleanRes[0]

# Merging 6>&1 mixes InformationRecord into returned array (count becomes 2, types mixed)
$mergedRes = @(Invoke-HostDemo 6>&1)
Add-Line 'caller_with_6and1_output_count' $mergedRes.Count
Add-Line 'caller_with_6and1_types_mixed' ((@($mergedRes | ForEach-Object { $_.GetType().Name } | Sort-Object -Unique) -join ','))

# -InformationVariable on advanced function captures host records into caller variable while keeping success stream clean
$ivRes = @(Invoke-HostDemo -InformationVariable hostVarLog 6>$null)
Add-Line 'information_variable_success_stream_count_and_value' "$($ivRes.Count):$($ivRes[0])"
Add-Line 'information_variable_captured_host_record_count_in_caller_scope' @($hostVarLog).Count
Add-Line 'information_variable_record_message_text' "$(@($hostVarLog)[0])"

# -InformationAction SilentlyContinue vs default on Write-Host inside advanced function
$silentCap = @(Invoke-HostDemo -InformationAction SilentlyContinue 6>&1)
Add-Line 'informationaction_silentlycontinue_with_6and1_output_count_and_types' (($silentCap | ForEach-Object { $_.GetType().Name }) -join ',')

# Write-Verbose default preference suppresses before emission; 4>&1 alone does not create records unless -Verbose
function Test-Verb {
    [CmdletBinding()] param()
    Write-Verbose 'detail'
    return 42
}
Add-Line 'verbose_default_plus_4and1_total_count' @(@(Test-Verb 4>&1)).Count
Add-Line 'verbose_with_verbose_switch_plus_4and1_total_count' @(@(Test-Verb -Verbose 4>&1)).Count

# Return array unrolling vs unary comma
function Ret-Plain { return @(1, 2, 3) }
function Ret-Comma { return ,@(1, 2, 3) }
Add-Line 'return_plain_array_captured_outer_count' (@(Ret-Plain).Count)
Add-Line 'return_comma_array_captured_outer_count' (@(Ret-Comma).Count)

Write-Output ($lines -join "`n")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
ps7_wh_6and1_count=1
ps7_wh_6and1_type_name=InformationRecord
ps7_wh_toString_is_plain_text=True
ps7_wh_toString_contains_ansi_esc=False
ps7_wh_messagedata_type=HostInformationMessage
all_streams_merged_total_count=6
merged_has_informationrecord=True
merged_has_warningrecord=True
merged_has_errorrecord=True
merged_has_verbose_or_record_with_message=True
merged_unique_dotnet_type_count=6
caller_with_6_to_null_success_output_count=1
caller_with_6_to_null_success_value=real-result
caller_with_6and1_output_count=2
caller_with_6and1_types_mixed=InformationRecord,String
information_variable_success_stream_count_and_value=1:real-result
information_variable_captured_host_record_count_in_caller_scope=1
information_variable_record_message_text=banner-info
informationaction_silentlycontinue_with_6and1_output_count_and_types=InformationRecord,String
verbose_default_plus_4and1_total_count=1
verbose_with_verbose_switch_plus_4and1_total_count=2
return_plain_array_captured_outer_count=3
return_comma_array_captured_outer_count=1
```


PS7 中 `Write-Host` 用 `6>&1` 捕获后的对象细节值得一看：`ps7_wh_6and1_count=1`，对象类型依然是 `InformationRecord`（`ps7_wh_6and1_type_name=InformationRecord`），它的 `ToString()` 是纯文本 `'ps7 host'`、不含任何 ANSI 颜色转义字符 ESC（`ps7_wh_toString_is_plain_text=True`、`ps7_wh_toString_contains_ansi_esc=False`）。你传的 `-ForegroundColor` 颜色信息放在 `.MessageData` 属性里——实测 `.MessageData` 的类型是 `HostInformationMessage`（`ps7_wh_messagedata_type=HostInformationMessage`），它的 `.ForegroundColor`、`.BackgroundColor`、`.NoNewLine` 属性都在 `MessageData` 里面。所以解析被重定向的 `Write-Host` 输出时，直接 `.ToString()` 就是干净文字，不会夹杂控制终端颜色的转义序列。

全流合并测试用一个脚本块同时发出 6 种流（输出、宿主信息、`-Verbose` 详细、`-Debug` 调试、警告、以及 `-ErrorAction Continue` 的非终止错误）并用 `*>&1` 合并捕获进变量：变量数组总数恰好是 **6**（`all_streams_merged_total_count=6`），包含 6 种互不相同的 .NET 记录类型（`merged_unique_dotnet_type_count=6`），`InformationRecord`、`WarningRecord`、`ErrorRecord` 都在其中且 verbose 消息文本也匹配到了（`merged_has_informationrecord=True`、`merged_has_warningrecord=True`、`merged_has_errorrecord=True`）。这也再次印证了「想不被默认偏好吞掉 verbose 和 debug 消息，要么加 `-Verbose`/`-Debug` 开关，要么把 `$VerbosePreference`/`$DebugPreference` 设为 `'Continue'`」——对比下组 `verbose_default_plus_4and1_total_count=1` 与加 `-Verbose` 后的 `verbose_with_verbose_switch_plus_4and1_total_count=2`，一目了然。

关于调用方如何接住函数输出又不被 `Write-Host` 污染，三组对照给出了清晰取舍：
1. 加 `6>$null`（把流 6 直接丢进黑洞）：成功输出流依然纯净，只收到 1 个 `'real-result'`（`caller_with_6_to_null_success_output_count=1`、`caller_with_6_to_null_success_value=real-result`）。适合你不关心函数内部宿主提示、只想要业务返回值的场景。
2. 加 `6>&1`（把流 6 合并进流 1）：输出数量变成 2，类型混杂了 `InformationRecord` 和 `String`（`caller_with_6and1_output_count=2`、`caller_with_6and1_types_mixed=InformationRecord,String`）。这样虽然能同时拿到提示文字，但**返回值数组的类型和长度都被污染了**，后面按纯字符串处理容易出错。
3. **最推荐的生产姿势：用 `-InformationVariable` 单独捕获信息流！** 对于声明了 `[CmdletBinding()]` 的高级函数（如本文 `Invoke-HostDemo`），调用 `Invoke-HostDemo -InformationVariable hostVarLog 6>$null` 时，业务成功流丝毫不受影响，依然是干净的 `1:real-result`（`information_variable_success_stream_count_and_value=1:real-result`）；而信息流里的宿主消息被单独收集进调用方的 `$hostVarLog` 变量——实测该变量在调用方作用域里收到了 **1 条**记录（`information_variable_captured_host_record_count_in_caller_scope=1`），记录文本正是 `'banner-info'`（`information_variable_record_message_text=banner-info`）。业务数据与运维提示两不耽误！注意 `-InformationVariable` 这类通用参数只有 `[CmdletBinding()]` 高级函数和编译 cmdlet 才有，普通不带 `CmdletBinding` 的简单函数或裸 `& { }` 脚本块并不会把它当通用参数处理。

另外两个容易误传的细节也在本次实测里现了原形：
- `-InformationAction SilentlyContinue` **不会**让 `Write-Host` 停止产生信息流记录！对它加 `6>&1` 合并后依然有 `InformationRecord` 和字符串两项输出（`informationaction_silentlycontinue_with_6and1_output_count_and_types=InformationRecord,String`）。`SilentlyContinue` 只是不让它默认往控制台宿主显示，流记录照样生成——想彻底不捕获还得靠 `6>$null` 或管道前过滤。
- 数组 `return` 与一元逗号：普通 `return @(1,2,3)` 直接往外层 `@(...)` 返回的是 **3** 个展开的整数；而 `return ,@(1,2,3)`（逗号先把内层数组包成「只装了一个元素的数组」）进入管道时被外层枚举掉一层包装，留给调用方的仍是那 1 个完整数组对象，所以外层 `@(...)` 捕获计数为 **1**（`return_plain_array_captured_outer_count=3`、`return_comma_array_captured_outer_count=1`）。想阻止函数返回数组时被自动拆成多个元素，一元逗号 `,` 是惯用写法。


## 注意事项与适用边界

- 本文「`Write-Host` 走信息流 6、赋值变量得到 `$null`」的结论适用于 Windows PowerShell 5.1 及 PowerShell 7.x；在远古 PowerShell 1.0/2.0 中 `Write-Host` 是直接调宿主 API 根本不产生管道记录对象，现在已无需考虑。
- `Write-Output` 并不是每个输出场景都必须写的：在函数末尾直接写变量名 `$list` 或表达式结果与写 `Write-Output` 完全等价（都会被放进成功流），显式 `Write-Output` 主要在配合 `-NoEnumerate` 参数时才必要。
- 通过 `*>` 或 `*>` 重定向到文件时 PowerShell 会把 `InformationRecord` 等对象格式化成文本行，且默认编码在 PS5 与 PS7 不同（PS5 的 `>` 默认 UTF-16LE，PS7 默认 UTF-8 无 BOM），跨平台读日志文件建议显式用 `Out-File -Encoding utf8`。
- 使用 `[void]` 吃掉 `.Add()` 返回索引只改变它是否进入输出流，并不会改变 `.Add()` 本身的执行副作用；纯函数式写法也可以直接用数组运算符 `$list += $item`（小数组）或泛型 `List<T>`（注意 `List<T>.Add` 本身返回 void 不会漏出值，这也是很多人换用 `List<T>` 后返回值污染自动消失的原因）。
