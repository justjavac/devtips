---
title: New-TimeSpan 整数舍入与 TotalHours 时长计算避坑
slug: ps-new-timespan-start-end-duration-totalhours
summary: New-TimeSpan 分量参数是整数并按五成双舍入，算总小时用 TotalHours 而非 Hours。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-09-01'
publishedAt: '2026-09-01'
tags:
- powershell
- timespan
- datetime
- windows
---

在 PowerShell 5.1 脚本里用 `New-TimeSpan` 构造时间间隔或计算两个日期之间的时长时，最容易踩中的两个坑是：它的 `-Days`、`-Hours`、`-Minutes`、`-Seconds` 全是整数参数，传入 `1.5` 秒会被 PowerShell 按「四舍六入五成双」先舍成整数秒；另外返回的 `TimeSpan` 对象上 `.Hours` 只是 0 到 23 的小时分量，真正的累计小时数必须读 `.TotalHours`。

先把工具边界划清：PowerShell 里处理时间跨度有两条常见路线，`[timespan]::Parse` 这类静态方法负责把字符串解析成时间间隔，而 `New-TimeSpan` cmdlet 是用分量（天、时、分、秒）或起止时间点（`-Start`、`-End`）来构造时间间隔。用 `Get-Command New-TimeSpan` 查看元数据可以看到它只有两个参数集（拼接名称为 `Date,Time`）：`Time` 参数集收 `Days`、`Hours`、`Minutes`、`Seconds`，底层参数类型全部是 `System.Int32`；`Date` 参数集只收 `Start` 和 `End`（外加公共参数），类型是 `System.DateTime`。参数表里根本没有 `-Milliseconds` 参数，而且 `Start`/`End` 与 `Days`/`Hours` 分属两个互斥参数集，混在一个调用里会在参数绑定阶段直接报错。

`System.TimeSpan` 返回对象的属性分两套语义：`.Days`、`.Hours`、`.Minutes`、`.Seconds`、`.Milliseconds` 是拆开后的分量（例如 25 小时会被规范化拆成 `1` 天加 `1` 小时，小时分量只剩 `1`），`.TotalDays`、`.TotalHours`、`.TotalMinutes`、`.TotalSeconds`、`.TotalMilliseconds` 才是折算成单一单位的完整总量（25 小时的 `.TotalHours` 是 `25`）。底层精度的基本单位是 `Ticks`（1 秒等于 `10,000,000` 个 tick，1 tick 为 100 纳秒，整数 `Ticks` 做差值比对不会丢精度）。至于「分量和总量都差一点点」的浮点比较，`.TotalHours` 是双精度浮点数，用 `-eq` 去等一个非二进制精确小数（如 `-74.0875`）可能因为 1 个 ULP 舍入误差得到 `False`，精确断言应优先用整数 `Ticks` 或给浮点比较留容差。

本篇另一个压箱底的实测发现是 PowerShell 5.1（跑在 .NET Framework 上）里亚秒级精度的「三层舍入阶梯」：`New-TimeSpan` 分量参数先四舍六入五成双成整数单位；你以为退一步用 `[timespan]::FromSeconds(1.5)` 就能保留小数秒确实可以（1.5 秒正好是整数毫秒），但传亚毫秒小数（例如 `0.0015` 秒即 1.5 毫秒）时，`FromSeconds` 和 `FromMilliseconds` 会按四舍五入（远离零方向）舍成整数毫秒，反而把 1.5 毫秒变成 2 毫秒；只有 `[timespan]::FromTicks` 才能无舍入地精确到 100 纳秒。本篇所有数字与 FQID 均在 Windows PowerShell 5.1.26100.10248 实机运行确认。

## 操作与核心参数

下面核心代码完全在内存中运行，不写临时文件：演示 25 小时的分量与总量分解及 `c` 格式字符串、`1.5`/`2.5`/`3.5` 秒被舍成 `2,2,4` 的银行家舍入现象与 `FromSeconds` 对照、固定起止日期差与日期减法等价、负时间间隔字符串、只传 `-End` 未来时刻的倒计时区间，以及两类参数绑定错误的 FQID 首段与亚毫秒舍入。

```powershell
$ErrorActionPreference = 'Stop'
$t25 = New-TimeSpan -Hours 25
Write-Output ("hours25 days=$($t25.Days) hours=$($t25.Hours) total_hours=$($t25.TotalHours)")
$fmt = $t25.ToString()
Write-Output ("to_string=" + $fmt + " eq_c=" + ($fmt -eq $t25.ToString('c')))

$r1 = (New-TimeSpan -Seconds 1.5).TotalSeconds
$r2 = (New-TimeSpan -Seconds 2.5).TotalSeconds
$r3 = (New-TimeSpan -Seconds 3.5).TotalSeconds
Write-Output ("seconds_rounded=$r1,$r2,$r3 from_seconds_1_5=" + [timespan]::FromSeconds(1.5).TotalSeconds)

$d1 = [datetime]'2024-03-01T08:15:30'
$d2 = [datetime]'2024-03-04T10:20:45'
$td = New-TimeSpan -Start $d1 -End $d2
Write-Output ("date_diff days=$($td.Days) hours=$($td.Hours) total_seconds=$($td.TotalSeconds) eq_sub=" + ($td -eq ($d2 - $d1)))
Write-Output ("negative_str=" + (New-TimeSpan -Start $d2 -End $d1).ToString())

$cd = New-TimeSpan -End ((Get-Date).AddHours(2))
$cdOk = ($cd.TotalHours -gt 1.5 -and $cd.TotalHours -lt 3.0)
Write-Output ("only_end_future_positive_range=" + $cdOk)

try {
    New-TimeSpan -Milliseconds 5 -ErrorAction Stop | Out-Null
} catch {
    Write-Output ("ms_param_fqid=" + (($_.FullyQualifiedErrorId -split ',')[0]))
}
try {
    New-TimeSpan -Days 1 -Start $d1 -ErrorAction Stop | Out-Null
} catch {
    Write-Output ("mix_param_fqid=" + (($_.FullyQualifiedErrorId -split ',')[0]))
}
Write-Output ("sub_ms_ticks from_sec_0_0015=" + [timespan]::FromSeconds(0.0015).Ticks + " from_ticks=" + [timespan]::FromTicks(15000).Ticks)
```

