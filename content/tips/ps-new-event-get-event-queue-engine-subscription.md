---
title: PowerShell 事件队列与订阅：New-Event 与退订坑点
slug: ps-new-event-get-event-queue-engine-subscription
summary: New-Event 默认输出 PSEventArgs，Get-Event 不消费队列，订阅需双清理。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-09-08'
publishedAt: '2026-09-08'
tags:
- powershell
- events
- engineevent
- automation
---

本篇在 Windows PowerShell 5.1 全新子进程里实测 `New-Event`、`Get-Event`、`Wait-Event`、`Remove-Event` 事件队列与 `Register-EngineEvent -Action` 订阅生命周期的真实行为，纠正多份流传教程里关于消费语义和退订写法的错误。

PowerShell 的事件系统里其实并存着两套东西：一套是进程内的会话事件队列（`Get-Event` 读到的快照、`Remove-Event` 操作的队列元素），另一套是通过 `Register-EngineEvent` 注册在事件管理器里的订阅表（`Get-EventSubscriber` 能看到、`Get-Job` 里对应一个后台作业）。实测规律非常清晰：当一个源存在活跃订阅时，触发的事件会被路由给订阅的动作脚本块异步消费，不再留在 `Get-Event` 队列里等人手动取；只有没有匹配活跃订阅的事件，才会静静躺在会话队列里等待读取。

几个基础 cmdlet 的返回与查询边界同样反直觉。第一，`New-Event` 在 5.1 中会把 `PSEventArgs` 对象写到成功输出管道，裸写不接收就会多出一张带时间戳的属性表。第二，`Get-Event` 和 `Wait-Event` 都是非破坏读取，只有 `Remove-Event` 才真正删除。第三，`Get-Event -SourceIdentifier` 在参数绑定阶段就去现有源里解析：传不存在的源或源名片段（不带通配符）都会直接抛 `INVALID_SOURCE_IDENTIFIER` 而不是返回空数组。

订阅侧同样连环踩坑：不带 `-Action` 在本地注册会直接报 `ACTION_MANDATORY_FOR_LOCAL`；带 `-Action` 注册成功返回的却是 `PSEventJob` 作业对象而不是订阅对象，上面根本没有 `SubscriptionId` 属性，照着它写 `Unregister-Event -SubscriptionId` 传作业上的空值必抛参数校验异常。此外 `Register-EngineEvent -MessageData` 参数在配合 `New-Event` 实测中不过滤负载，`-MaxTriggerCount` 触发后也只是自动退订而仍需清理后台作业。本文所有 FQID、计数与返回类型都来自本机实跑脚本。

## 操作与核心参数

下面这段代码可直接保存为 `.ps1` 在 Windows PowerShell 5.1 中运行，依次演示三件事：一是无订阅时 `New-Event` 入队、`Get-Event` 与 `Wait-Event` 非破坏读取以及 `Remove-Event` 删除队列；二是注册带 `-Action` 的订阅后同名源事件被动作消费（用 `Receive-Job` 取回动作写出的字符串），而无订阅源事件落入队列。

最后演示完整清理链路：先 `Unregister-Event` 注销订阅并观察订阅表归零、后台作业变成 `Stopped` 但仍在 `Get-Job` 中，再执行 `Remove-Job` 与 `Remove-Event` 清空作业列表和事件队列。脚本所有 `New-Event` 都用 `$null =` 接住返回值，避免把含时间戳和运行空间 GUID 的对象表打印出来。

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

