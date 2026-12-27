---
title: PowerShell 会话历史四个 cmdlet 与容量变量实测
slug: ps-get-history-invoke-history-add-clear-history
summary: Get、Add、Invoke、Clear 四套历史操作方向与错误码差异大，重放须隔离宿主回显。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-08-13'
publishedAt: '2026-08-13'
tags:
- powershell
- history
- runspace
- cmdlet
---

PowerShell 5.1 的 `Get-History`、`Add-History`、`Invoke-History` 与 `Clear-History` 管理的是当前 Runspace 内存中的会话历史列表，它们的 `-Count` 方向、`-CommandLine` 匹配规则、`ExecutionStatus` 维护和错误 FQID 各有反直觉细节，搭配 `$global:MaximumHistoryCount` 使用时必须按实测契约操作。

先划清最容易混淆的边界：PSReadLine 管的是交互式命令行编辑器的按键、补全与跨会话历史文件持久化，而本文这四个 cmdlet 操作的是当前会话内存里的 `HistoryInfo` 列表（与 PSReadLine 专文的领地分开，本文不展开按键或历史文件保存路径）。同样不要把它们和远程会话的 `Invoke-Command`、`New-PSSession` 混为一谈——本文全部测试都在本机进程内会话或本地子 `powershell.exe` 进程内完成，零远程连接、零服务依赖。另一个基础事实是：在 `powershell.exe -File script.ps1` 脚本文件里执行的赋值、函数定义调用以及 `Invoke-Expression`，实测并不会自动进入 `Get-History` 列表；真正自动把输入行收录进会话历史的是交互控制台宿主的输入循环。

在 `Add-History` 和参数元数据上有几处反直觉结论：参数文档把 `-InputObject` 标成宽松的 `PSObject[]`，但传入裸字符串或属性齐全的 `PSCustomObject` 都会抛 `InvalidDataException`（错误码 `AddHistoryInvalidInput`），只有真正的 `HistoryInfo` 实例（或其 `PSObject` 包装、`Copy()` 副本）才被接受。而真实类型 `Microsoft.PowerShell.Commands.HistoryInfo` 用类型字面量 `[System.Management.Automation.HistoryInfo]` 找不到，必须通过程序集反射获取非公有五参构造器来构造测试样本。四个 cmdlet 的 `-Id` 类型也不统一：`Get-History` 是 `Int64[]` 且支持管道，`Clear-History` 是 `Int32[]`，`Invoke-History` 则是标量 `String` 且不支持管道输入，连 `-Count` 参数都没有。

最实用的三组实战结论是：第一，`Get-History -Count N` 取的是最新 N 条，而 `Clear-History -Count N` 默认删的是最旧 N 条（加 `-Newest` 才删最新 N 条，单写 `-Newest` 不加数量会把全部历史清空）；第二，`Clear-History -CommandLine` 走 `-like` 通配全串匹配而非子串或正则，且按 `-Id` 批量删除遇到失效 Id 时非原子、会留下删了一半的现场；第三，`Invoke-History` 每执行一条历史命令都会向宿主 stdout 直写一行命令原文回显（不进管道返回值），所以脚本里必须放到隔离子进程中捕获解析，否则会污染宿主标准输出。

## 操作与核心参数

下面的核心脚本在 Windows PowerShell 5.1 下直接运行即可。前半段在当前进程内用反射构造 `HistoryInfo` 并调用 `Add-History` 加入四条标签记录，依次演示 `Get-History -Count 2` 取最新两条、`Clear-History -Count 1` 默认删最旧一条，以及把全局 `$MaximumHistoryCount` 立即调成 `2` 当场裁剪窗口。后半段把 `Invoke-History` 放进一个写入临时目录的子 `.ps1` 脚本，通过 .NET `Process` 类重定向标准输出与标准错误执行，只从标记行之间核对命令回传结果与历史计数不变。

脚本结束时在 `finally` 块里恢复原来的 `$global:MaximumHistoryCount` 并删除整个临时目录，不向当前目录留下文件。终端固定输出四行纯 ASCII 标签 `PS_GET_COUNT_OK`、`PS_CLEAR_OLDEST_OK`、`PS_MAX_SHRINK_OK`、`PS_INVOKE_CHILD_OK`，子进程回显的命令原文被隔离捕获，不会混进这四行标签里。

```powershell
$ErrorActionPreference = 'Stop'
$origMax = $global:MaximumHistoryCount
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('coreh_' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $tmp
$t = [System.Management.Automation.PSObject].Assembly.GetType('Microsoft.PowerShell.Commands.HistoryInfo')
$pst = $t.GetProperty('ExecutionStatus').PropertyType
$c5 = @($t.GetConstructors([System.Reflection.BindingFlags]'Public,NonPublic,Instance') | Where-Object { $_.GetParameters().Count -eq 5 })[0]
$st = [Enum]::Parse($pst, 'Completed')
$d1 = [datetime]'2020-01-01T00:00:00'; $d2 = [datetime]'2020-01-01T00:00:01'
try {
    Clear-History -Confirm:$false
    foreach ($tag in @('M_1', 'M_2', 'M_3', 'M_4')) { $h = $c5.Invoke(@([long]0, $tag, $st, $d1, $d2)); $null = Add-History -InputObject $h -ErrorAction Stop }
    $c2 = @(Get-History -Count 2)
    if ((($c2 | ForEach-Object { $_.CommandLine }) -join ',') -ne 'M_3,M_4') { throw 'get_count_failed' }
    Write-Output 'PS_GET_COUNT_OK'
    $null = Clear-History -Count 1 -Confirm:$false -ErrorAction Stop
    if (((@(Get-History) | ForEach-Object { $_.CommandLine }) -join ',') -ne 'M_2,M_3,M_4') { throw 'clear_dir_failed' }
    Write-Output 'PS_CLEAR_OLDEST_OK'
    $global:MaximumHistoryCount = 2
    $afterMax = @(Get-History)
    if ($afterMax.Count -ne 2 -or (($afterMax | ForEach-Object { $_.CommandLine }) -join ',') -ne 'M_3,M_4') { throw 'max_shrink_failed' }
    Write-Output 'PS_MAX_SHRINK_OK'
    $childCode = @'
$ErrorActionPreference = 'Stop'
$t = [System.Management.Automation.PSObject].Assembly.GetType('Microsoft.PowerShell.Commands.HistoryInfo'); $c5 = @($t.GetConstructors([System.Reflection.BindingFlags]'Public,NonPublic,Instance') | Where-Object { $_.GetParameters().Count -eq 5 })[0]
$st = [Enum]::Parse($t.GetProperty('ExecutionStatus').PropertyType, 'Completed'); $h = $c5.Invoke(@([long]0, "Write-Output 'INNER_OK'", $st, [datetime]'2020-01-01', [datetime]'2020-01-01'))
$null = Add-History -InputObject $h -ErrorAction Stop; $r = @(Invoke-History -Id '1' -Confirm:$false -ErrorAction Stop); $n = @(Get-History).Count
Write-Output 'IH_MARK_BEGIN'; Write-Output ('IH_RET=' + $r.Count + ':' + ($r -join ',') + ':CNT=' + $n); Write-Output 'IH_MARK_END'
'@
    $f = Join-Path $tmp 'child.ps1'; [System.IO.File]::WriteAllText($f, $childCode, (New-Object System.Text.UTF8Encoding($true)))
    $psi = New-Object System.Diagnostics.ProcessStartInfo; $psi.FileName = (Get-Process -Id $PID).Path
    $psi.Arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + $f + '"'; $psi.WorkingDirectory = $tmp
    $psi.UseShellExecute = $false; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
    $p = [System.Diagnostics.Process]::Start($psi); $so = $p.StandardOutput.ReadToEnd(); $se = $p.StandardError.ReadToEnd()
    $ex = $p.WaitForExit(15000); $rc = $p.ExitCode; $p.Dispose()
    if (-not $ex -or $rc -ne 0 -or $se -ne '') { throw 'child_failed' }
    $m = [regex]::Match($so, 'IH_RET=[^\r\n]+').Value
    if ($m -ne 'IH_RET=1:INNER_OK:CNT=1' -or -not $so.Contains("Write-Output 'INNER_OK'")) { throw 'child_result_failed' }
    Write-Output 'PS_INVOKE_CHILD_OK'
} finally {
    $global:MaximumHistoryCount = $origMax
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
```

| 实测语义与易错边界 | 元数据与参数集事实 | 实测语义与易错边界 |
|---|---|---|
| `Get-History` 的 `-Id`、`-Count` | `-Id` 为 `Int64[]`、位置 0、可管道输入；`-Count` 为 `Int32`、位置 1、不可管道输入 | `-Count N` 返回最新 N 条且按 Id 升序；多个 `-Id` 数组不能和 `-Count` 同用 |
| `Add-History` 参数 | `-InputObject` 为 `PSObject[]`、位置 0、可管道；`-Passthru` 为开关；不支持 `-Confirm` | 只接受真 `HistoryInfo`；克隆入列表并保留原状态与时间戳，分配新 Id 且不改入参 |
| `Invoke-History` 的 `-Id` | 唯一的业务参数（无 `-Count`）；标量 `String`、位置 0、不支持管道；支持 `-WhatIf` 与 `-Confirm` | 数字串按 Id 重放，非数字串按完整 `CommandLine` 精确相等匹配，不支持通配或子串 |
| `Clear-History` 参数集 | 默认 `IDParameter`（`-Id` 为 `Int32[]`）与 `CommandLineParameter`（`-CommandLine` 为纯命名 `String[]`） | 两组参数集都能配 `-Count` 和 `-Newest`；支持 `-WhatIf`/`-Confirm` 加 `-Confirm:$false` 防提示 |
| `-Newest` 开关 | 只改变 `Clear-History` 的删除起点方向，本身不携带数量信息 | 配合 `-Count N` 删最新 N 条；单独使用不带数量时会把整个历史列表清空为 0 条 |
| `-CommandLine` 模式 | 字符串数组，多个模式之间是 OR 关系；同参数集可叠加 `-Count` 限量 | 按 `-like` 规则对整条命令行全串匹配，不是子串包含也不是正则；无匹配静默成功 |
| `$global:MaximumHistoryCount` | 会话历史容量偏好变量，默认值为整数 `4096`，引擎只读取全局作用域值 | 设小后保留最新项立即裁剪，Id 继续递增不复位；函数内局部同名变量赋值不影响引擎 |
| `ExecutionStatus` 属性 | 类型为 `System.Management.Automation.Runspaces.PipelineState` 枚举，属性名与类型名不同 | 交互宿主维护真实完成或失败状态；手工 Add 克隆保留原状态，Invoke 重放失败也不改它 |

## 自动化清理敏感调试命令并安全重放指定步骤

在运维堡垒机或共享终端自动化脚本里，经常需要两件事：一是清理掉某类包含临时调试信息的会话历史，又不想误删其他命令或打乱剩余记录的编号；二是从当前会话历史里找回之前跑通的一条长命令重新执行一次，并把它的输出交给后续步骤使用。很多脚本直接凭命令名猜参数和匹配方式，结果写出 `Clear-History -Newest` 想「只删最新一条」，实测却把所有历史清空了；或者写 `Invoke-History -Id '*git*'` 想按关键字模糊重放，结果抛 `ArgumentException`。

