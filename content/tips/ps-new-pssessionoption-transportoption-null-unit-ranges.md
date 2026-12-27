---
title: SessionOption 与 TransportOption 范围实测
slug: ps-new-pssessionoption-transportoption-null-unit-ranges
summary: 实测 PSO 毫秒转 TimeSpan、范围边界与 TransportOption 秒单位全 null 规则。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-08-08'
publishedAt: '2026-08-08'
tags:
- powershell
- remoting
- validaterange
- dotnet
- offline
---

本篇只用本地内存实测 `New-PSSessionOption` 与 `New-PSTransportOption` 的参数元数据、单位转换、`$null` 默认语义、`ValidateRange` 边界与异常 FQID，全程不调用 `New-PSSession` 或 `Invoke-Command` 也不发起任何网络连接。

`New-PSSessionOption` 返回 `PSSessionOption`（完整类型名见表格）：超时参数收 `Int32` **毫秒**，属性是 `TimeSpan`（用 `.TotalMilliseconds` 读回）。`New-PSTransportOption` 的返回类型短名是 `WSManConfigurationOption`，参数名带 `Sec` 后缀、收可空整数**秒**，属性直接读回 `Int32` 秒数而非 `TimeSpan`。

参数名与属性名也有错位：PSO 23 个非通用参数全为非强制、`Position` 为 `-2147483648`，单参数集 `__AllParameterSets` 而 `DefaultParameterSet` 属性实测为 `$null`。默认属性里 `IdleTimeout` 是 `-1` 毫秒哨兵，其余三个超时常量为 `180000`、`60000`、`180000` 毫秒，另有 **6 个**属性默认 `$null`（文化、UI 文化、应用参数、两个尺寸和凭据）。参数 `-MaximumRedirection` 对应属性 `MaximumConnectionRedirectionCount`；Transport 10 个参数全是可空泛型、默认属性全 `$null`。

报错必须分三类看：超 `ValidateRange` 抛 `ParameterBindingValidationException`（FQID `ParameterArgumentValidationError`）；超 `Int32` 上界或枚举名不合法抛 `ParameterBindingException`（FQID `CannotConvertArgumentNoMessage`）；合法枚举名触发内部业务限制的（如代理认证传 `Kerberos`，7 个枚举值里只放行 `Basic`、`Negotiate`、`Digest`）抛 `ArgumentException`（FQID `System.ArgumentException`）。范围上 `IdleTimeout` 允许 `-1` 而其他 PSO 超时下界是 `0`，Transport 的 `IdleTimeoutSec` 是 `60..2147483`、`MaxConcurrentUsers` 是 `1..100`。进阶还会看到：PSO 属性可直写绕过范围校验，Transport 属性全只读。

## 操作与核心参数

`coreCode` 纯内存构造对象并用 `Err-Tag` 捕获预期错误，只取异常类型名与 FQID 首段，用显式 LF 输出纯 ASCII。前六行对照默认与显式传参：默认 `IdleTimeout` 为 `-1` 毫秒、`OpenTimeout` 为 `180000`，传 `45000` 后读回 `45000`；`-MaximumRedirection 11` 落到 `MaximumConnectionRedirectionCount`（短名属性不存在），`Culture` 变 `CultureInfo`、`ApplicationArguments` 变 `PSPrimitiveDictionary` 且读出 `acme`。

后九行对照三层报错与 Transport 特性：`IdleTimeout` 的 `-1` 为 `OK`、`-2` 报 `ParameterArgumentValidationError`；`OpenTimeout -1` 被拒而 `MaximumRedirection -1` 放行；超 `Int32` 与坏枚举名均报 `CannotConvertArgumentNoMessage`。Transport 默认 `10/10` 属性全 `$null`，部分设值时未传项保持 `$null`，`IdleTimeoutSec` 为 `Int32` 秒值 `600`；最后核对 59 拒 60 过与 `MaxConcurrentUsers` 的 101 拒。

```powershell
$ErrorActionPreference = 'Stop'
function Out-Line([string]$s) { [Console]::Out.Write($s + [char]10) }
function Err-Tag([scriptblock]$Action) {
  try { & $Action | Out-Null; return 'OK' }
  catch { return ($_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0])) }
}

$d = New-PSSessionOption
$o = New-PSSessionOption -OpenTimeout 45000 -IdleTimeout 120000 -MaximumRedirection 11 -Culture 'en-US' -ApplicationArguments @{ Tenant = 'acme' }
Out-Line ("pso_timeouts_ms default_idle=" + $d.IdleTimeout.TotalMilliseconds + " open=" + $d.OpenTimeout.TotalMilliseconds + " explicit_open=" + $o.OpenTimeout.TotalMilliseconds)
Out-Line ("param_vs_prop redirect_prop=" + $o.MaximumConnectionRedirectionCount + " has_param_named_prop=" + ($null -ne $o.PSObject.Properties['MaximumRedirection']))
Out-Line ("pso_types culture=" + $o.Culture.GetType().Name + " name=" + $o.Culture.Name + " appargs=" + $o.ApplicationArguments.GetType().Name + " tenant=" + $o.ApplicationArguments['Tenant'])
Out-Line ("pso_validate idle_minus1=" + (Err-Tag { New-PSSessionOption -IdleTimeout -1 -ErrorAction Stop }) + " idle_minus2=" + (Err-Tag { New-PSSessionOption -IdleTimeout -2 -ErrorAction Stop }))
Out-Line ("pso_range_diff open_minus1=" + (Err-Tag { New-PSSessionOption -OpenTimeout -1 -ErrorAction Stop }) + " redir_minus1=" + (Err-Tag { New-PSSessionOption -MaximumRedirection -1 -ErrorAction Stop }))
Out-Line ("pso_overflow_and_enum overflow=" + (Err-Tag { New-PSSessionOption -OpenTimeout 2147483648 -ErrorAction Stop }) + " bad_enum=" + (Err-Tag { New-PSSessionOption -OutputBufferingMode 'BadModeZZ' -ErrorAction Stop }))

$t0 = New-PSTransportOption
$tPart = New-PSTransportOption -MaxSessions 50 -IdleTimeoutSec 600
$nullCount = @($t0.PSObject.Properties | Where-Object { $null -eq $_.Value }).Count
Out-Line ("tpt_type=" + $t0.GetType().Name + " null_props=" + $nullCount + "/" + @($t0.PSObject.Properties).Count)
Out-Line ("tpt_partial maxSessions=" + $tPart.MaxSessions + " maxIdle_is_null=" + ($null -eq $tPart.MaxIdleTimeoutSec) + " idleSec=" + $tPart.IdleTimeoutSec + " unit_type=" + $tPart.IdleTimeoutSec.GetType().Name)
Out-Line ("tpt_ranges idle59=" + (Err-Tag { New-PSTransportOption -IdleTimeoutSec 59 -ErrorAction Stop }) + " idle60=" + (Err-Tag { New-PSTransportOption -IdleTimeoutSec 60 -ErrorAction Stop }) + " users101=" + (Err-Tag { New-PSTransportOption -MaxConcurrentUsers 101 -ErrorAction Stop }))
```