try {
    Write-Output ("start_empty=" + (@(Get-Event).Count -eq 0))

    $ev = New-Event -SourceIdentifier 'Core.Q' -MessageData 101
    $null = New-Event -SourceIdentifier 'Core.Q' -MessageData 202
    $null = New-Event -SourceIdentifier 'Core.Other' -MessageData 99
    $c1 = @(Get-Event).Count
    $c2 = @(Get-Event).Count
    $a = @(Get-Event -SourceIdentifier 'Core.Q')
    $w = Wait-Event -SourceIdentifier 'Core.Q' -Timeout 5
    Write-Output ("get_non_destructive=" + ($c1 -eq 3 -and $c2 -eq 3) + " filterA=" + $a.Count)
    Write-Output ("wait_non_destructive=" + ($w.MessageData -eq 101 -and @(Get-Event).Count -eq 3))

    Remove-Event -SourceIdentifier 'Core.Other'
    $remLeft = @(Get-Event).Count
    Get-Event | Remove-Event
    Write-Output ("remove_by_source_left=" + $remLeft + " clear_all_zero=" + (@(Get-Event).Count -eq 0))

    $j = Register-EngineEvent -SourceIdentifier 'Core.Sub' -Action { "GOT:$($Event.MessageData)" }
    $null = New-Event -SourceIdentifier 'Core.Sub' -MessageData 'PING'
    $null = New-Event -SourceIdentifier 'Core.NoSub' -MessageData 'NO_SUB'
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $got = @()
    while ($sw.ElapsedMilliseconds -lt 3000 -and $got.Count -lt 1) {
        $got = @(Receive-Job -Job $j)
        if ($got.Count -lt 1) { Start-Sleep -Milliseconds 40 }
    }
    $qAll = @(Get-Event)
    $subInQ = @($qAll | Where-Object { $_.SourceIdentifier -eq 'Core.Sub' }).Count
    $noSubInQ = @($qAll | Where-Object { $_.SourceIdentifier -eq 'Core.NoSub' }).Count
    Write-Output ("job_type=" + $j.GetType().Name + " recv=" + ($got -join ',') + " queue_sub=" + $subInQ + " queue_nosub=" + $noSubInQ)

    Unregister-Event -SourceIdentifier 'Core.Sub' -Force
    $subsAfter = @(Get-EventSubscriber -Force).Count
    $jobsAfter = @(Get-Job).Count
    $jobState = (Get-Job -Id $j.Id).State.ToString()
    Remove-Job -Job $j -Force
    Get-Event | Remove-Event
    Write-Output ("after_unregister subs=" + $subsAfter + " jobs=" + $jobsAfter + " jobState=" + $jobState)
    Write-Output ("final_clean=" + (@(Get-EventSubscriber -Force).Count -eq 0 -and @(Get-Job).Count -eq 0 -and @(Get-Event).Count -eq 0))
} finally {
    Get-EventSubscriber -Force -ErrorAction SilentlyContinue | Unregister-Event -Force -ErrorAction SilentlyContinue
    Get-Job -ErrorAction SilentlyContinue | Remove-Job -Force -ErrorAction SilentlyContinue
    Get-Event -ErrorAction SilentlyContinue | Remove-Event -ErrorAction SilentlyContinue
}
```

| Windows PowerShell 5.1 实测行为 | 作用与对象类型 | Windows PowerShell 5.1 实测行为 |
|---|---|---|
| `New-Event -SourceIdentifier -MessageData` | 创建自定义事件，输出管道对象类型为 `PSEventArgs` | 会写入成功管道并把事件放入队列或路由给订阅，不想打印须 `$null =` 或 `Out-Null` |
| `Get-Event` 与 `-SourceIdentifier` | 读取会话事件队列快照并返回数组，不删除任何元素 | 支持大小写不敏感和通配符 `*`，源名部分子串或无此源在队列时抛 `INVALID_SOURCE_IDENTIFIER` |
| `Wait-Event -Timeout`（单位秒） | 挂起等待匹配事件出现或超时，返回 `PSEventArgs` 对象 | 非破坏读取不删队列；源不存在时不抛绑定错误，超时返回 `$null` 且不写错误流 |
| `Remove-Event` 三种删除模式 | 按事件编号、按源标识符或通过管道批量删除队列事件 | 是删除队列事件的唯一 cmdlet；删不存在的 ID 报 `INVALID_EVENT_IDENTIFIER` 源不存在报另一码 |
| `Register-EngineEvent -Action` | 注册本地引擎事件订阅并绑定后台异步动作脚本块 | 本地不带 `-Action` 抛 `ACTION_MANDATORY_FOR_LOCAL`；成功返回 `PSEventJob` 而非订阅对象 |
| `Get-EventSubscriber` / `Unregister-Event` | 查询 `PSEventSubscriber` 订阅对象或按条件注销订阅 | 订阅的 `SubscriptionId` 等于 Job 的 `Id`；`Unregister-Event` 不会自动删除 `Get-Job` 里的作业 |
| `Receive-Job` / `-MaxTriggerCount` | 读取 `PSEventJob` 动作输出流或限定订阅最大触发次数 | 动作内写出的字符串经 `Receive-Job` 读回；达到次数上限后自动退订且后续同名事件回落到队列 |

## 在本地脚本中用自定义事件解耦监控与结果回收流程

设想你要写一个运行在本机 Windows PowerShell 5.1 下的模块构建编排脚本：主流程按阶段调用多个编译步骤，各个阶段希望用统一的事件名字 `Build.StageDone` 汇报结果，正常结束的步骤附带结构化负载（例如包含耗时与产物名的编码字符串），同时允许少量一次性信号（例如首次环境自检完成）只触发一次回调后就不再拦截后续同名通知。用 `New-Event` 配合 `Register-EngineEvent` 或纯队列轮询都能搭起来，但前提是先想清楚事件到底该由谁消费。

如果走手动队列模式（无人订阅）：发事件一律用 `$null = New-Event ...` 或把 `New-Event` 接管道给 `Out-Null`，这样不会把 `PSEventArgs` 对象表混进你的函数返回值里污染管道输出。主循环用 `Get-Event -SourceIdentifier 'Build.StageDone'` 读取积压事件（确定该源已经发过再按名过滤，或者用 `@(Get-Event)` 加 `Where-Object` 按属性相等做绝不会触发绑定错误的内存过滤），处理完一批后立刻对这些事件按 `EventIdentifier` 执行 `Remove-Event`，否则下一轮 `Get-Event` 会把旧事件再读一遍造成重复处理。想等下一批可以用 `Wait-Event -SourceIdentifier` 配合 `-Timeout 5` 做最长五秒的挂起，并检查返回值是否为 `$null`。

如果走订阅回调模式（`Register-EngineEvent` 带 `-Action`）：回调里需要数据就读 `$Event.MessageData`，把要回传给主线程的信息写成普通字符串表达式（例如 `"STAGE:" + $Event.MessageData`），主线程通过轮询 `Receive-Job -Job $job` 收集，不要写死 `Start-Sleep` 固定几百毫秒就假设回调已经跑完。一次性信号用 `-MaxTriggerCount 1` 最省心——第一次触发后订阅自动消失，第二次同名事件自然回到队列交给手动逻辑。脚本退出前务必执行完整三段清理：把 `Get-EventSubscriber -Force` 结果送 `Unregister-Event -Force`，把 `Get-Job` 结果送 `Remove-Job -Force`，再把 `Get-Event` 结果送 `Remove-Event -ErrorAction SilentlyContinue`，三者缺一不可。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Invoke-Check {
    param([scriptblock]$ScriptBlock)
    try {
        $r = & $ScriptBlock
        return ($r -is [bool] -and $r)
    } catch {
        return $false
    }
}

function Clear-EventState {
    Get-EventSubscriber -Force -ErrorAction SilentlyContinue | Unregister-Event -Force -ErrorAction SilentlyContinue
    Get-Job -ErrorAction SilentlyContinue | Remove-Job -Force -ErrorAction SilentlyContinue
    Get-Event -ErrorAction SilentlyContinue | Remove-Event -ErrorAction SilentlyContinue
}

function Get-SourceMatches {
    param([string]$SourceId)
    return @(Get-Event -ErrorAction SilentlyContinue | Where-Object { $_.SourceIdentifier -eq $SourceId })
}

$checkFresh = Invoke-Check {
    (@(Get-Event).Count -eq 0) -and (@(Get-EventSubscriber -Force).Count -eq 0) -and (@(Get-Job).Count -eq 0)
}

$checkRetType = Invoke-Check {
    Clear-EventState
    $ev = New-Event -SourceIdentifier 'B2.Alpha' -MessageData 101
    $ev2 = $null
    $ev2 = New-Event -SourceIdentifier 'B2.Alpha' -MessageData 202
    $q = @(Get-Event)
    ($ev.GetType().Name -eq 'PSEventArgs') -and
    ($ev.SourceIdentifier -eq 'B2.Alpha') -and ($ev.MessageData -eq 101) -and
    ($ev2.GetType().Name -eq 'PSEventArgs') -and ($q.Count -eq 2)
}

$checkNonDestructive = Invoke-Check {
    Clear-EventState
    $null = New-Event -SourceIdentifier 'B3.A' -MessageData 101
    $null = New-Event -SourceIdentifier 'B3.B' -MessageData 'str-val'
    $null = New-Event -SourceIdentifier 'B3.A' -MessageData 202
    $c1 = @(Get-Event).Count
    $c2 = @(Get-Event).Count
    $a = @(Get-Event -SourceIdentifier 'B3.A' -ErrorAction Stop)
    $aIds = @($a | ForEach-Object { $_.MessageData })
    ($c1 -eq 3) -and ($c2 -eq 3) -and ($a.Count -eq 2) -and ($aIds[0] -eq 101) -and ($aIds[1] -eq 202)
}

$checkWildAndCase = Invoke-Check {
    Clear-EventState
    $null = New-Event -SourceIdentifier 'Bc.Src.A' -MessageData 11
    $null = New-Event -SourceIdentifier 'Bc.Src.B' -MessageData 22
    $null = New-Event -SourceIdentifier 'Bc.Other' -MessageData 33
    $exact = @(Get-Event -SourceIdentifier 'Bc.Src.A' -ErrorAction Stop).Count
    $lower = @(Get-Event -SourceIdentifier 'bc.src.a' -ErrorAction Stop).Count
    $wild = @(Get-Event -SourceIdentifier 'Bc.Src.*' -ErrorAction Stop).Count
    $partialThrew = $false
    try {
        $null = Get-Event -SourceIdentifier 'Src.A' -ErrorAction Stop
    } catch {
        $partialThrew = ((($_.FullyQualifiedErrorId -split ',')[0]) -eq 'INVALID_SOURCE_IDENTIFIER') -and ($_.Exception.GetType().Name -eq 'ArgumentException')
    }
    ($exact -eq 1) -and ($lower -eq 1) -and ($wild -eq 2) -and $partialThrew
}

$checkMissingFqids = Invoke-Check {
    Clear-EventState
    $null = New-Event -SourceIdentifier 'B5.Present' -MessageData 1
    $r = @{}
    try { $null = Get-Event -SourceIdentifier 'B5.Absent' -ErrorAction Stop; $r['gSrc'] = 'NONE' } catch { $r['gSrc'] = ($_.FullyQualifiedErrorId -split ',')[0] }
    try { Remove-Event -SourceIdentifier 'B5.Absent' -ErrorAction Stop; $r['rSrc'] = 'NONE' } catch { $r['rSrc'] = ($_.FullyQualifiedErrorId -split ',')[0] }
    try { Remove-Event -EventIdentifier 999999 -ErrorAction Stop; $r['rId'] = 'NONE' } catch { $r['rId'] = ($_.FullyQualifiedErrorId -split ',')[0]; $r['rIdEx'] = $_.Exception.GetType().Name }
    try { $null = Get-Event -EventIdentifier 999999 -ErrorAction Stop; $r['gId'] = 'NONE' } catch { $r['gId'] = ($_.FullyQualifiedErrorId -split ',')[0] }
    ($r['gSrc'] -eq 'INVALID_SOURCE_IDENTIFIER') -and
    ($r['rSrc'] -eq 'INVALID_SOURCE_IDENTIFIER') -and
    ($r['rId'] -eq 'INVALID_EVENT_IDENTIFIER') -and
    ($r['gId'] -eq 'INVALID_SOURCE_IDENTIFIER') -and
    ($r['rIdEx'] -eq 'ArgumentException') -and
    (@(Get-Event).Count -eq 1)
}

$checkPayloadAndProps = Invoke-Check {
    Clear-EventState
    $null = New-Event -SourceIdentifier 'B6.Int' -MessageData 101
    $null = New-Event -SourceIdentifier 'B6.Str' -MessageData 'str-val'
    $null = New-Event -SourceIdentifier 'B6.Nil'
    $all = @(Get-Event)
    $expectedProps = 'ComputerName,EventIdentifier,MessageData,RunspaceId,Sender,SourceArgs,SourceEventArgs,SourceIdentifier,TimeGenerated'
    $props = ($all[0].PSObject.Properties.Name | Sort-Object) -join ','
    ($all.Count -eq 3) -and
    ($props -eq $expectedProps) -and
    ($all[0].MessageData.GetType().Name -eq 'Int32') -and ($all[0].MessageData -eq 101) -and
    ($all[1].MessageData.GetType().Name -eq 'String') -and ($all[1].MessageData -eq 'str-val') -and
    ($null -eq $all[2].MessageData) -and
    ($null -eq $all[0].SourceEventArgs) -and
    ($null -eq $all[0].SourceEventArgs.MessageData) -and
    ($all[0].TimeGenerated.GetType().Name -eq 'DateTime')
}

$checkEventIds = Invoke-Check {
    Clear-EventState
    $null = New-Event -SourceIdentifier 'B7.Id' -MessageData 1
    $null = New-Event -SourceIdentifier 'B7.Id' -MessageData 2
    $null = New-Event -SourceIdentifier 'B7.Id' -MessageData 3
    $evs = @(Get-Event)
    $ids = @($evs | ForEach-Object { $_.EventIdentifier })
    $null = New-Event -SourceIdentifier 'B7.Id' -MessageData 4
    $maxPrev = ($ids | Measure-Object -Maximum).Maximum
    $newId = @(Get-Event | Where-Object { $_.MessageData -eq 4 })[0].EventIdentifier
    $byId = Get-Event -EventIdentifier $ids[1] -ErrorAction Stop
    ($ids.Count -eq 3) -and
    ($ids[0].GetType().Name -eq 'Int32') -and
    ($ids[0] -gt 0) -and
    (@($ids | Sort-Object -Unique).Count -eq 3) -and
    ($ids[0] -lt $ids[1]) -and ($ids[1] -lt $ids[2]) -and
    ($newId -gt $maxPrev) -and
    ($byId.MessageData -eq 2) -and (@(Get-Event).Count -eq 4)
}

$checkWaitEvent = Invoke-Check {
    Clear-EventState
    $null = New-Event -SourceIdentifier 'BW.One' -MessageData 321
    $null = New-Event -SourceIdentifier 'BW.Two' -MessageData 654
    $w1 = Wait-Event -SourceIdentifier 'BW.One' -Timeout 5 -ErrorAction Stop
    $qAfter1 = @(Get-Event).Count
    $w2 = Wait-Event -Timeout 2 -ErrorAction Stop
    $w3 = Wait-Event -SourceIdentifier 'BW.AbsentNever' -Timeout 1 -ErrorAction Stop
    ($null -ne $w1) -and ($w1.MessageData -eq 321) -and ($w1.SourceIdentifier -eq 'BW.One') -and
    ($qAfter1 -eq 2) -and
    ($null -ne $w2) -and
    ($null -eq $w3) -and
    (@(Get-Event).Count -eq 2)
}

$checkRemoveModes = Invoke-Check {
    Clear-EventState
    $null = New-Event -SourceIdentifier 'B9.X' -MessageData 1
    $null = New-Event -SourceIdentifier 'B9.X' -MessageData 2
    $null = New-Event -SourceIdentifier 'B9.Y' -MessageData 3
    $targetId = @(Get-Event)[0].EventIdentifier
    Remove-Event -EventIdentifier $targetId -ErrorAction Stop
    $afterId = @(Get-Event).Count
    $gone = @(@(Get-Event) | Where-Object { $_.EventIdentifier -eq $targetId }).Count -eq 0
    Remove-Event -SourceIdentifier 'B9.X' -ErrorAction Stop
    $afterSrc = @(Get-Event).Count
    $leftSrc = @(Get-Event)[0].SourceIdentifier
    Get-Event -ErrorAction SilentlyContinue | Remove-Event -ErrorAction Stop
    $afterAll = @(Get-Event).Count
    ($afterId -eq 2) -and $gone -and ($afterSrc -eq 1) -and ($leftSrc -eq 'B9.Y') -and ($afterAll -eq 0)
}

$checkCleanup = Invoke-Check {
    Clear-EventState
    $null = New-Event -SourceIdentifier 'B10.Left' -MessageData 1
    $j = Register-EngineEvent -SourceIdentifier 'B10.Left' -Action { 'X' }
    $null = New-Event -SourceIdentifier 'B10.Left' -MessageData 2
    Start-Sleep -Milliseconds 80
    Clear-EventState
    (@(Get-EventSubscriber -Force).Count -eq 0) -and (@(Get-Job).Count -eq 0) -and (@(Get-Event).Count -eq 0)
}

$results = @(
    @('fresh_queue_subs_jobs_zero', $checkFresh),
    @('new_event_returns_pseventargs_and_queues', $checkRetType),
    @('get_event_non_destructive_exact_source', $checkNonDestructive),
    @('source_wildcard_case_and_no_partial_match', $checkWildAndCase),
    @('missing_source_and_bad_id_fqids_differ', $checkMissingFqids),
    @('message_data_types_and_nine_properties', $checkPayloadAndProps),
    @('event_identifiers_unique_increasing_int32', $checkEventIds),
    @('wait_event_non_destructive_and_timeout_null', $checkWaitEvent),
    @('remove_event_by_id_source_and_clear_all', $checkRemoveModes),
    @('final_cleanup_leaves_all_tables_empty', $checkCleanup)
)

try {
    Clear-EventState
} catch {
}

$allOk = $true
foreach ($pair in $results) { if ($pair[1] -ne $true) { $allOk = $false } }
if (-not $allOk) {
    foreach ($pair in $results) {
        if ($pair[1] -ne $true) { Write-Output ("FAILED: " + $pair[0]) }
    }
    exit 1
}
foreach ($pair in $results) {
    Write-Output ($pair[0] + '=true')
}
exit 0
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
fresh_queue_subs_jobs_zero=true
new_event_returns_pseventargs_and_queues=true
get_event_non_destructive_exact_source=true
source_wildcard_case_and_no_partial_match=true
missing_source_and_bad_id_fqids_differ=true
message_data_types_and_nine_properties=true
event_identifiers_unique_increasing_int32=true
wait_event_non_destructive_and_timeout_null=true
remove_event_by_id_source_and_clear_all=true
final_cleanup_leaves_all_tables_empty=true
```

