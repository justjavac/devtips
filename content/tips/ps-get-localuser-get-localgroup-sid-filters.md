---
title: 本地用户与本地组查询：SID 筛选与管道陷阱
slug: ps-get-localuser-get-localgroup-sid-filters
summary: 只读实测本地账户与组三件套参数集、知名 SID 定位与 SID 字符串管道误绑陷阱。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-08-11'
publishedAt: '2026-08-11'
tags:
- powershell
- windows
- sid
- sam
- security
---

用只读方式实测 Windows PowerShell 5.1 本地账户查询三件套 Get-LocalUser、Get-LocalGroup 与 Get-LocalGroupMember 的参数集、SID 过滤、通配匹配与异常类型，并把管道传字符串 SID 时的误绑定陷阱做成可重复断言。

做 Windows 本地账户安全盘点或服务器基线核查时，最容易写出来的脆弱代码有两类。第一类是硬编码英文账户名和组名，比如直接查找 Administrator 或 Administrators；一旦碰上中文本地化系统组名变成中文，或者管理员把内置管理员账户改了名，脚本就会报找不到对象。第二类是自以为很聪明地把一批字符串 SID 收集到数组里直接往管道里一塞，期待 PowerShell 按 SID 查到账户——结果同一串 SID 用显式参数传能查到，放进管道却报用户不存在，让人误以为这批账户都被删了。本篇用真实只读调用把这两种误区背后的机制彻底拆开。

三件套全部来自内置模块 Microsoft.PowerShell.LocalAccounts，前两个命令各有 2 个参数集（默认 Default 集接收字符串名称数组，SecurityIdentifier 集接收 SecurityIdentifier 数组），而 Get-LocalGroupMember 有 3 个参数集：默认集的主参数叫 Name 且是必填字符串，Group 集的主参数叫 Group 且类型是 LocalGroup 对象，另有 SID 参数集；三个集还共享位置 1 的可选成员筛选参数 Member。参数元数据里 Name 和 SID 都支持按值管道输入，这正是字符串 SID 被默认集截胡的根源。

本篇所有脚本严格遵守只读边界：只调用上述三个 Get- 开头的查询命令与 Get-Command 元数据查询，绝不创建、修改、启用、禁用或删除任何本地账户与组，也不添加 Confirm 参数。所有测试断言都基于结构不变量、布尔类型、异常类型名、FullyQualifiedErrorId 首段以及跨语言稳定的知名 SID 尾缀（用户 500、管理员组 544、普通用户组 545），既不往标准输出打印真实账户名、完整 SID 或本地化中文组名，也不对依赖机器具体配置的字段硬编码真假。

## 操作与核心参数

下面这段核心演示脚本在进程内直接做五组只读检查，不创建任何临时文件也不启动子进程。它先用知名 RID 尾缀定位内置主体并确认唯一性，再用 SID 对象和 SID 字符串分别调显式参数查回同一账户，随后对比 Name 大小写变体与星号通配的计数关系。

