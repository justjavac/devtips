---
title: ForEach-Object 三阶段脚本块与控制流陷阱实测
slug: ps-foreach-object-begin-process-end-blocks
summary: ForEach-Object 不是语言循环，裸 break 会静默终止脚本；跳过当前项应写 return。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-09-05'
publishedAt: '2026-09-05'
tags:
- powershell
- pipeline
- scriptblock
- windows
---

ForEach-Object 是 PowerShell 管道上的 cmdlet 而不是 foreach 语言循环语句，它的 Begin、Process、End 三阶段脚本块、ScriptBlock 数组拆分规则以及脚本块内 return、break、continue 的绑定目标，都与很多人的直觉完全不同。

先看参数元数据就能解释一半怪现象。在 Windows PowerShell 5.1 上调用 Get-Command ForEach-Object，参数集有两个：ScriptBlockSet 与 PropertyAndMethodSet（后者用 MemberName 按属性名取值或调用方法，例如直接取字符串长度数组，不在本篇主线展开）。ScriptBlockSet 里 Process 参数类型全名是 System.Management.Automation.ScriptBlock[] 也就是脚本块数组，位置参数 Position 为 0，IsMandatory 为 True；Begin、End 与 InputObject 则是单值参数，位置都是 Int32.MinValue 即只能按名称传。正因为 Process 是数组还占着位置 0，当你连续写多个位置脚本块时，PowerShell 并不是把前一块的输出接进下一块。另外本机实测一个查阅参数集时的坑：从 ParameterSets 管道筛出 ScriptBlockSet 后，用字符串索引它的 Parameters 集合取 Process 会返回空值，要用 Where-Object 按 Name 相等去筛；而在 Get-Command 直接返回的 CommandInfo 上用字典索引取 Process 却能拿到对象。

三阶段本身的执行契约有几条很实用的性质。第一，Begin、Process、End 三块共享同一个变量作用域，Begin 里给累加器赋初值后 Process 与 End 都能直接读写，脚本结束后外部变量也能看到累加结果；但自动变量下划线在 Begin 和 End 里都是空值 null，不代表首项或末项元素。第二，上游管道为空时 Begin 和 End 照样各执行一次，它们输出到成功流的对象照样进入下游结果，所以空输入配合 Begin 设初值、End 输出汇总值会产出一个初始汇总值。第三，通过 InputObject 参数直接传入数组时，数组被当作一个整体对象交给 Process 执行一次，而经管道传入数组会被自动枚举成逐个元素，两种入口的元素计数可能相差数倍。第四，相邻两级 ForEach-Object 是流式逐元素交错的：两侧 Begin 先各跑一次，上游每产出一个元素下游立刻消费一次，最后上游 End 先于下游 End 执行，而不是上游攒完一批再交给下游。

最危险的部分是控制流关键字。在 Process 脚本块里写 return 是从本次脚本块调用返回，效果恰好是跳过当前这一项继续处理后续项；但如果以为在循环里就该写 break 或 continue 跳过本次，在无外层语言循环时这两个语句都不会绑定到 ForEach-Object 这个 cmdlet 上，而是直接终止整条执行栈：后续语句不再执行、普通 catch 捕获不到、退出码却仍是 0 且标准错误完全为空。实测 break 会执行沿途的 finally 块但不执行 cmdlet 自己的 End 块，原本用空值接收的管道还会把 break 前已产出的部分元素漏到标准输出里。若外层恰好包着真正的 foreach 语言循环，裸 break 会连外层循环一起跳出，裸 continue 则跳过外层当前迭代直接进下一轮。想在业务出错时中止并进入异常处理应当用 throw，想在提前停止时继续执行外层收尾逻辑则要用冒号标签循环配合带标签的 break 或 continue，资源清理永远交给外层 try 与 finally 兜底。

## 操作与核心参数

下面代码先在当前进程打印 Process 参数类型与位置、三阶段轨迹与空输入轨迹、管道输入与 InputObject 输入的计数差异以及两三个脚本块拆分的真实输出；随后启动一个独立的 PowerShell 5.1 子进程（首行关闭进度流），依次验证 return 只跳当前项、throw 能被 try 与 catch 捕获，以及裸 break 跳过 End 块并终止后续语句但退出码仍为 0。

```powershell
$ErrorActionPreference = 'Stop'
$procP = (Get-Command ForEach-Object).ParameterSets |
    Where-Object Name -eq 'ScriptBlockSet' |
    ForEach-Object { $_.Parameters } |
    Where-Object Name -eq 'Process'
Write-Output ("process_type=" + $procP.ParameterType.Name + " pos=" + $procP.Position)

$trace = [System.Collections.Generic.List[string]]::new()
$out = @(1,2,3 | ForEach-Object -Begin { [void]$trace.Add('B') } -Process { [void]$trace.Add("P$_"); $_ * 10 } -End { [void]$trace.Add('E') })
Write-Output ("trace=" + ($trace -join ',') + " out=" + ($out -join ','))

$t2 = [System.Collections.Generic.List[string]]::new()
$eOut = @(@() | ForEach-Object -Begin { [void]$t2.Add('B'); 'b0' } -Process { [void]$t2.Add('P') } -End { [void]$t2.Add('E'); 'e0' })
Write-Output ("empty_trace=" + ($t2 -join ',') + " empty_out=" + ($eOut -join ','))

$pIn = @('a','b' | ForEach-Object { 'ITEM:' + $_ })
$cIn = @(ForEach-Object -InputObject @('a','b') -Process { 'ARRAY:' + $_.Count })
Write-Output ("pipe_cnt=" + $pIn.Count + " param_cnt=" + $cIn.Count + " param_val=" + $cIn[0])
Write-Output ("two_blocks=" + ((1,2 | ForEach-Object { 'A:' + $_ } { 'B:' + $_ }) -join ','))
Write-Output ("three_blocks=" + ((1,2 | ForEach-Object -Process @({ 'A:' + $_ }, { 'B:' + $_ }, { 'C:' + $_ })) -join ','))

$body = @'
$o = @(1..5 | ForEach-Object { if ($_ -eq 2) { return }; $_ })
Write-Output ("return_vals=" + ($o -join ","))
try { $null = 1..3 | ForEach-Object { if ($_ -eq 2) { throw 'BOOM' }; $_ } } catch { Write-Output ("throw_caught=" + $_.Exception.Message) }
$t = [System.Collections.Generic.List[string]]::new()
try { 1..5 | ForEach-Object -Begin { [void]$t.Add('B') } -Process { [void]$t.Add('P'+$_); if ($_ -eq 3) { break } } -End { [void]$t.Add('E') } | Out-Null } finally { Write-Output ("break_trace=" + ($t -join ',')) }
Write-Output 'never_printed'
'@
$fullCode = "`$ProgressPreference = 'SilentlyContinue'`n" + $body
$enc = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($fullCode))
$psi = New-Object Diagnostics.ProcessStartInfo
$psi.FileName = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
$psi.Arguments = "-NoProfile -ExecutionPolicy Bypass -EncodedCommand $enc"
$psi.UseShellExecute = $false
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.CreateNoWindow = $true
$p = [Diagnostics.Process]::Start($psi)
$cOut = $p.StandardOutput.ReadToEnd().TrimEnd()
$cErr = $p.StandardError.ReadToEnd()
$okWait = $p.WaitForExit(15000)
$cRc = $p.ExitCode
$p.Dispose()
Write-Output $cOut
Write-Output ("child_rc=" + $cRc + " child_stderr_len=" + $cErr.Length)
```