![PowerShell 事件队列与订阅：New-Event 与退订坑点 终端实测输出截图](/images/ps-new-event-get-event-queue-engine-subscription-output.png)

basic 脚本在独立的 `powershell.exe` 新进程中运行，第一项检查 `fresh_queue_subs_jobs_zero=true` 确认进程刚启动时会话事件队列、`Get-EventSubscriber -Force` 订阅表和 `Get-Job` 作业列表三者计数都为 `0`——这正说明事件队列和订阅表都是当前 PowerShell 进程内的状态，新开进程天然干净，测完仍要自己清理是因为脚本内状态会影响后续代码。紧接着 `new_event_returns_pseventargs_and_queues=true` 纠正了一个广泛传播的误写：用 `$ev = New-Event` 带源名和 `101` 负载接收后，`$ev` 并不是 `$null`，`$ev.GetType().Name` 精确等于 `'PSEventArgs'`，`.SourceIdentifier` 和 `.MessageData` 分别是 `'B2.Alpha'` 和 `101`；连续调用两次后队列里确实有 `2` 个事件。因此调用时写 `$null = New-Event` 或接 `Out-Null` 不是多此一举，而是防止返回对象泄漏到外层函数返回值中的必要动作。第二组两条验证队列的非破坏读取与 `-SourceIdentifier` 匹配规则：`get_event_non_destructive_exact_source=true` 连发 `101`、`'str-val'`、`202` 三个事件后，连续调用两次 `@(Get-Event).Count` 都得到 `3`，说明 `Get-Event` 只是读取快照并不消费；`Get-Event -SourceIdentifier` 过滤 `'B3.A'` 得 `2` 条，按队列顺序读 `.MessageData` 得到 `101` 然后 `202`，顺序保持插入先后。

