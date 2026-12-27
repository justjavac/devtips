---
title: PowerShell 6 条输出流重定向与 Record 对象类型避坑
slug: ps-output-streams-redirection-informationrecord-write-output
summary: 信息流 SilentlyContinue 只不显示仍生成记录，Ignore 才丢弃；Write-Host 走 6 号流。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-09-19'
publishedAt: '2026-09-19'
tags:
- powershell
- streams
- informationrecord
- write-host
---

Windows PowerShell 5.1 有 6 条彼此独立的输出流，重定向操作 N 大于 1 只是改变记录的流向，真正进到管道与变量里的往往是带有专用属性的 Record 对象而非纯字符串；同时不同流对 SilentlyContinue 的解释并不一致，数组返回与管道展开还有赋值和接管道两层差异。

先把 6 条流编号与默认偏好变量对齐：1 号是成功输出流对应 Write-Output 与裸表达式输出，2 号是错误流 Error，3 号是警告流 Warning，4 号是详细流 Verbose，5 号是调试流 Debug，6 号是 PowerShell 5.0 才引入的信息流 Information。本机实测默认偏好变量为 InformationPreference 与 VerbosePreference 等于 SilentlyContinue，WarningPreference 等于 Continue，DebugPreference 等于 SilentlyContinue，ErrorActionPreference 等于 Continue。注意 5 号调试流在交互宿主开启时可能触发调试确认提示，无人值守脚本里要谨慎调用 Write-Debug，本篇脚本只读取默认 DebugPreference 的值而从不执行 Write-Debug。很多初学者以为给变量赋值就能拿到警告或信息文本，结果赋到的全是 null，根本原因是直接赋值只收集流入成功流 1 的对象，写在其他编号流上的记录并不会自动跑进变量里。

理解两层输出模型是解开各种灵异现象的第一步。脚本内部用变量接住 Write-Warning 的结果时，变量拿到的是 1 号成功流（不加流合并自然是 null）；但从外部父进程启动一个新的 powershell.exe 子进程并重定向它的操作系统标准输出句柄时，ConsoleHost 宿主会把未重定向的警告渲染成一行带本地化语言前缀的文本写到子进程标准输出管道，而宿主内部脚本变量里依然是 null。本机实测子进程未重定向警告既出现在子进程 stdout 文本里，又让子进程脚本内部判断变量为空的布尔值输出 True，子进程 stderr 反而长度为 0。因此外层看到一行文字不代表脚本内能赋到字符串，在父进程里解析子进程输出时要匹配稳定的 ASCII 消息正文，不要硬匹配中文警告前缀或假定编码一定是 UTF-8。

一旦显式使用 N 重定向到 1 号流的语法把 2、3、4、6 号流合进成功流，拿到的记录对象类型、偏好变量抑制规则和属性名都有鲜明个性：WarningRecord 的消息在 Message 属性、VerboseRecord 默认被吞掉只有加 -Verbose 或改偏好才出现，而 InformationRecord 在默认 SilentlyContinue 下竟然照样能用 6 号流转 1 号流抓到一条完整记录，只有 Ignore 才真正不生成对象。Write-Host 在 PowerShell 5.1 也早已不是「直接写屏幕不可捕获」的老模样，它底层写的就是 6 号信息流并携带颜色元数据。至于 2 号错误流合并后得到的 ErrorRecord、合并后布尔成功标记与错误日志计数为何出现看似矛盾的变化，以及函数返回数组时赋值与接管道为何展开结果不同，本篇只用在本机 PowerShell 5.1.26100.10248 上真实跑通的隔离脚本给结论。错误变量名参数的完整覆盖追加细节与外部进程退出码专题归错误处理姊妹篇，这里只聚焦它们与输出流重定向直接交界的部分。

## 操作与核心参数

下面这段 PowerShell 5.1 脚本直接把各类流用 N 大于 1 的方式合入成功流并全部赋值捕获，不会向标准错误流漏出一条警告或错误。运行后依次观察警告对象类型与消息属性、Verbose 默认与开启后的条数差、Information 在三种动作下的捕获条数、Write-Host 的颜色元数据、错误合流对 $? 的影响以及单元素数组赋值形状。末尾显式 exit 0 保证退出码为 0。

```powershell
$ErrorActionPreference = 'Continue'
Write-Output "default_prefs: info=$InformationPreference warn=$WarningPreference verb=$VerbosePreference"

$wArr = @(Write-Warning 'WARN_DEMO' 3>&1)
$wRec = $wArr[0]
Write-Output ("warning_merge: type=" + $wRec.GetType().Name + " msg=" + $wRec.Message + " isString=" + ($wRec -is [string]))

$vDef = @(Write-Verbose 'V_DEF' 4>&1).Count
$vOn = @(Write-Verbose 'V_ON' -Verbose 4>&1).Count
Write-Output "verbose_4_to_1_counts: defaultSilentlyContinue=$vDef withVerboseSwitch=$vOn"

$iDef = @(Write-Information 'I_DEF' 6>&1).Count
$iSil = @(Write-Information 'I_SIL' -InformationAction SilentlyContinue 6>&1).Count
$iIgn = @(Write-Information 'I_IGN' -InformationAction Ignore 6>&1).Count
Write-Output "info_6_to_1_counts: default=$iDef silContinue=$iSil ignore=$iIgn"

$irec = @(Write-Information 'PAYLOAD' -Tags 'T1','T2' 6>&1)[0]
Write-Output ("info_record: tags=" + ($irec.Tags -join '+') + " payload=" + $irec.MessageData)

$hc = @(Write-Host -ForegroundColor Green -BackgroundColor Black 'HOST_LINE' 6>&1)[0]
Write-Output ("write_host_5_1: recType=" + $hc.GetType().Name + " mdType=" + $hc.MessageData.GetType().Name + " text=" + [string]$hc.MessageData + " fg=" + $hc.MessageData.ForegroundColor)

$bad = 'D:/tmp/definitely_missing_core_demo_001'
$a = Get-Item $bad -ErrorAction Continue 2>&1
$qDirect = $?
$b = @(Get-Item $bad -ErrorAction Continue 2>&1)
$qArr = $?
$eSil = @(Get-Item $bad -ErrorAction SilentlyContinue 2>&1)
Write-Output ("error_2_to_1: recType=" + $a[0].GetType().Name + " qDirect=" + $qDirect + " qInArraySubexpr=" + $qArr + " silCount=" + @($eSil).Count)

function Get-PlainOne { return @(42) }
function Get-NoEnumOne { Write-Output -NoEnumerate @(42) }
function Get-CommaOne { return ,@(42) }
$r1 = Get-PlainOne
$r2 = Get-NoEnumOne
$r3 = Get-CommaOne
Write-Output ("assign_shapes: plain=" + $r1.GetType().Name + " noEnum=" + $r2.GetType().Name + " comma=" + $r3.GetType().Name + " r2elem0=" + $r2[0])

$null = cmd /c exit 4 2>&1
Write-Output "native_exit_code_after_redir=$LASTEXITCODE"
exit 0
```

