---
title: Import-Module 重载：-Function 过滤与 -Force
slug: ps-import-module-passthru-function-filter-force-reload
summary: Import-Module 无 -LiteralPath，同路径重导需 -Force。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-09-06'
publishedAt: '2026-09-06'
tags:
- powershell
- module
- importmodule
---

本篇在 Windows PowerShell 5.1 上系统实测磁盘脚本模块的 Import-Module 导入行为，重点覆盖参数集约束、-Function 命令过滤、-Force 与 Remove-Module 重载语义、-NoClobber 防覆盖规则、-PassThru 元数据字段与 PSModulePath 查找和自动加载。

日常写模块开发最气人的一幕莫过于：明明把磁盘上的 .psm1 函数改成了新版返回值，重新执行 Import-Module 后调用却还是老结果。实测同一路径的模块再次不带 -Force 导入时，PowerShell 会静默跳过重载，函数依旧返回旧值 V1，必须加 -Force 才会从磁盘重新导入。但反直觉的是，如果把同名 .psm1 复制到另一个目录再按新路径导入，不加 -Force 反而会加载出第二个同名模块实例并覆盖函数，模块表里同时存在两条同名记录。

-Function 参数过滤同样存在「会话命令表」与「模块导出元数据」两张皮的差异。过滤只导入 Alpha 后，会话里确实找不到 Beta，但 -PassThru 返回的 PSModuleInfo 的 ExportedFunctions 里 Alpha 和 Beta 两个名字都在，因为后者描述的是模块本身声明导出什么，而不是本次会话实际装进了哪些命令。判断一个命令当前能不能调用，应以会话中的命令解析结果为准，而不能只看模块对象上的导出字典。

无清单 .psm1 的默认 Version 字符串实测精确为 0.0，带清单模块的 Path 指向 RootModule 的 .psm1 而非 .psd1；-NoClobber 按单个命令粒度保护；Remove-Module 在函数内调用也移除整个会话模块，直接赋值的全局变量残留而模块内全局别名被清理；在 PSModulePath 上对函数跑 Get-Command 还会触发隐式自动加载。本篇只用磁盘 .psm1 与 .psd1 测试，不展开内存动态模块或前缀改写专题。

## 操作与核心参数

核心代码在系统临时目录建一个最小磁盘模块，依次打印 LiteralPath 参数是否存在、普通重导与 -Force 重导返回值对比。

