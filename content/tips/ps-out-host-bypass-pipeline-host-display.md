---
title: Out-Host 直写宿主：为什么连重定向都抓不到它的输出
slug: ps-out-host-bypass-pipeline-host-display
summary: Out-Host 直写宿主显示、不进成功流也不受流重定向捕获，函数内调用不污染返回值。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-08-20'
publishedAt: '2026-08-20'
tags:
- powershell
- out-host
- pipeline
- redirection
---

Out-Host 是 PowerShell 里直接把对象交给当前宿主界面显示的 cmdlet，它绕开成功输出管道和流重定向运算符，理解这条边界才能解释为什么日志重定向后屏幕仍冒字、函数返回值却没被提示信息污染。

本机 Windows PowerShell 5.1（5.1.26100.10248）实测 Out-Host 只有一个参数集 `__AllParameterSets`，专属参数只有 `-InputObject` 与 `-Paging`，内置别名只有 `oh`。它没有 `-Width`、`-ForegroundColor`、`-NoNewline`：宽度归默认格式化器与宿主，颜色也不归它。`-InputObject` 的 `Position` 是 `-2147483648`（命名常量，不可按位置裸传），`Mandatory` 为 False，`ValueFromPipeline` 为 True，`ValueFromPipelineByPropertyName` 为 False。

三条最反直觉的实测结论是核心。第一，Out-Host 返回的管道对象恒为 0 个：数组捕获或变量赋值都拿不到对象（变量为 `$null`），但文字照样立即显示在宿主。第二，连 `*>&1`、`6>&1`、`2>&1` 都拦不住它；脚本块必须加调用运算符 `&` 真正执行（漏写 `&` 只会捕获未执行的 ScriptBlock 对象）。而 `Write-Host` 在 `*>&1` 下会被捕获成 1 个 `InformationRecord`。第三，函数内 `Out-Host` 不混进 `return` 返回值，而 `Write-Output` 会把函数返回集合从 1 项撑成 2 项。

`Write-Host`/`Write-Output` 的信息流 6 与 `Out-String` 宽度已有专文（ps-write-host-vs-output 与 ps-out-string-width-stream-inputobject），本篇专攻 Out-Host 并拉 `Out-Null` 对照：`Out-Null` 同样给下游 0 个对象，但内容被丢弃不显示，Out-Host 则把内容送到宿主屏幕。`-Paging` 结论来自主进程有界安全探测，本篇脚本与代码均不执行它。

## 操作与核心参数

核心代码直接在宿主演示四组对照：`-InputObject` 直写与赋值接收、`& { ... }` 加 `*>&1` 和 `6>&1` 捕获、`Write-Host` 在 `*>&1` 下的捕获、`Out-Null` 丢弃输入，再比较两个函数分别用 Out-Host 与 `Write-Output` 打提示后的返回数组项数。代码先用 if 加 throw 做硬断言，读数不符即非零失败。

在 PowerShell `-File` 下连跑三次 stdout 逐字节一致：前 5 行依次是五行宿主文本 `CORE_HOST_A` 到 `CORE_FN_HOST`，随后是 9 行 Write-Output 汇总行——各捕获计数为 0、`X_IS_NULL` 为 True、`WH_CAP` 为 1 且类型是 `InformationRecord`、F 返回 1 项而 G 返回 2 项。`CORE_WH` 和 `CORE_NULL_IN` 都没作为裸行出现，分别因被捕获和丢弃而不见。

```powershell
$ErrorActionPreference = 'Stop'
$capA = @(Out-Host -InputObject 'CORE_HOST_A')
$x = Out-Host -InputObject 'CORE_HOST_B'
$capR = @(& { Out-Host -InputObject 'CORE_HOST_R' } *>&1)
$cap6 = @(& { Out-Host -InputObject 'CORE_HOST_6' } 6>&1)
$capW = @(& { Write-Host 'CORE_WH' } *>&1)
$capN = @('CORE_NULL_IN' | Out-Null)
function F { Out-Host -InputObject 'CORE_FN_HOST'; return 'CORE_RET' }
function G { Write-Output 'CORE_WO'; return 'CORE_GRET' }
$rF = @(F)
$rG = @(G)
if ($capA.Count -ne 0 -or $null -ne $x -or $capR.Count -ne 0 -or $cap6.Count -ne 0) { throw 'Out-Host pipe contract failed' }
if ($capW.Count -ne 1 -or $capN.Count -ne 0 -or $rF.Count -ne 1 -or $rG.Count -ne 2) { throw 'contrast failed' }
Write-Output ('CAP_A=' + $capA.Count)
Write-Output ('X_IS_NULL=' + ($null -eq $x))
Write-Output ('REDIR_STAR_CAP=' + $capR.Count)
Write-Output ('REDIR_6_CAP=' + $cap6.Count)
Write-Output ('WH_CAP=' + $capW.Count + ' WH_TYPE=' + $capW[0].GetType().Name)
Write-Output ('OUT_NULL_CAP=' + $capN.Count)
Write-Output ('F_RET_COUNT=' + $rF.Count + ' F0=' + $rF[0])
Write-Output ('G_RET_COUNT=' + $rG.Count + ' G0=' + $rG[0])
```

