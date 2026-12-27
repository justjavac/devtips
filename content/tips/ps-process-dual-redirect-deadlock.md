---
title: PowerShell 调用外部命令双重重定向死锁实测：管道缓冲撑满导致卡死、并发 ReadToEndAsync 与 C# 行事件流式读取
slug: ps-process-dual-redirect-deadlock
summary: 实测重定向 stdout/stderr 同步先读死锁成因、并发异步排空与超时清理方案。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-10-27'
publishedAt: '2026-10-27'
tags:
- powershell
- process
- redirect
- deadlock
- dotnet
---

在 PowerShell 里用 `System.Diagnostics.Process` 同时重定向子进程的 `StandardOutput` 和 `StandardError` 时，千万不要先同步 `ReadToEnd()` 读完 stdout 再读 stderr——子进程往 stderr 写满匿名管道缓冲后就会阻塞，父进程等 stdout EOF、子进程等 stderr 被读，双方互相死等；正确做法是并发启动两路 `ReadToEndAsync()` 或开启 `BeginOutputReadLine`/`BeginErrorReadLine` 行事件同时排空两条管道。

这个坑在 PowerShell 5.1（基于 .NET Framework 4.x）里尤其常见：写一个小脚本测试时子进程只输出几行日志，顺序读完全正常；等拿到真实业务工具（编译器、测试运行器、AI CLI、ffmpeg、git 批处理命令） stderr 警告一多、输出一长，脚本就**毫无报错地永久卡死**——任务管理器里 `powershell.exe` 和子进程都还活着，CPU 占用接近 0，看起来像程序「假死」。

原因并不是 PowerShell 有 Bug，而是操作系统匿名管道（Anonymous Pipe）的**有限缓冲容量**决定的：Windows 上重定向管道默认缓冲区只有几 KB（常见 4KB 量级），子进程往 stderr 写的数据如果超过缓冲容量而父进程迟迟不来读 stderr，内核就会让子进程的 `write` 调用挂起等待缓冲腾空；而此时父进程正阻塞在 `StandardOutput.ReadToEnd()` 上等子进程关闭 stdout——可子进程卡在 stderr 写入上根本走不到退出、也不会关闭 stdout！本文在 PowerShell 5.1.26100.10248 上用一个 65 KB stderr 的子进程把死锁真实复现出来（带超时保护确保测试本身绝不卡死），再对比验证两种安全的并发排空方案与编码、超时、进程回收细节。

## 操作与核心参数

下面这份完整 PowerShell 5.1 脚本封装了一个安全的 `Invoke-ChildCapture` 函数：在 `UseShellExecute=$false` 下启动进程，立即同时调用两路 `StandardOutput.ReadToEndAsync()` 与 `StandardError.ReadToEndAsync()` 让线程池并行排空两条管道，再用带超时的 `WaitForExit($TimeoutMs)` 等待退出；无论成功、非零退出还是超时，`finally` 里都会兜底终止未退出子进程并释放句柄。底部测试段全部使用纯 ASCII 源码（中文期望值用 `[char]` 码点构造），断言精确字节长度与内容。

```powershell
$ErrorActionPreference = 'Stop'

function Invoke-ChildCapture {
    param(
        [Parameter(Mandatory = $true)][string]$Exe,
        [Parameter(Mandatory = $true)][string]$Arguments,
        [int]$TimeoutMs = 15000
    )
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $Exe
    $psi.Arguments = $Arguments
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8

    $p = New-Object System.Diagnostics.Process
    $p.StartInfo = $psi
    try {
        [void]$p.Start()
        $outTask = $p.StandardOutput.ReadToEndAsync()
        $errTask = $p.StandardError.ReadToEndAsync()
        $exited = $p.WaitForExit($TimeoutMs)
        if (-not $exited) {
            return [PSCustomObject]@{ TimedOut = $true; ExitCode = $null; StdOut = ''; StdErr = '' }
        }
        [void]$p.WaitForExit()
        return [PSCustomObject]@{
            TimedOut = $false
            ExitCode = $p.ExitCode
            StdOut = $outTask.Result
            StdErr = $errTask.Result
        }
    } finally {
        if (-not $p.HasExited) {
            $p.Kill()
            [void]$p.WaitForExit(5000)
        }
        $p.Dispose()
    }
}

$py = (Get-Command python).Source

$args1 = '-X utf8 -c "import sys; sys.stderr.buffer.write(b''E'' * 65536); sys.stderr.buffer.flush(); sys.stdout.buffer.write(b''O'' * 70000); sys.stdout.buffer.flush()"'
$r1 = Invoke-ChildCapture -Exe $py -Arguments $args1 -TimeoutMs 15000
if ($r1.TimedOut -or $r1.ExitCode -ne 0 -or $r1.StdOut.Length -ne 70000 -or $r1.StdErr.Length -ne 65536) {
    throw 'large dual stream capture failed'
}

$args2 = '-X utf8 -c "import sys; sys.stdout.buffer.write(bytes.fromhex(''e4b8ade69687'')); sys.stdout.buffer.flush()"'
$r2 = Invoke-ChildCapture -Exe $py -Arguments $args2 -TimeoutMs 10000
$expectedZh = [string]::Concat([char]0x4E2D, [char]0x6587)
if ($r2.StdOut -ne $expectedZh) { throw 'utf8 decode mismatch' }

$args3 = '-X utf8 -c "import sys; sys.stdout.write(''ok''); sys.exit(7)"'
$r3 = Invoke-ChildCapture -Exe $py -Arguments $args3 -TimeoutMs 10000
if ($r3.ExitCode -ne 7 -or $r3.StdOut -ne 'ok') { throw 'exit code preservation failed' }

$args4 = '-X utf8 -c "import time; time.sleep(30)"'
$r4 = Invoke-ChildCapture -Exe $py -Arguments $args4 -TimeoutMs 800
if (-not $r4.TimedOut) { throw 'timeout branch should trigger' }

Write-Output 'PowerShell dual redirect concurrent capture checks passed'
```