| 实测映射、单位与范围 | 参数类型与默认值 | 实测映射、单位与范围 |
|---|---|---|
| `New-PSSessionOption` 参数元数据 | 23 个非通用参数，全部非强制、Position 为 -2147483648 | 单参数集 `__AllParameterSets`；`DefaultParameterSet` 属性值实测为 `$null`（不是空串），参数类型含 `Int32`、`SwitchParameter`、`CultureInfo`、`PSPrimitiveDictionary` 等；实例 FullName 为 System.Management.Automation.Remoting.PSSessionOption |
| PSO 四个 `TimeSpan` 超时属性 | `IdleTimeout` 默认 -1 ms；Open 180000、Cancel 60000、Operation 180000 ms | 参数收毫秒 `Int32` 转 `TimeSpan` 属性；`IdleTimeout` 的 `ValidateRange` 是 -1..2147483647，其余三个是 0..2147483647 |
| `-MaximumRedirection` 参数 | `Int32`，默认对象属性 `MaximumConnectionRedirectionCount` 为 5 | 属性名比参数名长：传 `-MaximumRedirection 11` 后读 `MaximumConnectionRedirectionCount` 得 11；无 `ValidateRange`，传 -1 也允许 |
| PSO 尺寸上限与 `MaxConnectionRetryCount` | 两个尺寸属性默认 `$null`，重试次数默认 `0` | 尺寸设值后读回类型是 `Int32`（如 8192、16384），且无 `ValidateRange` 传 -1 通过；重试范围 0..2147483647（0 允许、-1 拒绝） |
| PSO 枚举与代理认证 | `OutputBufferingMode` 默认 None，`ProxyAccessType` 默认 None，`ProxyAuthentication` 默认 Negotiate | OBM 名 None/Drop/Block；`ProxyAuthentication` 枚举虽有 7 个名字，参数仅放行 Basic、Negotiate、Digest，传 Kerberos 等合法枚举名抛 `ArgumentException` |
| `-Culture`、`-UICulture`、`-ApplicationArguments` | 默认全 `$null` | 字符串自动转 `CultureInfo` 可读 `.Name`；哈希表转 `PSPrimitiveDictionary`（Count 与按键索引可读，默认 Object 类型字符串 FullName 见正文） |
| `New-PSTransportOption` 参数与默认值 | 10 个参数短名均为 `Nullable` 泛型形式（带反引号加 1），全部可空且非强制 | 默认 10 个属性全 `$null`；部分设值时未传属性保持 `$null` 不变成 0；返回类型为 `WSManConfigurationOption`；完整类型名 Microsoft.PowerShell.Commands.WSManConfigurationOption |
| Transport 时间秒参数 | 参数名以 `Sec` 结尾；`ProcessIdleTimeoutSec` 范围 0..1209600，两个 Idle 范围 60..2147483 | 单位是**秒**不是毫秒，设值后读回 `Int32` 秒数（非 `TimeSpan`）；`IdleTimeoutSec` 59 拒 60 过 2147483 过 2147484 拒，`-1` 也拒 |
| Transport 并发与内存范围 | `MaxConcurrentUsers` 1..100，`MaxMemoryPerSessionMB` 5..2147483647，其余四个计数参数 1..2147483647 | `MaxConcurrentUsers` 0 拒 100 过 101 拒；内存 4 拒 5 过；四个计数参数 0 全拒（1 合法）；`OutputBufferingMode` 参数无 `ValidateRange` |

## 离线生成远程会话与 WSMan 配置选项模板

设想你在做一个「远程执行参数预检器」：用户提交超时、并发、重定向和接收尺寸配置，你的代码在真正发起远程命令前先于本地构造 `PSSessionOption` 和传输选项对象，核对默认值、类型与范围——全程不创建会话、不连网络，离线 CI 也能跑。头号坑是单位：PSO 超时参数收毫秒整数（45 秒传 45000），读属性用 `.TotalMilliseconds`；Transport 的 `*Sec` 参数收秒整数（如 600），属性直接是 `Int32` 的 `600`。

第二类坑是把「未设置」写成 `0` 或 `-1`。PSO 里 `IdleTimeout` 的 `-1` 合法，但 `OpenTimeout` 等其余超时 `-1` 被拒；`MaximumRedirection` 和两个尺寸上限没有 `ValidateRange`，传 `-1` 也能过，不能凭经验一刀切禁负数。Transport 更依赖 `$null`：默认十项全 `$null` 表示不覆盖目标端默认；传 `0` 给 `MaxSessions` 等范围 `1..2147483647` 的计数参数会直接报错，想不限某项空闲超时也绝不能传 `-1`（最小 60），正确做法是**不传该参数**保持 `$null`。`ProcessIdleTimeoutSec` 是例外，范围 `0..1209600`（14 天）允许显式 `0`，读回的是 `Int32` 零而非 `$null`。

第三类坑在枚举、属性名与后续修改方式。捕获参数错误请加 `-ErrorAction Stop` 进 `try/catch`，按 FQID 分类提示用户：参数越界、类型转换失败、还是代理认证不支持所选机制。读重定向属性记得用长名字 `MaximumConnectionRedirectionCount`；统计属性数用 `@($o.PSObject.Properties).Count`，避免 PS 5.1 直接取 `.Count` 触发成员枚举拼出一串 `1`。预检通过后若还要改对象：PSO 属性可直接写但会绕过 `ValidateRange`，且整数赋 `TimeSpan` 属性会按 ticks 而非毫秒换算（务必用 `[TimeSpan]::FromMilliseconds`）；Transport 属性全只读，改配置只能重新调用 `New-PSTransportOption`。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
function Out-Line([string]$s) { [Console]::Out.WriteLine($s) }

$commonNames = @('Verbose','Debug','ErrorAction','WarningAction','InformationAction','ErrorVariable','WarningVariable','InformationVariable','OutVariable','OutBuffer','PipelineVariable')

function Get-NonCommon($Cmd) {
  return @($Cmd.ParameterSets[0].Parameters | Where-Object { $commonNames -notcontains $_.Name })
}

function Get-Param($Cmd, [string]$Name) {
  $ps = @($Cmd.ParameterSets[0].Parameters | Where-Object { $_.Name -eq $Name })
  return $ps[0]
}

function Get-ErrTag([scriptblock]$Action) {
  try { & $Action | Out-Null; return 'OK' }
  catch { return ($_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0])) }
}

$valFqid = 'ParameterBindingValidationException:ParameterArgumentValidationError'
$convFqid = 'ParameterBindingException:CannotConvertArgumentNoMessage'

$cmdPso = Get-Command New-PSSessionOption
$ncPso = Get-NonCommon $cmdPso
$badPosPso = @($ncPso | Where-Object { $_.Position -ne -2147483648 -or $_.IsMandatory -ne $false }).Count
$ok1 = (
  $cmdPso.ParameterSets.Count -eq 1 -and $cmdPso.ParameterSets[0].Name -eq '__AllParameterSets' -and
  ($null -eq $cmdPso.DefaultParameterSet) -and $ncPso.Count -eq 23 -and $badPosPso -eq 0 -and
  (Get-Param $cmdPso 'IdleTimeout').ParameterType.Name -eq 'Int32' -and
  (Get-Param $cmdPso 'Culture').ParameterType.Name -eq 'CultureInfo' -and
  (Get-Param $cmdPso 'ApplicationArguments').ParameterType.Name -eq 'PSPrimitiveDictionary' -and
  (Get-Param $cmdPso 'ProxyCredential').ParameterType.Name -eq 'PSCredential' -and
  (Get-Param $cmdPso 'IncludePortInSPN').ParameterType.Name -eq 'SwitchParameter' -and
  (Get-Param $cmdPso 'OutputBufferingMode').ParameterType.Name -eq 'OutputBufferingMode' -and
  (Get-Param $cmdPso 'ProxyAuthentication').ParameterType.Name -eq 'AuthenticationMechanism' -and
  (Get-Param $cmdPso 'ProxyAccessType').ParameterType.Name -eq 'ProxyAccessType'
)