按本机实测规则改造后的清理流程应该是这样：如果要删除命令行里含 `debug` 的历史，先明确 `-CommandLine` 用的是 `-like` 全串通配匹配，所以关键字两边必须加 `*`，例如用 `-CommandLine '*debug*'`；只想清理匹配项里最旧的若干条，直接加 `-Count` 即可，若希望保留最旧调试记录、改删最新的调试项，则同时加 `-Newest`。我们在脚本里实测对 `debug_one`、`debug_two`、`info_one`、`debug_three` 四条执行 `-CommandLine '*debug*' -Count 1 -Newest`，结果精确删掉最新的 `debug_three`，留下前三条包括非匹配项 `info_one`，方向与过滤条件的配合完全符合「先筛候选、再按方向和数量截取」的模型。

如果改用 `-Id` 数组按编号精确删除一批记录，最大的风险是非原子部分删除：传入数组前面一个有效 Id、后面一个不存在的 Id 时，`Clear-History` 会删掉前面那条再抛异常中止，不回滚。因此自动化脚本必须先做无副作用预检——先调用 `Get-History -Id $targetIds -ErrorAction Stop` 并确认返回条数与预期一致。由于 `Get-History` 在混合有效与失效 Id 时整体报错且不修改历史列表（我们的测试里预检抛错后剩余 4 条原封不动），这一步预检可以安全地挡住后续半截删除。另外无论做哪种清理，调 `Clear-History` 都要带上 `-Confirm:$false` 和 `-ErrorAction Stop`，防止宿主的确认偏好设置在非交互场景触发提示阻塞。

重放历史命令时则要把「管道返回值」「宿主回显」「会话历史计数」三件事分开看。`Invoke-History -Id '1'` 会把被执行命令本身的输出（如 `Write-Output` 的内容）作为管道对象返回给赋值变量，但同时又绕过管道直接向宿主 stdout 写一行被调命令原文的回显。所以在函数或 CI 脚本里若直接把 `Invoke-History` 放在主输出流上，脚本 stdout 会多出裸命令文本行，破坏调用方对标准输出的解析（例如把 stdout 当 JSON 或固定行协议解析时直接解析失败）。稳妥做法是在脚本块或独立子脚本里调用并用宿主 API 捕获标准输出，或者在自己编写上层封装时明确处理这部分宿主文本。