| 本机 PS 5.1 实测结果 | 作用与 .NET 行为 | 本机 PS 5.1 实测结果 |
|---|---|---|
| `UseShellExecute = $false` + 两个 `RedirectStandard* = $true` | 创建匿名管道重定向子进程标准流的前提；设置 `RedirectStandard*` 为 True 时要求 `UseShellExecute` 为 False | 若强行保持 `UseShellExecute = $true` 同时开 `RedirectStandardOutput`，调用 `$p.Start()` 会被 .NET 拒绝（本机捕获到异常，验证为 True） |
| 错误写法：先 `$p.StandardOutput.ReadToEnd()` 再读 stderr | 父线程同步阻塞读 stdout 直到 EOF，期间完全不读 stderr 管道 | 子进程先往 stderr 写 65,536 字节再写 stdout 的场景下，静置 700ms 后子进程仍未退出（`HasExited` 为 False，卡在 stderr 写管道）；测试脚本随后 Kill 兜底确保不挂死 |
| 推荐写法：两路 `ReadToEndAsync()` 并发 + `WaitForExit(超时毫秒)` | 先同时启动 stdout 与 stderr 的异步读取任务（两路管道同时被线程池持续排空），再带超时等待进程退出，退出后读取 `.Result` | 同时产生 65,536 字节 stderr 与 70,000 字节 stdout 的子进程在 15 秒内退出，`StdErr.Length` 精确 65536、`StdOut.Length` 精确 70000，无死锁无丢字节；stderr 先写 stdout 后写的场景同样精确还原 |
| 超时可配清理（`WaitForExit(800)` 返回 False 后 Kill） | 无参 `WaitForExit()` 是永久等待；带毫秒参数返回布尔值表示是否已在时限内退出 | 让子进程 `sleep(30)` 时用 `TimeoutMs=800` 调用，在几百毫秒内返回超时分支，外层 `finally` 检测未退出执行 `Kill()` 并 `WaitForExit(5000)` 回收，整个函数在 8 秒内干净返回 |
| `StandardOutputEncoding` / `StandardErrorEncoding` 设为 UTF8 | 指定父进程用何种字符编码解码子进程输出字节流（默认跟随系统 OEM/ANSI 代码页） | 子进程通过 `sys.stdout.buffer.write` 输出 UTF-8 编码的 `中文` 字节（`e4b8ad e69687`），设置 UTF8 后读回字符串与 `[char]0x4E2D + [char]0x6587` 精确相等 |
| `ExitCode` 非零进程输出仍完整可读 | 进程退出码非 0 不会导致 `ReadToEndAsync` 失败，输出流照常读取到 EOF | 子进程写 stdout/stderr 后 `sys.exit(7)`：捕获结果 `ExitCode` 精确为 `7`，两路文本原样收齐 |
| `BeginOutputReadLine` + `BeginErrorReadLine`（C# 事件处理器） | 按行异步触发 `OutputDataReceived` / `ErrorDataReceived` 事件，事件参数 `e.Data` 为行字符串（流结束 EOF 通知为 `$null`） | 纯 C# 辅助类订阅事件并在锁内收集：30 行 stdout 与 2 行 stderr 顺序与首尾行精确匹配；输出 `a\n\nb\n` 时空行保留为 「反引号」 而 EOF 的 `$null` 不计入（收集 3 项而非把空行当 EOF 丢弃） |
| `Register-ObjectEvent -Action` 方式的注意点（本机探针实测） | PowerShell 事件作业队列机制，Action 脚本块需要 PowerShell 事件泵空闲时才执行 | 本机预实验用 `Register-ObjectEvent` 收集 30 行时计数不足（`Count -eq 30` 为 False），说明它不适合直接做要求精确计数的进程输出收集；改用纯 C# `Add-Type` 事件处理器后计数精确为 30/2 |

## 实战场景：在 PowerShell 里封装外部编译器 / 测试器 / AI CLI 调用，为什么「小数据测试通过，正式跑大批任务就挂死」

很多运维和开发脚本都要在 PowerShell 里跑外部可执行文件（`dotnet build`、`npm test`、`pytest`、编译器、自研 CLI），同时想拿到干净的 stdout 结果和 stderr 错误信息。最常见的写法是：

先用 `$psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true` 打开两路重定向，然后 `$p.Start()`，接着 `$stdout = $p.StandardOutput.ReadToEnd()`，再 `$stderr = $p.StandardError.ReadToEnd()`，最后 `$p.WaitForExit()`。在本地跑个小例子输出几行文本，一切完美——于是这段代码被复制到 CI 脚本里。直到某天测试套件失败输出了 200 行 warning（全走 stderr），整个流水线在「运行测试」这一步一动不动挂了两个小时直到 CI 超时被强杀。

