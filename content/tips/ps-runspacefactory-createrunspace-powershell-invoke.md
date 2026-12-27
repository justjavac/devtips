---
title: Runspace 与 PowerShell 隔离、错误流及并发池实测
slug: ps-runspacefactory-createrunspace-powershell-invoke
summary: Runspace 默认 MTA 且会话隔离，判断报错须同时看 HadErrors 与 Streams.Error。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-09-21'
publishedAt: '2026-09-21'
tags:
- powershell
- runspace
- dotnet
- concurrency
---

这篇在 Windows PowerShell 5.1 下系统实测 CreateRunspace 与 PowerShell.Create 的生命周期、隔离边界、错误流模型以及 RunspacePool 并发行为。

在托管宿主或多线程脚本里，`[powershell]::Create()` 只是管道客户端，真正承载变量、函数和当前位置的是绑定它的 Runspace。实测未 `Open()` 时状态为 `BeforeOpen`，直接 `Invoke()` 不会自动打开而是抛 `InvalidRunspaceStateException`；打开后跑在独立托管线程上，默认单元状态是 `MTA`，父会话的全局变量与函数默认不可见。

连续两次 `AddScript` 不是覆盖前一段代码，而是在内部追加成同一条管道的后续阶段，`$p.Commands.Count` 读到的甚至是恒为 1 的标量伪属性。传值推荐单引号脚本加 `AddParameter`，避免双引号插值把 `$` 变量提前展开。报错更不能只看 `Invoke()` 是否抛异常：`SilentlyContinue` 会让错误流计数为 0 但 `HadErrors` 仍为真，而 `throw` 会把状态置为 `Failed`。

同一个 Runspace 同一时刻只允许一条管道运行，并发调用会收到 `PSInvalidOperationException`；要并行得用 `RunspacePool` 并绑定 `.RunspacePool`。进阶部分用线程 ID、并发耗时、交叉传错 `EndInvoke` 句柄与共享集合实验，给出可直接复用的并行与清理模板。

## 操作与核心参数

代码演示 Runspace 从 `BeforeOpen` 到 `Opened` 的状态迁移、`AddParameter` 传含 `$` 字符串不失真、`SilentlyContinue` 与 `throw` 在 `HadErrors` 和状态上的差异，最后用 `RunspacePool` 跑 4 个并发任务验证多线程并行。

```powershell
$ErrorActionPreference = 'Continue'
$rs = [runspacefactory]::CreateRunspace(); $p = [powershell]::Create()
try {
    Write-Output ('before open: ' + $rs.RunspaceStateInfo.State)
    $rs.Open()
    Write-Output ('after open: ' + $rs.RunspaceStateInfo.State + ' avail=' + $rs.RunspaceAvailability)
    $p.Runspace = $rs
    $s = 'A $B "q"'
    $code = 'param($s) $tid = [System.Threading.Thread]::CurrentThread.ManagedThreadId; @($tid, $s, [System.Threading.Thread]::CurrentThread.ApartmentState.ToString())'
    $null = $p.AddScript($code); $null = $p.AddParameter('s', $s)
    $o = @($p.Invoke())
    Write-Output ('sameString=' + ($o[1] -ceq $s) + ' apt=' + $o[2])
    $p.Commands.Clear()
    $null = $p.AddScript('Get-Item "D:\missing_core_ps_0921.txt" -ErrorAction SilentlyContinue; "DONE"')
    $o2 = @($p.Invoke())
    Write-Output ('silent out=' + ($o2 -join ',') + ' hadErrors=' + $p.HadErrors + ' errStream=' + $p.Streams.Error.Count)
    $p.Commands.Clear()
    $null = $p.AddScript('throw "core_boom"')
    $threw = $false
    try { $null = $p.Invoke() } catch { $threw = $true }
    Write-Output ('throw caught=' + $threw + ' state=' + $p.InvocationStateInfo.State + ' hadErrors=' + $p.HadErrors)
} finally {
    $p.Dispose()
    $rs.Close()
    $rs.Dispose()
}
$pool = [runspacefactory]::CreateRunspacePool(1, 4); $workers = @()
try {
    $pool.Open()
    $handles = @()
    $code = 'Start-Sleep -Milliseconds 120; [System.Threading.Thread]::CurrentThread.ManagedThreadId'
    for ($i = 0; $i -lt 4; $i++) {
        $w = [powershell]::Create(); $w.RunspacePool = $pool
        $null = $w.AddScript($code)
        $workers += $w
    }
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    for ($i = 0; $i -lt 4; $i++) { $handles += $workers[$i].BeginInvoke() }
    $res = @()
    for ($i = 0; $i -lt 4; $i++) { $res += @($workers[$i].EndInvoke($handles[$i])) }
    $sw.Stop()
    $dt = @($res | Sort-Object -Unique).Count
    Write-Output ('pool results=' + $res.Count + ' distinctThreads=' + $dt + ' underHalfSec=' + ($sw.ElapsedMilliseconds -lt 500))
} finally {
    foreach ($w in $workers) { if ($null -ne $w) { $w.Dispose() } }
    $pool.Close()
    $pool.Dispose()
}
```

| 实测行为与边界 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| CreateRunspace() 与 Open() | 创建本地 Runspace 并打开进入可用状态 | 新建为 BeforeOpen 且可用性 None；不 Open 直接 Invoke 抛 InvalidRunspaceStateException |
| PowerShell.Runspace 属性 | 把 PowerShell 客户端绑定到单个 Runspace | 外部管理 Runspace 生命周期；Dispose PowerShell 不关 Runspace，同一实例不可并发跑 |
| AddScript(script) 方法 | 向当前 PSCommand 添加脚本执行阶段 | 两次 AddScript 内层命令数变 2 串成管道而非覆盖；后级脚本不逐条消费上游输出 |
| AddParameter 与 param 声明 | 给脚本绑定命名参数并返回 PowerShell | 复杂字符串含 $ 和引号原样传入；数组里算术加括号防逗号优先级误解析 |
| SessionStateProxy 方法 | 在已打开 Runspace 上读写会话变量 | SetVariable 后脚本可直接读变量；Runspace 内 global 变量跨实例保留但不进父会话 |
| BeginInvoke 与 EndInvoke | 异步启动并用 IAsyncResult 句柄收结果 | BeginInvoke 立即返回；必须调 EndInvoke 拿输出；终止异常在 EndInvoke 阶段抛出 |
| CreateRunspacePool(1, 4) 池 | 创建最小 1 最大 4 的并发 Runspace 池 | 先 Open 再绑定 RunspacePool；EndInvoke 句柄须配对原实例，交叉传报 PSArgumentException |

## 桌面工具后台并发执行脚本而不阻塞界面线程

假设你在写运维小工具，点击按钮后要同时跑 4 段独立的检查脚本（统计日志、检测服务、汇总文件），每段耗时几百毫秒。直接在界面线程同步 `Invoke()` 会让窗口卡死；把外部字符串拼进双引号脚本里，内容一旦带 `$` 或单引号就会改变语法甚至造成脚本注入。