| 实测行为与常见误区 | 类型与所属参数集 | 实测行为与常见误区 |
|---|---|---|
| `-Days`、`-Hours`、`-Minutes`、`-Seconds` | `Time` 参数集，参数类型全部 `System.Int32` | 接收小数会先四舍六入五成双舍入成整数单位（`1.5` 与 `2.5` 都变 `2`）；无 `-Milliseconds` 参数 |
| `-Start` 与 `-End` 日期端点参数 | `Date` 参数集，参数类型为 `System.DateTime` | 计算方向是 `End - Start`；不能与 `-Days` 等分量混用，混用报 `AmbiguousParameterSet` |
| 缺省 `-Start` 或 `-End` 一侧 | `Date` 参数集省略其中一端时默认取当前时刻 `Now` | 只传 `-End` 未来日期算倒计时为正；只传 `-End` 过去日期算剩余为负（过去减现在） |
| `.Days` 与 `.Hours` 等分量属性 | `TimeSpan` 规范分解后的分量，范围受上一级单位约束 | 25 小时的 `.Days` 为 `1`、`.Hours` 为 `1`；负 `-25` 小时 `.Days` 与 `.Hours` 同为负值 |
| `.TotalHours` 等 `Total*` 属性 | 折算成对应单位的完整总量（双精度浮点值） | `TotalHours` 直接给总小时数，但比较非二进制精确小数时建议用容差而非 `-eq` |
| `.Ticks` 与 `.TotalSeconds` | 整数 tick 计数（每秒 10,000,000 tick）与总秒数 | 整数 `Ticks` 比对零浮点误差；1 天对应 `864000000000` ticks，适合跨语言持久化 |
| `ToString()` 与 `ToString("c")` | 默认短格式常量 `c`（形如 `[d.]hh:mm:ss`，天部分大于 0 才出现） | 1 天 1 小时输出 `1.01:00:00`，纯 1 小时输出 `01:00:00`；负值负号在最前 |

## 批处理任务耗时累加与到期倒计时的写法

假设你维护一套 Windows 定时批处理脚本：需要统计一组历史任务的计划窗口总时长（任务清单里记录的是开始时间戳和结束时间戳），判断今天某个固定维护窗口已经持续了多久，同时计算距离今晚计划停机时刻还有多少小时的倒计时。脚本里还会把各个任务块的时长累加起来做阈值告警（例如总预算是否超过 26 小时）。用错属性或参数类型，脚本看起来能跑，算出来的告警数却会悄悄错一倍甚至变号。

落地时按任务数据来源分几种写法。对于历史固定起止时间差：把 ISO 字符串转成 `[datetime]`（如 `$d1 = [datetime]"2024-03-01T08:15:30"`、`$d2 = [datetime]"2024-03-04T10:20:45"`），调用 `$span = New-TimeSpan -Start $d1 -End $d2`；它的计算方向固定是 `End - Start`，因此 `$span` 与直接写 `$d2 - $d1` 完全相等（`-eq` 为真），返回类型就是 `System.TimeSpan`。判断任务持续多久就把阈值与 `$span.TotalHours` 比，千万别读 `$span.Hours`（那是剥掉整天后的余数小时）；若起止写反了，`$span` 会是合法的负 `TimeSpan`（`.Ticks` 为负、`ToString()` 带前置负号），可用 `$span.Ticks -gt 0` 直接做正负分支校验。对于倒计时与已运行时长：只传 `New-TimeSpan -End $deadline`（`$deadline` 为今晚停机时间）等价于用当前 `Now` 做起点算 `$deadline - Now`，截止时间在未来时结果为正，过了截止时间自动变负；反过来只传 `-Start $taskStart` 等价于算 `Now - $taskStart`，得到任务已运行时长。注意缺省边界取的是执行那一刻的真实时钟，测试断言只能验证正负号与宽区间（如提前 2 小时构造的 `-Start` 落在 1.5 到 3 小时之间），绝不能把实时 `Ticks` 或精确秒数写死。

第三种是分量累加器与亚秒间隔：空累加器初始化可以直接写 `$acc = New-TimeSpan`（无参调用不报错，返回 `Ticks` 为 `0` 的零时间间隔），之后对每段时长用 `$acc = $acc + $part` 累加。只要任务块都是整天、整小时、整秒，`-Days`、`-Hours`、`-Seconds` 的组合既直观又自动进位规范化（比如 `-Days 1 -Hours 25` 会得到 2 天 1 小时）。但如果业务里出现「1.5 秒超时」「150 毫秒间隔」这类亚秒需求，绝不要写 `New-TimeSpan -Seconds 1.5`（它只会给你 2 秒）：毫秒以内的整数毫秒用 `[timespan]::FromMilliseconds(1500)`，精确到 100 纳秒的 tick 值用 `[timespan]::FromTicks`，并在捕获异常时用 FQID 英文首段而不是中文错误消息文本做分支判断。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'

function Test-ParamSetsAndTypes {
    $c = @()
    $cmd = Get-Command New-TimeSpan
    $names = ($cmd.ParameterSets | ForEach-Object { $_.Name }) -join ','
    $psTime = $cmd.ParameterSets | Where-Object { $_.Name -eq 'Time' }
    $psDate = $cmd.ParameterSets | Where-Object { $_.Name -eq 'Date' }
    $c += ($names -eq 'Date,Time')
    $c += ($psTime.Parameters.Name -contains 'Days')
    $c += ($psTime.Parameters.Name -contains 'Hours')
    $c += (-not ($psTime.Parameters.Name -contains 'Milliseconds'))
    $c += ($psDate.Parameters.Name -contains 'Start')
    $c += ($psDate.Parameters.Name -contains 'End')
    $c += (-not ($psDate.Parameters.Name -contains 'Days'))
    $c += ($cmd.Parameters['Days'].ParameterType.FullName -eq 'System.Int32')
    $c += ($cmd.Parameters['Hours'].ParameterType.FullName -eq 'System.Int32')
    $c += ($cmd.Parameters['Minutes'].ParameterType.FullName -eq 'System.Int32')
    $c += ($cmd.Parameters['Seconds'].ParameterType.FullName -eq 'System.Int32')
    $c += ($cmd.Parameters['Start'].ParameterType.FullName -eq 'System.DateTime')
    $c += ($cmd.Parameters['End'].ParameterType.FullName -eq 'System.DateTime')
    $c += (-not $cmd.Parameters.ContainsKey('Milliseconds'))
    return ($c -notcontains $false)
}