| 本机实测边界与注意点 | 作用与默认行为 | 本机实测边界与注意点 |
|---|---|---|
| `-InputObject` 显式按名称传入 | 接收要送往宿主显示的对象，是唯一的领域数据参数 | 只能显式写参数名或走管道；裸写位置参数报 PositionalParameterNotFound |
| `-InputObject` 管道按值绑定模式 | 支持 ValueFromPipeline 按值绑定管道对象，不支持按属性名绑定 | 管道可连续送入多项；空数组管道不产生显示，null 输入也不产生管道输出 |
| `-Paging` 宿主分页显示请求参数 | 请求宿主按页显示，由宿主判断是否暂停等待翻页输入 | 非交互自动化严禁使用；超页可无限阻塞等待按键或直接失败中断后续命令 |
| `-OutVariable` 输出变量通用参数 | 把 cmdlet 写入管道的输出对象保存到指定变量 | Out-Host 管道输出为 0 个对象，实测变量被设成空集合（计数 0）而非原字符串 |
| 内置短别名 oh 在命令解析中的等价调用行为 | Out-Host 的内置别名，支持管道与参数形式完全等价调用 | 本机只检索到一个指向 Out-Host 的别名 oh；CommandType 为 Alias |
| `*>&1` 与 `6>&1` 流重定向捕获 | PowerShell 流重定向运算符，只能合并数据流管道里的记录 | 对 Out-Host 完全无效；对 Write-Host 有效并捕获为 InformationRecord |
| 宿主默认对象格式化器生成的表头视图与排版行为 | 非字符串对象传给 Out-Host 时由宿主默认格式化逻辑生成视图 | 自定义对象能显示属性名和值，但列宽排版依宿主宽度，断言应查包含关系 |
| 使用调用运算符 & 执行脚本块之后再做流捕获测试 | 用 `& { ... }` 真正执行脚本块并在外面套流重定向与 `@()` 数组捕获 | 漏写 `&` 时块不执行，数组里只收进一个 ScriptBlock 对象，务必双校验输出文本与计数 |

## 自动化日志捕获与屏幕提示分离排障

运维脚本常想同时做两件事：结构化结果走管道交给上游汇总，进度提示留给终端前的人看。若用 `Write-Output` 打进度，上游会收到混杂字符串；若改用 `Out-Host` 后以为日志重定向也能抓到它，把脚本放进外层包装器里用流合并重定向归档，事后翻日志文件却发现所有 Out-Host 提示行全丢了——但直接收集控制台输出的 CI 代理又能看到它们，造成「屏幕有、归档日志没有」的分裂。本篇沙盒用子进程运行并检查宿主 stdout 文本，正是为了精确复现这种宿主直写与数据管道分离的现象。这里还要分清两层「重定向」：语言内的数组捕获和流合并运算符工作在 PowerShell 管道流层，而 Python subprocess 或 CI 代理捕获的是操作系统进程的标准输出句柄——在 `powershell.exe -File` 宿主里，`Out-Host` 调用的宿主显示实现最终把文本写进了进程 stdout，所以外层进程级读取能看到那些行，而脚本内部的 `$cap` 看不到。换到非控制台嵌入宿主时，文本去向则取决于宿主自己对显示方法的实现。

要在脚本里审计 Out-Host 到底显示了什么，直接在脚本内写数组捕获是抓不到的，因为它走宿主显示接口而不进成功流。可靠做法是像本篇脚本一样用 `[System.Diagnostics.Process]` 启动独立的 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File` 子脚本：设 `UseShellExecute` 为 False，开启标准输出与标准错误重定向，用异步 `ReadToEndAsync()` 拿原始文本，断言子进程退出码为 0 且标准错误为空。这样父脚本自身只输出干净的检查结果，子进程的宿主文本被完整收进字符串里做行序或包含断言，还避开了 PS 5.1 在 ErrorActionPreference 为 Stop 下把外部命令 stderr 包装成 NativeCommandError 的坑；另外所有子进程文本只用 ASCII，也不受控制台代码页影响。

函数选型上，本篇四向对照给出的建议很明确。写返回对象的函数绝不要用 `Write-Output` 顺手打进度，它会混进返回集合。`Out-Host` 虽不污染返回值，但调用方既不能用重定向捕获它，也不能在下游管道屏蔽它，对封装库函数来说属于越权控制屏幕。更推荐的规范是：纯函数保持安静并只返回数据；可选进度用 `Write-Verbose`（调用者加 `-Verbose` 才看）或 `Write-Information`（走信息流 6 可重定向）；只有写交互式终端专用脚本、明确要强行上屏时才用 Out-Host，且绝不配分页选项放进无人值守任务。如果团队确实要保留少量「既上屏又进日志」的步骤行，最简单的办法是封装一个辅助函数同时把文本变量交给管道命令并显式写出日志文件，而不是指望一条命令自动出现在所有通道。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'

function Invoke-ChildPs {
    param([string]$ScriptText)
    $tmpDir = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), 'dt_oh_' + [guid]::NewGuid().ToString('N'))
    $null = [System.IO.Directory]::CreateDirectory($tmpDir)
    $ps1 = [System.IO.Path]::Combine($tmpDir, 'child.ps1')
    try {
        $utf8bom = New-Object System.Text.UTF8Encoding($true)
        [System.IO.File]::WriteAllText($ps1, $ScriptText, $utf8bom)
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
        $psi.Arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + $ps1 + '"'
        $psi.UseShellExecute = $false
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
        $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
        $psi.CreateNoWindow = $true
        $p = New-Object System.Diagnostics.Process
        $p.StartInfo = $psi
        try {
            [void]$p.Start()
            $outTask = $p.StandardOutput.ReadToEndAsync()
            $errTask = $p.StandardError.ReadToEndAsync()
            $exited = $p.WaitForExit(30000)
            if (-not $exited) {
                $p.Kill()
                throw 'child_timeout'
            }
            $so = $outTask.GetAwaiter().GetResult()
            $se = $errTask.GetAwaiter().GetResult()
            [void]$p.WaitForExit()
            return [pscustomobject]@{
                ExitCode = $p.ExitCode
                StdOut = ($so -replace "`r`n", "`n").TrimEnd()
                StdErr = $se
            }
        } finally {
            $p.Dispose()
        }
    } finally {
        try {
            Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
        } catch {
        }
    }
}