第四组演示本篇最关键的反差：把 SID 字符串放进管道与用显式参数传同一个字符串的不同结局；最后一组用默认集 Name 与组对象管道两种方式枚举同一本地组的成员并核对成员字段完整性。中间值全部用变量接住，最终写入纯 LF 换行的固定标签行。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$users = @(Get-LocalUser -ErrorAction Stop)
$groups = @(Get-LocalGroup -ErrorAction Stop)
$r500 = @($users | Where-Object { $_.SID.Value.EndsWith('-500') })
$g544 = @($groups | Where-Object { $_.SID.Value.EndsWith('-544') })
$g545 = @($groups | Where-Object { $_.SID.Value.EndsWith('-545') })
if ($r500.Count -ne 1 -or $g544.Count -ne 1 -or $g545.Count -ne 1) { exit 1 }
$u = $r500[0]
$byObj = @(Get-LocalUser -SID $u.SID -ErrorAction Stop)
$byStr = @(Get-LocalUser -SID $u.SID.Value -ErrorAction Stop)
$sidOk = ($byObj.Count -eq 1 -and $byStr.Count -eq 1 -and $byObj[0].SID.Value -eq $u.SID.Value)
$up = @(Get-LocalUser -Name $u.Name.ToUpperInvariant() -ErrorAction SilentlyContinue).Count
$low = @(Get-LocalUser -Name $u.Name.ToLowerInvariant() -ErrorAction SilentlyContinue).Count
$star = @(Get-LocalUser -Name '*' -ErrorAction Stop).Count
$nameOk = ($up -eq 1 -and $low -eq 1 -and $star -eq $users.Count)
$pipeFq = 'NO_ERR'
try { $null = $u.SID.Value | Get-LocalUser -ErrorAction Stop } catch { $pipeFq = (($_.FullyQualifiedErrorId -split ',')[0]) }
$pipeOk = ($pipeFq -eq 'UserNotFound' -and $byStr.Count -eq 1)
$gObj = $g545[0]
$mName = @(Get-LocalGroupMember -Name $gObj.Name -ErrorAction Stop)
$mPipe = @($gObj | Get-LocalGroupMember -ErrorAction Stop)
$mOk = ($mName.Count -eq $mPipe.Count -and $mName.Count -ge 0)
foreach ($m in $mName) { if ($null -eq $m.SID -or $null -eq $m.Name) { $mOk = $false } }
if (-not ($sidOk -and $nameOk -and $pipeOk -and $mOk)) { exit 1 }
$outLines = @(
    ('sid_rid_and_lookup_ok=' + $sidOk),
    ('name_case_and_wildcard_ok=' + $nameOk),
    ('pipe_sid_str_misroutes_to_name=' + ($pipeFq -eq 'UserNotFound')),
    ('explicit_sid_string_count=' + $byStr.Count),
    ('group_member_pipe_and_name_same=' + ($mName.Count -eq $mPipe.Count))
)
$lf = [string][char]10
[Console]::Out.Write(($outLines -join $lf) + $lf)
```

| 实测绑定与行为要点 | 所属参数集与元数据 | 实测绑定与行为要点 |
|---|---|---|
| Get-LocalUser 的 Name 参数 | 位于默认集 `Default`，位置 0，类型 `String[]`，非必填，按值与按属性名管道绑定均为 True。 | 支持位置直写、不区分大小写与 `*` 通配；与 `-SID` 分属不同集，同传报参数集歧义。 |
| Get-LocalUser 的 SID 参数 | 位于 `SecurityIdentifier` 集，位置 0，类型 `SecurityIdentifier[]`，非必填，支持两种管道绑定。 | 显式 `-SID` 传 SID 字符串会自动转成 SID 对象查到账户；但字符串直接进管道会误走默认集 Name。 |
| Get-LocalGroup 的 Name 参数 | 位于默认集 `Default`，位置 0，类型 `String[]`，非必填，`ValueFromPipeline` 为 True。 | 组名精确匹配不区分大小写、支持 `*` 通配与位置直写；查不存在组名抛 `GroupNotFoundException`。 |
| Get-LocalGroup 的 SID 参数 | 位于 `SecurityIdentifier` 集，位置 0，类型 `SecurityIdentifier[]`，支持对象或字符串显式传入。 | 传 `SecurityIdentifier` 对象或 SID 字符串均返回对应组；跨语言定位内置组推荐按 SID 尾缀筛选。 |
| Get-LocalGroupMember 的 Name | 默认集 `Default` 的主参数，位置 0，类型为 `String` 标量，**必填**（Mandatory 为 True）。 | 接收字符串组名；不给任何组标识参数直接调用会触发必填参数提示，自动化脚本必须显式带上。 |
| Get-LocalGroupMember 的 Group | 位于 `Group` 集（非默认集），位置 0，类型为 `LocalGroup` 对象，必填且 `vfp` 为 True。 | 既可直接收组对象，实测传字符串组名也会自动转换成功；管道传 `LocalGroup` 对象同样正常。 |
| Get-LocalGroupMember 的 SID | 位于 `SecurityIdentifier` 集，位置 0，参数类型为标量 `SecurityIdentifier`（Name 不带 `[]` 后缀），必填。 | 显式传组 SID 对象或 SID 字符串均能枚举该组成员，返回成员数与按组名查询一致。 |
| Get-LocalGroupMember 的 Member | 三个参数集共享的可选参数，位置 1，类型 `String`，`vfp` 与 `vpbn` 均为 False，位置 1 可省参名跟在后面。 | 用于在指定组内按成员名筛选；实测找不到匹配成员名时抛 `PrincipalNotFoundException` 而非空列表。 |

## 跨语言服务器的本地账户与组成员只读盘点

你负责给一批混合中英文 Windows Server 机器写基线盘点脚本，要求不修改任何账户状态、不需要交互确认、输出结构统一的 CSV 汇总：列出内置管理员账户是否被改名或禁用、内置管理员组和普通用户组里各有哪些成员、以及是否存在长期未登录或密码永不过期的账户。目标机器的界面语言与内置账户改名情况事先都未知。

落地的第一步是按知名 SID 相对标识符而不是名称锁定内置主体：先调只读的 Get-LocalUser 与 Get-LocalGroup 全量取出本地主体，在内存里用 SID 字符串尾缀分别筛出以 -500、-544、-545 结尾的条目，各确认恰好只有一条后，后续要按 SID 精确回查时统一用显式参数写法，即把 SID 字符串传给显式 `-SID` 参数，或者用 ForEach-Object 把字符串显式构造成 `System.Security.Principal.SecurityIdentifier` 对象再传入管道。千万不要图省事把导出的 SID 字符串列表直接接竖线管道，否则所有 SID 都会被当成用户名查找，引发一连串用户未找到的误报。

第二步盘点账户安全字段时使用返回对象自带的属性做相对判断：Enabled 本身就是布尔值可直接进条件判断，PasswordRequired、PasswordExpires、PasswordLastSet、LastLogon 等属性反映密码与登录元数据（其中日期类字段在未设置时可能为空，比较前要先判空，不要对空值直接调日期方法）。筛组成员时，把筛出的组对象直接沿管道交给 Get-LocalGroupMember 是最顺畅的写法，因为管道里流的是 LocalGroup 类型对象会自然绑定到 Group 参数；若要兼容外部只给出组名或组 SID 字符串的输入，分别写显式 `-Name` 或 `-SID` 调用。整个盘点过程对外层每个查询加合适的 ErrorAction 与容错捕获，单个组异常时不中断整份报告。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$script:passKeys = New-Object System.Collections.Generic.List[string]
$script:failMsgs = New-Object System.Collections.Generic.List[string]

function Add-Check([string]$Key, [bool]$Ok, [string]$Detail) {
    if ($Ok) { $script:passKeys.Add($Key) } else { $script:failMsgs.Add($Key + ' | ' + $Detail) }
}

function Get-PAttr($pi) {
    return @($pi.Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] })[0]
}

function Get-SetParam($cmd, [string]$setName, [string]$pName) {
    $set = $cmd.ParameterSets | Where-Object { $_.Name -eq $setName } | Select-Object -First 1
    return $set.Parameters | Where-Object { $_.Name -eq $pName } | Select-Object -First 1
}

function Get-CaughtFqid([scriptblock]$ScriptBlock) {
    try { $null = & $ScriptBlock; return 'NO_ERR' }
    catch { return ($_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0])) }
}

try {
    $uCmd = Get-Command Get-LocalUser -ErrorAction Stop
    $gCmd = Get-Command Get-LocalGroup -ErrorAction Stop
    $mCmd = Get-Command Get-LocalGroupMember -ErrorAction Stop

    $modOk = ($uCmd.CommandType.ToString() -eq 'Cmdlet') -and ($gCmd.CommandType.ToString() -eq 'Cmdlet') -and ($mCmd.CommandType.ToString() -eq 'Cmdlet')
    $modOk = $modOk -and ($uCmd.ModuleName -eq 'Microsoft.PowerShell.LocalAccounts') -and ($gCmd.ModuleName -eq 'Microsoft.PowerShell.LocalAccounts') -and ($mCmd.ModuleName -eq 'Microsoft.PowerShell.LocalAccounts')
    $cntOk = (@($uCmd.ParameterSets).Count -eq 2) -and (@($gCmd.ParameterSets).Count -eq 2) -and (@($mCmd.ParameterSets).Count -eq 3)
    $defOk = ($uCmd.DefaultParameterSet -eq 'Default') -and ($gCmd.DefaultParameterSet -eq 'Default') -and ($mCmd.DefaultParameterSet -eq 'Default')
    Add-Check 'module_and_paramset_counts_ok' ($modOk -and $cntOk -and $defOk) 'module or paramset count mismatch'

    $uNamePi = Get-SetParam $uCmd 'Default' 'Name'
    $uNamePa = Get-PAttr $uNamePi
    $uSidPi = Get-SetParam $uCmd 'SecurityIdentifier' 'SID'
    $uSidPa = Get-PAttr $uSidPi
    $uMetaOk = ($uNamePi.Position -eq 0) -and ($uNamePi.ParameterType.Name -eq 'String[]') -and (-not $uNamePa.Mandatory) -and $uNamePa.ValueFromPipeline -and $uNamePa.ValueFromPipelineByPropertyName
    $uMetaOk = $uMetaOk -and ($uSidPi.Position -eq 0) -and ($uSidPi.ParameterType.Name -eq 'SecurityIdentifier[]') -and (-not $uSidPa.Mandatory) -and $uSidPa.ValueFromPipeline -and $uSidPa.ValueFromPipelineByPropertyName

    $mNamePi = Get-SetParam $mCmd 'Default' 'Name'
    $mNamePa = Get-PAttr $mNamePi
    $mMemPi = Get-SetParam $mCmd 'Default' 'Member'
    $mMemPa = Get-PAttr $mMemPi
    $mGrpPi = Get-SetParam $mCmd 'Group' 'Group'
    $mGrpPa = Get-PAttr $mGrpPi
    $mSidPi = Get-SetParam $mCmd 'SecurityIdentifier' 'SID'
    $mSidPa = Get-PAttr $mSidPi
    $mMetaOk = ($mNamePi.Position -eq 0) -and $mNamePa.Mandatory -and ($mNamePi.ParameterType.Name -eq 'String')
    $mMetaOk = $mMetaOk -and ($mMemPi.Position -eq 1) -and (-not $mMemPa.Mandatory) -and (-not $mMemPa.ValueFromPipeline) -and (-not $mMemPa.ValueFromPipelineByPropertyName) -and ($mMemPi.ParameterType.Name -eq 'String')
    $mMetaOk = $mMetaOk -and ($mGrpPi.Position -eq 0) -and $mGrpPa.Mandatory -and ($mGrpPi.ParameterType.Name -eq 'LocalGroup') -and $mGrpPa.ValueFromPipeline
    $mMetaOk = $mMetaOk -and ($mSidPi.Position -eq 0) -and $mSidPa.Mandatory -and ($mSidPi.ParameterType.Name -eq 'SecurityIdentifier')
    Add-Check 'paramset_types_positions_ok' ($uMetaOk -and $mMetaOk) 'parameter metadata mismatch'

    $users = @(Get-LocalUser -ErrorAction Stop)
    $uInv = $users.Count -gt 0
    foreach ($u in $users) {
        $oneOk = ($u.GetType().FullName -eq 'Microsoft.PowerShell.Commands.LocalUser') -and ($u.Name -is [string]) -and ($u.Name.Length -gt 0)
        $oneOk = $oneOk -and ($u.Enabled -is [bool]) -and ($null -ne $u.SID) -and ($u.SID.Value -like 'S-1-5-*')
        $oneOk = $oneOk -and ($null -ne $u.PrincipalSource) -and ($u.PrincipalSource.GetType().Name -eq 'PrincipalSource')
        if (-not $oneOk) { $uInv = $false }
    }
    $uProps = @($users[0].PSObject.Properties.Name | Where-Object { $_ -notlike 'PS*' })
    $wantU = @('AccountExpires','Description','Enabled','FullName','PasswordChangeableDate','PasswordExpires','UserMayChangePassword','PasswordRequired','PasswordLastSet','LastLogon','Name','SID','PrincipalSource','ObjectClass')
    $uPropOk = ($uProps.Count -eq 14)
    foreach ($p in $wantU) { if ($uProps -notcontains $p) { $uPropOk = $false } }
    Add-Check 'user_invariants_props_ok' ($uInv -and $uPropOk) 'user invariants or props failed'

    $r500 = @($users | Where-Object { $_.SID.Value.EndsWith('-500') })
    $u = $r500[0]
    $byObj = @(Get-LocalUser -SID $u.SID -ErrorAction Stop)
    $byStr = @(Get-LocalUser -SID $u.SID.Value -ErrorAction Stop)
    $sidQ = ($r500.Count -eq 1) -and ($byObj.Count -eq 1) -and ($byStr.Count -eq 1)
    $sidQ = $sidQ -and ($byObj[0].Name -eq $u.Name) -and ($byStr[0].Name -eq $u.Name)
    Add-Check 'rid500_sid_obj_str_lookup_ok' $sidQ 'rid500 or sid lookup failed'

    $posU = @(Get-LocalUser $u.Name -ErrorAction Stop)
    $upU = @(Get-LocalUser -Name $u.Name.ToUpperInvariant() -ErrorAction SilentlyContinue)
    $lowU = @(Get-LocalUser -Name $u.Name.ToLowerInvariant() -ErrorAction SilentlyContinue)
    $exU = @(Get-LocalUser -Name $u.Name -ErrorAction Stop)
    $nameQ = ($posU.Count -eq 1) -and ($posU[0].Name -eq $u.Name) -and ($upU.Count -eq 1) -and ($lowU.Count -eq 1)
    $nameQ = $nameQ -and ($exU.Count -eq 1) -and ($exU[0].SID.Value -eq $u.SID.Value)
    Add-Check 'name_case_positional_exact_ok' $nameQ 'name case or positional failed'

    $uStar = @(Get-LocalUser -Name '*' -ErrorAction Stop)
    $pat = $users[0].Name.Substring(0, 1) + '*'
    $patRes = @(Get-LocalUser -Name $pat -ErrorAction Stop)
    $patLike = $true
    foreach ($x in $patRes) { if ($x.Name -notlike $pat) { $patLike = $false } }
    $patHasFirst = [bool]($patRes | Where-Object { $_.SID.Value -eq $users[0].SID.Value })
    $wildOk = ($uStar.Count -eq $users.Count) -and ($patRes.Count -ge 1) -and $patLike -and $patHasFirst
    Add-Check 'name_wildcard_matching_ok' $wildOk 'wildcard matching failed'

    $groups = @(Get-LocalGroup -ErrorAction Stop)
    $gInv = $groups.Count -gt 0
    foreach ($g in $groups) {
        $gOne = ($g.GetType().FullName -eq 'Microsoft.PowerShell.Commands.LocalGroup') -and ($g.Name -is [string]) -and ($g.Name.Length -gt 0)
        $gOne = $gOne -and ($null -ne $g.SID) -and ($g.SID.Value -like 'S-1-5-*')
        if (-not $gOne) { $gInv = $false }
    }
    $gProps = @($groups[0].PSObject.Properties.Name | Where-Object { $_ -notlike 'PS*' })
    $gPropOk = ($gProps.Count -eq 5) -and ($gProps -notcontains 'Enabled') -and ($gProps -notcontains 'FullName')
    foreach ($p in @('Description','Name','SID','PrincipalSource','ObjectClass')) { if ($gProps -notcontains $p) { $gPropOk = $false } }
    $admG = @($groups | Where-Object { $_.SID.Value.EndsWith('-544') })
    $usrG = @($groups | Where-Object { $_.SID.Value.EndsWith('-545') })
    $gRidOk = ($admG.Count -eq 1) -and ($usrG.Count -eq 1)
    Add-Check 'group_invariants_rids_ok' ($gInv -and $gPropOk -and $gRidOk) 'group invariants or rid failed'

    $ag = $admG[0]
    $gByObj = @(Get-LocalGroup -SID $ag.SID -ErrorAction Stop)
    $gByStr = @(Get-LocalGroup -SID $ag.SID.Value -ErrorAction Stop)
    $gEx = @(Get-LocalGroup -Name $ag.Name -ErrorAction Stop)
    $gPos = @(Get-LocalGroup $ag.Name -ErrorAction Stop)
    $gStar = @(Get-LocalGroup -Name '*' -ErrorAction Stop)
    $gQ = ($gByObj.Count -eq 1) -and ($gByStr.Count -eq 1) -and ($gEx.Count -eq 1) -and ($gPos.Count -eq 1)
    $gQ = $gQ -and ($gByObj[0].Name -eq $ag.Name) -and ($gEx[0].SID.Value -eq $ag.SID.Value) -and ($gPos[0].SID.Value -eq $ag.SID.Value)
    $gQ = $gQ -and ($gStar.Count -eq $groups.Count)
    Add-Check 'group_sid_name_star_lookup_ok' $gQ 'group lookup checks failed'

    $fqU = Get-CaughtFqid { Get-LocalUser -Name $u.Name -SID $u.SID -ErrorAction Stop }
    $fqM = Get-CaughtFqid { Get-LocalGroupMember -Name $usrG[0].Name -Group $usrG[0] -ErrorAction Stop }
    $fqOk = ($fqU -eq 'ParameterBindingException:AmbiguousParameterSet') -and ($fqM -eq 'ParameterBindingException:AmbiguousParameterSet')
    Add-Check 'cross_set_ambiguous_param_ok' $fqOk ('unexpected fqid ' + $fqU + ' ' + $fqM)

    $gmName = @(Get-LocalGroupMember -Name $usrG[0].Name -ErrorAction Stop)
    $gmGroupStr = @(Get-LocalGroupMember -Group $usrG[0].Name -ErrorAction Stop)
    $gmPipeObj = @($usrG[0] | Get-LocalGroupMember -ErrorAction Stop)
    $gmNameOk = ($gmName.Count -ge 0) -and ($gmGroupStr.Count -eq $gmName.Count) -and ($gmPipeObj.Count -eq $gmName.Count)
    $gmFields = $true
    foreach ($m in $gmName) { if (($null -eq $m.Name) -or ($null -eq $m.SID)) { $gmFields = $false } }
    Add-Check 'group_member_three_modes_ok' ($gmNameOk -and $gmFields) 'group member query modes failed'
} catch {
    $script:failMsgs.Add('OUTER ' + $_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0]))
}

if ($script:passKeys.Count -ne 10 -or $script:failMsgs.Count -gt 0) {
    foreach ($m in $script:failMsgs) { [Console]::Error.WriteLine($m) }
    [Console]::Error.WriteLine('passed count=' + $script:passKeys.Count)
    exit 1
}
foreach ($k in $script:passKeys) { Write-Output ($k + '=true') }
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
module_and_paramset_counts_ok=true
paramset_types_positions_ok=true
user_invariants_props_ok=true
rid500_sid_obj_str_lookup_ok=true
name_case_positional_exact_ok=true
name_wildcard_matching_ok=true
group_invariants_rids_ok=true
group_sid_name_star_lookup_ok=true
cross_set_ambiguous_param_ok=true
group_member_three_modes_ok=true
```

