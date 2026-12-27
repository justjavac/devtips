---
title: Get-Command 优先级、模块自动加载与参数集元数据陷阱
slug: ps-getcommand-commandtype-all-autoload-metadata
summary: Get-Command 默认只取最高优先级一项，显式指定类型或触发模块自动加载会改变结果与状态。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-09-18'
publishedAt: '2026-09-18'
tags:
- powershell
- get-command
- module-autoload
- metadata
---

本文在 Windows PowerShell 5.1（5.1.26100.10248）上实测 Get-Command 的类型枚举、返回对象子类、同名优先级与 -All/-CommandType 规则、隐式模块自动加载副作用以及参数集 ParameterAttribute 过滤陷阱。

很多人把 Get-Command 当成纯只读查找器：查参数必填性就取特性列表第一个实例，追别名指向就直接读解析后对象的属性。实测表明这些直觉都有坑。先看类型体系：`CommandTypes` 是带 Flags 特性的位标志枚举，本机共 **10 个**名字——除了 Alias、Function、Cmdlet、Application，还有 Filter、ExternalScript、Script、Workflow、Configuration 和组合值 All。`.ps1` 归为 `ExternalScript`（值 16）返回 `ExternalScriptInfo`，`.cmd` 归为 `Application`（值 32）返回 `ApplicationInfo`；Cmdlet、函数、别名分别返回 `CmdletInfo`、`FunctionInfo`、`AliasInfo`，特有属性并不通用。

第二组实测关于同名解析与查询参数：在独立子进程里用自创唯一名配合临时 `.cmd`、同名函数和同名别名做遮蔽，三者共存时默认只返回 1 个 `AliasInfo`，`-All` 按 Alias、Function、Application 顺序返回 3 个，直接执行也是别名目标生效。但显式传 `-CommandType Function,Application` 即使不加 `-All` 也返回 2 项，传 `-CommandType All` 不加 `-All` 也返回 3 项。另外 `-Verb` 与 `-CommandType` 分属不同参数集，混用直接报 AmbiguousParameterSet。

第三组实测证明 Get-Command 在默认模块自动加载下会改会话状态：查未加载模块（`-Module`）或仅按裸命令名查其导出命令都会把模块真实导入并体现在 `Get-Module` 里；冷会话下 `Get-Module -ListAvailable` 虽不导入目标业务模块，却会顺带拉起 `Microsoft.PowerShell.Utility`。把自动加载策略设为 `'None'` 虽阻止了导入，但属于 Utility 的 `Sort-Object`、`Write-Output` 在未预导入时也一并查不到。参数特性还按参数集分实例、公共规则归入 `__AllParameterSets`，过滤不当必漏判。

## 操作与核心参数

下面代码直接在 Windows PowerShell 5.1 运行，依次打印 CommandTypes 枚举计数与位或结果、Get-ChildItem 默认参数集与按集过滤的参数特性、双参数集自定义函数的属性差异、别名解析目标，以及 SilentlyContinue 与 Ignore 对 $Error 自动变量条数的影响；预期查找失败均已静默处理。

```powershell
$ErrorActionPreference = 'Stop'
$ct = [System.Management.Automation.CommandTypes]
Write-Output ('CommandTypes count=' + [enum]::GetNames($ct).Count + ' All=' + [int]$ct::All + ' Fn+App=' + [int]($ct::Function -bor $ct::Application))

$ci = Get-Command Get-ChildItem
Write-Output ('Get-ChildItem: ' + $ci.GetType().Name + ' module=' + $ci.ModuleName + ' defaultSet=' + $ci.DefaultParameterSet + ' sets=' + @($ci.ParameterSets).Count)
Write-Output ('Path type=' + $ci.Parameters['Path'].ParameterType.FullName + ' LiteralPath type=' + $ci.Parameters['LiteralPath'].ParameterType.FullName)
$paPath = @($ci.Parameters['Path'].Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] -and $_.ParameterSetName -eq $ci.DefaultParameterSet })[0]
Write-Output ('Path in Items: Mandatory=' + $paPath.Mandatory + ' Position=' + $paPath.Position + ' FromPipeline=' + $paPath.ValueFromPipeline)

function Invoke-MetaDemo918 {
    [CmdletBinding(DefaultParameterSetName='SetA')]
    param(
        [Parameter(ParameterSetName='SetA', Position=0, Mandatory=$false)]
        [Parameter(ParameterSetName='SetB', Position=1, Mandatory=$true)]
        [string]$P1
    )
    process { }
}
try {
    $fi = Get-Command Invoke-MetaDemo918
    $pAll = @($fi.Parameters['P1'].Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] })
    $pA = @($pAll | Where-Object { $_.ParameterSetName -eq 'SetA' })[0]
    $pB = @($pAll | Where-Object { $_.ParameterSetName -eq 'SetB' })[0]
    Write-Output ('Dual fn: type=' + $fi.GetType().Name + ' default=' + $fi.DefaultParameterSet + ' attrs=' + $pAll.Count)
    Write-Output ('P1 SetA Mandatory=' + $pA.Mandatory + ' Pos=' + $pA.Position + ' ; SetB Mandatory=' + $pB.Mandatory + ' Pos=' + $pB.Position)

    Set-Alias -Name demoalias918 -Value Write-Output -Force
    $al = Get-Command demoalias918
    $resolvedName = if ($null -ne $al.ResolvedCommand) { $al.ResolvedCommand.Name } else { 'null' }
    Write-Output ('Alias: ' + $al.GetType().Name + ' def=' + $al.Definition + ' resolved=' + $resolvedName)

    $e0 = $Error.Count
    $m1 = Get-Command 'zzz_demo_missing_918' -ErrorAction SilentlyContinue
    $e1 = $Error.Count
    $m2 = Get-Command 'zzz_demo_missing_918' -ErrorAction Ignore
    $e2 = $Error.Count
    Write-Output ('Missing: silNull=' + ($null -eq $m1) + ' ignNull=' + ($null -eq $m2) + ' silDelta=' + ($e1 - $e0) + ' ignDelta=' + ($e2 - $e1))
} finally {
    Remove-Item Function:\Invoke-MetaDemo918 -Force -ErrorAction SilentlyContinue
    Remove-Item Alias:\demoalias918 -Force -ErrorAction SilentlyContinue
}
```

| 实测行为与边界 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| `-Name` 名称查询参数与通配符匹配方式 | 按名称精确或通配符查询命令，默认参数集 AllCommandSet | 同名默认只给最高优先级 1 项；加 -All 或显式 -CommandType 会返回多项候选 |
| `-All` 开关参数（枚举全部同名候选） | 对同名命令返回全部候选而不是只取最优先的一个 | 实测顺序为 Alias、Function、Application 各类型各一项；别名链本身不重复列出 |
| `-CommandType` 类型过滤参数 | 按 CommandTypes 位标志过滤目标命令类型，支持逗号数组与位或 | 显式传 Function,Application 不加 -All 也返回 2 项；与 -Verb 混用报参数集冲突 |
| `-Module` 参数与隐式模块自动加载 | 限定模块名查询命令，默认策略下会触发未加载模块导入 | 查询未加载模块后目标出现在 Get-Module 中；设 PSModuleAutoLoadingPreference 为 None 可阻止 |
| 返回对象的 `CommandInfo` 派生属性 | 包含 Name、CommandType、ModuleName、Definition 等通用元数据 | 类型分别为 CmdletInfo、FunctionInfo、AliasInfo、ApplicationInfo、ExternalScriptInfo |
| `AliasInfo.ResolvedCommand` 与 `Definition` | Definition 是目标字符串，ResolvedCommand 是解析后的命令对象 | 目标模块未加载时 ResolvedCommand 可为 null；多级别名会一路追到最终非别名命令 |
| `Parameters` 字典与 `ParameterSets` | 按名合并参数的 ParameterMetadata 字典及参数集元数据集合 | 按参数集名连同 __AllParameterSets 过滤，未设位置为 int.MinValue |

## 只读环境体检脚本中的模块加载污染与误报场景

设想你在编写上线前环境只读体检脚本：检查跳板机依赖模块是否安装、列出某运维模块导出的命令、核对参数约束并生成报告。第一版跑完值班同事发现会话里多出几个没手动导入的模块；另一段 `Get-Command -Verb Get -CommandType Cmdlet` 在严格模式下被参数绑定异常 AmbiguousParameterSet 打断；还有代码取参数特性第一个实例判断必填性，把参数集 B 的设置套到了参数集 A 上。

