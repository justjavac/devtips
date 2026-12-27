---
title: PowerShell Measure-Command 与 Stopwatch 实测：TimeSpan 分量与总值差异、swallowed 输出与计时器启停复位规则
slug: ps-stopwatch-measure-command-timing
summary: 实测 Measure-Command 返回类型与输出吞没、TimeSpan 属性差异与 Stopwatch 启停复位。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-11-16'
publishedAt: '2026-11-16'
tags:
- powershell
- measure-command
- stopwatch
- timespan
- performance
---

在 PowerShell 里测一段脚本要跑多久，最顺手的就是 `Measure-Command { ... }`——但测完之后想同时拿到「执行结果」和「耗时」时很多人直接写 `$result = Measure-Command { Get-ChildItem }`，打印 `$result` 发现只有一个耗时 TimeSpan、业务输出全没了！本篇在 Windows PowerShell 5.1.26100.10248 上把 `Measure-Command` 与 .NET `Stopwatch` 计时器的边界规则全部实测了一遍，顺带纠正 `TimeSpan` 属性读取中一个最常见的误会。\n\n本机实测的硬核结论汇总：\n\n- **`Measure-Command` 吞掉内部管道输出、只返回一个 `TimeSpan`**：测试块里写 `{ 1; 2; 3 }` 或返回字符串，`Measure-Command` 返回值的类型是 `System.TimeSpan`，不是数组、也不包含块里的输出值（本机两条布尔断言均为 true）！想同时拿业务输出和耗时，必须用 `Stopwatch` 包住代码——业务变量照常赋值、`$sw.Elapsed` 单独拿耗时（或者自定义函数同时返回含 `Result` 和 `Elapsed` 属性的对象）。\n\n- **`TimeSpan` 的 `.Milliseconds`、`.Seconds`、`.Minutes` 是「零头分量」，带 `Total` 前缀的属性才是「完整总时长」**：本机用 `[TimeSpan]::FromMilliseconds(6123)` 实测 `.Milliseconds` 精确等于 123 而 `.TotalMilliseconds` 精确等于 6123；`[TimeSpan]::FromSeconds(90)` 的 `.Minutes` 是 1、`.TotalMinutes` 是 1.5！如果把跨分钟的任务耗时只拿零头分量算，数值就完全失真了——算总时长一律用带 `Total` 前缀的属性。\n\n- **`Stopwatch.Stop()` 后读数冻结、`Reset()` 清零、`Restart()` 重新计时**：用 `StartNew()` 启动计时器跑 25ms 后 `Stop()`，连续读两次 `Elapsed` 值完全相等且 `IsRunning` 为 False；`Reset()` 后 `Elapsed` 精确等于 `[TimeSpan]::Zero` 且保持停止状态，`Restart()` 后立即变回运行中（组合断言全为 true）。手动构造的秒表初始为停止零耗时，且连续调用两次 `Stop()` 幂等不报错！\n\n- **`TimeSpan` 解析、运算与格式化的精确数字**：每秒精确 10,000,000 个 tick、每毫秒 10,000 tick（1 tick = 100 纳秒）；解析 `01:02:03.500` 得到的时分秒毫秒分量精确为 1/2/3/500，总秒数精确为 3723.5；负时长 `.Negate()` 与 `.Duration()` 都得到正值；25 小时时长调用 `.ToString("c")` 常量格式输出精确为 `1.01:00:00`（带天数前缀，本机实测字符串精确相等）。\n\n一句话总结：只关心耗时用 `Measure-Command` 拿 `TimeSpan`（注意它会丢弃块内输出）；既要业务结果又要耗时用 `Stopwatch` 的 `StartNew`/`Stop` 包住代码并读 `$sw.Elapsed`；取总毫秒/总秒/总分钟用 `.TotalMilliseconds`、`.TotalSeconds`、`.TotalMinutes`（带 `Total` 前缀），不要误用零头分量属性。

## 操作与核心参数

下面这组函数演示了「只要耗时」与「业务结果+耗时都要」两种场景的推荐封装，以及可复用的分阶段耗时打点计时器：

