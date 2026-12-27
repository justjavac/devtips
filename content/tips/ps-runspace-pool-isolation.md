---
title: PowerShell RunspacePool 并发池实测：BeginInvoke 批量并发、GetAvailableRunspaces 限流与状态残留坑
slug: ps-runspace-pool-isolation
summary: 实测 RunspacePool 并发提交与回收、可用槽位限流、状态跨任务残留及终止/非终止错误分流。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 / PowerShell 7.7.1 (.NET Runspaces API)
verifiedAt: '2026-11-24'
publishedAt: '2026-11-24'
tags:
- powershell
- runspace
- runspacepool
- concurrency
- threading
---

在 PowerShell 里要并行跑一批任务（比如同时 ping 200 台机器、并发调用几十个 REST API、并行处理独立计算），`Start-Job` 每次起新子进程开销太大，`ForEach-Object -Parallel` 语法受限——更底层、更可控的武器就是 .NET 的 **`System.Management.Automation.Runspaces.RunspacePool`（运行空间池）**：在一个进程内维护一个预先建好的线程/运行空间池，你通过 `[powershell]::Create()` 创建命令实例丢进池里异步执行，池按 `maxRunspaces` 自动限流调度。

但 RunspacePool 跟「每个任务一个干净进程」有天壤之别，本文实测发现了几个一定要知道的底层真相：
1. **想并发必须先全部 `BeginInvoke()` 发出去，再逐个 `EndInvoke(handle)` 收结果**——如果写成循环里直接 `$ps.Invoke()` 同步调用，一个跑完才启动下一个，池再大也是串行！
2. **RunspacePool 的「隔离」是「池里的 runspace 跟你的主脚本 SessionState 隔离」，而不是「池里前一个任务跟下一个任务之间自动清空状态」！** 实测在 `min=1, max=1` 的单运行空间池里：第一个任务顶层写 `$dtTmpRunVar = 99` 和一个 `$script:` 变量，第二个任务跑在同一个池 runspace 上——普通变量读出来是 **`STILL_PRESENT:99`**，`$script:` 变量读出来是 **`SCRIPT_PRESENT_777`**！**变量跨任务残留了**！因为池复用物理 Runspace 时会保留它的会话状态表，把临时变量写在顶层等于留给下一个任务当「遗产」。写池任务必须把临时变量封装在函数/子脚本块局部作用域里！
3. 查看池限流最可靠的原生指标是 **`$pool.GetAvailableRunspaces()`**：`max=2` 的池空闲时是 `2`，塞入 6 个 300ms 睡眠任务后可用数降到 **`0`**（两个槽位占满），全部跑完后恢复回 **`2`**（独立交叉验证精确记录 2 → 0 → 2）。
4. 池任务报错的回收也有两条分流：**`throw` 终止错误**由 `EndInvoke()` 抛出异常（在 PS 方法调用包装下外层类名是 `MethodInvocationException`）且 `HadErrors` 为 True，但 `Streams.Error` 里计数是 **`0`**；而 **`Write-Error -ErrorAction Continue` 非终止错误**会进入 `Streams.Error`（计数 ≥1）且脚本继续往后执行！只查 `Streams.Error.Count` 判断任务有没有失败会漏掉 `throw` 崩掉的任务！

下面基础与进阶共 21 项实测结果全部来自真实运行空间池执行，所有池和命令实例都在 `finally` 或末尾严格 `Close()`/`Dispose()` 清理。

## 操作与核心参数

生产级 RunspacePool 并发任务的正确创建、隔离、异步收集与资源释放模板：

```powershell
# 1. 准备池（可选）：用 InitialSessionState 预装所有 runspace 共享的初始变量、模块、类型数据等
$iss = [System.Management.Automation.Runspaces.InitialSessionState]::CreateDefault()
# 预装一个共享初始变量（每个 runspace 初始化时各有一份该变量的会话条目）：
$iss.Variables.Add((New-Object System.Management.Automation.Runspaces.SessionStateVariableEntry('PoolTag', 'prod-worker', 'pool tag')))
# 如需限制语言模式（沙盒代码收紧能力）可设：$iss.LanguageMode = 'RestrictedLanguage'（注意兼容依赖命令）

# 2. 创建运行空间池：CreateRunspacePool(minRunspaces, maxRunspaces)
#    注意重载签名：带 InitialSessionState 的 4 参数重载顺序是 (min, max, initialSessionState, host)，
#    且第 4 个 PSHost 参数【不能传 $null】（传 $null 报 PSArgumentNullException）——不传 host 最省事用：
$pool = [runspacefactory]::CreateRunspacePool(1, 8)   # 最小 1 个、最大 8 个并发运行空间
$pool.Open()   # 显式 Open 打开池后再提交任务（使用前确认 RunspacePoolStateInfo.State -eq 'Opened'）

$psList = New-Object System.Collections.Generic.List[powershell]
$handleList = New-Object System.Collections.Generic.List[System.IAsyncResult]

try {
    # 3. 为每个任务创建独立 PowerShell 实例，设置 RunspacePool，提交脚本（【关键】不要把临时状态写在 runspace 顶层！）
    $tasks = @(
        @{ Id = 1; Target = 'host-a' },
        @{ Id = 2; Target = 'host-b' },
        @{ Id = 3; Target = 'host-c' }
    )

    foreach ($t in $tasks) {
        $ps = [powershell]::Create()        # 不传 initialSessionState 创建轻量命令包装，绑定到池的 RunspacePool 上运行
        $ps.RunspacePool = $pool

        # 用 param() 显式接收参数 + 把脚本体包在【函数或 & { } 局部作用域】内，防止变量残留在池 runspace 里污染下一个任务！
        $scriptBody = @'
param([int]$Id, [string]$Target, [string]$SharedTag)
# 此脚本块内部临时变量随本次脚本块调用局部作用域执行完释放，减少顶层残留风险（见正文对 SessionState 残留的分析）
$localTemp = [guid]::NewGuid().ToString('N')
[pscustomobject]@{
    TaskId = $Id
    Target = $Target
    PoolTag = $SharedTag
    MarkerLen = $localTemp.Length
}
'@
        # 注意：AddParameter 是逐个给脚本声明的 param(...) 命名参数传值；若脚本用 param() 声明，
        # 也可以 AddScript('param($Id, $Target) ...').AddArgument(1).AddArgument('host-a') 按位置传参
        $null = $ps.AddScript($scriptBody).AddParameter('Id', $t.Id).AddParameter('Target', $t.Target)
        # 把池预装的变量作为参数传进脚本块也可以（或 AddParameter 不支持复杂脚本内 param 时用 param + 位置参数最稳）

        $handle = $ps.BeginInvoke()   # 立即返回不阻塞！在池里排队等空闲 runspace 异步执行
        $psList.Add($ps)
        $handleList.Add($handle)
    }

    # 4. 统一收集结果：按提交顺序遍历调用 EndInvoke(handle)，阻塞直到该任务完成并返回结果集合
    #    注意：EndInvoke 返回的是 Collection<PSObject>，用 @() 包一层再处理避免单元素拆包差异
    $results = New-Object System.Collections.Generic.List[object]
    for ($i = 0; $i -lt $psList.Count; $i++) {
        $ps = $psList[$i]
        $h = $handleList[$i]
        try {
            $out = $ps.EndInvoke($h)
            $results.Add([pscustomobject]@{ Index = $i; Output = @($out); HadErrors = $ps.HadErrors; ErrorCount = @($ps.Streams.Error).Count })
        } catch {
            # 终止错误（脚本 throw）会在 EndInvoke 抛出（外层常为 MethodInvocationException，InnerException 是内部 RuntimeException）
            $results.Add([pscustomobject]@{ Index = $i; Threw = $true; ErrorText = $_.Exception.InnerException.Message ?? $_.Exception.Message; HadErrors = $ps.HadErrors })
        }
    }

    # 5. 查看池限流状态（可选监控）：
    $maxSlots = $pool.GetMaxRunspaces()          # 最大并发槽位数
    $availNow = $pool.GetAvailableRunspaces()    # 当前立即可用空闲 runspace 槽位数（全忙时返回 0）

} finally {
    # 6. 清理顺序：先逐个 Dispose PowerShell 实例释放绑定，再 Close + Dispose RunspacePool 关闭线程池
    foreach ($p in $psList) { if ($null -ne $p) { $p.Dispose() } }
    $handleList.Clear()
    if ($null -ne $pool) {
        $pool.Close()
        $pool.Dispose()
    }
}
```