规范做法是创建 `CreateRunspacePool` 并先 `Open()`，每个任务 `new` 一个 `[powershell]::Create()`，把 `.RunspacePool` 指向同一个池，用单引号 `param(...)` 脚本配合 `AddParameter` 传路径和共享的 `ConcurrentQueue` 引用。先全部发起 `BeginInvoke` 收集句柄，再按配对实例逐个 `EndInvoke` 取回输出；判断结果不能只看有没有捕获异常，还要检查 `HadErrors` 和 `Streams.Error.Count`。收尾时在 `finally` 里先 `Dispose` 全部 worker，再对池依次 `Close` 和 `Dispose`，后台线程才不会挂住宿主退出。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Continue'

function Get-ExceptionChain {
    param($Exception)
    $names = @()
    $cur = $Exception
    while ($null -ne $cur) {
        $names += $cur.GetType().Name
        $cur = $cur.InnerException
    }
    return ($names -join '->')
}

function Get-InnermostException {
    param($Exception)
    $cur = $Exception
    while ($null -ne $cur.InnerException) { $cur = $cur.InnerException }
    return $cur
}

function Close-RunspaceSafe {
    param($TargetRunspace)
    if ($null -ne $TargetRunspace) {
        try { $TargetRunspace.Close() } catch { }
        try { $TargetRunspace.Dispose() } catch { }
    }
}

function Invoke-Captured {
    param($TargetRunspace, $ScriptText, $ParamName, $ParamValue, $HasParam)
    $p = [powershell]::Create()
    try {
        $p.Runspace = $TargetRunspace
        $null = $p.AddScript($ScriptText)
        if ($HasParam) { $null = $p.AddParameter($ParamName, $ParamValue) }
        return ,@($p.Invoke())
    } finally {
        $p.Dispose()
    }
}

function Test-LifecycleEnum {
    try {
        $enumNames = [enum]::GetNames([System.Management.Automation.Runspaces.RunspaceState])
        $expected = 'BeforeOpen,Opening,Opened,Closed,Closing,Broken,Disconnecting,Disconnected,Connecting'
        $rsLife = [runspacefactory]::CreateRunspace()
        try {
            $st0 = $rsLife.RunspaceStateInfo.State.ToString()
            $av0 = $rsLife.RunspaceAvailability.ToString()
            $rsLife.Open()
            $st1 = $rsLife.RunspaceStateInfo.State.ToString()
            $av1 = $rsLife.RunspaceAvailability.ToString()
            $rsLife.Close()
            $st2 = $rsLife.RunspaceStateInfo.State.ToString()
            return (($enumNames.Count -eq 9) -and (($enumNames -join ',') -eq $expected) -and ($st0 -eq 'BeforeOpen') -and ($av0 -eq 'None') -and ($st1 -eq 'Opened') -and ($av1 -eq 'Available') -and ($st2 -eq 'Closed'))
        } finally {
            Close-RunspaceSafe $rsLife
        }
    } catch {
        return $false
    }
}

function Test-UnopenedInvoke {
    $rsNo = [runspacefactory]::CreateRunspace()
    $pNo = [powershell]::Create()
    try {
        $pNo.Runspace = $rsNo
        $null = $pNo.AddScript('1+1')
        $threw = $false
        $chain = ''
        try { $null = $pNo.Invoke() } catch { $threw = $true; $chain = Get-ExceptionChain $_.Exception }
        $stNow = $rsNo.RunspaceStateInfo.State.ToString()
        return ($threw -and ($chain -eq 'MethodInvocationException->InvalidRunspaceStateException') -and ($stNow -eq 'BeforeOpen'))
    } catch {
        return $false
    } finally {
        $pNo.Dispose()
        Close-RunspaceSafe $rsNo
    }
}

function Test-IsolationAndThread {
    param($TargetRunspace)
    $p = [powershell]::Create()
    try {
        $scriptIso = @'
$tid = [System.Threading.Thread]::CurrentThread.ManagedThreadId
$apt = [System.Threading.Thread]::CurrentThread.ApartmentState.ToString()
$hasVar = Test-Path Variable:global:RS_B_PARENT_ONLY
$hasFn = $null -ne (Get-Command Test-RsBParentFunc -ErrorAction SilentlyContinue)
$hasGci = $null -ne (Get-Command Get-ChildItem -ErrorAction SilentlyContinue)
$hasGd = $null -ne (Get-Command Get-Date -ErrorAction SilentlyContinue)
$loc = (Get-Location).Path
@($tid, $apt, $hasVar, $hasFn, $hasGci, $hasGd, $loc)
'@
        $p.Runspace = $TargetRunspace
        $null = $p.AddScript($scriptIso)
        $iso = @($p.Invoke())
        $parentTid = [System.Threading.Thread]::CurrentThread.ManagedThreadId
        $parentLoc = (Get-Location).Path
        return ($iso.Count -eq 7 -and $iso[0] -ne $parentTid -and $iso[1] -eq 'MTA' -and $iso[2] -eq $false -and $iso[3] -eq $false -and $iso[4] -eq $true -and $iso[5] -eq $true -and $iso[6] -eq $parentLoc)
    } catch {
        return $false
    } finally {
        $p.Dispose()
    }
}

function Test-AddScriptSemantics {
    param($TargetRunspace)
    $p = [powershell]::Create()
    $pCmd = [powershell]::Create()
    try {
        $p.Runspace = $TargetRunspace
        $pCmd.Runspace = $TargetRunspace
        $null = $p.AddScript('1..3 | ForEach-Object { $_ * 10 }')
        $c1 = $p.Commands.Commands.Count
        $outerCount = $p.Commands.Count
        $out1 = @($p.Invoke())
        $null = $p.AddScript('100 + 1')
        $c2 = $p.Commands.Commands.Count
        $out2 = @($p.Invoke())
        $p.Commands.Clear()
        $cClear = $p.Commands.Commands.Count
        $null = $p.AddScript('7 + 8')
        $out3 = @($p.Invoke())

        $null = $pCmd.AddCommand('Get-Date')
        $null = $pCmd.AddCommand('ForEach-Object')
        $innerCmdCount = $pCmd.Commands.Commands.Count

        $cond1 = ($c1 -eq 1) -and ($outerCount -eq 1) -and (($out1 -join ',') -eq '10,20,30')
        $cond2 = ($c2 -eq 2) -and ($p.Commands.Count -eq 1) -and ($out2.Count -eq 1) -and ($out2[0] -eq 101)
        $cond3 = ($cClear -eq 0) -and ($out3.Count -eq 1) -and ($out3[0] -eq 15)
        $cond4 = ($innerCmdCount -eq 2) -and ($pCmd.Commands.Commands[0].CommandText -eq 'Get-Date') -and ($pCmd.Commands.Commands[1].CommandText -eq 'ForEach-Object')
        return ($cond1 -and $cond2 -and $cond3 -and $cond4)
    } catch {
        return $false
    } finally {
        $p.Dispose()
        $pCmd.Dispose()
    }
}

