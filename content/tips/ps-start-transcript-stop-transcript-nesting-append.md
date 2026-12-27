---
title: Start-Transcript 嵌套栈与覆盖追加实测
slug: ps-start-transcript-stop-transcript-nesting-append
summary: 嵌套转录叠加记录且每次只停一层；不加 -Append 默认覆盖，-NoClobber 拒写已有文件。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-08-16'
publishedAt: '2026-08-16'
tags:
- powershell
- transcript
- logging
- windows
---

PowerShell 的 Start-Transcript 与 Stop-Transcript 通过维护一个活动转录栈工作：多次启动会叠加同时记录而非互相替换，每次停止只弹出最内层一层，写文件默认覆盖而追加与防覆盖需要显式参数控制。

写运维巡检、远程排障或自动化发布脚本时，转录日志常常被认为是“开一下、停一下”的单开关动作，实际在 PS 5.1 下有三处高频翻车点。第一，以为在函数里调一次 Start-Transcript 会接管或覆盖外层会话，结果内外两层同时往各自文件写，函数结束只调一次 Stop-Transcript 根本没把外层停掉，后续敏感输出继续被写进日志且文件句柄持续占用。第二，给固定巡检日志路径写 `Start-Transcript -Path $log -Force`，每次运行都把上一轮历史覆盖掉，出问题想查上一次现场时文件里只剩最近一次内容。第三，在未启动任何转录或已经停干净后再多调一次 Stop-Transcript，直接抛 InvalidOperation 异常中断脚本。

本篇在 Windows PowerShell 5.1（5.1.26100.10248）下全部以随机临时目录为落盘点实测：参数存在性与三个参数集、PS 5.1 缺失的 -UseMinimalHeader 参数报错身份、单层会话生命周期与返回值类型、两层嵌套需停两次的层数证据与两份文件内容包含关系、`-Append` 追加与不加 `-Append` 覆盖的字节增长和旧标记去留、`-NoClobber` 的异常类型、FQID 与失败后的现场不变性。所有 `Start` 与 `Stop` 返回的含路径提示 String 都被变量或 `$null` 接住，绝不打印到脚本 stdout。

本篇还用硬对照实验澄清了一个连不少老手都会误判的细节：转录文件记录的并不是“脚本源码逐行回显”或“所有进入成功流的对象”。在 `powershell.exe -File` 批处理模式下，本机实测被变量吸收的 `Write-Output` 输出和脚本里的注释文本都没有进入转录文件，而通过 `Write-Host` 加 `6>$null` 重定向送入宿主信息流、又被 `$null` 丢弃不向控制台打印的标记，却完整出现在了转录文本里。理解「转录挂钩的是宿主信息流记录，而非管道变量里的对象或脚本源文件字节」这一条原理，既能解释为什么有时转录文件里缺输出，也给出了既能让标记进转录、又能保持脚本标准输出纯净的可复用写法。

## 操作与核心参数

核心代码在专属临时目录里串行验证五件事：单层 Start/Stop 返回字符串且记录标记、无活动转录时再 Stop 的 FQID、两层嵌套一次循环停净的层数与内外文件都含嵌套标记、`-Append` 保留两个会话标记、以及 `-NoClobber` 对已存在文件的拒绝 FQID。

所有 Start/Stop 返回值都赋给变量或 `$null` 丢弃，标记通过 `Write-Host ... 6>$null` 送入转录而不外泄到控制台。`finally` 块先循环停净全部转录再删除临时目录，最后打印固定结果行，可反复直接运行。

```powershell
$ErrorActionPreference = 'Stop'
$WarningPreference = 'SilentlyContinue'
Set-StrictMode -Off
function Stop-All {
    $n = 0
    for ($i = 0; $i -lt 10; $i++) {
        try { $null = Stop-Transcript -ErrorAction Stop; $n++ } catch { return $n }
    }
    return $n
}
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('dt_core_' + [Guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $tmp -Force
try {
    $f1 = Join-Path $tmp 'one.txt'
    $rs = Start-Transcript -Path $f1 -Force -ErrorAction Stop
    Write-Host 'CORE_ONE_MARK' 6>$null
    $rp = Stop-Transcript -ErrorAction Stop
    $oneTxt = Get-Content -LiteralPath $f1 -Raw
    $noneErr = ''
    try { $null = Stop-Transcript -ErrorAction Stop } catch { $noneErr = ($_.FullyQualifiedErrorId -split ',')[0] }
    $fA = Join-Path $tmp 'a.txt'
    $fB = Join-Path $tmp 'b.txt'
    $null = Start-Transcript -Path $fA -Force -ErrorAction Stop
    $null = Start-Transcript -Path $fB -Force -ErrorAction Stop
    Write-Host 'CORE_NEST_MARK' 6>$null
    $drained = Stop-All
    $tA = Get-Content -LiteralPath $fA -Raw
    $tB = Get-Content -LiteralPath $fB -Raw
    $null = Start-Transcript -Path $f1 -Force -Append -ErrorAction Stop
    Write-Host 'CORE_APPEND_MARK' 6>$null
    $null = Stop-Transcript -ErrorAction Stop
    $appTxt = Get-Content -LiteralPath $f1 -Raw
    $ncErr = ''
    try { $null = Start-Transcript -Path $f1 -NoClobber -ErrorAction Stop } catch { $ncErr = ($_.FullyQualifiedErrorId -split ',')[0] }
    $null = Stop-All
    if (-not ($rs -is [string] -and $oneTxt.Contains('CORE_ONE_MARK') -and $noneErr -eq 'InvalidOperation')) { exit 1 }
    if (-not ($drained -eq 2 -and $tA.Contains('CORE_NEST_MARK') -and $tB.Contains('CORE_NEST_MARK'))) { exit 1 }
    if (-not ($appTxt.Contains('CORE_ONE_MARK') -and $appTxt.Contains('CORE_APPEND_MARK') -and $ncErr -eq 'NoClobber')) { exit 1 }
    Write-Output ('single start/stop returned string: ' + ($rs -is [string] -and $rp -is [string]))
    Write-Output ('stop with no active transcript FQID: ' + $noneErr)
    Write-Output ('nested layers drained count: ' + $drained + ' outer recorded: ' + $tA.Contains('CORE_NEST_MARK'))
    Write-Output ('append kept both markers: ' + ($appTxt.Contains('CORE_ONE_MARK') -and $appTxt.Contains('CORE_APPEND_MARK')))
    Write-Output ('NoClobber FQID on existing file: ' + $ncErr)
} finally {
    $null = Stop-All
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
Write-Output ('temp dir cleaned: ' + (-not (Test-Path -LiteralPath $tmp)))
```

