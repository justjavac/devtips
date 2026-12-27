---
title: Write-Debug 偏好状态机、-Debug 与流 5 重定向边界
slug: ps-write-debug-debugpreference-stream5-record
summary: 实测 $DebugPreference 各分支、-Debug 触发 Inquire 的真相与流 5 捕获编码。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-08-09'
publishedAt: '2026-08-09'
tags:
- powershell
- write-debug
- debugpreference
- redirection
- windows
---

调试 `Write-Debug` 为什么时有时无、为什么加 `-Debug` 反而在非交互环境报错、为什么 `-ErrorAction` 压不住它，核心都在 `$DebugPreference` 的枚举分支与第 5 号流的去向上。

在 Windows PowerShell 5.1（本机版本 5.1.26100.10248）中，`Write-Debug` 写的是第 5 号调试流，不走 `Write-Output` 的成功流 1，也不走 `Write-Host` 的宿主显示层——那两者的差异已有专文讲解，本篇只聚焦调试流状态机。本机子进程实测铁证是：`-Debug` 把偏好设为枚举 `Inquire`（值 3）而非 `Continue`（值 2）。一旦代码真执行 `Write-Debug`，宿主会尝试询问是否继续；在 `-NonInteractive` 下提示被禁用，直接抛出 `PSInvalidOperationException`。

另一个普遍误解是拿 `-ErrorAction` 管调试流：在 `'SilentlyContinue'` 下传 `-ErrorAction Stop` 或 `'Continue'` 都是 0 条输出且不抛错；在 `'Stop'` 偏好下无论 `-ErrorAction` 写 `SilentlyContinue`、`Continue` 还是 `Stop` 一律抛 `ActionPreferenceStopException`。原因是 `-ErrorAction` 只设置 `$ErrorActionPreference` 决定错误记录的响应方式，而 `Write-Debug` 走什么分支由 `$DebugPreference` 决定。

本文所有实验严格区分当前 PowerShell 进程安全区与隔离子进程：当前 PowerShell 进程只用局部 `'Continue'` 配合变量赋值捕获或文件重定向，绝不裸跑 `Stop`、`Inquire`、`Ignore` 或 `-Debug`（这些分支在抛错前后可能向宿主控制台写出带本地化前缀的调试行）。危险分支全在独立 `powershell.exe -NonInteractive -File` 子进程测试，子进程 stdout/stderr 被父进程重定向读走不打印，子脚本只写类型名、FQID 首段和 ASCII 布尔到结果文件，因此主脚本稳定输出 10 行 `=true` 标记。

## 操作与核心参数

下面这段核心代码完全在当前 PowerShell 进程内安全执行、不启动任何子进程：读取 `Message` 参数元数据与默认偏好，列出 `ActionPreference` 全部 6 个枚举值，在局部作用域用 `'Continue'` 和整数 `2` 捕获流 5 并检查 `DebugRecord` 类型、消息、`WriteDebugStream` 与属性数以及块外偏好恢复。

代码随后演示 `5>` 临时文件的 UTF-16LE 字节（长度 42、头四字节 `FFFE7300`、解码无前缀）与 `5>$null` 丢弃效果，最后确认简单函数没有 `-Debug` 参数。所有重定向对象均被变量接住或写盘，临时文件在 `finally` 删除。

```powershell
$ErrorActionPreference = 'Stop'
$out = @()
$wd = Get-Command Write-Debug
$msgP = $wd.ParameterSets[0].Parameters | Where-Object { $_.Name -eq 'Message' }
$out += ('param_sets=' + $wd.ParameterSets.Count + ' pos=' + $msgP.Position + ' mandatory=' + $msgP.IsMandatory)
$out += ('aliases=' + ($msgP.Aliases -join ',') + ' vfp=' + $msgP.ValueFromPipeline)
$out += ('default_pref=' + $DebugPreference.ToString() + ' default_set_null=' + ($null -eq $wd.DefaultParameterSet))
$vals = [Enum]::GetValues([System.Management.Automation.ActionPreference]) | Sort-Object { [int]$_ } | ForEach-Object { $_.ToString() + ':' + [int]$_ }
$out += ('enum=' + ($vals -join ','))
$recInfo = & {
  $DebugPreference = 'Continue'
  $arr = @(Write-Debug 'core_demo_msg' 5>&1)
  $d = $arr[0]
  'cnt=' + $arr.Count + ' type=' + $d.GetType().Name + ' msg=' + $d.Message + ' wds=' + $d.WriteDebugStream + ' props=' + @($d.PSObject.Properties).Count
}
$out += ('local_continue=' + $recInfo + ' outer_after=' + $DebugPreference.ToString())
$intInfo = & {
  $DebugPreference = 2
  $a = @(Write-Debug 'int_two' 5>&1)
  'var_type=' + $DebugPreference.GetType().Name + ' cnt=' + $a.Count
}
$out += ('local_int2=' + $intInfo)
$tmpF = Join-Path ([IO.Path]::GetTempPath()) ('core_wd_' + [guid]::NewGuid().ToString('N') + '.txt')
try {
  & { $DebugPreference = 'Continue'; Write-Debug 'stream5_file_ascii' 5>$tmpF }
  $b = [IO.File]::ReadAllBytes($tmpF)
  $head = ($b[0..3] | ForEach-Object { $_.ToString('X2') }) -join ''
  $txt = ([IO.File]::ReadAllText($tmpF)).TrimEnd("`r", "`n")
  $out += ('file5_bytes=' + $b.Length + ' head=' + $head + ' text=' + $txt)
} finally {
  if (Test-Path -LiteralPath $tmpF) { Remove-Item -LiteralPath $tmpF -Force }
}
$toNull = @(& { $DebugPreference = 'Continue'; Write-Debug 'discarded' 5>$null })
$out += ('redirect_5_to_null_returns=' + $toNull.Count)
function SimpleFn { Write-Debug 's' }
$hasDbgParam = (Get-Command SimpleFn).Parameters.ContainsKey('Debug')
$out += ('simple_fn_debug_param=' + [string]$hasDbgParam)
[Console]::Out.Write(($out -join "`n") + "`n")
```

| 本机 PowerShell 5.1 实测行为 | 默认值与取值范围 | 本机 PowerShell 5.1 实测行为 |
|---|---|---|
| `Write-Debug` 的 `-Message` 参数 | 位置 0、必传、类型 String，别名 `Msg` | 支持按值从管道绑定（`ValueFromPipeline` 为真），不支持按属性名绑定（该属性为假） |
| `$DebugPreference` 默认取值 | 枚举 `ActionPreference` 类型的默认实例 | 默认是 `SilentlyContinue`（整数值 0），直接丢弃消息，即使写 `5>&1` 捕获数也是 0 |
| 通用参数 `-Debug` 开关支持范围 | 高级函数与 cmdlet 自带，简单函数不具备 | 把偏好设为枚举 `Inquire`（整数值 3）而非 `Continue`；简单函数只把它当普通入参 |
| 流 5 合并重定向写法（采用 `5>&1` 形式） | 把第 5 号流合并进第 1 号成功输出流 | 元素为 `DebugRecord`，`.Message` 无前缀；用变量赋值或 `@()` 才能完整接住对象 |
| 文件重定向 `5>` 与追加 `5>>` | 写出 UTF-16LE 带 BOM 的文本文件 | `5>` 覆盖并带 BOM，`5>>` 追加且不重复 BOM；解码文本同样没有宿主前缀 |
| 偏好设为 `Stop` 之后的完整分支行为 | 触发 `ActionPreferenceStopException` | `try/catch` 可捕获且捕后继续；未捕获时终结整个 `-File` 脚本并以退出码 1 退出 |
| `DebugPreference` 特殊枚举值 | `Inquire`、`Ignore`、`Suspend` 三种分支 | `Inquire` 非交互抛错，`Ignore` 执行抛 `NotSupportedException`，`Suspend` 赋值抛转换错 |

## 无人值守任务采集调试旁路日志的落地场景

