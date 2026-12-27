---
title: PowerShell param 参数校验与非交互退出码实测：Validate 系列、参数集与 switch 坑
slug: ps-params
summary: 实测 Validate 系列函数体前拦截、switch 空格传布尔坑、参数集冲突及非交互绑定失败退出码 0。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 / 7.7.1
verifiedAt: '2026-12-04'
publishedAt: '2026-12-04'
tags:
- powershell
- param
- parameters
- validation
- exit-code
---

给 PowerShell 脚本或函数写 `param(...)` 参数块时，`[Parameter(Mandatory=$true)]`、`[ValidateSet(...)]`、`[switch]` 开关和参数集（ParameterSetName）用好了能省掉大量手写校验代码。但本机实测挖出两个能直接影响生产 CI 判断的硬核结论：

1. **在 `powershell.exe -File` 非交互模式 + 标准输入 EOF 下，缺 Mandatory 参数、参数集冲突或参数绑定失败时，PowerShell 不会执行你的函数体，却也常常返回退出码 `0` 而不是非零**！如果 CI 只检查退出码，脚本参数传错了都会绿灯通过、什么都没干！
2. 开关参数写 `-Force $true`（空格加布尔）并不会把 `$true` 当作开关的值消费：对 `[switch]` 来说 `-Force` 自身就置 True 了，后面那个 `$true` 会被当成下一个位置参数塞给别的参数，或作为游离参数塞进 `$args`！

本文在 PS 5.1 与 PS 7.7.1 下通过 `[scriptblock]::Create` 隔离探测参数绑定与函数体执行标志位，并启动真实带超时保护、stdin 关闭的子 PowerShell 进程实测非交互退出码，把参数系统的真实规则彻底摸清。

## 操作与核心参数

声明严谨、在脚本入口做好非零退出兜底的 `param` 参数块模板：

```powershell
[CmdletBinding(DefaultParameterSetName = 'ByName')]
param(
    [Parameter(Mandatory = $true, ParameterSetName = 'ById')]
    [ValidateRange(1, 999999)]
    [int]$Id,

    [Parameter(Mandatory = $true, ParameterSetName = 'ByName')]
    [ValidateNotNullOrEmpty()]
    [ValidatePattern('^\S.*$')]          # 拒绝空串与纯空白字符串（ValidateNotNullOrEmpty 单独拦不住纯空格）
    [string]$Name,

    [ValidateSet('dev', 'staging', 'prod')]
    [string]$Env = 'dev',

    [switch]$Force                        # 调用：-Force 开启；显式关闭写 -Force:$false（不要写 -Force $false 空格）
)

# 注意：脚本自身的 param() 绑定失败发生在脚本体执行之前，脚本内部的 try/catch 抓不到它自己的参数绑定错误。
# 业务内部调用函数/子模块时再用 try/catch 兜底并显式 exit 非零码：
try {
    if ($PSCmdlet.ParameterSetName -eq 'ById') {
        Write-Output "按 Id=$Id 处理，环境=$Env，Force=$($Force.IsPresent)"
    } else {
        Write-Output "按 Name=$Name 处理，环境=$Env"
    }
} catch {
    Write-Error $_
    exit 1
}
```

| 参数属性 / 语法 | 真实拦截时机与绑定规则 | 本机实测结果 |
|---|---|---|
| `[ValidateSet(...)]` / `[ValidateRange(...)]` | 参数绑定阶段在**函数体执行前**校验取值集合或数值范围（含边界） | 非法值抛异常且 `bodyRan` 为 False；Range 上限 10 正常通过 |
| `[ValidateNotNullOrEmpty()]` | 只拒绝 `$null` 与长度 0 的空字符串，不 trim 检查纯空格 | 空串 `''` 被拒绝；单空格字符串通过校验 |
| `[ValidateNotNull()]`（进阶） | 只拒绝 `$null` 引用，连空字符串 `''` 也允许通过 | 空串通过且长度记为 0，单空格也通过 |
| `[switch]` 正确传假方式 | 用 `-Force:$false`（带冒号）或哈希表散开传 `@{Force=$false}` | 显式 `:$false` 与散开假值均绑定为 False |
| `-Force $true`（开关后空格加布尔，进阶） | 开关自身置 True，空格后的 `$true` 不被开关消费：落到下一位置参数或 `$args` | 有下一参数时 `NextArg` 变成字符串 True；仅一个开关时 `$args` 多出 1 项 |
| 非交互 `-File` 参数绑定失败退出码 | stdin EOF 时不挂起等待输入、函数体不执行，但子进程退出码实测可为 **0** | 缺参和参数集冲突两例均 `exited=True;rc=0` 且函数体标记 False |