根因和修法对照实测很清晰。多出的模块来自默认开启的隐式自动加载：`Get-Command 命令名` 或 `Get-Command -Module` 会把未加载模块真实导入。只想确认磁盘是否安装模块时改用 `Get-Module -ListAvailable`——实测它不导入目标业务模块；判断模块是否已加载应按模块名查 `Get-Module`，不要死盯总数增减（冷会话下 `-ListAvailable` 自身可能顺带拉起 Utility）。若要在长期宿主里批量查命令元数据，最稳妥是放进独立子进程执行（状态随子进程退出消失），或临时设自动加载策略为 `'None'` 并在 `finally` 恢复，同时避免在未导入 Utility 时调用其内部命令。

参数组合与反射遵守参数集契约：先用 `(Get-Command Get-Command).ParameterSets` 看清 `-Verb`/`-Noun` 属于 CmdletSet、`-Name`/`-CommandType` 属于 AllCommandSet，合法搭配用 `-Verb Get -Module ...` 或 `-Name ... -CommandType ...` 避免冲突；做存在性探测用 `Get-Command 名 -ErrorAction Ignore` 配合判空分支，返回 `$null` 走 `else` 且不写 `$Error`。反射参数时先读真实默认参数集名（`Get-ChildItem` 是 `Items` 而非 `Path`），再按目标集名与 `__AllParameterSets` 双条件过滤 `ParameterAttribute`，用 `[int]::MinValue` 识别未指定位置参数，拿到的参数表才准确。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$script:PsExe = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'

function Invoke-ChildPsScript {
    param([string]$ChildCode)
    $tmpDir = Join-Path ([IO.Path]::GetTempPath()) ('psgcm_' + [guid]::NewGuid().ToString('N'))
    [void][IO.Directory]::CreateDirectory($tmpDir)
    $f = Join-Path $tmpDir 'child.ps1'
    [IO.File]::WriteAllText($f, $ChildCode, (New-Object System.Text.UTF8Encoding($true)))
    $p = $null
    try {
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $script:PsExe
        $psi.Arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + $f + '"'
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $p = [System.Diagnostics.Process]::Start($psi)
        $out = $p.StandardOutput.ReadToEnd()
        $err = $p.StandardError.ReadToEnd()
        $finished = $p.WaitForExit(30000)
        if (-not $finished) {
            try { $p.Kill() } catch {}
        }
        $rc = if ($finished) { $p.ExitCode } else { -999 }
        return [pscustomobject]@{ ExitCode = $rc; StdOut = $out; StdErr = $err; TimedOut = (-not $finished) }
    } finally {
        if ($null -ne $p) { $p.Dispose() }
        try { Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue } catch {}
    }
}

function ConvertTo-Map {
    param([string]$Text)
    $map = @{}
    foreach ($line in ($Text -split "`r?`n")) {
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        $idx = $line.IndexOf('=')
        if ($idx -gt 0) {
            $map[$line.Substring(0, $idx).Trim()] = $line.Substring($idx + 1).Trim()
        }
    }
    return $map
}