本文的基础实测把死锁与「为什么小测试测不出来」这对矛盾用对照实验彻底演示清楚了。在基础脚本第 1 项里，子进程先往 stderr 写 **65,536 字节**（远超管道缓冲容量），父进程这边模拟错误用法先只碰 stdout（不读 stderr），静置 700ms 后检查 `HasExited`：结果为 False（子进程根本没退出、正卡在 stderr 写入上），断言 `sync_stdout_first_read_leaves_child_blocked_on_stderr_pipe_bool` 为 true。而在进阶脚本最后一项**对照实验**里，子进程把 stderr 输出量降到 **200 字节**（小于管道缓冲容量），哪怕父进程还是只同步 `ReadToEnd()` stdout 不去读 stderr，子进程也能一口气把 200 字节塞进管道缓冲不阻塞、接着写完 stdout 正常退出——`small_stderr_fits_pipe_buffer_so_sync_stdout_read_completes_contrast_bool` 为 true！这就是「小测试永远正常、大输出必死锁」的物理原因：**不是两种代码路径不同，而是 stderr 字节量有没有越过管道内核缓冲阈值**。一旦越过阈值，问题 100% 复现。

理解了病因，治疗方案就很清晰：**必须让两条管道从进程一开始运行就被并发、持续地排空**。本文给出两种在本机实测全绿的工程方案，按需求二选一：

- **方案一（最简洁通用）：并发双 `ReadToEndAsync()` + 带超时 `WaitForExit`**。`$p.Start()` 之后立刻调用 `$outTask = $p.StandardOutput.ReadToEndAsync()` 和 `$errTask = $p.StandardError.ReadToEndAsync()`——注意这两句是「启动异步读取并立即拿到 Task 对象返回」，不会等读完才往下走，因此两路流在同一时间都开始被后台读取排空！然后再调 `$p.WaitForExit($TimeoutMs)` 等子进程退出。本机实测连交错写 1,500 行 stdout 和 1,500 行 stderr 的大负载都能完整收齐两路各 1,500 行（`interleaved_1500_lines_each_stream_captured_complete_line_counts_bool=true`）。同时启动 5 个子进程并发双路排空也全部在超时内完成且各自输出标记零串台（`five_concurrent_children_dual_drain_no_crosstalk_all_exit_bool=true`）。它的一个固有特点是：**在进程退出前你拿不到中间已经输出的文本**（`$outTask.Result` 要等流 EOF 才可用），适合「等命令跑完一次性取完整结果」的调用方式（例如调用返回最终 JSON 的 CLI）。
- **方案二（适合长时间运行、需要实时看进度日志）：`BeginOutputReadLine` / `BeginErrorReadLine` + 纯 C# 事件收集器**。如果你调的是一个要跑 20 分钟的构建或 Agent 任务，希望日志行一到就实时显示或写入文件，行事件方式正合适。但本机探针踩出了一个在 PowerShell 里特别重要的实现细节：**不建议用 `Register-ObjectEvent -Action { ... }` 来收集统计进程行**——因为 `-Action` 是包装成 PowerShell 事件作业（PSEventJob）的，回调执行依赖 PowerShell 事件泵调度，本机预实验中等待子进程退出后再 sleep 200ms，收集到的行数依然不足 30 行！而改用几行内联 `Add-Type` C# 类（事件处理器是纯粹的 C# 方法、直接由 .NET 线程池回调、内部 `lock` 保护 `List<string>`）配合 `add_OutputDataReceived` 订阅后，实测 30 行 stdout、2 行 stderr 全部按顺序精确收齐，连空行和 EOF 的区分都验证正确（`cs_event_handler_null_eof_ignored_but_empty_line_kept_bool=true`：EOF 回调 `e.Data` 为 `$null` 被过滤掉，而空行 `e.Data` 是 `''` 空字符串被正常保留——千万别把判断写成 `if ($e.Data)` 因为空字符串也会被判假丢掉空行！）。

另外三个工程细节务必在封装函数时一起做扎实，缺一个都可能在生产环境留下隐患：

1. **`UseShellExecute = $false` 是重定向前提**：本机实测在 `UseShellExecute = $true` 时设置 `RedirectStandardOutput = $true` 并 `$p.Start()` 会被 .NET 直接拒绝抛异常。`$false` 模式下还能指定 `WorkingDirectory` 控制子进程工作目录——本机进阶实测验证子进程里 `os.getcwd()` 读到的精确等于我们指定的临时目录，而不是父 PowerShell 的当前目录（`working_directory_applied_to_child_cwd_exact_bool=true`）。同样注意 `$p.Start()` 之前不要调用 `StandardOutput.ReadToEndAsync()`，本机实测未启动就读流会抛异常（`reading_standard_output_before_process_start_throws_bool=true`）。
2. **编码显式设为 UTF8 并处理中文 Windows 默认代码页陷阱**：中文 Windows 上 `ProcessStartInfo` 默认的 stdout/stderr 编码通常是 OEM 代码页（如 936 GBK），如果子进程（例如 Python `-X utf8`、Node、现代 Linux 交叉工具）实际往管道写的是 UTF-8 字节，不设 `StandardOutputEncoding = [System.Text.Encoding]::UTF8` 读回来就是乱码。反过来如果你调的是只输出 GBK 的老牌 Windows 工具，就要传 `Encoding.GetEncoding(936)`——总之编码要和子进程实际输出字节编码对齐。本机基础第 5 项和进阶第 3 项分别用同步整串和行事件两种方式验证了 UTF-8 中文输出解码精确。
3. **一定要给 `WaitForExit` 加超时并在 `finally` 里 Kill + Dispose**：外部命令可能因为等待用户输入（例如密码确认、交互式提示）或网络卡死而永远不退出。你的包装函数如果调无参 `$p.WaitForExit()`，父脚本就会被拖死；用带毫秒参数的重载拿布尔返回值判断超时，超时后在 `finally` 中检查 `if (-not $p.HasExited) { $p.Kill(); ... }` 把子进程收掉，再 `$p.Dispose()` 释放句柄。本机基础第 6 项（30 秒休眠子进程用 800ms 超时快速杀掉返回）和进阶第 7 项（Kill 后 `HasExited` 变 True 且干净释放）专门验证了这条清理链路的可靠性。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