![本地用户与本地组查询：SID 筛选与管道陷阱 终端实测输出截图](/images/ps-get-localuser-get-localgroup-sid-filters-output.png)

基础脚本十项检查全部围绕元数据与只读结构不变量展开。`module_and_paramset_counts_ok=true` 确认三个命令的 `CommandType` 都是 `Cmdlet`，所属模块名全部是 `Microsoft.PowerShell.LocalAccounts`；Get-LocalUser 和 Get-LocalGroup 各有 2 个参数集、Get-LocalGroupMember 有 3 个参数集，三者的默认参数集名称都叫 `Default`。默认集名称 Default 在后面管道路由优先级判断里会直接用到。

`paramset_types_positions_ok=true` 核对了参数元数据里的硬指标。Get-LocalUser 默认集的 Name 参数位置为 0、`ParameterType.Name` 是 `String[]`、Mandatory 为 False、按值管道（`ValueFromPipeline`）与按属性名管道（`ValueFromPipelineByPropertyName`）都为 True；SecurityIdentifier 集的 SID 参数同样是位置 0、`SecurityIdentifier[]` 类型、两个管道标志都为 True。Get-LocalGroupMember 这边差异明显：默认集 Name 位置 0 但 Mandatory 为 True、类型是标量 `String`；Member 在位置 1、非必填、`String` 类型且两个管道绑定标志都为 False；Group 集里的 Group 参数位置 0、必填、类型名精确为 `LocalGroup`；SecurityIdentifier 集里的 SID 参数 `ParameterType.Name` 显示为 `SecurityIdentifier`（注意这里不带数组的 `[]` 后缀，而参数全名 `ParameterType.FullName` 是 `System.Security.Principal.SecurityIdentifier`）。

