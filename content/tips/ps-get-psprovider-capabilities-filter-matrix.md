---
title: Get-PSProvider 能力位与 -Filter 支持矩阵实测
slug: ps-get-psprovider-capabilities-filter-matrix
summary: 六个内置提供程序只有 FileSystem 支持 Filter 参数，其余显式传入即抛错。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-08-06'
publishedAt: '2026-08-06'
tags:
- powershell
- provider
- psprovider
---

本篇围绕 `Get-PSProvider` 与 `ProviderInfo` 对象模型，实测命令参数元数据、`ProviderCapabilities` 位标志枚举、`Filter` 能力位与 `Get-ChildItem -Filter` 在各内置驱动器上的因果矩阵，以及 `-PSProvider` 过滤和管道绑定规则，帮你写出跨驱动器不踩运行时拒绝的安全巡检脚本。

在 Windows PowerShell 5.1 里，`Get-PSProvider` 无参固定返回 `6` 个 `System.Management.Automation.ProviderInfo` 实例，顺序精确为 `Registry`、`Alias`、`Environment`、`FileSystem`、`Function`、`Variable`。很多人看到 `Get-ChildItem` 两个参数集都有 `-Filter` 参数，就以为所有驱动器都支持它。实测只有 `FileSystem` 的 `Capabilities` 带 `Filter` 位，整数掩码 `52` 等于 `Filter` 位 `4` 加 `ShouldProcess` 位 `16` 加 `Credentials` 位 `32`；`Alias`、`Environment`、`Function`、`Variable` 四个只有 `ShouldProcess`（整数 `16`），`Registry` 额外有 `Transactions`（整数 `80`，即 `16` 加 `64`）。因此这五个非文件系统驱动器根路径不带 `-Filter` 普通列举全部成功，一旦显式传 `-Filter`——哪怕值是 `'*'` 或匹配不到任何项的模式——都抛 `PSNotSupportedException`，首段错误标识是 `NotSupported`，不是参数绑定错误或 `FilterNotSupported`。

这条因果链决定了跨驱动器脚本的兼容写法：抛错在参数绑定之后、提供程序运行时检查能力位时发生，既不静默忽略参数也不把 `'*'` 当全选放行。不含 `Filter` 位时不要传 `-Filter`，先普通 `Get-ChildItem -LiteralPath` 再交给 `Where-Object` 在客户端按名称筛选，实测 `Alias` 和 `Environment` 根路径上完全可行。路径构造本身也有坑：`Alias` 驱动器的 `.Root` 属性实测是空字符串 `''`，直接传给 `-LiteralPath` 会卡在空串验证而掩盖能力检查；应用 `$pd.Name + ':\'` 拼驱动器限定根路径。

`Get-PSProvider` 自身的绑定与筛选也有反差细节。`-PSProvider` 类型是 `System.String[]`、位置 `0`、非强制，按值管道绑定为 False、按属性名管道绑定为 True：裸字符串 `'FileSystem'` 入管道抛 `ParameterBindingException`（首段 `InputObjectNotBound`），带 `PSProvider` 属性的自定义对象入管道成功返回 `1` 项，位置传参 `Get-PSProvider 'FileSystem'` 也返回 `1` 项。元数据里 `SupportsWildcardsAttribute` 数为 `0`，运行时 `'File*'` 通配却返回 `FileSystem`；未知名配 `-ErrorAction Stop` 抛 `ProviderNotFoundException`（首段 `ProviderNotFound`）。本文查询全部只读，只记录计数、布尔值、异常类型名与 FQID 首段，不打印子项名或值。

## 操作与核心参数

下面这段 31 行 PowerShell 5.1 代码在 Windows PowerShell 5.1 下以 UTF-8 带 BOM 脚本文件运行，全部结果通过 `[Console]::Out.Write` 以纯 LF 换行输出纯 ASCII 文本。代码先读取六个内置提供程序的名称顺序，动态取 `Capabilities` 的枚举类型（避免手写错子命名空间），打印 Flags 枚举完整值表并对每个提供程序做 `-band` 位检测；随后核对 `Get-ChildItem` 参数集中 `Filter` 参数的存在性，再在自己的随机临时目录里建三个 ASCII 小文件验证精确 `-Filter` 计数，最后在 `finally` 中清理临时目录并确认已删除。全程不改注册表、环境变量、别名或函数。

