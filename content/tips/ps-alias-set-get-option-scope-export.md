---
title: PowerShell 别名 cmdlet 实测：选项锁死与导入导出契约
slug: ps-alias-set-get-option-scope-export
summary: 实测 PowerShell 别名 cmdlet 参数契约、ReadOnly 与 Constant 差异及导入导出格式。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-09-02'
publishedAt: '2026-09-02'
tags:
- powershell
- alias
- scope
- automation
- serialization
---

PowerShell 的别名不是 Bash 那种文本宏替换，而是会话里真实存在的 `AliasInfo` 对象，由一整族专门的命令负责创建、改指向、反查、加锁与导出导入。

这族命令里最反直觉的地方在于名字相近、行为却截然不同。`New-Alias` 和 `Set-Alias` 的非通用参数表完全一样（都有名称、目标、作用域、选项、透传、描述、强制七个），默认不加 `-PassThru` 时也都静默执行不往管道吐对象；但 `New-Alias` 撞到同名别名时默认抛 `AliasAlreadyExists` 错误拒绝覆盖，而 `Set-Alias` 遇到不存在的名字会直接帮你创建出来（upsert 语义）。别名对象身上 `.Definition` 与 `.ResolvedCommandName` 两个属性平时看起来都是目标命令名，一旦别名再指向另一个别名，前者保留原始写的中间名字、后者解析到最终命令。还有人喜欢给 `-Value` 塞一串带参数的命令行，实测创建居然能成功、调用时却报 `CommandNotFoundException`——因为别名只存一个命令名，不会按空格切参数。

第二组重头戏是 `-Option` 保护与导入非原子性。`ReadOnly` 和 `Constant` 常被混为一谈：实测只读别名不加 `-Force` 修改报 `AliasNotWritable`、删除报 `AliasNotRemovable`，加上 `-Force` 后既能改也能删，而且强改之后 `.Options` 会掉回默认 `None`（保护随之消失）；常量别名则是连 `-Force` 都改不动删不掉，错误码同样是这两个，直到当前 PowerShell 进程退出才释放。文件导入方面，最常见的想当然错误是以为 `Import-Alias` 失败会整体回滚——实测冲突发生在文件第一行时后面行不执行，但冲突发生在第二行时第一行别名早已悄悄写进当前会话（非原子导入）。

第三组是导出文件的精确长相。`Export-Alias` 默认导出的不是简单两列文本，而是 UTF-16LE 带 BOM 编码、前四行 `#` 本地化注释头、无 CSV 表头、数据行为四列带双引号字段（名称、目标、描述、选项）的文件；注释头里包含用户名、计算机名、本地时间，语言还随启动方式变化，直接拿 `Import-Csv` 读或者比对整行注释都会踩坑。本篇所有别名实验都严格放在隔离子 PowerShell 进程里执行，主进程零残留。

## 操作与核心参数

下面这份核心代码只在外层做子进程封装与临时文件读取，所有 `New-Alias`、`Set-Alias`、只读选项测试和导出导入都放进两个独立的子 PowerShell 进程执行（`-EncodedCommand` 传入 UTF-16LE 编码命令，子进程内设置进度静默和 UTF-8 输出编码），临时文件在 `finally` 中删除，不在主会话留下任何别名。

输出逐行解读：第一个子进程建四个以 `dtalCore` 为前缀的别名并把其中一个改用 `Set-Alias` 指向 `Get-Process`，所以反查 `Get-Date` 时命中剩余三个名字（`def_names` 行）；只读别名未加 `-Force` 修改捕获到 `AliasNotWritable`，`-PassThru` 返回 `AliasInfo`；导出数据行数为 `4`（四个前缀匹配别名各自一行）；第二个全新子进程导入该文件后，`dtalCoreA` 的目标恢复为 `Get-Date`，且导出的只读别名连 `ReadOnly` 选项也一起恢复为 `ReadOnly`。

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$WarningPreference = 'SilentlyContinue'
$nl = [Environment]::NewLine

function Run-ChildPs {
    param([string]$Body)
    $head = '$ProgressPreference = "SilentlyContinue"' + $nl + '$ErrorActionPreference = "Stop"' + $nl + '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8' + $nl
    $b64 = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($head + $Body))
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = Join-Path $PSHOME 'powershell.exe'; $psi.Arguments = '-NoProfile -ExecutionPolicy Bypass -EncodedCommand ' + $b64
    $psi.UseShellExecute = $false; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
    $p = [System.Diagnostics.Process]::Start($psi)
    $out = $p.StandardOutput.ReadToEnd(); $err = $p.StandardError.ReadToEnd()
    [void]$p.WaitForExit(20000); $code = $p.ExitCode; $p.Dispose()
    return [pscustomobject]@{ Code = $code; Out = $out.Trim(); ErrLen = $err.Length }
}

$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('dtal_core_' + [guid]::NewGuid().ToString('N'))
[void][System.IO.Directory]::CreateDirectory($tmp)
try {
    $exp = Join-Path $tmp 'a.txt'
    $qExp = "'" + $exp.Replace("'", "''") + "'"
    $body1 = @(
        'New-Alias -Name dtalCoreA -Value Get-Date', 'New-Alias -Name dtalCoreB -Value Get-Date',
        'Set-Alias -Name dtalCoreB -Value Get-Process', 'New-Alias -Name dtalCoreRO -Value Get-Date -Option ReadOnly',
        '$fq = ""', 'try { Set-Alias -Name dtalCoreRO -Value Get-Process -ErrorAction Stop } catch { $fq = ($_.FullyQualifiedErrorId -split ",")[0] }',
        '$pt = New-Alias -Name dtalCoreP -Value Get-Date -PassThru', ('Export-Alias -Path ' + $qExp + ' -Name "dtalCore*" -ErrorAction Stop'),
        'Write-Output ("set_def=" + (Get-Alias dtalCoreB).Definition)',
        '$names = (Get-Alias -Definition Get-Date | Where-Object Name -like "dtalCore*" | Sort-Object Name | ForEach-Object Name) -join ","',
        'Write-Output ("def_names=" + $names)', 'Write-Output ("ro_fqid=" + $fq)', 'Write-Output ("pass_thru=" + $pt.GetType().Name)'
    ) -join $nl
    $r1 = Run-ChildPs $body1
    $body2 = @(
        ('Import-Alias -Path ' + $qExp + ' -ErrorAction Stop'),
        'Write-Output ("imp_a=" + (Get-Alias dtalCoreA).Definition)', 'Write-Output ("imp_ro_opt=" + (Get-Alias dtalCoreRO).Options.ToString())'
    ) -join $nl
    $r2 = Run-ChildPs $body2
    $data = @(Get-Content -LiteralPath $exp | Where-Object { $_ -notlike '#*' })
    Write-Output ("child1_ok=" + ($r1.Code -eq 0 -and $r1.ErrLen -eq 0))
    foreach ($ln in @($r1.Out -split "\r?\n")) { Write-Output $ln }
    Write-Output ("export_data_rows=" + $data.Count)
    Write-Output ("child2_ok=" + ($r2.Code -eq 0 -and $r2.ErrLen -eq 0))
    foreach ($ln in @($r2.Out -split "\r?\n")) { Write-Output $ln }
} finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
```

| 本机 PowerShell 5.1 实测契约与边界 | 默认行为与参数表 | 本机 PowerShell 5.1 实测契约与边界 |
|---|---|---|
| `New-Alias` 与 `Set-Alias` 参数面 | 两者非通用参数集合完全相同，均为名称、目标值、作用域、选项、透传、描述、强制共七个 | 形参位置上前两位都是名称第零位与目标第一位；但 `New-Alias` 遇同名默认报错，`Set-Alias` 对不存在名字直接创建 |
| `Get-Alias` 查询参数与别名对象属性 | 非通用参数为名称、排除模式、目标定义、作用域四个；首位置参数是别名名称 | 按目标定义反查支持通配符；定义属性存原始目标串，解析名属性给最终命令名，二者链式别名时不同 |
| `-PassThru`（创建与导入的透传开关） | `New-Alias`、`Set-Alias`、`Import-Alias` 默认均不往管道输出任何对象（静默执行） | 不加开关时管道捕获对象计数为 `0`；加 `-PassThru` 返回 `AliasInfo` 对象，导入加它返回两个别名信息对象 |
| `-Option ReadOnly` 只读保护 | 保护别名不被误改或误删，但显式给强制参数 `-Force` 后可以覆盖 | 不加 `Force` 改目标抛可写性错误、删驱动器项抛不可移除错误；加强制改后定义更新且选项回落为默认无选项状态 |
| `-Option Constant` 常量保护 | 锁死强度远高于只读：在整个 PowerShell 进程生命周期内不可改、不可删、不可覆盖 | 即便加 `-Force` 修改或删除也分别抛可写性与不可移除错误；只有当前 PowerShell 进程退出后才彻底消失 |
| `-Scope Local` 局部作用域 | 把别名或导入的别名限定在当前函数局部作用域，随函数返回自动销毁 | 函数内查询计数为存在，函数退出后外层查询计数为 `0`；导入配合该参数同样只在函数内可见且不污染外层 |
| `Export-Alias` 默认 CSV 文件 | 写 UTF-16LE 带 BOM 编码文本（无编码参数可改），结构为四行井号注释头加四列带引号数据行，无表头行 | 四列依次为别名名、目标定义、描述文本、选项文本；`#` 头含用户名、本地时间、计算机名且语言随区域文化变化 |
| `Import-Alias` 与导出过滤参数 | 导入支持 `Path`、`Force`、`Scope`、`PassThru`；导出过滤按 `-Name` 匹配别名名，`-As` 可选脚本格式 | `Export-Alias -Description` 写的是文件头说明注释而非按描述筛选别名；导入冲突不加 `Force` 抛已存在错误且不保证原子回滚 |