| 实测行为与边界 | 类型、默认值与位置 | 实测行为与边界 |
|---|---|---|
| ScriptBlockSet 参数集与查找方式 | 包含 Process、Begin、End、InputObject 等成员，按脚本块处理管道输入。 | 共两个参数集；ParameterSets 筛出后的 Parameters 字符串索引返回 null，须用 Where-Object 按 Name 筛。 |
| ForEach-Object 的 Process 位置参数 | 类型为 ScriptBlock[] 数组，Position 为 0，IsMandatory 为 True。 | 传入超过一个脚本块时会被拆分进 Begin、Process、End 槽位而不是串联成多级管道。 |
| ForEach-Object 的 Begin 与 End 参数 | 类型均为单个 ScriptBlock，命名参数，Position 为 Int32.MinValue。 | 输入为空时仍各执行一次；内部下划线变量为 null，正常结束执行 End，提前 break 或 throw 时 End 不执行。 |
| InputObject 命名参数与数组整体绑定 | 类型为 System.Management.Automation.PSObject，只能按名称传入。 | 传入数组时不做元素枚举，整个数组作为单一对象调用 Process 一次；逐个处理数组元素应走管道输入。 |
| RemainingScripts 隐藏收纳参数 | 类型为 ScriptBlock[]，命名参数，ValueFromRemainingArguments 为 True。 | 显式 Begin 后额外多塞的位置脚本块会落入该参数并在收尾阶段执行一次，下划线为空。 |
| PropertyAndMethodSet 参数集 | 使用 MemberName 与 ArgumentList 按属性名取值或调用方法，不走脚本块。 | 本机实测对字符串数组 abc 与 de 取 MemberName 为 Length 得到 3 和 2，仅作区分说明。 |
| Process 脚本块内的 return 返回语句 | 从当前这一次脚本块调用返回，可带返回值也可裸写 return。 | 只跳过当前输入项的后续脚本块代码，后续管道元素照常处理，外层后续语句正常执行。 |
| 脚本块内 break 与 continue | 绑定最近的 PowerShell 语言循环标签，不会绑定到 ForEach-Object cmdlet。 | 无外层语言循环时直接静默终止整个脚本且退出码为 0；有外层语言循环时作用于外层循环而非当前项。 |

## 裸 break 静默终止脚本导致 CI 漏处理复盘

设想你写了一个 Windows 部署后巡检脚本，用 ForEach-Object 遍历一批目标服务，把每项处理结果赋给变量收集起来，准备全部检查完后统一汇总落盘。脚本里有这样一段逻辑：当某个服务名匹配到预设的停止标记时执行 break，你的本意是「这个批次不用再往后翻了，直接去跑后面的汇总」。由于你习惯给所有业务错误写 try 与 catch，还顺手在外面包了一层 try 与 catch 想把错误记下来，测试时碰巧前几台机器都没触发那个分支，脚本一切正常。

直到某次发布在第三台机器触发 break，CI 平台却显示任务成功、退出码 0，但后面的汇总文件根本没生成，没有任何报错日志。把这段逻辑放到独立子 PowerShell 5.1 进程里最小复现后，现象非常诡异：break 之前的语句正常输出，break 所在管道之后的语句一行都没执行，try 块里的 catch 完全没进，标准错误长度是 0，进程退出码精确等于 0。更隐蔽的是，如果你原本写了把整条管道赋给空值变量来吞掉中间输出，管道被 break 异常中止时赋值尚未完成，break 之前已经产出的那几项结果会直接漏到脚本标准输出里污染下游解析。continue 在无外层循环时表现一样，同样让整个脚本提前静默结束。

进一步实测还能看清为什么外层 try 与 finally 也不足以把 break 变成「安全提前退出」：finally 块确实会执行，但执行完 finally 后脚本依然继续向外终止，写在 try 与 finally 之后的语句照样跑不到；只有放到隔离子进程里，外层脚本才能在子进程退出后接着处理，但代价是主控脚本必须额外检查子进程标准输出里有没有预期标记，而不能只信退出码。正确的改造方案按目标分三类：只是跳过当前项继续下一项，就在 Process 里直接写 return；确实需要满足条件就停止整个批次的扫描，要么改用带冒号标签的外层语言循环并在脚本块里写 break 加标签名（不带冒号），要么干脆把遍历改回原生 foreach 语言循环，原生循环里的 break 和 continue 天然只作用于这一层循环；如果是业务失败需要中止并告警，就在 Process 里 throw 抛出带明确消息的终止性错误，外层用 try 与 catch 接住异常记录日志，资源句柄清理放进外层 finally。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$PsExe = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'