`user_invariants_props_ok=true` 验证了本机全部本地用户对象的稳定结构：所有元素类型全名都是 `Microsoft.PowerShell.Commands.LocalUser`，Name 是非空字符串，Enabled 的值类型直接就是 `[bool]` 布尔值（判断启用状态写条件判断即可，不要和字符串比较），SID 对象非空且 `.SID.Value` 字符串以 `S-1-5-` 前缀开头（也可用通配匹配 `S-1-5-*`）。用户对象的非 PS 前缀业务属性精确为 14 个，覆盖 AccountExpires、Description、Enabled、FullName、PasswordChangeableDate、PasswordExpires、UserMayChangePassword、PasswordRequired、PasswordLastSet、LastLogon、Name、SID、PrincipalSource、ObjectClass 这一整组审计常用字段。

知名 RID 定位由 `rid500_sid_obj_str_lookup_ok=true` 和 `group_invariants_rids_ok=true` 两组验证。本机 SID 尾缀 `-500` 的本地用户恰好 1 个，把它分别用 `.SID`（SecurityIdentifier 对象）和 `.SID.Value`（字符串）传给显式 `-SID` 参数，都返回 1 项且 Name 与原账户一致——证明显式 `-SID` 槽位对字符串有自动类型转换能力。组侧同样确认本机以 `-544`（内置管理员组）和 `-545`（内置普通用户组）结尾的组各恰好 1 个；组对象非 PS 属性精确是 5 个（Description、Name、SID、PrincipalSource、ObjectClass），属性列表里**既没有用户对象上的 `Enabled` 属性，也没有 `FullName` 属性**。组名在中文系统可能是非 ASCII 文本，跨语言定位按 RID 尾缀最稳。