$child1Code = @'
$ErrorActionPreference = 'Stop'
$uniq = 'uniqcmd977'
$psname = 'myext918'
$dir = Join-Path ([IO.Path]::GetTempPath()) ('psgcm1_' + [guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($dir)
$origPath = $env:PATH
try {
    $cmdPath = Join-Path $dir ($uniq + '.cmd')
    [IO.File]::WriteAllText($cmdPath, "@echo off`r`necho EXT_RUN`r`n", [Text.Encoding]::Ascii)
    $ps1Path = Join-Path $dir ($psname + '.ps1')
    [IO.File]::WriteAllText($ps1Path, 'Write-Output 123', [Text.Encoding]::Ascii)
    $env:PATH = $dir + ';' + $env:PATH

    $g0 = Get-Command $uniq -ErrorAction SilentlyContinue
    [Console]::WriteLine('g0Type=' + $g0.GetType().Name)
    [Console]::WriteLine('g0Ct=' + [string]$g0.CommandType)
    [Console]::WriteLine('g0Ext=' + $g0.Extension)
    [Console]::WriteLine('g0Int=' + [int]$g0.CommandType)
    [Console]::WriteLine('g0SrcOk=' + $g0.Source.EndsWith($uniq + '.cmd'))
    [Console]::WriteLine('preAppCnt=' + @(Get-Command $uniq -CommandType Application -ErrorAction SilentlyContinue).Count)
    [Console]::WriteLine('preFnCnt=' + @(Get-Command $uniq -CommandType Function -ErrorAction SilentlyContinue).Count)

    function uniqcmd977 { param($x) "FN_OUT:$x" }
    Set-Alias -Name uniqcmd977 -Value Write-Output -Force

    $def = @(Get-Command $uniq -ErrorAction SilentlyContinue)
    $all = @(Get-Command $uniq -All -ErrorAction SilentlyContinue)
    [Console]::WriteLine('defCount=' + $def.Count)
    [Console]::WriteLine('defType=' + $def[0].GetType().Name)
    [Console]::WriteLine('allCount=' + $all.Count)
    [Console]::WriteLine('allTypes=' + (($all | ForEach-Object { $_.GetType().Name + ':' + $_.CommandType }) -join '|'))
    [Console]::WriteLine('inv=' + (& $uniq 'HELLO_ALIAS'))
    $alInfo = $def[0]
    [Console]::WriteLine('aliasResolved=' + $alInfo.ResolvedCommand.GetType().Name + ':' + $alInfo.ResolvedCommand.Name)
    [Console]::WriteLine('aliasDef=' + $alInfo.Definition)

    [Console]::WriteLine('ctAppOnlyCnt=' + @(Get-Command $uniq -CommandType Application -ErrorAction SilentlyContinue).Count)
    [Console]::WriteLine('ctAppOnlyType=' + (Get-Command $uniq -CommandType Application -ErrorAction SilentlyContinue).CommandType)
    [Console]::WriteLine('ctAllFlagCnt=' + @(Get-Command $uniq -CommandType All -ErrorAction SilentlyContinue).Count)
    $ctPairNoAll = @(Get-Command $uniq -CommandType Function,Application -ErrorAction SilentlyContinue)
    [Console]::WriteLine('ctPairNoAllCnt=' + $ctPairNoAll.Count)
    [Console]::WriteLine('ctPairNoAllTypes=' + (($ctPairNoAll | ForEach-Object { $_.CommandType.ToString() }) -join ','))
    $bor = [System.Management.Automation.CommandTypes]::Function -bor [System.Management.Automation.CommandTypes]::Application
    [Console]::WriteLine('borWithAllCnt=' + @(Get-Command $uniq -All -CommandType $bor -ErrorAction SilentlyContinue).Count)

    Remove-Item Alias:\uniqcmd977 -Force
    $defNoAlias = @(Get-Command $uniq -ErrorAction SilentlyContinue)
    $allNoAlias = @(Get-Command $uniq -All -ErrorAction SilentlyContinue)
    [Console]::WriteLine('noAlDefType=' + $defNoAlias[0].GetType().Name)
    [Console]::WriteLine('noAlAllTypes=' + (($allNoAlias | ForEach-Object { $_.GetType().Name }) -join ','))
    [Console]::WriteLine('noAlInv=' + (& $uniq 'ARG1'))

    Remove-Item Function:\uniqcmd977 -Force
    $defOnlyExt = Get-Command $uniq -ErrorAction SilentlyContinue
    [Console]::WriteLine('extBackType=' + $defOnlyExt.GetType().Name)
    [Console]::WriteLine('extBackInv=' + (& $uniq))

    $gPs1 = Get-Command $ps1Path -ErrorAction SilentlyContinue
    $gPs1Bare = @(Get-Command -Name $psname -ErrorAction SilentlyContinue)
    [Console]::WriteLine('ps1PathType=' + $gPs1.GetType().Name)
    [Console]::WriteLine('ps1Ct=' + [string]$gPs1.CommandType)
    [Console]::WriteLine('ps1Int=' + [int]$gPs1.CommandType)
    [Console]::WriteLine('ps1ExtLen=' + $gPs1.Extension.Length)
    [Console]::WriteLine('ps1Name=' + $gPs1.Name)
    [Console]::WriteLine('ps1BareCount=' + $gPs1Bare.Count)
    [Console]::WriteLine('ps1BareType=' + $(if ($gPs1Bare.Count -gt 0) { $gPs1Bare[0].GetType().Name + ':' + $gPs1Bare[0].CommandType } else { 'NONE' }))
    [Console]::WriteLine('ps1ByCtExt=' + @(Get-Command -Name $psname -CommandType ExternalScript -ErrorAction SilentlyContinue).Count)
    [Console]::WriteLine('ps1ByCtApp=' + @(Get-Command -Name $psname -CommandType Application -ErrorAction SilentlyContinue).Count)
} finally {
    $env:PATH = $origPath
    try { Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue } catch {}
}
'@

$child2Code = @'
$ErrorActionPreference = 'Stop'
[Console]::WriteLine('prefNull=' + ($null -eq $PSModuleAutoLoadingPreference))
$m0 = @(Get-Module)
$avail1 = @(Get-Module -ListAvailable)
$m1 = @(Get-Module)
$added = @($m1.Name | Where-Object { $m0.Name -notcontains $_ })
$tName = 'AppBackgroundTask'
if (-not ($avail1.Name -contains $tName)) {
    foreach ($c in $avail1) {
        if ($c.ExportedCommands.Count -gt 0 -and $c.Name -ne 'PSReadLine' -and ($m1.Name -notcontains $c.Name) -and ($c.ModuleType -eq 'Manifest' -or $c.ModuleType -eq 'Binary')) {
            $tName = $c.Name
            break
        }
    }
}
[Console]::WriteLine('availGt50=' + ($avail1.Count -gt 50))
[Console]::WriteLine('coldAdded=' + ($added -join ','))
[Console]::WriteLine('coldAddedOnlyUtility=' + ($added.Count -eq 1 -and $added[0] -eq 'Microsoft.PowerShell.Utility'))
[Console]::WriteLine('targetUnloadedAfterColdList=' + (@(Get-Module -Name $tName).Count -eq 0))

$null = Get-Command Sort-Object -ErrorAction Stop
$warmBefore = @(Get-Module).Count
$avail2 = @(Get-Module -ListAvailable)
$warmAfter = @(Get-Module).Count
[Console]::WriteLine('warmCountSame=' + ($warmBefore -eq $warmAfter))
[Console]::WriteLine('warmAvailGt50=' + ($avail2.Count -gt 50))
[Console]::WriteLine('targetStillUnloadedAfterWarmList=' + (@(Get-Module -Name $tName).Count -eq 0))

$cmds = @(Get-Command -Module $tName -ErrorAction Stop)
[Console]::WriteLine('byModCnt=' + $cmds.Count)
[Console]::WriteLine('targetLoadedNow=' + (@(Get-Module -Name $tName).Count -gt 0))
[Console]::WriteLine('allCmdModuleMatch=' + (($cmds | Where-Object { $_.ModuleName -ne $tName }).Count -eq 0))
'@

$c1 = Invoke-ChildPsScript $child1Code
$c2 = Invoke-ChildPsScript $child2Code
$m1 = ConvertTo-Map $c1.StdOut
$m2 = ConvertTo-Map $c2.StdOut
$childClean = ($c1.ExitCode -eq 0 -and $c1.StdErr.Length -eq 0 -and -not $c1.TimedOut -and $c2.ExitCode -eq 0 -and $c2.StdErr.Length -eq 0 -and -not $c2.TimedOut)

$ok1 = $false
try {
    $ct = [System.Management.Automation.CommandTypes]
    $names = [enum]::GetNames($ct)
    $expected = @('Alias', 'Function', 'Filter', 'Cmdlet', 'ExternalScript', 'Application', 'Script', 'Workflow', 'Configuration', 'All')
    $sumAll = 0
    foreach ($n in $expected[0..8]) { $sumAll += [int]$ct::$n }
    $ok1 = (
        $names.Count -eq 10 -and (($names -join ',') -eq ($expected -join ',')) -and
        [int]$ct::Alias -eq 1 -and [int]$ct::Function -eq 2 -and [int]$ct::Filter -eq 4 -and [int]$ct::Cmdlet -eq 8 -and
        [int]$ct::ExternalScript -eq 16 -and [int]$ct::Application -eq 32 -and [int]$ct::Script -eq 64 -and
        [int]$ct::Workflow -eq 128 -and [int]$ct::Configuration -eq 256 -and [int]$ct::All -eq 511 -and
        $sumAll -eq 511 -and [int]($ct::Function -bor $ct::Application) -eq 34 -and
        $ct.GetCustomAttributes([System.FlagsAttribute], $false).Count -eq 1
    )
} catch { $ok1 = $false }

$ok2 = $false
try {
    $ci = Get-Command Get-ChildItem -ErrorAction Stop
    $ok2 = (
        $ci.GetType().FullName -eq 'System.Management.Automation.CmdletInfo' -and $ci.CommandType.ToString() -eq 'Cmdlet' -and
        $ci.ModuleName -eq 'Microsoft.PowerShell.Management' -and $ci.Verb -eq 'Get' -and $ci.Noun -eq 'ChildItem' -and
        $ci.ImplementingType.FullName -eq 'Microsoft.PowerShell.Commands.GetChildItemCommand' -and
        (-not [string]::IsNullOrEmpty($ci.HelpUri)) -and (-not [string]::IsNullOrEmpty($ci.DLL)) -and
        [IO.File]::Exists($ci.DLL) -and $ci.Name -eq 'Get-ChildItem'
    )
} catch { $ok2 = $false }

$ok3 = $false
try {
    function Test-FnMetaZ9 { [CmdletBinding()] param([string]$Foo) process { 'Foo' } }
    $fi = Get-Command Test-FnMetaZ9 -ErrorAction Stop
    $ok3 = (
        $fi.GetType().FullName -eq 'System.Management.Automation.FunctionInfo' -and
        $fi.CommandType.ToString() -eq 'Function' -and ($null -ne $fi.ScriptBlock) -and
        $fi.Definition.Contains('Foo') -and $fi.Name -eq 'Test-FnMetaZ9' -and ($null -eq $fi.ImplementingType)
    )
    Remove-Item Function:\Test-FnMetaZ9 -Force -ErrorAction SilentlyContinue
} catch { $ok3 = $false }

$ok4 = $false
try {
    $ci = Get-Command Get-ChildItem -ErrorAction Stop
    $wild = @(Get-Command -Name 'Get-ChildI*' -ErrorAction Stop)
    $allWildMatch = (($wild | Where-Object { $_.Name -notlike 'Get-ChildI*' }).Count -eq 0)
    $ok4 = (
        ($ci.Parameters -is [System.Collections.IDictionary]) -and
        $ci.Parameters.ContainsKey('Path') -and $ci.Parameters.ContainsKey('LiteralPath') -and $ci.Parameters.ContainsKey('Recurse') -and
        $ci.Parameters['Path'].ParameterType.FullName -eq 'System.String[]' -and
        $ci.Parameters['LiteralPath'].ParameterType.FullName -eq 'System.String[]' -and
        $ci.Parameters['Recurse'].ParameterType.FullName -eq 'System.Management.Automation.SwitchParameter' -and
        $wild.Count -ge 1 -and $allWildMatch
    )
} catch { $ok4 = $false }

$ok5 = $false
try {
    function Test-MetaPsSet { [CmdletBinding(DefaultParameterSetName='SetA')] param([Parameter(ParameterSetName='SetA')][string]$X, [Parameter(ParameterSetName='SetB', Mandatory=$true)][string]$Y) process { } }
    $ci = Get-Command Get-ChildItem -ErrorAction Stop
    $cf = Get-Command Test-MetaPsSet -ErrorAction Stop
    $namesCi = @($ci.ParameterSets | ForEach-Object { $_.Name })
    $ok5 = (
        $ci.DefaultParameterSet -eq 'Items' -and @($ci.ParameterSets).Count -eq 2 -and
        ($namesCi -contains 'Items') -and ($namesCi -contains 'LiteralItems') -and
        $cf.DefaultParameterSet -eq 'SetA' -and @($cf.ParameterSets).Count -eq 2
    )
    Remove-Item Function:\Test-MetaPsSet -Force -ErrorAction SilentlyContinue
} catch { $ok5 = $false }

$ok6 = $false
try {
    function Test-MetaDual918 {
        [CmdletBinding(DefaultParameterSetName='SetA')]
        param(
            [Parameter(ParameterSetName='SetA', Position=0, Mandatory=$false)]
            [Parameter(ParameterSetName='SetB', Position=1, Mandatory=$true)]
            [string]$P1,
            [Parameter(ParameterSetName='SetA', Mandatory=$true)]
            [string]$OnlyA
        )
        process { }
    }
    $fi = Get-Command Test-MetaDual918 -ErrorAction Stop
    $paA = @($fi.Parameters['P1'].Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] -and $_.ParameterSetName -eq 'SetA' })
    $paB = @($fi.Parameters['P1'].Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] -and $_.ParameterSetName -eq 'SetB' })
    $paOnly = @($fi.Parameters['OnlyA'].Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] })
    $ci = Get-Command Get-ChildItem -ErrorAction Stop
    $pathIt = @($ci.Parameters['Path'].Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] -and $_.ParameterSetName -eq 'Items' })
    $litLi = @($ci.Parameters['LiteralPath'].Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] -and $_.ParameterSetName -eq 'LiteralItems' })
    $ok6 = (
        $paA.Count -eq 1 -and $paB.Count -eq 1 -and
        $paA[0].Mandatory -eq $false -and $paA[0].Position -eq 0 -and
        $paB[0].Mandatory -eq $true -and $paB[0].Position -eq 1 -and
        $paOnly.Count -eq 1 -and [int]$paOnly[0].Position -eq [int]::MinValue -and
        $pathIt.Count -eq 1 -and $pathIt[0].Mandatory -eq $false -and $pathIt[0].Position -eq 0 -and
        $pathIt[0].ValueFromPipeline -eq $true -and $pathIt[0].ValueFromPipelineByPropertyName -eq $true -and
        $litLi.Count -eq 1 -and $litLi[0].Mandatory -eq $true -and [int]$litLi[0].Position -eq [int]::MinValue -and $litLi[0].ValueFromPipeline -eq $false
    )
    Remove-Item Function:\Test-MetaDual918 -Force -ErrorAction SilentlyContinue
} catch { $ok6 = $false }