$o = New-PSSessionOption
$ok2 = (
  $o.GetType().FullName -eq 'System.Management.Automation.Remoting.PSSessionOption' -and
  @($o.PSObject.Properties).Count -eq 23 -and
  $o.IdleTimeout.GetType().Name -eq 'TimeSpan' -and $o.OpenTimeout.GetType().Name -eq 'TimeSpan' -and
  $o.CancelTimeout.GetType().Name -eq 'TimeSpan' -and $o.OperationTimeout.GetType().Name -eq 'TimeSpan' -and
  $o.IdleTimeout.TotalMilliseconds -eq -1 -and $o.OpenTimeout.TotalMilliseconds -eq 180000 -and
  $o.CancelTimeout.TotalMilliseconds -eq 60000 -and $o.OperationTimeout.TotalMilliseconds -eq 180000
)

$nullProps = @('Culture','UICulture','ApplicationArguments','MaximumReceivedDataSizePerCommand','MaximumReceivedObjectSize','ProxyCredential')
$nonNullCount = @($nullProps | Where-Object { $null -ne $o.$_ }).Count
$boolProps = @('IncludePortInSPN','NoCompression','NoEncryption','NoMachineProfile','SkipCACheck','SkipCNCheck','SkipRevocationCheck','UseUTF16')
$badBoolCount = @($boolProps | Where-Object { $o.$_ -ne $false -or $o.$_.GetType().Name -ne 'Boolean' }).Count
$obmNames = [Enum]::GetNames($o.OutputBufferingMode.GetType()) -join ','
$patNames = [Enum]::GetNames($o.ProxyAccessType.GetType()) -join ','
$paCount = ([Enum]::GetNames($o.ProxyAuthentication.GetType())).Count
$ok3 = (
  $nonNullCount -eq 0 -and $badBoolCount -eq 0 -and
  $o.MaxConnectionRetryCount -eq 0 -and $o.MaximumConnectionRedirectionCount -eq 5 -and
  $o.OutputBufferingMode.ToString() -eq 'None' -and $o.ProxyAccessType.ToString() -eq 'None' -and
  $o.ProxyAuthentication.ToString() -eq 'Negotiate' -and
  $obmNames -eq 'None,Drop,Block' -and
  $patNames -eq 'None,IEConfig,WinHttpConfig,AutoDetect,NoProxyServer' -and
  $paCount -eq 7
)

$o2 = New-PSSessionOption -OpenTimeout 45000 -IdleTimeout 120000 -CancelTimeout 9000 -OperationTimeout 60000 -MaximumRedirection 11 -MaxConnectionRetryCount 7 -NoMachineProfile -SkipCACheck -UseUTF16 -Culture 'en-US' -UICulture 'fr-FR' -MaximumReceivedDataSizePerCommand 8192 -MaximumReceivedObjectSize 16384 -OutputBufferingMode 'Block' -ApplicationArguments @{ Tenant = 'acme'; Limit = 5 }
$ok4 = (
  $o2.OpenTimeout.TotalMilliseconds -eq 45000 -and $o2.OpenTimeout.GetType().Name -eq 'TimeSpan' -and
  $o2.IdleTimeout.TotalMilliseconds -eq 120000 -and $o2.CancelTimeout.TotalMilliseconds -eq 9000 -and
  $o2.OperationTimeout.TotalMilliseconds -eq 60000 -and
  $o2.MaximumConnectionRedirectionCount -eq 11 -and $o2.MaxConnectionRetryCount -eq 7 -and
  ($null -eq $o2.PSObject.Properties['MaximumRedirection'])
)

$ok5 = (
  $o2.Culture.GetType().Name -eq 'CultureInfo' -and $o2.Culture.Name -eq 'en-US' -and
  $o2.UICulture.GetType().Name -eq 'CultureInfo' -and $o2.UICulture.Name -eq 'fr-FR' -and
  $o2.NoMachineProfile -eq $true -and $o2.SkipCACheck -eq $true -and $o2.UseUTF16 -eq $true -and
  $o2.MaximumReceivedDataSizePerCommand -eq 8192 -and $o2.MaximumReceivedDataSizePerCommand.GetType().Name -eq 'Int32' -and
  $o2.MaximumReceivedObjectSize -eq 16384 -and $o2.MaximumReceivedObjectSize.GetType().Name -eq 'Int32' -and
  $o2.OutputBufferingMode.ToString() -eq 'Block' -and $o2.OutputBufferingMode.GetType().Name -eq 'OutputBufferingMode' -and
  $o2.ApplicationArguments.GetType().FullName -eq 'System.Management.Automation.PSPrimitiveDictionary' -and
  $o2.ApplicationArguments.Count -eq 2 -and $o2.ApplicationArguments['Tenant'] -eq 'acme' -and $o2.ApplicationArguments['Limit'] -eq 5
)

$idleMinusOne = New-PSSessionOption -IdleTimeout -1 -ErrorAction Stop
$openZero = New-PSSessionOption -OpenTimeout 0 -ErrorAction Stop
$ok6 = (
  $idleMinusOne.IdleTimeout.TotalMilliseconds -eq -1 -and $openZero.OpenTimeout.TotalMilliseconds -eq 0 -and
  (Get-ErrTag { New-PSSessionOption -IdleTimeout -2 -ErrorAction Stop }) -eq $valFqid -and
  (Get-ErrTag { New-PSSessionOption -OpenTimeout -1 -ErrorAction Stop }) -eq $valFqid -and
  (Get-ErrTag { New-PSSessionOption -CancelTimeout -1 -ErrorAction Stop }) -eq $valFqid -and
  (Get-ErrTag { New-PSSessionOption -OperationTimeout -1 -ErrorAction Stop }) -eq $valFqid -and
  (Get-ErrTag { New-PSSessionOption -MaxConnectionRetryCount -1 -ErrorAction Stop }) -eq $valFqid
)

$negRedir = New-PSSessionOption -MaximumRedirection -1 -ErrorAction Stop
$negRecvCmd = New-PSSessionOption -MaximumReceivedDataSizePerCommand -1 -ErrorAction Stop
$negRecvObj = New-PSSessionOption -MaximumReceivedObjectSize -1 -ErrorAction Stop
$maxOpen = New-PSSessionOption -OpenTimeout 2147483647 -ErrorAction Stop
$ok7 = (
  $negRedir.MaximumConnectionRedirectionCount -eq -1 -and
  $negRecvCmd.MaximumReceivedDataSizePerCommand -eq -1 -and
  $negRecvObj.MaximumReceivedObjectSize -eq -1 -and
  $maxOpen.OpenTimeout.TotalMilliseconds -eq 2147483647 -and
  (Get-ErrTag { New-PSSessionOption -OpenTimeout 2147483648 -ErrorAction Stop }) -eq $convFqid -and
  (Get-ErrTag { New-PSSessionOption -OutputBufferingMode 'NotAModeZZ' -ErrorAction Stop }) -eq $convFqid
)