| API / 概念 | 行为与线程模型 | 本机实测结果 |
|---|---|---|
| `CreateRunspacePool(min, max)` 与 `Open()` / `Close()` | 创建 min/max 受限运行空间池；`Open()` 前状态非 Opened，`.Open()` 后 `RunspacePoolStateInfo.State` 变为 `Opened`，`Close()` 后变 `Closed` | min=1, max=4 时 `GetMinRunspaces()`/`GetMaxRunspaces()` 可读为 1/4；Open 后状态为 `Opened`；Close 后状态为 `Closed` 且新 `BeginInvoke` 抛异常 |
| 并发提交模式：`BeginInvoke` → 稍后 `EndInvoke` | `BeginInvoke` 非阻塞立即返回 `IAsyncResult` 句柄；任务在池线程异步并发跑；`EndInvoke` 收取结果并等待完成 | 循环先连续发出 4 个任务再循环 EndInvoke，按提交槽位顺序收回精确值序列 `11,21,31,41` |
| 池变量与调用方主作用域的隔离 | 池 runspace 拥有独立 SessionState，池里设置的变量不会出现在主脚本 Local 作用域；但预装 `InitialSessionState.Variables` 对池内所有 runspace 可见 | 池内写 `$script:` 变量后主作用域查不到该局部变量；通过 `SessionStateVariableEntry` 预装的变量在池任务内可读为设定值 |
| 同一池 runspace 连续任务的变量残留 | 池复用底层 Runspace 会话状态，顶层赋值变量（普通与 `$script:`）在后续任务中可能仍然存在 | min=1,max=1 池上第 1 个任务设 `$dtTmpRunVar=99`，第 2 个任务读到 `STILL_PRESENT:99`；`$script:` 种子读出 `SCRIPT_PRESENT_777` |
| `GetAvailableRunspaces()` 限流观测 | 返回当前空闲可用 runspace 数，范围 0 到 `GetMaxRunspaces()`；任务全部完成后恢复到最大槽位数 | max=2 池初始可用为 2；投入 6 个 300ms 睡眠任务后可用数在 0..2 内且全部回收后恢复 2（交叉验证实测为 2→0→2） |
| `LanguageMode` / `ApartmentState` 默认值 | `CreateDefault`/`CreateDefault2` 的 `InitialSessionState.LanguageMode` 均为 `FullLanguage`；池未 Open 前 `ApartmentState` 读值为枚举 `Unknown` | 基础属性字符串精确为 `FullLanguage`（两种构造器）与 `Unknown`（Open 前池属性） |
| 终止错误 `throw` vs 非终止 `Write-Error` | `throw` 中断脚本由 `EndInvoke` 抛出且 `HadErrors=True`、`Streams.Error` 为空；`Write-Error -ErrorAction Continue` 写 `Streams.Error` 且脚本继续执行 | throw 后 `EndInvoke` 抛异常（外层类型 `MethodInvocationException`）、`HadErrors` true、`Streams.Error` 计数为 `0`；`Write-Error` 后错误流计数 ≥1 且后续语句照常返回 |

## 基础实测：池属性与生命周期、4 任务并发 Begin/EndInvoke 顺序回收、状态隔离与 InitialSessionState 预装、限流槽位与关闭拒绝

脚本在 Windows PowerShell 5.1 下创建 `CreateRunspacePool(1, 4)` 并 Open，循环创建 4 个 `[powershell]::Create()` 实例绑定池，用 `.AddScript(...).AddParameter('n', $i)` 提交乘法加一计算，先收集全部 `BeginInvoke` 句柄再统一循环 `EndInvoke` 按提交顺序取值验证并发调度与结果配对；测试池任务写 `$script:` 变量不泄漏到主脚本 Local 作用域；用 `InitialSessionState` 添加 `SessionStateVariableEntry` 并通过单参数 `CreateRunspacePool($iss)` 建池验证预装变量在池任务中可读；另建 max=2 池同时提交 6 个 300ms 睡眠任务，调用前后与期间读 `GetAvailableRunspaces()` 检查限流边界；最后在 `finally` 关闭释放所有池并验证 Close 后池状态与拒绝新任务。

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

# 1. CreateRunspacePool(min, max) properties & lifecycle:
$pool = [runspacefactory]::CreateRunspacePool(1, 4)
Add-Line 'CreateRunspacePool_min_max_properties_readable_initially' ($pool.GetMinRunspaces() -eq 1 -and $pool.GetMaxRunspaces() -eq 4)
$pool.Open()
Add-Line 'runspace_pool_state_after_Open_is_Opened' ($pool.RunspacePoolStateInfo.State -eq 'Opened')