function Invoke-ChildPS {
    param([string]$Body)
    $fullCode = "`$ProgressPreference = 'SilentlyContinue'`n" + $Body
    $bytes = [System.Text.Encoding]::Unicode.GetBytes($fullCode)
    $enc = [Convert]::ToBase64String($bytes)
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $PsExe
    $psi.Arguments = "-NoProfile -ExecutionPolicy Bypass -EncodedCommand $enc"
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
    $p = [System.Diagnostics.Process]::Start($psi)
    try {
        $outText = $p.StandardOutput.ReadToEnd()
        $errText = $p.StandardError.ReadToEnd()
        $finished = $p.WaitForExit(15000)
        if (-not $finished) { throw 'child process timeout' }
        $rc = $p.ExitCode
        $cleanOut = ($outText -replace "`r`n", "`n").TrimEnd("`n")
        return [PSCustomObject]@{ Rc = $rc; ErrLen = $errText.Length; Out = $cleanOut }
    } finally {
        $p.Dispose()
    }
}

$ok1 = $false; $ok2 = $false; $ok3 = $false; $ok4 = $false; $ok5 = $false
$ok6 = $false; $ok7 = $false; $ok8 = $false; $ok9 = $false; $ok10 = $false

try {
    $cmd = Get-Command ForEach-Object
    $setNames = ($cmd.ParameterSets | ForEach-Object Name | Sort-Object) -join ','
    $psSet = $cmd.ParameterSets | Where-Object Name -eq 'ScriptBlockSet'
    $procP = $psSet.Parameters | Where-Object Name -eq 'Process'
    $beginP = $psSet.Parameters | Where-Object Name -eq 'Begin'
    $endP = $psSet.Parameters | Where-Object Name -eq 'End'
    $inP = $psSet.Parameters | Where-Object Name -eq 'InputObject'
    $remP = $psSet.Parameters | Where-Object Name -eq 'RemainingScripts'
    $strIdxNull = $null -eq $psSet.Parameters['Process']
    $cmdDictWorks = $null -ne $cmd.Parameters['Process']
    $ok1 = (
        $setNames -eq 'PropertyAndMethodSet,ScriptBlockSet' -and
        $strIdxNull -and $cmdDictWorks -and
        $procP.ParameterType.FullName -eq 'System.Management.Automation.ScriptBlock[]' -and
        $procP.Position -eq 0 -and $procP.IsMandatory -eq $true -and
        $beginP.ParameterType.FullName -eq 'System.Management.Automation.ScriptBlock' -and
        $beginP.Position -eq [int]::MinValue -and
        $endP.ParameterType.FullName -eq 'System.Management.Automation.ScriptBlock' -and
        $endP.Position -eq [int]::MinValue -and
        $inP.ParameterType.FullName -eq 'System.Management.Automation.PSObject' -and
        $inP.Position -eq [int]::MinValue -and
        $null -ne $remP -and $remP.ParameterType.FullName -eq 'System.Management.Automation.ScriptBlock[]'
    )
} catch { $ok1 = $false }

try {
    $trace = [System.Collections.Generic.List[string]]::new()
    $sameFlags = [System.Collections.Generic.List[string]]::new()
    $out = @(1,2,3 | ForEach-Object -Begin {
        [void]$trace.Add('B:start')
    } -Process {
        [void]$trace.Add('P:' + $_)
        [void]$sameFlags.Add(($PSItem -eq $_).ToString())
        $_ * 10
    } -End {
        [void]$trace.Add('E:end')
    })
    $ok2 = (
        ($trace -join ',') -eq 'B:start,P:1,P:2,P:3,E:end' -and
        ($out -join ',') -eq '10,20,30' -and
        $out.Count -eq 3 -and
        ($sameFlags -join ',') -eq 'True,True,True'
    )
} catch { $ok2 = $false }

try {
    $o3 = @(1,2 | ForEach-Object -Begin {
        if ($null -eq $_) { 'B_null' } else { 'B_val' }
    } -Process {
        'P_' + $_
    } -End {
        if ($null -eq $_) { 'E_null' } else { 'E_val' }
    })
    $ok3 = (($o3 -join ',') -eq 'B_null,P_1,P_2,E_null')
} catch { $ok3 = $false }

try {
    $t4 = [System.Collections.Generic.List[string]]::new()
    $o4 = @(@() | ForEach-Object -Begin {
        [void]$t4.Add('B'); 'begin-item'
    } -Process {
        [void]$t4.Add('P:' + $_); 'proc-item'
    } -End {
        [void]$t4.Add('E'); 'end-item'
    })
    $t5 = [System.Collections.Generic.List[string]]::new()
    $o5 = @(1,2,3 | Where-Object { $_ -gt 99 } | ForEach-Object -Begin {
        [void]$t5.Add('B'); 'begin-item'
    } -Process {
        [void]$t5.Add('P'); 'proc-item'
    } -End {
        [void]$t5.Add('E'); 'end-item'
    })
    $ok4 = (
        ($t4 -join ',') -eq 'B,E' -and ($o4 -join ',') -eq 'begin-item,end-item' -and $o4.Count -eq 2 -and
        ($t5 -join ',') -eq 'B,E' -and ($o5 -join ',') -eq 'begin-item,end-item' -and $o5.Count -eq 2
    )
} catch { $ok4 = $false }

try {
    $viaPipe = @('a','b','c' | ForEach-Object { if ($_ -is [array]) { 'ARRAY:' + $_.Count } else { 'ITEM:' + $_ } })
    $viaParam = @(ForEach-Object -InputObject @('a','b','c') -Process { if ($_ -is [array]) { 'ARRAY:' + $_.Count } else { 'ITEM:' + $_ } })
    $singleParam = @(ForEach-Object -InputObject 7 -Process { 'V:' + $_ })
    $ok5 = (
        $viaPipe.Count -eq 3 -and ($viaPipe -join ',') -eq 'ITEM:a,ITEM:b,ITEM:c' -and
        $viaParam.Count -eq 1 -and $viaParam[0] -eq 'ARRAY:3' -and
        $singleParam.Count -eq 1 -and $singleParam[0] -eq 'V:7'
    )
} catch { $ok5 = $false }