名称查询与通配行为由 `name_case_positional_exact_ok=true`、`name_wildcard_matching_ok=true` 与 `group_sid_name_star_lookup_ok=true` 共同覆盖。用户 Name 是位置 0 参数，所以省略参数名直接写 `Get-LocalUser` 加位置参数（即位置绑定调用）能精确返回该 1 个用户；把同一用户名分别转成全大写和全小写后用 `-Name` 查询（配 `-ErrorAction SilentlyContinue`），两种大小写变体都返回 1 项，说明 `-Name` 精确匹配不区分大小写。传入 `*` 通配时返回用户数量与不带参数全量查询完全相等；取第一个用户名首字符拼上 `*` 组成前缀模式后，返回数量大于等于 1、所有返回对象的 Name 都满足 `-like` 通配规则匹配且列表包含首个目标用户。组侧也验证了按 SID 对象、SID 字符串、精确组名、位置组名查询都得到 1 项一致结果，以及 `*` 通配组数等于全部组数。

参数集冲突检查 `cross_set_ambiguous_param_ok=true` 一次测了两组互斥参数：给 Get-LocalUser 同时传 `-Name` 和 `-SID`，以及给 Get-LocalGroupMember 同时传 `-Name` 和 `-Group`（配 `-ErrorAction Stop`），捕获到的异常类型名都精确是 `ParameterBindingException`，FullyQualifiedErrorId 按逗号切分后的首段都精确是 `AmbiguousParameterSet`。引擎面对两组专属参数无法选定唯一参数集才报歧义；修复必须从调用结构上二选一，别去猜参数优先级。

最后一项 `group_member_three_modes_ok=true` 验证 Get-LocalGroupMember 三种常用调用姿势在本机内置普通用户组上都成功且相互一致：用默认集 `-Name` 传字符串组名查、用 `Group` 参数集 `-Group` 直接传字符串组名（由参数绑定器自动转成 `LocalGroup` 对象）、以及把 `Get-LocalGroup` 输出的组对象直接经管道送进 `Get-LocalGroupMember`，三者返回的成员数量相等，且每个返回成员对象的 Name 和 SID 属性都非空。三种写法结果一致，日常流式盘点优先选组对象管道写法。

## 常见报错与排查对照