function Test-ExactChild {
    param([string]$Code, [string[]]$WantLines)
    $r = Invoke-ChildPs -ScriptText $Code
    if ($r.ExitCode -ne 0) { return $false }
    if ($r.StdErr.Length -ne 0) { return $false }
    $actual = @($r.StdOut -split "`n")
    if ($actual.Count -ne $WantLines.Count) { return $false }
    for ($i = 0; $i -lt $WantLines.Count; $i++) {
        if ($actual[$i] -cne $WantLines[$i]) { return $false }
    }
    return $true
}

function Check-ParamMetadataAlias {
    $cmd = Get-Command Out-Host
    $psets = @($cmd.ParameterSets)
    $attr = @($cmd.Parameters['InputObject'].Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] })[0]
    $aliases = @(Get-Alias | Where-Object { $_.Definition -eq 'Out-Host' })
    $ohAlias = Get-Alias -Name oh
    return (
        $psets.Count -eq 1 -and
        $psets[0].Name -eq '__AllParameterSets' -and
        $cmd.Parameters.ContainsKey('InputObject') -and
        $cmd.Parameters.ContainsKey('Paging') -and
        (-not $cmd.Parameters.ContainsKey('Width')) -and
        (-not $cmd.Parameters.ContainsKey('ForegroundColor')) -and
        (-not $cmd.Parameters.ContainsKey('NoNewline')) -and
        $attr.Position -eq -2147483648 -and
        $attr.Mandatory -eq $false -and
        $attr.ValueFromPipeline -eq $true -and
        $attr.ValueFromPipelineByPropertyName -eq $false -and
        $aliases.Count -eq 1 -and
        $aliases[0].Name -eq 'oh' -and
        $ohAlias.Definition -eq 'Out-Host'
    )
}

function Check-PositionalNamedOnlyBinding {
    $code = @'
$ErrorActionPreference = 'Stop'
try {
    Out-Host 'positional_test' -ErrorAction Stop
    Write-Output 'POS_UNEXPECTED_OK'
} catch {
    Write-Output ('POS_ERR=' + $_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0]))
}
$capN = @(Out-Host -InputObject 'NAMED_OK')
Write-Output ('CAPN=' + $capN.Count)
'@
    return Test-ExactChild -Code $code -WantLines @('POS_ERR=ParameterBindingException:PositionalParameterNotFound', 'NAMED_OK', 'CAPN=0')
}

function Check-DirectInputobjectZeroPipe {
    $code = @'
$ErrorActionPreference = 'Stop'
$cap = @(Out-Host -InputObject 'OH_LINE_A')
Write-Output ('CAP_COUNT=' + $cap.Count)
Write-Output 'TAIL_OK'
'@
    return Test-ExactChild -Code $code -WantLines @('OH_LINE_A', 'CAP_COUNT=0', 'TAIL_OK')
}

function Check-PipelineBindingAndAssign {
    $code = @'
$ErrorActionPreference = 'Stop'
$cap = @('OH_P1', 'OH_P2' | Out-Host)
$x = Out-Host -InputObject 'OH_ASSIGN'
$capN = @(Out-Host -InputObject $null -ErrorAction Stop)
Write-Output ("CAP=" + $cap.Count + " XNULL=" + ($null -eq $x) + " NNULL=" + $capN.Count)
'@
    return Test-ExactChild -Code $code -WantLines @('OH_P1', 'OH_P2', 'OH_ASSIGN', 'CAP=0 XNULL=True NNULL=0')
}

function Check-RedirStarBypass {
    $code = @'
$ErrorActionPreference = 'Stop'
$cap = @(& { Out-Host -InputObject 'OH_REDIR_X' } *>&1)
$types = ($cap | ForEach-Object { $_.GetType().Name }) -join ','
Write-Output ('CAP_COUNT=' + $cap.Count + ' TYPES=' + $types)
Write-Output 'TAIL_OK'
'@
    return Test-ExactChild -Code $code -WantLines @('OH_REDIR_X', 'CAP_COUNT=0 TYPES=', 'TAIL_OK')
}

function Check-RedirStream6Bypass {
    $code = @'
$ErrorActionPreference = 'Stop'
$cap = @(& { Out-Host -InputObject 'OH_REDIR_6' } 6>&1)
$types = ($cap | ForEach-Object { $_.GetType().Name }) -join ','
Write-Output ('CAP_COUNT=' + $cap.Count + ' TYPES=' + $types)
Write-Output 'TAIL_OK'
'@
    return Test-ExactChild -Code $code -WantLines @('OH_REDIR_6', 'CAP_COUNT=0 TYPES=', 'TAIL_OK')
}

function Check-WritehostRedirectContrast {
    $code = @'
$ErrorActionPreference = 'Stop'
$cap = @(& { Write-Host 'WH_STAR' } *>&1)
$types = ($cap | ForEach-Object { $_.GetType().Name }) -join ','
Write-Output ('CAP_COUNT=' + $cap.Count + ' TYPES=' + $types)
Write-Output 'TAIL_OK'
'@
    return Test-ExactChild -Code $code -WantLines @('CAP_COUNT=1 TYPES=InformationRecord', 'TAIL_OK')
}

function Check-OutnullVsWriteoutput {
    $code = @'
$ErrorActionPreference = 'Stop'
$a = @('a1', 'a2' | Out-Null)
$b = @('b1', 'b2' | Out-Host)
$c = @(Write-Output 'WO_PIPE')
Write-Output ("A=" + $a.Count + " B=" + $b.Count + " C=" + $c.Count + " C0=" + $c[0])
'@
    return Test-ExactChild -Code $code -WantLines @('b1', 'b2', 'A=0 B=0 C=1 C0=WO_PIPE')
}

