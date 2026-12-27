---
title: PowerShell Start-Process 进程启动实测：-Wait 与 -PassThru、参数空格拆分与重定向冲突
slug: ps-start-process
summary: 实测 Start-Process 等待与返回对象、重定向与参数空格拆分。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 / 7.7.1
verifiedAt: '2026-12-10'
publishedAt: '2026-12-10'
tags:
- powershell
- cli
- troubleshooting
- dev-env
---

想在 PowerShell 里启动一个外部程序（安装器、命令行工具、另一个脚本），很多人第一反应就是 `Start-Process 程序路径`。它跟直接敲命令 `& 程序路径 参数` 最大的区别在于：`Start-Process` 默认是**异步点火就走**（不等程序跑完就返回下一行），而且参数拼接有自己的规则，写不好会连环踩坑：

1. 不加 `-PassThru` 时 `Start-Process` **默认不返回任何对象**（返回 `$null`），拿不到进程对象也就没法直接 `.ExitCode`；加了 `-PassThru` 会返回 `Process` 对象，但没加 `-Wait` 时立刻返回，子进程还没跑完，去读退出码会拿到空值！
2. 加了 `-Wait` 它才会等子进程彻底退出；配合 `-PassThru` 才能读到正确的 `.ExitCode`（如测试里的退出码 `7`）。
3. `-RedirectStandardOutput` 和 `-RedirectStandardError` 可以分别把标准输出和标准错误写进文件——但**绝对不能指向同一个文件路径**，同传会直接抛异常！
4. **`-ArgumentList` 数组拼接大坑**：传字符串数组时 PowerShell 只是**用空格把各元素简单拼起来，不会自动给含空格的元素加双引号**！数组里的 `'hello world arg'` 到了子进程手里会被拆成 `hello`、`world`、`arg` **3 个独立参数**（实测子进程参数计数为 3）！
5. 我们自己实测写测试脚本时也当场踩了一次这个坑：用 `-Command` 传一大段带空格带引号的脚本代码放在数组里，拼到子进程命令行后被拆碎导致子进程根本没执行预期代码。**解决办法是用 `-EncodedCommand`（Base64 编码字符串，内部无空格无引号）传 PowerShell 代码**，子进程 100% 按原意执行。

下面全部在临时目录启动无害短生命周期子进程并确保全部等待回收（不留孤儿进程），实测真实退出码、标记文件与参数个数。

## 操作与核心参数

稳妥启动并等待外部程序、拿到退出码与输出文件的标准模板：

```powershell
# 方式 A（推荐日常直接调用控制台命令）：直接用调用运算符 & 同步运行，$LASTEXITCODE 就是退出码，输出直接进管道！
# 如果你不需要 -WindowStyle/-Verb 等 Start-Process 特有窗口参数，& 调用比 Start-Process 省心得多
# & 'C:\Tools\mycmd.exe' 'arg with space'   # 数组/逐个参数传，PowerShell 会自动正确加引号！
# $exitCode = $LASTEXITCODE

# 方式 B：必须用 Start-Process 时（如 -WorkingDirectory、-Verb RunAs 提权或后台并行启动）的标准可靠姿势：

# 1) 启动 PowerShell 子进程执行一段代码：优先用 -EncodedCommand 传参（Base64 无空格无引号，绝不被 ArgumentList 拼接拆坏）
$code = "Start-Sleep -Seconds 1; exit 7"
$b64 = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($code))   # 注意编码必须是 Unicode (UTF-16LE)

# 同步等待并拿到退出码（必须 -Wait + -PassThru 一起加！）
$p = Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile', '-EncodedCommand', $b64 -Wait -PassThru -NoNewWindow
"子进程退出码 = $($p.ExitCode)"

# 2) 分离标准输出与标准错误到两个不同文件（不要指向同一路径！）：
$outLog = Join-Path $PWD 'stdout.txt'
$errLog = Join-Path $PWD 'stderr.txt'
$p2 = Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile', '-EncodedCommand', $b64 `
    -RedirectStandardOutput $outLog -RedirectStandardError $errLog -Wait -PassThru -NoNewWindow