`source_wildcard_case_and_no_partial_match=true` 揭示了这个 `-SourceIdentifier` 参数的精细规则：给完整源名 `'Bc.Src.A'` 匹配 `1` 条；改小写 `'bc.src.a'` 也匹配 `1` 条（大小写不敏感）；写通配符 `'Bc.Src.*'` 匹配 `'Bc.Src.A'` 和 `'Bc.Src.B'` 共 `2` 条；可是只写源名片段 `'Src.A'`（不含任何 `*` 通配符）匹配 `'Bc.Src.A'` 时直接抛异常，FQID 首段是 `INVALID_SOURCE_IDENTIFIER`、异常类型是 `ArgumentException`，而不是返回空数组！这是因为该参数在参数绑定阶段就要求匹配到当前已知的事件源，只想做普通子串过滤请先用 `@(Get-Event)` 取出快照再用 `Where-Object` 做 `-like` 或 `-eq` 比较。紧接着 `missing_source_and_bad_id_fqids_differ=true` 对比了四个非常容易被混为一谈的参数错误：队列非空但查不存在的 `'B5.Absent'` 源，`Get-Event -SourceIdentifier` 抛 `INVALID_SOURCE_IDENTIFIER`；`Remove-Event -SourceIdentifier` 对同一不存在源也抛 `INVALID_SOURCE_IDENTIFIER`；`Remove-Event -EventIdentifier` 传 `999999` 抛的是 `INVALID_EVENT_IDENTIFIER`（异常类型 `ArgumentException`）；但 `Get-Event -EventIdentifier` 传 `999999` 抛的竟然是 `INVALID_SOURCE_IDENTIFIER` 而不是 `INVALID_EVENT_IDENTIFIER`！脚本断言时统一取 `FullyQualifiedErrorId` 用逗号切分后的首段与异常 `.GetType().Name`，不读 `$_.Exception.Message`——本机中文区域设置下错误消息是中文本地化文本，读消息做相等断言既不跨语言稳定又会把非 ASCII 字节带进输出。