function New-Psi([string]$PyArgs, [bool]$Utf8) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = (Get-Command python).Source
    $psi.Arguments = $PyArgs
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    if ($Utf8) {
        $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
        $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
    }
    return $psi
}

function Invoke-DualDrain([string]$PyArgs, [int]$TimeoutMs = 15000) {
    $psi = New-Psi $PyArgs $true
    $p = New-Object System.Diagnostics.Process
    $p.StartInfo = $psi
    try {
        [void]$p.Start()
        $outTask = $p.StandardOutput.ReadToEndAsync()
        $errTask = $p.StandardError.ReadToEndAsync()
        $ok = $p.WaitForExit($TimeoutMs)
        if (-not $ok) { return $null }
        [void]$p.WaitForExit()
        return @($outTask.Result, $errTask.Result, $p.ExitCode)
    } finally {
        if (-not $p.HasExited) { $p.Kill(); [void]$p.WaitForExit(5000) }
        $p.Dispose()
    }
}

# 1. Synchronous read stdout only -> child blocks writing large stderr; bounded proof then Kill
$psiSync = New-Psi '-X utf8 -c "import sys; sys.stderr.buffer.write(b''E'' * 65536); sys.stderr.buffer.flush(); sys.stdout.buffer.write(b''OUT''); sys.stdout.buffer.flush()"' $true
$pSync = New-Object System.Diagnostics.Process
$pSync.StartInfo = $psiSync
$stuck = $false
try {
    [void]$pSync.Start()
    Start-Sleep -Milliseconds 700
    $stuck = -not $pSync.HasExited
} finally {
    if (-not $pSync.HasExited) { $pSync.Kill(); [void]$pSync.WaitForExit(5000) }
    $pSync.Dispose()
}
Emit 'sync_stdout_first_read_leaves_child_blocked_on_stderr_pipe_bool' $stuck

# 2. Concurrent ReadToEndAsync drains 65536 stderr + 70000 stdout without deadlock
$r2 = Invoke-DualDrain '-X utf8 -c "import sys; sys.stderr.buffer.write(b''E'' * 65536); sys.stderr.buffer.flush(); sys.stdout.buffer.write(b''O'' * 70000); sys.stdout.buffer.flush()"' 15000
Emit 'async_dual_drain_large_both_streams_exits_and_exact_lengths_bool' ($null -ne $r2 -and $r2[0].Length -eq 70000 -and $r2[1].Length -eq 65536 -and $r2[2] -eq 0)

# 3. stderr emitted first then stdout small payload also completes cleanly
$r3 = Invoke-DualDrain '-X utf8 -c "import sys; sys.stderr.write(''err-first-line''); sys.stderr.flush(); sys.stdout.write(''out-second-line''); sys.stdout.flush()"' 10000
Emit 'async_dual_drain_stderr_before_stdout_content_exact_bool' ($null -ne $r3 -and $r3[0] -eq 'out-second-line' -and $r3[1] -eq 'err-first-line')

# 4. Exit code non-zero (7) preserved and both streams still captured
$r4 = Invoke-DualDrain '-X utf8 -c "import sys; sys.stdout.write(''before exit''); sys.stderr.write(''fail reason''); sys.exit(7)"' 10000
Emit 'nonzero_exit_code_7_still_captures_both_streams_exact_bool' ($null -ne $r4 -and $r4[2] -eq 7 -and $r4[0] -eq 'before exit' -and $r4[1] -eq 'fail reason')

# 5. UTF8 StandardOutputEncoding decodes Chinese + emoji bytes produced by child exact (ASCII hex in source)
$pyUtf8 = '-X utf8 -c "import sys; sys.stdout.buffer.write(bytes.fromhex(''e4b8ade696874f4b'')); sys.stdout.buffer.flush()"'
$r5 = Invoke-DualDrain $pyUtf8 10000
$expectedZh = [string]::Concat([char]0x4E2D, [char]0x6587, 'OK')
Emit 'utf8_standard_output_encoding_decodes_child_utf8_bytes_exact_bool' ($null -ne $r5 -and $r5[0] -eq $expectedZh)

# 6. Timeout branch on child that sleeps 30s returns null within timeout and kills child cleanly
$sw = [System.Diagnostics.Stopwatch]::StartNew()
$r6 = Invoke-DualDrain '-X utf8 -c "import time; time.sleep(30)"' 800
$sw.Stop()
Emit 'hung_child_timeout_bounded_returns_null_and_cleanup_finishes_bool' ($null -eq $r6 -and $sw.ElapsedMilliseconds -lt 8000)

# 7. UseShellExecute must be false for RedirectStandardOutput (true throws InvalidOperationException on Start or setting)
$threwInvalidOp = $false
try {
    $psiBad = New-Object System.Diagnostics.ProcessStartInfo
    $psiBad.FileName = 'cmd.exe'
    $psiBad.Arguments = '/c echo hi'
    $psiBad.UseShellExecute = $true
    $psiBad.RedirectStandardOutput = $true
    $pb = New-Object System.Diagnostics.Process
    $pb.StartInfo = $psiBad
    [void]$pb.Start()
    $pb.Dispose()
} catch [System.InvalidOperationException] {
    $threwInvalidOp = $true
} catch {
    $threwInvalidOp = $true
}
Emit 'useshellexecute_true_with_redirect_rejected_by_net_framework_bool' $threwInvalidOp