如果确实想按关键字找到命令再重放，推荐的两步法是：先用 `Get-History` 配合 `Where-Object` 对 `CommandLine` 做显式筛选（这里你在自己的代码里可以自由用 `-like` 通配），核对筛到的 `Id` 和 `CommandLine` 无误后，再把 `.Id` 转成字符串传给 `Invoke-History -Id`。不要直接用通配模式传给 `Invoke-History -Id`，因为它的非数字分支只认整条命令行一字不差的完全相等。最后提醒：若脚本在测试里临时改小了 `$global:MaximumHistoryCount` 或往会话里 `Add-History` 注入了测试项，必须在 `finally` 中恢复原上限并清理临时历史记录，避免污染后续使用同一宿主的交互会话。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$origMax = $global:MaximumHistoryCount
$tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('bhist_' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $tmpRoot

function Invoke-CapProc {
    param([string]$ExePath, [string]$ArgLine, [string]$StdinText, [string]$Cwd)
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $ExePath
    $psi.Arguments = $ArgLine
    $psi.WorkingDirectory = $Cwd
    $psi.UseShellExecute = $false
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo = $psi
    $started = $proc.Start()
    if (-not $started) { $proc.Dispose(); throw 'PROC_START_FAILED' }
    try {
        if ($null -ne $StdinText) {
            $proc.StandardInput.Write($StdinText)
            $proc.StandardInput.Close()
        }
        $so = $proc.StandardOutput.ReadToEnd()
        $se = $proc.StandardError.ReadToEnd()
        $exited = $proc.WaitForExit(20000)
        if (-not $exited) {
            try { $proc.Kill() } catch {}
            throw 'PROC_TIMEOUT'
        }
        return [pscustomobject]@{ Rc = $proc.ExitCode; Out = $so; Err = $se }
    } finally {
        $proc.Dispose()
    }
}

function Invoke-ChildFile([string]$CodeText) {
    $f = Join-Path $tmpRoot ('c_' + [guid]::NewGuid().ToString('N') + '.ps1')
    [System.IO.File]::WriteAllText($f, $CodeText, (New-Object System.Text.UTF8Encoding($true)))
    try {
        $psExe = (Get-Process -Id $PID).Path
        $argLine = '-NoProfile -ExecutionPolicy Bypass -File "' + $f + '"'
        return Invoke-CapProc -ExePath $psExe -ArgLine $argLine -StdinText '' -Cwd $tmpRoot
    } finally {
        Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue
    }
}

try {
    $histType = [System.Management.Automation.PSObject].Assembly.GetType('Microsoft.PowerShell.Commands.HistoryInfo')
    $allCtors = @($histType.GetConstructors([System.Reflection.BindingFlags]'Public,NonPublic,Instance'))
    $fiveCtor = $null
    foreach ($c in $allCtors) { if ($c.GetParameters().Count -eq 5) { $fiveCtor = $c; break } }
    $script:fiveCtor = $fiveCtor
    $pstType = $histType.GetProperty('ExecutionStatus').PropertyType
    $dt1 = [datetime]'2020-01-02T03:04:05'
    $dt2 = [datetime]'2020-01-02T03:04:06'
    $stCompleted = [Enum]::Parse($pstType, 'Completed')
    $stFailed = [Enum]::Parse($pstType, 'Failed')
    $script:dt1 = $dt1
    $script:dt2 = $dt2
    $script:stC = $stCompleted

    function New-Hi([string]$cmd, $st) {
        return $script:fiveCtor.Invoke(@([long]777, $cmd, $st, $script:dt1, $script:dt2))
    }
    function Add-Lbl([string]$cmd) {
        $h = New-Hi $cmd $script:stC
        $null = Add-History -InputObject $h -ErrorAction Stop
    }
    function Rem-Str() {
        return ((@(Get-History) | ForEach-Object { $_.CommandLine }) -join ',')
    }

    $results = New-Object System.Collections.Generic.List[object]

    $ctorSigs = @($allCtors | ForEach-Object { ($_.GetParameters() | ForEach-Object { $_.ParameterType.Name }) -join ',' }) -join '|'
    $propNames = @($histType.GetProperties() | ForEach-Object { $_.Name }) -join ','
    $enumNames = [string]::Join(',', [Enum]::GetNames($pstType))
    $hiProbe = New-Hi 'CTOR_LABEL_X' $stCompleted
    $b1 = ($histType.FullName -eq 'Microsoft.PowerShell.Commands.HistoryInfo' -and $histType.Assembly.GetName().Name -eq 'System.Management.Automation' -and @($histType.GetConstructors()).Count -eq 0 -and $ctorSigs -eq 'Int64,String,PipelineState,DateTime,DateTime|HistoryInfo' -and $propNames -eq 'Id,CommandLine,ExecutionStatus,StartExecutionTime,EndExecutionTime' -and $pstType.FullName -eq 'System.Management.Automation.Runspaces.PipelineState' -and $enumNames -eq 'NotStarted,Running,Stopping,Stopped,Completed,Failed,Disconnected' -and $histType.GetProperty('Id').PropertyType.FullName -eq 'System.Int64' -and $histType.GetProperty('StartExecutionTime').PropertyType.FullName -eq 'System.DateTime' -and $hiProbe.Id -eq 0 -and $hiProbe.CommandLine -eq 'CTOR_LABEL_X' -and $hiProbe.ExecutionStatus.ToString() -eq 'Completed' -and $hiProbe.StartExecutionTime.Year -eq 2020)
    $results.Add([pscustomobject]@{ K = 'history_type_ctor_metadata'; V = $b1 }) | Out-Null

    $ghC = Get-Command 'Get-History'
    $ahC = Get-Command 'Add-History'
    $ihC = Get-Command 'Invoke-History'
    $chC = Get-Command 'Clear-History'
    function Get-Pa($pi) {
        return @($pi.Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] })[0]
    }
    $paGhId = Get-Pa $ghC.Parameters['Id']
    $paGhCnt = Get-Pa $ghC.Parameters['Count']
    $paAhIn = Get-Pa $ahC.Parameters['InputObject']
    $paAhPt = Get-Pa $ahC.Parameters['Passthru']
    $paIhId = Get-Pa $ihC.Parameters['Id']
    $paChId = Get-Pa $chC.Parameters['Id']
    $paChCl = Get-Pa $chC.Parameters['CommandLine']
    $b2 = ($ghC.ParameterSets.Count -eq 1 -and -not $ghC.Parameters.ContainsKey('WhatIf') -and -not $ghC.Parameters.ContainsKey('Confirm') -and $ghC.Parameters['Id'].ParameterType.FullName -eq 'System.Int64[]' -and $paGhId.Position -eq 0 -and $paGhId.ValueFromPipeline -and -not $paGhId.Mandatory -and $ghC.Parameters['Count'].ParameterType.FullName -eq 'System.Int32' -and $paGhCnt.Position -eq 1 -and -not $paGhCnt.ValueFromPipeline -and -not $paGhCnt.Mandatory -and $ahC.ParameterSets.Count -eq 1 -and -not $ahC.Parameters.ContainsKey('WhatIf') -and -not $ahC.Parameters.ContainsKey('Confirm') -and $ahC.Parameters['InputObject'].ParameterType.FullName -eq 'System.Management.Automation.PSObject[]' -and $paAhIn.Position -eq 0 -and $paAhIn.ValueFromPipeline -and -not $paAhIn.Mandatory -and $ahC.Parameters['Passthru'].ParameterType.FullName -eq 'System.Management.Automation.SwitchParameter' -and $paAhPt.Position -eq [int]::MinValue -and -not $paAhPt.Mandatory -and $ihC.ParameterSets.Count -eq 1 -and $ihC.Parameters.ContainsKey('WhatIf') -and $ihC.Parameters.ContainsKey('Confirm') -and -not $ihC.Parameters.ContainsKey('Count') -and -not $paIhId.Mandatory -and $ihC.Parameters['Id'].ParameterType.FullName -eq 'System.String' -and $paIhId.Position -eq 0 -and -not $paIhId.ValueFromPipeline -and $chC.ParameterSets.Count -eq 2 -and $chC.Parameters.ContainsKey('WhatIf') -and $chC.Parameters.ContainsKey('Confirm') -and ($chC.ParameterSets | Where-Object { $_.IsDefault }).Name -eq 'IDParameter' -and $chC.Parameters['Id'].ParameterType.FullName -eq 'System.Int32[]' -and $paChId.Position -eq 0 -and -not $paChId.ValueFromPipeline -and -not $paChId.Mandatory -and $chC.Parameters['CommandLine'].ParameterType.FullName -eq 'System.String[]' -and $paChCl.Position -eq [int]::MinValue -and -not $paChCl.ValueFromPipeline -and -not $paChCl.Mandatory)
    $results.Add([pscustomobject]@{ K = 'cmdlet_param_metadata_exact'; V = $b2 }) | Out-Null

    $null = Clear-History -Confirm:$false
    $badCount = 0
    $badFqids = @()
    foreach ($bad in @('raw string', ([pscustomobject]@{ Id = 1; CommandLine = 'x'; ExecutionStatus = 'Completed' }))) {
        try { $null = Add-History -InputObject $bad -ErrorAction Stop } catch {
            $badCount++
            $badFqids += ($_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0]))
        }
    }
    try { $null = 'piped string' | Add-History -ErrorAction Stop } catch {
        $badCount++
        $badFqids += ($_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0]))
    }
    $cntAfterBad = @(Get-History).Count
    $hiA = New-Hi 'CMD_ITEM_1' $stCompleted
    $rAdd1 = Add-History -InputObject $hiA -ErrorAction Stop
    $hiB = New-Hi 'CMD_ITEM_2' $stFailed
    $null = Add-History -InputObject $hiB -ErrorAction Stop
    $gAB = @(Get-History)
    $badStr = ($badFqids -join '|')
    $badGoodCnt = @($badFqids | Where-Object { $_ -eq 'InvalidDataException:AddHistoryInvalidInput' }).Count
    $b3 = ($badCount -eq 3 -and $badGoodCnt -eq 3 -and $badFqids.Count -eq 3 -and $cntAfterBad -eq 0 -and $null -eq $rAdd1 -and $gAB.Count -eq 2 -and $gAB[0].Id -eq 1 -and $gAB[1].Id -eq 2 -and $hiA.Id -eq 0 -and $gAB[0].CommandLine -eq 'CMD_ITEM_1' -and $gAB[1].CommandLine -eq 'CMD_ITEM_2' -and $gAB[1].ExecutionStatus.ToString() -eq 'Failed' -and $gAB[0].StartExecutionTime -eq $dt1 -and $gAB[1].EndExecutionTime -eq $dt2)
    $results.Add([pscustomobject]@{ K = 'add_history_type_gate_and_clone'; V = $b3 }) | Out-Null

    $hiC = New-Hi 'CMD_ITEM_3' $stCompleted
    $ptArr = @($hiC | Add-History -Passthru -ErrorAction Stop)
    $hiD = New-Hi 'CMD_ITEM_4' $stCompleted
    $hiE = New-Hi 'CMD_ITEM_5' $stCompleted
    $pt2 = @($hiD, $hiE | Add-History -Passthru -ErrorAction Stop)
    $real0 = @(Get-History)[0]
    $hCopy = $real0.PSObject.Copy()
    $rCopy = Add-History -InputObject $hCopy -Passthru -ErrorAction Stop
    $b4 = ($ptArr.Count -eq 1 -and $ptArr[0].GetType().FullName -eq 'Microsoft.PowerShell.Commands.HistoryInfo' -and $ptArr[0].CommandLine -eq 'CMD_ITEM_3' -and $pt2.Count -eq 2 -and $pt2[0].CommandLine -eq 'CMD_ITEM_4' -and $pt2[1].CommandLine -eq 'CMD_ITEM_5' -and $pt2[0].GetType().FullName -eq 'Microsoft.PowerShell.Commands.HistoryInfo' -and $rCopy.CommandLine -eq 'CMD_ITEM_1')
    $results.Add([pscustomobject]@{ K = 'add_passthru_pipe_and_copy_wrapper'; V = $b4 }) | Out-Null

    $null = Clear-History -Confirm:$false
    1..6 | ForEach-Object { Add-Lbl ('GT_' + $_) }
    $baseG = @(Get-History)
    $ids = @($baseG | ForEach-Object { $_.Id })
    $gc2 = @(Get-History -Count 2 -ErrorAction Stop)
    $gc0n = -1
    try { $gc0n = @(Get-History -Count 0 -ErrorAction Stop).Count } catch { $gc0n = -99 }
    $gc99n = -1
    try { $gc99n = @(Get-History -Count 99 -ErrorAction Stop).Count } catch { $gc99n = -99 }
    $gcNeg = 'NO_ERR'
    try { $null = Get-History -Count -1 -ErrorAction Stop } catch { $gcNeg = $_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0]) }
    $gIdOne = @(Get-History -Id $ids[2] -ErrorAction Stop)
    $gIdMulti = @(Get-History -Id @($ids[4], $ids[1]) -ErrorAction Stop)
    $b5 = (($baseG | ForEach-Object { $_.CommandLine }) -join ',' -eq 'GT_1,GT_2,GT_3,GT_4,GT_5,GT_6' -and ($gc2 | ForEach-Object { $_.CommandLine }) -join ',' -eq 'GT_5,GT_6' -and $gc2[0].Id -eq $ids[4] -and $gc2[1].Id -eq $ids[5] -and $gc0n -eq 0 -and $gc99n -eq 6 -and $gcNeg -eq 'ParameterBindingValidationException:ParameterArgumentValidationError' -and $gIdOne.Count -eq 1 -and $gIdOne[0].CommandLine -eq 'GT_3' -and $gIdMulti.Count -eq 2 -and $gIdMulti[0].Id -eq $ids[4] -and $gIdMulti[1].Id -eq $ids[1])
    $results.Add([pscustomobject]@{ K = 'get_history_count_and_id_order'; V = $b5 }) | Out-Null

    $errTags = @()
    foreach ($act in @(
        { $null = Get-History -Id -1 -ErrorAction Stop },
        { $null = Get-History -Id @(-1, -2) -ErrorAction Stop },
        { $null = Get-History -Id 99999 -ErrorAction Stop },
        { $null = Get-History -Id @($ids[0], 99999) -ErrorAction Stop },
        { $null = Get-History -Id @($ids[1], $ids[3]) -Count 1 -ErrorAction Stop }
    )) {
        try { & $act; $errTags += 'NO_ERR' } catch { $errTags += ($_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0])) }
    }
    $afterErrCnt = @(Get-History).Count
    $gSingleIdCnt = @(Get-History -Id $ids[1] -Count 1 -ErrorAction Stop)
    $pipeInt = @($ids[3] | Get-History)
    $pipeStr = @(([string]$ids[1]) | Get-History)
    $expectedErrTags = @(
        'ParameterBindingValidationException:ParameterArgumentValidationError',
        'ParameterBindingValidationException:ParameterArgumentValidationError',
        'ArgumentException:GetHistoryNoHistoryForId',
        'ArgumentException:GetHistoryNoHistoryForId',
        'ArgumentException:GetHistoryNoCountWithMultipleIds'
    ) -join '|'
    $b6 = (($errTags -join '|') -eq $expectedErrTags -and $afterErrCnt -eq 6 -and $gSingleIdCnt.Count -eq 1 -and $gSingleIdCnt[0].Id -eq $ids[1] -and $pipeInt.Count -eq 1 -and $pipeInt[0].Id -eq $ids[3] -and $pipeStr.Count -eq 1 -and $pipeStr[0].Id -eq $ids[1])
    $results.Add([pscustomobject]@{ K = 'get_history_id_errors_and_pipe'; V = $b6 }) | Out-Null

    $b7 = $false
    $b8 = $false
    try {
        $null = Clear-History -Confirm:$false
        $global:MaximumHistoryCount = 4
        1..8 | ForEach-Object { Add-Lbl ('MX_' + $_) }
        $mxItems = @(Get-History)
        $mxIds = @($mxItems | ForEach-Object { $_.Id })
        $mxStepOk = ($mxIds[1] -eq $mxIds[0] + 1 -and $mxIds[3] -eq $mxIds[2] + 1)
        $global:MaximumHistoryCount = 10
        $null = Clear-History -Confirm:$false
        1..10 | ForEach-Object { Add-Lbl ('IM_' + $_) }
        $cntBeforeShrink = @(Get-History).Count
        $global:MaximumHistoryCount = 2
        $afterShrink = @(Get-History)
        $cntRightAfter = $afterShrink.Count
        Add-Lbl 'IM_AFTER_SHRINK'
        $cntAfterMore = @(Get-History).Count
        $b7 = ($origMax -eq 4096 -and $mxItems.Count -eq 4 -and (($mxItems | ForEach-Object { $_.CommandLine }) -join ',') -eq 'MX_5,MX_6,MX_7,MX_8' -and $mxStepOk -and $cntBeforeShrink -eq 10 -and $cntRightAfter -eq 2 -and (($afterShrink | ForEach-Object { $_.CommandLine }) -join ',') -eq 'IM_9,IM_10' -and $cntAfterMore -eq 2)

        $global:MaximumHistoryCount = 10
        function Set-LocalMaxOnly { $MaximumHistoryCount = 1 }
        Set-LocalMaxOnly
        $gAfterLocalFn = $global:MaximumHistoryCount
        $null = Clear-History -Confirm:$false
        1..4 | ForEach-Object { Add-Lbl ('LM_' + $_) }
        $b8 = ($gAfterLocalFn -eq 10 -and @(Get-History).Count -eq 4)
    } finally {
        $global:MaximumHistoryCount = $origMax
    }
    $results.Add([pscustomobject]@{ K = 'max_history_global_window_shrink'; V = $b7 }) | Out-Null
    $results.Add([pscustomobject]@{ K = 'max_history_local_shadow_ignored'; V = $b8 }) | Out-Null

    function Reset-C4() {
        $null = Clear-History -Confirm:$false -ErrorAction Stop
        foreach ($t in @('C_A', 'C_B', 'C_C', 'C_D')) { Add-Lbl $t }
    }
    Reset-C4
    $getNew1 = @(Get-History -Count 1)
    $getDidNotChange = @(Get-History).Count -eq 4
    $null = Clear-History -Count 1 -Confirm:$false -ErrorAction Stop
    $remDef = Rem-Str
    Reset-C4
    $null = Clear-History -Count 1 -Newest -Confirm:$false -ErrorAction Stop
    $remNew = Rem-Str
    Reset-C4
    $null = Clear-History -Newest -Confirm:$false -ErrorAction Stop
    $remNewestOnly = @(Get-History).Count
    Reset-C4
    $c0Err = ''
    try { $null = Clear-History -Count 0 -Confirm:$false -ErrorAction Stop } catch { $c0Err = $_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0]) }
    Reset-C4
    $maxB4Clr = (@(Get-History) | Measure-Object -Property Id -Maximum).Maximum
    $null = Clear-History -Confirm:$false -ErrorAction Stop
    $cntAfterPlainClr = @(Get-History).Count
    Add-Lbl 'MONO_NEW'
    $newIdAfterClr = (@(Get-History)[0]).Id
    $b9 = ($getNew1[0].CommandLine -eq 'C_D' -and $getDidNotChange -and $remDef -eq 'C_B,C_C,C_D' -and $remNew -eq 'C_A,C_B,C_C' -and $remNewestOnly -eq 0 -and $c0Err -eq 'ParameterBindingValidationException:ParameterArgumentValidationError' -and $cntAfterPlainClr -eq 0 -and $newIdAfterClr -gt $maxB4Clr)
    $results.Add([pscustomobject]@{ K = 'clear_direction_vs_get_count'; V = $b9 }) | Out-Null

    $plainFileCode = @'