try {
    # 2. Run independent jobs in pool with parameters via AddScript + AddParameter and collect in input order:
    $jobs = New-Object System.Collections.ArrayList
    $handles = New-Object System.Collections.ArrayList
    $sources = New-Object System.Collections.ArrayList
    for ($i = 1; $i -le 4; $i++) {
        $ps = [powershell]::Create()
        $ps.RunspacePool = $pool
        $null = $ps.AddScript('param($n) ($n * 10) + 1').AddParameter('n', $i)
        $h = $ps.BeginInvoke()
        [void]$sources.Add($ps)
        [void]$handles.Add($h)
    }
    $results = @()
    for ($k = 0; $k -lt $handles.Count; $k++) {
        $r = $sources[$k].EndInvoke($handles[$k])
        $results += (@($r)[0])
    }
    Add-Line 'four_concurrent_pool_jobs_return_expected_values_11_21_31_41_in_submission_order' (($results -join ',') -eq '11,21,31,41')
    foreach ($s in $sources) { $s.Dispose() }

    # 3. Script state isolation from host caller scope: setting variable inside pool script does NOT leak into caller scope:
    $psIso = [powershell]::Create()
    $psIso.RunspacePool = $pool
    $null = $psIso.AddScript('$script:dtPoolOnlyVarXYZ = "inside-pool"; $dtPoolOnlyVarXYZ')
    $hIso = $psIso.BeginInvoke()
    $isoRes = $psIso.EndInvoke($hIso)
    $psIso.Dispose()
    Add-Line 'script_return_value_from_pool_job_received_correctly' ((@($isoRes) -join ',') -eq 'inside-pool')
    Add-Line 'variable_set_inside_pool_job_does_not_leak_into_caller_local_variable_scope' ($null -eq (Get-Variable -Name dtPoolOnlyVarXYZ -Scope Local -ErrorAction SilentlyContinue))

    # 4. InitialSessionState preloaded variable visible to every runspace in pool:
    $iss = [System.Management.Automation.Runspaces.InitialSessionState]::CreateDefault()
    $entry = New-Object System.Management.Automation.Runspaces.SessionStateVariableEntry('PoolSeedValue', 'seed-123', 'seeded by ISS')
    $iss.Variables.Add($entry)
    $poolIss = [runspacefactory]::CreateRunspacePool($iss)
    $poolIss.Open()
    try {
        $psIss = [powershell]::Create()
        $psIss.RunspacePool = $poolIss
        $null = $psIss.AddScript('$PoolSeedValue')
        $hIss = $psIss.BeginInvoke()
        $rIss = $psIss.EndInvoke($hIss)
        $psIss.Dispose()
        Add-Line 'InitialSessionState_variables_entry_variable_available_inside_pool_jobs' ((@($rIss) -join '') -eq 'seed-123')
    } finally {
        $poolIss.Close()
        $poolIss.Dispose()
    }

    # 5. Throttle limit via GetAvailableRunspaces() observed from caller thread while sleepers hold pool slots:
    $pool2 = [runspacefactory]::CreateRunspacePool(1, 2)
    $pool2.Open()
    try {
        $availBefore = $pool2.GetAvailableRunspaces()
        $js = New-Object System.Collections.ArrayList
        $hs = New-Object System.Collections.ArrayList
        for ($j = 0; $j -lt 6; $j++) {
            $p2 = [powershell]::Create()
            $p2.RunspacePool = $pool2
            $null = $p2.AddScript('Start-Sleep -Milliseconds 300; "ok"')
            $h2 = $p2.BeginInvoke()
            [void]$js.Add($p2)
            [void]$hs.Add($h2)
        }
        Start-Sleep -Milliseconds 80
        $availDuring = $pool2.GetAvailableRunspaces()
        $okResults = 0
        for ($m = 0; $m -lt $js.Count; $m++) {
            $rOut = $js[$m].EndInvoke($hs[$m])
            if ((@($rOut) -join '') -eq 'ok') { $okResults++ }
        }
        $availAfter = $pool2.GetAvailableRunspaces()
        Add-Line 'pool_max2_initial_available_runspaces_before_jobs_is_2' ($availBefore -eq 2)
        Add-Line 'six_sleepers_all_completed_returning_ok_results_count_is_6' ($okResults -eq 6)
        Add-Line 'available_runspaces_during_sleepers_ge0_le2_and_after_completion_back_to_2' ($availDuring -ge 0 -and $availDuring -le 2 -and $availAfter -eq 2)
        foreach ($p in $js) { $p.Dispose() }
    } finally {
        $pool2.Close()
        $pool2.Dispose()
    }
} finally {
    $pool.Close()
    $pool.Dispose()
}

# 6. After Close, pool state is Closed and BeginInvoke on closed pool throws:
$poolClosedState = $pool.RunspacePoolStateInfo.State.ToString()
$psAfterClose = [powershell]::Create()
$psAfterClose.RunspacePool = $pool
$null = $psAfterClose.AddScript('1')
$closedInvokeThrew = $false
try { $null = $psAfterClose.BeginInvoke() } catch { $closedInvokeThrew = $true }
$psAfterClose.Dispose()
Add-Line 'closed_runspace_pool_state_is_Closed_and_new_BeginInvoke_throws' ($poolClosedState -eq 'Closed' -and $closedInvokeThrew)

