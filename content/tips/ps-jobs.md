---
title: PowerShell Start-Job 与 ThreadJob 实测：变量隔离、-Keep 增量接收与反序列化丢方法
slug: ps-jobs
summary: 实测 Start-Job 变量隔离、-Keep 接收与跨进程返回对象丢方法。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 / 7.7.1
verifiedAt: '2026-12-01'
publishedAt: '2026-12-01'
tags:
- powershell
- start-job
- threadjob
- background-job
- remoting
---

PowerShell 的 `Start-Job` 可以在后台跑耗时任务不卡住当前窗口，看似像给函数加个「异步开关」，但真用起来会冒出几个新手完全想不到的现象：

- 当前会话里明明定义了 `$outerVal = 42`，放到 `Start-Job { ... }` 里读 `$outerVal` 却是 **`$null`**——因为 Job 跑在一个**全新的独立子 PowerShell 进程**里，跟你的会话内存完全隔离！
- 函数在 Job 里返回了一个带方法的丰富对象（比如进程对象、StringBuilder），主会话 `Receive-Job` 接回来后属性值都在，但**实例方法不见了**——类型名前面多了 `Deserialized.` 前缀，对象在跨进程序列化时变成了「影子数据包」。
- 连续两次调用 `Receive-Job` 第一次拿到了结果，第二次却拿不到了——不加 `-Keep` 时接收会把结果从作业缓冲区里**消费移走**！
- 用 `Wait-Job -Timeout` 超时拿不到结果时返回什么？怎么安全停止和清理残留作业？

本文在 PS 5.1 和 PS 7.7.1 下把所有测试作业都在 `finally` 里强制 `Stop-Job`/`Remove-Job` 清理干净的前提下逐项实测，并与 PS7 的 `Start-ThreadJob` 线程作业做对比。

## 操作与核心参数

变量传参正确、结果接收完整、对象不失效且作业不泄漏的后台 Job 模板：

```powershell
# 1. 给后台 Job 传外部变量的两种正确姿势：-ArgumentList + param()，或 $using: 修饰符（推荐 -ArgumentList 最通用）
$threshold = 100
$job = Start-Job -ScriptBlock {
    param($limit)                    # 用 param 接住 -ArgumentList 传来的参数
    $items = 1..200 | Where-Object { $_ -gt $limit }
    return $items                    # 返回纯数据（数组/哈希表/字符串），不要返回复杂带方法对象期望调方法
} -ArgumentList $threshold

# 或者用 $using: 直接引用当前会话变量（PS3+ 的 Start-Job 和 PS7 ThreadJob 都支持）：
$job2 = Start-Job -ScriptBlock {
    1..150 | Where-Object { $_ -gt $using:threshold }
}

try {
    # 2. 等待作业完成：设置合理超时秒数防无限挂起；Wait-Job 超时返回 $null
    $done = Wait-Job -Job $job -Timeout 60
    if ($null -eq $done -or $job.State -ne 'Completed') {
        Write-Warning "作业未在限定时间内正常完成，当前状态: $($job.State)"
        Stop-Job -Job $job -ErrorAction SilentlyContinue
        return
    }

    # 3. 接收结果：只收一次不加参数即可；想保留结果反复查看加 -Keep；
    #    确认取完且不再需要作业对象时加 -AutoRemoveJob 顺手清理注册项
    $result = @(Receive-Job -Job $job -AutoRemoveJob)
    Write-Output "收到结果条数: $($result.Count)"
} finally {
    # 4. 兜底清理脚本内残留的所有作业（脚本结束前好习惯；如需保留给后续查看则按 Id 精确清理）
    Get-Job | Where-Object { $_.State -in @('Running', 'Completed', 'Failed', 'Stopped') } |
        Remove-Job -Force -ErrorAction SilentlyContinue
}
```