`message_data_types_and_nine_properties=true` 检查队列元素的静态结构：九个属性的名称排序拼接精确为 `ComputerName,EventIdentifier,MessageData,RunspaceId,Sender,SourceArgs,SourceEventArgs,SourceIdentifier,TimeGenerated`；传入整数 `101` 时 `.MessageData.GetType().Name` 是 `Int32`，传 `'str-val'` 时是 `String`，不传 `-MessageData` 时 `.MessageData` 是 `$null`——自定义数据在 `.MessageData` 上原样保留 .NET 类型。而 `New-Event` 事件的 `.SourceEventArgs` 是 `$null`，`.TimeGenerated` 类型名是 `DateTime`（时间戳只验证类型从不打印，否则破坏可重复性）。这里还有一个 PowerShell 语法层面的实测细节：脚本确认在 `$null` 上写 `$ev.SourceEventArgs.MessageData`（属性访问链）在非严格模式下静默得到 `$null` 不报错，而我们在探针里另测在 `$null` 上调用方法 `.GetType()` 则抛 FQID 为 `InvokeMethodOnNull` 的 `RuntimeException`——所以「写 `$Event.SourceEventArgs.MessageData` 必抛 `InvokeMethodOnNull`」的网传说法并不准确，它的真实危险是静默变成 `$null` 掩盖取错字段，一旦后续对它调方法才炸。`event_identifiers_unique_increasing_int32=true` 验证 `EventIdentifier` 是 `Int32` 正整数，同批三个互不相同且严格递增，新发事件的 ID 大于此前最大值，按 `Get-Event -EventIdentifier` 取特定一条后队列总数仍不变。

basic 最后三条收束 `Wait-Event` 与删除清理。`wait_event_non_destructive_and_timeout_null=true` 在队列已有 `321` 和 `654` 两个事件时测了三种调用：`Wait-Event -SourceIdentifier 'BW.One' -Timeout 5` 立即返回且 `MessageData` 为 `321`，调用后队列仍是 `2` 条（同样非破坏）；不带源参数的 `Wait-Event -Timeout 2` 在队列非空时也立即返回非空对象；而对完全不存在的 `'BW.AbsentNever'` 源执行 `Wait-Event -Timeout 1`（超时单位是秒）则安静等到超时并返回 `$null`、不抛任何错误——这与 `Get-Event` 遇到未知源立即报错形成鲜明反差，因为 `Wait-Event` 的语义包含「等待未来可能出现的新源事件」。`remove_event_by_id_source_and_clear_all=true` 证明只有 `Remove-Event` 真正减少队列：按 `EventIdentifier` 删一条后 `3` 变 `2` 且该 ID 找不到；按 `-SourceIdentifier 'B9.X'` 删掉该源全部两条后只剩 `1` 条 `'B9.Y'`；最后把 `Get-Event` 结果送入 `Remove-Event` 管道把队列清零到 `0`。`final_cleanup_leaves_all_tables_empty=true` 模拟队列、订阅与后台作业都留有残留后再执行清理模板，最终三张表计数全部精确为 `0`。

## 常见报错与排查对照

下表汇总 Windows PowerShell 5.1 事件队列与本地订阅实操中的典型报错 FQID、触发根因和正确处理姿势，避免被本地化错误文案干扰排查。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `Get-Event` 按源查报 `INVALID_SOURCE_IDENTIFIER` | 源名不在当前队列中或只写了部分子串没加通配符 | 先 `@(Get-Event)` 再 `Where-Object` 过滤，或确认源名完整后捕获异常 |
| `Get-Event` 按编号查也报 `INVALID_SOURCE_IDENTIFIER` | 指定的事件 ID 不在队列里，FQID 与按源查询相同 | 取 `FullyQualifiedErrorId` 逗号分隔首段判断，或先读全表再按编号筛 |
| `Remove-Event` 报 `INVALID_EVENT_IDENTIFIER` | 要删除的事件 ID 不存在或已被移除 | 删除前先检查当前快照中是否存在该 ID，批量清理用管道送 `Remove-Event` |
| 本地注册缺动作抛 `ACTION_MANDATORY_FOR_LOCAL` | `Register-EngineEvent` 本地订阅强制要求动作脚本块 | 本地订阅始终显式提供 `-Action` 脚本块，无需回调的场景改用纯队列读取 |
| `Unregister-Event` 报空订阅编号参数校验错 | 误取作业对象的 `SubscriptionId`，而 `PSEventJob` 上该值为 `$null` | 从 `Get-EventSubscriber` 拿订阅编号，或直接按 `-SourceIdentifier` 加 `-Force` 退订 |
| `Get-Job` 里残留 `Stopped` 状态的后台作业 | `Unregister-Event` 只注销订阅表不删除对应的 `PSEventJob` | 退订后补 `Remove-Job -Force`，脚本退出前做订阅、作业、队列三段清理 |
| 动作里读 `SourceEventArgs.MessageData` 得到空 | `New-Event` 的事件负载在 `$Event.MessageData` 上，`SourceEventArgs` 为 `$null` | 自定义数据统一读 `$Event.MessageData`，需要按值过滤在动作内部写 `if` 判断 |

## 订阅路由与 MessageData 过滤实测

进阶脚本专门验证订阅生命周期的十个关键切面：本地注册缺 `-Action` 的真实 FQID、`PSEventJob` 与 `PSEventSubscriber` 的编号对应关系、用 `$null` 订阅编号退订触发的参数校验异常，以及退订后作业残留为 `Stopped` 的双清理必要性。

后半部分聚焦数据流本身：有订阅与无订阅源的事件路由分岔、动作内 `$Event` 的可用字段、`-MessageData` 过滤参数对 `New-Event` 负载实测不生效而用动作内 `if` 生效的对照、`-MaxTriggerCount 1` 自动退订后第二个同名事件回归队列的完整闭环，以及三种正确退订写法的等价性。

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Invoke-Check {
    param([scriptblock]$ScriptBlock)
    try {
        $r = & $ScriptBlock
        return ($r -is [bool] -and $r)
    } catch {
        return $false
    }
}

function Clear-EventState {
    Get-EventSubscriber -Force -ErrorAction SilentlyContinue | Unregister-Event -Force -ErrorAction SilentlyContinue
    Get-Job -ErrorAction SilentlyContinue | Remove-Job -Force -ErrorAction SilentlyContinue
    Get-Event -ErrorAction SilentlyContinue | Remove-Event -ErrorAction SilentlyContinue
}

function Get-SubsFor {
    param([string]$SourceId)
    return @(Get-EventSubscriber -Force -ErrorAction SilentlyContinue | Where-Object { $_.SourceIdentifier -eq $SourceId })
}

function Wait-ForCondition {
    param([scriptblock]$Condition, [int]$TimeoutMs = 3000)
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    while ($sw.ElapsedMilliseconds -lt $TimeoutMs) {
        if (& $Condition) { return $true }
        Start-Sleep -Milliseconds 40
    }
    return [bool](& $Condition)
}

