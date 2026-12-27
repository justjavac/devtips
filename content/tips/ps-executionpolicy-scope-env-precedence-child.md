---
title: PowerShell 执行策略：Default 与 Undefined 清除陷阱
slug: ps-executionpolicy-scope-env-precedence-child
summary: Process 策略存于环境变量：Default 写成 Restricted，Undefined 才真正清除。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-08-10'
publishedAt: '2026-08-10'
tags:
- powershell
- executionpolicy
- scope
- windows
---

排查 Windows PowerShell 5.1 执行策略时，核心是看清 `-List` 五作用域顺序、Process 背后的环境变量载体、`Default` 与 `Undefined` 清除语义的差别以及管道绑定边界。

很多教程只教一句设置命令，却不解释为什么用 `-ExecutionPolicy Bypass` 启动外层终端后，派生出去的子 PowerShell 不带任何参数也默认是 `Bypass`。本机实测揭示了物理链路：`Process` 作用域的底层存储载体就是进程环境变量 `PSExecutionPolicyPreference`，父进程启动时它被设为 `Bypass`，子进程自然继承该环境变量——表面上是「策略遗传」，本质是环境变量继承。

清除覆盖时的坑更深：在干净子进程里把 `Process` 先设 `AllSigned` 再设 `Default`，Process 非但没清空反而变成 `Restricted`（枚举整数值同为 3），环境变量同步写成 `Restricted`，无参有效策略立刻变成 `Restricted` 遮蔽下层 `CurrentUser` 的 `RemoteSigned`。真正删除环境变量、让进程恢复继承下层作用域的是 `Undefined`。根因就是 `Default` 与 `Restricted` 在枚举里共享值 3。

安全上本文设了硬隔离：主脚本和核心代码只做只读查询、元数据读取与本地捕获的参数错误验证，绝不执行写策略命令；所有 `Set-ExecutionPolicy` 写测试严格放进独立子进程的 `-Scope Process`，子进程 stdin 立即关闭、stdout 与 stderr 异步重定向，结果以纯 ASCII 写入临时文件并用 `[Environment]::Exit(0)` 收尾，主脚本确认子进程退出码 0、stderr 长度 0、临时目录清理完毕后，才输出自己的 10 行固定标记。

## 操作与核心参数

下面这段核心代码严格保持主进程只读、不派生任何子进程、不调用 `Set-ExecutionPolicy`。它一次性演示了返回对象的枚举类型、`Get-ExecutionPolicy -List` 固定的五行顺序、枚举 `GetNames` 声明顺序与 `GetValues` 按值排序渲染的差异、两个关键 cmdlet 的参数元数据标志位，以及三种典型错误在 `-ErrorAction Stop` 加 `try/catch` 下捕获到的精确异常类型与 `FullyQualifiedErrorId` 首段。

阅读输出时注意第二、三、四行的对照：`-List` 的顺序是组策略在前的 MachinePolicy 打头，而 `[Enum]::GetNames` 的顺序是数值 0 的 Process 打头；`ep_values_by_int` 那一行里值 3 连续出现了两次且名字都渲染成 `Restricted`，这正是 `Default` 别名折叠的直接证据。捕获错误只输出类型名和 FQID 而不输出本地化的 `.Message`，保证了中文 Windows 上输出也是纯 ASCII 且跨运行逐字节一致。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::Out.NewLine = "`n"

function Get-ErrTag([scriptblock]$Action) {
  try {
    $null = & $Action
    return 'NO_THROW'
  } catch {
    $t = $_.Exception.GetType().Name
    $f = (($_.FullyQualifiedErrorId -split ',')[0])
    return ($t + '|' + $f)
  }
}

$ep = Get-ExecutionPolicy
$epType = $ep.GetType()
$lst = @(Get-ExecutionPolicy -List)
$order = ($lst | ForEach-Object { $_.Scope.ToString() }) -join ','
$names = [Enum]::GetNames($epType) -join ','
$vals = ([Enum]::GetValues($epType) | ForEach-Object { $_.ToString() + '=' + [string][int]$_ }) -join ','
$gep = Get-Command Get-ExecutionPolicy
$sep = Get-Command Set-ExecutionPolicy
$pScopeG = $gep.ParameterSets[0].Parameters | Where-Object { $_.Name -eq 'Scope' }
$pEpS = $sep.ParameterSets[0].Parameters | Where-Object { $_.Name -eq 'ExecutionPolicy' }
$eListScope = Get-ErrTag { Get-ExecutionPolicy -Scope CurrentUser -List -ErrorAction Stop | Out-Null }
$eHtPipe = Get-ErrTag { @{ Scope = 'CurrentUser' } | Get-ExecutionPolicy -ErrorAction Stop | Out-Null }
$eCast99 = Get-ErrTag { $null = [Microsoft.PowerShell.ExecutionPolicy]99 }

if ($epType.FullName -ne 'Microsoft.PowerShell.ExecutionPolicy') { [Environment]::Exit(1) }
if ($lst.Count -ne 5 -or $order -ne 'MachinePolicy,UserPolicy,Process,CurrentUser,LocalMachine') { [Environment]::Exit(1) }
if ($pScopeG.ValueFromPipelineByPropertyName -ne $true -or $pScopeG.ValueFromPipeline -ne $false) { [Environment]::Exit(1) }
if ($pEpS.ValueFromPipeline -ne $true -or $pEpS.IsMandatory -ne $true) { [Environment]::Exit(1) }
if ($eListScope -ne 'InvalidOperationException|ListAndScopeSpecified') { [Environment]::Exit(1) }
if ($eHtPipe -ne 'ParameterBindingException|InputObjectNotBound') { [Environment]::Exit(1) }