设想你要在任务计划程序里运行 PowerShell 5.1 巡检脚本：平时静默运行，排障时希望不改业务函数代码就能拿到诊断输出。如果直接在命令行给高级函数加 `-Debug`，交互终端里它弹出 `Inquire` 询问让你按回车继续；搬进 `-NonInteractive` 自动化环境后，函数内部一旦真写 `Write-Debug` 就会抛 `PSInvalidOperationException`（FQID 首段 `InvalidOperation`），无论 `5>&1` 还是 `5>$null` 都拦不住，因为失败发生在宿主询问环节而不是流 5 数据通道。`Get-ChildItem -Debug` 在单文件目录测试里没出错，只是因为那次枚举路径内部没写调试消息（返回 1 个 `FileInfo`、0 个 `DebugRecord`），`-Debug` 本身只改偏好、不生产内容。

无人值守下正确的对象通道做法是 `$records = @(& { $DebugPreference = 'Continue'; YourFunction } 5>&1)`：把偏好设为 `'Continue'` 并用变量赋值接住整个 `5>&1` 表达式，否则调试记录会流进成功输出管道被格式化打印。你会在 `$records` 里拿到类型为 `System.Management.Automation.DebugRecord` 的对象，读 `.Message` 得到不带 `DEBUG` 或中文宿主前缀的纯文本（连首尾空格都原样保留）。若函数同时返回业务对象并合并了 `5>&1`，数组里会混进 `DebugRecord`（本机实测 `DebugRecord` 排在业务对象之前），下游应按类型过滤或避免合并。文件通道则用 `& { $DebugPreference = 'Continue'; Write-Debug 'diag_marker' 5>$logFile }`，不碰宿主也不进成功流。

选择 `5>` 文件通道时必须知道它是 UTF-16LE 编码：本机实测 18 字符消息写入后是 42 字节（2 字节 BOM 加 18 字符与 CRLF 共 20 个字符乘 2），用默认 UTF-8 工具读会乱码，应用 `[IO.File]::ReadAllText` 读取。重复 `5>` 是覆盖，追加用 `5>>` 且不重复 BOM。作用域上，函数体内直接写 `$DebugPreference = 'Continue'` 只建函数局部变量，返回后调用方恢复默认枚举值，不会污染后续命令；临时测试建议包在局部 `& { ... }` 块内。不要把偏好设成 `'Ignore'` 或 `'Suspend'` 以为像错误流那样忽略或挂起：前者执行 `Write-Debug` 时抛 `NotSupportedException`，后者赋值阶段就被拒绝。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
function Invoke-WdChild([string]$name, [string]$code, [bool]$nonInteractive) {
  $cdir = Join-Path $env:TEMP ('wdc_' + $name + '_' + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $cdir | Out-Null
  $cfile = Join-Path $cdir 'child.ps1'
  $rfile = Join-Path $cdir 'result.txt'
  $full = "`$rfile = '" + $rfile + "'`nfunction Write-Res([string]`$s) { [System.IO.File]::WriteAllText(`$rfile, `$s, (New-Object System.Text.UTF8Encoding(`$false))) }`n" + $code + "`n[Environment]::Exit(0)`n"
  [System.IO.File]::WriteAllText($cfile, $full, [System.Text.Encoding]::ASCII)
  $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass')
  if ($nonInteractive) { $argList += '-NonInteractive' }
  $argList += @('-File', $cfile)
  $quoted = $argList | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } }
  $psi = [System.Diagnostics.ProcessStartInfo]::new()
  $psi.FileName = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
  $psi.UseShellExecute = $false
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  $psi.Arguments = ($quoted -join ' ')
  $p = [System.Diagnostics.Process]::new()
  $p.StartInfo = $psi
  try {
    [void]$p.Start()
    $p.StandardInput.Close()
    $tOut = $p.StandardOutput.ReadToEndAsync()
    $tErr = $p.StandardError.ReadToEndAsync()
    $exited = $p.WaitForExit(20000)
    if (-not $exited) { try { $p.Kill() } catch {} }
    $null = $p.WaitForExit(5000)
    $errTxt = ''
    try { $errTxt = $tErr.GetAwaiter().GetResult() } catch { $errTxt = '' }
    $outTxt = ''
    try { $outTxt = $tOut.GetAwaiter().GetResult() } catch { $outTxt = '' }
    $rcVal = -1
    if ($exited) { $rcVal = $p.ExitCode }
    $resTxt = if (Test-Path -LiteralPath $rfile) { [System.IO.File]::ReadAllText($rfile) } else { 'NO_RESULT_FILE' }
    return [pscustomobject]@{ Name = $name; Exited = $exited; Rc = $rcVal; Res = $resTxt; ErrLen = $errTxt.Length }
  } finally {
    $p.Dispose()
    try { if (Test-Path -LiteralPath $cdir) { Remove-Item -LiteralPath $cdir -Recurse -Force -ErrorAction SilentlyContinue } } catch {}
  }
}

$results = New-Object System.Collections.Generic.List[object]

$ok1 = $false
try {
  $wd = Get-Command Write-Debug
  $msgP = $wd.ParameterSets[0].Parameters | Where-Object { $_.Name -eq 'Message' }
  $ok1 = ($wd.ParameterSets.Count -eq 1 -and $wd.ParameterSets[0].Name -eq '__AllParameterSets' `
      -and ($null -eq $wd.DefaultParameterSet) -and [string]::IsNullOrEmpty($wd.DefaultParameterSet) -and [string]$wd.DefaultParameterSet -eq '' -and $msgP.ParameterType.FullName -eq 'System.String' `
      -and $msgP.Position -eq 0 -and $msgP.IsMandatory -eq $true -and $msgP.ValueFromPipeline -eq $true `
      -and $msgP.ValueFromPipelineByPropertyName -eq $false -and ($msgP.Aliases -join ',') -eq 'Msg' `
      -and $wd.CommandType.ToString() -eq 'Cmdlet' -and $wd.ModuleName -eq 'Microsoft.PowerShell.Utility' `
      -and $wd.ImplementingType.FullName -eq 'Microsoft.PowerShell.Commands.WriteDebugCommand')
} catch { $ok1 = $false }
[void]$results.Add([pscustomobject]@{ Key = 'wd_meta_message_param'; Ok = $ok1; Actual = 'meta' })

$ok2 = $false
try {
  $enumStr = (([Enum]::GetValues([System.Management.Automation.ActionPreference]) | Sort-Object { [int]$_ } | ForEach-Object { $_.ToString() + '=' + [int]$_ }) -join ',')
  $defCap = @(& { $DebugPreference = 'SilentlyContinue'; $a = @(Write-Debug 'm0' 5>&1); $a })
  $ok2 = ($enumStr -eq 'SilentlyContinue=0,Stop=1,Continue=2,Inquire=3,Ignore=4,Suspend=5' `
      -and $DebugPreference.ToString() -eq 'SilentlyContinue' `
      -and $DebugPreference.GetType().FullName -eq 'System.Management.Automation.ActionPreference' `
      -and $defCap.Count -eq 0)
} catch { $ok2 = $false }
[void]$results.Add([pscustomobject]@{ Key = 'action_pref_enum_and_default'; Ok = $ok2; Actual = 'enum' })

$ok3 = $false
$contActual = ''
try {
  $contCap = & {
    $DebugPreference = 'Continue'
    $arr = @(Write-Debug 'm1_positional' 5>&1)
    $d = $arr[0]
    $props = ($d.PSObject.Properties.Name | Sort-Object) -join ','
    $aliasRes = @(Write-Debug -Msg 'via_alias_msg' 5>&1)
    $pipeRes = @('via_pipe_string' | Write-Debug 5>&1)
    $spRes = @(Write-Debug '  sp: 100% [ok]  ' 5>&1)
    $invOk = ($null -ne $d.InvocationInfo) -and ($null -ne $d.PipelineIterationInfo)
    "prefType=" + $DebugPreference.GetType().Name + " cnt=" + $arr.Count + " type=" + $d.GetType().FullName + " msg=" + $d.Message + " tostring=" + $d.ToString() + " wds=" + [string]$d.WriteDebugStream + " wdsType=" + $d.WriteDebugStream.GetType().Name + " props=" + $props + " aliasCnt=" + $aliasRes.Count + " aliasMsg=" + $aliasRes[0].Message + " pipeCnt=" + $pipeRes.Count + " pipeMsg=" + $pipeRes[0].Message + " invOk=" + [string]$invOk + " spEq=" + [string]($spRes[0].Message -ceq '  sp: 100% [ok]  ')
  }
  $contActual = [string]$contCap
  $expCont = 'prefType=String cnt=1 type=System.Management.Automation.DebugRecord msg=m1_positional tostring=m1_positional wds=True wdsType=Boolean props=InvocationInfo,Message,PipelineIterationInfo,WriteDebugStream aliasCnt=1 aliasMsg=via_alias_msg pipeCnt=1 pipeMsg=via_pipe_string invOk=True spEq=True'
  $ok3 = ($contCap -eq $expCont -and $DebugPreference.ToString() -eq 'SilentlyContinue' -and $DebugPreference.GetType().Name -eq 'ActionPreference')
} catch { $contActual = $_.Exception.GetType().Name }
[void]$results.Add([pscustomobject]@{ Key = 'debugrecord_props_and_bind_modes'; Ok = $ok3; Actual = $contActual })