$ErrorActionPreference = 'Stop'
$n0 = @(Get-History).Count
$a = 10; $b = $a * 2
function LocalCalc($x) { return ($x * 3) }
$r = LocalCalc 7
Invoke-Expression '5 + 6' | Out-Null
$n1 = @(Get-History).Count
Write-Output ('PLAIN_FILE_HIST:' + $n0 + ',' + $n1)
'@
    $rPf = Invoke-ChildFile -CodeText $plainFileCode
    $psExePath = (Get-Process -Id $PID).Path
    $stdinTxt = "Write-Output 'INTER_T_ONE'`r`nWrite-Output 'INTER_T_TWO'`r`n`$hs = @(Get-History); Write-Output ('INTER_GH_N:' + `$hs.Count); foreach (`$h in `$hs) { Write-Output ('INTER_GH_ITEM:' + `$h.Id + ':' + `$h.CommandLine) }`r`nexit`r`n"
    $rInter = Invoke-CapProc -ExePath $psExePath -ArgLine '-NoLogo -NoProfile' -StdinText $stdinTxt -Cwd $tmpRoot
    $iLines = @($rInter.Out -split "`r?`n" | Where-Object { $_.StartsWith('INTER_GH_') })
    $expectedI = @('INTER_GH_N:2', "INTER_GH_ITEM:1:Write-Output 'INTER_T_ONE'", "INTER_GH_ITEM:2:Write-Output 'INTER_T_TWO'")
    $iEq = ($iLines.Count -eq 3)
    if ($iEq) { for ($i = 0; $i -lt 3; $i++) { if ($iLines[$i] -ne $expectedI[$i]) { $iEq = $false } } }
    $b10 = ($rPf.Rc -eq 0 -and $rPf.Err -eq '' -and $rPf.Out.Trim() -eq 'PLAIN_FILE_HIST:0,0' -and $rInter.Rc -eq 0 -and $rInter.Err -eq '' -and $iEq)
    $results.Add([pscustomobject]@{ K = 'history_recording_host_vs_file'; V = $b10 }) | Out-Null
} finally {
    $global:MaximumHistoryCount = $origMax
    Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
}