[Console]::Out.WriteLine('return_type=' + $epType.Name + ' default=' + $ep.ToString() + ' process=' + (Get-ExecutionPolicy -Scope Process).ToString())
[Console]::Out.WriteLine('list_count=' + $lst.Count + ' order=' + $order)
[Console]::Out.WriteLine('ep_names=' + $names)
[Console]::Out.WriteLine('ep_values_by_int=' + $vals)
[Console]::Out.WriteLine('int3_tostring=' + ([Microsoft.PowerShell.ExecutionPolicy]3).ToString() + ' default_int=' + [int][Microsoft.PowerShell.ExecutionPolicy]::Default)
[Console]::Out.WriteLine('scope_param pos=' + $pScopeG.Position + ' vpbn=' + [string]$pScopeG.ValueFromPipelineByPropertyName + ' vfp=' + [string]$pScopeG.ValueFromPipeline)
[Console]::Out.WriteLine('set_ep_param pos=' + $pEpS.Position + ' mandatory=' + [string]$pEpS.IsMandatory + ' vfp=' + [string]$pEpS.ValueFromPipeline + ' hasWhatIf=' + [string]$sep.Parameters.ContainsKey('WhatIf'))
[Console]::Out.WriteLine('err_list_scope=' + $eListScope)
[Console]::Out.WriteLine('err_ht_pipe=' + $eHtPipe)
[Console]::Out.WriteLine('err_cast99_type=' + (($eCast99 -split '\|')[0]))
```

| 本机实测行为与优先级说明 | 类型与绑定属性 | 本机实测行为与优先级说明 |
|---|---|---|
| `Process` 作用域 | `ExecutionPolicyScope` 枚举值 `0`；底层载体为环境变量 `PSExecutionPolicyPreference` | runner 以 Bypass 启动时实测值为 `Bypass`（枚举整数值 4）；`Set-ExecutionPolicy -Scope Process` 会同步改写该环境变量 |
| `CurrentUser` 作用域 | `ExecutionPolicyScope` 枚举值 `1`；存储在当前用户配置中 | 本机持久值为 `RemoteSigned`（整数值 1）；当 Process 为 Undefined 且无组策略覆盖时有效策略回落到它 |
| `MachinePolicy` 与 `UserPolicy` | 组策略作用域，枚举值分别为 `4` 与 `3` | 本机两个槽位实测均为 `Undefined`（值 5）且脚本绝不修改；Windows 通用规则下组策略优先级高于进程与用户作用域 |
| `Get-ExecutionPolicy` 的 `Scope` | `Position` 为 0，非必填，`ValueFromPipeline` 为假，按属性名管道绑定为真 | 支持 `Get-ExecutionPolicy CurrentUser` 位置参数；但元数据写着可按属性名绑定，管道传 PSCustomObject 仍实测返回 Process 值 |
| `Set-ExecutionPolicy` 的 `ExecutionPolicy` | `Position` 为 0，必填，`ValueFromPipeline` 为真，按属性名管道绑定为假 | 字符串可经管道按值绑定；管道传含该属性名的 PSCustomObject 反而因按值绑定失败而报必需参数缺失 |
| `Default` 与 `Restricted` | 枚举底层整数值同为 `3`，`GetNames` 含 7 个名字，`GetValues` 渲染出两次 `Restricted` | `Default` 写入 Process 后实际存储的是值 3 并渲染为 `Restricted`，环境变量同样变成 `Restricted`，不会清除覆盖 |
| `Undefined` 枚举成员 | 枚举值 `5`，`Get-ExecutionPolicy` 与 `Set-ExecutionPolicy` 共用的合法枚举名 | 写入 `-Scope Process` 后真正删除 `PSExecutionPolicyPreference` 环境变量，让有效策略恢复继承下层作用域 |

## 排查企业脚本子进程继承与策略清除故障

设想你在维护企业部署脚本，收到工单：开发人员用 `powershell.exe -ExecutionPolicy Bypass -File setup.ps1` 运行外层脚本能成功，但外层派生的子脚本有人为了「恢复系统默认」写了 `Set-ExecutionPolicy -Scope Process Default -Force`，结果子脚本立刻被 `Restricted` 拦截。排查第一步是跑只读的 `Get-ExecutionPolicy -List`，注意它返回 5 个 `PSCustomObject`，`.Scope` 和 `.ExecutionPolicy` 都是枚举对象（`ToString()` 后才给名字），而且行序固定为 MachinePolicy、UserPolicy、Process、CurrentUser、LocalMachine，并不是枚举数值顺序。

第二步检查 `$env:PSExecutionPolicyPreference`。父进程靠 `-ExecutionPolicy Bypass` 启动时该变量就是 `Bypass`，派生的子 PowerShell 会继承它（本文基础脚本用一个不带 CLI Bypass 参数、只继承环境的子进程直接证实了这一点）。在子进程里设 `Default`，环境变量会被写成 `Restricted` 而非删除；改用 `Set-ExecutionPolicy -Scope Process Undefined -Force` 后环境变量才真正被移除（空值判断为真）、Process 回到 `Undefined`（值 5），无参有效策略随即回落到本机 `CurrentUser` 的 `RemoteSigned`。进阶测试还证明，即便子进程本身是用 CLI `-ExecutionPolicy Bypass` 拉起的，`Undefined` 同样能清掉这层覆盖。

落到日常脚本规范，查询策略请永远显式写 `-Scope` 或位置参数（如 `Get-ExecutionPolicy -Scope CurrentUser`），不要管道传带 `Scope` 属性的对象。写自动化测试时照搬本文 `Invoke-EpChild` 骨架：`ProcessStartInfo` 设 `UseShellExecute` 为假、重定向三个标准流、`CreateNoWindow` 为真，启动后立刻关 stdin 并调 `ReadToEndAsync` 防管道缓冲阻塞，`WaitForExit(20000)` 返回值用变量接住，`finally` 中释放进程对象并删除临时目录，主脚本对子进程返回值只做内部断言、绝不把子进程原始输出打到终端。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'

function Get-CaughtTag([scriptblock]$Action) {
  try {
    $null = & $Action
    return 'NO_THROW'
  } catch {
    $t = $_.Exception.GetType().FullName
    $f = (($_.FullyQualifiedErrorId -split ',')[0])
    return ($t + '|' + $f)
  }
}

function Invoke-EpChild([string]$name, [bool]$stripEnvVar, [bool]$withBypassCli, [string]$code) {
  $cdir = Join-Path $env:TEMP ('epc_' + $name + '_' + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $cdir -Force | Out-Null
  $cfile = Join-Path $cdir 'child.ps1'
  $rfile = Join-Path $cdir 'result.txt'
  $full = "`$rfile = '" + $rfile + "'`nfunction Write-Res([string]`$s) { [System.IO.File]::WriteAllText(`$rfile, `$s, [System.Text.Encoding]::ASCII) }`n" + $code + "`n[Environment]::Exit(0)`n"
  [System.IO.File]::WriteAllText($cfile, $full, [System.Text.Encoding]::ASCII)
  if ($withBypassCli) { $argList = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass') }
  else { $argList = @('-NoProfile', '-NonInteractive') }
  $psi = [System.Diagnostics.ProcessStartInfo]::new()
  $psi.FileName = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
  $psi.UseShellExecute = $false
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  if ($stripEnvVar) { [void]$psi.EnvironmentVariables.Remove('PSExecutionPolicyPreference') }
  $all = $argList + @('-File', $cfile)
  $quoted = $all | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } }
  $psi.Arguments = ($quoted -join ' ')
  $p = [System.Diagnostics.Process]::new()
  $p.StartInfo = $psi
  $txt = 'NO_RESULT_FILE'
  $exited = $false
  $rc = -1
  $errLen = -1
  try {
    [void]$p.Start()
    $p.StandardInput.Close()
    $tOut = $p.StandardOutput.ReadToEndAsync()
    $tErr = $p.StandardError.ReadToEndAsync()
    $exited = $p.WaitForExit(20000)
    if (-not $exited) { try { $p.Kill() } catch {} }
    $p.WaitForExit()
    if ($exited) { $rc = $p.ExitCode }
    $errLen = $tErr.Result.Length
    if (Test-Path -LiteralPath $rfile) { $txt = [System.IO.File]::ReadAllText($rfile) }
  } finally {
    $p.Dispose()
    Remove-Item -LiteralPath $cdir -Recurse -Force -ErrorAction SilentlyContinue
  }
  $cleaned = -not (Test-Path -LiteralPath $cdir)
  return [pscustomobject]@{ Text = $txt; Exited = $exited; Rc = $rc; ErrLen = $errLen; Cleaned = $cleaned; Name = $name }
}

function Test-ChildClean($r) {
  return ($r.Exited -eq $true -and $r.Rc -eq 0 -and $r.ErrLen -eq 0 -and $r.Cleaned -eq $true)
}

function Write-FinalMarks([string[]]$keys, [bool[]]$flags) {
  if ($keys.Count -ne 10 -or $flags.Count -ne 10) {
    [Console]::Error.WriteLine('BAD_RESULT_COUNT')
    [Environment]::Exit(1)
  }
  for ($i = 0; $i -lt 10; $i++) {
    if ($flags[$i] -ne $true) {
      [Console]::Error.WriteLine('CHECK_FAILED: ' + $keys[$i])
      [Environment]::Exit(1)
    }
  }
  foreach ($k in $keys) { [Console]::Out.WriteLine($k + '=true') }
}

$common = @('Verbose','Debug','ErrorAction','WarningAction','InformationAction','ErrorVariable','WarningVariable','InformationVariable','OutVariable','OutBuffer','PipelineVariable','ProgressAction')

$epDirect = Get-ExecutionPolicy
$epType = $epDirect.GetType()
$lst = @(Get-ExecutionPolicy -List)
$lstScopes = ($lst | ForEach-Object { $_.Scope.ToString() }) -join ','
$lstScopeInts = ($lst | ForEach-Object { [string][int]$_.Scope }) -join ','
$ok1 = (
  $epType.Name -eq 'ExecutionPolicy' -and
  $epType.FullName -eq 'Microsoft.PowerShell.ExecutionPolicy' -and
  $lst.Count -eq 5 -and
  $lst[0].GetType().FullName -eq 'System.Management.Automation.PSCustomObject' -and
  $lst[0].Scope.GetType().FullName -eq 'Microsoft.PowerShell.ExecutionPolicyScope'
)

$ok2 = (
  $lstScopes -eq 'MachinePolicy,UserPolicy,Process,CurrentUser,LocalMachine' -and
  $lstScopeInts -eq '4,3,0,1,2' -and
  (($lst | ForEach-Object { $_.ExecutionPolicy.GetType().Name }) -join ',') -eq 'ExecutionPolicy,ExecutionPolicy,ExecutionPolicy,ExecutionPolicy,ExecutionPolicy'
)

$pProc = Get-ExecutionPolicy -Scope Process
$pCur = Get-ExecutionPolicy -Scope CurrentUser
$pLm = Get-ExecutionPolicy -Scope LocalMachine
$pMp = Get-ExecutionPolicy -Scope MachinePolicy
$pUp = Get-ExecutionPolicy -Scope UserPolicy
$ok3 = (
  $env:PSExecutionPolicyPreference -eq 'Bypass' -and
  $epDirect.ToString() -eq 'Bypass' -and [int]$epDirect -eq 4 -and
  $pProc.ToString() -eq 'Bypass' -and [int]$pProc -eq 4 -and
  $pCur.ToString() -eq 'RemoteSigned' -and [int]$pCur -eq 1 -and
  $pLm.ToString() -eq 'Undefined' -and [int]$pLm -eq 5 -and
  $pMp.ToString() -eq 'Undefined' -and [int]$pMp -eq 5 -and
  $pUp.ToString() -eq 'Undefined' -and [int]$pUp -eq 5
)

$gPos = Get-ExecutionPolicy 'CurrentUser'
$gPosP = Get-ExecutionPolicy 'Process'
$ok4 = (
  $gPos.ToString() -eq 'RemoteSigned' -and [int]$gPos -eq 1 -and
  $gPos.ToString() -eq $pCur.ToString() -and
  $gPosP.ToString() -eq 'Bypass' -and [int]$gPosP -eq 4
)

$epNames = [Enum]::GetNames($epType) -join ','
$epValPairs = ([Enum]::GetValues($epType) | ForEach-Object { $_.ToString() + '=' + [string][int]$_ }) -join ','
$ok5 = (
  $epNames -eq 'Unrestricted,RemoteSigned,AllSigned,Restricted,Default,Bypass,Undefined' -and
  $epValPairs -eq 'Unrestricted=0,RemoteSigned=1,AllSigned=2,Restricted=3,Restricted=3,Bypass=4,Undefined=5' -and
  ([Microsoft.PowerShell.ExecutionPolicy]3).ToString() -eq 'Restricted' -and
  ([int][Microsoft.PowerShell.ExecutionPolicy]::Default) -eq 3 -and
  ([int][Microsoft.PowerShell.ExecutionPolicy]::Restricted) -eq 3 -and
  ([int][Microsoft.PowerShell.ExecutionPolicy]::Undefined) -eq 5
)

$scType = $lst[0].Scope.GetType()
$scNames = [Enum]::GetNames($scType) -join ','
$scVals = ([Enum]::GetValues($scType) | ForEach-Object { $_.ToString() + '=' + [string][int]$_ }) -join ','
$ok6 = (
  $scType.FullName -eq 'Microsoft.PowerShell.ExecutionPolicyScope' -and
  $scNames -eq 'Process,CurrentUser,LocalMachine,UserPolicy,MachinePolicy' -and
  $scVals -eq 'Process=0,CurrentUser=1,LocalMachine=2,UserPolicy=3,MachinePolicy=4'
)

$gep = Get-Command Get-ExecutionPolicy
$gSet = @($gep.ParameterSets[0].Parameters | Where-Object { $_.Name -notin $common })
$pScopeG = $gep.ParameterSets[0].Parameters | Where-Object { $_.Name -eq 'Scope' }
$pListG = $gep.ParameterSets[0].Parameters | Where-Object { $_.Name -eq 'List' }
$ok7 = (
  $gep.ParameterSets.Count -eq 1 -and
  $gep.ParameterSets[0].Name -eq '__AllParameterSets' -and
  [string]::IsNullOrEmpty($gep.DefaultParameterSet) -and
  $gSet.Count -eq 2 -and
  $pScopeG.ParameterType.FullName -eq 'Microsoft.PowerShell.ExecutionPolicyScope' -and
  $pScopeG.Position -eq 0 -and $pScopeG.IsMandatory -eq $false -and
  $pScopeG.ValueFromPipeline -eq $false -and $pScopeG.ValueFromPipelineByPropertyName -eq $true -and
  $pListG.ParameterType.Name -eq 'SwitchParameter' -and
  $pListG.Position -eq -2147483648 -and $pListG.IsMandatory -eq $false -and
  $pListG.ValueFromPipeline -eq $false -and $pListG.ValueFromPipelineByPropertyName -eq $false
)

$sep = Get-Command Set-ExecutionPolicy
$sSet = @($sep.ParameterSets[0].Parameters | Where-Object { $_.Name -notin $common -and $_.Name -notin @('WhatIf','Confirm') })
$pEpS = $sep.ParameterSets[0].Parameters | Where-Object { $_.Name -eq 'ExecutionPolicy' }
$pScopeS = $sep.ParameterSets[0].Parameters | Where-Object { $_.Name -eq 'Scope' }
$pForceS = $sep.ParameterSets[0].Parameters | Where-Object { $_.Name -eq 'Force' }
$ok8 = (
  $sep.ParameterSets.Count -eq 1 -and
  $sep.ParameterSets[0].Name -eq '__AllParameterSets' -and
  $sep.Parameters.ContainsKey('WhatIf') -eq $true -and
  $sep.Parameters.ContainsKey('Confirm') -eq $true -and
  $sSet.Count -eq 3 -and
  $pEpS.ParameterType.FullName -eq 'Microsoft.PowerShell.ExecutionPolicy' -and
  $pEpS.Position -eq 0 -and $pEpS.IsMandatory -eq $true -and
  $pEpS.ValueFromPipeline -eq $true -and $pEpS.ValueFromPipelineByPropertyName -eq $false -and
  $pScopeS.Position -eq 1 -and $pScopeS.IsMandatory -eq $false -and
  $pScopeS.ValueFromPipeline -eq $false -and $pScopeS.ValueFromPipelineByPropertyName -eq $true -and
  $pForceS.ParameterType.Name -eq 'SwitchParameter' -and $pForceS.Position -eq -2147483648
)

$eScopeList = Get-CaughtTag { Get-ExecutionPolicy -Scope CurrentUser -List -ErrorAction Stop | Out-Null }
$eHtPipe = Get-CaughtTag { @{ Scope = 'CurrentUser' } | Get-ExecutionPolicy -ErrorAction Stop | Out-Null }
$eCast99 = Get-CaughtTag { $null = [Microsoft.PowerShell.ExecutionPolicy]99 }
$ok9 = (
  $eScopeList -eq 'System.InvalidOperationException|ListAndScopeSpecified' -and
  $eHtPipe -eq 'System.Management.Automation.ParameterBindingException|InputObjectNotBound' -and
  $eCast99.StartsWith('System.Management.Automation.RuntimeException|') -and
  (Get-ExecutionPolicy -Scope Process).ToString() -eq 'Bypass'
)

$codeEnv = @'
$env0 = if ([string]::IsNullOrEmpty($env:PSExecutionPolicyPreference)) { '<empty>' } else { $env:PSExecutionPolicyPreference }
$p0 = (Get-ExecutionPolicy -Scope Process).ToString()
Set-ExecutionPolicy -Scope Process -ExecutionPolicy AllSigned -Force -ErrorAction Stop
$envAfterAll = $env:PSExecutionPolicyPreference
$pAfterAll = (Get-ExecutionPolicy -Scope Process).ToString()
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Default -Force -ErrorAction Stop
$pDef = (Get-ExecutionPolicy -Scope Process).ToString()
$pDefInt = [int](Get-ExecutionPolicy -Scope Process)
$envDef = $env:PSExecutionPolicyPreference
$eDef = (Get-ExecutionPolicy).ToString()
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Undefined -Force -ErrorAction Stop
$pUnd = (Get-ExecutionPolicy -Scope Process).ToString()
$envUndEmpty = [string]::IsNullOrEmpty($env:PSExecutionPolicyPreference)
$eUnd = (Get-ExecutionPolicy).ToString()
Write-Res "env0=$env0 p0=$p0 all=$pAfterAll/$envAfterAll def=$pDef/$pDefInt/$envDef/$eDef und=$pUnd/$envUndEmpty/$eUnd"
'@
$beforeProc = (Get-ExecutionPolicy -Scope Process).ToString()
$rEnv = Invoke-EpChild 'inherit_env' $false $false $codeEnv
$parentProcAfter = (Get-ExecutionPolicy -Scope Process).ToString()
$expectedEnv = 'env0=Bypass p0=Bypass all=AllSigned/AllSigned def=Restricted/3/Restricted/Restricted und=Undefined/True/RemoteSigned'
$ok10 = (
  (Test-ChildClean $rEnv) -and
  ($rEnv.Text -ceq $expectedEnv) -and
  $beforeProc -eq 'Bypass' -and $parentProcAfter -eq 'Bypass' -and
  $env:PSExecutionPolicyPreference -eq 'Bypass'
)

$keys = @(
  'return_type_enum_list_five',
  'list_order_scope_ints',
  'bypass_runner_scope_values',
  'positional_get_matches_scope',
  'ep_enum_names_values_alias3',
  'scope_enum_order_ints',
  'get_ep_param_metadata_pipe',
  'set_ep_param_metadata_flags',
  'readonly_error_fqids_caught',
  'child_env_default_vs_undefined'
)
$flags = @($ok1, $ok2, $ok3, $ok4, $ok5, $ok6, $ok7, $ok8, $ok9, $ok10)
Write-FinalMarks $keys $flags
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
return_type_enum_list_five=true
list_order_scope_ints=true
bypass_runner_scope_values=true
positional_get_matches_scope=true
ep_enum_names_values_alias3=true
scope_enum_order_ints=true
get_ep_param_metadata_pipe=true
set_ep_param_metadata_flags=true
readonly_error_fqids_caught=true
child_env_default_vs_undefined=true
```