function Check-FunctionReturnCleanVsDirty {
    $code = @'
$ErrorActionPreference = 'Stop'
function F { Out-Host -InputObject 'FN_HOST'; return 'FN_RET' }
function G { Write-Output 'WO_IN_FN'; return 'G_RET' }
$r = @(F)
$g = @(G)
Write-Output ("F=" + $r.Count + ":" + $r[0] + " G=" + $g.Count + ":" + $g[0] + "," + $g[1])
Write-Output 'TAIL_OK'
'@
    return Test-ExactChild -Code $code -WantLines @('FN_HOST', 'F=1:FN_RET G=2:WO_IN_FN,G_RET', 'TAIL_OK')
}

function Check-ObjectFormatHostView {
    $code = @'
$ErrorActionPreference = 'Stop'
$cap = @([pscustomobject]@{DtColName='DtVal42'} | Out-Host)
Write-Output ('CAPOBJ=' + $cap.Count)
Write-Output 'OBJ_END'
'@
    $r = Invoke-ChildPs -ScriptText $code
    return ($r.ExitCode -eq 0 -and $r.StdErr.Length -eq 0 -and $r.StdOut.Contains('DtColName') -and $r.StdOut.Contains('DtVal42') -and $r.StdOut.Contains('OBJ_END') -and $r.StdOut.Contains('CAPOBJ=0'))
}

$checks = @(
    @{ Key = 'param_metadata_alias'; Action = ${function:Check-ParamMetadataAlias} },
    @{ Key = 'positional_named_only_binding'; Action = ${function:Check-PositionalNamedOnlyBinding} },
    @{ Key = 'direct_inputobject_zero_pipe'; Action = ${function:Check-DirectInputobjectZeroPipe} },
    @{ Key = 'pipeline_binding_and_assign'; Action = ${function:Check-PipelineBindingAndAssign} },
    @{ Key = 'redir_star_bypass'; Action = ${function:Check-RedirStarBypass} },
    @{ Key = 'redir_stream6_bypass'; Action = ${function:Check-RedirStream6Bypass} },
    @{ Key = 'writehost_redirect_contrast'; Action = ${function:Check-WritehostRedirectContrast} },
    @{ Key = 'outnull_vs_writeoutput'; Action = ${function:Check-OutnullVsWriteoutput} },
    @{ Key = 'function_return_clean_vs_dirty'; Action = ${function:Check-FunctionReturnCleanVsDirty} },
    @{ Key = 'object_format_host_view'; Action = ${function:Check-ObjectFormatHostView} }
)

$results = @()
foreach ($item in $checks) {
    $ok = $false
    try {
        $ok = [bool](& $item.Action)
    } catch {
        $ok = $false
    }
    $results += [pscustomobject]@{ Key = $item.Key; Ok = $ok }
}

$allOk = ($results.Count -eq 10)
foreach ($r in $results) {
    if (-not $r.Ok) { $allOk = $false }
}
if (-not $allOk) {
    foreach ($r in $results) {
        if (-not $r.Ok) { Write-Output ('FAILED ' + $r.Key) }
    }
    exit 1
}

