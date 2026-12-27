---
title: PowerShell 动态模块 New-Module 导出白名单与前缀坑实测
slug: ps-new-module-export-modulemember-prefix-customobject
summary: New-Module 默认导出函数进会话，前缀位置与对象方法引号调用易踩坑。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-09-14'
publishedAt: '2026-09-14'
tags:
- powershell
- module
- automation
- powershell5
---

在 PowerShell 5.1 里给自动化脚本做命令隔离、插件封装或临时工具集时，`New-Module` 配合 `Export-ModuleMember`、前缀导入与自定义对象封装可以在内存中搭出动态模块，不必往模块目录写文件，但它和会话命令表的关系比直觉复杂。

最容易误解的是：`New-Module` 不是只造对象等你导入。实测返回模块信息对象的同一刻，导出函数已进入当前会话命令表，`Get-Command` 能查到且所属模块名就是它；但用 `Get-Module` 查模块名却返回 0 个——函数已进会话，模块还没进已加载列表。紧接着调用 `Remove-Module` 卸载函数会残留，必须先 `Import-Module` 再 `Remove-Module` 才能清干净。

导出规则也有反直觉边界。完全省略 `Export-ModuleMember` 时，模块里所有函数都会导出，包括本意当内部辅助用的函数，而变量一个都不导出；但只要调用了它并且只给 `-Variable` 不给 `-Function`，函数导出数立刻变成 0，因为默认全导出函数的规则已被白名单取代。非批准动词警告不会阻止导入，用 `-WarningVariable` 配合 `-WarningAction SilentlyContinue` 可把警告收进变量计数而不污染宿主输出流。

改用 `-AsCustomObject` 封装时，导出函数变成方法、导出变量变成属性，属性与模块内脚本变量是活动链接而非一次性拷贝。不过带连字符的方法名必须加引号调用，直接写不带引号的点号连字符形式会触发解析错误；放进字符串动态构造脚本块时，要把构造和调用一起包进同一个 `try`，本机实测外层异常类型为 `MethodInvocationException`，内部才是 `ParseException`。

## 操作与核心参数