| 实测合并捕获与类型行为 | 作用与默认偏好设置 | 实测合并捕获与类型行为 |
|---|---|---|
| 1 号成功输出流与 Write-Output | 业务数据输出主通道，默认直接进管道与变量赋值 | 赋值直接拿到原始对象（如字符串本身）；字符串与哈希表经管道默认不拆成子元素 |
| 2 号错误流 ErrorRecord 与合并语法 | 承载 ErrorRecord；默认 ErrorActionPreference 为 Continue | 配 Continue 合并进变量可得 ErrorRecord 对象；配 SilentlyContinue 合流前已被压掉为空 |
| 3 号警告流与 Write-Warning | 默认 WarningPreference 为 Continue，消息文本在 `.Message` | 3 转 1 捕获到 `WarningRecord`（非字符串），4 个属性含 `FullyQualifiedWarningId` |
| 4 号详细流与 Write-Verbose | 默认 VerbosePreference 为 SilentlyContinue，直接抑制记录 | 默认 4 转 1 捕获条数为 0；加 `-Verbose` 或局部改偏好才拿到 `VerboseRecord` |
| 6 号信息流与 Write-Information | 默认 InformationPreference 为 SilentlyContinue 但不吞记录 | 默认及 SilentlyContinue 下 6 转 1 各得 1 条 `InformationRecord`；Ignore 下为 0 条 |
| `InformationRecord` 结构字段 | 负载在 `.MessageData`、分类标签在 `.Tags`、来源在 `.Source` | 共 9 个属性含时间戳与用户信息；`-Tags` 数组原样保留并支持下游过滤 |
| `Write-Host` 与变量名留痕参数 | PS 5.1 的 `Write-Host` 走 6 号流；`-*Variable` 参数独立于显示收集 | `Write-Host` 可 6 转 1 捕获且颜色在包装对象上；`-InformationVariable` 不带美元符且用加号前缀可追加 |

## 无人值守运维脚本的结构化日志与进度留痕改造

运维脚本接入自动化平台时常遇到两个诉求同时存在：既保留给人看的彩色进度提示，又把关键步骤收集成带标签和时间戳的结构化日志，还不能让业务函数返回值混入提示文本。改造时把业务数据统一走 Write-Output 或裸表达式（1 号流保持原始类型），界面提示保留 Write-Host，审计事件改用 Write-Information 配 -Tags 标签输出。

收集端在调用处加 6 转 1 号流合并把 InformationRecord 引入管道，用 Where-Object 按 Tags 过滤类别，或直接用 -InformationVariable 把记录收进变量（即使同时用 6 大于空丢弃屏幕流也照样收集）。审计文本只从 MessageData 取，警告只从 WarningRecord 的 Message 取。下面完整脚本把这些正反路径在子进程与内存中各跑一遍。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('bf_ps_b_0919_' + [Guid]::NewGuid().ToString('N'))
[void][System.IO.Directory]::CreateDirectory($tmpRoot)
$badPath = Join-Path $tmpRoot 'definitely_missing_item_xyz'

function Invoke-Check {
    param([scriptblock]$Action)
    try {
        $res = @(& $Action)
        return ($res.Count -eq 1 -and $res[0] -is [bool] -and $res[0] -eq $true)
    } catch {
        return $false
    }
}

