---
title: Out-Host 截断管道与绕过捕获：PS 5.1 无 PassThru 替代
slug: ps-out-host-passthru-pipeline-host-output
summary: Out-Host 直写宿主并终结下游对象流，PS 5.1 无 -PassThru，需先存变量或旁路处理。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-08-27'
publishedAt: '2026-08-27'
tags:
- powershell
- out-host
- pipeline
- windows
- ps5
---

用 Windows PowerShell 5.1 实机验证 Out-Host 直写宿主、截断下游对象流、绕过外层 Out-String 捕获的行为，并给出无 -PassThru 环境下的可靠替代方案。

在 Windows PowerShell 里写脚本的人大多见过这样的代码：为了把结果打印到屏幕顺便往下传，有人写 $results = Get-Process | Out-Host，以为赋值变量里照样能拿到进程对象；还有人写 Import-Csv $f | Out-Host | Where-Object { $_.Status -eq 'OK' }，指望先看一遍原始行再过滤。结果在 PowerShell 5.1 里前者得到的 $results 是 $null，后者接在 Out-Host 后面的 Where-Object 一个元素都收不到。更坑的是当脚本作者去搜「Out-Host 怎么边打印边传下去」，网上不少教程或 AI 会直接给出 ... | Out-Host -PassThru 的写法——在本机 PowerShell 5.1.26100.10248 上用 Get-Command 查参数表，Out-Host 自有参数只有 Paging 和 InputObject 两个，压根没有 PassThru！真正执行时命令在参数绑定阶段就被拦截，报 NamedParameterNotFound、异常类型 ParameterBindingException，后面任何一个管道环节都不会执行。

Out-Host 的底层定位是管道的终点消费命令：它从管道或 -InputObject 参数拿到输入对象，调用当前宿主（PowerShell 控制台或 IDE 宿主接口）格式化并直接输出到宿主机界面，然后不再向成功输出流（编号 1 的管道流）发出任何对象。这就是为什么赋值给变量、接 ForEach-Object 或 Where-Object、甚至把整段包进外层 Out-String 都抓不到它处理过的对象。注意区分一个容易混淆的现象：「抓不到」指的是 PowerShell 管道里的对象没了，而不是控制台屏幕上没有字——Out-Host 处理过的文本恰恰会实打实地出现在宿主控制台里，如果外层脚本是被另一个程序以子进程方式启动的，这些屏幕文本还会混进子进程的操作系统标准输出 stdout，把原本约定纯数据格式的 stdout 协议污染掉。而 Out-String 恰恰相反：它把对象格式化成字符串后作为普通管道对象输出，不写宿主控制台，所以才能被变量赋值接住。

因为 Out-Host 绕过的是 PowerShell 层面的管道，在父 PowerShell 进程里用 Out-String 或变量赋值是测不到它真实屏幕输出的（这也正是我们要证明的结论本身，拿它当测试手段会循环论证）。本篇所有涉及屏幕打印的测试都采用一个干净的子进程测试台：父脚本用 .NET 的 System.Diagnostics.Process 启动独立的 powershell.exe，通过 -EncodedCommand 传入纯 ASCII 标签的子脚本，重定向标准输入、标准输出与标准错误，异步并发读取两路文本防止管道缓冲区撑满死锁，用 20 秒超时保护并在 finally 中释放进程对象。这样父脚本拿到的就是操作系统层面的真实宿主控制台输出字节，测完只在父脚本自己的 stdout 打印 10 行固定的小写 xxx=true，父脚本顶层从不直接调用任何未捕获的 Out-Host，测试输出干净且可逐字节重复。

## 操作与核心参数

下面这段核心代码自带一个精简的 Invoke-ChildPs 子进程测试台，在独立 PowerShell 5.1 子进程里验证四件事：无 PassThru 时赋值变量拿到 0 项但屏幕有输出、外层 Out-String 抓不到 Out-Host 文本、直接调用 -PassThru 报参数未找到错误，以及两种替代方案的行序列。父进程只输出 6 行 xxx=true。

```powershell
$ErrorActionPreference = 'Stop'
function Invoke-ChildPs([string]$ScriptText) {
    $code = '$ProgressPreference = ''SilentlyContinue''; $ErrorActionPreference = ''Stop''; ' + $ScriptText
    $enc = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($code))
    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
    $psi.Arguments = "-NoProfile -ExecutionPolicy Bypass -EncodedCommand $enc"
    $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true
    $psi.RedirectStandardInput = $true; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = [Text.Encoding]::UTF8; $psi.StandardErrorEncoding = [Text.Encoding]::UTF8
    $p = [System.Diagnostics.Process]::new(); $p.StartInfo = $psi
    try {
        [void]$p.Start(); $p.StandardInput.Close()
        $tOut = $p.StandardOutput.ReadToEndAsync(); $tErr = $p.StandardError.ReadToEndAsync()
        if (-not $p.WaitForExit(20000)) { try { $p.Kill() } catch {}; throw 'timeout' }
        [System.Threading.Tasks.Task]::WaitAll(@($tOut, $tErr))
        $lines = @([regex]::Split($tOut.Result, '\r?\n') | Where-Object { $_.Length -gt 0 })
        return [pscustomobject]@{ Rc = $p.ExitCode; ErrLen = $tErr.Result.Length; Joined = ($lines -join '|') }
    } finally { $p.Dispose() }
}
$cmd = Get-Command Out-Host
$bMeta = (-not $cmd.Parameters.ContainsKey('PassThru')) -and $cmd.Parameters['Paging'].ParameterType.FullName -eq 'System.Management.Automation.SwitchParameter'
$r1 = Invoke-ChildPs '$r = @(''AAA''; ''BBB'') | Out-Host; $cnt = 0; if ($null -ne $r) { $cnt = @($r).Count }; Write-Output (''DOWNSTREAM_COUNT='' + $cnt); $plain = @(''AAA''; ''BBB''); Write-Output (''PLAIN_COUNT='' + @($plain).Count)'
$b1 = ($r1.Rc -eq 0 -and $r1.ErrLen -eq 0 -and $r1.Joined -eq 'AAA|BBB|DOWNSTREAM_COUNT=0|PLAIN_COUNT=2')
$r2 = Invoke-ChildPs '$cap = $(''PIPE_TXT''; ''HOST_TXT'' | Out-Host) | Out-String; Write-Output (''CAP_EQ_PIPE_TXT='' + ($cap.Trim() -eq ''PIPE_TXT'')); Write-Output (''HAS_HOST_IN_CAP='' + $cap.Contains(''HOST_TXT''))'
$b2 = ($r2.Rc -eq 0 -and $r2.ErrLen -eq 0 -and $r2.Joined -eq 'HOST_TXT|CAP_EQ_PIPE_TXT=True|HAS_HOST_IN_CAP=False')
$r3 = Invoke-ChildPs 'try { Out-Host -PassThru -InputObject ''X'' -ErrorAction Stop | Out-Null; Write-Output ''NO_ERR'' } catch { Write-Output (''CATCH='' + $_.FullyQualifiedErrorId.Split('','')[0] + ''|'' + $_.Exception.GetType().Name) }'
$b3 = ($r3.Rc -eq 0 -and $r3.ErrLen -eq 0 -and $r3.Joined -eq 'CATCH=NamedParameterNotFound|ParameterBindingException')
$r4 = Invoke-ChildPs '$items = @(''FIRST''; ''SECOND''); $items | Out-Host; $r = @($items | ForEach-Object { ''DOWN:'' + $_ }); Write-Output (''R_COUNT='' + $r.Count); Write-Output (''R_0='' + $r[0]); Write-Output (''R_1='' + $r[1])'
$b4 = ($r4.Rc -eq 0 -and $r4.ErrLen -eq 0 -and $r4.Joined -eq 'FIRST|SECOND|R_COUNT=2|R_0=DOWN:FIRST|R_1=DOWN:SECOND')
$r5 = Invoke-ChildPs '$out = @(''FIRST''; ''SECOND'') | Tee-Object -Variable teeV | ForEach-Object { ''LEN:'' + $_.Length }; Write-Output (''OUT_0='' + $out[0]); Write-Output (''OUT_CNT='' + @($out).Count); Write-Output (''TEEV_CNT='' + @($teeV).Count)'
$b5 = ($r5.Rc -eq 0 -and $r5.ErrLen -eq 0 -and $r5.Joined -eq 'OUT_0=LEN:5|OUT_CNT=2|TEEV_CNT=2')
$all = $bMeta -and $b1 -and $b2 -and $b3 -and $b4 -and $b5
if (-not $all) { exit 1 }
Write-Output 'oh_meta_ok=true'
Write-Output 'oh_downstream_zero=true'
Write-Output 'oh_bypass_capture=true'
Write-Output 'oh_passthru_error=true'
Write-Output 'oh_var_alternative=true'
Write-Output 'oh_tee_alternative=true'
```