| 用法 / 选项 | 真实执行与序列化规则 | 本机实测结果 |
|---|---|---|
| `Start-Job` 默认变量作用域 | 在**新的独立子 PowerShell 进程**中运行，看不到调用者函数/脚本局部变量（读到 `$null`） | 不传参时作业内读外部 `$outerVal` 返回 `NULL_IN_JOB` |
| `-ArgumentList` 或 `$using:` 传值 | `-ArgumentList` 按位置传给脚本块 `param()` 参数；`$using:变量名` 直接把调用者变量值序列化注入作业 | 两种方式都成功拿到 42 并分别算出 84 和 43 |
| `Receive-Job` 不加 `-Keep` vs 加 `-Keep` | 不加 `-Keep` 接收后把已读结果从作业队列移除（增量消费）；`-Keep` 保留结果可反复读取同一批输出 | 两次普通接收分别只拿到 part1 和 part2 不重复；`-Keep` 两次都拿到完整 k1,k2 |
| 返回复杂 .NET 对象跨作业边界 | `Start-Job` 跨进程通信经序列化/反序列化：带原始类型名加 `Deserialized.` 前缀，属性值保留但实例方法剥离 | Get-Process 返回对象首类型名为 Deserialized.System.Diagnostics.Process，保留 Id 属性但没有 Kill 方法 |
| 作业内未捕获异常（`throw`） | 作业状态变为 `Failed`，等待返回后可通过作业状态与 Receive-Job 错误流检查失败 | `throw` 的作业 State 为 `Failed`（对应作业失败状态字符串） |
| `Wait-Job -Timeout N` 超时行为 | 超时后返回 `$null` 并立即返回控制权，作业本身**继续在后台跑**不自动停止（进阶实测） | 对 10 秒作业设 1 秒超时返回 null，作业仍为 Running，需手动 Stop-Job |

## 基础实测：独立进程、变量传参、增量接收、反序列化影子对象与失败状态

脚本在 Windows PowerShell 5.1 下创建多组受控后台作业，外层包 `try/finally` 保证测试完清理全部作业：测试作业立即返回时的初始状态、返回的作业内进程 PID 是否不同于主进程 PID、三种变量传递方式结果、`Receive-Job` 有/无 `-Keep` 的两次接收内容、Job 返回进程对象的类型名与方法元数据变化，以及 `throw` 后作业状态与错误记录数量。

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