$ok4 = $false
try {
  $pTypes = & {
    $parts = @()
    $s1 = & { $DebugPreference = 'Continue'; $a = @(Write-Debug 'x' 5>&1); $DebugPreference.GetType().Name + ':' + $a.Count }
    $s2 = & { $DebugPreference = 0; $a = @(Write-Debug 'x' 5>&1); $DebugPreference.GetType().Name + ':' + $a.Count }
    $s3 = & { $DebugPreference = 2; $a = @(Write-Debug 'x' 5>&1); $DebugPreference.GetType().Name + ':' + $a.Count }
    $s4 = & { $DebugPreference = '0'; $a = @(Write-Debug 'x' 5>&1); $DebugPreference.GetType().Name + ':' + $a.Count }
    $s5 = & { $DebugPreference = [System.Management.Automation.ActionPreference]::Continue; $a = @(Write-Debug 'x' 5>&1); $DebugPreference.GetType().Name + ':' + $a.Count }
    $s6 = & { $DebugPreference = 'continue'; $a = @(Write-Debug 'x' 5>&1); $DebugPreference.GetType().Name + ':' + $a.Count }
    $parts = @($s1, $s2, $s3, $s4, $s5, $s6)
    $parts -join '|'
  }
  $ok4 = ($pTypes -eq 'String:1|Int32:0|Int32:1|String:0|ActionPreference:1|String:1')
} catch { $pTypes = $_.Exception.GetType().Name }
[void]$results.Add([pscustomobject]@{ Key = 'local_assign_type_vs_consume'; Ok = $ok4; Actual = [string]$pTypes })

$ok5 = $false
$tmpF = Join-Path $env:TEMP ('wdbf_' + [guid]::NewGuid().ToString('N') + '.txt')
$fileActual = ''
try {
  & { $DebugPreference = 'Continue'; Write-Debug 'stream5_file_ascii' 5>$tmpF }
  $b1 = [System.IO.File]::ReadAllBytes($tmpF)
  & { $DebugPreference = 'Continue'; Write-Debug 'stream5_file_ascii' 5>$tmpF }
  $b2 = [System.IO.File]::ReadAllBytes($tmpF)
  $hex1 = ($b2[0..3] | ForEach-Object { $_.ToString('X2') }) -join ''
  $hexTail = ($b2[($b2.Length - 4)..($b2.Length - 1)] | ForEach-Object { $_.ToString('X2') }) -join ''
  $txtBack = ([System.IO.File]::ReadAllText($tmpF)).TrimEnd("`r", "`n")
  & { $DebugPreference = 'Continue'; Write-Debug 'stream5_file_ascii' 5>>$tmpF }
  $b3 = [System.IO.File]::ReadAllBytes($tmpF)
  $txt3 = ([System.IO.File]::ReadAllText($tmpF)).TrimEnd("`r", "`n")
  $lines3 = $txt3 -split "`r`n"
  $fffe = 0
  for ($i = 0; $i -lt $b3.Length - 1; $i++) { if ($b3[$i] -eq 0xFF -and $b3[$i + 1] -eq 0xFE) { $fffe++ } }
  $fileActual = "$($b1.Length)/$($b2.Length)/$($b3.Length)/$hex1/$hexTail/$fffe/$($lines3.Count)"
  $objCap = & { $DebugPreference = 'Continue'; $a = @(Write-Debug 'stream5_file_ascii' 5>&1); $a }
  $ok5 = ($b1.Length -eq 42 -and $b2.Length -eq 42 -and $b3.Length -eq 82 -and $hex1 -eq 'FFFE7300' `
      -and $hexTail -eq '0D000A00' -and $fffe -eq 1 -and $txtBack -eq 'stream5_file_ascii' `
      -and -not $txtBack.Contains('DEBUG:') -and $lines3.Count -eq 2 -and $lines3[0] -eq 'stream5_file_ascii' -and $lines3[1] -eq 'stream5_file_ascii' `
      -and $objCap.Count -eq 1 -and $objCap[0].Message -eq 'stream5_file_ascii')
} catch { $fileActual = 'ERR ' + $_.Exception.GetType().Name }
finally { try { if (Test-Path -LiteralPath $tmpF) { Remove-Item -LiteralPath $tmpF -Force } } catch {} }
[void]$results.Add([pscustomobject]@{ Key = 'stream5_file_utf16le_and_overwrite'; Ok = $ok5; Actual = $fileActual })

$ok6 = $false
$simpleActual = ''
try {
  function SimpleWD { Write-Debug 'simple_msg' }
  function SimpleArgs { $args.Count.ToString() + ':' + ($args -join ',') }
  function SetLocalWD { $DebugPreference = 'Continue' }
  $cmdSimple = Get-Command SimpleWD
  $simpleDefault = @(SimpleWD 5>&1)
  $simpleCont = @(& { $DebugPreference = 'Continue'; SimpleWD } 5>&1)
  $sArgs = SimpleArgs -Debug
  SetLocalWD
  $simpleActual = "hasDbg=" + $cmdSimple.Parameters.ContainsKey('Debug') + " def=" + $simpleDefault.Count + " cont=" + $simpleCont.Count + " args=" + $sArgs + " outer=" + $DebugPreference.ToString()
  $ok6 = (-not $cmdSimple.Parameters.ContainsKey('Debug') -and $simpleDefault.Count -eq 0 `
      -and $simpleCont.Count -eq 1 -and $simpleCont[0].GetType().Name -eq 'DebugRecord' `
      -and $simpleCont[0].Message -eq 'simple_msg' -and $sArgs -eq '1:-Debug' `
      -and $DebugPreference.ToString() -eq 'SilentlyContinue' -and $DebugPreference.GetType().Name -eq 'ActionPreference')
} catch { $simpleActual = 'ERR ' + $_.Exception.GetType().Name }
[void]$results.Add([pscustomobject]@{ Key = 'simple_fn_scope_and_dash_debug_arg'; Ok = $ok6; Actual = $simpleActual })

$ok7 = $false
$advActual = ''
$gdir = Join-Path $env:TEMP ('wdgci_' + [guid]::NewGuid().ToString('N'))
try {
  function AdvWD { [CmdletBinding()] param(); Write-Debug 'adv_msg'; [pscustomobject]@{ Tag = 'ret'; Pref = [string]$DebugPreference } }
  function AdvEA2 { [CmdletBinding()] param(); Write-Debug 'adea'; 'AFTER_STR' }
  $advPlain = @(AdvWD 5>&1)
  $advOuterCont = @(& { $DebugPreference = 'Continue'; AdvWD } 5>&1)
  $advEaCont = @(& { $DebugPreference = 'Continue'; AdvEA2 -ErrorAction Stop } 5>&1)
  New-Item -ItemType Directory -Path $gdir | Out-Null
  Set-Content -LiteralPath (Join-Path $gdir 'a.txt') -Value 'hi' -NoNewline -Encoding ASCII
  $gci = @(Get-ChildItem -LiteralPath $gdir -Debug 5>&1)
  $gciDrecs = @($gci | Where-Object { $_ -is [System.Management.Automation.DebugRecord] })
  $advActual = "p=" + $advPlain.Count + ":" + $advPlain[0].GetType().Name + ":" + $advPlain[0].Pref + " c=" + $advOuterCont.Count + ":" + (($advOuterCont | ForEach-Object { $_.GetType().Name }) -join ',') + ":" + $advOuterCont[1].Pref + " ea=" + $advEaCont.Count + ":" + (($advEaCont | ForEach-Object { $_.GetType().Name }) -join ',') + " gci=" + $gci.Count + ":" + $gciDrecs.Count
  $ok7 = ($advPlain.Count -eq 1 -and $advPlain[0].GetType().Name -eq 'PSCustomObject' -and $advPlain[0].Pref -eq 'SilentlyContinue' `
      -and $advOuterCont.Count -eq 2 -and $advOuterCont[0].GetType().Name -eq 'DebugRecord' -and $advOuterCont[0].Message -eq 'adv_msg' `
      -and $advOuterCont[1].GetType().Name -eq 'PSCustomObject' -and $advOuterCont[1].Pref -eq 'Continue' `
      -and $advEaCont.Count -eq 2 -and (($advEaCont | ForEach-Object { $_.GetType().Name }) -join ',') -eq 'DebugRecord,String' `
      -and $gci.Count -eq 1 -and $gciDrecs.Count -eq 0)
} catch { $advActual = 'ERR ' + $_.Exception.GetType().Name }
finally { try { if (Test-Path -LiteralPath $gdir) { Remove-Item -LiteralPath $gdir -Recurse -Force } } catch {} }
[void]$results.Add([pscustomobject]@{ Key = 'adv_fn_stream_and_gci_debug'; Ok = $ok7; Actual = $advActual })