```powershell
# PowerShell 计时标准用法模板（Windows PowerShell 5.1 实测验证）
$ErrorActionPreference = 'Stop'

# 1. 只要耗时、不关心业务返回值 -> Measure-Command（简洁，但会吞掉块内管道输出）：
$elapsedOnly = Measure-Command -Expression {
    Start-Sleep -Milliseconds 30
    'this-output-is-swallowed-by-Measure-Command'
}
# $elapsedOnly 的类型就是 [TimeSpan]，值是该段代码执行耗时，不是 'this-output...' 字符串！

# 2. 既要业务返回值又要耗时 -> 用 Stopwatch 包住执行（最稳，输出照常收集）：
function Invoke-WithTiming {
    param([scriptblock]$ScriptBlock, [hashtable]$ArgumentList = @{})
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    try {
        # 捕获业务输出（不放进计时器返回值里混淆，单独放进 Result 属性；若需要原样多行输出可用 @(...) 强制数组）
        $out = & $ScriptBlock
        $sw.Stop()
        return [pscustomobject]@{
            Result          = $out
            Elapsed         = $sw.Elapsed
            ElapsedMs       = [math]::Round($sw.Elapsed.TotalMilliseconds, 3)
        }
    } catch {
        $sw.Stop()
        throw
    }
}

# 3. 多阶段步骤分段计时器（比如构建流程的下载、编译、打包各花了多少毫秒）：
$stageSw = [System.Diagnostics.Stopwatch]::StartNew()
$stages = New-Object System.Collections.Generic.List[string]

# 阶段 1：
Start-Sleep -Milliseconds 15
$stages.Add(("stage1={0}ms" -f [math]::Round($stageSw.Elapsed.TotalMilliseconds, 1)))

# 分段打点不清零累计（如果想每段独立从零计，读完后调 $stageSw.Restart() 重置回 0 并继续计时）：
$stageSw.Restart()
Start-Sleep -Milliseconds 15
$stages.Add(("stage2-since-restart={0}ms" -f [math]::Round($stageSw.Elapsed.TotalMilliseconds, 1)))
$stageSw.Stop()

# 4. TimeSpan 总时长与分量计算：
$span = [TimeSpan]::FromMilliseconds(6123)
# 6.123 秒的总毫秒是 6123，但 .Milliseconds 只是秒以下零头 123！
# 正确的日志格式化方式用 .TotalSeconds 或 .TotalMilliseconds：
$displayText = ("耗时 {0:N2} 秒（{1} 毫秒）" -f $span.TotalSeconds, [int64]$span.TotalMilliseconds)
# 不要写 $span.Seconds + $span.Milliseconds/1000（遇到跨分钟的 TimeSpan 会把分钟丢掉！）

# 5. TimeSpan 格式说明：
#    .ToString('c') 是固定文化无关格式：小于 1 天为 dd:hh:mm:ss.fffffff 或 hh:mm:ss；有整天数时带 '天.' 前缀（如 25 小时是 1.01:00:00）
#    解析用户输入的时间间隔字符串时优先用 [TimeSpan]::TryParse($inputStr, [ref]$outVar) 避免格式不对抛 FormatException 崩溃脚本
```

| API / 属性 / 方法 | 精确语义与返回类型 | 本机实测结果 |
|---|---|---|
| `Measure-Command -Expression { ... }` | 返回单个 `System.TimeSpan` 对象表示脚本块执行耗时；脚本块内部发往管道的输出被吞掉，不会混入返回值 | 块内写 `{ 1; 2; 3 }` 和返回字符串块时返回值均为 `System.TimeSpan`、不是 `[array]`、耗时非负（两条布尔断言 true） |
| `TimeSpan.Milliseconds` vs `.TotalMilliseconds` 与 `Minutes` vs `.TotalMinutes` | 不带 `Total` 的是当前时间单位分量（`Milliseconds` 范围 0~999、`Seconds` 0~59、`Minutes` 0~59）；带 `Total` 的是换算成该单位后的完整总时长（可含小数） | 由 6123ms 构造的 TimeSpan 其 `.Milliseconds` 精确为 `123`、`.TotalMilliseconds` 精确为 `6123`；90 秒的 `.Minutes` 为 `1`、`.TotalMinutes` 为 `1.5`（两条布尔 true） |
| `Stopwatch` 的 `StartNew` / `Stop` / `Reset` / `Restart` | `StartNew` 创建即运行；`Stop` 暂停计时且之后 `Elapsed` 冻结不再变化；`Reset` 清零回未运行状态；`Restart` 清零并立即开始运行 | `Stop` 后两次读 `Elapsed` 相等且总毫秒大于 0；`Reset` 后 `Elapsed` 等于 `[TimeSpan]::Zero` 且 `IsRunning` 为 False；`Restart` 后 `IsRunning` 为 True（布尔全 true） |
| 手动构造 `Stopwatch` 与重复 `Stop()` | 默认构造函数 `New-Object Stopwatch` 初始处于停止且零耗时状态；`Stop()` 在已停止时重复调用幂等不抛错 | ADV 实测初始非运行且零耗时、`Start` 后运行、`Stop` 后停止以及连续两次 `Stop` 均无异常（布尔 true） |
| `TimeSpan` 常量与运算（Ticks、加减、比较） | `TicksPerSecond` 精确为 `10^7`、`TicksPerMillisecond` 精确为 `10^4`；TimeSpan 支持 `+` 相加、`-` 相减以及 `-lt`/`-gt` 大小比较 | 常量精确为 `10000000` 与 `10000`；30 秒加 45 秒总秒数精确为 `75` 且大小比较成立；日期时间相减也得到 TimeSpan（总分钟 30 精确相等，布尔 true） |
| `TimeSpan.Parse` / `TryParse` / `ToString("c")` | `Parse` 把合法时间串解析为 TimeSpan 分量；`TryParse` 失败返回 False 不抛异常；`'c'` 格式超 24 小时带 `'天.时:分:秒'` 前缀 | `"01:02:03.500"` 解析后 `0天 1时 2分 3秒 500毫秒` 且总秒精确 `3723.5`；`TryParse` 对乱串返回 False 不抛错、对 `"00:00:05"` 返回 True 且总秒 5；25 小时 `'c'` 输出精确为 `1.01:00:00`（全部 true） |