foreach ($r in $results) {
    Write-Output ($r.Key + '=true')
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
param_metadata_alias=true
positional_named_only_binding=true
direct_inputobject_zero_pipe=true
pipeline_binding_and_assign=true
redir_star_bypass=true
redir_stream6_bypass=true
writehost_redirect_contrast=true
outnull_vs_writeoutput=true
function_return_clean_vs_dirty=true
object_format_host_view=true
```

![Out-Host 直写宿主：为什么连重定向都抓不到它的输出 终端实测输出截图](/images/ps-out-host-bypass-pipeline-host-display-output.png)

basic 首项 `param_metadata_alias=true` 直接读命令元数据：参数集只有 `__AllParameterSets`，含 `InputObject` 与 `Paging` 而不含 `Width`、`ForegroundColor`、`NoNewline`；`-InputObject` 的 `Position` 为 `-2147483648`、`Mandatory` 为 False、`ValueFromPipeline` 为 True、按属性名绑定为 False；别名过滤后只有 `oh`。`positional_named_only_binding=true` 在子进程验证位置参数后果：裸写位置字符串报 `ParameterBindingException`，FullyQualifiedErrorId 首段精确为 `PositionalParameterNotFound`，随后显式按名传 `NAMED_OK` 则正常上屏且捕获数为 0。子进程 stdout 三行依次为 POS_ERR 行、`NAMED_OK` 行与 CAPN 为 0 的计数行。

第二、三、八项拆开「0 个管道对象」与「宿主可见」。`direct_inputobject_zero_pipe=true` 的子进程 stdout 精确三行：`OH_LINE_A`、CAP_COUNT 为 0 的行、`TAIL_OK`，宿主文本先于汇总落屏。`pipeline_binding_and_assign=true` 验证三个事实：`OH_P1`、`OH_P2` 管道送入后依次显示而 `$cap` 计数为 0；赋值给 `$x` 后 `OH_ASSIGN` 上屏但 `$x` 严格为 `$null`；`-InputObject` 传 `$null` 不报错且捕获数为 0，最终四行汇总中计数表达式全符合预期。`outnull_vs_writeoutput=true` 对照三方：a1、a2 进 `Out-Null` 既不显示也不入捕获（A 为 0）；b1、b2 经 Out-Host 显示在宿主而 B 为 0；`Write-Output` 的 WO_PIPE 被捕获进 C（C 为 1 且 C0 是 WO_PIPE），宿主上没有 WO_PIPE 裸行。补充一个参数绑定阶段的小实验：给 Out-Host 同时写两次 `-InputObject` 会在绑定阶段抛重复参数错误（FullyQualifiedErrorId 为 ParameterAlreadyBound 前缀），命令体根本没机会执行；同样，裸位置参数报错也发生在参数绑定期而非显示期，所以失败调用本身不会在宿主留下半个字符串。

中间三项是重定向突破实验，都用 `& { ... }` 真正调用脚本块。`redir_star_bypass=true` 对 `OH_REDIR_X` 加 `*>&1`：stdout 精确三行，`OH_REDIR_X` 在最前，第二行计数为 0 且 TYPES 等号后为空串（因 `$cap` 为空），末行 `TAIL_OK`。`redir_stream6_bypass=true` 换成 `6>&1`，`OH_REDIR_6` 同样上屏且计数仍为 0。对照 `writehost_redirect_contrast=true` 在同位置写 `Write-Host` 加 `*>&1`：stdout 精确只有两行——计数为 1、类型拼接为 `InformationRecord` 的行和 `TAIL_OK`，`WH_STAR` 没有作为裸行出现，而是被抓进 `$cap` 成为 1 个 `InformationRecord`。原理一句话：Write-Host 在 PS 5.1 写的是流引擎内的信息流 6 记录，重定向能改道；Out-Host 直接调用 PSHost 显示接口，不在流编号体系内，所以流重定向对它无效。

最后两项看返回值与对象格式化。`function_return_clean_vs_dirty=true` 里 F 用 Out-Host 打提示再 return，G 用 `Write-Output` 打提示再 return：stdout 精确三行，`FN_HOST` 在首行，中间汇总显示 F 的返回数组计数为 1 且首项就是 `FN_RET`，G 的返回数组计数为 2（首项 `WO_IN_FN`、次项 `G_RET`），末行 `TAIL_OK`。`object_format_host_view=true` 把自定义 PSCustomObject 经管道送 Out-Host 再捕获：捕获计数 `CAPOBJ` 为 0，stdout 同时包含属性名 `DtColName`、属性值 `DtVal42` 和结束标记 `OBJ_END` 且 stderr 为空，说明非字符串对象由宿主默认格式化视图显示，列宽依宿主宽度所以只断言包含关系。写法习惯上坚持用 `@(...)` 包裹调用再读 `.Count`：这样不管下游给 0 个、1 个还是多个对象，`$cap` 都保持数组形态，空结果时 `.Count` 稳定为 0，类型拼接用 ForEach-Object 加 `-join` 得到空串，断言形式统一，不受标量单对象包装差异干扰。

## 常见报错与排查对照

下表列出使用 Out-Host 最常见的八类误判现象、触发根因与修正办法。遇到日志丢行或返回值变多时，先判断该语句走的是 PowerShell 数据流还是直接调用宿主显示接口，再选择重定向或换用合适的输出命令。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 重定向到日志文件后部分提示行消失 | Out-Host 直写宿主显示接口，不进入 PowerShell 流管道，流重定向无法捕获 | 需要进日志的文本改用 Write-Output 或 Write-Information，或在外层进程级捕获宿主 stdout |
| 变量接收 Out-Host 结果是 null | Out-Host 不向成功输出流发送对象，赋值只能收到空返回值 | 不要靠变量接收显示文本；把要保存的数据另用 Write-Output 输出或用变量存原始值 |
| 数组捕获拿到 1 个 ScriptBlock 对象 | 写了花括号脚本块却漏掉调用运算符 &，块根本没执行只把块对象塞进数组 | 写成 & { Out-Host -InputObject 文本 } 再套重定向，并同时断言宿主文本出现且计数为 0 |
| 裸写 Out-Host 字符串报参数找不到 | InputObject 的 Position 是命名常量 -2147483648，不支持按位置绑定 | 显式写全参数名 Out-Host -InputObject 内容，或者用管道按值传入 |
| 函数 return 的返回值数组多出一项 | 函数内用了 Write-Output 打日志，字符串进入成功流被并入函数返回集合 | 函数内若要纯宿主提示且不污染返回值可临时评估 Out-Host，更推荐 Write-Verbose |
| 想通过 Out-Host 管道继续传对象给下游 | Out-Host 把对象送到宿主后并不把对象继续发往成功输出管道 | 不要在 Out-Host 后面链式接处理下游数据的命令；先处理数据，分支末端再送显示 |
| 给 Out-Host 加 Width 或颜色参数报错 | Out-Host 没有 Width、ForegroundColor、NoNewline 参数，排版与颜色不属它的职责 | 先显式格式化或着色字符串（Out-String 或格式化运算符），再交 Out-Host 显示 |
| 自动化任务在分页输出处卡死或中断 | 非交互环境下 Out-Host -Paging 超页后等键盘输入或宿主拒绝分页而报错 | 无人值守脚本彻底移除 -Paging（含别名 oh -Paging），仅交互终端手动阅读时保留 |

## 别名、OutVariable、作用域与混合流边界

进阶脚本继续用子进程隔离法验证十个组合边界：内置短别名 `oh` 的运行时等价性 的运行时等价性、`-OutVariable` 在零输出下写入的是否为 `$null`、双层嵌套 `*>&1` 能否拦住 Out-Host、空数组管道与 `$null`/布尔/整数输入的显示与计数，以及带 `[CmdletBinding()]` 的高级函数在 `process` 里打进度时的返回值形态。

另一半测试精确分流与稳定性：同一脚本块里 `Write-Host` 与 Out-Host 混合加 `6>&1` 各自去哪、点源执行 `. { ... }` 与 `2>&1` 是否同样拦不住、`Width` 和 `NoNewline` 被拒时的精确错误码、下游 `ForEach-Object` 回调执行几次，以及加 `-Verbose` 后两次独立运行的 stdout 是否逐字节一致。

```powershell
$ErrorActionPreference = 'Stop'

function Invoke-ChildPs {
    param([string]$ScriptText)
    $tmpDir = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), 'dt_oh_' + [guid]::NewGuid().ToString('N'))
    $null = [System.IO.Directory]::CreateDirectory($tmpDir)
    $ps1 = [System.IO.Path]::Combine($tmpDir, 'child.ps1')
    try {
        $utf8bom = New-Object System.Text.UTF8Encoding($true)
        [System.IO.File]::WriteAllText($ps1, $ScriptText, $utf8bom)
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
        $psi.Arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + $ps1 + '"'
        $psi.UseShellExecute = $false
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
        $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
        $psi.CreateNoWindow = $true
        $p = New-Object System.Diagnostics.Process
        $p.StartInfo = $psi
        try {
            [void]$p.Start()
            $outTask = $p.StandardOutput.ReadToEndAsync()
            $errTask = $p.StandardError.ReadToEndAsync()
            $exited = $p.WaitForExit(30000)
            if (-not $exited) {
                $p.Kill()
                throw 'child_timeout'
            }
            $so = $outTask.GetAwaiter().GetResult()
            $se = $errTask.GetAwaiter().GetResult()
            [void]$p.WaitForExit()
            return [pscustomobject]@{
                ExitCode = $p.ExitCode
                StdOut = ($so -replace "`r`n", "`n").TrimEnd()
                StdErr = $se
            }
        } finally {
            $p.Dispose()
        }
    } finally {
        try {
            Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
        } catch {
        }
    }
}