$c1 = Invoke-WdChild 'adv_debug_inquire' @'
$lines = @()
$script:cap1 = ''
$script:cap0 = ''
function AdvP { [CmdletBinding()] param(); $s = $DebugPreference.ToString() + '|' + $DebugPreference.GetType().Name + '|' + [string]$PSBoundParameters['Debug']; if ($PSBoundParameters.ContainsKey('Debug')) { $script:cap1 = $s } else { $script:cap0 = $s } }
AdvP -Debug
AdvP
$lines += ('p1=' + $script:cap1 + ' p0=' + $script:cap0)
function AdvD { [CmdletBinding()] param(); Write-Debug 'adv_d_msg'; 'AFTER' }
try { $a = @(AdvD -Debug 5>&1); $lines += ('advD NO_THROW ' + $a.Count) } catch {
  $msgHasChinese = ($_.Exception.Message -match '[^\x20-\x7e]')
  $lines += ('advD ' + $_.Exception.GetType().FullName + '|' + (($_.FullyQualifiedErrorId -split ',')[0]) + '|nonascii=' + [string]$msgHasChinese)
}
$DebugPreference = 'Inquire'
try { $null = @(Write-Debug 'inq_m' 5>&1); $lines += 'inq NO_THROW' } catch { $lines += ('inq ' + $_.Exception.GetType().FullName + '|' + (($_.FullyQualifiedErrorId -split ',')[0])) }
$DebugPreference = 'SilentlyContinue'
function AdvF { [CmdletBinding()] param(); $p = $DebugPreference.ToString(); $a = @(Write-Debug 'inside' 5>&1); $script:capF = "pref=" + $p + " dbgCnt=" + $a.Count }
AdvF -Debug:$false
$lines += ('advF ' + $script:capF)
Write-Res ($lines -join ' | ')
'@ $true
$exp1 = 'p1=Inquire|ActionPreference|True p0=SilentlyContinue|ActionPreference| | advD System.Management.Automation.PSInvalidOperationException|InvalidOperation|nonascii=True | inq System.Management.Automation.PSInvalidOperationException|InvalidOperation | advF pref=SilentlyContinue dbgCnt=0'
$ok8 = ($c1.Exited -eq $true -and $c1.Rc -eq 0 -and $c1.ErrLen -eq 0 -and $c1.Res -eq $exp1)
[void]$results.Add([pscustomobject]@{ Key = 'dash_debug_sets_inquire_throws'; Ok = $ok8; Actual = $c1.Res })

$c2 = Invoke-WdChild 'self_debug_and_conv' @'
$lines = @()
foreach ($v in @('continue', 0, 2, '0')) {
  $DebugPreference = $v
  $lines += ($v.GetType().Name + '->' + $DebugPreference.GetType().Name + ':' + $DebugPreference.ToString())
}
try { $a = @(Write-Debug 'self_d' -Debug 5>&1); $lines += ('selfD NO_THROW cnt=' + $a.Count) } catch { $lines += ('selfD ' + $_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0])) }
$DebugPreference = 'Continue'
$b = @(Write-Debug 'self_d_false' -Debug:$false 5>&1)
$c = @(Write-Debug 'self_d_ctrl' 5>&1)
$lines += ('df=' + $b.Count + ' ctrl=' + $c.Count + ' ctrlMsg=' + $c[0].Message)
Write-Res ($lines -join ' | ')
'@ $true
$exp2 = 'String->ActionPreference:Continue | Int32->ActionPreference:SilentlyContinue | Int32->ActionPreference:Continue | String->ActionPreference:SilentlyContinue | selfD PSInvalidOperationException:InvalidOperation | df=0 ctrl=1 ctrlMsg=self_d_ctrl'
$ok9 = ($c2.Exited -eq $true -and $c2.Rc -eq 0 -and $c2.ErrLen -eq 0 -and $c2.Res -eq $exp2)
[void]$results.Add([pscustomobject]@{ Key = 'self_debug_flag_and_global_types'; Ok = $ok9; Actual = $c2.Res })

$c3 = Invoke-WdChild 'dash_debug_redir_modes' @'
function AdvD { [CmdletBinding()] param(); Write-Debug 'adv_d_msg'; 'AFTER' }
$DebugPreference = 'Continue'
$lines = @()
foreach ($mode in @('5>&1', '5>$null', 'none')) {
  try {
    if ($mode -eq '5>&1') { $a = @(AdvD -Debug 5>&1) }
    elseif ($mode -eq '5>$null') { $a = @(AdvD -Debug 5>$null) }
    else { $a = @(AdvD -Debug) }
    $lines += ('mode ' + $mode + ' NO_THROW cnt=' + $a.Count)
  } catch {
    $lines += ('mode ' + $mode + ' ' + $_.Exception.GetType().FullName + ':' + (($_.FullyQualifiedErrorId -split ',')[0]))
  }
}
Write-Res ($lines -join ' | ')
'@ $true
$exp3 = 'mode 5>&1 System.Management.Automation.PSInvalidOperationException:InvalidOperation | mode 5>$null System.Management.Automation.PSInvalidOperationException:InvalidOperation | mode none System.Management.Automation.PSInvalidOperationException:InvalidOperation'
$ok10 = ($c3.Exited -eq $true -and $c3.Rc -eq 0 -and $c3.ErrLen -eq 0 -and $c3.Res -eq $exp3)
[void]$results.Add([pscustomobject]@{ Key = 'dash_debug_stream5_cannot_catch'; Ok = $ok10; Actual = $c3.Res })