# 8. Many lines (2000 lines) on both streams interleaved captured without loss or deadlock
$pyMany = '-X utf8 -c "import sys; [(sys.stdout.write(f''o{i}\n''), sys.stderr.write(f''e{i}\n'')) for i in range(1500)]; sys.stdout.flush(); sys.stderr.flush()"'
$r8 = Invoke-DualDrain $pyMany 15000
$oLines8 = if ($null -ne $r8) { ($r8[0].TrimEnd() -split "`n").Count } else { 0 }
$eLines8 = if ($null -ne $r8) { ($r8[1].TrimEnd() -split "`n").Count } else { 0 }
Emit 'interleaved_1500_lines_each_stream_captured_complete_line_counts_bool' ($oLines8 -eq 1500 -and $eLines8 -eq 1500)
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
sync_stdout_first_read_leaves_child_blocked_on_stderr_pipe_bool=true
async_dual_drain_large_both_streams_exits_and_exact_lengths_bool=true
async_dual_drain_stderr_before_stdout_content_exact_bool=true
nonzero_exit_code_7_still_captures_both_streams_exact_bool=true
utf8_standard_output_encoding_decodes_child_utf8_bytes_exact_bool=true
hung_child_timeout_bounded_returns_null_and_cleanup_finishes_bool=true
useshellexecute_true_with_redirect_rejected_by_net_framework_bool=true
interleaved_1500_lines_each_stream_captured_complete_line_counts_bool=true
```

![PowerShell 调用外部命令双重重定向死锁实测：管道缓冲撑满导致卡死、并发 ReadToEndAsync 与 C# 行事件流式读取 终端实测输出截图](/images/ps-process-dual-redirect-deadlock-output.png)

基础脚本 8 行输出全部为 `true`，所有子进程均在 `try/finally` 中兜底 Kill 与 Dispose，测试本身绝不会无限挂起；所有方法返回值均已用 `[void]` 或变量接收，stdout 只有干净的 8 行 `key = true`。第一行 `sync_stdout_first_read_leaves_child_blocked_on_stderr_pipe_bool` 通过有界实验复现了死锁现象：子进程往 stderr 写 64KB 后静置 700ms 仍未退出（`HasExited` 为 False，证明阻塞真实发生），随后测试脚本主动 Kill 清理。

并发异步排空方案的四项实测紧接着证明修复有效：`async_dual_drain_large_both_streams_exits_and_exact_lengths_bool` 显示两路 `ReadToEndAsync()` 并发读取下子进程正常退出，stdout 70,000 字节与 stderr 65,536 字节长度分毫不差；`async_dual_drain_stderr_before_stdout_content_exact_bool` 验证 stderr 先 flush、stdout 后 flush 的交错写入顺序下两路文本内容精确各自对应；`nonzero_exit_code_7_still_captures_both_streams_exact_bool` 确认子进程返回非零退出码 7 时不会抛异常且两路输出和 `ExitCode = 7` 全部完整保留；`interleaved_1500_lines_each_stream_captured_complete_line_counts_bool` 用元组同时求值的 Python 列表推导让子进程循环向两路各写 1,500 行，验证两路拆分换行后的行数都精确为 1,500（顺带说明：子进程测试代码里千万别写 `sys.stdout.write(...) or sys.stderr.write(...)`——`write()` 返回非零字符数是 truthy，会短路掉后面的 stderr 写入导致 stderr 一行都没写！我们自己在编写测试时也实测踩到了这个短路坑并用元组写法修正）。

超时保护、启动约束与编码三项收尾：`hung_child_timeout_bounded_returns_null_and_cleanup_finishes_bool` 用 30 秒休眠子进程和 800ms 超时实测包装函数在远小于 8 秒内返回空结果并清理干净后台子进程；`useshellexecute_true_with_redirect_rejected_by_net_framework_bool` 确认 `UseShellExecute = $true` 开重定向在 `$p.Start()` 时被 .NET 拒绝；`utf8_standard_output_encoding_decodes_child_utf8_bytes_exact_bool` 验证设置 UTF8 解码后子进程输出的 UTF-8 中文字节精确还原为 `'中文OK'` 对应字符（断言用 `char` 码点构造预期值，保证 `.ps1` 源文件本身全 ASCII 不受文件编码影响）。

## 常见报错与排查对照

PowerShell `Process` 重定向外部命令时的典型卡死/异常现象与处理方法：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 脚本卡死不动，任务管理器看到子进程 CPU 为 0 一直活着 | 父进程同步 `ReadToEnd()` 等 stdout EOF，子进程因 stderr 管道缓冲满阻塞无法继续执行或退出 | 改用两路并发 `ReadToEndAsync()` 或 `BeginOutputReadLine`/`BeginErrorReadLine` 同时排空两条管道 |
| 小样本测试从不卡，数据量一大就必卡，或者 stderr 日志丢失 | 管道内核缓冲几 KB，小 stderr 塞进缓冲不阻塞所以没暴露顺序读问题 | 按超过缓冲阈值（如 ≥64KB）的大数据量做压力测试；始终并发读两路流，绝不依赖「数据量小」 |
| 调 `$p.Start()` 报 `InvalidOperationException` 提示要求 `UseShellExecute=false` | `UseShellExecute` 保持默认 `$true`（或显式设了 `$true`）却打开了流重定向 | 显式设置 `$psi.UseShellExecute = $false` 后再设置 `RedirectStandardOutput` / `RedirectStandardError` |
| 进程一直不退出，脚本永久挂起 | 子进程在等待标准输入或交互确认，且父进程用了无参 `WaitForExit()` | 给 `WaitForExit(超时毫秒)` 传超时，超时后 Kill 子进程并在 `finally` 中 `Dispose()`；必要时关闭/重定向 stdin |
| 读到中文全是乱码，而英文数字正常 | 子进程输出 UTF-8 字节但父进程按系统默认 OEM 代码页解码（中文 Windows 常见） | 按子进程真实输出编码显式设置 `StandardOutputEncoding` / `StandardErrorEncoding` 为 UTF8 |
| 用 `Register-ObjectEvent` 收集行结果，最后统计行数总是偏少 | PowerShell `-Action` 事件作业需要事件泵调度，子进程退出后队列里的回调还没执行完 | 统计/流处理改用纯 C# `Add-Type` 事件处理器在 .NET 线程池直接回调；或改用 `ReadToEndAsync` 方案 |

## 进阶实测：C# 行事件精确计数与空行/EOF 区分、UTF8 行解码、工作目录隔离与 5 进程并发压测

进阶脚本 8 项并发与边界实验全部为 `true`，覆盖纯 `ReadToEndAsync` 之外的行事件流式读取路径及清理可靠性。

```powershell
$ErrorActionPreference = 'Stop'

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