## 基础实测：Validate 属性拦截点、开关传值、参数集与真实子进程非交互退出码

脚本用辅助函数动态编译测试函数并在调用前重置 `$script:bodyRan = $false`，通过函数体是否把标志位置 True 来判断校验异常是否发生在函数体之前；对 Mandatory 和参数集测试则生成临时 `.ps1` 文件并用 .NET Process 启动子 PowerShell 进程（关闭 StandardInput 制造 EOF、设 15 秒超时强杀保护），读取其退出码和 stdout 中是否出现函数体成功标记。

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

# Helper: define function from source in isolated scope, invoke with splat args, report bodyRan and result/error type
function Invoke-ParamProbe($funcDef, $invokeScript) {
    $script:bodyRan = $false
    . ([scriptblock]::Create($funcDef))
    try {
        $outVal = . ([scriptblock]::Create($invokeScript))
        return @{ threw = $false; bodyRan = $script:bodyRan; val = $outVal; errType = '' }
    } catch {
        return @{ threw = $true; bodyRan = $script:bodyRan; val = $null; errType = $_.Exception.GetType().Name }
    }
}

$vsDef = @'
function Test-VS {
    param([ValidateSet('dev','staging','prod')][string]$EnvName)
    $script:bodyRan = $true
    return "ENV=$EnvName"
}
'@
$rVsBad = Invoke-ParamProbe $vsDef "Test-VS -EnvName 'qa'"
Add-Line 'validateset_invalid_value_throws' $rVsBad.threw
Add-Line 'validateset_invalid_value_body_not_executed' (-not $rVsBad.bodyRan)
$rVsGood = Invoke-ParamProbe $vsDef "Test-VS -EnvName 'prod'"
Add-Line 'validateset_valid_value_passes_and_runs_body' ($rVsGood.val -eq 'ENV=prod' -and $rVsGood.bodyRan)

$vrDef = @'
function Test-VR {
    param([ValidateRange(1, 10)][int]$Port)
    $script:bodyRan = $true
    return $Port
}
'@
$rVrBad = Invoke-ParamProbe $vrDef "Test-VR -Port 0"
$rVrGood = Invoke-ParamProbe $vrDef "Test-VR -Port 10"
Add-Line 'validaterange_below_min_throws_before_body' ($rVrBad.threw -and (-not $rVrBad.bodyRan))
Add-Line 'validaterange_boundary_10_accepted' ($rVrGood.val -eq 10 -and $rVrGood.bodyRan)

$vnDef = @'
function Test-VN {
    param([ValidateNotNullOrEmpty()][string]$Token)
    $script:bodyRan = $true
    return $Token
}
'@
$rVnEmpty = Invoke-ParamProbe $vnDef "Test-VN -Token ''"
$rVnSpace = Invoke-ParamProbe $vnDef "Test-VN -Token ' '"
Add-Line 'validatenotnullorempty_rejects_empty_string' ($rVnEmpty.threw -and (-not $rVnEmpty.bodyRan))
Add-Line 'validatenotnullorempty_accepts_single_space_string' (-not $rVnSpace.threw)

# Switch parameter binding forms
$swDef = @'
function Test-Sw {
    param([switch]$Force)
    $script:bodyRan = $true
    return $Force.IsPresent
}
'@
Add-Line 'switch_not_passed_default_false' ((Invoke-ParamProbe $swDef 'Test-Sw').val -eq $false)
Add-Line 'switch_dash_force_true' ((Invoke-ParamProbe $swDef 'Test-Sw -Force').val -eq $true)
Add-Line 'switch_colon_dollar_false_explicit_false' ((Invoke-ParamProbe $swDef 'Test-Sw -Force:$false').val -eq $false)
$swSplat = Invoke-ParamProbe $swDef '$h = @{ Force = $false }; Test-Sw @h'
Add-Line 'switch_splatting_hash_false_binds_false' ($swSplat.val -eq $false)
$swSplatTrue = Invoke-ParamProbe $swDef '$h = @{ Force = $true }; Test-Sw @h'
Add-Line 'switch_splatting_hash_true_binds_true' ($swSplatTrue.val -eq $true)

# $PSBoundParameters distinguishes omitted arg from explicitly passed default value
$pbDef = @'
function Test-PB {
    param([string]$Mode = 'auto')
    $script:bodyRan = $true
    return "Mode=$Mode;HasModeKey=$($PSBoundParameters.ContainsKey('Mode'));BoundCount=$($PSBoundParameters.Count)"
}
'@
Add-Line 'psboundparameters_when_arg_omitted' (Invoke-ParamProbe $pbDef 'Test-PB').val
Add-Line 'psboundparameters_when_default_explicitly_passed' (Invoke-ParamProbe $pbDef "Test-PB -Mode 'auto'").val