| PS 5.1 实测行为与边界 | 作用与绑定属性 | PS 5.1 实测行为与边界 |
|---|---|---|
| Get-Command 查 Out-Host 参数 | Get-Command 排除通用参数后只有 InputObject 与 Paging 两个，单一参数集 __AllParameterSets | Parameters.ContainsKey('PassThru') 与 ContainsKey('Encoding') 均为 False，无写文件编码参数 |
| InputObject 输入对象的绑定方式参数 | 支持 ValueFromPipeline 从管道逐个绑定输入对象，也可显式 -InputObject 传入；非强制参数 | 管道绑定与显式参数绑定都把对象写到宿主屏幕，值不被转发到下游成功输出管道 |
| Paging 交互式分页开关参数说明（实测） | 参数类型为 System.Management.Automation.SwitchParameter 的交互分页开关 | 设计给交互终端按页暂停等人按键翻页；非交互脚本与 CI 里真实调用会挂起，本篇只查元数据 |
| 管道经 Out-Host 消费后再做赋值 | Out-Host 消费输入写宿主后不再发出成功输出对象（PS 5.1 无 PassThru 开关） | 赋值变量得到 $null（计数 0），后面接 Where-Object 或 ForEach-Object 收到 0 项，屏幕仍显示原文 |
| Out-String 字符串捕获对照方式 | Out-String 产出管道字符串对象（自有参数 InputObject、Stream、Width）而不直写宿主 | 外层用 Out-String 捕获子表达式时只能收到普通管道项，Out-Host 写出的文本不在结果内 |
| 方案 A：先存变量再展示并复用（实测）（实测） | 先把数据存入变量，用该变量管道给 Out-Host 展示，再继续用原变量做计算 | 管道消费不清空原变量；屏幕先出现裸数据行，后续处理结果完整保留；大数据集物化占内存 |
| 方案 B：Tee-Object -Variable | 旁路把流经的原对象抄送进指定变量，同时让原对象继续沿下游管道流动 | 不写宿主屏幕、不额外打印裸数据行，首行直接是下游汇总；Tee-Object 本身也没有 -PassThru |
| ForEach-Object 旁路显示法 | 在块内先调用 Out-Host 展示当前项 $_，再显式输出 $_ 让对象继续进入下游成功流 | 无需物化整批数组即可边显示边下传；每处理一项会调用一次 Out-Host 写宿主 |

## 修复被 Out-Host 截断的报表处理流水线

设想你在改一条 CSV 导入、状态过滤、结果汇总并写回 JSON 供下游程序读取的 PowerShell 5.1 自动化脚本。原脚本开头为了调试方便，有人写下了 Import-Csv $csvPath | Out-Host | Where-Object { $_.Enabled -eq 'true' } 这样的链式管道，后来又有人为了把结果存起来复用，改成了 $results = Import-Csv $csvPath | Out-Host。改完上线后现象非常诡异：运维同事看任务运行日志屏幕，明明能看到 Out-Host 刷出来的一批行数据，感觉导入没问题；可是紧接着生成的汇总计数永远是 0，导出 JSON 里是空数组，下游消费程序解析后直接报字段缺失。如果调用方把脚本的 stdout 当 JSON 协议管道读取，屏幕上混进来的那批裸 CSV 行还会让下游 JSON.parse 直接失败。这类问题单看屏幕日志根本发现不了，因为「屏幕上有字」和「管道里有数据」在 Out-Host 这里被硬生生拆成了两件事。

定位这类问题时可以用本文的子进程测试台做最小复现，而不必在生产管道里反复试错。先跑两组对照：一组是 @('AAA'; 'BBB') 分别赋值给经过 Out-Host 的变量和不经过 Out-Host 的普通变量，你会在子进程捕获结果里看到前四行精确是 AAA、BBB、DOWNSTREAM_COUNT=0、PLAIN_COUNT=2；另一组是把普通文本 PIPE_TXT 与走 Out-Host 的 HOST_TXT 一起塞进 $() 子表达式再交给外层 Out-String，得到的 $cap 去掉首尾空白后只等于 PIPE_TXT，里面完全不包含 HOST_TXT，而去掉 Out-Host 的对照组 CAP_CONTAINS_BOTH=True。这两组铁证把锅从 Where-Object 或 Out-String 身上彻底移开：过滤器与字符串转换都没坏，是中间的 Out-Host 把对象截走直接送宿主了。至于管道里为什么打不进 Where-Object 之后的 ForEach-Object，basic 最后一行也直接证明了：Where-Object 和后续 ForEach-Object 总共只收到 0 项，脚本只打印了宿主行 AAA 和最后的 AFTER_WHERE。