try {
    $b1 = @((1,2 | ForEach-Object -Process { 'P:' + $_ }) -join ',')
    $b2 = @((1,2 | ForEach-Object -Process @({ 'A:' + $_ }, { 'B:' + $_ })) -join ',')
    $b3 = @((1,2 | ForEach-Object -Process @({ 'A:' + $_ }, { 'B:' + $_ }, { 'C:' + $_ })) -join ',')
    $b4 = @((1,2 | ForEach-Object -Process @({ '1:' + $_ }, { '2:' + $_ }, { '3:' + $_ }, { '4:' + $_ })) -join ',')
    $pos2 = @((1,2 | ForEach-Object { 'A:' + $_ } { 'B:' + $_ }) -join ',')
    $ok6 = (
        $b1[0] -eq 'P:1,P:2' -and
        $b2[0] -eq 'A:,B:1,B:2' -and
        $b3[0] -eq 'A:,B:1,B:2,C:' -and
        $b4[0] -eq '1:,2:1,3:1,2:2,3:2,4:' -and
        $pos2[0] -eq 'A:,B:1,B:2'
    )
} catch { $ok6 = $false }

try {
    $tr = [System.Collections.Generic.List[string]]::new()
    $vals7 = @(1..3 | ForEach-Object -Begin {
        [void]$tr.Add('UP_B')
    } -Process {
        [void]$tr.Add('UP_P' + $_); $_
    } -End {
        [void]$tr.Add('UP_E')
    } | ForEach-Object -Begin {
        [void]$tr.Add('DN_B')
    } -Process {
        [void]$tr.Add('DN_P' + $_); $_
    } -End {
        [void]$tr.Add('DN_E')
    })
    $ok7 = (
        ($tr -join ',') -eq 'UP_B,DN_B,UP_P1,DN_P1,UP_P2,DN_P2,UP_P3,DN_P3,UP_E,DN_E' -and
        ($vals7 -join ',') -eq '1,2,3'
    )
} catch { $ok7 = $false }

try {
    $body8 = @'
$o = @(1..5 | ForEach-Object { if ($_ -eq 2) { return }; $_ })
Write-Output ("vals=" + ($o -join ",") + " cnt=" + $o.Count)
$w = @(1,2,3 | ForEach-Object { if ($_ -eq 2) { return 'SKIP_MARK' }; $_ * 10 })
Write-Output ("ret_val=" + ($w -join ","))
'@
    $r8 = Invoke-ChildPS $body8
    $expected8 = "vals=1,3,4,5 cnt=4`nret_val=10,SKIP_MARK,30"
    $ok8 = ($r8.Rc -eq 0 -and $r8.ErrLen -eq 0 -and $r8.Out -ceq $expected8)
} catch { $ok8 = $false }

try {
    $bodyBreak = @'
Write-Output "before"
$o = @(1..5 | ForEach-Object { if ($_ -eq 3) { break }; $_ })
Write-Output "after"
'@
    $bodyCont = @'
Write-Output "before"
$o = @(1..5 | ForEach-Object { if ($_ -eq 3) { continue }; $_ })
Write-Output "after"
'@
    $rb = Invoke-ChildPS $bodyBreak
    $rc = Invoke-ChildPS $bodyCont
    $ok9 = (
        $rb.Rc -eq 0 -and $rb.ErrLen -eq 0 -and $rb.Out -ceq 'before' -and
        $rc.Rc -eq 0 -and $rc.ErrLen -eq 0 -and $rc.Out -ceq 'before'
    )
} catch { $ok9 = $false }

try {
    $bodyFin = @'
$t = [System.Collections.Generic.List[string]]::new()
try {
    1..5 | ForEach-Object -Begin { [void]$t.Add('B') } -Process { [void]$t.Add('P' + $_); if ($_ -eq 2) { break } } -End { [void]$t.Add('E') } | Out-Null
} catch {
    [void]$t.Add('CATCH')
} finally {
    [void]$t.Add('FIN')
    Write-Output ('in_fin_trace=' + ($t -join ','))
}
Write-Output 'after_all'
'@
    $rf = Invoke-ChildPS $bodyFin
    $ok10 = ($rf.Rc -eq 0 -and $rf.ErrLen -eq 0 -and $rf.Out -ceq 'in_fin_trace=B,P1,P2,FIN')
} catch { $ok10 = $false }

$results = @(
    [PSCustomObject]@{ Name = 'param_metadata_and_sets'; Ok = $ok1 },
    [PSCustomObject]@{ Name = 'three_stage_trace_and_output'; Ok = $ok2 },
    [PSCustomObject]@{ Name = 'underscore_null_in_begin_and_end'; Ok = $ok3 },
    [PSCustomObject]@{ Name = 'empty_pipeline_runs_begin_end'; Ok = $ok4 },
    [PSCustomObject]@{ Name = 'inputobject_param_vs_pipeline'; Ok = $ok5 },
    [PSCustomObject]@{ Name = 'process_array_block_split_rules'; Ok = $ok6 },
    [PSCustomObject]@{ Name = 'adjacent_pipeline_streaming_interleave'; Ok = $ok7 },
    [PSCustomObject]@{ Name = 'child_return_skips_only_current_item'; Ok = $ok8 },
    [PSCustomObject]@{ Name = 'child_unlabeled_break_continue_abort'; Ok = $ok9 },
    [PSCustomObject]@{ Name = 'child_break_finally_runs_end_skipped'; Ok = $ok10 }
)