本地账户与组查询报错里，参数绑定类错误和 SAM 查无对象类错误最容易被混为一谈。下表按本机实测捕获到的异常类型与 FQID 首段整理常见现象，帮助你区分到底是参数传错槽位还是系统里确实没有该主体。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `UserNotFoundException`（管道传 SID 字符串） | 字符串 SID 经管道按值绑定到默认集 `String` 类型的 Name 参数，被当成用户名查找。 | 改用显式 `-SID` 传字符串，或先用 ForEach-Object 转成 `SecurityIdentifier` 对象再进管道。 |
| `AmbiguousParameterSet` 参数集歧义 | 同时传了分属不同集的参数组合，如 `-Name` 与 `-SID`，或 `-Name` 与 `-Group`。 | 拆成两次独立调用，每次只使用某一个参数集内的主参数，确保参数集唯一确定。 |
| `UserNotFoundException` FQID `UserNotFound` | 按 `-Name` 或按格式合法但本机不存在的 `-SID` 查询，SAM 中查无此账户。 | 判断存在性用 `@(Get-LocalUser ... -ErrorAction SilentlyContinue).Count -gt 0` 避免异常外抛。 |
| `GroupNotFoundException` FQID `GroupNotFound` | Get-LocalGroup 或 Get-LocalGroupMember 按 `-Name` 查了不存在的组名。 | 组的异常类名是 Group 开头，与用户 User 开头成对区分；可按 FQID 首段统一捕获分支处理。 |
| `PrincipalNotFoundException`（`-Member` 筛选） | 给 `-Member` 传了组内匹配不到的成员名，失败时直接抛异常。 | 用 try/catch 配 `-ErrorAction Stop` 接住 `PrincipalNotFound`，或先取全量成员再按 SID 过滤。 |
| `Get-LocalUser -FullName` 参数绑定失败 | `FullName` 只是用户输出对象的属性，命令参数列表里根本没有这个参数。 | 改为先取回对象再按属性过滤，例如用 `Where-Object` 对 `FullName` 属性做 `-like` 匹配。 |
| 跨语言系统按硬编码英文组名查不到内置组 | 中文本地化系统的内置组显示名可能是非 ASCII 本地化文本，硬编码英文名失配。 | 按固定 SID 尾缀 `-544` 或 `-545` 筛选定位内置组，再用其 `.SID` 做精确回查与成员枚举。 |
| 只读盘点误加确认或调用修改命令 | 误传 `-Confirm` 或误调 `New-LocalUser`、`Disable-LocalUser` 等写入类 cmdlet。 | 只读三件套本来无确认提示，脚本中严禁混入任何 New/Set/Remove/Enable/Disable 类命令。 |

## 进阶对照：管道绑定路由、异常 FQID 与成员筛选

进阶脚本集中验证参数绑定器在管道按值输入时的选择逻辑，以及各类「查无此对象」场景的精确异常类型与 FullyQualifiedErrorId。核心看点是同一个 SID 字符串在「显式 `-SID` 传参」「转成 SID 对象后管道」「原样字符串直接管道」三条路径下的三种不同表现。

此外脚本还核对 `-FullName` 在参数表与属性表中的有无差异、`-Member` 筛选失败时的主体未找到异常、用户与组 PrincipalSource 枚举差异，以及 Get-LocalGroupMember 的 SID 参数集类型与计数一致性。全程只读，所有错误都在 try/catch 内收敛为纯 ASCII 标识比较。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$script:passKeys = New-Object System.Collections.Generic.List[string]
$script:failMsgs = New-Object System.Collections.Generic.List[string]

function Add-Check([string]$Key, [bool]$Ok, [string]$Detail) {
    if ($Ok) { $script:passKeys.Add($Key) } else { $script:failMsgs.Add($Key + ' | ' + $Detail) }
}

function Get-PAttr($pi) {
    return @($pi.Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] })[0]
}

function Get-CaughtFqid([scriptblock]$ScriptBlock) {
    try { $null = & $ScriptBlock; return 'NO_ERR' }
    catch { return ($_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0])) }
}