修复时按业务真正想要的展示效果三选一，不要再去写 PS 5.1 不存在的 -PassThru。第一种场景是数据量不大、处理前想让人看一眼原表：先 $items = @(Import-Csv ...) 物化成数组存进变量，执行 $items | Out-Host 展示，然后再对 $items 做 ForEach-Object 或过滤，管道不会把变量里的数组清空。第二种场景是脚本后面只想输出结构化汇总、不想屏幕上多出一大段裸行：用 @(...) | Tee-Object -Variable teeV | ForEach-Object { ... } 或普通的旁路赋值，把原对象抄送一份进变量而原对象继续往下流，Tee-Object 自己不往宿主打印裸行。第三种场景是流式数据量大、不想一次性 @(...) 物化占内存，但又希望逐项在屏幕显示并继续往下处理：写成 ForEach-Object { $_ | Out-Host; $_ } 块，每来一项先旁路展示再把 $_ 显式发射到下游成功流。最后给所有无人值守脚本立一条规矩：绝不加 -Paging，也别用 Out-Host 给需要被程序捕获或重定向的正式结果做展示——正式结果输出用普通管道或 Write-Output，格式化成文本用 Out-String，交互旁路展示才用 Out-Host。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Invoke-ChildPs([string]$ScriptText) {
    $code = '$ProgressPreference = ''SilentlyContinue''; $ErrorActionPreference = ''Stop''; ' + $ScriptText
    $enc = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($code))
    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
    $psi.Arguments = "-NoProfile -ExecutionPolicy Bypass -EncodedCommand $enc"
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = [Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [Text.Encoding]::UTF8
    $p = [System.Diagnostics.Process]::new()
    $p.StartInfo = $psi
    try {
        [void]$p.Start()
        $p.StandardInput.Close()
        $tOut = $p.StandardOutput.ReadToEndAsync()
        $tErr = $p.StandardError.ReadToEndAsync()
        if (-not $p.WaitForExit(20000)) {
            try { $p.Kill() } catch {}
            throw 'ChildPowerShellTimeout'
        }
        [System.Threading.Tasks.Task]::WaitAll(@($tOut, $tErr))
        $lines = @([regex]::Split($tOut.Result, '\r?\n') | Where-Object { $_.Length -gt 0 })
        return [pscustomobject]@{ Rc = $p.ExitCode; ErrLen = $tErr.Result.Length; Lines = $lines; Joined = ($lines -join '|') }
    } finally {
        $p.Dispose()
    }
}

$script:OutList = New-Object System.Collections.Generic.List[string]
$script:AllOk = $true
function Add-Check([string]$Key, [bool]$Ok) {
    $word = 'false'
    if ($Ok) { $word = 'true' }
    $script:OutList.Add($Key + '=' + $word) | Out-Null
    if (-not $Ok) { $script:AllOk = $false }
}

$common = [System.Management.Automation.PSCmdlet]::CommonParameters + [System.Management.Automation.PSCmdlet]::OptionalCommonParameters
$cmd = Get-Command Out-Host
$own = @($cmd.Parameters.Keys | Where-Object { $common -notcontains $_ } | Sort-Object)

$ok1 = ($own.Count -eq 2 -and ($own -join ',') -eq 'InputObject,Paging' -and $cmd.ParameterSets.Count -eq 1 -and (($cmd.ParameterSets.Name | Sort-Object -Unique) -join ',') -eq '__AllParameterSets')
Add-Check 'own_params_only_inputobject_paging' $ok1

try {
    $paIn = $cmd.Parameters['InputObject'].Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] }
    $paPg = $cmd.Parameters['Paging'].Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] }
    $ok2 = ([bool]$paIn.ValueFromPipeline -eq $true -and $cmd.Parameters['Paging'].ParameterType.FullName -eq 'System.Management.Automation.SwitchParameter' -and -not $cmd.Parameters.ContainsKey('PassThru') -and -not $cmd.Parameters.ContainsKey('Encoding'))
} catch { $ok2 = $false }
Add-Check 'metadata_vfp_paging_and_no_passthru' $ok2

$rC1 = Invoke-ChildPs '$r = @(''AAA''; ''BBB'') | Out-Host; $cnt = 0; if ($null -ne $r) { $cnt = @($r).Count }; Write-Output (''DOWNSTREAM_COUNT='' + $cnt); $plain = @(''AAA''; ''BBB''); Write-Output (''PLAIN_COUNT='' + @($plain).Count)'
Add-Check 'child_c1_downstream_zero_lines' ($rC1.Rc -eq 0 -and $rC1.ErrLen -eq 0 -and $rC1.Lines.Count -eq 4 -and $rC1.Joined -eq 'AAA|BBB|DOWNSTREAM_COUNT=0|PLAIN_COUNT=2')

$rC2a = Invoke-ChildPs 'try { Out-Host -PassThru -InputObject ''X'' -ErrorAction Stop | Out-Null; Write-Output ''NO_ERR'' } catch { Write-Output (''CATCH='' + $_.FullyQualifiedErrorId.Split('','')[0] + ''|'' + $_.Exception.GetType().Name) }'
Add-Check 'passthru_simple_capture_binding_error' ($rC2a.Rc -eq 0 -and $rC2a.ErrLen -eq 0 -and $rC2a.Lines.Count -eq 1 -and $rC2a.Joined -eq 'CATCH=NamedParameterNotFound|ParameterBindingException')

$rC2b = Invoke-ChildPs 'try { @(''AAA'') | Out-Host -PassThru -ErrorAction Stop | ForEach-Object { $_ } | Out-Null; Write-Output ''NO_ERR'' } catch { Write-Output (''CATCH='' + $_.FullyQualifiedErrorId.Split('','')[0] + ''|'' + $_.Exception.GetType().Name) }'
Add-Check 'passthru_pipeline_foreach_binding_error' ($rC2b.Rc -eq 0 -and $rC2b.ErrLen -eq 0 -and $rC2b.Lines.Count -eq 1 -and $rC2b.Joined -eq 'CATCH=NamedParameterNotFound|ParameterBindingException')