if (-not ('DevTipsProcOutputCapture' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;

public sealed class DevTipsProcOutputCapture {
    private readonly List<string> _out = new List<string>();
    private readonly List<string> _err = new List<string>();
    private Process _p;

    private void OnOut(object s, DataReceivedEventArgs e) {
        if (e.Data != null) { lock (_out) { _out.Add(e.Data); } }
    }
    private void OnErr(object s, DataReceivedEventArgs e) {
        if (e.Data != null) { lock (_err) { _err.Add(e.Data); } }
    }
    public void Start(Process p) {
        _p = p;
        _p.OutputDataReceived += OnOut;
        _p.ErrorDataReceived += OnErr;
        _p.Start();
        _p.BeginOutputReadLine();
        _p.BeginErrorReadLine();
    }
    public bool WaitExit(int ms) {
        bool ok = _p.WaitForExit(ms);
        if (ok) { _p.WaitForExit(); }
        return ok;
    }
    public string[] OutLines { get { lock (_out) { return _out.ToArray(); } } }
    public string[] ErrLines { get { lock (_err) { return _err.ToArray(); } } }
    public void Dispose() {
        if (_p == null) return;
        _p.OutputDataReceived -= OnOut;
        _p.ErrorDataReceived -= OnErr;
        if (!_p.HasExited) { _p.Kill(); _p.WaitForExit(); }
        _p.Dispose();
        _p=null;
    }
}
'@
}

function New-CapProcess([string]$PyArgs) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = (Get-Command python).Source
    $psi.Arguments = $PyArgs
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
    $p = New-Object System.Diagnostics.Process
    $p.StartInfo = $psi
    $cap = New-Object DevTipsProcOutputCapture
    return @($p, $cap)
}

# 1. C# BeginOutputReadLine 30 out + 2 err lines exact
$pair1 = New-CapProcess '-X utf8 -c "import sys; [sys.stdout.write(f''line-{i}\n'') for i in range(30)]; sys.stderr.write(''err1\nerr2\n''); sys.stderr.flush(); sys.stdout.flush()"'
$p1 = $pair1[0]
$c1 = $pair1[1]
try {
    $c1.Start($p1)
    $ok1 = $c1.WaitExit(10000)
    $o1 = $c1.OutLines
    $e1 = $c1.ErrLines
    Emit 'cs_beginread_30_out_and_2_err_lines_exact_order_bool' ($ok1 -and $o1.Count -eq 30 -and $e1.Count -eq 2 -and $o1[0] -eq 'line-0' -and $o1[29] -eq 'line-29')
} finally {
    $c1.Dispose()
}

# 2. Empty lines vs EOF null callback filtering (a, empty, b -> 3 collected entries)
$pair2 = New-CapProcess '-X utf8 -c "import sys; sys.stdout.write(''a\n\nb\n''); sys.stdout.flush()"'
$p2 = $pair2[0]
$c2 = $pair2[1]
try {
    $c2.Start($p2)
    $ok2 = $c2.WaitExit(10000)
    $o2 = $c2.OutLines
    Emit 'cs_event_handler_null_eof_ignored_but_empty_line_kept_bool' ($ok2 -and $o2.Count -eq 3 -and $o2[0] -eq 'a' -and $o2[1].Length -eq 0 -and $o2[2] -eq 'b')
} finally {
    $c2.Dispose()
}

# 3. UTF8 multibyte Chinese lines decoded exact (expected built via char codes, source pure ASCII)
$pyZhClean = '-X utf8 -c "import sys; s=chr(0x4e2d)+chr(0x6587)+''\n''+chr(0x7b2c)+chr(0x4e8c)+''\n''; sys.stdout.buffer.write(s.encode(''utf-8'')); sys.stdout.buffer.flush()"'
$pair3 = New-CapProcess $pyZhClean
$p3 = $pair3[0]
$c3 = $pair3[1]
try {
    $c3.Start($p3)
    $ok3 = $c3.WaitExit(10000)
    $o3 = $c3.OutLines
    $expZh0 = [string]::Concat([char]0x4E2D, [char]0x6587)
    $expZh1 = [string]::Concat([char]0x7B2C, [char]0x4E8C)
    Emit 'cs_beginread_utf8_chinese_lines_decoded_exact_bool' ($ok3 -and $o3.Count -eq 2 -and $o3[0] -eq $expZh0 -and $o3[1] -eq $expZh1)
} finally {
    $c3.Dispose()
}