$cleanedOk = (-not (Test-Path -LiteralPath $tmpRoot)) -and ($global:MaximumHistoryCount -eq $origMax)
$allPass = $cleanedOk -and ($results.Count -eq 10) -and (@($results | Where-Object { $_.V -ne $true }).Count -eq 0)
if (-not $allPass) {
    $badKeys = @($results | Where-Object { $_.V -ne $true } | ForEach-Object { $_.K }) -join ','
    [Console]::Error.WriteLine('FAILED ' + $badKeys + ' clean=' + $cleanedOk)
    exit 1
}
foreach ($r in $results) { [Console]::Out.WriteLine($r.K + '=true') }
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
history_type_ctor_metadata=true
cmdlet_param_metadata_exact=true
add_history_type_gate_and_clone=true
add_passthru_pipe_and_copy_wrapper=true
get_history_count_and_id_order=true
get_history_id_errors_and_pipe=true
max_history_global_window_shrink=true
max_history_local_shadow_ignored=true
clear_direction_vs_get_count=true
history_recording_host_vs_file=true
```

![PowerShell 会话历史四个 cmdlet 与容量变量实测 终端实测输出截图](/images/ps-get-history-invoke-history-add-clear-history-output.png)

basic 第一行 `history_type_ctor_metadata=true` 固定了 `HistoryInfo` 的类型与构造元数据。真实 `FullName` 是 `Microsoft.PowerShell.Commands.HistoryInfo`（命名空间在 `Microsoft.PowerShell.Commands` 下，不在 `System.Management.Automation` 下，所以直接写 `[System.Management.Automation.HistoryInfo]` 类型字面量会报 `TypeNotFound`），程序集简单名为 `System.Management.Automation`。默认公有实例构造器数量为 `0`，含非公有实例构造器按参数类型拼接为五参数签名加拷贝构造器签名，脚本用反射标志 `Public,NonPublic,Instance` 找到参数个数为 5 的那个构造器。

类型属性方面，`GetProperties()` 顺序精确拼出 `Id,CommandLine,ExecutionStatus,StartExecutionTime,EndExecutionTime` 五个公开属性名。属性名叫 `ExecutionStatus`，但它的类型全名却是 `System.Management.Automation.Runspaces.PipelineState`——枚举成员按声明顺序为 `NotStarted,Running,Stopping,Stopped,Completed,Failed,Disconnected`，脚本用 `[Enum]::Parse` 生成枚举值；`Id` 属性类型是 `System.Int64` 而不是常见的 `Int32`，起止时间是 `System.DateTime`。用五参构造器传入 `777` 作为第一个 Id 参数创建实例时，实测 `.Id` 字段是 `0`（传入的假 Id 被忽略，初始 Id 为 0，直到加入会话历史才分配正式序号），而命令文本、状态 `Completed` 和 `2020` 年份时间戳都按传入值落在实例上。

第二行 `cmdlet_param_metadata_exact=true` 把四个 cmdlet 的参数元数据逐项钉死。这里有一个本机排查中实测确认的 PowerShell 5.1 反射细节：`Get-Command` 的 `.Parameters['Id']` 字典索引返回的是 `ParameterMetadata` 对象，它的 `Position` 和 `ValueFromPipeline` 直接属性取到空值，这两个值真实存放在 `Attributes` 里类型为 `ParameterAttribute` 的特性实例上（读 `.Position`、`.ValueFromPipeline`、`.Mandatory`）；而遍历 `$cmd.ParameterSets[i].Parameters` 得到的元素类型是 `CommandParameterInfo`，才直接暴露这些属性。脚本统一从 `ParameterAttribute` 读取后断言全部业务参数 `Mandatory` 都为假。具体结果：`Get-History` 的 `-Id` 是 `Int64[]`、位置 0、支持管道，`-Count` 是 `Int32`、位置 1、不支持管道；`Add-History` 的 `-InputObject` 是 `PSObject[]` 位置 0 支持管道，`-Passthru` 是命名开关参数（位置值为 `Int32.MinValue`）；`Get-History` 与 `Add-History` 的参数表里既没有 `WhatIf` 也没有 `Confirm` 键，所以给它们加 `-Confirm:$false` 会因找不到参数而报错。

参数表另一半同样关键：`Invoke-History` 支持 `WhatIf` 与 `Confirm`，但只有一个业务参数 `-Id`——没有 `-Count` 参数（`Parameters.ContainsKey('Count')` 为假），且 `-Id` 类型是标量 `System.String`、位置 0、不支持管道输入；`Clear-History` 支持 `WhatIf`/`Confirm` 并有两个参数集，默认参数集为 `IDParameter`（`IsDefault` 为真），其中 `-Id` 是 `Int32[]`（注意与 `Get-History` 的 `Int64[]` 不同）、`-Count` 为 `Int32`、`-Newest` 为开关且三者同处一个参数集；另一参数集 `CommandLineParameter` 中的 `-CommandLine` 是 `String[]` 且为纯命名参数（位置为最小整数），同样能与 `-Count`、`-Newest` 组合。单参数集的三个 cmdlet 参数集名为 `__AllParameterSets` 且元数据 `IsDefault` 标志实测为假，这些都是原样反射读出的值。

第三行 `add_history_type_gate_and_clone=true` 验证了 `Add-History` 的类型门禁和克隆语义。裸字符串参数、裸字符串经管道输入、以及带齐 `Id`、`CommandLine`、`ExecutionStatus` 属性的 `PSCustomObject` 三种输入全部抛 `InvalidDataException`，FQID 首段均为 `AddHistoryInvalidInput`，三次失败后历史计数仍是 `0`——说明 `-InputObject` 虽然类型标注宽松，内部却解包检查真实 `HistoryInfo` 底层对象，不会拿鸭式同名属性糊弄过去。加入两个真实实例后，不加 `-Passthru` 的调用返回 `$null`，列表计数变 `2`，新分配 Id 为 `1` 和 `2`；入参 `$hiA` 自己的 `.Id` 仍然是 `0` 未被改写，证明加进去的是克隆副本；第二个用 `Failed` 构造的项加入后状态保留为 `Failed`，起止时间也精确等于传入的 `2020` 时间戳，没有强行改成 `Completed` 或当前时间。

第四行 `add_passthru_pipe_and_copy_wrapper=true` 覆盖了 `-Passthru` 与包装对象。`Add-History` 元数据里的参数名拼写是 `Passthru`（PowerShell 参数名不区分大小写，写 `-PassThru` 也能绑定），加开关后输出加入列表的历史项对象，单项管道输入返回 1 个 `HistoryInfo` 且 `CommandLine` 为 `'CMD_ITEM_3'`，两项一起经管道传入返回 2 个对象并保持 `CMD_ITEM_4`、`CMD_ITEM_5` 顺序。对已经在历史列表里的真实条目，其 `.PSObject.Copy()` 副本再交给 `Add-History -Passthru` 也被正常接受并保留 `CommandLine`；补充实测中 `New-Object System.Management.Automation.PSObject($real)` 包装真实条目同样能通过检查（其 `CommandLine` 原样保留），原因是它们底层包装的仍是真 `HistoryInfo`。

第五、六行 `get_history_count_and_id_order=true` 与 `get_history_id_errors_and_pipe=true` 系统梳理了 `Get-History` 查询契约。在按序加入 `GT_1` 到 `GT_6` 后，无参默认按 `Id` 升序返回；`Get-History -Count 2` 返回的是最新两条 `GT_5`、`GT_6` 且顺序仍为升序（不是最早两条，也不是逆序 `GT_6,GT_5`）。`-Count 0` 合法并返回 0 项，`-Count 99` 超过总数也正常返回全部 6 项，唯独 `-Count -1` 在参数校验阶段抛 `ParameterBindingValidationException`（FQID 首段 `ParameterArgumentValidationError`）。`-Id` 支持数组且按请求给定顺序返回：传入第 5、第 2 项的 Id 顺序时，返回两项的 Id 顺序与之完全一致，不会自动重排成升序。

`-Id` 的报错与管道歧义非常值得细看：传 `-Id -1` 或 `-Id @(-1,-2)` 都因正整数范围校验被 `ParameterBindingValidationException`（`ParameterArgumentValidationError`）拒绝，所以 `-Id` 不支持负数倒数索引——想取倒数几条应该用 `-Count N`，或者用 PowerShell 数组自身的负下标索引（如 `$items[-1]` 这种对数组变量的下标运算，与 cmdlet 参数校验完全是两回事）。传不存在的正 Id `99999` 抛 `ArgumentException` 且 FQID 是 `GetHistoryNoHistoryForId`，而不是返回空集合；混合传一个有效 Id 加一个 `99999` 也整体抛同一个错，不会只返回存在的那个，且事后历史计数不变。组合规则上，单个 `-Id` 配 `-Count 1` 正常返回那一条，多个 `-Id` 数组配 `-Count` 抛 `ArgumentException`（FQID `GetHistoryNoCountWithMultipleIds`）。管道方面 `$id | Get-History` 无论传整数还是数字字符串都绑定到 `-Id`（因为只有 `Id` 的 `ValueFromPipeline` 为真），所以把数字 `2` 通过管道送给 `Get-History` 是「查 Id 为 2 的那条」，绝不是「取最近 2 条」。

第七、八行 `max_history_global_window_shrink=true` 与 `max_history_local_shadow_ignored=true` 验证了容量偏好变量的窗口和作用域规则。全新 `-NoProfile` 会话的原始全局 `$MaximumHistoryCount` 实测为整数 `4096`；把它设为 `4` 后连续加入 `MX_1` 到 `MX_8` 八项，列表只剩最后 4 条 `MX_5,MX_6,MX_7,MX_8`，被挤掉的是最老四项，保留项的 Id 继续沿用会话递增序列且相邻差为 `1`，没有重新编号成 `1` 到 `4`。把上限先设 `10` 放满 10 项后改为 `2`，不添加任何新项、当场立刻读 `Get-History` 计数就已经从 `10` 变成 `2`，且保留的是末尾的 `IM_9`、`IM_10`，再加一条新记录后计数仍为 `2`——说明给全局变量赋更小值会立即触发裁剪，而非等下次插入才懒裁剪。函数里写不加 `$global:` 的普通赋值 `$MaximumHistoryCount = 1` 只建局部影子变量，调用后全局值仍是 `10`，在全局上限 `10` 下连加 4 项后历史计数就是 `4` 而非 `1`。所有测试结束后脚本在 `finally` 恢复原上限并验证相等。

第九行 `clear_direction_vs_get_count=true` 集中展示了同名 `-Count` 在两个 cmdlet 上的方向反差。同样是四条 `C_A,C_B,C_C,C_D` 基准记录：`Get-History -Count 1` 取出最新一条 `C_D` 且历史总数仍是 `4`（只读不改）；而 `Clear-History -Count 1 -Confirm:$false` 默认删掉最旧的 `C_A`，剩余 `C_B,C_C,C_D`；加上 `-Newest` 执行 `Clear-History -Count 1 -Newest` 则删掉最新的 `C_D`，剩余 `C_A,C_B,C_C`。记忆规律是：`Get-History -Count` 面向「取最近的日志」所以偏向最新端，而 `Clear-History -Count` 默认面向「清理陈旧历史保留近期」所以偏向最旧端。单独执行 `Clear-History -Newest` 不加 `-Count` 时剩余条数为 `0`（清空全部），证明 `-Newest` 只是方向开关而不是数量参数。`Clear-History -Count 0` 抛参数范围校验异常（最小允许值为 `1`），与 `Get-History -Count 0` 合法返回空集形成鲜明对照。无参 `Clear-History` 清空后计数为 `0`，随后再加入一条新记录的 `Id` 严格大于清空前最大 `Id`（脚本断言 `$newIdAfterClr -gt $maxB4Clr`），`Clear-History` 不会重置会话内的 Id 计数器，避免了重放和引用时新旧编号撞车。

第十行 `history_recording_host_vs_file=true` 用两个对照子进程解释了「为什么我在 `.ps1` 里敲的命令历史查不到」。第一个 `-File` 子脚本里执行赋值、定义并调用自定义函数、`Invoke-Expression '5 + 6'`，前后读取 `Get-History` 数量得到精确的 `PLAIN_FILE_HIST:0,0`，子进程退出码 `0` 且 stderr 为空——脚本文件内的语句不是经交互控制台输入循环提交的，因此不自动进会话历史。第二个子进程以 `-NoLogo -NoProfile`（不带 `-File` 也不带 `-Command`）启动进入交互提示符循环，通过标准输入送入两行 `Write-Output` 命令再送入查询行：过滤 `INTER_GH_` 前缀（滤掉提示符与命令回显行）后精确得到三行 `INTER_GH_N:2`、第 1 条 Id 值为 1 的原始命令文本（含内层单引号）、第 2 条 Id 值为 2 的原始命令文本，说明两行命令执行完成后已被收录且当前正在执行的查询行在查询瞬间尚未计入自身。这个子进程全程 stdout/stderr 由 .NET `Process` 重定向接住，父 runner 只取过滤后的 ASCII 行做断言，不向外泄漏提示符或临时目录路径。

## 常见报错与排查对照

下面这张表把会话历史操作中最常遇到的报错类型、FQID 首段和行为反常现象集中在一起，方便在脚本日志里按特征检索。特别留意同一个现象背后可能是参数范围校验错误，也可能是运行期查找失败：前者的异常类型是 `ParameterBindingValidationException`，FQID 以 `ParameterArgumentValidationError` 开头；后者则多为 `ArgumentException` 并带具体命令的错误码。第三列给出了对应的规避或预检步骤。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `Add-History` 抛 `InvalidDataException`（`AddHistoryInvalidInput`） | 传入裸字符串、`PSCustomObject` 或底层不是 `HistoryInfo` 的普通对象 | 只用会话真实 `Get-History` 项或其 `.PSObject.Copy()` 副本；构造测试项用程序集反射取五参构造器 |
| `TypeNotFound` 找不到 `[System.Management.Automation.HistoryInfo]` | 类型真实命名空间是 `Microsoft.PowerShell.Commands`，写错了类型字面量的命名空间 | 用 `[System.Management.Automation.PSObject].Assembly.GetType('Microsoft.PowerShell.Commands.HistoryInfo')` 反射获取 |
| `Get-History` 传 `-Id -1` 报参数校验异常 | `-Id` 带正整数范围校验（异常为 `ParameterBindingValidationException`），不支持负数相对索引 | 取最近 N 条改用 `Get-History -Count N`，或对已取出的数组变量使用下标访问 |
| `Get-History -Id` 传不存在的 Id 抛 `ArgumentException` | FQID 为 `GetHistoryNoHistoryForId`，查不到指定 Id 时是抛错而不是返回空数组；混一个坏 Id 会整批失败 | 先用 `Get-History` 全量筛选确认存在的 Id，或用 `try/catch` 捕获后处理缺项分支 |
| `Invoke-History -Id` 报 `CannotConvertArgument` 绑定异常 | 传入了字符串数组或多个 Id，而 `-Id` 参数类型是标量 `String` | 一次只重放一个 Id；需要重放多条时写显式循环逐个调用 `Invoke-History` |
| `Invoke-History` 报 `InvokeHistoryNoHistoryForCommandline` | 传入了非纯数字字符串并进入命令行匹配分支，但不是整条 `CommandLine` 精确相等（含通配或片段） | 先用 `Get-History` 配合 `Where-Object` 筛出目标项，再把其数字 `.Id` 传给 `Invoke-History -Id` |
| 脚本 stdout 混入多行命令原文文本 | 在父进程直接调用 `Invoke-History`，它绕过管道向宿主 stdout 直写被重放命令的回显 | 将 `Invoke-History` 放进隔离子 `powershell.exe -File` 进程捕获 stdout，只解析标记块内的结构化结果 |
| `Clear-History -Id` 报错后部分记录已被删除 | 按 Id 数组逐项循环查找删除，遇到不存在 Id 抛错中止且不回滚前面已删项，非原子操作 | 删除前先调只读的 `Get-History -Id` 预检所有目标 Id 都存在且数量吻合，通过后再执行删除 |

## 命令行匹配、非原子删除、重放分支与宿主回显

进阶脚本把最密集的反直觉规则放到可精确比对的现场里验证：`Clear-History -CommandLine` 的五种匹配对照与 `-Count`/`-Newest` 组合，按 `-Id` 删除的非原子部分删除现场与安全预检，`-WhatIf` 预演不改变状态；然后把所有 `Invoke-History` 重放实验拆到两个独立的子 `.ps1` 文件中执行，用标记行把宿主回显与结构化结果彻底切开。

测试架构上严格遵循两条纪律：凡是支持 `-Confirm` 的 `Clear-History` 和 `Invoke-History` 一律显式加 `-Confirm:$false -ErrorAction Stop` 防止确认提示；子 `.ps1` 统一用 UTF-8 带 BOM 编码写盘并通过当前 `powershell.exe` 完整路径启动，外部进程 `WorkingDirectory` 指向专属临时目录，`finally` 中确保释放进程句柄、删除子脚本与临时目录并恢复全局历史上限。

```powershell
$ErrorActionPreference = 'Stop'
$origMax = $global:MaximumHistoryCount
$tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('ahist_' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $tmpRoot

function Invoke-CapProc {
    param([string]$ExePath, [string]$ArgLine, [string]$StdinText, [string]$Cwd)
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $ExePath
    $psi.Arguments = $ArgLine
    $psi.WorkingDirectory = $Cwd
    $psi.UseShellExecute = $false
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo = $psi
    $started = $proc.Start()
    if (-not $started) { $proc.Dispose(); throw 'PROC_START_FAILED' }
    try {
        if ($null -ne $StdinText) {
            $proc.StandardInput.Write($StdinText)
            $proc.StandardInput.Close()
        }
        $so = $proc.StandardOutput.ReadToEnd()
        $se = $proc.StandardError.ReadToEnd()
        $exited = $proc.WaitForExit(20000)
        if (-not $exited) {
            try { $proc.Kill() } catch {}
            throw 'PROC_TIMEOUT'
        }
        return [pscustomobject]@{ Rc = $proc.ExitCode; Out = $so; Err = $se }
    } finally {
        $proc.Dispose()
    }
}

function Invoke-ChildFile([string]$CodeText) {
    $f = Join-Path $tmpRoot ('c_' + [guid]::NewGuid().ToString('N') + '.ps1')
    [System.IO.File]::WriteAllText($f, $CodeText, (New-Object System.Text.UTF8Encoding($true)))
    try {
        $psExe = (Get-Process -Id $PID).Path
        $argLine = '-NoProfile -ExecutionPolicy Bypass -File "' + $f + '"'
        return Invoke-CapProc -ExePath $psExe -ArgLine $argLine -StdinText '' -Cwd $tmpRoot
    } finally {
        Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue
    }
}

function Test-StrListEq($actual, $expected) {
    $a = @($actual)
    $e = @($expected)
    if ($a.Count -ne $e.Count) { return $false }
    for ($i = 0; $i -lt $a.Count; $i++) {
        if ($a[$i] -ne $e[$i]) { return $false }
    }
    return $true
}

function Get-ChildBlock([string]$CodeText) {
    $r = Invoke-ChildFile -CodeText $CodeText
    $soNorm = $r.Out -replace "`r`n", "`n"
    $bIdx = $soNorm.IndexOf('CHILD_IH_RES_BEGIN')
    $eIdx = $soNorm.IndexOf('CHILD_IH_RES_END')
    $preLines = @()
    $resLines = @()
    if ($bIdx -ge 0 -and $eIdx -gt $bIdx) {
        $preText = $soNorm.Substring(0, $bIdx).Trim()
        $preLines = @($preText -split "`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
        $mid = $soNorm.Substring($bIdx + 'CHILD_IH_RES_BEGIN'.Length, $eIdx - ($bIdx + 'CHILD_IH_RES_BEGIN'.Length))
        $resLines = @($mid -split "`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
    } else {
        $bIdx = -1
    }
    return [pscustomobject]@{ Rc = $r.Rc; Err = $r.Err; HasBlock = ($bIdx -ge 0 -and $eIdx -gt $bIdx); Pre = $preLines; Res = $resLines }
}

try {
    $histType = [System.Management.Automation.PSObject].Assembly.GetType('Microsoft.PowerShell.Commands.HistoryInfo')
    $pstType = $histType.GetProperty('ExecutionStatus').PropertyType
    $fiveCtor = $null
    foreach ($c in $histType.GetConstructors([System.Reflection.BindingFlags]'Public,NonPublic,Instance')) { if ($c.GetParameters().Count -eq 5) { $fiveCtor = $c; break } }
    $dt1 = [datetime]'2020-01-02T03:04:05'
    $dt2 = [datetime]'2020-01-02T03:04:06'
    $stCompleted = [Enum]::Parse($pstType, 'Completed')
    $script:fiveCtor = $fiveCtor
    $script:dt1 = $dt1
    $script:dt2 = $dt2
    $script:stC = $stCompleted

    function Add-Lbl([string]$cmd) {
        $h = $script:fiveCtor.Invoke(@([long]0, $cmd, $script:stC, $script:dt1, $script:dt2))
        $null = Add-History -InputObject $h -ErrorAction Stop
    }
    function Rem-Str() {
        return ((@(Get-History) | ForEach-Object { $_.CommandLine }) -join ',')
    }
    function Reset-C4() {
        $null = Clear-History -Confirm:$false -ErrorAction Stop
        foreach ($t in @('C_A', 'C_B', 'C_C', 'C_D')) { Add-Lbl $t }
    }

    $results = New-Object System.Collections.Generic.List[object]

    Reset-C4
    $null = Clear-History -CommandLine 'C_B' -Confirm:$false -ErrorAction Stop
    $exactRem = Rem-Str
    Reset-C4
    $null = Clear-History -CommandLine '_B' -Confirm:$false -ErrorAction Stop
    $subRem = Rem-Str
    Reset-C4
    $null = Clear-History -CommandLine '*C_B*' -Confirm:$false -ErrorAction Stop
    $wildRem = Rem-Str
    Reset-C4
    $null = Clear-History -CommandLine 'C.*' -Confirm:$false -ErrorAction Stop
    $reLikeRem = Rem-Str
    Reset-C4
    $null = Clear-History -CommandLine @('C_A', 'C_C') -Confirm:$false -ErrorAction Stop
    $arrPatRem = Rem-Str
    Reset-C4
    $beforeNoMatch = Rem-Str
    $null = Clear-History -CommandLine 'NO_SUCH_PATTERN_XYZ' -Confirm:$false -ErrorAction Stop
    $afterNoMatch = Rem-Str
    $b1 = ($exactRem -eq 'C_A,C_C,C_D' -and
        $subRem -eq 'C_A,C_B,C_C,C_D' -and
        $wildRem -eq 'C_A,C_C,C_D' -and
        $reLikeRem -eq 'C_A,C_B,C_C,C_D' -and
        $arrPatRem -eq 'C_B,C_D' -and
        $beforeNoMatch -eq 'C_A,C_B,C_C,C_D' -and
        $afterNoMatch -eq $beforeNoMatch)
    $results.Add([pscustomobject]@{ K = 'clear_cmdline_like_patterns'; V = $b1 }) | Out-Null

    Reset-C4
    $null = Clear-History -CommandLine 'C_*' -Count 1 -Confirm:$false -ErrorAction Stop
    $combCL = Rem-Str
    $null = Clear-History -Confirm:$false -ErrorAction Stop
    foreach ($tag in @('debug_one', 'debug_two', 'info_one', 'debug_three')) { Add-Lbl $tag }
    $null = Clear-History -CommandLine '*debug*' -Count 1 -Newest -Confirm:$false -ErrorAction Stop
    $combNewestRem = Rem-Str
    $b2 = ($combCL -eq 'C_B,C_C,C_D' -and $combNewestRem -eq 'debug_one,debug_two,info_one')
    $results.Add([pscustomobject]@{ K = 'clear_cmdline_count_direction_combo'; V = $b2 }) | Out-Null

    Reset-C4
    $gIds1 = @((@(Get-History) | ForEach-Object { [int]$_.Id }))
    $multiIdCntErr = ''
    try { $null = Clear-History -Id @($gIds1[1], $gIds1[3]) -Count 1 -Confirm:$false -ErrorAction Stop } catch { $multiIdCntErr = $_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0]) }
    Reset-C4
    $gIds2 = @((@(Get-History) | ForEach-Object { [int]$_.Id }))
    $null = Clear-History -Id $gIds2[2] -Count 1 -Confirm:$false -ErrorAction Stop
    $singleIdCntRem = Rem-Str
    Reset-C4
    $gIds3 = @((@(Get-History) | ForEach-Object { [int]$_.Id }))
    $null = Clear-History -Id @($gIds3[0], $gIds3[2]) -Confirm:$false -ErrorAction Stop
    $twoIdRem = Rem-Str
    Reset-C4
    $missIdErr = ''
    try { $null = Clear-History -Id 999999 -Confirm:$false -ErrorAction Stop } catch { $missIdErr = $_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0]) }
    $b3 = ($multiIdCntErr -eq 'ArgumentException:GetHistoryNoCountWithMultipleIds' -and
        $singleIdCntRem -eq 'C_A,C_B,C_D' -and
        $twoIdRem -eq 'C_B,C_D' -and
        $missIdErr -eq 'ArgumentException:GetHistoryNoHistoryForId' -and
        (Rem-Str) -eq 'C_A,C_B,C_C,C_D')
    $results.Add([pscustomobject]@{ K = 'clear_id_and_count_rules'; V = $b3 }) | Out-Null

    $null = Clear-History -Confirm:$false -ErrorAction Stop
    1..4 | ForEach-Object { Add-Lbl ('AT_' + $_) }
    $atIds = @((@(Get-History) | ForEach-Object { [int]$_.Id }))
    $preCheckErr = ''
    try { $null = Get-History -Id @($atIds[0], 999999) -ErrorAction Stop } catch { $preCheckErr = $_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0]) }
    $cntAfterGetPrecheck = @(Get-History).Count
    $clrMixErr = ''
    try { $null = Clear-History -Id @($atIds[0], 999999) -Confirm:$false -ErrorAction Stop } catch { $clrMixErr = $_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0]) }
    $remAfterClrMix = Rem-Str
    $b4 = ($preCheckErr -eq 'ArgumentException:GetHistoryNoHistoryForId' -and
        $cntAfterGetPrecheck -eq 4 -and
        $clrMixErr -eq 'ArgumentException:GetHistoryNoHistoryForId' -and
        $remAfterClrMix -eq 'AT_2,AT_3,AT_4')
    $results.Add([pscustomobject]@{ K = 'clear_id_nonatomic_partial_delete'; V = $b4 }) | Out-Null

    $wfCode = @'