## 团队共享命令缩写清单的安全分发与预检

设想你在团队内部维护一份统一的 PowerShell 效率别名清单（比如常用日志查询、进程查看、模块重载的短缩写），希望通过版本库分发给同事，让大家导入各自的 PowerShell 配置文件或运维会话使用。团队环境复杂：有人自己早已定义过同名缩写指向别的命令，有人机器上装着不同的辅助模块，还有人喜欢把导出的文件直接放进启动目录自动执行。如果分发脚本上来就无差别覆盖或者粗暴用 CSV 解析，轻则把同事自定义缩写冲掉，重则一半导入一半报错留下不一致状态。

推荐的团队工作流分「干净生成、结构核验、隔离预检、正式导入」四步。第一步在干净构建会话里用 `New-Alias` 带上明确的 `-Description`（描述文字会作为第三列写进导出文件并随导入恢复），对需要防误改的公共缩写加上 `-Option ReadOnly`（注意只读仍允许懂行的用户显式 `-Force` 覆盖；除非设计整个会话生命周期都不可变的基础入口，否则别在分发给交互用户的清单里滥用 `Constant`，一旦对方环境冲突会把他当前终端会话锁死）。然后用 `Export-Alias -Path 目标路径 -Name 'dtalTeam*'` 按别名前缀通配导出——这里的 `-Name` 是按别名名筛选导出范围的正路，不要误把 `Export-Alias -Description` 当筛选条件，那个参数只是在文件头多写一段井号说明注释。

第二步在构建脚本里做导出文件结构核验，不去硬编码中文或英文注释头文本。读取文件字节确认前两字节是 UTF-16LE BOM 标记，统计总行数、以 `#` 开头的注释行数与非注释数据行数：默认不带文件级说明注释时，每个数据行是精确的四列双引号形式（例如描述为空、选项为默认时的样子），核对这些精确数据行既稳定又能抓出格式错误。为什么强调不要拿 `Import-Csv` 直接解析？实测直接对它跑 `Import-Csv` 会把井号注释行当表头、返回错误数量的对象（本例六个非空行读出四个对象且首列名以井号开头）；就算先滤掉 `#` 行直接 `ConvertFrom-Csv` 不加表头，也会把第一条数据当列名导致只剩一个对象。人工排查看 CSV 结构时，正确姿势是先过滤井号行，再给 `ConvertFrom-Csv` 显式传四个列名做表头。需要跨团队写进启动配置自动加载时，还可以选择 `-As Script` 导出，但务必告诉使用者：那种文件是一行行 `set-alias` 语句，要用点源方式在当前作用域执行它（普通 `&` 调用符跑外部脚本时默认局部作用域别名会在脚本结束时消失），不能喂给 `Import-Alias`。第三步导入预检利用 `-Scope Local` 和独立子进程双保险。正式往会话里导之前，先在一个新子 PowerShell 里直接 `Import-Alias` 跑一遍确认退出码为零且零标准错误；或者在一个函数内用 `Import-Alias -Scope Local` 试导入——实测这样导入的别名在函数内计数齐全、函数一返回外层会话里一个都不剩，完全不污染当前会话。预检发现目标环境已有同名别名时，把冲突行号与目标命令打印出来交给同事决定：不加 `-Force` 的导入会在第一个同名别名处停下（抛 `AliasAlreadyExists`），保护同名旧定义不被覆盖，但前面已经导进去的行不会回滚——所以预检通过后再正式导入最稳妥。只有明确要覆盖团队旧版本定义时才加 `-Force`，导完可用 `Import-Alias -PassThru` 拿到的 `AliasInfo` 列表逐个核对名称与 `.Definition` 是否符合预期。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$WarningPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function Invoke-PSChild {
    param([Parameter(Mandatory=$true)][string]$Code)
    $prefix = "`$ProgressPreference = 'SilentlyContinue'`n`$ErrorActionPreference = 'Stop'`n`$WarningPreference = 'SilentlyContinue'`n[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`n`$getFq = { param(`$Action) try { . `$Action | Out-Null; '' } catch { (`$_.FullyQualifiedErrorId -split ',')[0] } }`n"
    $b64 = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($prefix + $Code))
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = Join-Path $PSHOME 'powershell.exe'
    $psi.Arguments = '-NoProfile -ExecutionPolicy Bypass -EncodedCommand ' + $b64
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
    $p = New-Object System.Diagnostics.Process
    $p.StartInfo = $psi
    try {
        [void]$p.Start()
        $out = $p.StandardOutput.ReadToEnd()
        $err = $p.StandardError.ReadToEnd()
        $ok = $p.WaitForExit(20000)
        if (-not $ok) { try { $p.Kill() } catch {} }
        return [pscustomobject]@{ ExitCode = $p.ExitCode; Out = $out.Trim(); Err = $err; TimedOut = (-not $ok) }
    } finally { $p.Dispose() }
}

function Test-ChildOk {
    param($Result)
    return ($null -ne $Result -and $Result.ExitCode -eq 0 -and $Result.Err.Length -eq 0 -and -not $Result.TimedOut)
}

function ConvertFrom-ChildLines {
    param([string]$Text)
    $h = @{}
    foreach ($ln in ($Text -split "\r?\n")) {
        if ($ln -match '^([A-Za-z0-9_]+)=(.*)$') { $h[$Matches[1]] = $Matches[2] }
    }
    return $h
}