$rC5 = Invoke-ChildPs '$cap = $(''PIPE_TXT''; ''HOST_TXT'' | Out-Host) | Out-String; Write-Output (''CAP_EQ_PIPE_TXT='' + ($cap.Trim() -eq ''PIPE_TXT'')); Write-Output (''HAS_HOST_IN_CAP='' + $cap.Contains(''HOST_TXT''))'
Add-Check 'bypasses_out_string_capture_exact' ($rC5.Rc -eq 0 -and $rC5.ErrLen -eq 0 -and $rC5.Lines.Count -eq 3 -and $rC5.Joined -eq 'HOST_TXT|CAP_EQ_PIPE_TXT=True|HAS_HOST_IN_CAP=False')

$rC6 = Invoke-ChildPs '$cap = $(''PIPE_TXT''; ''HOST_TXT'') | Out-String; Write-Output (''CAP_CONTAINS_BOTH='' + ($cap.Contains(''PIPE_TXT'') -and $cap.Contains(''HOST_TXT'')))'
Add-Check 'plain_pipe_capture_has_both_control' ($rC6.Rc -eq 0 -and $rC6.ErrLen -eq 0 -and $rC6.Lines.Count -eq 1 -and $rC6.Joined -eq 'CAP_CONTAINS_BOTH=True')

$rC4 = Invoke-ChildPs 'Write-Output ''S1''; ''H1'' | Out-Host; Write-Output ''S2''; ''H2'' | Out-Host; Write-Output ''S3'''
Add-Check 'interleaved_host_pipeline_order' ($rC4.Rc -eq 0 -and $rC4.ErrLen -eq 0 -and $rC4.Lines.Count -eq 5 -and $rC4.Joined -eq 'S1|H1|S2|H2|S3')

$rC3 = Invoke-ChildPs 'Out-Host -InputObject ''DIRECT_IN''; Write-Output ''AFTER_DIRECT'''
Add-Check 'direct_inputobject_param_binding' ($rC3.Rc -eq 0 -and $rC3.ErrLen -eq 0 -and $rC3.Lines.Count -eq 2 -and $rC3.Joined -eq 'DIRECT_IN|AFTER_DIRECT')

$rCW = Invoke-ChildPs 'try { @(''AAA'') | Out-Host -ErrorAction Stop | Where-Object { $_ -eq ''AAA'' } | ForEach-Object { Write-Output ''GOT'' }; Write-Output ''AFTER_WHERE'' } catch { Write-Output ''W_ERR'' }'
Add-Check 'where_after_out_host_starves' ($rCW.Rc -eq 0 -and $rCW.ErrLen -eq 0 -and $rCW.Lines.Count -eq 2 -and $rCW.Joined -eq 'AAA|AFTER_WHERE' -and ($rCW.Lines -notcontains 'GOT'))