$ErrorActionPreference = 'Stop'
$t = [System.Management.Automation.PSObject].Assembly.GetType('Microsoft.PowerShell.Commands.HistoryInfo')
$pst = $t.GetProperty('ExecutionStatus').PropertyType
$c5 = $null
foreach ($cc in $t.GetConstructors([System.Reflection.BindingFlags]'Public,NonPublic,Instance')) { if ($cc.GetParameters().Count -eq 5) { $c5 = $cc; break } }
$h = $c5.Invoke(@([long]0, 'WF_TEST_CMD', [Enum]::Parse($pst, 'Completed'), [datetime]'2020-01-01T00:00:00', [datetime]'2020-01-01T00:00:01'))
$null = Add-History -InputObject $h -ErrorAction Stop
$null = Clear-History -WhatIf -Confirm:$false -ErrorAction Stop
$null = Invoke-History -Id '1' -WhatIf -Confirm:$false -ErrorAction Stop
Write-Output 'CHILD_IH_RES_BEGIN'
Write-Output ('WHATIF_N=' + @(Get-History).Count)
Write-Output ('WHATIF_ID=' + (@(Get-History)[0]).Id)
Write-Output 'CHILD_IH_RES_END'
'@
    $cWf = Get-ChildBlock -CodeText $wfCode
    $b5 = ($cWf.Rc -eq 0 -and $cWf.Err -eq '' -and $cWf.HasBlock -and (Test-StrListEq $cWf.Res @('WHATIF_N=1', 'WHATIF_ID=1')) -and $cWf.Pre.Count -eq 2)
    $results.Add([pscustomobject]@{ K = 'whatif_child_state_unchanged'; V = $b5 }) | Out-Null

    $ihCodeA = @'
