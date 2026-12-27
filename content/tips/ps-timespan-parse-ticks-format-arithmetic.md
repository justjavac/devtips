---
title: PowerShell 5.1 TimeSpan 时间间隔：毫秒舍入、Ticks 换算与格式化转义陷阱实测
slug: ps-timespan-parse-ticks-format-arithmetic
summary: 实测 PowerShell TimeSpan 毫秒舍入、格式转义与解析陷阱。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-09-29'
publishedAt: '2026-09-29'
tags:
- powershell
- timespan
- dotnet
- format-string
---

PowerShell 5.1 的 `[System.TimeSpan]`（简写 `[timespan]`）只是 .NET Framework 4.8 的时间间隔类型本身，跟 `Get-Date` 取当前时间或 `Stopwatch` 计时完全不同：它的最小单位是 tick（1 tick 等于 100 纳秒），但静态工厂方法 `FromSeconds`、`FromMilliseconds` 在这套运行时里并不是按 tick 精度构造，而是先按「整数毫秒」四舍五入再乘换算常数，这一条实测规则让很多微秒级脚本直接算出零。

本机在 PowerShell 5.1.26100.10248 上实测：`FromMilliseconds` 对 `0.5`、`1.5`、`2.5` 毫秒分别给出 `10000`、`20000`、`30000` 个 tick——中点舍入方向是 AwayFromZero（远离零进位）而不是银行家舍入（否则 `2.5` 会舍到 `2`）；`FromSeconds` 同样以毫秒为单位舍入，导致 `FromSeconds(0.000001)`（1 微秒）和 `FromSeconds(0.00006)`（60 微秒，理论上是 600 tick）得到的 `Ticks` 都是 0，只有 `FromTicks` 能精确保住亚毫秒甚至单 tick 的数值。

解析端也藏着反直觉规则。`Parse` 对冒号分隔的三段字符串在首段数值大于等于 24 时会把格式重新解释成「天:小时:分钟」：实测 `Parse("24:00:00")` 得到的不是 24 小时而是 `24.00:00:00`（25 天级别的 `Days` 等于 24），更夸张的是 `Parse("24:00:01")` 结果是 24 天零 1 分钟（`c` 格式输出 `24.00:01:00`，`Seconds` 为 0）。此外 `[timespan]::TicksPerSecond` 等常数在 PowerShell 5.1 里如果用变量接住类型对象再点号访问会返回空，必须用 `[timespan]::TicksPerSecond` 这种字面类型加双冒号的语法。

格式化与异常方面：标准格式 `c` 永远不受区域文化影响，`g` 和 `G` 的小数点分隔符却跟随文化（法语区域下变成逗号）；自定义格式里的冒号、句点和连字符都必须用反斜杠转义或包在引号里，直接写 `hh:mm` 会抛 `FormatException`；负数间隔的分量属性（`Days`、`Hours` 等）向零截断，取绝对值要调方法 `.Duration()` 而不是访问属性 `.Duration`（后者返回一个 `PSMethod` 脚本方法对象），对 `MinValue` 取绝对值还会因 `Int64` 边界溢出抛 `OverflowException`。

## 操作与核心参数

下面这段核心代码围绕 `[timespan]` 类型本身演示常用常量与静态方法、亚毫秒舍入实测数值、`Parse` 与 `TryParse`（含 `[ref]` 用法）在标准字符串上的结果、`c`/`g`/`G` 三种标准格式与文化差异、自定义格式转义与非转义报错、负数间隔的分量与 `Duration()`、加减运算与极值溢出，以及 `ParseExact` 与 `TimeSpanStyles.AssumeNegative` 的真实行为。

代码顶部设置错误处理首选项变量为遇错即停（Stop），并用 `Get-InnerTypeName` 辅助函数在局部 `try/catch` 中提取 .NET 异常的内部异常类型全名（避免打印本地化的中文异常消息，保证输出全是 ASCII 可打印字符）；所有解析都显式传入 `InvariantCulture` 排除系统区域设置差异。把代码保存为 `timespan_demo.ps1`，在 Windows PowerShell 5.1 中以 `-NoProfile -ExecutionPolicy Bypass -File` 运行即可，全程纯内存计算零外部副作用。

```powershell
$ErrorActionPreference = 'Stop'
$ic = [System.Globalization.CultureInfo]::InvariantCulture

function Get-InnerTypeName([scriptblock]$Block) {
    try {
        $null = & $Block
        return 'NO_ERROR'
    } catch {
        $ex = $_.Exception
        if ($null -ne $ex.InnerException) { return $ex.InnerException.GetType().FullName }
        return $ex.GetType().FullName
    }
}

Write-Output "TicksPerSecond = $([timespan]::TicksPerSecond)"
Write-Output "TicksPerDay = $([timespan]::TicksPerDay)"
Write-Output "HasTicksPerMicrosecondField = $($null -ne [timespan].GetField('TicksPerMicrosecond'))"

Write-Output "FromMilliseconds 0.5 / 1.5 / 2.5 ticks = $([timespan]::FromMilliseconds(0.5).Ticks) / $([timespan]::FromMilliseconds(1.5).Ticks) / $([timespan]::FromMilliseconds(2.5).Ticks)"
Write-Output "FromSeconds 1 microsecond (0.000001s) ticks = $([timespan]::FromSeconds(0.000001).Ticks)"
Write-Output "FromSeconds 0.5ms (0.0005s) ticks = $([timespan]::FromSeconds(0.0005).Ticks)"
Write-Output "FromTicks(10) ticks = $([timespan]::FromTicks(10).Ticks)"

foreach ($s in @('1.02:03:04', '10:20:30', '23:59:59', '24:00:00', '24:00:01')) {
    $t = [timespan]::Parse($s, $ic)
    Write-Output ("Parse '{0}' -> c={1} Days={2} Hours={3} Minutes={4}" -f $s, $t.ToString('c'), $t.Days, $t.Hours, $t.Minutes)
}

$ts = [timespan]::Zero
$ok1 = [timespan]::TryParse('02:03:04', [ref]$ts)
Write-Output "TryParse valid ok / c = $ok1 / $($ts.ToString('c'))"
$tsKeep = [timespan]::FromHours(5)
$ok2 = [timespan]::TryParse('bad-input', [ref]$tsKeep)
Write-Output "TryParse invalid on 5h var ok / result ticks = $ok2 / $($tsKeep.Ticks)"

$tf = [timespan]::Parse('1.02:03:04.56789', $ic)
$tn = [timespan]::Parse('-1.02:03:04', $ic)
Write-Output "Formats c / g / G for 1.02:03:04.56789 = $($tf.ToString('c')) | $($tf.ToString('g')) | $($tf.ToString('G'))"
Write-Output "Formats c / g / G for -1.02:03:04 = $($tn.ToString('c')) | $($tn.ToString('g')) | $($tn.ToString('G'))"
$fr = [System.Globalization.CultureInfo]::GetCultureInfo('fr-FR')
$th = [timespan]::FromSeconds(3723.5)
Write-Output "Under fr-FR g vs c = $($th.ToString('g', $fr)) vs $($th.ToString('c', $fr))"

Write-Output "Custom escaped colon format result = $($tf.ToString('hh\:mm'))"
Write-Output "Custom unescaped colon format inner type = $(Get-InnerTypeName { $null = $tf.ToString('hh:mm') })"
Write-Output "Custom quoted dot format result = $($tf.ToString("hh'.'mm"))"

Write-Output "Negative Days/Hours/Minutes/Seconds = $($tn.Days) / $($tn.Hours) / $($tn.Minutes) / $($tn.Seconds)"
Write-Output "Negative TotalSeconds / Ticks = $($tn.TotalSeconds) / $($tn.Ticks)"
$dur = $tn.Duration()
$dprop = $tn.Duration
Write-Output "Duration() ticks and .Duration property type = $($dur.Ticks) / $($dprop.GetType().Name)"

$a = [timespan]::FromHours(2)
$b = [timespan]::FromMinutes(30)
$sum = $a + $b
$diff = $a - $b
Write-Output "a+b via operator / a-b via operator c = $($sum.ToString('c')) / $($diff.ToString('c'))"
$mulType = Get-InnerTypeName { $x = $a * 2 }
Write-Output "TimeSpan multiply throws / op_Multiply method null = $(($mulType -ne 'NO_ERROR').ToString()) / $($null -eq [timespan].GetMethod('op_Multiply'))"
Write-Output "MaxValue.Add(1 tick) inner type = $(Get-InnerTypeName { $null = [timespan]::MaxValue.Add([timespan]::FromTicks(1)) })"
Write-Output "MinValue.Duration() inner type = $(Get-InnerTypeName { $null = [timespan]::MinValue.Duration() })"

$pe1 = [timespan]::ParseExact('02:03', 'hh\:mm', $ic)
Write-Output "ParseExact '02:03' with hh\:mm -> c = $($pe1.ToString('c'))"
$anC = [timespan]::ParseExact('02:03:04', 'c', $ic, [System.Globalization.TimeSpanStyles]::AssumeNegative)
$anCustom = [timespan]::ParseExact('02:03:04', 'hh\:mm\:ss', $ic, [System.Globalization.TimeSpanStyles]::AssumeNegative)
Write-Output "AssumeNegative on c / custom ticks = $($anC.Ticks) / $($anCustom.Ticks)"
```