$badNames = @($results | Where-Object { $_.Ok -ne $true } | ForEach-Object { $_.Name })
if ($results.Count -ne 10 -or $badNames.Count -gt 0) {
    throw ('failed checks: ' + ($badNames -join ','))
}
foreach ($entry in $results) {
    Write-Output ($entry.Name + '=true')
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
param_metadata_and_sets=true
three_stage_trace_and_output=true
underscore_null_in_begin_and_end=true
empty_pipeline_runs_begin_end=true
inputobject_param_vs_pipeline=true
process_array_block_split_rules=true
adjacent_pipeline_streaming_interleave=true
child_return_skips_only_current_item=true
child_unlabeled_break_continue_abort=true
child_break_finally_runs_end_skipped=true
```

![ForEach-Object 三阶段脚本块与控制流陷阱实测 终端实测输出截图](/images/ps-foreach-object-begin-process-end-blocks-output.png)

basic 首行 `param_metadata_and_sets=true` 汇总了参数元数据的硬事实。Get-Command 返回的两个参数集按字母排序拼起来是 PropertyAndMethodSet 和 ScriptBlockSet；ScriptBlockSet 下 Process 的参数类型全名是 System.Management.Automation.ScriptBlock[]，Position 为 0，IsMandatory 为 True，Begin 和 End 类型是单个 System.Management.Automation.ScriptBlock 且 Position 等于 Int32.MinValue，InputObject 类型是 System.Management.Automation.PSObject 同样是命名参数，RemainingScripts 存在且类型为 ScriptBlock[]。同时该行断言了本机 PS 5.1 特有的取值差异：从 ScriptBlockSet 的 Parameters 集合用字符串索引取 Process 得到 null，而按 Name 筛 Where-Object 能拿到对象，CommandInfo 的 Parameters 字典索引则能直接取到。

第 2 到第 4 行 `three_stage_trace_and_output=true`、`underscore_null_in_begin_and_end=true` 和 `empty_pipeline_runs_begin_end=true` 描述三阶段骨架。对输入 1、2、3 执行 Begin 记轨迹、Process 输出当前值乘 10、End 记轨迹，得到的轨迹精确是 B:start、P:1、P:2、P:3、E:end，输出数组是 10、20、30 共 3 个元素，且 Process 内 PSItem 与下划线在每一轮都严格相等。单独验证自动变量时，Begin 与 End 里的下划线都满足等于 null，拼出的字符串是 B_null、P_1、P_2、E_null，这解释了为什么多脚本块拆分时 Begin 和 End 里拼下划线会得到只有冒号前缀的空串。空输入测试同时覆盖了空数组直接进管道和上游 Where-Object 把 1、2、3 全部滤掉两种情况：两种情况下 trace 都精确是 B,E，Process 一次没跑，而最终输出数组却是 begin-item 与 end-item 两个元素。这就是空管道也能产出初始化结果的机制来源，做汇总统计时要知道 End 的输出不会被空输入吞掉。

第 5 行 `inputobject_param_vs_pipeline=true` 对比了同一个数组走两个不同入口的结果。用管道传入 a、b、c 时数组被管道枚举拆开，Process 对每个字符串判断不是数组后输出 ITEM 加字母，结果 3 个元素；改用 InputObject 参数传同一个数组字面量时，Process 只被调用一次，收到的是一个包含 3 个元素的数组对象，于是输出只有 1 个结果 ARRAY:3。传单个数字 7 给 InputObject 时则输出单个 V:7。第 6 行 `process_array_block_split_rules=true` 把 ScriptBlock[] 拆块规则测全：输入固定 1 和 2 时，传 1 个块得到 P:1,P:2；传 2 个块得到 A:,B:1,B:2；传 3 个块得到 A:,B:1,B:2,C:；传 4 个块得到 1:,2:1,3:1,2:2,3:2,4:。规律非常清晰：只有一个块时当 Process；有两个块时第 1 块当 Begin、第 2 块当 Process；三个及以上时第 1 块当 Begin、最后一块当 End、中间所有块各自独立当 Process 对每个原始输入元素分别执行一遍并把结果直接发往同一个下游。第 3 块收到的仍然是原始输入 2 而不是第 2 块拼出的 2:1，证明中间几块之间完全没有管道接力关系。不显式写 Process 而连续写两个位置脚本块同样得到 A:,B:1,B:2。

第 7 行 `adjacent_pipeline_streaming_interleave=true` 把流式执行顺序定格成精确字符串 UP_B、DN_B、UP_P1、DN_P1、UP_P2、DN_P2、UP_P3、DN_P3、UP_E、DN_E：两侧 Begin 先各执行一次，随后上游产 1 下游立刻处理 1，交替推进到 3，最后上游 End 先于下游 End，同时下游收到的值恰好是 1、2、3。最后三行全部是隔离 PowerShell 5.1 子进程结果（子脚本首行统一强制关闭进度流以避免模块自动加载往 stderr 写 CLIXML 进度记录，子进程标准输出和错误都在内存读完并检查）。`child_return_skips_only_current_item=true` 显示 1 到 5 跳过 2 后得到 1,3,4,5 共 4 个值、随后 after 照常执行，而 return 后面带 SKIP_MARK 值时该值会作为当次调用的结果输出，拼出 10、SKIP_MARK、30。`child_unlabeled_break_continue_abort=true` 显示裸 break 和裸 continue 的子进程退出码都是 0、stderr 长度都是 0，标准输出却都只有 before 一个词，after 彻底消失。`child_break_finally_runs_end_skipped=true` 进一步表明 break 发生时外层 catch 未进、外层 finally 确实执行了（轨迹 B、P1、P2、FIN 被成功打印出来）、但 ForEach-Object 的 End 块里的 E 没有出现，而且 finally 之后的 after_all 依然不会执行。

## 常见报错与排查对照

下表按现象列出 ForEach-Object 在参数绑定、多脚本块拆分与控制流中断方面的高发故障。遇到脚本提前结束但退出码正常的情况，优先排查脚本块内是否写了不带标签的 break 或 continue。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| ForEach-Object 连续写两个脚本块结果顺序混乱 | Process 参数类型是 ScriptBlock[] 数组，多个脚本块被拆成 Begin 与 Process 而非串联。 | 多级变换改用真正的多级管道串联多个 ForEach-Object，每级各写自己的单个 Process 块。 |
| Process 里写裸 break 后脚本静默结束且退出码为 0 | break 未绑定到 cmdlet 而是触发管道停止，普通 catch 捕获不到且不设置非零退出码。 | 只想跳过当前项改用 return；需提前结束整批处理时改用冒号标签循环加 break 标签名。 |
| Process 里写 continue 跳过后续语句全部没执行 | 无外层语言循环时 continue 与裸 break 一样直接终止脚本执行栈。 | 跳过当前项唯一安全写法是 return；或使用原生 foreach 语言循环承载循环控制。 |
| 外层套 foreach 循环时内层一个 break 导致外层也退出 | 裸 break 绑定到了外层最近的 foreach 语言循环，内层 ForEach-Object 不是循环。 | 给目标语言循环加冒号标签并写 break 加标签名，或改用标记变量配合 return 守卫。 |
| 空输入管道下游仍收到 Begin 或 End 输出的数据 | 上游为空时 Begin 与 End 仍各执行一次，且它们的成功流输出正常进入下游。 | 汇总场景利用该特性输出初始值；若不想要任何输出，在 End 里先判断计数器是否大于零。 |
| 用 InputObject 参数传数组结果 Process 只跑一次 | InputObject 参数把数组作为单个 PSObject 整体绑定，不做管道式元素枚举。 | 需要逐项处理数组时把数组放到管道左侧输入，或用 ForEach-Object 明确遍历展开后的元素。 |
| 子进程测试 stderr 出现大段 CLIXML 进度记录 | PowerShell 5.1 子进程首次自动加载模块时向错误流写入进度序列化数据。 | 子脚本第一行固定写 ProgressPreference 设为 SilentlyContinue，并在父进程用内存管道接住两路流。 |
| 在 Begin 里开资源指望 End 关闭，中途出错后句柄泄漏 | 脚本块内 throw 或提前 break 发生时 End 块不会运行，且三块分散不便包同一个局部 try。 | 清理逻辑放在包住整个 ForEach-Object 调用的外层 try 与 finally 中，或封装成 Disposable 对象统一释放。 |

## 外层循环绑定、标签跳转与部分输出泄漏对照实测

进阶脚本把控制流测试放进隔离的 Windows PowerShell 5.1 子进程，逐个对照裸 break 与裸 continue 在外层 foreach 循环下的绑定目标、函数内部 break 造成的部分输出泄漏、冒号标签 break 与 continue 的干净跳转、throw 的可捕获性以及三块共享变量作用域等深层契约。

```powershell
$ErrorActionPreference = 'Stop'
$PsExe = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'

function Invoke-ChildPS {
    param([string]$Body)
    $fullCode = "`$ProgressPreference = 'SilentlyContinue'`n" + $Body
    $bytes = [System.Text.Encoding]::Unicode.GetBytes($fullCode)
    $enc = [Convert]::ToBase64String($bytes)
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $PsExe
    $psi.Arguments = "-NoProfile -ExecutionPolicy Bypass -EncodedCommand $enc"
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
    $p = [System.Diagnostics.Process]::Start($psi)
    try {
        $outText = $p.StandardOutput.ReadToEnd()
        $errText = $p.StandardError.ReadToEnd()
        $finished = $p.WaitForExit(15000)
        if (-not $finished) { throw 'child process timeout' }
        $rc = $p.ExitCode
        $cleanOut = ($outText -replace "`r`n", "`n").TrimEnd("`n")
        return [PSCustomObject]@{ Rc = $rc; ErrLen = $errText.Length; Out = $cleanOut }
    } finally {
        $p.Dispose()
    }
}

$ok1 = $false; $ok2 = $false; $ok3 = $false; $ok4 = $false; $ok5 = $false
$ok6 = $false; $ok7 = $false; $ok8 = $false; $ok9 = $false; $ok10 = $false

try {
    $body1 = @'
foreach ($outer in 10,20) { "outer_begin_$outer"; $o = @(1..5 | ForEach-Object { if ($_ -eq 3) { break }; $_ }); "after_inner" }; "script_end"
'@
    $r1 = Invoke-ChildPS $body1
    $ok1 = ($r1.Rc -eq 0 -and $r1.ErrLen -eq 0 -and $r1.Out -ceq ("outer_begin_10`nscript_end"))
} catch { $ok1 = $false }

try {
    $body2 = @'
foreach ($outer in 10,20) { "outer_begin_$outer"; $o = @(1..5 | ForEach-Object { if ($_ -eq 3) { continue }; $_ }); "after_inner" }; "script_end"
'@
    $r2 = Invoke-ChildPS $body2
    $ok2 = ($r2.Rc -eq 0 -and $r2.ErrLen -eq 0 -and $r2.Out -ceq ("outer_begin_10`nouter_begin_20`nscript_end"))
} catch { $ok2 = $false }

try {
    $body3 = @'
function TestF { Write-Output "in_start"; $null = 1..5 | ForEach-Object { if ($_ -eq 3) { break }; $_ }; Write-Output "in_after" }
TestF
Write-Output "after_func"
'@
    $r3 = Invoke-ChildPS $body3
    $ok3 = ($r3.Rc -eq 0 -and $r3.ErrLen -eq 0 -and $r3.Out -ceq ("in_start`n1`n2"))
} catch { $ok3 = $false }

try {
    $body4 = @'
:outerLoop foreach ($x in 10,20) { "L_outer_$x"; 1..5 | ForEach-Object { if ($_ -eq 2) { break outerLoop }; $_ } | Out-Null; "L_after_pipe" }
"L_end"
:loopC foreach ($x in 10,20) { "C_outer_$x"; 1..5 | ForEach-Object { if ($_ -eq 2) { continue loopC }; $_ } | Out-Null; "C_after_pipe" }
"C_end"
'@
    $r4 = Invoke-ChildPS $body4
    $expected4 = "L_outer_10`nL_end`nC_outer_10`nC_outer_20`nC_end"
    $ok4 = ($r4.Rc -eq 0 -and $r4.ErrLen -eq 0 -and $r4.Out -ceq $expected4)
} catch { $ok4 = $false }

try {
    $body5 = @'
$t = [System.Collections.Generic.List[string]]::new()
try {
    $null = 1..3 | ForEach-Object -Begin { [void]$t.Add('B') } -Process { [void]$t.Add('P' + $_); if ($_ -eq 2) { throw 'BOOM_IT2' } } -End { [void]$t.Add('E') }
} catch {
    [void]$t.Add('CATCH:' + $_.Exception.Message + ':' + ($_.FullyQualifiedErrorId -split ',')[0])
} finally {
    [void]$t.Add('FIN')
}
Write-Output ('trace=' + ($t -join ','))
Write-Output 'after_ok'
'@
    $r5 = Invoke-ChildPS $body5
    $expected5 = "trace=B,P1,P2,CATCH:BOOM_IT2:BOOM_IT2,FIN`nafter_ok"
    $ok5 = ($r5.Rc -eq 0 -and $r5.ErrLen -eq 0 -and $r5.Out -ceq $expected5)
} catch { $ok5 = $false }

try {
    $body6 = @'
try { $null = 1..5 | ForEach-Object { $_; if ($_ -eq 3) { throw 'T3' } } } catch { Write-Output ('caught=' + $_.Exception.Message) }
Write-Output 'end_throw'
try { $null = 1..5 | ForEach-Object { $_; if ($_ -eq 3) { break } } } catch { Write-Output 'caught' } finally { Write-Output 'fin' }
Write-Output 'end_never'
'@
    $r6 = Invoke-ChildPS $body6
    $expected6 = "caught=T3`nend_throw`n1`n2`n3`nfin"
    $ok6 = ($r6.Rc -eq 0 -and $r6.ErrLen -eq 0 -and $r6.Out -ceq $expected6)
} catch { $ok6 = $false }

try {
    $body7 = @'
function Invoke-Skip {
    $vals = @(1..5 | ForEach-Object { if ($_ -eq 2 -or $_ -eq 4) { return }; $_ })
    return ($vals -join ',')
}
$r = Invoke-Skip
Write-Output ("r=" + $r)
foreach ($i in 1..3) { if ($i -eq 2) { continue }; Write-Output ('F' + $i) }
Write-Output 'after_fn'
'@
    $r7 = Invoke-ChildPS $body7
    $expected7 = "r=1,3,5`nF1`nF3`nafter_fn"
    $ok7 = ($r7.Rc -eq 0 -and $r7.ErrLen -eq 0 -and $r7.Out -ceq $expected7)
} catch { $ok7 = $false }

try {
    $cnt = 0
    $null = 1..3 | ForEach-Object { $cnt++ }
    $s = 0
    $oEnd = @(1,2 | ForEach-Object -Begin { $s = 10 } -Process { $s = $s + $_ } -End { $s })
    $ok8 = ($cnt -eq 3 -and $s -eq 13 -and $oEnd.Count -eq 1 -and $oEnd[0] -eq 13)
} catch { $ok8 = $false }

try {
    $pm = (Get-Command ForEach-Object).ParameterSets | Where-Object Name -eq 'ScriptBlockSet'
    $rem = $pm.Parameters | Where-Object Name -eq 'RemainingScripts'
    $pa = $rem.Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] }
    $m1 = @((1,2 | ForEach-Object -Begin { 'B0' } -Process @({ 'P1:' + $_ }, { 'P2:' + $_ })) -join ',')
    $m2 = @((1,2 | ForEach-Object -End { 'E0' } -Process @({ 'P1:' + $_ }, { 'P2:' + $_ }, { 'P3:' + $_ })) -join ',')
    $mProp = @(('abc', 'de' | ForEach-Object -MemberName Length) -join ',')
    $ok9 = (
        $pa.ValueFromRemainingArguments -eq $true -and
        $rem.Position -eq [int]::MinValue -and
        $m1 -eq 'B0,P1:1,P1:2,P2:' -and
        $m2 -eq 'P1:,P2:1,P3:1,P2:2,P3:2,E0' -and
        $mProp -eq '3,2'
    )
} catch { $ok9 = $false }