function Receive-UntilCount {
    param($JobObj, [int]$ExpectedCount, [int]$TimeoutMs = 3000)
    $collected = New-Object System.Collections.ArrayList
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    while ($sw.ElapsedMilliseconds -lt $TimeoutMs -and $collected.Count -lt $ExpectedCount) {
        $batch = @(Receive-Job -Job $JobObj -ErrorAction Stop)
        foreach ($item in $batch) { $null = $collected.Add($item) }
        if ($collected.Count -lt $ExpectedCount) { Start-Sleep -Milliseconds 40 }
    }
    return $collected.ToArray()
}

$checkNoAction = Invoke-Check {
    Clear-EventState
    $fqid = ''
    $exName = ''
    try {
        $null = Register-EngineEvent -SourceIdentifier 'Adv.NoAct' -ErrorAction Stop
    } catch {
        $fqid = ($_.FullyQualifiedErrorId -split ',')[0]
        $exName = $_.Exception.GetType().Name
    }
    ($fqid -eq 'ACTION_MANDATORY_FOR_LOCAL') -and ($exName -eq 'ArgumentException') -and (@(Get-SubsFor 'Adv.NoAct').Count -eq 0)
}

$checkJobTypeAndIds = Invoke-Check {
    Clear-EventState
    $j = Register-EngineEvent -SourceIdentifier 'Adv.Job' -Action { 'OK' }
    Start-Sleep -Milliseconds 30
    $subs = @(Get-SubsFor 'Adv.Job')
    $jobs = @(Get-Job | Where-Object { $_.Id -eq $j.Id })
    $ok = ($j.GetType().FullName -eq 'System.Management.Automation.PSEventJob') -and
        ($j.Id.GetType().Name -eq 'Int32') -and ($j.Id -gt 0) -and
        ($null -eq $j.PSObject.Properties['SubscriptionId']) -and ($null -eq $j.SubscriptionId) -and
        ($subs.Count -eq 1) -and ($jobs.Count -eq 1) -and
        ($subs[0].GetType().FullName -eq 'System.Management.Automation.PSEventSubscriber') -and
        ($subs[0].SubscriptionId -eq $j.Id) -and
        ($subs[0].SourceIdentifier -eq 'Adv.Job') -and
        ($null -ne $subs[0].Action) -and
        (@('NotStarted', 'Running') -contains $j.State.ToString())
    return $ok
}

$checkUnregisterNullSubId = Invoke-Check {
    Clear-EventState
    $j = Register-EngineEvent -SourceIdentifier 'Adv.NullSub' -Action { 'X' }
    $fqid = ''
    $exName = ''
    try {
        Unregister-Event -SubscriptionId $j.SubscriptionId -Force -ErrorAction Stop
    } catch {
        $fqid = ($_.FullyQualifiedErrorId -split ',')[0]
        $exName = $_.Exception.GetType().Name
    }
    $stillThere = (Get-SubsFor 'Adv.NullSub').Count -eq 1
    Unregister-Event -SourceIdentifier 'Adv.NullSub' -Force -ErrorAction Stop
    ($fqid -eq 'ParameterArgumentValidationErrorNullNotAllowed') -and
    ($exName -eq 'ParameterBindingValidationException') -and $stillThere -and ((Get-SubsFor 'Adv.NullSub').Count -eq 0)
}

$checkUnregisterLeavesJob = Invoke-Check {
    Clear-EventState
    $j = Register-EngineEvent -SourceIdentifier 'Adv.KeepJob' -Action { 'K' }
    $null = New-Event -SourceIdentifier 'Adv.KeepJob'
    $pre = @(Receive-UntilCount $j 1 3000)
    $jBeforeState = (Get-Job -Id $j.Id).State.ToString()
    Unregister-Event -SourceIdentifier 'Adv.KeepJob' -Force -ErrorAction Stop
    $subsAfter = (Get-SubsFor 'Adv.KeepJob').Count
    $jobsLeft = @(Get-Job | Where-Object { $_.Id -eq $j.Id }).Count
    $stateAfter = (Get-Job -Id $j.Id -ErrorAction SilentlyContinue).State.ToString()
    Remove-Job -Job $j -Force -ErrorAction Stop
    $jobsFinal = @(Get-Job | Where-Object { $_.Id -eq $j.Id }).Count
    ($pre.Count -eq 1) -and ($jBeforeState -eq 'Running') -and ($subsAfter -eq 0) -and ($jobsLeft -eq 1) -and ($stateAfter -eq 'Stopped') -and ($jobsFinal -eq 0)
}

$checkSubVsQueueRouting = Invoke-Check {
    Clear-EventState
    $j = Register-EngineEvent -SourceIdentifier 'SubSrc' -Action { "GOT:$($Event.MessageData)" }
    $null = New-Event -SourceIdentifier 'SubSrc' -MessageData 'A1'
    $null = New-Event -SourceIdentifier 'NoSubSrc' -MessageData 'B1'
    $got = @(Receive-UntilCount $j 1 3000)
    $qAll = @(Get-Event)
    $subCount = @($qAll | Where-Object { $_.SourceIdentifier -eq 'SubSrc' }).Count
    $noSubCount = @($qAll | Where-Object { $_.SourceIdentifier -eq 'NoSubSrc' }).Count
    ($got.Count -eq 1) -and ($got[0] -eq 'GOT:A1') -and ($qAll.Count -eq 1) -and ($subCount -eq 0) -and ($noSubCount -eq 1) -and ($j.State -eq 'Running')
}

$checkActionEventFields = Invoke-Check {
    Clear-EventState
    $j = Register-EngineEvent -SourceIdentifier 'Adv.ActInfo' -Action {
        "SRC=" + $Event.SourceIdentifier + ";MD=" + $Event.MessageData
        if ($null -eq $Event.SourceEventArgs) { 'SE_NULL_YES' }
    }
    $null = New-Event -SourceIdentifier 'Adv.ActInfo' -MessageData 777
    $got = @(Receive-UntilCount $j 2 3000)
    $sorted = @($got | Sort-Object)
    ($got.Count -eq 2) -and ($sorted[0] -eq 'SE_NULL_YES') -and ($sorted[1] -eq 'SRC=Adv.ActInfo;MD=777')
}

$checkMsgDataFilterNotApplied = Invoke-Check {
    Clear-EventState
    $j = Register-EngineEvent -SourceIdentifier 'SubM' -MessageData 'MATCH' -Action { "M:$($Event.MessageData)" }
    $null = New-Event -SourceIdentifier 'SubM' -MessageData 'OTHER'
    $null = New-Event -SourceIdentifier 'SubM' -MessageData 'MATCH'
    $got = @(Receive-UntilCount $j 2 3000)
    Start-Sleep -Milliseconds 120
    $more = @(Receive-Job -Job $j -ErrorAction Stop)
    $sorted = @($got | Sort-Object)
    ($got.Count -eq 2) -and ($more.Count -eq 0) -and ($sorted[0] -eq 'M:MATCH') -and ($sorted[1] -eq 'M:OTHER')
}

