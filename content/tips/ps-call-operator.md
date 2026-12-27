---
title: PowerShell 调用运算符 &、点源与 exit/return/throw 的真实退出行为实测
slug: ps-call-operator
summary: 讲清 & 与点源作用域差异、子脚本 exit 假绿根因及 throw/return 边界。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 与 7.7.1
verifiedAt: '2026-12-23'
publishedAt: '2026-12-23'
tags:
- powershell
- cli
- troubleshooting
---

PowerShell 里执行一个脚本或程序有好几种写法：直接敲路径、`&` 调用运算符、`.` 点源（dot-sourcing）、`Invoke-Expression`。它们不只是写法不同：点源会把变量和函数直接倒进当前作用域，而 `&` 在独立子作用域运行；更坑的是子脚本里写 `exit 3`，实测在 CI 里经常让流水线**假绿通过**。

这一篇全部用真实子进程验证，不靠背诵「exit 会退出当前进程」这种半截结论——`exit` 在不同层级表现完全不同，往下看实测数据。

## 操作与核心参数

调用路径含空格的脚本或可执行文件时用 `&`，参数优先用哈希表 Splatting 展开；跨脚本复用函数库才用 `.` 点源，普通调用一律用 `&` 隔离作用域：

```powershell
# 路径或路径变量：必须用 &（直接写 "C:\Program Files\app.exe" 只会把字符串当输出）
& 'C:\Program Files\MyApp\app.exe' --version

# 参数多时 Splatting，避免反引号续行和引号嵌套地狱
$p = @{ Name = 'dev-01'; Count = 3 }
& './tools/deploy.ps1' @p

# 点源只用于加载公共函数/变量到当前会话（会污染当前作用域）
. './lib/common.ps1'
```

| 调用方式 / 退出语句 | 实测作用域与退出行为 | 典型用途与风险 |
|---|---|---|
| `&` 调用运算符 | 脚本在子作用域运行；外部同名变量默认不被改写；可调用字符串路径（含空格） | 执行独立脚本、带空格路径 exe/ps1；注意子脚本 `exit N` 不会直接杀外层进程 |
| `.` 点源运算符 | 脚本在当前作用域执行：内部变量、函数定义在脚本结束后仍保留 | 加载函数库、环境初始化脚本；在模块里慎用避免污染 |
| `Invoke-Expression` | 把字符串当 PowerShell 代码重新解析执行 | 有代码注入风险且引号转义复杂，能用 `&` 就不要用它 |
| 顶层脚本直接 `exit N`（被 `powershell/pwsh -File` 执行） | 立即终止该脚本并结束宿主进程，进程退出码精确等于 `N` | CI 主入口脚本明确返回失败码的可靠写法 |
| 子脚本内 `exit N`（被外层脚本用 `&` 或 `.` 调用） | 只终止**当前子脚本**，外层继续执行，`$LASTEXITCODE` 变为 `N`，但外层正常结束时进程退出码为 `0` | 极高风险：外层忘了检查 `$LASTEXITCODE` 会让 CI 误报成功 |
| 未捕获 `throw` 与 `return` | 子脚本 `throw` 未捕获会一路终止外层并以退出码 `1` 结束（可被外层 `try/catch` 拦截）；`return` 只退出当前脚本正常返回 | 业务错误优先 `throw` 配合错误处理；早退用 `return`，别用 `exit` 当早退 |

## 本机实测：带空格路径、防注入传参、作用域隔离与原生命令退出码

基础脚本（PS 5.1）在带空格目录 `space dir lab` 下生成脚本：测试 `&` 传中文参数、把含分号与 `Write-Output` 命令的恶意字符串当参数传入看是否会执行注入、对比 `.` 与 `&` 对调用方变量和函数的影响，并用 `cmd.exe` 退出码 7 检验 `$LASTEXITCODE`、`$?` 与 `$ErrorActionPreference='Stop'` 的真实表现。

下面这份完整演示脚本会自动在临时目录准备测试素材并执行上述流程（实测时执行的命令：`powershell -File .\demo.ps1`），你可以直接复制保存后运行复现：

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$lab = Join-Path (Get-Location).Path 'space dir lab'
New-Item -ItemType Directory -Path $lab -Force | Out-Null
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