$bad = @($results | Where-Object { -not $_.Ok })
if ($results.Count -ne 10 -or $bad.Count -gt 0) {
  foreach ($b in $bad) { [Console]::Error.WriteLine('FAILED ' + $b.Key + ' :: ' + $b.Actual) }
  exit 1
}
$lines = foreach ($r in $results) { $r.Key + '=true' }
[Console]::Out.Write(($lines -join "`n") + "`n")
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
wd_meta_message_param=true
action_pref_enum_and_default=true
debugrecord_props_and_bind_modes=true
local_assign_type_vs_consume=true
stream5_file_utf16le_and_overwrite=true
simple_fn_scope_and_dash_debug_arg=true
adv_fn_stream_and_gci_debug=true
dash_debug_sets_inquire_throws=true
self_debug_flag_and_global_types=true
dash_debug_stream5_cannot_catch=true
```

![Write-Debug 偏好状态机、-Debug 与流 5 重定向边界 终端实测输出截图](/images/ps-write-debug-debugpreference-stream5-record-output.png)

前两组 `wd_meta_message_param=true` 与 `action_pref_enum_and_default=true` 打基础。`Get-Command Write-Debug` 只有 1 个参数集 `'__AllParameterSets'`，`DefaultParameterSet` 读回是 **`$null`**（字符串拼接显示为空，但直接 `-eq ''` 为假，我们断言 `$null -eq` 为真；读参数要用 `Where-Object` 枚举，别用 `.Parameters['Message']` 索引器）。`Message` 参数类型为 `System.String`、位置 0、`IsMandatory` 与 `ValueFromPipeline` 为真、`ValueFromPipelineByPropertyName` 为假、别名 `'Msg'`；`CommandType` 为 `Cmdlet`，模块名 `Microsoft.PowerShell.Utility`，实现类为 `Microsoft.PowerShell.Commands.WriteDebugCommand`。枚举按数值排序精确为 `SilentlyContinue:0,Stop:1,Continue:2,Inquire:3,Ignore:4,Suspend:5`。默认 `$DebugPreference` 是 `ActionPreference` 类型的 `SilentlyContinue`，默认下即使写 `5>&1` 捕获数也是 0。

第 3、4 组 `debugrecord_props_and_bind_modes=true` 与 `local_assign_type_vs_consume=true` 拆开记录结构与变量类型两层。局部 `'Continue'` 块内位置参数 `'m1_positional'`、别名 `-Msg 'via_alias_msg'`、管道 `'via_pipe_string' | Write-Debug` 各捕获 1 条 `DebugRecord`，`.Message` 与 `.ToString()` 严格等于原串且无前缀；含首尾空格的 17 字符 `'  sp: 100% [ok]  '` 也按 `-ceq` 原样保留。`WriteDebugStream` 是 `Boolean` 的 `True`，4 个排序属性为 `'InvocationInfo,Message,PipelineIterationInfo,WriteDebugStream'`，两个信息属性非空。块内局部变量类型是 `String` 而块外恢复 `ActionPreference`。全新局部块分别赋 `'Continue'`、`0`、`2`、`'0'`、枚举 `Continue`、小写 `'continue'`，得到的类型加捕获数依次为 `String:1|Int32:0|Int32:1|String:0|ActionPreference:1|String:1`——局部新建变量不做赋值期枚举转换，但 `Write-Debug` 消费时会按 `ActionPreference` 解析数值 0、数字串 `'0'` 与整数 `2`。

第 5、6、7 组覆盖文件编码与函数边界。`stream5_file_utf16le_and_overwrite=true` 验证两次 `5>` 长度均为 42（覆盖）、头四字节 `FFFE7300`、尾四字节 `0D000A00`、解码去尾换行文本为 `'stream5_file_ascii'` 且无 `DEBUG:`；随后 `5>>` 追加到 82 字节且 `FFFE` 只出现一次、去尾换行切分为 2 行原文，对照 `5>&1` 对象同样无前缀。`simple_fn_scope_and_dash_debug_arg=true` 证明简单函数 `SimpleWD` 无 `Debug` 参数键，传 `-Debug` 给简单参数函数得到 `'1:-Debug'`（进了 `$args`）；默认捕获 0 条，调用方局部 `Continue` 下捕获 1 条 `DebugRecord`，函数内改偏好的 `SetLocalWD` 不外泄。`adv_fn_stream_and_gci_debug=true` 显示高级函数 `AdvWD` 默认只返回 1 个 `PSCustomObject`，外层 `'Continue'` 下合并返回 `'DebugRecord,PSCustomObject'`（`Pref` 均为 `'Continue'`）；给函数传 `-ErrorAction Stop` 在外层 `Continue` 下也出 `'DebugRecord,String'`。`Get-ChildItem -Debug` 返回 1 个文件、0 个调试记录。

末三组在子进程里完成危险状态测试。`dash_debug_sets_inquire_throws=true` 验证 `AdvP -Debug` 得到 `'Inquire|ActionPreference|True'` 而不加 `-Debug` 是 `'SilentlyContinue|ActionPreference|'`；`AdvD -Debug` 在 `-NonInteractive` 下抛 `System.Management.Automation.PSInvalidOperationException`、FQID 首段 `InvalidOperation`、消息含非 ASCII 字符，与显式设 `'Inquire'` 抛出的类型和 FQID 完全一致；`AdvF -Debug:$false` 则保持 `SilentlyContinue` 且 0 条记录。`self_debug_flag_and_global_types=true` 验证已存在全局变量赋值会做转换：`String->ActionPreference:Continue | Int32->ActionPreference:SilentlyContinue | Int32->ActionPreference:Continue | String->ActionPreference:SilentlyContinue`；cmdlet 自身传 `-Debug` 抛 `PSInvalidOperationException:InvalidOperation`，外层 `'Continue'` 下传 `-Debug:$false` 得 `df = 0`（0 条），控制组 `ctrl = 1` 且消息为 `'self_d_ctrl'`。`dash_debug_stream5_cannot_catch=true` 证明外层 `'Continue'` 下 `AdvD -Debug` 在 `5>&1`、`5>$null`、不重定向三种方式下都抛 `PSInvalidOperationException`（FQID `InvalidOperation`）——`Inquire` 提示失败在宿主层，重定向流 5 拦不住。

## 常见报错与排查对照

下面这张对照表汇总 `Write-Debug` 在函数封装、参数开关与流 5 捕获中最典型的症状、根因与处理办法，表里不含竖线分隔的歧义写法，可直接对照报错类型检索。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 高级函数加 `-Debug` 在无人值守环境报错 | -Debug 把偏好设为 Inquire 触发宿主提示，非交互模式禁用提示 | 改用局部作用域设 `$DebugPreference` 为 Continue，或改走显式参数传日志开关 |
| `5>&1` 捕获结果为空数组 | 当前偏好是 `SilentlyContinue` 或本次调用带了 `-Debug:$false` | 在局部 `& {}` 块内把偏好设为 Continue，并检查调用参数里是否关闭了开关 |
| `-ErrorAction Stop` 没有打开调试输出 | -ErrorAction 只改 `$ErrorActionPreference`，不能让静默调试流发声 | 调试流用 `$DebugPreference` 控制，不要把 `-ErrorAction` 当调试开关 |
| `Stop` 下传 `-ErrorAction SilentlyContinue` 仍抛错 | Write-Debug 在 Stop 偏好下直接执行终止动作，ErrorAction 无法压制 | 用 `try/catch` 捕获 `ActionPreferenceStopException`，或改用局部 Continue |
| 函数返回数组里混入陌生类型对象 | 合并流 5 后 `DebugRecord` 与业务对象一起进入返回管道 | 调用方按 `DebugRecord` 类型筛选，或改用 `5>` 写文件旁路而不合并流 |
| `5>` 写出的调试日志外部读取乱码 | PS 5.1 文件重定向使用 UTF-16LE 编码且带 BOM | 按 UTF-16LE 读取文件，例如使用 `[IO.File]::ReadAllText` |
| 简单函数传 `-Debug` 被当作普通参数 | 没有 `[CmdletBinding()]` 的简单函数不含 `-Debug` 通用参数 | 给函数加 `[CmdletBinding()]` 使其支持通用参数，或自定义显式参数名 |

## Stop、Inquire、Ignore 矩阵与动态作用域

进阶脚本专攻偏好状态机的异常分支与作用域：完整测试 `Stop` 与 `-ErrorAction` 交叉矩阵、无捕获时进程退出码、`Suspend`/`Ignore`/非法值赋值的异常类型与 FQID，以及动态作用域遮蔽和跨函数捕获边界。

危险测试合并进 6 个隔离子进程（相近矩阵分两段写入结果文件），子进程 stdout/stderr 由父进程异步读走只测长度不打印，主脚本 stderr 保持 0 字节。

```powershell
$ErrorActionPreference = 'Stop'
function Invoke-WdChild([string]$name, [string]$code, [bool]$nonInteractive) {
  $cdir = Join-Path $env:TEMP ('wdc_' + $name + '_' + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $cdir | Out-Null
  $cfile = Join-Path $cdir 'child.ps1'
  $rfile = Join-Path $cdir 'result.txt'
  $full = "`$rfile = '" + $rfile + "'`nfunction Write-Res([string]`$s) { [System.IO.File]::WriteAllText(`$rfile, `$s, (New-Object System.Text.UTF8Encoding(`$false))) }`n" + $code + "`n[Environment]::Exit(0)`n"
  [System.IO.File]::WriteAllText($cfile, $full, [System.Text.Encoding]::ASCII)
  $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass')
  if ($nonInteractive) { $argList += '-NonInteractive' }
  $argList += @('-File', $cfile)
  $quoted = $argList | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } }
  $psi = [System.Diagnostics.ProcessStartInfo]::new()
  $psi.FileName = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
  $psi.UseShellExecute = $false
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  $psi.Arguments = ($quoted -join ' ')
  $p = [System.Diagnostics.Process]::new()
  $p.StartInfo = $psi
  try {
    [void]$p.Start()
    $p.StandardInput.Close()
    $tOut = $p.StandardOutput.ReadToEndAsync()
    $tErr = $p.StandardError.ReadToEndAsync()
    $exited = $p.WaitForExit(20000)
    if (-not $exited) { try { $p.Kill() } catch {} }
    $null = $p.WaitForExit(5000)
    $errTxt = ''
    try { $errTxt = $tErr.GetAwaiter().GetResult() } catch { $errTxt = '' }
    $outTxt = ''
    try { $outTxt = $tOut.GetAwaiter().GetResult() } catch { $outTxt = '' }
    $rcVal = -1
    if ($exited) { $rcVal = $p.ExitCode }
    $resTxt = if (Test-Path -LiteralPath $rfile) { [System.IO.File]::ReadAllText($rfile) } else { 'NO_RESULT_FILE' }
    return [pscustomobject]@{ Name = $name; Exited = $exited; Rc = $rcVal; Res = $resTxt; ErrLen = $errTxt.Length; OutLen = $outTxt.Length }
  } finally {
    $p.Dispose()
    try { if (Test-Path -LiteralPath $cdir) { Remove-Item -LiteralPath $cdir -Recurse -Force -ErrorAction SilentlyContinue } } catch {}
  }
}