function Get-OwnParams {
    param([string]$Name)
    $cmd = Get-Command $Name
    $common = [System.Management.Automation.PSCmdlet]::CommonParameters + [System.Management.Automation.PSCmdlet]::OptionalCommonParameters
    return @($cmd.Parameters.Keys | Where-Object { $common -notcontains $_ } | Sort-Object)
}

function Invoke-Check {
    param([scriptblock]$ScriptBlock)
    try { $r = & $ScriptBlock; return ($r -is [bool] -and $r -eq $true) } catch { return $false }
}

function Add-Case {
    param([string]$CaseName, [scriptblock]$CaseBlock)
    $script:results += [pscustomobject]@{ Key = $CaseName; Ok = (Invoke-Check $CaseBlock) }
}

function Quote-PS {
    param([string]$S)
    return "'" + $S.Replace("'", "''") + "'"
}

$tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('dtal_b_' + [guid]::NewGuid().ToString('N'))
[void][System.IO.Directory]::CreateDirectory($tmpRoot)
$expFile = Join-Path $tmpRoot 'basic_exp.txt'
$preExp = "`$expFile = " + (Quote-PS $expFile) + "`n"
$results = @()

try {
    Add-Case 'cmdlet_param_tables_exact' {
        $newSeven = 'Description,Force,Name,Option,PassThru,Scope,Value'
        $expCmd = Get-Command Export-Alias
        $asNames = [Enum]::GetNames($expCmd.Parameters['As'].ParameterType) -join ','
        ((Get-OwnParams 'New-Alias') -join ',') -eq $newSeven -and
            ((Get-OwnParams 'Set-Alias') -join ',') -eq $newSeven -and
            ((Get-OwnParams 'Get-Alias') -join ',') -eq 'Definition,Exclude,Name,Scope' -and
            ((Get-OwnParams 'Export-Alias') -join ',') -eq 'Append,As,Description,Force,LiteralPath,Name,NoClobber,PassThru,Path,Scope' -and
            ((Get-OwnParams 'Import-Alias') -join ',') -eq 'Force,LiteralPath,PassThru,Path,Scope' -and
            $asNames -eq 'Csv,Script' -and
            (-not $expCmd.Parameters.ContainsKey('Encoding')) -and
            (-not $expCmd.Parameters.ContainsKey('Definition'))
    }

    Add-Case 'new_passthru_and_set_alias' {
        $body = @'
$r = New-Alias -Name dtal1 -Value Get-Date -PassThru
$noOut = @(New-Alias -Name dtal3 -Value Get-Location)
$g = Get-Alias -Name dtal1
$yr = (dtal1 -Year 2020).Year
Set-Alias -Name dtal1 -Value Get-Process
"rType=$($r.GetType().Name)"
"noOutCnt=$($noOut.Count)"
"def=$($g.Definition)"
"res=$($g.ResolvedCommandName)"
"opt=$($g.Options.ToString())"
"yr=$yr"
"afterDef=$((Get-Alias dtal1).Definition)"
'@
        $res = Invoke-PSChild $body
        $h = ConvertFrom-ChildLines $res.Out
        (Test-ChildOk $res) -and $h['rType'] -eq 'AliasInfo' -and $h['noOutCnt'] -eq '0' -and
            $h['def'] -eq 'Get-Date' -and $h['res'] -eq 'Get-Date' -and $h['opt'] -eq 'None' -and
            $h['yr'] -eq '2020' -and $h['afterDef'] -eq 'Get-Process'
    }

    Add-Case 'new_vs_set_upsert_semantics' {
        $body = @'
New-Alias -Name dtalDup -Value Get-Date
$nfq = . $getFq { New-Alias -Name dtalDup -Value Get-Process }
$afterNFq = (Get-Alias dtalDup).Definition
New-Alias -Name dtalDup -Value Get-Process -Force
$afterNForce = (Get-Alias dtalDup).Definition
$setNew = Set-Alias -Name dtalBrandNew -Value Get-Location -PassThru
"nfq=$nfq"
"afterNFq=$afterNFq"
"afterNForce=$afterNForce"
"setNewDef=$((Get-Alias dtalBrandNew).Definition)"
"setNewType=$($setNew.GetType().Name)"
'@
        $res = Invoke-PSChild $body
        $h = ConvertFrom-ChildLines $res.Out
        (Test-ChildOk $res) -and $h['nfq'] -eq 'AliasAlreadyExists' -and $h['afterNFq'] -eq 'Get-Date' -and
            $h['afterNForce'] -eq 'Get-Process' -and $h['setNewDef'] -eq 'Get-Location' -and $h['setNewType'] -eq 'AliasInfo'
    }

    Add-Case 'definition_vs_resolved_chain' {
        $body = @'
New-Alias -Name dtalInner -Value Get-Date
New-Alias -Name dtalOuter -Value dtalInner
New-Alias -Name dtalSp -Value 'Get-Date -Year 2021'
$spFq = . $getFq { dtalSp | Out-Null }
$o = Get-Alias dtalOuter
"outerDef=$($o.Definition)"
"outerRes=$($o.ResolvedCommandName)"
"spDef=$((Get-Alias dtalSp).Definition)"
"spFq=$spFq"
'@
        $res = Invoke-PSChild $body
        $h = ConvertFrom-ChildLines $res.Out
        (Test-ChildOk $res) -and $h['outerDef'] -eq 'dtalInner' -and $h['outerRes'] -eq 'Get-Date' -and
            $h['spDef'] -eq 'Get-Date -Year 2021' -and $h['spFq'] -eq 'CommandNotFoundException'
    }

    Add-Case 'definition_reverse_lookup' {
        $body = @'
New-Alias -Name dtalA -Value Get-Date
New-Alias -Name dtalB -Value Get-Date
New-Alias -Name dtalC -Value Get-Process
$m = @(Get-Alias -Definition Get-Date | Where-Object Name -like 'dtal*' | Sort-Object Name)
$w = @(Get-Alias -Definition 'Get-Proc*' | Where-Object Name -like 'dtal*' | Sort-Object Name)
$ex = @(Get-Alias -Name 'dtal*' -Exclude 'dtalC' | Sort-Object Name)
$bn = @(Get-Alias -Name 'dtal*' | Sort-Object Name)
"names=$(($m | ForEach-Object Name) -join ',')"
"cnt=$($m.Count)"
"wild=$(($w | ForEach-Object Name) -join ',')"
"excl=$(($ex | ForEach-Object Name) -join ',')"
"byName=$($bn.Count)"
'@
        $res = Invoke-PSChild $body
        $h = ConvertFrom-ChildLines $res.Out
        (Test-ChildOk $res) -and $h['names'] -eq 'dtalA,dtalB' -and $h['cnt'] -eq '2' -and
            $h['wild'] -eq 'dtalC' -and $h['excl'] -eq 'dtalA,dtalB' -and $h['byName'] -eq '3'
    }

    Add-Case 'readonly_force_overwrites' {
        $body = @'
New-Alias -Name dtalRO -Value Get-Date -Option ReadOnly
$opt1 = (Get-Alias dtalRO).Options.ToString()
$nfq = . $getFq { Set-Alias -Name dtalRO -Value Get-Process }
$still = (Get-Alias dtalRO).Definition
Set-Alias -Name dtalRO -Value Get-Process -Force
$after = Get-Alias dtalRO
"opt1=$opt1"
"nfq=$nfq"
"still=$still"
"afterDef=$($after.Definition)"
"optAfter=$($after.Options.ToString())"
'@
        $res = Invoke-PSChild $body
        $h = ConvertFrom-ChildLines $res.Out
        (Test-ChildOk $res) -and $h['opt1'] -eq 'ReadOnly' -and $h['nfq'] -eq 'AliasNotWritable' -and
            $h['still'] -eq 'Get-Date' -and $h['afterDef'] -eq 'Get-Process' -and $h['optAfter'] -eq 'None'
    }

    Add-Case 'readonly_remove_fqid_diff' {
        $body = @'
New-Alias -Name dtalRO -Value Get-Date -Option ReadOnly
$rmFq = . $getFq { Remove-Item -LiteralPath 'Alias:\dtalRO' }
$stillCnt = @(Get-Alias -Name dtalRO -ErrorAction SilentlyContinue).Count
Remove-Item -LiteralPath 'Alias:\dtalRO' -Force
$goneCnt = @(Get-Alias -Name dtalRO -ErrorAction SilentlyContinue).Count
"rmFq=$rmFq"
"stillCnt=$stillCnt"
"goneCnt=$goneCnt"
'@
        $res = Invoke-PSChild $body
        $h = ConvertFrom-ChildLines $res.Out
        (Test-ChildOk $res) -and $h['rmFq'] -eq 'AliasNotRemovable' -and $h['stillCnt'] -eq '1' -and $h['goneCnt'] -eq '0'
    }

    Add-Case 'constant_locked_isolated' {
        $body = @'
New-Alias -Name dtalConst -Value Get-Date -Option Constant
$opt1 = (Get-Alias dtalConst).Options.ToString()
$setFq = . $getFq { Set-Alias -Name dtalConst -Value Get-Process -Force }
$rmFq = . $getFq { Remove-Item -LiteralPath 'Alias:\dtalConst' -Force }
$newFq = . $getFq { New-Alias -Name dtalConst -Value Get-Item -Force }
"opt=$opt1"
"setFq=$setFq"
"rmFq=$rmFq"
"newFq=$newFq"
"defStill=$((Get-Alias dtalConst).Definition)"
'@
        $res = Invoke-PSChild $body
        $h = ConvertFrom-ChildLines $res.Out
        $res2 = Invoke-PSChild '"freshCnt=" + @(Get-Alias -Name dtalConst -ErrorAction SilentlyContinue).Count'
        $h2 = ConvertFrom-ChildLines $res2.Out
        (Test-ChildOk $res) -and (Test-ChildOk $res2) -and $h['opt'] -eq 'Constant' -and
            $h['setFq'] -eq 'AliasNotWritable' -and $h['rmFq'] -eq 'AliasNotRemovable' -and
            $h['newFq'] -eq 'AliasNotWritable' -and $h['defStill'] -eq 'Get-Date' -and $h2['freshCnt'] -eq '0'
    }

    Add-Case 'scope_local_function_life' {
        $body = @'
function SetLocalAlias {
    New-Alias -Name dtalLoc -Value Get-Date -Scope Local
    "inFn=$(@(Get-Alias -Name dtalLoc -Scope Local -ErrorAction SilentlyContinue).Count)"
}
$fnLine = SetLocalAlias
$afterCnt = @(Get-Alias -Name dtalLoc -ErrorAction SilentlyContinue).Count
New-Alias dtalPos Get-Date
$fnLine
"afterFn=$afterCnt"
"posDef=$((Get-Alias dtalPos).Definition)"
'@
        $res = Invoke-PSChild $body
        $h = ConvertFrom-ChildLines $res.Out
        (Test-ChildOk $res) -and $h['inFn'] -eq '1' -and $h['afterFn'] -eq '0' -and $h['posDef'] -eq 'Get-Date'
    }

    Add-Case 'export_utf16_four_col_rows' {
        $body = @'
New-Alias -Name dtalX -Value Get-Date
New-Alias -Name dtalY -Value Get-Process
Export-Alias -Path $expFile -Name 'dtal*'
'exported'
'@
        $res = Invoke-PSChild ($preExp + $body)
        $bytes = [System.IO.File]::ReadAllBytes($expFile)
        $lines = @(Get-Content -LiteralPath $expFile)
        $hash = @($lines | Where-Object { $_.StartsWith('#') })
        $data = @($lines | Where-Object { -not $_.StartsWith('#') })
        (Test-ChildOk $res) -and $bytes.Length -gt 10 -and $bytes[0] -eq 0xFF -and $bytes[1] -eq 0xFE -and
            $bytes[2] -eq 0x23 -and $lines.Count -eq 6 -and $hash.Count -eq 4 -and $data.Count -eq 2 -and
            $lines[0].StartsWith('#') -and $data[0] -eq '"dtalX","Get-Date","","None"' -and
            $data[1] -eq '"dtalY","Get-Process","","None"'
    }
} finally {
    Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
}