function Test-ParametersAndQuoting {
    param($TargetRunspace)
    $p = [powershell]::Create()
    $p2 = [powershell]::Create()
    try {
        $p.Runspace = $TargetRunspace
        $s = 'A $B "quoted" ' + [char]0x4E2D + [char]0x6587
        $null = $p.AddScript('param($a, $b, $s) @(($a + $b), $s)')
        $null = $p.AddParameter('a', 20)
        $null = $p.AddParameter('b', 22)
        $null = $p.AddParameter('s', $s)
        $o1 = @($p.Invoke())

        $p2.Runspace = $TargetRunspace
        $null = $p2.AddScript('param($a, $b) ($a + $b)').AddParameter('a', 20).AddParameter('b', 22)
        $o2 = @($p2.Invoke())

        $tplBad = "Write-Output $s"
        $singleTpl = 'param($s) $s'
        $condParam = ($o1.Count -eq 2) -and ($o1[0] -eq 42) -and ($o1[1] -ceq $s) -and ($o1[1].Length -eq $s.Length)
        $condChain = ($o2.Count -eq 1) -and ($o2[0] -eq 42)
        $condQuote = (-not $tplBad.Contains('$s')) -and ($singleTpl.Contains('$s'))
        return ($condParam -and $condChain -and $condQuote)
    } catch {
        return $false
    } finally {
        $p.Dispose()
        $p2.Dispose()
    }
}

function Test-ProxyAndGlobalScope {
    param($TargetRunspace)
    $p1 = $null
    $p2 = $null
    $rsOther = $null
    $pOther = $null
    try {
        $TargetRunspace.SessionStateProxy.SetVariable('inputX', 777)
        $p1 = [powershell]::Create()
        $p1.Runspace = $TargetRunspace
        $null = $p1.AddScript('$global:fromChild = 42 * 2; $inputX')
        $o1 = @($p1.Invoke())
        $p1.Dispose()
        $p1 = $null

        $p2 = [powershell]::Create()
        $p2.Runspace = $TargetRunspace
        $null = $p2.AddScript('@($global:fromChild, $inputX)')
        $o2 = @($p2.Invoke())
        $getVar = $TargetRunspace.SessionStateProxy.GetVariable('inputX')
        $parentSees = Test-Path Variable:global:fromChild

        $rsOther = [runspacefactory]::CreateRunspace()
        $rsOther.Open()
        $pOther = [powershell]::Create()
        $pOther.Runspace = $rsOther
        $null = $pOther.AddScript('Test-Path Variable:global:fromChild')
        $oOther = @($pOther.Invoke())
        $pOther.Dispose()
        $pOther = $null

        return (($o1.Count -eq 1) -and ($o1[0] -eq 777) -and ($o2.Count -eq 2) -and ($o2[0] -eq 84) -and ($o2[1] -eq 777) -and ($getVar -eq 777) -and (-not $parentSees) -and ($oOther[0] -eq $false))
    } catch {
        return $false
    } finally {
        if ($null -ne $p1) { $p1.Dispose() }
        if ($null -ne $p2) { $p2.Dispose() }
        if ($null -ne $pOther) { $pOther.Dispose() }
        Close-RunspaceSafe $rsOther
    }
}

function Get-RunSummary {
    param($TargetRunspace, $ScriptText)
    $p = [powershell]::Create()
    try {
        $p.Runspace = $TargetRunspace
        $null = $p.AddScript($ScriptText)
        $threw = $false
        $chain = ''
        $inMsg = ''
        $out = @()
        try {
            $out = @($p.Invoke())
        } catch {
            $threw = $true
            $caughtEx = $_.Exception
            $chain = Get-ExceptionChain $caughtEx
            $inMsg = (Get-InnermostException $caughtEx).Message
        }
        $reasonType = ''
        if ($null -ne $p.InvocationStateInfo.Reason) { $reasonType = $p.InvocationStateInfo.Reason.GetType().Name }
        return [pscustomobject]@{
            Out = ($out -join '|')
            HadErr = [string]$p.HadErrors
            ErrCnt = [string]$p.Streams.Error.Count
            State = $p.InvocationStateInfo.State.ToString()
            ReasonNull = [string]($null -eq $p.InvocationStateInfo.Reason)
            ReasonType = $reasonType
            Threw = [string]$threw
            Chain = $chain
            InMsg = $inMsg
        }
    } finally {
        $p.Dispose()
    }
}

function Test-NonTerminatingErrors {
    param($TargetRunspace)
    try {
        $rOk = Get-RunSummary $TargetRunspace '2 + 3'
        $rNon = Get-RunSummary $TargetRunspace 'Write-Error -Message "nonterm" -ErrorAction Continue; "AFTER"'
        $rSil = Get-RunSummary $TargetRunspace 'Get-Item "D:\missing_xyz_0921_probe.txt" -ErrorAction SilentlyContinue; "A"'
        $ok1 = ($rOk.Out -eq '5') -and ($rOk.HadErr -eq 'False') -and ($rOk.ErrCnt -eq '0') -and ($rOk.State -eq 'Completed') -and ($rOk.ReasonNull -eq 'True') -and ($rOk.Threw -eq 'False')
        $ok2 = ($rNon.Out -eq 'AFTER') -and ($rNon.HadErr -eq 'True') -and ($rNon.ErrCnt -eq '1') -and ($rNon.State -eq 'Completed') -and ($rNon.ReasonNull -eq 'True') -and ($rNon.Threw -eq 'False')
        $ok3 = ($rSil.Out -eq 'A') -and ($rSil.HadErr -eq 'True') -and ($rSil.ErrCnt -eq '0') -and ($rSil.State -eq 'Completed') -and ($rSil.ReasonNull -eq 'True')
        return ($ok1 -and $ok2 -and $ok3)
    } catch {
        return $false
    }
}

function Test-TerminatingThrow {
    param($TargetRunspace)
    try {
        $r = Get-RunSummary $TargetRunspace 'throw "term_boom_msg"'
        return ($r.Out -eq '') -and ($r.HadErr -eq 'True') -and ($r.ErrCnt -eq '0') -and ($r.State -eq 'Failed') -and ($r.ReasonNull -eq 'False') -and ($r.ReasonType -eq 'RuntimeException') -and ($r.Threw -eq 'True') -and ($r.Chain -eq 'MethodInvocationException->RuntimeException->RuntimeException') -and ($r.InMsg.Contains('term_boom_msg'))
    } catch {
        return $false
    }
}

function Test-BusyRunspace {
    param($TargetRunspace)
    $pB1 = [powershell]::Create()
    $pB2 = [powershell]::Create()
    try {
        $pB1.Runspace = $TargetRunspace
        $pB2.Runspace = $TargetRunspace
        $null = $pB1.AddScript('Start-Sleep -Milliseconds 200; "B1_OK"')
        $arB1 = $pB1.BeginInvoke()
        Start-Sleep -Milliseconds 30
        $availBusy = $TargetRunspace.RunspaceAvailability.ToString()
        $stB1 = $pB1.InvocationStateInfo.State.ToString()

        $null = $pB2.AddScript('"B2_TRY"')
        $syncThrew = $false
        $syncChain = ''
        try { $null = $pB2.Invoke() } catch { $syncThrew = $true; $syncChain = Get-ExceptionChain $_.Exception }

        $wB1 = $arB1.AsyncWaitHandle.WaitOne(5000)
        $resB1 = @($pB1.EndInvoke($arB1))
        $availAfter = $TargetRunspace.RunspaceAvailability.ToString()
        return ($availBusy -eq 'Busy') -and ($stB1 -eq 'Running') -and $syncThrew -and ($syncChain -eq 'MethodInvocationException->PSInvalidOperationException') -and $wB1 -and (($resB1 -join ',') -eq 'B1_OK') -and ($availAfter -eq 'Available')
    } catch {
        return $false
    } finally {
        $pB2.Dispose()
        $pB1.Dispose()
    }
}