try {
    $u = @(Get-LocalUser | Where-Object { $_.SID.Value.EndsWith('-500') })[0]
    $admG = @(Get-LocalGroup | Where-Object { $_.SID.Value.EndsWith('-544') })[0]
    $usrG = @(Get-LocalGroup | Where-Object { $_.SID.Value.EndsWith('-545') })[0]

    $pn = @($u.Name | Get-LocalUser -ErrorAction Stop)
    $pnOk = ($pn.Count -eq 1) -and ($pn[0].SID.Value -eq $u.SID.Value)
    Add-Check 'pipe_name_string_binds_name_ok' $pnOk 'name string pipe mismatch'

    $po = @($u.SID | Get-LocalUser -ErrorAction Stop)
    $poOk = ($po.Count -eq 1) -and ($po[0].SID.Value -eq $u.SID.Value)
    Add-Check 'pipe_sid_object_binds_sid_ok' $poOk 'sid object pipe mismatch'

    $fqPipeStr = Get-CaughtFqid { $u.SID.Value | Get-LocalUser -ErrorAction Stop }
    Add-Check 'pipe_sid_string_misroutes_name_ok' ($fqPipeStr -eq 'UserNotFoundException:UserNotFound') ('got ' + $fqPipeStr)

    $exStr = @(Get-LocalUser -SID $u.SID.Value -ErrorAction Stop)
    $convPipe = @($u.SID.Value | ForEach-Object { [System.Security.Principal.SecurityIdentifier]$_ } | Get-LocalUser -ErrorAction Stop)
    $convOk = ($exStr.Count -eq 1) -and ($exStr[0].Name -eq $u.Name) -and ($convPipe.Count -eq 1) -and ($convPipe[0].Name -eq $u.Name)
    Add-Check 'sid_str_explicit_and_cast_pipe_ok' $convOk 'explicit sid string or cast pipe failed'

    $missName = 'no_such_local_user_zz_987654321'
    $missSid = 'S-1-5-21-111111111-222222222-333333333-987654'
    $fqMn = Get-CaughtFqid { Get-LocalUser -Name $missName -ErrorAction Stop }
    $fqMs = Get-CaughtFqid { Get-LocalUser -SID $missSid -ErrorAction Stop }
    $silentN = @(Get-LocalUser -Name $missName -ErrorAction SilentlyContinue).Count
    $missUOk = ($fqMn -eq 'UserNotFoundException:UserNotFound') -and ($fqMs -eq 'UserNotFoundException:UserNotFound') -and ($silentN -eq 0)
    Add-Check 'user_missing_name_sid_fqid_ok' $missUOk ('got ' + $fqMn + ' ' + $fqMs)

    $fqGm = Get-CaughtFqid { Get-LocalGroup -Name 'no_such_local_group_zz_123456789' -ErrorAction Stop }
    $fqGcm = Get-CaughtFqid { Get-LocalGroupMember -Name 'no_such_group_zz_998877' -ErrorAction Stop }
    $gMissOk = ($fqGm -eq 'GroupNotFoundException:GroupNotFound') -and ($fqGcm -eq 'GroupNotFoundException:GroupNotFound')
    Add-Check 'group_missing_group_fqid_ok' $gMissOk ('got ' + $fqGm + ' ' + $fqGcm)

    $uCmd = Get-Command Get-LocalUser -ErrorAction Stop
    $gCmd = Get-Command Get-LocalGroup -ErrorAction Stop
    $hasUFull = $uCmd.Parameters.ContainsKey('FullName')
    $hasGFull = $gCmd.Parameters.ContainsKey('FullName')
    $uFullProp = $null -ne $u.PSObject.Properties['FullName']
    $gFullProp = $null -ne $admG.PSObject.Properties['FullName']
    $fullOk = (-not $hasUFull) -and (-not $hasGFull) -and $uFullProp -and (-not $gFullProp)
    Add-Check 'fullname_param_vs_prop_split_ok' $fullOk 'fullname param or prop mismatch'

    $fqMemN = Get-CaughtFqid { Get-LocalGroupMember -Name $usrG.Name -Member 'zz_no_such_member_abc_987654' -ErrorAction Stop }
    $fqMemG = Get-CaughtFqid { Get-LocalGroupMember -Group $usrG -Member 'zz_no_such_member_abc_987654' -ErrorAction Stop }
    $memOk = ($fqMemN -eq 'PrincipalNotFoundException:PrincipalNotFound') -and ($fqMemG -eq 'PrincipalNotFoundException:PrincipalNotFound')
    Add-Check 'gcm_member_filter_missing_fqid_ok' $memOk ('got ' + $fqMemN + ' ' + $fqMemG)

    $users = @(Get-LocalUser -ErrorAction Stop)
    $psEnumOk = $users.Count -gt 0
    foreach ($x in $users) {
        $et = $x.PrincipalSource.GetType()
        $oneEnum = ($et.Name -eq 'PrincipalSource') -and [Enum]::IsDefined($et, $x.PrincipalSource)
        if (-not $oneEnum) { $psEnumOk = $false }
    }
    $gPsLocal = $true
    foreach ($gg in @(Get-LocalGroup -ErrorAction Stop)) { if ($gg.PrincipalSource.ToString() -ne 'Local') { $gPsLocal = $false } }
    Add-Check 'principal_source_enum_rules_ok' ($psEnumOk -and $gPsLocal) 'principal source enum check failed'

    $mBySidObj = @(Get-LocalGroupMember -SID $admG.SID -ErrorAction Stop)
    $mBySidStr = @(Get-LocalGroupMember -SID $admG.SID.Value -ErrorAction Stop)
    $mByName = @(Get-LocalGroupMember -Name $admG.Name -ErrorAction Stop)
    $mCmd = Get-Command Get-LocalGroupMember -ErrorAction Stop
    $mSidSet = $mCmd.ParameterSets | Where-Object { $_.Name -eq 'SecurityIdentifier' } | Select-Object -First 1
    $mSidPi = $mSidSet.Parameters | Where-Object { $_.Name -eq 'SID' } | Select-Object -First 1
    $mSidPa = Get-PAttr $mSidPi
    $mSidMetaOk = ($mSidPi.ParameterType.FullName -eq 'System.Security.Principal.SecurityIdentifier') -and ($mSidPi.Position -eq 0) -and $mSidPa.Mandatory -and $mSidPa.ValueFromPipeline
    $mSidCntOk = ($mBySidObj.Count -eq $mByName.Count) -and ($mBySidStr.Count -eq $mByName.Count) -and ($mBySidObj.Count -ge 0)
    Add-Check 'gcm_sid_set_lookup_meta_ok' ($mSidMetaOk -and $mSidCntOk) 'gcm sid set lookup or meta failed'
} catch {
    $script:failMsgs.Add('OUTER ' + $_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0]))
}