$ErrorActionPreference = 'Stop'
$lines = New-Object System.Collections.Generic.List[string]
$t = [System.Management.Automation.PSObject].Assembly.GetType('Microsoft.PowerShell.Commands.HistoryInfo')
$pst = $t.GetProperty('ExecutionStatus').PropertyType
$c5 = $null
foreach ($cc in $t.GetConstructors([System.Reflection.BindingFlags]'Public,NonPublic,Instance')) { if ($cc.GetParameters().Count -eq 5) { $c5 = $cc; break } }
$st = [Enum]::Parse($pst, 'Completed')
$dtA = [datetime]'2020-01-01T00:00:00'
$dtB = [datetime]'2020-01-01T00:00:01'
$cmds = @("Write-Output 'IH_R_ONE'", '$global:DT_IH_MARK = 987654', "Write-Output 'IH_R_THREE'")
foreach ($cs in $cmds) {
    $h = $c5.Invoke(@([long]0, $cs, $st, $dtA, $dtB))
    $null = Add-History -InputObject $h -ErrorAction Stop
}
function Try-Ih([scriptblock]$Action) {
    try { $null = & $Action; return 'NO_ERR' } catch { return ($_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0])) }
}
$nB1 = @(Get-History).Count
$r1 = @(Invoke-History -Id '1' -Confirm:$false -ErrorAction Stop)
$nA1 = @(Get-History).Count
$lines.Add('A_ID1 n=' + $r1.Count + ' ret=' + ($r1 -join ',') + ' delta=' + ($nA1 - $nB1) + ' st=' + (Get-History -Id 1).ExecutionStatus.ToString()) | Out-Null
$r2 = @(Invoke-History '2' -Confirm:$false -ErrorAction Stop)
$lines.Add('A_POS2 mark=' + $global:DT_IH_MARK + ' n=' + $r2.Count) | Out-Null
$acts = @(
    { Invoke-History -Id '999999' -Confirm:$false -ErrorAction Stop },
    { Invoke-History -Id '-1' -Confirm:$false -ErrorAction Stop },
    { Invoke-History -Id 'Write-Output*' -Confirm:$false -ErrorAction Stop },
    { Invoke-History -Id 'IH_R_ONE' -Confirm:$false -ErrorAction Stop },
    { Invoke-History -Id @('1', '3') -Confirm:$false -ErrorAction Stop },
    { Invoke-History -Id '1,3' -Confirm:$false -ErrorAction Stop }
)
for ($i = 0; $i -lt $acts.Count; $i++) {
    $lines.Add('A_ERR' + $i + '=' + (Try-Ih $acts[$i])) | Out-Null
}
$hFail = $c5.Invoke(@([long]0, 'throw [System.InvalidOperationException]::new("IH_BOOM")', $st, $dtA, $dtB))
$null = Add-History -InputObject $hFail -ErrorAction Stop
$gCur = @(Get-History)
$idFail = [string]$gCur[$gCur.Count - 1].Id
$lines.Add('A_FAIL_ID id=' + $idFail + ' before=' + $gCur[$gCur.Count - 1].ExecutionStatus.ToString()) | Out-Null
$caughtType = 'NO_ERR'
try { $null = Invoke-History -Id $idFail -Confirm:$false -ErrorAction Stop } catch { $caughtType = $_.Exception.GetType().Name }
$lines.Add('A_FAIL_CATCH type=' + $caughtType) | Out-Null
$gEnd = @(Get-History)
$failItemNow = $gEnd | Where-Object { [string]$_.Id -eq $idFail }
$lines.Add('A_FAIL_END count=' + $gEnd.Count + ' stNow=' + $failItemNow.ExecutionStatus.ToString()) | Out-Null
Write-Output 'CHILD_IH_RES_BEGIN'
foreach ($ln in $lines) { Write-Output $ln }
Write-Output 'CHILD_IH_RES_END'
'@
    $cA = Get-ChildBlock -CodeText $ihCodeA
    $b6 = ($cA.Rc -eq 0 -and $cA.Err -eq '' -and $cA.HasBlock -and
        (Test-StrListEq @($cA.Res[0], $cA.Res[1]) @('A_ID1 n=1 ret=IH_R_ONE delta=0 st=Completed', 'A_POS2 mark=987654 n=0')))
    $results.Add([pscustomobject]@{ K = 'invoke_by_id_and_pos_side_effect'; V = $b6 }) | Out-Null

    $expAErr = @(
        'A_ERR0=ArgumentException:InvokeHistoryNoHistoryForId',
        'A_ERR1=ArgumentOutOfRangeException:InvokeHistoryInvalidIdGetHistory',
        'A_ERR2=ArgumentException:InvokeHistoryNoHistoryForCommandline',
        'A_ERR3=ArgumentException:InvokeHistoryNoHistoryForCommandline',
        'A_ERR4=ParameterBindingException:CannotConvertArgument',
        'A_ERR5=ArgumentException:InvokeHistoryNoHistoryForId'
    )
    $b7 = ($cA.Rc -eq 0 -and $cA.Err -eq '' -and $cA.Res.Count -eq 11 -and (Test-StrListEq $cA.Res[2..7] $expAErr))
    $results.Add([pscustomobject]@{ K = 'invoke_error_ids_and_arrays'; V = $b7 }) | Out-Null

    $ihCodeB = @'
$ErrorActionPreference = 'Stop'
$lines = New-Object System.Collections.Generic.List[string]
$t = [System.Management.Automation.PSObject].Assembly.GetType('Microsoft.PowerShell.Commands.HistoryInfo')
$pst = $t.GetProperty('ExecutionStatus').PropertyType
$c5 = $null
foreach ($cc in $t.GetConstructors([System.Reflection.BindingFlags]'Public,NonPublic,Instance')) { if ($cc.GetParameters().Count -eq 5) { $c5 = $cc; break } }
$st = [Enum]::Parse($pst, 'Completed')
$d1 = [datetime]'2020-01-01T00:00:00'; $d2 = [datetime]'2020-01-01T00:00:01'
$fullCmd = "Write-Output 'EXACT_FULL_OUT'"
$h = $c5.Invoke(@([long]0, $fullCmd, $st, $d1, $d2))
$null = Add-History -InputObject $h -ErrorAction Stop
$r = @(Invoke-History -Id $fullCmd -Confirm:$false -ErrorAction Stop)
$lines.Add('B_FULL n=' + $r.Count + ' ret=' + ($r -join '|')) | Out-Null
foreach ($pair in @(@('B_WILD', '*EXACT_FULL_OUT*'), @('B_SUB', "'EXACT_FULL_OUT'"))) {
    try {
        $null = Invoke-History -Id $pair[1] -Confirm:$false -ErrorAction Stop
        $lines.Add($pair[0] + '=NO_ERR') | Out-Null
    } catch {
        $lines.Add($pair[0] + '=' + $_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0])) | Out-Null
    }
}
Write-Output 'CHILD_IH_RES_BEGIN'
foreach ($ln in $lines) { Write-Output $ln }
Write-Output 'CHILD_IH_RES_END'
'@
    $cB = Get-ChildBlock -CodeText $ihCodeB
    $expBRes = @('B_FULL n=1 ret=EXACT_FULL_OUT', 'B_WILD=ArgumentException:InvokeHistoryNoHistoryForCommandline', 'B_SUB=ArgumentException:InvokeHistoryNoHistoryForCommandline')
    $expBPre = @("Write-Output 'EXACT_FULL_OUT'")
    $b8 = ($cB.Rc -eq 0 -and $cB.Err -eq '' -and $cB.HasBlock -and (Test-StrListEq $cB.Res $expBRes) -and (Test-StrListEq $cB.Pre $expBPre))
    $results.Add([pscustomobject]@{ K = 'invoke_exact_full_commandline_match'; V = $b8 }) | Out-Null

    $expAFail = @('A_FAIL_ID id=4 before=Completed', 'A_FAIL_CATCH type=InvalidOperationException', 'A_FAIL_END count=4 stNow=Completed')
    $expAPre = @("Write-Output 'IH_R_ONE'", '$global:DT_IH_MARK = 987654', 'throw [System.InvalidOperationException]::new("IH_BOOM")')
    $b9 = (Test-StrListEq $cA.Res[8..10] $expAFail) -and (Test-StrListEq $cA.Pre $expAPre)
    $results.Add([pscustomobject]@{ K = 'invoke_fail_status_and_host_echo'; V = $b9 }) | Out-Null

    $psExePath = (Get-Process -Id $PID).Path
    $stdinFail = "Write-Output 'OK_BEFORE_THROW'`r`nthrow [System.InvalidOperationException]::new('TOP_THROW_X')`r`n`$hs = @(Get-History); foreach (`$h in `$hs) { Write-Output ('ST_ROW:' + `$h.Id + ':' + `$h.ExecutionStatus.ToString()) }`r`nexit`r`n"
    $rf = Invoke-CapProc -ExePath $psExePath -ArgLine '-NoLogo -NoProfile' -StdinText $stdinFail -Cwd $tmpRoot
    $stRows = @($rf.Out -split "`r?`n" | Where-Object { $_.StartsWith('ST_ROW:') })
    $b10 = ($rf.Rc -eq 0 -and $rf.Err.Length -gt 0 -and (Test-StrListEq $stRows @('ST_ROW:1:Completed', 'ST_ROW:2:Failed')))
    $results.Add([pscustomobject]@{ K = 'host_recorded_status_vs_manual'; V = $b10 }) | Out-Null
} finally {
    $global:MaximumHistoryCount = $origMax
    Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
}