if ($script:OutList.Count -ne 10) { exit 1 }
foreach ($line in $script:OutList) { Write-Output $line }
if ($script:AllOk) { exit 0 } else { exit 1 }
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
own_params_only_inputobject_paging=true
metadata_vfp_paging_and_no_passthru=true
child_c1_downstream_zero_lines=true
passthru_simple_capture_binding_error=true
passthru_pipeline_foreach_binding_error=true
bypasses_out_string_capture_exact=true
plain_pipe_capture_has_both_control=true
interleaved_host_pipeline_order=true
direct_inputobject_param_binding=true
where_after_out_host_starves=true
```

![Out-Host 截断管道与绕过捕获：PS 5.1 无 PassThru 替代 终端实测输出截图](/images/ps-out-host-passthru-pipeline-host-output-output.png)

basic 前两行 `own_params_only_inputobject_paging=true` 与 `metadata_vfp_paging_and_no_passthru=true` 从命令元数据层面奠定了全篇的硬事实，完全不需要执行任何危险命令。脚本用 Get-Command Out-Host 拿到命令对象，用 `[System.Management.Automation.PSCmdlet]` 的 CommonParameters 加 OptionalCommonParameters 列表把通用参数（如 ErrorAction、Verbose、ErrorVariable 等）剔除后，剩下的自有参数按键名排序拼接精确等于字符串 InputObject,Paging，数量恰好为 2；参数集数量精确为 1，唯一参数集名称为 __AllParameterSets。第 2 行进一步读取参数描述特性（ParameterAttribute）和参数类型：InputObject 参数的 ValueFromPipeline 为 True（支持从管道逐个绑定），Paging 参数的 ParameterType.FullName 精确为 System.Management.Automation.SwitchParameter（开关类型，加上即启用不需要传值），而 Parameters.ContainsKey('PassThru') 与 Parameters.ContainsKey('Encoding') 都返回 False。这两行说明 PS 5.1 的 Out-Host 设计上只有两件事可配置：从哪里拿对象（管道或 InputObject）以及要不要分页（Paging），它不负责继续向管道转发对象，也不负责输出文本编码转换。

第 3 行 `child_c1_downstream_zero_lines=true` 是「截断下游对象流」的直接实证。子脚本执行 $r = @('AAA'; 'BBB') | Out-Host，随后检查 $r 是否为 $null 来算出下游拿到的项数 $cnt，再用普通数组赋值 $plain = @('AAA'; 'BBB') 作对照组。捕获到的子进程退出码精确为 0、stderr 长度精确为 0、stdout 非空行精确为 4 行，按顺序用竖线拼接后精确等于字符串 AAA|BBB|DOWNSTREAM_COUNT=0|PLAIN_COUNT=2。逐行看意义非常清楚：第 1、2 行 AAA 和 BBB 出现在子进程的标准输出里，证明这两项文本确实被 Out-Host 格式化并写进了宿主控制台——数据在屏幕上「看得见」；第 3 行 DOWNSTREAM_COUNT=0 说明赋值左侧的 $r 里一个对象都没收到（$r 为 $null，所以 $cnt 为 0）；第 4 行 PLAIN_COUNT=2 说明源数组里本来就有 2 个元素，去掉 Out-Host 的普通赋值就能原样拿到 2 项。把「屏幕有字」与「变量有值」放在同一个捕获结果里对照，彻底排除了「对象根本不存在」或「控制台没输出」的误解。同样，第 9 行 `direct_inputobject_param_binding=true` 测试不走管道、显式调用 Out-Host -InputObject 'DIRECT_IN' 再执行 Write-Output 'AFTER_DIRECT' 的子脚本，子进程 stdout 精确 2 行拼接为 DIRECT_IN|AFTER_DIRECT：-InputObject 参数直接传入同样只负责往宿主写一行文本，后面紧跟的普通管道输出照常执行。

第 4、5 两行 `passthru_simple_capture_binding_error=true` 与 `passthru_pipeline_foreach_binding_error=true` 验证网上流传的 Out-Host -PassThru 写法在 PS 5.1 下的真实死法。两组子脚本分别测试最简单的参数捕获形式（Out-Host -PassThru -InputObject 'X'）和管道流式形式（@('AAA') | Out-Host -PassThru | ForEach-Object { $_ }），都显式加上 -ErrorAction Stop 并用 try/catch 包住；catch 块里只提取两个跨语言区域设置稳定的标识：FullyQualifiedErrorId 按英文逗号切分取首段，以及异常对象的 .GetType().Name 短类名，拼成一行 CATCH=... 输出。两组子进程退出码都是 0、stderr 长度都是 0、stdout 行数都精确为 1 行（连 catch 输出的那一行在内总共只有 1 行！），内容精确等于字符串 NamedParameterNotFound 加竖线加 ParameterBindingException 再拼上前缀 CATCH=。这里「只有 1 行输出」本身就是重要细节：如果参数绑定失败后 Out-Host 曾经往宿主写过 'X' 或 'AAA'，捕获结果里就会多出裸文本行；实测行数为 1 证明参数绑定在 cmdlet 真正执行写屏之前就失败了，后续 ForEach-Object 块根本没有收到任何输入执行。写测试或捕获报错时建议抓 FullyQualifiedErrorId 首段与异常短类名，而不是匹配完整本地化 Message 文本——后者随系统显示语言变化，而前者在英文和非英文 Windows 上都稳定。

第 6、7 两行 `bypasses_out_string_capture_exact=true` 与 `plain_pipe_capture_has_both_control=true` 构成本篇最关键的一对正反实验。实验组子脚本写为 $cap = $('PIPE_TXT'; 'HOST_TXT' | Out-Host) | Out-String：这里特意用 $() 子表达式而不是圆括号 () 包裹多语句，因为 PowerShell 语法规定圆括号 () 内是单个表达式，直接写分号多语句会触发解析错误，而 $() 子表达式允许执行多条语句并把各语句流入管道的对象收集起来。在 $() 内部，第一条语句 'PIPE_TXT' 没有写宿主命令消费，作为普通对象进入外层 Out-String 的管道；第二条语句 'HOST_TXT' | Out-Host 在内部就被 Out-Host 消费写进了控制台宿主，不再往外层管道发出任何对象。因此外层 Out-String 收到的管道输入只有 PIPE_TXT 一个。脚本随后输出两个判断结果并与前面的宿主直写行一起被捕获：子进程退出码 0、stderr 为 0、非空行共 3 行，依次精确为 HOST_TXT（Out-Host 直写到宿主的文本在子进程 stdout 里现身）、CAP_EQ_PIPE_TXT=True（$cap.Trim() 后严格等于 PIPE_TXT）、HAS_HOST_IN_CAP=False（$cap.Contains('HOST_TXT') 为 False）。对照组 `plain_pipe_capture_has_both_control=true` 只是把中间那个 | Out-Host 删掉，写成 $cap = $('PIPE_TXT'; 'HOST_TXT') | Out-String，结果子进程 stdout 只有 1 行 CAP_CONTAINS_BOTH=True——两个字符串都进了 $cap。这组正反对照无可辩驳地证明：Out-String 功能完全正常，抓不到 HOST_TXT 的唯一原因是上游的 Out-Host 让它根本没机会进入管道。最后两行 `interleaved_host_pipeline_order=true` 与 `where_after_out_host_starves=true` 补全两个实战侧面：前者按 Write-Output 'S1'、'H1' | Out-Host 交错写 5 条语句，捕获到的 5 行精确是 S1|H1|S2|H2|S3，说明在 powershell.exe 控制台宿主默认渲染下直写与未捕获管道输出在屏幕上的呈现顺序与语句执行顺序一致，并不天然插队乱序——Out-Host 的本质差异依然是管道对象流被终结，而不是时序错乱；后者测试 @('AAA') | Out-Host | Where-Object ... | ForEach-Object { Write-Output 'GOT' } 后接 Write-Output 'AFTER_WHERE'，捕获到精确 2 行 AAA|AFTER_WHERE，其中没有 GOT，证明接在 Out-Host 后面的管道处理块收不到任何项，只有 Out-Host 自己写宿主的 AAA 留了下来。

## 常见报错与排查对照

Out-Host 相关故障最常见的表现是「脚本屏幕上看着正常，后续计算或下游程序却拿到空数据或脏文本」，其次是照搬了其他版本 PowerShell 或其他 cmdlet 的参数而报参数绑定错误。下面这张表把现象、根因与修复方法一一对应列清。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| Out-Host -PassThru 报参数找不到 | PS 5.1 的 Out-Host 参数表里没有 PassThru，参数绑定阶段抛 ParameterBindingException | 删掉 -PassThru；改用先存变量再展示（方案 A）或 Tee-Object -Variable / ForEach-Object 显式下传 |
| 赋值变量为 $null 但屏幕有内容 | Out-Host 直接消费输入写宿主，不向成功输出流发出对象，左侧变量收不到任何管道项 | 把赋值放在 Out-Host 之前：先用数组保存到 $x，再将 $x 交给 Out-Host 展示，后续继续用 $x |
| Out-Host 后的 Where 收不到数据 | 中间环节的 Out-Host 终结了下游成功对象流，后面的过滤器与循环块收到 0 个输入 | 把 Out-Host 从主数据链中摘出来放到旁路：先完成过滤处理，需要展示时再单独对变量或结果执行 |
| 外层 Out-String 抓不到某些行 | 被 Out-Host 处理的字符串走了宿主直写旁路，从未进入外层 Out-String 所在的管道 | 把内部 Out-Host 换成普通管道输出或显式字符串，需要文本时直接用 Out-String 而非 Out-Host |
| 子进程 stdout 混入裸展示文本 | 脚本被外部程序按数据管道调用时，Out-Host 直写到宿主的文本仍会进入子进程标准输出 | 给机器读取的脚本删掉裸 Out-Host，只让最终 Write-Output 输出约定格式；展示与数据分离 |
| Out-Host -Encoding utf8 报错 | Out-Host 没有 Encoding 参数，它与 Out-File 不同不负责字节编码写盘 | 要写入指定编码文件改用 Out-File -Encoding utf8 或 Set-Content，不要用 Out-Host 写文件 |
| 无人值守脚本在分页提示处卡死挂起 | 真实调用 Out-Host -Paging 会触发交互式分页逻辑，等待用户按键翻页 | CI、计划任务与非交互子进程禁用 -Paging；长输出直接输出完整文本或交由调用方分页 |
| 按别的教程用 Write-Host -PassThru | 实测 PS 5.1 的 Write-Host 也没有 PassThru 参数（它是 PowerShell 7 才加入的开关） | 在 PS 5.1 写双路输出直接用变量暂存、ForEach-Object 显式输出或 Tee-Object -Variable |

## 旁路替代方案行序列对照与测试台设计要点

进阶脚本继续用同一个子进程隔离测试台深挖：不存在的 Encoding 参数、PS 5.1 的 Write-Host 参数边界、Out-String 的参数表与正常捕获、方案 A 与方案 B 的输出结构差异、ForEach-Object 显式旁路写法以及 Paging 元数据，共 10 组可重复断言。

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Invoke-ChildPs([string]$ScriptText) {
    $code = '$ProgressPreference = ''SilentlyContinue''; $ErrorActionPreference = ''Stop''; ' + $ScriptText
    $enc = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($code))
    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
    $psi.Arguments = "-NoProfile -ExecutionPolicy Bypass -EncodedCommand $enc"
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = [Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [Text.Encoding]::UTF8
    $p = [System.Diagnostics.Process]::new()
    $p.StartInfo = $psi
    try {
        [void]$p.Start()
        $p.StandardInput.Close()
        $tOut = $p.StandardOutput.ReadToEndAsync()
        $tErr = $p.StandardError.ReadToEndAsync()
        if (-not $p.WaitForExit(20000)) {
            try { $p.Kill() } catch {}
            throw 'ChildPowerShellTimeout'
        }
        [System.Threading.Tasks.Task]::WaitAll(@($tOut, $tErr))
        $lines = @([regex]::Split($tOut.Result, '\r?\n') | Where-Object { $_.Length -gt 0 })
        return [pscustomobject]@{ Rc = $p.ExitCode; ErrLen = $tErr.Result.Length; Lines = $lines; Joined = ($lines -join '|') }
    } finally {
        $p.Dispose()
    }
}

$script:OutList = New-Object System.Collections.Generic.List[string]
$script:AllOk = $true
function Add-Check([string]$Key, [bool]$Ok) {
    $word = 'false'
    if ($Ok) { $word = 'true' }
    $script:OutList.Add($Key + '=' + $word) | Out-Null
    if (-not $Ok) { $script:AllOk = $false }
}

$common = [System.Management.Automation.PSCmdlet]::CommonParameters + [System.Management.Automation.PSCmdlet]::OptionalCommonParameters
$cmd = Get-Command Out-Host

$rEnc = Invoke-ChildPs 'try { Out-Host -Encoding utf8 -InputObject ''X'' -ErrorAction Stop | Out-Null; Write-Output ''NO_ERR'' } catch { Write-Output (''CATCH='' + $_.FullyQualifiedErrorId.Split('','')[0] + ''|'' + $_.Exception.GetType().Name) }'
Add-Check 'encoding_param_also_named_not_found' ($rEnc.Rc -eq 0 -and $rEnc.ErrLen -eq 0 -and $rEnc.Lines.Count -eq 1 -and $rEnc.Joined -eq 'CATCH=NamedParameterNotFound|ParameterBindingException')

$rWh = Invoke-ChildPs 'try { Write-Host -PassThru -Object ''X'' -ErrorAction Stop | Out-Null; Write-Output ''NO_ERR'' } catch { Write-Output (''CATCH='' + $_.FullyQualifiedErrorId.Split('','')[0] + ''|'' + $_.Exception.GetType().Name) }'
$whMetaNo = -not (Get-Command Write-Host).Parameters.ContainsKey('PassThru')
Add-Check 'write_host_ps51_also_lacks_passthru' ($whMetaNo -and $rWh.Rc -eq 0 -and $rWh.ErrLen -eq 0 -and $rWh.Lines.Count -eq 1 -and $rWh.Joined -eq 'CATCH=NamedParameterNotFound|ParameterBindingException')

try {
    $osCmd = Get-Command Out-String
    $osOwn = @($osCmd.Parameters.Keys | Where-Object { $common -notcontains $_ } | Sort-Object)
    $rOs = Invoke-ChildPs '$s = $(''PIPE_TXT'') | Out-String; Write-Output (''OS_CAP_OK='' + ($s.Trim() -eq ''PIPE_TXT''))'
    $ok3 = (($osOwn -join ',') -eq 'InputObject,Stream,Width' -and $rOs.Rc -eq 0 -and $rOs.ErrLen -eq 0 -and $rOs.Lines.Count -eq 1 -and $rOs.Joined -eq 'OS_CAP_OK=True')
} catch { $ok3 = $false }
Add-Check 'out_string_metadata_and_capture' $ok3

$rAltA = Invoke-ChildPs '$items = @(''FIRST''; ''SECOND''); $items | Out-Host; $r = @($items | ForEach-Object { ''DOWN:'' + $_ }); Write-Output (''R_COUNT='' + $r.Count); Write-Output (''R_0='' + $r[0]); Write-Output (''R_1='' + $r[1])'
Add-Check 'alternative_a_var_first_reuse' ($rAltA.Rc -eq 0 -and $rAltA.ErrLen -eq 0 -and $rAltA.Lines.Count -eq 5 -and $rAltA.Joined -eq 'FIRST|SECOND|R_COUNT=2|R_0=DOWN:FIRST|R_1=DOWN:SECOND')

$rAltB = Invoke-ChildPs '$out = @(''FIRST''; ''SECOND'') | Tee-Object -Variable teeV | ForEach-Object { ''LEN:'' + $_.Length }; Write-Output (''OUT_0='' + $out[0]); Write-Output (''OUT_1='' + $out[1]); Write-Output (''OUT_CNT='' + @($out).Count); Write-Output (''TEEV_0='' + $teeV[0]); Write-Output (''TEEV_1='' + $teeV[1]); Write-Output (''TEEV_CNT='' + @($teeV).Count)'
Add-Check 'alternative_b_tee_variable_stream' ($rAltB.Rc -eq 0 -and $rAltB.ErrLen -eq 0 -and $rAltB.Lines.Count -eq 6 -and $rAltB.Joined -eq 'OUT_0=LEN:5|OUT_1=LEN:6|OUT_CNT=2|TEEV_0=FIRST|TEEV_1=SECOND|TEEV_CNT=2')

Add-Check 'altb_first_line_summary_not_host_echo' ($rAltB.Rc -eq 0 -and $rAltA.Rc -eq 0 -and $rAltB.Lines[0] -eq 'OUT_0=LEN:5' -and $rAltB.Lines -notcontains 'FIRST' -and $rAltB.Lines -notcontains 'SECOND' -and $rAltA.Lines[0] -eq 'FIRST' -and $rAltA.Lines[1] -eq 'SECOND')

try {
    $tc = Get-Command Tee-Object
    $town = @($tc.Parameters.Keys | Where-Object { $common -notcontains $_ } | Sort-Object)
    $tsets = @($tc.ParameterSets.Name | Sort-Object -Unique)
    $ok7 = (($town -join ',') -eq 'Append,FilePath,InputObject,LiteralPath,Variable' -and $tsets.Count -eq 3 -and ($tsets -join ',') -eq 'File,LiteralFile,Variable' -and -not $tc.Parameters.ContainsKey('PassThru'))
} catch { $ok7 = $false }
Add-Check 'tee_object_param_metadata_context' $ok7

$rFo = Invoke-ChildPs '$items = @(''FIRST''; ''SECOND'') | ForEach-Object { $_ | Out-Host; $_ }; $r = @($items | ForEach-Object { ''LEN:'' + $_.Length }); Write-Output (''FO_CNT='' + $r.Count); Write-Output (''FO_0='' + $r[0]); Write-Output (''FO_1='' + $r[1])'
Add-Check 'foreach_block_out_host_side_display' ($rFo.Rc -eq 0 -and $rFo.ErrLen -eq 0 -and $rFo.Lines.Count -eq 5 -and $rFo.Joined -eq 'FIRST|SECOND|FO_CNT=2|FO_0=LEN:5|FO_1=LEN:6')

$rPipeDI = Invoke-ChildPs '$cnt = 0; $r = ''DIRECT_IN'' | Out-Host; if ($null -ne $r) { $cnt = @($r).Count }; Write-Output (''PIPE_RCNT='' + $cnt)'
Add-Check 'pipe_input_vs_direct_input_equiv' ($rPipeDI.Rc -eq 0 -and $rPipeDI.ErrLen -eq 0 -and $rPipeDI.Lines.Count -eq 2 -and $rPipeDI.Joined -eq 'DIRECT_IN|PIPE_RCNT=0')

try {
    $paIn = $cmd.Parameters['InputObject'].Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] }
    $paPg = $cmd.Parameters['Paging'].Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] }
    $syn = [string](Get-Command Out-Host -Syntax)
    $ok10 = ($cmd.Parameters['Paging'].ParameterType.FullName -eq 'System.Management.Automation.SwitchParameter' -and -not [bool]$paPg.Mandatory -and -not [bool]$paIn.Mandatory -and -not [bool]$paIn.ValueFromPipelineByPropertyName -and $syn.Contains('[-Paging]') -and -not $syn.Contains('PassThru'))
} catch { $ok10 = $false }
Add-Check 'paging_switch_metadata_no_execution' $ok10

if ($script:OutList.Count -ne 10) { exit 1 }
foreach ($line in $script:OutList) { Write-Output $line }
if ($script:AllOk) { exit 0 } else { exit 1 }
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
encoding_param_also_named_not_found=true
write_host_ps51_also_lacks_passthru=true
out_string_metadata_and_capture=true
alternative_a_var_first_reuse=true
alternative_b_tee_variable_stream=true
altb_first_line_summary_not_host_echo=true
tee_object_param_metadata_context=true
foreach_block_out_host_side_display=true
pipe_input_vs_direct_input_equiv=true
paging_switch_metadata_no_execution=true
```