function Test-ExactChild {
    param([string]$Code, [string[]]$WantLines)
    $r = Invoke-ChildPs -ScriptText $Code
    if ($r.ExitCode -ne 0) { return $false }
    if ($r.StdErr.Length -ne 0) { return $false }
    $actual = @($r.StdOut -split "`n")
    if ($actual.Count -ne $WantLines.Count) { return $false }
    for ($i = 0; $i -lt $WantLines.Count; $i++) {
        if ($actual[$i] -cne $WantLines[$i]) { return $false }
    }
    return $true
}

function Check-AliasOhRuntimeEquivalence {
    $code = @'
$ErrorActionPreference = 'Stop'
$capA = @('OH_ALIAS_A' | oh)
$capB = @(oh -InputObject 'OH_ALIAS_B')
Write-Output ("CA=" + $capA.Count + " CB=" + $capB.Count)
'@
    $aliasOk = ((Get-Command -Name oh).CommandType -eq [System.Management.Automation.CommandTypes]::Alias)
    return ($aliasOk -and (Test-ExactChild -Code $code -WantLines @('OH_ALIAS_A', 'OH_ALIAS_B', 'CA=0 CB=0')))
}

function Check-OutvariableAndNestedStar {
    $code = @'
$ErrorActionPreference = 'Stop'
$x = Out-Host -InputObject 'OV_LINE' -OutVariable ov
$cap = @(& { & { Out-Host -InputObject 'NEST_STAR' } *>&1 } *>&1)
Write-Output ("XNULL=" + ($null -eq $x) + " OVCNT=" + @($ov).Count + " CAP=" + $cap.Count)
'@
    return Test-ExactChild -Code $code -WantLines @('OV_LINE', 'NEST_STAR', 'XNULL=True OVCNT=0 CAP=0')
}

function Check-EmptyPipelineAndSingleString {
    $code = @'
$ErrorActionPreference = 'Stop'
$empty = @()
$capE = @($empty | Out-Host)
$capS = @('solo' | Out-Host)
Write-Output ("CE=" + $capE.Count + " CS=" + $capS.Count)
Write-Output 'END_MARK'
'@
    $r = Invoke-ChildPs -ScriptText $code
    return ($r.ExitCode -eq 0 -and $r.StdErr.Length -eq 0 -and $r.StdOut.Contains('solo') -and $r.StdOut.Contains('CE=0 CS=0') -and $r.StdOut.Contains('END_MARK'))
}

function Check-AdvancedFunctionProcessReturn {
    $code = @'
$ErrorActionPreference = 'Stop'
function Invoke-Scan {
    [CmdletBinding()]
    param([Parameter(ValueFromPipeline=$true)] [object]$InputItem)
    begin { $n = 0 }
    process { $n++; Out-Host -InputObject ("PROG_" + $InputItem) }
    end { return ($n * 10) }
}
$r = @(1, 2, 3 | Invoke-Scan)
Write-Output ("RC=" + $r.Count + " V=" + $r[0])
'@
    return Test-ExactChild -Code $code -WantLines @('PROG_1', 'PROG_2', 'PROG_3', 'RC=1 V=30')
}

function Check-MixedSixRedirSameBlock {
    $code = @'
$ErrorActionPreference = 'Stop'
$cap = @(& {
    Write-Host 'WH_MIX'
    Out-Host -InputObject 'OH_MIX'
} 6>&1)
$t = ($cap | ForEach-Object { $_.GetType().Name }) -join ','
Write-Output ("CAPN=" + $cap.Count + " T=" + $t)
Write-Output 'AFTER_MIX'
'@
    return Test-ExactChild -Code $code -WantLines @('OH_MIX', 'CAPN=1 T=InformationRecord', 'AFTER_MIX')
}

function Check-DotSourceScriptBlockScope {
    $code = @'
$ErrorActionPreference = 'Stop'
$cap = @(. { Out-Host -InputObject 'DOT_HOST' } *>&1)
$cap2 = @(& { Out-Host -InputObject 'AMP_HOST' } 2>&1)
Write-Output ("D1=" + $cap.Count + " D2=" + $cap2.Count)
'@
    return Test-ExactChild -Code $code -WantLines @('DOT_HOST', 'AMP_HOST', 'D1=0 D2=0')
}

function Check-NullBoolIntInputValues {
    $code = @'
$ErrorActionPreference = 'Stop'
$c1 = @(Out-Host -InputObject $null)
$c2 = @(Out-Host -InputObject $true)
$c3 = @(Out-Host -InputObject 12345)
Write-Output ("C1=" + $c1.Count + " C2=" + $c2.Count + " C3=" + $c3.Count)
Write-Output 'VAL_END'
'@
    $r = Invoke-ChildPs -ScriptText $code
    return ($r.ExitCode -eq 0 -and $r.StdErr.Length -eq 0 -and $r.StdOut.Contains('True') -and $r.StdOut.Contains('12345') -and $r.StdOut.Contains('C1=0 C2=0 C3=0'))
}