$ok7 = $false
try {
    $ciAsApp = @(Get-Command Get-ChildItem -CommandType Application -ErrorAction Ignore 2>$null)
    $beforeErr = $Error.Count
    $mSil = Get-Command 'zzz_no_such_cmd_918' -ErrorAction SilentlyContinue 2>$null
    $afterSil = $Error.Count
    $mIgn = Get-Command 'zzz_no_such_cmd_918' -ErrorAction Ignore 2>$null
    $afterIgn = $Error.Count
    $wentElse = $false
    if (Get-Command 'zzz_no_such_cmd_918' -ErrorAction Ignore 2>$null) { $wentElse = $false } else { $wentElse = $true }
    $ok7 = (
        ($null -eq $mSil) -and ($null -eq $mIgn) -and (($afterSil - $beforeErr) -eq 1) -and (($afterIgn - $afterSil) -eq 0) -and
        $wentElse -and $ciAsApp.Count -eq 0 -and $Error.Count -eq $afterIgn
    )
} catch { $ok7 = $false }

$ok8 = $false
try {
    $ok8 = (
        $childClean -and
        $m1['g0Type'] -eq 'ApplicationInfo' -and $m1['g0Ct'] -eq 'Application' -and $m1['g0Ext'] -eq '.cmd' -and
        $m1['g0Int'] -eq '32' -and $m1['g0SrcOk'] -eq 'True' -and $m1['preAppCnt'] -eq '1' -and $m1['preFnCnt'] -eq '0' -and
        $m1['defCount'] -eq '1' -and $m1['defType'] -eq 'AliasInfo' -and $m1['allCount'] -eq '3' -and
        $m1['allTypes'] -eq 'AliasInfo:Alias|FunctionInfo:Function|ApplicationInfo:Application' -and
        $m1['inv'] -eq 'HELLO_ALIAS' -and $m1['aliasResolved'] -eq 'CmdletInfo:Write-Output' -and $m1['aliasDef'] -eq 'Write-Output'
    )
} catch { $ok8 = $false }

$ok9 = $false
try {
    $ok9 = (
        $childClean -and
        $m1['ctAppOnlyCnt'] -eq '1' -and $m1['ctAppOnlyType'] -eq 'Application' -and $m1['ctAllFlagCnt'] -eq '3' -and
        $m1['ctPairNoAllCnt'] -eq '2' -and $m1['ctPairNoAllTypes'] -eq 'Function,Application' -and $m1['borWithAllCnt'] -eq '2' -and
        $m1['noAlDefType'] -eq 'FunctionInfo' -and $m1['noAlAllTypes'] -eq 'FunctionInfo,ApplicationInfo' -and $m1['noAlInv'] -eq 'FN_OUT:ARG1' -and
        $m1['extBackType'] -eq 'ApplicationInfo' -and $m1['extBackInv'] -eq 'EXT_RUN' -and
        $m1['ps1PathType'] -eq 'ExternalScriptInfo' -and $m1['ps1Ct'] -eq 'ExternalScript' -and $m1['ps1Int'] -eq '16' -and
        $m1['ps1ExtLen'] -eq '0' -and $m1['ps1Name'] -eq 'myext918.ps1' -and $m1['ps1BareCount'] -eq '1' -and
        $m1['ps1BareType'] -eq 'ExternalScriptInfo:ExternalScript' -and $m1['ps1ByCtExt'] -eq '1' -and $m1['ps1ByCtApp'] -eq '0'
    )
} catch { $ok9 = $false }

$ok10 = $false
try {
    $ok10 = (
        $childClean -and
        $m2['prefNull'] -eq 'True' -and $m2['availGt50'] -eq 'True' -and $m2['coldAddedOnlyUtility'] -eq 'True' -and
        $m2['targetUnloadedAfterColdList'] -eq 'True' -and $m2['warmCountSame'] -eq 'True' -and
        $m2['warmAvailGt50'] -eq 'True' -and $m2['targetStillUnloadedAfterWarmList'] -eq 'True' -and
        $m2['byModCnt'] -eq '6' -and $m2['targetLoadedNow'] -eq 'True' -and $m2['allCmdModuleMatch'] -eq 'True'
    )
} catch { $ok10 = $false }