function Test-Hours25Decomp {
    $c = @()
    $t = New-TimeSpan -Hours 25
    $c += ($t.GetType().FullName -eq 'System.TimeSpan')
    $c += ($t.Days -eq 1)
    $c += ($t.Hours -eq 1)
    $c += ($t.TotalHours -eq 25)
    $c += ($t.Ticks -eq [int64]900000000000)
    $c += ($t.ToString() -eq '1.01:00:00')
    $c += ($t.ToString('c') -eq '1.01:00:00')
    $c += ($t.ToString() -eq $t.ToString('c'))
    return ($c -notcontains $false)
}

function Test-ComponentsSum {
    $c = @()
    $t = New-TimeSpan -Days 1 -Hours 2 -Minutes 3 -Seconds 4
    $expectedTicks = [int64]93784 * [timespan]::TicksPerSecond
    $c += ($t.Days -eq 1)
    $c += ($t.Hours -eq 2)
    $c += ($t.Minutes -eq 3)
    $c += ($t.Seconds -eq 4)
    $c += ($t.Milliseconds -eq 0)
    $c += ($t.TotalSeconds -eq 93784)
    $c += ($t.Ticks -eq $expectedTicks)
    $c += ([timespan]::TicksPerSecond -eq 10000000)
    return ($c -notcontains $false)
}

function Test-Seconds90Normalized {
    $c = @()
    $t = New-TimeSpan -Seconds 90
    $c += ($t.Minutes -eq 1)
    $c += ($t.Seconds -eq 30)
    $c += ($t.Milliseconds -eq 0)
    $c += ($t.TotalSeconds -eq 90)
    $c += ($t.TotalMinutes -eq 1.5)
    $c += ($t.TotalMilliseconds -eq 90000)
    return ($c -notcontains $false)
}

function Test-FloatSecondsBanker {
    $c = @()
    $s15 = New-TimeSpan -Seconds 1.5
    $s25 = New-TimeSpan -Seconds 2.5
    $s35 = New-TimeSpan -Seconds 3.5
    $s05 = New-TimeSpan -Seconds 0.5
    $sn15 = New-TimeSpan -Seconds -1.5
    $sn25 = New-TimeSpan -Seconds -2.5
    $ms = [timespan]::FromMilliseconds(1500).TotalSeconds
    $fs = [timespan]::FromSeconds(1.5).TotalSeconds
    $c += ($s15.TotalSeconds -eq 2)
    $c += ($s25.TotalSeconds -eq 2)
    $c += ($s35.TotalSeconds -eq 4)
    $c += ($s05.TotalSeconds -eq 0)
    $c += ($sn15.TotalSeconds -eq -2)
    $c += ($sn25.TotalSeconds -eq -2)
    $c += ($s15.Milliseconds -eq 0)
    $c += ($s25.Milliseconds -eq 0)
    $c += ($fs -eq 1.5)
    $c += ($ms -eq 1.5)
    return ($c -notcontains $false)
}

function Test-StartEndDateSpan {
    $c = @()
    $d1 = [datetime]'2024-03-01T08:15:30'
    $d2 = [datetime]'2024-03-04T10:20:45'
    $td = New-TimeSpan -Start $d1 -End $d2
    $eq = New-TimeSpan -Start $d1 -End $d1
    $sub = $d2 - $d1
    $c += ($td.Days -eq 3)
    $c += ($td.Hours -eq 2)
    $c += ($td.Minutes -eq 5)
    $c += ($td.Seconds -eq 15)
    $c += ($td.TotalSeconds -eq 266715)
    $c += ($td -eq $sub)
    $c += ($sub.GetType().FullName -eq 'System.TimeSpan')
    $c += ($eq.Ticks -eq 0)
    return ($c -notcontains $false)
}

function Test-NegativeSpans {
    $c = @()
    $d1 = [datetime]'2024-03-01T08:15:30'
    $d2 = [datetime]'2024-03-04T10:20:45'
    $tn = New-TimeSpan -Start $d2 -End $d1
    $hNeg2 = New-TimeSpan -Hours -2
    $hNeg25 = New-TimeSpan -Hours -25
    $sNeg90 = New-TimeSpan -Seconds -90
    $c += ($tn.Ticks -lt 0)
    $c += ($tn.TotalSeconds -eq -266715)
    $c += ($tn.ToString() -eq '-3.02:05:15')
    $c += ($tn.TotalMinutes -eq -4445.25)
    $c += ([math]::Abs($tn.TotalHours - (-74.0875)) -lt 0.000000000001)
    $c += ($hNeg2.Hours -eq -2)
    $c += ($hNeg2.TotalHours -eq -2)
    $c += ($hNeg25.Days -eq -1)
    $c += ($hNeg25.Hours -eq -1)
    $c += ($hNeg25.TotalHours -eq -25)
    $c += ($sNeg90.Minutes -eq -1)
    $c += ($sNeg90.Seconds -eq -30)
    $c += ($sNeg90.ToString() -eq '-00:01:30')
    return ($c -notcontains $false)
}

function Test-NoArgZero {
    $c = @()
    $z = New-TimeSpan
    $c += ($z.GetType().FullName -eq 'System.TimeSpan')
    $c += ($z.Ticks -eq 0)
    $c += ($z.ToString() -eq '00:00:00')
    $c += ($z -eq [timespan]::Zero)
    return ($c -notcontains $false)
}