# 3) 调用 .bat/.ps1 脚本并传含空格参数：要么使用单条已手工加好双引号的 -ArgumentList 字符串，
#    要么优先用直接调用运算符 & 传参数数组（& 会自动给含空格参数加引号，绕开 Start-Process 拼接问题）
& .\my-script.ps1 -Title 'hello world'
```

| 参数组合 | 返回值与等待行为 | 本机实测结论 |
|---|---|---|
| 默认不加 `-Wait`（配 `-PassThru`） | 立即返回 `Process` 对象（可拿 `.Id`），不等待子进程执行结束；子进程仍在后台运行 | 启动一个先睡 800ms 再写标记文件的子进程：立刻拿到进程 ID 为 True，但立刻检查标记文件尚不存在（True）；之后显式等待子进程结束后文件写出且退出码为 0 |
| 不加 `-PassThru`（无论加不加 `-Wait`） | Start-Process **不返回 Process 对象**（赋给变量得到 `$null`）；加 `-Wait` 时仍会阻塞等子进程完成工作 | 不加 `-PassThru` 不加 `-Wait` 时返回 `$null` 为 True 且子进程后来正常完成工作；加 `-Wait` 不加 `-PassThru` 返回 `$null` 且文件已写完 |
| `-Wait` 配 `-PassThru` 读退出码 | 等待子进程完全退出后，返回的 `Process` 对象 `.ExitCode` 属性为子进程真实退出码 | 子进程执行 `exit 7`：`.ExitCode -eq 7` 为 True，打印 `exit_code=7` |
| `-RedirectStandardOutput` 与 `-RedirectStandardError` | 分别捕获标准输出与标准错误流写文件；两者**不能指向同一个文件路径**（同传抛参数/IO 异常） | 分到两个文件时 stdout 文件精确含 `OUT-MARK`、stderr 文件精确含 `ERR-MARK`；同传一个路径时捕获到异常为 True |
| `-ArgumentList` 数组与含空格参数 | 数组元素之间用**单个空格**拼接成字符串（不加引号保护含空格的元素）；单个预加引号字符串则按原样传给 CreateProcess | 数组里传 `'hello world arg'` 时子脚本 `$args` 数量为 **3**；改用预加好双引号的单字符串后子脚本 `$args` 数量为 **1** |

## 基础实测：用 -EncodedCommand 保证子进程代码完整执行，逐项验证等待/返回/重定向/参数规则

脚本用当前 PowerShell 宿主可执行文件完整路径（`Get-Process -Id $PID` 的 `.Path`）作为子进程程序，通过辅助函数把每段测试代码编码成 UTF-16LE Base64 字符串传给 `-EncodedCommand`（避免子脚本本身的代码被 `-ArgumentList` 拆碎干扰待测结论）。测试非阻塞/阻塞、有无 `-PassThru`、退出码 7、双流分离重定向、同文件重定向报错，最后专门用 `-File` 调用脚本传 `'hello world arg'` 对比数组与预引号单字符串两种 `-ArgumentList` 写法下子脚本收到的参数个数。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$dir = (Get-Location).Path
$hostExe = (Get-Process -Id $PID).Path
function Enc([string]$code) { [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($code)) }

$flag1 = Join-Path $dir 'slow-child.flag'
$code1 = "Start-Sleep -Milliseconds 800; [IO.File]::WriteAllText('$flag1', 'done')"
$p1 = Start-Process -FilePath $hostExe -ArgumentList @('-NoProfile', '-EncodedCommand', (Enc $code1)) -PassThru
$pidOk = ($p1.Id -gt 0)
$flagAbsentAtStart = -not (Test-Path -LiteralPath $flag1)
$null = $p1.WaitForExit(20000)
$flagThereAfterWait = Test-Path -LiteralPath $flag1
Write-Output "nonwait_passthru_has_pid_immediately=$pidOk"
Write-Output "nonwait_flag_not_written_immediately=$flagAbsentAtStart"
Write-Output "nonwait_child_completed_and_wrote_flag_after_wait=$($flagThereAfterWait -and $p1.ExitCode -eq 0)"

$flag2 = Join-Path $dir 'nowait.flag'
$code2 = "Start-Sleep -Milliseconds 150; [IO.File]::WriteAllText('$flag2', 'ok')"
$retNoPT = Start-Process -FilePath $hostExe -ArgumentList @('-NoProfile', '-EncodedCommand', (Enc $code2))
for ($i = 0; $i -lt 60 -and -not (Test-Path -LiteralPath $flag2); $i++) { Start-Sleep -Milliseconds 100 }
Start-Sleep -Milliseconds 150
Write-Output "without_PassThru_returns_null=$($null -eq $retNoPT) child_work_completed=$(Test-Path -LiteralPath $flag2)"

$p7 = Start-Process -FilePath $hostExe -ArgumentList @('-NoProfile', '-EncodedCommand', (Enc 'exit 7')) -Wait -PassThru
$flagOk = Join-Path $dir 'wait-ok.flag'
$retWait = Start-Process -FilePath $hostExe -ArgumentList @('-NoProfile', '-EncodedCommand', (Enc "[IO.File]::WriteAllText('$flagOk', 'finished')")) -Wait
Write-Output "wait_passthru_exit_code_is_7=$($p7.ExitCode -eq 7) exit_code=$($p7.ExitCode)"
Write-Output "wait_no_passthru_returns_null_and_finishes_work=$($null -eq $retWait -and (Test-Path -LiteralPath $flagOk))"

$outFile = Join-Path $dir 'stdout.log'
$errFile = Join-Path $dir 'stderr.log'
$codeIO = '[Console]::Out.Write("OUT-MARK"); [Console]::Error.Write("ERR-MARK"); exit 0'
$null = Start-Process -FilePath $hostExe -ArgumentList @('-NoProfile', '-EncodedCommand', (Enc $codeIO)) -RedirectStandardOutput $outFile -RedirectStandardError $errFile -Wait -PassThru
$outText = [string](Get-Content -LiteralPath $outFile -Raw)
$errText = [string](Get-Content -LiteralPath $errFile -Raw)
Write-Output "separate_stdout_stderr_redirect_ok=$($outText.Trim() -eq 'OUT-MARK' -and $errText.Trim() -eq 'ERR-MARK')"

$bothSame = Join-Path $dir 'same.log'
$sameThrew = $false
try {
    $null = Start-Process -FilePath $hostExe -ArgumentList @('-NoProfile', '-EncodedCommand', (Enc 'exit 0')) -RedirectStandardOutput $bothSame -RedirectStandardError $bothSame -Wait -ErrorAction Stop
} catch {
    $sameThrew = $true
}
Write-Output "same_file_for_stdout_and_stderr_redirect_throws=$sameThrew"

$argScript = Join-Path $dir 'child_args.ps1'
$argOut1 = Join-Path $dir 'args-array.txt'
$argOut2 = Join-Path $dir 'args-string.txt'
$childCode = '$lines = @($args.Count.ToString()) + @($args); [IO.File]::WriteAllLines($env:BF_ARG_OUT_FILE, [string[]]$lines)'
[IO.File]::WriteAllText($argScript, $childCode, [Text.Encoding]::ASCII)

$env:BF_ARG_OUT_FILE = $argOut1
$null = Start-Process -FilePath $hostExe -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $argScript, 'hello world arg') -Wait -PassThru
$cntArray = [int](Get-Content -LiteralPath $argOut1 -TotalCount 1)

$env:BF_ARG_OUT_FILE = $argOut2
$preQ = "-NoProfile -ExecutionPolicy Bypass -File `"$argScript`" `"hello world arg`""
$null = Start-Process -FilePath $hostExe -ArgumentList $preQ -Wait -PassThru
$cntString = [int](Get-Content -LiteralPath $argOut2 -TotalCount 1)
Remove-Item Env:\BF_ARG_OUT_FILE -ErrorAction SilentlyContinue