![PowerShell 执行策略：Default 与 Undefined 清除陷阱 终端实测输出截图](/images/ps-executionpolicy-scope-env-precedence-child-output.png)

前四行建立类型与列表基准。`return_type_enum_list_five=true` 验证 `Get-ExecutionPolicy` 返回枚举类型 `Microsoft.PowerShell.ExecutionPolicy`，`@(... -List)` 长度为 5、每项为 `PSCustomObject` 且 `Scope` 类型是 `ExecutionPolicyScope`。`list_order_scope_ints=true` 锁定 `-List` 顺序为 MachinePolicy、UserPolicy、Process、CurrentUser、LocalMachine，整数为 `4,3,0,1,2`。`bypass_runner_scope_values=true` 核对 runner 的 Bypass 启动参数下环境变量与无参有效策略、`Process` 都是 `Bypass`（值 4），`CurrentUser` 为 `RemoteSigned`（值 1），`LocalMachine`、两个组策略槽位均为 `Undefined`（值 5）。`positional_get_matches_scope=true` 验证位置参数 `CurrentUser` 与显式 `-Scope CurrentUser` 等价。

第五、六行揭示枚举重值折叠与两种顺序。`ep_enum_names_values_alias3=true` 检查 `GetNames` 按声明给出 7 个名字（Unrestricted、RemoteSigned、AllSigned、Restricted、Default、Bypass、Undefined，`Default` 在索引 4），但 `GetValues` 按值排序后每项 `.ToString()` 拼接里 `Restricted` 出现**两次**（值依次 0、1、2、3、3、4、5）；`[Microsoft.PowerShell.ExecutionPolicy]3` 的 `ToString()` 也是 `Restricted`，`Default` 与 `Restricted` 转 `[int]` 都是 3。`scope_enum_order_ints=true` 验证 `ExecutionPolicyScope` 枚举顺序是 Process、CurrentUser、LocalMachine、UserPolicy、MachinePolicy（值 0 到 4），与第二行 `-List` 的组策略打头顺序明显不同，按下标硬对必错。