function Test-DefaultEndpointNow {
    $c = @()
    $ago = (Get-Date).AddHours(-2)
    $onlyStart = New-TimeSpan -Start $ago
    $onlyEndPast = New-TimeSpan -End $ago
    $future = (Get-Date).AddHours(2)
    $onlyEndFut = New-TimeSpan -End $future
    $c += ($onlyStart.Ticks -gt 0)
    $c += ($onlyStart.TotalHours -gt 1.5 -and $onlyStart.TotalHours -lt 3.0)
    $c += ($onlyEndPast.TotalSeconds -lt 0)
    $c += ($onlyEndPast.TotalHours -gt -3.0 -and $onlyEndPast.TotalHours -lt -1.5)
    $c += ($onlyEndFut.Ticks -gt 0)
    $c += ($onlyEndFut.TotalHours -gt 1.5 -and $onlyEndFut.TotalHours -lt 3.0)
    return ($c -notcontains $false)
}

function Test-MillisecondsParamRejected {
    $noMsProp = -not (Get-Command New-TimeSpan).Parameters.ContainsKey('Milliseconds')
    try {
        New-TimeSpan -Milliseconds 5 -ErrorAction Stop | Out-Null
        return $false
    } catch {
        $fq = ($_.FullyQualifiedErrorId -split ',')[0]
        return ($noMsProp -and $_.Exception.GetType().Name -eq 'ParameterBindingException' -and $fq -eq 'NamedParameterNotFound')
    }
}

$names = @(
    'param_sets_and_int32_types',
    'hours_25_decomp_ticks_format',
    'components_sum_ticks_exact',
    'seconds_90_normalized_totals',
    'float_seconds_banker_rounding',
    'start_end_equals_datetime_sub',
    'negative_span_and_components',
    'no_arg_zero_timespan',
    'default_endpoint_now_invariants',
    'milliseconds_param_rejected_fqid'
)

$vals = @()
$vals += [bool](Test-ParamSetsAndTypes)
$vals += [bool](Test-Hours25Decomp)
$vals += [bool](Test-ComponentsSum)
$vals += [bool](Test-Seconds90Normalized)
$vals += [bool](Test-FloatSecondsBanker)
$vals += [bool](Test-StartEndDateSpan)
$vals += [bool](Test-NegativeSpans)
$vals += [bool](Test-NoArgZero)
$vals += [bool](Test-DefaultEndpointNow)
$vals += [bool](Test-MillisecondsParamRejected)