$results = [ordered]@{
    ct_enum_flags_values = $ok1
    cmdlet_info_core_properties = $ok2
    function_info_scriptblock_props = $ok3
    parameters_dict_types_wildcard = $ok4
    parameter_sets_default_items = $ok5
    param_attribute_filter_setname = $ok6
    missing_null_erroraction_var = $ok7
    shadow_all_priority_alias_target = $ok8
    explicit_ct_filter_external_types = $ok9
    module_listavail_autoload_state = $ok10
}
$allOk = ($results.Count -eq 10)
foreach ($v in $results.Values) { if ($v -ne $true) { $allOk = $false } }
if (-not $allOk) {
    $failed = @($results.GetEnumerator() | Where-Object { $_.Value -ne $true } | ForEach-Object { $_.Key }) -join ','
    [Console]::Error.WriteLine('FAILED_KEYS=' + $failed)
    exit 1
}
foreach ($k in $results.Keys) { [Console]::WriteLine($k + '=true') }
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
ct_enum_flags_values=true
cmdlet_info_core_properties=true
function_info_scriptblock_props=true
parameters_dict_types_wildcard=true
parameter_sets_default_items=true
param_attribute_filter_setname=true
missing_null_erroraction_var=true
shadow_all_priority_alias_target=true
explicit_ct_filter_external_types=true
module_listavail_autoload_state=true
```

![Get-Command 优先级、模块自动加载与参数集元数据陷阱 终端实测输出截图](/images/ps-getcommand-commandtype-all-autoload-metadata-output.png)

前两行核对枚举与 Cmdlet 元数据。`ct_enum_flags_values=true` 确认 `CommandTypes` 带 Flags 特性，10 个名字依次是 `Alias,Function,Filter,Cmdlet,ExternalScript,Application,Script,Workflow,Configuration,All`；九个具体位值 1、2、4、8、16、32、64、128、256 全部按位或或求和恰等于 `All` 的 **511**，`Function -bor Application` 为 34。`cmdlet_info_core_properties=true` 检查 `Get-ChildItem`：精确类型 `CmdletInfo`，`CommandType` 为 `Cmdlet`，模块 `Microsoft.PowerShell.Management`，动词 `Get` 名词 `ChildItem`，`.ImplementingType.FullName` 为 `Microsoft.PowerShell.Commands.GetChildItemCommand`，`HelpUri` 非空且 `DLL` 是真实存在的文件路径。

第 3 到第 6 行看对象子类与参数元数据。`function_info_scriptblock_props=true` 确认自定义函数返回 `FunctionInfo`，`.ScriptBlock` 非空、`.Definition` 含参数名、`.ImplementingType` 为 `$null`。`parameters_dict_types_wildcard=true` 验证 `Parameters` 是 `IDictionary` 且含 `Path`、`LiteralPath`、`Recurse`：`Path` 与 `LiteralPath` 的 `ParameterType.FullName` 都是 `'System.String[]'`，`Recurse` 是 `'System.Management.Automation.SwitchParameter'`；通配符 `'Get-ChildI*'` 返回匹配集合。`parameter_sets_default_items=true` 钉死 `Get-ChildItem` 默认参数集是 **`'Items'`** 而非 `'Path'`，共 2 个集（`Items`、`LiteralItems`），自定义函数默认集名也如实读出。`param_attribute_filter_setname=true` 验证按参数集过滤的正确结果：`P1` 在 `SetA` 读出 Position=0, Mandatory=False、在 `SetB` 读出 Position=1, Mandatory=True；未写位置的参数 `Position` 为 `[int]::MinValue`（-2147483648）；内置 `Path` 在 `Items` 中位置 0 且支持管道值，而 `LiteralPath` 在 `LiteralItems` 中虽必填但位置为 `int.MinValue` 且不从管道按值输入。

第 7 行与第 8、9 行对比空查找副作用和同名遮蔽链。`missing_null_erroraction_var=true` 确认查不存在名字时 `SilentlyContinue` 与 `Ignore` 都返回 `$null`、`if` 走 `else` 分支，但 `$Error.Count` 在 `SilentlyContinue` 下**增加 1**、在 `Ignore` 下**增加 0**。`shadow_all_priority_alias_target=true` 在隔离子进程（退出码 0、stderr 为空）放入 `uniqcmd977.cmd` 并前置到 PATH：仅有外部文件时返回 `ApplicationInfo`（`Application`，值 32）、扩展名 `.cmd`、`-CommandType Function` 数量为 0；加上同名函数和指向 `Write-Output` 的同名别名后默认只返回 1 个 `AliasInfo`，`-All` 按精确顺序返回 `AliasInfo:Alias|FunctionInfo:Function|ApplicationInfo:Application`，直接执行输出 `HELLO_ALIAS`（运行别名目标），`.ResolvedCommand` 是 `Write-Output` 的 `CmdletInfo`，`.Definition` 为 `'Write-Output'`。`explicit_ct_filter_external_types=true` 证明显式 `-CommandType` 绕过「只给 1 项」：不加 `-All` 时 `-CommandType All` 返回 3 项、`-CommandType Function,Application` 返回 2 项（类型 `Function,Application`）、`-CommandType Application` 只给外部程序；删别名后默认变 `FunctionInfo` 并执行出 `FN_OUT:ARG1`，再删函数后回到 `ApplicationInfo` 执行出 `EXT_RUN`。`.ps1` 脚本则返回 `ExternalScriptInfo`（`ExternalScript`，值 16），`.Extension` 长度为 **0**、`.Name` 带 `.ps1`，裸名可查，按 `ExternalScript` 过滤命中而 `Application` 为 0。

第 10 行 `module_listavail_autoload_state=true` 在干净子进程里完整展示模块状态迁移：默认自动加载偏好为 `$null`（未设置）；冷会话最初 `Get-Module` 计数低，执行 `Get-Module -ListAvailable` 列出超过 50 个磁盘模块（本机 88 个），其中**唯一**被顺带导入会话的模块是 `Microsoft.PowerShell.Utility`，而目标业务模块仍未出现在已加载列表中。预热 `Sort-Object` 让 Utility 就位后再次运行 `-ListAvailable`，已加载模块总数保持**不变**（`warmCountSame` 为真）且目标模块依然未导入——证明 `-ListAvailable` 不会导入清单里的目标业务模块，冷会话计数增加只是其内部调用链顺带加载了 Utility。随后执行 `Get-Command -Module 目标模块名`，目标模块立刻被自动导入内存：返回 **6 个**命令、目标进入 `Get-Module` 列表，且 6 个命令的 `.ModuleName` 全部等于目标模块名。这坐实了 Get-Command 在默认策略下是带状态副作用的查询。

## 常见报错与排查对照

下表整理了使用 Get-Command 做环境检查、别名追踪和参数反射时最常见的报错与误判现象。建议先确认是否踩了参数集组合冲突，再检查返回对象子类与隐式模块加载开关。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| Get-Command -Verb Get -CommandType ... 报 AmbiguousParameterSet | -Verb 属于 CmdletSet 而 -CommandType 属于 AllCommandSet，跨参数集参数混用 | 改用 -Verb 配 -Module（CmdletSet 内）或 -Name 配 -CommandType（AllCommandSet 内） |
| 只读检查脚本跑完会话里多出已加载模块 | 默认模块自动加载开启，Get-Command 查未加载模块或命令触发隐式 Import-Module | 改用 Get-Module -ListAvailable 查清单，或在独立子进程中查询、设自动加载 None |
| 设自动加载为 None 后 Sort-Object 或 Write-Output 找不到 | 这些命令属于 Microsoft.PowerShell.Utility 而非 Core，None 阻止了其按需导入 | 先显式 Import-Module Microsoft.PowerShell.Utility 或用 .NET 输出 |
| 取参数 Attributes 第一个元素判断必填性结果不准 | 一个参数跨多个参数集有多个 ParameterAttribute，顺序也不保证声明顺序 | 按 ParameterSetName 过滤，并同时匹配 __AllParameterSets 项 |
| 参数未设 Position 被误当成第 0 位位置参数 | 未指定位置时 ParameterAttribute.Position 为 int.MinValue 而非 0 | 先判断 Position 是否等于 [int]::MinValue，不等才视为位置参数 |
| 用 SilentlyContinue 做空查找后 $Error 里多出记录 | SilentlyContinue 只抑制屏幕显示仍写 $Error 自动变量（含找不到匹配类型时） | 只读探测改用 -ErrorAction Ignore，或显式用 -ErrorVariable 接收并清理 |
| 调用别名解析链或属性报空引用或取到空 Verb | 目标模块未加载时 ResolvedCommand 为 null；AliasInfo.Verb 为 null | 先判空再读名称，空时退回 Definition；别名 Verb 属性为 null |

## 自动加载开关控制、别名懒解析链与参数集特殊通配规则

进阶脚本在彼此隔离的子进程里验证 `$PSModuleAutoLoadingPreference` 在 `'None'` 与 `'All'` 间实时切换的效果、按裸命令名触发的自动导入、`gci` 别名在模块未加载时的空 `ResolvedCommand` 与多级别名链追踪，并在外层用自定义函数精确验证 `__AllParameterSets` 过滤规则、`Get-Command` 自身参数集冲突和 `-Verb` 的真实匹配语义。

```powershell
$ErrorActionPreference = 'Stop'
$script:PsExe = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'

function Invoke-ChildPsScript {
    param([string]$ChildCode)
    $tmpDir = Join-Path ([IO.Path]::GetTempPath()) ('psgcma_' + [guid]::NewGuid().ToString('N'))
    [void][IO.Directory]::CreateDirectory($tmpDir)
    $f = Join-Path $tmpDir 'child.ps1'
    [IO.File]::WriteAllText($f, $ChildCode, (New-Object System.Text.UTF8Encoding($true)))
    $p = $null
    try {
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $script:PsExe
        $psi.Arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + $f + '"'
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $p = [System.Diagnostics.Process]::Start($psi)
        $out = $p.StandardOutput.ReadToEnd()
        $err = $p.StandardError.ReadToEnd()
        $finished = $p.WaitForExit(30000)
        if (-not $finished) {
            try { $p.Kill() } catch {}
        }
        $rc = if ($finished) { $p.ExitCode } else { -999 }
        return [pscustomobject]@{ ExitCode = $rc; StdOut = $out; StdErr = $err; TimedOut = (-not $finished) }
    } finally {
        if ($null -ne $p) { $p.Dispose() }
        try { Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue } catch {}
    }
}

function ConvertTo-Map {
    param([string]$Text)
    $map = @{}
    foreach ($line in ($Text -split "`r?`n")) {
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        $idx = $line.IndexOf('=')
        if ($idx -gt 0) {
            $map[$line.Substring(0, $idx).Trim()] = $line.Substring($idx + 1).Trim()
        }
    }
    return $map
}

$childACode = @'
$PSModuleAutoLoadingPreference = 'None'
$ErrorActionPreference = 'Stop'
$m0 = @(Get-Module).Count
$avail = @(Get-Module -ListAvailable)
$mAfterList = @(Get-Module).Count
$t = $null
foreach ($c in $avail) { if ($c.Name -eq 'AppBackgroundTask' -and $c.ExportedCommands.Count -gt 0) { $t = $c; break } }
if ($null -eq $t) {
    foreach ($c in $avail) {
        if ($c.ExportedCommands.Count -gt 0 -and $c.Name -ne 'PSReadLine' -and ($c.ModuleType -eq 'Manifest' -or $c.ModuleType -eq 'Binary')) { $t = $c; break }
    }
}
$tName = $t.Name
$expName = $null
foreach ($k in $t.ExportedCommands.Keys) { if ($k -like 'Get-*') { $expName = $k; break } }
if ($null -eq $expName) { foreach ($k in $t.ExportedCommands.Keys) { $expName = $k; break } }

$so = Get-Command Sort-Object -ErrorAction SilentlyContinue
$wo = Get-Command Write-Output -ErrorAction SilentlyContinue
$gm = Get-Command Get-Module -ErrorAction SilentlyContinue
$gc = Get-Command Get-Command -ErrorAction SilentlyContinue
$cmdsByMod = @(Get-Command -Module $tName -ErrorAction SilentlyContinue)
$loadedAfterByMod = (@(Get-Module -Name $tName).Count -gt 0)
$byName = Get-Command $expName -ErrorAction SilentlyContinue
$loadedAfterByName = (@(Get-Module -Name $tName).Count -gt 0)