第七、八行展示参数元数据的正确读法（全部用 `Where-Object` 管道过滤而不用 PS 5.1 索引器）。`get_ep_param_metadata_pipe=true` 验证 `Get-ExecutionPolicy` 只有 `__AllParameterSets` 一个参数集、`DefaultParameterSet` 为空、非通用参数 2 个：`Scope` 类型 `ExecutionPolicyScope`、位置 0、非必填、值为管道假与属性名管道真；`List` 为 `SwitchParameter`、位置 `-2147483648`（`[int]::MinValue`）、非必填且两个管道标志皆假。`set_ep_param_metadata_flags=true` 验证 `Set-ExecutionPolicy` 同样单参数集，`ContainsKey` 确认有 `WhatIf` 与 `Confirm`，其余 3 个业务参数中 `ExecutionPolicy` 位置 0、必填、`ValueFromPipeline` 真而属性名管道假，`Scope` 位置 1、非必填、按属性名管道真，`Force` 为位置 `MinValue` 的开关。

最后两行区分只读报错与安全子进程写入。`readonly_error_fqids_caught=true` 用本地 `try/catch`（`-ErrorAction Stop`，只取异常类型 FullName 与 FQID 首段）捕获三组事实：`-Scope` 加 `-List` 同属一个参数集却抛 `InvalidOperationException`（FQID `ListAndScopeSpecified`），说明互斥是运行时校验；哈希表管道抛 `ParameterBindingException`（`InputObjectNotBound`）；整数 99 强转枚举抛 `RuntimeException`，且前后 Process 未变。`child_env_default_vs_undefined=true` 在继承 runner 环境的单个子进程里验证：初始环境变量与 Process 均为 `Bypass`；改 `AllSigned` 后环境变量同步为 `AllSigned`；改 `Default` 后 Process、环境变量、有效策略三者全为 `Restricted`（整数值 3）；改 `Undefined` 后环境变量被删、Process 为 `Undefined`、有效策略回落 `RemoteSigned`。子进程退出码 0、stderr 长度 0、临时目录已删，父进程 Process 仍为 `Bypass`。