$checkActionIfFilterWorks = Invoke-Check {
    Clear-EventState
    $j = Register-EngineEvent -SourceIdentifier 'IfFilt' -MessageData 'MATCH' -Action {
        if ($Event.MessageData -eq 'MATCH') { "HIT:$($Event.MessageData)" }
    }
    $null = New-Event -SourceIdentifier 'IfFilt' -MessageData 'OTHER'
    $null = New-Event -SourceIdentifier 'IfFilt' -MessageData 'MATCH'
    $got = @(Receive-UntilCount $j 1 3000)
    Start-Sleep -Milliseconds 150
    $more = @(Receive-Job -Job $j -ErrorAction Stop)
    $qCnt = @(@(Get-Event) | Where-Object { $_.SourceIdentifier -eq 'IfFilt' }).Count
    ($got.Count -eq 1) -and ($got[0] -eq 'HIT:MATCH') -and ($more.Count -eq 0) -and ($qCnt -eq 0)
}

$checkMaxTriggerCount = Invoke-Check {
    Clear-EventState
    $j = Register-EngineEvent -SourceIdentifier 'SubOnce' -MaxTriggerCount 1 -Action { "ONCE:$($Event.MessageData)" }
    $null = New-Event -SourceIdentifier 'SubOnce' -MessageData 11
    $subGone = Wait-ForCondition { (Get-SubsFor 'SubOnce').Count -eq 0 } 3000
    $jobStopped = Wait-ForCondition { (Get-Job -Id $j.Id -ErrorAction SilentlyContinue).State -eq 'Stopped' } 3000
    $got = @(Receive-Job -Job $j -ErrorAction Stop)
    $null = New-Event -SourceIdentifier 'SubOnce' -MessageData 22
    Start-Sleep -Milliseconds 120
    $qItems = @(Get-Event | Where-Object { $_.SourceIdentifier -eq 'SubOnce' })
    $subCount = (Get-SubsFor 'SubOnce').Count
    $afterRecv = @(Receive-Job -Job $j -ErrorAction Stop).Count
    ($subGone -and $jobStopped) -and
    ($subCount -eq 0) -and
    ($got.Count -eq 1) -and ($got[0] -eq 'ONCE:11') -and
    ($qItems.Count -eq 1) -and ($qItems[0].MessageData -eq 22) -and
    ($afterRecv -eq 0)
}

$checkThreeWaysAndPipeline = Invoke-Check {
    Clear-EventState
    $j1 = Register-EngineEvent -SourceIdentifier 'Way1' -Action { 'W1' }
    $j2 = Register-EngineEvent -SourceIdentifier 'Way2' -Action { 'W2' }
    $j3 = Register-EngineEvent -SourceIdentifier 'Way3' -Action { 'W3' }
    Unregister-Event -SourceIdentifier 'Way1' -Force -ErrorAction Stop
    $sub2 = @(Get-SubsFor 'Way2')[0]
    Unregister-Event -SubscriptionId $sub2.SubscriptionId -Force -ErrorAction Stop
    Get-EventSubscriber -Force | Where-Object { $_.SourceIdentifier -eq 'Way3' } | Unregister-Event -Force -ErrorAction Stop
    $leftSubs = @(Get-EventSubscriber -Force).Count
    $leftJobs = @(Get-Job).Count
    Clear-EventState
    ($leftSubs -eq 0) -and ($leftJobs -eq 3) -and (@(Get-Job).Count -eq 0) -and ($j1.Id -ne $j2.Id)
}

$results = @(
    @('register_without_action_action_mandatory_error', $checkNoAction),
    @('register_action_returns_pseventjob_ids_match', $checkJobTypeAndIds),
    @('unregister_with_job_null_subid_fails', $checkUnregisterNullSubId),
    @('unregister_keeps_stopped_job_until_removejob', $checkUnregisterLeavesJob),
    @('subscribed_event_routed_not_in_queue', $checkSubVsQueueRouting),
    @('action_reads_event_message_data_fields', $checkActionEventFields),
    @('register_message_data_param_not_filtering', $checkMsgDataFilterNotApplied),
    @('action_if_filter_selects_only_match', $checkActionIfFilterWorks),
    @('max_trigger_count_one_lifecycle_complete', $checkMaxTriggerCount),
    @('three_unregister_ways_and_double_cleanup', $checkThreeWaysAndPipeline)
)

try {
    Clear-EventState
} catch {
}