进阶前两行 `encoding_param_also_named_not_found=true` 与 `write_host_ps51_also_lacks_passthru=true` 把参数误区补充完整。第一行在子进程里尝试 Out-Host -Encoding utf8 -InputObject 'X'，结果与 -PassThru 完全一致：子进程退出码 0、stderr 长度 0、stdout 只有 1 行 CATCH=NamedParameterNotFound|ParameterBindingException。原因是 Out-Host 的目标是「当前宿主界面」，它把格式化文本交给宿主 API 去渲染，根本不经过文件编码器，所以没有 Encoding 参数；你在网上看到 -Encoding utf8 那是 Out-File 的参数，混用说明把「输出到宿主」和「写出到文件」两类 Out-* 命令的职责搞反了。第二行 `write_host_ps51_also_lacks_passthru=true` 澄清了一个非常容易记错的相邻事实：很多人反驳「Out-Host 没 PassThru」时会说「那用 Write-Host -PassThru 不就行了，Write-Host 有啊」——但 Write-Host -PassThru 是 PowerShell 7 才引入的功能！在本机 Windows PowerShell 5.1 上实测，(Get-Command Write-Host).Parameters.ContainsKey('PassThru') 同样是 False，子进程执行 Write-Host -PassThru -Object 'X' 同样捕获到精确一行 NamedParameterNotFound 配 ParameterBindingException。顺带提醒一个参数绑定器的细节：在 PS 5.1 上如果用 'X' | Write-Host -PassThru 管道形式去传那个不存在的参数，实测错误 ID 会变成 InputObjectNotBound 配 ParameterBindingException（未识别参数标记影响了位置绑定），而显式写 -Object 时稳定报 NamedParameterNotFound；所以跨脚本写断言优先用 ContainsKey 查元数据加显式参数写法，别拿管道歧义报错当唯一依据。第三行 `out_string_metadata_and_capture=true` 验证正面对照组 Out-String 的自有参数排序拼接精确为 InputObject,Stream,Width（支持普通流式模式与宽度设置），并在子进程里执行 $s = $('PIPE_TXT') | Out-String 后检查 $s.Trim() -eq 'PIPE_TXT'，捕获到唯一的 1 行 OS_CAP_OK=True，证明 Out-String 老老实实把格式化字符串作为管道对象交给了赋值变量 $s。