$results = New-Object System.Collections.Generic.List[object]

$ok1 = $false
$mainActual = ''
try {
  $toNull = @(& { $DebugPreference = 'Continue'; Write-Debug 'to_null' 5>$null })
  $mergeCap = @(& { $DebugPreference = 'Continue'; Write-Debug 'merge_me'; 'ok_return' } 5>&1)
  $pipeCap = @(& { $DebugPreference = 'Continue'; $a = @('piped_dbg' | Write-Debug 5>&1); $a })
  $defNoMerge = @(& { $DebugPreference = 'SilentlyContinue'; Write-Debug 'hidden_dbg'; 'only_ret' })
  $mainActual = "null=" + $toNull.Count + " merge=" + $mergeCap.Count + ":" + (($mergeCap | ForEach-Object { $_.GetType().Name }) -join ',') + " pipe=" + $pipeCap.Count + " def=" + $defNoMerge.Count + ":" + ($defNoMerge -join ',')
  $ok1 = ($toNull.Count -eq 0 -and $mergeCap.Count -eq 2 `
      -and $mergeCap[0].GetType().FullName -eq 'System.Management.Automation.DebugRecord' `
      -and $mergeCap[0].Message -eq 'merge_me' -and $mergeCap[1] -eq 'ok_return' `
      -and $pipeCap.Count -eq 1 -and $pipeCap[0].Message -eq 'piped_dbg' `
      -and $defNoMerge.Count -eq 1 -and $defNoMerge[0] -eq 'only_ret')
} catch { $mainActual = 'ERR ' + $_.Exception.GetType().Name }
[void]$results.Add([pscustomobject]@{ Key = 'main_safe_stream5_capture_modes'; Ok = $ok1; Actual = $mainActual })

$cA = Invoke-WdChild 'stop_matrix' @'
$lines = @()
$DebugPreference = 'Stop'
$c1 = ''
try { Write-Debug 's1' 5>&1 | Out-Null; $c1 = 'NO_THROW' } catch { $c1 = 'CAUGHT ' + $_.Exception.GetType().FullName + ':' + (($_.FullyQualifiedErrorId -split ',')[0]) }
$c1after = 'AFTER1_YES'
$lines += ($c1 + ' ' + $c1after)
foreach ($ea in @('SilentlyContinue','Continue','Stop')) {
  $r = ''
  try { $a = @(Write-Debug 's_ea' -ErrorAction $ea 5>&1); $r = 'NO_THROW cnt=' + $a.Count } catch { $r = 'THREW ' + $_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0]) }
  $lines += ('ea_' + $ea + '=' + $r)
}
$DebugPreference = 'SilentlyContinue'
foreach ($ea in @('Continue','Stop')) {
  $a = @(Write-Debug 's_low' -ErrorAction $ea 5>&1)
  $lines += ('low_' + $ea + '_cnt=' + $a.Count)
}
Write-Res ($lines -join ' | ')
'@ $true
$expA = 'CAUGHT System.Management.Automation.ActionPreferenceStopException:ActionPreferenceStop AFTER1_YES | ea_SilentlyContinue=THREW ActionPreferenceStopException:ActionPreferenceStop | ea_Continue=THREW ActionPreferenceStopException:ActionPreferenceStop | ea_Stop=THREW ActionPreferenceStopException:ActionPreferenceStop | low_Continue_cnt=0 | low_Stop_cnt=0'
$ok2 = ($cA.Exited -eq $true -and $cA.Rc -eq 0 -and $cA.ErrLen -eq 0 -and $cA.Res -eq $expA)
[void]$results.Add([pscustomobject]@{ Key = 'stop_try_catch_and_ea_matrix'; Ok = $ok2; Actual = $cA.Res })

$cB = Invoke-WdChild 'stop_fatal' @'
$DebugPreference = 'Stop'
Write-Debug 'fatal_m'
Write-Res 'SHOULD_NOT_REACH'
'@ $true
$ok3 = ($cB.Exited -eq $true -and $cB.Rc -eq 1 -and $cB.Res -eq 'NO_RESULT_FILE' -and $cB.ErrLen -gt 0)
[void]$results.Add([pscustomobject]@{ Key = 'stop_uncaught_exit1_no_result'; Ok = $ok3; Actual = ("exited=" + $cB.Exited + " rc=" + $cB.Rc + " err=" + $cB.ErrLen + " res=" + $cB.Res) })

$cCD = Invoke-WdChild 'invalid_and_ignore' @'
$lines = @()
$lines += ('enum_suspend_defined=' + [Enum]::IsDefined([System.Management.Automation.ActionPreference], 'Suspend'))
foreach ($v in @('Suspend', 'NotAnAction', 99)) {
  try { $DebugPreference = $v; $lines += (($v.ToString()) + ':ASSIGN_OK:' + $DebugPreference.ToString()) } catch { $lines += (($v.ToString()) + ':' + $_.Exception.GetType().FullName + ':' + (($_.FullyQualifiedErrorId -split ',')[0])) }
}
$DebugPreference = 'SilentlyContinue'
$lines += ('restored=' + $DebugPreference.ToString())
$sPart1 = $lines -join ' | '
$out = ''
try { $DebugPreference = 'Ignore'; $out += 'assign_ok pref=' + $DebugPreference.ToString() + ' type=' + $DebugPreference.GetType().Name } catch { $out += 'assign_err' }
try { $null = @(Write-Debug 'ig_m' 5>&1); $out += ' write_NO_ERR' } catch { $out += ' write_THREW ' + $_.Exception.GetType().FullName + ':' + (($_.FullyQualifiedErrorId -split ',')[0]) }
Write-Res ($sPart1 + ' ;; ' + $out)
'@ $true
$pCD = $cCD.Res -split ' ;; '
$expC = 'enum_suspend_defined=True | Suspend:System.Management.Automation.ArgumentTransformationMetadataException:RuntimeException | NotAnAction:System.Management.Automation.ArgumentTransformationMetadataException:RuntimeException | 99:System.Management.Automation.ArgumentTransformationMetadataException:RuntimeException | restored=SilentlyContinue'
$expD = 'assign_ok pref=Ignore type=ActionPreference write_THREW System.NotSupportedException:System.NotSupportedException'
$ok4 = ($cCD.Exited -eq $true -and $cCD.Rc -eq 0 -and $cCD.ErrLen -eq 0 -and $pCD.Count -eq 2 -and $pCD[0] -eq $expC)
[void]$results.Add([pscustomobject]@{ Key = 'pref_suspend_and_invalid_rejected'; Ok = $ok4; Actual = $cCD.Res })
$ok5 = ($cCD.Exited -eq $true -and $cCD.Rc -eq 0 -and $cCD.ErrLen -eq 0 -and $pCD.Count -eq 2 -and $pCD[1] -eq $expD)
[void]$results.Add([pscustomobject]@{ Key = 'pref_ignore_assign_ok_write_throws'; Ok = $ok5; Actual = $cCD.Res })