| 实测行为与版本边界 | 参数集与存在性 | 实测行为与版本边界 |
|---|---|---|
| `-Path` 与 `-LiteralPath` 路径参数 | `ByPath` 与 `ByLiteralPath` 参数集；Stop 无此参数 | `-Path` 解析通配符，目录名含方括号 `[ab]` 时会找不到路径报错；`-LiteralPath` 按字面路径处理正常创建 |
| `-Append`（跨会话追加写入开关参数） | Start 命令支持，Stop 命令不支持此参数 | 跨两次独立 Start/Stop 会话追加写同一文件时旧标记保留、新标记也在，且文件字节长度严格增长 |
| 不加 `-Append` 开关（默认覆盖行为） | 无论是否带 `-Force` 默认均为覆盖 | 对已有转录文件再次 Start（非交互、`-ErrorAction Stop`）会覆盖重写，旧会话标记消失只剩新标记 |
| `-Force` 与 `-NoClobber` | Start 支持；两者同时传在已有文件上仍拦 | `-NoClobber` 遇已有文件抛 `UnauthorizedAccessException`，同传 `-Force` 也保留原内容不变 |
| `-OutputDirectory` 自动目录输出 | `ByOutputDirectory` 参数集，自动生成文件名 | 在空目录启动后在目录下新增 1 个 `.txt` 文件，文件名由系统自动生成，不要在测试里写死具体文件名 |
| `-IncludeInvocationHeader` 调用头开关 | Start 支持，可与 `-LiteralPath` 同参数集使用 | 实测与 `-LiteralPath` 组合启动、停止均返回非空 String，转录文件正常生成并记录宿主标记 |
| `-UseMinimalHeader` 精简头部 | PS 5.1 的 Start 没有该参数（PS 7+ 才有） | PS 5.1 传入即抛 `ParameterBindingException`（FQID `NamedParameterNotFound`），不生成目标文件也不残留活动层 |
| `Stop-Transcript` 无参停止栈顶 | 没有 `Path`、`Append`、`Force`、`WhatIf` 参数 | 每次只停最内层一层；无活动层时抛 `InvalidOperation` 异常，需循环 try/catch 逐层停净 |

## 无人值守巡检脚本的多层日志保护与会话收尾清理

设想你在 Windows 服务器上部署一个每天定时跑的巡检脚本：外层主脚本为了留存整体现场开了转录日志写到按日期命名的主日志文件，中途调用的一个第三方排障模块内部又自作主张调了 `Start-Transcript` 记录自己的模块日志到另一个文件。模块作者以为「我启动时替换了主日志、结束时停一次就恢复原状」，结果模块结束后主转录仍在运行；更糟的是模块忘了停或外层异常退出时，文件句柄没释放，下一个定时任务覆盖写日志直接失败。

正确的工程做法分三层。第一层，明确栈语义：每次 `Start-Transcript` 都是往栈里压一层，谁开的谁负责停；模块内部若必须自开转录，应在 `try/finally` 里确保只停自己那层（记录进入模块前是否已有活动层并不直观，最稳的是模块不要嵌套自开，或者外层统一在 `finally` 里用带次数上限的循环把本脚本预期范围内的层停干净）。第二层，文件策略显式选：需要跨天累积到同一日志文件就加 `-Append`（需要跨进程先后写同一固定文件也加 `-Append`，不要指望默认行为）；每次运行要全新日志就按时间戳或 GUID 生成新文件名，或用默认覆盖语义但清楚旧内容会被冲掉；保护已有归档日志不被误写就加 `-NoClobber`，并捕获 `NoClobber` FQID 当作“文件已归档”的正常分支而不是崩溃。第三层，路径与收尾规范：路径含 `[`、`]`、空格时一律用 `-LiteralPath`；临时文件先放独立临时目录，`finally` 里必须先调用幂等清理循环停净所有活动转录层，确认返回的清理计数归零或达到预期，再执行 `Remove-Item` 删除目录，最后验证目录已不存在。

预期结果：用 `Stop-Transcript` 的 `InvalidOperation` 错误反推当前剩余层数是可验证的——两层嵌套连续 Stop 直到报错恰好成功 2 次，手动停掉内层后再清理只剩 1 层可停；清理函数空跑返回 0、连调两次第二次也返回 0，脚本结束时不会给宿主机留下半截转录会话或锁住的临时文件。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$WarningPreference = 'SilentlyContinue'
Set-StrictMode -Off

function Stop-AllDtTranscripts {
    $n = 0
    for ($i = 0; $i -lt 10; $i++) {
        try { $null = Stop-Transcript -ErrorAction Stop; $n++ } catch { return $n }
    }
    return $n
}

$preCleaned = Stop-AllDtTranscripts
if ($preCleaned -ne 0) { exit 1 }