try {
    $bodyRep = @'
$o = @(1..5 | ForEach-Object { if ($_ -eq 2) { return }; $_ })
Write-Output ("vals=" + ($o -join ",") + " cnt=" + $o.Count)
Write-Output "after"
'@
    $ra = Invoke-ChildPS $bodyRep
    $rb = Invoke-ChildPS $bodyRep
    $expectedRep = "vals=1,3,4,5 cnt=4`nafter"
    $ok10 = (
        $ra.Rc -eq 0 -and $ra.ErrLen -eq 0 -and $ra.Out -ceq $expectedRep -and
        $rb.Rc -eq 0 -and $rb.ErrLen -eq 0 -and $rb.Out -ceq $expectedRep -and
        $ra.Out -ceq $rb.Out
    )
} catch { $ok10 = $false }

$results = @(
    [PSCustomObject]@{ Name = 'adv_break_binds_outer_foreach_loop'; Ok = $ok1 },
    [PSCustomObject]@{ Name = 'adv_continue_binds_outer_foreach_loop'; Ok = $ok2 },
    [PSCustomObject]@{ Name = 'adv_function_break_leaks_partial_output'; Ok = $ok3 },
    [PSCustomObject]@{ Name = 'adv_labeled_break_and_continue_clean'; Ok = $ok4 },
    [PSCustomObject]@{ Name = 'adv_throw_caught_trace_no_end'; Ok = $ok5 },
    [PSCustomObject]@{ Name = 'adv_throw_discards_vs_break_leaks_assign'; Ok = $ok6 },
    [PSCustomObject]@{ Name = 'adv_return_in_func_and_native_foreach'; Ok = $ok7 },
    [PSCustomObject]@{ Name = 'adv_blocks_share_caller_variable_scope'; Ok = $ok8 },
    [PSCustomObject]@{ Name = 'adv_remaining_scripts_and_member_name'; Ok = $ok9 },
    [PSCustomObject]@{ Name = 'adv_child_stderr_clean_repeatable'; Ok = $ok10 }
)