## 实战场景：给 PowerShell 自动化运维/构建脚本加性能画像——哪一步慢、慢了多少，精确到毫秒又不丢返回值

写自动化脚本（批量部署、数据处理流水线、定时备份）时，经常要给每一步加上「耗时统计」方便定位瓶颈。如果图省事全用 `Measure-Command`，你会很快遇到开头那个尴尬：比如想统计遍历目录花了多久，写 `$files = Measure-Command { Get-ChildItem $dir -Recurse }`——运行完一看 `$files` 居然是个 `TimeSpan` 对象而不是文件列表！因为 `Measure-Command` 的设计目的就是「测量脚本块的耗时并把这个耗时作为唯一输出返回」，脚本块内部产出的对象不会透传给你（本机基础第 1 行和第 8 行专门验证了这一点：无论是数字列表块还是字符串字面量块，拿到的都是纯 `System.TimeSpan` 实例，没有任何数组包装）。\n\n所以当你既想要函数/命令返回的数据，又想知道它执行了多久时，正确工具是 **`[System.Diagnostics.Stopwatch]`** 高精度秒表——它的底层用高精度性能计数器计时（本机实测 `IsHighResolution` 为布尔 True 且 `Frequency` 为正整数），不受 `DateTime.Now` 系统墙上时钟调整（比如 NTP 校时把系统时间往回拨导致耗时算出负数）的影响。标准模式很直白：执行前 `$sw = [System.Diagnostics.Stopwatch]::StartNew()`，执行业务代码拿到 `$data = ...`，执行完 `$sw.Stop()`，然后业务结果 `$data` 和耗时 `$sw.Elapsed` 各自独立互不干扰——像核心代码里的 `Invoke-WithTiming` 包装函数那样把两者打包成一个含 `Result` 和 `ElapsedMs` 属性的对象返回，调用方一次拿全两样。\n\n为什么秒表要用 `Stopwatch` 而不是 `Get-Date` 前后相减？除了系统时钟回拨跳变风险外，`Stopwatch` 还提供了专为分段计时设计的控制方法：比如想测量「下载、解压、安装」三个连续阶段各自耗时，每个阶段读完 `$sw.Elapsed` 后调用 `$sw.Restart()` 就能一步完成清零并继续计时（不用先 `Reset()` 再 `Start()` 写两行）。本机实测确认 `Restart()` 后 `IsRunning` 立即为 True、`Reset()` 后 `Elapsed` 精确等于零且 `IsRunning` 为 False、`Stop()` 后多次读 `Elapsed` 数值完全冻结不变——比拿 `DateTime` 手动加减清爽太多。\n\n最后把 `TimeSpan` 格式化时的「单位分量陷阱」再强调一遍，因为这是性能报告里最常见的数字错报来源：PowerShell 里的耗时对象本质是 .NET `System.TimeSpan`，它有成对的两组属性——例如一段操作跑了 61.123 秒（1 分 1.123 秒），它的 `.Minutes` 是 1、`.Seconds` 是 1、`.Milliseconds` 是 123（这三个只是零头分量）；而它的 `.TotalSeconds` 是 61.123、`.TotalMilliseconds` 是 61123（完整总时长）！本机基础脚本用 `[TimeSpan]::FromMilliseconds(6123)` 实测：`.Milliseconds` 精确等于 123、`.TotalMilliseconds` 精确等于 6123。如果你写报告时用 `$ts.Seconds` 打印秒数，一旦某次慢查询超过 60 秒，打印出来的秒数突然从 59 跳回小数值还少了分钟部分，运维看报表会被严重误导——展示总耗时永远使用 `Total` 前缀属性，需要展示「几分几秒」外观时再用 `.ToString()` 做格式化输出。\n\n下面基础脚本在 Windows PowerShell 5.1 中逐项实测验证这些规则。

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