下面代码用内存 `ScriptBlock` 建临时动态模块，依次验证 `New-Module` 后立即导出、加 `DT` 前缀后新旧命令并存、卸载同时清理两种命令，再用 `-AsCustomObject` 演示引号方法调用、属性联动模块变量以及不带引号方法名的捕获异常，并打印布尔结果方便直接核对，所有模块名都在 `finally` 中卸载清理。

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
    $m = New-Module -Name DtCore14P -ScriptBlock {
        function Get-Alpha { 'a' }
        function Get-Hidden { 'h' }
        Export-ModuleMember -Function Get-Alpha
    }
    $newAlreadyExports = [bool](Get-Command Get-Alpha -ErrorAction SilentlyContinue)
    'new_module_exports_immediately=' + $newAlreadyExports.ToString().ToLower()
    $null = Import-Module -ModuleInfo $m -Prefix DT -Force
    $prefixedOk = (Get-DTAlpha) -eq 'a'
    $plainStillThere = (Get-Alpha) -eq 'a'
    $hiddenAbsent = $null -eq (Get-Command Get-Hidden -ErrorAction SilentlyContinue)
    'prefix_get_dtalpha_works=' + $prefixedOk.ToString().ToLower()
    'plain_get_alpha_coexists=' + $plainStillThere.ToString().ToLower()
    'hidden_not_exported=' + $hiddenAbsent.ToString().ToLower()
    Remove-Module -Name DtCore14P -Force
    $bothGone = $null -eq (Get-Command Get-DTAlpha -ErrorAction SilentlyContinue) -and $null -eq (Get-Command Get-Alpha -ErrorAction SilentlyContinue)
    'remove_module_cleans_both=' + $bothGone.ToString().ToLower()

    $co = New-Module -Name DtCore14C -AsCustomObject -ScriptBlock {
        $script:pubVar = 'init'
        function Get-Widget([int]$x) { 100 + $x }
        function Get-PubVar { $script:pubVar }
        Export-ModuleMember -Function Get-Widget, Get-PubVar -Variable pubVar
    }
    $callOk = ($co.'Get-Widget'(4)) -eq 104
    'co_quoted_widget_104=' + $callOk.ToString().ToLower()
    $co.pubVar = 'changed-prop'
    $linkOk = ($co.'Get-PubVar'()) -eq 'changed-prop'
    'co_prop_live_link=' + $linkOk.ToString().ToLower()
    $badThrew = $false
    try {
        $blk = [scriptblock]::Create('$co.Get-Widget(4)')
        $null = & $blk
    } catch {
        $badThrew = $_.Exception.GetType().Name -eq 'MethodInvocationException'
    }
    'co_unquoted_throws_method_invocation=' + $badThrew.ToString().ToLower()
} finally {
    Get-Module -Name DtCore14* -ErrorAction SilentlyContinue | Remove-Module -Force -ErrorAction SilentlyContinue
}
```

| 本机实测边界 | 作用与默认行为 | 本机实测边界 |
|---|---|---|
| `New-Module` 动态模块构造命令 | 在内存中执行脚本块创建动态模块，默认返回 `PSModuleInfo` 对象 | 默认已把导出函数放进当前会话命令表，但 `Get-Module` 查不到该模块 |
| `Export-ModuleMember` 白名单 | 用 `-Function` 与 `-Variable` 精确指定对外可见的函数和变量 | 省略整个命令时导出全部函数但 0 个变量；只给 `-Variable` 时导出 0 个函数 |
| `Import-Module -ModuleInfo` | 把已有的 `PSModuleInfo` 导入当前会话，使其进入已加载模块表 | 导入后才能用按名 `Remove-Module` 干净卸载该模块带入的所有命令 |
| `Import-Module` 的 `-Prefix` 前缀 | 给导入命令重命名，常规动词名词形式插在动词与名词之间且无额外连字符 | `Get-Alpha` 变 `Get-DTAlpha`；无连字符的 `PingWidget` 变 `DTPingWidget` |
| `-AsCustomObject` 参数 | 让模块以 `PSCustomObject` 形式暴露，函数映射为方法、导出变量映射为属性 | 直接传给 `New-Module` 时不污染全局 `Get-Command`；对象上没有 `ExportedFunctions` 属性 |
| `New-Module` 的 `-ReturnResult` 开关 | 直接返回模块脚本块自身的管道输出，而不是模块信息对象 | 同时加 `-AsCustomObject` 时也优先返回脚本块输出字符串而非自定义对象 |
| `-Force` 与 `-PassThru` 参数 | `-Force` 强制重新导入同名模块，`-PassThru` 让 `Import-Module` 返回模块对象 | 同一 `ModuleInfo` 重复同前缀 `-Force` 导入不会叠加出双前缀命令 |

## 给自动化工具集做隔离命名空间与插件封装

想象你在维护一套企业内部的 PowerShell 5.1 运维工具集，里面既有给值班同事交互敲命令用的动词名词命令，又要被另一个主调度脚本当成库调用。痛点很典型：工具集里有 `Get-Status` 这类常见名字，直接导入会跟现场机器上其他模块同名命令撞车；工具集内部还需要保存连接句柄、计数器或默认配置等状态，不希望这些变量直接变成全局变量被别人误改；同时还有几个只供内部模块函数调用的辅助函数，不想让它们出现在用户的自动补全列表里。用内存动态模块正好可以把这些问题在一个自包含脚本里解决。第一层用 `New-Module` 脚本块封装状态与函数：把共享状态统一放在 `$script:` 作用域变量里，对外函数通过它读写，内部辅助函数不要写进 `Export-ModuleMember` 的 `-Function` 列表。这样即使外部看不到辅助命令，模块内函数依然能访问私有状态，实测计数器跨多次调用累加正常，而全局作用域里查不到这个计数变量。白名单里如果同时有函数和变量，两个参数都要写全，千万别只写 `-Variable` 就以为函数还会默认导出。

第二层按消费方选择暴露方式。给交互用户用时，用 `Import-Module -ModuleInfo` 配合 `-Prefix` 传入团队缩写，例如前缀 `DT` 会把 `Get-Alpha` 变成 `Get-DTAlpha`，而且原先的未加前缀命令也会并存，方便逐步迁移调用方；同名前缀重复 `-Force` 导入不会叠出双前缀。用完之后调用 `Remove-Module` 可以把加前缀和未加前缀的来自该模块的命令一起卸载。给主调度脚本或后台服务用时，更推荐在 `New-Module` 上直接加 `-AsCustomObject` 拿到一个自定义对象，这样根本不会往会话全局命令表塞函数，天然避免名字污染，脚本里把方法名放进引号调用，变量则直接按属性读写且改动会实时同步回模块内部状态。若导出的属性只想要一部分，配合通配白名单或精确列表控制，避免把模块内部记账变量意外暴露成可写属性。同时在文档里给调用方写清方法名带连字符时必须引号调用，减少脚本使用者第一次接入时的语法踩坑。

第三层处理警告流和子进程隔离验证。团队里若有人自定义了非批准动词开头的函数名，`Import-Module` 会发一条警告但仍正常导入，自动化流程里应当用 `-WarningVariable` 收集并配合 `-WarningAction SilentlyContinue`，既能在日志里记录警告条数又不让宿主警告流刷屏。如果你要在自动化测试里断言模块卸载前后的会话命令表变化，建议把测试脚本写进临时 `.ps1` 文件，用 `ProcessStartInfo` 关闭 `UseShellExecute`、重定向标准输出和标准错误后启动独立 `powershell.exe` 跑，读取异步输出并设 15 秒超时，外层只判断子进程退出码为 0、stderr 为空以及 stdout 标记正确，避免在测试主会话里留下删不干净的函数或命令。对模块文件导入测试，结束时还要确认临时 `.psm1` 可以被立即删除，以证明文件句柄没有因为适配对象引用而残留锁定。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Invoke-Check([scriptblock]$Action) {
    try {
        $r = & $Action
        if ($r -is [array]) { return $false }
        return ($r -eq $true)
    } catch {
        return $false
    }
}

function Invoke-ChildPs([string]$ChildCode) {
    $dir = Join-Path ([System.IO.Path]::GetTempPath()) ('dtm14b_' + [guid]::NewGuid().ToString('N'))
    $file = Join-Path $dir 'child.ps1'
    $p = $null
    try {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
        [System.IO.File]::WriteAllText($file, $ChildCode, [System.Text.UTF8Encoding]::new($true))
        $psi = [System.Diagnostics.ProcessStartInfo]::new()
        $psi.FileName = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
        $psi.Arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + $file + '"'
        $psi.UseShellExecute = $false
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.CreateNoWindow = $true
        $p = [System.Diagnostics.Process]::Start($psi)
        $tOut = $p.StandardOutput.ReadToEndAsync()
        $tErr = $p.StandardError.ReadToEndAsync()
        $exited = $p.WaitForExit(15000)
        if (-not $exited) {
            try { $p.Kill() } catch {}
            return @{ Code = -1; Out = ''; Err = 'timeout' }
        }
        $out = $tOut.Result
        $err = $tErr.Result
        $code = $p.ExitCode
        return @{ Code = $code; Out = $out; Err = $err }
    } catch {
        return @{ Code = -2; Out = ''; Err = 'invoke-error' }
    } finally {
        if ($null -ne $p) { try { $p.Dispose() } catch {} }
        Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Test-ChildOk([string]$ChildCode) {
    $res = Invoke-ChildPs $ChildCode
    return ($res.Code -eq 0 -and $res.Err -eq '' -and $res.Out.Trim() -eq 'OK')
}

$script:child1 = @'
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$ok = $false
try {
    $sb = {
        $script:pubVar = 'init'
        function Get-Alpha { 'a' }
        function Get-Beta { 'b' }
        function Get-Hidden { 'h' }
        Export-ModuleMember -Function Get-Alpha, Get-Beta -Variable pubVar
    }
    $m = New-Module -Name DtM14B1 -ScriptBlock $sb
    $alpha = Get-Command Get-Alpha -ErrorAction SilentlyContinue
    $beta = Get-Command Get-Beta -ErrorAction SilentlyContinue
    $hid = Get-Command Get-Hidden -ErrorAction SilentlyContinue
    $ok = (
        $m.GetType().FullName -eq 'System.Management.Automation.PSModuleInfo' -and
        $null -ne $alpha -and $null -ne $beta -and $null -eq $hid -and
        @(Get-Module -Name DtM14B1).Count -eq 0 -and
        $alpha.ModuleName -eq 'DtM14B1' -and
        $alpha.CommandType -eq [System.Management.Automation.CommandTypes]::Function
    )
} catch {
    $ok = $false
} finally {
    Get-Module -Name DtM14B1 -ErrorAction SilentlyContinue | Remove-Module -Force -ErrorAction SilentlyContinue
}
if ($ok) { Write-Output 'OK' } else { exit 1 }
'@

$script:child2 = @'
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$ok = $false
try {
    $sb = {
        $script:pubVar = 'init'
        function Get-Widget { 'w' }
        function Get-PubVar { $script:pubVar }
        function Get-InternalOnly { 'i' }
        Export-ModuleMember -Function Get-Widget, Get-PubVar -Variable pubVar
    }
    $m = New-Module -Name DtM14B2 -ScriptBlock $sb
    $fkeys = ($m.ExportedFunctions.Keys | Sort-Object) -join ','
    $ok = (
        $fkeys -eq 'Get-PubVar,Get-Widget' -and
        $m.ExportedFunctions.Count -eq 2 -and
        $m.ExportedVariables.Count -eq 1 -and
        $m.ExportedVariables.ContainsKey('pubVar') -and
        $null -eq (Get-Command Get-InternalOnly -ErrorAction SilentlyContinue) -and
        $null -ne (Get-Command Get-Widget -ErrorAction SilentlyContinue)
    )
} catch {
    $ok = $false
} finally {
    Remove-Module -Name DtM14B2 -Force -ErrorAction SilentlyContinue
    Get-Module -Name DtM14* -ErrorAction SilentlyContinue | Remove-Module -Force -ErrorAction SilentlyContinue
}
if ($ok) { Write-Output 'OK' } else { exit 1 }
'@

$script:child3 = @'
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$ok = $false
try {
    $sb = {
        $script:autoVar = 5
        function Get-AutoA { 1 }
        function Get-AutoB { 2 }
        function Get-HelperInternal { 3 }
    }
    $m = New-Module -Name DtM14B3 -ScriptBlock $sb
    $fkeys = ($m.ExportedFunctions.Keys | Sort-Object) -join ','
    $ok = (
        $fkeys -eq 'Get-AutoA,Get-AutoB,Get-HelperInternal' -and
        $m.ExportedFunctions.Count -eq 3 -and
        $m.ExportedVariables.Count -eq 0 -and
        $m.ExportedFunctions.ContainsKey('Get-HelperInternal') -and
        $null -ne (Get-Command Get-HelperInternal -ErrorAction SilentlyContinue)
    )
} catch {
    $ok = $false
} finally {
    Remove-Module -Name DtM14B3 -Force -ErrorAction SilentlyContinue
    Get-Module -Name DtM14* -ErrorAction SilentlyContinue | Remove-Module -Force -ErrorAction SilentlyContinue
}
if ($ok) { Write-Output 'OK' } else { exit 1 }
'@

$script:child4 = @'
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$ok = $false
try {
    $sb = {
        function Get-Alpha { 'a' }
        function Get-Beta { 'b' }
        Export-ModuleMember -Function Get-Alpha, Get-Beta
    }
    $m = New-Module -Name DtM14B4 -ScriptBlock $sb
    $null = Import-Module -ModuleInfo $m -Prefix DT -Force
    $names = @('Get-Alpha', 'Get-Beta', 'Get-DTAlpha', 'Get-DTBeta', 'Get-DT-Alpha', 'DT-Get-Alpha') | Where-Object { Get-Command -Name $_ -ErrorAction SilentlyContinue }
    $expected = @('Get-Alpha', 'Get-Beta', 'Get-DTAlpha', 'Get-DTBeta')
    $ok = (
        (($names | Sort-Object) -join ',') -eq (($expected | Sort-Object) -join ',') -and
        (Get-DTAlpha) -eq 'a' -and (Get-DTBeta) -eq 'b' -and
        (Get-Alpha) -eq 'a' -and (Get-Beta) -eq 'b'
    )
} catch {
    $ok = $false
} finally {
    Remove-Module -Name DtM14B4 -Force -ErrorAction SilentlyContinue
    Get-Module -Name DtM14* -ErrorAction SilentlyContinue | Remove-Module -Force -ErrorAction SilentlyContinue
}
if ($ok) { Write-Output 'OK' } else { exit 1 }
'@

$script:child5 = @'
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$ok = $false
try {
    $sb = {
        function Get-Alpha { 'a' }
        function Get-Beta { 'b' }
        Export-ModuleMember -Function Get-Alpha, Get-Beta
    }
    $m = New-Module -Name DtM14B5 -ScriptBlock $sb
    $null = Import-Module -ModuleInfo $m -Prefix DT -Force
    $beforeCount = @(@('Get-Alpha', 'Get-Beta', 'Get-DTAlpha', 'Get-DTBeta') | Where-Object { Get-Command -Name $_ -ErrorAction SilentlyContinue }).Count
    Remove-Module -Name DtM14B5 -Force
    $afterCount = @(@('Get-Alpha', 'Get-Beta', 'Get-DTAlpha', 'Get-DTBeta') | Where-Object { Get-Command -Name $_ -ErrorAction SilentlyContinue }).Count
    $ok = ($beforeCount -eq 4 -and $afterCount -eq 0 -and @(Get-Module -Name DtM14B5).Count -eq 0)
} catch {
    $ok = $false
} finally {
    Remove-Module -Name DtM14B5 -Force -ErrorAction SilentlyContinue
    Get-Module -Name DtM14* -ErrorAction SilentlyContinue | Remove-Module -Force -ErrorAction SilentlyContinue
}
if ($ok) { Write-Output 'OK' } else { exit 1 }
'@

function Check-CoMethodsPropsQuoted {
    try {
        $m2 = New-Module -Name DtM14BCo -AsCustomObject -ScriptBlock {
            $script:pubVar = 'init'
            function Get-Widget([int]$x) { 100 + $x }
            function Get-PubVar { $script:pubVar }
            Export-ModuleMember -Function Get-Widget, Get-PubVar -Variable pubVar
        }
        return (
            $m2.GetType().FullName -eq 'System.Management.Automation.PSCustomObject' -and
            ($m2.PSObject.Methods.Name -contains 'Get-Widget') -and
            ($m2.PSObject.Properties.Name -contains 'pubVar') -and
            ($m2.'Get-Widget'(4)) -eq 104 -and
            ($m2.'Get-PubVar'()) -eq 'init' -and
            $null -eq (Get-Command Get-Widget -ErrorAction SilentlyContinue)
        )
    } catch {
        return $false
    } finally {
        Remove-Module -Name DtM14BCo -Force -ErrorAction SilentlyContinue
        Get-Module -Name DtM14* -ErrorAction SilentlyContinue | Remove-Module -Force -ErrorAction SilentlyContinue
    }
}

function Check-CoUnquotedHyphenFails {
    try {
        $m2 = New-Module -Name DtM14BCoBad -AsCustomObject -ScriptBlock {
            function Get-Widget([int]$x) { 100 + $x }
            Export-ModuleMember -Function Get-Widget
        }
        $allBadFailed = $true
        foreach ($code in @('$m2.Get-Widget(4)', '$m2.Get-Widget', '$m2.Get-Widget()')) {
            $threwExpected = $false
            try {
                $blk = [scriptblock]::Create($code)
                $null = & $blk
            } catch {
                $threwExpected = ($_.Exception.GetType().Name -eq 'MethodInvocationException' -and $null -ne $_.Exception.InnerException -and $_.Exception.InnerException.GetType().Name -eq 'ParseException')
            }
            if (-not $threwExpected) { $allBadFailed = $false }
        }
        return ($allBadFailed -and ($m2.'Get-Widget'(4)) -eq 104 -and ($m2."Get-Widget"(4)) -eq 104)
    } catch {
        return $false
    } finally {
        Remove-Module -Name DtM14BCoBad -Force -ErrorAction SilentlyContinue
        Get-Module -Name DtM14* -ErrorAction SilentlyContinue | Remove-Module -Force -ErrorAction SilentlyContinue
    }
}

function Check-CoVariableLiveLink {
    try {
        $m2 = New-Module -Name DtM14BLink -AsCustomObject -ScriptBlock {
            $script:pubVar = 'init'
            function Get-PubVar { return $script:pubVar }
            Export-ModuleMember -Function Get-PubVar -Variable pubVar
        }
        $beforeProp = $m2.pubVar
        $beforeFn = $m2.'Get-PubVar'()
        $m2.pubVar = 'changed-prop'
        $afterProp = $m2.pubVar
        $afterFn = $m2.'Get-PubVar'()
        return ($beforeProp -eq 'init' -and $beforeFn -eq 'init' -and $afterProp -eq 'changed-prop' -and $afterFn -eq 'changed-prop')
    } catch {
        return $false
    } finally {
        Remove-Module -Name DtM14BLink -Force -ErrorAction SilentlyContinue
        Get-Module -Name DtM14* -ErrorAction SilentlyContinue | Remove-Module -Force -ErrorAction SilentlyContinue
    }
}

$script:child9 = @'
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$ok = $false
try {
    $m = New-Module -Name DtM14B9 -ScriptBlock {
        function Do-UnapprovedVerbThing { 2 }
        Export-ModuleMember -Function Do-UnapprovedVerbThing
    }
    $w = $null
    $null = Import-Module -ModuleInfo $m -Force -WarningVariable w -WarningAction SilentlyContinue
    $ok = (
        @($w).Count -eq 1 -and
        $null -ne (Get-Command Do-UnapprovedVerbThing -ErrorAction SilentlyContinue) -and
        (Do-UnapprovedVerbThing) -eq 2
    )
} catch {
    $ok = $false
} finally {
    Remove-Module -Name DtM14B9 -Force -ErrorAction SilentlyContinue
    Get-Module -Name DtM14* -ErrorAction SilentlyContinue | Remove-Module -Force -ErrorAction SilentlyContinue
}
if ($ok) { Write-Output 'OK' } else { exit 1 }
'@

$script:child10 = @'
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$ok = $false
try {
    $m = New-Module -Name DtM14B10 -ScriptBlock {
        $script:count = 10
        function Add-Count([int]$n) { $script:count += $n; return $script:count }
        function Get-Secret { return $script:count }
        Export-ModuleMember -Function Add-Count
    }
    $null = Import-Module -ModuleInfo $m -PassThru -Force
    $r1 = Add-Count 5
    $r2 = Add-Count 2
    $gv = Get-Variable -Name count -Scope Global -ErrorAction SilentlyContinue
    $ok = (
        $r1 -eq 15 -and $r2 -eq 17 -and
        $null -eq (Get-Command Get-Secret -ErrorAction SilentlyContinue) -and
        $null -eq $gv
    )
} catch {
    $ok = $false
} finally {
    Remove-Module -Name DtM14B10 -Force -ErrorAction SilentlyContinue
    Get-Module -Name DtM14* -ErrorAction SilentlyContinue | Remove-Module -Force -ErrorAction SilentlyContinue
}
if ($ok) { Write-Output 'OK' } else { exit 1 }
'@

$checks = @(
    @{ Key = 'basic_new_module_exports_before_import'; Run = { Test-ChildOk $script:child1 } },
    @{ Key = 'basic_export_whitelist_function_and_var'; Run = { Test-ChildOk $script:child2 } },
    @{ Key = 'basic_no_export_member_all_funcs_no_vars'; Run = { Test-ChildOk $script:child3 } },
    @{ Key = 'basic_prefix_position_and_coexist'; Run = { Test-ChildOk $script:child4 } },
    @{ Key = 'basic_remove_module_cleans_both_forms'; Run = { Test-ChildOk $script:child5 } },
    @{ Key = 'basic_custom_object_quoted_method_call'; Run = { Check-CoMethodsPropsQuoted } },
    @{ Key = 'basic_unquoted_hyphen_method_parse_fails'; Run = { Check-CoUnquotedHyphenFails } },
    @{ Key = 'basic_custom_object_var_prop_live_link'; Run = { Check-CoVariableLiveLink } },
    @{ Key = 'basic_unapproved_verb_warns_but_works'; Run = { Test-ChildOk $script:child9 } },
    @{ Key = 'basic_private_module_state_not_global'; Run = { Test-ChildOk $script:child10 } }
)

try {
    $results = @()
    foreach ($c in $checks) {
        $ok = Invoke-Check $c.Run
        $results += @{ Key = $c.Key; Ok = $ok }
    }
    $allPass = ($results.Count -eq 10) -and (@($results | Where-Object { $_.Ok -ne $true }).Count -eq 0)
    if (-not $allPass) {
        $failedKeys = ($results | Where-Object { $_.Ok -ne $true } | ForEach-Object Key) -join ','
        throw "checks failed: $failedKeys"
    }
    foreach ($r in $results) {
        Write-Output ($r.Key + '=true')
    }
} finally {
    Get-Module -Name DtM14* -ErrorAction SilentlyContinue | Remove-Module -Force -ErrorAction SilentlyContinue
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
basic_new_module_exports_before_import=true
basic_export_whitelist_function_and_var=true
basic_no_export_member_all_funcs_no_vars=true
basic_prefix_position_and_coexist=true
basic_remove_module_cleans_both_forms=true
basic_custom_object_quoted_method_call=true
basic_unquoted_hyphen_method_parse_fails=true
basic_custom_object_var_prop_live_link=true
basic_unapproved_verb_warns_but_works=true
basic_private_module_state_not_global=true
```