function Check-WidthNoNewlineRejected {
    $cmd = Get-Command Out-Host
    $outs = Get-Command Out-String
    $wh = Get-Command Write-Host
    $metaOk = (-not $cmd.Parameters.ContainsKey('Width')) -and $outs.Parameters.ContainsKey('Width') -and (-not $cmd.Parameters.ContainsKey('ForegroundColor')) -and (-not $cmd.Parameters.ContainsKey('NoNewline')) -and $wh.Parameters.ContainsKey('ForegroundColor') -and $wh.Parameters.ContainsKey('NoNewline')
    $code = @'
$ErrorActionPreference = 'Stop'
try {
    Out-Host -InputObject 'x' -Width 20 -ErrorAction Stop
    Write-Output 'W_NO_ERR'
} catch {
    Write-Output ('W_ERR=' + $_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0]))
}
try {
    Out-Host -InputObject 'x' -NoNewline -ErrorAction Stop
    Write-Output 'N_NO_ERR'
} catch {
    Write-Output ('N_ERR=' + (($_.FullyQualifiedErrorId -split ',')[0]))
}
Write-Output 'PARAM_END'
'@
    return ($metaOk -and (Test-ExactChild -Code $code -WantLines @('W_ERR=ParameterBindingException:NamedParameterNotFound', 'N_ERR=NamedParameterNotFound', 'PARAM_END')))
}

function Check-DownstreamPipelineReceivesZero {
    $code = @'
$ErrorActionPreference = 'Stop'
$script:dc = 0
$script:sum = 0
@('k1', 'k2', 'k3') | Out-Host | ForEach-Object { $script:dc++; $script:sum += $_.Length }
Write-Output ("DC=" + $script:dc + " SUM=" + $script:sum)
Write-Output 'PIPE_END'
'@
    return Test-ExactChild -Code $code -WantLines @('k1', 'k2', 'k3', 'DC=0 SUM=0', 'PIPE_END')
}

function Check-VerboseFlagAndRepeatStability {
    $code = @'
$ErrorActionPreference = 'Stop'
$cap = @(Out-Host -InputObject 'VERB_OK' -Verbose)
Write-Output ('VCAP=' + $cap.Count)
Write-Output 'V_END'
'@
    $r1 = Invoke-ChildPs -ScriptText $code
    $r2 = Invoke-ChildPs -ScriptText $code
    return ($r1.ExitCode -eq 0 -and $r2.ExitCode -eq 0 -and $r1.StdErr.Length -eq 0 -and $r2.StdErr.Length -eq 0 -and $r1.StdOut -ceq $r2.StdOut -and ($r1.StdOut -split "`n").Count -eq 3 -and $r1.StdOut.StartsWith('VERB_OK') -and $r1.StdOut.Contains('VCAP=0') -and $r1.StdOut.EndsWith('V_END'))
}

$checks = @(
    @{ Key = 'alias_oh_runtime_equivalence'; Action = ${function:Check-AliasOhRuntimeEquivalence} },
    @{ Key = 'outvariable_and_nested_star'; Action = ${function:Check-OutvariableAndNestedStar} },
    @{ Key = 'empty_pipeline_and_single_string'; Action = ${function:Check-EmptyPipelineAndSingleString} },
    @{ Key = 'advanced_function_process_return'; Action = ${function:Check-AdvancedFunctionProcessReturn} },
    @{ Key = 'mixed_six_redir_same_block'; Action = ${function:Check-MixedSixRedirSameBlock} },
    @{ Key = 'dot_source_script_block_scope'; Action = ${function:Check-DotSourceScriptBlockScope} },
    @{ Key = 'null_bool_int_input_values'; Action = ${function:Check-NullBoolIntInputValues} },
    @{ Key = 'width_nonewline_rejected'; Action = ${function:Check-WidthNoNewlineRejected} },
    @{ Key = 'downstream_pipeline_receives_zero'; Action = ${function:Check-DownstreamPipelineReceivesZero} },
    @{ Key = 'verbose_flag_and_repeat_stability'; Action = ${function:Check-VerboseFlagAndRepeatStability} }
)

$results = @()
foreach ($item in $checks) {
    $ok = $false
    try {
        $ok = [bool](& $item.Action)
    } catch {
        $ok = $false
    }
    $results += [pscustomobject]@{ Key = $item.Key; Ok = $ok }
}

$allOk = ($results.Count -eq 10)
foreach ($r in $results) {
    if (-not $r.Ok) { $allOk = $false }
}
if (-not $allOk) {
    foreach ($r in $results) {
        if (-not $r.Ok) { Write-Output ('FAILED ' + $r.Key) }
    }
    exit 1
}

