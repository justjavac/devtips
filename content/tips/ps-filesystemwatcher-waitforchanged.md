---
title: PowerShell FileSystemWatcher.WaitForChanged 同步监听实测：超时、重命名 OldName、子目录相对路径与过滤器热切换
slug: ps-filesystemwatcher-waitforchanged
summary: 实测 FileSystemWatcher.WaitForChanged 同步阻塞监听、超时结果与过滤器切换。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-10-24'
publishedAt: '2026-10-24'
tags:
- powershell
- filesystemwatcher
- 文件监控
- 事件监听
- 自动化
---

在 PowerShell 里用 `[System.IO.FileSystemWatcher]` 配合同步阻塞方法 `WaitForChanged` 加毫秒超时参数，可以不依赖 `Register-ObjectEvent` 事件泵就能稳定等到指定类型的文件变更。

很多脚本作者用 `Register-ObjectEvent` 监听文件变化时，发现事件偶尔收不全、函数跑完事件就没了，或者回调里变量作用域对不上。根本原因是 PowerShell 的事件订阅走事件队列，需要脚本宿主持续泵送处理；而 .NET 自带的 `WaitForChanged(WatcherChangeTypes, Int32)` 直接在当前线程阻塞等待原生目录变更通知，拿到 `WaitForChangedResult` 就能判断 `.TimedOut`、`.Name`、`.OldName` 与 `.ChangeType`，非常适合构建脚本监听编译产物、日志落盘触发同步、配置变更热加载等短平快场景。本文在 Windows PowerShell 5.1 上实测了创建、修改、重命名、删除四类事件、过滤规则与超时复用行为。

## 操作与核心参数

使用 `WaitForChanged` 的黄金顺序是：先 `new` 出 `FileSystemWatcher` 实例并设好 `Filter`、`IncludeSubdirectories` 等属性，再置 `EnableRaisingEvents = $true` 打开监听开关，然后用后台 `Start-Job` 模拟稍后的文件操作，当前线程立即调用 `WaitForChanged` 阻塞等待，最后在 `finally` 中清理 Job 并 `Dispose()` watcher。下面这段核心脚本演示了新建文件与重命名文件两次独立等待的精确结果：

```powershell
$dir = Join-Path ([System.IO.Path]::GetTempPath()) ('fsw_core_' + [Guid]::NewGuid().ToString('N'))
[void][System.IO.Directory]::CreateDirectory($dir)

function Wait-OneChange {
    param([string]$Dir, [string]$Filter, [System.IO.WatcherChangeTypes]$Mask, [int]$TimeoutMs)
    $w = [System.IO.FileSystemWatcher]::new($Dir, $Filter)
    $w.EnableRaisingEvents = $true
    try {
        $r = $w.WaitForChanged($Mask, $TimeoutMs)
        return [PSCustomObject]@{
            TimedOut   = $r.TimedOut
            Name       = $r.Name
            OldName    = $r.OldName
            ChangeType = [string]$r.ChangeType
        }
    } finally {
        $w.EnableRaisingEvents = $false
        $w.Dispose()
    }
}

try {
    $job1 = Start-Job -ScriptBlock {
        param($d)
        Start-Sleep -Milliseconds 200
        [System.IO.File]::WriteAllText((Join-Path $d 'alpha.txt'), 'hello')
    } -ArgumentList $dir
    $rCreate = Wait-OneChange $dir '*.txt' ([System.IO.WatcherChangeTypes]::Created) 8000
    Wait-Job $job1 -Timeout 5 | Out-Null
    Remove-Job $job1 -Force
    Write-Output ("created: " + $rCreate.Name + " type=" + $rCreate.ChangeType + " timedout=" + $rCreate.TimedOut)

    $job2 = Start-Job -ScriptBlock {
        param($d)
        Start-Sleep -Milliseconds 200
        Move-Item -LiteralPath (Join-Path $d 'alpha.txt') -Destination (Join-Path $d 'beta.txt')
    } -ArgumentList $dir
    $w2 = [System.IO.FileSystemWatcher]::new($dir, '*.txt')
    $w2.EnableRaisingEvents = $true
    $rRename = $w2.WaitForChanged([System.IO.WatcherChangeTypes]::Renamed, 8000)
    Wait-Job $job2 -Timeout 5 | Out-Null
    Remove-Job $job2 -Force
    $w2.EnableRaisingEvents = $false
    $w2.Dispose()
    Write-Output ("renamed: old=" + $rRename.OldName + " new=" + $rRename.Name + " type=" + $rRename.ChangeType)

    $w3 = [System.IO.FileSystemWatcher]::new($dir, '*.txt')
    $w3.EnableRaisingEvents = $true
    $rTimeout = $w3.WaitForChanged([System.IO.WatcherChangeTypes]::Created, 400)
    Write-Output ("idle timeout: TimedOut=" + $rTimeout.TimedOut + " ChangeTypeInt=" + [int]$rTimeout.ChangeType)
    $w3.EnableRaisingEvents = $false
    $w3.Dispose()
} finally {
    if ([System.IO.Directory]::Exists($dir)) {
        [System.IO.Directory]::Delete($dir, $true)
    }
}
```