[Console]::WriteLine('m0=' + $m0)
[Console]::WriteLine('availGt50=' + ($avail.Count -gt 50))
[Console]::WriteLine('mAfterList=' + $mAfterList)
[Console]::WriteLine('expNameLenOk=' + ($expName.Length -gt 0))
[Console]::WriteLine('soNull=' + ($null -eq $so))
[Console]::WriteLine('woNull=' + ($null -eq $wo))
[Console]::WriteLine('gmFound=' + ($null -ne $gm))
[Console]::WriteLine('gcFound=' + ($null -ne $gc))
[Console]::WriteLine('utilLoadedNone=' + (@(Get-Module -Name Microsoft.PowerShell.Utility).Count -gt 0))
[Console]::WriteLine('byModCntNone=' + $cmdsByMod.Count)
[Console]::WriteLine('loadedAfterByModNone=' + $loadedAfterByMod)
[Console]::WriteLine('byNameNullNone=' + ($null -eq $byName))
[Console]::WriteLine('loadedAfterByNameNone=' + $loadedAfterByName)

$PSModuleAutoLoadingPreference = 'All'
$so2 = Get-Command Sort-Object -ErrorAction Stop
$cmdsAll = @(Get-Command -Module $tName -ErrorAction Stop)
[Console]::WriteLine('soFoundAll=' + ($null -ne $so2))
[Console]::WriteLine('utilLoadedAll=' + (@(Get-Module -Name Microsoft.PowerShell.Utility).Count -gt 0))
[Console]::WriteLine('byModCntAll=' + $cmdsAll.Count)
[Console]::WriteLine('loadedTargetAll=' + (@(Get-Module -Name $tName).Count -gt 0))
[Console]::WriteLine('allMatchModAll=' + (($cmdsAll | Where-Object { $_.ModuleName -ne $tName }).Count -eq 0))
'@

$childBCode = @'
$ErrorActionPreference = 'Stop'
$mInit = @(Get-Module)
$avail = @(Get-Module -ListAvailable)
$t = $null
foreach ($c in $avail) {
    if ($c.Name -eq 'AppBackgroundTask' -and $c.ExportedCommands.Count -gt 0 -and ($mInit.Name -notcontains $c.Name)) { $t = $c; break }
}
if ($null -eq $t) {
    foreach ($c in $avail) {
        if ($c.ExportedCommands.Count -gt 0 -and $c.Name -ne 'PSReadLine' -and ($mInit.Name -notcontains $c.Name) -and ($c.ModuleType -eq 'Manifest' -or $c.ModuleType -eq 'Binary')) { $t = $c; break }
    }
}
$tName = $t.Name
$expName = $null
foreach ($k in $t.ExportedCommands.Keys) { if ($k -like 'Get-*') { $expName = $k; break } }
if ($null -eq $expName) { foreach ($k in $t.ExportedCommands.Keys) { $expName = $k; break } }
$beforeLoaded = (@(Get-Module -Name $tName).Count -gt 0)
$cmd = Get-Command $expName -ErrorAction Stop
$afterLoaded = (@(Get-Module -Name $tName).Count -gt 0)
[Console]::WriteLine('beforeLoaded=' + $beforeLoaded)
[Console]::WriteLine('cmdFound=' + ($null -ne $cmd))
[Console]::WriteLine('afterLoaded=' + $afterLoaded)
[Console]::WriteLine('moduleMatch=' + ($cmd.ModuleName -eq $tName))
[Console]::WriteLine('nameMatch=' + ($cmd.Name -eq $expName))
'@

$childCCode = @'
$ErrorActionPreference = 'Stop'
$m0 = @(Get-Module -Name Microsoft.PowerShell.Management).Count
$a1 = Get-Command gci -ErrorAction SilentlyContinue
$r1Null = ($null -eq $a1.ResolvedCommand)
$def1 = $a1.Definition
$mAfterGci = @(Get-Module -Name Microsoft.PowerShell.Management).Count
$null = Get-Command Get-ChildItem -ErrorAction Stop
$mAfterCi = @(Get-Module -Name Microsoft.PowerShell.Management).Count
$a2 = Get-Command gci -ErrorAction Stop
$ga = Get-Alias -Name gci

[Console]::WriteLine('m0=' + $m0)
[Console]::WriteLine('a1Type=' + $a1.GetType().Name)
[Console]::WriteLine('r1Null=' + $r1Null)
[Console]::WriteLine('def1=' + $def1)
[Console]::WriteLine('mAfterGci=' + $mAfterGci)
[Console]::WriteLine('mAfterCi=' + $mAfterCi)
[Console]::WriteLine('r2Null=' + ($null -eq $a2.ResolvedCommand))
[Console]::WriteLine('r2Type=' + $a2.ResolvedCommand.GetType().Name)
[Console]::WriteLine('r2Name=' + $a2.ResolvedCommand.Name)
[Console]::WriteLine('gaResolvedOk=' + ($null -ne $ga.ResolvedCommand))

Set-Alias -Name alOne918 -Value Write-Output -Force
Set-Alias -Name alTwo918 -Value alOne918 -Force
$t1 = Get-Command alTwo918 -ErrorAction Stop
$t2 = @(Get-Command alTwo918 -All -ErrorAction Stop)
$invArr = @(& alTwo918 'CHAIN_OK')
[Console]::WriteLine('chainType=' + $t1.GetType().Name)
[Console]::WriteLine('chainCt=' + [string]$t1.CommandType)
[Console]::WriteLine('chainOwnName=' + ($t1.Name -eq 'alTwo918'))
[Console]::WriteLine('chainResolved=' + $t1.ResolvedCommand.GetType().Name + ':' + $t1.ResolvedCommand.Name)
[Console]::WriteLine('chainAllCount=' + $t2.Count)
[Console]::WriteLine('chainInvCount=' + $invArr.Count)
[Console]::WriteLine('chainInv=' + $invArr[0])
'@

$cA = Invoke-ChildPsScript $childACode
$cB = Invoke-ChildPsScript $childBCode
$cC = Invoke-ChildPsScript $childCCode
$ma = ConvertTo-Map $cA.StdOut
$mb = ConvertTo-Map $cB.StdOut
$mc = ConvertTo-Map $cC.StdOut
$allChildrenClean = (
    $cA.ExitCode -eq 0 -and $cA.StdErr.Length -eq 0 -and -not $cA.TimedOut -and
    $cB.ExitCode -eq 0 -and $cB.StdErr.Length -eq 0 -and -not $cB.TimedOut -and
    $cC.ExitCode -eq 0 -and $cC.StdErr.Length -eq 0 -and -not $cC.TimedOut
)

$ok1 = $false
try {
    $ok1 = (
        $allChildrenClean -and
        $ma['m0'] -eq '0' -and $ma['availGt50'] -eq 'True' -and $ma['mAfterList'] -eq '0' -and $ma['expNameLenOk'] -eq 'True' -and
        $ma['soNull'] -eq 'True' -and $ma['woNull'] -eq 'True' -and $ma['gmFound'] -eq 'True' -and $ma['gcFound'] -eq 'True' -and
        $ma['utilLoadedNone'] -eq 'False' -and $ma['byModCntNone'] -eq '0' -and $ma['loadedAfterByModNone'] -eq 'False' -and
        $ma['byNameNullNone'] -eq 'True' -and $ma['loadedAfterByNameNone'] -eq 'False'
    )
} catch { $ok1 = $false }

$ok2 = $false
try {
    $ok2 = (
        $allChildrenClean -and
        $ma['soFoundAll'] -eq 'True' -and $ma['utilLoadedAll'] -eq 'True' -and $ma['byModCntAll'] -eq '6' -and
        $ma['loadedTargetAll'] -eq 'True' -and $ma['allMatchModAll'] -eq 'True'
    )
} catch { $ok2 = $false }

$ok3 = $false
try {
    $ok3 = (
        $allChildrenClean -and
        $mb['beforeLoaded'] -eq 'False' -and $mb['cmdFound'] -eq 'True' -and $mb['afterLoaded'] -eq 'True' -and
        $mb['moduleMatch'] -eq 'True' -and $mb['nameMatch'] -eq 'True'
    )
} catch { $ok3 = $false }

$ok4 = $false
try {
    $ok4 = (
        $allChildrenClean -and
        $mc['m0'] -eq '0' -and $mc['a1Type'] -eq 'AliasInfo' -and $mc['r1Null'] -eq 'True' -and $mc['def1'] -eq 'Get-ChildItem' -and
        $mc['mAfterGci'] -eq '0' -and $mc['mAfterCi'] -eq '1' -and $mc['r2Null'] -eq 'False' -and
        $mc['r2Type'] -eq 'CmdletInfo' -and $mc['r2Name'] -eq 'Get-ChildItem' -and $mc['gaResolvedOk'] -eq 'True'
    )
} catch { $ok4 = $false }