$cmdTpt = Get-Command New-PSTransportOption
$ncTpt = Get-NonCommon $cmdTpt
$nonNullableTpt = @($ncTpt | Where-Object { $_.ParameterType.Name -ne 'Nullable`1' -or $_.Position -ne -2147483648 -or $_.IsMandatory -ne $false }).Count
$t0 = New-PSTransportOption
$tProps = @($t0.PSObject.Properties.Name | Sort-Object)
$tNotNull = @($tProps | Where-Object { $null -ne $t0.$_ }).Count
$ok8 = (
  $ncTpt.Count -eq 10 -and $nonNullableTpt -eq 0 -and $cmdTpt.ParameterSets.Count -eq 1 -and
  $cmdTpt.ParameterSets[0].Name -eq '__AllParameterSets' -and ($null -eq $cmdTpt.DefaultParameterSet) -and
  $t0.GetType().FullName -eq 'Microsoft.PowerShell.Commands.WSManConfigurationOption' -and
  $tProps.Count -eq 10 -and $tNotNull -eq 0 -and
  (($tProps -join ',') -eq 'IdleTimeoutSec,MaxConcurrentCommandsPerSession,MaxConcurrentUsers,MaxIdleTimeoutSec,MaxMemoryPerSessionMB,MaxProcessesPerSession,MaxSessions,MaxSessionsPerUser,OutputBufferingMode,ProcessIdleTimeoutSec')
)

$t1 = New-PSTransportOption -IdleTimeoutSec 120 -MaxIdleTimeoutSec 600 -ProcessIdleTimeoutSec 300 -MaxSessions 20 -MaxConcurrentCommandsPerSession 8 -MaxSessionsPerUser 4 -MaxMemoryPerSessionMB 512 -MaxProcessesPerSession 3 -MaxConcurrentUsers 6 -OutputBufferingMode 'Block'
$tPart = New-PSTransportOption -MaxSessions 50
$ok9 = (
  $t1.IdleTimeoutSec -eq 120 -and $t1.MaxIdleTimeoutSec -eq 600 -and $t1.ProcessIdleTimeoutSec -eq 300 -and
  $t1.MaxSessions -eq 20 -and $t1.MaxConcurrentCommandsPerSession -eq 8 -and $t1.MaxSessionsPerUser -eq 4 -and
  $t1.MaxMemoryPerSessionMB -eq 512 -and $t1.MaxProcessesPerSession -eq 3 -and $t1.MaxConcurrentUsers -eq 6 -and
  $t1.MaxIdleTimeoutSec.GetType().Name -eq 'Int32' -and $t1.IdleTimeoutSec.GetType().Name -eq 'Int32' -and
  $t1.OutputBufferingMode.ToString() -eq 'Block' -and $t1.OutputBufferingMode.GetType().Name -eq 'OutputBufferingMode' -and
  $tPart.MaxSessions -eq 50 -and ($null -eq $tPart.MaxIdleTimeoutSec) -and ($null -eq $tPart.OutputBufferingMode)
)

$ok10 = (
  (Get-ErrTag { New-PSTransportOption -IdleTimeoutSec 59 -ErrorAction Stop }) -eq $valFqid -and
  (Get-ErrTag { New-PSTransportOption -IdleTimeoutSec 60 -ErrorAction Stop }) -eq 'OK' -and
  (Get-ErrTag { New-PSTransportOption -IdleTimeoutSec 2147483 -ErrorAction Stop }) -eq 'OK' -and
  (Get-ErrTag { New-PSTransportOption -IdleTimeoutSec 2147484 -ErrorAction Stop }) -eq $valFqid -and
  (Get-ErrTag { New-PSTransportOption -MaxIdleTimeoutSec -1 -ErrorAction Stop }) -eq $valFqid -and
  (Get-ErrTag { New-PSTransportOption -MaxConcurrentUsers 0 -ErrorAction Stop }) -eq $valFqid -and
  (Get-ErrTag { New-PSTransportOption -MaxConcurrentUsers 100 -ErrorAction Stop }) -eq 'OK' -and
  (Get-ErrTag { New-PSTransportOption -MaxConcurrentUsers 101 -ErrorAction Stop }) -eq $valFqid -and
  (Get-ErrTag { New-PSTransportOption -MaxSessions 0 -ErrorAction Stop }) -eq $valFqid
)