$tempClean = -not (Test-Path -LiteralPath $tmpRoot)
$mainClean = (@(Get-Alias -Name 'dtal*' -ErrorAction SilentlyContinue).Count -eq 0)
$badCount = @($results | Where-Object { $_.Ok -ne $true }).Count
if ($results.Count -ne 10 -or $badCount -ne 0 -or -not $tempClean -or -not $mainClean) {
    foreach ($r in $results) { if (-not $r.Ok) { [Console]::Error.WriteLine('FAILED_KEY=' + $r.Key) } }
    exit 1
}
foreach ($r in $results) { Write-Output ($r.Key + '=true') }
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
cmdlet_param_tables_exact=true
new_passthru_and_set_alias=true
new_vs_set_upsert_semantics=true
definition_vs_resolved_chain=true
definition_reverse_lookup=true
readonly_force_overwrites=true
readonly_remove_fqid_diff=true
constant_locked_isolated=true
scope_local_function_life=true
export_utf16_four_col_rows=true
```

![PowerShell 别名 cmdlet 实测：选项锁死与导入导出契约 终端实测输出截图](/images/ps-alias-set-get-option-scope-export-output.png)

第一条参数元数据检查覆盖全族五个命令。`cmdlet_param_tables_exact=true` 对比非通用参数排序拼接：`New-Alias` 与 `Set-Alias` 完全相同（含名称、值、范围、选项、透传、描述、强制七项），`Get-Alias` 是名称、排除、目标定义、范围四项，`Export-Alias` 十项参数中包含 `Append`、`NoClobber`、`As` 等但没有 `Encoding` 与 `Definition` 参数（导出按别名名筛选用 `-Name`），`Import-Alias` 则是路径、字面路径、强制、透传、范围五项；导出 `-As` 参数是枚举类型，取值精确为 `Csv` 与 `Script` 两个。第 2 条 `new_passthru_and_set_alias=true` 在子进程验证基础闭环：加 `-PassThru` 创建返回类型名精确为 `AliasInfo`，不加开关创建时管道输出数组计数为 `0`（默认静默），查询到的 `.Definition` 与 `.ResolvedCommandName` 都是目标命令名、默认选项字符串为 `None`，直接像命令一样调用别名并传年份参数能正常透传拿到对应年份，随后 `Set-Alias` 原地改指向后定义立即变为新目标命令。

第 3、4 条把 `New` 与 `Set` 差异、两个定义属性差异和空格陷阱一次讲透。`new_vs_set_upsert_semantics=true` 先建 `dtalDup` 指向日期命令，不加 `Force` 用 `New-Alias` 改它：捕获错误 FQID 首段精确为 `AliasAlreadyExists`、原目标保持不变；加 `-Force` 后 `New-Alias` 成功覆盖定义。而对一个全新的名字调用 `Set-Alias` 并加 `-PassThru`，它没有报错而是直接创建了新别名（返回 `AliasInfo`、查询定义等于新目标）——这就是「严格新建」与「存在即改、不存在即建」的本质区别。`definition_vs_resolved_chain=true` 建了一条链式别名：外层别名指向内层别名、内层指向日期命令，外层对象的 `.Definition` 是内层别名名字，而 `.ResolvedCommandName` 已经穿透解析为最终日期命令名；同一检查还把带空格和年份参数的整串文字作为 `-Value` 建别名——创建确实成功且定义字段原样存下整串文字，但调用该别名时捕获错误 FQID 精确为 `CommandNotFoundException`，证明别名不会把目标字符串拆成命令加参数执行。

第 5 到第 9 条聚焦反查、选项保护与作用域生命周期。`definition_reverse_lookup=true` 建两个指向日期命令和一个月标进程命令的专属前缀别名：按 `-Definition` 精确反查日期命令并用 `Where-Object` 过滤前缀后排序，名字拼接为两个预期名字、计数为 `2`；`-Definition` 传通配模式也能匹配出进程目标别名；`-Name` 加 `-Exclude` 排除其中一个后剩下两个，而纯 `-Name` 通配查出全部三个——正查名字与反查目标互不混淆。`readonly_force_overwrites=true` 验证只读别名选项文本含 `ReadOnly`：不加 `-Force` 用 `Set-Alias` 改它抛 `AliasNotWritable` 且定义没变；加 `-Force` 后修改成功、定义变为新目标，同时 `.Options.ToString()` 变成默认的 `None`（强制替换重建了别名对象，只读标记随之被冲掉）。`readonly_remove_fqid_diff=true` 补上删除路径：不加 `-Force` 删除只读别名抛的错误码是 `AliasNotRemovable`（不是修改时的 `AliasNotWritable`），别名仍在；加 `-Force` 删除后别名查询计数归零。

第 8 到第 10 条验证常量隔离、作用域生命周期与导出物理格式。`constant_locked_isolated=true` 建常量别名后连试三招：加强制参数的 `Set-Alias` 抛 `AliasNotWritable`、`Remove-Item` 加强制参数抛 `AliasNotRemovable`、`New-Alias` 加强制参数也抛 `AliasNotWritable`，目标定义纹丝不动保持原样、选项仍为常量标记；随后另起一个全新子 PowerShell 查同名别名计数为 `0`——证明常量的锁死范围严格限于创建它的那个进程会话，子进程一退出锁死的别名随之彻底消失，主会话与后续会话零残留。`scope_local_function_life=true` 验证函数内用 `New-Alias` 配局部作用域参数创建别名时函数内可见计数为 `1`、函数返回后外层计数为 `0`，而默认范围创建的脚本级别名在会话里留存；并顺带用位置参数（名称第零位、值第一位）创建别名验证位置绑定正常。最后 `export_utf16_four_col_rows=true` 检查导出文件物理格式：前两字节为 `FF` 和 `FE` 即 UTF-16LE 小端 BOM、第三字节为井号字符编码值，文本共 `6` 行、井号注释行 `4` 行、数据行 `2` 行，首行以井号开头，两条数据行精确等于带四列双引号的名称、目标、空描述与默认选项字符串——整条数据行格式是钉死的，跟注释头用什么语言无关。

## 常见报错与排查对照

下面这张表专门收集别名管理自动化与团队分发过程中最容易误判的报错与「看似成功其实没生效」现象。每一行都对应本机实测过的参数或作用域机制，可以直接作为排查清单使用。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 给别名 `-Value` 写命令加参数串，调用时报找不到命令 | 别名目标字段只存单个命令名不做分词解析，带空格的整串被当成一个命令名去查找 | 固定参数组合请封装成函数；别名只指向命令或函数名本身，调用参数在调用处正常透传 |
| 在 `New-Alias` 同名冲突报错后以为会自动改目标 | `New-Alias` 默认要求新建，重名抛别名已存在错误；`Set-Alias` 才会原地改指向或创建新别名 | 明确意图：严格新建用 `New-Alias`（可加 `Force` 显式覆盖），创建或改指向二合一用 `Set-Alias` |
| 在交互终端建了 `Constant` 别名后想删掉重建删不掉 | 常量别名对强制修改和强制删除都拒绝，只有进程退出才释放会话内占用 | 测试常量别名务必放进独立子 PowerShell 进程里跑；写错名字只能关闭该会话进程重开 |
| 想把 `-Option` 只读别名用普通脚本改掉却发现被拦截 | 只读别名同时拦修改和删除：修改报可写性错误码，删除报不可移除错误码，两者不是同一个码 | 脚本确需覆盖时显式加 `-Force`（注意强改后选项会重置为默认无保护状态）；只是误改就保持只读保护 |
| 拿 `Import-Csv` 直接读导出别名文件结果列名全是井号注释 | 导出文件前四行是本地化井号注释且无 CSV 表头，数据行是四列引号字段 | 直接用官方 `Import-Alias` 最稳；手动解析须先过滤井号行再用 `ConvertFrom-Csv` 显式指定四个表头列名 |
| 导入共享别名清单报已存在错误后，发现前半部分别名已经生效 | `Import-Alias` 逐行处理遇第一个同名冲突就中止，冲突行之前写入会话的别名不会自动回滚 | 先在 `-Scope Local` 函数局部作用域或全新子进程里试导入验证无冲突，再决定正式导入或加 `-Force` |
| 把 `-As Script` 导出的文件喂给 `Import-Alias` 报文件格式错 | 脚本格式导出的是一行行设置别名的命令语句而不是四列数据文本，导入器按数据格式解析失败 | 脚本格式文件要用点源方式执行进当前会话；井号调用符方式运行脚本会让默认局部别名随脚本结束消失 |
| 跨会话分享导出文件时以为注释头内容固定可以硬编码比对 | 文件头注释包含导出用户名、时间、计算机名，且随启动方式与界面文化显示中英文不同文本 | 测试文件结构只断言井号行数量、数据行数量与精确数据行字符串；跨环境传递只依赖官方导入命令 |

## 进阶序列化契约：非原子导入、注释头本地化与脚本导出

进阶脚本把 `Export-Alias` 与 `Import-Alias` 的文件序列化细节、冲突中断现场与不同导出格式彻底拆开：描述与只读选项的跨进程往返、`-NoClobber` 与默认覆盖行为、`-Append` 重复注释头块、三种手动 CSV 解析对比、第一行与第二行冲突导致的不同部分导入现场、`-As Script` 三种使用方式以及 `-Scope Local` 导入与 `-Description` 文件头注释的真实含义。

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$WarningPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function Invoke-PSChild {
    param([Parameter(Mandatory=$true)][string]$Code)
    $prefix = "`$ProgressPreference = 'SilentlyContinue'`n`$ErrorActionPreference = 'Stop'`n`$WarningPreference = 'SilentlyContinue'`n[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`n`$getFq = { param(`$Action) try { . `$Action | Out-Null; '' } catch { (`$_.FullyQualifiedErrorId -split ',')[0] } }`n"
    $b64 = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($prefix + $Code))
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = Join-Path $PSHOME 'powershell.exe'
    $psi.Arguments = '-NoProfile -ExecutionPolicy Bypass -EncodedCommand ' + $b64
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
    $p = New-Object System.Diagnostics.Process
    $p.StartInfo = $psi
    try {
        [void]$p.Start()
        $out = $p.StandardOutput.ReadToEnd()
        $err = $p.StandardError.ReadToEnd()
        $ok = $p.WaitForExit(20000)
        if (-not $ok) { try { $p.Kill() } catch {} }
        return [pscustomobject]@{ ExitCode = $p.ExitCode; Out = $out.Trim(); Err = $err; TimedOut = (-not $ok) }
    } finally { $p.Dispose() }
}

function Test-ChildOk {
    param($Result)
    return ($null -ne $Result -and $Result.ExitCode -eq 0 -and $Result.Err.Length -eq 0 -and -not $Result.TimedOut)
}

function ConvertFrom-ChildLines {
    param([string]$Text)
    $h = @{}
    foreach ($ln in ($Text -split "\r?\n")) {
        if ($ln -match '^([A-Za-z0-9_]+)=(.*)$') { $h[$Matches[1]] = $Matches[2] }
    }
    return $h
}

function Get-OwnParams {
    param([string]$Name)
    $cmd = Get-Command $Name
    $common = [System.Management.Automation.PSCmdlet]::CommonParameters + [System.Management.Automation.PSCmdlet]::OptionalCommonParameters
    return @($cmd.Parameters.Keys | Where-Object { $common -notcontains $_ } | Sort-Object)
}

function Invoke-Check {
    param([scriptblock]$ScriptBlock)
    try { $r = & $ScriptBlock; return ($r -is [bool] -and $r -eq $true) } catch { return $false }
}

function Add-Case {
    param([string]$CaseName, [scriptblock]$CaseBlock)
    $script:results += [pscustomobject]@{ Key = $CaseName; Ok = (Invoke-Check $CaseBlock) }
}

function Quote-PS {
    param([string]$S)
    return "'" + $S.Replace("'", "''") + "'"
}

$tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('dtal_a_' + [guid]::NewGuid().ToString('N'))
[void][System.IO.Directory]::CreateDirectory($tmpRoot)
$expFile = Join-Path $tmpRoot 'adv_exp.txt'
$scriptFile = Join-Path $tmpRoot 'adv_script.ps1'
$preExp = "`$expFile = " + (Quote-PS $expFile) + "`n"
$preScript = "`$scriptFile = " + (Quote-PS $scriptFile) + "`n"
$results = @()

try {
    $seedBody = @'
New-Alias -Name dtalX -Value Get-Date
New-Alias -Name dtalY -Value Get-Process
Export-Alias -Path $expFile -Name 'dtal*'
'seeded'
'@
    $seedRes = Invoke-PSChild ($preExp + $seedBody)
    if (-not (Test-ChildOk $seedRes)) { throw 'seed export failed' }

    Add-Case 'export_desc_opt_roundtrip' {
        $f2 = Join-Path $tmpRoot 'desc_ro.txt'
        $p2 = "`$exp2 = " + (Quote-PS $f2) + "`n"
        $c1 = @'
New-Alias -Name dtalD -Value Get-Date -Description 'myDesc'
New-Alias -Name dtalRO -Value Get-Process -Option ReadOnly
Export-Alias -Path $exp2 -Name 'dtal*'
'@
        $r1 = Invoke-PSChild ($p2 + $c1)
        $data = @((Get-Content -LiteralPath $f2) | Where-Object { -not $_.StartsWith('#') })
        $c2 = @'
$defOut = @(Import-Alias -Path $exp2 -Force)
$pt = @(Import-Alias -Path $exp2 -Force -PassThru)
$d = Get-Alias dtalD
$ro = Get-Alias dtalRO
"noPtCnt=$($defOut.Count)"
"ptCnt=$($pt.Count)"
"ptType=$($pt[0].GetType().Name)"
"dDesc=$($d.Description)"
"roOpt=$($ro.Options.ToString())"
'@
        $r2 = Invoke-PSChild ($p2 + $c2)
        $h = ConvertFrom-ChildLines $r2.Out
        (Test-ChildOk $r1) -and (Test-ChildOk $r2) -and $data.Count -eq 2 -and
            $data[0] -eq '"dtalD","Get-Date","myDesc","None"' -and
            $data[1] -eq '"dtalRO","Get-Process","","ReadOnly"' -and
            $h['noPtCnt'] -eq '0' -and $h['ptCnt'] -eq '2' -and $h['ptType'] -eq 'AliasInfo' -and
            $h['dDesc'] -eq 'myDesc' -and $h['roOpt'] -eq 'ReadOnly'
    }

    Add-Case 'export_noclobber_fqid' {
        $fNC = Join-Path $tmpRoot 'noclobber_only.txt'
        $pNC = "`$ncFile = " + (Quote-PS $fNC) + "`n"
        $c = @'
New-Alias -Name dtalNC1 -Value Get-Date
New-Alias -Name dtalNC2 -Value Get-Process
Export-Alias -Path $ncFile -Name 'dtalNC*'
$firstDataCnt = @((Get-Content -LiteralPath $ncFile) | Where-Object { -not $_.StartsWith('#') }).Count
$ncFq = . $getFq { Export-Alias -Path $ncFile -Name 'dtalNC*' -NoClobber }
$afterNCFailCnt = @((Get-Content -LiteralPath $ncFile) | Where-Object { -not $_.StartsWith('#') }).Count
$againOk = $false
try { Export-Alias -Path $ncFile -Name 'dtalNC1'; $againOk = $true } catch {}
"ncFq=$ncFq"
"againOk=$againOk"
"firstDataCnt=$firstDataCnt"
"afterNCFailCnt=$afterNCFailCnt"
"finalDataCnt=$(@((Get-Content -LiteralPath $ncFile) | Where-Object { -not $_.StartsWith('#') }).Count)"
'@
        $r = Invoke-PSChild ($pNC + $c)
        $h = ConvertFrom-ChildLines $r.Out
        (Test-ChildOk $r) -and $h['ncFq'] -eq 'NoClobber' -and $h['againOk'] -eq 'True' -and
            $h['firstDataCnt'] -eq '2' -and $h['afterNCFailCnt'] -eq '2' -and $h['finalDataCnt'] -eq '1'
    }

    Add-Case 'append_repeats_hash_block' {
        $f3 = Join-Path $tmpRoot 'app.txt'
        $p3 = "`$exp3 = " + (Quote-PS $f3) + "`n"
        $c = @'
New-Alias -Name dtalApp1 -Value Get-Date
Export-Alias -Path $exp3 -Name 'dtalApp1'
New-Alias -Name dtalApp2 -Value Get-Process
Export-Alias -Path $exp3 -Name 'dtalApp2' -Append
'@
        $r = Invoke-PSChild ($p3 + $c)
        $lines = @(Get-Content -LiteralPath $f3)
        $hash = @($lines | Where-Object { $_.StartsWith('#') })
        $data = @($lines | Where-Object { -not $_.StartsWith('#') })
        $cImp = @'
Import-Alias -Path $exp3
"d1=$((Get-Alias dtalApp1).Definition)"
"d2=$((Get-Alias dtalApp2).Definition)"
'@
        $rImp = Invoke-PSChild ($p3 + $cImp)
        $hImp = ConvertFrom-ChildLines $rImp.Out
        (Test-ChildOk $r) -and (Test-ChildOk $rImp) -and $lines.Count -eq 10 -and $hash.Count -eq 8 -and
            $data.Count -eq 2 -and $lines[5].StartsWith('#') -and
            $data[0] -eq '"dtalApp1","Get-Date","","None"' -and
            $data[1] -eq '"dtalApp2","Get-Process","","None"' -and
            $hImp['d1'] -eq 'Get-Date' -and $hImp['d2'] -eq 'Get-Process'
    }

    Add-Case 'csv_naive_parse_pitfalls' {
        $ic = @(Import-Csv -LiteralPath $expFile)
        $nonHash = (Get-Content -LiteralPath $expFile) | Where-Object { $_ -notlike '#*' }
        $noH = @($nonHash | ConvertFrom-Csv -WarningAction SilentlyContinue)
        $withH = @($nonHash | ConvertFrom-Csv -Header Alias,Definition,Description,Options -WarningAction SilentlyContinue)
        $badHeader = ([string](@($ic[0].PSObject.Properties)[0].Name)).StartsWith('#')
        ($ic.Count -eq 4 -and $badHeader -and $noH.Count -eq 1 -and
            $withH.Count -eq 2 -and $withH[0].Alias -eq 'dtalX' -and $withH[0].Definition -eq 'Get-Date' -and
            $withH[0].Options -eq 'None' -and $withH[1].Alias -eq 'dtalY' -and $withH[1].Definition -eq 'Get-Process')
    }

    Add-Case 'import_conflict_first_stops' {
        $c = @'
New-Alias -Name dtalX -Value Get-Process
$fq = . $getFq { Import-Alias -Path $expFile }
"fq=$fq"
"xDef=$((Get-Alias dtalX).Definition)"
"yCnt=$(@(Get-Alias dtalY -ErrorAction SilentlyContinue).Count)"
'@
        $r = Invoke-PSChild ($preExp + $c)
        $h = ConvertFrom-ChildLines $r.Out
        (Test-ChildOk $r) -and $h['fq'] -eq 'AliasAlreadyExists' -and $h['xDef'] -eq 'Get-Process' -and $h['yCnt'] -eq '0'
    }

    Add-Case 'import_conflict_second_partial' {
        $c = @'
New-Alias -Name dtalY -Value Write-Output
$fq = . $getFq { Import-Alias -Path $expFile }
$xAfterErr = (Get-Alias dtalX -ErrorAction SilentlyContinue).Definition
$yAfterErr = (Get-Alias dtalY).Definition
$pt = @(Import-Alias -Path $expFile -Force -PassThru)
"fq=$fq"
"xAfterErr=$xAfterErr"
"yAfterErr=$yAfterErr"
"ptCnt=$($pt.Count)"
"yAfterForce=$((Get-Alias dtalY).Definition)"
'@
        $r = Invoke-PSChild ($preExp + $c)
        $h = ConvertFrom-ChildLines $r.Out
        (Test-ChildOk $r) -and $h['fq'] -eq 'AliasAlreadyExists' -and $h['xAfterErr'] -eq 'Get-Date' -and
            $h['yAfterErr'] -eq 'Write-Output' -and $h['ptCnt'] -eq '2' -and $h['yAfterForce'] -eq 'Get-Process'
    }

    Add-Case 'as_script_format_and_use' {
        $cExp = @'
New-Alias -Name dtalX -Value Get-Date
New-Alias -Name dtalY -Value Get-Process
Export-Alias -Path $scriptFile -Name 'dtal*' -As Script
'@
        $rExp = Invoke-PSChild ($preScript + $cExp)
        $lines = @(Get-Content -LiteralPath $scriptFile)
        $hash = @($lines | Where-Object { $_.StartsWith('#') })
        $bodyLines = @($lines | Where-Object { -not $_.StartsWith('#') })
        $cImp = @'
"fq=$(. $getFq { Import-Alias -Path $scriptFile })"
'@
        $rImp = Invoke-PSChild ($preScript + $cImp)
        $hImp = ConvertFrom-ChildLines $rImp.Out
        $cRun = @'
& $scriptFile
$afterAmpCnt = @(Get-Alias dtalX -ErrorAction SilentlyContinue).Count
. $scriptFile
$afterDotCnt = @(Get-Alias dtalX -ErrorAction SilentlyContinue).Count
"afterAmpCnt=$afterAmpCnt"
"afterDotCnt=$afterDotCnt"
"x=$((Get-Alias dtalX).Definition)"
"y=$((Get-Alias dtalY).Definition)"
'@
        $rRun = Invoke-PSChild ($preScript + $cRun)
        $hRun = ConvertFrom-ChildLines $rRun.Out
        (Test-ChildOk $rExp) -and (Test-ChildOk $rImp) -and (Test-ChildOk $rRun) -and
            $lines.Count -eq 6 -and $hash.Count -eq 4 -and $bodyLines.Count -eq 2 -and
            $bodyLines[0] -eq 'set-alias -Name:"dtalX" -Value:"Get-Date" -Description:"" -Option:"None"' -and
            $hImp['fq'] -eq 'ImportAliasFileFormatError' -and
            $hRun['afterAmpCnt'] -eq '0' -and $hRun['afterDotCnt'] -eq '1' -and
            $hRun['x'] -eq 'Get-Date' -and $hRun['y'] -eq 'Get-Process'
    }

    Add-Case 'import_scope_local_clean' {
        $c = @'
function ImpFn($P) {
    $silent = @(Import-Alias -Path $P -Scope Local)
    $inCnt = @(Get-Alias dtal* -Scope Local -ErrorAction SilentlyContinue).Count
    "inCnt=$inCnt"
    "silentCnt=$($silent.Count)"
}
$fnLines = @(ImpFn $expFile)
$outCnt = @(Get-Alias dtal* -ErrorAction SilentlyContinue).Count
foreach ($ln in $fnLines) { $ln }
"outCnt=$outCnt"
'@
        $r = Invoke-PSChild ($preExp + $c)
        $h = ConvertFrom-ChildLines $r.Out
        (Test-ChildOk $r) -and $h['inCnt'] -eq '2' -and $h['silentCnt'] -eq '0' -and $h['outCnt'] -eq '0'
    }

    Add-Case 'export_desc_note_header_block' {
        $f4 = Join-Path $tmpRoot 'desc_note.txt'
        $p4 = "`$exp4 = " + (Quote-PS $f4) + "`n"
        $c = @'
New-Alias -Name dtalOnly1 -Value Get-Date -Description 'itemNote'
New-Alias -Name dtalOnly2 -Value Get-Process
Export-Alias -Path $exp4 -Name 'dtalOnly1' -Description 'fileLevelNote'
'ok'
'@
        $r = Invoke-PSChild ($p4 + $c)
        $lines = @(Get-Content -LiteralPath $f4)
        $hash = @($lines | Where-Object { $_.StartsWith('#') })
        $data = @($lines | Where-Object { -not $_.StartsWith('#') })
        $cImp = @'
Import-Alias -Path $exp4
"oneDef=$((Get-Alias dtalOnly1).Definition)"
"twoCnt=$(@(Get-Alias dtalOnly2 -ErrorAction SilentlyContinue).Count)"
"itemDesc=$((Get-Alias dtalOnly1).Description)"
'@
        $rImp = Invoke-PSChild ($p4 + $cImp)
        $hImp = ConvertFrom-ChildLines $rImp.Out
        (Test-ChildOk $r) -and (Test-ChildOk $rImp) -and $lines.Count -eq 7 -and $hash.Count -eq 6 -and
            $data.Count -eq 1 -and $data[0] -eq '"dtalOnly1","Get-Date","itemNote","None"' -and
            $hImp['oneDef'] -eq 'Get-Date' -and $hImp['twoCnt'] -eq '0' -and $hImp['itemDesc'] -eq 'itemNote'
    }

    Add-Case 'all_child_alias_tables_clean' {
        $mainCnt = @(Get-Alias -Name 'dtal*' -ErrorAction SilentlyContinue).Count
        $r = Invoke-PSChild '"childDtalCnt=" + @(Get-Alias -Name ''dtal*'' -ErrorAction SilentlyContinue).Count'
        $h = ConvertFrom-ChildLines $r.Out
        ($mainCnt -eq 0 -and (Test-ChildOk $r) -and $h['childDtalCnt'] -eq '0')
    }
} finally {
    Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
}

$tempClean = -not (Test-Path -LiteralPath $tmpRoot)
$mainClean = (@(Get-Alias -Name 'dtal*' -ErrorAction SilentlyContinue).Count -eq 0)
$badCount = @($results | Where-Object { $_.Ok -ne $true }).Count
if ($results.Count -ne 10 -or $badCount -ne 0 -or -not $tempClean -or -not $mainClean) {
    foreach ($r in $results) { if (-not $r.Ok) { [Console]::Error.WriteLine('FAILED_KEY=' + $r.Key) } }
    exit 1
}
foreach ($r in $results) { Write-Output ($r.Key + '=true') }
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
export_desc_opt_roundtrip=true
export_noclobber_fqid=true
append_repeats_hash_block=true
csv_naive_parse_pitfalls=true
import_conflict_first_stops=true
import_conflict_second_partial=true
as_script_format_and_use=true
import_scope_local_clean=true
export_desc_note_header_block=true
all_child_alias_tables_clean=true
```