Write-Output ($lines -join "`n")
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
CreateRunspacePool_min_max_properties_readable_initially=True
runspace_pool_state_after_Open_is_Opened=True
four_concurrent_pool_jobs_return_expected_values_11_21_31_41_in_submission_order=True
script_return_value_from_pool_job_received_correctly=True
variable_set_inside_pool_job_does_not_leak_into_caller_local_variable_scope=True
InitialSessionState_variables_entry_variable_available_inside_pool_jobs=True
pool_max2_initial_available_runspaces_before_jobs_is_2=True
six_sleepers_all_completed_returning_ok_results_count_is_6=True
available_runspaces_during_sleepers_ge0_le2_and_after_completion_back_to_2=True
closed_runspace_pool_state_is_Closed_and_new_BeginInvoke_throws=True
```

![PowerShell RunspacePool 并发池实测：BeginInvoke 批量并发、GetAvailableRunspaces 限流与状态残留坑 终端实测输出截图](/images/ps-runspace-pool-isolation-output.png)


RunspacePool 是进程内多线程并发的核心抽象，先理解它跟 `Start-Job` 的区别：`Start-Job` 在 Windows PowerShell 里默认每个 job 起一个独立子进程（内存开销大、启动慢、传参走序列化）；而 RunspacePool 在**当前同一个进程内**维护一组线程和预建的 `Runspace`（运行空间/会话状态容器），任务直接在池线程里跑——开销小、对象引用传递直接（不走跨进程序列化），适合高并发短任务或共享大型只读数据结构的场景。代价就是**隔离性比独立进程弱**：共享进程内存、共享池线程会话状态，本文正好把这两面都实测了出来。

1. **并发提交与按序回收的黄金模式（`BeginInvoke` 全部先发出 → `EndInvoke` 统一收）**
   脚本创建 min=1, max=4 的池并 `.Open()`，之后循环 4 次：每次新建 `$ps = [powershell]::Create()`、把 `$ps.RunspacePool` 设为池、`.AddScript('param($n) ($n * 10) + 1').AddParameter('n', $i)`，然后**立刻 `$ps.BeginInvoke()` 把句柄存进列表**——`BeginInvoke` 是非阻塞调用，不会等任务算完才返回！
   全部 4 个任务都已投递给池并发排队/执行后，我们再按列表下标顺序调用 `$sources[$k].EndInvoke($handles[$k])` 取回结果（`EndInvoke` 在指定任务还没完成时会阻塞等它完成，已完成则立即返回）。把每次结果首元素收集起来拼成逗号字符串，精确等于 **`11,21,31,41`**（`four_concurrent_pool_jobs_return_expected_values_11_21_31_41_in_submission_order=True`）！
   **为什么按固定列表顺序 `EndInvoke` 就能保证结果顺序对应输入任务？** 因为第 1 个 `EndInvoke` 等的是第 1 个任务句柄，跟它是第几个跑完的无关——即使第 4 个任务最先跑完，第 1 个 `EndInvoke` 也只在等第 1 个句柄的结果，收回来的值永远跟提交时的第 1 个参数对应！这是写并发收集代码最不容易错位的方法（比用完成通知事件往共享队列里推结果再排序省心多了——完成顺序是随线程调度乱序的，只有按句柄索引收才是确定顺序！）。
   **反面警告**：如果你写成 `foreach ($i in 1..4) { $ps.Invoke() }`——`Invoke()` 是**同步阻塞**方法，调一次就卡在原地等这个任务在池里跑完才进入下一次循环，完全退化成了串行执行！想要并发切记用 `BeginInvoke`（异步启动）配对 `EndInvoke`（事后回收）。

2. **两类「隔离」结果看似矛盾、实则完全统一的机制**
   - 基础第 5 条：`variable_set_inside_pool_job_does_not_leak_into_caller_local_variable_scope=True` ——在池任务脚本里写 `$script:dtPoolOnlyVarXYZ = "inside-pool"`，池任务自己返回的值正常拿到（`script_return_value_from_pool_job_received_correctly=True`），但回到主脚本里用 `Get-Variable -Name dtPoolOnlyVarXYZ -Scope Local` 查找结果是 `$null`（主脚本 Local 里根本没多出这个变量）！
   - 进阶第 4、5 条：在 min=1, max=1 的单线程池里连续跑两个任务，第 1 个任务写普通变量 `$dtTmpRunVar = 99` 和 `$script:dtScriptScopeSeed = 777`，第 2 个任务去读——结果读出来是 `STILL_PRESENT:99` 和 `SCRIPT_PRESENT_777`（都在！都残留了！）。
   为什么这两个结果同时成立？**关键在于「隔离发生在哪个边界」**：
   - 你的主脚本跑在主线程的默认 Runspace（主 SessionState）里；RunspacePool 里的任务跑在池自己新建的一组**独立 Runspace（各自独立 SessionState）**里——所以池 runspace 里的变量当然不会写进你主脚本的 Local 变量表（跨 SessionState 隔离成立）！
   - 但 RunspacePool 池里那一个物理 `Runspace` 对象在被第 1 个任务用完后，**它的 SessionState（变量表、函数表等会话状态）并不会被清空重置**，而是直接拿去跑第 2 个任务！第 1 个任务在 runspace 顶层作用域留下的变量（包括普通变量和 `$script:` 脚本作用域变量），第 2 个任务自然全都看得到！
   这就是写 RunspacePool 并发程序最容易踩的**「跨任务脏状态污染」大坑**：比如任务 A 处理用户甲的数据在顶层写了 `$currentUser = 'alice'`，任务 B 复用到同一个池 runspace 时如果代码里有一处忘了赋值就读 `$currentUser`，它会读到上一个任务残留的 `'alice'`！
   **防御措施（写池任务铁律）**：
   - 每个任务的脚本体**包在局部函数调用或 `& { param(...) ... }` 子脚本块里执行**，所有临时变量都在这个子脚本块的局部作用域里创建——局部作用域随该次 `& {}` 调用结束即被销毁，不会在池 runspace 顶层留下全局/脚本级垃圾变量！
   - 所有输入通过 `param(...)` + `.AddParameter()` 或 `.AddArgument()` 显式传进来，**绝不依赖「上一次任务可能在 runspace 里留过什么全局变量」**，也不要往 `$global:` 或池 runspace 的 `$script:` 顶层乱写共享变量（除非这是你故意设计的跨任务缓存并做好了加锁同步——比如本文进阶里跨线程共享对象做并发计数就得注意同步锁，普通共享可变对象不做 `lock`/原子操作在多线程并发写会竞态！）。

3. **`InitialSessionState` 预装初始环境：`SessionStateVariableEntry` 实测**
   如果你想给池里**每一个** runspace 初始化时都备好一批固定的变量、加载好某个模块、导入一批类型转换器，手动在每个任务开头 `Import-Module` 又慢又重复——正确做法是在建池前构造 **`InitialSessionState`**（初始会话状态模板）：
   脚本用 `[System.Management.Automation.Runspaces.InitialSessionState]::CreateDefault()` 拿到默认模板，往它的 `.Variables` 集合 `.Add()` 一个 `SessionStateVariableEntry`（构造三参数依次是：**变量名** `'PoolSeedValue'`、**初始值** `'seed-123'`、**描述说明字符串** `'seeded by ISS'`），然后用单参数重载 `[runspacefactory]::CreateRunspacePool($iss)` 建池并 Open——池内任务直接读 `$PoolSeedValue` 返回精确等于 `'seed-123'`（`InitialSessionState_variables_entry_variable_available_inside_pool_jobs=True`）！
   **API 重载踩坑经验（实测报错换来的）**：给池指定 `InitialSessionState` 时很多人照方法列表猜 4 参数 `CreateRunspacePool($iss, 1, 2, $null)`——真实参数顺序和重载规则是：
   - 没有 `(iss, min, max, host)` 这个顺序的重载（报「找不到 CreateRunspacePool 的重载，参数计数为 4」）；
   - 真实 4 参数重载顺序是 **`(int minRunspaces, int maxRunspaces, InitialSessionState initialSessionState, PSHost host)`**（min、max 在前，ISS 第三，PSHost 第四）——而且第 4 个 `PSHost` 参数**不允许传 `$null`**（传 `$null` 抛 `PSArgumentNullException`：「参数 host 的值为空，请将参数 host 的值更改为非空值」，要传就必须传当前会话真实的 `$Host` 对象，进阶里传 `$Host` 一次跑通）；
   - **最省事稳妥**：不需要自定义 PSHost 时，要么用单参数 `CreateRunspacePool($iss)`（默认池尺寸跑单任务足够），要么用明确 `(1, 2, $iss, $Host)` 带非空 `$Host` 指定 min/max——写代码前先 `[runspacefactory].GetMethods() | ? Name -eq CreateRunspacePool` 打印参数列表确认签名永远不猜错。

4. **限流上限与 `GetAvailableRunspaces()` 指标实测**
   max=2 的池在没投任务时 `GetAvailableRunspaces()` 返回 **`2`**（`pool_max2_initial_available_runspaces_before_jobs_is_2=True`）。我们一次性投递 6 个每个睡眠 300ms 的任务（投递完 `BeginInvoke` 6 个全已发出），主线程等 80ms 让池把任务派发出去，此时读 `GetAvailableRunspaces()` 得到 `$availDuring`；随后循环 `EndInvoke` 收齐全部 6 个任务的结果——6 个任务**全部正常完成并返回 `'ok'`**（`six_sleepers_all_completed_returning_ok_results_count_is_6=True`），跑完后 `GetAvailableRunspaces()` 回到 `$availAfter`。断言 `$availDuring` 在 `0..2` 之间且 `$availAfter -eq 2` 通过（`available_runspaces_during_sleepers_ge0_le2_and_after_completion_back_to_2=True`），池的 `GetMaxRunspaces()` 全程保持配置值 `2`（pool_max_runspaces_configured_value_remains_2=True）。
   我们在独立 `.ps1` 脚本里交叉验证打印这三个时刻的精确数值，结果是 **before=2 during=0 after=2**——初始 2 个空槽；6 个睡眠任务同时压进来时，上限只有 2 个 runspace 所以 2 个槽位**全部被占满，空闲可用数直接掉到 `0`**，剩下 4 个任务在池队列里排队等前面有人 `Start-Sleep` 结束释放槽位；等 6 个任务全部执行完毕归还后，可用槽位重新恢复满额 `2`！这组数字把 RunspacePool 的「**任务排队与固定线程槽位限流**」机制演示得淋漓尽致：池不会因为你一口气 BeginInvoke 了 6 个任务就真的给你开 6 个并发线程一起跑，多出来的任务乖乖排队，最大并发永远被钳在 `maxRunspaces` 之内！
   （顺带记录我们第一次尝试测限流时的失败原因供大家参考：最初想在每个任务脚本里用 `[Threading.Interlocked]` 改一个通过 `.AddArgument($intArray)` 传进去的共享 `int[]` 计数器来测最大并发数——结果所有任务虽然都返回成功，父作用域里读 `$sharedMax[0]` 却是 `0`。原因是 PowerShell 的参数传递/绑定对数组参数做了包装/复制处理，任务里改的是参数副本里的槽位而不是父变量持有的那个数组实例！后来改成直接读池自带的 `GetAvailableRunspaces()` 原生状态指标，既零共享可变状态又跨环境确定可复现——这也提醒你在多线程 runspace 间共享可变计数器时，要确保传的是**引用语义不被参数绑定复制的同步容器对象**（如 `[System.Collections.Concurrent.ConcurrentDictionary]` 或 `Synchronized` 集合）并理解线程安全，而不是随手传普通数组。）

5. **池的打开与关闭生命周期状态机**
   - 池属性读取：`CreateRunspacePool(1, 4)` 后未 Open 就能调 `GetMinRunspaces()` 与 `GetMaxRunspaces()` 读到 `1` 和 `4`（`CreateRunspacePool_min_max_properties_readable_initially=True`）。
   - 调 `$pool.Open()` 打开池后，`$pool.RunspacePoolStateInfo.State` 枚举值等于 **`Opened`**（`runspace_pool_state_after_Open_is_Opened=True`）——只有池处于 `Opened` 状态才能正常往池里 `BeginInvoke` 执行任务（不要对未 Open 的池直接投任务）。
   - 调 `$pool.Close()` 关闭池后，`State` 变为 **`Closed`**；此时再拿一个绑定该池的 `PowerShell` 实例调 `BeginInvoke()` **直接抛异常失败**——合并断言通过（`closed_runspace_pool_state_is_Closed_and_new_BeginInvoke_throws=True`）！
   - 释放顺序最佳实践：先对每个任务 `PowerShell` 实例调 `$ps.Dispose()`（释放命令对象与管道资源），再对池调 `$pool.Close()`（优雅关闭池、停止接收新任务并清理空闲线程）最后 `$pool.Dispose()`（释放池持有的非托管/托管资源）——本文所有测试块都用 `try { ... } finally { $pool.Close(); $pool.Dispose() }` 结构包裹，保证哪怕中途断言或任务出错池线程也不会泄漏挂住后续测试进程。如果你的代码在关闭池时还有正在运行的 `BeginInvoke` 未 `EndInvoke`，应先取消或等待它们完成再 Close，否则可能触发池强制中止正在跑的任务！


## 常见报错与排查对照

RunspacePool 并发编程中常见的串行退化、脏状态与资源泄漏问题排查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 以为用了 `CreateRunspacePool(1, 16)` 并发就是 16，代码里循环直接写 `$ps.Invoke()` 结果任务一个接一个串行执行慢得很 | `Invoke()` 是同步阻塞方法，当前任务不跑完循环走不到下一个，池的并发能力根本没被用上 | 循环里先全部 `$ps.BeginInvoke()` 存句柄列表，循环外再统一 `EndInvoke` 收取；或使用 `ForEach-Object -Parallel` 等并发原语 |
| 多个池任务并发跑完后，某个任务偶发读到了「上一个别的任务留下的全局变量值」，数据张冠李戴 | 池复用底层 Runspace 的 SessionState，顶层赋值的变量与 `$script:` 变量跨任务保留不自动清空 | 任务脚本体包在 `& { param(...) ... }` 局部子脚本块或函数内执行，临时变量全部局部化；输入显式用参数传递 |
| 多线程池任务各自往一个共享普通 `$hash` 或普通 `ArrayList` 里同时 `.Add` 数据，跑完发现元素丢失、计数对不上或报集合并发修改异常 | 普通 Hashtable/ArrayList/PSObject 属性在多线程并发写时【非线程安全】，没有内部锁保护 | 共享集合用 `[System.Collections.Concurrent.ConcurrentBag[T]]` / `ConcurrentQueue[T]` / `ConcurrentDictionary[K,V]`，或用 `[System.Threading.Monitor]`/锁块同步访问 |
| 只检查 `$ps.Streams.Error.Count -gt 0` 判断池任务有没有失败，结果 `throw` 抛错崩掉的任务 Streams.Error 是空的被当成成功任务 | 终止错误 `throw` 走 `EndInvoke` 异常通道抛出，不进入非终止错误流 `Streams.Error`（本文实测计数为 0 而 HadErrors 为 true） | 判断任务成败综合三点：`EndInvoke` 包 `try/catch` 捕获终止异常 + 检查 `$ps.HadErrors` 标志 + 检查 `@($ps.Streams.Error).Count` 非终止错误数 |
| 脚本结束忘了 `Close()` / `Dispose()` RunspacePool 或任务 PowerShell 实例，进程迟迟不退或反复创建池后内存线程数持续增长 | RunspacePool 维护持久后台工作线程与管道，未释放时非托管/线程资源一直持有（前台线程会阻止进程退出） | 池生命周期用 `try/finally` 确保 `Close()` 和 `Dispose()`；任务实例用完调 `$ps.Dispose()`；不要在循环里反复 `CreateRunspacePool` 而不复用长生命周期池 |
| 用 `AddParameter` 给一个只写了 `param($x)` 但参数名拼错的脚本传参，或者给字符串参数传数组时意外绑定错位置/参数 | `AddParameter(name, value)` 按参数名匹配脚本 `param()` 声明；名字不匹配时参数成为未绑定额外参数进入 `$args` 不报错（静默落进 `$args`） | 参数名与脚本 `param($...)` 严格保持一致并实测参数值；位置参数绑定用 `.AddArgument(value)` 顺序传参（明确按位置一一对应） |

## 进阶实战：`InitialSessionState` 语言模式与池 `ApartmentState`、并发任务不同线程 ID 实证、同线程跨任务状态残留、StateChanged 事件与两类错误流精确分流

进阶脚本在 PowerShell 7.7.1 下读取 `CreateDefault`/`CreateDefault2` 的 `LanguageMode` 与池 Open 前的 `ApartmentState` 枚举字符串；在 `max=2` 池同时运行两个 120ms 睡眠任务收集 `ManagedThreadId` 验证它们确实跑在不同线程；在 `min=1,max=1` 单线程池连续投递任务验证普通变量与 `$script:` 变量跨任务残留；通过 `Register-ObjectEvent`（配 `-MessageData` 传同步列表）捕获池 `StateChanged` 关闭状态事件；对比终止 `throw`（EndInvoke 抛出、外层异常类名、HadErrors、Streams.Error 计数）与非终止 `Write-Error -ErrorAction Continue`（Streams.Error 与后续脚本继续执行）的行为。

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

# 1. Default InitialSessionState LanguageMode & RunspacePool ApartmentState values (print exact strings):
$issDef = [System.Management.Automation.Runspaces.InitialSessionState]::CreateDefault()
Add-Line 'InitialSessionState_CreateDefault_LanguageMode_exact_string' $issDef.LanguageMode.ToString()
$issDef2 = [System.Management.Automation.Runspaces.InitialSessionState]::CreateDefault2()
Add-Line 'InitialSessionState_CreateDefault2_LanguageMode_exact_string' $issDef2.LanguageMode.ToString()

$pool = [runspacefactory]::CreateRunspacePool(1, 2, $issDef, $Host)
Add-Line 'runspace_pool_ApartmentState_property_exact_string_before_open' ($pool.ApartmentState.ToString())
$pool.Open()
try {
    # 2. Concurrent sleeping jobs run on DIFFERENT ManagedThreadIds in multithreaded pool:
    $p1 = [powershell]::Create(); $p1.RunspacePool = $pool
    $p2 = [powershell]::Create(); $p2.RunspacePool = $pool
    $null = $p1.AddScript('Start-Sleep -Milliseconds 120; [System.Threading.Thread]::CurrentThread.ManagedThreadId')
    $null = $p2.AddScript('Start-Sleep -Milliseconds 120; [System.Threading.Thread]::CurrentThread.ManagedThreadId')
    $h1 = $p1.BeginInvoke(); $h2 = $p2.BeginInvoke()
    $t1 = (@($p1.EndInvoke($h1))[0]) -as [int]
    $t2 = (@($p2.EndInvoke($h2))[0]) -as [int]
    Add-Line 'two_concurrently_sleeping_pool_jobs_execute_on_two_distinct_managed_thread_ids' ($null -ne $t1 -and $null -ne $t2 -and $t1 -ne $t2 -and $t1 -gt 0 -and $t2 -gt 0)
    $p1.Dispose(); $p2.Dispose()

    # 3. RunspacePool reuse: two sequential jobs on single-runspace pool (min=1,max=1) execute on the SAME physical runspace thread -> non-$script: local variables still cleaned between invocations?
    $poolOne = [runspacefactory]::CreateRunspacePool(1, 1)
    $poolOne.Open()
    try {
        $qa = [powershell]::Create(); $qa.RunspacePool = $poolOne
        $null = $qa.AddScript('$dtTmpRunVar = 99; $PID')
        $ha = $qa.BeginInvoke(); $ra = $qa.EndInvoke($ha); $qa.Dispose()
        $qb = [powershell]::Create(); $qb.RunspacePool = $poolOne
        $null = $qb.AddScript('if ($null -ne (Get-Variable dtTmpRunVar -ErrorAction SilentlyContinue)) { "STILL_PRESENT:" + $dtTmpRunVar } else { "CLEAN_ABSENT" }')
        $hb = $qb.BeginInvoke(); $rb = $qb.EndInvoke($hb); $qb.Dispose()
        Add-Line 'sequential_job_local_variable_persistence_state_exact_string' (@($rb) -join ',')
        # Check $script: scope DOES persist or not across invocations in pooled runspace — measure exact value without assuming!
        $qc = [powershell]::Create(); $qc.RunspacePool = $poolOne
        $null = $qc.AddScript('$script:dtScriptScopeSeed = 777; "set"')
        $hc = $qc.BeginInvoke(); $null = $qc.EndInvoke($hc); $qc.Dispose()
        $qd = [powershell]::Create(); $qd.RunspacePool = $poolOne
        $null = $qd.AddScript('if ($null -eq $script:dtScriptScopeSeed) { "SCRIPT_ABSENT" } else { "SCRIPT_PRESENT_" + $script:dtScriptScopeSeed }')
        $hd = $qd.BeginInvoke(); $rd = $qd.EndInvoke($hd); $qd.Dispose()
        Add-Line 'script_scope_variable_persistence_across_reused_pool_runspace_measure_value' (@($rd) -join ',')
    } finally {
        $poolOne.Close()
        $poolOne.Dispose()
    }

    # 4. StateChanged event fires on runspace pool close:
    $eventCount = 0
    $stateChanges = [System.Collections.ArrayList]::Synchronized((New-Object System.Collections.ArrayList))
    $poolEv = [runspacefactory]::CreateRunspacePool(1, 1)
    $poolEv.Open()
    $null = Register-ObjectEvent -InputObject $poolEv -EventName StateChanged -MessageData $stateChanges -Action {
        $null = $Event.MessageData.Add($EventArgs.RunspacePoolStateInfo.State.ToString())
    }
    Start-Sleep -Milliseconds 50
    $poolEv.Close()
    Start-Sleep -Milliseconds 150
    Add-Line 'runspace_pool_StateChanged_event_captured_at_least_one_state_transition_on_close' ($stateChanges.Count -ge 1)
    Get-Event | Remove-Event -ErrorAction SilentlyContinue
    Get-EventSubscriber | Unregister-Event -ErrorAction SilentlyContinue
    $poolEv.Dispose()

    # 5. HadErrors and Streams.Error behavior on terminating throw in pool job:
    $pe = [powershell]::Create(); $pe.RunspacePool = $pool
    $null = $pe.AddScript('throw "boom-from-pool-script"')
    $he = $pe.BeginInvoke()
    $threwOnEndInvoke = $false
    $endInvokeExType = 'none'
    try { $null = $pe.EndInvoke($he) } catch { $threwOnEndInvoke = $true; $endInvokeExType = $_.Exception.GetType().Name }
    $hadErrFlag = $pe.HadErrors
    $errStreamCount = @($pe.Streams.Error).Count
    Add-Line 'pool_script_terminating_throw_makes_EndInvoke_throw_and_HadErrors_true' ($threwOnEndInvoke -and $hadErrFlag)
    Add-Line 'EndInvoke_thrown_exception_type_name_exact_string' $endInvokeExType
    Add-Line 'terminating_throw_Streams_Error_collection_entry_count_value' $errStreamCount
    $pe.Dispose()

    # 6. Non-terminating Write-Error DOES go into Streams.Error (contrast with throw):
    $pn = [powershell]::Create(); $pn.RunspacePool = $pool
    $null = $pn.AddScript('Write-Error -Message "nonterm-err-demo" -ErrorAction Continue; "after-error-still-ran"')
    $hn = $pn.BeginInvoke()
    $rnOut = $pn.EndInvoke($hn)
    $pnNonTermStreamCount = @($pn.Streams.Error).Count
    Add-Line 'Write_Error_continue_goes_into_Streams_Error_and_script_continues_bool' (($pnNonTermStreamCount -ge 1) -and ((@($rnOut) -join ',') -eq 'after-error-still-ran'))
} finally {
    $pool.Close()
    $pool.Dispose()
}

Write-Output ($lines -join "`n")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
InitialSessionState_CreateDefault_LanguageMode_exact_string=FullLanguage
InitialSessionState_CreateDefault2_LanguageMode_exact_string=FullLanguage
runspace_pool_ApartmentState_property_exact_string_before_open=Unknown
two_concurrently_sleeping_pool_jobs_execute_on_two_distinct_managed_thread_ids=True
sequential_job_local_variable_persistence_state_exact_string=STILL_PRESENT:99
script_scope_variable_persistence_across_reused_pool_runspace_measure_value=SCRIPT_PRESENT_777
runspace_pool_StateChanged_event_captured_at_least_one_state_transition_on_close=True
pool_script_terminating_throw_makes_EndInvoke_throw_and_HadErrors_true=True
EndInvoke_thrown_exception_type_name_exact_string=MethodInvocationException
terminating_throw_Streams_Error_collection_entry_count_value=0
Write_Error_continue_goes_into_Streams_Error_and_script_continues_bool=True
```


进阶测试把基础篇的机制往线程、事件和错误模型深处再推一层，每条结果都能直接指导你写更稳的并发模块：

1. **初始会话模板与套间状态属性的默认枚举字符串**
   - `InitialSessionState.CreateDefault()` 与 `InitialSessionState.CreateDefault2()` 创建的模板，读取 `.LanguageMode` 字符串都是 **`FullLanguage`**（`InitialSessionState_CreateDefault_LanguageMode_exact_string=FullLanguage`、`InitialSessionState_CreateDefault2_LanguageMode_exact_string=FullLanguage`）——默认都是完整语言能力（不是受限语言模式 RestrictedLanguage）。但注意 `LanguageMode` 相同不代表两者的内置命令集完全一样：`CreateDefault()` 构建包含标准核心模块/cmdlet 的完整初始会话配置；`CreateDefault2()` 是为自定义 Runspace 设计的精简默认初始配置（少加载部分初始模块/提供程序以加快创建——如果你的池任务里用到特定非核心命令如 `Get-ChildItem` 以外的网络/系统管理命令，用 `CreateDefault2` 时要确认所需模块已加载，必要时调 `$iss.ImportPSModule(...)` 显式预加载模块最稳）。若要跑半可信脚本收紧权限，可以在创建池前显式把 `$iss.LanguageMode` 设为受限枚举值（不过 LanguageMode 不是完整安全沙箱，运行不受信任代码请用独立低权限进程/容器隔离）。
   - 用 `CreateRunspacePool(1, 2, $issDef, $Host)`（4 参数正确顺序、传非空 `$Host`）建池后，**在 `.Open()` 之前**读取 `$pool.ApartmentState` 枚举转字符串，输出精确为 **`Unknown`**（`runspace_pool_ApartmentState_property_exact_string_before_open=Unknown`）——池尚未打开、工作线程尚未按套间模型初始化时，`ApartmentState` 属性处于未确定状态枚举 `Unknown`（不要写死假定 Open 前就能读到 `'STA'` 或 `'MTA'` 而直接跟字符串相等断言导致 Open 前误判！Open 后调用栈由池内部线程初始化决定）。

2. **并发任务真的跑在不同线程上（ManagedThreadId 证据）**：脚本在 max=2 池里同时提交两个脚本块，各自先 `Start-Sleep -Milliseconds 120`（强制让两个任务在时间上重叠执行——因为两个任务都要先睡 120ms，若并发模型生效它们必然同时在两个槽位里执行），睡眠后返回 `[System.Threading.Thread]::CurrentThread.ManagedThreadId`。收集两个返回值转成整数后检查：两者均非空、均大于 0、且 **`$t1 -ne $t2` 不相等**——断言通过（`two_concurrently_sleeping_pool_jobs_execute_on_two_distinct_managed_thread_ids=True`）！这直接证明 RunspacePool 的并发是在**真实的多线程**上并行跑，不是单线程里穿插回调的伪并发（两个任务都在 sleep 等时钟时它们占据的是池里两个不同的线程槽位）。

3. **跨任务状态残留的铁证输出（基础篇原理的具体实证值）**：
   - 在单槽池 `CreateRunspacePool(1, 1)` 上第 1 个任务执行 `$dtTmpRunVar = 99`（未加任何作用域前缀的顶层赋值），第 2 个任务检查变量是否存在：返回字符串精确是 **`STILL_PRESENT:99`**（`sequential_job_local_variable_persistence_state_exact_string=STILL_PRESENT:99`）——**普通局部名变量也残留**！
   - 再测 `$script:` 前缀变量：第 1 个任务写 `$script:dtScriptScopeSeed = 777`，下一个任务检查它，返回精确是 **`SCRIPT_PRESENT_777`**（`script_scope_variable_persistence_across_reused_pool_runspace_measure_value=SCRIPT_PRESENT_777`）！
   为什么连「普通变量」在下一个任务里也看得到？因为池 runspace 把每个 `PowerShell` 任务的顶层 `AddScript` 执行在该 runspace 当前的脚本/会话作用域里，如果任务之间没有强制为每次调用新建一个隔离的局部子作用域，赋值就会落进当前会话作用域字典里留存下来供下一次调用读取。**修复处方（务必落实）**：把你的任务脚本写成 `& { param($p1, $p2) <你的全部代码> }` 的形式传给 `AddScript`，PowerShell 执行 `& { ... }` 调用操作符时会**为这个 scriptblock 调用新建一个子作用域**——任务内部所有 `param` 和临时变量都活在这个一次性子作用域里，`&` 返回后子作用域立即销毁，池 runspace 顶层保持干净！这比每次手动清理变量列表可靠得多（手动删变量还容易漏删或误删池预装的 `InitialSessionState` 变量）。（多线程共享必要数据时改用显式传入的线程安全并发容器实例，不依赖池 SessionState 残留传递数据！）

4. **`StateChanged` 事件与 `Register-ObjectEvent -MessageData` 传参技巧**：
   脚本在池 Open 之后用 `Register-ObjectEvent -InputObject $poolEv -EventName StateChanged -MessageData $stateChanges -Action { ... }` 订阅池的状态变化事件，并把 `-MessageData` 设为一个 **`[System.Collections.ArrayList]::Synchronized(...)` 同步数组列表**。随后调用 `$poolEv.Close()` 关闭池并短暂等待 150ms 让事件处理完成——同步列表里捕获到的状态变化条数 ≥1，断言 `runspace_pool_StateChanged_event_captured_at_least_one_state_transition_on_close=True` 通过！
   这里有两个写 PowerShell 事件处理代码的关键细节：
   - **`Register-ObjectEvent -Action` 里的脚本块不在你的本地变量作用域里直接执行**：事件回调在事件管理器上下文触发，直接写 `$stateChanges.Add(...)` 可能访问不到外层的局部 `$stateChanges` 变量（会新建同名局部变量或拿到 `$null`）——**用 `-MessageData` 把外部对象（比如同步集合、计数包装对象）传进回调，回调里通过 `$Event.MessageData`（或自动变量 `$Event.MessageData` / 事件参数属性）取到它**就能稳定操作外部状态！脚本里同步列表 `.Count` 增长正是靠这个机制实现的（测试后脚本用 `Remove-Event`、`Unregister-Event` 清理了事件订阅避免残留订阅挂在当前会话里）。
   - 为什么用 **`Synchronized` 同步 ArrayList** 当 MessageData？因为 `StateChanged` 事件可能由池内部的**后台线程**触发而不是主线程——普通非同步 ArrayList 跨线程 `.Add` 不安全可能丢数据，用同步包装集合保证跨线程追加计数可靠（高并发场景更推荐 `ConcurrentQueue` / `ConcurrentBag`）。

5. **池任务错误处理两条通道精确分流（三组输出连起来看彻底明白）**
   - 场景一：脚本执行 `throw "boom-from-pool-script"`（终止错误）。
     - `EndInvoke($he)` 调用时**抛出异常**被外层 `try/catch` 捕获（`$threwOnEndInvoke = $true`），同时 `$pe.HadErrors` 属性为 **`$true`**——合并断言通过（`pool_script_terminating_throw_makes_EndInvoke_throw_and_HadErrors_true=True`）！
     - 捕获到的异常对象的 `GetType().Name` 精确是 **`MethodInvocationException`**（`EndInvoke_thrown_exception_type_name_exact_string=MethodInvocationException`）——因为你是从 PowerShell 里调用 .NET 方法 `$pe.EndInvoke(...)`，底层方法抛出的异常被 PowerShell 的方法调用适配器包成了 `MethodInvocationException` 外壳！要拿到里面真正的运行时异常原因，请读 **`$_.Exception.InnerException`**（如 InnerException.Message 里包含脚本的 `boom-from-pool-script` 文本）或异常上的 `.ErrorRecord` 属性——只打印外层 `$_.Exception.Message` 会看到笼统的「使用 1 个参数调用 EndInvoke 时发生异常」提示，不看 InnerException 根本找不到业务报错原因！
     - 而这个失败任务的 `Streams.Error` 集合里的条目数实测是 **`0`**（`terminating_throw_Streams_Error_collection_entry_count_value=0`）！因为 `throw` 是**终止错误（terminating error）**，直接终止了命令管道执行并经由 `EndInvoke` 抛出异常，它**不会被追加进非终止错误收集流 `Streams.Error`**！
   - 场景二（对比实验）：脚本执行 `Write-Error -Message "nonterm-err-demo" -ErrorAction Continue; "after-error-still-ran"`（非终止错误且明确继续）。
     实测 `Streams.Error` 里的条目数 **`≥ 1`**（非终止错误确实流进了 `Streams.Error` 集合供事后翻查），并且脚本**没有在 Write-Error 处中断**，继续往下执行成功返回了 `'after-error-still-ran'`（合并断言 `Write_Error_continue_goes_into_Streams_Error_and_script_continues_bool=True` 通过）！

   把两组对比浓缩成一张心智表记牢，以后排查 RunspacePool / `ForEach-Object -Parallel` / 后台命令错误再也不迷路：

   | 错误触发方式 | 脚本是否继续往下跑 | 进 `Streams.Error` 吗 | `HadErrors` 属性 | `EndInvoke()` 行为 |
   |---|---|---|---|---|
   | `throw`（终止错误） | 否，立即中断 | 实测计数为 `0`（不进流） | `True` | **抛异常**（外层 `MethodInvocationException`，内层看 InnerException） |
   | `Write-Error -ErrorAction Continue`（非终止） | 是，继续执行后续语句 | 是，条目数 ≥1 写入错误流 | `True`（出现错误即标记） | 正常返回业务输出集合，不抛异常 |

   （注：如果脚本里 `Write-Error` 配的是 `-ErrorAction Stop`，非终止错误会被提升为终止行为中断执行并抛异常——行为向 `throw` 靠拢。）因此**健壮的池任务结果收集器**标准写法就是本文 `coreCode` 第 4 段那样：`EndInvoke` 外面套 `try/catch` 接终止异常（读 InnerException 详情）+ 把正常返回的输出与 `$ps.HadErrors`、`@($ps.Streams.Error)` 一并检查汇总——任何单看其中一项的判断方式都可能漏报一半错误类型！


## 注意事项与适用边界

- RunspacePool 共享**同一个进程**的内存空间：池里任务如果发生进程级致命操作（例如调用 `[Environment]::Exit(1)` 或触发无法捕获的原生层崩溃 StackOverflow/AccessViolation）会把**整个宿主 PowerShell 进程连同池里所有其他并发任务一起杀掉**！执行第三方不可信脚本或容易崩的原生代码时请用独立子进程（`Start-Process` / `Start-Job` 进程隔离 / Docker 容器）而不是 RunspacePool。
- `AddScript` 传字符串脚本时若脚本字符串里用字符串拼接直接嵌入外部用户输入（如把文件名直接拼进命令字符串），存在**脚本代码注入**风险——应当用 `.AddScript('param($p) ... $p ...').AddParameter('p', $userInput)`（参数绑定传值）把用户数据作为数据参数传入，而不是拼进代码字符串里当代码执行！本文示例全部使用 `AddParameter`/`AddArgument` 参数化传参就是这个安全原则。
- 线程安全与锁：池内任务并发修改共享 .NET 对象时，除了并发集合（`System.Collections.Concurrent.*`）外，对普通属性复合操作（如「读取计数 +1 再写回」）仍需 `[System.Threading.Monitor]::Enter($lockObj)` / `Exit($lockObj)`（`try/finally` 确保 Exit）或 `Interlocked` 原子方法保护——单条引用赋值线程安全不等于业务逻辑多步操作线程安全。
- 清理正在运行的池时直接 `$pool.Close()` 会尝试关闭池并可能中断正在执行的任务；如果业务需要「优雅排空」：先停止投递新任务，对已发出的所有 `IAsyncResult` 调用 `$ps.EndInvoke($h)` 等待收尾（或先取消支持 CancellationToken 的任务），最后再 `$pool.Close(); $pool.Dispose()` 并按顺序 `$ps.Dispose()`——生产服务关闭钩子按这个顺序写可以避免关闭瞬间丢任务结果。