接着演示 -Function 过滤下会话可见性与导出数差异，以及同名函数默认覆盖与 -NoClobber 保留先导入值的对比，并在 finally 中清理全部测试模块和临时目录。

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$tmp = Join-Path $env:TEMP ('dt_core_imp_' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp -Force | Out-Null
$names = @('DtCoreReload', 'DtCoreFilter', 'DtCoreCA', 'DtCoreCB')
try {
    $cmd = Get-Command Import-Module
    Write-Output ('has_literal_param=' + ($cmd.Parameters.Keys -contains 'LiteralPath'))
    $rMod = Join-Path $tmp 'DtCoreReload.psm1'
    Set-Content -LiteralPath $rMod -Value "function Get-DtCoreVal { 'V1' }" -Encoding ASCII
    Import-Module -Name $rMod -WarningAction SilentlyContinue | Out-Null
    Set-Content -LiteralPath $rMod -Value "function Get-DtCoreVal { 'V2' }" -Encoding ASCII
    Import-Module -Name $rMod -WarningAction SilentlyContinue | Out-Null
    Write-Output ('plain_reimport=' + (Get-DtCoreVal))
    Import-Module -Name $rMod -Force -WarningAction SilentlyContinue | Out-Null
    Write-Output ('force_reimport=' + (Get-DtCoreVal))

    $fMod = Join-Path $tmp 'DtCoreFilter.psm1'
    Set-Content -LiteralPath $fMod -Value "function Get-DtCoreAlpha { 'AL' }`nfunction Get-DtCoreBeta { 'BE' }" -Encoding ASCII
    $fm = Import-Module -Name $fMod -Function 'Get-DtCoreAlpha' -PassThru -WarningAction SilentlyContinue
    $betaNull = $null -eq (Get-Command -Name 'Get-DtCoreBeta' -ErrorAction SilentlyContinue)
    Write-Output ('filter_alpha_call=' + (Get-DtCoreAlpha) + ' beta_missing=' + $betaNull + ' exported=' + @($fm.ExportedFunctions.Keys).Count)

    $ma = Join-Path $tmp 'DtCoreCA.psm1'
    $mb = Join-Path $tmp 'DtCoreCB.psm1'
    Set-Content -LiteralPath $ma -Value "function Get-DtCoreClash { 'FROM_A' }" -Encoding ASCII
    Set-Content -LiteralPath $mb -Value "function Get-DtCoreClash { 'FROM_B' }" -Encoding ASCII
    Import-Module -Name $ma -WarningAction SilentlyContinue | Out-Null
    Import-Module -Name $mb -WarningAction SilentlyContinue | Out-Null
    Write-Output ('default_clash=' + (Get-DtCoreClash))
    Remove-Module -Name 'DtCoreCB' -Force -WarningAction SilentlyContinue -ErrorAction SilentlyContinue
    Import-Module -Name $ma -Force -WarningAction SilentlyContinue | Out-Null
    Import-Module -Name $mb -NoClobber -WarningAction SilentlyContinue | Out-Null
    Write-Output ('noclobber_clash=' + (Get-DtCoreClash))
} finally {
    foreach ($n in $names) {
        Remove-Module -Name $n -Force -WarningAction SilentlyContinue -ErrorAction SilentlyContinue
    }
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
Write-Output ('temp_cleaned=' + (-not (Test-Path -LiteralPath $tmp)))
```

| 实测约束与边界 | 作用与默认行为 | 实测约束与边界 |
|---|---|---|
| -Name 参数（位置参数 0）传路径或名字 | 按文件全路径、.psd1 清单路径或 PSModulePath 上的裸模块名导入目标模块 | Import-Module 没有 -LiteralPath 参数；传 -LiteralPath 会报 NamedParameterNotFound 参数绑定错误 |
| -Function 参数（按名称白名单过滤） | 只把指定名字的函数导入当前会话命令表，未匹配函数本次不导入会话 | 会话内过滤有效，但 -PassThru 的 ExportedFunctions 仍列出模块完整导出函数名集合 |
| `-Force` 参数（强制重新导入模块） | 绕过同路径已加载跳过逻辑，从磁盘重新加载并覆盖同名定义 | 普通重复导入同路径会保留旧代码；后续不带 -Function 的 -Force 会把之前过滤掉的函数一并载入 |
| Remove-Module 移除已加载模块 | 把模块从会话模块表移除并清理它带入会话的命令与别名 | 函数作用域内调用同样对整个会话生效；模块内写入的全局变量不会随之删除 |
| -NoClobber 参数（防同名覆盖保护） | 遇到会话中已存在的同名命令时保留原命令，不执行覆盖 | 按单个命令粒度生效：不冲突的其它函数照常导入，模块本体也会加载，且不报错不发警告 |
| -PassThru 返回 PSModuleInfo 对象 | 返回包含模块元数据的 .NET 对象，含 Path、Version、ModuleType 与导出字典 | 纯脚本默认 Version 字符串为 0.0；带清单时 Path 指向 RootModule 的 .psm1 文件 |
| PSModulePath 与 ListAvailable 查找 | 控制按裸模块名查找的磁盘目录列表；ListAvailable 只列磁盘可用不加载 | Get-Module 不带开关只列已加载模块；对 PSModulePath 上的模块跑 Get-Command 可能触发隐式自动加载 |

## 模块开发调试期的改码不生效与热重载

你在维护一个内部 PowerShell 工具模块，同事反馈「刚改了函数逻辑，在测试脚本里 Import-Module 一下怎么跑的还是老行为」。排查时发现测试脚本每次都用 Import-Module -Name $modPath 导入同一个 .psm1 路径，而同一个 PowerShell 会话窗口一直没关。实测只要模块已经按这个路径加载过，普通 Import-Module 就会直接跳过文件读取，哪怕你用 Set-Content 把磁盘文件改写了三遍，会话里的函数依然执行第一次读入的旧函数体。规范做法是在模块迭代脚本里显式加 -Force 重新导入；如果要把旧模块从会话里彻底清掉再全新加载，则先执行 Remove-Module 确认 Get-Module 计数归零后再 Import-Module。

第二个常见需求是「我只想从一个大模块里引入其中一两个函数，又不想误伤会话里已有的同名工具函数」。这时分清两个参数各自的职责：控制导入范围用 -Function 指定函数名列表，保护已有同名命令则用 -NoClobber。检查过滤结果时务必用会话命令可见性（例如查询该命令是否存在或调用一次看返回值），不要被 -PassThru 对象里未过滤的 ExportedFunctions 列表误导。-NoClobber 本身，实测它会精确保留先前模块提供的同名命令及其来源模块归属，同时不阻碍新模块里其它不冲突函数进入会话。

上线打包阶段还要处理「清单白名单与版本约束」。当目录里同时存在 .psm1 实现文件和 .psd1 清单时，导入 .psd1 后 PSModuleInfo 的 Path 指向的是 .psm1 实现路径，版本号 Version 来自清单里的 ModuleVersion（实测为 System.Version 类型，默认裸 .psm1 则是 0.0）。清单中的 FunctionsToExport 是强约束白名单：实现文件里多写了但没列进白名单的函数，不会进入导出字典也不会出现在会话命令里。需要严格锁定版本时用 -RequiredVersion 指定精确版本号，版本不匹配会抛出 Modules_ModuleWithVersionNotFound 开头的错误而不是将就加载其它版本。全部自动化脚本清理临时模块时用带 SilentlyContinue 的 Remove-Module 放在 finally 块，避免移除未加载模块抛出 Modules_NoModulesRemoved 干扰收尾。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$tmp = Join-Path $env:TEMP ('dt_ps_basic_' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp -Force | Out-Null
$origPSM = $env:PSModulePath

$modNames = @('DtParam', 'DtFilter', 'DtReload', 'DtScriptOnly', 'DtPkg', 'DtClashA', 'DtClashB', 'DtClashC', 'DtClashD', 'DtListExplicit')

$ok1 = $false
$ok2 = $false
$ok3 = $false
$ok4 = $false
$ok5 = $false
$ok6 = $false
$ok7 = $false
$ok8 = $false
$ok9 = $false
$ok10 = $false

try {
    $sMod = Join-Path $tmp 'DtScriptOnly.psm1'
    Set-Content -LiteralPath $sMod -Value "function Get-DtScriptOnly { 'S1' }" -Encoding ASCII
    $paramMod = Join-Path $tmp 'DtParam.psm1'
    Set-Content -LiteralPath $paramMod -Value "function Get-DtParamOne { 'P1' }" -Encoding ASCII
    $fMod = Join-Path $tmp 'DtFilter.psm1'
    Set-Content -LiteralPath $fMod -Value "function Get-DtFAlpha { 'FA_V1' }`nfunction Get-DtFBeta { 'FB_V1' }" -Encoding ASCII
    $rMod = Join-Path $tmp 'DtReload.psm1'
    Set-Content -LiteralPath $rMod -Value "function Get-DtReloadVal { 'V1' }" -Encoding ASCII
    $fa = Join-Path $tmp 'DtClashA.psm1'
    $fb = Join-Path $tmp 'DtClashB.psm1'
    $fc = Join-Path $tmp 'DtClashC.psm1'
    $fd = Join-Path $tmp 'DtClashD.psm1'
    Set-Content -LiteralPath $fa -Value "function Get-DtClashFn { 'FROM_A' }" -Encoding ASCII
    Set-Content -LiteralPath $fb -Value "function Get-DtClashFn { 'FROM_B' }" -Encoding ASCII
    Set-Content -LiteralPath $fc -Value "function Get-DtClashFnCD { 'FROM_C' }`nfunction Get-DtOnlyC { 'ONLY_C' }" -Encoding ASCII
    Set-Content -LiteralPath $fd -Value "function Get-DtClashFnCD { 'FROM_D' }`nfunction Get-DtOnlyD { 'ONLY_D' }" -Encoding ASCII

    $pkgDir = Join-Path $tmp 'DtPkg'
    New-Item -ItemType Directory -Path $pkgDir -Force | Out-Null
    $pMod = Join-Path $pkgDir 'DtPkg.psm1'
    $psd1 = Join-Path $pkgDir 'DtPkg.psd1'
    Set-Content -LiteralPath $pMod -Value "function Get-DtPkgThing { 'PKG_OK' }`nfunction Get-DtPkgHidden { 'PKG_HIDDEN' }" -Encoding ASCII
    Set-Content -LiteralPath $psd1 -Value "@{ RootModule = 'DtPkg.psm1'; ModuleVersion = '1.2.3'; FunctionsToExport = @('Get-DtPkgThing'); CmdletsToExport = @() }" -Encoding ASCII

    $psmRoot = Join-Path $tmp 'psmroot'
    $laDir = Join-Path $psmRoot 'DtListExplicit'
    New-Item -ItemType Directory -Path $laDir -Force | Out-Null
    Set-Content -LiteralPath (Join-Path $laDir 'DtListExplicit.psm1') -Value "function Get-DtLAExplicit { 'LX' }" -Encoding ASCII

    try {
        $cmd = Get-Command Import-Module
        $ok1 = (-not ($cmd.Parameters.Keys -contains 'LiteralPath')) -and ($cmd.ParameterSets.Count -eq 7) -and ($cmd.Parameters.Keys -contains 'NoClobber') -and ($cmd.Parameters.Keys -contains 'PassThru') -and ($cmd.Parameters.Keys -contains 'Function') -and ($cmd.Parameters.Keys -contains 'Force')
    } catch { $ok1 = $false }

    try {
        $cmd = Get-Command Import-Module
        $nSet = $cmd.ParameterSets | Where-Object { $_.Name -eq 'Name' } | Select-Object -First 1
        $fSet = $cmd.ParameterSets | Where-Object { $_.Name -eq 'FullyQualifiedName' } | Select-Object -First 1
        $np = @($nSet.Parameters | ForEach-Object { $_.Name })
        $fp = @($fSet.Parameters | ForEach-Object { $_.Name })
        $ok2 = ($np -contains 'MinimumVersion') -and ($np -contains 'MaximumVersion') -and ($np -contains 'RequiredVersion') -and (-not ($fp -contains 'MinimumVersion')) -and (-not ($fp -contains 'RequiredVersion'))
    } catch { $ok2 = $false }

    try {
        try {
            Import-Module -LiteralPath $paramMod -WarningAction SilentlyContinue -ErrorAction Stop | Out-Null
            $ok3 = $false
        } catch {
            $ok3 = $_.FullyQualifiedErrorId.StartsWith('NamedParameterNotFound') -and ($_.CategoryInfo.Category -eq 'InvalidArgument')
        }
    } catch { $ok3 = $false }

    try {
        $fm = Import-Module -Name $fMod -Function 'Get-DtFAlpha' -PassThru -WarningAction SilentlyContinue -ErrorAction Stop
        $alphaCmd = Get-Command -Name 'Get-DtFAlpha' -ErrorAction SilentlyContinue
        $betaCmd = Get-Command -Name 'Get-DtFBeta' -ErrorAction SilentlyContinue
        $expNames = (@($fm.ExportedFunctions.Keys) | Sort-Object) -join ','
        $ok4 = ($null -ne $alphaCmd) -and ((Get-DtFAlpha) -eq 'FA_V1') -and ($null -eq $betaCmd) -and ($fm.GetType().FullName -eq 'System.Management.Automation.PSModuleInfo') -and ($fm.Name -eq 'DtFilter') -and ($expNames -eq 'Get-DtFAlpha,Get-DtFBeta')
    } catch { $ok4 = $false }

    try {
        Import-Module -Name $rMod -WarningAction SilentlyContinue -ErrorAction Stop | Out-Null
        $vFirst = Get-DtReloadVal
        Set-Content -LiteralPath $rMod -Value "function Get-DtReloadVal { 'V2' }" -Encoding ASCII
        Import-Module -Name $rMod -WarningAction SilentlyContinue -ErrorAction Stop | Out-Null
        $vPlain = Get-DtReloadVal
        $ok5 = ($vFirst -eq 'V1') -and ($vPlain -eq 'V1')
    } catch { $ok5 = $false }

    try {
        Import-Module -Name $rMod -Force -WarningAction SilentlyContinue -ErrorAction Stop | Out-Null
        $vForce = Get-DtReloadVal
        Set-Content -LiteralPath $rMod -Value "function Get-DtReloadVal { 'V3' }" -Encoding ASCII
        Remove-Module -Name 'DtReload' -Force -WarningAction SilentlyContinue -ErrorAction Stop
        $cntAfterRm = @(Get-Module -Name 'DtReload').Count
        $cmdAfterRm = $null -ne (Get-Command -Name 'Get-DtReloadVal' -ErrorAction SilentlyContinue)
        $callErr = $false
        try { Get-DtReloadVal | Out-Null } catch { $callErr = ($_.Exception.GetType().FullName -eq 'System.Management.Automation.CommandNotFoundException') }
        Import-Module -Name $rMod -WarningAction SilentlyContinue -ErrorAction Stop | Out-Null
        $vRe = Get-DtReloadVal
        $ok6 = ($vForce -eq 'V2') -and ($cntAfterRm -eq 0) -and (-not $cmdAfterRm) -and $callErr -and ($vRe -eq 'V3')
    } catch { $ok6 = $false }

    try {
        $ms = Import-Module -Name $sMod -PassThru -WarningAction SilentlyContinue -ErrorAction Stop
        $ok7 = ($ms.ModuleType -eq 'Script') -and ($ms.ModuleType.ToString() -eq 'Script') -and ($ms.ModuleType.GetType().FullName -eq 'System.Management.Automation.ModuleType') -and ($null -ne $ms.Version) -and ($ms.Version.ToString() -eq '0.0') -and ($ms.Path -eq $sMod) -and ($ms.ExportedFunctions.Count -eq 1) -and ($ms.ExportedCommands.Count -eq 1) -and ($ms.ExportedCmdlets.Count -eq 0)
    } catch { $ok7 = $false }

    try {
        $pm = Import-Module -Name $psd1 -PassThru -WarningAction SilentlyContinue -ErrorAction Stop
        $expPk = @($pm.ExportedFunctions.Keys) -join ','
        $hidNull = $null -eq (Get-Command -Name 'Get-DtPkgHidden' -ErrorAction SilentlyContinue)
        $ok8 = ($pm.Version.ToString() -eq '1.2.3') -and ($pm.Version.GetType().Name -eq 'Version') -and ($pm.Path -eq $pMod) -and ($pm.Path.EndsWith('.psm1')) -and (-not $pm.Path.EndsWith('.psd1')) -and ($pm.ModuleType -eq 'Script') -and ($expPk -eq 'Get-DtPkgThing') -and $hidNull -and ((Get-DtPkgThing) -eq 'PKG_OK')
    } catch { $ok8 = $false }

    try {
        Import-Module -Name $fa -WarningAction SilentlyContinue -ErrorAction Stop | Out-Null
        Import-Module -Name $fb -WarningAction SilentlyContinue -ErrorAction Stop | Out-Null
        $c1 = Get-DtClashFn
        Import-Module -Name $fc -WarningAction SilentlyContinue -ErrorAction Stop | Out-Null
        Import-Module -Name $fd -NoClobber -WarningAction SilentlyContinue -ErrorAction Stop | Out-Null
        $c2 = Get-DtClashFnCD
        $srcC = (Get-Command -Name 'Get-DtClashFnCD' -ErrorAction Stop).Source
        $ok9 = ($c1 -eq 'FROM_B') -and ($c2 -eq 'FROM_C') -and ($srcC -eq 'DtClashC')
    } catch { $ok9 = $false }

    try {
        $savedP = $env:PSModulePath
        try {
            $env:PSModulePath = $psmRoot + [System.IO.Path]::PathSeparator + $savedP
            $loadedBefore = @(Get-Module -Name 'DtListExplicit').Count
            $availCnt = @(Get-Module -ListAvailable -Name 'DtListExplicit').Count
            Import-Module -Name 'DtListExplicit' -WarningAction SilentlyContinue -ErrorAction Stop | Out-Null
            $loadedAfter = @(Get-Module -Name 'DtListExplicit').Count
            $callL = Get-DtLAExplicit
            $ok10 = ($loadedBefore -eq 0) -and ($availCnt -eq 1) -and ($loadedAfter -eq 1) -and ($callL -eq 'LX')
        } finally {
            $env:PSModulePath = $savedP
        }
    } catch { $ok10 = $false }
} finally {
    $env:PSModulePath = $origPSM
    foreach ($n in $modNames) {
        Remove-Module -Name $n -Force -WarningAction SilentlyContinue -ErrorAction SilentlyContinue
    }
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

$cleanOk = (-not (Test-Path -LiteralPath $tmp)) -and ($env:PSModulePath -eq $origPSM) -and (@(Get-Module -Name $modNames).Count -eq 0)
$results = @(
    @('no_literal_path_and_seven_sets', $ok1),
    @('name_set_minver_fqn_lacks_it', $ok2),
    @('literal_path_param_not_found', $ok3),
    @('function_filter_session_vs_export', $ok4),
    @('same_path_reimport_still_v1', $ok5),
    @('force_v2_remove_then_v3_reload', $ok6),
    @('script_mod_metadata_version_zero', $ok7),
    @('manifest_path_psm1_export_filter', $ok8),
    @('default_clobber_vs_noclobber_keep', $ok9),
    @('psmpath_listavail_and_name_import', $ok10)
)
foreach ($r in $results) { if (-not [bool]$r[1]) { exit 1 } }
if (-not $cleanOk) { exit 2 }
foreach ($r in $results) { Write-Output ($r[0] + '=true') }
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
no_literal_path_and_seven_sets=true
name_set_minver_fqn_lacks_it=true
literal_path_param_not_found=true
function_filter_session_vs_export=true
same_path_reimport_still_v1=true
force_v2_remove_then_v3_reload=true
script_mod_metadata_version_zero=true
manifest_path_psm1_export_filter=true
default_clobber_vs_noclobber_keep=true
psmpath_listavail_and_name_import=true
```

![Import-Module 重载：-Function 过滤与 -Force 终端实测输出截图](/images/ps-import-module-passthru-function-filter-force-reload-output.png)

basic 前三项先把参数绑定层面的硬规则测清楚。`no_literal_path_and_seven_sets=true` 检查 Get-Command Import-Module 的参数列表中确实不包含 LiteralPath，同时 ParameterSets 总数精确为 7，且 NoClobber、PassThru、Function、Force 都在总参数表中。`name_set_minver_fqn_lacks_it=true` 进一步核对参数集成员：Name 参数集包含 MinimumVersion、MaximumVersion 和 RequiredVersion 三个版本参数，而 FullyQualifiedName 参数集不含 MinimumVersion 也不含 RequiredVersion。在 PowerShell 里检查参数集成员时要注意 .Parameters 是参数对象集合而非字典，需先用 ForEach-Object 把参数对象的 Name 属性提取成名称数组再配合 -contains 判断。`literal_path_param_not_found=true` 实测传 -LiteralPath 后抛出的错误记录 FullyQualifiedErrorId 以 NamedParameterNotFound 开头，CategoryInfo.Category 精确为 InvalidArgument。这与习惯用 Get-Item -LiteralPath 的思维正好相反：Import-Module 的路径入口就是 -Name（位置参数 0）；如果文件路径含方括号等通配符，应先用 Get-Item -LiteralPath 解析出 FullName，再把得到的普通字符串交给 Import-Module -Name，而不是给 Import-Module 硬传不存在的参数名。

第 4 到第 6 项串起过滤、普通重导和强制重载的行为链。`function_filter_session_vs_export=true` 在首次接触 DtFilter.psm1 时就用 -Function 只过滤导入 Get-DtFAlpha 并加 -PassThru：会话中 Get-DtFAlpha 存在且调用返回 FA_V1，Get-DtFBeta 查询为 $null，但返回对象的类型全名精确为 System.Management.Automation.PSModuleInfo、Name 为不带扩展名的 DtFilter，而它的 ExportedFunctions.Keys 排序后仍是 Get-DtFAlpha,Get-DtFBeta 两个名字。原因是 -Function 控制的是本次往会话命令表安装哪些命令，ExportedFunctions 记录的却是模块自身声明导出的完整清单，二者视角不同；判断命令当前能否调用要查会话命令状态，且本测试模块不在 PSModulePath 上，查询 Beta 不会触发外部自动加载。`same_path_reimport_still_v1=true` 接着演示同路径重导：先导入返回 V1 的模块，把磁盘文件改成返回 V2 后再执行不带 -Force 的 Import-Module，调用结果依然是 V1，PowerShell 对同路径已加载模块的普通重复导入直接静默跳过。`force_v2_remove_then_v3_reload=true` 走完剩余步骤：加 -Force 重导后函数立即返回 V2；再把文件改成 V3 并执行 Remove-Module -Force，模块计数变 0、Get-Command 为 null、直接调用进入 catch 捕获到 System.Management.Automation.CommandNotFoundException，重新导入后调用才返回 V3。

第 7、8 两项把 PSModuleInfo 上几个最易误读的字段一次性核准。`script_mod_metadata_version_zero=true` 对无清单 .psm1 直接导入的对象断言：ModuleType 用 -eq 与 .ToString() 比较都为 Script，但它的真实 .NET 类型全名是 System.Management.Automation.ModuleType（枚举类型而非字符串类）；.Version 不为 $null 且 .Version.ToString() 精确为 0.0，不是空值也不是 1.0；.Path 与传入的 .psm1 全路径精确相等；单个函数的模块其 ExportedFunctions.Count 为 1、ExportedCommands.Count 为 1，而 ExportedCmdlets.Count 精确为 0——PowerShell 函数不算 cmdlet，统计命令类型时别把两套字典混用。`manifest_path_psm1_export_filter=true` 导入带 RootModule、ModuleVersion 和 FunctionsToExport 的清单文件后：Version.ToString() 精确为 1.2.3 且 .Version.GetType().Name 为 Version（System.Version 对象）；.Path 精确指向 RootModule 对应的 .psm1 文件路径、以 .psm1 结尾而不以 .psd1 结尾，ModuleType 仍是 Script。清单白名单作用显著：虽然 .psm1 里同时写了 Get-DtPkgThing 和 Get-DtPkgHidden 两个函数，但 FunctionsToExport 只列了 Get-DtPkgThing，结果 ExportedFunctions.Keys 只有它一个名字，Get-Command 查 Get-DtPkgHidden 返回 $null，调用导出的函数返回 PKG_OK。也就是说仅靠清单的导出函数白名单（无需在脚本里显式写导出语句）就能决定外部可见面。

最后两项对照命令覆盖保护与按名查找规则。`default_clobber_vs_noclobber_keep=true` 先在临时目录准备定义同名函数的模块 A 与 B，默认依次导入后调用函数返回 FROM_B，证明 PowerShell 默认让后导入模块的同名函数直接覆盖会话中已有的定义；随后换成另一对同名函数测试，先导入 C 再对 D 加 -NoClobber 导入，函数调用保持先导入模块的结果 FROM_C，且 Get-Command 返回对象的 Source 属性精确为 DtClashC，说明命令归属没有被后导入模块抢走。`psmpath_listavail_and_name_import=true` 验证 PSModulePath 查找链路：临时目录按「模块名目录里放同名 .psm1」约定建好文件，在局部 try/finally 中把该根目录前插到 PSModulePath（PathSeparator 分隔）后，尚未导入时 Get-Module 按名查计数为 0（只统计已加载模块），而 Get-Module -ListAvailable 按名查计数为 1（扫描磁盘可用模块）；随后执行裸名 Import-Module -Name 'DtListExplicit'（不带路径）PowerShell 顺着 PSModulePath 找到文件完成加载，已加载计数变 1，调用函数精确返回 LX，finally 恢复原 PSModulePath。脚本全程只对路径做相等布尔断言，绝不把含随机 GUID 的临时路径打印出来，保证多轮输出逐字节一致。

## 常见报错与排查对照

下表按「报错或现象、会话与参数集原因、可操作处理方案」三列，汇总模块导入、重载、卸载和版本锁定中最容易误判的七类问题，帮助你快速区分参数绑定错误与模块加载状态问题。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| NamedParameterNotFound 参数找不到 LiteralPath | Import-Module 的参数集中根本没有 LiteralPath 参数，只有 Name | 改用 Import-Module -Name $path 或位置参数直接传路径；先用 Get-Item 解析字面路径 |
| 改了 .psm1 文件重新 Import 还是旧函数返回值 | 同一路径模块已加载时普通 Import-Module 静默跳过不重新读文件 | 开发调试加 -Force 强制重导，或先 Remove-Module 再重新 Import-Module |
| Remove-Module 报 Modules_NoModulesRemoved | 目标模块当前并未加载到会话中，而 Remove-Module 默认把找不到模块当错误 | 清理代码放在 finally 并加 -ErrorAction SilentlyContinue 忽略未加载情况 |
| 移除模块后调用函数抛 CommandNotFoundException | Remove-Module 已从会话命令表移除导出函数，旧会话里不能再直接调 | 重新执行 Import-Module 加载模块后再调用，并检查函数名拼写与过滤参数 |
| RequiredVersion 指定版本报错找不到模块 | PSModulePath 上匹配该裸名的模块版本与 -RequiredVersion 精确要求不一致 | 核对清单 ModuleVersion 或去掉错误版本锁定；捕获 Modules_ModuleWithVersionNotFound 排查 |
| -Function 过滤后以为某函数可用却调不到 | 只看了 PassThru 元数据的 ExportedFunctions 而没核对会话命令表 | 用会话命令解析或试调确认可用性；需要全部函数时不带 -Function 加 -Force 重导 |
| 导入模块后出现非批准动词警告或覆盖提示噪音 | 模块函数使用非 Get-Verb 批准动词，或后导入模块覆盖了同名命令 | 用 -WarningVariable 内存捕获并加 -WarningAction SilentlyContinue 防外溢，或改规范动词名 |

## 重载边界、会话副作用与自动加载深测

进阶脚本进一步测试不同路径同名模块并存、-NoClobber 的逐命令粒度、函数内 Remove-Module 的全局影响，以及全局变量与全局别名在卸载后的不同命运。

脚本还验证 PSModulePath 上的隐式自动加载、-RequiredVersion 精确匹配与失配错误、非批准动词警告与 -Verbose 定位日志，全部在结束后恢复环境并清理现场。

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$tmp = Join-Path $env:TEMP ('dt_ps_adv_' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp -Force | Out-Null
$origPSM = $env:PSModulePath

$modNames = @('DtPosMod', 'DtFilterAdv', 'DtClashE', 'DtClashF', 'DtDupPath', 'DtScopeMod', 'DtLeakMod', 'DtListAuto', 'DtVerbWarn', 'DtVerbW2', 'DtVerPkg', 'DtByInfo')

$ok1 = $false
$ok2 = $false
$ok3 = $false
$ok4 = $false
$ok5 = $false
$ok6 = $false
$ok7 = $false
$ok8 = $false
$ok9 = $false
$ok10 = $false

try {
    $posMod = Join-Path $tmp 'DtPosMod.psm1'
    Set-Content -LiteralPath $posMod -Value "function Get-DtPos { 'POS' }" -Encoding ASCII
    $fMod = Join-Path $tmp 'DtFilterAdv.psm1'
    Set-Content -LiteralPath $fMod -Value "function Get-DtFAAlpha { 'AA1' }`nfunction Get-DtFBBeta { 'BB1' }" -Encoding ASCII
    $fe = Join-Path $tmp 'DtClashE.psm1'
    $ff = Join-Path $tmp 'DtClashF.psm1'
    Set-Content -LiteralPath $fe -Value "function Get-DtClashFnEF { 'FROM_E' }`nfunction Get-DtOnlyE { 'ONLY_E' }" -Encoding ASCII
    Set-Content -LiteralPath $ff -Value "function Get-DtClashFnEF { 'FROM_F' }`nfunction Get-DtOnlyF { 'ONLY_F' }" -Encoding ASCII
    $scopeMod = Join-Path $tmp 'DtScopeMod.psm1'
    Set-Content -LiteralPath $scopeMod -Value "function Get-DtScopeFn { 'SC' }" -Encoding ASCII
    $leakMod = Join-Path $tmp 'DtLeakMod.psm1'
    Set-Content -LiteralPath $leakMod -Value "`$global:DtLeakedVar = 'LEAKED_AT_LOAD'`nfunction Get-DtLeakSet { `$global:DtFnLeak = 'FN_LEAK'; 'OK' }`nSet-Alias -Name dtpgl -Value Get-DtLeakSet -Scope Global" -Encoding ASCII
    $verbMod = Join-Path $tmp 'DtVerbWarn.psm1'
    Set-Content -LiteralPath $verbMod -Value "function Frob-DtWidget { 'FROB_OK' }" -Encoding ASCII
    $verbMod2 = Join-Path $tmp 'DtVerbW2.psm1'
    Set-Content -LiteralPath $verbMod2 -Value "function Frob-DtW2 { 'W2' }" -Encoding ASCII
    $byInfoMod = Join-Path $tmp 'DtByInfo.psm1'
    Set-Content -LiteralPath $byInfoMod -Value "function Get-DtByInfoFn { 'BI' }" -Encoding ASCII

    $d1 = Join-Path $tmp 'sub1'
    $d2 = Join-Path $tmp 'sub2'
    New-Item -ItemType Directory -Path $d1, $d2 -Force | Out-Null
    $m1 = Join-Path $d1 'DtDupPath.psm1'
    $m2 = Join-Path $d2 'DtDupPath.psm1'
    Set-Content -LiteralPath $m1 -Value "function Get-DtDup { 'ONE' }" -Encoding ASCII
    Set-Content -LiteralPath $m2 -Value "function Get-DtDup { 'TWO' }" -Encoding ASCII

    $psmAutoRoot = Join-Path $tmp 'psmauto'
    $autoDir = Join-Path $psmAutoRoot 'DtListAuto'
    New-Item -ItemType Directory -Path $autoDir -Force | Out-Null
    Set-Content -LiteralPath (Join-Path $autoDir 'DtListAuto.psm1') -Value "function Get-DtAuto { 'AUTO_OK' }" -Encoding ASCII

    $psmVerRoot = Join-Path $tmp 'psmver'
    $vpDir = Join-Path $psmVerRoot 'DtVerPkg'
    New-Item -ItemType Directory -Path $vpDir -Force | Out-Null
    Set-Content -LiteralPath (Join-Path $vpDir 'DtVerPkg.psm1') -Value "function Get-DtVerVal { 'V123' }" -Encoding ASCII
    Set-Content -LiteralPath (Join-Path $vpDir 'DtVerPkg.psd1') -Value "@{ RootModule = 'DtVerPkg.psm1'; ModuleVersion = '1.2.3'; FunctionsToExport = @('Get-DtVerVal'); CmdletsToExport = @() }" -Encoding ASCII

    try {
        $cmd = Get-Command Import-Module
        $setNames = $cmd.ParameterSets.Name -join ','
        Import-Module $posMod -WarningAction SilentlyContinue -ErrorAction Stop | Out-Null
        $ok1 = ($setNames -eq 'Name,PSSession,CimSession,FullyQualifiedName,FullyQualifiedNameAndPSSession,Assembly,ModuleInfo') -and ((Get-DtPos) -eq 'POS') -and (@(Get-Module -Name 'DtPosMod').Count -eq 1)
    } catch { $ok1 = $false }

    try {
        Import-Module -Name $fMod -Function 'Get-DtFAAlpha' -WarningAction SilentlyContinue -ErrorAction Stop | Out-Null
        $betaBefore = $null -eq (Get-Command -Name 'Get-DtFBBeta' -ErrorAction SilentlyContinue)
        $aVal = Get-DtFAAlpha
        Import-Module -Name $fMod -Force -WarningAction SilentlyContinue -ErrorAction Stop | Out-Null
        $betaCmd = Get-Command -Name 'Get-DtFBBeta' -ErrorAction SilentlyContinue
        $bAfter = if ($null -ne $betaCmd) { Get-DtFBBeta } else { 'MISSING' }
        $ok2 = $betaBefore -and ($aVal -eq 'AA1') -and ($bAfter -eq 'BB1')
    } catch { $ok2 = $false }

    try {
        Import-Module -Name $fe -WarningAction SilentlyContinue -ErrorAction Stop | Out-Null
        $nf = Import-Module -Name $ff -NoClobber -PassThru -WarningAction SilentlyContinue -WarningVariable wNC -ErrorAction Stop
        $clashVal = Get-DtClashFnEF
        $clashSrc = (Get-Command -Name 'Get-DtClashFnEF' -ErrorAction Stop).Source
        $onlyFCmd = Get-Command -Name 'Get-DtOnlyF' -ErrorAction SilentlyContinue
        $onlyFVal = if ($null -ne $onlyFCmd) { Get-DtOnlyF } else { 'MISSING' }
        $expCmds = (@($nf.ExportedCommands.Keys) | Sort-Object) -join ','
        $ok3 = ($clashVal -eq 'FROM_E') -and ($clashSrc -eq 'DtClashE') -and ($onlyFVal -eq 'ONLY_F') -and (@(Get-Module -Name 'DtClashF').Count -eq 1) -and ($expCmds -eq 'Get-DtClashFnEF,Get-DtOnlyF') -and (@($wNC).Count -eq 0)
    } catch { $ok3 = $false }

    try {
        Import-Module -Name $m1 -WarningAction SilentlyContinue -ErrorAction Stop | Out-Null
        Import-Module -Name $m2 -WarningAction SilentlyContinue -ErrorAction Stop | Out-Null
        $mods = @(Get-Module -Name 'DtDupPath')
        $paths = @($mods | ForEach-Object { $_.Path })
        $hasBothPaths = ($paths -contains $m1) -and ($paths -contains $m2)
        $dupVal = Get-DtDup
        Remove-Module -Name 'DtDupPath' -Force -WarningAction SilentlyContinue -ErrorAction Stop
        $afterRmCount = @(Get-Module -Name 'DtDupPath').Count
        $dupCmdGone = $null -eq (Get-Command -Name 'Get-DtDup' -ErrorAction SilentlyContinue)
        $ok4 = ($mods.Count -eq 2) -and $hasBothPaths -and ($dupVal -eq 'TWO') -and ($afterRmCount -eq 0) -and $dupCmdGone
    } catch { $ok4 = $false }

    try {
        Import-Module -Name $scopeMod -WarningAction SilentlyContinue -ErrorAction Stop | Out-Null
        function Invoke-DtInnerRemove {
            Remove-Module -Name 'DtScopeMod' -Force -WarningAction SilentlyContinue -ErrorAction Stop
            $cIn = @(Get-Module -Name 'DtScopeMod').Count
            $cmdIn = $null -ne (Get-Command -Name 'Get-DtScopeFn' -ErrorAction SilentlyContinue)
            return (($cIn -eq 0) -and (-not $cmdIn))
        }
        $inOk = Invoke-DtInnerRemove
        $afterOut = @(Get-Module -Name 'DtScopeMod').Count -eq 0
        $afterCmdOut = $null -eq (Get-Command -Name 'Get-DtScopeFn' -ErrorAction SilentlyContinue)
        $missFqid = $false
        try {
            Remove-Module -Name 'DtNeverLoadedMod999' -Force -ErrorAction Stop -WarningAction SilentlyContinue
        } catch {
            $missFqid = $_.FullyQualifiedErrorId.StartsWith('Modules_NoModulesRemoved')
        }
        $ok5 = $inOk -and $afterOut -and $afterCmdOut -and $missFqid
    } catch { $ok5 = $false }

    try {
        Import-Module -Name $leakMod -WarningAction SilentlyContinue -ErrorAction Stop | Out-Null
        $loadVarOk = $global:DtLeakedVar -eq 'LEAKED_AT_LOAD'
        $fnRet = Get-DtLeakSet
        $fnVarOk = $global:DtFnLeak -eq 'FN_LEAK'
        $alBefore = Get-Alias -Name 'dtpgl' -ErrorAction SilentlyContinue
        Remove-Module -Name 'DtLeakMod' -Force -WarningAction SilentlyContinue -ErrorAction Stop
        $varStillThere = (Get-Variable -Name 'DtLeakedVar' -Scope Global -ErrorAction SilentlyContinue).Value -eq 'LEAKED_AT_LOAD'
        $fnVarStillThere = (Get-Variable -Name 'DtFnLeak' -Scope Global -ErrorAction SilentlyContinue).Value -eq 'FN_LEAK'
        $alAfter = Get-Alias -Name 'dtpgl' -ErrorAction SilentlyContinue
        Remove-Variable -Name 'DtLeakedVar', 'DtFnLeak' -Scope Global -Force -ErrorAction SilentlyContinue
        $varsCleaned = ($null -eq (Get-Variable -Name 'DtLeakedVar' -Scope Global -ErrorAction SilentlyContinue)) -and ($null -eq (Get-Variable -Name 'DtFnLeak' -Scope Global -ErrorAction SilentlyContinue))
        $ok6 = $loadVarOk -and ($fnRet -eq 'OK') -and $fnVarOk -and ($null -ne $alBefore) -and $varStillThere -and $fnVarStillThere -and ($null -eq $alAfter) -and $varsCleaned
    } catch { $ok6 = $false }

    try {
        $savedP = $env:PSModulePath
        try {
            $env:PSModulePath = $psmAutoRoot + [System.IO.Path]::PathSeparator + $savedP
            $loadedBefore = @(Get-Module -Name 'DtListAuto').Count
            $availBefore = @(Get-Module -ListAvailable -Name 'DtListAuto').Count
            $gc = Get-Command -Name 'Get-DtAuto' -ErrorAction Stop
            $loadedAfterGC = @(Get-Module -Name 'DtListAuto').Count
            $callAuto = Get-DtAuto
            $ok7 = ($loadedBefore -eq 0) -and ($availBefore -eq 1) -and ($null -ne $gc) -and ($gc.CommandType -eq 'Function') -and ($gc.Source -eq 'DtListAuto') -and ($loadedAfterGC -eq 1) -and ($callAuto -eq 'AUTO_OK')
        } finally {
            $env:PSModulePath = $savedP
        }
    } catch { $ok7 = $false }

    try {
        $warns = @()
        Import-Module -Name $verbMod -WarningVariable warns -WarningAction SilentlyContinue -ErrorAction Stop | Out-Null
        $wArr = @($warns)
        $frobCmd = Get-Command -Name 'Frob-DtWidget' -ErrorAction SilentlyContinue
        $frobVal = if ($null -ne $frobCmd) { Frob-DtWidget } else { 'MISSING' }
        $approvedHasFrob = @(Get-Verb | Where-Object { $_.Verb -eq 'Frob' }).Count
        $msgHasMod = $wArr[0].Message.Contains('DtVerbWarn') -and ($wArr[0].Message.Length -gt 0)
        $vfile = Join-Path $tmp 'verb.log'
        Import-Module -Name $verbMod2 -Verbose -WarningAction SilentlyContinue -ErrorAction Stop 4>$vfile | Out-Null
        $vtxt = Get-Content -LiteralPath $vfile -Raw
        $ok8 = ($wArr.Count -gt 0) -and ($wArr[0].GetType().Name -eq 'WarningRecord') -and $msgHasMod -and ($null -ne $frobCmd) -and ($frobVal -eq 'FROB_OK') -and ($approvedHasFrob -eq 0) -and ($vtxt.Contains('Frob-DtW2'))
    } catch { $ok8 = $false }

    try {
        $savedP = $env:PSModulePath
        try {
            $env:PSModulePath = $psmVerRoot + [System.IO.Path]::PathSeparator + $savedP
            $laVer = @(Get-Module -ListAvailable -Name 'DtVerPkg')
            $impOk = Import-Module -Name 'DtVerPkg' -RequiredVersion '1.2.3' -PassThru -WarningAction SilentlyContinue -ErrorAction Stop
            $verCall = Get-DtVerVal
            Remove-Module -Name 'DtVerPkg' -Force -WarningAction SilentlyContinue -ErrorAction Stop
            $badFqid = $false
            try {
                Import-Module -Name 'DtVerPkg' -RequiredVersion '9.9.9' -ErrorAction Stop -WarningAction SilentlyContinue | Out-Null
            } catch {
                $badFqid = $_.FullyQualifiedErrorId.StartsWith('Modules_ModuleWithVersionNotFound')
            }
            $ok9 = ($laVer.Count -eq 1) -and ($laVer[0].Version.ToString() -eq '1.2.3') -and ($impOk.Version.ToString() -eq '1.2.3') -and ($verCall -eq 'V123') -and $badFqid
        } finally {
            $env:PSModulePath = $savedP
        }
    } catch { $ok9 = $false }

    try {
        $mi = Import-Module -Name $byInfoMod -PassThru -WarningAction SilentlyContinue -ErrorAction Stop
        Remove-Module -ModuleInfo $mi -Force -WarningAction SilentlyContinue -ErrorAction Stop
        $cntByInfo = @(Get-Module -Name 'DtByInfo').Count
        $fnByInfoGone = $null -eq (Get-Command -Name 'Get-DtByInfoFn' -ErrorAction SilentlyContinue)
        $rmHasInfoParam = (Get-Command Remove-Module).Parameters.Keys -contains 'ModuleInfo'
        $ok10 = $rmHasInfoParam -and ($cntByInfo -eq 0) -and $fnByInfoGone
    } catch { $ok10 = $false }
} finally {
    $env:PSModulePath = $origPSM
    Remove-Variable -Name 'DtLeakedVar', 'DtFnLeak' -Scope Global -Force -ErrorAction SilentlyContinue
    Remove-Item -Path 'Alias:\dtpgl' -Force -ErrorAction SilentlyContinue
    foreach ($n in $modNames) {
        Remove-Module -Name $n -Force -WarningAction SilentlyContinue -ErrorAction SilentlyContinue
    }
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

$cleanOk = (-not (Test-Path -LiteralPath $tmp)) -and ($env:PSModulePath -eq $origPSM) -and (@(Get-Module -Name $modNames).Count -eq 0)
$results = @(
    @('pos_name_arg_and_seven_set_names', $ok1),
    @('force_plain_import_loads_filtered_out', $ok2),
    @('noclobber_per_cmd_module_metadata', $ok3),
    @('diff_path_same_name_two_loaded', $ok4),
    @('fn_scope_remove_and_missing_fqid', $ok5),
    @('global_var_stays_alias_removed', $ok6),
    @('get_command_implicit_module_autoload', $ok7),
    @('unapproved_verb_warn_captured_ok', $ok8),
    @('required_version_match_and_mismatch', $ok9),
    @('remove_module_by_moduleinfo_param', $ok10)
)
foreach ($r in $results) { if (-not [bool]$r[1]) { exit 1 } }
if (-not $cleanOk) { exit 2 }
foreach ($r in $results) { Write-Output ($r[0] + '=true') }
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
pos_name_arg_and_seven_set_names=true
force_plain_import_loads_filtered_out=true
noclobber_per_cmd_module_metadata=true
diff_path_same_name_two_loaded=true
fn_scope_remove_and_missing_fqid=true
global_var_stays_alias_removed=true
get_command_implicit_module_autoload=true
unapproved_verb_warn_captured_ok=true
required_version_match_and_mismatch=true
remove_module_by_moduleinfo_param=true
```

进阶前三项验证位置参数导入、过滤叠加与防覆盖粒度。`pos_name_arg_and_seven_set_names=true` 核对 7 个参数集名称拼接精确为 Name,PSSession,CimSession,FullyQualifiedName,FullyQualifiedNameAndPSSession,Assembly,ModuleInfo，并用位置参数 0 直接写 Import-Module $posMod 省略 -Name 参数名成功导入，模块计数为 1 且函数返回 POS。`force_plain_import_loads_filtered_out=true` 显示 -Function 过滤不是永久限制：首次只带 -Function 导入 Alpha 时 Beta 不存在；随后执行不带 -Function 但带 -Force 的重导，模块完整导出集合被重新载入，原先被过滤掉的 Beta 命令现在可以查到并调用返回 BB1。可见会话命令表是多次导入叠加的结果，不带过滤参数的 -Force 会把之前漏装的导出函数补进来。`noclobber_per_cmd_module_metadata=true` 把 -NoClobber 拆到逐命令粒度：模块 E 和 F 都有 Get-DtClashFnEF 而 F 多出独有的 Get-DtOnlyF，先导入 E 再对 F 执行 -NoClobber -PassThru -ErrorAction Stop，结果不抛错也无警告（警告变量计数为 0），冲突函数仍返回 FROM_E 且 Source 为 DtClashE，但 F 独有的 Get-DtOnlyF 正常导入并返回 ONLY_F；Get-Module 查 DtClashF 计数为 1（模块本体已加载），而 PassThru 对象的 ExportedCommands.Keys 排序后仍完整包含这两个名字。-NoClobber 只阻止冲突命令名写入会话命令表，既不阻止模块加载和非冲突函数导入，也不改动模块导出元数据。

第 4 到第 6 项深挖同名并存、作用域卸载与卸载残留差异。`diff_path_same_name_two_loaded=true` 把同基名模块放进 sub1 与 sub2 两个目录（分别返回 ONE 与 TWO），按各自全路径依次不加 -Force 导入后，Get-Module -Name 'DtDupPath' 计数达到 2，两个模块对象的 Path 属性同时包含两条不同文件路径，说明不同路径的同名模块被视为两个并存实例登记，而函数已被后导入的定义覆盖为 TWO；随后执行一次按名称的 Remove-Module -Force，计数直接归零且命令消失，证明按名卸载会把该名称下的所有实例一起清掉。`fn_scope_remove_and_missing_fqid=true` 证明在包装函数内部调用 Remove-Module -Force，模块计数和命令可见性在函数内就立即变为 0 和不可见，函数返回后依然如此——卸载作用于整个会话而非函数局部；同时对从未加载过的模块名以 -ErrorAction Stop 执行 Remove-Module，捕获的 FullyQualifiedErrorId 以 Modules_NoModulesRemoved 开头，所以清理脚本里应加 -ErrorAction SilentlyContinue。`global_var_stays_alias_removed=true` 给出卸载残留的对照结果：模块顶层写的 $global:DtLeakedVar 和函数内写的 $global:DtFnLeak 在 Remove-Module 后仍保留原值，而用 Set-Alias 指定 -Scope Global 在模块内创建的别名 dtpgl 在卸载后却被清理（Get-Alias 为 $null）。模块创建的别名归属模块会话状态会被连带清理，直接赋值的全局变量则不归模块管；脚本最后用 Remove-Variable -Scope Global 清除并确认变量消失。

第 7、8 两项展示自动加载副作用与非批准动词警告的精准定位。`get_command_implicit_module_autoload=true` 把目录结构规范的模块放到前插后的 PSModulePath 根目录下，未显式导入前 Get-Module 计数 0、ListAvailable 计数 1；此时只调用一次 Get-Command -Name 'Get-DtAuto'，虽然拿到的是 CommandType 为 Function、Source 为 DtListAuto 的命令信息对象，但紧接着查已加载模块计数已经自动变为 1，函数也可直接调用返回 AUTO_OK。原因是 PowerShell 模块自动加载机制在 Get-Command 找不到已加载命令时会搜索 PSModulePath 上的候选模块并当场隐式导入。想只读预检磁盘模块不污染会话，应查 Get-Module -ListAvailable 元数据而不是跑 Get-Command。`unapproved_verb_warn_captured_ok=true` 用未批准动词 Frob（Get-Verb 表中计数为 0）导入函数，配合 -WarningVariable warns -WarningAction SilentlyContinue 捕获到 WarningRecord 类型警告且函数仍可用并返回 FROB_OK。本机警告消息是本地化中文文本，只点名模块名而不写出具体违规动词名，因此脚本断言消息含模块名而非英文固定句；随后对另一模块加 -Verbose 并用第 4 号流重定向 4> 把详细日志写入临时文件，读取日志文本确认其中确实含有完整违规函数名 Frob-DtW2，全程没有任何本地化警告文字外溢到控制台输出。

最后两项收尾版本锁定与按对象卸载。`required_version_match_and_mismatch=true` 对放在独立 PSModulePath 根目录下的清单模块测试：Get-Module -ListAvailable 读到的版本字符串精确为 1.2.3；执行 Import-Module -Name 'DtVerPkg' -RequiredVersion '1.2.3' -PassThru 成功导入并返回版本为 1.2.3 的模块对象，导出函数调用返回 V123；移除该模块后改传 -RequiredVersion '9.9.9' 并指定 -ErrorAction Stop，抛出的错误记录 FullyQualifiedErrorId 以 Modules_ModuleWithVersionNotFound 开头，证明版本锁定是硬性门槛而不是尽量接近的建议值，CI 部署脚本可以用捕获这个 FQID 来给出明确的版本不符提示。`remove_module_by_moduleinfo_param=true` 验证 Remove-Module 命令的参数列表包含 ModuleInfo，先用 Import-Module -PassThru 拿到 PSModuleInfo 对象后执行 Remove-Module -ModuleInfo $mi -Force，目标模块加载计数变为 0、对应导出函数 Get-Command 也变为 null，为持有模块实例引用的脚本提供了按对象卸载的明确入口。脚本外层 finally 恢复了初始 PSModulePath、清除了测试全局变量、按完整名称列表卸载所有测试模块并递归删除临时根目录，最终断言临时目录不存在且会话模块表无残留后才打印十行布尔通过结果。

## 注意事项与适用边界

- Import-Module 的 -Name 接受磁盘路径或 PSModulePath 裸名，但没有 -LiteralPath；路径含方括号等通配字符时先交给 Get-Item -LiteralPath 解析出 FullName 再导入。
- 同一路径重复普通导入会静默沿用旧代码，而不同路径的同名 .psm1 会作为多个实例同时留在 Get-Module 表里；调试热重载优先用 -Force 并定期清理同名冗余模块。
- 对位于 PSModulePath 上的模块执行 Get-Command 可能触发隐式自动导入并改变已加载模块表；只想只读查看磁盘可用模块及其版本请用 Get-Module -ListAvailable。
- 模块内写入的 $global: 变量在 Remove-Module 后仍会残留并跨用例泄漏；收尾应在 finally 中清理显式创建的全局变量并恢复修改过的 PSModulePath 环境变量。