![PowerShell 动态模块 New-Module 导出白名单与前缀坑实测 终端实测输出截图](/images/ps-new-module-export-modulemember-prefix-customobject-output.png)

前五组验证 `New-Module` 到卸载的会话命令生命周期。`basic_new_module_exports_before_import=true` 在干净子进程里确认 `New-Module` 返回类型精确是 `System.Management.Automation.PSModuleInfo`，还没调用 `Import-Module` 时 `Get-Alpha` 和 `Get-Beta` 已经能通过 `Get-Command` 查到，未列入白名单的 `Get-Hidden` 查不到；`Get-Alpha` 的 `ModuleName` 为模块名、`CommandType` 为 `Function`，而 `Get-Module` 按模块名查询的数量仍是 0。`basic_export_whitelist_function_and_var=true` 显示 `ExportedFunctions` 键排序后精确为两个导出函数，`ExportedVariables` 数量为 1 且含目标变量名，内部辅助函数未导出。

`basic_no_export_member_all_funcs_no_vars=true` 对照省略 `Export-ModuleMember` 的情形：模块里写了三个函数和一个脚本变量，结果 `ExportedFunctions` 包含全部三个函数（连名字像内部辅助的函数也在内），`ExportedVariables.Count` 精确为 0。`basic_prefix_position_and_coexist=true` 导入 `-Prefix DT` 后，会话里同时存在 `Get-Alpha`、`Get-Beta`、`Get-DTAlpha`、`Get-DTBeta` 四个命令，而错误猜想的 `Get-DT-Alpha` 与 `DT-Get-Alpha` 都不存在；前缀命令与原名命令都能调用并返回预期值 `a` 和 `b`。`basic_remove_module_cleans_both_forms=true` 接着在已 `Import-Module` 的前提下执行 `Remove-Module -Force`，卸载前四种名字都在、卸载后四种名字全部消失且模块也不再去 `Get-Module` 里出现。