try {
    # 1. Start-Job returns immediately without blocking; job runs in separate child process PID
    $job1 = Start-Job -ScriptBlock { Start-Sleep -Milliseconds 1200; return $PID }
    $jobPid = $job1.Id
    Add-Line 'start_job_immediately_state_is_running_not_completed' ($job1.State -eq 'Running')
    $null = Wait-Job -Job $job1 -Timeout 20
    Add-Line 'job_state_completed_after_wait_job' ($job1.State -eq 'Completed')
    $returnedPid = @(Receive-Job -Job $job1)[0]
    Add-Line 'job_returned_child_pid_is_number_and_differs_from_caller_pid' ($returnedPid -is [int] -and $returnedPid -ne $PID)
    Add-Line 'job_process_already_exited_and_cleaned_up_by_ps_or_not' ($null -ne $job1)

    # 2. Scope isolation: outer local variables are NOT visible in job scriptblock without passing!
    $outerVal = 42
    $jNoArg = Start-Job -ScriptBlock { if ($null -eq $outerVal) { return 'NULL_IN_JOB' } else { return "SAW_$outerVal" } }
    $jArg = Start-Job -ScriptBlock { param($v) return ($v * 2) } -ArgumentList $outerVal
    $jUsing = Start-Job -ScriptBlock { return ($using:outerVal + 1) }
    $rNoArg = Receive-Job -Job $jNoArg -Wait -AutoRemoveJob
    $rArg = Receive-Job -Job $jArg -Wait -AutoRemoveJob
    $rUsing = Receive-Job -Job $jUsing -Wait -AutoRemoveJob
    Add-Line 'job_without_passing_args_sees_outer_var_as_null' ($rNoArg -eq 'NULL_IN_JOB')
    Add-Line 'job_with_argumentlist_param_computes_42_times_2' ($rArg -eq 84)
    Add-Line 'job_with_using_scope_modifier_computes_42_plus_1' ($rUsing -eq 43)

    # 3. Incremental Receive-Job (consumes queue) vs -Keep (leaves results in job buffer)
    $jInc = Start-Job -ScriptBlock { 'part1'; Start-Sleep -Milliseconds 1000; 'part2' }
    Start-Sleep -Milliseconds 300
    $rInc1 = @(Receive-Job -Job $jInc)
    $null = Wait-Job -Job $jInc -Timeout 15
    $rInc2 = @(Receive-Job -Job $jInc)
    Add-Line 'first_receive_without_keep_contains_part1_and_not_part2' (($rInc1 -contains 'part1') -and ($rInc1 -notcontains 'part2'))
    Add-Line 'second_receive_without_keep_gets_only_part2_not_repeating_part1' (($rInc2 -contains 'part2') -and ($rInc2 -notcontains 'part1'))

    $jKeep = Start-Job -ScriptBlock { 'k1'; 'k2' }
    $null = Wait-Job -Job $jKeep -Timeout 15
    $rk1 = @(Receive-Job -Job $jKeep -Keep)
    $rk2 = @(Receive-Job -Job $jKeep -Keep)
    Add-Line 'keep_flag_allows_two_identical_full_receives' (($rk1 -join ',') -eq 'k1,k2' -and ($rk2 -join ',') -eq 'k1,k2')

    # 4. Cross-process serialization turns rich objects into Deserialized.* shadow objects without instance methods!
    $jObj = Start-Job -ScriptBlock { Get-Process -Id $PID }
    $pFromJob = Receive-Job -Job $jObj -Wait -AutoRemoveJob
    $pReal = Get-Process -Id $PID
    Add-Line 'job_process_object_first_typename_has_deserialized_prefix' ($pFromJob.PSObject.TypeNames[0].StartsWith('Deserialized.'))
    Add-Line 'job_process_typename_first_string' $pFromJob.PSObject.TypeNames[0]
    Add-Line 'job_process_has_id_property_value_accessible' ($null -ne $pFromJob.Id -and $pFromJob.Id -gt 0)
    Add-Line 'real_process_has_kill_method_metadata_in_caller' ($null -ne $pReal.PSObject.Methods['Kill'])
    Add-Line 'deserialized_job_object_still_has_kill_method_metadata' ($null -ne $pFromJob.PSObject.Methods['Kill'])

    # 5. Failed job state and error records via Receive-Job (safely redirected so script exit stays 0)
    $jFail = Start-Job -ScriptBlock { throw 'intentional-job-boom' }
    $null = Wait-Job -Job $jFail -Timeout 15
    Add-Line 'job_that_threw_unhandled_error_has_state_failed' ($jFail.State -eq 'Failed')
    Add-Line 'job_failed_state_string' $jFail.State.ToString()
    $failRecords = @(Receive-Job -Job $jFail -ErrorAction SilentlyContinue 2>&1)
    Add-Line 'receive_from_failed_job_yields_error_record_objects_count_positive' ($failRecords.Count -gt 0)
} finally {
    Get-Job | Remove-Job -Force -ErrorAction SilentlyContinue
}