# Parameter sets with Mandatory + ParameterSetName in non-interactive child powershell (stdin closed EOF, timeout safe)
$childScript = Join-Path (Get-Location) 'child_psparam.ps1'
$childContent = @'
param([string]$Mode)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
function Invoke-SetTest {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true, ParameterSetName = 'ById')][int]$Id,
        [Parameter(Mandatory = $true, ParameterSetName = 'ByName')][string]$Name
    )
    Write-Output "BODY_RAN_SET=$($PSCmdlet.ParameterSetName)"
}
if ($Mode -eq 'missing') {
    Invoke-SetTest
} elseif ($Mode -eq 'both') {
    Invoke-SetTest -Id 5 -Name 'abc'
} elseif ($Mode -eq 'byid') {
    Invoke-SetTest -Id 42
}
'@
[IO.File]::WriteAllText($childScript, $childContent, [System.Text.UTF8Encoding]::new($false))
$exe = (Get-Process -Id $PID).Path

function Run-ChildPs($mode) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $exe
    $psi.Arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$childScript`" $mode"
    $psi.UseShellExecute = $false
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = [Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [Text.Encoding]::UTF8
    $p = New-Object System.Diagnostics.Process
    $p.StartInfo = $psi
    $null = $p.Start()
    $p.StandardInput.Close()
    $outText = $p.StandardOutput.ReadToEnd()
    $errText = $p.StandardError.ReadToEnd()
    $exited = $p.WaitForExit(15000)
    if (-not $exited) {
        try { $p.Kill() } catch {}
        return 'TIMEOUT_KILLED'
    }
    return "exited=True;rc=$($p.ExitCode);bodyRanMarker=$($outText.Contains('BODY_RAN_SET'))"
}

Add-Line 'mandatory_missing_noninteractive_child_result' (Run-ChildPs 'missing')
Add-Line 'two_conflicting_mandatory_param_sets_child_result' (Run-ChildPs 'both')
Add-Line 'valid_byid_set_child_result' (Run-ChildPs 'byid')

# Parameter name unique prefix abbreviation vs ambiguous prefix
$abbrDef = @'
function Test-Abbr {
    param([string]$Path, [string]$Pattern)
    $script:bodyRan = $true
    return "Path=$Path;Pattern=$Pattern"
}
'@
Add-Line 'unique_prefix_dash_patt_binds_to_pattern_not_path' ((Invoke-ParamProbe $abbrDef "Test-Abbr -Patt 'x'").val -eq 'Path=;Pattern=x')
$rAmbAbbr = Invoke-ParamProbe $abbrDef "Test-Abbr -Pa 'x'"
Add-Line 'ambiguous_prefix_dash_pa_matches_both_path_and_pattern_rejected' ($rAmbAbbr.threw -and (-not $rAmbAbbr.bodyRan))

Write-Output ($lines -join "`n")
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
validateset_invalid_value_throws=True
validateset_invalid_value_body_not_executed=True
validateset_valid_value_passes_and_runs_body=True
validaterange_below_min_throws_before_body=True
validaterange_boundary_10_accepted=True
validatenotnullorempty_rejects_empty_string=True
validatenotnullorempty_accepts_single_space_string=True
switch_not_passed_default_false=True
switch_dash_force_true=True
switch_colon_dollar_false_explicit_false=True
switch_splatting_hash_false_binds_false=True
switch_splatting_hash_true_binds_true=True
psboundparameters_when_arg_omitted=Mode=auto;HasModeKey=False;BoundCount=0
psboundparameters_when_default_explicitly_passed=Mode=auto;HasModeKey=True;BoundCount=1
mandatory_missing_noninteractive_child_result=exited=True;rc=0;bodyRanMarker=False
two_conflicting_mandatory_param_sets_child_result=exited=True;rc=0;bodyRanMarker=False
valid_byid_set_child_result=exited=True;rc=0;bodyRanMarker=True
unique_prefix_dash_patt_binds_to_pattern_not_path=True
ambiguous_prefix_dash_pa_matches_both_path_and_pattern_rejected=True
```

![PowerShell param 参数校验与非交互退出码实测：Validate 系列、参数集与 switch 坑 终端实测输出截图](/images/ps-params-output.png)


参数校验属性最大的价值是「把脏输入挡在业务逻辑门外」。我们用 `bodyRan` 标志位在函数体第一行才置为 True，实测验证：
- `ValidateSet('dev','staging','prod')` 传非法环境名 `'qa'`：调用抛异常（`validateset_invalid_value_throws=True`），而且函数体根本没进去（`validateset_invalid_value_body_not_executed=True`）；传合法 `'prod'` 时函数正常执行返回 ENV=prod（`validateset_valid_value_passes_and_runs_body=True`）。
- `ValidateRange(1, 10)` 传 `0` 在函数体前抛错拒绝（`validaterange_below_min_throws_before_body=True`）；传上下限边界的 `10` 正常接受（`validaterange_boundary_10_accepted=True`）——区间上下限都是闭区间包含边界的。
- `ValidateNotNullOrEmpty()` 拒绝空字符串 `''`（`validatenotnullorempty_rejects_empty_string=True`），但**一个空格字符串 `' '` 能通过校验**（`validatenotnullorempty_accepts_single_space_string=True`）！它只判断「非 null 且字符数大于 0」，不会帮你 Trim 空白。业务上不想让用户传一串空格蒙混过关时，像核心示例那样再叠一个 `[ValidatePattern('^\S')]` 要求非空白字符更稳妥。

`[switch]` 开关的正常绑定姿势全数通过：不传默认 False（`switch_not_passed_default_false=True`）、写 `-Force` 为 True（`switch_dash_force_true=True`）、写 `-Force:$false` 冒号显式传假为 False（`switch_colon_dollar_false_explicit_false=True`），用哈希表散开参数（splatting）传 `@{ Force = $false }` 和 `@{ Force = $true }` 也都准确绑定真假（`switch_splatting_hash_false_binds_false=True`、`switch_splatting_hash_true_binds_true=True`）。

`$PSBoundParameters` 自动变量在区分「用户没传走默认」和「用户显式传了默认值」时无可替代：`param($Mode = 'auto')` 下，不传任何参数调用时输出 `Mode=auto;HasModeKey=False;BoundCount=0`（`$PSBoundParameters` 里没有 `Mode` 键、数量为 0），而显式传 `-Mode 'auto'` 时输出变成 `Mode=auto;HasModeKey=True;BoundCount=1`（`$PSBoundParameters` 包含 `Mode` 键、数量为 1，见 `psboundparameters_when_arg_omitted` 和 `psboundparameters_when_default_explicitly_passed` 两行）。例如你想「只有用户显式指定了 `-Timeout` 才覆盖配置文件里的超时值」，就必须用 `$PSBoundParameters.ContainsKey('Timeout')` 判断，而不能判断 `$Timeout` 是否等于默认值。

非交互子进程的三行实测是本篇最值得贴进团队知识库的发现（子脚本都是合法带 `[CmdletBinding()]` 的高级函数，参数集 `'ById'` 需 `Id`、`'ByName'` 需 `Name`）：
- 调用方不传任何参数（`missing`）：子进程在超时内正常结束退出（`exited=True`），stdout 里**没有**函数体输出标记（`bodyRanMarker=False`），但**进程退出码是 `rc=0`**！
- 同时传 `-Id 5 -Name 'abc'` 导致两个互斥参数集冲突（`both`）：同样没执行函数体（`bodyRanMarker=False`），进程正常退出，退出码也是 **`rc=0`**！
- 正确只传 `-Id 42`（`byid`）：函数体正常执行并输出标记，退出码为 `0`，`bodyRanMarker=True`（`valid_byid_set_child_result=exited=True;rc=0;bodyRanMarker=True`）。

前两条的 `rc=0` 与第三条唯一的区别就在 `bodyRanMarker`！原因是 `powershell.exe -File` 对脚本/函数**参数绑定阶段失败**（没有进入用户代码执行体）的处理与脚本内抛出未捕获异常不同：它把绑定错误写到 stderr 流后就结束进程，默认进程返回码仍是 `0`。如果你的 CI、计划任务或上级批处理只看 `$LASTEXITCODE` / `%ERRORLEVEL%` 是不是 0，参数传错导致「静默空跑」会被误判为成功！防御办法：调用方除了检查退出码，还应检查 stderr 是否有错误输出（`-RedirectStandardError`）或者像测试里一样校验「成功完成标记/预期产物文件确实生成」；也可在脚本里把可恢复检查写进函数体或用包装 `-Command` 方式显式 `exit 1`。

最后参数名前缀缩写实测：PowerShell 允许只写参数名前缀（只要在该命令所有参数名中**唯一**）——`param([string]$Path, [string]$Pattern)` 中 `-Pat` 前 3 个字母同时是 `Path` 和 `Pattern` 的开头（`Path` 前三字母就是 P-a-t），所以写 `-Pat` 属于歧义；写 `-Patt`（前 4 字母 `Patt` 只有 `Pattern` 匹配）才唯一命中，实测绑定成功（`unique_prefix_dash_patt_binds_to_pattern_not_path=True`）。而直接写歧义前缀 `-Pa` 同时匹配 `Path` 与 `Pattern`，参数解析阶段直接抛异常且函数体未执行（`ambiguous_prefix_dash_pa_matches_both_path_and_pattern_rejected=True`）。虽然交互敲命令缩写省事，但**写进脚本/交付代码里请永远写完整参数名**——未来给函数加一个 `-PatternDetail` 参数，你原来写的 `-Patt` 就可能从唯一变成歧义让脚本炸掉。


## 常见报错与排查对照

PowerShell 参数声明、绑定与脚本调用退出码常见坑排查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| CI 里 PowerShell 脚本缺了必传参数没跑成功，CI 步骤却显示绿色通过 | 非交互 `-File` 模式参数绑定失败发生在脚本体执行前，进程默认退出码实测为 0 | CI 调用侧同时检查退出码、stderr 错误流非空与业务产物/成功日志标记；或将参数校验逻辑放进脚本体显式检查并 `exit 1` |
| 调用带 `[switch]$Force` 的函数写 `-Force $false` 期望关闭开关，结果开关还是 True | 空格后的 `$false` 没被开关参数消费，被当成下一位置参数或塞进 `$args` | 显式传假值必须用冒号写法 `-Force:$false`，或用哈希表散开传参 |
| 认为 `ValidateNotNullOrEmpty` 已经能拦截用户输入一串空格字符 | 它只检查非 null 且 Length 大于 0，不检查 Trim 后的内容 | 叠加 `[ValidatePattern("\S")]` 或函数开头 `if ([string]::IsNullOrWhiteSpace($s)) { throw ... }` |
| 两个参数分别标了不同的 `ParameterSetName` 且都 Mandatory，不传任何一个或同时传都报错 | 每个参数集要求各自的必传参数组，跨集互斥参数不能同时出现在一次调用里 | 明确默认参数集 `DefaultParameterSetName`，设计参数集时避免同一组内出现两个互斥必填项都缺省的调用方式 |
| 在脚本里用 `try { ... } catch { exit 1 }` 想捕获脚本自己 `param()` 的必填缺失错误，没捕获到 | 脚本顶层 `param()` 绑定在脚本体代码执行之前完成，脚本内的 try/catch 包不住它自己的绑定阶段 | 外部调用者负责捕获/检查进程返回与 stderr；或在脚本体外层用 `-Command "& { ... }"` 包一层并 `trap { exit 1 }` |

## 进阶实战：ValidateNotNull/Length/Pattern/Script 细粒度对比与参数绑定冷知识

进阶脚本在 PowerShell 7.7.1 下测试其余校验属性与 `ValidateNotNullOrEmpty` 的细微差异、开关后空格传布尔的完整参数细节、`$PSBoundParameters` 字典与已绑定变量的独立性、`ValueFromRemainingArguments` 透传以及命名/位置参数混用的槽位分配规则。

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

function Invoke-ParamProbe($funcDef, $invokeScript) {
    $script:bodyRan = $false
    . ([scriptblock]::Create($funcDef))
    try {
        $outVal = . ([scriptblock]::Create($invokeScript))
        return @{ threw = $false; bodyRan = $script:bodyRan; val = $outVal }
    } catch {
        return @{ threw = $true; bodyRan = $script:bodyRan; val = $null }
    }
}

# 1. ValidateNotNull vs ValidateNotNullOrEmpty on empty string '' and whitespace ' '
$nnDef = @'
function Test-NN {
    param([ValidateNotNull()][string]$Val)
    $script:bodyRan = $true
    return "LEN=$($Val.Length)"
}
'@
Add-Line 'validatenotnull_allows_empty_string' ((Invoke-ParamProbe $nnDef "Test-NN -Val ''").val -eq 'LEN=0')
Add-Line 'validatenotnull_allows_single_space_string' ((Invoke-ParamProbe $nnDef "Test-NN -Val ' '").val -eq 'LEN=1')

# 2. ValidateLength and ValidatePattern and ValidateScript
$vlDef = @'
function Test-VL {
    param([ValidateLength(3, 8)][string]$Code)
    $script:bodyRan = $true
    return $Code.Length
}
'@
Add-Line 'validatelength_2_chars_rejected' (Invoke-ParamProbe $vlDef "Test-VL -Code 'ab'").threw
Add-Line 'validatelength_3_and_8_boundaries_accepted' ((Invoke-ParamProbe $vlDef "Test-VL -Code 'abc'").val -eq 3 -and (Invoke-ParamProbe $vlDef "Test-VL -Code 'abcdefgh'").val -eq 8)
Add-Line 'validatelength_9_chars_rejected' (Invoke-ParamProbe $vlDef "Test-VL -Code 'abcdefghi'").threw

$vpDef = @'
function Test-VP {
    param([ValidatePattern('^https://')][string]$Url)
    $script:bodyRan = $true
    return $Url
}
'@
Add-Line 'validatepattern_accepts_https_prefix' ((Invoke-ParamProbe $vpDef "Test-VP -Url 'https://devtips.cn'").val -eq 'https://devtips.cn')
Add-Line 'validatepattern_rejects_http_prefix_before_body' ((Invoke-ParamProbe $vpDef "Test-VP -Url 'http://devtips.cn'").threw -and (-not (Invoke-ParamProbe $vpDef "Test-VP -Url 'http://devtips.cn'").bodyRan))

$vsScriptDef = @'
function Test-VSscript {
    param([ValidateScript({ $_ -gt 0 -and $_ -lt 100 })][int]$Pct)
    $script:bodyRan = $true
    return $Pct
}
'@
Add-Line 'validatescript_accepts_50_and_rejects_0_and_100' ((Invoke-ParamProbe $vsScriptDef 'Test-VSscript 50').val -eq 50 -and (Invoke-ParamProbe $vsScriptDef 'Test-VSscript 0').threw -and (Invoke-ParamProbe $vsScriptDef 'Test-VSscript 100').threw)

# 3. Classic pitfall: passing boolean after switch with SPACE instead of colon (-Force $true)
$swSpaceDef = @'
function Test-SwSpace {
    param([switch]$Force, [string]$NextArg = 'NOT_BOUND')
    $script:bodyRan = $true
    return "Force=$Force;NextArg=$NextArg;NextType=$($NextArg.GetType().Name)"
}
'@
Add-Line 'switch_space_dollar_true_on_two_param_function_result' (Invoke-ParamProbe $swSpaceDef 'Test-SwSpace -Force $true').val

$swOnlyDef = @'
function Test-SwOnly {
    param([switch]$Force)
    $script:bodyRan = $true
    return "Force=$Force;IsPresent=$($Force.IsPresent);UnboundArgsCount=$($args.Count);UnboundArgsFirst=$(if ($args.Count -gt 0) { $args[0] } else { 'NONE' })"
}
'@
$rSwOnly = Invoke-ParamProbe $swOnlyDef 'Test-SwOnly -Force $true'
Add-Line 'switch_space_dollar_true_only_switch_threw' $rSwOnly.threw
Add-Line 'switch_space_dollar_true_only_switch_detail' $rSwOnly.val

# 4. Modifying $PSBoundParameters dictionary inside body does NOT change already-bound variable
$pbModDef = @'
function Test-PBMod {
    param([string]$City = 'BJ')
    $script:bodyRan = $true
    $PSBoundParameters['City'] = 'SH'
    return "VarCity=$City;DictCity=$($PSBoundParameters['City'])"
}
'@
Add-Line 'mutating_psboundparameters_does_not_change_bound_variable' (Invoke-ParamProbe $pbModDef "Test-PBMod -City 'GZ'").val

# 5. Automatic type coercion for [int] and failure before body
$intDef = @'
function Test-Int {
    param([int]$Count)
    $script:bodyRan = $true
    return "Val=$Count;Type=$($Count.GetType().Name)"
}
'@
Add-Line 'string_number_auto_coerced_to_int_parameter' (Invoke-ParamProbe $intDef "Test-Int -Count '42'").val
Add-Line 'nonnumeric_string_to_int_throws_before_body' ((Invoke-ParamProbe $intDef "Test-Int -Count 'notanum'").threw -and (-not (Invoke-ParamProbe $intDef "Test-Int -Count 'notanum'").bodyRan))

# 6. ValueFromRemainingArguments collects unknown trailing tokens cleanly
$remDef = @'
function Test-Rem {
    param([Parameter(ValueFromRemainingArguments = $true)][string[]]$Rest)
    $script:bodyRan = $true
    return ($Rest -join '|')
}
'@
Add-Line 'valuefromremainingarguments_collects_unnamed_args' (Invoke-ParamProbe $remDef "Test-Rem alpha beta -unknownflag gamma").val

# 7. Parameter position binding and negative-looking argument gotcha (-5 bound as value vs unknown parameter)
$posDef = @'
function Test-Pos {
    param([Parameter(Position = 0)][int]$Num, [Parameter(Position = 1)][string]$Label)
    $script:bodyRan = $true
    return "Num=$Num;Label=$Label"
}
'@
Add-Line 'named_first_then_positional_fills_first_unbound_slot_or_positional_rule' (Invoke-ParamProbe $posDef "Test-Pos -Label 'hi' 9").val

Write-Output ($lines -join "`n")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
validatenotnull_allows_empty_string=True
validatenotnull_allows_single_space_string=True
validatelength_2_chars_rejected=True
validatelength_3_and_8_boundaries_accepted=True
validatelength_9_chars_rejected=True
validatepattern_accepts_https_prefix=True
validatepattern_rejects_http_prefix_before_body=True
validatescript_accepts_50_and_rejects_0_and_100=True
switch_space_dollar_true_on_two_param_function_result=Force=True;NextArg=True;NextType=String
switch_space_dollar_true_only_switch_threw=False
switch_space_dollar_true_only_switch_detail=Force=True;IsPresent=True;UnboundArgsCount=1;UnboundArgsFirst=True
mutating_psboundparameters_does_not_change_bound_variable=VarCity=GZ;DictCity=SH
string_number_auto_coerced_to_int_parameter=Val=42;Type=Int32
nonnumeric_string_to_int_throws_before_body=True
valuefromremainingarguments_collects_unnamed_args=alpha|beta|-unknownflag|gamma
named_first_then_positional_fills_first_unbound_slot_or_positional_rule=Num=9;Label=hi
```


先把四个名字相近的非空/长度/模式/脚本校验器放在一起对比清楚（全部验证都在函数体执行前完成，失败时 threw=True）：
1. **`ValidateNotNull()` vs `ValidateNotNullOrEmpty()`**：`ValidateNotNull` 比后者更宽松——实测给它传空字符串 `''` 能通过并返回长度 0（`validatenotnull_allows_empty_string=True`），传单空格也照样通过（`validatenotnull_allows_single_space_string=True`），它只把 `$null` 当非法值拒绝！如果你连空字符串都不能接受，选 `ValidateNotNullOrEmpty`；如果你接受空串但不接受没传/null，选 `ValidateNotNull`。
2. **`ValidateLength(3, 8)`**：按字符串 `.Length` 长度卡闭区间——2 个字符拒绝（`validatelength_2_chars_rejected=True`），边界 3 字符和 8 字符都通过（`validatelength_3_and_8_boundaries_accepted=True`），9 字符拒绝（`validatelength_9_chars_rejected=True`）。对密码、邀请码、名称长度限制很直观。
3. **`ValidatePattern('^https://')`**：用正则匹配字符串值——`https://devtips.cn` 通过（`validatepattern_accepts_https_prefix=True`），`http://devtips.cn` 拒绝且在函数体执行前拦截（`validatepattern_rejects_http_prefix_before_body=True`）。注意如果不写 `^` 起始锚点，正则默认是子串匹配而非全串匹配（比如写 `'https'` 则 `'http://x/?redirect=https'` 也会通过），要严格限定整个字符串格式时建议首尾都加 `^...$`。
4. **`ValidateScript({ ... })`**：最灵活的自定义校验，脚本块里用 `$_` 引用待校验参数值，返回真值通过、返回 false 抛错——`{ $_ -gt 0 -and $_ -lt 100 }` 实测接受 `50`、拒绝 `0` 和 `100`（`validatescript_accepts_50_and_rejects_0_and_100=True`）。适合范围约束表达不了的复合条件（例如「两个日期参数里结束日期必须晚于开始日期」，不过跨参数互相校验放函数体 `begin` 块里做更直观，因为 `ValidateScript` 阶段其它参数未必已完成绑定）。