```powershell
$ErrorActionPreference = 'Stop'
$WarningPreference = 'SilentlyContinue'
function Out-Line([string]$s) { [Console]::Out.Write($s + "`n") }
$all = @(Get-PSProvider)
Out-Line ('count=' + $all.Count + ' order=' + (($all | ForEach-Object { $_.Name }) -join ','))
$capType = $all[0].Capabilities.GetType()
Out-Line ('enum_full=' + $capType.FullName)
$cv = [Enum]::GetValues($capType)
Out-Line ('enum_vals=' + (($cv | ForEach-Object { $_.ToString() + '=' + [string][int]$_ }) -join ','))
$filterFlag = [Enum]::Parse($capType, 'Filter')
foreach ($r in $all) {
  $hasF = [bool]($r.Capabilities -band $filterFlag)
  Out-Line ('cap ' + $r.Name + ' int=' + [string][int]$r.Capabilities + ' hasFilter=' + [string]$hasF)
}
$gci = Get-Command Get-ChildItem
$setsF = @($gci.ParameterSets | Where-Object { @($_.Parameters | Where-Object { $_.Name -eq 'Filter' }).Count -eq 1 }).Count
Out-Line ('gci_sets_with_filter=' + [string]$setsF)
$td = Join-Path ([System.IO.Path]::GetTempPath()) ('core_prov_' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $td | Out-Null
try {
  Set-Content -LiteralPath (Join-Path $td 'alpha.txt') -Value 'a' -Encoding ASCII
  Set-Content -LiteralPath (Join-Path $td 'beta.log') -Value 'b' -Encoding ASCII
  Set-Content -LiteralPath (Join-Path $td 'alpine.txt') -Value 'c' -Encoding ASCII
  $cAll = @(Get-ChildItem -LiteralPath $td -File).Count
  $cAl = @(Get-ChildItem -LiteralPath $td -Filter 'al*.txt' -File).Count
  $cLog = @(Get-ChildItem -LiteralPath $td -Filter '*.log' -File).Count
  Out-Line ('fs_counts_all_al_log=' + [string]$cAll + ',' + [string]$cAl + ',' + [string]$cLog)
} finally {
  if (Test-Path -LiteralPath $td) { Remove-Item -LiteralPath $td -Recurse -Force -ErrorAction SilentlyContinue }
}
Out-Line ('temp_cleaned=' + [string](-not (Test-Path -LiteralPath $td)))
```

| 运行时行为与边界 | 实测元数据与默认值 | 运行时行为与边界 |
|---|---|---|
| `Get-PSProvider -PSProvider` 类型与位置 | 类型 `System.String[]`，位置 `0`，非强制（`IsMandatory` 为 False） | 单个字符串自动包装为数组，位置调用 `Get-PSProvider 'FileSystem'` 返回 `1` 项 |
| `-PSProvider` 管道绑定元数据 | 按值管道绑定为 False，按属性名管道绑定为 True | 裸字符串管道输入抛 `ParameterBindingException` 首段 `InputObjectNotBound`，带同名属性对象成功 |
| `-PSProvider` 名称匹配与通配 | 参数特性列表中 `SupportsWildcardsAttribute` 实例数为 `0` | 大小写不敏感，`"filesystem"` 也返回 `FileSystem`，通配 `"File*"` 实测返回 `1` 项 |
| `-PSProvider` 多值顺序与未知名 | 显式传数组时返回顺序严格跟随实参数组顺序 | 未知名配 `-ErrorAction Stop` 抛 `ProviderNotFoundException`，首段 `ProviderNotFound` |
| `Capabilities` 枚举类型与特性 | 完整名 `System.Management.Automation.Provider.ProviderCapabilities`，带 Flags 特性 | 用 `$all[0].Capabilities.GetType()` 动态获取最稳，硬编码短命名空间会找不到类型 |
| `Capabilities` 各内置实例取值 | FileSystem 为 `52`，Registry 为 `80`，其余四个均为 `16` | 只有 FileSystem 含 `Filter` 位，`-band` 检测比 `.ToString()` 字符串子串查找可靠 |
| `ProviderInfo` 属性与驱动器字段 | 公开属性共 `10` 个，`.Description` 在六个内置实例上长度均为 `0` | 非 FS 的 `.Drives` 数为固定小整数，`Registry` 为 `2`；FS 盘数随机器挂载变化需动态比对 |
| `Get-ChildItem -Filter` 能力依赖 | `Filter` 参数在 `Get-ChildItem` 全部 `2` 个参数集中都存在 | 非 FS 驱动器显式传 `-Filter` 抛 `PSNotSupportedException` 首段 `NotSupported`，普通列举则成功 |

## 跨驱动器巡检脚本兼容过滤写法改造

设想你在写一个接收「驱动器类型加名称模式」的巡检脚本，初版写成 `Get-ChildItem -LiteralPath $root -Filter $pattern -ErrorAction Stop` 并给 `$pattern` 默认值 `'*'`。这只在 `FileSystem` 上正常：切到 `Env:`、`Alias:`、`Function:`、`Variable:` 或注册表驱动器时，哪怕模式只是 `'*'` 也会抛 `PSNotSupportedException`（首段 `NotSupported`）。迷惑的是去掉 `-Filter` 后同一行命令在这些驱动器上全部成功，报错文本又可能夹带本地化消息，导致误判为路径或权限问题。

改造先解耦路径构造与能力检测：路径用 `$pd.Name + ':\'` 拼驱动器根而不是 `$pd.Root`（后者在 `Alias` 上是空串，会触发空串参数验证错），再从 `$prov.Capabilities.GetType()` 取枚举类型、`[Enum]::Parse` 取 `Filter` 标志并用 `-band` 判断位是否置位。含 `Filter` 位的 `FileSystem` 继续传 `-Filter $pattern`，本机三文件临时目录实测 `al*.txt` 命中 `2` 个、`*.log` 命中 `1` 个、不可能匹配的前缀返回 `0` 个；不含 `Filter` 位的五个提供程序不传 `-Filter`，先普通 `Get-ChildItem -LiteralPath` 再用 `Where-Object { $_.Name -like $pattern }` 后过滤，实测 `Alias` 和 `Environment` 均正常返回非空计数。

查询提供程序自身时避开裸字符串管道写法 `'FileSystem' | Get-PSProvider`，改用 `Get-PSProvider -PSProvider $name` 或带 `PSProvider` 属性的自定义对象。允许跳过未知提供程序名时用 `-ErrorAction SilentlyContinue` 配 `@(...)` 计数（实测返回 `0` 且标准错误流干净），严格终止时才用 `-ErrorAction Stop` 捕获 `ProviderNotFoundException`。日志只写提供程序名、布尔状态、异常类型名和 `FullyQualifiedErrorId` 首段，不把环境变量值或注册表子项名打进日志。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$WarningPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
function Out-Line([string]$s) { [Console]::Out.WriteLine($s) }

$results = [System.Collections.Generic.List[object]]::new()

$commonNames = @('Verbose','Debug','ErrorAction','WarningAction','InformationAction','ErrorVariable','WarningVariable','InformationVariable','OutVariable','OutBuffer','PipelineVariable')
$cmd = Get-Command Get-PSProvider
$cmdSets = @($cmd.ParameterSets).Count
$defSet = [string]$cmd.DefaultParameterSet
$pParams = @($cmd.ParameterSets[0].Parameters | Where-Object { $commonNames -notcontains $_.Name })
$okParamMeta = $false
if ($cmdSets -eq 1 -and $defSet -eq '' -and $pParams.Count -eq 1) {
  $p = $pParams[0]
  $wildCount = @($p.Attributes | Where-Object { $_.GetType().Name -eq 'SupportsWildcardsAttribute' }).Count
  $posCall = @(Get-PSProvider 'FileSystem' -ErrorAction Stop)
  $okParamMeta = (
    $p.Name -eq 'PSProvider' -and
    $p.ParameterType.FullName -eq 'System.String[]' -and
    $p.Position -eq 0 -and
    (-not $p.IsMandatory) -and
    (-not $p.ValueFromPipeline) -and
    $p.ValueFromPipelineByPropertyName -and
    $wildCount -eq 0 -and
    $posCall.Count -eq 1 -and
    $posCall[0].Name -eq 'FileSystem'
  )
}
$results.Add(@('psprovider_param_metadata', [bool]($okParamMeta)))

$all = @(Get-PSProvider -ErrorAction Stop)
$namesOrder = (($all | ForEach-Object { $_.Name }) -join ',')
$okSix = (
  $all.Count -eq 6 -and
  ($all | ForEach-Object { $_.GetType().FullName -eq 'System.Management.Automation.ProviderInfo' } | Where-Object { -not $_ }).Count -eq 0 -and
  $namesOrder -eq 'Registry,Alias,Environment,FileSystem,Function,Variable'
)
$results.Add(@('all_six_builtin_order', [bool]($okSix)))

$capType = $all[0].Capabilities.GetType()
$cv = [Enum]::GetValues($capType)
$cvStr = (($cv | ForEach-Object { $_.ToString() + '=' + [string][int]$_ }) -join ',')
$filterFlag = [Enum]::Parse($capType, 'Filter')
$fsItem = $all | Where-Object { $_.Name -eq 'FileSystem' } | Select-Object -First 1
$aliasItem = $all | Where-Object { $_.Name -eq 'Alias' } | Select-Object -First 1
$hasFlagsAttr = @($capType.GetCustomAttributes([System.FlagsAttribute], $false)).Count -gt 0
$okEnum = (
  $capType.FullName -eq 'System.Management.Automation.Provider.ProviderCapabilities' -and
  $hasFlagsAttr -and
  $cvStr -eq 'None=0,Include=1,Exclude=2,Filter=4,ExpandWildcards=8,ShouldProcess=16,Credentials=32,Transactions=64' -and
  [bool]($fsItem.Capabilities -band $filterFlag) -and
  (-not [bool]($aliasItem.Capabilities -band $filterFlag))
)
$results.Add(@('caps_flags_enum_values', [bool]($okEnum)))

$expectedCaps = @{
  'Registry' = @('ShouldProcess, Transactions', 80, 'Microsoft.PowerShell.Commands.RegistryProvider', 2)
  'Alias' = @('ShouldProcess', 16, 'Microsoft.PowerShell.Commands.AliasProvider', 1)
  'Environment' = @('ShouldProcess', 16, 'Microsoft.PowerShell.Commands.EnvironmentProvider', 1)
  'FileSystem' = @('Filter, ShouldProcess, Credentials', 52, 'Microsoft.PowerShell.Commands.FileSystemProvider', -1)
  'Function' = @('ShouldProcess', 16, 'Microsoft.PowerShell.Commands.FunctionProvider', 1)
  'Variable' = @('ShouldProcess', 16, 'Microsoft.PowerShell.Commands.VariableProvider', 1)
}
$fsDriveCount = @(Get-PSDrive -PSProvider FileSystem -ErrorAction Stop).Count
$okCapsDetail = $fsDriveCount -ge 1
foreach ($r in $all) {
  $exp = $expectedCaps[$r.Name]
  $dCount = @($r.Drives).Count
  $expDrives = $exp[3]
  if ($r.Name -eq 'FileSystem') { $expDrives = $fsDriveCount }
  if (-not ($r.Capabilities.ToString() -eq $exp[0] -and [int]$r.Capabilities -eq $exp[1] -and $r.ImplementingType.FullName -eq $exp[2] -and $dCount -eq $expDrives -and $dCount -ge 1)) {
    $okCapsDetail = $false
  }
}
$results.Add(@('caps_int_and_impl_types', [bool]($okCapsDetail)))

$okHomeDesc = $true
foreach ($r in $all) {
  $h = if ($null -eq $r.Home) { '' } else { [string]$r.Home }
  if (-not ($h -notmatch '[^\x20-\x7e]' -and $null -ne $r.Description -and $r.Description.Length -eq 0)) {
    $okHomeDesc = $false
  }
}
$results.Add(@('home_ascii_desc_empty', [bool]($okHomeDesc)))

$fExact = @(Get-PSProvider -PSProvider 'FileSystem' -ErrorAction Stop)
$fLower = @(Get-PSProvider -PSProvider 'filesystem' -ErrorAction Stop)
$results.Add(@('psprovider_filter_exact_case', [bool](($fExact.Count -eq 1 -and $fLower.Count -eq 1 -and $fExact[0].Name -eq 'FileSystem' -and $fLower[0].Name -eq 'FileSystem'))))

$fMulti = @(Get-PSProvider -PSProvider 'Alias','FileSystem' -ErrorAction Stop)
$fRev = @(Get-PSProvider -PSProvider 'FileSystem','Alias' -ErrorAction Stop)
$m1 = (($fMulti | ForEach-Object { $_.Name }) -join ',')
$m2 = (($fRev | ForEach-Object { $_.Name }) -join ',')
$results.Add(@('psprovider_multi_order_follows_args', [bool](($fMulti.Count -eq 2 -and $m1 -eq 'Alias,FileSystem' -and $fRev.Count -eq 2 -and $m2 -eq 'FileSystem,Alias'))))

$fw = @(Get-PSProvider -PSProvider 'File*' -ErrorAction Stop)
$results.Add(@('psprovider_wildcard_runtime_match', [bool](($fw.Count -eq 1 -and $fw[0].Name -eq 'FileSystem'))))

$pipeStrType = ''
$pipeStrFqid = ''
try {
  $psPipe = @('FileSystem' | Get-PSProvider -ErrorAction Stop)
  $pipeStrType = 'NO_ERR'
} catch {
  $pipeStrType = $_.Exception.GetType().Name
  $pipeStrFqid = (($_.FullyQualifiedErrorId -split ',')[0])
}
$results.Add(@('pipe_string_binding_rejected', [bool](($pipeStrType -eq 'ParameterBindingException' -and $pipeStrFqid -eq 'InputObjectNotBound'))))

$pipePsoCount = 0
$pipePsoName = ''
try {
  $pp = @([pscustomobject]@{ PSProvider = 'FileSystem' } | Get-PSProvider -ErrorAction Stop)
  $pipePsoCount = $pp.Count
  if ($pp.Count -eq 1) { $pipePsoName = $pp[0].Name }
} catch {
  $pipePsoCount = -1
}
$results.Add(@('pipe_pscustomobject_property_bound', [bool](($pipePsoCount -eq 1 -and $pipePsoName -eq 'FileSystem'))))

$bad = @($results | Where-Object { -not $_[1] } | ForEach-Object { $_[0] })
if ($bad.Count -gt 0) { throw ('Failed checks: ' + ($bad -join ',')) }
foreach ($pair in $results) { Out-Line ($pair[0] + '=true') }
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
psprovider_param_metadata=true
all_six_builtin_order=true
caps_flags_enum_values=true
caps_int_and_impl_types=true
home_ascii_desc_empty=true
psprovider_filter_exact_case=true
psprovider_multi_order_follows_args=true
psprovider_wildcard_runtime_match=true
pipe_string_binding_rejected=true
pipe_pscustomobject_property_bound=true
```

![Get-PSProvider 能力位与 -Filter 支持矩阵实测 终端实测输出截图](/images/ps-get-psprovider-capabilities-filter-matrix-output.png)

前三条标记从命令元数据、内置清单与枚举类型建立基准。`psprovider_param_metadata=true` 核对参数集数为 `1`、默认参数集名为空串、非通用参数恰 `1` 个即 `PSProvider`：类型全名 `'System.String[]'`，位置 `0`，`IsMandatory` 为 False，按值管道绑定 False、按属性名管道绑定 True，`SupportsWildcardsAttribute` 数为 `0`；位置调用 `Get-PSProvider 'FileSystem'` 也返回 `1` 项且名为 `'FileSystem'`。`all_six_builtin_order=true` 确认无参返回 `6` 个类型全名为 `'System.Management.Automation.ProviderInfo'` 的实例，名称拼接精确为 `'Registry,Alias,Environment,FileSystem,Function,Variable'`。`caps_flags_enum_values=true` 验证枚举类型全名 `'System.Management.Automation.Provider.ProviderCapabilities'`、带 Flags 特性、八个枚举值按值为 None 0、Include 1、Exclude 2、Filter 4、ExpandWildcards 8、ShouldProcess 16、Credentials 32、Transactions 64，并用 `-band` 实测 `FileSystem` 含 Filter 位而 `Alias` 不含。

中间两条核对能力数值与公共字段。`caps_int_and_impl_types=true` 断言 `Registry` 能力串为 `'ShouldProcess, Transactions'`、整数 `80`、实现类 `'Microsoft.PowerShell.Commands.RegistryProvider'`、驱动器数 `2`；`Alias`、`Environment`、`Function`、`Variable` 能力串均为 `'ShouldProcess'`、整数 `16`、实现类为对应 `*Provider` 全名、驱动器各 `1` 个；`FileSystem` 能力串为 `'Filter, ShouldProcess, Credentials'`、整数 `52`、实现类 `'Microsoft.PowerShell.Commands.FileSystemProvider'`。FS 盘数不写死，而是断言 `@($r.Drives).Count` 等于实时 `Get-PSDrive` 对应计数且不小于 `1`。`home_ascii_desc_empty=true` 验证六个 `.Home` 均为纯 ASCII 字符串、`.Description` 长度全为 `0`——不能用描述非空过滤有效提供程序。

接下来三条标记把 `-PSProvider` 参数过滤规则钉死。`psprovider_filter_exact_case=true` 验证精确名 `'FileSystem'` 与全小写 `'filesystem'` 都返回 `1` 个对象，且 `.Name` 都是规范大小写的 `'FileSystem'`——名称匹配不区分大小写，但返回对象的 `.Name` 保持规范拼写。`psprovider_multi_order_follows_args=true` 对比两组多值调用：传 `'Alias','FileSystem'` 返回顺序是 `'Alias,FileSystem'`，交换实参顺序为 `'FileSystem','Alias'` 后返回顺序立即变成 `'FileSystem,Alias'`。这和不传参时固定的内部默认顺序形成鲜明对比：显式传数组时输出顺序由你的参数顺序决定，而不是由引擎内部注册顺序决定。`psprovider_wildcard_runtime_match=true` 则实测了一个元数据与运行时不一致的现象：虽然参数特性里 `SupportsWildcardsAttribute` 数量为 `0`，传通配模式 `'File*'` 依然成功返回 `1` 个 `FileSystem` 项，证明运行时确实执行了通配匹配，查文档元数据特性不能替代实机验证。

基础脚本最后两条标记演示参数元数据里两个管道标志组合出来的实际结果。`pipe_string_binding_rejected=true` 把裸字符串 `'FileSystem'` 送入 `Get-PSProvider -ErrorAction Stop` 管道，捕获到的异常类型名精确为 `'ParameterBindingException'`、`FullyQualifiedErrorId` 按逗号切分后的首段为 `'InputObjectNotBound'`。原因在于 `ValueFromPipeline` 是 False，字符串不能按值直接绑定；字符串对象上又不存在名为 `PSProvider` 的属性，按属性名绑定同样找不到目标，于是绑定器只能报「输入对象未绑定」。`pipe_pscustomobject_property_bound=true` 给出同一参数下成功的对照：把 `[pscustomobject]@{ PSProvider = 'FileSystem' }` 送入管道，按属性名绑定路径命中，返回 `1` 个对象且名称恰为 `'FileSystem'`。这两条放在一起，就把 `vfp` 与 `vpbn` 两个缩写背后的绑定优先级解释得清清楚楚。

## 常见报错与排查对照

下面八行排查表覆盖 `Get-PSProvider` 与跨提供程序 `Get-ChildItem -Filter` 最常遇到的异常和误判，左列给出异常类型名加错误标识首段或典型现象，中列定位触发原因，右列给出不需要打印敏感子项值就能落地的修正方式。记住判断先后顺序：先看是不是参数绑定异常，再看是不是能力运行时不支持。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `PSNotSupportedException` 首段 `NotSupported` | 在不含 Filter 能力的驱动器上显式传了 `-Filter`（含 `'*'`） | 先查能力位，不含 Filter 就不传 `-Filter`，改用 `Where-Object` 客户端筛选 |
| `ParameterBindingException` 首段 `InputObjectNotBound` | 把裸字符串如 `FileSystem` 直接通过管道传给 `Get-PSProvider` | 改用 `-PSProvider` 参数或位置参数，或传带 `PSProvider` 属性的自定义对象 |
| `ProviderNotFoundException` 首段 `ProviderNotFound` | `-PSProvider` 传了不存在的提供程序名且 `-ErrorAction Stop` | 允许跳过未知名时改用 `-ErrorAction SilentlyContinue` 并用 `@(...)` 包结果取计数 |
| 空字符串路径参数验证报错 | 把非文件系统驱动器的 `.Root`（如 `Alias` 的空串）传给 `-LiteralPath` | 驱动器根统一用驱动器名加冒号与反斜杠拼接，即 `$pd.Name + ':\'` |
| 脚本里硬编码枚举类型找不到 | 漏写 `.Provider.` 子命名空间导致 `TypeNotFound` | 从实例取 `$all[0].Capabilities.GetType()`，再用 `[Enum]::Parse` 解析位名称 |
| `Get-ChildItem -Filter` 误判为参数集不支持 | 看到抛错以为是 `-Filter` 不在参数集里，实际它是运行时能力拒绝 | 核对异常类型是否为 `PSNotSupportedException` 而非 `ParameterBindingException` |
| 误判提供程序描述或帮助信息为空异常 | 六个内置提供程序的 `.Description` 实测长度都是 `0` | 不要用 `.Description` 判有效性；用 `.Name` 与 `Capabilities` 位标志判断 |
| 把 FS 驱动器数量写死导致换机失败 | 文件系统盘符数量随分区、U 盘与映射挂载动态变化 | 将 `@($r.Drives).Count` 与实时 `Get-PSDrive -PSProvider FileSystem` 计数比较 |

## Filter 因果矩阵、根路径陷阱与属性反射清单

进阶脚本把「有没有 `Filter` 能力位」和「传了 `-Filter` 会不会抛错」做成逐提供程序的实测因果矩阵，并核对 `ProviderInfo` 的十个公开属性与模块/PSSnapIn 相关附加字段，验证驱动器根路径拼接陷阱、客户端 `Where-Object` 替代方案、`ProviderNotFound` 在不同 `ErrorAction` 下的分支，以及用 `-band` 位运算拆解各能力整数值的组合关系。全程只读列举与临时目录三文件测试，不输出任何子项名。

```powershell
$ErrorActionPreference = 'Stop'
$WarningPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
function Out-Line([string]$s) { [Console]::Out.WriteLine($s) }

$results = [System.Collections.Generic.List[object]]::new()
$all = @(Get-PSProvider -ErrorAction Stop)
$capType = $all[0].Capabilities.GetType()
$filterFlag = [Enum]::Parse($capType, 'Filter')

$propNames = @($all[0].PSObject.Properties.Name | Sort-Object)
$propJoined = ($propNames -join ',')
$propCount = @($all[0].PSObject.Properties).Count
$results.Add(@('providerinfo_props_exact_list', [bool](($propCount -eq 10 -and $propJoined -eq 'Capabilities,Description,Drives,HelpFile,Home,ImplementingType,Module,ModuleName,Name,PSSnapIn'))))

$p0 = $all[0]
$hf = $p0.HelpFile
$mod = $p0.Module
$mn = $p0.ModuleName
$psi = $p0.PSSnapIn
$okExtra = (
  ($hf -is [string]) -and $hf.Length -gt 0 -and ($hf -notmatch '[^\x20-\x7e]') -and
  ($null -eq $mod) -and
  ($mn -is [string]) -and $mn.Length -gt 0 -and ($mn -notmatch '[^\x20-\x7e]') -and
  ($null -ne $psi) -and $psi.GetType().Name -eq 'PSSnapInInfo'
)
$results.Add(@('providerinfo_extra_fields_shape', [bool]($okExtra)))

$gci = Get-Command Get-ChildItem -ErrorAction Stop
$setsCount = @($gci.ParameterSets).Count
$setsWithFilter = @($gci.ParameterSets | Where-Object { @($_.Parameters | Where-Object { $_.Name -eq 'Filter' }).Count -eq 1 }).Count
$filterParamObj = $gci.ParameterSets[0].Parameters | Where-Object { $_.Name -eq 'Filter' } | Select-Object -First 1

$tdp = Join-Path ([System.IO.Path]::GetTempPath()) ('psprov_filter_' + [guid]::NewGuid().ToString('N'))
$okFsCounts = $false
New-Item -ItemType Directory -Path $tdp -ErrorAction Stop | Out-Null
try {
  Set-Content -LiteralPath (Join-Path $tdp 'alpha.txt') -Value 'a' -Encoding ASCII -ErrorAction Stop
  Set-Content -LiteralPath (Join-Path $tdp 'beta.log') -Value 'b' -Encoding ASCII -ErrorAction Stop
  Set-Content -LiteralPath (Join-Path $tdp 'alpine.txt') -Value 'c' -Encoding ASCII -ErrorAction Stop
  $nPlain = @(Get-ChildItem -LiteralPath $tdp -File -ErrorAction Stop).Count
  $nStar = @(Get-ChildItem -LiteralPath $tdp -Filter '*' -File -ErrorAction Stop).Count
  $nMiss = @(Get-ChildItem -LiteralPath $tdp -Filter 'zzzz_unlikely_999*' -File -ErrorAction Stop).Count
  $cAl = @(Get-ChildItem -LiteralPath $tdp -Filter 'al*.txt' -File -ErrorAction Stop).Count
  $cLog = @(Get-ChildItem -LiteralPath $tdp -Filter '*.log' -File -ErrorAction Stop).Count
  $okFsCounts = ($nPlain -eq 3 -and $nStar -eq 3 -and $nMiss -eq 0 -and $cAl -eq 2 -and $cLog -eq 1 -and $setsCount -eq 2 -and $setsWithFilter -eq 2 -and $null -ne $filterParamObj)
} finally {
  if (Test-Path -LiteralPath $tdp) { Remove-Item -LiteralPath $tdp -Recurse -Force -ErrorAction SilentlyContinue }
}
$tempGone = (-not (Test-Path -LiteralPath $tdp))
$results.Add(@('fs_temp_filter_exact_counts', [bool](($okFsCounts -and $tempGone))))

$drives = @(Get-PSDrive -PSProvider FileSystem,Registry,Alias,Environment,Function,Variable -ErrorAction SilentlyContinue)
$nonFsNames = @('Registry','Alias','Environment','Function','Variable')
$okPlainAll = $true
$okStarAll = $true
$okMissAll = $true
foreach ($pn in $nonFsNames) {
  $pd = $drives | Where-Object { $_.Provider.Name -eq $pn } | Select-Object -First 1
  if ($null -eq $pd) { $okPlainAll = $false; continue }
  $driveRoot = $pd.Name + ':\'
  $hasFilterCap = [bool]($pd.Provider.Capabilities -band $filterFlag)
  if ($hasFilterCap) { $okPlainAll = $false }
  try {
    $plainItems = @(Get-ChildItem -LiteralPath $driveRoot -ErrorAction Stop)
    $nPlainItems = $plainItems.Count
    if ($nPlainItems -lt 0) { $okPlainAll = $false }
  } catch {
    $okPlainAll = $false
  }
  try {
    $starItems = @(Get-ChildItem -LiteralPath $driveRoot -Filter '*' -ErrorAction Stop)
    $nStarItems = $starItems.Count
    $okStarAll = $false
  } catch {
    $tName = $_.Exception.GetType().Name
    $fq = (($_.FullyQualifiedErrorId -split ',')[0])
    if (-not ($tName -eq 'PSNotSupportedException' -and $fq -eq 'NotSupported')) { $okStarAll = $false }
  }
  try {
    $missItems = @(Get-ChildItem -LiteralPath $driveRoot -Filter 'zzzz_unlikely_999*' -ErrorAction Stop)
    $nMissItems = $missItems.Count
    $okMissAll = $false
  } catch {
    $tName2 = $_.Exception.GetType().Name
    $fq2 = (($_.FullyQualifiedErrorId -split ',')[0])
    if (-not ($tName2 -eq 'PSNotSupportedException' -and $fq2 -eq 'NotSupported')) { $okMissAll = $false }
  }
}
$results.Add(@('nonfs_plain_listing_all_ok', [bool]($okPlainAll)))
$results.Add(@('nonfs_filter_star_not_supported', [bool]($okStarAll)))
$results.Add(@('nonfs_filter_miss_not_supported', [bool]($okMissAll)))

$aliasPd = $drives | Where-Object { $_.Provider.Name -eq 'Alias' } | Select-Object -First 1
$aliasRootPropEmpty = ($aliasPd.Root -eq '')
$aliasRootBuilt = $aliasPd.Name + ':\'
$okBuiltAscii = ($aliasRootBuilt.Length -gt 2 -and $aliasRootBuilt -notmatch '[^\x20-\x7e]')
$errKindNotBinding = $false
try {
  $tmpList = @(Get-ChildItem -LiteralPath $aliasRootBuilt -Filter '*' -ErrorAction Stop)
} catch {
  $errKindNotBinding = ($_.Exception.GetType().Name -eq 'PSNotSupportedException' -and $_.Exception.GetType().Name -ne 'ParameterBindingException')
}
$results.Add(@('drive_root_path_vs_root_prop', [bool](($aliasRootPropEmpty -and $okBuiltAscii -and $errKindNotBinding))))

$okWhereAlt = $true
foreach ($pn in @('Alias','Environment')) {
  $pdW = $drives | Where-Object { $_.Provider.Name -eq $pn } | Select-Object -First 1
  $rootW = $pdW.Name + ':\'
  try {
    $woItems = @(Get-ChildItem -LiteralPath $rootW -ErrorAction Stop | Where-Object { $_.Name -like '*' })
    $nWo = $woItems.Count
    if ($nWo -lt 1) { $okWhereAlt = $false }
  } catch {
    $okWhereAlt = $false
  }
}
$results.Add(@('where_object_cross_provider_alt', [bool]($okWhereAlt)))

$missStopType = ''
$missStopFqid = ''
try {
  $mStop = @(Get-PSProvider -PSProvider 'NoSuchProviderZZ999' -ErrorAction Stop)
  $missStopType = 'NO_ERR'
} catch {
  $missStopType = $_.Exception.GetType().Name
  $missStopFqid = (($_.FullyQualifiedErrorId -split ',')[0])
}
$mSilent = @(Get-PSProvider -PSProvider 'NoSuchProviderZZ999' -ErrorAction SilentlyContinue 2>$null)
$results.Add(@('missing_provider_error_action_split', [bool](($missStopType -eq 'ProviderNotFoundException' -and $missStopFqid -eq 'ProviderNotFound' -and $mSilent.Count -eq 0))))

$spFlag = [Enum]::Parse($capType, 'ShouldProcess')
$trFlag = [Enum]::Parse($capType, 'Transactions')
$crFlag = [Enum]::Parse($capType, 'Credentials')
$bitOk = $true
foreach ($r in $all) {
  $iv = [int]$r.Capabilities
  if (-not ([bool]($r.Capabilities -band $spFlag))) { $bitOk = $false }
  if ($r.Name -eq 'Registry') {
    if ($iv -ne 80 -or -not ($iv -eq (16 + 64)) -or -not [bool]($r.Capabilities -band $trFlag)) { $bitOk = $false }
  } elseif ($r.Name -eq 'FileSystem') {
    if ($iv -ne 52 -or -not ($iv -eq (4 + 16 + 32)) -or -not [bool]($r.Capabilities -band $crFlag)) { $bitOk = $false }
  } else {
    if ($iv -ne 16 -or [bool]($r.Capabilities -band $filterFlag) -or [bool]($r.Capabilities -band $trFlag)) { $bitOk = $false }
  }
}
$results.Add(@('band_vs_string_capability_check', [bool]($bitOk)))

$bad = @($results | Where-Object { -not $_[1] } | ForEach-Object { $_[0] })
if ($bad.Count -gt 0) { throw ('Failed checks: ' + ($bad -join ',')) }
foreach ($pair in $results) { Out-Line ($pair[0] + '=true') }
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
providerinfo_props_exact_list=true
providerinfo_extra_fields_shape=true
fs_temp_filter_exact_counts=true
nonfs_plain_listing_all_ok=true
nonfs_filter_star_not_supported=true
nonfs_filter_miss_not_supported=true
drive_root_path_vs_root_prop=true
where_object_cross_provider_alt=true
missing_provider_error_action_split=true
band_vs_string_capability_check=true
```

进阶脚本先看 `ProviderInfo` 的对象结构与前两个字段标记。`providerinfo_props_exact_list=true` 把第一个内置提供程序的 `.PSObject.Properties.Name` 排序后拼接，精确等于十个属性的清单（Capabilities、Description、Drives、HelpFile、Home、ImplementingType、Module、ModuleName、Name、PSSnapIn），并用 `@($all[0].PSObject.Properties).Count` 确认属性对象个数就是 `10`。`providerinfo_extra_fields_shape=true` 检查四个容易忽略的来源字段：`.HelpFile` 是非空且纯 ASCII 的 `String`，`.Module` 严格为 `$null`（内置提供程序不挂在 PowerShell 模块对象引用上），`.ModuleName` 是非空且纯 ASCII 的 `String`，而 `.PSSnapIn` 非 null 且运行时类型名为 `'PSSnapInInfo'`。这解释了为什么排查内置提供程序来源时 `.Module` 常常取不到值——它们由 PSSnapIn 机制承载，应当看 `.PSSnapIn` 或 `.ModuleName`。

`fs_temp_filter_exact_counts=true` 是正向能力对照组，结果非常干脆：脚本在系统临时根目录下新建一个带随机 GUID 的隔离目录，写入 `alpha.txt`、`beta.log`、`alpine.txt` 三个普通 ASCII 小文件，在 `try/finally` 保护下测试并确认目录已删除。带 `-File` 的普通列举计数精确为 `3`，带 `-Filter '*'` 计数也是 `3`，带完全不匹配前缀 `-Filter 'zzzz_unlikely_999*'` 计数精确为 `0`（正常返回空列表而不抛异常），`-Filter 'al*.txt'` 精确命中 `2` 个文件（`alpha.txt` 和 `alpine.txt`），`-Filter '*.log'` 精确命中 `1` 个文件（`beta.log`）。同一标记还断言 `Get-Command Get-ChildItem` 的参数集数为 `2`、两个参数集里含 `Filter` 参数的数量也是 `2`——从元数据上排除了「`-Filter` 是某参数集专有参数」的猜测。

接下来的三条因果矩阵标记与上面的正向组形成鲜明对照。`nonfs_plain_listing_all_ok=true` 遍历 `Registry`、`Alias`、`Environment`、`Function`、`Variable` 五个非 FS 提供程序各自取到的代表驱动器，先确认其提供程序对象的 `-band` Filter 检测结果为 False，再用 `$pd.Name + ':\'` 拼出驱动器根路径执行不带 `-Filter` 的 `Get-ChildItem -LiteralPath ... -ErrorAction Stop`——五个全部执行成功、拿到正常的非负整数计数，全程没有打印任何一个子项名称或环境变量内容。`nonfs_filter_star_not_supported=true` 对同样五个路径把参数改成显式 `-Filter '*'`，结果五次全部抛错，且每次捕获到的异常类型名都精确是 `'PSNotSupportedException'`、`FullyQualifiedErrorId` 首段精确是 `'NotSupported'`。`nonfs_filter_miss_not_supported=true` 再把过滤值换成根本不可能匹配任何项的 `'zzzz_unlikely_999*'`，五次依然全部抛同样的 `'PSNotSupportedException'` 和 `'NotSupported'`。这说明只要绑定了 `-Filter` 参数，提供程序就不关心你传的是什么模式，直接按能力位拒绝；它和 `FileSystem` 上「无匹配返回 0 项」完全是两码事。

最后三条实用标记回答根路径拼法、替代筛选与动作分流。`drive_root_path_vs_root_prop=true` 先断言 `Alias` 驱动器的 `.Root` 等于空串 `''`（证明直接当 `-LiteralPath` 会撞空串验证），再确认 `$pd.Name + ':\'` 非空且全 ASCII，并在该拼接路径上验证 `-Filter '*'` 抛 `PSNotSupportedException` 而非 `'ParameterBindingException'`——说明请求已穿过参数绑定层到达能力检查层。`where_object_cross_provider_alt=true` 对 `Alias` 和 `Environment` 根先普通 `Get-ChildItem -LiteralPath` 再接 `Where-Object { $_.Name -like '*' }`，两次都成功且计数不小于 `1`（只对计数判断不打印名称），给出兼容写法实测依据。`missing_provider_error_action_split=true` 对未知名 `'NoSuchProviderZZ999'` 验证 `-ErrorAction Stop` 抛 `'ProviderNotFoundException'`（FQID 首段 `'ProviderNotFound'`），而 `-ErrorAction SilentlyContinue` 配 `@(...)` 返回 `0` 个且标准错误流干净。`band_vs_string_capability_check=true` 则对六个实例统一核对 `-band` 与整数算术：六个都含 `ShouldProcess` 位 `16`，`Registry` 为 `80`（`16 + 64`）含 `Transactions`，`FileSystem` 为 `52`（`4 + 16 + 32`）含 `Filter` 与 `Credentials`，其余四个严格为 `16` 且不含 `Filter` 与 `Transactions`——位运算比解析 `.ToString()` 字符串更稳。

## 注意事项与适用边界

- 非 FS 驱动器不是忽略 `-Filter` 而是拒绝执行：只要显式传了该参数（哪怕值为 `'*'` 或无匹配前缀）就抛 `PSNotSupportedException` 首段 `NotSupported`，必须先查能力位再决定是否传参。
- 跨驱动器巡检日志里不要打印环境变量值、别名目标或注册表子项名；只记录计数、布尔值、异常类型名和 FQID 按逗号切分后的首段，既跨语言可读又避免泄漏本机环境信息。
- 枚举在 `System.Management.Automation.Provider` 子命名空间下，用 `$prov.Capabilities.GetType()` 动态取并用 `-band` 判断位标志。
- 测试脚本若需在系统临时目录建文件，只用带随机 GUID 的专属子目录并在 `finally` 中递归清理；清理动作严格限定在该子目录路径，绝不触碰驱动器原有内容。