$sayPath = Join-Path $lab 'say.ps1'
[IO.File]::WriteAllText($sayPath, @'
param([string]$Name, [int]$Count = 1)
for ($i = 0; $i -lt $Count; $i++) { Write-Output ("hello [" + $Name + "] len=" + $Name.Length) }
'@, $utf8NoBom)

$scopePath = Join-Path $lab 'scope.ps1'
[IO.File]::WriteAllText($scopePath, "`$fromDot = 'set-in-script'`nfunction Get-DotMarker { 'fn-from-dot' }`n", $utf8NoBom)

# 1. & 调用带空格路径与参数
$out = @(& $sayPath -Name '阿明' -Count 2)

# 2. & 传参不经过二次解析：含分号与命令的字符串只是普通参数值
$tricky = 'x; Write-Output PWNED_INJECTED'
$outTricky = @(& $sayPath -Name $tricky -Count 1)
$injectionRan = $false
# 捕获所有输出确认没有独立一行 PWNED_INJECTED
foreach ($line in $outTricky) { if ($line -eq 'PWNED_INJECTED') { $injectionRan = $true } }

# 3. 点源 . 与调用 & 的作用域区别
$fromDot = $null
. $scopePath
$dotVarValue = $fromDot
$dotFnExists = $null -ne (Get-Command Get-DotMarker -ErrorAction SilentlyContinue)

$fromDot = $null
Remove-Item Function:\Get-DotMarker -ErrorAction SilentlyContinue
& $scopePath
$ampVarValue = $fromDot
$ampFnExists = $null -ne (Get-Command Get-DotMarker -ErrorAction SilentlyContinue)

# 4. 原生命令调用与 $LASTEXITCODE
$null = & $env:ComSpec /c 'exit 7'
$nativeExit = $LASTEXITCODE
$qmarkAfter7 = $?
$null = & $env:ComSpec /c 'exit 0'
$nativeExit0 = $LASTEXITCODE

if ($out.Count -ne 2 -or $out[0] -ne 'hello [阿明] len=2') { throw "call op output mismatch: $($out -join '|')" }
if ($injectionRan -or $outTricky.Count -ne 1) { throw 'argument injection happened!' }
if ($dotVarValue -ne 'set-in-script' -or -not $dotFnExists) { throw 'dot-sourcing did not affect current scope' }
if ($null -ne $ampVarValue -or $ampFnExists) { throw '& leaked variables into caller scope' }
if ($nativeExit -ne 7 -or $nativeExit0 -ne 0) { throw 'LASTEXITCODE mismatch' }

Write-Output ("call_operator_space_path: lines=$($out.Count) line1=$($out[0])")
Write-Output ("literal_arg_passthrough: line=$($outTricky[0]) injected_code_executed=$injectionRan")
Write-Output ("dot_source: var='$dotVarValue' fn_exists=$dotFnExists")
Write-Output ("call_operator_scope: var_is_null=$($null -eq $ampVarValue) fn_exists=$ampFnExists")
Write-Output ("native_cmd_exit7: LASTEXITCODE=$nativeExit dollar_question_mark=$qmarkAfter7 (ErrorActionPreference=Stop 未中断脚本)")
Write-Output 'ALL_ASSERTIONS_PASSED'
exit 0
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 的真实输出如下（本次执行退出码为 0）：

```text
call_operator_space_path: lines=2 line1=hello [阿明] len=2
literal_arg_passthrough: line=hello [x; Write-Output PWNED_INJECTED] len=30 injected_code_executed=False
dot_source: var='set-in-script' fn_exists=True
call_operator_scope: var_is_null=True fn_exists=False
native_cmd_exit7: LASTEXITCODE=7 dollar_question_mark=True (ErrorActionPreference=Stop 未中断脚本)
ALL_ASSERTIONS_PASSED
```

![PowerShell 调用运算符 &、点源与 exit/return/throw 的真实退出行为实测 终端实测输出截图](/images/ps-call-operator-output.png)

三处结论都值得记下来。第一是安全性：把恶意字符串 `x; Write-Output PWNED_INJECTED` 通过 `&` 的 `-Name` 参数传进去，输出只有一行字面文本 `hello [x; Write-Output PWNED_INJECTED] len=30`，`injected_code_executed=False`——`&` 传参走参数绑定，不经过二次代码解析，天然防注入。第二是作用域：点源后调用方变量变成 `'set-in-script'`、函数存在（`fn_exists=True`）；改用 `&` 后变量仍是空（`var_is_null=True`）、函数不存在（`fn_exists=False`），互不污染。第三是原生命令退出判断：`cmd /c exit 7` 后 `LASTEXITCODE=7`，但 `dollar_question_mark=True` 且脚本没被 `$ErrorActionPreference='Stop'` 打断——**在 PowerShell 里原生命令非零退出默认不是 PowerShell 错误，只看 `$?` 或 `EA=Stop` 都会漏判失败**（PS 7.7.1 默认配置下进阶脚本也复现了 `$?` 为 True，下面 advNotes 里会讲怎么开启严格模式）。

## 常见报错与排查对照

线上部署脚本和 CI 里最常见的「假成功」「没生效」几乎都来自下表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 执行带空格路径脚本时报「无法将 xxx.ps1 项识别为 cmdlet」或把字符串原样打印到屏幕 | 把带空格路径的字符串直接写在行首执行，PowerShell 把字符串当表达式值输出而非命令 | 行首字符串路径前加 `&`，如 `& $exePath $arg1` |
| CI 日志里子脚本明明 `exit 3` 失败了，整个 Job 却绿色通过 | 外层脚本 `&` 调用子脚本后没有检查 `$LASTEXITCODE`，继续执行到末尾以 0 退出 | 外层调用后立刻 `if ($LASTEXITCODE -ne 0) { throw "子任务失败: $LASTEXITCODE" }`，或子脚本改用 `throw` 报错 |
| 点源了别人的脚本后自己的同名变量被改掉、出现奇怪函数 | 点源 `.` 在当前作用域执行，脚本里对同名变量的赋值直接覆盖外部变量 | 仅在加载纯函数库时点源；执行第三方业务脚本一律用 `&` |
| `cmd /c` 参数数组里含空格的字符串输出时外面多套了一层英文双引号 | `cmd.exe /c` 对参数列表有它自己的二次引号拼接规则，与 PowerShell 参数绑定叠加 | 简单命令把整段命令作为一个字符串元素传给 `/c`；复杂参数解析测试用 `node`/`python` 等标准 C argv 程序验证 |
| 原生命令明明失败返回非零，`$?` 还是 True 且脚本没进 catch | 默认 `$PSNativeCommandUseErrorActionPreference = $false`，原生退出码不参与 PowerShell 错误流 | 每次调用原生命令后检查 `$LASTEXITCODE`；或在 PS 7 脚本里设置 `$PSNativeCommandUseErrorActionPreference = $true` 配合 `try/catch` |

## 进阶实战：用真实子进程验证 exit、throw、return 与参数数组传递

进阶脚本（PS 7.7.1）启动多个全新 `pwsh -File` 子进程，分别测试「顶层 `exit 3`」「外层 `&` 调含 `exit 3` 的子脚本」「外层 `&` 调未捕获 `throw` 的子脚本」三种情况的完整标准输出和最终进程退出码；再在本进程测 `return` 早退、`try/catch` 拦截 throw、哈希表 Splatting，并用 `node -e` 回显 `process.argv` 验证数组参数原样传递。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$lab = Join-Path (Get-Location).Path 'adv-call-lab'
New-Item -ItemType Directory -Path $lab -Force | Out-Null
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$nl = "`n"

function Run-PsChild($filePath) {
  $exe = (Get-Process -Id $PID).Path
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $exe
  $psi.Arguments = '-NoProfile -ExecutionPolicy Bypass -File "{0}"' -f $filePath
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = [Text.Encoding]::UTF8
  $psi.StandardErrorEncoding = [Text.Encoding]::UTF8
  $psi.CreateNoWindow = $true
  $p = [System.Diagnostics.Process]::Start($psi)
  $so = $p.StandardOutput.ReadToEnd()
  $null = $p.StandardError.ReadToEnd()
  $p.WaitForExit()
  return [pscustomobject]@{ ExitCode = $p.ExitCode; Lines = @($so.Trim() -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' }) }
}

# 1. 顶层脚本直接 -File 运行遇到 exit 3
$topExit = Join-Path $lab 'top-exit.ps1'
[IO.File]::WriteAllText($topExit, "Write-Output 'top_before'" + $nl + "exit 3" + $nl + "Write-Output 'top_after'", $utf8NoBom)

# 2. 外层脚本通过 & 调用含 exit 3 的子脚本
$exitInner = Join-Path $lab 'exit-inner.ps1'
[IO.File]::WriteAllText($exitInner, "Write-Output 'inner_before_exit'" + $nl + "exit 3" + $nl + "Write-Output 'inner_after_exit'", $utf8NoBom)
$outerAmp = Join-Path $lab 'outer-amp.ps1'
[IO.File]::WriteAllText($outerAmp, "Write-Output 'outer_before'" + $nl + "& '$exitInner'" + $nl + "Write-Output ('after_amp LASTEXITCODE=' + `$LASTEXITCODE)" + $nl + "Write-Output 'outer_after_call'", $utf8NoBom)

# 3. 外层脚本通过 & 调用未捕获 throw 的子脚本
$throwInner = Join-Path $lab 'throw-inner.ps1'
[IO.File]::WriteAllText($throwInner, "throw 'inner-boom'", $utf8NoBom)
$outerThrow = Join-Path $lab 'outer-throw.ps1'
[IO.File]::WriteAllText($outerThrow, "Write-Output 'before_throw_call'" + $nl + "& '$throwInner'" + $nl + "Write-Output 'after_throw_call'", $utf8NoBom)

$rTop = Run-PsChild $topExit
$rAmp = Run-PsChild $outerAmp
$rThrow = Run-PsChild $outerThrow

# 4. 本地 return 与本地 try/catch 捕获子脚本 throw
$retScript = Join-Path $lab 'ret.ps1'
[IO.File]::WriteAllText($retScript, "return 'early-value'" + $nl + "Write-Output 'unreachable-in-ret'", $utf8NoBom)
$retOut = @(& $retScript)

$caughtMsg = ''
try { & $throwInner } catch { $caughtMsg = $_.Exception.Message }

# 5. 哈希表 splatting 与原生参数数组（用 node 回显真实 argv 避免 cmd /c 二次加引号）
$splatPath = Join-Path $lab 'echo-splat.ps1'
[IO.File]::WriteAllText($splatPath, "param([string]`$Name, [int]`$Count) 1..`$Count | ForEach-Object { Write-Output (`$Name + '-' + `$_) }", $utf8NoBom)
$splat = @{ Name = '小华'; Count = 2 }
$splatOut = @(& $splatPath @splat)

$jsEcho = 'console.log(JSON.stringify(process.argv.slice(1)))'
$argList = @('arg with spaces', 'quote"inside', 'x&y')
$jsonLine = (& node -e $jsEcho @argList | Out-String).Trim()
$decodedArgs = @($jsonLine | ConvertFrom-Json)
$argsExact = ($decodedArgs.Count -eq 3 -and $decodedArgs[0] -eq $argList[0] -and $decodedArgs[1] -eq $argList[1] -and $decodedArgs[2] -eq $argList[2])

Write-Output ("top_level_-File_exit_3: exit=$($rTop.ExitCode) lines=[$($rTop.Lines -join ' | ')]")
Write-Output ("inner_amp_exit_3: outer_process_exit=$($rAmp.ExitCode) lines=[$($rAmp.Lines -join ' | ')]")
Write-Output ("inner_amp_uncaught_throw: outer_process_exit=$($rThrow.ExitCode) lines=[$($rThrow.Lines -join ' | ')]")
Write-Output ("return_from_script: lines=$($retOut.Count) first=$($retOut[0])")
Write-Output ("throw_caught_by_local_try: caught_msg='$caughtMsg'")
Write-Output ("hashtable_splatting: count=$($splatOut.Count) values=$($splatOut -join ',')")
$null = & node -e 'process.exit(7)'
$ps7ExitCode = $LASTEXITCODE
$ps7QMark = $?

Write-Output ("native_arg_array_via_Node_argv: decoded_exact_match=$argsExact count=$($decodedArgs.Count) second_arg_len=$($decodedArgs[1].Length)")
Write-Output ("ps7_native_exit_7_check: LASTEXITCODE=$ps7ExitCode dollar_question_mark=$ps7QMark")
if ($ps7ExitCode -ne 7) { throw 'ps7 LASTEXITCODE check failed' }

if (-not ($rTop.ExitCode -eq 3 -and $rTop.Lines.Count -eq 1)) { throw 'top exit failed' }
if (-not ($rAmp.ExitCode -eq 0 -and ($rAmp.Lines -join '|') -eq 'outer_before|inner_before_exit|after_amp LASTEXITCODE=3|outer_after_call')) { throw 'amp inner exit failed' }
if (-not ($rThrow.ExitCode -eq 1 -and ($rThrow.Lines -join '|') -eq 'before_throw_call')) { throw 'uncaught throw failed' }
if ($retOut.Count -ne 1 -or $retOut[0] -ne 'early-value' -or $caughtMsg -ne 'inner-boom') { throw 'local return/throw failed' }
if ($splatOut.Count -ne 2 -or $splatOut[1] -ne '小华-2' -or -not $argsExact) { throw 'splat/native args failed' }

Write-Output 'ALL_ASSERTIONS_PASSED'
exit 0
```

上述进阶脚本同样在临时沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
top_level_-File_exit_3: exit=3 lines=[top_before]
inner_amp_exit_3: outer_process_exit=0 lines=[outer_before | inner_before_exit | after_amp LASTEXITCODE=3 | outer_after_call]
inner_amp_uncaught_throw: outer_process_exit=1 lines=[before_throw_call]
return_from_script: lines=1 first=early-value
throw_caught_by_local_try: caught_msg='inner-boom'
hashtable_splatting: count=2 values=小华-1,小华-2
native_arg_array_via_Node_argv: decoded_exact_match=True count=3 second_arg_len=12
ps7_native_exit_7_check: LASTEXITCODE=7 dollar_question_mark=True
ALL_ASSERTIONS_PASSED
```

三组子进程结果把 `exit` 的层级差异钉死了。直接 `-File` 跑顶层脚本遇到 `exit 3`：`exit=3`、只输出 `top_before`（后面行没跑）。但外层脚本 `&` 调用含 `exit 3` 的子脚本时：`inner_before_exit` 打印了、`inner_after_exit` 没打印，紧接着外层打印 `after_amp LASTEXITCODE=3` 和 `outer_after_call`，最后 **`outer_process_exit=0`**——`$LASTEXITCODE` 变成 3 了，可外层脚本最后一行正常执行完，PowerShell 宿主退出码就变成了 0！这就是子脚本 `exit` 在 CI 里制造假绿的完整链路。而第三组里子脚本未捕获 `throw 'inner-boom'`：`outer_process_exit=1` 且外层 `after_throw_call` **没有执行**，说明未捕获异常会冒泡终止整个调用链（而在本进程用 `try/catch` 包住 `&` 就能抓到 `caught_msg='inner-boom'` 继续跑）。此外 `return` 测试只返回 1 行 `early-value` 很干净；Splatting 输出 `小华-1,小华-2`；`node` 回显验证含空格、双引号、`&` 的三个参数 `count=3` 且 `decoded_exact_match=True`（含双引号的第二参数长度 `12`），说明 PowerShell 原生 `&` 数组参数传给标准 C 运行时程序是准确无损的。最后在 PS 7.7.1 默认设置下 `node -e process.exit(7)` 后同样得到 `LASTEXITCODE=7 dollar_question_mark=True`，证明「看 `$?` 判断原生命令」在 7.x 默认配置下同样不可靠。

## 注意事项与适用边界

- 路径字符串用双引号包起来但行首不加 `&` 时，PowerShell 只把它当一个字符串值输出而不执行——这是初学者最常遇到却查不到报错的现象
- `&` 调用外部 exe 的参数数组里如果含双引号或反斜杠结尾（如 Windows 路径末尾 `\`），传给不同原生程序的引号转义可能不同，跨程序调用复杂参数建议用响应文件（response file）或 JSON 配置文件
- `&` 和 `.` 的区别仅针对脚本/函数作用域；调用 `.exe` 等原生可执行文件永远在独立进程里运行，不存在点源进当前进程的说法
- 如果必须保证子脚本 `exit N` 也能终止整个构建，最干净的方式是让外层直接调用子进程（`& powershell/pwsh -File ...`）并显式 `exit $LASTEXITCODE` 透传，或在同一脚本里用 `throw` 而非 `exit`