接下来三组聚焦 `-AsCustomObject` 对象封装的方法与属性语义。`basic_custom_object_quoted_method_call=true` 用直接 `New-Module` 加 `-AsCustomObject` 得到 `PSCustomObject`，检查 `PSObject.Methods.Name` 含导出方法名、`PSObject.Properties.Name` 含导出变量名，引号调用方法传入 4 精确返回 104，无参读取函数返回初始变量值，而全局 `Get-Command` 里并没有多出这个导出函数名。`basic_unquoted_hyphen_method_parse_fails=true` 用三个不带引号的点号连字符字符串形式测试：把 `[scriptblock]::Create` 与 `&` 调用一起放进 `try` 里，三次全部捕获到 `MethodInvocationException` 且 `InnerException` 类型名为 `ParseException`，而正确的引号成员写法无论单引号还是双引号风格都稳定返回 104。

最后三组验证变量联动、非批准动词和模块私有作用域。`basic_custom_object_var_prop_live_link=true` 先读属性与模块函数返回值均为初始值，再把自定义对象属性改成新字符串，随后调用模块内读取 `$script:pubVar` 的函数，返回值同步变成了新字符串，证明属性是直连模块变量的适配视图。`basic_unapproved_verb_warns_but_works=true` 导出以 `Do` 开头但不在批准动词列表里的函数，用 `-WarningVariable` 加 `-WarningAction SilentlyContinue` 导入后捕获警告数组长度精确为 1，命令存在且调用返回 2。`basic_private_module_state_not_global=true` 显示模块内 `$script:` 计数变量在函数多次调用间保持状态（加 5 得 15、再加 2 得 17），未导出的读取函数外部查不到，且用 `Get-Variable` 查全局作用域同名变量返回空——模块私有变量确实活在模块自己的会话状态里，而不是泄漏到全局变量表。