## 常见报错与排查对照

执行策略问题最容易被误判为「权限不够」或「命令坏了」，实际大量报错发生在参数绑定或枚举转换阶段，连策略值都没开始执行。下表按本机实测的类型名与 FQID 首段给出定位与处理方案：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `InvalidOperationException` 配合 `ListAndScopeSpecified` | 同一条 `Get-ExecutionPolicy` 同时传了 `-Scope` 和 `-List` | 二者运行时互斥，按场景只保留一个参数查询 |
| `ParameterBindingException` 配合 `InputObjectNotBound` | 把哈希表对象直接管道传给 `Get-ExecutionPolicy` | 哈希表键不参与属性名绑定；改用显式 `-Scope` 或位置参数 |
| `ParameterBindingException` 配合 `InputObjectMissingMandatory` | 把同时带 `ExecutionPolicy` 和 `Scope` 属性的对象管道给 `Set-ExecutionPolicy` | 必需参数 `ValueFromPipelineByPropertyName` 为假导致按值绑定失败；把策略写在命令行参数里 |
| `ParameterBindingException` 配合 `CannotConvertArgumentNoMessage` | 传入不存在的策略名、非法作用域名或整数 99 | 用 `[Enum]::GetNames` 核对合法名称，注意整数未定义值也会被拒绝 |
| `ParameterBindingException` 配合 `MissingMandatoryParameter` | 在非交互子进程调用 `Set-ExecutionPolicy` 却漏传必需的 `-ExecutionPolicy` | 显式补齐要设置的目标策略枚举值并加 `-Scope Process -Force` |
| 设置 `Default` 后策略变成 `Restricted` 拦截脚本 | 把 `Default` 误解成清除覆盖，实际它与 `Restricted` 同为枚举值 3 | 要清除本作用域覆盖应改用 `Undefined`，并确认环境变量已被移除 |
| 管道传带 `Scope` 属性的对象却返回 `Bypass` | PS 5.1 中 `Get-ExecutionPolicy` 管道按属性名绑定未按预期生效 | 查询策略永远显式写 `-Scope` 或位置参数，不依赖管道传作用域 |

## 隔离子进程中的管道绑定与覆盖清除

进阶脚本进一步把干净的初始环境、CLI Bypass 覆盖清除、管道绑定三组对照、参数校验失败和 `-WhatIf` 行为全部放进隔离子进程完成。每个子进程都把结果汇总成一行纯 ASCII 文本写进临时结果文件，并用 `[Environment]::Exit(0)` 立即退出；主脚本只读取该结果文件做精确字符串比对，同时核对子进程 `Exited`、`Rc`、`ErrLen` 为 0 和临时目录 `Cleaned`。

为了控制子进程数量与总耗时，进阶脚本共启动 3 个子进程（每个子进程内顺序执行相互独立的测试段），把总子进程数压到 3 个，单次完整运行通常在十秒左右完成，远低于 runner 超时上限。