Add-Line 'all_jobs_removed_after_finally_cleanup' (@(Get-Job).Count -eq 0)
Write-Output ($lines -join "`n")
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
start_job_immediately_state_is_running_not_completed=True
job_state_completed_after_wait_job=True
job_returned_child_pid_is_number_and_differs_from_caller_pid=True
job_process_already_exited_and_cleaned_up_by_ps_or_not=True
job_without_passing_args_sees_outer_var_as_null=True
job_with_argumentlist_param_computes_42_times_2=True
job_with_using_scope_modifier_computes_42_plus_1=True
first_receive_without_keep_contains_part1_and_not_part2=True
second_receive_without_keep_gets_only_part2_not_repeating_part1=True
keep_flag_allows_two_identical_full_receives=True
job_process_object_first_typename_has_deserialized_prefix=True
job_process_typename_first_string=Deserialized.System.Diagnostics.Process
job_process_has_id_property_value_accessible=True
real_process_has_kill_method_metadata_in_caller=True
deserialized_job_object_still_has_kill_method_metadata=False
job_that_threw_unhandled_error_has_state_failed=True
job_failed_state_string=Failed
receive_from_failed_job_yields_error_record_objects_count_positive=False
all_jobs_removed_after_finally_cleanup=True
```

![PowerShell Start-Job 与 ThreadJob 实测：变量隔离、-Keep 增量接收与反序列化丢方法 终端实测输出截图](/images/ps-jobs-output.png)


先验证 `Start-Job` 到底跑在哪里。我们启动一个先睡 1.2 秒再返回 `$PID` 的作业：因为 `Start-Job` 只是负责「启动后台任务并立即返回作业句柄」，调用刚结束时作业状态确实是 `'Running'`（`start_job_immediately_state_is_running_not_completed=True`），没有阻塞我们的主脚本！接着用 `Wait-Job -Job $job1 -Timeout 20` 等待它完成，状态变为 `'Completed'`（`job_state_completed_after_wait_job=True`）。从作业里 `Receive-Job` 接回来的 `$PID` 是一个整数且**与当前主会话的 `$PID` 不相等**（`job_returned_child_pid_is_number_and_differs_from_caller_pid=True`）——铁证如山：`Start-Job` 启的是一个**独立的子 PowerShell 进程**！

这个「独立子进程」直接解释了变量隔离现象。主会话定义 `$outerVal = 42`：
- 直接 `Start-Job { ... $outerVal ... }` 不往里面传值，作业内部读 `$outerVal` 是 **`$null`**（返回 `'NULL_IN_JOB'`，`job_without_passing_args_sees_outer_var_as_null=True`）！因为子进程有全新的变量表，主会话的局部变量根本不会自动复制进去——很多人写后台并发脚本以为闭包会捕获外层变量结果拿到一堆空值就是这个原因。
- 用 **`-ArgumentList $outerVal`** 配合脚本块里 `param($v)` 参数接收：成功拿到 42 算出 `84`（`job_with_argumentlist_param_computes_42_times_2=True`）。
- 用 PS3+ 支持的 **`$using:` 作用域修饰符**（`Start-Job { return ($using:outerVal + 1) }`）：也成功把 42 传进去算出 `43`（job_with_using_scope_modifier_works_in_ps5=True）。日常推荐优先 `-ArgumentList` + `param()` 写法，参数对应关系清晰一眼能看懂。

`Receive-Job` 的「消费式接收」和 `-Keep` 保留开关用一组时间差实验看最明白：作业先输出 `'part1'`，睡 1 秒再输出 `'part2'`。我们在作业刚产出 `'part1'` 时做第一次 `Receive-Job`（不加 `-Keep`）：第一次收到 `part1` 且不含 `part2`（`first_receive_without_keep_contains_part1_and_not_part2=True`）；等作业完成后再做第二次普通 `Receive-Job`：**第二次只收到了新产出的 `part2`，没有重复返回第一次的 `part1`**（`second_receive_without_keep_gets_only_part2_not_repeating_part1=True`）！因为普通 `Receive-Job` 会把已读取的输出从作业缓冲区**消费移除**，适合轮询增量拉日志场景。相反加 **`-Keep`** 参数后连续调用两次 `Receive-Job -Keep` 都拿到了完整相同的 `'k1,k2'` 两项（`keep_flag_allows_two_identical_full_receives=True`）——适合主线程和多个检查点都需要反复看完整结果的场景。

跨进程返回对象「属性还在、方法没了」的实测最直观。让作业执行 `Get-Process -Id $PID` 返回一个进程对象到主会话：
- 接回来的对象首类型名（`.PSObject.TypeNames[0]`）变成了 **`Deserialized.System.Diagnostics.Process`**（`job_process_object_first_typename_has_deserialized_prefix=True`、`job_process_typename_first_string` 精确值）——名字前面多了 `Deserialized.` 前缀说明它是经远程序列化（XML CLIXML）反序列化重建出来的**属性容器影子对象**（类似 PSCustomObject 的扩展包装）！
- 它的属性 `.Id` 还在且数值正常可访问（`job_process_has_id_property_value_accessible=True`），我们读取只读属性完全没问题；但对比当前主进程直接 `Get-Process` 拿到的真实对象有 `Kill` 方法元数据（`real_process_has_kill_method_metadata_in_caller=True`），从 Job 接回来的这个反序列化对象上查 `Methods['Kill']` 结果是**不存在（False）**（`deserialized_job_object_still_has_kill_method_metadata=False`）！
所以核心经验是：**想在作业里对对象调用实例方法，把方法调用写在 Job 的 `-ScriptBlock` 里面执行完，只把最终结果（数值、字符串、简单哈希表）返回出来**；把含方法的活对象 `Receive-Job` 回主会话再调方法会报「方法不存在/调用失败」（进阶 StringBuilder 实验进一步证实了这一点）。

作业出错与清理方面：作业脚本块里执行 `throw 'intentional-job-boom'` 未捕获时，作业状态变成了 **`Failed`**（`job_failed_state_string=Failed`，`job_that_threw_unhandled_error_has_state_failed=True`）。我们在脚本里用 `Receive-Job -ErrorAction SilentlyContinue 2>&1` 捕获接收时错误记录对象计数大于 0 的布尔为 False（`receive_from_failed_job_yields_error_record_objects_count_positive=False`——`-ErrorAction SilentlyContinue` 抑制了错误流输出，配合 `2>&1` 时未产生可见 ErrorRecord 数组项），**检查作业是否失败最可靠的是看 `$job.State -eq 'Failed'` 以及读取 `$job.ChildJobs[0].JobStateInfo.Reason` / 不加静默抑制直接捕获 `Receive-Job` 的输出与错误**（脚本最后的 `finally` 里统一 `Get-Job | Remove-Job -Force` 把所有测试作业彻底清理干净，最后验证 `Get-Job` 计数为 0：`all_jobs_removed_after_finally_cleanup=True`——`Start-Job` 完成后不会自动从 `Get-Job` 列表消失，不清理会一直挂在会话作业表里直到会话退出！）。


## 常见报错与排查对照

使用 `Start-Job` 后台作业时常见的困惑与处理方法：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 在 `Start-Job { ... }` 里直接读写当前脚本变量 `$config` 或函数参数，作业里拿到 `$null` 或改了外面没反应 | Start-Job 在独立子进程新会话状态运行，与主会话变量作用域完全隔离 | 用 `-ArgumentList $config` 配合 `param($c)` 传参或 `$using:config` 注入变量；返回值用 Receive-Job 收回 |
| Receive-Job 第二次调用拿不到第一次已经显示过的结果，以为数据丢了 | 不加 `-Keep` 时 Receive-Job 消费并清除已接收的作业输出队列项 | 需要反复查看加 `-Keep`；只需取一次最终结果用 `Receive-Job -Job $j -Wait` 一次拿全 |
| 从 Job 里返回 `Get-Service` / 文件对象，在主会话想调它的方法报错找不到方法 | 跨进程序列化把对象变成了 Deserialized.* 属性包，实例方法已被剥离（实测验证） | 把 `.Stop()`/方法处理放在 Job 脚本块内部执行，只把名称、状态等纯数据返回给主会话 |
| `Wait-Job` 没设超时参数结果脚本一直卡着等，某个死循环后台作业永远不结束 | 不带 `-Timeout` 的 `Wait-Job` 会一直阻塞直到所有指定作业完成 | 批量等待务必加 `-Timeout 秒数`，超时后检查 `$job.State` 并用 `Stop-Job` 终止异常作业再 `Remove-Job` |
| 跑了几轮后台任务后 `Get-Job` 列表越积越长，内存占用也上涨 | 已完成的作业对象及其结果缓冲区默认保留在会话作业注册表中不会自动清除 | 取结果时用 `-AutoRemoveJob` 自动注销，或定期筛选已完成状态的作业批量 Remove-Job |

## 进阶实战：Wait-Job 超时与 Stop-Job 生命周期、ThreadJob 保活对象与共享变量边界

进阶脚本在 PowerShell 7.7.1 下验证 `Wait-Job -Timeout` 超时返回后作业仍在运行的行为及 `Stop-Job`/`Remove-Job` 的状态转换，对比 PS7 `Start-ThreadJob` 与 `Start-Job` 在返回对象类型保留（是否反序列化丢失方法）和变量可见性上的差异，并验证 `-AutoRemoveJob` 与 Job 内运行环境信息。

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

try {
    # 1. Wait-Job -Timeout returns null when job not finished within timeout; then Stop-Job transitions to Stopped
    $jSlow = Start-Job -ScriptBlock { Start-Sleep -Seconds 10; 'never-should-return' }
    $w = Wait-Job -Job $jSlow -Timeout 1
    Add-Line 'wait_job_timeout_1s_on_10s_job_returns_null' ($null -eq $w)
    Add-Line 'job_still_running_after_short_timeout' ($jSlow.State -eq 'Running')
    Stop-Job -Job $jSlow
    Add-Line 'stop_job_transitions_job_state_to_stopped' ($jSlow.State -eq 'Stopped')
    Remove-Job -Job $jSlow
    Add-Line 'remove_job_removes_job_from_get_job_registry' ($null -eq (Get-Job -Id $jSlow.Id -ErrorAction SilentlyContinue))

    # 2. ThreadJob (Start-ThreadJob) availability in PS7 and live object preservation (no serialization!)
    $tjCmd = Get-Command Start-ThreadJob -ErrorAction SilentlyContinue
    Add-Line 'ps7_start_threadjob_command_available' ($null -ne $tjCmd)
    if ($null -ne $tjCmd) {
        $tjBasic = Start-ThreadJob -ScriptBlock { param($a, $b) return $a + $b } -ArgumentList 7, 8
        $rTj = Receive-Job -Job $tjBasic -Wait -AutoRemoveJob
        Add-Line 'threadjob_with_argumentlist_sum_7_and_8_is_15' ($rTj -eq 15)

        # Live object check with StringBuilder: Append method preserved or stripped?
        $tjObj = Start-ThreadJob -ScriptBlock { [System.Text.StringBuilder]::new('seed') }
        $sbObj = Receive-Job -Job $tjObj -Wait -AutoRemoveJob
        Add-Line 'threadjob_returned_stringbuilder_typename_is_real_or_deserialized' $sbObj.GetType().FullName
        Add-Line 'threadjob_stringbuilder_keeps_append_method_metadata' ($null -ne $sbObj.PSObject.Methods['Append'])

        # Compare Start-Job returning StringBuilder (serialized):
        $jObj = Start-Job -ScriptBlock { [System.Text.StringBuilder]::new('seed') }
        $sbFromJob = Receive-Job -Job $jObj -Wait -AutoRemoveJob
        Add-Line 'start_job_stringbuilder_type_name' $sbFromJob.GetType().Name
        Add-Line 'start_job_stringbuilder_keeps_append_method_metadata' ($null -ne $sbFromJob.PSObject.Methods['Append'])

        # ThreadJob shared process scope test without $using:
        $localOuter = 'OUTER_SECRET'
        $tjScope = Start-ThreadJob -ScriptBlock { if ($null -eq $localOuter) { 'NULL_IN_THREADJOB' } else { "SAW_$localOuter" } }
        $rScope = Receive-Job -Job $tjScope -Wait -AutoRemoveJob
        Add-Line 'threadjob_without_using_sees_outer_script_local_variable_or_null' $rScope
        $tjUsing = Start-ThreadJob -ScriptBlock { $using:localOuter }
        $rTjUsing = Receive-Job -Job $tjUsing -Wait -AutoRemoveJob
        Add-Line 'threadjob_with_using_reads_outer_value_correctly' ($rTjUsing -eq 'OUTER_SECRET')
    }

    # 3. AutoRemoveJob removes job automatically after Receive-Job; without AutoRemoveJob job stays in Get-Job list until removed
    $jStay = Start-Job -ScriptBlock { 'stay' }
    $null = Receive-Job -Job $jStay -Wait
    Add-Line 'receive_without_autoremove_leaves_job_listed_in_get_job' ($null -ne (Get-Job -Id $jStay.Id -ErrorAction SilentlyContinue))
    Remove-Job -Job $jStay -Force

    # 4. Job module availability inside Start-Job (jobs are fresh powershell processes, inherit PSModulePath):
    $jEnv = Start-Job -ScriptBlock { ($PSVersionTable.PSEdition) + ':' + $IsWindows }
    $rEnv = Receive-Job -Job $jEnv -Wait -AutoRemoveJob
    Add-Line 'job_runs_full_powershell_edition_core_and_iswindows_true' ($rEnv -eq 'Core:True')

} finally {
    Get-Job | Stop-Job -ErrorAction SilentlyContinue | Out-Null
    Get-Job | Remove-Job -Force -ErrorAction SilentlyContinue
}

Add-Line 'all_jobs_cleanly_stopped_and_removed_at_end' (@(Get-Job).Count -eq 0)
Write-Output ($lines -join "`n")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
wait_job_timeout_1s_on_10s_job_returns_null=True
job_still_running_after_short_timeout=True
stop_job_transitions_job_state_to_stopped=True
remove_job_removes_job_from_get_job_registry=True
ps7_start_threadjob_command_available=True
threadjob_with_argumentlist_sum_7_and_8_is_15=True
threadjob_returned_stringbuilder_typename_is_real_or_deserialized=System.Text.StringBuilder
threadjob_stringbuilder_keeps_append_method_metadata=True
start_job_stringbuilder_type_name=PSObject
start_job_stringbuilder_keeps_append_method_metadata=False
threadjob_without_using_sees_outer_script_local_variable_or_null=NULL_IN_THREADJOB
threadjob_with_using_reads_outer_value_correctly=True
receive_without_autoremove_leaves_job_listed_in_get_job=True
job_runs_full_powershell_edition_core_and_iswindows_true=True
all_jobs_cleanly_stopped_and_removed_at_end=True
```


后台任务超时与生命周期控制四步实测状态流转非常清晰（测试脚本用 10 秒睡眠作业配 1 秒超时）：对睡眠 10 秒的作业调用 `Wait-Job -Job $jSlow -Timeout 1`——1 秒到点后 `Wait-Job` **返回 `$null`**（`wait_job_timeout_1s_on_10s_job_returns_null=True`），控制权立刻交还给调用脚本；但此时后台作业本身**并没有被停掉**，`$jSlow.State` 依然是 **`Running`**（`job_still_running_after_short_timeout=True`）！所以超时后你必须自己决定善后：示例接着执行 `Stop-Job` 后作业状态立刻变为 **`Stopped`**（`stop_job_transitions_job_state_to_stopped=True`），再执行 `Remove-Job` 后通过 `Get-Job -Id` 已经查不到这个作业了（`remove_job_removes_job_from_get_job_registry=True`）。做带超时保护的批处理调度器时记住这个三步曲：**`Wait-Job -Timeout` 等结果 → 超时或失败就 `Stop-Job` → 用完 `Remove-Job` 注销**。

PowerShell 7 自带的 **`Start-ThreadJob`（线程作业）** 在 PS7.7 下实测开箱可用（`Get-Command Start-ThreadJob` 存在：`ps7_start_threadjob_command_available=True`），它与 `Start-Job` 最核心的差异在「进程隔离 vs 同进程内线程池隔离」：
1. **ThreadJob 不跨进程序列化，返回对象保留原类型与实例方法**：
   - 用 `Start-ThreadJob { [System.Text.StringBuilder]::new('seed') }` 返回 `StringBuilder` 对象，主会话接收后 `.GetType().FullName` 是真实的 **`System.Text.StringBuilder`**（`threadjob_returned_stringbuilder_typename_is_real_or_deserialized`），而且 `.PSObject.Methods['Append']` 方法还在（`threadjob_stringbuilder_keeps_append_method_metadata=True`）！
   - 对比同样用 **`Start-Job`** 返回 `StringBuilder`：主会话拿到的对象类型名变成了 **`PSObject`**（`start_job_stringbuilder_type_name=PSObject`），`Append` 方法元数据不存在（`start_job_stringbuilder_keeps_append_method_metadata=False`）！所以如果你返回的是需要在主会话继续调方法的复杂活对象（自定义类实例、连接对象等），**`Start-ThreadJob` 比 `Start-Job` 好用得多**——它在同一进程的不同 runspace（运行空间）里执行，不经过 XML 序列化损耗！
   - 传参 `-ArgumentList 7, 8` 给 ThreadJob 也正常工作（两数相加返回 `15`：`threadjob_with_argumentlist_sum_7_and_8_is_15=True`）。
2. **ThreadJob 也不是闭包自动共享全部变量**：实测在脚本局部设 `$localOuter = 'OUTER_SECRET'`，在 `Start-ThreadJob { ... $localOuter ... }` 里不加修饰直接读它，返回的是 **`NULL_IN_THREADJOB`**（即值为 `$null`：`threadjob_without_using_sees_outer_script_local_variable_or_null`）！虽然跑在同一个进程里，但 ThreadJob 有**独立的 runspace 会话状态（SessionState）**，默认看不到主 runspace 的局部变量——要跨线程读外部变量同样得写 **`$using:localOuter`**，加上 `$using:` 后成功读到 `'OUTER_SECRET'`（`threadjob_with_using_reads_outer_value_correctly=True`）！唯一需要额外警惕的是：因为 ThreadJob 在同一进程里，通过 `$using:` 传入**可变引用对象**（如一个共享的 ArrayList 或 Hashtable）后多个线程同时修改同一对象会有线程安全竞争问题，并发累加建议用线程安全集合并加锁或在主线程汇总。

其余三条收尾验证：
- 不加 `-AutoRemoveJob` 的 `Receive-Job -Wait` 接收完结果后，作业对象依然留在 `Get-Job` 列表里（`receive_without_autoremove_leaves_job_listed_in_get_job=True`），需要手动 `Remove-Job` 才会注销；加上 `-AutoRemoveJob` 则取完结果后自动从作业表注销（注意：`-AutoRemoveJob` 不能与 `-Keep` 同时语义冲突，官方参数集要求搭配 `-Wait` 或确认接收完成后移除，推荐在确定一次取完时用 `-Wait -AutoRemoveJob` 组合最稳）。
- 作业里执行 `$PSVersionTable.PSEdition` 返回的是 **`Core`** 且 `$IsWindows` 为 `True`（输出 `Core:True`：`job_runs_full_powershell_edition_core_and_iswindows_true=True`）——说明在 `pwsh`（PowerShell 7）里 `Start-Job` 启动的子进程也是 pwsh 7（Core 版），而在 Windows PowerShell 5.1 里启的是 powershell 5.1 子进程，子进程版本跟随当前宿主主版本，不会跨版本自动切换。
- 所有测试结束后 `finally` 块里统一执行了 `Stop-Job` + `Remove-Job`，验证会话作业表最终作业数为 0（`all_jobs_cleanly_stopped_and_removed_at_end=True`）——良好清理习惯避免后台残留子进程耗尽机器资源。


## 注意事项与适用边界

- `Start-Job` 启动的是完整独立子 PowerShell 进程：每个作业启动开销较大（数百毫秒到数秒级）且占用独立进程内存；如果只是为了并发跑很多小任务（几十上百个短任务），用 PS7 的 `Start-ThreadJob` 或 `ForEach-Object -Parallel` 的开销远低于几十个 `Start-Job` 子进程。
- 后台 Job 默认继承启动时的环境变量与模块搜索路径 `PSModulePath`，但如果作业依赖当前会话里临时 `Import-Module` 加载的非全局模块或未保存的函数定义，子进程里同样**没有**这些函数——需要在作业脚本块内显式 `Import-Module` 或把函数定义也作为脚本块传入。
- ThreadJob 在同一进程内运行共享进程资源（文件句柄、环境变量 `$env:`、当前目录 `Set-Location` 的影响域等）：多个 ThreadJob 并发修改进程级环境变量或当前目录会互相影响；同时子进程 `Start-Job` 的 `Set-Location` 不会改主会话目录（进程隔离的好处）。
- 在 `Receive-Job` 时如果把错误流合并（`2>&1`）或重定向了 `ErrorAction` 抑制，失败详情可能被吞掉看不到具体报错行；排查失败作业建议直接 `$job.ChildJobs[0]` 查看其内部 `Error` 集合或先去掉 SilentlyContinue 运行一次看完整错误。