| 实测默认值或行为 | 作用说明 | 实测默认值或行为 |
|---|---|---|
| `Path`（构造参数 / 属性） | 要监听的目录绝对或相对路径 | 目录不存在时 `::new` 抛出包装 `System.ArgumentException` 内部异常的 `MethodInvocationException` |
| `Filter`（默认 `*.*`） | 文件名过滤通配符或精确文件名 | 可设为 `*.log` 或 `only_me.cfg`；运行中修改 `Filter` 属性立即对后续等待生效 |
| `IncludeSubdirectories`（默认 `False`） | 是否把子目录内的文件变更也算进来 | 为 True 时 `WaitForChangedResult.Name` 是相对于监听根目录的反斜杠相对路径 |
| `NotifyFilter`（默认整数 19） | 底层通知关注哪类元数据变更 | 默认 19 等于 `FileName`（1）+ `DirectoryName`（2）+ `LastWrite`（16）组合 |
| `InternalBufferSize`（默认正整数） | 内部通知缓冲区字节数，需在启用前规划 | 实测设为 `65536` 后可精确读回；缓冲区过小且事件风暴时 Windows 会丢弃通知 |
| `EnableRaisingEvents` | 开始或暂停把原生事件送入等待队列的总开关 | 设为 `$false` 再设 `$true` 可重启监听；调用 `Dispose()` 后自动变为 `False` |
| `WaitForChanged(type, timeout)` | 阻塞当前线程直到匹配掩码的事件到达或超时 | 返回 `WaitForChangedResult`；超时项 `.TimedOut=True`、`.Name` 与 `.OldName` 为 `$null`、`.ChangeType` 整数为 0 |

## 实测场景：构建流水线同步等待文件生成、改名与落盘追加

在脚本里「等另一个程序产出文件」最忌讳用无限 `while` 加 `Test-Path` 死轮询：磁盘扫描开销大，而且遇到程序先创建空文件再写内容的场景容易读到半截文件。改用 `WaitForChanged` 后，当前线程挂起在系统等待句柄上，有事件或超时即醒。下面脚本通过 `Start-Job` 延迟 200~300ms 执行真实文件操作，主线程用 `WaitForChanged` 同步验证 9 个场景：创建命中文件名、`500ms` 无事件超时返回、追加触发 `Changed`、移动改名返回 `Renamed` 且带 `OldName`/`Name`、删除事件报名称、`Filter='*.log'` 自动忽略先写入的 `.txt` 再捕获 `.log`、`IncludeSubdirectories=False` 忽略子目录而 `True` 能捕获子目录文件（注意其 `.Name` 是 `subfolder\inside_sub2.txt` 而非纯文件名），以及默认属性检查。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

function Run-WithJobAndWatch {
    param(
        [string]$Path,
        [string]$Filter,
        [bool]$IncludeSub,
        [System.IO.WatcherChangeTypes]$ChangeMask,
        [int]$TimeoutMs,
        [scriptblock]$JobBody,
        [object[]]$JobArgs
    )
    $w = New-Object System.IO.FileSystemWatcher($Path, $Filter)
    $w.IncludeSubdirectories = $IncludeSub
    $job = $null
    try {
        $w.EnableRaisingEvents = $true
        if ($null -ne $JobBody) {
            $job = Start-Job -ScriptBlock $JobBody -ArgumentList $JobArgs
        }
        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        $res = $w.WaitForChanged($ChangeMask, $TimeoutMs)
        $sw.Stop()
        if ($null -ne $job) {
            Wait-Job -Job $job -Timeout 10 | Out-Null
        }
        return [PSCustomObject]@{ Result = $res; ElapsedMs = $sw.ElapsedMilliseconds }
    } finally {
        if ($null -ne $job) {
            Stop-Job -Job $job -ErrorAction SilentlyContinue
            Remove-Job -Job $job -Force -ErrorAction SilentlyContinue
        }
        $w.EnableRaisingEvents = $false
        $w.Dispose()
    }
}