## 常见报错与排查对照

下面这张表汇总了在 PowerShell 5.1 使用内存动态模块时最常见的解析报错、导出范围偏差和卸载残留现象，按实测原因给出可直接执行的修正做法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 点号后直接写带连字符方法名报解析错误 | PowerShell 解析器把成员名里的减号当成运算符或参数标记，脚本预解析阶段就失败 | 改用引号包住成员名调用，例如 `$m2."Get-Widget"(4)`，不要把裸写法直接写进脚本正文 |
| 动态生成脚本块测试时报错未被捕获 | 只把 `&` 调用放进 `try`，而 `ScriptBlock.Create` 抛错发生在 `try` 外面 | 把 `ScriptBlock.Create` 赋值与 `&` 调用放进同一个 `try` 块，再读取外层包装异常类型名 |
| `New-Module` 后执行 `Remove-Module` 函数仍在 | 模块尚未 `Import-Module`，不在已加载模块表里，`Remove-Module` 找不到可卸载目标 | 先 `Import-Module -ModuleInfo` 再按名卸载，或一开始就在 `New-Module` 上加 `-AsCustomObject` |
| 以为省略导出声明就只导出公开函数 | 不写 `Export-ModuleMember` 时默认导出模块内所有函数且不导出任何变量 | 显式写出 `-Function` 白名单排除内部辅助函数，需要导出变量时同时写明 `-Variable` |
| 只给 `-Variable` 参数后函数全部消失 | 一旦调用 `Export-ModuleMember` 就按白名单模式处理，未指定 `-Function` 即导出零个函数 | 检查脚本是否漏写 `-Function` 列表，变量白名单与函数白名单分开核对 |
| 前缀命令名猜成最前面或中间多连字符 | `-Prefix` 是插在动词与名词之间，不额外添加连字符也不整体放最前 | 对 `Get-Alpha` 使用 `Get-DTAlpha`；对无连字符名称 `PingWidget` 使用 `DTPingWidget` |
| 自定义对象上读 `ExportedFunctions` 得到空 | `-AsCustomObject` 返回 `PSCustomObject`，成员已适配为方法和属性而非模块信息字典 | 用 `PSObject.Methods.Name` 查方法、`PSObject.Properties.Name` 查属性 |
| 非批准动词警告打乱自动化输出流 | 未批准动词只触发警告不阻断导入，默认警告会写进宿主警告流 | 加 `-WarningAction SilentlyContinue` 配合 `-WarningVariable` 捕获计数后按需写日志 |

## 组合生命周期残留、返回值优先级与通配白名单

基础部分看清单个参数，进阶则关注组合边界：裸 `New-Module` 后的卸载残留、`-ReturnResult` 与 `-AsCustomObject` 同给的优先级、对象在模块卸载后的存活能力，以及通配白名单、无连字符名称加前缀和跨进程隔离。

下面十项断言里凡涉及会话命令表改动的都放在独立 PowerShell 子进程执行，子脚本自带清理块，外层用 `ProcessStartInfo` 重定向收集输出并断言 stderr 为空，保证每条结论都在干净环境里复核。

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Invoke-Check([scriptblock]$Action) {
    try {
        $r = & $Action
        if ($r -is [array]) { return $false }
        return ($r -eq $true)
    } catch {
        return $false
    }
}