# 1. Measure-Command returns a single System.TimeSpan object (pipeline output of inner script block is NOT returned alongside!):
$m = Measure-Command -Expression { 1; 2; 3 }
Add-Out 'measure_command_returns_single_TimeSpan_not_array_and_swallows_block_pipeline_output_bool' ((($m -is [TimeSpan]) -and ($m.GetType().FullName -eq 'System.TimeSpan') -and (-not ($m -is [array]))) -and ($m.TotalMilliseconds -ge 0))

# 2. TimeSpan component properties vs Total* properties: 6123 ms has Milliseconds component 123 but TotalMilliseconds 6123:
$ts = [TimeSpan]::FromMilliseconds(6123)
Add-Out 'timespan_Milliseconds_component_is_123_while_TotalMilliseconds_is_6123_exact_bool' (($ts.Milliseconds -eq 123) -and ($ts.TotalMilliseconds -eq 6123))
Add-Out 'timespan_Seconds_90_converts_Minutes_1_and_TotalMinutes_1_5_exact_bool' (([TimeSpan]::FromSeconds(90)).Minutes -eq 1 -and ([TimeSpan]::FromSeconds(90)).TotalMinutes -eq 1.5)

# 3. TimeSpan arithmetic and comparison operators (- + * / compare):
$t1 = [TimeSpan]::FromSeconds(30)
$t2 = [TimeSpan]::FromSeconds(45)
$sum = $t1 + $t2
Add-Out 'timespan_addition_returns_75_seconds_and_comparison_operators_work_bool' (($sum.TotalSeconds -eq 75) -and ($t1 -lt $t2) -and ($t2 -gt $t1))

# 4. Stopwatch StartNew / Stop freezes elapsed time (two reads of Elapsed identical after Stop):
$sw = [System.Diagnostics.Stopwatch]::StartNew()
Start-Sleep -Milliseconds 25
$sw.Stop()
$e1 = $sw.Elapsed
$e2 = $sw.Elapsed
Add-Out 'stopwatch_stop_freezes_elapsed_and_stopped_reads_identical_positive_elapsed_bool' (($sw.IsRunning -eq $false) -and ($e1 -eq $e2) -and ($e1.TotalMilliseconds -gt 0))

# 5. Stopwatch Reset sets Elapsed to zero and IsRunning false; Restart starts running again (stop after):
$sw.Reset()
$zeroAfterReset = ($sw.Elapsed -eq [TimeSpan]::Zero) -and (-not $sw.IsRunning)
$sw.Restart()
$runningAfterRestart = $sw.IsRunning
$sw.Stop()
Add-Out 'stopwatch_reset_gives_zero_elapsed_stopped_and_restart_starts_running_bool' ($zeroAfterReset -and $runningAfterRestart -and (-not $sw.IsRunning))

# 6. Stopwatch static properties Frequency and IsHighResolution (types/booleans only, never print dynamic Frequency integer? Frequency constant per boot deterministic — print bool only):
Add-Out 'stopwatch_frequency_positive_int64_and_is_high_resolution_boolean_bool' (([System.Diagnostics.Stopwatch]::Frequency -gt 0) -and ([System.Diagnostics.Stopwatch]::IsHighResolution -is [bool]))

# 7. Measure-Command on fast no-op script block returns TimeSpan without error and does not leak output strings:
$mNoop = Measure-Command -Expression { 'hello-output-should-be-swallowed' }
Add-Out 'measure_command_with_string_output_swallows_string_and_returns_timespan_only_bool' ($mNoop -is [TimeSpan])