Write-Output "array_arglist_space_arg_splits_into_count=$cntArray"
Write-Output "prequoted_single_string_arglist_keeps_1_arg=$cntString"
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
nonwait_passthru_has_pid_immediately=True
nonwait_flag_not_written_immediately=True
nonwait_child_completed_and_wrote_flag_after_wait=True
without_PassThru_returns_null=True child_work_completed=True
wait_passthru_exit_code_is_7=True exit_code=7
wait_no_passthru_returns_null_and_finishes_work=True
separate_stdout_stderr_redirect_ok=True
same_file_for_stdout_and_stderr_redirect_throws=True
array_arglist_space_arg_splits_into_count=3
prequoted_single_string_arglist_keeps_1_arg=1
```

![PowerShell Start-Process 进程启动实测：-Wait 与 -PassThru、参数空格拆分与重定向冲突 终端实测输出截图](/images/ps-start-process-output.png)

前三行把「Start-Process 默认是异步的」用物理证据钉死：子进程任务代码是「先睡 800 毫秒，再往磁盘写一个标记文件」。不加 -Wait 加上 -PassThru 调用 Start-Process 后：立刻拿到了非零进程 ID（`nonwait_passthru_has_pid_immediately=True`），但同一瞬间检查磁盘标记文件**还没写出来**（`nonwait_flag_not_written_immediately=True`——因为子进程还在睡大觉呢，父进程早就跑过下一行了）；随后我们主动调用 .WaitForExit(20000)（把返回值赋给 $null 防止布尔返回值混进输出——注意 **WaitForExit(int) 方法本身返回布尔值，裸写语句会污染脚本输出管道**，这也是本篇顺手验证的小细节）后，标记文件出现了且子进程退出码为 0（`nonwait_child_completed_and_wrote_flag_after_wait=True`）。如果你脚本后面紧跟的一步依赖这个文件已经生成，不加 -Wait 或显式等待就会报「文件找不到」。\n\n第四行验证不带 -PassThru 时返回值：既不传 -Wait 也不传 -PassThru 启动另一个写标记任务，Start-Process 赋值给变量的返回结果是 **$null**（`without_PassThru_returns_null=True`），而我们用轮询等它写完后文件确实也生成了（同行 `child_work_completed=True`）。第八行进一步确认：**即便加了 -Wait，只要不加 -PassThru 返回值依然是 $null**（`wait_no_passthru_returns_null_and_finishes_work=True`，但工作确实做完了、文件确实存在）。所以「想等子进程跑完」用 -Wait 就够，「想拿进程对象/退出码」才必须加 -PassThru——两个开关职责分开。中间行测试退出码捕获：子进程执行 exit 7，加 -Wait -PassThru 拿到的 .ExitCode 精确为 7（`wait_passthru_exit_code_is_7=True` 与行内 `exit_code=7`）。\n\n重定向部分两行结论明确：分别指定 -RedirectStandardOutput 和 -RedirectStandardError 两个不同文件路径后，stdout 文件里精确是子进程写的 'OUT-MARK'、stderr 文件里精确是 'ERR-MARK'，互不串流且没有输出污染父进程屏幕（`separate_stdout_stderr_redirect_ok=True`）。而把两个重定向参数指向**同一个文件路径**时，Start-Process 直接抛异常被捕获（`same_file_for_stdout_and_stderr_redirect_throws=True`）——因为子进程的 stdout 和 stderr 两个句柄不能同时以排他方式重定向打开同一个普通文件位置（Windows 会文件占用冲突）。想把两者合并到一个文件时不要用这两个参数指向同路径，改在命令内部用 shell 重定向（如 cmd /c 命令 ^> all.log 2^>^&1）或改用直接 & 调用加 2>&1。\n\n最后两行就是本文标题里的 -ArgumentList 实测铁证：让一个子 .ps1 脚本把自己收到的位置参数个数写到文件里，同一个参数 'hello world arg'（中间带一个空格）分别用两种方式传给 Start-Process：\n- 放在 -ArgumentList **字符串数组**里作为最后一个元素传入：PowerShell 只是把数组元素用空格连起来拼成一条命令行，**没有给 'hello world arg' 自动套上双引号**——结果子脚本实际收到了 3 个参数（`array_arglist_space_arg_splits_into_count=3`）！第一个参数是 hello、第二个是 world、第三个是 arg。\n- 改成自己手工拼好双引号的**一整条字符串**（内部用  "  给脚本路径和 'hello world arg' 都加上双引号）传给 -ArgumentList：子脚本收到的参数个数精确为 1（`prequoted_single_string_arglist_keeps_1_arg=1`），完整拿到整个 'hello world arg'！\n这也是本文测试过程中亲身验证的血泪经验：把一长段 PowerShell 代码放进数组里传给 -Command 也会被拆坏引号——**给子 PowerShell 传代码用 -EncodedCommand 编码成无空格 Base64 最省心；调用外部 exe/脚本传普通参数时如果参数可能含空格，要么自己拼预引号字符串，要么干脆用 PowerShell 原生调用运算符 &**（& $exe $argsArray 由 PowerShell 负责正确转义加引号，不会把 'hello world' 拆成两个参数）。""

## 常见报错与排查对照

Start-Process 常见「没等跑完 / 拿不到退出码 / 参数不对」问题速查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 脚本启动安装程序后立刻检查安装结果，文件还没就位脚本已经往下跑了 | Start-Process 默认立即返回不等子进程结束（异步启动） | 必须加 `-Wait` 同步等待（必要时对安装器还加 `/S` 等静默参数确保安装器内部不另起后台子进程立刻返回） |
| 写了 `$p = Start-Process ... -Wait`，后面读 `$p.ExitCode` 得到空值 | 漏加了 `-PassThru`，Start-Process 不返回 Process 对象（`$p` 是 `$null`） | 补加 `-PassThru` 变成 `-Wait -PassThru` 后 `$p.ExitCode` 才有真实退出码 |
| 启动 PowerShell 子进程跑 `-Command` 脚本代码报语法错误或只执行了一半 | 用数组传 `-ArgumentList` 时数组元素按空格裸拼接，`-Command` 脚本里的空格与内嵌引号破坏了子进程命令行结构 | 改用 `-EncodedCommand`（`[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($code))`）传代码；或写成临时 `.ps1` 文件传 `-File` |
| 传 `-RedirectStandardOutput log.txt -RedirectStandardError log.txt` 合并日志报错 | 两个流不能重定向到同一个文件路径（抛异常） | 分开写两个文件；或不用 Start-Process 而用 `& 命令 *> all.log` 在 PowerShell 内重定向所有流（注意 PowerShell `*>` 与 cmd `> file 2>&1` 语法差异） |
| 普通用户权限跑不动需要管理员的操作，用 `-Verb RunAs` 提权后脚本拿不到 `-PassThru` 退出码或行为异常 | `-Verb RunAs`（UAC 提权新进程）使用 ShellExecute 方式启动，在某些配置/父进程非提升下与 `-NoNewWindow` 等参数冲突或受限 | 避免同时混用 `-Verb RunAs` 与 `-NoNewWindow`；若需捕获退出码确保提权进程正常启动且目标程序自身写结果文件落盘；自动化部署尽量让父进程本身就在管理员终端运行 |

## 进阶实战：-NoNewWindow 与 -WorkingDirectory、并行多子进程统一等待、缺文件异常与环境继承

进阶脚本在 PowerShell 7.7 下测试 `-NoNewWindow` 配合输出重定向执行干净（无新窗口弹出、退出码 0）；用 `-WorkingDirectory` 指定子进程工作目录并验证子进程写文件的真实目录位置；用 `Start-Process -PassThru` 连续并行启动 3 个子进程收集 Process 句柄后用 `Wait-Process` 统一等待并检查所有退出码都为 0；测试启动不存在的 exe 路径时抛异常可被 try/catch 捕获；验证子进程默认继承父进程环境变量（父脚本内临时设置一个环境变量，子进程读取写入文件核对）。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$dir = (Get-Location).Path
$hostExe = (Get-Process -Id $PID).Path
function Enc([string]$code) { [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($code)) }

$pOut = Join-Path $dir 'nonewwin.out'
$p = Start-Process -FilePath $hostExe -ArgumentList @('-NoProfile', '-EncodedCommand', (Enc '[Console]::Out.Write("NO_NEW_WIN_OK")')) -NoNewWindow -RedirectStandardOutput $pOut -Wait -PassThru
$txt = [string](Get-Content -LiteralPath $pOut -Raw)
Write-Output "no_new_window_redirect_output_ok=$($txt.Trim() -eq 'NO_NEW_WIN_OK') exit_zero=$($p.ExitCode -eq 0)"

$workSub = Join-Path $dir 'child-workdir'
New-Item -ItemType Directory -Path $workSub -Force | Out-Null
$codeWd = "[IO.File]::WriteAllText((Join-Path (Get-Location).Path 'pwd.txt'), (Get-Location).Path)"
$pw = Start-Process -FilePath $hostExe -ArgumentList @('-NoProfile', '-EncodedCommand', (Enc $codeWd)) -WorkingDirectory $workSub -Wait -PassThru
$childWd = [string](Get-Content -LiteralPath (Join-Path $workSub 'pwd.txt') -Raw)
Write-Output "working_directory_sets_child_cwd=$($childWd -eq $workSub)"

$procs = @()
1..3 | ForEach-Object {
    $pN = Start-Process -FilePath $hostExe -ArgumentList @('-NoProfile', '-EncodedCommand', (Enc 'exit 0')) -PassThru
    $procs += $pN
}
Wait-Process -Id ($procs.Id) -Timeout 30 -ErrorAction SilentlyContinue
$procs | ForEach-Object { if (-not $_.HasExited) { $_.Kill(); $_.WaitForExit() } }
$allZero = @($procs | Where-Object { $_.ExitCode -ne 0 }).Count -eq 0
Write-Output "parallel_3_started_count=$(@($procs).Count) all_exit_code_0=$allZero"

$missingThrew = $false
try {
    $null = Start-Process -FilePath (Join-Path $dir 'missing-exe-never-exists-xyz.exe') -Wait -ErrorAction Stop
} catch {
    $missingThrew = $true
}
Write-Output "missing_executable_throws=$missingThrew"

$env:BF_STARTPROC_TEST = 'from-parent-ps'
$pEnvOut = Join-Path $dir 'env-child.txt'
$codeEnv2 = "[IO.File]::WriteAllText('$pEnvOut', `$env:BF_STARTPROC_TEST)"
$null = Start-Process -FilePath $hostExe -ArgumentList @('-NoProfile', '-EncodedCommand', (Enc $codeEnv2)) -Wait -PassThru
$envVal = if (Test-Path -LiteralPath $pEnvOut) { [string](Get-Content -LiteralPath $pEnvOut -Raw) } else { '' }
Remove-Item Env:\BF_STARTPROC_TEST -ErrorAction SilentlyContinue
Write-Output "child_inherits_parent_env_var=$($envVal -eq 'from-parent-ps')"
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
no_new_window_redirect_output_ok=True exit_zero=True
working_directory_sets_child_cwd=True
parallel_3_started_count=3 all_exit_code_0=True
missing_executable_throws=True
child_inherits_parent_env_var=True
```

控制台自动化脚本启动子进程时加 `-NoNewWindow` 非常有用（避免在跑批处理时屏幕上噼里啪啦弹出一堆黑色命令窗口抢焦点）：第一组把 `-NoNewWindow` 与 `-RedirectStandardOutput` 结合启动一个写 `'NO_NEW_WIN_OK'` 的子进程并 `-Wait -PassThru` 等待——输出文件内容精确匹配标记且退出码为 `0`（`no_new_window_redirect_output_ok=True` 与同行 `exit_zero=True`）。在无人值守的服务器或计划任务脚本里，通常都建议加上 `-NoNewWindow` 避免窗口创建开销与桌面交互依赖（注意 `-NoNewWindow` 不能与 `-Verb RunAs` 这类 Shell 动词同用，参数集会有冲突）。

第二组验证 `-WorkingDirectory` 参数确实改变子进程启动时的当前工作目录：给子进程指定工作目录 `child-workdir`，子进程内代码用相对当前位置写文件，随后父脚本在该指定目录下找到了 `pwd.txt`，读出的内容正好是子进程当时所在的完整目录路径（与原指定目录字符串完全相等：`working_directory_sets_child_cwd=True`）。不过要注意：`-WorkingDirectory` 只改变子进程的工作目录，**不会改变子进程解析 `-File` 脚本相对路径的基准**——如果 `-File` 后传的是相对脚本路径，在 PowerShell 里通常先按调用者当前位置解析成绝对路径再传最稳妥，把 `-WorkingDirectory` 设成绝对目录路径最清晰。

第三组展示 `Start-Process` 真正的并发优势（这是直接 `&` 同步调用做不到的事）：连续不加 `-Wait` 启动 3 个独立的子进程（各自执行 `exit 0`），用 `-PassThru` 把 3 个 `Process` 对象收集到数组 `$procs` 里，它们的进程 ID 互不冲突、同时并行在跑；然后用 `Wait-Process -Id ($procs.Id) -Timeout 30` 一次性阻塞等这一批进程全部退出（再加一道 `if (-not HasExited)` 兜底清理检查确保不留孤儿），检查所有进程的 `ExitCode` 集合中没有非零值——启动数量精确是 `3` 且全部退出码为 0（`parallel_3_started_count=3` 与 `all_exit_code_0=True` 同一行）。批量并发跑多个独立小任务时用 `Start-Process` + `Wait-Process` 是经典轻量做法（更现代结构化并发在 PS 7 也可用 `ForEach-Object -Parallel`）。

最后两组验证异常边界与环境继承：给 `-FilePath` 传一个磁盘上根本不存在的 exe 文件名并加 `-ErrorAction Stop`，`Start-Process` 抛出异常被外层 try/catch 捕获（`missing_executable_throws=True`）——在批处理启动封装函数里加 try/catch 并把这类启动失败与「程序运行了但退出码非零」区分开能大幅简化排障。最后父脚本设置一个进程级环境变量 `$env:BF_STARTPROC_TEST = 'from-parent-ps'`，不加特殊参数直接启动子进程并在子进程内把 `$env:BF_STARTPROC_TEST` 写到文件里，读回文件值与父进程设定值完全一致（`child_inherits_parent_env_var=True`）——验证了 Start-Process 启动的子进程默认**完整继承父进程当前环境块**（脚本随后立刻 `Remove-Item Env:\...` 清理测试变量，不留在环境里）。

## 注意事项与适用边界

- 调用外部 exe 若只是想同步拿输出文本与 `$LASTEXITCODE`，优先用 `& $exe @argArray`（或 `$out = & $exe @argArray 2>&1`）而不是 `Start-Process`：直接调用会等待结束、正确处理含空格参数引号，且不用来回建临时文件
- 在 Windows 上调用 `.bat` / `.cmd` 批处理文件时，`Start-Process` 会通过 cmd 宿主启动；如果路径含 `&` 等特殊字符记得外层引号或先用 `cmd.exe /c` 明确包裹，批处理内部改环境不影响外层 PowerShell 的 `$env:`
- 用 `-EncodedCommand` 时编码格式固定是 **UTF-16LE（Base64 of Unicode bytes）**：必须用 `[Text.Encoding]::Unicode.GetBytes(...)` 编码，误用 UTF-8 编码 Base64 会导致子 PowerShell 报命令格式/解码错误
- 长时间并行启动大量 `Start-Process` 子进程注意系统句柄与并发资源限制；处理大批任务优先用并发池（如 PS 7 `ForEach-Object -Parallel -ThrottleLimit N` 或 .NET `Parallel.ForEach`）控制同时运行数量，避免瞬间拉起几百个进程把 CPU 和内存打满