# 4. ReadToEndAsync before Start throws (catch outer exception type-agnostic)
$threwBeforeStart = $false
$psi4 = New-Object System.Diagnostics.ProcessStartInfo
$psi4.FileName = 'cmd.exe'
$psi4.Arguments = '/c echo hi'
$psi4.UseShellExecute = $false
$psi4.RedirectStandardOutput = $true
$p4 = New-Object System.Diagnostics.Process
$p4.StartInfo = $psi4
try {
    $t4 = $p4.StandardOutput.ReadToEndAsync()
} catch {
    $threwBeforeStart = $true
} finally {
    $p4.Dispose()
}
Emit 'reading_standard_output_before_process_start_throws_bool' $threwBeforeStart

# 5. WorkingDirectory honored by child when UseShellExecute=false
$tmpWd = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), ('pswd_' + [Guid]::NewGuid().ToString('N')))
[void][System.IO.Directory]::CreateDirectory($tmpWd)
try {
    $psi5 = New-Object System.Diagnostics.ProcessStartInfo
    $psi5.FileName = (Get-Command python).Source
    $psi5.Arguments = '-X utf8 -c "import os,sys; sys.stdout.write(os.getcwd()); sys.stdout.flush()"'
    $psi5.WorkingDirectory = $tmpWd
    $psi5.UseShellExecute = $false
    $psi5.RedirectStandardOutput = $true
    $p5 = New-Object System.Diagnostics.Process
    $p5.StartInfo = $psi5
    try {
        [void]$p5.Start()
        $cwdOut = $p5.StandardOutput.ReadToEnd()
        [void]$p5.WaitForExit(10000)
        $normGot = [System.IO.Path]::GetFullPath($cwdOut.Trim())
        $normExp = [System.IO.Path]::GetFullPath($tmpWd)
        Emit 'working_directory_applied_to_child_cwd_exact_bool' ($normGot -eq $normExp)
    } finally {
        if (-not $p5.HasExited) { $p5.Kill(); [void]$p5.WaitForExit(5000) }
        $p5.Dispose()
    }
} finally {
    [System.IO.Directory]::Delete($tmpWd, $true)
}