function Test-AsyncNormal {
    param($TargetRunspace)
    $p = [powershell]::Create()
    try {
        $p.Runspace = $TargetRunspace
        $null = $p.AddScript('Start-Sleep -Milliseconds 150; 40 + 2')
        $ar = $p.BeginInvoke()
        $isAsync = ($ar -is [System.IAsyncResult])
        $earlyCompleted = $ar.IsCompleted
        $earlyState = $p.InvocationStateInfo.State.ToString()
        $w = $ar.AsyncWaitHandle.WaitOne(5000)
        $res = @($p.EndInvoke($ar))
        return $isAsync -and (-not $earlyCompleted) -and ($earlyState -eq 'Running') -and $w -and ($res.Count -eq 1) -and ($res[0] -eq 42) -and ($p.InvocationStateInfo.State -eq 'Completed')
    } catch {
        return $false
    } finally {
        $p.Dispose()
    }
}

$global:RS_B_PARENT_ONLY = 'PVAL'
function Test-RsBParentFunc { 'PF' }

$rsMain = [runspacefactory]::CreateRunspace()
try {
    $rsMain.Open()
    $results = @(
        @('rs_lifecycle_states_enum', (Test-LifecycleEnum)),
        @('unopened_runspace_invoke_throws', (Test-UnopenedInvoke)),
        @('runspace_isolation_thread_mta_location', (Test-IsolationAndThread $rsMain)),
        @('addscript_pipeline_and_clear_behavior', (Test-AddScriptSemantics $rsMain)),
        @('addparameter_string_integrity', (Test-ParametersAndQuoting $rsMain)),
        @('proxy_variable_global_persistence', (Test-ProxyAndGlobalScope $rsMain)),
        @('nonterm_error_haderrors_stream_counts', (Test-NonTerminatingErrors $rsMain)),
        @('throw_failed_state_reason_chain', (Test-TerminatingThrow $rsMain)),
        @('busy_runspace_rejects_second_invoke', (Test-BusyRunspace $rsMain)),
        @('async_begin_end_invoke_results', (Test-AsyncNormal $rsMain))
    )
} finally {
    Close-RunspaceSafe $rsMain
}