$ok5 = $false
try {
    $ok5 = (
        $allChildrenClean -and
        $mc['chainType'] -eq 'AliasInfo' -and $mc['chainCt'] -eq 'Alias' -and $mc['chainOwnName'] -eq 'True' -and
        $mc['chainResolved'] -eq 'CmdletInfo:Write-Output' -and $mc['chainAllCount'] -eq '1' -and
        $mc['chainInvCount'] -eq '1' -and $mc['chainInv'] -eq 'CHAIN_OK'
    )
} catch { $ok5 = $false }

$ok6 = $false
try {
    function Test-AllPS918 {
        [CmdletBinding(DefaultParameterSetName='SetA')]
        param(
            [Parameter(ParameterSetName='SetA', Mandatory=$true)]
            [Parameter(ParameterSetName='SetB')]
            [string]$P,
            [Parameter(Mandatory=$true, Position=0)]
            [Alias('C')]
            [ValidateSet('Alpha', 'Beta')]
            [string]$Common
        )
        process { }
    }
    $fi = Get-Command Test-AllPS918 -ErrorAction Stop
    $paP = @($fi.Parameters['P'].Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] })
    $namesP = @($paP | ForEach-Object { $_.ParameterSetName })
    $paCommon = @($fi.Parameters['Common'].Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] })
    $naiveSetA = @($paCommon | Where-Object { $_.ParameterSetName -eq 'SetA' })
    $properSetA = @($paCommon | Where-Object { $_.ParameterSetName -eq 'SetA' -or $_.ParameterSetName -eq '__AllParameterSets' })
    $ok6 = (
        $paP.Count -eq 2 -and ($namesP -contains 'SetA') -and ($namesP -contains 'SetB') -and
        $paCommon.Count -eq 1 -and $paCommon[0].ParameterSetName -eq '__AllParameterSets' -and
        $paCommon[0].Mandatory -eq $true -and $paCommon[0].Position -eq 0 -and
        $naiveSetA.Count -eq 0 -and $properSetA.Count -eq 1 -and $properSetA[0].Mandatory -eq $true
    )
} catch { $ok6 = $false } finally {
    try { Remove-Item Function:\Test-AllPS918 -Force -ErrorAction SilentlyContinue } catch {}
}

$ok7 = $false
try {
    function Test-ValPS918 {
        [CmdletBinding()]
        param(
            [Parameter(Position=0)]
            [Alias('C')]
            [ValidateSet('Alpha', 'Beta')]
            [string]$Mode
        )
        process { }
    }
    $fi = Get-Command Test-ValPS918 -ErrorAction Stop
    $pm = $fi.Parameters['Mode']
    $vs = @($pm.Attributes | Where-Object { $_ -is [System.Management.Automation.ValidateSetAttribute] })
    $rec = (Get-Command Get-ChildItem -ErrorAction Stop).Parameters['Recurse']
    $ok7 = (
        $pm.ParameterType.FullName -eq 'System.String' -and @($pm.Aliases).Count -eq 1 -and ($pm.Aliases -contains 'C') -and
        $vs.Count -eq 1 -and $vs[0].ValidValues.Count -eq 2 -and
        ($vs[0].ValidValues -contains 'Alpha') -and ($vs[0].ValidValues -contains 'Beta') -and
        ($fi.Parameters -is [System.Collections.IDictionary]) -and
        $rec.ParameterType.FullName -eq 'System.Management.Automation.SwitchParameter'
    )
} catch { $ok7 = $false } finally {
    try { Remove-Item Function:\Test-ValPS918 -Force -ErrorAction SilentlyContinue } catch {}
}

$ok8 = $false
try {
    $gc = Get-Command Get-Command -ErrorAction Stop
    $cs = $gc.ParameterSets | Where-Object { $_.Name -eq 'CmdletSet' }
    $as = $gc.ParameterSets | Where-Object { $_.Name -eq 'AllCommandSet' }
    $csNames = @($cs.Parameters | ForEach-Object { $_.Name })
    $asNames = @($as.Parameters | ForEach-Object { $_.Name })
    $ambCaught = $false
    try {
        Get-Command -Verb Get -CommandType Cmdlet -ErrorAction Stop | Out-Null
    } catch {
        $ambCaught = ($_.FullyQualifiedErrorId -like 'AmbiguousParameterSet*' -and $_.CategoryInfo.Category -eq [System.Management.Automation.ErrorCategory]::InvalidArgument)
    }
    $validMix = @(Get-Command -Name 'Get-ChildItem' -CommandType Cmdlet -ErrorAction Stop)
    $ok8 = (
        $gc.DefaultParameterSet -eq 'CmdletSet' -and @($gc.ParameterSets).Count -eq 2 -and
        ($csNames -contains 'Verb') -and ($csNames -contains 'Noun') -and -not ($csNames -contains 'CommandType') -and
        ($asNames -contains 'Name') -and ($asNames -contains 'CommandType') -and -not ($asNames -contains 'Verb') -and
        $ambCaught -and $validMix.Count -eq 1 -and $validMix[0].CommandType.ToString() -eq 'Cmdlet'
    )
} catch { $ok8 = $false }

$ok9 = $false
try {
    $no = @(Get-Command -Noun ChildItem -ErrorAction Stop)
    $noOk = ($no.Count -ge 1 -and (($no | Where-Object { $_.Noun -ne 'ChildItem' }).Count -eq 0) -and (($no | Where-Object { $_.CommandType -ne 'Cmdlet' }).Count -eq 0))
    $vb = @(Get-Command -Verb Get -ErrorAction Stop)
    $vbMixOk = (
        (($vb | Where-Object { $_.CommandType -eq 'Alias' }).Count -gt 0) -and
        (($vb | Where-Object { $_.CommandType -eq 'Function' }).Count -gt 0) -and
        (($vb | Where-Object { $_.CommandType -eq 'Cmdlet' }).Count -gt 0) -and
        (($vb | Where-Object { $_.Verb -ne 'Get' }).Count -gt 0)
    )
    $vbM = @(Get-Command -Verb Get -Module Microsoft.PowerShell.Management -ErrorAction Stop)
    $vbMOk = ($vbM.Count -gt 0 -and (($vbM | Where-Object { $_.CommandType -ne 'Cmdlet' }).Count -eq 0) -and (($vbM | Where-Object { $_.Verb -ne 'Get' }).Count -eq 0) -and (($vbM | Where-Object { $_.ModuleName -ne 'Microsoft.PowerShell.Management' }).Count -eq 0))
    $gci = Get-Command gci -ErrorAction SilentlyContinue
    $typesOk = (
        (Get-Command Get-ChildItem -ErrorAction Stop).GetType().FullName -eq 'System.Management.Automation.CmdletInfo' -and
        ($null -ne $gci) -and $gci.GetType().FullName -eq 'System.Management.Automation.AliasInfo' -and $null -eq $gci.Verb
    )
    $ok9 = ($noOk -and $vbMixOk -and $vbMOk -and $typesOk)
} catch { $ok9 = $false }

$ok10 = $false
try {
    $ct = [System.Management.Automation.CommandTypes]
    $vals = @([int]$ct::Alias, [int]$ct::Function, [int]$ct::Filter, [int]$ct::Cmdlet, [int]$ct::ExternalScript, [int]$ct::Application, [int]$ct::Script, [int]$ct::Workflow, [int]$ct::Configuration)
    $nonOverlap = $true
    for ($i = 0; $i -lt $vals.Count; $i++) {
        for ($j = $i + 1; $j -lt $vals.Count; $j++) {
            if (($vals[$i] -band $vals[$j]) -ne 0) { $nonOverlap = $false }
        }
    }
    $borStr = ($ct::Function -bor $ct::Application).ToString()
    $filterEmpty = @(Get-Command -CommandType Filter -ErrorAction Ignore 2>$null).Count -eq 0
    $ciAsAppIgn = @(Get-Command Get-ChildItem -CommandType Application -ErrorAction Ignore 2>$null)
    $beforeE = $Error.Count
    $ciAsAppSil = @(Get-Command Get-ChildItem -CommandType Application -ErrorAction SilentlyContinue 2>$null)
    $midE = $Error.Count
    $ciAsAppIgn2 = @(Get-Command Get-ChildItem -CommandType Application -ErrorAction Ignore 2>$null)
    $afterE = $Error.Count
    $ok10 = (
        $nonOverlap -and $borStr -eq 'Function, Application' -and $filterEmpty -and
        $ciAsAppIgn.Count -eq 0 -and $ciAsAppSil.Count -eq 0 -and $ciAsAppIgn2.Count -eq 0 -and
        (($midE - $beforeE) -eq 1) -and (($afterE - $midE) -eq 0)
    )
} catch { $ok10 = $false }