if ($vals.Count -ne 10 -or @($vals | Where-Object { $_ -ne $true }).Count -gt 0) {
    $bad = @()
    for ($i = 0; $i -lt 10; $i++) { if (-not $vals[$i]) { $bad += $names[$i] } }
    throw ('Failed checks: ' + ($bad -join ','))
}
for ($i = 0; $i -lt 10; $i++) { Write-Output ($names[$i] + '=true') }
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
param_sets_and_int32_types=true
hours_25_decomp_ticks_format=true
components_sum_ticks_exact=true
seconds_90_normalized_totals=true
float_seconds_banker_rounding=true
start_end_equals_datetime_sub=true
negative_span_and_components=true
no_arg_zero_timespan=true
default_endpoint_now_invariants=true
milliseconds_param_rejected_fqid=true
```

![New-TimeSpan 整数舍入与 TotalHours 时长计算避坑 终端实测输出截图](/images/ps-new-timespan-start-end-duration-totalhours-output.png)

基础脚本 10 个断言全部为 `true`，先看参数元数据与 `Hours` 参数的经典坑。`param_sets_and_int32_types=true` 用 `Get-Command New-TimeSpan` 检查到参数集名称拼接精确为 `Date,Time`，`Time` 参数集含 `Days`、`Hours` 而不含 `Milliseconds`，`Date` 参数集含 `Start`、`End` 而不含 `Days`；`Days`、`Hours`、`Minutes`、`Seconds` 四个参数的 `ParameterType.FullName` 全部精确为 `System.Int32`，`Start` 和 `End` 为 `System.DateTime`，整个参数表 `ContainsKey("Milliseconds")` 返回 `False`。这条元数据检查解释了本篇所有数值行为的根源：分量参数从设计上就是整型。

第 2 到第 4 行展示规范分解、整数 `Ticks` 与总量计算。`hours_25_decomp_ticks_format=true` 验证 `New-TimeSpan -Hours 25` 返回类型全名 `System.TimeSpan` 风格（即 `System.TimeSpan`），`.Days` 为 `1`、`.Hours` 为 `1`、`.TotalHours` 为 `25`，`.Ticks` 精确等于 `900000000000`（25 × 3600 × 10,000,000），`.ToString()` 与 `.ToString("c")` 都返回 `1.01:00:00` 风格字符串 `1.01:00:00` 且两者相等。`components_sum_ticks_exact=true` 对 `-Days 1 -Hours 2 -Minutes 3 -Seconds 4` 断言四个分量依次为 `1,2,3,4`、`.Milliseconds` 为 `0`、`.TotalSeconds` 为 `93784`（`86400 + 7200 + 180 + 4`），`.Ticks` 等于 `93784` 乘以 `[timespan]::TicksPerSecond`（后者为 `10000000`）。`seconds_90_normalized_totals=true` 验证 `-Seconds 90` 自动进位成 `.Minutes` 为 `1`、`.Seconds` 为 `30`、`.Milliseconds` 为 `0`，同时总量 `.TotalSeconds` 为 `90`、`.TotalMinutes` 为 `1.5`、`.TotalMilliseconds` 为 `90000`——分量变而总量不变。

第 5 行是整篇最核心的「反直觉舍入」证据。`float_seconds_banker_rounding=true` 同时测了 6 个小数秒输入：`1.5`、`2.5`、`3.5` 秒的 `TotalSeconds` 分别变成整数 `2`、`2`、`4`（`2.5` 没有四舍五入到 `3` 而是落到最近的偶数 `2`，直接证明这是银行家舍入 half-even 而非普通四舍五入），`0.5` 秒变成 `0`，`-1.5` 与 `-2.5` 分别变成 `-2` 和 `-2`（负数同样往偶数收敛），且这些结果的 `.Milliseconds` 全是 `0`。同一行对照组 `[timespan]::FromSeconds(1.5).TotalSeconds` 精确等于 `1.5`、`FromMilliseconds(1500).TotalSeconds` 也是 `1.5`，说明需要保留小数秒时静态工厂方法比 cmdlet 的整型参数可靠得多（但只在毫秒整倍数范围内，进阶部分会展示它的下一段舍入）。

第 6 到第 10 行覆盖起止时间差、负跨度、无参初始化、缺省端点与参数报错 FQID。`start_end_equals_datetime_sub=true` 用固定日期 `2024-03-01T08:15:30` 与 `2024-03-04T10:20:45` 验证 `-Start` 早、`-End` 晚时 `.Days` 为 `3`、`.Hours` 为 `2`、`.Minutes` 为 `5`、`.Seconds` 为 `15`、`.TotalSeconds` 为 `266715`，结果与 `$d2 - $d1` 减法运算符返回值用 `-eq` 比较为真（减法返回的也是 `System.TimeSpan`），相同起止日期 `.Ticks` 为 `0`。`negative_span_and_components=true` 验证把起止颠倒传 `-Start` 晚、`-End` 早时得到负间隔：`.TotalSeconds` 精确为 `-266715`，`.ToString()` 精确为 `-3.02:05:15`（负号整体在最前），`.TotalMinutes` 为二进制精确的 `-4445.25`，`.TotalHours` 在 `1e-12` 容差内等于 `-74.0875`（这里不能直接用 `-eq` 比较浮点字面量，实跑时 1 ULP 差异会让 `-eq` 变假）；同时 `-Hours -2` 的 `.Hours` 为 `-2`、`-Hours -25` 的 `.Days` 和 `.Hours` 都为 `-1` 而 `.TotalHours` 为 `-25`、`-Seconds -90` 输出 `-00:01:30`（不足一天时天分量省略）。`no_arg_zero_timespan=true` 确认不传参数直接运行 `New-TimeSpan` 返回类型为 `TimeSpan`、`Ticks` 为 `0`、字符串 `00:00:00` 且等于 `[timespan]::Zero`。`default_endpoint_now_invariants=true` 只断言区间与符号恒真关系而不打印任何实时 `Ticks`：以当前时间 2 小时前为 `-Start` 不传 `-End` 时默认终点取现在，结果 `.Ticks > 0` 且 `TotalHours` 落在 `1.5` 到 `3.0` 之间；只传过去的 `-End` 时默认起点取现在，方向是「过去终点减现在」所以 `TotalSeconds < 0` 且 `TotalHours` 落在 `-3.0` 到 `-1.5` 之间；只传 2 小时后的未来 `-End` 时算 `未来减现在`，结果为正且 `TotalHours` 在 `1.5` 到 `3.0` 之间（正是倒计时用法）。`milliseconds_param_rejected_fqid=true` 验证调用 `New-TimeSpan -Milliseconds 5` 并指定 `-ErrorAction Stop` 时抛出 `ParameterBindingException`，其 `FullyQualifiedErrorId` 按逗号取首段精确为 `NamedParameterNotFound`——不解析本地化的中文报错文字，跨语言系统照样稳定断言。

## 常见报错与排查对照

下表按现象、常见原因和处理方法整理 `New-TimeSpan` 与 `TimeSpan` 成员的高频误用。捕获 PowerShell 错误时请始终断言 `FullyQualifiedErrorId` 首段英文标识或异常类名，不要硬编码受系统界面语言影响的中文消息。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `NamedParameterNotFound` 参数不存在 | 调用时传了 `New-TimeSpan` 不支持的 `-Milliseconds` 参数 | 改用整数 `-Seconds`（会舍入），或需要毫秒精度时改用静态方法 `FromMilliseconds` |
| `AmbiguousParameterSet` 参数集冲突 | 同一条命令里混写了 `-Days` 等分量参数和 `-Start` 或 `-End` 日期参数 | 二选一：要么全用 `Time` 集分量，要么只用 `Date` 集 `-Start` 加 `-End` |
| `CannotConvertArgumentNoMessage` 转换失败 | 把非数字字符串传给了整型 `-Hours` 或 `-Seconds` 等分量参数 | 调用前先对输入做数字校验与显式类型转换，确保传给分量参数的是整数 |
| `1.5` 秒变成 `2` 秒（或 `2.5` 也变 `2`） | 分量参数类型是 `System.Int32`，浮点绑定按银行家舍入到整数 | 需要 `1.5` 秒这种毫秒整数倍精度用 `[timespan]::FromSeconds(1.5)` 或 `FromMilliseconds` |
| 算出的总小时只有 `1`（实际 25 小时） | 误把 0 到 23 的小时分量 `.Hours` 当成了总小时数 | 计算总时长统一读取 `.TotalHours`（或先用 `.TotalSeconds` 再换算） |
| 负跨度字符串或分量符号看着别扭 | 把分量绝对值规则套到负 `TimeSpan` 上，负值分量同样带负号 | 判断正负看 `.Ticks` 或 `.TotalSeconds` 符号，格式化交给 `.ToString("c")` |
| 实时时长断言偶发失败或数字每轮变 | 缺省 `-Start` 或 `-End` 使用当前 `Now`，每次执行时钟都在走 | 实时跨度只断言符号与宽松区间（如 1.5 至 3 小时），固定测试改用历史固定日期 |

## 参数集报错 FQID、亚毫秒舍入与总属性深测

进阶脚本把基础部分的关键机制推到极致：两类参数绑定错误的完整 FQID 首段、`Time` 集全部四个参数的半偶舍入、`FromSeconds` 与 `FromMilliseconds` 在 PS 5.1 下的整毫秒四舍五入、`FromTicks` 精确构造、超界分量的跨单位进位、`Total*` 与分量族的数值关系、字符串日期隐式转换与正负对称、不同量级下的 `c` 格式补零，以及 `Int32` 上下界的 `Ticks` 精确换算。

```powershell
$ErrorActionPreference = 'Stop'

function Get-CaughtFqid {
    param([scriptblock]$Action)
    try {
        & $Action | Out-Null
        return 'NO_ERR'
    } catch {
        return ($_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0]))
    }
}

function Test-MixParameterSetsFqid {
    $c = @()
    $d1 = [datetime]'2024-03-01T08:00:00'
    $d2 = [datetime]'2024-03-04T10:00:00'
    $r1 = Get-CaughtFqid { New-TimeSpan -Days 1 -Start $d1 -ErrorAction Stop }
    $r2 = Get-CaughtFqid { New-TimeSpan -Hours 1 -End $d2 -ErrorAction Stop }
    $r3 = Get-CaughtFqid { New-TimeSpan -Minutes 1 -Start $d1 -ErrorAction Stop }
    $sameSet = New-TimeSpan -Days 1 -Hours 2
    $expected = 'ParameterBindingException:AmbiguousParameterSet'
    $c += ($r1 -eq $expected)
    $c += ($r2 -eq $expected)
    $c += ($r3 -eq $expected)
    $c += ($sameSet.TotalHours -eq 26)
    return ($c -notcontains $false)
}