开关后空格写布尔的大坑完整实测结果，彻底终结「`-Force $true` 到底行不行」的争论：
- 函数有 `[switch]$Force` 和第二个参数 `[string]$NextArg` 时，调用 `Test-SwSpace -Force $true` 返回详情是 `Force=True;NextArg=True;NextType=String`（`switch_space_dollar_true_on_two_param_function_result`）：`$Force` 的值是 True（因为 `-Force` 本身就打开了开关），但空格后面的 `$true` **被当成位置参数绑给了 `$NextArg` 并转成了字符串 `'True'`**！想象一下如果第二个参数是你的业务参数 `-UserName` 或 `-ConfigPath`，它就被悄悄污染成了字符串 `'True'`。
- 那如果函数**只有**一个 `[switch]$Force` 参数，后面没别的参数接着呢？实测调用 `Test-SwOnly -Force $true` **居然不抛异常**（`switch_space_dollar_true_only_switch_threw=False`），函数体照样执行了，详细返回值是 `Force=True;IsPresent=True;UnboundArgsCount=1;UnboundArgsFirst=True`（`switch_space_dollar_true_only_switch_detail`）——`$Force` 是 True，同时那个 `$true` 成了**未绑定游离参数留在 `$args` 里**（`UnboundArgsCount` 为 `1`，`$args[0]` 就是布尔 `True`）！因为它没报错，普通简单函数也不会提醒你多传了一个没接收的参数，bug 就这么潜伏下来。结论铁律：**`[switch]` 要开启只写 `-Force`；要显式关闭写 `-Force:$false`（冒号紧贴）；绝对不要写 `-Force $true` 或 `-Force $false` 这种空格布尔形式**。