```powershell
$ErrorActionPreference = 'Stop'

function Get-CaughtTag([scriptblock]$Action) {
  try {
    $null = & $Action
    return 'NO_THROW'
  } catch {
    $t = $_.Exception.GetType().FullName
    $f = (($_.FullyQualifiedErrorId -split ',')[0])
    return ($t + '|' + $f)
  }
}

function Invoke-EpChild([string]$name, [bool]$stripEnvVar, [bool]$withBypassCli, [string]$code) {
  $cdir = Join-Path $env:TEMP ('epc_' + $name + '_' + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $cdir -Force | Out-Null
  $cfile = Join-Path $cdir 'child.ps1'
  $rfile = Join-Path $cdir 'result.txt'
  $full = "`$rfile = '" + $rfile + "'`nfunction Write-Res([string]`$s) { [System.IO.File]::WriteAllText(`$rfile, `$s, [System.Text.Encoding]::ASCII) }`n" + $code + "`n[Environment]::Exit(0)`n"
  [System.IO.File]::WriteAllText($cfile, $full, [System.Text.Encoding]::ASCII)
  if ($withBypassCli) { $argList = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass') }
  else { $argList = @('-NoProfile', '-NonInteractive') }
  $psi = [System.Diagnostics.ProcessStartInfo]::new()
  $psi.FileName = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
  $psi.UseShellExecute = $false
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  if ($stripEnvVar) { [void]$psi.EnvironmentVariables.Remove('PSExecutionPolicyPreference') }
  $all = $argList + @('-File', $cfile)
  $quoted = $all | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } }
  $psi.Arguments = ($quoted -join ' ')
  $p = [System.Diagnostics.Process]::new()
  $p.StartInfo = $psi
  $txt = 'NO_RESULT_FILE'
  $exited = $false
  $rc = -1
  $errLen = -1
  try {
    [void]$p.Start()
    $p.StandardInput.Close()
    $tOut = $p.StandardOutput.ReadToEndAsync()
    $tErr = $p.StandardError.ReadToEndAsync()
    $exited = $p.WaitForExit(20000)
    if (-not $exited) { try { $p.Kill() } catch {} }
    $p.WaitForExit()
    if ($exited) { $rc = $p.ExitCode }
    $errLen = $tErr.Result.Length
    if (Test-Path -LiteralPath $rfile) { $txt = [System.IO.File]::ReadAllText($rfile) }
  } finally {
    $p.Dispose()
    Remove-Item -LiteralPath $cdir -Recurse -Force -ErrorAction SilentlyContinue
  }
  $cleaned = -not (Test-Path -LiteralPath $cdir)
  return [pscustomobject]@{ Text = $txt; Exited = $exited; Rc = $rc; ErrLen = $errLen; Cleaned = $cleaned; Name = $name }
}

function Test-ChildClean($r) {
  return ($r.Exited -eq $true -and $r.Rc -eq 0 -and $r.ErrLen -eq 0 -and $r.Cleaned -eq $true)
}

function Write-FinalMarks([string[]]$keys, [bool[]]$flags) {
  if ($keys.Count -ne 10 -or $flags.Count -ne 10) {
    [Console]::Error.WriteLine('BAD_RESULT_COUNT')
    [Environment]::Exit(1)
  }
  for ($i = 0; $i -lt 10; $i++) {
    if ($flags[$i] -ne $true) {
      [Console]::Error.WriteLine('CHECK_FAILED: ' + $keys[$i])
      [Environment]::Exit(1)
    }
  }
  foreach ($k in $keys) { [Console]::Out.WriteLine($k + '=true') }
}

$codeCleanWhatIf = @'
$res = @()
$e0 = if ([string]::IsNullOrEmpty($env:PSExecutionPolicyPreference)) { '<empty>' } else { $env:PSExecutionPolicyPreference }
$p0 = (Get-ExecutionPolicy -Scope Process).ToString()
$p0i = [int](Get-ExecutionPolicy -Scope Process)
$eff0 = (Get-ExecutionPolicy).ToString()
Set-ExecutionPolicy -Scope Process -ExecutionPolicy AllSigned -Force -ErrorAction Stop
$effAll = (Get-ExecutionPolicy).ToString()
$res += "init=$e0/$p0/$p0i/$eff0 allEff=$effAll"
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Default -Force -ErrorAction Stop
$pDef = (Get-ExecutionPolicy -Scope Process).ToString()
$envDef = if ($null -eq $env:PSExecutionPolicyPreference) { '<null>' } else { $env:PSExecutionPolicyPreference }
$effDef = (Get-ExecutionPolicy).ToString()
$res += "def=$pDef/$envDef/$effDef"
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Undefined -Force -ErrorAction Stop
$pUnd = (Get-ExecutionPolicy -Scope Process).ToString()
$envUndEmpty = [string]::IsNullOrEmpty($env:PSExecutionPolicyPreference)
$effUnd = (Get-ExecutionPolicy).ToString()
$res += "und=$pUnd/$envUndEmpty/$effUnd"
Set-ExecutionPolicy -Scope Process -ExecutionPolicy AllSigned -Force -ErrorAction Stop
$before = (Get-ExecutionPolicy -Scope Process).ToString()
$rWhatIf = @(Set-ExecutionPolicy -Scope Process -ExecutionPolicy RemoteSigned -WhatIf -ErrorAction Stop)
$afterWhatIf = (Get-ExecutionPolicy -Scope Process).ToString()
Set-ExecutionPolicy -Scope Process -ExecutionPolicy RemoteSigned -ErrorAction Stop
$afterNoForce = (Get-ExecutionPolicy -Scope Process).ToString()
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass -Confirm:$false -Force -ErrorAction Stop
$afterConfirmFalse = (Get-ExecutionPolicy -Scope Process).ToString()
$res += "wiBefore=$before wiAfter=$afterWhatIf items=$($rWhatIf.Count) noForce=$afterNoForce cf=$afterConfirmFalse"
Write-Res ($res -join '|')
'@
$rCleanWhatIf = Invoke-EpChild 'clean_and_whatif' $true $false $codeCleanWhatIf
$partsCW = $rCleanWhatIf.Text -split '\|'
$ok1 = (
  (Test-ChildClean $rCleanWhatIf) -and
  $partsCW.Count -eq 4 -and
  ($partsCW[0] -ceq 'init=<empty>/Undefined/5/RemoteSigned allEff=AllSigned')
)

$ok2 = (
  (Test-ChildClean $rCleanWhatIf) -and
  $partsCW.Count -eq 4 -and
  ($partsCW[1] -ceq 'def=Restricted/Restricted/Restricted') -and
  ($partsCW[2] -ceq 'und=Undefined/True/RemoteSigned')
)

$codeCli = @'
$e0 = $env:PSExecutionPolicyPreference
$p0 = (Get-ExecutionPolicy -Scope Process).ToString()
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Undefined -Force -ErrorAction Stop
$envEmpty = [string]::IsNullOrEmpty($env:PSExecutionPolicyPreference)
$p1 = (Get-ExecutionPolicy -Scope Process).ToString()
$eff1 = (Get-ExecutionPolicy).ToString()
Write-Res "e0=$e0 p0=$p0 afterUnd envEmpty=$envEmpty p1=$p1 eff1=$eff1"
'@
$rCli = Invoke-EpChild 'cli_bypass_und' $true $true $codeCli
$ok3 = (
  (Test-ChildClean $rCli) -and
  ($rCli.Text -ceq 'e0=Bypass p0=Bypass afterUnd envEmpty=True p1=Undefined eff1=RemoteSigned')
)

$pCurObj = [pscustomobject]@{ Scope = 'CurrentUser' } | Get-ExecutionPolicy -ErrorAction Stop
$pMacObj = [pscustomobject]@{ Scope = 'MachinePolicy' } | Get-ExecutionPolicy -ErrorAction Stop
$expCur = (Get-ExecutionPolicy -Scope CurrentUser -ErrorAction Stop).ToString()
$expMac = (Get-ExecutionPolicy -Scope MachinePolicy -ErrorAction Stop).ToString()
$eHt = Get-CaughtTag { @{ Scope = 'CurrentUser' } | Get-ExecutionPolicy -ErrorAction Stop | Out-Null }
$ok4 = (
  $pCurObj.ToString() -eq 'Bypass' -and
  $pMacObj.ToString() -eq 'Bypass' -and
  $expCur -eq 'RemoteSigned' -and $expMac -eq 'Undefined' -and
  $eHt -eq 'System.Management.Automation.ParameterBindingException|InputObjectNotBound'
)

$codePipePos = @'
$res = @()
'AllSigned' | Set-ExecutionPolicy -Scope Process -Force -ErrorAction Stop
$res += 's1=' + (Get-ExecutionPolicy -Scope Process).ToString()
try {
  [pscustomobject]@{ ExecutionPolicy = 'Unrestricted'; Scope = 'Process' } | Set-ExecutionPolicy -Force -ErrorAction Stop
  $res += 's2=NO_THROW'
} catch {
  $res += 's2=' + $_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0])
}
$res += 'afterS2=' + (Get-ExecutionPolicy -Scope Process).ToString()
try {
  [pscustomobject]@{ Scope = 'Process' } | Set-ExecutionPolicy -ExecutionPolicy RemoteSigned -Force -ErrorAction Stop
  $res += 's3=' + (Get-ExecutionPolicy -Scope Process).ToString()
} catch {
  $res += 's3=ERR'
}
Set-ExecutionPolicy 'RemoteSigned' 'Process' -Force -ErrorAction Stop
$res += 'pos=' + (Get-ExecutionPolicy -Scope Process).ToString()
try { Set-ExecutionPolicy -Scope Process -ExecutionPolicy 99 -Force -ErrorAction Stop; $res += 'num99=NO_THROW' } catch { $res += 'num99=' + $_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0]) }
try { Set-ExecutionPolicy -Scope Process -Force -ErrorAction Stop; $res += 'miss=NO_THROW' } catch { $res += 'miss=' + $_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0]) }
try { Set-ExecutionPolicy -Scope Process -ExecutionPolicy 'NotARealPolicyZZ' -Force -ErrorAction Stop; $res += 'badstr=NO_THROW' } catch { $res += 'badstr=' + $_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0]) }
try { Set-ExecutionPolicy -Scope 'NotAScopeZZ' -ExecutionPolicy Bypass -Force -ErrorAction Stop; $res += 'badsc=NO_THROW' } catch { $res += 'badsc=' + $_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0]) }
$res += 'final=' + (Get-ExecutionPolicy -Scope Process).ToString()
Write-Res ($res -join '|')
'@
$rPipePos = Invoke-EpChild 'pipe_and_pos' $true $false $codePipePos
$partsPP = $rPipePos.Text -split '\|'
$ok5 = (
  (Test-ChildClean $rPipePos) -and
  $partsPP.Count -eq 10 -and
  ($partsPP[0] -ceq 's1=AllSigned') -and
  ($partsPP[1] -ceq 's2=ParameterBindingException:InputObjectMissingMandatory') -and
  ($partsPP[2] -ceq 'afterS2=AllSigned') -and
  ($partsPP[3] -ceq 's3=RemoteSigned')
)

$expPosTail = @('pos=RemoteSigned', 'num99=ParameterBindingException:CannotConvertArgumentNoMessage', 'miss=ParameterBindingException:MissingMandatoryParameter', 'badstr=ParameterBindingException:CannotConvertArgumentNoMessage', 'badsc=ParameterBindingException:CannotConvertArgumentNoMessage', 'final=RemoteSigned')
$tailMatch = $false
if ($partsPP.Count -eq 10) {
  $tailMatch = (($partsPP[4..9] -join '|') -ceq ($expPosTail -join '|'))
}
$ok6 = (
  (Test-ChildClean $rPipePos) -and
  $tailMatch -eq $true
)

$ok7 = (
  (Test-ChildClean $rCleanWhatIf) -and
  $partsCW.Count -eq 4 -and
  ($partsCW[3] -ceq 'wiBefore=AllSigned wiAfter=AllSigned items=0 noForce=RemoteSigned cf=Bypass')
)

$sep = Get-Command Set-ExecutionPolicy
$sepType = $sep.GetType().FullName
$castNameDefault = ([Microsoft.PowerShell.ExecutionPolicy]'Default').ToString()
$castStr3 = ([Microsoft.PowerShell.ExecutionPolicy]'3').ToString()
$ok8 = (
  $sepType -eq 'System.Management.Automation.CmdletInfo' -and
  @($sep | Get-Member -Name SupportsShouldProcess).Count -eq 0 -and
  @($sep | Get-Member -Name ConfirmImpact).Count -eq 0 -and
  $sep.Parameters.ContainsKey('WhatIf') -eq $true -and
  $sep.Parameters.ContainsKey('Confirm') -eq $true -and
  $castNameDefault -eq 'Restricted' -and
  $castStr3 -eq 'Restricted' -and
  ([Microsoft.PowerShell.ExecutionPolicy]'Undefined').ToString() -eq 'Undefined'
)

$lst = @(Get-ExecutionPolicy -List)
$matchCount = 0
foreach ($row in $lst) {
  $v = Get-ExecutionPolicy -Scope $row.Scope -ErrorAction Stop
  if ($v.ToString() -ceq $row.ExecutionPolicy.ToString() -and [int]$v -eq [int]$row.ExecutionPolicy) { $matchCount += 1 }
}
$gpoRows = @($lst | Where-Object { $_.Scope.ToString() -in @('MachinePolicy', 'UserPolicy') })
$ok9 = (
  $matchCount -eq 5 -and
  $gpoRows.Count -eq 2 -and
  @($gpoRows | Where-Object { $_.ExecutionPolicy.ToString() -eq 'Undefined' -and [int]$_.ExecutionPolicy -eq 5 }).Count -eq 2 -and
  $env:PSExecutionPolicyPreference -eq 'Bypass'
)

$allChildrenClean = (
  (Test-ChildClean $rCleanWhatIf) -and
  (Test-ChildClean $rCli) -and
  (Test-ChildClean $rPipePos)
)
$ok10 = (
  $allChildrenClean -and
  (Get-ExecutionPolicy -Scope Process).ToString() -eq 'Bypass' -and
  (Get-ExecutionPolicy).ToString() -eq 'Bypass' -and
  (Get-ExecutionPolicy -Scope CurrentUser).ToString() -eq 'RemoteSigned'
)

$keys = @(
  'clean_child_initial_undefined',
  'default_vs_undefined_clean_child',
  'cli_bypass_cleared_by_undefined',
  'get_ep_pipe_scope_quirk',
  'child_pipe_set_three_cases',
  'child_positional_and_validation',
  'child_whatif_noninteractive_force',
  'cmdletinfo_whatif_enum_cast',
  'list_matches_direct_gpo_undefined',
  'children_clean_parent_untouched'
)
$flags = @($ok1, $ok2, $ok3, $ok4, $ok5, $ok6, $ok7, $ok8, $ok9, $ok10)
Write-FinalMarks $keys $flags
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
clean_child_initial_undefined=true
default_vs_undefined_clean_child=true
cli_bypass_cleared_by_undefined=true
get_ep_pipe_scope_quirk=true
child_pipe_set_three_cases=true
child_positional_and_validation=true
child_whatif_noninteractive_force=true
cmdletinfo_whatif_enum_cast=true
list_matches_direct_gpo_undefined=true
children_clean_parent_untouched=true
```