function Test-HoursAbcConvertFqid {
    $r1 = Get-CaughtFqid { New-TimeSpan -Hours 'abc' -ErrorAction Stop }
    $r2 = Get-CaughtFqid { New-TimeSpan -Days 'xyz' -ErrorAction Stop }
    $expected = 'ParameterBindingException:CannotConvertArgumentNoMessage'
    return ($r1 -eq $expected -and $r2 -eq $expected)
}

function Test-SubMsFromMethodsRounding {
    $c = @()
    $s04 = [timespan]::FromSeconds(0.0004).Ticks
    $s05 = [timespan]::FromSeconds(0.0005).Ticks
    $s14 = [timespan]::FromSeconds(0.0014).Ticks
    $s15 = [timespan]::FromSeconds(0.0015).Ticks
    $s25 = [timespan]::FromSeconds(0.0025).Ticks
    $m15 = [timespan]::FromMilliseconds(1.5).Ticks
    $m25 = [timespan]::FromMilliseconds(2.5).Ticks
    $mN15 = [timespan]::FromMilliseconds(-1.5).Ticks
    $tk = [timespan]::FromTicks(15000)
    $c += ($s04 -eq 0)
    $c += ($s05 -eq 10000)
    $c += ($s14 -eq 10000)
    $c += ($s15 -eq 20000)
    $c += ($s25 -eq 30000)
    $c += ($m15 -eq 20000)
    $c += ($m25 -eq 30000)
    $c += ($mN15 -eq -20000)
    $c += ($tk.Ticks -eq 15000)
    $c += ([math]::Abs($tk.TotalSeconds - 0.0015) -lt 0.0000000000001)
    $c += ([timespan]::TicksPerDay -eq 864000000000)
    return ($c -notcontains $false)
}

function Test-AllTimeParamsHalfEven {
    $c = @()
    $d = New-TimeSpan -Days 1.5
    $h = New-TimeSpan -Hours 1.5
    $m = New-TimeSpan -Minutes 1.5
    $s05 = New-TimeSpan -Seconds 0.5
    $sn05 = New-TimeSpan -Seconds -0.5
    $sn04 = New-TimeSpan -Seconds -0.4
    $s14 = New-TimeSpan -Seconds 1.4
    $s16 = New-TimeSpan -Seconds 1.6
    $c += ($d.TotalDays -eq 2)
    $c += ($h.TotalHours -eq 2)
    $c += ($m.TotalMinutes -eq 2)
    $c += ($s05.TotalSeconds -eq 0)
    $c += ($sn05.TotalSeconds -eq 0)
    $c += ($sn04.TotalSeconds -eq 0)
    $c += ($s14.TotalSeconds -eq 1)
    $c += ($s16.TotalSeconds -eq 2)
    $c += ($s05.Milliseconds -eq 0)
    $c += ($s16.Milliseconds -eq 0)
    return ($c -notcontains $false)
}

function Test-ComponentOverflowNormalization {
    $c = @()
    $t1 = New-TimeSpan -Days 1 -Hours 25
    $t2 = New-TimeSpan -Hours 49
    $s125 = New-TimeSpan -Seconds 125
    $c += ($t1.Days -eq 2)
    $c += ($t1.Hours -eq 1)
    $c += ($t1.TotalHours -eq 49)
    $c += ($t1 -eq $t2)
    $c += ($s125.Minutes -eq 2)
    $c += ($s125.Seconds -eq 5)
    $c += ($s125.TotalSeconds -eq 125)
    return ($c -notcontains $false)
}

function Test-TotalVsComponentFamily {
    $c = @()
    $t = New-TimeSpan -Days 1 -Hours 2 -Minutes 3 -Seconds 4
    $c += ($t.Days -eq 1)
    $c += ([math]::Abs($t.TotalDays - (93784.0 / 86400.0)) -lt 0.000000000001)
    $c += ($t.Hours -eq 2)
    $c += ([math]::Abs($t.TotalHours - (93784.0 / 3600.0)) -lt 0.000000000001)
    $c += ($t.Minutes -eq 3)
    $c += ([math]::Abs($t.TotalMinutes - (93784.0 / 60.0)) -lt 0.000000000001)
    $c += ($t.Seconds -eq 4)
    $c += ($t.TotalSeconds -eq 93784)
    $c += ($t.Milliseconds -eq 0)
    $c += ($t.TotalMilliseconds -eq 93784000)
    return ($c -notcontains $false)
}

function Test-StringDateConversionAndSymmetry {
    $c = @()
    $t = New-TimeSpan -Start '2024-03-01T08:00:00' -End '2024-03-01T10:30:00' -ErrorAction Stop
    $d1 = [datetime]'2024-03-01T08:15:30'
    $d2 = [datetime]'2024-03-04T10:20:45'
    $a = New-TimeSpan -Start $d1 -End $d2
    $b = New-TimeSpan -Start $d2 -End $d1
    $c += ($t.TotalMinutes -eq 150)
    $c += ($t.TotalHours -eq 2.5)
    $c += ($t.Hours -eq 2)
    $c += (($a.Ticks + $b.Ticks) -eq 0)
    $c += ($a.Ticks -gt 0)
    $c += ($b.Ticks -lt 0)
    return ($c -notcontains $false)
}

function Test-ToStringPaddingAndFormats {
    $c = @()
    $t1 = (New-TimeSpan -Hours 1).ToString()
    $t25 = (New-TimeSpan -Hours 25).ToString()
    $tm5 = (New-TimeSpan -Minutes 5).ToString()
    $ts0 = (New-TimeSpan -Seconds 0).ToString()
    $t3661 = (New-TimeSpan -Seconds 3661).ToString()
    $tn25 = (New-TimeSpan -Hours -25).ToString()
    $eqC = (New-TimeSpan -Minutes 5).ToString() -eq (New-TimeSpan -Minutes 5).ToString('c')
    $c += ($t1 -eq '01:00:00')
    $c += ($t25 -eq '1.01:00:00')
    $c += ($tm5 -eq '00:05:00')
    $c += ($ts0 -eq '00:00:00')
    $c += ($t3661 -eq '01:01:01')
    $c += ($tn25 -eq '-1.01:00:00')
    $c += $eqC
    return ($c -notcontains $false)
}