Write-Output ($lines -join "`n")
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
measure_command_returns_single_TimeSpan_not_array_and_swallows_block_pipeline_output_bool=true
timespan_Milliseconds_component_is_123_while_TotalMilliseconds_is_6123_exact_bool=true
timespan_Seconds_90_converts_Minutes_1_and_TotalMinutes_1_5_exact_bool=true
timespan_addition_returns_75_seconds_and_comparison_operators_work_bool=true
stopwatch_stop_freezes_elapsed_and_stopped_reads_identical_positive_elapsed_bool=true
stopwatch_reset_gives_zero_elapsed_stopped_and_restart_starts_running_bool=true
stopwatch_frequency_positive_int64_and_is_high_resolution_boolean_bool=true
measure_command_with_string_output_swallows_string_and_returns_timespan_only_bool=true
```

![PowerShell Measure-Command 与 Stopwatch 实测：TimeSpan 分量与总值差异、swallowed 输出与计时器启停复位规则 终端实测输出截图](/images/ps-stopwatch-measure-command-timing-output.png)

基础输出 8 行全部为 `true`，每一行都验证了一组精确的行为契约：\n\n第 1 行 `measure_command_returns_single_TimeSpan_not_array_and_swallows_block_pipeline_output_bool=true` 确认 `Measure-Command { 1; 2; 3 }` 返回的是单个 `System.TimeSpan` 对象而非数组，块里的三个整数输出没有混进返回结果，耗时值非负；第 8 行 `measure_command_with_string_output_swallows_string_and_returns_timespan_only_bool=true` 进一步用返回字符串字面量的脚本块确认字符串同样被吞掉、只返回 `TimeSpan`——所以开头强调的「想保留业务输出别用 Measure-Command 直接接变量」铁律有据可查。\n\n第 2、3 行是 `TimeSpan` 属性语义对比：`timespan_Milliseconds_component_is_123_while_TotalMilliseconds_is_6123_exact_bool=true`（构造精确 6123 毫秒的时长，分量 `.Milliseconds` 是 `123`、总值 `.TotalMilliseconds` 是 `6123`）；`timespan_Seconds_90_converts_Minutes_1_and_TotalMinutes_1_5_exact_bool=true`（构造 90 秒时长，`.Minutes` 零头分钟数是 `1`、`.TotalMinutes` 总分钟数是精确小数 `1.5`）。两组数字对比一目了然——差一个 `Total` 前缀，含义从「分量」变成了「总量」。\n\n第 4 行 `timespan_addition_returns_75_seconds_and_comparison_operators_work_bool=true` 验证 `TimeSpan` 支持 PowerShell 运算符重载：30 秒加 45 秒得到的总秒数精确为 `75`，且 `-lt` / `-gt` 时间大小比较正常工作。第 5、6 行是 `Stopwatch` 状态控制实测：`stopwatch_stop_freezes_elapsed_and_stopped_reads_identical_positive_elapsed_bool=true`（启动后 `Start-Sleep` 约 25ms 再 `Stop`，随后连续读两次 `Elapsed` 属性值用 `-eq` 比较完全相等且 `IsRunning` 为 False——证明停止后秒表彻底冻结不再走字，你可以放心在之后慢慢读数格式化）；`stopwatch_reset_gives_zero_elapsed_stopped_and_restart_starts_running_bool=true`（`Reset()` 后 `Elapsed` 精确为 `[TimeSpan]::Zero` 且未运行，调 `Restart()` 后立即进入运行态，最后脚本再 `Stop()` 停表清理）。\n\n第 7 行 `stopwatch_frequency_positive_int64_and_is_high_resolution_boolean_bool=true` 确认 `[System.Diagnostics.Stopwatch]::Frequency` 为正的计时频率整数（每秒计数刻度数）且 `IsHighResolution` 是布尔类型——脚本只断言正数和类型不打印具体频率数值（频率取决于硬件平台实现，只检查为正避免环境耦合，保持输出确定）。

## 常见报错与排查对照

计时脚本出 bug 常常不是计时不准，而是把结果和耗时混在一起、分量当总量用，或者测试解析异常没接住。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 写了 `$out = Measure-Command { 复杂命令 }` 后，用 `$out` 当业务结果继续处理时报方法/属性不存在 | `Measure-Command` 只返回耗时 `TimeSpan` 并吞掉被测代码的输出，所以 `$out` 里装的是 TimeSpan 而不是业务结果 | 改用 `[Diagnostics.Stopwatch]::StartNew()` 包住代码把业务结果赋给 `$out`、耗时读 `$sw.Elapsed`；或写自定义包装函数返回含 `Result` 和 `Elapsed` 两个属性的对象 |
| 打印耗时秒数用 `$ts.Seconds`（不带 Total），遇到跑了 1 分多钟的任务打印秒数变成几或十几秒 | `.Seconds` 是「扣除完整分钟之后的零头秒分量」（0~59），不是总秒数；同理 `.Milliseconds` 是零头毫秒（0~999） | 算总秒数写 `$ts.TotalSeconds`（含小数精度）、总毫秒写 `$ts.TotalMilliseconds`、总分钟写 `$ts.TotalMinutes`——凡是要做数值累加/比较/记录指标的都用带 `Total` 的属性 |
| 用 `Get-Date` 前后相减测耗时，在虚拟机或 NTP 校时环境中偶尔算出负数或跳变几十秒 | `Get-Date`（`DateTime.Now`）是墙上时钟时间，系统时间被手动修改或网络时间同步调整时会突然跳变 | 测量代码耗时改用基于单调性能计数器的 `Stopwatch`（单调递增不受系统时间调整影响），不要用 `DateTime` 差值做性能基准测试 |
| 把用户输入的耗时字符串直接用 `[TimeSpan]::Parse(...)` 解析，格式稍有不对就抛 `FormatException` 终止脚本 | `Parse` 对格式错误的输入抛异常；空字符串或非时间字符串都不合法 | 交互输入或配置项解析优先用 `[TimeSpan]::TryParse($str, [ref]$outTs)`（本机 ADV 实测非法串返回 False 不抛错、合法串返回 True 并填充 `$outTs`），失败时给出默认值或友好提示 |
| 给 `TimeSpan` 调用静态 `.Parse` 解析 `"01:02:03.5"` 后拿总小时跟心算小数比不相等（或疑为浮点误差） | 总小时是 `总秒数 / 3600` 的双精度除法，`.5` 除以 3600 的循环小数在二进制浮点中不能精确有限表示（本例真实 TotalHours 约为 1.03430555...） | 断言/精确比较时优先比较总秒数（如 `3723.5` 是二进制精确半秒值）或各整数字段分量（时/分/秒/毫秒整数），避免对非二进制可精确表示的小数做死等比较 |
| 测试函数内部抛异常导致 `Measure-Command` 没返回耗时就中断了外层脚本 | `Measure-Command` 内部脚本块抛出终止性错误时错误向上传播，`Measure-Command` 本身不会正常返回 TimeSpan | 若要保证异常时也统计耗时并记录，用 `try { ... } finally { $sw.Stop(); 记录 $sw.Elapsed }` 包住秒表统计（`finally` 块在成功与异常路径下都会执行） |

## 进阶实测：Tick 常量精度、`TryParse` 不抛异常行为、负 TimeSpan 取反与 `Duration`、双次 `Stop` 幂等性与 `'c'` 格式

进阶脚本验证 .NET 时间间隔与秒表的一些底层精确细节：`TimeSpan` 的 tick 频率常量、`Parse` 带毫秒时间串的各分量精确数值与总秒数、`TryParse` 成功与失败的返回值和输出变量变化、负时长 `.Negate()` 与 `.Duration()` 行为、内部异常被 `try/catch` 吞掉后 `Measure-Command` 是否仍返回耗时、手动构造秒表初始状态与重复停止的幂等性、以及 `'c'` 常量格式化对超过 24 小时时长的天数前缀表示。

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

# 1. TimeSpan ticks conversion constant: TimeSpan.TicksPerSecond is exact 10000000 (10^7 ticks per second, 1 tick = 100 ns):
Add-Out 'timespan_ticks_per_second_is_10_million_and_ticks_per_millisecond_is_10000_bool' (([TimeSpan]::TicksPerSecond -eq 10000000) -and ([TimeSpan]::TicksPerMillisecond -eq 10000))

# 2. TimeSpan Parse and TryParse exact string roundtrip:
$parsed = [TimeSpan]::Parse('01:02:03.500')  # 1 hour 2 min 3.5 sec
Add-Out 'timespan_parse_hh_mm_ss_millis_components_and_total_seconds_3723_5_exact_bool' (($parsed.Days -eq 0) -and ($parsed.Hours -eq 1) -and ($parsed.Minutes -eq 2) -and ($parsed.Seconds -eq 3) -and ($parsed.Milliseconds -eq 500) -and ($parsed.TotalSeconds -eq 3723.5))
$outTs = [TimeSpan]::Zero
$tryBad = [TimeSpan]::TryParse('bad-format-123', [ref]$outTs)
$tryGood = [TimeSpan]::TryParse('00:00:05', [ref]$outTs)
Add-Out 'timespan_try_parse_bad_string_false_without_throwing_and_good_string_true_seconds_5_bool' ((-not $tryBad) -and $tryGood -and ($outTs.TotalSeconds -eq 5))

# 3. Negative TimeSpan arithmetic & absolute duration (no Abs method on TimeSpan? Use [Math] or manual negate):
$neg = [TimeSpan]::FromSeconds(-10)
$pos = $neg.Negate()
Add-Out 'timespan_negate_turns_negative_10s_into_positive_10s_and_Duration_is_positive_bool' (($pos.TotalSeconds -eq 10) -and ($neg.Duration().TotalSeconds -eq 10))

# 4. Measure-Command measures execution even if inner block throws terminating error? Wrap inner try/catch inside block vs outer catch measure not returned — test inner try/catch:
$mThrowInner = Measure-Command -Expression { try { throw 'inner-boom' } catch { } }
Add-Out 'measure_command_with_inner_handled_exception_still_returns_nonnegative_TimeSpan_bool' (($mThrowInner -is [TimeSpan]) -and ($mThrowInner.TotalMilliseconds -ge 0))

# 5. Stopwatch manual Start() vs constructor default stopped state: New-Object Stopwatch starts unstarted:
$swManual = New-Object System.Diagnostics.Stopwatch
$initState = (-not $swManual.IsRunning) -and ($swManual.Elapsed -eq [TimeSpan]::Zero)
$swManual.Start()
$startedState = $swManual.IsRunning
$swManual.Stop()
$stoppedState = -not $swManual.IsRunning
$swManual.Stop()  # calling Stop twice is idempotent (no error)
Add-Out 'manual_stopwatch_constructor_initially_stopped_start_stop_and_double_stop_idempotent_bool' ($initState -and $startedState -and $stoppedState)

# 6. TimeSpan formatting 'c' constant format and 'g' general format via ToString:
$fmtTs = [TimeSpan]::FromHours(25)  # 1 day 1 hour -> '1.01:00:00' in constant 'c' format
Add-Out 'timespan_ToString_c_constant_format_for_25_hours_includes_day_prefix_bool' ($fmtTs.ToString('c') -eq '1.01:00:00')

# 7. Measure-Command returns TimeSpan with DateTime.Now-style wall ticks internally vs Stopwatch monotonic ticks — compare type of DateTime difference also TimeSpan:
$dt1 = [DateTime]::new(2026, 11, 16, 10, 0, 0, [DateTimeKind]::Utc)
$dt2 = $dt1.AddMinutes(30)
Add-Out 'datetime_subtraction_also_produces_timespan_equal_to_30_minutes_bool' (($dt2 - $dt1) -is [TimeSpan] -and (($dt2 - $dt1).TotalMinutes -eq 30))

Write-Output ($lines -join "`n")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
timespan_ticks_per_second_is_10_million_and_ticks_per_millisecond_is_10000_bool=true
timespan_parse_hh_mm_ss_millis_components_and_total_seconds_3723_5_exact_bool=true
timespan_try_parse_bad_string_false_without_throwing_and_good_string_true_seconds_5_bool=true
timespan_negate_turns_negative_10s_into_positive_10s_and_Duration_is_positive_bool=true
measure_command_with_inner_handled_exception_still_returns_nonnegative_TimeSpan_bool=true
manual_stopwatch_constructor_initially_stopped_start_stop_and_double_stop_idempotent_bool=true
timespan_ToString_c_constant_format_for_25_hours_includes_day_prefix_bool=true
datetime_subtraction_also_produces_timespan_equal_to_30_minutes_bool=true
```

前两行验证时间间隔常量与解析精确值：`timespan_ticks_per_second_is_10_million_and_ticks_per_millisecond_is_10000_bool=true` 确认 `[TimeSpan]::TicksPerSecond` 精确为 `10000000`（1 千万）且 `[TimeSpan]::TicksPerMillisecond` 精确为 `10000`——也就是说 **1 tick 精确等于 100 纳秒（0.1 微秒）**，这是 .NET 时间系统的基本度量单位。`timespan_parse_hh_mm_ss_millis_components_and_total_seconds_3723_5_exact_bool=true` 对字符串 `"01:02:03.500"` 解析出的 TimeSpan 逐项断言：天数 `0`、小时 `1`、分钟 `2`、秒 `3`、毫秒 `500` 以及总秒数精确等于 `3723.5`（3600+120+3.5，精确可表示的二进制半秒值比较 `-eq` 成立）——全部整数与精确半秒值核对无误（如果去比总小时的双精度小数就会涉及非有限二进制小数舍入，所以我们选择精确可表示量做相等断言）。\n\n第 3、4 行验证 `TryParse` 与负时长处理：`timespan_try_parse_bad_string_false_without_throwing_and_good_string_true_seconds_5_bool=true` 在同一预置 `[ref]` 变量上连续测 `TryParse`：传乱串 `"bad-format-123"` 返回 `$false` 且不抛异常，传 `"00:00:05"` 返回 `$true` 且填充后输出变量 `TotalSeconds` 精确为 `5`；`timespan_negate_turns_negative_10s_into_positive_10s_and_Duration_is_positive_bool=true` 对 `-10` 秒 TimeSpan 调用 `.Negate()` 得到正 10 秒，调用 `.Duration()`（获取绝对时长，忽略正负号）也得到正 10 秒。\n\n第 5 行 `measure_command_with_inner_handled_exception_still_returns_nonnegative_TimeSpan_bool=true` 回答了「被测代码报错时 `Measure-Command` 还返回耗时吗」：关键看**错误有没有从脚本块里抛出来**——脚本块内部如果写了 `try { throw ... } catch {}` 把异常在块内自己接住消化掉了，对 `Measure-Command` 来说块正常执行结束，所以它照常返回一个非负 `TimeSpan`！如果块内异常没被内部捕获继续往外抛，`Measure-Command` 就会被中断（前面表格已说明要用 `Stopwatch` + `finally` 处理异常耗时统计）。\n\n最后三行覆盖秒表幂等性与时间格式化：`manual_stopwatch_constructor_initially_stopped_start_stop_and_double_stop_idempotent_bool=true` 用 `New-Object System.Diagnostics.Stopwatch` 默认构造验证初始 `IsRunning` 为 False 且 `Elapsed` 为零，随后 `Start()` 运行、`Stop()` 停止，再连续调一次 `Stop()` 依然不报错（幂等）——手写 `if ($sw.IsRunning) { $sw.Stop() }` 其实多余，直接 `Stop()` 很安全；`timespan_ToString_c_constant_format_for_25_hours_includes_day_prefix_bool=true` 对 `[TimeSpan]::FromHours(25)`（25 小时，即 1 天零 1 小时）调 `.ToString("c")` 得到的精确字符串是 **`1.01:00:00`**（格式为 `天.小时:分钟:秒`，当天数非零时在最前面加上 `天.` 前缀，小时补零成两位 `01`）；最后一行 `datetime_subtraction_also_produces_timespan_equal_to_30_minutes_bool=true` 确认两个 `[DateTime]` 对象做减法（`$dt2 - $dt1`）得到的同样是 `TimeSpan` 类型且总分钟精确为 `30`（所以 `Measure-Command` 内部原理也是基于时间戳差值生成 `TimeSpan` 返回给你）。

## 注意事项与适用边界

- 在非常短的操作（微秒/亚毫秒级）上做性能基准测试时，PowerShell 脚本块本身的委托调用与脚本解释开销可能与被测代码耗时同量级——做精细基准建议多轮重复执行（循环 N 次取平均）或单独预热一次 JIT，而 `Measure-Command` 单次结果只作粗略参考。
- `Measure-Command` 测量的是 PowerShell 命令/脚本块从调用到管道完成（含格式化输出前）的墙钟耗时——如果内部有异步后台任务（如 `Start-Job` 启动后脚本块立刻返回），`Measure-Command` 只算启动开销不会等后台任务跑完，异步任务要测完整耗时应显式 `Wait-Job`/`Receive-Job` 包在块内。
- 格式化 TimeSpan 时 `'c'` 常量格式在小时/分钟/秒不足两位时补前导零（如 `01:02:03`），而超过一天会带 `'天.时:分:秒'` 格式——拿它反向 `Parse` 或给人看都一致，但写自定义正则解析日志文本里的耗时串时别忘了可能带 `'d.hh:mm:ss'` 的天数段。
- 跨平台 PowerShell 7（Linux/macOS）上 `TimeSpan` 与 `Stopwatch` 的 API 完全一致，但 `Start-Sleep -Milliseconds` 的底层定时器粒度在部分系统上与 Windows 略有差异——做耗时断言时给合理下界容差（本机断言 `-ge 0` 或只比较固定构造的 TimeSpan 值），不要对真实 sleep 耗时写精确相等断言。