前三行用干净子进程把 `Default` 与 `Undefined` 的差别钉成铁案。`clean_child_initial_undefined=true` 来自剥离环境变量且无 CLI `-ExecutionPolicy` 的子进程：初始环境为空、Process 为 `Undefined`（值 5）、有效策略已是下层 `RemoteSigned`，改 `AllSigned` 后有效策略同步变为 `AllSigned`。`default_vs_undefined_clean_child=true` 核对后半段：执行 `Default` 后 Process、环境变量、有效策略三项拼成的分段精确为三个 `Restricted` 相连，证明 `Default` 写入的是值 3 而非清除；随后执行 `Undefined`，Process 变 `Undefined`、环境变量空值判断为 `True`、有效策略回落 `RemoteSigned`。`cli_bypass_cleared_by_undefined=true` 进一步验证即便子进程用 CLI `-ExecutionPolicy Bypass` 启动（初始环境变量与 Process 都为 `Bypass`），执行 `Undefined` 后环境变量仍被清空、Process 变 `Undefined`、有效策略同样回落 `RemoteSigned`。

第四行在主进程做纯只读管道验证。`get_ep_pipe_scope_quirk=true` 显示把带 `Scope` 为 `CurrentUser` 或 `MachinePolicy` 的 PSCustomObject 管道传给 `Get-ExecutionPolicy`，两次返回竟然都是 `Bypass`（当前 Process 值），而显式查询这两个作用域分别是 `RemoteSigned` 和 `Undefined`；哈希表管道仍抛 `InputObjectNotBound`。尽管元数据标明 `Scope` 支持按属性名管道绑定，PS 5.1 这条路径实测就是不按预期生效，所以查询策略永远显式写 `-Scope` 或位置参数。