function Test-ExplicitZeroAndNumericString {
    $c = @()
    $z1 = New-TimeSpan -Seconds 0
    $z2 = New-TimeSpan -Days 0 -Hours 0 -Minutes 0 -Seconds 0
    $sStr = New-TimeSpan -Seconds '90' -ErrorAction Stop
    $big = New-TimeSpan -Days 10 -Hours 20
    $c += ($z1.Ticks -eq 0)
    $c += ($z1 -eq [timespan]::Zero)
    $c += ($z2 -eq [timespan]::Zero)
    $c += ($sStr.TotalSeconds -eq 90)
    $c += ($sStr.Minutes -eq 1)
    $c += ($sStr.Seconds -eq 30)
    $c += ($big.Days -eq 10)
    $c += ($big.Hours -eq 20)
    $c += ($big.TotalHours -eq 260)
    return ($c -notcontains $false)
}

function Test-Int32MinMaxSecondsTicks {
    $c = @()
    $tMax = New-TimeSpan -Seconds ([int]::MaxValue)
    $tMin = New-TimeSpan -Seconds ([int]::MinValue)
    $expMax = [int64]([int]::MaxValue) * [int64]10000000
    $expMin = [int64]([int]::MinValue) * [int64]10000000
    $c += ($tMax.Ticks -eq $expMax)
    $c += ($tMin.Ticks -eq $expMin)
    $c += ($tMax.TotalSeconds -eq [int]::MaxValue)
    $c += ($tMin.TotalSeconds -eq [int]::MinValue)
    $c += ($tMax.Milliseconds -eq 0)
    $c += ($tMin.Milliseconds -eq 0)
    return ($c -notcontains $false)
}

$names = @(
    'mix_param_sets_fqid_ambiguous',
    'hours_abc_convert_fqid',
    'sub_ms_from_methods_millisecond_rounding',
    'all_time_params_int32_half_even',
    'component_overflow_normalization',
    'total_vs_component_family',
    'string_date_conversion_and_symmetry',
    'tostring_padding_and_formats',
    'explicit_zero_and_numeric_string',
    'int32_min_max_seconds_ticks'
)

$vals = @()
$vals += [bool](Test-MixParameterSetsFqid)
$vals += [bool](Test-HoursAbcConvertFqid)
$vals += [bool](Test-SubMsFromMethodsRounding)
$vals += [bool](Test-AllTimeParamsHalfEven)
$vals += [bool](Test-ComponentOverflowNormalization)
$vals += [bool](Test-TotalVsComponentFamily)
$vals += [bool](Test-StringDateConversionAndSymmetry)
$vals += [bool](Test-ToStringPaddingAndFormats)
$vals += [bool](Test-ExplicitZeroAndNumericString)
$vals += [bool](Test-Int32MinMaxSecondsTicks)