$cE = Invoke-WdChild 'adv_ea_flags' @'
function AdvEA { [CmdletBinding()] param(); Write-Debug 'adea'; 'AFTER_STR' }
$res = @()
foreach ($m in @('plain','ea_stop','ea_silently','ea_continue')) {
  if ($m -eq 'plain') { $a = @(AdvEA 5>&1) }
  elseif ($m -eq 'ea_stop') { $a = @(AdvEA -ErrorAction Stop 5>&1) }
  elseif ($m -eq 'ea_silently') { $a = @(AdvEA -ErrorAction SilentlyContinue 5>&1) }
  else { $a = @(AdvEA -ErrorAction Continue 5>&1) }
  $res += ($m + ':cnt=' + $a.Count + ':types=' + (($a | ForEach-Object { $_.GetType().Name }) -join ',') + ':msg=' + $(if ($a.Count -eq 1) { [string]$a[0] } else { 'NONE' }))
}
Write-Res ($res -join ' | ')
'@ $true
$expE = 'plain:cnt=1:types=String:msg=AFTER_STR | ea_stop:cnt=1:types=String:msg=AFTER_STR | ea_silently:cnt=1:types=String:msg=AFTER_STR | ea_continue:cnt=1:types=String:msg=AFTER_STR'
$ok6 = ($cE.Exited -eq $true -and $cE.Rc -eq 0 -and $cE.ErrLen -eq 0 -and $cE.Res -eq $expE)
[void]$results.Add([pscustomobject]@{ Key = 'adv_ea_default_cannot_open_debug'; Ok = $ok6; Actual = $cE.Res })

$cFG = Invoke-WdChild 'inquire_ea_and_scope' @'
$lines = @()
$DebugPreference = 'Inquire'
foreach ($ea in @('SilentlyContinue', 'Continue', 'Stop')) {
  try { $a = @(Write-Debug 'inq_ea' -ErrorAction $ea 5>&1); $lines += ($ea + ':NO_THROW:' + $a.Count) }
  catch { $lines += ($ea + ':' + $_.Exception.GetType().FullName + ':' + (($_.FullyQualifiedErrorId -split ',')[0])) }
}
$DebugPreference = 'Stop'
$fqidFullHasCmd = ''
try { Write-Debug 'fq_probe' } catch {
  $fqidFullHasCmd = ($_.FullyQualifiedErrorId -like '*,Microsoft.PowerShell.Commands.WriteDebugCommand') -and (($_.FullyQualifiedErrorId -split ',')[0] -eq 'ActionPreferenceStop')
}
$lines += ('fqid_suffix_match=' + [string]$fqidFullHasCmd)
$sPart1 = $lines -join ' | '
$DebugPreference = 'SilentlyContinue'
$lines2 = @()
function InnerReader { $DebugPreference.ToString() + ':' + $DebugPreference.GetType().Name }
function MidScope { $DebugPreference = 'Continue'; InnerReader }
function MidEnumScope { [System.Management.Automation.ActionPreference]$DebugPreference = [System.Management.Automation.ActionPreference]::Continue; InnerReader }
$lines2 += ('before=' + (InnerReader))
$lines2 += ('str_cont_call=' + (MidScope))
$lines2 += ('after_str_cont=' + (InnerReader))
$lines2 += ('typed_cont_call=' + (MidEnumScope))
$lines2 += ('after_typed=' + (InnerReader))
$DebugPreference = [System.Management.Automation.ActionPreference]::Continue
$w = @(Write-Debug 'scoped_w' 5>&1)
$lines2 += ('script_scope_cont_cnt=' + $w.Count + ':pref=' + (InnerReader))
Write-Res ($sPart1 + ' ;; ' + ($lines2 -join ' | '))
'@ $true
$pFG = $cFG.Res -split ' ;; '
$expF = 'SilentlyContinue:System.Management.Automation.PSInvalidOperationException:InvalidOperation | Continue:System.Management.Automation.PSInvalidOperationException:InvalidOperation | Stop:System.Management.Automation.PSInvalidOperationException:InvalidOperation | fqid_suffix_match=True'
$expG = 'before=SilentlyContinue:ActionPreference | str_cont_call=Continue:String | after_str_cont=SilentlyContinue:ActionPreference | typed_cont_call=Continue:ActionPreference | after_typed=SilentlyContinue:ActionPreference | script_scope_cont_cnt=1:pref=Continue:ActionPreference'
$ok7 = ($cFG.Exited -eq $true -and $cFG.Rc -eq 0 -and $cFG.ErrLen -eq 0 -and $pFG.Count -eq 2 -and $pFG[0] -eq $expF)
[void]$results.Add([pscustomobject]@{ Key = 'inquire_ea_cannot_suppress_and_fqid'; Ok = $ok7; Actual = $cFG.Res })
$ok8 = ($cFG.Exited -eq $true -and $cFG.Rc -eq 0 -and $cFG.ErrLen -eq 0 -and $pFG.Count -eq 2 -and $pFG[1] -eq $expG)
[void]$results.Add([pscustomobject]@{ Key = 'dynamic_scope_pref_shadowing'; Ok = $ok8; Actual = $cFG.Res })

$cHI = Invoke-WdChild 'stop_fn_and_self_ea' @'
function FNoCatch { $DebugPreference = 'Stop'; Write-Debug 'fn_stop'; 'FN_AFTER' }
function FCatch { $DebugPreference = 'Stop'; try { Write-Debug 'fn_stop2' } catch { 'FN_CAUGHT:' + $_.Exception.GetType().Name }; 'FN_AFTER_OK' }
$lines = @()
try { $r1 = @(FNoCatch); $lines += ('fn_no_catch ret=' + ($r1 -join ',')) } catch { $lines += ('fn_no_catch outer_caught=' + $_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0])) }
$lines += ('after_fn1_alive')
$r2 = @(FCatch)
$lines += ('fn_catch ret=' + ($r2 -join ',') + ' outer_pref=' + $DebugPreference.ToString())
$sPart1 = $lines -join ' | '
$lines2 = @()
$DebugPreference = 'SilentlyContinue'
try { $a = @(Write-Debug 'wd_ea_stop_direct' -ErrorAction Stop 5>&1); $lines2 += ('direct_ea_stop cnt=' + $a.Count) } catch { $lines2 += ('direct_ea_stop THREW ' + $_.Exception.GetType().Name) }
try { $a = @(Write-Debug 'wd_inquire_ea' -Debug -ErrorAction SilentlyContinue 5>&1); $lines2 += ('self_d_ea_sil NO_THROW cnt=' + $a.Count) } catch { $lines2 += ('self_d_ea_sil THREW ' + $_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0])) }
Write-Res ($sPart1 + ' ;; ' + ($lines2 -join ' | '))
'@ $true
$pHI = $cHI.Res -split ' ;; '
$expH = 'fn_no_catch outer_caught=ActionPreferenceStopException:ActionPreferenceStop | after_fn1_alive | fn_catch ret=FN_CAUGHT:ActionPreferenceStopException,FN_AFTER_OK outer_pref=SilentlyContinue'
$expI = 'direct_ea_stop cnt=0 | self_d_ea_sil THREW PSInvalidOperationException:InvalidOperation'
$ok9 = ($cHI.Exited -eq $true -and $cHI.Rc -eq 0 -and $cHI.ErrLen -eq 0 -and $pHI.Count -eq 2 -and $pHI[0] -eq $expH)
[void]$results.Add([pscustomobject]@{ Key = 'function_stop_outer_catch_scope'; Ok = $ok9; Actual = $cHI.Res })
$ok10 = ($cHI.Exited -eq $true -and $cHI.Rc -eq 0 -and $cHI.ErrLen -eq 0 -and $pHI.Count -eq 2 -and $pHI[1] -eq $expI)
[void]$results.Add([pscustomobject]@{ Key = 'cmdlet_self_debug_ea_cannot_save'; Ok = $ok10; Actual = $pHI[1] })