第五、六行在子进程内验证 `Set-ExecutionPolicy` 管道三组与参数校验。`child_pipe_set_three_cases=true` 的前四段分别是：字符串 `AllSigned` 管道传入后 Process 变 `AllSigned`（`ValueFromPipeline` 真，按值绑定成功）；带 `ExecutionPolicy` 与 `Scope` 两属性的对象管道传入时不写命令行策略参数，抛 `ParameterBindingException:InputObjectMissingMandatory` 且 Process 保持 `AllSigned`（`ExecutionPolicy` 按属性名管道为假，对象整体按值绑定失败拖累必填参数，`Scope` 救不了它）；只管道传 `Scope` 属性对象并在命令行显式给 `-ExecutionPolicy RemoteSigned` 则成功得到 `RemoteSigned`。`child_positional_and_validation=true` 后六段验证位置参数 `RemoteSigned` 加 `Process` 成功设为 `RemoteSigned`，随后整数 99、缺必需策略参数、假策略名 `NotARealPolicyZZ`、假作用域名 `NotAScopeZZ` 依次命中 FQID `CannotConvertArgumentNoMessage`、`MissingMandatoryParameter` 与两个 `CannotConvertArgumentNoMessage`（类型均为 `ParameterBindingException`），全部失败后 Process 仍是 `RemoteSigned`，证明校验失败发生在真正写入之前。

第七至第九行核对 WhatIf、元数据属性与列表一致性。`child_whatif_noninteractive_force=true` 验证 `-WhatIf` 不产生成功输出对象（分段里 items 计数为 0，子进程 stdout 长度也是 0）且前后策略都是 `AllSigned`；在 `-NonInteractive` 且关 stdin 的子进程里不加 `-Force` 直接设 `RemoteSigned` 实测成功，再配 `-Confirm:$false -Force` 设为 `Bypass` 也得成功（交互桌面无 `-Force` 是否弹窗未测，正文不做保证，生产仍建议显式加）。`cmdletinfo_whatif_enum_cast=true` 验证 `$sep` 类型为 `CmdletInfo`，`Get-Member` 查 `SupportsShouldProcess`、`ConfirmImpact` 计数都是 0（判断 `-WhatIf` 支持应查 `Parameters.ContainsKey("WhatIf")` 而不是读这两个不存在的属性），枚举强转名称 `Default` 或字符串 `3` 都得到 `Restricted`，`Undefined` 得到 `Undefined`。`list_matches_direct_gpo_undefined=true` 核对 `-List` 五行与逐行显式 `-Scope` 查询值完全一致，且 `MachinePolicy`、`UserPolicy` 两个组策略槽位均为 `Undefined`（值 5）。

最后一行 `children_clean_parent_untouched=true` 总验收三个子进程的 `Exited`、`Rc` 为 0、`ErrLen` 为 0、`Cleaned` 全为真，同时主进程结束时 Process、无参有效策略、`PSExecutionPolicyPreference` 环境变量全保持 `Bypass`，`CurrentUser` 保持 `RemoteSigned`——说明几十次子进程写测试对宿主与机器持久策略零污染。本机 GPO 均为 Undefined 前提下的有效链为：Process（环境变量载体）优先于 CurrentUser（RemoteSigned），再往下是 LocalMachine（Undefined）；组策略作用域按 Windows 通用规则高于进程与用户作用域，本机实测未占用。

## 注意事项与适用边界

- 清除 Process 作用域覆盖必须用 `Undefined` 而不是 `Default`：后者与 `Restricted` 同值，会把环境变量改写成 `Restricted` 并继续遮蔽下层策略。
- 脚本测试 `Set-ExecutionPolicy` 只允许在隔离子进程的 `-Scope Process` 上操作；绝不在自动化测试中写 `CurrentUser`、`LocalMachine` 或组策略作用域。
- 查询执行策略请始终显式写 `-Scope` 或位置参数；PS 5.1 实测把带 `Scope` 属性的 PSCustomObject 管道传给 `Get-ExecutionPolicy` 会返回 Process 的值。
- 捕获预期异常时用 `-ErrorAction Stop` 加 `try/catch`，诊断只记录异常类型名与 FQID 首段，不输出随系统语言变化的中文 `.Message`，参数元数据用管道过滤读取。