| 正确使用建议 | PowerShell 5.1 实测值 | 正确使用建议 |
|---|---|---|
| `TicksPer*` 常量与极值 | `TicksPerSecond` 为 10000000，`TicksPerDay` 为 864000000000；.NET Framework 无 `TicksPerMicrosecond` 字段 | 访问常量写 `[timespan]::TicksPerSecond`，不要用变量接住类型再点号访问静态常量 |
| `FromMilliseconds` 与 `FromSeconds` | 按整数毫秒做远离零中点舍入（0.5ms 变 10000 tick，1.5ms 变 20000 tick）；亚毫秒直接舍为 0 | 需要微秒或精确 tick 时改用 `FromTicks` 自行换算，或显式接受整毫秒精度 |
| `FromTicks` 与 `Ticks` | 严格按 100 纳秒单位构造；`FromTicks(123456789)` 的 `c` 格式为 `00:00:12.3456789` | 跨平台对接时间戳或高精度计时读数时用 `Ticks` 整数传递最稳妥 |
| `Parse` 与 `TryParse` | 三段的 `24:00:01` 被当成 24 天零 1 分；`TryParse` 失败会把输出变量重置为 `Ticks` 为 0 的零值 | 外部输入校验时间跨度上限时自己检查 `TotalHours`，不要指望超 23 小时抛错 |
| `c` / `g` / `G` 标准格式 | `c` 恒为固定 7 位小数与补零小时；`g` 小时不补零且去小数尾零；`g`/`G` 受文化小数分隔符影响 | 持久化或跨语言交换一律用 `ToString("c")` 配 `InvariantCulture` 解析 |
| 自定义格式字符串里的转义与分隔规则 | 未转义的 `:`、`.`、`-` 会抛 `FormatException`；`hh\:mm`、`d\.hh`、`%h` 与单引号字面量可正常用 | 冒号和点用反斜杠转义或包在引号里；单个自定义字符规格用 `%h` 避免被当标准格式 |

## 配置里的超时时间解析成天、微秒换算归零与格式化异常排查

设想你在维护一个 Windows 后台同步服务的 PowerShell 配置模块：运维同事在 JSON 配置里写超时时间（例如 `"00:30:00"`、`"1.02:00:00"`），你在脚本里用 `[timespan]::Parse` 解析，再用 `FromSeconds` 把内部监控指标里的浮点秒数转成时间间隔做加减和输出。测试机一切正常，上了某台服务器或换了输入值后却接连出现「超时时间变成几十天」「明明是微秒间隔怎么变成 0」「格式化时提示字符串格式不正确」三类问题。下面三组实测能解释几乎全部根因。

第一组怪现象出在 `Parse` 的宽容解析规则上。大多数人以为 `"25:00:00"` 会报错或变成 25 小时，实测 `Parse("25:00:00", InvariantCulture)` 直接得到 `25.00:00:00`（25 天，`TotalHours` 为 600）；当冒号分隔的三段首段在 24 以上时，.NET Framework 会按 `天:小时:分钟` 重新解释它，所以 `"24:00:01"` 被读成 24 天零 1 分，而不是「24 小时零 1 秒」。另外 `"10:20:30"` 是 10 小时 20 分 30 秒（`Days` 属性为 0），四段的 `"1:02:03:04"` 才是 1 天 2 小时 3 分 4 秒。如果运维想表达超过 23 小时的时长又只写小时冒号分秒，必须用 `ParseExact` 限定格式或明确要求「天.小时:分:秒」的带点分隔格式，并在解析后额外断言 `Days` 或 `TotalHours` 范围。

第二组坑是 `TryParse` 与 `ParseExact` 在 PowerShell 里的重载绑定。`TryParse` 的第二个参数是 `TimeSpan&`（引用参数），调用前必须把变量初始化成 `[timespan]::Zero`（或一个已有的 TimeSpan 值）再传 `[ref]$ts`；如果你先把变量赋为 `$null` 再直接传它的引用，本机直接抛 `MethodException` 提示找不到匹配重载；如果变量当前是字符串值如 `"abc"`，会抛出内部异常为 `PSInvalidCastException` 的方法调用异常。但反过来变量是无类型声明却装着整数（例如变量当前装的是整数 5）时，`TryParse` 却能成功执行并把 `$n` 变量内容替换成 `TimeSpan` 实例。而且 `TryParse` 解析失败并不是保留变量原值——实测预先把变量设为 9 小时，解析失败后返回值是 False 且变量的 `Ticks` 变成 0。`ParseExact` 则连两参数重载都不存在（最少三参数，必须带 `IFormatProvider`），少传一个参数抛的是 `MethodException`；`TryParseExact` 最少四参数，三参数调用同样报 `MethodException`。