前三条先把导出文件的写入模式与往返保真度讲清楚。`export_desc_opt_roundtrip=true` 用带描述文本和只读选项的两个别名生成导出文件：两条数据行精确是名称、目标、描述串、选项串四列引号文本（描述为空的位置是两双引号中间空串，有描述时是原文本）；交给全新子进程先用普通导入再加强制与 `-PassThru` 导入——普通不加透传时输出对象数为 `0`，加 `-PassThru` 返回 `2` 个 `AliasInfo` 对象，且导入后目标描述属性精确恢复为原描述文本、只读别名选项恢复为 `ReadOnly`（第三列描述和第四列选项都不是摆设，官方导入会完整还原）。`export_noclobber_fqid=true` 在独立文件上验证防覆盖开关：默认对已有路径再次导出（不加任何开关）会直接覆盖成功，不会报错；加 `-NoClobber` 时立即抛 FQID 首段为 `NoClobber` 的错误且原文件里两条数据行完好未动；随后不加 `Force` 只导其中一个别名也能覆盖写文件（最终数据行变一行）——默认 `Export-Alias` 本身就是覆盖写，需要保护已有文件就显式加 `-NoClobber`。`append_repeats_hash_block=true` 揭示 `-Append` 的真实写入内容：先对单个别名导出得 `5` 行文件（四行注释加一行数据），再追加导出另一个别名后文件变成 `10` 行——井号注释行从 `4` 涨到 `8`、数据行变 `2`，下标第五行（第二段开头）同样是井号注释行！也就是说 `-Append` 每次追加时会重新写一整段四行注释头再写新数据行，而不是只往末尾添一行裸数据；好在官方 `Import-Alias` 忽略任意位置的井号注释行，全新子进程读这份重复带注释头的文件依然干净恢复了两个别名目标。