foreach ($r in $results) {
    Write-Output ($r.Key + '=true')
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
alias_oh_runtime_equivalence=true
outvariable_and_nested_star=true
empty_pipeline_and_single_string=true
advanced_function_process_return=true
mixed_six_redir_same_block=true
dot_source_script_block_scope=true
null_bool_int_input_values=true
width_nonewline_rejected=true
downstream_pipeline_receives_zero=true
verbose_flag_and_repeat_stability=true
```

前四项看别名、变量捕获与函数形态。`alias_oh_runtime_equivalence=true` 在父进程确认 `oh` 的 CommandType 为 Alias，子进程里管道和按名两种别名调用把 `OH_ALIAS_A`、`OH_ALIAS_B` 依次送上宿主，两个捕获计数均为 0（末行汇总两计数都是 0）。`outvariable_and_nested_star=true` 揭示两个细节：一是给 Out-Host 加 `-OutVariable ov` 后，`$x` 仍是 `$null`，而 `$ov` 本身不是 `$null`（`-OutVariable` 写入了一个空集合），取 `@($ov).Count` 得 0；二是脚本块内外各套一层 `*>&1` 的双层嵌套，捕获计数依旧为 0，`OV_LINE` 与 `NEST_STAR` 依次出现在子进程 stdout 前两行。`empty_pipeline_and_single_string=true` 中空数组管道不显示也不产生项（CE 为 0），随后 `'solo'` 显示一次且 CS 为 0，末尾标记存在。`advanced_function_process_return=true` 定义显式 `ValueFromPipeline` 为 True 的 `[object]$InputItem` 参数，在 `process` 里累加并 Out-Host 进度、`end` 里返回 10 倍计数：stdout 精确四行，前三行是 `PROG_1` 到 `PROG_3` 宿主进度，末行显示返回数组只有 1 项且值是 30。显式管道参数不能省——补测空 param 的 CmdletBinding 函数接管道会直接报 `InputObjectNotBound` 绑定异常。

中间两项把混合流与作用域拆干净。`mixed_six_redir_same_block=true` 在同一块里先 `Write-Host` 再 Out-Host 并加 `6>&1`：stdout 精确只有 `OH_MIX`、计数为 1 且类型为 `InformationRecord` 的行、`AFTER_MIX` 三行——`WH_MIX` 被 `6>&1` 抓走而未裸行上屏，OH_MIX 绕过捕获在最前显示。`dot_source_script_block_scope=true` 同时测点源 `. { ... }` 加 `*>&1` 与调用 `& { ... }` 加 `2>&1`：`DOT_HOST` 与 `AMP_HOST` 两行都直接上屏，两个捕获计数 D1、D2 全为 0，说明 Out-Host 既不受点源或调用作用域影响，也不被错误流合并或信息流合并捕获。顺带把主进程有界安全探测的精确数字记录在此供排障参考（我们的脚本绝不重跑它）：在非交互 `-File` 且关闭 stdin 的环境下，给分页参数送 1 行输入时退出码为 0、stderr 为空，stdout 依次是 `pg_1` 与 `NO_ERR`；送 2 行时同样正常返回 0、stderr 为空，stdout 为 `pg_1`、`pg_2`、`NO_ERR`，说明未超页的小输出不会等按键。但一旦送 50 行超出一页容量，两轮独立探测都在 8 秒超时上限内未返回（进程阻塞等翻页键，被外层超时保护终止）；而主进程更早一轮用另一种宿主句柄方式（`-Command` 直接管道输入且未按同法关 stdin）测试时，进程立即以退出码 1 失败、stderr 有 431 字节错误文本，后续标记语句未执行。两种失败形态都足以让无人值守任务瘫痪，这就是必须禁用分页参数的直接证据。

接下来两项验证输入值边界与下游断流。`null_bool_int_input_values=true` 分别把 `$null`、`$true`、整数 12345 传给 `-InputObject`：三者捕获计数全为 0（末段汇总三个 C 值都是 0），宿主文本包含 `True` 与 `12345` 且末尾标记正常输出、stderr 为空；因 `$null` 可能显示为空白，测试只断言计数与关键值包含，不锁死空行总数。`width_nonewline_rejected=true` 先在父进程对比三个命令元数据（`Out-String` 确有 `Width`、`Write-Host` 确有 `ForegroundColor` 与 `NoNewline`，Out-Host 都没有），再在子进程试传被拒参数：子进程 stdout 精确三行，依次记录 Width 报错类型为 ParameterBindingException 且错误码 `NamedParameterNotFound`、NoNewline 错误码同为 `NamedParameterNotFound`、末尾 `PARAM_END`。测试编码方面，沙盒子脚本里的标记串全部选用 ASCII 字符，因此无论子进程控制台默认代码页是什么，经 UTF-8 配置的标准输出读取后这些 ASCII 子串的字节表示都一致；如果要在测试里断言中文宿主输出，就需要先统一控制台输出编码再比对，否则包含断言会受代码页影响。

最后两项做管道链与重复性验证。`downstream_pipeline_receives_zero=true` 让三个字符串先经 Out-Host 再流入下游 `ForEach-Object` 统计项数与字符长度：宿主先依次打印 k1、k2、k3 三行，但 ForEach-Object 块一次未执行，DC 与 SUM 均为 0，末行输出管道结束标记——直观证明 Out-Host 消费后不往下游传对象。`verbose_flag_and_repeat_stability=true` 加 `-Verbose` 连续跑两次子进程：两次退出码为 0、stderr 长度为 0、stdout 逐字节相同，且精确为 3 行——首行 `VERB_OK`、中间含 `VCAP` 为 0 的文本、末行 `V_END`，说明 `-Verbose` 不会让 Out-Host 额外产生流输出或改变其 0 管道项性质。

## 注意事项与适用边界

- 自动化脚本严禁使用 `Out-Host -Paging`（含别名 `oh -Paging`）：非交互超页可能阻塞等待键盘翻页超时挂死，或立即报错导致后续命令不执行。
- 用 `*>&1` 合并日志抓不到 `Out-Host` 的宿主输出；需要进日志文件或上游变量的内容请改用管道流输出，宿主提示与日志数据分开写。
- 在脚本里写 `$cap = @({ Out-Host ... } *>&1)` 漏掉调用运算符 `&` 只会捕获未执行的脚本块对象；必须写成 `& { ... }` 真正执行。
- 函数内用 `Out-Host` 虽不污染 `return` 返回值，但调用者也无法通过重定向屏蔽它；通用库函数更推荐 `Write-Verbose` 或 `Write-Information` 交由调用方控制。