第三组坑出在格式化输出与极值运算。有人写自定义格式 `$t.ToString("hh:mm")` 想输出「时:分」，结果在 PowerShell 里只看到外层 `MethodInvocationException`，解开 `InnerException` 才是 `System.FormatException`，因为未转义的 `:` 是格式分隔符；改成单引号字符串 `"hh\:mm"` 中的写法（PowerShell 单引号字符串原样保留反斜杠）`'hh\:mm'` 就输出正常。还要注意在自定义格式里写单个字母 `h` 也会抛 `FormatException`，因为单字符格式串会被当作标准格式说明符（TimeSpan 只认 `c`、`g`、`G` 及 `t` 等标准规格），要表示「不补零的小时数」得写 `%h`。最后对负数时间间隔取正数时千万别漏掉 `.Duration()` 的括号——漏括号拿到的 `.Duration` 是 `PSMethod` 类型对象，后面做比较或拼接都会出错。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'

$script:order = New-Object System.Collections.Generic.List[string]
$script:results = @{}
$script:ic = [System.Globalization.CultureInfo]::InvariantCulture

function Add-Check {
    param([string]$Name, [scriptblock]$Body)
    try {
        $res = @(& $Body)
        $ok = ($res.Count -eq 1 -and [bool]$res[0])
    } catch {
        $ok = $false
    }
    $script:order.Add($Name)
    $script:results[$Name] = $ok
}

function Get-InnerFullName([scriptblock]$sb) {
    try {
        $null = & $sb
        return 'NO_ERROR'
    } catch {
        $e = $_.Exception
        if ($null -ne $e.InnerException) {
            return ($e.GetType().FullName + '>' + $e.InnerException.GetType().FullName)
        }
        return $e.GetType().FullName
    }
}

Add-Check 'ticks_constants_and_absent_microsecond_field_and_max_min' {
    $tsType = [timespan]
    return ([timespan]::TicksPerMillisecond -eq 10000 -and [timespan]::TicksPerSecond -eq 10000000 -and [timespan]::TicksPerMinute -eq 600000000 -and [timespan]::TicksPerHour -eq 36000000000 -and [timespan]::TicksPerDay -eq 864000000000 -and ($null -eq $tsType.GetField('TicksPerMicrosecond')) -and [timespan]::MaxValue.Ticks -eq 9223372036854775807 -and [timespan]::MinValue.Ticks -eq -9223372036854775808 -and [timespan]::Zero.Ticks -eq 0)
}

Add-Check 'from_ticks_and_from_time_units_exact_ticks_and_totals' {
    $ft = [timespan]::FromTicks(123456789)
    $t1 = [timespan]::FromTicks(1)
    return ($ft.Ticks -eq 123456789 -and $ft.ToString('c') -eq '00:00:12.3456789' -and $t1.TotalSeconds -eq 0.0000001 -and $t1.TotalMilliseconds -eq 0.0001 -and [timespan]::FromHours(1).Ticks -eq 36000000000 -and [timespan]::FromMinutes(90).TotalHours -eq 1.5 -and [timespan]::FromDays(1.25).TotalHours -eq 30 -and [timespan]::FromSeconds(1.5).Ticks -eq 15000000 -and [timespan]::FromSeconds(1.5).ToString('c') -eq '00:00:01.5000000')
}

Add-Check 'from_milliseconds_rounds_whole_ms_midpoint_away_from_zero' {
    $r04 = [timespan]::FromMilliseconds(0.4).Ticks
    $r05 = [timespan]::FromMilliseconds(0.5).Ticks
    $r14 = [timespan]::FromMilliseconds(1.4).Ticks
    $r15 = [timespan]::FromMilliseconds(1.5).Ticks
    $r25 = [timespan]::FromMilliseconds(2.5).Ticks
    $rn05 = [timespan]::FromMilliseconds(-0.5).Ticks
    $rn25 = [timespan]::FromMilliseconds(-2.5).Ticks
    $rbig = [timespan]::FromMilliseconds(1234.567).Ticks
    return ($r04 -eq 0 -and $r05 -eq 10000 -and $r14 -eq 10000 -and $r15 -eq 20000 -and $r25 -eq 30000 -and $rn05 -eq -10000 -and $rn25 -eq -30000 -and $rbig -eq 12350000)
}

Add-Check 'from_seconds_loses_sub_millisecond_precision_vs_fromticks' {
    $s1 = [timespan]::FromSeconds(0.000001).Ticks
    $s2 = [timespan]::FromSeconds(0.00006).Ticks
    $s3 = [timespan]::FromSeconds(0.0005).Ticks
    $s4 = [timespan]::FromSeconds(0.0004999).Ticks
    $s5 = [timespan]::FromSeconds(0.0015).Ticks
    $s6 = [timespan]::FromSeconds(0.0014999).Ticks
    $s7 = [timespan]::FromSeconds(-0.0015).Ticks
    $tk = [timespan]::FromTicks(600).Ticks
    return ($s1 -eq 0 -and $s2 -eq 0 -and $s3 -eq 10000 -and $s4 -eq 0 -and $s5 -eq 20000 -and $s6 -eq 10000 -and $s7 -eq -20000 -and $tk -eq 600)
}

Add-Check 'parse_days_hours_and_24_colon_string_becomes_days_hours_minutes' {
    $ic = $script:ic
    $t1 = [timespan]::Parse('1.02:03:04', $ic)
    $t2 = [timespan]::Parse('10:20:30', $ic)
    $t3 = [timespan]::Parse('23:59:59', $ic)
    $t4 = [timespan]::Parse('24:00:00', $ic)
    $t5 = [timespan]::Parse('24:00:01', $ic)
    $t6 = [timespan]::Parse('1:02:03:04', $ic)
    $t7 = [timespan]::Parse('25:00:00', $ic)
    return ($t1.ToString('c') -eq '1.02:03:04' -and $t1.Days -eq 1 -and $t1.Hours -eq 2 -and $t1.Ticks -eq 937840000000 -and $t2.Days -eq 0 -and $t2.Hours -eq 10 -and $t2.ToString('c') -eq '10:20:30' -and $t3.Hours -eq 23 -and $t3.ToString('c') -eq '23:59:59' -and $t4.Days -eq 24 -and $t4.Hours -eq 0 -and $t4.Ticks -eq 20736000000000 -and $t4.ToString('c') -eq '24.00:00:00' -and $t5.Days -eq 24 -and $t5.Minutes -eq 1 -and $t5.Seconds -eq 0 -and $t5.ToString('c') -eq '24.00:01:00' -and $t6.Days -eq 1 -and $t6.Hours -eq 2 -and $t7.Days -eq 25 -and $t7.ToString('c') -eq '25.00:00:00')
}