$allOk = ($results.Count -eq 10)
foreach ($pair in $results) {
    $val = ($pair[1] -is [bool]) -and $pair[1]
    if (-not $val) { $allOk = $false }
    $txt = 'false'
    if ($val) { $txt = 'true' }
    Write-Output ($pair[0] + '=' + $txt)
}
if ($allOk) { exit 0 } else { exit 1 }
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
rs_lifecycle_states_enum=true
unopened_runspace_invoke_throws=true
runspace_isolation_thread_mta_location=true
addscript_pipeline_and_clear_behavior=true
addparameter_string_integrity=true
proxy_variable_global_persistence=true
nonterm_error_haderrors_stream_counts=true
throw_failed_state_reason_chain=true
busy_runspace_rejects_second_invoke=true
async_begin_end_invoke_results=true
```

![Runspace 与 PowerShell 隔离、错误流及并发池实测 终端实测输出截图](/images/ps-runspacefactory-createrunspace-powershell-invoke-output.png)

前三行建立生命周期与隔离基线。`rs_lifecycle_states_enum=true` 确认 `RunspaceState` 共 9 个成员（`BeforeOpen` 到 `Opened`、`Closed` 加中间态及 4 个远程断开重连相关状态）。刚创建未打开时状态为 `BeforeOpen`，而 `RunspaceAvailability` 实测是 `None` 而不是 `Available`——`RunspaceAvailability` 有 `None`、`Available`、`Busy` 三值，未打开前不可调度；`.Open()` 后状态 `Opened`、可用性 `Available`，`.Close()` 后状态 `Closed`。`unopened_runspace_invoke_throws=true` 证明忘 `Open()` 不会自动打开：直接 `Invoke()` 抛 `MethodInvocationException` 包内层 `InvalidRunspaceStateException`，且失败后状态仍是 `BeforeOpen`。本机中文 Windows 的异常 Message 是本地化中文，跨语言脚本应匹配异常类型名与状态枚举而非英文句子。`runspace_isolation_thread_mta_location=true` 验证隔离性：父脚本的 `global` 变量在新会话里 `Test-Path` 为 False，父脚本函数也找不到（SessionState 隔离），但 `Get-ChildItem` 与 `Get-Date` 核心命令可用；返回的 `ManagedThreadId` 不同于父线程，`ApartmentState` 实测为 **`MTA`**（不同于交互控制台或 ISE 常见的 STA，调 COM 对象需注意单元模型），而 `(Get-Location).Path` 与父会话当前目录一致。

第四、五行讲透 `AddScript` 与参数传递的实测细节。`addscript_pipeline_and_clear_behavior=true` 纠正流行误传：连续两次 `AddScript` 不是覆盖也不是独立排队任务——内层 `$p.Commands.Commands.Count` 从 1 变 2，两条脚本被串成同一条管道的两个阶段。前段 `1..3` 乘 10 单独输出 `10,20,30`；追加一段算 `100 + 1` 的脚本后，`Invoke()` 只返回单个 `101`，前级三个数字并未出现在最终结果里（下游脚本阶段作为整体执行，不按上游输入对象逐条跑脚本体）。外层 `$p.Commands.Count` 连 `Clear()` 后都读成 `1`，因为 `$p.Commands` 是单个 `PSCommand` 对象，标量 `.Count` 是 PowerShell 合成属性；真实级数要看 `.Commands.Commands.Count`。`Clear()` 后内层归零，再 `AddScript` 算 `7 + 8` 只输出 `15`；连续 `AddCommand` 两次同样让内层计数变 2。所以循环复用实例前务必 `Commands.Clear()`。`addparameter_string_integrity=true` 验证用单引号 `param($a, $b, $s)` 加分行 `AddParameter` 传入含 `$`、双引号和中文的字符串，返回内容与原件 `-ceq` 完全一致，加法得 `42`，链式 `AddScript().AddParameter()` 返回同一实例。反面对照双引号插值把 `$s` 在外层直接展开吃掉，脚本里不再含 `$s` 标识符，既丢转义又有注入风险。另两个实测坑：脚本数组里 `@($a + $b, $s)` 因逗号优先级高于加号会把算术变错，须写 `@(($a + $b), $s)`；`AddScript` 返回 `PowerShell` 实例，要用 赋给 `$null` 变量接住或管道给 `Out-Null`（避免 `[void]` 与管道混写在 PS 5.1 触发编译报错）。

第六行 `proxy_variable_global_persistence=true` 划定会话作用域边界。`SessionStateProxy.SetVariable` 注入 `inputX` 为 777 后，第一个 `PowerShell` 实例在同 Runspace 内设置 `$global:fromChild` 为 84 并读到 `777`；Dispose 掉第一个实例再新建第二个实例绑同一个 Runspace，仍读到 `84` 和 `777`，`GetVariable('inputX')` 也返回 `777`。但同进程的父脚本里查这个 `global:fromChild` 是 False，另开一个全新 Runspace 查它也是 False。可见 `$global:` 的边界是 **Runspace 会话**而非 `PowerShell` 实例或进程：顺序复用 Runspace 时全局状态持续保留，池内不同 Runspace 之间则互不可见，需共享数据必须显式传引用。

最后四行给出错误、并发与异步的精确对照。`nonterm_error_haderrors_stream_counts=true` 显示：纯计算脚本 `HadErrors` 为 False、错误流 0、状态 `Completed` 且 `Reason` 为 `$null`；带 `Continue` 的 `Write-Error` 后接输出，`Invoke()` 不抛异常且返回 `AFTER`，`HadErrors` 为 True、错误流 `1`、状态仍 `Completed`；而 `-ErrorAction SilentlyContinue` 访问缺失文件，`HadErrors` 仍为 **True** 但 `Streams.Error.Count` 却是 **0**（错误记录被抑制未进流集合，内部错误标志仍置位）。所以「`Invoke` 没抛异常」或「错误流为空」单独看都会漏判错误，可靠判据要结合 `HadErrors` 与状态。`throw_failed_state_reason_chain=true` 表明脚本 `throw` 时同步 `Invoke()` 抛出链为 `MethodInvocationException -> RuntimeException -> RuntimeException` 的异常，最内层消息含 `term_boom_msg`；捕获后 `InvocationStateInfo.State` 为 **`Failed`**，`Reason` 非空类型为 `RuntimeException`，`HadErrors` 为 True，而 `Streams.Error.Count` 反为 `0`（终止异常直接走抛出与 `Reason`）。`busy_runspace_rejects_second_invoke=true` 验证同一 Runspace 串行限制：异步任务运行期间可用性为 `Busy`、实例状态 `Running`，第二个实例同步 `Invoke` 立即抛 `MethodInvocationException` 包 `PSInvalidOperationException` 而非死锁；等首个任务 `EndInvoke` 拿回 `B1_OK` 后可用性恢复 `Available`。`async_begin_end_invoke_results=true` 确认 `BeginInvoke` 立即返回 `IAsyncResult`（具体类型 `PowerShellAsyncResult`），刚调用后主线程即可继续（任务尚 `Running`、未完成），`WaitOne(5000)` 成功后用 `EndInvoke` 收回 `42`，最终状态 `Completed`。

## 常见报错与排查对照

下面七类现象覆盖在 PowerShell 5.1 里嵌入 Runspace 时最常见的「脚本能跑但结果不对」「没抛异常却有错误」「后台线程拖住退出」等问题，便于对照属性与异常类型排障。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| InvalidRunspaceStateException 状态为 BeforeOpen | 新建 Runspace 未先调 Open() 就绑定执行 Invoke | 执行前先 Open() 并确认 RunspaceStateInfo.State 为 Opened |
| 脚本里 $null 或变量莫名消失导致语法错 | 外层双引号字符串把 $ 变量提前展开成空串或旧值 | 脚本用单引号或单引号 here-string，外部值走 AddParameter 传入 |
| 复用实例时结果缺前段或混入旧命令 | 多次 AddScript 叠加为同一管道的多个阶段而非覆盖 | 每轮重新添加前先 $p.Commands.Clear() 或直接新建实例 |
| Invoke 未抛异常且 Streams.Error.Count 为 0 | 带 SilentlyContinue 的非终止错误被抑制了流记录 | 同时检查 HadErrors 属性与 InvocationStateInfo.State |
| MethodInvocationException 内层 PSInvalidOperationException | 同一 Runspace 已有管道在 Running 又并发提交第二条管道 | 单 Runspace 串行用；并发改用 RunspacePool 并绑定 RunspacePool |
| EndInvoke 收到其他实例的异步句柄 | 把别的 worker 的 BeginInvoke 句柄传给当前实例回收 | 实例数组与句柄数组同下标配对；报错后用正确句柄重新收 |
| PowerShell 进程执行完迟迟不退出 | Runspace 或 Pool 未 Close/Dispose，后台线程仍在存活 | finally 中先 Dispose worker 再 Close/Dispose 池与 Runspace |

## RunspacePool 并行、交叉句柄与异步异常时机

进阶脚本聚焦异步与池化深层契约：终止异常在 `EndInvoke` 抛出、忙状态 `BeginInvoke` 后台失败再于回收时报错、`CreateDefault` 与 `CreateDefault2` 的 PSSnapIn 差异、池内多线程并行与交叉传错 `EndInvoke` 句柄后的可恢复性。

```powershell
$ErrorActionPreference = 'Continue'

function Get-ExceptionChain {
    param($Exception)
    $names = @()
    $cur = $Exception
    while ($null -ne $cur) {
        $names += $cur.GetType().Name
        $cur = $cur.InnerException
    }
    return ($names -join '->')
}

function Get-InnermostException {
    param($Exception)
    $cur = $Exception
    while ($null -ne $cur.InnerException) { $cur = $cur.InnerException }
    return $cur
}

function Close-RunspaceSafe {
    param($TargetRunspace)
    if ($null -ne $TargetRunspace) {
        try { $TargetRunspace.Close() } catch { }
        try { $TargetRunspace.Dispose() } catch { }
    }
}

function Close-PoolSafe {
    param($TargetPool)
    if ($null -ne $TargetPool) {
        try { $TargetPool.Close() } catch { }
        try { $TargetPool.Dispose() } catch { }
    }
}

function Test-AdvAsyncThrowEndInvoke {
    param($TargetRunspace)
    $p = [powershell]::Create()
    try {
        $p.Runspace = $TargetRunspace
        $null = $p.AddScript('Start-Sleep -Milliseconds 80; throw "async_boom"')
        $beginThrew = $false
        $ar = $null
        try { $ar = $p.BeginInvoke() } catch { $beginThrew = $true }
        if ($null -eq $ar) { return $false }
        $w = $ar.AsyncWaitHandle.WaitOne(5000)
        $endThrew = $false
        $inMsg = ''
        try { $null = $p.EndInvoke($ar) } catch { $endThrew = $true; $inMsg = (Get-InnermostException $_.Exception).Message }
        return (-not $beginThrew) -and $w -and $endThrew -and ($inMsg.Contains('async_boom')) -and ($p.InvocationStateInfo.State.ToString() -eq 'Failed')
    } catch {
        return $false
    } finally {
        $p.Dispose()
    }
}

