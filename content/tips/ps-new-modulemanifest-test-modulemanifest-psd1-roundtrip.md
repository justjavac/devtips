---
title: New-ModuleManifest 清单往返与校验实测
slug: ps-new-modulemanifest-test-modulemanifest-psd1-roundtrip
summary: 实测 .psd1 生成编码、数据解析类型、清单校验边界与三阶段报错 FQID。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-08-07'
publishedAt: '2026-08-07'
tags:
- powershell
- modulemanifest
- psd1
- automation
---

本文在 Windows PowerShell 5.1 中用临时目录实测 `New-ModuleManifest` 生成 `.psd1` 清单、`Import-PowerShellDataFile` 解析数据与 `Test-ModuleManifest` 校验清单这三步的真实往返行为。

模块清单文件 `.psd1` 看起来像普通 PowerShell 脚本，但它是「数据文件」而不是让你随便执行模块代码的入口。很多人写完模块后跳过清单直接用 `New-Module` 在内存里动态建模块，一旦要把模块打包发布，就必须面对磁盘上的 `.psd1`：它是什么编码、为什么同样参数两次生成的文本不一样、`-ModuleVersion` 参数明明绑定成版本对象为什么读回来是字符串、`FunctionsToExport` 单元素时为什么不是数组。本篇全程不执行 `Import-Module`，只通过数据解析器、静态语法解析器和 `Test-ModuleManifest` 来观察清单本身，安全且聚焦。

参考探针之外，我们在本机还挖出了三个极易被忽略的细节。第一，不传 `-RootModule` 时生成的最小清单里根本没有 `RootModule` 键，用哈希表索引器读到的是 `$null`，之前常见的「默认空字符串」只是先强转成 `[string]` 造成的错觉。第二，`New-ModuleManifest` 对自定义 `-PrivateData` 哈希表里的值会统一做字符串化：整数 42 读回变成字符串 `42`，嵌套哈希表甚至会变成字符串 `System.Collections.Hashtable`，结构化自定义配置必须先转成 JSON 字符串再存。第三，`Test-ModuleManifest` 校验通过既不代表 `RootModule` 文件真实存在，也不代表清单声明的函数在根模块脚本里真定义了。

另外，`Test-ModuleManifest` 在同一 PowerShell 会话里对共享同一个非空 `RootModule` 路径的不同清单存在导出函数缓存复用现象：先测 A 再测同根模块的 B 时，B 的版本号和模块名是 B 自己的，但 `ExportedFunctions` 却可能还是 A 的列表。再加上 `New-ModuleManifest` 没有 `-Force` 参数却会直接静默覆盖已有文件，自动化流水线若只凭「命令没报错」判断发布产物正确性非常危险。本文会把这些现象连同精确的异常类型、FQID 首段和防护断言一起用实测输出钉死。

## 操作与核心参数

核心代码在系统临时盘下用固定 GUID 生成一份模块清单和一份带 `PrivateData` 的清单，演示 UTF-16LE 字节头、`PassThru` 文本一致、解析值的类型、嵌套槽位归属、`Test-ModuleManifest` 返回对象类型，以及根模块缺失不告警和两类典型损坏的异常类型加 FQID 组合。