Add-Check 'try_parse_ref_reset_on_failure_and_ref_binding_errors' {
    $ic = $script:ic
    $ts = [timespan]::Zero
    $ok1 = [timespan]::TryParse('1.02:03:04', [ref]$ts)
    $tsBad = [timespan]::FromHours(9)
    $ok2 = [timespan]::TryParse('not-a-time', [ref]$tsBad)
    $ts3 = [timespan]::Zero
    $ok3 = [timespan]::TryParse('  01:02:03  ', $ic, [ref]$ts3)
    $n = 5
    $ok4 = [timespan]::TryParse('02:03:04', [ref]$n)
    $eNullRef = Get-InnerFullName { $x = $null; $null = [timespan]::TryParse('01:02:03', [ref]$x) }
    $eStrRef = Get-InnerFullName { $x = 'abc'; $null = [timespan]::TryParse('01:02:03', [ref]$x) }
    $eTypedNull = Get-InnerFullName { [timespan]$tv = $null }
    return ($ok1 -and $ts.Ticks -eq 937840000000 -and (-not $ok2) -and $tsBad.Ticks -eq 0 -and $ok3 -and $ts3.ToString('c') -eq '01:02:03' -and $ok4 -and ($n -is [timespan]) -and $n.ToString('c') -eq '02:03:04' -and $eNullRef -eq 'System.Management.Automation.MethodException' -and $eStrRef -eq 'System.Management.Automation.MethodInvocationException>System.Management.Automation.PSInvalidCastException' -and $eTypedNull.Contains('ArgumentTransformationMetadataException'))
}

Add-Check 'standard_formats_c_g_and_upper_g_exact_and_culture' {
    $ic = $script:ic
    $tf = [timespan]::Parse('1.02:03:04.5678900', $ic)
    $tn = [timespan]::Parse('-1.02:03:04', $ic)
    $tm = [timespan]::FromMilliseconds(-500)
    $t2 = [timespan]::FromSeconds(3723.5)
    $fr = [System.Globalization.CultureInfo]::GetCultureInfo('fr-FR')
    return ($tf.ToString('c') -eq '1.02:03:04.5678900' -and $tf.ToString('g') -eq '1:2:03:04.56789' -and $tf.ToString('G') -eq '1:02:03:04.5678900' -and $tn.ToString('c') -eq '-1.02:03:04' -and $tn.ToString('g') -eq '-1:2:03:04' -and $tn.ToString('G') -eq '-1:02:03:04.0000000' -and $tm.ToString('c') -eq '-00:00:00.5000000' -and $tm.ToString('g') -eq '-0:00:00.5' -and $tm.ToString('G') -eq '-0:00:00:00.5000000' -and [timespan]::Zero.ToString('c') -eq '00:00:00' -and [timespan]::Zero.ToString('g') -eq '0:00:00' -and [timespan]::Zero.ToString('G') -eq '0:00:00:00.0000000' -and $t2.ToString('g') -eq '1:02:03.5' -and $t2.ToString('g', $fr) -eq '1:02:03,5' -and $t2.ToString('G', $fr) -eq '0:01:02:03,5000000' -and $t2.ToString('c', $fr) -eq '01:02:03.5000000')
}

Add-Check 'custom_format_escaping_rules_and_parseexact_custom' {
    $ic = $script:ic
    $tf = [timespan]::Parse('1.02:03:04.56789', $ic)
    $t5 = [timespan]::FromHours(5)
    $pe1 = [timespan]::ParseExact('02:03:04', 'c', $ic)
    $pe2 = [timespan]::ParseExact('2:3:4', 'c', $ic)
    $pe3 = [timespan]::ParseExact('02:03', 'hh\:mm', $ic)
    $eColon = Get-InnerFullName { $null = $tf.ToString('hh:mm') }
    $eDot = Get-InnerFullName { $null = $tf.ToString('d.hh\:mm') }
    $eDash = Get-InnerFullName { $null = $t5.ToString('hh-mm') }
    return ($tf.ToString('hh\:mm') -eq '02:03' -and $tf.ToString('d\.hh\:mm') -eq '1.02:03' -and $tf.ToString('mm\:ss\.fff') -eq '03:04.567' -and $tf.ToString('fff') -eq '567' -and $tf.ToString('FFFFFF') -eq '56789' -and $tf.ToString("hh'.'mm") -eq '02.03' -and $t5.ToString('%h') -eq '5' -and $t5.ToString('hh') -eq '05' -and $t5.ToString('hh\-mm') -eq '05-00' -and $pe1.ToString('c') -eq '02:03:04' -and $pe2.ToString('c') -eq '02:03:04' -and $pe3.ToString('c') -eq '02:03:00' -and $eColon -eq 'System.Management.Automation.MethodInvocationException>System.FormatException' -and $eDot.EndsWith('>System.FormatException') -and $eDash.EndsWith('>System.FormatException'))
}

Add-Check 'negative_components_duration_method_and_negation' {
    $ic = $script:ic
    $tn = [timespan]::Parse('-1.02:03:04', $ic)
    $small = [timespan]::FromTicks(-1)
    $dur = $tn.Duration()
    $neg = $tn.Negate()
    $umin = -$tn
    $dprop = $tn.Duration
    return ($tn.Days -eq -1 -and $tn.Hours -eq -2 -and $tn.Minutes -eq -3 -and $tn.Seconds -eq -4 -and $tn.Ticks -eq -937840000000 -and $tn.TotalSeconds -eq -93784 -and $tn.TotalMilliseconds -eq -93784000 -and $dur.Ticks -eq 937840000000 -and $dur.ToString('c') -eq '1.02:03:04' -and $neg.Ticks -eq 937840000000 -and $umin.Ticks -eq 937840000000 -and ($dprop -is [System.Management.Automation.PSMethod]) -and ($small.Days -eq 0) -and ($small.Hours -eq 0) -and ($small.Seconds -eq 0) -and ($small.Milliseconds -eq 0) -and $small.Ticks -eq -1 -and $small.ToString('c') -eq '-00:00:00.0000001' -and $small.TotalMilliseconds -eq -0.0001)
}

Add-Check 'add_subtract_methods_and_ps_operators_and_no_multiply' {
    $a = [timespan]::FromHours(2)
    $b = [timespan]::FromMinutes(30)
    $mAdd = $a.Add($b)
    $mSub = $a.Subtract($b)
    $oAdd = $a + $b
    $oSub = $a - $b
    $negB = -$b
    $mulMethod = [timespan].GetMethod('op_Multiply')
    $mulThrew = (Get-InnerFullName { $x = $a * 2 }) -ne 'NO_ERROR'
    return ($mAdd.ToString('c') -eq '02:30:00' -and $mSub.ToString('c') -eq '01:30:00' -and $oAdd.Ticks -eq $mAdd.Ticks -and $oSub.Ticks -eq $mSub.Ticks -and $negB.Ticks -eq -18000000000 -and ($a -gt $b) -and ($b -lt $a) -and ($a -eq [timespan]::FromMinutes(120)) -and ($a -ne $b) -and ($null -eq $mulMethod) -and $mulThrew)
}