第 4 条对比三种读 CSV 的方式，解释为什么不能随手用 `Import-Csv`。`csv_naive_parse_pitfalls=true` 对基础种子文件直接调 `Import-Csv`：返回对象数量为 `4`（而不是两条别名数据），且首个对象的第一个属性名以井号字符开头——注释头被当成了表格列定义；接着先过滤掉井号行再调 `ConvertFrom-Csv` 不给表头：第一行数据被自动当成属性名表头，结果只剩 `1` 个对象；最后同样过滤井号行但给 `ConvertFrom-Csv` 显式传入别名、定义、描述、选项四个表头名：得到 `2` 个对象，每个对象的名称列、目标列、选项列属性值都与预期数据逐字相等。结论：自己写检查脚本要解析导出文本就用第三种显式表头法，只是要在意别名恢复就交给官方导入命令。第 5、6 条是全篇最重要的生产避坑实证——`Import-Alias` 冲突中断是非原子的。`import_conflict_first_stops=true` 在子进程里预先把第一个别名名 `dtalX` 指向另一个命令（与导出文件第一数据行的目标冲突），第二个别名 `dtalY` 保持不存在，然后不加 `-Force` 执行导入：捕获 FQID 首段为 `AliasAlreadyExists`，`dtalX` 原目标未变仍是被预置的命令，`dtalY` 的存在计数为 `0`（第一行冲突后整个导入中止，后面行不再处理）。但把冲突挪到第二行结果就完全不同——`import_conflict_second_partial=true` 只预建第二个名字 `dtalY`（指向输出命令），让 `dtalX` 事先不存在：同样捕获到 `AliasAlreadyExists`，然而查询 `dtalX` 的目标发现它已经是文件里的日期命令（`xAfterErr` 为日期命令名）——第一行已经在报错之前成功写进会话了！同时 `dtalY` 仍是预置命令未被覆盖。此时在同一进程接着加 `-Force` 再导一次：导入顺利完成，两个别名都按文件内容对齐，`dtalY` 也变成文件目标，加 `-PassThru` 返回 `2` 个对象。所以导入冲突不是「要么全进要么不进」的事务，正式环境务必先预检。