代码绝不把 `.psd1` 原始文本或注释行打到终端（PowerShell 5.1 内置模板注释含本地化中文，直接打印会污染非 ASCII 输出），所有命令返回值都用变量或 `$null` 接住，最后 `finally` 清理临时目录。输出里的 `pd_keys=PSData,Vendor` 直观说明自定义键 `Vendor` 与内置 `PSData` 平级；`ghost_warn=0 root_exists=False` 则是「清单测试通过但根模块文件不存在」的直接证据。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::Out.NewLine = [string][char]10
$td = Join-Path $env:TEMP ('nmm_core_' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $td | Out-Null
function Get-TmErr([string]$P) {
  try {
    $null = Test-ModuleManifest -Path $P -ErrorAction Stop
    return 'NO_ERR'
  } catch {
    return ($_.Exception.GetType().Name + '/' + (($_.FullyQualifiedErrorId -split ',')[0]))
  }
}
try {
  $g = [guid]'11111111-2222-3333-4444-555555555555'
  $psm = Join-Path $td 'demo_mod.psm1'
  Set-Content -LiteralPath $psm -Value 'function Get-DemoValue { 42 }' -Encoding ASCII
  $man = Join-Path $td 'mod_core.psd1'
  $ret = New-ModuleManifest -Path $man -RootModule 'demo_mod.psm1' -ModuleVersion '1.2.3' -Guid $g -Author 'CoreAuthor' -FunctionsToExport @('Get-DemoValue') -CmdletsToExport @() -PassThru -ErrorAction Stop
  $b = [System.IO.File]::ReadAllBytes($man)
  $t = [System.IO.File]::ReadAllText($man)
  $bom = ($b[0..2] | ForEach-Object { $_.ToString('X2') }) -join ''
  [Console]::Out.WriteLine('bom_hex=' + $bom)
  [Console]::Out.WriteLine('lines=' + [System.IO.File]::ReadAllLines($man).Count)
  [Console]::Out.WriteLine('pass_thru_eq_text=' + [string]($ret -eq $t))
  $d = Import-PowerShellDataFile -LiteralPath $man -ErrorAction Stop
  [Console]::Out.WriteLine('mv_type=' + $d['ModuleVersion'].GetType().Name + ' mv_val=' + [string]$d['ModuleVersion'])
  [Console]::Out.WriteLine('fn_type=' + $d['FunctionsToExport'].GetType().Name + ' fn_cnt=' + @($d['FunctionsToExport']).Count)
  $pdMan = Join-Path $td 'pd_core.psd1'
  $null = New-ModuleManifest -Path $pdMan -Author 'P' -Guid $g -Tags @('a','b') -PrivateData @{ Vendor = 'Acme' } -ErrorAction Stop
  $dp = Import-PowerShellDataFile -LiteralPath $pdMan -ErrorAction Stop
  $pdK = @($dp['PrivateData'].Keys | ForEach-Object { [string]$_ } | Sort-Object)
  [Console]::Out.WriteLine('pd_keys=' + ($pdK -join ','))
  $tagsCnt = @($dp['PrivateData']['PSData']['Tags']).Count
  [Console]::Out.WriteLine('tags_in_psdata=' + $tagsCnt + ' top_tags_null=' + [string]($null -eq $dp['Tags']))
  $tm = Test-ModuleManifest -Path $man -ErrorAction Stop
  [Console]::Out.WriteLine('tm_name=' + $tm.Name + ' ver=' + $tm.Version.ToString() + ' cls=' + $tm.GetType().Name)
  $mMiss = Join-Path $td 'ghost_mod.psd1'
  $null = New-ModuleManifest -Path $mMiss -RootModule 'missing_ghost_root.psm1' -Author 'G' -FunctionsToExport @('GhostFn') -ErrorAction Stop
  $tmMiss = Test-ModuleManifest -Path $mMiss -ErrorAction Stop -WarningVariable mw -WarningAction Continue
  $ghostExists = Test-Path (Join-Path $td $tmMiss.RootModule)
  [Console]::Out.WriteLine('ghost_warn=' + @($mw).Count + ' root_exists=' + [string]$ghostExists)
  [Console]::Out.WriteLine('no_path=' + (Get-TmErr (Join-Path $td 'no_such.psd1')))
  $badHt = Join-Path $td 'bad_ht.psd1'
  Set-Content -LiteralPath $badHt -Value 'ModuleVersion = "1.0"' -Encoding ASCII
  [Console]::Out.WriteLine('non_ht=' + (Get-TmErr $badHt))
} finally {
  Remove-Item -LiteralPath $td -Recurse -Force -ErrorAction SilentlyContinue
}
```

| 实测输出、类型与边界 | 输入与默认值行为 | 实测输出、类型与边界 |
|---|---|---|
| `New-ModuleManifest` 参数签名面 | 37 个非通用参数，单个参数集；`Path` 位置 0 必填，支持位置传参 | `-ModuleVersion` 参数类型为 `System.Version`；支持 `WhatIf` 和 `Confirm`，无 `Force` 参数 |
| `-PassThru` 与文件编码 | 不传时不返回对象；传 `-PassThru` 返回生成的清单全文文本 | 返回 `System.String` 且与读盘文本完全相等；文件为 UTF-16LE，首字节 `FF FE`、前 3 字节 hex `FFFE23` |
| `-ModuleVersion` 与 `-Guid` 落盘 | 绑定参数时 `ModuleVersion` 转 `Version`，`Guid` 可传固定 GUID 或省略自动生成 | 解析后两者都是 `String`（版本 `'1.2.3'` 不变成 `Version` 对象）；省略 GUID 时随机生成且长度恒 36 |
| `FunctionsToExport` 与 `CmdletsToExport` | 单元素数组与多元素数组在序列化时写法不同；显式空数组写成 `@()` | 单元素函数导出读回标量 `String`（`@()` 包一下计数为 1）；2 个为 `Object[]`；空 cmdlets 为 `Object[]` 计数 0 |
| 最小清单默认字段 | 只传 `Path`、`-Author` 和固定 `-Guid`（不传 RootModule、Description） | 顶层仅 10 个键且不含 `RootModule` 键本身；`ModuleVersion` 默认 `'1.0'`；导出列表为空 `Object[]` |
| `-Tags`、`-ProjectUri` 与 `-LicenseUri` | 属于内置清单扩展元数据参数 | 解析后位于 `PrivateData` 下的 `PSData` 子哈希表中，顶层同名键取值为 `$null`；单 tag 也塌缩成 `String` |
| `-PrivateData` 自定义键 | 用户传入的哈希表键值对与内置 `PSData` 键平级放入第一层 | 自定义值统一字符串化：整数 42 读回 `String`，嵌套哈希表读回类型名字符串；可传 JSON 字符串绕过 |
| `Test-ModuleManifest` 返回值与参数 | 非通用参数仅 `Path` 一个；成功时返回 `PSModuleInfo` 对象 | `.Name` 取清单文件名去扩展名而非根模块名；`.Version` 为强类型 `System.Version`；列出声明的导出项 |

## 持续集成流水线生成并校验模块清单产物

假设你在维护一个内部 PowerShell 模块的 CI 发布流水线，构建脚本要自动维护 `.psd1` 清单并打包发布。以前的脚本只要 `New-ModuleManifest` 退出码为 0 就把产物目录发出去，结果踩过三个坑：输出路径指错，把旁边手维护清单的内容静默覆盖了；`RootModule` 文件名拼错，清单引用了不存在的文件，`Test-ModuleManifest` 却一声不吭地通过；运维直接 diff 原始文本看到大量注释差异，误以为配置变了。

正确的流水线分三层做防护。第一层生成时把 `Guid` 固定为项目预留值（避免每次随机变化导致下游按 GUID 锁定依赖失效），字段尽量显式传全。写文件前先用 `Test-Path` 检查目标路径并决定备份策略，因为它没有 `-Force` 参数也没有防覆盖保护，重复调用是整文件替换，上次写过而这次没传的 `Description` 等键会直接消失。生成后如需文本留存，`-PassThru` 返回的字符串可直接与读盘全文比对。

第二层语义核对一律用 `Import-PowerShellDataFile` 读解析数据，不要 diff 原始字节或文本。实测同参数写到 `mod_a.psd1` 与 `mod_b.psd1` 时原文本不相等（注释含文件名和日期），但解析后的键集合与字符串值完全一致。读取时统一用索引器加 `@(...)` 包装列表字段：`FunctionsToExport` 单元素时是 `String` 标量而非数组，盲调数组方法会踩空。自定义 `-PrivateData` 只放简单字符串最省心；若含嵌套表或数字类型，先 `ConvertTo-Json -Compress` 成字符串存入，读取再 `ConvertFrom-Json` 还原，实测数字属性能恢复成 `Int32`。

第三层发布门禁组合使用 `Test-ModuleManifest` 与文件检查。先以 `-ErrorAction Stop` 和 `-WarningVariable` 收集错误与警告确认清单结构合法，随后必须额外执行 `Test-Path` 拼上返回对象的 `RootModule` 确认物理文件存在，再用解析哈希表核对版本字符串与 `Author` 等字段。整个过程不需要也不应该 `Import-Module`：本篇实测跑完所有步骤后，会话里 `Get-Command` 与 `Get-Module` 都查不到模块函数，既校验了产物又零代码执行风险。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
function Get-TmErr([string]$P) {
  try {
    $null = Test-ModuleManifest -Path $P -ErrorAction Stop
    return 'NO_ERR'
  } catch {
    return ($_.Exception.GetType().Name + '|' + (($_.FullyQualifiedErrorId -split ',')[0]))
  }
}

$td = Join-Path $env:TEMP ('nmm_b_' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $td | Out-Null
$checks = @{}
$order = @(
  'command_param_metadata',
  'pass_thru_utf16_and_lines',
  'same_params_parsed_semantic_equal',
  'parsed_scalar_string_types',
  'export_single_vs_empty_array',
  'minimal_defaults_and_guid_len',
  'privatedata_builtin_vs_custom',
  'test_manifest_module_info',
  'missing_rootmodule_not_caught',
  'three_manifest_failure_fqids'
)

try {
  $nm = Get-Command New-ModuleManifest
  $commonNames = @('Verbose','Debug','ErrorAction','WarningAction','InformationAction','ErrorVariable','WarningVariable','InformationVariable','OutVariable','OutBuffer','PipelineVariable','WhatIf','Confirm')
  $nc = @($nm.ParameterSets[0].Parameters | Where-Object { $commonNames -notcontains $_.Name })
  $pPath = $nm.ParameterSets[0].Parameters | Where-Object { $_.Name -eq 'Path' }
  $pVer = $nm.ParameterSets[0].Parameters | Where-Object { $_.Name -eq 'ModuleVersion' }
  $checks['command_param_metadata'] = (
    $nm.ParameterSets.Count -eq 1 -and
    $nc.Count -eq 37 -and
    $pPath.Position -eq 0 -and
    $pPath.IsMandatory -eq $true -and
    $pVer.ParameterType.FullName -eq 'System.Version' -and
    $nm.Parameters.ContainsKey('WhatIf') -and
    $nm.Parameters.ContainsKey('Confirm') -and
    (-not $nm.Parameters.ContainsKey('Force'))
  )

  $modFile = Join-Path $td 'demo_mod.psm1'
  Set-Content -LiteralPath $modFile -Value 'function Get-DemoValue { 42 }' -Encoding ASCII
  $fixedGuid = [guid]'11111111-2222-3333-4444-555555555555'
  $manA = Join-Path $td 'mod_a.psd1'
  $manB = Join-Path $td 'mod_b.psd1'
  $rA = New-ModuleManifest -Path $manA -RootModule 'demo_mod.psm1' -ModuleVersion '1.2.3' -Guid $fixedGuid -Author 'DevAuthor' -Description 'Demo desc' -FunctionsToExport @('Get-DemoValue') -CmdletsToExport @() -PassThru -ErrorAction Stop
  $noPt = New-ModuleManifest -Path $manB -RootModule 'demo_mod.psm1' -ModuleVersion '1.2.3' -Guid $fixedGuid -Author 'DevAuthor' -Description 'Demo desc' -FunctionsToExport @('Get-DemoValue') -CmdletsToExport @() -ErrorAction Stop

  $bA = [System.IO.File]::ReadAllBytes($manA)
  $txtA = [System.IO.File]::ReadAllText($manA)
  $txtB = [System.IO.File]::ReadAllText($manB)
  $linesA = [System.IO.File]::ReadAllLines($manA)
  $bomHex3 = ($bA[0..2] | ForEach-Object { $_.ToString('X2') }) -join ''
  $checks['pass_thru_utf16_and_lines'] = (
    $rA.GetType().FullName -eq 'System.String' -and
    ($rA -eq $txtA) -and
    ($null -eq $noPt) -and
    $bA[0] -eq 0xFF -and $bA[1] -eq 0xFE -and $bA[3] -eq 0x00 -and
    $bomHex3 -eq 'FFFE23' -and
    $linesA.Count -eq 123
  )

  $dA = Import-PowerShellDataFile -LiteralPath $manA -ErrorAction Stop
  $dB = Import-PowerShellDataFile -LiteralPath $manB -ErrorAction Stop
  $keysA = @($dA.Keys | ForEach-Object { [string]$_ } | Sort-Object)
  $keysB = @($dB.Keys | ForEach-Object { [string]$_ } | Sort-Object)
  $valsSame = $true
  foreach ($k in $keysA) {
    if ([string]$dA[$k] -ne [string]$dB[$k]) { $valsSame = $false }
  }
  $expectedKeys = 'AliasesToExport,Author,CmdletsToExport,CompanyName,Copyright,Description,FunctionsToExport,GUID,ModuleVersion,PrivateData,RootModule,VariablesToExport'
  $checks['same_params_parsed_semantic_equal'] = (
    $dA.GetType().FullName -eq 'System.Collections.Hashtable' -and
    ($txtA -ne $txtB) -and
    ($keysA -join ',') -eq $expectedKeys -and
    $keysA.Count -eq 12 -and
    ($keysA -join ',') -eq ($keysB -join ',') -and
    $valsSame
  )

  $checks['parsed_scalar_string_types'] = (
    [string]$dA['ModuleVersion'] -eq '1.2.3' -and
    $dA['ModuleVersion'].GetType().Name -eq 'String' -and
    $dA.ContainsKey('GUID') -and
    [string]$dA['GUID'] -eq '11111111-2222-3333-4444-555555555555' -and
    $dA['GUID'].GetType().Name -eq 'String' -and
    [string]$dA['RootModule'] -eq 'demo_mod.psm1' -and
    [string]$dA['Author'] -eq 'DevAuthor'
  )

  $fExp = $dA['FunctionsToExport']
  $cmdExp = $dA['CmdletsToExport']
  $checks['export_single_vs_empty_array'] = (
    $fExp.GetType().Name -eq 'String' -and
    [string]$fExp -eq 'Get-DemoValue' -and
    @($fExp).Count -eq 1 -and
    $cmdExp.GetType().Name -eq 'Object[]' -and
    @($cmdExp).Count -eq 0 -and
    @($dA['AliasesToExport']).Count -eq 1
  )

  $minMan = Join-Path $td 'min_fixed.psd1'
  $null = New-ModuleManifest -Path $minMan -Author 'MinA' -Guid $fixedGuid -ErrorAction Stop
  $dMin = Import-PowerShellDataFile -LiteralPath $minMan -ErrorAction Stop
  $randMan = Join-Path $td 'min_rand.psd1'
  $null = New-ModuleManifest -Path $randMan -Author 'MinB' -ErrorAction Stop
  $dR = Import-PowerShellDataFile -LiteralPath $randMan -ErrorAction Stop
  $gs = [string]$dR['GUID']
  $gTmp = [guid]::Empty
  $gParseOk = [guid]::TryParse($gs, [ref]$gTmp)
  $minKeys = @($dMin.Keys | ForEach-Object { [string]$_ } | Sort-Object)
  $checks['minimal_defaults_and_guid_len'] = (
    (-not $dMin.ContainsKey('RootModule')) -and
    ($null -eq $dMin['RootModule']) -and
    ($minKeys -join ',') -eq 'AliasesToExport,Author,CmdletsToExport,CompanyName,Copyright,FunctionsToExport,GUID,ModuleVersion,PrivateData,VariablesToExport' -and
    [string]$dMin['ModuleVersion'] -eq '1.0' -and
    $dMin['CmdletsToExport'].GetType().Name -eq 'Object[]' -and
    $dMin['FunctionsToExport'].GetType().Name -eq 'Object[]' -and
    @($dMin['FunctionsToExport']).Count -eq 0 -and
    @($dMin['CmdletsToExport']).Count -eq 0 -and
    $gs.Length -eq 36 -and
    $gParseOk -and
    $gs -ne [string]$dMin['GUID']
  )

  $pdMan = Join-Path $td 'pd_mod.psd1'
  $null = New-ModuleManifest -Path $pdMan -Author 'PD' -ModuleVersion '2.0.1' -Guid $fixedGuid -PrivateData @{ Vendor = 'Acme'; Build = 42 } -Tags @('t1','t2') -ProjectUri 'https://example.com/proj' -ErrorAction Stop
  $txtPd = [System.IO.File]::ReadAllText($pdMan)
  $dPd = Import-PowerShellDataFile -LiteralPath $pdMan -ErrorAction Stop
  $pdTopKeys = @($dPd.Keys | ForEach-Object { [string]$_ } | Sort-Object)
  $pdVal = $dPd['PrivateData']
  $pdKeys = @($pdVal.Keys | ForEach-Object { [string]$_ } | Sort-Object)
  $psSub = $pdVal['PSData']
  $psKeys = @($psSub.Keys | ForEach-Object { [string]$_ } | Sort-Object)
  $checks['privatedata_builtin_vs_custom'] = (
    ($pdTopKeys -join ',') -eq 'AliasesToExport,Author,CmdletsToExport,CompanyName,Copyright,FunctionsToExport,GUID,ModuleVersion,PrivateData,VariablesToExport' -and
    $pdVal.GetType().FullName -eq 'System.Collections.Hashtable' -and
    ($pdKeys -join ',') -eq 'Build,PSData,Vendor' -and
    ($psKeys -join ',') -eq 'ProjectUri,Tags' -and
    [string]$pdVal['Vendor'] -eq 'Acme' -and
    [string]$pdVal['Build'] -eq '42' -and
    ($null -eq $dPd['Tags']) -and
    ($null -eq $dPd['ProjectUri']) -and
    @($psSub['Tags']).Count -eq 2 -and
    $psSub['ProjectUri'].GetType().Name -eq 'String' -and
    [string]$psSub['ProjectUri'] -eq 'https://example.com/proj' -and
    $txtPd.Contains('Vendor') -and $txtPd.Contains('Acme') -and $txtPd.Contains('PSData')
  )

  $tmA = Test-ModuleManifest -Path $manA -ErrorAction Stop
  $tmRootExists = Test-Path (Join-Path $td $tmA.RootModule)
  $checks['test_manifest_module_info'] = (
    $tmA.GetType().FullName -eq 'System.Management.Automation.PSModuleInfo' -and
    $tmA.Name -eq 'mod_a' -and
    $tmA.Version.GetType().FullName -eq 'System.Version' -and
    $tmA.Version.ToString() -eq '1.2.3' -and
    $tmA.RootModule -eq 'demo_mod.psm1' -and
    (($tmA.ExportedFunctions.Keys | Sort-Object) -join ',') -eq 'Get-DemoValue' -and
    @($tmA.ExportedCmdlets.Keys).Count -eq 0 -and
    $tmRootExists
  )

  $manMissMod = Join-Path $td 'miss_mod.psd1'
  $null = New-ModuleManifest -Path $manMissMod -RootModule 'nonexistent_mod_file_zz.psm1' -Author 'X' -FunctionsToExport @('GhostFn') -ErrorAction Stop
  $tmMiss = Test-ModuleManifest -Path $manMissMod -ErrorAction Stop -WarningVariable tmWv -WarningAction Continue
  $tmMissRootExists = Test-Path (Join-Path $td $tmMiss.RootModule)
  $checks['missing_rootmodule_not_caught'] = (
    $tmMiss.GetType().FullName -eq 'System.Management.Automation.PSModuleInfo' -and
    $tmMiss.Name -eq 'miss_mod' -and
    @($tmMiss.ExportedFunctions.Keys).Count -eq 1 -and
    (($tmMiss.ExportedFunctions.Keys -join ',') -eq 'GhostFn') -and
    @($tmWv).Count -eq 0 -and
    (-not $tmMissRootExists)
  )

  $noSuchPsd = Join-Path $td 'no_such_psd.psd1'
  $bad1 = Join-Path $td 'bad1.psd1'
  Set-Content -LiteralPath $bad1 -Value 'ModuleVersion = "1.0"' -Encoding ASCII
  $bad2 = Join-Path $td 'bad2.psd1'
  $null = New-ModuleManifest -Path $bad2 -Author 'X' -ModuleVersion '1.0' -ErrorAction Stop
  $tBad2 = [System.IO.File]::ReadAllText($bad2).Replace("ModuleVersion = '1.0'", "ModuleVersion = '9.8.7.6.5'")
  [System.IO.File]::WriteAllText($bad2, $tBad2, [System.Text.Encoding]::ASCII)
  $e1 = Get-TmErr $noSuchPsd
  $e2 = Get-TmErr $bad1
  $e3 = Get-TmErr $bad2
  $checks['three_manifest_failure_fqids'] = (
    $e1 -eq 'FileNotFoundException|Modules_ModuleNotFound' -and
    $e2 -eq 'MissingMemberException|Modules_InvalidManifest' -and
    $e3 -eq 'ArgumentException|Modules_InvalidManifest'
  )
} finally {
  Remove-Item -LiteralPath $td -Recurse -Force -ErrorAction SilentlyContinue
}

$cleaned = -not (Test-Path $td)
if (-not $cleaned) { [Console]::Error.WriteLine('tmp not cleaned'); exit 1 }
foreach ($k in $order) {
  if ($checks[$k] -ne $true) { [Console]::Error.WriteLine('check failed: ' + $k); exit 1 }
}
foreach ($k in $order) { [Console]::Out.WriteLine($k + '=true') }
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
command_param_metadata=true
pass_thru_utf16_and_lines=true
same_params_parsed_semantic_equal=true
parsed_scalar_string_types=true
export_single_vs_empty_array=true
minimal_defaults_and_guid_len=true
privatedata_builtin_vs_custom=true
test_manifest_module_info=true
missing_rootmodule_not_caught=true
three_manifest_failure_fqids=true
```

![New-ModuleManifest 清单往返与校验实测 终端实测输出截图](/images/ps-new-modulemanifest-test-modulemanifest-psd1-roundtrip-output.png)

`command_param_metadata=true` 确认了 `New-ModuleManifest` 的参数契约：参数集数量为 1，排除 11 个通用参数再加 `WhatIf` 与 `Confirm` 共 13 个名字后，非通用参数精确为 37 个。从 `ParameterSets[0].Parameters` 用 `Where-Object` 按名字筛出的 `Path` 参数 `Position` 为 0、`IsMandatory` 为 True；`ModuleVersion` 的 `ParameterType.FullName` 为 `System.Version`，说明版本字符串在绑定阶段就转成了版本对象。同时 `Parameters.ContainsKey` 确认有 `WhatIf` 与 `Confirm` 而没有 `Force`。

`pass_thru_utf16_and_lines=true` 揭示文件格式。传 `-PassThru` 时返回值类型全名为 `System.String` 且与 `ReadAllText` 读出的全文完全相等；不传 `-PassThru` 时返回 `$null`。字节头 `bA[0]` 为 `0xFF`、`bA[1]` 为 `0xFE`、`bA[2]` 是 `0x23`（`#` 的低字节）、`bA[3]` 为 `0x00`，前 3 字节十六进制为 `FFFE23`，证明文件是带 BOM 的 UTF-16LE 而非 UTF-8；在这组固定参数下行数为 123。

`same_params_parsed_semantic_equal=true` 与 `parsed_scalar_string_types=true` 说明为什么不能 diff 原文本。相同参数写到不同文件名的 `mod_a` 与 `mod_b`，原始文本不相等，但 `Import-PowerShellDataFile` 解析出的都是 `System.Collections.Hashtable`，键数为 12，排序键串精确等于含大写 `GUID` 的那串 12 个键（含 `Description` 和 `RootModule`，不含顶层 `Tags`），所有键按字符串比较值完全一致。尽管参数是版本和 GUID 对象，解析后 `ModuleVersion` 值 `'1.2.3'`、`GUID` 固定值和 `RootModule` 值的类型名全部是 `String`。

导出和最小默认值看 `export_single_vs_empty_array=true` 与 `minimal_defaults_and_guid_len=true`。前者确认单元素 `@('Get-DemoValue')` 写入 `FunctionsToExport` 后解析为标量 `String`、用 `@(...)` 包起来计数为 1；显式 `@()` 的 `CmdletsToExport` 则是 `Object[]` 且计数 0，未传的 `AliasesToExport` 计数为 1。后者测只传 Path、Author 和固定 Guid 的最小清单：顶层只有 10 个键，`ContainsKey('RootModule')` 为 False 且索引器返回 `$null`（先前参考探针用 `[string]` 强转才显示为空串），`ModuleVersion` 默认 `'1.0'` 而非 `'1.0.0'`，两个导出列表都是空 `Object[]`；省略 `-Guid` 时随机生成的字符串长度恒为 36、`TryParse` 通过且不同于固定 GUID。

嵌套槽位、模块对象与三类错误分别由 `privatedata_builtin_vs_custom=true`、`test_manifest_module_info=true`、`missing_rootmodule_not_caught=true` 和 `three_manifest_failure_fqids=true` 覆盖。`PrivateData` 键排序为 `Build,PSData,Vendor`，自定义键与 `PSData` 平级；`PSData` 下键为 `ProjectUri,Tags`，Tags 计数 2、URI 是 `String` 值，顶层两个同名键均为 `$null`，文件文本三个 ASCII `Contains` 检查都为 True。`Test-ModuleManifest` 返回 `PSModuleInfo`，`.Name` 是清单文件名 `mod_a` 而非根模块名，`.Version` 是 `System.Version` 且文本 `'1.2.3'`，`.RootModule` 为 `demo_mod.psm1`，导出函数只有 `Get-DemoValue`、cmdlet 计数 0。根模块缺失时测试不报错、`tmWv` 警告为 0、`GhostFn` 计数 1，但 `Test-Path` 根模块文件为 False。三类失败精确匹配：缺路径为 `FileNotFoundException` 配 `Modules_ModuleNotFound`，无 `@{ }` 裸赋值为 `MissingMemberException` 配 `Modules_InvalidManifest`，版本改成 `'9.8.7.6.5'` 为 `ArgumentException` 配 `Modules_InvalidManifest`。

## 常见报错与排查对照

下面这张表汇总了生成、解析和校验 `.psd1` 三个阶段最容易混淆的现象。注意区分「命令报错失败」和「命令成功但前提不成立」两类问题：像 `Test-ModuleManifest` 在根模块缺失时静默通过、自定义 `-PrivateData` 被字符串化这类情况都不会给你任何异常提示，必须在脚本里主动加对应断言才能拦住。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 对比两份 `.psd1` 文本发现 diff 很大 | 内置模板注释含目标文件名与生成日期，原始文本随文件名或跨天变化 | 用 `Import-PowerShellDataFile` 解析后比较键集合与字段值，忽略注释差异 |
| 读 `ModuleVersion` 想直接调 `Version` 方法 | PSD1 里存的是字符串字面量，`Import-PowerShellDataFile` 解析为 `String` | 用 `[version]` 自行转换或从 `Test-ModuleManifest` 返回对象的 `.Version` 取强类型 |
| 单元素导出列表被当数组遍历出错 | 单元素 `FunctionsToExport` 和单元素 `Tags` 都被写成标量字符串字面量 | 读取后统一用 `@(...)` 包装再取 `.Count` 或遍历，兼容标量与数组 |
| 顶层取 `Tags` 或 `ProjectUri` 得到 `$null` | 内置扩展字段被放在 `PrivateData['PSData']` 下而非顶层数据键 | 改从 `PrivateData` 哈希表的 `PSData` 子哈希表索引取值 |
| 自定义 `PrivateData` 嵌套表读回变成字符串 | `New-ModuleManifest` 对自定义键的值统一调用字符串化后写入 PSD1 | 自定义复杂结构先用 `ConvertTo-Json -Compress` 编码为字符串，读回再 `ConvertFrom-Json` |
| `Test-ModuleManifest` 通过但模块文件缺失 | 它只校验清单结构与声明元数据，不验证 `RootModule` 物理文件存在 | 额外执行 `Test-Path (Join-Path 目录 RootModule)` 检查文件真实存在 |
| 按 .NET 异常类型区分所有清单损坏原因 | 同为 `Modules_InvalidManifest` 首段 FQID，底层类型可能是 `MissingMemberException` 或 `ArgumentException` | 统一取 `FullyQualifiedErrorId` 逗号前首段做归类键，再结合类型名细化提示 |
| 重新生成清单后旧的 `Description` 丢了 | `New-ModuleManifest` 无 `-Force` 参数且直接整文件覆盖，不做键级合并 | 生成前用 `Test-Path` 判断备份；把完整期望参数一次传齐并回读核对 |

## 清单缓存、字符串化与三类失败阶段的实证

进阶脚本聚焦参考探针没有覆盖、但自动化流水线天天会撞上的深层机制：整文件静默覆盖的键消失证据、标量塌缩在 `Tags` 上的表现、自定义 `PrivateData` 全值字符串化与 JSON 规避方案、同根模块多清单的导出函数缓存、声明导出与根模块实际函数脱钩，以及「生成绑定 / 清单校验 / 纯数据解析」三个阶段对同一坏字段的不同反应。

所有测试都在同一个隔离 PowerShell 进程内按严格顺序执行，每个需要独立观察 `ExportedFunctions` 的用例都使用专属的 `RootModule` 文件名，只有专门验证缓存的那一组故意共享根模块路径，从而保证结论干净可复现。

```powershell
$ErrorActionPreference = 'Stop'
function Get-StageInfo([string]$Stage, [string]$P) {
  try {
    if ($Stage -eq 'tm') {
      $null = Test-ModuleManifest -Path $P -ErrorAction Stop
    } elseif ($Stage -eq 'pd') {
      $null = Import-PowerShellDataFile -LiteralPath $P -ErrorAction Stop
    } else {
      $null = New-ModuleManifest -Path $P -Author 'B' -ModuleVersion '9.8.7.6.5' -ErrorAction Stop
    }
    return 'NO_ERR'
  } catch {
    return ($_.Exception.GetType().Name + '|' + (($_.FullyQualifiedErrorId -split ',')[0]))
  }
}

$td = Join-Path $env:TEMP ('nmm_a_' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $td | Out-Null
$checks = @{}
$order = @(
  'overwrite_replaces_without_force',
  'tm_single_param_and_positional_new',
  'single_collapse_in_tags_and_funcs',
  'privatedata_values_all_stringified',
  'privatedata_json_workaround',
  'same_rootmodule_export_cache_hit',
  'declared_exports_not_in_psm1',
  'new_vs_test_bad_version_errors',
  'non_hashtable_rejected_differently',
  'no_module_executed_and_bom_math'
)

try {
  $fixedGuid = [guid]'11111111-2222-3333-4444-555555555555'

  $ovMan = Join-Path $td 'ov.psd1'
  $null = New-ModuleManifest -Path $ovMan -Author 'First' -Description 'OldDesc' -Guid $fixedGuid -ErrorAction Stop
  $null = New-ModuleManifest -Path $ovMan -Author 'Second' -Guid $fixedGuid -ErrorAction Stop
  $dOv = Import-PowerShellDataFile -LiteralPath $ovMan -ErrorAction Stop
  $checks['overwrite_replaces_without_force'] = (
    [string]$dOv['Author'] -eq 'Second' -and
    (-not $dOv.ContainsKey('Description')) -and
    [string]$dOv['GUID'] -eq '11111111-2222-3333-4444-555555555555'
  )

  $tmCmd = Get-Command Test-ModuleManifest
  $commonNames = @('Verbose','Debug','ErrorAction','WarningAction','InformationAction','ErrorVariable','WarningVariable','InformationVariable','OutVariable','OutBuffer','PipelineVariable','WhatIf','Confirm')
  $ncT = @($tmCmd.ParameterSets[0].Parameters | Where-Object { $commonNames -notcontains $_.Name })
  $posMan = Join-Path $td 'pos_mod.psd1'
  $null = New-ModuleManifest $posMan -Author 'PosAuthor' -Guid $fixedGuid -ErrorAction Stop
  $dPos = Import-PowerShellDataFile -LiteralPath $posMan -ErrorAction Stop
  $checks['tm_single_param_and_positional_new'] = (
    $tmCmd.ParameterSets.Count -eq 1 -and
    $ncT.Count -eq 1 -and
    $ncT[0].Name -eq 'Path' -and
    (Test-Path $posMan) -and
    [string]$dPos['Author'] -eq 'PosAuthor'
  )

  $mTwo = Join-Path $td 'two_fn.psd1'
  $null = New-ModuleManifest -Path $mTwo -Author 'A' -Guid $fixedGuid -FunctionsToExport @('F1','F2') -ErrorAction Stop
  $dTwo = Import-PowerShellDataFile -LiteralPath $mTwo -ErrorAction Stop
  $mTag1 = Join-Path $td 'tag_one.psd1'
  $null = New-ModuleManifest -Path $mTag1 -Author 'T' -Guid $fixedGuid -Tags @('solo') -LicenseUri 'https://example.com/lic' -ErrorAction Stop
  $dTag1 = Import-PowerShellDataFile -LiteralPath $mTag1 -ErrorAction Stop
  $ps1 = $dTag1['PrivateData']['PSData']
  $ps1Keys = @($ps1.Keys | ForEach-Object { [string]$_ } | Sort-Object)
  $tArr = $dTwo['FunctionsToExport']
  $checks['single_collapse_in_tags_and_funcs'] = (
    $tArr.GetType().Name -eq 'Object[]' -and
    @($tArr).Count -eq 2 -and
    [string]$tArr[0] -eq 'F1' -and [string]$tArr[1] -eq 'F2' -and
    $ps1['Tags'].GetType().Name -eq 'String' -and
    [string]$ps1['Tags'] -eq 'solo' -and
    @($ps1['Tags']).Count -eq 1 -and
    $ps1['LicenseUri'].GetType().Name -eq 'String' -and
    [string]$ps1['LicenseUri'] -eq 'https://example.com/lic' -and
    ($ps1Keys -join ',') -eq 'LicenseUri,Tags' -and
    ($null -eq $dTag1['Tags']) -and ($null -eq $dTag1['LicenseUri'])
  )

  $mStr = Join-Path $td 'str_vals.psd1'
  $null = New-ModuleManifest -Path $mStr -Author 'S' -Guid $fixedGuid -PrivateData @{ Meta = @{ Owner = 'Ops' }; Build = 42 } -Tags @('t1') -ErrorAction Stop
  $dStr = Import-PowerShellDataFile -LiteralPath $mStr -ErrorAction Stop
  $pdStr = $dStr['PrivateData']
  $pdStrKeys = @($pdStr.Keys | ForEach-Object { [string]$_ } | Sort-Object)
  $checks['privatedata_values_all_stringified'] = (
    ($pdStrKeys -join ',') -eq 'Build,Meta,PSData' -and
    $pdStr['Build'].GetType().Name -eq 'String' -and
    [string]$pdStr['Build'] -eq '42' -and
    $pdStr['Meta'].GetType().Name -eq 'String' -and
    [string]$pdStr['Meta'] -eq 'System.Collections.Hashtable' -and
    $pdStr['PSData']['Tags'].GetType().Name -eq 'String' -and
    [string]$pdStr['PSData']['Tags'] -eq 't1'
  )

  $mJson = Join-Path $td 'pdjson.psd1'
  $jsonIn = (@{ Owner = 'Ops'; Retry = 3 } | ConvertTo-Json -Compress)
  $null = New-ModuleManifest -Path $mJson -Author 'J' -Guid $fixedGuid -PrivateData @{ Build = 42; MetaJson = $jsonIn } -ErrorAction Stop
  $dJson = Import-PowerShellDataFile -LiteralPath $mJson -ErrorAction Stop
  $metaJsonStr = $dJson['PrivateData']['MetaJson']
  $objBack = $metaJsonStr | ConvertFrom-Json -ErrorAction Stop
  $checks['privatedata_json_workaround'] = (
    $metaJsonStr.GetType().Name -eq 'String' -and
    [string]$objBack.Owner -eq 'Ops' -and
    $objBack.Retry.GetType().Name -eq 'Int32' -and
    $objBack.Retry -eq 3 -and
    $dJson['PrivateData']['Build'].GetType().Name -eq 'String'
  )

  Set-Content -LiteralPath (Join-Path $td 'cache_root_unique.psm1') -Value 'function Get-DemoValue { 42 }' -Encoding ASCII
  $mCA = Join-Path $td 'ca_cache.psd1'
  $mCB = Join-Path $td 'cb_cache.psd1'
  $null = New-ModuleManifest -Path $mCA -RootModule 'cache_root_unique.psm1' -ModuleVersion '1.0' -Author 'A' -Guid $fixedGuid -FunctionsToExport @('AlphaOnly') -ErrorAction Stop
  $null = New-ModuleManifest -Path $mCB -RootModule 'cache_root_unique.psm1' -ModuleVersion '2.0' -Author 'A' -Guid $fixedGuid -FunctionsToExport @('BetaOnly','GammaOnly') -ErrorAction Stop
  $tmCA = Test-ModuleManifest -Path $mCA -ErrorAction Stop
  $tmCB = Test-ModuleManifest -Path $mCB -ErrorAction Stop
  $mNA = Join-Path $td 'noroot_a.psd1'
  $mNB = Join-Path $td 'noroot_b.psd1'
  $null = New-ModuleManifest -Path $mNA -Author 'A' -Guid $fixedGuid -FunctionsToExport @('NoRootA') -ErrorAction Stop
  $null = New-ModuleManifest -Path $mNB -Author 'A' -Guid $fixedGuid -FunctionsToExport @('NoRootB1','NoRootB2') -ErrorAction Stop
  $tmNA = Test-ModuleManifest -Path $mNA -ErrorAction Stop
  $tmNB = Test-ModuleManifest -Path $mNB -ErrorAction Stop
  $checks['same_rootmodule_export_cache_hit'] = (
    (($tmCA.ExportedFunctions.Keys -join ',') -eq 'AlphaOnly') -and
    (($tmCB.ExportedFunctions.Keys -join ',') -eq 'AlphaOnly') -and
    ($tmCB.Version.ToString() -eq '2.0') -and
    ($tmCB.Name -eq 'cb_cache') -and
    (($tmNA.ExportedFunctions.Keys -join ',') -eq 'NoRootA') -and
    (($tmNB.ExportedFunctions.Keys -join ',') -eq 'NoRootB1,NoRootB2')
  )

  Set-Content -LiteralPath (Join-Path $td 'decl_root_unique.psm1') -Value 'function RealFn { 1 }' -Encoding ASCII
  $mDecl = Join-Path $td 'decl_mod.psd1'
  $null = New-ModuleManifest -Path $mDecl -RootModule 'decl_root_unique.psm1' -Author 'D' -Guid $fixedGuid -FunctionsToExport @('RealFn','MissingFn') -ErrorAction Stop
  $tmDecl = Test-ModuleManifest -Path $mDecl -ErrorAction Stop -WarningVariable dw -WarningAction Continue
  $declRootOk = Test-Path (Join-Path $td $tmDecl.RootModule)
  $checks['declared_exports_not_in_psm1'] = (
    (($tmDecl.ExportedFunctions.Keys | Sort-Object) -join ',') -eq 'MissingFn,RealFn' -and
    @($tmDecl.ExportedFunctions.Keys).Count -eq 2 -and
    @($dw).Count -eq 0 -and
    $declRootOk
  )

  $badNewMan = Join-Path $td 'badver_new.psd1'
  $eNew = Get-StageInfo 'new' $badNewMan
  $mBadV = Join-Path $td 'badver_disk.psd1'
  $null = New-ModuleManifest -Path $mBadV -Author 'X' -ModuleVersion '1.0' -ErrorAction Stop
  $tBadV = [System.IO.File]::ReadAllText($mBadV).Replace("ModuleVersion = '1.0'", "ModuleVersion = '9.8.7.6.5'")
  [System.IO.File]::WriteAllText($mBadV, $tBadV, [System.Text.Encoding]::ASCII)
  $eTmVer = Get-StageInfo 'tm' $mBadV
  $dBadV = Import-PowerShellDataFile -LiteralPath $mBadV -ErrorAction Stop
  $checks['new_vs_test_bad_version_errors'] = (
    $eNew -eq 'ParameterBindingException|CannotConvertArgumentNoMessage' -and
    (-not (Test-Path $badNewMan)) -and
    $eTmVer -eq 'ArgumentException|Modules_InvalidManifest' -and
    $dBadV['ModuleVersion'].GetType().Name -eq 'String' -and
    [string]$dBadV['ModuleVersion'] -eq '9.8.7.6.5'
  )

  $badBare = Join-Path $td 'bare.psd1'
  Set-Content -LiteralPath $badBare -Value 'ModuleVersion = "1.0"' -Encoding ASCII
  $bareTm = Get-StageInfo 'tm' $badBare
  $barePd = Get-StageInfo 'pd' $badBare
  $checks['non_hashtable_rejected_differently'] = (
    $bareTm -eq 'MissingMemberException|Modules_InvalidManifest' -and
    $barePd -eq 'InvalidOperationException|CouldNotParseAsPowerShellDataFileNoHashtableRoot'
  )

  $mBom = Join-Path $td 'bom_check.psd1'
  $null = New-ModuleManifest -Path $mBom -Author 'B' -ModuleVersion '1.2.3' -Guid $fixedGuid -Description 'Ascii desc' -ErrorAction Stop
  $bBom = [System.IO.File]::ReadAllBytes($mBom)
  $tBom = [System.IO.File]::ReadAllText($mBom)
  $tok = $null
  $perrs = $null
  $astObj = [System.Management.Automation.Language.Parser]::ParseFile($mBom, [ref]$tok, [ref]$perrs)
  $cmdAfter = Get-Command Get-DemoValue -ErrorAction SilentlyContinue
  $modAfter = Get-Module -Name 'demo_mod' -ErrorAction SilentlyContinue
  $checks['no_module_executed_and_bom_math'] = (
    ($null -eq $cmdAfter) -and ($null -eq $modAfter) -and
    @($perrs).Count -eq 0 -and ($null -ne $astObj) -and
    $bBom[0] -eq 0xFF -and $bBom[1] -eq 0xFE -and
    ($bBom.Length -eq ($tBom.Length * 2 + 2)) -and
    ([int][char]$tBom[0] -eq 35)
  )
} finally {
  Remove-Item -LiteralPath $td -Recurse -Force -ErrorAction SilentlyContinue
}

$cleaned = -not (Test-Path $td)
if (-not $cleaned) { [Console]::Error.WriteLine('tmp not cleaned'); exit 1 }
foreach ($k in $order) {
  if ($checks[$k] -ne $true) { [Console]::Error.WriteLine('check failed: ' + $k); exit 1 }
}
foreach ($k in $order) { [Console]::Out.WriteLine($k + '=true') }
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
overwrite_replaces_without_force=true
tm_single_param_and_positional_new=true
single_collapse_in_tags_and_funcs=true
privatedata_values_all_stringified=true
privatedata_json_workaround=true
same_rootmodule_export_cache_hit=true
declared_exports_not_in_psm1=true
new_vs_test_bad_version_errors=true
non_hashtable_rejected_differently=true
no_module_executed_and_bom_math=true
```

前两项 `overwrite_replaces_without_force=true` 和 `tm_single_param_and_positional_new=true` 看覆盖语义与参数形态。对已存在的清单先写 `Author` 为 `'First'` 并带 `Description`，第二次不传 `-Force` 只写 `'Second'`，执行直接成功，读回 `Author` 变为 `'Second'`，同时 `ContainsKey('Description')` 变为 False——整文件覆盖而非键级合并，漏传的旧键会被抹掉。第二项确认 `Test-ModuleManifest` 只有 1 个参数集且非通用参数只有 `Path` 一个；`New-ModuleManifest` 不带参数名直接传路径位置参数 `$posMan` 也能成功生成文件，解析 `Author` 为 `'PosAuthor'`。

数组塌缩与字符串化由 `single_collapse_in_tags_and_funcs=true`、`privatedata_values_all_stringified=true` 和 `privatedata_json_workaround=true` 三连验证。两个函数 `@('F1','F2')` 解析为 `Object[]` 计数 2 且顺序不变，而单个 `-Tags @('solo')` 在 `PSData` 下的 `Tags` 是 `String` 值 `'solo'`；`LicenseUri` 与 `Tags` 同处 `PSData`（键为 `LicenseUri,Tags`），`LicenseUri` 也是 `String` 存 URL 文本，顶层均取不到。自定义 `-PrivateData` 中整数 `Build` 42 读回 `String` `'42'`，嵌套哈希表 `Meta` 读回 `String` 且内容是字面量 `System.Collections.Hashtable`——序列化对自定义值调了 `.ToString()`！解法是把对象先 `ConvertTo-Json -Compress` 成字符串存入，读回 `ConvertFrom-Json` 后 `Owner` 恢复为 `'Ops'`、`Retry` 恢复为 `Int32` 类型值 3（脚本只断言解析属性与类型，不硬编码 JSON 键序）。

`same_rootmodule_export_cache_hit=true` 是最关键的会话内发现。两份清单 `ca_cache.psd1`（版本 1.0，声明导出 `AlphaOnly`）与 `cb_cache.psd1`（版本 2.0，声明导出 `BetaOnly` 和 `GammaOnly`）共享同一个 `RootModule` 路径 `cache_root_unique.psm1`。先测 A 再测 B：B 的 `.Name` 是 `cb_cache`、`.Version` 是 `'2.0'`，但 `ExportedFunctions` 键竟是 A 的 `'AlphaOnly'`！在全新进程反向先测 B 再测 A 时，A 也反过来拿到 B 的导出列表。而同一组里未传 `RootModule` 的两份 `noroot` 清单各自正确返回 `NoRootA` 与 `NoRootB1,NoRootB2`，互不污染。因此纯比较声明请用 `Import-PowerShellDataFile`；若用 `Test-ModuleManifest` 测多份共享根模块的候选清单，放独立子进程分别跑以避免缓存串扰。

`declared_exports_not_in_psm1=true` 说明它连函数是否实现也不核对。根模块 `decl_root_unique.psm1` 真实存在且只定义了 `RealFn`，清单声明导出 `RealFn` 与 `MissingFn`：测试成功且警告数为 0，`ExportedFunctions` 排序后精确为 `'MissingFn,RealFn'`（计数 2），`Test-Path` 根模块为 True。可见 `ExportedFunctions` 列的是清单声明项，并没有编译执行 `.psm1` 去验证函数存在。

最后三条拆开错误发生的阶段。`new_vs_test_bad_version_errors=true` 对五段坏版本 `'9.8.7.6.5'` 给出三种不同结果：直接传给 `New-ModuleManifest` 时在参数绑定阶段抛 `ParameterBindingException`、FQID 首段 `CannotConvertArgumentNoMessage` 且文件未生成；写进 `.psd1` 文本后跑 `Test-ModuleManifest` 抛 `ArgumentException` 配 `Modules_InvalidManifest`；而同文件用 `Import-PowerShellDataFile` 解析完全不报错，`ModuleVersion` 照样作为 `String` 返回——纯数据解析不校验版本语义。`non_hashtable_rejected_differently=true` 显示对无 `@{ }` 的裸赋值文件，前者报 `MissingMemberException` 配 `Modules_InvalidManifest`，后者报 `InvalidOperationException` 配 FQID `CouldNotParseAsPowerShellDataFileNoHashtableRoot`，捕获时要按调用的具体命令匹配。最后 `no_module_executed_and_bom_math=true` 确认全程未导入模块（命令与模块查询均为 `$null`），`Parser.ParseFile` 零语法错误，且字节长度精确等于字符长度乘 2 再加 2 字节 BOM，首字符是 `#`。

## 注意事项与适用边界

- `New-ModuleManifest` 生成的模板注释含本地化中文且带目标文件名与日期，比较两份清单要比较 `Import-PowerShellDataFile` 解析后的数据，不要 diff 原始文本或字节哈希。
- `Test-ModuleManifest` 通过不证明 `RootModule` 存在或声明的函数已实现，发布流水线必须额外用 `Test-Path` 检查根模块文件，且同会话共享根模块时注意导出缓存复用。
- 单元素导出函数或单 tag 会写成标量字符串，读取时统一用 `@(...)` 包装；最小清单未传 `-RootModule` 时顶层根本没有 `RootModule` 键，索引器返回 `$null`。
- 自定义 `-PrivateData` 的值都会被字符串化（嵌套表会变成类型名字符串），复杂结构请先转 JSON 字符串存入；`New-ModuleManifest` 没有 `-Force` 却会整文件静默覆盖。