if ($script:order.Count -ne 10) { throw "Expected 10 checks, got $($script:order.Count)" }
foreach ($k in $script:order) {
    $v = if ($script:results[$k]) { 'true' } else { 'false' }
    Write-Output "$k=$v"
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
ticks_constants_and_absent_microsecond_field_and_max_min=true
from_ticks_and_from_time_units_exact_ticks_and_totals=true
from_milliseconds_rounds_whole_ms_midpoint_away_from_zero=true
from_seconds_loses_sub_millisecond_precision_vs_fromticks=true
parse_days_hours_and_24_colon_string_becomes_days_hours_minutes=true
try_parse_ref_reset_on_failure_and_ref_binding_errors=true
standard_formats_c_g_and_upper_g_exact_and_culture=true
custom_format_escaping_rules_and_parseexact_custom=true
negative_components_duration_method_and_negation=true
add_subtract_methods_and_ps_operators_and_no_multiply=true
```

![PowerShell 5.1 TimeSpan 时间间隔：毫秒舍入、Ticks 换算与格式化转义陷阱实测 终端实测输出截图](/images/ps-timespan-parse-ticks-format-arithmetic-output.png)

基础脚本 10 个键全部为 true，按主题分组解释每个键验证到的具体数值：

- 常量、极值与精确工厂方法：`ticks_constants_and_absent_microsecond_field_and_max_min` 核对每毫秒 10000 tick、每秒 1000 万 tick、每天 8640 亿 tick，确认 .NET Framework 没有 `TicksPerMicrosecond` 字段，`MaxValue` 与 `MinValue` 的 `Ticks` 正好等于 `Int64` 上下界（9223372036854775807 与 -9223372036854775808）；`from_ticks_and_from_time_units_exact_ticks_and_totals` 验证 `FromTicks(1)` 的 `TotalSeconds` 精确等于 `0.0000001`、`TotalMilliseconds` 等于 `0.0001`，以及 `FromHours`、`FromMinutes`、`FromDays`、`FromSeconds(1.5)` 这些整数毫秒值的 `Ticks` 与显示完全精确。
- 毫秒舍入与亚毫秒丢失：`from_milliseconds_rounds_whole_ms_midpoint_away_from_zero` 固定了 `0.4` 舍到 0、`0.5` 与 `1.5` 分别进位到 10000 和 20000 tick、`2.5` 进位到 30000 tick（排除银行家舍入），负数 `-0.5` 与 `-2.5` 对称舍成 `-10000` 与 `-30000`；`from_seconds_loses_sub_millisecond_precision_vs_fromticks` 进一步证明 `FromSeconds` 也是整毫秒精度——1 微秒（0.000001 秒）与 60 微秒都得到 0 tick，0.0004999 秒舍到 0 而 0.0005 秒进位到 10000 tick，0.0014999 秒是 1 毫秒而 0.0015 秒是 2 毫秒，只有 `FromTicks(600)` 能精确得到 600 tick。
- 解析与 `[ref]` 绑定：`parse_days_hours_and_24_colon_string_becomes_days_hours_minutes` 把 `10:20:30`（10 小时）、`23:59:59`（23 小时）与 `24:00:00`（24 天）、`24:00:01`（24 天 1 分）、`25:00:00`（25 天）放在同一断言里对比，并验证四段 `1:02:03:04` 为 1 天 2 小时；`try_parse_ref_reset_on_failure_and_ref_binding_errors` 验证 `TryParse` 失败把预置 9 小时的变量清零、带前后空白的字符串在 InvariantCulture 下正常解析、`[ref]` 指向普通整数变量成功替换为 TimeSpan，以及三类错误的精确异常类型名（无类型 `$null` 引用抛 `MethodException`、字符串变量引用内层为 `PSInvalidCastException`、直接把 `$null` 赋给强类型 TimeSpan 变量抛 `ArgumentTransformationMetadataException`）。
- 格式化与负数与运算：`standard_formats_c_g_and_upper_g_exact_and_culture` 对比含小数、负数和小于 1 秒负数的 `c`/`g`/`G` 字符串，并用 `fr-FR` 文化证明 `g` 的小数点变逗号而 `c` 保持点号不变；`custom_format_escaping_rules_and_parseexact_custom` 验证 `\:`、`\.` 转义、单引号包字面量、`fff` 与 `FFFFFF`（去尾零）和 `%h` 的区别，未转义 `: . -` 的内层 `FormatException`，以及 `ParseExact` 的 `c` 可接受 `2:3:4` 但自定义 `hh\:mm` 缺秒默认补 0；`negative_components_duration_method_and_negation` 核对 `-1.02:03:04` 的分量 `-1/-2/-3/-4`、`TotalSeconds` 精确为 `-93784`、`.Duration()` 得正 TimeSpan 而 `.Duration` 无括号是 `PSMethod` 对象、`-1 tick` 各分量截断为 0 但 `Ticks` 为 `-1`；`add_subtract_methods_and_ps_operators_and_no_multiply` 证明 `Add`/`Subtract` 方法与 `+`/`-` 运算符结果一致、单目负号可用、比较运算符可用，而 `op_Multiply` 方法不存在、乘 2 会抛异常。

## 常见报错与排查对照

PowerShell 调用 .NET 方法时会先经过 PowerShell 的参数绑定器与异常包装层：你看到的报错类型常常是外层 `MethodInvocationException` 或 `MethodException`，真正的 .NET 原因藏在 `InnerException` 或重载签名里。下表按此给出定位路径：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `TryParse` 报找不到匹配的方法重载（或参数 2 无法转换） | 输出变量没预初始化成 `[timespan]` 类型（例如变量赋成 `$null` 后直接传 `[ref]`），或误把三参数 `TryParseExact` 当两参数调用 | 先把 `$t` 设为 TimeSpan 零值再传 `[ref]$t`；`TryParseExact` 显式传满四个参数并带上 `InvariantCulture` |
| `ToString("hh:mm")` 报 `FormatException`（外层是方法调用异常） | 自定义格式串里冒号未转义被当标准分隔符处理，或误用了不存在的单字符标准格式 | PowerShell 里用单引号字符串写 `hh\:mm`，冒号与点都加反斜杠或包在单引号字面量里 |
| `$ts.Duration` 拼进字符串或比较结果异常 | 漏写括号访问到的是 `PSMethod` 方法描述对象而非返回值 | 取绝对值必须写 `$ts.Duration()`（或 `-$ts` 负号取反，但 MinValue 会溢出） |
| `FromSeconds` 计算微秒延时得到 `Ticks` 为 0 | .NET Framework 的 `FromSeconds` 内部先按毫秒四舍五入再转 tick，小于 0.5 毫秒的值全部归零 | 微秒或百纳秒级精度改用 `FromTicks([int64]($us * 10))` 按微秒乘 10 计算 |
| 自定义格式传入非固定文化服务器后小数分隔符变了 | 误用了 `g` 或 `G` 格式（它们随 `CultureInfo` 使用本地小数分隔符），或 `Parse` 单参数用了当前线程文化 | 统一显式指定 `InvariantCulture` 解析，并用 `ToString("c")` 做持久化字符串 |
| 把 `[timespan]` 类型赋给变量后点号取常量返回空 | PowerShell 5.1 对 `[type]` 变量点号访问静态常量字段不会解析该字段（点号拿到的是 Type 对象属性） | 改用静态成员专用语法 `[timespan]::TicksPerSecond` 或调用 `$t.GetField("TicksPerSecond").GetValue($null)` |

## 进阶实测：溢出异常分类、重载签名矩阵与类型转换边界

进阶脚本聚焦基础篇没展开的类型系统与极值边界：解析时「格式不对」与「数值越界」分别抛 `FormatException` 还是 `OverflowException`、临时切换线程 `CurrentCulture` 验证 `Parse` 单参数确实跟随当前文化且用 `finally` 恢复原文化、`ParseExact`/`TryParseExact` 的公开重载数量与参数类型矩阵、`TimeSpanStyles.AssumeNegative` 为什么对标准格式 `c` 无效、整数字符串与浮点数强转 `[timespan]` 的截然不同结果，以及 `MaxValue`/`MinValue` 邻域加减和 `Duration` 的溢出边界。

脚本全程只调用 `[timespan]` 自身成员与反射元数据接口（`GetMethods`、`GetField`），每个预期抛错的调用都放进带 `try/catch` 的辅助函数里只取异常类型全名比较，不往控制台输出任何本地化错误文本。修改 `CurrentCulture` 的检查在 `try/finally` 中恢复原文化对象，避免影响后续检查项。

```powershell
$ErrorActionPreference = 'Stop'

$script:order = New-Object System.Collections.Generic.List[string]
$script:results = @{}
$script:ic = [System.Globalization.CultureInfo]::InvariantCulture

function Add-Check {
    param([string]$Name, [scriptblock]$Body)
    try {
        $res = @(& $Body)
        $ok = ($res.Count -eq 1 -and [bool]$res[0])
    } catch {
        $ok = $false
    }
    $script:order.Add($Name)
    $script:results[$Name] = $ok
}

function Get-InnerFullName([scriptblock]$sb) {
    try {
        $null = & $sb
        return 'NO_ERROR'
    } catch {
        $e = $_.Exception
        if ($null -ne $e.InnerException) {
            return ($e.GetType().FullName + '>' + $e.InnerException.GetType().FullName)
        }
        return $e.GetType().FullName
    }
}

Add-Check 'parse_and_parseexact_overflow_vs_format_exception_kinds' {
    $ic = $script:ic
    $e1 = Get-InnerFullName { $null = [timespan]::Parse('23:59:60', $ic) }
    $e2 = Get-InnerFullName { $null = [timespan]::ParseExact('25:00:00', 'hh\:mm\:ss', $ic) }
    $e3 = Get-InnerFullName { $null = [timespan]::ParseExact('2:3', 'hh\:mm\:ss', $ic) }
    $e4 = Get-InnerFullName { $null = [timespan]::Parse('abc', $ic) }
    $e5 = Get-InnerFullName { $null = [timespan]::Parse('10675199.02:48:05.4775808', $ic) }
    $maxT = [timespan]::Parse('10675199.02:48:05.4775807', $ic)
    return ($e1.EndsWith('>System.OverflowException') -and $e2.EndsWith('>System.OverflowException') -and $e3.EndsWith('>System.FormatException') -and $e4.EndsWith('>System.FormatException') -and $e5.EndsWith('>System.OverflowException') -and $maxT.Ticks -eq [int64]::MaxValue -and $maxT -eq [timespan]::MaxValue)
}

Add-Check 'parse_current_culture_1arg_vs_invariantculture_and_restore' {
    $ic = $script:ic
    $fr = [System.Globalization.CultureInfo]::GetCultureInfo('fr-FR')
    $oldC = [System.Threading.Thread]::CurrentThread.CurrentCulture
    $okInner = $false
    $restoredOk = $false
    try {
        [System.Threading.Thread]::CurrentThread.CurrentCulture = $fr
        $tCur = [timespan]::Parse('00:00:01,5')
        $tInvDot = [timespan]::Parse('00:00:01.5', $ic)
        $eInvComma = Get-InnerFullName { $null = [timespan]::Parse('00:00:01,5', $ic) }
        $tExplicitFr = [timespan]::Parse('00:00:01,5', $fr)
        $okInner = ($tCur.Ticks -eq 15000000 -and $tInvDot.Ticks -eq 15000000 -and $tExplicitFr.Ticks -eq 15000000 -and $eInvComma.EndsWith('>System.FormatException'))
    } finally {
        [System.Threading.Thread]::CurrentThread.CurrentCulture = $oldC
    }
    $restoredOk = ([System.Threading.Thread]::CurrentThread.CurrentCulture.Name -eq $oldC.Name)
    return ($okInner -and $restoredOk)
}

Add-Check 'parseexact_tryparseexact_overload_matrix_and_null_provider' {
    $ic = $script:ic
    $peMethods = @([timespan].GetMethods() | Where-Object { $_.Name -eq 'ParseExact' })
    $tpeMethods = @([timespan].GetMethods() | Where-Object { $_.Name -eq 'TryParseExact' })
    $pMethods = @([timespan].GetMethods() | Where-Object { $_.Name -eq 'Parse' })
    $tpMethods = @([timespan].GetMethods() | Where-Object { $_.Name -eq 'TryParse' })
    $pe2Arg = @($peMethods | Where-Object { $_.GetParameters().Count -eq 2 }).Count
    $tpe3Arg = @($tpeMethods | Where-Object { $_.GetParameters().Count -eq 3 }).Count
    $pe3Sig = @($peMethods | Where-Object { ($_.GetParameters().Count -eq 3) -and ($_.GetParameters()[1].ParameterType.Name -eq 'String') }).Count
    $peArrSig = @($peMethods | Where-Object { ($_.GetParameters().Count -eq 3) -and ($_.GetParameters()[1].ParameterType.Name -eq 'String[]') }).Count
    $ePe2 = Get-InnerFullName { $null = [timespan]::ParseExact('02:03:04', 'c') }
    $eTpe3 = Get-InnerFullName { $x = [timespan]::Zero; $null = [timespan]::TryParseExact('02:03:04', 'c', [ref]$x) }
    $tNullP = [timespan]::ParseExact('02:03:04', 'c', $null)
    $tArr = [timespan]::ParseExact('02:03:04', [string[]]@('hh\:mm', 'hh\:mm\:ss'), $ic)
    return ($peMethods.Count -eq 4 -and $tpeMethods.Count -eq 4 -and $pMethods.Count -eq 2 -and $tpMethods.Count -eq 2 -and $pe2Arg -eq 0 -and $tpe3Arg -eq 0 -and $pe3Sig -eq 1 -and $peArrSig -eq 1 -and $ePe2 -eq 'System.Management.Automation.MethodException' -and $eTpe3 -eq 'System.Management.Automation.MethodException' -and $tNullP.Ticks -eq 73840000000 -and $tArr.ToString('c') -eq '02:03:04')
}

Add-Check 'timespanstyles_assume_negative_only_for_custom_without_sign' {
    $ic = $script:ic
    $tStdC = [timespan]::ParseExact('02:03:04', 'c', $ic, [System.Globalization.TimeSpanStyles]::AssumeNegative)
    $tCustom = [timespan]::ParseExact('02:03:04', 'hh\:mm\:ss', $ic, [System.Globalization.TimeSpanStyles]::AssumeNegative)
    return ($tStdC.Ticks -eq 73840000000 -and $tStdC.ToString('c') -eq '02:03:04' -and $tCustom.Ticks -eq -73840000000 -and $tCustom.ToString('c') -eq '-02:03:04' -and [System.Globalization.TimeSpanStyles].FullName -eq 'System.Globalization.TimeSpanStyles')
}

Add-Check 'cast_int_is_ticks_string_cast_is_parse_double_fraction_fails' {
    $i5 = [timespan]5
    $iSec = [timespan]10000000
    $s5 = [timespan]'5'
    $s1h = [timespan]'01:00:00'
    [timespan]$tz = 0
    $e15 = Get-InnerFullName { $x = [timespan]1.5 }
    $e25 = Get-InnerFullName { $x = [timespan]2.5 }
    return ($i5.Ticks -eq 5 -and $i5.ToString('c') -eq '00:00:00.0000005' -and $iSec.ToString('c') -eq '00:00:01' -and $s5.Days -eq 5 -and $s5.ToString('c') -eq '5.00:00:00' -and $s1h.Ticks -eq 36000000000 -and $tz.Ticks -eq 0 -and $e15 -eq 'System.Management.Automation.RuntimeException>System.Management.Automation.PSInvalidCastException' -and $e25 -eq 'System.Management.Automation.RuntimeException>System.Management.Automation.PSInvalidCastException')
}

Add-Check 'tryparse_and_tryparseexact_reset_prefilled_nonzero_and_culture_false' {
    $ic = $script:ic
    $fr = [System.Globalization.CultureInfo]::GetCultureInfo('fr-FR')
    $x1 = [timespan]::FromHours(3)
    $ok1 = [timespan]::TryParseExact('bad', 'c', $ic, [ref]$x1)
    $x2 = [timespan]::FromHours(4)
    $ok2 = [timespan]::TryParseExact('2:03:04', 'hh\:mm\:ss', $ic, [ref]$x2)
    $x3 = [timespan]::Zero
    $ok3 = [timespan]::TryParseExact('1.02:03:04.5', 'c', $ic, [ref]$x3)
    $y1 = [timespan]::FromMinutes(7)
    $okY1 = [timespan]::TryParse('00:00:01,5', $ic, [ref]$y1)
    $y2 = [timespan]::Zero
    $okY2 = [timespan]::TryParse('00:00:01,5', $fr, [ref]$y2)
    return ((-not $ok1) -and $x1.Ticks -eq 0 -and (-not $ok2) -and $x2.Ticks -eq 0 -and $ok3 -and $x3.ToString('c') -eq '1.02:03:04.5000000' -and (-not $okY1) -and $y1.Ticks -eq 0 -and $okY2 -and $y2.Ticks -eq 15000000)
}

Add-Check 'negative_zero_normalization_and_negative_colon_forms' {
    $ic = $script:ic
    $z1 = [timespan]::Parse('-0.00:00:00', $ic)
    $z2 = [timespan]::Parse('-00:00:00', $ic)
    $n1 = [timespan]::Parse('-00:00:01', $ic)
    $n2 = [timespan]::Parse('-1:00:00', $ic)
    $n3 = [timespan]::Parse('-25:00:00', $ic)
    return ($z1.Ticks -eq 0 -and $z1.ToString('c') -eq '00:00:00' -and $z2.Ticks -eq 0 -and $z2.ToString('c') -eq '00:00:00' -and $n1.Ticks -eq -10000000 -and $n1.ToString('c') -eq '-00:00:01' -and $n1.Days -eq 0 -and $n1.Hours -eq 0 -and $n2.Ticks -eq -36000000000 -and $n2.ToString('c') -eq '-01:00:00' -and $n3.Ticks -eq -21600000000000 -and $n3.Days -eq -25 -and $n3.ToString('c') -eq '-25.00:00:00')
}

Add-Check 'single_char_formats_h_d_invalid_and_std_c_g_t_valid' {
    $ic = $script:ic
    $t = [timespan]::FromHours(5) + [timespan]::FromMinutes(4)
    $eh = Get-InnerFullName { $null = $t.ToString('h') }
    $ed = Get-InnerFullName { $null = $t.ToString('d') }
    $tval = $t.ToString('t')
    $p1 = $t.ToString('%h')
    $l1 = $t.ToString("'h='hh")
    $l2 = $t.ToString("hh'h 'mm'm'")
    return ($eh.EndsWith('>System.FormatException') -and $ed.EndsWith('>System.FormatException') -and $tval -eq '05:04:00' -and $p1 -eq '5' -and $l1 -eq 'h=05' -and $l2 -eq '05h 04m' -and $t.ToString('c') -eq '05:04:00' -and $t.ToString('g') -eq '5:04:00' -and $t.ToString('G') -eq '0:05:04:00.0000000')
}

Add-Check 'duration_near_minvalue_and_max_min_add_subtract_boundaries' {
    $nearMin = [timespan]::FromTicks(-9223372036854775807)
    $maxV = [timespan]::MaxValue
    $minV = [timespan]::MinValue
    $one = [timespan]::FromTicks(1)
    $dNear = $nearMin.Duration()
    $maxMinusOne = $maxV.Subtract($one)
    $minPlusOne = $minV.Add($one)
    $maxSelfSub = $maxV.Subtract($maxV)
    $eMaxAdd = Get-InnerFullName { $null = $maxV.Add($one) }
    $eMinSub = Get-InnerFullName { $null = $minV.Subtract($one) }
    return ($dNear.Ticks -eq 9223372036854775807 -and $maxMinusOne.Ticks -eq 9223372036854775806 -and $minPlusOne.Ticks -eq -9223372036854775807 -and $maxSelfSub.Ticks -eq 0 -and $maxSelfSub -eq [timespan]::Zero -and $eMaxAdd.EndsWith('>System.OverflowException') -and $eMinSub.EndsWith('>System.OverflowException'))
}

Add-Check 'compare_compareto_totaldays_binary_exact_and_constant_ratios' {
    $h1 = [timespan]::FromHours(1)
    $h2 = [timespan]::FromHours(2)
    $c1 = [timespan]::Compare($h1, $h2)
    $c2 = [timespan]::Compare($h2, $h1)
    $c3 = [timespan]::Compare($h1, [timespan]::FromMinutes(60))
    $ci1 = $h1.CompareTo($h2)
    $td90 = [timespan]::FromMinutes(90).TotalDays
    $ratioOk = ([timespan]::TicksPerMinute -eq [timespan]::TicksPerSecond * 60 -and [timespan]::TicksPerHour -eq [timespan]::TicksPerMinute * 60 -and [timespan]::TicksPerDay -eq [timespan]::TicksPerHour * 24 -and [timespan]::TicksPerSecond -eq [timespan]::TicksPerMillisecond * 1000)
    $fsExtra = [timespan]::FromSeconds(3723.5005).Ticks
    $dNearMax = [math]::Abs([timespan]::MaxValue.TotalDays - (9223372036854775807.0 / 864000000000.0)) -lt 0.000001
    return ($c1 -eq -1 -and $c2 -eq 1 -and $c3 -eq 0 -and $ci1 -eq -1 -and $td90 -eq 0.0625 -and $ratioOk -and $fsExtra -eq 37235010000 -and $dNearMax -and [timespan]::FromMinutes(90).TotalHours -eq 1.5)
}

if ($script:order.Count -ne 10) { throw "Expected 10 checks, got $($script:order.Count)" }
foreach ($k in $script:order) {
    $v = if ($script:results[$k]) { 'true' } else { 'false' }
    Write-Output "$k=$v"
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
parse_and_parseexact_overflow_vs_format_exception_kinds=true
parse_current_culture_1arg_vs_invariantculture_and_restore=true
parseexact_tryparseexact_overload_matrix_and_null_provider=true
timespanstyles_assume_negative_only_for_custom_without_sign=true
cast_int_is_ticks_string_cast_is_parse_double_fraction_fails=true
tryparse_and_tryparseexact_reset_prefilled_nonzero_and_culture_false=true
negative_zero_normalization_and_negative_colon_forms=true
single_char_formats_h_d_invalid_and_std_c_g_t_valid=true
duration_near_minvalue_and_max_min_add_subtract_boundaries=true
compare_compareto_totaldays_binary_exact_and_constant_ratios=true
```

进阶 10 项全部返回 true，对应的精确数值与源码机制如下：

- 异常分类与文化恢复：`parse_and_parseexact_overflow_vs_format_exception_kinds` 验证秒数写 60（`23:59:60`）、自定义 `hh` 写 25、超出 `MaxValue` 一 tick 的 `10675199.02:48:05.4775808` 都导致内部异常为 `OverflowException`（因为数值可识别但超出范围），而格式结构不合法（`abc` 或 `hh` 只给 `2:3` 这种 1 位小时）才是 `FormatException`；同时确认最大值字符串 `10675199.02:48:05.4775807` 正好解析成 `MaxValue`（Ticks 为 `9223372036854775807`）；`parse_current_culture_1arg_vs_invariantculture_and_restore` 把线程 `CurrentCulture` 临时设为 `fr-FR` 后证明单参数 `Parse("00:00:01,5")` 得到 15000000 tick（1.5 秒），而显式传 InvariantCulture 解析同一个带逗号字符串却抛 `FormatException`，`finally` 恢复后 `CurrentCulture.Name` 与原值完全一致。
- 重载矩阵与 `TimeSpanStyles`：`parseexact_tryparseexact_overload_matrix_and_null_provider` 用反射清点出本机 `ParseExact` 恰好 4 个重载（2 参数重载数为 0，3 参数中第二参数为 `String` 和 `String[]` 的各 1 个），`TryParseExact` 4 个重载（3 参数重载数为 0），`Parse` 与 `TryParse` 各 2 个重载——所以 `ParseExact("...", "c")` 和 3 参数 `TryParseExact` 都直接抛 `MethodException`；而三参数 `ParseExact(input, format, null)` 中 `$null` 传给 `IFormatProvider` 不会歧义报错（正常解析为 73840000000 tick），`String[]` 候选格式数组也能正常匹配；`timespanstyles_assume_negative_only_for_custom_without_sign` 揭示一个反直觉细节：给格式为 `c` 的输入传 `AssumeNegative` 得到的仍是正数（Ticks 为正的 73840000000），因为 `c` 标准格式本身包含可选符号位，而自定义格式 `hh\:mm\:ss` 不含符号位时才会应用假定负号得到 `-02:03:04`（Ticks 为 -73840000000）。
- 强转 `[timespan]` 与 `TryParse` 重置规则：`cast_int_is_ticks_string_cast_is_parse_double_fraction_fails` 实测把整数 `5` 强转成 `[timespan]` 走的是 tick 数构造器得到 5 tick（`c` 为 `00:00:00.0000005`，1000 万才是 1 秒），而把字符串 `"5"` 强转走 `TimeSpan.Parse` 得到的是 5 天（`5.00:00:00`），把非整数浮点 `1.5`、`2.5` 强转成 `[timespan]` 会抛内层为 `PSInvalidCastException` 的 `RuntimeException`，给强类型变量赋整数 0 得到零值；`tryparse_and_tryparseexact_reset_prefilled_nonzero_and_culture_false` 补充证明预填 3 小时或 4 小时的变量解析失败后 `Ticks` 一律被重置为 0（包括格式宽度不匹配），法语小数逗号在 `TryParse` 传 InvariantCulture 时只返回 False 不抛异常、传 `fr-FR` 时返回 True 并给出 15000000 tick。
- 负号规范化、单字符格式与极值算术：`negative_zero_normalization_and_negative_colon_forms` 确认 `-0.00:00:00` 的负号会被规范化丢掉（Ticks 为 0，`c` 输出 `00:00:00` 不带负号），`-1:00:00` 解析为负 1 小时（`-01:00:00`），`-25:00:00` 同样走「负 25 天」规则；`single_char_formats_h_d_invalid_and_std_c_g_t_valid` 验证单字符 `h` 和 `d` 抛内层 `FormatException`（不是 TimeSpan 标准格式），而 `t` 在本机 .NET Framework 上可用并输出 `05:04:00`，引号包裹的字面量格式分别输出小写字母 h 紧跟等号加 05 以及 05h 04m 的文本；`duration_near_minvalue_and_max_min_add_subtract_boundaries` 验证只有精确的 `MinValue` 取绝对值/取反会溢出，比它大 1 tick 的 `-9223372036854775807` 调 `Duration()` 能得到 `MaxValue`，`MinValue.Subtract(1 tick)` 与 `MaxValue.Add(1 tick)` 的内层异常都是 `OverflowException`；`compare_compareto_totaldays_binary_exact_and_constant_ratios` 验证静态 `[timespan]::Compare` 与实例 `CompareTo` 返回 `-1/0/1`、90 分钟的 `TotalDays` 因二进制可精确表示而严格等于 `0.0625`、各 `TicksPer*` 比例严格成倍数，以及 `FromSeconds(3723.5005)` 再次证明 0.5 毫秒中点进位到 3723501 毫秒（Ticks 为 37235010000）。

## 注意事项与适用边界

- 本文所有关于 `FromSeconds` 与 `FromMilliseconds` 亚毫秒舍入归零的结论都针对 Windows PowerShell 5.1 所依赖的 .NET Framework 4.x 实现；在 PowerShell 7+（基于现代 .NET）中这些工厂方法已改为更高的 tick 级精度舍入行为，如果你的脚本同时跑在 5.1 和 7 两套环境里，涉及亚毫秒数值时请统一使用 `FromTicks` 以保证跨版本一致。
- 在 PowerShell 中给 `[timespan]` 变量赋值或传参时留意 `$null` 的特殊规则：直接把 `$null` 赋给显式声明为 `[timespan]` 的变量会抛类型转换异常（值类型不可为 null），但把 `$null` 作为第三个参数 `IFormatProvider` 传给三参数 `ParseExact` 却能绑定成功并使用当前区域文化；团队脚本建议一律显式传 `InvariantCulture`，不依赖 `$null` 的隐式文化回退。
- 解析外部配置的时长字符串时，`Parse` 接受的格式非常多变（包括天小时冒号混排、空格、逗号小数点等），不适合做严格的配置 Schema 校验；要求固定格式时应使用 `ParseExact` 配合明确的自定义格式数组与 `InvariantCulture`，并检查解析结果的 `TotalHours` 是否落在业务允许范围。
- 对 `TimeSpan` 做算术运算时注意方法返回的是新实例（`TimeSpan` 是不可变值类型），调用 `.Add` 方法若不用变量接住或显式丢弃返回值，原变量 `$a` 本身不会发生任何改变；同时乘法没有 `op_Multiply` 运算符重载，需要按比例缩放时请换算成 `TotalSeconds` 或 `Ticks` 计算后再用 `FromSeconds` 或 `FromTicks` 构造。