function Invoke-ChildPs([string]$ChildCode) {
    $dir = Join-Path ([System.IO.Path]::GetTempPath()) ('dtm14a_' + [guid]::NewGuid().ToString('N'))
    $file = Join-Path $dir 'child.ps1'
    $p = $null
    try {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
        [System.IO.File]::WriteAllText($file, $ChildCode, [System.Text.UTF8Encoding]::new($true))
        $psi = [System.Diagnostics.ProcessStartInfo]::new()
        $psi.FileName = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
        $psi.Arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + $file + '"'
        $psi.UseShellExecute = $false
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.CreateNoWindow = $true
        $p = [System.Diagnostics.Process]::Start($psi)
        $tOut = $p.StandardOutput.ReadToEndAsync()
        $tErr = $p.StandardError.ReadToEndAsync()
        $exited = $p.WaitForExit(15000)
        if (-not $exited) {
            try { $p.Kill() } catch {}
            return @{ Code = -1; Out = ''; Err = 'timeout' }
        }
        $out = $tOut.Result
        $err = $tErr.Result
        $code = $p.ExitCode
        return @{ Code = $code; Out = $out; Err = $err }
    } catch {
        return @{ Code = -2; Out = ''; Err = 'invoke-error' }
    } finally {
        if ($null -ne $p) { try { $p.Dispose() } catch {} }
        Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Test-ChildOk([string]$ChildCode) {
    $res = Invoke-ChildPs $ChildCode
    return ($res.Code -eq 0 -and $res.Err -eq '' -and $res.Out.Trim() -eq 'OK')
}

$script:achild1 = @'
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$ok = $false
try {
    $mA = New-Module -Name DtM14A1 -ScriptBlock { function Get-AA { 1 }; Export-ModuleMember -Function Get-AA }
    $beforeRm = [bool](Get-Command Get-AA -ErrorAction SilentlyContinue)
    $inModTable = [bool](Get-Module -Name DtM14A1 -ErrorAction SilentlyContinue)
    Remove-Module -ModuleInfo $mA -Force -ErrorAction SilentlyContinue
    Remove-Module -Name DtM14A1 -Force -ErrorAction SilentlyContinue
    $afterBareRm = [bool](Get-Command Get-AA -ErrorAction SilentlyContinue)
    $null = Import-Module -ModuleInfo $mA -Force
    Remove-Module -Name DtM14A1 -Force
    $afterImportRm = [bool](Get-Command Get-AA -ErrorAction SilentlyContinue)
    $ok = ($beforeRm -and (-not $inModTable) -and $afterBareRm -and (-not $afterImportRm))
} catch {
    $ok = $false
} finally {
    Remove-Module -Name DtM14A1 -Force -ErrorAction SilentlyContinue
    Get-Module -Name DtM14* -ErrorAction SilentlyContinue | Remove-Module -Force -ErrorAction SilentlyContinue
    Remove-Item Function:\Get-AA -Force -ErrorAction SilentlyContinue
}
if ($ok) { Write-Output 'OK' } else { exit 1 }
'@

function Check-NewModuleCoDirectClean {
    try {
        $m = New-Module -Name DtM14ACo -AsCustomObject -ScriptBlock {
            $script:v = 3
            function Get-CoOnly { $script:v }
            Export-ModuleMember -Function Get-CoOnly
        }
        return (
            $m.GetType().FullName -eq 'System.Management.Automation.PSCustomObject' -and
            $null -eq (Get-Command Get-CoOnly -ErrorAction SilentlyContinue) -and
            @(Get-Module -Name DtM14ACo).Count -eq 0 -and
            ($m.PSObject.Methods.Name -contains 'Get-CoOnly') -and
            ($m.'Get-CoOnly'()) -eq 3 -and
            ($m.PSObject.Properties.Name -notcontains 'ExportedFunctions')
        )
    } catch {
        return $false
    } finally {
        Remove-Module -Name DtM14ACo -Force -ErrorAction SilentlyContinue
        Get-Module -Name DtM14* -ErrorAction SilentlyContinue | Remove-Module -Force -ErrorAction SilentlyContinue
    }
}

function Check-ReturnResultShape {
    try {
        $r1 = New-Module -Name DtM14RR1 -ScriptBlock { return 'RETVAL' } -ReturnResult
        $r2 = New-Module -Name DtM14RR2 -ScriptBlock { return 'RETVAL' } -ReturnResult -AsCustomObject
        $r3 = New-Module -Name DtM14RR3 -ScriptBlock { 21 * 2 }
        return (
            $r1.GetType().FullName -eq 'System.String' -and $r1 -eq 'RETVAL' -and
            $r2.GetType().FullName -eq 'System.String' -and $r2 -eq 'RETVAL' -and
            $r3.GetType().FullName -eq 'System.Management.Automation.PSModuleInfo'
        )
    } catch {
        return $false
    } finally {
        Remove-Module -Name DtM14RR1, DtM14RR2, DtM14RR3 -Force -ErrorAction SilentlyContinue
        Get-Module -Name DtM14* -ErrorAction SilentlyContinue | Remove-Module -Force -ErrorAction SilentlyContinue
    }
}

$script:achild4 = @'
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$ok = $false
try {
    $mInfo = New-Module -Name DtM14Surv -ScriptBlock {
        function Get-Widget([int]$x) { 100 + $x }
        Export-ModuleMember -Function Get-Widget
    }
    $co = Import-Module -ModuleInfo $mInfo -AsCustomObject -Force
    $beforeCall = $co.'Get-Widget'(1)
    $globalBefore = [bool](Get-Command Get-Widget -ErrorAction SilentlyContinue)
    Remove-Module -Name DtM14Surv -Force
    $globalAfter = [bool](Get-Command Get-Widget -ErrorAction SilentlyContinue)
    $afterCall = $co.'Get-Widget'(5)
    $ok = ($beforeCall -eq 101 -and $globalBefore -and (-not $globalAfter) -and $afterCall -eq 105)
} catch {
    $ok = $false
} finally {
    Remove-Module -Name DtM14Surv -Force -ErrorAction SilentlyContinue
    Get-Module -Name DtM14* -ErrorAction SilentlyContinue | Remove-Module -Force -ErrorAction SilentlyContinue
}
if ($ok) { Write-Output 'OK' } else { exit 1 }
'@

$script:achild5 = @'
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$ok = $false
$psm = Join-Path ([System.IO.Path]::GetTempPath()) ('dtm14_psm_' + [guid]::NewGuid().ToString('N') + '.psm1')
try {
    $body = (
        '$script:pubVar = ''init''',
        'function Get-Widget([int]$x) { 100 + $x }',
        'function Get-PubVar { $script:pubVar }',
        'Export-ModuleMember -Function Get-Widget, Get-PubVar -Variable pubVar'
    ) -join "`n"
    [System.IO.File]::WriteAllText($psm, $body, [System.Text.UTF8Encoding]::new($true))
    $co = Import-Module -Name $psm -AsCustomObject -Force
    $c1 = $co.'Get-Widget'(9)
    $co.pubVar = 'zz'
    $c2 = $co.'Get-PubVar'()
    $ok = ($c1 -eq 109 -and $c2 -eq 'zz' -and ($co.PSObject.Properties.Name -contains 'pubVar'))
} catch {
    $ok = $false
} finally {
    Get-Module -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $psm } | Remove-Module -Force -ErrorAction SilentlyContinue
    Remove-Module -Name ( [System.IO.Path]::GetFileNameWithoutExtension($psm) ) -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $psm -Force -ErrorAction SilentlyContinue
}
$unlocked = -not (Test-Path -LiteralPath $psm)
if ($ok -and $unlocked) { Write-Output 'OK' } else { exit 1 }
'@

$script:achild6 = @'
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$ok = $false
try {
    $m = New-Module -Name DtM14A6 -ScriptBlock {
        function Get-Alpha { 'a' }
        function PingWidget { 'p' }
        Export-ModuleMember -Function Get-Alpha, PingWidget
    }
    $null = Import-Module -ModuleInfo $m -Prefix DT -Force
    $n1 = [bool](Get-Command Get-DTAlpha -ErrorAction SilentlyContinue)
    $n2 = [bool](Get-Command PingWidget -ErrorAction SilentlyContinue)
    $n3 = [bool](Get-Command DTPingWidget -ErrorAction SilentlyContinue)
    $n4 = [bool](Get-Command PingDTWidget -ErrorAction SilentlyContinue)
    $n5 = [bool](Get-Command PingWidgetDT -ErrorAction SilentlyContinue)
    $null = Import-Module -ModuleInfo $m -Prefix DT -Force
    $n6 = [bool](Get-Command Get-DTDTAlpha -ErrorAction SilentlyContinue)
    $cnt = @(Get-Command -Name Get-DTAlpha -ErrorAction SilentlyContinue).Count
    $ok = ($n1 -and $n2 -and $n3 -and (-not $n4) -and (-not $n5) -and (-not $n6) -and $cnt -eq 1 -and (DTPingWidget) -eq 'p')
} catch {
    $ok = $false
} finally {
    Remove-Module -Name DtM14A6 -Force -ErrorAction SilentlyContinue
    Get-Module -Name DtM14* -ErrorAction SilentlyContinue | Remove-Module -Force -ErrorAction SilentlyContinue
}
if ($ok) { Write-Output 'OK' } else { exit 1 }
'@

function Check-WildcardExportFilter {
    try {
        $o = New-Module -Name DtM14AWild -AsCustomObject -ScriptBlock {
            $script:pubA = 11
            $script:otherV = 22
            function Get-One { 1 }
            function Get-Two { 2 }
            function Set-Two { 3 }
            function Get-VarSnapshot { return ($script:pubA.ToString() + ':' + $script:otherV.ToString()) }
            Export-ModuleMember -Function 'Get-*' -Variable 'pub*'
        }
        $snap1 = $o.'Get-VarSnapshot'()
        $o.pubA = 99
        $snap2 = $o.'Get-VarSnapshot'()
        return (
            ($o.PSObject.Methods.Name -contains 'Get-One') -and
            ($o.PSObject.Methods.Name -contains 'Get-Two') -and
            ($o.PSObject.Methods.Name -notcontains 'Set-Two') -and
            ($o.PSObject.Properties.Name -contains 'pubA') -and
            ($o.PSObject.Properties.Name -notcontains 'otherV') -and
            ($o.'Get-One'()) -eq 1 -and
            $snap1 -eq '11:22' -and $snap2 -eq '99:22'
        )
    } catch {
        return $false
    } finally {
        Remove-Module -Name DtM14AWild -Force -ErrorAction SilentlyContinue
        Get-Module -Name DtM14* -ErrorAction SilentlyContinue | Remove-Module -Force -ErrorAction SilentlyContinue
    }
}

$script:isoA = @'
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$ok = $false
try {
    $m = New-Module -Name DtM14Iso -ScriptBlock { function Get-Alpha { 'one' }; Export-ModuleMember -Function Get-Alpha }
    $null = Import-Module -ModuleInfo $m -Prefix PA -Force
    $ok = ($null -ne (Get-Command Get-PAAlpha -ErrorAction SilentlyContinue) -and $null -eq (Get-Command Get-PBAlpha -ErrorAction SilentlyContinue) -and (Get-PAAlpha) -eq 'one')
} catch { $ok = $false } finally {
    Remove-Module -Name DtM14Iso -Force -ErrorAction SilentlyContinue
}
if ($ok) { Write-Output 'OK' } else { exit 1 }
'@

$script:isoB = @'
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$ok = $false
try {
    $m = New-Module -Name DtM14Iso -ScriptBlock { function Get-Alpha { 'one' }; Export-ModuleMember -Function Get-Alpha }
    $null = Import-Module -ModuleInfo $m -Prefix PB -Force
    $ok = ($null -ne (Get-Command Get-PBAlpha -ErrorAction SilentlyContinue) -and $null -eq (Get-Command Get-PAAlpha -ErrorAction SilentlyContinue) -and (Get-PBAlpha) -eq 'one')
} catch { $ok = $false } finally {
    Remove-Module -Name DtM14Iso -Force -ErrorAction SilentlyContinue
}
if ($ok) { Write-Output 'OK' } else { exit 1 }
'@

$script:achild9 = @'
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$ok = $false
try {
    $m = New-Module -Name DtM14A9 -ScriptBlock {
        function Do-BadVerb { 9 }
        Export-ModuleMember -Function Do-BadVerb
    }
    $w = $null
    $null = Import-Module -ModuleInfo $m -Prefix DTP -Force -WarningVariable w -WarningAction SilentlyContinue
    $cmd = Get-Command Do-DTPBadVerb -ErrorAction SilentlyContinue
    $ok = (
        @($w).Count -eq 1 -and
        $null -ne $cmd -and
        $cmd.Name -eq 'Do-DTPBadVerb' -and
        (Do-DTPBadVerb) -eq 9
    )
} catch { $ok = $false } finally {
    Remove-Module -Name DtM14A9 -Force -ErrorAction SilentlyContinue
    Get-Module -Name DtM14* -ErrorAction SilentlyContinue | Remove-Module -Force -ErrorAction SilentlyContinue
}
if ($ok) { Write-Output 'OK' } else { exit 1 }
'@

function Check-ExportVariableOnlySuppressesFunctions {
    try {
        $o = New-Module -Name DtM14AVarOnly -AsCustomObject -ScriptBlock {
            $script:pubOnly = 5
            function Get-F1 { 1 }
            Export-ModuleMember -Variable pubOnly
        }
        return (
            ($o.PSObject.Properties.Name -contains 'pubOnly') -and
            ($o.PSObject.Methods.Name -notcontains 'Get-F1') -and
            $o.pubOnly -eq 5 -and
            $null -eq (Get-Command Get-F1 -ErrorAction SilentlyContinue)
        )
    } catch {
        return $false
    } finally {
        Remove-Module -Name DtM14AVarOnly -Force -ErrorAction SilentlyContinue
        Get-Module -Name DtM14* -ErrorAction SilentlyContinue | Remove-Module -Force -ErrorAction SilentlyContinue
    }
}

$checks = @(
    @{ Key = 'adv_bare_new_module_remove_needs_import'; Run = { Test-ChildOk $script:achild1 } },
    @{ Key = 'adv_new_module_as_custom_object_clean'; Run = { Check-NewModuleCoDirectClean } },
    @{ Key = 'adv_return_result_overrides_as_custom_object'; Run = { Check-ReturnResultShape } },
    @{ Key = 'adv_custom_object_survives_remove_module'; Run = { Test-ChildOk $script:achild4 } },
    @{ Key = 'adv_psm1_custom_object_var_and_unlock'; Run = { Test-ChildOk $script:achild5 } },
    @{ Key = 'adv_prefix_hyphenless_and_repeat_force'; Run = { Test-ChildOk $script:achild6 } },
    @{ Key = 'adv_export_wildcard_filters_functions_vars'; Run = { Check-WildcardExportFilter } },
    @{ Key = 'adv_isolated_child_sessions_prefix_isolation'; Run = { (Test-ChildOk $script:isoA) -and (Test-ChildOk $script:isoB) } },
    @{ Key = 'adv_unapproved_verb_prefix_warning_once'; Run = { Test-ChildOk $script:achild9 } },
    @{ Key = 'adv_export_variable_only_no_functions'; Run = { Check-ExportVariableOnlySuppressesFunctions } }
)

try {
    $results = @()
    foreach ($c in $checks) {
        $ok = Invoke-Check $c.Run
        $results += @{ Key = $c.Key; Ok = $ok }
    }
    $allPass = ($results.Count -eq 10) -and (@($results | Where-Object { $_.Ok -ne $true }).Count -eq 0)
    if (-not $allPass) {
        $failedKeys = ($results | Where-Object { $_.Ok -ne $true } | ForEach-Object Key) -join ','
        throw "checks failed: $failedKeys"
    }
    foreach ($r in $results) {
        Write-Output ($r.Key + '=true')
    }
} finally {
    Get-Module -Name DtM14* -ErrorAction SilentlyContinue | Remove-Module -Force -ErrorAction SilentlyContinue
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_bare_new_module_remove_needs_import=true
adv_new_module_as_custom_object_clean=true
adv_return_result_overrides_as_custom_object=true
adv_custom_object_survives_remove_module=true
adv_psm1_custom_object_var_and_unlock=true
adv_prefix_hyphenless_and_repeat_force=true
adv_export_wildcard_filters_functions_vars=true
adv_isolated_child_sessions_prefix_isolation=true
adv_unapproved_verb_prefix_warning_once=true
adv_export_variable_only_no_functions=true
```

前三项把模块对象、命令表和返回值优先级彻底拆开。`adv_bare_new_module_remove_needs_import=true` 完整复现了卸载残留链：裸 `New-Module` 之后 `Get-AA` 已存在但 `Get-Module` 为假；此时无论调用 `Remove-Module` 指定模块信息还是按名强制卸载（带静默错误处理），`Get-AA` 依然存在；只有先补一次 `Import-Module -ModuleInfo` 让模块正式进入已加载模块表，再执行按名卸载，`Get-AA` 才彻底消失。根因是 `New-Module` 默认把导出函数直接放进了调用会话的命令视图，而 `Remove-Module` 只卸载会话模块表里的模块实例，未登记的模块自然无从卸载。`adv_new_module_as_custom_object_clean=true` 给出了零污染路径：直接把 `-AsCustomObject` 传给 `New-Module`，返回值本身就是 `PSCustomObject`，全局 `Get-Command` 查不到它的函数，模块列表计数也是 0，方法表里有目标方法且调用返回初始变量值 3，属性表里也确实没有 `ExportedFunctions`。`adv_return_result_overrides_as_custom_object=true` 测试优先级：只传 `-ReturnResult` 时返回 `System.String` 字符串 `RETVAL`；同时再加 `-AsCustomObject` 时类型依然是字符串而非自定义对象，说明 `-ReturnResult` 规则优先，普通 `New-Module` 才返回模块信息对象。

中间两项展示对象在模块卸载前后的存活边界与磁盘文件解锁。`adv_custom_object_survives_remove_module=true` 在子进程里先创建模块并导入为自定义对象，卸载前方法传入 1 返回 101 且全局能找到该函数；执行 `Remove-Module` 后全局命令表里该函数已经查不到，但继续调用这个自定义对象上的引号方法仍返回 105。原因是自定义对象的方法直接绑定着模块内部会话状态与脚本块引用，按名卸载只是移除了命令查找入口，并没有销毁对象持有的状态，因此长期持有旧自定义对象的调用方甚至可能意识不到模块已被卸载。`adv_psm1_custom_object_var_and_unlock=true` 用临时 `.psm1` 文件配合路径导入为自定义对象：方法传入 9 返回 109，给导出属性赋值 `zz` 后通过函数读回也是 `zz`，随后在清理块里卸载对应路径模块并删除 `.psm1` 文件，`Test-Path` 确认为 False，证明模块卸载后文件可以立即删除，不会留下句柄锁。

接下来两项讲前缀与通配白名单的精细规则。`adv_prefix_hyphenless_and_repeat_force=true` 实测无连字符函数 `PingWidget` 加前缀 `DT` 后名字是 `DTPingWidget`：因为名字里没有动词名词分隔连字符，前缀被直接拼在整个名称最前面，而不是猜想的中间插入或末尾追加；同一个模块对象用相同前缀连续强制导入两次后，双前缀命令不存在且单前缀命令只有一个实例，说明同模块同前缀导入幂等。`adv_export_wildcard_filters_functions_vars=true` 用 `Get-*` 做函数通配、`pub*` 做变量通配导出时，自定义对象方法表里有 `Get-One` 与 `Get-Two` 而没有 `Set-Two`，属性表里有 `pubA` 而没有 `otherV`；把 `pubA` 属性从 11 改成 99 后模块内快照函数返回值从 `11:22` 变成 `99:22`，既再次验证了属性到模块变量的活动联动，又证明未导出的 `otherV` 完全不受这次属性写入影响。

最后三项验证跨进程隔离、带前缀的未批准动词和只给变量白名单的极端情况。`adv_isolated_child_sessions_prefix_isolation=true` 启动两个独立子进程，两边创建同名模块 `DtM14Iso`，分别加前缀 `PA` 与 `PB`：第一个子进程只看到 `Get-PAAlpha` 而查不到 `Get-PBAlpha`，第二个恰好相反，两边各自调用都返回预期字符串且子 stderr 为空、退出码 0，证明内存模块与前缀别名只活在各自进程会话里。`adv_unapproved_verb_prefix_warning_once=true` 对未批准动词加前缀 `DTP` 导入后警告精确 1 条，生成命令名精确为 `Do-DTPBadVerb`，即保留原动词 `Do` 并在名词前插前缀，调用返回 9。`adv_export_variable_only_no_functions=true` 确认只写 `-Variable` 白名单时，自定义对象上只有导出变量属性而没有函数方法，与基础脚本里完全省略导出声明时的全函数导出形成鲜明对照。

## 注意事项与适用边界

- 本文所有结论在 Windows PowerShell 5.1.26100.10248 实测；PowerShell 7 对 `New-Module` 会话副作用、警告流或自定义对象适配细节可能不同，升级运行时前请重跑验证。
- 裸 `New-Module` 会把导出函数直接送进调用会话，单靠 `Remove-Module` 不一定能清掉；如果追求零全局命令污染，优先在 `New-Module` 直接加 `-AsCustomObject`。
- 测试不带引号的连字符成员写法时，务必把代码放进普通字符串再交给 `ScriptBlock.Create`，并把构造和调用一起包进 `try`，绝不要在主脚本正文裸写点号连字符调用。
- 通过 `ProcessStartInfo` 启子进程验证模块隔离时，要同时异步读取标准输出与标准错误并设置超时强杀兜底，避免子进程管道缓冲区写满后父进程 `WaitForExit` 死等。