第 7、8 条对比脚本格式导出与局部作用域导入。`as_script_format_and_use=true` 用 `-As Script` 导出两个默认描述、默认选项的别名：文件同样是 `6` 行、`4` 行井号头，后两行不是 CSV 而是小写 `set-alias` 开头的命令语句，首条数据命令行精确为带冒号连接引号参数的设置命令字符串（名称、目标、空描述、默认选项四个参数）。这份文件拿给 `Import-Alias` 读立即抛 `ImportAliasFileFormatError`、一个别名也没导入；换方式验证执行效果——在子进程先用 `&` 调用符执行该脚本文件，执行完查外层目标别名计数为 `0`（默认 `Local` 作用域别名随被调用脚本结束而销毁），再改用点源方式（点号加空格）执行同一脚本文件，别名立即在外层会话生效、查询目标恢复正确。第 8 条 `import_scope_local_clean=true` 则验证把 `Import-Alias` 的 `-Scope` 参数设为局部放进函数里：函数内查到两个刚导入的别名（计数 `2`），且不带 `-PassThru` 的导入赋值捕获输出数为 `0`；函数返回后外层通配查询这些别名计数为 `0`——试导入共享清单时用这招完全不脏手。

最后两条收尾验证 `-Description` 在导出端的含义与全场隔离清洁度。`export_desc_note_header_block=true` 用 `-Name` 精确指定一个别名并同时给导出命令传 `-Description` 文件说明文字：导出的文件总行数为 `7`（比同一名称无说明导出多两行注释）、井号注释行有 `6` 行而数据行只有 `1` 行——多出来的两行井号注释正是文件说明注释块（一行空井号分隔加一行说明文本），它根本没有把其他同名不同描述的别名筛进来或筛出去，纯粹是往文件头写人类可读说明。把这份带额外说明块的文件交给全新子进程 `Import-Alias`：只导入 `1` 个目标别名，另一个别名不存在，且导入后的别名自身描述属性仍是建别名时写的条目描述而非文件说明文字——文件级说明与别名级描述互不相干。收尾的 `all_child_alias_tables_clean=true` 同时检查主 PowerShell 进程与全新子进程的专属测试前缀别名数量：两边计数都是 `0`——全部测试别名都严格活在各自隔离子进程的生命周期里，没有一个是泄漏到主会话的。

## 注意事项与适用边界

- 常量别名与只读别名测试一律放在 `-EncodedCommand` 隔离子 PowerShell 进程中运行，子进程退出即销毁全部测试别名；切勿在当前交互终端或测试主进程里直接创建 `Constant` 别名。
- 本篇聚焦五个别名管理命令的参数与文件契约，不展开别名对函数或原生命令的优先级遮蔽规则；脚本里测试别名建议统一加专属前缀并在断言前用 `Where-Object` 过滤前缀，避免受机器内置别名差异影响。
- 给子 PowerShell 进程传临时文件路径时，用单引号字面量并把路径内单引号替换成两个单引号拼进代码前缀；同时给子进程设置进度偏好静默与 UTF-8 输出编码，避免首次模块加载的进度记录写进标准错误。
- 向用户团队分发共享别名清单时，默认不加 `-Force` 导入能第一时间暴露命名冲突并保护已有定义；但要注意冲突报错前已导入的条目不会自动撤回，正式导入前先在干净子进程做预检最稳妥。