if ($vals.Count -ne 10 -or @($vals | Where-Object { $_ -ne $true }).Count -gt 0) {
    $bad = @()
    for ($i = 0; $i -lt 10; $i++) { if (-not $vals[$i]) { $bad += $names[$i] } }
    throw ('Failed checks: ' + ($bad -join ','))
}
for ($i = 0; $i -lt 10; $i++) { Write-Output ($names[$i] + '=true') }
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
mix_param_sets_fqid_ambiguous=true
hours_abc_convert_fqid=true
sub_ms_from_methods_millisecond_rounding=true
all_time_params_int32_half_even=true
component_overflow_normalization=true
total_vs_component_family=true
string_date_conversion_and_symmetry=true
tostring_padding_and_formats=true
explicit_zero_and_numeric_string=true
int32_min_max_seconds_ticks=true
```

前两行把参数绑定阶段（还没进 cmdlet 主体）的两类报错定死到精确 FQID。`mix_param_sets_fqid_ambiguous=true` 分别把 `-Days 1` 配 `-Start`、`-Hours 1` 配 `-End`、`-Minutes 1` 配 `-Start` 传进 `New-TimeSpan`，三次都抛出类型名为 `ParameterBindingException` 的异常，且 `FullyQualifiedErrorId` 按逗号分割后的首段全部精确等于 `AmbiguousParameterSet`。为什么是 Ambiguous（有歧义）而不是简单的参数不存在？因为 `-Days` 在 `Time` 参数集里、`-Start` 在 `Date` 参数集里，而 `Date` 参数集的 `-End` 是可选参数、`Time` 参数集的其他分量也可选，参数绑定器无法唯一确定该套用到哪个参数集上，于是报参数集歧义；同一行对照 `New-TimeSpan -Days 1 -Hours 2` 同属 `Time` 参数集，正常执行并得到 `TotalHours` 为 `26`。`hours_abc_convert_fqid=true` 给 `-Hours` 传 `"abc"`、给 `-Days` 传 `"xyz"`，同样在绑定阶段抛 `ParameterBindingException`，FQID 首段精确为 `CannotConvertArgumentNoMessage`——PowerShell 尝试把字符串转成目标 `Int32` 参数失败并抛错，跟业务代码里的解析异常完全不在同一层。

第 3、第 4 行把「小数时间到底被谁舍入、舍到什么粒度」讲透了。`sub_ms_from_methods_millisecond_rounding=true` 在 PowerShell 5.1（.NET Framework）上实测了静态工厂方法的真实精度：从秒构造时，`0.0004` 秒对应 `Ticks` 为 `0`（不到 0.5 毫秒舍成 0 毫秒），`0.0005` 秒（0.5 毫秒）却进了 1 毫秒变成 `10000` ticks，`0.0014` 秒为 `10000` ticks，`0.0015` 秒（1.5 毫秒）变成 `20000` ticks（即 2 毫秒），`0.0025` 秒变成 `30000` ticks（3 毫秒）；从毫秒构造时 `1.5` 毫秒得 `20000` ticks、`2.5` 毫秒得 `30000` ticks、`-1.5` 毫秒得 `-20000` ticks。这说明在 PS 5.1 里 `FromSeconds` 和 `FromMilliseconds` 内部统一以整数毫秒为精度单位做「四舍五入、半数远离零」舍入（所以 0.5、1.5、2.5 毫秒都向上进一位，与 `New-TimeSpan` 的银行家舍入方向不同！），而基础部分测的 `1.5` 秒之所以精确，只是因为 1.5 秒恰好等于整数 1500 毫秒。要突破毫秒粒度拿亚毫秒精度，必须走 `FromTicks`：本行实测 `[timespan]::FromTicks(15000)` 精确得到 `15000` 个 tick（即 `0.0015` 秒，1 tick = 100 纳秒），`TicksPerDay` 常量为 `864000000000`。`all_time_params_int32_half_even=true` 补全 `Time` 集其余参数的舍入规律：`-Days 1.5` 的 `TotalDays` 变成 `2`、`-Hours 1.5` 的 `TotalHours` 变成 `2`、`-Minutes 1.5` 的 `TotalMinutes` 变成 `2`，`-Seconds` 输入 `-0.5`、`-0.4`、`0.5` 全部得到 `0`，`1.4` 得到 `1`、`1.6` 得到 `2`，并且所有结果的 `.Milliseconds` 分量都为 `0`——天、时、分、秒四个入口没有任何一个接受亚单位小数。

第 5 到第 7 行聚焦分量进位、`Total*` 家族和日期方向。`component_overflow_normalization=true` 对比 `New-TimeSpan -Days 1 -Hours 25` 与 `New-TimeSpan -Hours 49`：前者把 1 天和 25 小时先合并，再将 25 小时拆成 1 天 1 小时，最终 `.Days` 为 `2`、`.Hours` 为 `1`、`.TotalHours` 为 `49`，与直接传 `-Hours 49` 得到的对象用 `-eq` 比较完全相等；`-Seconds 125` 同样规范化成 `.Minutes` 为 `2`、`.Seconds` 为 `5`、`TotalSeconds` 为 `125`。`total_vs_component_family=true` 拿 `1` 天 `2` 小时 `3` 分 `4` 秒（共 `93784` 秒）把两套属性摆在一起对照：`.Days` 为 `1` 而 `TotalDays` 约等于 `93784/86400`，`.Hours` 为 `2` 而 `TotalHours` 约等于 `93784/3600`，`.Minutes` 为 `3` 而 `TotalMinutes` 约等于 `93784/60`（脚本里全部用 `[math]::Abs` 差值小于 `1e-12` 做浮点容差断言），而 `.Seconds` 与 `TotalSeconds` 都是 `93784`，`.Milliseconds` 分量是 `0` 但 `TotalMilliseconds` 总量是 `93784000`——「分量只看你那一位，`Total*` 看全部换算总量」一行就能记牢。`string_date_conversion_and_symmetry=true` 验证参数绑定器还能把 ISO 格式字符串直接转给 `[datetime]` 类型的 `-Start` 和 `-End`（例如 `2024-03-01T08:00:00` 与 `2024-03-01T10:30:00` 得到 `TotalMinutes` 为 `150`、`TotalHours` 为 `2.5`、`.Hours` 为 `2`），同时正向跨度 `a` 与反向跨度 `b` 的 `Ticks` 相加精确等于 `0`（一正一负大小相等符号相反）。

最后三行覆盖字符串格式细节与整数边界精度。`tostring_padding_and_formats=true` 实测了默认 `ToString()`（常量格式 `c`）在不同量级下的精确长相：纯 `-Hours 1` 输出 `01:00:00`（小时固定两位补前导零），`-Hours 25` 输出 `1.01:00:00`（天数非零时前面带 `天.`），`-Minutes 5` 输出 `00:05:00`，`-Seconds 0` 输出 `00:00:00`，`-Seconds 3661`（1 小时 1 分 1 秒）输出 `01:01:01`，`-Hours -25` 输出 `-1.01:00:00`，并且默认 `ToString()` 与 `ToString("c")` 输出逐字符相等。`explicit_zero_and_numeric_string=true` 验证显式传全零分量得到 `TimeSpan.Zero`，可转为整数的数字字符串 `"90"` 传给 `-Seconds` 时参数绑定器先转成整数 `90` 再构造（结果 `TotalSeconds` 为 `90`、`.Minutes` 为 `1`、`.Seconds` 为 `30`），而 `-Days 10 -Hours 20`（20 小时未超 24）保持 `.Days` 为 `10`、`.Hours` 为 `20`、`TotalHours` 为 `260`。`int32_min_max_seconds_ticks=true` 用 `[int]::MaxValue`（2147483647）和 `[int]::MinValue`（-2147483648）分别传给 `-Seconds`：`.Ticks` 精确等于 `[int64]` 的极值乘以 `10000000`（64 位整数乘法不会溢出），`.TotalSeconds` 与对应整数完全相等（双精度浮点能精确表示 32 位整数），且 `.Milliseconds` 均为 `0`。这段证明在大跨度整数秒换算场景下用整数 `Ticks` 或 `TotalSeconds` 都非常稳。

## 注意事项与适用边界

- `New-TimeSpan` 的 `-Days`、`-Hours`、`-Minutes`、`-Seconds` 全部是 `Int32` 参数且按四舍六入五成双舍入，任何小数单位输入都别指望保留小数部分；亚秒需求直接绕开该 cmdlet。
- PS 5.1 下 `FromSeconds` 和 `FromMilliseconds` 会四舍五入舍成整数毫秒，亚毫秒精度请改用 `[timespan]::FromTicks` 传精确 tick 数。
- 算时长差值用 `.TotalHours` 等 `Total*` 属性而非 `.Hours` 分量；断言浮点 `TotalHours` 优先比整数 `.Ticks` 或加 `math.Abs` 容差。
- 只传 `-Start` 或 `-End` 单端时另一端默认取当前 `Now`，实时差值会随调用时刻变化且方向固定为 `End - Start`；参数报错判断用 FQID 英文首段而不是中文异常消息。