$cleanedOk = (-not (Test-Path -LiteralPath $tmpRoot)) -and ($global:MaximumHistoryCount -eq $origMax)
$allPass = $cleanedOk -and ($results.Count -eq 10) -and (@($results | Where-Object { $_.V -ne $true }).Count -eq 0)
if (-not $allPass) {
    $badKeys = @($results | Where-Object { $_.V -ne $true } | ForEach-Object { $_.K }) -join ','
    [Console]::Error.WriteLine('FAILED ' + $badKeys + ' clean=' + $cleanedOk)
    exit 1
}
foreach ($r in $results) { [Console]::Out.WriteLine($r.K + '=true') }
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
clear_cmdline_like_patterns=true
clear_cmdline_count_direction_combo=true
clear_id_and_count_rules=true
clear_id_nonatomic_partial_delete=true
whatif_child_state_unchanged=true
invoke_by_id_and_pos_side_effect=true
invoke_error_ids_and_arrays=true
invoke_exact_full_commandline_match=true
invoke_fail_status_and_host_echo=true
host_recorded_status_vs_manual=true
```

进阶第一行 `clear_cmdline_like_patterns=true` 用五组连续对照加无匹配对照彻底判定了 `-CommandLine` 的匹配算法。在基准四项 `C_A,C_B,C_C,C_D` 上：传精确串 `'C_B'` 删掉 `C_B` 后剩 `C_A,C_C,C_D`；传不含通配符的子串片段 `'_B'`（它确实是 `C_B` 的子串）结果四条全留、一条都没删；传两端加星号的 `'*C_B*'` 才精确删掉 `C_B`；最精彩的反正则证据是传 `'C.*'` 后四条依然全在——如果按正则理解 `C.*` 早把以 `C` 开头的四条全删光了，实测零删除说明它走的是 PowerShell `-like` 通配规则：`.` 只是普通字面句点而 `*` 才是任意字符通配符，要求 `C` 后面紧跟字面句点，`C_A` 中间是下划线所以不匹配。

同一行的后半部分还确认了两点：`String[]` 类型的数组多模式 `-CommandLine @('C_A', 'C_C')` 是 OR 关系，匹配任一模式的记录都被删掉，剩余精确为 `C_B,C_D`；而传完全不存在的模式 `'NO_SUCH_PATTERN_XYZ'` 时不抛任何异常、静默成功返回，剩余历史与调用前完全一致（脚本重置为四项后比对前后字符串均为 `'C_A,C_B,C_C,C_D'`）。这一点和 `-Id` 传不存在编号直接抛错截然不同：按模式清理即使目标已经不在列表里也是幂等安全的，脚本里不需要为「模式没匹配到」写错误兜底。

第二行 `clear_cmdline_count_direction_combo=true` 解释了为什么 `-CommandLine` 和 `-Count`、`-Newest` 会被设计在同一个参数集里。默认四基准项上用 `'C_*'` 加 `-Count 1`：通配先筛中全部 4 条候选，`-Count 1` 再把实际删除数限制为 1 条，并按默认从最旧端删的方向去掉 `C_A`，留下 `C_B,C_C,C_D`。反过来补充实测的组合对 `debug_one`、`debug_two`、`info_one`、`debug_three` 使用 `'*debug*'` 加 `-Count 1 -Newest`，则从匹配候选的最新端删去 `debug_three`，留下 `debug_one,debug_two,info_one`（不匹配 `*debug*` 的 `info_one` 自然不受影响）。这把「先按命令行筛候选、再用 Count 限量、用 Newest 选端」的三步心智模型完整坐实了，写清理策略时照这三步拆解就不会改错数据。

第三、四行 `clear_id_and_count_rules=true` 与 `clear_id_nonatomic_partial_delete=true` 揭示了按 Id 删除的两面。规则一致性方面：多个 `-Id` 数组加 `-Count 1` 抛 `ArgumentException`，FQID 首段是 `GetHistoryNoCountWithMultipleIds`（注意 `Clear-History` 这里复用了与 `Get-History` 完全相同的错误码前缀，不是 `ClearHistory...`）；单个 `-Id` 加 `-Count 1` 合法，脚本在基准四项上传入第 3 项 `C_C` 的 Id，精确删掉 `C_C` 留下 `C_A,C_B,C_D`；传第 1、3 项两个 Id 则精确删掉它们留下 `C_B,C_D`；传不存在的 `-Id 999999` 抛 `ArgumentException`，FQID 同样是 `GetHistoryNoHistoryForId`（同样复用 `GetHistory` 前缀，报错码不要凭 cmdlet 名猜成 `ClearHistory`）。

非原子现场铁证在 `AT_1` 到 `AT_4` 四条标签记录上完整复现：先调用只读的 `Get-History -Id @($atIds[0], 999999)` 做预检，它如期抛出 `ArgumentException`（FQID `GetHistoryNoHistoryForId`），并且预检后 `Get-History` 计数仍是 `4`，说明预检本身零副作用、适合当删除前的守门员。随后真正执行 `Clear-History -Id @($atIds[0], 999999) -Confirm:$false -ErrorAction Stop`，同样抛出 `ArgumentException`（FQID `GetHistoryNoHistoryForId`），但报错后立刻读取剩余 `CommandLine` 拼接结果却是 `AT_2,AT_3,AT_4`——排在第一位的有效目标 `AT_1` 已经被删除且没有回滚！原因正是实现按传入 Id 顺序逐项查找并删除，第 2 个无效 Id 在第 1 个已删完之后抛异常中断循环。工程结论一句话：凡是脚本化批量 `Clear-History -Id`，务必先用 `Get-History -Id` 全量预检通过再删，或者先备份目标项，绝不要把未核验的外部 Id 列表直接喂进去。

第五行 `whatif_child_state_unchanged=true` 验证了 `-WhatIf` 预演对状态零改变。子脚本加入一条命令行文本为 `WF_TEST_CMD`（故意用一个不可执行的特殊标记命令）的历史项后，执行 `Clear-History -WhatIf -Confirm:$false` 和 `Invoke-History -Id '1' -WhatIf -Confirm:$false`，子进程退出码为 `0`、标准错误为空，标记块内的结果行精确是 WHATIF_N=1（纯文本结果行） 和 WHATIF_ID=1：历史记录既没有被清空，重放也没有执行（若重放执行了那条不存在的命令早就报错了）。捕获到子进程标准输出中在结果标记块之前有 `2` 行以 `WhatIf:` 开头的预演宿主提示文本。这里特意不比对提示文本字面内容：PowerShell 5.1 在这台中文语言环境机器上输出的是本地化提示（实测原文含中文目标描述），且前缀是 `WhatIf:` 而非带空格的英文 `What if`，所以自动化断言应当像脚本这样只锁定状态不变量（计数、Id、退出码、stderr 为空）和行数结构，跨语言环境最稳。

第六行 `invoke_by_id_and_pos_side_effect=true` 验证了重放的数据流向与作用域效果。子会话最初添加三条历史命令，Id 分别为 `1`、`2`、`3`。用字符串数字 `-Id '1'` 重放第 1 条 `Write-Output 'IH_R_ONE'` 时，管道赋值变量 `$r1` 收到的对象数为 `1`、内容拼接精确为 `'IH_R_ONE'`，说明被执行命令的管道输出原样交给 `Invoke-History` 调用方；执行前后 `Get-History` 计数差值 `histDelta` 为 `0`（重放不会作为新条目插回历史列表），且原 Id 1 的 `ExecutionStatus` 仍为 `'Completed'`。再用位置参数 `'2'`（不传 `-Id` 参数名，靠 Position 0 绑定到字符串 `-Id`）重放第 2 条 `$global:DT_IH_MARK = 987654`，纯赋值语句没有管道输出所以返回对象数为 `0`，但全局变量 `$global:DT_IH_MARK` 的值在会话里确实变成了 `987654`——重放命令中的作用域修改副作用真实保留在当前会话全局作用域中。

第七行 `invoke_error_ids_and_arrays=true` 把六种失败形态的异常类型与 FQID 首段精确区分开，避免把重放报错都写成一种 `ArgumentException` 处理。不存在的大数字字符串 `'999999'` 抛 `ArgumentException`，FQID 为 `InvokeHistoryNoHistoryForId`（前缀是 `InvokeHistory` 不是 `GetHistory`）；负数形式字符串 `'-1'` 抛更具体的子类 `ArgumentOutOfRangeException`，FQID 也换成专用的 `InvokeHistoryInvalidIdGetHistory`——两者在 `catch` 分支里完全可以分开处理。非数字文本 `'Write-Output*'` 与 `'IH_R_ONE'` 都抛 `ArgumentException` 且 FQID 变为 `InvokeHistoryNoHistoryForCommandline`，从错误码后缀变化可以确凿看出内部从「按数字 Id 查找」切换到了「按 `CommandLine` 查找」。传字符串数组 `@('1', '3')` 在参数绑定阶段就因标量 `String` 无法转换而抛 `ParameterBindingException`（FQID `CannotConvertArgument`）；传单个逗号分隔字符串 `'1,3'` 则抛 `ArgumentException` 且 FQID 实测为 `InvokeHistoryNoHistoryForId`，并不是把逗号分隔串拆成多条 Id 重放。

第八行 `invoke_exact_full_commandline_match=true` 用一组三连测把非数字 `-Id` 的匹配规则定死。子会话里唯一添加的命令原文是 `$fullCmd = "Write-Output 'EXACT_FULL_OUT'"`（包含内部的单引号字符）。把这一整串原封不动传给 `Invoke-History -Id $fullCmd` 时成功执行，结果行精确为 `B_FULL n=1 ret=EXACT_FULL_OUT`；而传通配模式 `'*EXACT_FULL_OUT*'` 或只含内层引号片段的 `"'EXACT_FULL_OUT'"` 都抛 `ArgumentException` 且 FQID 为 `InvokeHistoryNoHistoryForCommandline`。这三个结果并排看结论毫无歧义：非数字 `-Id` 支持的是「整条 `CommandLine` 文本的一字不差完全相等匹配」，既不支持 `*` 通配符，也不做子串包含查找——这一点和 `Clear-History -CommandLine` 的 `-like` 通配全串匹配形成鲜明反差，两个 cmdlet 一个 `-Id` 收文本、一个 `-CommandLine` 收通配，很容易记混，务必对照记忆。

第九行 `invoke_fail_status_and_host_echo=true` 同时抓到了宿主回显与失败重放的底层证据。先看子脚本标记块之前的非空宿主行，精确只有 `3` 行且按顺序为：第 1 条被执行的 `Write-Output 'IH_R_ONE'`、第 2 条被执行的变量赋值原文、以及第 3 条被执行的抛出异常命令原文。尽管子脚本里一共尝试了十几次 `Invoke-History`（包括 6 次找不到目标或绑定失败、2 次通配或片段查找失败），失败的查找尝试一行回显都不产生；而那条 `throw` 命令虽然执行后抛了异常，它的命令原文回显照样出现在标记块之前！这说明宿主回显发生在「定位到命令并发起执行」时，而不是命令成功结束之后。再看结构化结果的后三行：失败项加入时 Id 为 `4`、初始状态为 `'Completed'`，用 `-Id $idFail` 重放并加 `-ErrorAction Stop` 后，外层捕获到的异常类型名精确是 `InvalidOperationException`——被重放命令抛出的原始异常类型向外传播出来，没有被包成笼统的其他异常类型；执行失败后 `Get-History` 总数仍为 `4`（失败重放也不新增历史条目），且这条 Id 4 记录的 `ExecutionStatus` 现在仍然是 `'Completed'`，并没有被更新成 `'Failed'`。

第十行 `host_recorded_status_vs_manual=true` 用真实交互宿主给出了状态维护的闭环对照，解释了为什么上面手工添加的记录状态不变。脚本通过 stdin 向交互式 `powershell.exe -NoLogo -NoProfile` 依次送入一行成功命令 `Write-Output 'OK_BEFORE_THROW'`、一行顶层未捕获的 `throw [System.InvalidOperationException]::new('TOP_THROW_X')`，再送一行查询每条记录 `ExecutionStatus` 的语句。交互宿主自己接住了顶层未捕获错误并继续处理后续输入行，最终收到 `exit` 正常结束，子进程退出码为 `0`；错误文本被宿主写到了子进程 stderr（由 `Process` 重定向捕获，所以脚本断言 `stderr` 长度大于 `0`，同时保证父 runner 自己的 stderr 是 `0` 字节）。过滤 `ST_ROW:` 前缀得到的精确结果是 `ST_ROW:1:Completed` 和 `ST_ROW:2:Failed`：由交互宿主自动创建的 `HistoryInfo` 记录，其状态会由宿主按真实执行成败更新为 `Completed` 或 `Failed`；而由 `Add-History` 手工塞入的克隆项，`ExecutionStatus` 和起止时间只是照搬构造时给的值，`Invoke-History` 重放它们时只负责执行命令，不会去改写这条历史记录上的状态字段。

把第九、十行放在一起，就能解释为什么运维人员有时在交互窗口看到失败命令是红色失败状态，而在脚本里手工维护历史时状态纹丝不动——不是 `Invoke-History` 坏了，而是两条记录创建路径的状态维护责任方不同。同理，`-File` 脚本里连历史记录都不会自动产生（basic 第十行的 `0,0`），所以写单元测试验证 `Invoke-History` 时，最干净的办法就是像本文这样用非公有构造器显式构造确定状态与固定时间的 `HistoryInfo`，通过 `Add-History` 注入，全程掌控初始条件，结果才不会随测试执行顺序漂移。

## 注意事项与适用边界

- `Invoke-History` 每次定位并执行命令都会向宿主 stdout 直写一行被调命令原文（不进管道返回值），主脚本里务必隔离到子进程捕获，别把它的 stdout 直接当成纯业务数据流。
- `Clear-History -Count N` 默认删最旧 N 条而 `Get-History -Count N` 取最新 N 条；单写 `-Newest` 会清空全部，必须配 `-Count`。
- 批量 `Clear-History -Id` 不是原子操作，遇到失效 Id 抛 `GetHistoryNoHistoryForId` 时已删的前序项不会回滚；先用只读 `Get-History -Id` 全量预检再执行删除。
- 只给 `Clear-History` 和 `Invoke-History` 加 `-Confirm:$false`；`Add-History` 与 `Get-History` 不支持 `-Confirm` 参数，多传会直接报参数不存在错误。