if ($script:passKeys.Count -ne 10 -or $script:failMsgs.Count -gt 0) {
    foreach ($m in $script:failMsgs) { [Console]::Error.WriteLine($m) }
    [Console]::Error.WriteLine('passed count=' + $script:passKeys.Count)
    exit 1
}
foreach ($k in $script:passKeys) { Write-Output ($k + '=true') }
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
pipe_name_string_binds_name_ok=true
pipe_sid_object_binds_sid_ok=true
pipe_sid_string_misroutes_name_ok=true
sid_str_explicit_and_cast_pipe_ok=true
user_missing_name_sid_fqid_ok=true
group_missing_group_fqid_ok=true
fullname_param_vs_prop_split_ok=true
gcm_member_filter_missing_fqid_ok=true
principal_source_enum_rules_ok=true
gcm_sid_set_lookup_meta_ok=true
```

前三项加第四项构成了一组严丝合缝的管道绑定对照实验，也是本篇最核心的反直觉实测。`pipe_name_string_binds_name_ok=true` 把用户名字符串放进管道传给 `Get-LocalUser`（配 `-ErrorAction Stop`），正常返回 1 项且 SID 与原账户一致。`pipe_sid_object_binds_sid_ok=true` 把该账户的 `.SID` 属性（类型为 `System.Security.Principal.SecurityIdentifier` 的对象，不是字符串）放进同一个管道，同样正常返回 1 项且 SID 一致。但当输入换成 `.SID.Value`（内容一模一样的字符串形式）时，`pipe_sid_string_misroutes_name_ok=true` 实测捕获到的却是 `UserNotFoundException` 且 FQID 首段为 `UserNotFound`。原理是：两个参数集的 Name 和 SID 都标了按值管道绑定，管道绑定器拿到一个 `string` 输入时，默认参数集 Default 的 Name 参数本身就是 `String` 类型（零转换直接匹配）且占据默认集优先位置，于是字符串 SID 被路由成用户名去查 SAM，系统里当然没有名字叫做 `S-1-5-...` 的用户。

第四项 `sid_str_explicit_and_cast_pipe_ok=true` 与上面第三项形成强烈反差：把**同一个** `.SID.Value` 字符串显式传给 `Get-LocalUser -SID` 参数名时，成功返回 1 项且名称匹配；把同一字符串先经 `ForEach-Object` 转换成 `[System.Security.Principal.SecurityIdentifier]` 类型对象再放进管道，同样返回 1 项且名称一致。这就把「显式参数名传值」和「管道按值路由」的机制差异讲得明明白白：显式写 `-SID` 时参数槽位已经由参数名锁死，剩下的只是字符串到 `SecurityIdentifier` 的类型转换，PowerShell 转换器能顺利把合法 SID 字符串转成 SID 对象；而管道按值绑定没有参数名可用，绑定器只能在候选槽位之间按输入对象的运行时类型去挑最贴合的槽位，string 自然落进 String 槽位的 `-Name`。因此批处理外部系统导出的 SID 列表时，要么循环里显式写 `-SID` 参数，要么先转 SID 对象类型再进管道，两条路任选其一都可彻底绕开误路由。

异常分类两组 `user_missing_name_sid_fqid_ok=true` 与 `group_missing_group_fqid_ok=true` 给出了写容错分支所需的精确错误标识。查不存在的用户时，无论是按随机不存在用户名字符串传 `-Name`，还是按格式完全合法（三段数字加尾缀的标准 `S-1-5-21-...` 结构）但本机未分配的 SID 字符串传 `-SID`，抛出的都是同一个 `UserNotFoundException`，FQID 首段都是 `UserNotFound`——证明字符串 SID 在 `-SID` 参数槽位已经通过了格式合法性检查并完成了对象转换，失败发生在随后的账户查找阶段；而给 `-Name` 配上 `-ErrorAction SilentlyContinue` 后，命令不向外抛错、返回空集合，套上 `@(...)` 后 `.Count` 精确为 0。组侧则是另一条命名分支：Get-LocalGroup 按不存在组名查抛 `GroupNotFoundException`（FQID `GroupNotFound`），连 `Get-LocalGroupMember` 用不存在的组名查也抛 `GroupNotFoundException` 加 `GroupNotFound`（本机实测一致），并没有冒出 UserNotFound 或 PrincipalNotFound。统一 catch 时可检查 FQID 首段（按逗号切分取首段）做跨命令分支。

`fullname_param_vs_prop_split_ok=true` 把参数与属性的混淆单独钉死：用 `Get-Command` 检查参数表时，Get-LocalUser 和 Get-LocalGroup 的参数表都**不包含** `FullName` 键（`ContainsKey('FullName')` 为 False）；但在返回对象属性上，LocalUser 对象有 `FullName` 属性（显示全名），LocalGroup 对象则**没有** `FullName` 属性。所以按显示名称搜用户应先取出对象再用 `Where-Object` 过滤 `.FullName` 属性；而组对象本身就没有全名字段。

`gcm_member_filter_missing_fqid_ok=true` 揭示了可选参数 `-Member` 一个容易让人意外的失败语义。分别通过 `-Name` 传组名（默认集）和通过 `-Group` 传组对象（Group 集）定位到同一内置组，再附带 `-Member` 传入一个明确不可能存在的成员名字符串（配 `-ErrorAction Stop`），两种写法都稳定抛出 `PrincipalNotFoundException`，FQID 首段为 `PrincipalNotFound`（我们在正式脚本外连续预跑了 6 次全部一致）。也就是说 `-Member` 查不到目标成员时会抛错而不是安静返回空列表。探针补充实测还发现 `-Member` 的名称口径与成员 `.Name` 格式并不完全等价：直接传成员 `.Name` 完整带机器前缀字符串曾抛同一异常，改用去掉前缀的短账户名时部分本地账户能命中 1 项、个别主体仍不匹配。因此精确筛成员最稳的方式是先枚举成员再按 `.SID.Value` 过滤。

`principal_source_enum_rules_ok=true` 纠正了本地账户来源枚举上的一个想当然假设。探针实测本机用户列表中**并不是所有项的 `PrincipalSource` 字符串都等于 `Local`**（用户不变量检查里 `princAllLocal` 为 False），如果写出「所有本地用户 PrincipalSource 必须全等于 Local」的断言就会当场翻车。因此脚本只断言每个用户项的 `PrincipalSource` 非空、其枚举类型名精确为 `PrincipalSource`，并用 `[Enum]::IsDefined` 验证它的值确实是该枚举中已定义的成员；而在本地组列表上，本机所有组的 `PrincipalSource.ToString()` 均为 `Local`，组侧这条不变量成立。这也解释了为什么同机用户的来源检查要按枚举类型与成员合法性来写，不要把组的经验硬套到用户列表。

最后一项 `gcm_sid_set_lookup_meta_ok=true` 补齐了 Get-LocalGroupMember 第三个参数集（SecurityIdentifier 集）的验证：显式传 `-SID` 组 SID 对象与传 `-SID` 组 SID 字符串两种方式都能成功枚举成员，且返回成员数量与用 `-Name` 组名枚举出的数量完全一致；元数据上确认该集 SID 参数的 `ParameterType.FullName` 精确为 `System.Security.Principal.SecurityIdentifier`（标量类型，`ParameterType.Name` 为 `'SecurityIdentifier'` 不带 `[]`），位置 0、Mandatory 为 True、按值管道绑定为 True。这与用户查询 SID 参数的数组类型名 `SecurityIdentifier[]` 不同，写反射断言时极易写错。

## 注意事项与适用边界

- 管道按值绑定对 `string` 类型的 SID 字符串优先匹配默认集 `String` 类型的 Name 槽位；批量查 SID 列表务必显式用 `-SID` 传参或先转成 `SecurityIdentifier` 对象。
- 用户查询的 SID 参数类型名是 `SecurityIdentifier[]`，组成员查询的是标量 `SecurityIdentifier`，写元数据反射断言时两处不同。
- 中文 Windows 上组名、`FullName` 甚至 `ObjectClass` 属性值可能含本地化非 ASCII 文本；日志输出与跨语言判断应优先用 SID、布尔值、枚举类型名和 FQID 首段。
- 成员枚举遇到已删除账户残留孤立 SID 时个别机器可能解析失败；盘点脚本对每组查询加 `try/catch` 容错，且 `-Member` 精确筛成员优先用枚举后按 SID 过滤。