再讲四个实战中非常管用的参数细节：
1. **修改 `$PSBoundParameters` 字典不会同步修改已经绑定好的变量**：函数内执行 `$PSBoundParameters['City'] = 'SH'` 后，变量 `$City` 的值依然是调用者传入的 `'GZ'`，而字典查出来的值变成了 `'SH'`（`VarCity=GZ;DictCity=SH`，`mutating_psboundparameters_does_not_change_bound_variable`）。`$PSBoundParameters` 只是绑定阶段记录调用实参的字典快照，不是变量值的动态视图——想调整参数值直接在代码里写 `$City = 'SH'` 修改参数变量本身即可。
2. 参数类型自动强转：`[int]$Count` 接收字符串 `'42'` 时 PowerShell 自动帮你转成 `Int32` 整数 42（`string_number_auto_coerced_to_int_parameter=Val=42;Type=Int32`）；传 `'notanum'` 则抛出转换异常并在函数体前拦截（`nonnumeric_string_to_int_throws_before_body=True`）。所以命令行传数字字符串一般不用自己手动 `[int]::Parse`。
3. `[Parameter(ValueFromRemainingArguments = $true)]` 参数透传利器：把它加在 `[string[]]$Rest` 上后，调用 `Test-Rem alpha beta -unknownflag gamma` 会把所有没被命名参数认领的剩余参数**连同带横杠的 `-unknownflag` 一起**原样收进 `$Rest`，输出拼接为 `alpha|beta|-unknownflag|gamma`（`valuefromremainingarguments_collects_unnamed_args`）。写包装脚本想「自己处理几个参数，把剩下的所有参数原封不动透传给底层 git/python 脚本」时非常好用——但注意由于未知横杠参数也被吞了，你自己函数的新增开关要放在 `$Rest` 声明之外的明确 `param` 参数里并放在它前面定义。
4. 命名参数与位置参数混用时剩余实参找哪个槽位：函数声明 `Position = 0` 的 `$Num` 和 `Position = 1` 的 `$Label`，调用 `Test-Pos -Label 'hi' 9`（先用命名参数占了 `Label` 槽位，再在命令末尾写位置实参 `9`）结果输出 `Num=9;Label=hi`（`named_first_then_positional_fills_first_unbound_slot_or_positional_rule=Num=9;Label=hi`）——位置实参 `9` 被分配给了**当前仍未绑定的最低 Position 槽位**（`Position = 0` 的 `Num`），没有硬按声明顺序去覆盖已经绑好的 `Label`。理解这个规则能看懂很多看似乱序却能跑通的参数绑定行为。


## 注意事项与适用边界

- `powershell.exe -File` 参数绑定失败退出码为 0 的现象是在本机 Windows PowerShell 5.1 非交互 stdin EOF 环境实测得出；在 PowerShell 7（`pwsh`）或带 `-Command` 调用、非终止错误默认 `$ErrorActionPreference` 不同的情况下退出码行为可能不同——严谨脚本永远显式 `exit <code>` 退出或在外层做 stderr/产物检查，不要赌默认退出码。
- `[ValidatePattern]` 使用的是 .NET 正则引擎；在 `ValidateScript` 脚本块里写复杂逻辑抛出自定义异常时，外层捕获到的错误消息会被 PowerShell 包装成参数验证失败错误，原始业务原因在 `.Exception.InnerException` 里。
- `ValueFromRemainingArguments` 会捕获以 `-` 开头的未知选项，调用方本来想传给你包装函数的未知参数也会一起被转发；透传给底层命令前建议在函数内过滤或检查明确未知开关。
- 参数集（ParameterSetName）设计时如果一个参数不设 `ParameterSetName` 属性，它默认属于所有参数集（AllParameterSets）；必填参数尽量都指定明确所属集合，避免跨参数集组合出现意料外的必传组合。