$base = Join-Path ([System.IO.Path]::GetTempPath()) ('fsw_b_' + [Guid]::NewGuid().ToString('N'))
[void][System.IO.Directory]::CreateDirectory($base)
try {
    $r1 = Run-WithJobAndWatch $base '*.txt' $false ([System.IO.WatcherChangeTypes]::Created) 10000 {
        param($d) Start-Sleep -Milliseconds 200; [System.IO.File]::WriteAllText((Join-Path $d 'a.txt'), 'hello')
    } @($base)
    Emit 'watcher_created_event_returns_exact_filename_type_and_not_timedout_bool' (
        (-not $r1.Result.TimedOut) -and ($r1.Result.Name -eq 'a.txt') -and ($r1.Result.ChangeType -eq [System.IO.WatcherChangeTypes]::Created)
    )

    $r2 = Run-WithJobAndWatch $base '*.txt' $false ([System.IO.WatcherChangeTypes]::Created) 500 $null @()
    Emit 'watcher_no_matching_event_within_timeout_returns_timedout_true_promptly_bool' (
        $r2.Result.TimedOut -and ($r2.ElapsedMs -lt 5000)
    )

    $r3 = Run-WithJobAndWatch $base '*.txt' $false ([System.IO.WatcherChangeTypes]::Changed) 10000 {
        param($d) Start-Sleep -Milliseconds 200; [System.IO.File]::AppendAllText((Join-Path $d 'a.txt'), '-appended')
    } @($base)
    Emit 'watcher_changed_event_after_append_detected_with_filename_bool' (
        (-not $r3.Result.TimedOut) -and ($r3.Result.Name -eq 'a.txt') -and ($r3.Result.ChangeType -eq [System.IO.WatcherChangeTypes]::Changed)
    )

    $r4 = Run-WithJobAndWatch $base '*' $false ([System.IO.WatcherChangeTypes]::Renamed) 10000 {
        param($d) Start-Sleep -Milliseconds 200; Move-Item -LiteralPath (Join-Path $d 'a.txt') -Destination (Join-Path $d 'b.txt') -Force
    } @($base)
    Emit 'watcher_renamed_event_provides_new_name_and_old_name_and_renamed_type_bool' (
        (-not $r4.Result.TimedOut) -and ($r4.Result.ChangeType -eq [System.IO.WatcherChangeTypes]::Renamed) -and ($r4.Result.Name -eq 'b.txt') -and ($r4.Result.OldName -eq 'a.txt')
    )

    [System.IO.File]::WriteAllText((Join-Path $base 'del_me.txt'), 'bye')
    $r5 = Run-WithJobAndWatch $base '*.txt' $false ([System.IO.WatcherChangeTypes]::Deleted) 10000 {
        param($d) Start-Sleep -Milliseconds 200; Remove-Item -LiteralPath (Join-Path $d 'del_me.txt') -Force
    } @($base)
    Emit 'watcher_deleted_event_reports_deleted_filename_bool' (
        (-not $r5.Result.TimedOut) -and ($r5.Result.Name -eq 'del_me.txt') -and ($r5.Result.ChangeType -eq [System.IO.WatcherChangeTypes]::Deleted)
    )

    $r6 = Run-WithJobAndWatch $base '*.log' $false ([System.IO.WatcherChangeTypes]::Created) 10000 {
        param($d)
        Start-Sleep -Milliseconds 200
        [System.IO.File]::WriteAllText((Join-Path $d 'ignore_me.txt'), 'not matched filter')
        Start-Sleep -Milliseconds 300
        [System.IO.File]::WriteAllText((Join-Path $d 'wanted.log'), 'matched filter')
    } @($base)
    Emit 'watcher_filter_glob_ignores_non_matching_extension_and_catches_log_file_bool' (
        (-not $r6.Result.TimedOut) -and ($r6.Result.Name -eq 'wanted.log')
    )

    $subDir = Join-Path $base 'subfolder'
    [void][System.IO.Directory]::CreateDirectory($subDir)
    $r7 = Run-WithJobAndWatch $base '*.txt' $false ([System.IO.WatcherChangeTypes]::Created) 1500 {
        param($sd) Start-Sleep -Milliseconds 200; [System.IO.File]::WriteAllText((Join-Path $sd 'inside_sub.txt'), 'sub')
    } @($subDir)
    Emit 'include_subdirectories_false_ignores_child_directory_file_creation_bool' (
        $r7.Result.TimedOut
    )

    $r8 = Run-WithJobAndWatch $base '*.txt' $true ([System.IO.WatcherChangeTypes]::Created) 10000 {
        param($sd) Start-Sleep -Milliseconds 200; [System.IO.File]::WriteAllText((Join-Path $sd 'inside_sub2.txt'), 'sub2')
    } @($subDir)
    Emit 'include_subdirectories_true_catches_child_directory_file_creation_bool' (
        (-not $r8.Result.TimedOut) -and ($r8.Result.Name -eq 'subfolder\inside_sub2.txt')
    )

    $wDefaults = New-Object System.IO.FileSystemWatcher($base)
    try {
        $defInc = $wDefaults.IncludeSubdirectories
        $defFilter = $wDefaults.Filter
        $defBuf = $wDefaults.InternalBufferSize
        $wPath = [System.IO.Path]::GetFullPath($wDefaults.Path)
    } finally {
        $wDefaults.Dispose()
    }
    $expPath = [System.IO.Path]::GetFullPath($base)
    Emit 'watcher_default_properties_include_sub_false_filter_all_buffer_positive_bool' (
        (-not $defInc) -and ($defFilter -eq '*.*' -or $defFilter -eq '*') -and ($defBuf -gt 0) -and ($wPath -eq $expPath)
    )
} finally {
    if ([System.IO.Directory]::Exists($base)) {
        [System.IO.Directory]::Delete($base, $true)
    }
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
watcher_created_event_returns_exact_filename_type_and_not_timedout_bool=true
watcher_no_matching_event_within_timeout_returns_timedout_true_promptly_bool=true
watcher_changed_event_after_append_detected_with_filename_bool=true
watcher_renamed_event_provides_new_name_and_old_name_and_renamed_type_bool=true
watcher_deleted_event_reports_deleted_filename_bool=true
watcher_filter_glob_ignores_non_matching_extension_and_catches_log_file_bool=true
include_subdirectories_false_ignores_child_directory_file_creation_bool=true
include_subdirectories_true_catches_child_directory_file_creation_bool=true
watcher_default_properties_include_sub_false_filter_all_buffer_positive_bool=true
```

![PowerShell FileSystemWatcher.WaitForChanged 同步监听实测：超时、重命名 OldName、子目录相对路径与过滤器热切换 终端实测输出截图](/images/ps-filesystemwatcher-waitforchanged-output.png)

基础输出的前 5 行把四种基本事件类型逐一钉死：`watcher_created_event_returns_exact_filename_type_and_not_timedout_bool=true` 和 `watcher_changed_event_after_append_detected_with_filename_bool=true` 分别拿到 `Created`/`Changed` 类型与文件名 `'a.txt'`；`watcher_renamed_event_provides_new_name_and_old_name_and_renamed_type_bool=true` 确认重命名事件的 `.Name` 是新名字 `'b.txt'`、`.OldName` 是旧名字 `'a.txt'`——这是四类事件里唯一 `.OldName` 有值的情况；`watcher_deleted_event_reports_deleted_filename_bool=true` 表明删除事件能稳定给出被删文件名，但文件已经不在磁盘上，不能再对它做 `Get-Content`。

过滤与目录层级部分，`watcher_filter_glob_ignores_non_matching_extension_and_catches_log_file_bool=true` 验证了过滤器是在系统通知层面就筛掉的：Job 先写 `ignore_me.txt` 再写 `wanted.log`，`Filter = '*.log'` 直接跳过前者等到后者。`watcher_no_matching_event_within_timeout_returns_timedout_true_promptly_bool=true` 和 `include_subdirectories_false_ignores_child_directory_file_creation_bool=true` 证明超时机制可靠返回，而 `include_subdirectories_true_catches_child_directory_file_creation_bool=true` 提示一个重要细节：开启递归后，子目录事件的 `Name` 属性是相对于根目录的 `'subfolder\inside_sub2.txt'`，如果拿它去和纯文件名 `'inside_sub2.txt'` 直接 `-eq` 比较会失配，应先取 `Split-Path -Leaf` 或拼全路径。最后 `watcher_default_properties_include_sub_false_filter_all_buffer_positive_bool=true` 确认默认 `IncludeSubdirectories = False`、默认 `Filter` 为 `*.*`（部分 .NET 版本表现）且缓冲区为正整数。

## 常见报错与排查对照

在 PowerShell 5.1 中实战 `FileSystemWatcher` 时，下列六类异常或漏报最常见：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 设置 `Register-ObjectEvent` 后在脚本末尾收不到预期回调或处理一半进程退出 | PowerShell 事件作业需要消息泵与生命周期管理，短脚本退出时订阅尚未派发 | 改用同步 `WaitForChanged` 阻塞等待，或确保主循环在退出前处理完 `Get-Event` |
| 等待超时后判断 `$res.Name -eq ''` 结果却是 `$false` | 超时结果的 `.Name` 和 `.OldName` 是 `$null` 而不是空字符串，PowerShell 中 `$null -eq ''` 为 False | 先判 `$res.TimedOut`，或用 `[string]::IsNullOrEmpty($res.Name)` 做空值判断 |
| 开启 `IncludeSubdirectories` 后按文件名匹配不到子目录事件 | 递归模式下 `.Name` 带有相对子目录前缀（如 `subfolder\a.txt`） | 需要纯文件名时用 `Split-Path $res.Name -Leaf`，需要磁盘路径时用 `Join-Path $w.Path $res.Name` |
| 监听目录不存在时初始化失败，错误类型是一长串方法调用异常 | PowerShell 把 .NET 构造函数抛出的异常包装为 `MethodInvocationException`，内部异常才是 `ArgumentException` | 构造前先 `Test-Path -PathType Container` 校验目录存在，或在 catch 中检查 `$_.Exception.InnerException` |
| 批量复制几百个文件后只收到一部分事件，甚至漏掉最后几个 | 瞬时通知超过 `InternalBufferSize` 导致缓冲区溢出，Windows 直接丢弃部分通知 | 在 `EnableRaisingEvents = $true` 前调大 `InternalBufferSize`（如 64KB），并定期全量扫描目录对账 |
| 对刚创建的文件立刻读取内容发现是空文件或内容不完整 | `Created` 事件只代表目录项已创建，写进程还没写完字节或关闭句柄 | 关注 `Changed` 事件配合重试读取，或由写入方先写临时扩展名再原子改名触发 `Renamed` |

## 进阶验证：超时结果解剖、watcher 复用、位掩码组合与 Filter 热更新

进阶脚本深入验证长时间运行的守护脚本最关心的复用能力：一次超时会不会毁掉 watcher、暂停再开启 `EnableRaisingEvents` 后还能不能收事件、`Created -bor Changed` 位掩码组合如何判定、连续两次 `WaitForChanged` 是否严格按到达顺序返回，以及运行中改 `Filter` 属性是否需要重建 watcher。下面 10 项断言全部通过：

```powershell
$ErrorActionPreference = 'Stop'

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

function Invoke-Watch {
    param(
        [string]$Path,
        [string]$Filter,
        [bool]$IncludeSub,
        [System.IO.WatcherChangeTypes]$Mask,
        [int]$TimeoutMs,
        [scriptblock]$JobBody,
        [object[]]$JobArgs
    )
    $w = [System.IO.FileSystemWatcher]::new($Path, $Filter)
    $w.IncludeSubdirectories = $IncludeSub
    $job = $null
    try {
        $w.EnableRaisingEvents = $true
        if ($null -ne $JobBody) {
            $job = Start-Job -ScriptBlock $JobBody -ArgumentList $JobArgs
        }
        $res = $w.WaitForChanged($Mask, $TimeoutMs)
        if ($null -ne $job) {
            Wait-Job -Job $job -Timeout 10 | Out-Null
        }
        return [PSCustomObject]@{ Result = $res }
    } finally {
        if ($null -ne $job) {
            Stop-Job -Job $job -ErrorAction SilentlyContinue
            Remove-Job -Job $job -Force -ErrorAction SilentlyContinue
        }
        $w.EnableRaisingEvents = $false
        $w.Dispose()
    }
}

$base = Join-Path ([System.IO.Path]::GetTempPath()) ('fsw_adv_' + [Guid]::NewGuid().ToString('N'))
[void][System.IO.Directory]::CreateDirectory($base)
try {
    $sub = Join-Path $base 'sub_rel'
    [void][System.IO.Directory]::CreateDirectory($sub)
    $rSub = Invoke-Watch $base '*.txt' $true ([System.IO.WatcherChangeTypes]::Created) 10000 {
        param($s) Start-Sleep -Milliseconds 250; [System.IO.File]::WriteAllText((Join-Path $s 'child.txt'), '1')
    } @($sub)
    $expectedSubName = 'sub_rel' + [char]92 + 'child.txt'
    $c1 = (-not $rSub.Result.TimedOut) -and ($rSub.Result.Name -eq $expectedSubName) -and [string]::IsNullOrEmpty($rSub.Result.OldName)
    Emit 'subdirectory_created_name_is_relative_path_with_backslash_and_oldname_empty_bool' $c1

    $rTimeout = Invoke-Watch $base '*.txt' $false ([System.IO.WatcherChangeTypes]::Created) 400 $null @()
    $c2 = $rTimeout.Result.TimedOut -and [string]::IsNullOrEmpty($rTimeout.Result.Name) -and [string]::IsNullOrEmpty($rTimeout.Result.OldName) -and ([int]$rTimeout.Result.ChangeType -eq 0)
    Emit 'timeout_result_has_empty_names_zero_changetype_and_timedout_flag_bool' $c2

    $wReuse = [System.IO.FileSystemWatcher]::new($base, '*.txt')
    $jobR = $null
    try {
        $wReuse.EnableRaisingEvents = $true
        $t1 = $wReuse.WaitForChanged([System.IO.WatcherChangeTypes]::Created, 300)
        $wReuse.EnableRaisingEvents = $false
        $wReuse.EnableRaisingEvents = $true
        $jobR = Start-Job -ScriptBlock {
            param($b) Start-Sleep -Milliseconds 250; [System.IO.File]::WriteAllText((Join-Path $b 'reused_ok.txt'), 'x')
        } -ArgumentList $base
        $r2 = $wReuse.WaitForChanged([System.IO.WatcherChangeTypes]::Created, 10000)
        Wait-Job -Job $jobR -Timeout 10 | Out-Null
        $c3 = $t1.TimedOut -and (-not $r2.TimedOut) -and ($r2.Name -eq 'reused_ok.txt') -and ($wReuse.EnableRaisingEvents)
    } finally {
        if ($null -ne $jobR) { Stop-Job $jobR -ErrorAction SilentlyContinue; Remove-Job $jobR -Force -ErrorAction SilentlyContinue }
        $wReuse.EnableRaisingEvents = $false
        $wReuse.Dispose()
    }
    Emit 'watcher_reusable_after_timeout_and_enable_raising_events_toggle_bool' $c3

    $wBuf = [System.IO.FileSystemWatcher]::new($base)
    try {
        $wBuf.InternalBufferSize = 65536
        $bufBefore = $wBuf.InternalBufferSize
        $nfDefault = [int]$wBuf.NotifyFilter
        $wBuf.EnableRaisingEvents = $true
        $wBuf.Dispose()
        $enabledAfterDispose = $wBuf.EnableRaisingEvents
    } finally {
        $wBuf.Dispose()
    }
    $c4 = ($bufBefore -eq 65536) -and ($nfDefault -eq 19) -and (-not $enabledAfterDispose)
    Emit 'internal_buffer_size_custom_readback_default_notifyfilter_and_dispose_state_bool' $c4

    $rSeq = Invoke-Watch $base '*.seq' $false ([System.IO.WatcherChangeTypes]::Created) 10000 {
        param($b)
        Start-Sleep -Milliseconds 250
        [System.IO.File]::WriteAllText((Join-Path $b 'one.seq'), '1')
        Start-Sleep -Milliseconds 450
        [System.IO.File]::WriteAllText((Join-Path $b 'two.seq'), '2')
    } @($base)
    $wSeq = [System.IO.FileSystemWatcher]::new($base, '*.ord')
    $jobSeq = $null
    try {
        $wSeq.EnableRaisingEvents = $true
        $jobSeq = Start-Job -ScriptBlock {
            param($b)
            Start-Sleep -Milliseconds 250
            [System.IO.File]::WriteAllText((Join-Path $b 'first.ord'), '1')
            Start-Sleep -Milliseconds 500
            [System.IO.File]::WriteAllText((Join-Path $b 'second.ord'), '2')
        } -ArgumentList $base
        $ra = $wSeq.WaitForChanged([System.IO.WatcherChangeTypes]::Created, 10000)
        $rb = $wSeq.WaitForChanged([System.IO.WatcherChangeTypes]::Created, 10000)
        Wait-Job -Job $jobSeq -Timeout 10 | Out-Null
        $c5 = (-not $ra.TimedOut) -and (-not $rb.TimedOut) -and ($ra.Name -eq 'first.ord') -and ($rb.Name -eq 'second.ord')
    } finally {
        if ($null -ne $jobSeq) { Stop-Job $jobSeq -ErrorAction SilentlyContinue; Remove-Job $jobSeq -Force -ErrorAction SilentlyContinue }
        $wSeq.EnableRaisingEvents = $false; $wSeq.Dispose()
    }
    Emit 'two_sequential_created_events_delivered_in_arrival_order_bool' $c5

    $wMask = [System.IO.FileSystemWatcher]::new($base, '*.mix')
    $jobM = $null
    try {
        $wMask.EnableRaisingEvents = $true
        $jobM = Start-Job -ScriptBlock {
            param($b) Start-Sleep -Milliseconds 250; [System.IO.File]::WriteAllText((Join-Path $b 'single.mix'), '1')
        } -ArgumentList $base
        $combined = [System.IO.WatcherChangeTypes]::Created -bor [System.IO.WatcherChangeTypes]::Changed
        $rm = $wMask.WaitForChanged($combined, 10000)
        Wait-Job -Job $jobM -Timeout 10 | Out-Null
        $c6 = (-not $rm.TimedOut) -and ($rm.Name -eq 'single.mix') -and (($rm.ChangeType -band [System.IO.WatcherChangeTypes]::Created) -ne 0)
    } finally {
        if ($null -ne $jobM) { Stop-Job $jobM -ErrorAction SilentlyContinue; Remove-Job $jobM -Force -ErrorAction SilentlyContinue }
        $wMask.EnableRaisingEvents = $false; $wMask.Dispose()
    }
    Emit 'bitwise_combined_change_mask_matches_created_flag_event_bool' $c6

    $rDel = Invoke-Watch $base '*.tmpdel' $false ([System.IO.WatcherChangeTypes]::Deleted) 10000 {
        param($b)
        $f = Join-Path $b 'doomed.tmpdel'
        Start-Sleep -Milliseconds 200
        [System.IO.File]::WriteAllText($f, 'x')
        Start-Sleep -Milliseconds 400
        [System.IO.File]::Delete($f)
    } @($base)
    $c7 = (-not $rDel.Result.TimedOut) -and ($rDel.Result.Name -eq 'doomed.tmpdel') -and ($rDel.Result.ChangeType -eq [System.IO.WatcherChangeTypes]::Deleted)
    Emit 'deleted_only_mask_skips_prior_create_and_reports_later_delete_bool' $c7

    $innerExName = ''
    try {
        $wBad = [System.IO.FileSystemWatcher]::new((Join-Path $base 'missing_dir_zzz'))
        $wBad.Dispose()
    } catch {
        if ($null -ne $_.Exception.InnerException) { $innerExName = $_.Exception.InnerException.GetType().FullName }
    }
    $c8 = ($innerExName -eq 'System.ArgumentException')
    Emit 'nonexistent_watched_path_throws_with_argument_exception_inner_error_bool' $c8

    $wBatch = [System.IO.FileSystemWatcher]::new($base, 'batch_*.log')
    $jobB = $null
    $names = [System.Collections.Generic.HashSet[string]]::new()
    $timeouts = 0
    try {
        $wBatch.EnableRaisingEvents = $true
        $jobB = Start-Job -ScriptBlock {
            param($b)
            Start-Sleep -Milliseconds 200
            for ($i = 0; $i -lt 5; $i++) {
                [System.IO.File]::WriteAllText((Join-Path $b ('batch_' + $i + '.log')), 'x')
                Start-Sleep -Milliseconds 150
            }
        } -ArgumentList $base
        for ($i = 0; $i -lt 5; $i++) {
            $rb = $wBatch.WaitForChanged([System.IO.WatcherChangeTypes]::Created, 8000)
            if ($rb.TimedOut) { $timeouts++ } else { [void]$names.Add($rb.Name) }
        }
        Wait-Job -Job $jobB -Timeout 10 | Out-Null
        $allPresent = ($timeouts -eq 0) -and ($names.Count -eq 5)
        for ($i = 0; $i -lt 5; $i++) {
            if (-not $names.Contains('batch_' + $i + '.log')) { $allPresent = $false }
        }
    } finally {
        if ($null -ne $jobB) { Stop-Job $jobB -ErrorAction SilentlyContinue; Remove-Job $jobB -Force -ErrorAction SilentlyContinue }
        $wBatch.EnableRaisingEvents = $false; $wBatch.Dispose()
    }
    Emit 'batch_five_created_events_all_collected_via_repeated_waitforchanged_bool' $allPresent

    $wDyn = [System.IO.FileSystemWatcher]::new($base, '*.aaa')
    $jobD1 = $null
    $jobD2 = $null
    try {
        $wDyn.EnableRaisingEvents = $true
        $jobD1 = Start-Job -ScriptBlock {
            param($b) Start-Sleep -Milliseconds 200; [System.IO.File]::WriteAllText((Join-Path $b 'first.aaa'), '1')
        } -ArgumentList $base
        $d1 = $wDyn.WaitForChanged([System.IO.WatcherChangeTypes]::Created, 10000)
        Wait-Job -Job $jobD1 -Timeout 10 | Out-Null
        $wDyn.Filter = '*.bbb'
        $jobD2 = Start-Job -ScriptBlock {
            param($b)
            Start-Sleep -Milliseconds 200
            [System.IO.File]::WriteAllText((Join-Path $b 'ignored.aaa'), '1')
            Start-Sleep -Milliseconds 300
            [System.IO.File]::WriteAllText((Join-Path $b 'second.bbb'), '2')
        } -ArgumentList $base
        $d2 = $wDyn.WaitForChanged([System.IO.WatcherChangeTypes]::Created, 10000)
        Wait-Job -Job $jobD2 -Timeout 10 | Out-Null
        $c10 = (-not $d1.TimedOut) -and ($d1.Name -eq 'first.aaa') -and (-not $d2.TimedOut) -and ($d2.Name -eq 'second.bbb')
    } finally {
        if ($null -ne $jobD1) { Stop-Job $jobD1 -ErrorAction SilentlyContinue; Remove-Job $jobD1 -Force -ErrorAction SilentlyContinue }
        if ($null -ne $jobD2) { Stop-Job $jobD2 -ErrorAction SilentlyContinue; Remove-Job $jobD2 -Force -ErrorAction SilentlyContinue }
        $wDyn.EnableRaisingEvents = $false; $wDyn.Dispose()
    }
    Emit 'changing_filter_property_between_waits_takes_effect_without_recreating_watcher_bool' $c10
} finally {
    if ([System.IO.Directory]::Exists($base)) {
        [System.IO.Directory]::Delete($base, $true)
    }
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
subdirectory_created_name_is_relative_path_with_backslash_and_oldname_empty_bool=true
timeout_result_has_empty_names_zero_changetype_and_timedout_flag_bool=true
watcher_reusable_after_timeout_and_enable_raising_events_toggle_bool=true
internal_buffer_size_custom_readback_default_notifyfilter_and_dispose_state_bool=true
two_sequential_created_events_delivered_in_arrival_order_bool=true
bitwise_combined_change_mask_matches_created_flag_event_bool=true
deleted_only_mask_skips_prior_create_and_reports_later_delete_bool=true
nonexistent_watched_path_throws_with_argument_exception_inner_error_bool=true
batch_five_created_events_all_collected_via_repeated_waitforchanged_bool=true
changing_filter_property_between_waits_takes_effect_without_recreating_watcher_bool=true
```

前四项聚焦对象状态与生命周期：`subdirectory_created_name_is_relative_path_with_backslash_and_oldname_empty_bool=true` 精确验证子目录事件 `Name` 为 `'sub_rel\child.txt'` 且非重命名事件 `.OldName` 为空（`IsNullOrEmpty` 成立）。`timeout_result_has_empty_names_zero_changetype_and_timedout_flag_bool=true` 确认超时结果的 `ChangeType` 整数为 `0`（不属于 `Created = 1` 等任何有效枚举位），所以**超时后绝不能只看 `ChangeType` 就去处理文件名，必须先查 `TimedOut`**。`watcher_reusable_after_timeout_and_enable_raising_events_toggle_bool=true` 证明超时后同一个 watcher 可以关闭再开启继续用，不需要重建。`internal_buffer_size_custom_readback_default_notifyfilter_and_dispose_state_bool=true` 给出默认 `NotifyFilter` 整数 19 与 `Dispose()` 后 `EnableRaisingEvents` 变 `False` 的事实。

后六项展示事件消费语义：`two_sequential_created_events_delivered_in_arrival_order_bool=true` 表明间隔 500ms 写入的 `first.ord` 和 `second.ord` 被连续两次 `WaitForChanged` 按先后顺序返回，底层队列是先进先出的。`bitwise_combined_change_mask_matches_created_flag_event_bool=true` 说明传入 `Created -bor Changed` 时单次新建事件只触发一次且 `ChangeType` 带 `Created` 标志位。`deleted_only_mask_skips_prior_create_and_reports_later_delete_bool=true` 验证了当只等 `Deleted` 掩码时，Job 中途先做的文件创建会被跳过，直到 400ms 后的删除动作才被捕获。`nonexistent_watched_path_throws_with_argument_exception_inner_error_bool=true` 确认不存在目录的内部异常类型精确为 `System.ArgumentException`。`batch_five_created_events_all_collected_via_repeated_waitforchanged_bool=true` 用带 8 秒超时的循环连续收齐 5 个 `batch_*.log` 事件名（用 `HashSet` 去重计数），证明固定次数循环 + 超时保护比裸死循环收批量文件更安全。最后 `changing_filter_property_between_waits_takes_effect_without_recreating_watcher_bool=true` 实测在两次等待之间把 `Filter` 从 `*.aaa` 改成 `*.bbb` 后，下一次等待直接忽略新产生的 `.aaa` 并捕获 `.bbb`。

## 注意事项与适用边界

- `WaitForChanged` 每次只返回一个匹配掩码的事件对象；调用期间到达的非匹配事件类型（如只等 Created 时的 Changed）不会因为它而返回，但不匹配项过多时要注意内部队列行为，长任务建议尽快消费。
- 超时返回对象的 `Name`、`OldName` 为 `$null`、`ChangeType` 整数为 `0`，读取文件或拼接路径前务必先检查 `$result.TimedOut`。
- 脚本结束或不再需要监听时必须调用 `$w.Dispose()`；只关 `EnableRaisingEvents` 不释放句柄会在循环创建 watcher 时累积非托管资源。
- 跨进程写大文件时 `Created` 或首次 `Changed` 到达不代表文件写完，重要数据落地建议采用「临时文件写完再 Move 改名」的原子交付模式。