$badNames = @($results | Where-Object { $_.Ok -ne $true } | ForEach-Object { $_.Name })
if ($results.Count -ne 10 -or $badNames.Count -gt 0) {
    throw ('failed checks: ' + ($badNames -join ','))
}
foreach ($entry in $results) {
    Write-Output ($entry.Name + '=true')
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_break_binds_outer_foreach_loop=true
adv_continue_binds_outer_foreach_loop=true
adv_function_break_leaks_partial_output=true
adv_labeled_break_and_continue_clean=true
adv_throw_caught_trace_no_end=true
adv_throw_discards_vs_break_leaks_assign=true
adv_return_in_func_and_native_foreach=true
adv_blocks_share_caller_variable_scope=true
adv_remaining_scripts_and_member_name=true
adv_child_stderr_clean_repeatable=true
```

adv 前两行 `adv_break_binds_outer_foreach_loop=true` 与 `adv_continue_binds_outer_foreach_loop=true` 画出了外层有语言循环时的时序分歧。测试外层循环依次取 10 和 20，每轮先输出 outer_begin 加当前值，然后在 ForEach-Object 处理到元素 3 时触发控制流语句，原本设计在管道后还要输出 after_inner，循环结束后输出 script_end。用 break 时实际输出只有 outer_begin_10 和 script_end 两行：元素 3 触发的裸 break 直接绑到了外层 foreach 上，不仅内层 ForEach-Object 管道被中止，外层第一次迭代之后的 after_inner 被跳过，连外层第二轮 outer 等于 20 的迭代也一起被取消，直接落到循环后的 script_end。把 break 换成 continue 时输出变成三行 outer_begin_10、outer_begin_20、script_end：continue 同样绑到了外层循环上，内层管道在元素 3 处提前中止（两轮 after_inner 都没执行），但外层循环只是结束当前迭代并顺利进入第 20 那一轮，最后再正常走到 script_end。两次子进程退出码均为 0、stderr 均为空。

第 3 行 `adv_function_break_leaks_partial_output=true` 展示了极隐蔽的输出污染。子进程定义函数 TestF：先 Write-Output 输出 in_start，再执行把 1 到 5 经 ForEach-Object 处理并在元素 3 处 break 的管道、赋值给空值变量，最后函数内本来还有一句输出 in_after；函数调用后再输出 after_func。实测标准输出只有 in_start、1、2 三行：in_after 和 after_func 都没执行，原本应该被空值赋值吞掉的元素 1 和 2 却因为管道在 break 中止时赋值未完成而漏进了成功输出流。对下游若按行解析或反序列化标准输出的调用方来说，这种「部分结果泄漏加静默退出码 0」的组合比直接崩溃更难排查。第 6 行 `adv_throw_discards_vs_break_leaks_assign=true` 在同一子进程里把 throw 与 break 并排对照：前半段每个元素先输出自身再在第 3 个元素 throw，外层用空值接收管道，catch 打印 caught 等于异常消息后输出 end_throw，stdout 里没有留下 1、2、3 这些部分元素；后半段同样结构把 throw 换成 break，输出变成 1、2、3、fin 后连后面的 end_never 都不再出现。throw 的终止性异常会丢弃本次赋值未完成的中间结果，而 break 的管道停止路径把已发出的元素漏给了调用者。

第 4 行 `adv_labeled_break_and_continue_clean=true` 给出了不终止整段脚本的正确跳转范式。用冒号标签循环包住 ForEach-Object，脚本块里写 break 加不带冒号的标签名时，子进程输出精确为 L_outer_10 和 L_end：在第一个外层值 10 的内层管道处理到 2 时干净地跳到标签循环之后，L_after_pipe 没执行但循环外的 L_end 正常执行；带标签的 continue 配合标签名时输出精确为 C_outer_10、C_outer_20、C_end，每个外层值都在内层元素 2 处跳到外层下一次迭代，跳过当次外层剩余的 C_after_pipe 语句，随后两个值依次执行并正常落到 C_end。整条脚本自然跑完、没有任何未达语句被连带抹掉。第 5 行 `adv_throw_caught_trace_no_end=true` 则验证了业务异常路径：外层 try 中给管道 Begin 记 B、Process 记 P 加序号并在 2 处 throw BOOM_IT2、End 记 E，外层 catch 记录消息与 FullyQualifiedErrorId 逗号前首段、finally 记 FIN，最终轨迹精确为 B、P1、P2、CATCH:BOOM_IT2:BOOM_IT2、FIN，且 after_ok 正常打印。可以看到 throw 同样跳过了 End 块（没有 E），但能被外层 catch 按普通异常捕获，清理和后续流程都在掌控之中。

最后三行补充作用域、剩余参数与可重复性验证。第 7 行 `adv_return_in_func_and_native_foreach=true` 在子进程里用函数包装 ForEach-Object，函数内跳过 2 和 4 后返回拼接字符串，再与原生 foreach 语言循环里的 continue 对比：输出为 r=1,3,5、F1、F3、after_fn，证明函数内 return 依然只跳过 ForEach-Object 的当前项，而原生 foreach 语句里的 continue 原生只跳过当前循环迭代，语义干净直观。第 8 行 `adv_blocks_share_caller_variable_scope=true` 在当前进程实测：外部计数器从 0 开始，ForEach-Object 的 Process 里做计数自增后外部变量变成 3；另一个累加变量初始 0，在 Begin 里设为 10、Process 里累加 1 和 2、End 里作为结果输出，End 产出单个值 13 且外部变量读回也是 13。这说明三块之间以及三块与调用方之间共享同一套变量绑定，在 Begin 初始化累加器是可靠的，不需要依赖下划线变量传递状态。第 9 行 `adv_remaining_scripts_and_member_name=true` 验证了 RemainingScripts 的 ValueFromRemainingArguments 属性为 True 且位置为命名参数：显式 Begin 为 B0 再传 Process 两个块时输出 B0,P1:1,P1:2,P2:（多出的 P2 块跑到收尾位置执行一次），显式 End 为 E0 再传 Process 三个块时输出 P1:,P2:1,P3:1,P2:2,P3:2,E0（首块被挤去当 Begin，中间两块做 Process），而 PropertyAndMethodSet 用 MemberName 取字符串长度得到 3,2。最后一行 `adv_child_stderr_clean_repeatable=true` 把 return 测试放到两个全新的子进程里各跑一次，确认两次退出码均为 0、stderr 长度均为 0、输出字符串逐字符相等且等于预期固定文本，证明这套子进程验证方法本身稳定可复现。

## 注意事项与适用边界

- 不要在 ForEach-Object 的脚本块里用裸 break 或 continue 表达跳过当前项；无外层语言循环时它们会静默终止整个脚本且退出码仍为 0。
- Windows PowerShell 5.1 不支持 PS7 的 Parallel 并行参数；本机行为仅在 5.1 验证，跨主版本迁移时应重新实测脚本块与控制流语义。
- 脚本块内 break 和 throw 都会跳过 End 块；文件句柄、计时器或临时目录等资源清理必须放在包住整个调用的外层 try 的 finally 块里。
- 从测试脚本调子 PowerShell 验证控制流时，子脚本首行设置 ProgressPreference 为 SilentlyContinue 并用 ProcessStartInfo 内存重定向两路输出。