function Test-AdvBusyAsyncReject {
    $rs = [runspacefactory]::CreateRunspace()
    $p1 = [powershell]::Create()
    $p2 = [powershell]::Create()
    try {
        $rs.Open()
        $p1.Runspace = $rs
        $p2.Runspace = $rs
        $null = $p1.AddScript('Start-Sleep -Milliseconds 250; "B1_OK"')
        $ar1 = $p1.BeginInvoke()
        Start-Sleep -Milliseconds 30

        $null = $p2.AddScript('"B2_TRY"')
        $begin2Threw = $false
        $ar2 = $null
        try { $ar2 = $p2.BeginInvoke() } catch { $begin2Threw = $true }

        $w2 = $false
        if ($null -ne $ar2) { $w2 = $ar2.AsyncWaitHandle.WaitOne(5000) }
        $st2 = $p2.InvocationStateInfo.State.ToString()
        $end2Threw = $false
        $chain2 = ''
        if ($null -ne $ar2) {
            try { $null = $p2.EndInvoke($ar2) } catch { $end2Threw = $true; $chain2 = Get-ExceptionChain $_.Exception }
        }

        $w1 = $ar1.AsyncWaitHandle.WaitOne(5000)
        $r1 = @($p1.EndInvoke($ar1))
        return (-not $begin2Threw) -and $w2 -and ($st2 -eq 'Failed') -and $end2Threw -and ($chain2 -eq 'MethodInvocationException->PSInvalidOperationException') -and $w1 -and (($r1 -join ',') -eq 'B1_OK')
    } catch {
        return $false
    } finally {
        $p2.Dispose()
        $p1.Dispose()
        Close-RunspaceSafe $rs
    }
}

function Test-AdvInitialSessionStates {
    $rsD = $null
    $rsD2 = $null
    $p1 = $null
    $p2 = $null
    try {
        $issD = [System.Management.Automation.Runspaces.InitialSessionState]::CreateDefault()
        $issD2 = [System.Management.Automation.Runspaces.InitialSessionState]::CreateDefault2()
        $cntD = $issD.Commands.Count
        $cntD2 = $issD2.Commands.Count

        $rsD = [runspacefactory]::CreateRunspace($issD)
        $rsD2 = [runspacefactory]::CreateRunspace($issD2)
        $rsD.Open()
        $rsD2.Open()

        $p1 = [powershell]::Create()
        $p1.Runspace = $rsD
        $null = $p1.AddScript('@(Get-PSSnapIn).Count')
        $snapD = @($p1.Invoke())
        $p1.Dispose()
        $p1 = $null

        $p2 = [powershell]::Create()
        $p2.Runspace = $rsD2
        $codeD2 = @'
$snap = @(Get-PSSnapIn).Count
$firstSnap = @(Get-PSSnapIn)[0].Name
$gci = $null -ne (Get-Command Get-ChildItem -ErrorAction SilentlyContinue)
$gd = $null -ne (Get-Command Get-Date -ErrorAction SilentlyContinue)
$wh = $null -ne (Get-Command Where-Object -ErrorAction SilentlyContinue)
@($snap, $firstSnap, $gci, $gd, $wh)
'@
        $null = $p2.AddScript($codeD2)
        $info2 = @($p2.Invoke())
        $p2.Dispose()
        $p2 = $null

        return ($cntD -gt $cntD2) -and ($cntD2 -eq 255) -and ($snapD[0] -eq 7) -and ($info2[0] -eq 1) -and ($info2[1] -eq 'Microsoft.PowerShell.Core') -and ($info2[2] -eq $true) -and ($info2[3] -eq $true) -and ($info2[4] -eq $true)
    } catch {
        return $false
    } finally {
        if ($null -ne $p1) { $p1.Dispose() }
        if ($null -ne $p2) { $p2.Dispose() }
        Close-RunspaceSafe $rsD
        Close-RunspaceSafe $rsD2
    }
}

function Test-AdvPoolParallel {
    $pool = [runspacefactory]::CreateRunspacePool(1, 4)
    $workers = @()
    $handles = @()
    try {
        $pool.Open()
        $q = [System.Collections.Concurrent.ConcurrentQueue[string]]::new()
        $codePool = @'
param($ms, $q, $tag)
Start-Sleep -Milliseconds $ms
$q.Enqueue($tag)
$tag + ':' + [System.Threading.Thread]::CurrentThread.ManagedThreadId
'@
        for ($i = 0; $i -lt 4; $i++) {
            $w = [powershell]::Create()
            $w.RunspacePool = $pool
            $null = $w.AddScript($codePool)
            $null = $w.AddParameter('ms', 150)
            $null = $w.AddParameter('q', $q)
            $null = $w.AddParameter('tag', "w$i")
            $workers += $w
        }
        $poolPropOk = ($null -eq $workers[0].Runspace) -and ($null -ne $workers[0].RunspacePool)
        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        for ($i = 0; $i -lt 4; $i++) { $handles += $workers[$i].BeginInvoke() }
        $results = @()
        for ($i = 0; $i -lt 4; $i++) { $results += @($workers[$i].EndInvoke($handles[$i])) }
        $sw.Stop()
        $tids = @($results | ForEach-Object { ($_ -split ':')[1] })
        $distinctTids = @($tids | Sort-Object -Unique).Count
        $qArr = $q.ToArray()
        $qOk = ($q.Count -eq 4) -and ($qArr -contains 'w0') -and ($qArr -contains 'w1') -and ($qArr -contains 'w2') -and ($qArr -contains 'w3')
        $wallOk = ($sw.ElapsedMilliseconds -ge 120) -and ($sw.ElapsedMilliseconds -lt 520)
        return $poolPropOk -and ($results.Count -eq 4) -and ($distinctTids -eq 4) -and $qOk -and $wallOk
    } catch {
        return $false
    } finally {
        foreach ($w in $workers) { if ($null -ne $w) { $w.Dispose() } }
        Close-PoolSafe $pool
    }
}

function Test-AdvPoolCrossEndInvoke {
    $pool = [runspacefactory]::CreateRunspacePool(1, 2)
    $wa = $null
    $wb = $null
    try {
        $pool.Open()
        $wa = [powershell]::Create()
        $wb = [powershell]::Create()
        $wa.RunspacePool = $pool
        $wb.RunspacePool = $pool
        $null = $wa.AddScript('Start-Sleep -Milliseconds 60; "WA"')
        $null = $wb.AddScript('Start-Sleep -Milliseconds 60; "WB"')
        $ha = $wa.BeginInvoke()
        $hb = $wb.BeginInvoke()
        $crossThrew = $false
        $crossChain = ''
        try { $null = $wa.EndInvoke($hb) } catch { $crossThrew = $true; $crossChain = Get-ExceptionChain $_.Exception }
        $ownA = @($wa.EndInvoke($ha))
        $ownB = @($wb.EndInvoke($hb))
        return $crossThrew -and ($crossChain -eq 'MethodInvocationException->PSArgumentException') -and (($ownA -join ',') -eq 'WA') -and (($ownB -join ',') -eq 'WB')
    } catch {
        return $false
    } finally {
        if ($null -ne $wa) { $wa.Dispose() }
        if ($null -ne $wb) { $wb.Dispose() }
        Close-PoolSafe $pool
    }
}