第 4、5、6 三行 `alternative_a_var_first_reuse=true`、`alternative_b_tee_variable_stream=true`、`altb_first_line_summary_not_host_echo=true` 是两种主流替代方案的正面对照。方案 A（`alternative_a_var_first_reuse=true`）子脚本先把 @('FIRST'; 'SECOND') 赋给变量 $items，执行 $items | Out-Host 后再用 @($items | ForEach-Object { 'DOWN:' + $_ }) 计算结果 $r，输出计数和两个下标元素。捕获子进程非空行恰好 5 行，按顺序拼接精确为 FIRST|SECOND|R_COUNT=2|R_0=DOWN:FIRST|R_1=DOWN:SECOND：前 2 行 FIRST、SECOND 是 Out-Host 往控制台打的展示行，后 3 行 R_COUNT=2、R_0=DOWN:FIRST、R_1=DOWN:SECOND 证明后续对 $items 的处理完整拿到了原始 2 项。原理是 PowerShell 管道枚举消费的是从变量取出的值或对象引用，不会把源变量里保存的数组清空——$items 自己原封不动还在那里。方案 B（`alternative_b_tee_variable_stream=true`）子脚本写 @('FIRST'; 'SECOND') | Tee-Object -Variable teeV | ForEach-Object { 'LEN:' + $_.Length }，接着打印下游 $out 的两个元素、总数和变量 $teeV 的两个元素、总数。捕获非空行恰好 6 行，精确拼接为 OUT_0=LEN:5|OUT_1=LEN:6|OUT_CNT=2|TEEV_0=FIRST|TEEV_1=SECOND|TEEV_CNT=2：下游 $out 收到了转换后的 LEN:5 与 LEN:6（说明原对象一路畅通穿过了 Tee-Object 进入 ForEach-Object），同时旁路变量 $teeV 里原样保存着未加工的 FIRST 与 SECOND 两个原始字符串。第 6 行 `altb_first_line_summary_not_host_echo=true` 专门对比两种方案最直观的外形差异：方案 B 的第 0 行（第一行）直接是汇总行 OUT_0=LEN:5，整个行列表里既不含裸字符串 FIRST 也不含裸字符串 SECOND（因为 Tee-Object -Variable 只抄送数据给变量并原样转发给下游，本身完全不向宿主屏幕写行）；而方案 A 的第 0 行和第 1 行恰好就是裸的 FIRST 与 SECOND（Out-Host 写屏留痕）。如果你的目标是「屏幕不刷原始行、只想后台留一份原对象副本同时流式往下处理」，方案 B 比方案 A 更贴合；如果你本来就想让用户在屏幕上看到原始项，方案 A 更直观且不需要引入额外 cmdlet 概念。