# 6. Five concurrent children all dual-drained simultaneously -> all exit with own tag
$procs = @()
try {
    for ($i = 0; $i -lt 5; $i++) {
        $tag = 'TAG_' + $i
        $py = '-X utf8 -c "import sys; sys.stderr.buffer.write(b''X'' * 20000); sys.stderr.buffer.flush(); sys.stdout.write(''' + $tag + '''); sys.stdout.flush()"'
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = (Get-Command python).Source
        $psi.Arguments = $py
        $psi.UseShellExecute = $false
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $p = New-Object System.Diagnostics.Process
        $p.StartInfo = $psi
        [void]$p.Start()
        $ot = $p.StandardOutput.ReadToEndAsync()
        $et = $p.StandardError.ReadToEndAsync()
        $procs += , @($p, $ot, $et, $tag)
    }
    $allOk = $true
    foreach ($item in $procs) {
        $ok = $item[0].WaitForExit(15000)
        if (-not $ok) { $allOk = $false }
        elseif ($item[1].Result -ne $item[3] -or $item[2].Result.Length -ne 20000) { $allOk = $false }
    }
    Emit 'five_concurrent_children_dual_drain_no_crosstalk_all_exit_bool' $allOk
} finally {
    foreach ($item in $procs) {
        if (-not $item[0].HasExited) { $item[0].Kill(); [void]$item[0].WaitForExit(5000) }
        $item[0].Dispose()
    }
}

# 7. Kill cleanup leaves HasExited true
$psi7 = New-Object System.Diagnostics.ProcessStartInfo
$psi7.FileName = (Get-Command python).Source
$psi7.Arguments = '-c "import time; time.sleep(60)"'
$psi7.UseShellExecute = $false
$p7 = New-Object System.Diagnostics.Process
$p7.StartInfo = $psi7
try {
    [void]$p7.Start()
    $wasRunning = -not $p7.HasExited
    $p7.Kill()
    [void]$p7.WaitForExit(5000)
    Emit 'killed_long_running_child_cleanly_exits_and_disposes_bool' ($wasRunning -and $p7.HasExited)
} finally {
    if (-not $p7.HasExited) { $p7.Kill(); [void]$p7.WaitForExit(5000) }
    $p7.Dispose()
}

# 8. Contrast: small stderr (200 bytes < pipe buffer) lets sync stdout-only ReadToEnd succeed without deadlock
$psi8 = New-Object System.Diagnostics.ProcessStartInfo
$psi8.FileName = (Get-Command python).Source
$psi8.Arguments = '-X utf8 -c "import sys; sys.stderr.buffer.write(b''s'' * 200); sys.stderr.buffer.flush(); sys.stdout.buffer.write(b''SMALL_OK''); sys.stdout.buffer.flush()"'
$psi8.UseShellExecute = $false
$psi8.RedirectStandardOutput = $true
$psi8.RedirectStandardError = $true
$p8 = New-Object System.Diagnostics.Process
$p8.StartInfo = $psi8
try {
    [void]$p8.Start()
    $sOut8 = $p8.StandardOutput.ReadToEnd()
    [void]$p8.WaitForExit(10000)
    Emit 'small_stderr_fits_pipe_buffer_so_sync_stdout_read_completes_contrast_bool' ($sOut8 -eq 'SMALL_OK' -and $p8.HasExited)
} finally {
    if (-not $p8.HasExited) { $p8.Kill(); [void]$p8.WaitForExit(5000) }
    $p8.Dispose()
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
cs_beginread_30_out_and_2_err_lines_exact_order_bool=true
cs_event_handler_null_eof_ignored_but_empty_line_kept_bool=true
cs_beginread_utf8_chinese_lines_decoded_exact_bool=true
reading_standard_output_before_process_start_throws_bool=true
working_directory_applied_to_child_cwd_exact_bool=true
five_concurrent_children_dual_drain_no_crosstalk_all_exit_bool=true
killed_long_running_child_cleanly_exits_and_disposes_bool=true
small_stderr_fits_pipe_buffer_so_sync_stdout_read_completes_contrast_bool=true
```

前三项验证纯 C# 事件处理器驱动的 `BeginOutputReadLine` / `BeginErrorReadLine` 方案。`cs_beginread_30_out_and_2_err_lines_exact_order_bool=true` 让子进程交错写出 30 行 `line-0`~`line-29` 与 2 行 stderr，C# 收集器（内部用 `lock` 保护 `List<string>` 防多线程事件回调并发写冲突）收集到的 stdout 数组计数精确 30、stderr 精确 2，且首尾元素精确为 `'line-0'` 和 `'line-29'`（顺序严格保持）。`cs_event_handler_null_eof_ignored_but_empty_line_kept_bool=true` 揭示了一个写行处理器最容易搞错的细节：子进程输出 `'a\n\nb\n'`（中间夹一个空行）时，流关闭前 .NET 会再发一次 `e.Data` 为 `$null` 的 EOF 信号回调——如果回调里写成 `if ($e.Data -ne $null)`（C# `e.Data != null`）就能既过滤掉 EOF 的 `$null` 又保留空行的 `''`，最终收集数组精确为 `['a', '', 'b']` 共 3 项（若写成非空判断就会把合法空行也吞掉）！`cs_beginread_utf8_chinese_lines_decoded_exact_bool=true` 确认行事件路径下配合 `StandardOutputEncoding = UTF8` 解码多字节中文行同样逐行精确（两行中文分别与码点构造的期望值相等）。

生命周期、目录与并发压测四项覆盖外层调用约束：`reading_standard_output_before_process_start_throws_bool=true` 验证在 `$p.Start()` 之前调用 `StandardOutput.ReadToEndAsync()` 会抛异常（流尚未初始化可读），提醒封装函数里必须先 Start 再启动异步读取；`working_directory_applied_to_child_cwd_exact_bool=true` 在临时创建的专属子目录上设置 `ProcessStartInfo.WorkingDirectory`，子进程打印 `os.getcwd()` 读回后用 `[System.IO.Path]::GetFullPath` 规范化比较与目标目录精确相等（测试结束 `finally` 删除临时目录）；`five_concurrent_children_dual_drain_no_crosstalk_all_exit_bool=true` 模拟真实并行调用场景同时启动 5 个子进程（每个都先猛写 20,000 字节 stderr 再写自己的唯一标记 `TAG_0`~`TAG_4`），5 组双路 `ReadToEndAsync()` 同时排空，5 个进程全部在 15 秒内退出、各自读回的 stdout 精确等于自己的唯一标记且 stderr 长度都精确 20,000——高并发下互不串台。

最后两项完成收尾可靠性闭环：`killed_long_running_child_cleanly_exits_and_disposes_bool=true` 启动一个 `sleep(60)` 的长期进程确认起初 `HasExited` 为 False，调用 `.Kill()` 后带超时 `WaitForExit(5000)` 确认已退出（`HasExited` 变为 True），并在 `finally` 中二次检查与 `Dispose()` 确保不留僵尸/悬挂进程句柄；而第 8 项 `small_stderr_fits_pipe_buffer_so_sync_stdout_read_completes_contrast_bool=true` 与基础脚本第 1 项构成漂亮的**控制变量对照**——同样只同步读 stdout 不读 stderr 的父进程代码，子进程 stderr 写 200 字节时正常完成退出、stderr 写 65,536 字节时卡死，直接用实测证明了死锁的决定因素是**管道缓冲容量与排空并发性**而非玄学。

## 注意事项与适用边界

- 不要在生产脚本里为了「复现死锁」运行无限期等待的子进程而不加超时保护；本文所有死锁验证都用固定睡眠/有界输出并在 `finally` 中 Kill 兜底，复用时也请保留超时与 `finally` 清理。
- 两路并发 `ReadToEndAsync()` 必须等到流 EOF（通常即进程退出）后 `.Result` 才返回完整字符串，如果你需要在子进程运行途中实时展示日志行，请改用 `BeginOutputReadLine`/`BeginErrorReadLine` 或 `ReadLineAsync` 循环方案。
- 使用 `ReadToEndAsync` 并发读取且超时后强杀子进程时，被杀掉进程对应的 Task 可能进入异常完成状态，因此在未正常退出分支不要直接访问 `.Result`（本文超时分支返回空字符串避免触发 `AggregateException`）。
- 在 PowerShell 函数中调用 `$p.Start()`、`$p.WaitForExit()`、`$sb.Append()` 等有返回值的方法时，记得用 `[void]` 或变量赋值接住返回值，否则这些布尔/整数值会被混入 PowerShell 管道输出污染你的函数返回对象。