$pairs = @(
  @('pso_metadata_param_count_and_types', $ok1),
  @('pso_default_timeout_timespan_values', $ok2),
  @('pso_default_nulls_enums_bools', $ok3),
  @('pso_explicit_ms_and_redirect_mapping', $ok4),
  @('pso_explicit_culture_flags_appargs', $ok5),
  @('pso_timeout_validate_range_edges', $ok6),
  @('pso_unbounded_and_overflow_fqids', $ok7),
  @('transport_metadata_nullable_and_null_props', $ok8),
  @('transport_seconds_values_and_partial_null', $ok9),
  @('transport_idle_users_range_edges', $ok10)
)
$bad = @($pairs | Where-Object { -not $_[1] } | ForEach-Object { $_[0] })
if ($bad.Count -gt 0 -or $pairs.Count -ne 10) {
  [Console]::Error.WriteLine('FAILED: ' + ($bad -join ','))
  exit 1
}
foreach ($p in $pairs) { Out-Line ($p[0] + '=true') }
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
pso_metadata_param_count_and_types=true
pso_default_timeout_timespan_values=true
pso_default_nulls_enums_bools=true
pso_explicit_ms_and_redirect_mapping=true
pso_explicit_culture_flags_appargs=true
pso_timeout_validate_range_edges=true
pso_unbounded_and_overflow_fqids=true
transport_metadata_nullable_and_null_props=true
transport_seconds_values_and_partial_null=true
transport_idle_users_range_edges=true
```

![SessionOption 与 TransportOption 范围实测 终端实测输出截图](/images/ps-new-pssessionoption-transportoption-null-unit-ranges-output.png)

前三项 `pso_metadata_param_count_and_types=true`、`pso_default_timeout_timespan_values=true`、`pso_default_nulls_enums_bools=true` 核对元数据与默认值底盘。第一项排除 11 个通用参数后得到 23 个非通用参数，断言单参数集 `__AllParameterSets`、`DefaultParameterSet` 为 `$null`，全部非强制且位置编号为 `-2147483648`，并抽查了超时是 `Int32`、文化是 `CultureInfo`、应用参数是 `PSPrimitiveDictionary`、凭据是 `PSCredential`、开关是 `SwitchParameter` 以及三个枚举各自类型名。第二项确认实例类型 FullName 精确匹配，属性数为 23，四个超时类型都是 `TimeSpan` 且毫秒值依次为 `-1`、`180000`、`60000`、`180000`。第三项确认 **6 个**属性为 `$null`（文化、UI 文化、应用参数、两个尺寸与凭据），重试为 `0`、最大重定向为 `5`，三个枚举默认是 `None`、`None`、`Negotiate`，`OutputBufferingMode` 枚举名只有 `None,Drop,Block`、代理类型 5 个名、认证机制枚举名数量 7，8 个布尔开关类型全为 `Boolean` 且值全 False。

显式映射两项 `pso_explicit_ms_and_redirect_mapping=true` 和 `pso_explicit_culture_flags_appargs=true` 展示单位转换与命名差。`$o2` 一次传入四个超时毫秒值（45000、120000、9000、60000）后，`.TotalMilliseconds` 原值读回且仍是 `TimeSpan`；传 `-MaximumRedirection 11` 后 `MaximumConnectionRedirectionCount` 变为 `11`，而短名 `MaximumRedirection` 属性在 `PSObject.Properties` 里不存在（返回 `$null`），重试次数同名读回 `7`。文化字符串被转成 `CultureInfo` 且 `.Name` 分别为 `'en-US'` 和 `'fr-FR'`，三个开关变 True；接收尺寸传 `8192`/`16384` 后读回类型是解包后的 `'Int32'`（默认 `$null` 时不能调 `GetType()`）；`OutputBufferingMode` 变为 `'Block'` 枚举；`ApplicationArguments` FullName 精确为 `System.Management.Automation.PSPrimitiveDictionary`，`.Count` 为 `2`，按键 `Tenant` 和 `Limit` 分别取到 `'acme'` 和 `5`。

范围与错误分类 `pso_timeout_validate_range_edges=true` 和 `pso_unbounded_and_overflow_fqids=true` 对照出参数解析流水线。超时边界项里 `IdleTimeout` 传 `-1` 成功且毫秒值为 `-1`、`OpenTimeout` 传 `0` 成功；而 `IdleTimeout` 传 `-2` 以及 Open、Cancel、Operation、重试传 `-1` 全部落入 `ParameterBindingValidationException:ParameterArgumentValidationError`。无界项里 `-MaximumRedirection -1`、`-MaximumReceivedDataSizePerCommand -1`、`-MaximumReceivedObjectSize -1` 都构造成功并把属性设为 `-1`，因为这三项没有 `ValidateRange`；`OpenTimeout` 传最大值 `2147483647` 正常，传 `2147483648` 和枚举 `'NotAModeZZ'` 则统一变成 `ParameterBindingException:CannotConvertArgumentNoMessage`。可见 binder 先做类型与枚举转换（失败报 CannotConvert），再检查 `ValidateRange`（越界报 ValidationError）。

Transport 三项 `transport_metadata_nullable_and_null_props=true`、`transport_seconds_values_and_partial_null=true`、`transport_idle_users_range_edges=true` 覆盖可空元数据与边界。第一项确认 10 个参数 `ParameterType.Name` 都是 `Nullable` 泛型短名（含反引号加 1）、非强制且位置为最小整数，实例 FullName 为 `Microsoft.PowerShell.Commands.WSManConfigurationOption`，10 个属性排序名拼出的 CSV 与全表一字不差且值全为 `$null`。第二项全量传参后九个数值属性读回 `120`、`600`、`300`、`20`、`8`、`4`、`512`、`3`、`6` 且类型为 `Int32`，枚举为 `'Block'`；而只传 `MaxSessions 50` 的部分对象未设项保持 `$null`。第三项验证精确闭区间：`IdleTimeoutSec` 59 拒 60 过 2147483 过 2147484 拒，`MaxIdleTimeoutSec` 的 `-1` 也拒，`MaxConcurrentUsers` 0 拒 100 过 101 拒，`MaxSessions` 传 `0` 也拒——所有失败都是同一个 `ParameterArgumentValidationError` 标签。

## 常见报错与排查对照

这张表汇总两个选项对象最常见的报错与反常现象。捕获参数错误时统一加 `-ErrorAction Stop` 进 `try/catch`，断言只取异常类型名和 `($_.FullyQualifiedErrorId -split ',')[0]` 首段，避免绑定中文 `.Message`。同时分清「参数绑定报错」与「直接改属性报错」，两者异常类型和 FQID 完全不同。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `ParameterBindingException` FQID `CannotConvertArgumentNoMessage` | 传入数值超过 `Int32` 上限（如 2147483648）或字符串不是合法枚举名 | 把超时毫秒值控制在 0..2147483647；枚举名用 `[Enum]::GetNames` 先核对合法拼写 |
| `ParameterBindingValidationException` FQID `ParameterArgumentValidationError` | 参数值在 `Int32` 内但超出该参数的 `ValidateRange`（如 OpenTimeout 为 -1 或 IdleTimeoutSec 为 59） | 对照 `Get-VrText` 元数据查具体参数上下界；想不设限制时用参数默认值（如 Transport 不传保持 null）而非传 -1 |
| `ArgumentException` FQID `System.ArgumentException`（Kerberos 报错） | `-ProxyAuthentication` 传了枚举里存在但代理认证不支持的值（如 Kerberos、Credssp、Default） | 代理身份验证只从 Basic、Negotiate、Digest 三个中挑选；默认 Negotiate 适合大多数场景 |
| 读 `$o.MaximumRedirection` 得到 `$null` 或判断属性不存在 | 参数名是 MaximumRedirection，但 PSO 实例属性名叫 `MaximumConnectionRedirectionCount` | 从参数映射到属性值时改用 `MaximumConnectionRedirectionCount` 读取，不要按参数名拼属性 |
| 超时值差 1000 倍或误读成 `.TotalSeconds` | 把 PSO 参数当秒传，或把 Transport 的秒整数误当毫秒或 TimeSpan | PSO 超时参数传毫秒并用 `.TotalMilliseconds` 读；Transport 的 `*Sec` 参数直接按秒整数读写 |
| 统计 `$o.PSObject.Properties.Count` 拼出一串 `1 1 1...` | PowerShell 5.1 对 `PSObject.Properties` 直接取 `.Count` 触发成员枚举返回每个属性的计数 | 先用 `@($o.PSObject.Properties)` 包成数组再取 `.Count`，确保得到准确的 23 或 10 |
| 给 Transport 选项属性赋值报 `PropertyAssignmentException` | `WSManConfigurationOption` 的属性全部只读（`IsSettable` 为 False），直接赋值抛 RuntimeException 内包 SetValueException | 不要改已有 Transport 对象属性，按需要修改的参数重新调用 `New-PSTransportOption` 构造新实例 |
| 给 PSO 的 `TimeSpan` 属性直接赋整数后毫秒值差几千倍 | PowerShell 语言把整数强转 `TimeSpan` 时按 ticks（100 纳秒）换算而非毫秒，如赋 5000 只有 0.5 ms | 直接改属性时用 `[TimeSpan]::FromMilliseconds(...)` 显式构造；参数阶段则传毫秒整数走参数类型转换 |

## 参数范围元数据反查、属性直写绕过与枚举三层校验进阶

进阶脚本从 `ParameterInfo.Attributes` 直接读取 `ValidateRangeAttribute` 的 `MinRange` 和 `MaxRange`，核对 PSO 五个、Transport 九个范围参数的精确元数据与无范围参数名单，并计算 23 个参数名和对象属性名的精确集合差（只差 `MaximumRedirection` 一个）。随后实测绕过参数绑定的两条路：PSO 属性直接赋值绕过 `ValidateRange` 并附带整数转 `TimeSpan` 的 ticks 陷阱；Transport 属性只读赋值触发 `RuntimeException` 包裹 `SetValueException`。

随后补齐 `ProcessIdleTimeoutSec` 显式 `0` 与 `1209600` 上限、内存参数的 `Int32` 溢出归类、四个计数参数 `0` 拒 `1` 过及枚举解包类型，实测代理认证 7 个枚举名仅 3 个放行，再用 30 轮循环验证实例独立、默认值不串扰，最后收束 `-1` 哨兵与 `$null` 哨兵的区别。

```powershell
$ErrorActionPreference = 'Stop'
function Out-Line([string]$s) { [Console]::Out.WriteLine($s) }