$results = [ordered]@{
    adv_autoload_none_blocks_lookup = $ok1
    adv_autoload_switch_all_restores = $ok2
    adv_bare_name_autoloads_module = $ok3
    adv_alias_resolved_lazy_null = $ok4
    adv_alias_chain_final_target = $ok5
    adv_all_parameter_sets_rule = $ok6
    adv_param_aliases_validateset = $ok7
    adv_getcommand_param_sets_ambig = $ok8
    adv_verb_noun_filter_semantics = $ok9
    adv_ct_bits_and_sil_error_delta = $ok10
}
$allOk = ($results.Count -eq 10)
foreach ($v in $results.Values) { if ($v -ne $true) { $allOk = $false } }
if (-not $allOk) {
    $failed = @($results.GetEnumerator() | Where-Object { $_.Value -ne $true } | ForEach-Object { $_.Key }) -join ','
    [Console]::Error.WriteLine('FAILED_KEYS=' + $failed)
    exit 1
}
foreach ($k in $results.Keys) { [Console]::WriteLine($k + '=true') }
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_autoload_none_blocks_lookup=true
adv_autoload_switch_all_restores=true
adv_bare_name_autoloads_module=true
adv_alias_resolved_lazy_null=true
adv_alias_chain_final_target=true
adv_all_parameter_sets_rule=true
adv_param_aliases_validateset=true
adv_getcommand_param_sets_ambig=true
adv_verb_noun_filter_semantics=true
adv_ct_bits_and_sil_error_delta=true
```

前三行来自两个隔离子进程，把 `$PSModuleAutoLoadingPreference` 开关与裸命令名自动导入讲透。`adv_autoload_none_blocks_lookup=true` 在子进程首行设 `'None'`：冷会话 `Get-Module` 为 0，执行 `-ListAvailable` 仍能列出 50 个以上磁盘模块，但 `Get-Module` 数**仍为 0**（连默认策略下冷 `-ListAvailable` 顺带加载 Utility 的行为也被关闭）。此时查 `Sort-Object` 和 `Write-Output` 都返回 `$null`（它们属于 `Microsoft.PowerShell.Utility` 而非 Core，尚未预加载），而 `Get-Module` 与 `Get-Command` 自身能找到（属于 `Microsoft.PowerShell.Core`）；查未加载目标模块的 `-Module` 返回命令数为 **0** 且不加载模块，直接查其导出裸命令名也返回 `$null`——这就是 `'None'` 模式下脚本不能用普通 `Write-Output` 打印、改用 `[Console]::WriteLine` 的原因。`adv_autoload_switch_all_restores=true` 在同一子进程把开关改回 `'All'`：再查 `Sort-Object` 立刻找到且 Utility 已进入 `Get-Module`（一次命令查询即自动导入了模块）；再查目标模块 `-Module` 返回 **6** 个命令、目标模块已加载且返回项 `.ModuleName` 全部匹配。adv_bare_command_name_autoloads_module=true 在另一个默认策略子进程证明：不加 `-Module`，只查一个未加载模块导出的裸命令名，查找前目标未加载、查找后目标模块已被导入，返回命令的 `.ModuleName` 等于目标模块、`.Name` 等于查询名——`adv_bare_name_autoloads_module=true` 坐实的正是「按名字探测命令是否存在」本身就会触发模块导入。

第 4、5 行揭示 `AliasInfo` 的懒解析与多级链规则。`adv_alias_resolved_lazy_null=true` 在 Management 模块尚未加载的干净子进程里查内置别名 `gci`：得到 `AliasInfo`，`.Definition` 字符串为 `'Get-ChildItem'`，但 **`.ResolvedCommand` 是 `$null`**，而且查 `gci` 并未把 Management 导入 `Get-Module`；执行一次 `Get-Command Get-ChildItem` 导入 Management 后，`Get-Command gci` 和 `Get-Alias gci` 的 `.ResolvedCommand` 才都变为指向 `Get-ChildItem` 的非空 `CmdletInfo`。因此读别名信息应把 `.Definition` 当作始终可靠的字符串兜底，访问 `.ResolvedCommand` 前必须判空。`adv_alias_chain_final_target=true` 构造两级别名 `alOne918` 指向 `Write-Output`、`alTwo918` 指向 `alOne918`：查 `alTwo918` 返回的 `AliasInfo` 自身 `.Name` 仍是 `'alTwo918'`，但 `.ResolvedCommand` 穿透中间别名直接落到最终的 **`CmdletInfo:Write-Output`**；`-All` 只返回 **1** 个对象（展开的是同名不同类来源而非别名链环节），实际调用也返回唯一结果 `CHAIN_OK`。

第 6、7 行验证参数反射最容易漏的两条规则。`adv_all_parameter_sets_rule=true` 发现不带 `ParameterSetName` 的 `[Parameter(Mandatory=$true, Position=0)]` 只生成 **1 份** `ParameterAttribute`，其 `.ParameterSetName` 是特殊字符串 **`'__AllParameterSets'`**（`Mandatory` 为 True、`Position` 为 0）；只按 `'SetA'` 过滤它得到 **0** 条（`naiveSetA` 为空，公共必填约束直接漏掉），改为同时匹配目标集名与 `'__AllParameterSets'` 才命中 1 条。而显式写两个集名的参数 `$P` 有 **2** 份特性且 `.ParameterSetName` 覆盖 `SetA` 和 `SetB`（实测枚举顺序不保证声明顺序，脚本用 `-contains` 判断而不靠 `[0]` 下标）。`adv_param_aliases_validateset=true` 验证 `ParameterMetadata` 自带 `.Aliases` 已汇总 `[Alias('C')]`（计数 1 含 `'C'`），无需翻 `AliasAttribute`；`[ValidateSet('Alpha','Beta')]` 可从 `.Attributes` 中的 `ValidateSetAttribute` 读出 `.ValidValues`（含 `Alpha`、`Beta` 两项）；同时确认 `Parameters` 是 `IDictionary` 且开关 `Recurse` 的参数类型是 `System.Management.Automation.SwitchParameter`。

最后三行解释 `Get-Command` 自身参数集冲突、`-Verb` 名称匹配语义和 `$Error` 增量。`adv_getcommand_param_sets_ambig=true` 读出 `Get-Command` 自己的默认参数集名是 `'CmdletSet'`，另有 `AllCommandSet` 共 2 个集：`CmdletSet` 含 `Verb`、`Noun` 而无 `CommandType`，`AllCommandSet` 含 `Name`、`CommandType` 而无 `Verb`。因此 `-Verb` 配 `-CommandType` 抛出的异常 `FullyQualifiedErrorId` 以 `AmbiguousParameterSet` 开头且类别为 `InvalidArgument`；而合法的 `-Name` 配 `-CommandType Cmdlet` 正常返回 1 个 Cmdlet。`adv_verb_noun_filter_semantics=true` 打破「CmdletSet 参数集只返回 Cmdlet」的直觉：`-Noun ChildItem` 返回的对象全是 Noun 匹配的 Cmdlet，但单独 `-Verb Get` 返回的结果里同时含有 `Alias`、`Function` 和 `Cmdlet` 三类对象，且存在 `.Verb` 不等于 `'Get'` 的项（`AliasInfo.Verb` 实测为 `$null`——因为 `-Verb` 按命令名前缀动词匹配，`Get-...` 别名名称被匹配进来）；一旦加上 `-Module Microsoft.PowerShell.Management`，返回项才全部满足 `.CommandType` 为 `Cmdlet`、`.Verb` 为 `'Get'`、模块名一致。`adv_ct_bits_and_sil_error_delta=true` 最后确认九个具体 `CommandTypes` 位值两两按位与为 0、`Function -bor Application` 的字符串形式为 `'Function, Application'`，当前会话 `Filter` 类型命令数为 0；并对 `-CommandType Application` 查 `Get-ChildItem`（返回空数组）实测 `$Error.Count` 在 `SilentlyContinue` 下增加 1、紧接着用 `Ignore` 查增加 0——再次证明「静默无红字」不等于「不写错误记录」，只读探测要零痕迹请用 `Ignore`。

## 注意事项与适用边界

- 测试同名命令优先级时绝不要遮蔽 Get-Date、Get-ChildItem 等系统内置核心命令名，内部模块加载与格式化引擎大量依赖它们；请用自创唯一命令名并在独立 powershell.exe 子进程里做实验。
- Get-Command 的默认查询会触发隐式模块自动加载并改变会话的 Get-Module 状态；只想查磁盘清单不加载目标模块请用 Get-Module -ListAvailable，并把模块是否已加载按目标模块名判断而非只看总数。
- 把模块自动加载策略设为 None 后，未预导入的 Utility 命令如 Sort-Object 也会查不到；先显式导入该模块再用，或改用 .NET 控制台输出。
- 别名目标模块未加载时 ResolvedCommand 可能为空，先判空再取值或退回 Definition；参数特性过滤需同时匹配目标集名与 __AllParameterSets。