function Invoke-ChildPs {
    param([string]$Dir, [string]$Name, [string]$Code)
    $fp = Join-Path $Dir ($Name + '.ps1')
    [System.IO.File]::WriteAllText($fp, $Code, (New-Object System.Text.UTF8Encoding($true)))
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'
    $psi.Arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$fp`""
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $p = [System.Diagnostics.Process]::Start($psi)
    try {
        $tOut = $p.StandardOutput.ReadToEndAsync()
        $tErr = $p.StandardError.ReadToEndAsync()
        [System.Threading.Tasks.Task]::WaitAll($tOut, $tErr)
        $p.WaitForExit()
        return [pscustomobject]@{ ExitCode = $p.ExitCode; StdOut = $tOut.Result; StdErr = $tErr.Result }
    } finally {
        $p.Dispose()
    }
}

$keys = @(
    'default_prefs_values',
    'plain_assign_stream_vars_null',
    'child_host_unredirected_streams',
    'warning_record_type_fields_props',
    'verbose_silentlycontinue_vs_verbose_switch',
    'info_silentlycontinue_vs_ignore_counts',
    'information_record_metadata_fields',
    'information_warning_variable_silentlycontinue',
    'write_host_6_stream_color_metadata',
    'error_redir_types_and_lastexit'
)

try {
    $b0 = Invoke-Check {
        ($InformationPreference -eq 'SilentlyContinue') -and
        ($VerbosePreference -eq 'SilentlyContinue') -and
        ($WarningPreference -eq 'Continue') -and
        ($DebugPreference -eq 'SilentlyContinue') -and
        ($ErrorActionPreference -eq 'Continue')
    }

    $b1 = Invoke-Check {
        $w = Write-Warning 'W_A' 3>$null
        $v = Write-Verbose 'V_A' 4>$null
        $i = Write-Information 'I_A' 6>$null
        ($null -eq $w) -and ($null -eq $v) -and ($null -eq $i)
    }

    $b2 = Invoke-Check {
        $code1 = @'
$w = Write-Warning 'CHILD_WARN'
$v = Write-Verbose 'CHILD_VERB'
$i = Write-Information 'CHILD_INFO'
Write-Output ("W_NULL=" + ($null -eq $w))
Write-Output ("V_NULL=" + ($null -eq $v))
Write-Output ("I_NULL=" + ($null -eq $i))
Write-Host 'CHILD_HOST_TEXT'
'@
        $r1 = Invoke-ChildPs -Dir $tmpRoot -Name 'unredir1' -Code $code1
        $code2 = @'
Write-Information 'I_UNREDIR_MARKER'
Write-Output 'OUT_MARKER'
'@
        $r2 = Invoke-ChildPs -Dir $tmpRoot -Name 'unredir2' -Code $code2
        ($r1.ExitCode -eq 0) -and
        ($r1.StdErr.Length -eq 0) -and
        ($r1.StdOut.Contains('CHILD_WARN')) -and
        ($r1.StdOut.Contains('CHILD_HOST_TEXT')) -and
        ($r1.StdOut.Contains('W_NULL=True')) -and
        ($r1.StdOut.Contains('V_NULL=True')) -and
        ($r1.StdOut.Contains('I_NULL=True')) -and
        (-not $r1.StdOut.Contains([char]0xFFFD)) -and
        ($r2.ExitCode -eq 0) -and
        ($r2.StdErr.Length -eq 0) -and
        (-not $r2.StdOut.Contains('I_UNREDIR_MARKER')) -and
        ($r2.StdOut.Contains('OUT_MARKER'))
    }

    $b3 = Invoke-Check {
        $wArr = @(Write-Warning 'WARN_MERGED' 3>&1)
        $wRec = $wArr[0]
        $wProps = ($wRec | Get-Member -MemberType Property | ForEach-Object { $_.Name }) -join ','
        $outStr = $wRec | Out-String
        ($wArr.Count -eq 1) -and
        ($wRec.GetType().FullName -eq 'System.Management.Automation.WarningRecord') -and
        (-not ($wRec -is [string])) -and
        ($wRec.Message -eq 'WARN_MERGED') -and
        ($wProps -eq 'FullyQualifiedWarningId,InvocationInfo,Message,PipelineIterationInfo') -and
        ($wRec.Length -eq 1) -and
        ($wRec.ToString() -eq 'WARN_MERGED') -and
        ("prefix: $wRec" -eq 'prefix: WARN_MERGED') -and
        ($outStr.Trim() -eq 'WARN_MERGED')
    }

    $b4 = Invoke-Check {
        function Test-AdvV { [CmdletBinding()] param() Write-Verbose 'ADV_V' 4>&1 }
        function Test-PlainV { param() Write-Verbose 'PLAIN_V' 4>&1 }
        $vDef = @(Write-Verbose 'V_DEF' 4>&1)
        $vFlag = @(Write-Verbose 'VERB_MSG' -Verbose 4>&1)
        $vProps = ($vFlag[0] | Get-Member -MemberType Property | ForEach-Object { $_.Name }) -join ','
        $advR = @(Test-AdvV -Verbose)
        $plainR = @(Test-PlainV -Verbose 4>&1)
        ($vDef.Count -eq 0) -and
        ($vFlag.Count -eq 1) -and
        ($vFlag[0].GetType().FullName -eq 'System.Management.Automation.VerboseRecord') -and
        ($vFlag[0].Message -eq 'VERB_MSG') -and
        ($vProps -eq 'InvocationInfo,Message,PipelineIterationInfo') -and
        ($advR.Count -eq 1) -and
        ($advR[0].GetType().Name -eq 'VerboseRecord') -and
        ($advR[0].Message -eq 'ADV_V') -and
        ($plainR.Count -eq 0)
    }

    $b5 = Invoke-Check {
        $iDef = @(Write-Information 'I_DEF' 6>&1)
        $iSilAct = @(Write-Information 'I_SIL' -InformationAction SilentlyContinue 6>&1)
        $iIgnore = @(Write-Information 'I_IGN' -InformationAction Ignore 6>&1)
        $cPrefIgn = & { $InformationPreference = 'Ignore'; @(Write-Information 'X1' 6>&1).Count }
        $cPrefSil = & { $InformationPreference = 'SilentlyContinue'; @(Write-Information 'X2' 6>&1).Count }
        $cWPrefSil = & { $WarningPreference = 'SilentlyContinue'; @(Write-Warning 'X3' 3>&1).Count }
        ($iDef.Count -eq 1) -and
        ($iSilAct.Count -eq 1) -and
        ($iIgnore.Count -eq 0) -and
        ($cPrefIgn -eq 0) -and
        ($cPrefSil -eq 1) -and
        ($cWPrefSil -eq 0)
    }

    $b6 = Invoke-Check {
        $arr = @(Write-Information 'INFO_OBJ' -Tags 'T1','T2' 6>&1)
        $rec = $arr[0]
        $props = @($rec | Get-Member -MemberType Property)
        $names = ($props | ForEach-Object { $_.Name }) -join ','
        $hRec = @(Write-Information -MessageData @{k=7} -InformationAction Continue 6>&1)[0]
        ($rec.GetType().FullName -eq 'System.Management.Automation.InformationRecord') -and
        ($rec.MessageData -eq 'INFO_OBJ') -and
        ($rec.MessageData.GetType().FullName -eq 'System.String') -and
        ($rec.Tags -join '+' -eq 'T1+T2') -and
        (-not [string]::IsNullOrEmpty($rec.Source)) -and
        ($props.Count -eq 9) -and
        ($names -eq 'Computer,ManagedThreadId,MessageData,NativeThreadId,ProcessId,Source,Tags,TimeGenerated,User') -and
        ($hRec.MessageData.GetType().FullName -eq 'System.Collections.Hashtable') -and
        ($hRec.MessageData['k'] -eq 7)
    }

    $b7 = Invoke-Check {
        $iv = $null
        Write-Information 'IV_MSG_1' -InformationVariable iv 6>$null
        $cnt1 = @($iv).Count
        $rawType = $iv.GetType().FullName
        $t0 = @($iv)[0].GetType().Name
        Write-Information 'IV_MSG_2' -InformationVariable iv 6>$null
        $cnt2 = @($iv).Count
        $firstAfter = @($iv)[0].MessageData
        $ivp = $null
        Write-Information 'B1' -InformationVariable ivp 6>$null
        Write-Information 'B2' -InformationVariable +ivp 6>$null
        $appendCnt = @($ivp).Count
        $appendVals = (@($ivp) | ForEach-Object { $_.MessageData }) -join ','
        $wv = $null
        $oldWP = $WarningPreference
        $WarningPreference = 'SilentlyContinue'
        Write-Warning 'WV_MSG' -WarningVariable wv 3>$null
        $WarningPreference = $oldWP
        ($cnt1 -eq 1) -and
        ($rawType -eq 'System.Collections.ArrayList') -and
        ($t0 -eq 'InformationRecord') -and
        ($cnt2 -eq 1) -and
        ($firstAfter -eq 'IV_MSG_2') -and
        ($appendCnt -eq 2) -and
        ($appendVals -eq 'B1,B2') -and
        (@($wv).Count -eq 1) -and
        (@($wv)[0].GetType().Name -eq 'WarningRecord')
    }

    $b8 = Invoke-Check {
        $hostCap = @(Write-Host -ForegroundColor Green -BackgroundColor Black 'COLOR_HOST' 6>&1)
        $hc = $hostCap[0]
        $hNull = @(Write-Host 'H_NOCAP' 6>$null)
        $wo = @(Write-Output 'BIZ_DATA')
        ($hostCap.Count -eq 1) -and
        ($hc.GetType().FullName -eq 'System.Management.Automation.InformationRecord') -and
        ($hc.MessageData.GetType().FullName -eq 'System.Management.Automation.HostInformationMessage') -and
        ([string]$hc.MessageData -eq 'COLOR_HOST') -and
        ($hc.MessageData.ForegroundColor.ToString() -eq 'Green') -and
        ($hc.MessageData.BackgroundColor.ToString() -eq 'Black') -and
        ($hc.Tags.Count -eq 1) -and
        ($hc.Tags[0] -eq 'PSHOST') -and
        ($hNull.Count -eq 0) -and
        ($wo.Count -eq 1) -and
        ($wo[0] -is [string]) -and
        ($wo[0] -eq 'BIZ_DATA')
    }

    $b9 = Invoke-Check {
        $code = @"
`$Error.Clear()
`$a = Get-Item '$badPath' -ErrorAction Continue 2>&1
`$qDir = `$?
`$b = @(Get-Item '$badPath' -ErrorAction Continue 2>&1)
`$qArr = `$?
`$eSil = @(Get-Item '$badPath' -ErrorAction SilentlyContinue 2>&1)
`$n = cmd /c exit 4 2>&1
`$lec = `$LASTEXITCODE
`$errCnt = `$Error.Count
`$isRec = `$a[0] -is [System.Management.Automation.ErrorRecord]
Write-Output ("Q_DIR=" + `$qDir + " Q_ARR=" + `$qArr + " ERR_CNT=" + `$errCnt + " LEC=" + `$lec + " IS_REC=" + `$isRec + " CNT_A=" + @(`$a).Count + " CNT_B=" + @(`$b).Count + " CNT_SIL=" + @(`$eSil).Count)
"@
        $r = Invoke-ChildPs -Dir $tmpRoot -Name 'errq' -Code $code
        $expected = 'Q_DIR=False Q_ARR=True ERR_CNT=3 LEC=4 IS_REC=True CNT_A=1 CNT_B=1 CNT_SIL=0'
        ($r.ExitCode -eq 0) -and
        ($r.StdErr.Length -eq 0) -and
        ($r.StdOut.Trim() -eq $expected)
    }

    $results = @($b0, $b1, $b2, $b3, $b4, $b5, $b6, $b7, $b8, $b9)
    $okCount = @($results | Where-Object { $_ -eq $true }).Count
    if ($results.Count -ne 10 -or $okCount -ne 10) {
        $detail = for ($i = 0; $i -lt 10; $i++) { "$($keys[$i])=$($results[$i])" }
        [System.IO.File]::WriteAllLines('D:/tmp/bf/subagent_0919/debug/ps_basic_fail.txt', $detail)
        exit 1
    }
    foreach ($k in $keys) { Write-Output "$k=true" }
} finally {
    Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue 2>$null
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
default_prefs_values=true
plain_assign_stream_vars_null=true
child_host_unredirected_streams=true
warning_record_type_fields_props=true
verbose_silentlycontinue_vs_verbose_switch=true
info_silentlycontinue_vs_ignore_counts=true
information_record_metadata_fields=true
information_warning_variable_silentlycontinue=true
write_host_6_stream_color_metadata=true
error_redir_types_and_lastexit=true
```

![PowerShell 6 条输出流重定向与 Record 对象类型避坑 终端实测输出截图](/images/ps-output-streams-redirection-informationrecord-write-output-output.png)

前两个结果把偏好默认值与「赋值只看 1 号流」钉死。`default_prefs_values=true` 逐一核对本机默认偏好变量：信息流、详细流、调试流的偏好都是 SilentlyContinue，警告流是 Continue，而错误动作偏好是 Continue；注意偏好变量名与值都是字符串语义，读取它们不会向任何输出流写入记录。`plain_assign_stream_vars_null=true` 验证在未做流合并、仅把对应流显式丢弃到空时，分别赋值给 `$w`、`$v`、`$i` 的结果三个全是 `$null`——变量赋值只收成功输出流 1，警告流 3、详细流 4、信息流 6 的记录本身不在成功流上。`child_host_unredirected_streams=true` 把外层视角补齐：父进程用重定向标准输出与标准错误的子进程方式跑一段完全未做流重定向的脚本，子进程脚本内部判断三个变量为空全部输出 True，但子进程的 stdout 文本里同时包含 `CHILD_WARN`（前面带本地化中文警告前缀）、`CHILD_HOST_TEXT`（Write-Host 文本）以及三个内部变量为空的标记，子进程 stderr 长度却是 0，且 stdout 解码后不含替换字符；第二段子进程单独验证默认未重定向的 `Write-Information` 不会出现在外层 stdout 而普通 Write-Output 会出现。这组对照证明「子进程标准输出里有一行文字」与「脚本内变量能赋到值」是两个完全不同的层次。

接着看合流后 Record 对象的形态。`warning_record_type_fields_props=true` 用 `@()` 捕获 `Write-Warning` 加 3 转 1 合并的结果：数组恰好 1 个元素，完整类型名是 `System.Management.Automation.WarningRecord`，`-is [string]` 判断为 False，真正的消息文本在 `.Message` 属性上；用 `Get-Member` 列出的属性恰好是 `FullyQualifiedWarningId`、`InvocationInfo`、`Message`、`PipelineIterationInfo` 四个。脚本还特意测了容易误用的属性：直接读这条 WarningRecord 的 `.Length` 得到的是标量伪属性值 1（不是消息字符串长度 11），而它的 `ToString()` 与字符串插值会输出消息正文，经过 `Out-String` 管道处理后也是字符串。实际写代码最稳妥的纯文本取法永远是直接读 `.Message`。

第 5 到第 7 个键揭示最反直觉的流抑制规则差异。`verbose_silentlycontinue_vs_verbose_switch=true` 对照详细流：默认详细偏好 SilentlyContinue 下，即使加 4 转 1 合并捕获条数也是 0，说明 `SilentlyContinue` 对 Verbose 流在合流之前就把记录吞掉了；给 `Write-Verbose` 本身加 `-Verbose` 参数后捕获到 1 个 `VerboseRecord`，消息在 `.Message`，属性列表是 `InvocationInfo`、`Message`、`PipelineIterationInfo` 三项（比 WarningRecord 少了 `FullyQualifiedWarningId`）。脚本同时验证了自定义函数传 `-Verbose` 的区别：带 `[CmdletBinding()]` 的高级函数能接收通用参数 `-Verbose` 并捕获 1 条记录，普通不带 CmdletBinding 的函数传 `-Verbose` 不会开启详细流（只是被当成多余位置实参收下，捕获条数仍为 0）。而 `info_silentlycontinue_vs_ignore_counts=true` 给出本篇最重要的反直觉铁证：在默认 InformationPreference 为 SilentlyContinue 下用 6 转 1 捕获，条数是 1 而不是 0；显式加参数 `-InformationAction SilentlyContinue` 再配 6 转 1，条数仍是 1；只有显式 `-InformationAction Ignore` 或把偏好变量设为 `'Ignore'` 时才变成 0；作为对照，`WarningPreference` 临时设为 SilentlyContinue 时 3 转 1 捕获条数就是 0。结论一句话：对 6 号信息流而言，`SilentlyContinue` 的含义是「不向宿主屏幕显示，但照常生成记录对象」，只有 `Ignore` 才是「连记录对象都不生成」。`information_record_metadata_fields=true` 展示这些记录对象的结构化价值：原始负载在 `.MessageData`（传字符串是字符串，用 `-MessageData` 传哈希表也原样保留哈希表），`-Tags` 标签数组在 `.Tags` 里 `-join` 得 `'T1+T2'`，`.Source` 非空，属性总数 9 个，覆盖计算机名、进程与线程编号、生成时间与用户身份等审计元数据。

最后三组覆盖变量留痕、Write-Host 真相与错误合流边界。`information_warning_variable_silentlycontinue=true` 验证 `-InformationVariable` 与 `-WarningVariable`：即使在默认 SilentlyContinue 下并用 `6>$null` 丢弃屏幕输出，`infoVar` 里仍收集到 `InformationRecord` 对象，原始容器类型是 `System.Collections.ArrayList`；不带加号重复指定同一变量名会覆盖成最近一次记录（条数保持 1），而写成 `+ivp` 加号前缀变量名则实现追加（累计 2 条）。同样把警告偏好设为 SilentlyContinue 后 `-WarningVariable wv` 依然收集到 `WarningRecord`。`write_host_6_stream_color_metadata=true` 证明 PS 5.1 的 `Write-Host` 已走 6 号信息流：6 转 1 捕获 1 条 `InformationRecord`，`.MessageData` 类型是专门的 `HostInformationMessage` 包装类，转成字符串得到原文本，前景色 `Green` 与背景色 `Black` 完整保留在包装对象上，`.Tags` 里唯一标签是 `'PSHOST'`，而加 `6>$null` 时业务管道收到 0 个对象；普通 `Write-Output 'BIZ_DATA'` 则直接返回原始字符串。`error_redir_types_and_lastexit=true` 在隔离子进程中测错误合流：配 `-ErrorAction Continue` 做 `2>&1`，直接赋值拿到 1 个 `ErrorRecord`，紧跟其后的 `$?` 为 False；用 `@()` 包一层再赋值时 `$?` 变成 True，但数组里仍是 `ErrorRecord`，同时错误日志计数器 `$Error.Count` 累计增加了 3 次（连 SilentlyContinue 那次也计入日志），而 SilentlyContinue 配 2 转 1 捕获数组为 0 条；末尾外部命令 `cmd /c exit 4` 合并后 `$LASTEXITCODE` 仍为 4。

## 常见报错与排查对照

下表把 6 条输出流重定向与 Record 处理中高频出现的误用按「现象、原因、处理方法」三列整理出来。特别注意本篇所有测试都在变量或子进程内存里接住记录，没有让裸 ErrorRecord 或裸警告直接漏到宿主错误流；实际脚本里同理先捕获再判断。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| Write-Warning 赋值给变量得到 null | 警告写在 3 号流，直接赋值只收集 1 号成功输出流 | 需要捕获对象时用 `@()` 配合 3 大于 1 号流合并，再读 `.Message` |
| 4 大于 1 合并后详细日志仍是 0 条 | 默认 `VerbosePreference` 为 SilentlyContinue 在合流前丢弃记录 | 给命令加 `-Verbose` 参数，或在局部作用域把详细偏好设为 Continue |
| 以为 SilentlyContinue 会丢信息流记录 | 信息流对 SilentlyContinue 定义为只不显示但保留记录对象 | 确需完全不生成记录时改用 `-InformationAction Ignore` 或偏好 Ignore |
| 把 WarningRecord 的 Length 当消息长度 | 非字符串标量对象带伪 `.Length` 属性返回 1 | 改用 `.Message.Length` 获取消息字符长度，或直接读 `.Message` 文本 |
| 给普通函数传 `-Verbose` 没出详细流 | 函数未加 `[CmdletBinding()]` 导致 `-Verbose` 不是通用参数 | 给函数参数块加上 `[CmdletBinding()]` 使函数成为高级函数 |
| 2 大于 1 后误判命令成功或漏错误 | `@()` 子表达式会把 `$?` 置 True，但记录仍是 ErrorRecord | 检查捕获项是否 `-is [System.Management.Automation.ErrorRecord]`，或改用 Stop 加 try/catch |
| 包装宿主输出后字符串编码出现乱码符 | 中文 Windows 子进程宿主输出按本地代码页而非 UTF-8 编码 | 子进程捕获不强行按 UTF-8 解码，或只断言 ASCII 片段并显式指定一致编码 |

## 数组自动展开、管道重枚举与错误合流细节

进阶脚本深入函数返回值与管道展开的边界：先验证字符串和哈希表不被默认拆包，再对照 return 数组、Write-Output 加 -NoEnumerate 与一元逗号三种写法在赋值、`@()` 捕获和接管道时的精确类型差异，用 Measure-Object 与脚本块执行次数证明到底哪一步触发了展开。后半段补齐错误流计数日志、原生命令 stderr 合并对象类型、Information 在 Continue 与 SilentlyContinue 下的宿主可见性差异以及 Tags 过滤。

```powershell
$tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('bf_ps_a_0919_' + [Guid]::NewGuid().ToString('N'))
[void][System.IO.Directory]::CreateDirectory($tmpRoot)
$badPath = Join-Path $tmpRoot 'definitely_missing_item_adv_xyz'

function Invoke-Check {
    param([scriptblock]$Action)
    try {
        $res = @(& $Action)
        return ($res.Count -eq 1 -and $res[0] -is [bool] -and $res[0] -eq $true)
    } catch {
        return $false
    }
}

function Invoke-ChildPs {
    param([string]$Dir, [string]$Name, [string]$Code)
    $fp = Join-Path $Dir ($Name + '.ps1')
    [System.IO.File]::WriteAllText($fp, $Code, (New-Object System.Text.UTF8Encoding($true)))
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'
    $psi.Arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$fp`""
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $p = [System.Diagnostics.Process]::Start($psi)
    try {
        $tOut = $p.StandardOutput.ReadToEndAsync()
        $tErr = $p.StandardError.ReadToEndAsync()
        [System.Threading.Tasks.Task]::WaitAll($tOut, $tErr)
        $p.WaitForExit()
        return [pscustomobject]@{ ExitCode = $p.ExitCode; StdOut = $tOut.Result; StdErr = $tErr.Result }
    } finally {
        $p.Dispose()
    }
}

function U-PlainOne { return @(42) }
function U-NoEnumOne { Write-Output -NoEnumerate @(42) }
function U-CommaOne { return ,@(42) }
function U-PlainMulti { return @(10,20,30) }
function U-NoEnumMulti { Write-Output -NoEnumerate @(10,20,30) }
function U-CommaMulti { return ,@(10,20,30) }

$keys = @(
    'adv_unroll_string_hashtable_array',
    'adv_assign_single_plain_collapses_scalar',
    'adv_noenumerate_assign_returns_original_array',
    'adv_comma_assign_returns_original_array',
    'adv_array_subexpr_outer_capture',
    'adv_pipe_input_vs_scriptblock_output_enum',
    'adv_error_silentlycontinue_and_error_count',
    'adv_native_cmd_stderr_merge_types_exitcode',
    'adv_info_continue_vs_silentlycontinue_host_child',
    'adv_stream_tags_filter_and_outstring'
)

try {
    $b0 = Invoke-Check {
        $sOut = @('abcd' | ForEach-Object { $_ })
        $hOut = @(@{ a=1; b=2 } | ForEach-Object { $_ })
        $aOut = @(@(10,20,30) | ForEach-Object { $_ })
        ($sOut.Count -eq 1) -and
        ($sOut[0] -eq 'abcd') -and
        ($sOut[0] -is [string]) -and
        ($hOut.Count -eq 1) -and
        ($hOut[0] -is [hashtable]) -and
        ($aOut.Count -eq 3) -and
        ($aOut[0].GetType().Name -eq 'Int32') -and
        ($aOut[2] -eq 30)
    }

    $b1 = Invoke-Check {
        $r1 = U-PlainOne
        $m1 = U-PlainMulti
        ($r1.GetType().Name -eq 'Int32') -and
        (-not ($r1 -is [array])) -and
        ($r1.Count -eq 1) -and
        ($r1 -eq 42) -and
        ($m1.GetType().FullName -eq 'System.Object[]') -and
        ($m1.Count -eq 3) -and
        ($m1[0] -eq 10) -and
        ($m1[0].GetType().Name -eq 'Int32')
    }

    $b2 = Invoke-Check {
        $r2 = U-NoEnumOne
        $m2 = U-NoEnumMulti
        $arrIn = @(10,20,30)
        $refOut = & { param($a) Write-Output -NoEnumerate $a } $arrIn
        ($r2.GetType().FullName -eq 'System.Object[]') -and
        ($r2 -is [array]) -and
        ($r2.Count -eq 1) -and
        ($r2[0] -eq 42) -and
        ($r2[0].GetType().Name -eq 'Int32') -and
        ($m2.Count -eq 3) -and
        ($m2[0].GetType().Name -eq 'Int32') -and
        ($m2[0] -eq 10) -and
        ([object]::ReferenceEquals($refOut, $arrIn))
    }

    $b3 = Invoke-Check {
        $r3 = U-CommaOne
        $m3 = U-CommaMulti
        $arrC = @(10,20,30)
        $cOut = & { param($a) return ,$a } $arrC
        ($r3.GetType().FullName -eq 'System.Object[]') -and
        ($r3.Count -eq 1) -and
        ($r3[0] -eq 42) -and
        ($r3[0].GetType().Name -eq 'Int32') -and
        ($m3.GetType().FullName -eq 'System.Object[]') -and
        ($m3.Count -eq 3) -and
        ($m3[0] -eq 10) -and
        ($m3[0].GetType().Name -eq 'Int32') -and
        ([object]::ReferenceEquals($cOut, $arrC))
    }

    $b4 = Invoke-Check {
        $zPlain = @(U-PlainOne)
        $zNoEnum1 = @(U-NoEnumOne)
        $zNoEnumM = @(U-NoEnumMulti)
        ($zPlain.GetType().FullName -eq 'System.Object[]') -and
        ($zPlain.Count -eq 1) -and
        ($zPlain[0] -eq 42) -and
        ($zPlain[0] -is [int]) -and
        ($zNoEnum1.Count -eq 1) -and
        ($zNoEnum1[0].GetType().FullName -eq 'System.Object[]') -and
        ($zNoEnum1[0][0] -eq 42) -and
        ($zNoEnumM.Count -eq 1) -and
        ($zNoEnumM[0].Count -eq 3) -and
        ($zNoEnumM[0][1] -eq 20)
    }

    $b5 = Invoke-Check {
        $mCnt = (U-NoEnumMulti | Measure-Object).Count
        $rType = @(U-NoEnumMulti | ForEach-Object { $_.GetType().Name })
        $rConst = @(U-NoEnumMulti | ForEach-Object { 'x' })
        $rId = @(U-NoEnumMulti | ForEach-Object { $_ })
        $rComma = @(U-NoEnumMulti | ForEach-Object { ,$_ })
        $pPlain = @(U-PlainMulti | ForEach-Object { $_ })
        $pComma = @(U-CommaMulti | ForEach-Object { $_ })
        ($mCnt -eq 1) -and
        ($rType.Count -eq 1) -and
        ($rType[0] -eq 'Object[]') -and
        ($rConst.Count -eq 1) -and
        ($rId.Count -eq 3) -and
        ($rId[0].GetType().Name -eq 'Int32') -and
        ($rId[2] -eq 30) -and
        ($rComma.Count -eq 1) -and
        ($rComma[0].GetType().FullName -eq 'System.Object[]') -and
        ($rComma[0].Count -eq 3) -and
        ($pPlain.Count -eq 3) -and
        ($pComma.Count -eq 3)
    }

    $b6 = Invoke-Check {
        $code = @"
`$Error.Clear()
`$s1 = Get-Item '$badPath' -ErrorAction SilentlyContinue
`$q1 = `$?
`$c1 = `$Error.Count
`$s2 = @(Get-Item '$badPath' -ErrorAction SilentlyContinue 2>&1)
`$q2 = `$?
`$c2 = `$Error.Count
`$s3 = Get-Item '$badPath' -ErrorAction Continue 2>&1
`$q3 = `$?
`$c3 = `$Error.Count
`$hasMsg = `$s3[0].Exception.Message.Length -gt 0
Write-Output ("N1=" + (`$null -eq `$s1) + " Q1=" + `$q1 + " C1=" + `$c1 + " CNT2=" + @(`$s2).Count + " Q2=" + `$q2 + " C2=" + `$c2 + " Q3=" + `$q3 + " C3=" + `$c3 + " HASMSG=" + `$hasMsg)
"@
        $r = Invoke-ChildPs -Dir $tmpRoot -Name 'errcnt' -Code $code
        $expected = 'N1=True Q1=False C1=1 CNT2=0 Q2=True C2=2 Q3=False C3=3 HASMSG=True'
        ($r.ExitCode -eq 0) -and
        ($r.StdErr.Length -eq 0) -and
        ($r.StdOut.Trim() -eq $expected)
    }

    $b7 = Invoke-Check {
        $code = @'
$ErrorActionPreference = 'Continue'
$nat = @(cmd /c "echo out_ok & echo err_ok 1>&2" 2>&1)
$types = ($nat | ForEach-Object { $_.GetType().Name }) -join ','
$l0 = $nat[0].ToString().Trim()
$l1Has = $nat[1].ToString().Contains('err_ok')
$a = cmd /c "exit 7" 2>&1
$q1 = $?
$l1 = $LASTEXITCODE
$b = @(cmd /c "exit 8" 2>&1)
$q2 = $?
$l2 = $LASTEXITCODE
Write-Output "TYPES=$types L0=$l0 L1H=$l1Has Q1=$q1 E1=$l1 Q2=$q2 E2=$l2"
'@
        $r = Invoke-ChildPs -Dir $tmpRoot -Name 'natmerge' -Code $code
        $expected = 'TYPES=String,ErrorRecord L0=out_ok L1H=True Q1=False E1=7 Q2=True E2=8'
        ($r.ExitCode -eq 0) -and
        ($r.StdErr.Length -eq 0) -and
        ($r.StdOut.Trim() -eq $expected)
    }

    $b8 = Invoke-Check {
        $code = @'
Write-Information 'I_DEF'
Write-Information 'I_CONT' -InformationAction Continue
Write-Information 'I_SIL' -InformationAction SilentlyContinue
Write-Information 'I_IGN' -InformationAction Ignore
Write-Output 'DONE_MARKER'
'@
        $r = Invoke-ChildPs -Dir $tmpRoot -Name 'infohost' -Code $code
        $cCont = @(Write-Information 'I_CONT' -InformationAction Continue 6>&1).Count
        $cSil = @(Write-Information 'I_SIL' -InformationAction SilentlyContinue 6>&1).Count
        $cIgn = @(Write-Information 'I_IGN' -InformationAction Ignore 6>&1).Count
        ($r.ExitCode -eq 0) -and
        ($r.StdErr.Length -eq 0) -and
        ($r.StdOut.Contains('I_CONT')) -and
        (-not $r.StdOut.Contains('I_DEF')) -and
        (-not $r.StdOut.Contains('I_SIL')) -and
        (-not $r.StdOut.Contains('I_IGN')) -and
        ($r.StdOut.Contains('DONE_MARKER')) -and
        ($cCont -eq 1) -and
        ($cSil -eq 1) -and
        ($cIgn -eq 0)
    }

    $b9 = Invoke-Check {
        $f1 = @(Write-Information 'T_A' -Tags 'X','Y' -InformationAction Continue 6>&1 | Where-Object { $_.Tags -contains 'Y' })
        $f2 = @(Write-Information 'T_A' -Tags 'X','Y' -InformationAction Continue 6>&1 | Where-Object { $_.Tags -contains 'Z' })
        $wRec = @(Write-Warning 'M_ONLY' 3>&1)[0]
        $wStr = $wRec | Out-String
        ($f1.Count -eq 1) -and
        ($f1[0] -is [System.Management.Automation.InformationRecord]) -and
        ($f1[0].MessageData -eq 'T_A') -and
        ($f2.Count -eq 0) -and
        ($wRec.Message -eq 'M_ONLY') -and
        ($wStr -is [string]) -and
        ($wStr.Length -ne $wRec.Message.Length) -and
        ($wStr.Trim() -eq 'M_ONLY')
    }

    $results = @($b0, $b1, $b2, $b3, $b4, $b5, $b6, $b7, $b8, $b9)
    $okCount = @($results | Where-Object { $_ -eq $true }).Count
    if ($results.Count -ne 10 -or $okCount -ne 10) {
        $detail = for ($i = 0; $i -lt 10; $i++) { "$($keys[$i])=$($results[$i])" }
        [System.IO.File]::WriteAllLines('D:/tmp/bf/subagent_0919/debug/ps_adv_fail.txt', $detail)
        exit 1
    }
    foreach ($k in $keys) { Write-Output "$k=true" }
} finally {
    Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue 2>$null
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_unroll_string_hashtable_array=true
adv_assign_single_plain_collapses_scalar=true
adv_noenumerate_assign_returns_original_array=true
adv_comma_assign_returns_original_array=true
adv_array_subexpr_outer_capture=true
adv_pipe_input_vs_scriptblock_output_enum=true
adv_error_silentlycontinue_and_error_count=true
adv_native_cmd_stderr_merge_types_exitcode=true
adv_info_continue_vs_silentlycontinue_host_child=true
adv_stream_tags_filter_and_outstring=true
```

先看管道的默认枚举边界与单元素塌缩。`adv_unroll_string_hashtable_array=true` 确认两个常被误传的细节：字符串 `'abcd'` 直接送进 `ForEach-Object` 只产出 1 个元素且仍是完整字符串（不会被拆成 4 个字符），哈希表 `@{ a=1; b=2 }` 进管道也只产出 1 个 `Hashtable` 对象（不会被自动拆成键值对条目），而普通数组 `@(10,20,30)` 则展开为 3 个 Int32 元素。`adv_assign_single_plain_collapses_scalar=true` 揭示单元素数组返回被赋值的塌缩现象：函数里写 `return @(42)`，外部执行 `$r1 = U-PlainOne` 后 `$r1` 的类型变成标量 `Int32`、`-is [array]` 为 False，但它的 `.Count` 伪属性仍返回 1——所以只用 `$r1.Count -eq 1` 根本无法区分「1 个元素的数组」与「标量 42」，必须看 `-is [array]` 或 `.GetType().Name`；同一函数返回多元素数组 `@(10,20,30)` 时赋值结果则是正常长度 3 的 `Object[]`，只有单元素输出才塌成标量。

接着两组解释保持数组形状的正解及其底层等价性。`adv_noenumerate_assign_returns_original_array=true` 验证 `Write-Output -NoEnumerate @(42)` 赋给 `$r2` 后类型保持 `System.Object[]`、`.Count` 为 1，关键细节是 `$r2[0]` 直接就是标量整数 42（类型为 Int32）而不是嵌套的一层 `Object[]`——也就是说 `$r2` 本身就是原数组本身，不是「外面又包了一层的数组」；脚本用 `[object]::ReferenceEquals` 确认带参数传入的数组经过 `-NoEnumerate` 输出赋值后与调用方原数组引用完全相等。`adv_comma_assign_returns_original_array=true` 对一元逗号写法 `return ,@(42)` 与 `return ,@(10,20,30)` 给出同样结论：逗号运算符先把内层数组包成一个元素放进外层临时数组，管道枚举外层包装后把里面的原数组作为单个对象发射出来，赋值收集到这唯一的对象就是原数组本身；多元素时 `$m3` 的 `.Count` 是原数组长度 3、`$m3[0]` 是 Int32 数值 10，同样用引用相等断言确认拿到的是原数组实例。`adv_array_subexpr_outer_capture=true` 把 `@()` 的边界补完整：调用方写 `$zPlain = @(U-PlainOne)` 时，`@()` 永远构造数组所以即使函数只吐一个标量也能拿到长度 1 的 `Object[]` 且元素是 Int32 42，这是调用方强制保数组形状的简单办法；但如果函数用了 `-NoEnumerate`，`@()` 收集的是管道发射出来的对象个数（1 个数组对象），所以 `$zNoEnum1` 外层长度为 1 而 `$zNoEnum1[0]` 是嵌套的 `Object[]` 内层数组，`$zNoEnumM` 外层长度也是 1、内层长度才是 3。

`adv_pipe_input_vs_scriptblock_output_enum=true` 用四个独立证据纠正一个流传很广的错误解释。很多人看到 `-NoEnumerate` 的函数结果进 `ForEach-Object` 后又变成 3 个元素，就断言是「下游命令接收输入时把数组重新拆开了」。实测用 `Measure-Object` 直接统计进入管道的对象数结果是 1；让 `ForEach-Object` 返回 `$_.GetType().Name` 只产出 1 个字符串 `'Object[]'`，证明脚本块内部的 `$_` 本身就是完整的数组对象；让 `ForEach-Object` 每次返回常量 `'x'` 也只产出 1 个元素，证明脚本块只执行了 1 次——输入端根本没有把数组拆开！那为什么 `ForEach-Object { $_ }` 外层收集到 3 个 Int32？因为脚本块执行了一次，把 `$_` 这个数组当作脚本块的返回值输出回管道时，PowerShell 会对脚本块输出做自动枚举，把数组拆成 3 个元素发射给下游（不带 `-NoEnumerate` 的 `Write-Output` 同理）。对照项里在脚本块内写 `,$_` 用一元逗号包住再返回，结果就保持外层长度 1、内层 `Object[]` 长度 3；而普通 `return` 与逗号返回的多元素函数直接接 `ForEach-Object { $_ }` 自然也都是 3 个 Int32。

最后四组用隔离子进程或安全捕获把错误、原生输出与标签审计补齐。`adv_error_silentlycontinue_and_error_count=true` 依次跑三次失败命令：`-ErrorAction SilentlyContinue` 不重定向时赋值结果为 null、`$?` 为 False、`$Error.Count` 从 0 变 1；再跑 `-ErrorAction SilentlyContinue 2>&1` 用 `@()` 捕获条数 0、`$?` 为 True、`$Error.Count` 变 2；再跑 `-ErrorAction Continue 2>&1` 直接赋值拿到 1 条记录、`$?` 为 False、`$Error.Count` 变 3，记录里原始异常 `.Exception.Message` 非空且全程子进程 stderr 为空。`adv_native_cmd_stderr_merge_types_exitcode=true` 验证 PS 5.1 对原生命令 stderr 的处理：`cmd` 一行往 stdout 写 `out_ok` 一行往 stderr 写 `err_ok` 加 2 转 1 后得到 2 个元素，类型依次是 `String` 与 `ErrorRecord`（stdout 行是纯字符串，stderr 行在 5.1 下被包装成 ErrorRecord 对象），保持默认 Continue 时子进程 stderr 长度仍为 0；同时退出码 7 的命令直接赋值合并后 `$LASTEXITCODE` 为 7、`$?` 为 False，退出码 8 的命令用 `@()` 捕获后 `$LASTEXITCODE` 仍是 8 但 `$?` 变成 True。`adv_info_continue_vs_silentlycontinue_host_child=true` 在子进程屏幕输出上补齐另一半图景：四条分别用默认、Continue、SilentlyContinue、Ignore 的 `Write-Information` 中只有 `-InformationAction Continue` 把 `'I_CONT'` 文本显示到了子进程标准输出，其余三条都不显示，但用 6 转 1 捕获条数依次仍是 Continue 为 1、SilentlyContinue 为 1、Ignore 为 0，再次印证「显示给人看」与「生成记录对象」分离的设计。最后的 `adv_stream_tags_filter_and_outstring=true` 展示落地组合：6 转 1 后的 `InformationRecord` 流直接交给 `Where-Object` 判断 `.Tags` 是否含目标标签，含标签 Y 时过滤出 1 条且类型仍是 `InformationRecord`、负载 `'T_A'` 完整，过滤标签 Z 则得到 0 条；同时对比 WarningRecord 的 `.Message`（精确无多余字符的字符串）与 `Out-String` 输出（是字符串类型但带格式换行导致长度不同、去空白后文本一致），说明为什么按业务字符串消费时首选 `.Message`。

## 注意事项与适用边界

- PS 5.1 合并原生命令 stderr 时若把 `$ErrorActionPreference` 改成 Stop，stderr 文本可能触发终止性错误打断脚本；合并测试优先保持默认 Continue 并显式接住输出。
- 不要裸调用 `Write-Warning` 或裸失败 cmdlet 让记录流进宿主错误流；当输出会被上层管道采集时，用变量赋值、`N>$null` 或 `N>&1` 显式管理每条流。
- 区分记录对象属性：警告与详细记录读 `.Message`，信息记录与 Write-Host 记录读 `.MessageData`，Write-Host 的颜色还需从包装对象属性上读取。
- 本篇聚焦输出流与 Record 对象行为；`-ErrorVariable` 完整追加规则与 `$?` 赋值重置细节归错误处理专题，跨脚本排查时不要把两套规则混用。