$allOk = $true
foreach ($pair in $results) { if ($pair[1] -ne $true) { $allOk = $false } }
if (-not $allOk) {
    foreach ($pair in $results) {
        if ($pair[1] -ne $true) { Write-Output ("FAILED: " + $pair[0]) }
    }
    exit 1
}
foreach ($pair in $results) {
    Write-Output ($pair[0] + '=true')
}
exit 0
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
register_without_action_action_mandatory_error=true
register_action_returns_pseventjob_ids_match=true
unregister_with_job_null_subid_fails=true
unregister_keeps_stopped_job_until_removejob=true
subscribed_event_routed_not_in_queue=true
action_reads_event_message_data_fields=true
register_message_data_param_not_filtering=true
action_if_filter_selects_only_match=true
max_trigger_count_one_lifecycle_complete=true
three_unregister_ways_and_double_cleanup=true
```

订阅入口的两道门槛在第一项和第三项暴露得最彻底。`register_without_action_action_mandatory_error=true` 验证直接执行 `Register-EngineEvent -SourceIdentifier` 而不带 `-Action` 会抛出 FQID 首段为 `ACTION_MANDATORY_FOR_LOCAL`、异常类型为 `ArgumentException` 的错误，且失败后订阅表里该源订阅数仍为 `0`，没有残留半个订阅。`unregister_with_job_null_subid_fails=true` 则复现了无数教程照抄的写法：先注册带 `-Action` 得到作业 `$j`，再把 `$j.SubscriptionId` 传给 `Unregister-Event -SubscriptionId`——由于 `$j` 是 `PSEventJob`，`$j.SubscriptionId` 取值是 `$null`，立刻抛出 FQID 首段 `ParameterArgumentValidationErrorNullNotAllowed`（异常类型 `ParameterBindingValidationException`），断言同时确认这次失败调用没有误删订阅，原订阅仍然存在，直到改用按源名加 `-Force` 的方式才真正清零。正确的类型对应关系与退订后的作业残留由 `register_action_returns_pseventjob_ids_match=true` 和 `unregister_keeps_stopped_job_until_removejob=true` 说清：前者检查返回对象 `.GetType().FullName` 是 `System.Management.Automation.PSEventJob`、`.Id` 是正整数 `Int32`，且 `$j.PSObject.Properties['SubscriptionId']` 为 `$null`（真的没有这个属性）；去 `Get-EventSubscriber -Force` 查同源拿到的是 `System.Management.Automation.PSEventSubscriber`，其 `.SubscriptionId` 恰好等于 `$j.Id`，且同一个 ID 能在 `Get-Job` 列表中找到。后者让订阅先触发一次 `'K'` 输出使作业进入 `Running` 状态，随后执行 `Unregister-Event`：订阅表对应项立刻变成 `0`，但 `Get-Job` 里该作业依然存在（计数 `1`），状态已变为 `Stopped`；只有再执行 `Remove-Job -Force` 后按 ID 查作业才归零。完整清理口诀永远是「注销订阅 + 移除作业」两步走。

事件在队列与订阅之间的路由分岔是 `subscribed_event_routed_not_in_queue=true` 与 `action_reads_event_message_data_fields=true` 的核心发现。前者对 `'SubSrc'` 注册输出 `"GOT:$($Event.MessageData)"` 的动作后，同时向 `'SubSrc'` 发 `'A1'`、向无订阅的 `'NoSubSrc'` 发 `'B1'`：用 Stopwatch 轮询 `Receive-Job`（上限三秒、间隔四十毫秒）直到拿到 `'GOT:A1'` 后，手动事件队列 `@(Get-Event)` 总数只有 `1` 条，其中 `'SubSrc'` 是 `0` 条而 `'NoSubSrc'` 是 `1` 条，且该订阅作业 `.State` 仍为 `Running`（活跃订阅不会因处理一个事件而停）。这直接证明被订阅匹配的事件流进了订阅作业管道而不进手动队列，想看它的回执必须用 `Receive-Job`（默认读完不保留，读第二次只会拿到新产出）。后者进一步确认动作内部 `$Event` 变量的内容：触发后输出 `'SRC=Adv.ActInfo;MD=777'` 以及 `'SE_NULL_YES'`，说明 `$Event.SourceIdentifier`、`$Event.MessageData` 都可直接读到，而 `$Event.SourceEventArgs` 对 `New-Event` 确实为 `$null`。注意动作脚本块在后台作业的异步管道里执行，不要依赖闭包直接捕获主脚本普通局部变量，把参数塞进 `New-Event` 的 `-MessageData` 传进去最稳。

最值得专门记录的反直觉发现是 `-MessageData` 过滤参数的实测失效。`register_message_data_param_not_filtering=true` 注册订阅时传 `-MessageData 'MATCH'` 而动作统一输出 `"M:$($Event.MessageData)"`，随后分别发送 `'OTHER'` 和 `'MATCH'` 两条 `New-Event`：如果过滤参数按字面意思拦截非 `'MATCH'` 负载，动作应该只跑一次；但实测 `Receive-Job` 收到了 `M:OTHER` 和 `M:MATCH` 共 `2` 条（脚本排序后精确断言为 `M:MATCH` 与 `M:OTHER` 各一条，多等 `120` 毫秒追加读取为零），说明 `Register-EngineEvent` 上的 `-MessageData` 过滤条件并不匹配 `New-Event` 直接塞进 `.MessageData` 属性的自定义负载。而 `action_if_filter_selects_only_match=true` 给出可靠替代方案：在 `-Action` 里自己写 `if ($Event.MessageData -eq 'MATCH')` 条件块输出 `"HIT:$($Event.MessageData)"`，同样先发 `'OTHER'` 再发 `'MATCH'`，最终 `Receive-Job` 严格只收到 `1` 条 `'HIT:MATCH'`（追加等待读取为零），且因为订阅依然活跃消费了两个事件，手动队列里 `'IfFilt'` 条数仍为 `0`。措辞上限定在 Windows PowerShell 5.1 搭配 `New-Event` 的实测结论，不盲目外推到其他平台。另外在编写测试这类动作的 PowerShell 脚本时还有个小工程坑：自定义函数返回数组时 PowerShell 会自动把单元素数组展开成裸标量（字符串），此时对结果写 `[0]` 索引取到的是第一个字符而不是整个元素，所以函数外部统一用 `@(...)` 包起来接收数组最保险。

最后两项把自动生命周期与标准退订姿势闭环。`max_trigger_count_one_lifecycle_complete=true` 注册 `-MaxTriggerCount 1` 的 `'SubOnce'` 动作输出带消息值的 `'ONCE'` 前缀字符串，发送第一个带 `11` 的事件后用条件轮询（上限各三秒）同时确认：订阅在 `Get-EventSubscriber` 中自动消失（数量 `0`，完全不需要手动 `Unregister-Event`），后台作业 `.State` 自动变为 `'Stopped'`，此时 `Receive-Job` 仍能取出历史输出 `'ONCE:11'`（恰好 `1` 条）。随后发送第二个同名带 `22` 的事件，由于订阅已自动注销，事件改走无订阅通道路由：手动队列里 `'SubOnce'` 出现且只出现 `1` 条、`MessageData` 为 `22`，而 `Receive-Job` 再次读取返回 `0` 条新内容。`three_unregister_ways_and_double_cleanup=true` 并行注册三个独立订阅后，依次用按 `-SourceIdentifier` 退订、从 `Get-EventSubscriber` 取 `.SubscriptionId` 传 `-SubscriptionId`、以及把 `Get-EventSubscriber` 结果通过管道送入 `Unregister-Event -Force` 三种方式退订：结果订阅表总数精确归零到 `0`，而 `Get-Job` 里剩下 `3` 个作业（三个独立 Job 的 ID 互不相同），再执行完整清理函数后作业数也归零——三种退订写法全部实测有效，选哪条都能干净退订，但必须补 `Remove-Job`。

## 注意事项与适用边界

- Windows PowerShell 5.1 的 `New-Event` 会输出 `PSEventArgs` 对象到成功管道，脚本内调用务必用 `$null =` 接收或接 `Out-Null` 防止返回值污染。
- `Get-Event` 与 `Wait-Event` 都不消费队列元素；处理完一批事件后必须显式调用 `Remove-Event` 删除，否则下一轮会重复读到旧事件。
- 本地 `Register-EngineEvent` 必须带 `-Action`，返回的 `PSEventJob` 没有 `.SubscriptionId`；退订请用 `Get-EventSubscriber` 或按源名指定。
- `Get-Event` 或 `Get-EventSubscriber` 的 `-SourceIdentifier` 传不存在的源会抛 `INVALID_SOURCE_IDENTIFIER`，先取全量再过滤更稳。