$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('dt_tran_' + [Guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $tmp -Force
$checks = [ordered]@{}

try {
    $cmdStart = Get-Command Start-Transcript
    $pNames = 'Path', 'LiteralPath', 'Append', 'Force', 'NoClobber', 'OutputDirectory', 'IncludeInvocationHeader'
    $hasAllStart = $true
    foreach ($pn in $pNames) {
        if (-not $cmdStart.Parameters.ContainsKey($pn)) { $hasAllStart = $false }
    }
    $checks['start_params_and_sets_ok'] = (
        $hasAllStart -and
        (-not $cmdStart.Parameters.ContainsKey('UseMinimalHeader')) -and
        (($cmdStart.ParameterSets.Name -join ',') -ceq 'ByPath,ByLiteralPath,ByOutputDirectory')
    )

    $cmdStop = Get-Command Stop-Transcript
    $checks['stop_no_path_force_params_ok'] = (
        (-not $cmdStop.Parameters.ContainsKey('Path')) -and
        (-not $cmdStop.Parameters.ContainsKey('Append')) -and
        (-not $cmdStop.Parameters.ContainsKey('Force')) -and
        (-not $cmdStop.Parameters.ContainsKey('WhatIf'))
    )

    $noneErr = ''
    try { $null = Stop-Transcript -ErrorAction Stop } catch {
        $noneErr = $_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0])
    }
    $checks['stop_when_none_invalid_op_ok'] = ($noneErr -ceq 'PSInvalidOperationException:InvalidOperation') -and ((Stop-AllDtTranscripts) -eq 0)

    $umFile = Join-Path $tmp 'um_test.txt'
    $umErr = ''
    try { $null = Start-Transcript -Path $umFile -UseMinimalHeader -ErrorAction Stop } catch {
        $umErr = $_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0])
    }
    $checks['minimal_header_param_absent_ok'] = (
        ($umErr -ceq 'ParameterBindingException:NamedParameterNotFound') -and
        (-not (Test-Path -LiteralPath $umFile)) -and
        ((Stop-AllDtTranscripts) -eq 0)
    )

    $f1 = Join-Path $tmp 'single.txt'
    $notBefore = -not (Test-Path -LiteralPath $f1)
    $rStart = Start-Transcript -Path $f1 -Force -ErrorAction Stop
    $existsDuring = Test-Path -LiteralPath $f1
    Write-Host 'SINGLE_HOST_MARK_101' 6>$null
    $rStop = Stop-Transcript -ErrorAction Stop
    $t1 = Get-Content -LiteralPath $f1 -Raw
    $len1 = (Get-Item -LiteralPath $f1).Length
    $checks['single_session_lifecycle_ok'] = (
        $notBefore -and
        ($rStart -is [string]) -and ($rStart.Length -gt 0) -and
        $existsDuring -and
        ($rStop -is [string]) -and ($rStop.Length -gt 0) -and
        ($len1 -gt 0) -and
        $t1.Contains('SINGLE_HOST_MARK_101') -and
        ((Stop-AllDtTranscripts) -eq 0)
    )

    $f2 = Join-Path $tmp 'twice.txt'
    $null = Start-Transcript -Path $f2 -Force -ErrorAction Stop
    $null = Stop-Transcript -ErrorAction Stop
    $secondErr = ''
    try { $null = Stop-Transcript -ErrorAction Stop } catch {
        $secondErr = $_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0])
    }
    $checks['second_stop_after_close_errors_ok'] = ($secondErr -ceq 'PSInvalidOperationException:InvalidOperation') -and ((Stop-AllDtTranscripts) -eq 0)

    $fA = Join-Path $tmp 'outerA.txt'
    $fB = Join-Path $tmp 'innerB.txt'
    $rA = Start-Transcript -Path $fA -Force -ErrorAction Stop
    Write-Host 'NEST_BEFORE_MARK' 6>$null
    $rB = Start-Transcript -Path $fB -Force -ErrorAction Stop
    Write-Host 'NEST_AFTER_MARK' 6>$null
    $stops = 0
    for ($i = 0; $i -lt 10; $i++) {
        try { $null = Stop-Transcript -ErrorAction Stop; $stops++ } catch { break }
    }
    $checks['nested_two_layers_stops_ok'] = ($stops -eq 2) -and ($rA -is [string]) -and ($rB -is [string]) -and ((Stop-AllDtTranscripts) -eq 0)

    $tA = Get-Content -LiteralPath $fA -Raw
    $tB = Get-Content -LiteralPath $fB -Raw
    $checks['nested_file_containment_ok'] = (
        $tA.Contains('NEST_BEFORE_MARK') -and
        $tA.Contains('NEST_AFTER_MARK') -and
        (-not $tB.Contains('NEST_BEFORE_MARK')) -and
        $tB.Contains('NEST_AFTER_MARK')
    )

    $fApp = Join-Path $tmp 'app.txt'
    $null = Start-Transcript -Path $fApp -Force -ErrorAction Stop
    Write-Host 'APP_SESS_ONE_111' 6>$null
    $null = Stop-Transcript -ErrorAction Stop
    $lenBeforeApp = (Get-Item -LiteralPath $fApp).Length
    $null = Start-Transcript -Path $fApp -Force -Append -ErrorAction Stop
    Write-Host 'APP_SESS_TWO_222' 6>$null
    $null = Stop-Transcript -ErrorAction Stop
    $lenAfterApp = (Get-Item -LiteralPath $fApp).Length
    $tApp = Get-Content -LiteralPath $fApp -Raw

    $fOv = Join-Path $tmp 'ov.txt'
    $null = Start-Transcript -Path $fOv -Force -ErrorAction Stop
    Write-Host 'OV_OLD_MARK_333' 6>$null
    $null = Stop-Transcript -ErrorAction Stop
    $null = Start-Transcript -Path $fOv -Force -ErrorAction Stop
    Write-Host 'OV_NEW_MARK_444' 6>$null
    $null = Stop-Transcript -ErrorAction Stop
    $tOv = Get-Content -LiteralPath $fOv -Raw
    $checks['append_preserves_and_overwrite_replaces_ok'] = (
        $tApp.Contains('APP_SESS_ONE_111') -and
        $tApp.Contains('APP_SESS_TWO_222') -and
        ($lenAfterApp -gt $lenBeforeApp) -and
        (-not $tOv.Contains('OV_OLD_MARK_333')) -and
        $tOv.Contains('OV_NEW_MARK_444')
    )

    $ncBefore = Get-Content -LiteralPath $fOv -Raw
    $ncErr = ''
    try { $null = Start-Transcript -Path $fOv -NoClobber -ErrorAction Stop } catch {
        $ncErr = $_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0])
    }
    $ncCleaned = Stop-AllDtTranscripts
    $ncAfter = Get-Content -LiteralPath $fOv -Raw
    $checks['no_clobber_protects_existing_ok'] = (
        ($ncErr -ceq 'UnauthorizedAccessException:NoClobber') -and
        ($ncBefore -ceq $ncAfter) -and
        ($ncCleaned -eq 0)
    )
} finally {
    $null = Stop-AllDtTranscripts
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

$allOk = (-not (Test-Path -LiteralPath $tmp)) -and ($checks.Count -eq 10)
foreach ($k in $checks.Keys) {
    if ($checks[$k] -ne $true) { $allOk = $false }
}
if (-not $allOk) { exit 1 }
foreach ($k in $checks.Keys) {
    Write-Output ($k + '=true')
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
start_params_and_sets_ok=true
stop_no_path_force_params_ok=true
stop_when_none_invalid_op_ok=true
minimal_header_param_absent_ok=true
single_session_lifecycle_ok=true
second_stop_after_close_errors_ok=true
nested_two_layers_stops_ok=true
nested_file_containment_ok=true
append_preserves_and_overwrite_replaces_ok=true
no_clobber_protects_existing_ok=true
```

![Start-Transcript 嵌套栈与覆盖追加实测 终端实测输出截图](/images/ps-start-transcript-stop-transcript-nesting-append-output.png)

basic 前四行把命令元数据与异常身份核准清楚。`start_params_and_sets_ok=true` 确认 `Start-Transcript` 的 `Path`、`LiteralPath`、`Append`、`Force`、`NoClobber`、`OutputDirectory`、`IncludeInvocationHeader` 七个参数全部存在，同时 `UseMinimalHeader` 不存在，且 `$cmd.ParameterSets.Name -join ','` 精确等于 `'ByPath,ByLiteralPath,ByOutputDirectory'`（三个参数集按 Path、LiteralPath、OutputDirectory 三种路径指定方式划分）。`stop_no_path_force_params_ok=true` 对照确认 `Stop-Transcript` 连 `Path`、`Append`、`Force`、`WhatIf` 四个参数都没有——停止对象只能是“当前栈顶那一层正在运行的转录”，所以既不能指定文件路径也不能模拟运行。接着看第 3、4 行暴露的两条报错指纹。`stop_when_none_invalid_op_ok=true` 在没有活动转录时调 `Stop-Transcript -ErrorAction Stop`，捕获到异常类型短名 `PSInvalidOperationException`、FullyQualifiedErrorId 逗号前首段为 `InvalidOperation`（脚本拼接为 `PSInvalidOperationException:InvalidOperation` 精确比对），事后清理函数返回 0。`minimal_header_param_absent_ok=true` 实测传 `-UseMinimalHeader` 抛的是 `ParameterBindingException`、FQID 首段 `NamedParameterNotFound`（参数绑定阶段直接找不到参数名，还没进入 cmdlet 执行逻辑），失败后目标文件没有被创建（Test-Path 为 False），也没有任何新转录层被压栈（清理成功次数为 0）——跨 PS 5.1 与 PS 7 写脚本时要先判 `(Get-Command Start-Transcript).Parameters.ContainsKey('UseMinimalHeader')` 或系统主版本号，不能硬传。

第 5 至第 8 行验证单层生命周期、停止对称性与嵌套模型。`single_session_lifecycle_ok=true` 证实对一个事先不存在的新路径调用 `Start-Transcript -Path ... -Force`：返回对象是 `[string]` 且长度大于 0（是含文件路径的提示消息文本，必须接住不能裸跑）；`Start` 返回当下文件在磁盘上已经存在（还没执行任何标记写入 Test-Path 就为 True）；停止时的 `Stop-Transcript` 返回值同样是长度大于 0 的字符串；停止后文件字节长度大于 0 且文本 `.Contains` 我们写入的宿主标记 `SINGLE_HOST_MARK_101` 为 True，停完再调清理函数返回 0，证明一层 Start 对应恰好一层可停。`second_stop_after_close_errors_ok=true` 展示同一层停掉后紧接着再调一次 `Stop-Transcript` 同样抛 `PSInvalidOperationException:InvalidOperation`——它和“从未启动过转录”走同一条失败分支，这也是用 try/catch 循环排空所有层的安全原理：多试那一次只会被 catch 吞掉作为循环终止信号，不会留下脏状态。其中第 7、8 行是嵌套叠加模型的铁证。`nested_two_layers_stops_ok=true` 里先 Start 到 `outerA.txt` 写 `'NEST_BEFORE_MARK'`，不停外层直接 Start 到 `innerB.txt`（第二次 Start 正常成功并返回 String，不抛互斥错误）再写 `'NEST_AFTER_MARK'`，随后循环调 `Stop-Transcript` 直到第一次抛异常 break，统计成功停止次数精确为 2，之后再跑幂等清理返回剩余可停层数为 0。说明会话里确实叠了两层活动转录，且第 3 次 Stop 才触发“无层可停”异常。`nested_file_containment_ok=true` 进一步对比两份文件内容：外层文件同时包含内层开启前的 `NEST_BEFORE_MARK` 和内层开启后的 `NEST_AFTER_MARK`——外层并没有因为内层启动而暂停或被替换；内层文件包含 `NEST_AFTER_MARK` 却不包含开启前的 `NEST_BEFORE_MARK`（内层只从自己压栈那一刻起记录）。

最后两行对照三种文件存在策略。`append_preserves_and_overwrite_replaces_ok=true` 一侧对同一文件先跑会话 1 写 `APP_SESS_ONE_111` 停止，再以 `-Append` 跑会话 2 写 `APP_SESS_TWO_222`，读回全文两个标记都在且第二次停止后的文件字节长度严格大于第一次停止后的长度（断言相对增长不断言绝对字节数，因为文件头里含临时目录路径，长度随路径字符数浮动）；另一侧不加 `-Append` 只带 `-Force` 跑第二次会话后，旧标记 `OV_OLD_MARK_333` 已不在文本里而新标记 `OV_NEW_MARK_444` 在，证实默认覆盖。`no_clobber_protects_existing_ok=true` 对已有文件加 `-NoClobber`（不加 `-Force`）启动：抛 `UnauthorizedAccessException:NoClobber`，失败前后文件原始文本用 `-ceq` 逐字符比对完全相等（未被截断清空），清理函数成功停止数为 0（失败启动没有压入任何半开的转录层）。

## 常见报错与排查对照

下表按异常类型或现象列出转录脚本在 PS 5.1 下最常见的八类坑，涵盖停止时机、版本参数、覆盖追加策略、路径通配符与输出捕获误区，所有 FQID 与异常短名均来自本机实测。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| Stop 时报 `InvalidOperation` 或 `PSInvalidOperationException` | 当前没有任何活动转录层，或单层转录已被 Stop 一次后又多调了一次 Stop | 用 `try { Stop-Transcript -ErrorAction Stop } catch {}` 循环排空，Start 与 Stop 严格配对 |
| 传 `-UseMinimalHeader` 报参数找不到 | PS 5.1 的 `Start-Transcript` 尚未引入该开关（属于 PS 7+ 参数），参数绑定阶段失败 | 先查 `Get-Command` 参数键是否存在，或按系统 PS 主版本号是否不小于 7 分支传参 |
| 固定日志文件在每次运行后只剩最新一次内容 | 每次用 `Start-Transcript -Path $log -Force` 未加 `-Append`，默认覆盖旧文件 | 需要累积历史就显式加 `-Append`；想分次留存则每次按日期或时间生成独立新文件路径 |
| 传了 `-NoClobber` 仍报 `NoClobber` 错误中断脚本 | 目标文件已存在且启用 `-NoClobber`（即使同传 `-Force` 也会抛），属于设计内保护 | 若属预期归档保护，在 catch 里按 FQID `NoClobber` 分支处理并换文件名；不要指望 `-Force` 抵消 `-NoClobber` |
| 调了一次 `Stop-Transcript` 转录却还在写后续内容 | 会话里嵌套压入了多层 `Start-Transcript`，一次 Stop 只弹掉最内层，外层仍继续记录 | 排查是否有嵌套未配对的启动；用受限次数循环 try/catch 排空所有残留层并核对每份日志内容 |
| 目录名含方括号时 `-Path` 启动报 `CannotStartTranscription` | `-Path` 把路径中的 `[ab]` 当通配符字符组解析，匹配不到真实目录名导致启动失败 | 改用 `-LiteralPath` 传入含特殊字符的字面路径；或改用不含通配符元字符的目录命名 |
| 脚本 stdout 里混入路径提示行破坏行解析 | `Start-Transcript` 和 `Stop-Transcript` 成功返回含路径的提示 String，未赋值也没管道丢弃 | 把返回值赋给 `$null` 或检查用的变量，断言 `-is [string]` 与非空，绝不 `Write-Output` 原始提示串 |
| 被变量接住的 `Write-Output` 内容没出现在转录文件里 | `$sink = @( Write-Output ... )` 把成功流对象全收进变量，从未渲染到宿主信息流 | 想让标记进转录且不污染外层 stdout，用 `Write-Host '标记' 6>$null`；若需采集管道结果应单独走变量断言 |

## 栈顶停止后的广播边界、信息流钩子与路径参数集实战

进阶脚本把镜头推到转录子系统的底层工作机制：内层单独停止之后外层是否仍在继续记录（精确到开启前、共存期、内层停止后三个时间窗的标记包含矩阵），以及 `-OutputDirectory` 自动命名、`-LiteralPath` 与 `-Path` 对方括号路径的分歧、`-Force` 遇上 `-NoClobber` 的优先级。

后半部分用一组对照实验坐实“转录到底记录了什么”：被变量吸收的管道输出、脚本注释、运行时动态拼出的字符串和 `$Host` 宿主记录各自的去向，并验证幂等排空函数的层数计数与 `-Append` 多次会话头部累积规律。

```powershell
$ErrorActionPreference = 'Stop'
$WarningPreference = 'SilentlyContinue'
Set-StrictMode -Off

function Stop-AllDtTranscripts {
    $n = 0
    for ($i = 0; $i -lt 10; $i++) {
        try { $null = Stop-Transcript -ErrorAction Stop; $n++ } catch { return $n }
    }
    return $n
}

$preCleaned = Stop-AllDtTranscripts
if ($preCleaned -ne 0) { exit 1 }

$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('dt_tran_adv_' + [Guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $tmp -Force
$checks = [ordered]@{}

try {
    $odDir = Join-Path $tmp 'od_sub'
    $null = New-Item -ItemType Directory -Path $odDir -Force
    $beforeCnt = @(Get-ChildItem -LiteralPath $odDir -File).Count
    $rOd = Start-Transcript -OutputDirectory $odDir -ErrorAction Stop
    Write-Host 'OD_ADV_MARK_42' 6>$null
    $null = Stop-Transcript -ErrorAction Stop
    $odFiles = @(Get-ChildItem -LiteralPath $odDir -File)
    $odTxt = Get-Content -LiteralPath $odFiles[0].FullName -Raw
    $checks['adv_output_directory_autoname_ok'] = (
        ($beforeCnt -eq 0) -and
        ($odFiles.Count -eq 1) -and
        ($odFiles[0].Extension -ceq '.txt') -and
        ($rOd -is [string]) -and
        $odTxt.Contains('OD_ADV_MARK_42') -and
        ((Stop-AllDtTranscripts) -eq 0)
    )

    $fA2 = Join-Path $tmp 'outer_mid.txt'
    $fB2 = Join-Path $tmp 'inner_mid.txt'
    $null = Start-Transcript -Path $fA2 -Force -ErrorAction Stop
    Write-Host 'ADV_MARK_BEFORE' 6>$null
    $null = Start-Transcript -Path $fB2 -Force -ErrorAction Stop
    Write-Host 'ADV_MARK_DURING' 6>$null
    $null = Stop-Transcript -ErrorAction Stop
    Write-Host 'ADV_MARK_AFTER_INNER_STOP' 6>$null
    $leftCleaned = Stop-AllDtTranscripts
    $tA2 = Get-Content -LiteralPath $fA2 -Raw
    $tB2 = Get-Content -LiteralPath $fB2 -Raw
    $checks['adv_inner_stop_outer_keeps_recording_ok'] = (
        ($leftCleaned -eq 1) -and
        $tA2.Contains('ADV_MARK_BEFORE') -and
        $tA2.Contains('ADV_MARK_DURING') -and
        $tA2.Contains('ADV_MARK_AFTER_INNER_STOP') -and
        (-not $tB2.Contains('ADV_MARK_BEFORE')) -and
        $tB2.Contains('ADV_MARK_DURING') -and
        (-not $tB2.Contains('ADV_MARK_AFTER_INNER_STOP'))
    )

    $fNf = Join-Path $tmp 'no_force.txt'
    $null = Start-Transcript -Path $fNf -Force -ErrorAction Stop
    Write-Host 'NF_OLD_TOKEN_11' 6>$null
    $null = Stop-Transcript -ErrorAction Stop
    $rNf = Start-Transcript -Path $fNf -ErrorAction Stop
    Write-Host 'NF_NEW_TOKEN_22' 6>$null
    $null = Stop-Transcript -ErrorAction Stop
    $tNf = Get-Content -LiteralPath $fNf -Raw
    $checks['adv_no_force_default_overwrites_ok'] = (
        ($rNf -is [string]) -and
        (-not $tNf.Contains('NF_OLD_TOKEN_11')) -and
        $tNf.Contains('NF_NEW_TOKEN_22') -and
        ((Stop-AllDtTranscripts) -eq 0)
    )

    $fNc2 = Join-Path $tmp 'nc_both.txt'
    $null = Start-Transcript -Path $fNc2 -Force -ErrorAction Stop
    Write-Host 'NC_KEEP_TOKEN' 6>$null
    $null = Stop-Transcript -ErrorAction Stop
    $nc2Before = Get-Content -LiteralPath $fNc2 -Raw
    $nc2Err = ''
    try { $null = Start-Transcript -Path $fNc2 -Force -NoClobber -ErrorAction Stop } catch {
        $nc2Err = $_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0])
    }
    $nc2Clean = Stop-AllDtTranscripts
    $nc2After = Get-Content -LiteralPath $fNc2 -Raw
    $checks['adv_force_with_no_clobber_still_blocks_ok'] = (
        ($nc2Err -ceq 'UnauthorizedAccessException:NoClobber') -and
        ($nc2Before -ceq $nc2After) -and
        ($nc2Clean -eq 0)
    )

    $fNewNc = Join-Path $tmp 'nc_new_file.txt'
    $notExistBefore = -not (Test-Path -LiteralPath $fNewNc)
    $rNewNc = Start-Transcript -Path $fNewNc -NoClobber -ErrorAction Stop
    Write-Host 'NC_NEW_FILE_OK_MARK' 6>$null
    $null = Stop-Transcript -ErrorAction Stop
    $tNewNc = Get-Content -LiteralPath $fNewNc -Raw
    $checks['adv_noclobber_on_missing_file_starts_ok'] = (
        $notExistBefore -and
        ($rNewNc -is [string]) -and
        (Test-Path -LiteralPath $fNewNc) -and
        $tNewNc.Contains('NC_NEW_FILE_OK_MARK')
    )

    $fSink = Join-Path $tmp 'sink_only.txt'
    $null = Start-Transcript -Path $fSink -Force -ErrorAction Stop
    # COMMENT_ONLY_TOKEN_9988 is never executed or written to host
    $sinkVar = @( Write-Output 'SINK_ONLY_NOHOST_XYZ' )
    $dyn = 'DYN_' + (100 + 23)
    Write-Host $dyn 6>$null
    $null = Stop-Transcript -ErrorAction Stop
    $tSink = Get-Content -LiteralPath $fSink -Raw
    $checks['adv_host_stream_vs_captured_pipeline_ok'] = (
        ($sinkVar -contains 'SINK_ONLY_NOHOST_XYZ') -and
        (-not $tSink.Contains('SINK_ONLY_NOHOST_XYZ')) -and
        $tSink.Contains('DYN_123') -and
        (-not $tSink.Contains('COMMENT_ONLY_TOKEN_9988'))
    )

    $bDir = Join-Path $tmp 'dir[ab]'
    $null = New-Item -ItemType Directory -Path $bDir -Force
    $fLit = Join-Path $bDir 'lit.txt'
    $rLit = Start-Transcript -LiteralPath $fLit -Force -ErrorAction Stop
    Write-Host 'LIT_PATH_BRACKET_OK' 6>$null
    $null = Stop-Transcript -ErrorAction Stop
    $tLit = Get-Content -LiteralPath $fLit -Raw

    $fPathBracket = Join-Path $bDir 'via_path.txt'
    $pErr = ''
    try { $null = Start-Transcript -Path $fPathBracket -Force -ErrorAction Stop } catch {
        $pErr = $_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0])
    }
    $pClean = Stop-AllDtTranscripts
    $checks['adv_literal_vs_path_bracket_dir_ok'] = (
        ($rLit -is [string]) -and
        (Test-Path -LiteralPath $fLit) -and
        $tLit.Contains('LIT_PATH_BRACKET_OK') -and
        ($pErr -ceq 'PSInvalidOperationException:CannotStartTranscription') -and
        ($pClean -eq 0) -and
        (-not (Test-Path -LiteralPath $fPathBracket))
    )

    $fInc = Join-Path $tmp 'inc_head.txt'
    $rInc = Start-Transcript -LiteralPath $fInc -Force -IncludeInvocationHeader -ErrorAction Stop
    Write-Host 'INC_HEADER_MARK_OK' 6>$null
    $rIncStop = Stop-Transcript -ErrorAction Stop
    $tInc = Get-Content -LiteralPath $fInc -Raw
    $checks['adv_literal_include_header_combo_ok'] = (
        ($rInc -is [string]) -and ($rIncStop -is [string]) -and
        $tInc.Contains('INC_HEADER_MARK_OK') -and
        ((Stop-AllDtTranscripts) -eq 0)
    )

    $drain0 = Stop-AllDtTranscripts
    $fD1 = Join-Path $tmp 'd1.txt'
    $fD2 = Join-Path $tmp 'd2.txt'
    $null = Start-Transcript -Path $fD1 -Force -ErrorAction Stop
    $null = Start-Transcript -Path $fD2 -Force -ErrorAction Stop
    $drainFirst = Stop-AllDtTranscripts
    $drainAgain = Stop-AllDtTranscripts
    $checks['adv_stop_all_idempotent_drain_counts_ok'] = (
        ($drain0 -eq 0) -and ($drainFirst -eq 2) -and ($drainAgain -eq 0)
    )

    $fOvD = Join-Path $tmp 'ov_dyn.txt'
    $null = Start-Transcript -Path $fOvD -Force -ErrorAction Stop
    Write-Host ('OV1_' + 'AAA') 6>$null
    $null = Stop-Transcript -ErrorAction Stop
    $null = Start-Transcript -Path $fOvD -Force -Append -ErrorAction Stop
    Write-Host ('OV2_' + 'BBB') 6>$null
    $null = Stop-Transcript -ErrorAction Stop
    $tOvD = Get-Content -LiteralPath $fOvD -Raw
    $tHeaderLines = @(Get-Content -LiteralPath $fOvD)
    $checks['adv_append_accumulates_multiple_headers_ok'] = (
        $tOvD.Contains('OV1_AAA') -and
        $tOvD.Contains('OV2_BBB') -and
        ($tHeaderLines.Count -gt 10) -and
        ((Stop-AllDtTranscripts) -eq 0)
    )
} finally {
    $null = Stop-AllDtTranscripts
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

$allOk = (-not (Test-Path -LiteralPath $tmp)) -and ($checks.Count -eq 10)
foreach ($k in $checks.Keys) {
    if ($checks[$k] -ne $true) { $allOk = $false }
}
if (-not $allOk) { exit 1 }
foreach ($k in $checks.Keys) {
    Write-Output ($k + '=true')
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_output_directory_autoname_ok=true
adv_inner_stop_outer_keeps_recording_ok=true
adv_no_force_default_overwrites_ok=true
adv_force_with_no_clobber_still_blocks_ok=true
adv_noclobber_on_missing_file_starts_ok=true
adv_host_stream_vs_captured_pipeline_ok=true
adv_literal_vs_path_bracket_dir_ok=true
adv_literal_include_header_combo_ok=true
adv_stop_all_idempotent_drain_counts_ok=true
adv_append_accumulates_multiple_headers_ok=true
```

前 5 行集中检验转录文件生成、内层活动区间与文件写入存在策略。`adv_output_directory_autoname_ok=true` 对一个事先为空的子目录 `$odDir` 调用 `Start-Transcript -OutputDirectory $odDir`：启动返回 String，停掉后目录下文件数从 0 精确变成 1、扩展名为 `.txt`，文件文本包含写入的 `OD_ADV_MARK_42`，剩余清理层数为 0——系统自动生成带主机与时间信息的文件名，脚本只验证“新增一个 txt 文件且内容正确”而不硬编码文件名。`adv_inner_stop_outer_keeps_recording_ok=true` 是嵌套模型最有说服力的动态切片实验：外层 A 启动后写 `ADV_MARK_BEFORE`，压入内层 B 后写 `ADV_MARK_DURING`，然后只手动 Stop 一次（关掉内层 B），接着写 `ADV_MARK_AFTER_INNER_STOP`，最后调幂等清理函数返回成功停止数为 1（证明手动停一次后确实还剩外层一层在跑）。停止后读文件：外层 A 三个标记全部包含（`before`、`during`、`after_inner_stop` 都在），内层 B 只含 `ADV_MARK_DURING`，既不含开启前的 `BEFORE` 也不含它自己被弹栈之后的 `AFTER_INNER_STOP`——这精确画出“内层活动区间是它的开区间”以及“外层持续记录全程”的栈广播边界。`adv_no_force_default_overwrites_ok=true` 补上了简报要求实测确认的非交互默认行为：对已存在文件不加 `-Append` 也不加 `-Force`（仅指定 `-ErrorAction Stop`）再次执行 `Start-Transcript`，实测直接正常启动并返回 String，没有出现覆盖确认提示或报错，停止后旧标记 `NF_OLD_TOKEN_11` 消失、新标记 `NF_NEW_TOKEN_22` 存在。也就是说默认策略就是覆盖重建，`-Force` 不是覆盖已有普通转录文件的必要条件（想防覆盖只能显式用 `-NoClobber`）。`adv_force_with_no_clobber_still_blocks_ok=true` 与 `adv_noclobber_on_missing_file_starts_ok=true` 把 `-NoClobber` 的作用域彻底说清：对已存在文件同时传 `-Force -NoClobber` 依然抛 `UnauthorizedAccessException:NoClobber`（`-Force` 不能推翻 `-NoClobber` 的不破坏承诺），原文件内容保持不变且清理层数为 0；而对一个尚不存在的路径传 `-NoClobber` 则正常创建文件并记录标记——它只拦截“已存在文件被覆盖”这一种情况，不是禁止写文件。

第 6 行 `adv_host_stream_vs_captured_pipeline_ok=true` 揭示转录记录的信息源本质，四个布尔同时成立：第一，“$sinkVar = @( Write-Output 'SINK_ONLY_NOHOST_XYZ' )” 之后变量本身确实收到了这个字符串（`$sinkVar -contains` 为 True）；第二，转录文件 `.Contains` 该字符串却是 False（因为对象被变量吸走，从未交给宿主渲染输出）；第三，用 `'DYN_' + (100 + 23)` 动态拼出的字符串通过 `Write-Host $dyn 6>$null` 输出后，转录里能找到结果文本（而 `'DYN_123'` 完整字面量根本没在脚本源码里出现过）；第四，脚本里单独写在注释行中的标记文本没有出现在转录里。合起来证明：在 `-File` 非交互执行模式下，转录文件记录的是宿主信息流上携带宿主标记的信息记录（`Write-Host` 产生的记录即使 `6>$null` 重定向丢弃了屏幕渲染仍被转录钩子捕获），既不是脚本源文件的逐行副本，也不记录那些只在管道内部传递就被变量截获的对象。这就是我们全套脚本既能标记落盘又能保持 stdout 恰好 10 行以 =true 结尾 的底层原因。

最后 4 行（第 7 至第 10 行）验证特殊路径、参数组合开关与幂等清理。`adv_literal_vs_path_bracket_dir_ok=true` 在名字为 `dir[ab]` 的目录下做了左右对照：`-LiteralPath` 指向其中的 `lit.txt` 正常启动、记录标记并存在文件；同一目录下改用 `-Path` 指向 `via_path.txt` 却抛出 `PSInvalidOperationException` 且 FQID 首段精确为 `CannotStartTranscription`——因为 `-Path` 将 `[ab]` 解释成匹配单个字符 a 或 b 的通配符表达式，找不到对应子路径，启动在打开文件前就失败了，所以失败后 `Stop-All` 清理计数为 0 且 `via_path.txt` 根本不存在。`adv_literal_include_header_combo_ok=true` 验证 `-LiteralPath` 与 `-IncludeInvocationHeader` 同属 `ByLiteralPath` 参数集可正常组合：Start 和 Stop 均返回非空 String，文件中包含宿主标记且收尾无残留层。其中第 9、10 行专门检验收尾幂等性与追加日志结构。`adv_stop_all_idempotent_drain_counts_ok=true` 实测清理函数在空闲会话调用返回 0，连续压入两个不同文件的转录层后第一次调用返回 2、紧接着第二次调用返回 0——三次数字 `0、2、0` 构成严格的排空闭环证明（函数内部上限 10 次循环，遇到第一次 Stop 抛错立即返回累计成功次数）。`adv_append_accumulates_multiple_headers_ok=true` 再次跨两次会话加 `-Append` 写同一个文件：用拼接构造的第一段标记与第二段标记都在文件中，且文件总行数大于 10（每次启动都会写入一段转录头信息，多次追加会把多段会话记录顺序堆叠在同一文件里，而不是只保留最后一个头部或合并去重）。这提醒用正则解析追加型转录文件的日志分析器：文件里会出现多个 `Windows PowerShell transcript start` 与 `end` 段落头，解析时要按会话分段处理而不是假设全文件只有一个头和一个尾。

## 注意事项与适用边界

- 所有自动化脚本都必须显式传 `-Path` 或 `-LiteralPath` 指向自己的临时或目标目录，不要省略路径写默认位置，否则会在当前用户文档目录生成难以追踪的转录文件。
- `Start-Transcript` 和 `Stop-Transcript` 成功返回的提示文本里含完整文件路径，若脚本 stdout 需要给上游程序做结构化解析，务必把这两个返回值赋给变量或用管道传给 Out-Null 丢弃。
- 嵌套多层转录会让同一输出被写进多份日志文件，敏感信息外发或脱敏审计时要意识到外层文件可能记录了内层关闭之后的内容，清理时先停净再打包传输。
- 判断 `-NoClobber` 失败原因用 FullyQualifiedErrorId 首段 `NoClobber` 配合异常类型 `UnauthorizedAccessException`，不要硬匹配本地化后的中文错误消息文本。