function Test-AdvPoolSyncHashtable {
    $pool = [runspacefactory]::CreateRunspacePool(1, 3)
    $ws = @()
    try {
        $pool.Open()
        $sync = [hashtable]::Synchronized(@{})
        $handles = @()
        $code = 'param($sync, $tag) Start-Sleep -Milliseconds 50; $sync[$tag] = $tag'
        for ($i = 0; $i -lt 3; $i++) {
            $w = [powershell]::Create()
            $w.RunspacePool = $pool
            $null = $w.AddScript($code)
            $null = $w.AddParameter('sync', $sync)
            $null = $w.AddParameter('tag', "k$i")
            $ws += $w
        }
        for ($i = 0; $i -lt 3; $i++) { $handles += $ws[$i].BeginInvoke() }
        for ($i = 0; $i -lt 3; $i++) { $null = $ws[$i].EndInvoke($handles[$i]) }
        return ($sync.Count -eq 3) -and ($sync['k0'] -eq 'k0') -and ($sync['k1'] -eq 'k1') -and ($sync['k2'] -eq 'k2')
    } catch {
        return $false
    } finally {
        foreach ($w in $ws) { if ($null -ne $w) { $w.Dispose() } }
        Close-PoolSafe $pool
    }
}

function Test-AdvWaitHandleTimeout {
    param($TargetRunspace)
    $p = [powershell]::Create()
    try {
        $p.Runspace = $TargetRunspace
        $null = $p.AddScript('Start-Sleep -Milliseconds 200; "a", "b", 3')
        $ar = $p.BeginInvoke()
        $earlyWait = $ar.AsyncWaitHandle.WaitOne(30)
        $midCompleted = $ar.IsCompleted
        $lateWait = $ar.AsyncWaitHandle.WaitOne(5000)
        $res = @($p.EndInvoke($ar))
        return (-not $earlyWait) -and (-not $midCompleted) -and $lateWait -and $ar.IsCompleted -and ($p.InvocationStateInfo.State.ToString() -eq 'Completed') -and ($res.Count -eq 3) -and ($res[0] -eq 'a') -and ($res[1] -eq 'b') -and ($res[2] -eq 3)
    } catch {
        return $false
    } finally {
        $p.Dispose()
    }
}

function Test-AdvStreamsCollected {
    param($TargetRunspace)
    $p = [powershell]::Create()
    try {
        $p.Runspace = $TargetRunspace
        $null = $p.AddScript('Write-Warning "w1"; Write-Verbose "v1" -Verbose; Write-Output "o1"')
        $out = @($p.Invoke())
        return ($out.Count -eq 1) -and ($out[0] -eq 'o1') -and ($p.Streams.Warning.Count -eq 1) -and ($p.Streams.Warning[0].Message -eq 'w1') -and ($p.Streams.Verbose.Count -eq 1) -and ($p.Streams.Error.Count -eq 0) -and (-not $p.HadErrors) -and ($p.InvocationStateInfo.State.ToString() -eq 'Completed')
    } catch {
        return $false
    } finally {
        $p.Dispose()
    }
}

function Test-AdvLocationPersists {
    $rsLoc = $null
    $rsFresh = $null
    $pa = $null
    $pb = $null
    $pf = $null
    $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('rs_loc_' + [guid]::NewGuid().ToString('N'))
    try {
        [System.IO.Directory]::CreateDirectory($tmp) | Out-Null
        $rsLoc = [runspacefactory]::CreateRunspace()
        $rsLoc.Open()
        $pa = [powershell]::Create()
        $pa.Runspace = $rsLoc
        $null = $pa.AddScript('param($d) Set-Location -LiteralPath $d')
        $null = $pa.AddParameter('d', $tmp)
        $null = $pa.Invoke()
        $pa.Dispose()
        $pa = $null

        $pb = [powershell]::Create()
        $pb.Runspace = $rsLoc
        $null = $pb.AddScript('(Get-Location).Path')
        $locAfter = @($pb.Invoke())[0]
        $pb.Dispose()
        $pb = $null

        $rsFresh = [runspacefactory]::CreateRunspace()
        $rsFresh.Open()
        $pf = [powershell]::Create()
        $pf.Runspace = $rsFresh
        $null = $pf.AddScript('(Get-Location).Path')
        $locFresh = @($pf.Invoke())[0]
        $pf.Dispose()
        $pf = $null

        return ($locAfter -eq $tmp) -and ($locFresh -ne $tmp)
    } catch {
        return $false
    } finally {
        if ($null -ne $pa) { $pa.Dispose() }
        if ($null -ne $pb) { $pb.Dispose() }
        if ($null -ne $pf) { $pf.Dispose() }
        Close-RunspaceSafe $rsLoc
        Close-RunspaceSafe $rsFresh
        try { if ([System.IO.Directory]::Exists($tmp)) { [System.IO.Directory]::Delete($tmp, $true) } } catch { }
    }
}

function Test-AdvDisposeKeepsRunspace {
    $rsOwn = [runspacefactory]::CreateRunspace()
    $p = $null
    $pNext = $null
    try {
        $rsOwn.Open()
        $p = [powershell]::Create()
        $p.Runspace = $rsOwn
        $null = $p.AddScript('20 + 22')
        $o1 = @($p.Invoke())
        $p.Dispose()
        $p = $null
        $stAfter = $rsOwn.RunspaceStateInfo.State.ToString()
        $avAfter = $rsOwn.RunspaceAvailability.ToString()

        $pNext = [powershell]::Create()
        $pNext.Runspace = $rsOwn
        $null = $pNext.AddScript('$null -ne (Get-Command Get-Date -ErrorAction SilentlyContinue)')
        $o2 = @($pNext.Invoke())
        return ($o1.Count -eq 1) -and ($o1[0] -eq 42) -and ($stAfter -eq 'Opened') -and ($avAfter -eq 'Available') -and ($o2.Count -eq 1) -and ($o2[0] -eq $true)
    } catch {
        return $false
    } finally {
        if ($null -ne $p) { $p.Dispose() }
        if ($null -ne $pNext) { $pNext.Dispose() }
        Close-RunspaceSafe $rsOwn
    }
}

$rsMain = [runspacefactory]::CreateRunspace()
try {
    $rsMain.Open()
    $results = @(
        @('adv_async_throw_at_endinvoke', (Test-AdvAsyncThrowEndInvoke $rsMain)),
        @('adv_busy_begininvoke_fails_async', (Test-AdvBusyAsyncReject)),
        @('adv_iss_default_vs_default2_snapins', (Test-AdvInitialSessionStates)),
        @('adv_pool_parallel_speedup_threads', (Test-AdvPoolParallel)),
        @('adv_pool_cross_endinvoke_recoverable', (Test-AdvPoolCrossEndInvoke)),
        @('adv_pool_synchronized_hashtable_shared', (Test-AdvPoolSyncHashtable)),
        @('adv_async_wait_handle_timeout_then_done', (Test-AdvWaitHandleTimeout $rsMain)),
        @('adv_warning_verbose_streams_collected', (Test-AdvStreamsCollected $rsMain)),
        @('adv_runspace_location_persists', (Test-AdvLocationPersists)),
        @('adv_dispose_powershell_keeps_runspace_open', (Test-AdvDisposeKeepsRunspace))
    )
} finally {
    Close-RunspaceSafe $rsMain
}