$commonNames = @('Verbose','Debug','ErrorAction','WarningAction','InformationAction','ErrorVariable','WarningVariable','InformationVariable','OutVariable','OutBuffer','PipelineVariable')

function Get-NonCommon($Cmd) {
  return @($Cmd.ParameterSets[0].Parameters | Where-Object { $commonNames -notcontains $_.Name })
}

function Get-Param($Cmd, [string]$Name) {
  $ps = @($Cmd.ParameterSets[0].Parameters | Where-Object { $_.Name -eq $Name })
  return $ps[0]
}

function Get-VrText($ParamMeta) {
  $found = ''
  foreach ($attr in $ParamMeta.Attributes) {
    if ($attr.GetType().Name -eq 'ValidateRangeAttribute') {
      $found = ([string]$attr.MinRange + '..' + [string]$attr.MaxRange)
    }
  }
  return $found
}

function Get-ErrTag([scriptblock]$Action) {
  try { & $Action | Out-Null; return 'OK' }
  catch { return ($_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0])) }
}

$valFqid = 'ParameterBindingValidationException:ParameterArgumentValidationError'
$convFqid = 'ParameterBindingException:CannotConvertArgumentNoMessage'

$cmdPso = Get-Command New-PSSessionOption
$ncPso = Get-NonCommon $cmdPso
$o = New-PSSessionOption
$expectedPsoNames = 'ApplicationArguments,CancelTimeout,Culture,IdleTimeout,IncludePortInSPN,MaxConnectionRetryCount,MaximumReceivedDataSizePerCommand,MaximumReceivedObjectSize,MaximumRedirection,NoCompression,NoEncryption,NoMachineProfile,OpenTimeout,OperationTimeout,OutputBufferingMode,ProxyAccessType,ProxyAuthentication,ProxyCredential,SkipCACheck,SkipCNCheck,SkipRevocationCheck,UICulture,UseUTF16'
$sortedPsoNames = (@($ncPso.Name | Sort-Object) -join ',')
$missingAsProp = @($ncPso.Name | Where-Object { $null -eq $o.PSObject.Properties[$_] })
$ok1 = (
  $sortedPsoNames -eq $expectedPsoNames -and $missingAsProp.Count -eq 1 -and
  $missingAsProp[0] -eq 'MaximumRedirection' -and
  ($null -ne $o.PSObject.Properties['MaximumConnectionRedirectionCount']) -and
  (Get-VrText (Get-Param $cmdPso 'MaximumRedirection')) -eq '' -and
  (Get-VrText (Get-Param $cmdPso 'MaximumReceivedDataSizePerCommand')) -eq '' -and
  (Get-VrText (Get-Param $cmdPso 'MaximumReceivedObjectSize')) -eq ''
)

$idleMaxObj = New-PSSessionOption -IdleTimeout 2147483647 -ErrorAction Stop
$idleZeroObj = New-PSSessionOption -IdleTimeout 0 -ErrorAction Stop
$ok2 = (
  (Get-VrText (Get-Param $cmdPso 'IdleTimeout')) -eq '-1..2147483647' -and
  (Get-VrText (Get-Param $cmdPso 'OpenTimeout')) -eq '0..2147483647' -and
  (Get-VrText (Get-Param $cmdPso 'CancelTimeout')) -eq '0..2147483647' -and
  (Get-VrText (Get-Param $cmdPso 'OperationTimeout')) -eq '0..2147483647' -and
  (Get-VrText (Get-Param $cmdPso 'MaxConnectionRetryCount')) -eq '0..2147483647' -and
  $idleMaxObj.IdleTimeout.TotalMilliseconds -eq 2147483647 -and
  $idleZeroObj.IdleTimeout.TotalMilliseconds -eq 0 -and
  $idleZeroObj.IdleTimeout.GetType().Name -eq 'TimeSpan'
)

$oMut = New-PSSessionOption
$oFresh = New-PSSessionOption
$notSameRef = -not [object]::ReferenceEquals($oMut, $oFresh)
$oMut.OpenTimeout = [TimeSpan]::FromMilliseconds(-999)
$oMut.MaximumConnectionRedirectionCount = -77
$oMut.MaxConnectionRetryCount = -5
$oMut.IdleTimeout = 5000
$notSettablePso = @($o.PSObject.Properties | Where-Object { -not $_.IsSettable }).Count
$ok3 = (
  $notSameRef -and $notSettablePso -eq 0 -and
  $oMut.OpenTimeout.TotalMilliseconds -eq -999 -and
  $oMut.MaximumConnectionRedirectionCount -eq -77 -and
  $oMut.MaxConnectionRetryCount -eq -5 -and
  ([math]::Abs($oMut.IdleTimeout.TotalMilliseconds - 0.5) -lt 0.000001) -and
  $oFresh.OpenTimeout.TotalMilliseconds -eq 180000 -and
  (Get-ErrTag { New-PSSessionOption -OpenTimeout -999 -ErrorAction Stop }) -eq $valFqid
)

$t0 = New-PSTransportOption
$settableTptCount = @($t0.PSObject.Properties | Where-Object { $_.IsSettable }).Count
$msTypeStr = $t0.PSObject.Properties['MaxSessions'].TypeNameOfValue
$obmParam = Get-Param (Get-Command New-PSTransportOption) 'OutputBufferingMode'
$tReadOnly = $false
try {
  $t0.MaxSessions = 50
} catch {
  $tReadOnly = (
    $_.Exception.GetType().Name -eq 'RuntimeException' -and
    (($_.FullyQualifiedErrorId -split ',')[0]) -eq 'PropertyAssignmentException' -and
    ($null -ne $_.Exception.InnerException) -and
    $_.Exception.InnerException.GetType().Name -eq 'SetValueException' -and
    ($null -eq $t0.MaxSessions)
  )
}
$ok4 = (
  $settableTptCount -eq 0 -and $tReadOnly -and
  $msTypeStr.StartsWith('System.Nullable') -and
  $obmParam.ParameterType.Name -eq 'Nullable`1' -and
  (Get-VrText $obmParam) -eq ''
)

$cmdTpt = Get-Command New-PSTransportOption
$ok5 = (
  (Get-VrText (Get-Param $cmdTpt 'IdleTimeoutSec')) -eq '60..2147483' -and
  (Get-VrText (Get-Param $cmdTpt 'MaxIdleTimeoutSec')) -eq '60..2147483' -and
  (Get-VrText (Get-Param $cmdTpt 'ProcessIdleTimeoutSec')) -eq '0..1209600' -and
  (Get-VrText (Get-Param $cmdTpt 'MaxConcurrentUsers')) -eq '1..100' -and
  (Get-VrText (Get-Param $cmdTpt 'MaxMemoryPerSessionMB')) -eq '5..2147483647' -and
  (Get-VrText (Get-Param $cmdTpt 'MaxSessions')) -eq '1..2147483647' -and
  (Get-VrText (Get-Param $cmdTpt 'MaxSessionsPerUser')) -eq '1..2147483647' -and
  (Get-VrText (Get-Param $cmdTpt 'MaxConcurrentCommandsPerSession')) -eq '1..2147483647' -and
  (Get-VrText (Get-Param $cmdTpt 'MaxProcessesPerSession')) -eq '1..2147483647'
)