第 7 行 `tee_object_param_metadata_context=true` 给方案 B 补一个准确而克制的背景注脚。实测 Get-Command Tee-Object 剔除通用参数后的 5 个自有参数排序拼接精确为 Append,FilePath,InputObject,LiteralPath,Variable，参数集共 3 个，名称排序后为 File,LiteralFile,Variable——对应 -FilePath 写文件、-LiteralPath 字面路径写文件与 -Variable 写变量三种旁路目标，同时它也满足 -Append 追加。它的参数表里同样没有 PassThru（ContainsKey('PassThru') 为 False），因为 Tee-Object 天生就是「分流并原样下传」的旁路命令，不需要 PassThru 开关。顺带说明，本站已有专门讲 Tee-Object 的文章（ps-tee-object），本篇只把它作为替代 Out-Host -PassThru 的旁证工具使用，不展开它的文件写入参数细节。第 8 行 `foreach_block_out_host_side_display=true` 验证第三种兼具流式与屏幕展示能力的实用写法：把数组通过管道送进 ForEach-Object { $_ | Out-Host; $_ }，块内第一句把当前项旁路写给 Out-Host 显示，第二句裸写 $_ 把原对象显式发射到下游成功管道；外层把结果赋给 $items 后再算长度。实测子进程 5 行依次为 FIRST、SECOND、FO_CNT=2、FO_0=LEN:5、FO_1=LEN:6（整行序列 FIRST|SECOND|FO_CNT=2|FO_0=LEN:5|FO_1=LEN:6），前两项宿主展示照常出现在屏幕上，后三项证明外层收集到了完整的 2 项处理结果。这种写法相比方案 A 不需要事先把整条管道 @(...) 物化成大数组，适合数据边产生边显示的流式场景；每处理一项调用一次 Out-Host 写屏，项数极大时宿主渲染开销也要计入成本。

最后两行 `pipe_input_vs_direct_input_equiv=true` 与 `paging_switch_metadata_no_execution=true` 分别核对输入路径等价性与 Paging 安全边界。`pipe_input_vs_direct_input_equiv=true` 用 $cnt = 0 加 if ($null -ne $r) 计数的严格方式检查 $r = 'DIRECT_IN' | Out-Host（管道输入路径），子进程捕获到精确 2 行拼接为 DIRECT_IN|PIPE_RCNT=0：和 basic 里显式 -InputObject 'DIRECT_IN' 得到的 DIRECT_IN 屏幕行一致，同时赋值变量 $r 同样为 $null（计数 0）。结合 InputObject 的 ValueFromPipeline=True 元数据，可以确认无论对象是从管道传进来还是显式传给 -InputObject 参数，Out-Host 的消费终点行为完全等价。`paging_switch_metadata_no_execution=true` 全程只用只读元数据做检查、绝不调用 -Paging：脚本确认 Paging 参数类型全名为 System.Management.Automation.SwitchParameter，Paging 与 InputObject 的 ParameterAttribute.Mandatory 都为 False（都不是必填参数），InputObject 的 ValueFromPipelineByPropertyName 为 False（只支持按值从管道绑定，不按属性名绑定），并且 Get-Command Out-Host -Syntax 返回的语法字符串里包含 [-Paging] 标记且不包含 PassThru 字样。再次强调为什么对 -Paging 只做元数据断言：分页开关的本职是模拟 more 查看长列表，每到一页末尾打印分页提示并等待操作员按键；在 CI 构建、计划任务或重定向 stdin 的子进程里执行，轻则把分页提示字符混进结构化输出，重则永久阻塞挂起任务直到超时被杀。因此所有测试脚本都必须守住「-Paging 只验类型不运行」的底线。

## 注意事项与适用边界

- 本机 PS 5.1 实测 Out-Host 与 Write-Host 都没有 -PassThru 参数；Write-Host -PassThru 属于 PowerShell 7 写法，照搬进 5.1 会在参数绑定阶段直接报错。
- 自动化脚本与测试代码中绝不在父进程顶层直接执行未捕获的 Out-Host 调试对象：它会绕过管道直写宿主控制台并混入进程 stdout，破坏 10 行断言格式或下游 JSON 解析。
- 不同宿主（powershell.exe 控制台、VS Code 集成终端、ISE 或自定义 .NET 宿主）对直写渲染的实现存在差异；跨宿主稳定成立的本质是「不向下游发对象」，显示顺序结论以目标宿主实测为准。
- 绝不在 CI、计划任务、非交互子进程里运行 Out-Host -Paging（只可读元数据验证类型）：分页提示会等待人工按键，导致任务长时间挂起直到超时，或把分页提示字符混进输出。