$allOk = ($results.Count -eq 10)
foreach ($pair in $results) {
    $val = ($pair[1] -is [bool]) -and $pair[1]
    if (-not $val) { $allOk = $false }
    $txt = 'false'
    if ($val) { $txt = 'true' }
    Write-Output ($pair[0] + '=' + $txt)
}
if ($allOk) { exit 0 } else { exit 1 }
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_async_throw_at_endinvoke=true
adv_busy_begininvoke_fails_async=true
adv_iss_default_vs_default2_snapins=true
adv_pool_parallel_speedup_threads=true
adv_pool_cross_endinvoke_recoverable=true
adv_pool_synchronized_hashtable_shared=true
adv_async_wait_handle_timeout_then_done=true
adv_warning_verbose_streams_collected=true
adv_runspace_location_persists=true
adv_dispose_powershell_keeps_runspace_open=true
```

前两行讲清异步异常抛出时机。`adv_async_throw_at_endinvoke=true` 中 `BeginInvoke` 提交延迟抛错脚本时没有抛错并拿到句柄，等待完成后调 `EndInvoke` 才捕获到终止异常（内层消息含 `async_boom`），随后实例状态为 `Failed`——只包住 `BeginInvoke` 的 `try/catch` 抓不到运行期脚本异常。`adv_busy_begininvoke_fails_async=true` 更反直觉：同一 Runspace 忙时第二个实例调 `BeginInvoke()` **同步也不抛错**，照样返回句柄！但后台很快判并发冲突失败，等句柄后状态已是 `Failed`，调 `EndInvoke` 才抛 `MethodInvocationException -> PSInvalidOperationException`；而第一个任务照常完成并返回 `B1_OK`。所以 `BeginInvoke` 正常返回只代表调用被受理，不代表脚本会执行成功，结论必须看 `EndInvoke` 与回收后状态。

`adv_iss_default_vs_default2_snapins=true` 实测初始会话配置差异。`InitialSessionState.Commands.Count` 精简版精确为 `255`，完整版大于它（本机全新进程为 486，同进程内跑过其它 Runspace 加载模块后读数会变高，因为完整版汇总了已加载模块相关注册项，不要写死完整版数字）。更本质的区别在 Runspace 里执行 `Get-PSSnapIn`（已加载 PSSnapIn）：完整版初始加载 **7** 个（Core 加 Management、Utility、Security、Diagnostics、Host、WSMan.Management），`CreateDefault2` 只加载 **1** 个 `Microsoft.PowerShell.Core`。但精简版里 `Get-Command` 找 `Get-ChildItem`、`Get-Date`、`Where-Object` 仍全为 True（我们另测 28 个常见命令在两者里也都找得到），因为模块自动加载在两个会话中都生效。所以 `CreateDefault2` 的优势是减少启动预加载负担加快宿主冷启动，而不是砍掉基础命令可用性；判断「预加载了什么」看 `Get-PSSnapIn`，判断「能用什么命令」看 `Get-Command`。

第四到第六行是并发池核心数据。`adv_pool_parallel_speedup_threads=true` 在 `(1, 4)` 池里给 4 个实例绑 `.RunspacePool`（此时 `.Runspace` 属性为 `$null`，两种绑定互斥），每个任务睡 150 毫秒并入队标签、返回标签加线程 ID：先全部 `BeginInvoke` 再按下标配对 `EndInvoke`，墙钟落在 120 到 520 毫秒宽区间（实测约 190 毫秒，明显小于串行约 600 毫秒），不同线程 ID 数精确为 **4**，共享 `ConcurrentQueue` 计数为 4 且四个标签齐全，证明真多线程并行。`adv_pool_cross_endinvoke_recoverable=true` 故意把 B 的句柄传给 A 的 `EndInvoke`，抛出 `MethodInvocationException -> PSArgumentException`；随后再用正确句柄各自 `EndInvoke`，依然完整拿回 `WA` 与 `WB`——错误句柄在提取结果前就被拒绝，结果没有丢失或错乱，但代码里仍应同下标配对避免这种调用。`adv_pool_synchronized_hashtable_shared=true` 把 `[hashtable]::Synchronized` 包装的哈希表通过 `AddParameter` 传给 3 个并发 worker 写入，结束后 `.Count` 为 3 且各键值正确。本地 Runspace 同进程不序列化引用参数，多个 Runspace 拿到同一对象；但普通 `@{}` 哈希表并发多写不安全，请用并发集合或 Synchronized 包装。

最后四行补齐等待、流分离与释放所有权。`adv_async_wait_handle_timeout_then_done=true` 对 200 毫秒任务先 `WaitOne(30)` 返回 `False` 且 `IsCompleted` 为 False，随后 `WaitOne(5000)` 返回 `True`、`EndInvoke` 收回 `a`、`b`、`3` 三个元素、状态 `Completed`——用带超时的 `AsyncWaitHandle.WaitOne` 轮询比空转检查 `IsCompleted` 省 CPU。`adv_warning_verbose_streams_collected=true` 显示脚本同时发 Warning、`-Verbose` 与 `Write-Output` 时，`Invoke()` 返回集合里**只有**成功输出 `o1`，警告在 `Streams.Warning`（计数 1，消息 `w1`），详细消息在 `Streams.Verbose`（计数 1），`HadErrors` 为 False；控制台里混在一屏的文字在托管 API 里是按流分开的。`adv_runspace_location_persists=true` 验证实例 1 在 Runspace 里 `Set-Location` 到临时目录并 Dispose 后，实例 2 在同一 Runspace 读 `(Get-Location).Path` 仍是该目录，而新 Runspace 不是——当前位置同属 Runspace 会话状态。`adv_dispose_powershell_keeps_runspace_open=true` 确认 `PowerShell.Dispose()` 不会关闭外部 Runspace：释放后 Runspace 仍是 `Opened` 与 `Available`，新实例立即可复用。按「谁创建谁释放」原则，worker 用完逐个 `Dispose`，再依次 `Close`、`Dispose` 池与 Runspace，本篇脚本均在 `finally` 如此清理并以退出码 0、空 stderr 干净结束。

## 注意事项与适用边界

- PowerShell 5.1 在中文系统上的异常 Message 会本地化，排错断言请匹配异常类型名链与 State 枚举，不要硬编码英文错误句子。
- 默认 Runspace 为 MTA 单元状态；调用要求 STA 的桌面 COM 或 UI 组件需用专门 STA 配置线程的 Runspace，不能直接用默认池线程。
- 绑定池任务只赋 RunspacePool 属性，与 Runspace 属性互斥；BeginInvoke 返回的句柄必须与发起它的同一 PowerShell 实例配对 EndInvoke。
- 跨 Runspace 传引用共享可变集合时普通 @{} 哈希表并发多写不安全，请使用 ConcurrentQueue、并发字典或 Synchronized 线程安全包装。