$p0 = New-PSTransportOption -ProcessIdleTimeoutSec 0 -ErrorAction Stop
$pMax = New-PSTransportOption -ProcessIdleTimeoutSec 1209600 -ErrorAction Stop
$mMin = New-PSTransportOption -MaxMemoryPerSessionMB 5 -ErrorAction Stop
$mMax = New-PSTransportOption -MaxMemoryPerSessionMB 2147483647 -ErrorAction Stop
$ok6 = (
  $p0.ProcessIdleTimeoutSec -eq 0 -and $p0.ProcessIdleTimeoutSec.GetType().Name -eq 'Int32' -and
  $pMax.ProcessIdleTimeoutSec -eq 1209600 -and $mMin.MaxMemoryPerSessionMB -eq 5 -and
  $mMax.MaxMemoryPerSessionMB -eq 2147483647 -and
  (Get-ErrTag { New-PSTransportOption -ProcessIdleTimeoutSec -1 -ErrorAction Stop }) -eq $valFqid -and
  (Get-ErrTag { New-PSTransportOption -ProcessIdleTimeoutSec 1209601 -ErrorAction Stop }) -eq $valFqid -and
  (Get-ErrTag { New-PSTransportOption -MaxMemoryPerSessionMB 4 -ErrorAction Stop }) -eq $valFqid -and
  (Get-ErrTag { New-PSTransportOption -MaxMemoryPerSessionMB 2147483648 -ErrorAction Stop }) -eq $convFqid
)

$tOneAll = New-PSTransportOption -MaxSessions 1 -MaxSessionsPerUser 1 -MaxConcurrentCommandsPerSession 1 -MaxProcessesPerSession 1 -ErrorAction Stop
$countChecksOk = (
  $tOneAll.MaxSessions -eq 1 -and $tOneAll.MaxSessions.GetType().Name -eq 'Int32' -and
  $tOneAll.MaxSessionsPerUser -eq 1 -and $tOneAll.MaxSessionsPerUser.GetType().Name -eq 'Int32' -and
  $tOneAll.MaxConcurrentCommandsPerSession -eq 1 -and $tOneAll.MaxConcurrentCommandsPerSession.GetType().Name -eq 'Int32' -and
  $tOneAll.MaxProcessesPerSession -eq 1 -and $tOneAll.MaxProcessesPerSession.GetType().Name -eq 'Int32' -and
  (Get-ErrTag { New-PSTransportOption -MaxSessions 0 -ErrorAction Stop }) -eq $valFqid -and
  (Get-ErrTag { New-PSTransportOption -MaxSessionsPerUser 0 -ErrorAction Stop }) -eq $valFqid -and
  (Get-ErrTag { New-PSTransportOption -MaxConcurrentCommandsPerSession 0 -ErrorAction Stop }) -eq $valFqid -and
  (Get-ErrTag { New-PSTransportOption -MaxProcessesPerSession 0 -ErrorAction Stop }) -eq $valFqid
)
$tDrop = New-PSTransportOption -OutputBufferingMode 'Drop' -ErrorAction Stop
$ok7 = (
  $countChecksOk -and $tDrop.OutputBufferingMode.ToString() -eq 'Drop' -and
  $tDrop.OutputBufferingMode.GetType().Name -eq 'OutputBufferingMode' -and
  (Get-ErrTag { New-PSTransportOption -OutputBufferingMode 'NoSuchBufferMode' -ErrorAction Stop }) -eq $convFqid
)

$paNames = [Enum]::GetNames($o.ProxyAuthentication.GetType()) -join ','
$pacc = New-PSSessionOption -ProxyAccessType 'NoProxyServer' -ProxyAuthentication 'Basic' -ErrorAction Stop
$pdig = New-PSSessionOption -ProxyAuthentication 'Digest' -ErrorAction Stop
$patAllOk = $true
foreach ($pv in @('None','IEConfig','WinHttpConfig','AutoDetect','NoProxyServer')) {
  if ((Get-ErrTag { New-PSSessionOption -ProxyAccessType $pv -ErrorAction Stop }) -ne 'OK') { $patAllOk = $false }
}
$authArgFqid = 'ArgumentException:System.ArgumentException'
$ok8 = (
  $paNames -eq 'Default,Basic,Negotiate,NegotiateWithImplicitCredential,Credssp,Digest,Kerberos' -and
  ([Enum]::GetNames($o.ProxyAccessType.GetType()) -join ',') -eq 'None,IEConfig,WinHttpConfig,AutoDetect,NoProxyServer' -and
  $patAllOk -and
  $pacc.ProxyAccessType.ToString() -eq 'NoProxyServer' -and
  $pacc.ProxyAuthentication.ToString() -eq 'Basic' -and
  $pdig.ProxyAuthentication.ToString() -eq 'Digest' -and
  $o.ProxyAuthentication.ToString() -eq 'Negotiate' -and
  (Get-ErrTag { New-PSSessionOption -ProxyAuthentication 'BadMechZZ' -ErrorAction Stop }) -eq $convFqid -and
  (Get-ErrTag { New-PSSessionOption -ProxyAuthentication 'Kerberos' -ErrorAction Stop }) -eq $authArgFqid -and
  (Get-ErrTag { New-PSSessionOption -ProxyAuthentication 'Credssp' -ErrorAction Stop }) -eq $authArgFqid -and
  (Get-ErrTag { New-PSSessionOption -ProxyAuthentication 'Default' -ErrorAction Stop }) -eq $authArgFqid -and
  (Get-ErrTag { New-PSSessionOption -ProxyAuthentication 'NegotiateWithImplicitCredential' -ErrorAction Stop }) -eq $authArgFqid
)

$freshLoopOk = $true
for ($i = 1; $i -le 30; $i++) {
  $a = New-PSSessionOption -OpenTimeout ($i * 1000) -ErrorAction Stop
  $b = New-PSSessionOption -ErrorAction Stop
  $ta = New-PSTransportOption -MaxSessions $i -ErrorAction Stop
  $tb = New-PSTransportOption -ErrorAction Stop
  if (
    [object]::ReferenceEquals($a, $b) -or
    $a.OpenTimeout.TotalMilliseconds -ne ($i * 1000) -or
    $b.OpenTimeout.TotalMilliseconds -ne 180000 -or
    $ta.MaxSessions -ne $i -or
    ($null -ne $tb.MaxSessions) -or
    [object]::ReferenceEquals($ta, $tb)
  ) { $freshLoopOk = $false }
}
$ok9 = $freshLoopOk

$tExplicit0 = New-PSTransportOption -ProcessIdleTimeoutSec 0 -IdleTimeoutSec 60 -MaxIdleTimeoutSec 60 -ErrorAction Stop
$ok10 = (
  $tExplicit0.ProcessIdleTimeoutSec -eq 0 -and ($null -ne $tExplicit0.ProcessIdleTimeoutSec) -and
  $tExplicit0.IdleTimeoutSec -eq 60 -and $tExplicit0.MaxIdleTimeoutSec -eq 60 -and
  ($null -eq $tExplicit0.MaxSessions) -and ($null -eq $tExplicit0.OutputBufferingMode) -and
  (Get-ErrTag { New-PSTransportOption -IdleTimeoutSec 0 -ErrorAction Stop }) -eq $valFqid -and
  $o.IdleTimeout.TotalMilliseconds -eq -1 -and
  ($null -eq $t0.IdleTimeoutSec)
)