$bad = @($results | Where-Object { -not $_.Ok })
if ($results.Count -ne 10 -or $bad.Count -gt 0) {
  foreach ($b in $bad) { [Console]::Error.WriteLine('FAILED ' + $b.Key + ' :: ' + $b.Actual) }
  exit 1
}
$lines = foreach ($r in $results) { $r.Key + '=true' }
[Console]::Out.Write(($lines -join "`n") + "`n")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
main_safe_stream5_capture_modes=true
stop_try_catch_and_ea_matrix=true
stop_uncaught_exit1_no_result=true
pref_suspend_and_invalid_rejected=true
pref_ignore_assign_ok_write_throws=true
adv_ea_default_cannot_open_debug=true
inquire_ea_cannot_suppress_and_fqid=true
dynamic_scope_pref_shadowing=true
function_stop_outer_catch_scope=true
cmdlet_self_debug_ea_cannot_save=true
```

第 1 组 `main_safe_stream5_capture_modes=true` 在当前 PowerShell 进程安全验证流 5 的四条去向：局部 `'Continue'` 下 `5>$null` 丢弃返回管道对象数 0；把 `Write-Debug 'merge_me'` 与 `'ok_return'` 放在同一个 `& {}` 内并 `5>&1` 接住得到 2 个元素，类型依次是 `DebugRecord` 与 `String`，消息 `'merge_me'` 在前、返回字符串在后，说明 `5>&1` 按产生顺序把流 5 对象插进成功流；局部 `Continue` 下管道字符串绑定也出 1 条；默认 `SilentlyContinue` 下不合并流 5 时管道里只有业务返回值 `'only_ret'`（计数 1）。这就是默认不污染返回值、合并后才多出元素的根本原因。

第 2、3 组把 `Stop` 的可捕获与致命条件钉死。`stop_try_catch_and_ea_matrix=true` 中 `$DebugPreference = 'Stop'` 后 `try` 块捕获到 `System.Management.Automation.ActionPreferenceStopException`、FQID 首段 `ActionPreferenceStop`，后续语句照常执行（标记 `AFTER1_YES`）；但在该偏好下依次传 `-ErrorAction SilentlyContinue`、`Continue`、`Stop` 三次全都抛出同一类型和 FQID 首段。反向把偏好设为 `SilentlyContinue` 再传 `-ErrorAction Continue` 或 `Stop` 都返回 0 条不抛错（内部结果串含低偏好 0 计数）。`stop_uncaught_exit1_no_result=true` 中子脚本不设 `try/catch` 执行 `Write-Debug 'fatal_m'`，结果 `exited` 为真、退出码 `ExitCode` 精确为 **1**、`result.txt` 不存在（读到标记 `NO_RESULT_FILE`）、子 stderr 长度大于 0——未被捕获的 `ActionPreferenceStopException` 直接终结整个 `-File` 脚本，后面的写结果语句永远没机会运行。第 7 组还验证完整 FQID 带有命令名后缀：同在 `inquire_ea_cannot_suppress_and_fqid=true` 中的 FQID 后缀检查还证实，完整 `FullyQualifiedErrorId` 以 `,Microsoft.PowerShell.Commands.WriteDebugCommand` 结尾且首段等于 `ActionPreferenceStop`，所以必须 `-split ','` 取首段比较。

第 4、5 组验证赋值期与执行期的校验分离。`pref_suspend_and_invalid_rejected=true` 先确认枚举中确实定义了 `'Suspend'`（`enum_suspend_defined` 为 True），但给 `$DebugPreference` 赋 `'Suspend'`、`'NotAnAction'`、整数 `99` 全都抛 `System.Management.Automation.ArgumentTransformationMetadataException` 且 FQID 首段为 `RuntimeException`——变量绑定的转换元数据有自己的白名单，不是枚举里存在的名字就能赋；捕获后重置 `'SilentlyContinue'` 成功恢复（`restored` 为 `SilentlyContinue`）。`pref_ignore_assign_ok_write_throws=true` 则是两阶段反差：赋 `'Ignore'` **赋值成功**且读回 `pref = Ignore`、`type = ActionPreference`，但执行 `Write-Debug 'ig_m'` 抛 `System.NotSupportedException`，FQID 首段也是 `System.NotSupportedException`（输出原文段为 `write_THREW System.NotSupportedException:System.NotSupportedException`）。`-ErrorAction Ignore` 对错误流的忽略语义不能直接套到 `$DebugPreference` 上。

第 6、7、10 组补全 `-ErrorAction` 与 `-Debug` 的全部误区。`adv_ea_default_cannot_open_debug=true` 中高级函数 `AdvEA` 在默认 `SilentlyContinue` 下分别用普通、`ea_stop`、`ea_silently`、`ea_continue` 四种方式调用并 `5>&1`，四组都是 `cnt = 1`、`types = String`、`msg = AFTER_STR`，0 个 `DebugRecord`——`-ErrorAction` 怎么写都打不开被静默的调试流。`inquire_ea_cannot_suppress_and_fqid=true` 验证 `'Inquire'` 偏好下 `Write-Debug` 传 `-ErrorAction` 为 `SilentlyContinue`、`Continue`、`Stop` 三个分支同样全抛 `System.Management.Automation.PSInvalidOperationException` 且 FQID 首段为 `InvalidOperation`，与 `Stop` 一样压不住宿主提示异常。`cmdlet_self_debug_ea_cannot_save=true` 展示两个最细的组合：默认 `SilentlyContinue` 下直接给 `Write-Debug` 传 `-ErrorAction Stop`，结果是 `direct_ea_stop cnt=0` 不抛错（`-ErrorAction Stop` 只能升级已产生的非终止错误记录，不能凭空造错误记录）；但给 `Write-Debug` 传自身开关 `-Debug` 再传 `-ErrorAction SilentlyContinue`，结果 `self_d_ea_sil` 仍抛 `PSInvalidOperationException:InvalidOperation`，因为 `-Debug` 已把本次偏好拨到 `Inquire` 去请求宿主提示。

最后两组看动态作用域与跨函数冒泡。`dynamic_scope_pref_shadowing=true` 中脚本级为 `'SilentlyContinue:ActionPreference'`；函数 `MidScope` 局部裸赋 `'Continue'`（局部变量类型 `String`）后调用 `InnerReader` 读到 `'Continue:String'`——PowerShell 按调用栈（动态作用域）向上找最近变量，被调函数能读到调用者刚设的局部偏好；`MidScope` 返回后外层又恢复 `'SilentlyContinue:ActionPreference'`。用 `[ActionPreference]` 类型化的局部 `MidEnumScope` 被 `InnerReader` 读到 `'Continue:ActionPreference'`，退出后同样恢复。`function_stop_outer_catch_scope=true` 验证函数 `FNoCatch` 内局部设 `'Stop'` 不捕获时错误向外冒泡，调用方外层 `try/catch` 接住 `ActionPreferenceStopException:ActionPreferenceStop` 后脚本继续（`after_fn1_alive`）——与第 3 组“无人捕获才终结进程”对照清晰。函数 `FCatch` 在内部自捕返回 `FN_CAUGHT:ActionPreferenceStopException` 并继续产出 `FN_AFTER_OK`，返回后外层偏好仍是 `'SilentlyContinue'`。结论只有一句话：想让调试输出稳定可控，就在局部作用域设 `'Continue'` 并接好流 5，不要指望 `-Debug` 或 `-ErrorAction` 替你管理偏好。

## 注意事项与适用边界

- 自动化脚本里别依赖 `-Debug` 开关拿调试日志：它把偏好设为 `Inquire` 而非 `Continue`，非交互环境一旦真写调试就抛 `PSInvalidOperationException`。
- 测试 `Continue` 必须用变量赋值接住 `5>&1` 或用 `5>` 重定向到文件，裸写无重定向的 `Write-Debug` 会让宿主把本地化前缀直接写进控制台输出。
- PS 5.1 的 `5>` 文件重定向是 UTF-16LE 带 BOM 编码，重复 `5>` 覆盖、`5>>` 追加不重复 BOM；下游按 UTF-8 读取会出现乱码或 NUL 字符。
- 匹配 FQID 先按逗号拆出首段，并区分类型：`Stop` 抛 `ActionPreferenceStopException`，非交互 `Inquire` 抛 `PSInvalidOperationException`。