$pairs = @(
  @('pso_param_name_vs_prop_name_diff', $ok1),
  @('pso_validate_range_metadata_bounds', $ok2),
  @('pso_direct_property_set_bypasses_range', $ok3),
  @('tpt_property_readonly_and_nullable_type', $ok4),
  @('tpt_validate_range_metadata_bounds', $ok5),
  @('tpt_process_idle_and_memory_ranges', $ok6),
  @('tpt_count_params_and_drop_enum', $ok7),
  @('pso_proxy_enums_and_set_mapping', $ok8),
  @('session_and_transport_fresh_instances', $ok9),
  @('tpt_explicit_zero_vs_omitted_semantics', $ok10)
)
$bad = @($pairs | Where-Object { -not $_[1] } | ForEach-Object { $_[0] })
if ($bad.Count -gt 0 -or $pairs.Count -ne 10) {
  [Console]::Error.WriteLine('FAILED: ' + ($bad -join ','))
  exit 1
}
foreach ($p in $pairs) { Out-Line ($p[0] + '=true') }
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
pso_param_name_vs_prop_name_diff=true
pso_validate_range_metadata_bounds=true
pso_direct_property_set_bypasses_range=true
tpt_property_readonly_and_nullable_type=true
tpt_validate_range_metadata_bounds=true
tpt_process_idle_and_memory_ranges=true
tpt_count_params_and_drop_enum=true
pso_proxy_enums_and_set_mapping=true
session_and_transport_fresh_instances=true
tpt_explicit_zero_vs_omitted_semantics=true
```

前三项 `pso_param_name_vs_prop_name_diff=true`、`pso_validate_range_metadata_bounds=true`、`pso_direct_property_set_bypasses_range=true` 对齐参数与属性表及范围来源。第一项核对 23 个参数排序名后反查属性存在性：缺失参数名恰有 **1** 个即 `'MaximumRedirection'`，对应长属性 `MaximumConnectionRedirectionCount` 存在，三个无范围参数查 `ValidateRangeAttribute` 均为空。第二项从 attribute 读出 `IdleTimeout` 范围为 `-1..2147483647`，Open、Cancel、Operation 与重试为 `0..2147483647`，并实测 `IdleTimeout` 传 `2147483647` 和 `0` 都通过。第三项确认 PSO 23 个属性全可写：直接给属性赋 `-999` 毫秒 `OpenTimeout`、重定向 `-77`、重试 `-5` 都**成功**，而参数传 `-999` 被拒——`ValidateRange` 不约束 .NET setter！同项还发现直接给 `IdleTimeout` 属性赋整数 `5000` 会变成 **0.5 毫秒**（按 ticks 换算）。

Transport 四项对照 `tpt_property_readonly_and_nullable_type=true`、`tpt_validate_range_metadata_bounds=true`、`tpt_process_idle_and_memory_ranges=true`。只读属性测试测出 Transport 可写属性数为 **0**：直赋 `MaxSessions` 进 catch 后外层是 `RuntimeException`（FQID 首段 `PropertyAssignmentException`）、内层是 `SetValueException`，原属性仍为 `$null`。范围元数据项读出 `IdleTimeoutSec` 与 `MaxIdleTimeoutSec` 为 `60..2147483`（上限是 `Int32.MaxValue` 毫秒折合成秒而非 21 亿），`ProcessIdleTimeoutSec` 为 `0..1209600`，`MaxConcurrentUsers` 为 `1..100`，内存为 `5..2147483647`，四个计数参数为 `1..2147483647`。端点实测项确认 `ProcessIdleTimeoutSec` 显式传 `0` 读回 `Int32` 零、传 `1209600` 通过，而 `-1` 和 `1209601` 被拒。内存项里 `4` 拒 `5` 过，但传 `2147483648` 报 `CannotConvertArgumentNoMessage`——底层按 `Int32` 转换超界仍归类型错误而非 `ValidateRange` 错。

计数与代理枚举由 `tpt_count_params_and_drop_enum=true`、`pso_proxy_enums_and_set_mapping=true` 把关。计数测试对 `MaxSessions`、`MaxSessionsPerUser`、`MaxConcurrentCommandsPerSession`、`MaxProcessesPerSession` 统一验证传 `1` 得 `Int32` 值 `1`、传 `0` 全报范围错。`OutputBufferingMode` 设 `'Drop'` 后属性类型为 `'OutputBufferingMode'`（已解包，参数元数据里仍是可空泛型），坏字符串报 `CannotConvertArgumentNoMessage`。代理枚举项核对认证机制 7 个名字和代理类型 5 个名字：代理类型全可设，认证机制只有 `Basic`、默认 `Negotiate` 和 `Digest` 可用；传 `Kerberos`、`Credssp`、`Default`、`NegotiateWithImplicitCredential` 四个合法枚举名统一抛 `ArgumentException`（FQID 首段 `System.ArgumentException`），而拼错的字符串抛 `ParameterBindingException`（`CannotConvertArgumentNoMessage`）。这正好补上预检器的第三类分支：不是范围越界也不是类型转换失败，而是参数名合法值触发了 cmdlet 内部限制。

收尾 `session_and_transport_fresh_instances=true` 和 `tpt_explicit_zero_vs_omitted_semantics=true` 验证隔离与哨兵。实例隔离循环 30 次构造显式参数对象和紧随的新默认对象，用引用比较确认两两不同，且新默认 PSO 的 `OpenTimeout` 始终 `180000` 毫秒、新默认 Transport 的 `MaxSessions` 始终 `$null`，前一次属性修改不污染新实例。显式零测试同传 `ProcessIdleTimeoutSec` 为 `0` 与两个 Idle 秒为 `60` 后，零值属性非 `$null` 而其余未传项仍是 `$null`，但 `IdleTimeoutSec` 传 `0` 因低于 60 被拒。末尾对照 PSO 默认 `-1` 毫秒无限哨兵与 Transport 默认 `$null` 不覆盖哨兵：合并配置时先判 `$null`，勿强转成 `0`。

## 注意事项与适用边界

- 本文所有构造均为纯内存选项 DTO 检查，没有把对象传给 `New-PSSession` 或 `Invoke-Command`；真实远程使用前仍需结合目标端 WSMan 配置复核会话层是否二次收紧超时或并发上限。
- `-ProxyAuthentication` 的 7 个枚举名字里只有 `Basic`、`Negotiate`、`Digest` 被 cmdlet 接受，其他合法枚举值抛的是 `ArgumentException`（FQID `System.ArgumentException`）而非参数转换异常，捕获分类时要单独处理。
- PSO 的 `TimeSpan` 属性可直接赋值并绕过参数 `ValidateRange`，但直接赋整数会按 ticks（100 纳秒）换算成 `TimeSpan`（5000 只有 0.5 毫秒），手工修改属性务必用 `[TimeSpan]::FromMilliseconds` 显式构造。
- Transport 选项对象的属性全部只读，设值或部分覆盖只能重新调用 `New-PSTransportOption` 生成新对象；想表达「不覆盖该项」就别传该参数让它保持 `$null`，不要传 `0` 或 `-1`（多数会违反 `ValidateRange`）。

