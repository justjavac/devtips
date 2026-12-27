---
title: Add-Member 扩展属性：PassThru 与 setter 坑点实测
slug: ps-addmember-ets-members-scriptproperty-force
summary: 掌握 Add-Member 返回规则、ScriptProperty 映射、Force 覆盖与序列化。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-09-25'
publishedAt: '2026-09-25'
tags:
- powershell
- ets
- add-member
- psobject
- dotnet
---

本篇在 Windows PowerShell 5.1.26100.10248 上系统实测 `Add-Member` 与扩展类型系统（ETS）的成员机制，覆盖 `NoteProperty`、`AliasProperty`、`ScriptProperty`、`ScriptMethod` 四种常用成员类型、参数集写法、`-Force` 覆盖边界、对象引用共享以及 JSON 与 CLIXML 序列化后的真实形态。

PowerShell 新手最容易被两件事绊倒：一是 `Add-Member` 默认管道返回 `$null`，但原对象已被原地改掉，只有加 `-PassThru` 才输出对象；二是对字符串变量添加属性后再读原变量属性竟是 `$null`，接 `-PassThru` 到新变量却能读到。根源是 `PSObject` 包装层、底层对象类型和变量赋值时包装上下文的保留规则，而不是随机丢属性。

另一个重灾区是 `ScriptProperty` 的读写约定：`-Value` 是 getter 脚本块、`-SecondValue` 是 setter 脚本块，内部用 `$this` 指代当前对象。getter 每次访问都重新执行计算（不像 `NoteProperty` 只是静态快照）；setter 里被赋的新值要从 `$args[0]` 取（或写 `param($v)` 绑定），很多开发者习惯性写 `$_` 或 `$PSItem`，结果拿到 `$null` 把原属性覆盖成空值。

重名冲突时 `Add-Member` 抛出带明确 `FullyQualifiedErrorId` 的错误（`MemberAlreadyExists,...`），`-Force` 能强制替换 ETS 成员甚至改变成员类型，但对普通字符串原生 `.Length` 属性不能简单靠 `NoteProperty` 遮蔽。本篇所有错误 ID、成员类型列表和序列化结果都在本机实测断言通过，预期错误均用 `try/catch` 或 `-ErrorAction` 显式接住，不向错误流泄漏记录。

## 操作与核心参数

下面这份 PowerShell 5.1 脚本演示 `-PassThru` 返回规则、`AliasProperty` 映射、`ScriptProperty` 的 getter 与 `$args[0]` setter，以及只读属性报错 ID、重名 FQID 与 `-Force` 覆盖、JSON 求值序列化和删除成员的结果，输出全部是可核对的 ASCII 文本。

```powershell
$ErrorActionPreference = 'Stop'
$user = [pscustomobject]@{ Name = 'bob'; Age = 20 }

$ret = $user | Add-Member -NotePropertyName City -NotePropertyValue 'Shanghai'
Write-Output ("no_passthru_returns_null=" + ($null -eq $ret))
$ret2 = $user | Add-Member -NotePropertyName Code -NotePropertyValue 'U1' -PassThru
Write-Output ("passthru_same_ref=" + [object]::ReferenceEquals($user, $ret2))

$user | Add-Member -MemberType AliasProperty -Name UserName -Value Name
$user.UserName = 'alice'
Write-Output ("alias_mapped_name=" + $user.Name)

$user | Add-Member -MemberType ScriptProperty -Name DoubleAge -Value { $this.Age * 2 } -SecondValue { $this.Age = $args[0] / 2 }
$g1 = $user.DoubleAge
$user.Age = 30
$g2 = $user.DoubleAge
$user.DoubleAge = 100
Write-Output ("double_age_seq=" + $g1 + ',' + $g2 + ',' + $user.Age)

$user | Add-Member -MemberType ScriptProperty -Name ReadOnlyVal -Value { $this.Age * 3 }
try {
    $user.ReadOnlyVal = 1
} catch {
    Write-Output ("readonly_fqid=" + $_.FullyQualifiedErrorId)
}

$user | Add-Member -MemberType ScriptMethod -Name Greet -Value { param($who) $this.Name + ':' + $who }
Write-Output ("script_method_call=" + $user.Greet('tom'))

try {
    Add-Member -InputObject $user -NotePropertyName City -NotePropertyValue 'Beijing' -ErrorAction Stop
} catch {
    Write-Output ("dup_fqid=" + $_.FullyQualifiedErrorId)
}
$user | Add-Member -NotePropertyName City -NotePropertyValue 'Beijing' -Force
Write-Output ("city_after_force=" + $user.City)

$jObj = $user | ConvertTo-Json -Compress | ConvertFrom-Json
Write-Output ("json_computed_double_age=" + $jObj.DoubleAge)
$user.psobject.Members.Remove('Code')
Write-Output ("after_members_remove=" + ($null -eq $user.psobject.Properties['Code']))
```

| PowerShell 5.1 实测行为与边界 | 语法角色与默认值 | PowerShell 5.1 实测行为与边界 |
|---|---|---|
| `-PassThru` 管道回传开关参数的作用 | 默认关闭；开启后把处理过的对象写到输出管道 | 不加时返回 `$null` 但引用对象已被原地修改；加后返回同一引用（PSCustomObject 的 `ReferenceEquals` 为真） |
| `-NotePropertyName` 与对应值参数 | 默认参数集的静态属性简写，直接存储给定值 | 存值是静态快照不随源属性自动重算；若值本身是引用类型（如 ArrayList）则不同对象共享同一引用值 |
| 别名属性成员类型 `AliasProperty` | 需搭配 `-MemberType` 指定类型并用 `-Name`、`-Value` 给目标名 | 读写别名都会映射到目标属性；目标属性指向 `ScriptProperty` 时读别名也会触发动态 getter 计算 |
| 脚本属性 `ScriptProperty` 的读写块 | `-Value` 传 getter 块，`-SecondValue` 传 setter 块（可省略成只读） | getter 内 `$this` 是对象且每次读取重算；setter 新值取 `$args[0]` 或 `param` 形参，`$_` 实测为 `$null` |
| 脚本方法成员类型 `ScriptMethod` | `-Value` 传方法脚本块，用点号加括号调用 | 块内 `$this` 是调用对象；有 `param` 时实参先绑形参、多余进 `$args`，无 `param` 时全部参数从 `$args` 按索引取 |
| `-Force` 强制覆盖同名成员开关参数 | 默认处于关闭状态，重名冲突时直接抛错而不覆盖原成员 | 可覆盖 NoteProperty 并改成员类型；普通字符串加 `Length` 后点读仍是原生值 5 |
| `-InputObject` 参数与管道批量输入 | 显式指定目标输入对象，效果与通过管道传入等价 | 对对象数组不加 `-PassThru` 返回 `$null` 但每个原对象都被加上成员；加 `-PassThru` 则按输入个数依次返回同一批引用 |

## 为监控指标对象批量挂载动态计算属性

假设你在编写一套本机监控采集脚本：基础采集器返回一批 `[pscustomobject]` 指标对象，每个对象有 `Name`、原始计数 `Count` 和采样间隔 `IntervalSec`。下游报表工具既需要直接看到原始字段，又希望多出一个随原始字段实时变化的速率字段 `Rate`、一个只读的友好名称 `DisplayName`，还想在把对象交给导出函数或转成 JSON 发给看板时自动带上计算结果。团队里有人先用 `Select-Object` 预先投影出了新列，后来又在原始对象上用 `Add-Member` 挂新属性，发现报表里怎么都不出现新列；还有人写 `ScriptProperty` setter 时用了 `$_` 把底层字段清空成 null，造成后续计算连锁报错。

落地时按数据生命周期选择正确的成员类型：纯静态标签（比如固定的环境名 `Env`、采集批次号 `BatchId`）用 `NoteProperty` 一次性写入，JSON 序列化时原样输出字符串；需要跟随源属性动态重算的派生值用 `ScriptProperty`，getter 里写 `$this.Count / $this.IntervalSec`，getter 每次被访问都会读当时的 `Count` 现算；若确实需要支持外部给派生值赋值并反写回基础字段，setter 用 `-SecondValue { param($newVal) $this.Count = $newVal * $this.IntervalSec }` 或 `$args[0]` 明确拿到赋入值，不要使用 `$_`。只是给已有字段换个顺手的别名（例如 `MetricName` 指向 `Name`）时用 `AliasProperty`，不要复制一份会过期的静态值。

批量给一组已存在的对象挂统一字段时，如果后面还要在代码里持有这些被修改的对象，记住引用语义：`$list | Add-Member -NotePropertyName Env -NotePropertyValue 'prod'` 虽然管道返回 `$null`，但 `$list` 里的每个原对象都已经被加上了属性，可以直接继续用 `$list`；只有当你想把加了属性的对象直接串进后续管道或立即赋值给新变量时，才需要加 `-PassThru`。导出给下游前建议先想清楚序列化形态：`ConvertTo-Json` 会把 `ScriptProperty` 的当前计算结果写进 JSON，而 `Export-Clixml` 再 `Import-Clixml` 回来之后，原来的 `ScriptProperty` 会固化成静态 `NoteProperty`（后续修改基础字段它不再重算），需要动态行为的对象不宜跨 CLIXML 持久化来回倒。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$names = New-Object System.Collections.ArrayList
$oks = New-Object System.Collections.ArrayList

function Invoke-Check([string]$Name, [scriptblock]$Action) {
    $ok = $false
    $detail = ''
    try {
        $r = & $Action
        if ($r -is [bool]) { $ok = $r } else { $ok = $false; $detail = "returned non-bool: $($r.GetType().FullName)" }
    } catch {
        $ok = $false
        $detail = $_.FullyQualifiedErrorId + ' / ' + $_.Exception.GetType().FullName
    }
    [void]$names.Add($Name)
    [void]$oks.Add($ok)
    if (-not $ok) {
        [Console]::Error.WriteLine("FAILED_CHECK $Name $detail")
    }
}

Invoke-Check 'no_passthru_returns_null_mutates_original_bool' {
    $o = [pscustomobject]@{ Name = 'bob' }
    $r1 = $o | Add-Member -NotePropertyName City -NotePropertyValue 'SH'
    $r2 = $o | Add-Member -NotePropertyName City2 -NotePropertyValue 'BJ' -PassThru
    $r3 = Add-Member -InputObject $o -NotePropertyName Tag -NotePropertyValue 't' -PassThru
    ($null -eq $r1) -and ($o.City -eq 'SH') -and ([object]::ReferenceEquals($o, $r2)) -and ($o.City2 -eq 'BJ') -and ($r3.Tag -eq 't') -and ([object]::ReferenceEquals($o, $r3))
}

Invoke-Check 'member_type_enum_names_and_common_kinds_bool' {
    $allNames = [enum]::GetNames([System.Management.Automation.PSMemberTypes]) -join ','
    $expectedNames = 'AliasProperty,CodeProperty,Property,NoteProperty,ScriptProperty,Properties,PropertySet,Method,CodeMethod,ScriptMethod,Methods,ParameterizedProperty,MemberSet,Event,Dynamic,All'
    $m = [pscustomobject]@{ X = 1 }
    $m | Add-Member -NotePropertyName N -NotePropertyValue 10
    $m | Add-Member -MemberType AliasProperty -Name AX -Value X
    $m | Add-Member -MemberType ScriptProperty -Name SP -Value { 42 }
    $m | Add-Member -MemberType ScriptMethod -Name SM -Value { 1 }
    $gmNote = (@($m | Get-Member -MemberType NoteProperty).Name -contains 'X') -and (@($m | Get-Member -MemberType NoteProperty).Name -contains 'N')
    ($allNames -eq $expectedNames) -and ($m.psobject.Members['N'].MemberType.ToString() -eq 'NoteProperty') -and ($m.psobject.Members['AX'].MemberType.ToString() -eq 'AliasProperty') -and ($m.psobject.Members['SP'].MemberType.ToString() -eq 'ScriptProperty') -and ($m.psobject.Members['SM'].MemberType.ToString() -eq 'ScriptMethod') -and ($m.SP -eq 42) -and ($m.SM() -eq 1) -and $gmNote
}

Invoke-Check 'alias_property_bidirectional_mapping_bool' {
    $o = [pscustomobject]@{ Name = 'bob' }
    $o | Add-Member -MemberType AliasProperty -Name UserName -Value Name
    $before = $o.UserName
    $o.UserName = 'alice'
    $after = $o.Name
    $o.Name = 'carol'
    $viaOrig = $o.UserName
    $gm = $o | Get-Member -Name UserName
    ($before -eq 'bob') -and ($after -eq 'alice') -and ($viaOrig -eq 'carol') -and ($gm.MemberType.ToString() -eq 'AliasProperty')
}

Invoke-Check 'script_property_dynamic_getter_args0_setter_bool' {
    $o = [pscustomobject]@{ Age = 20 }
    $o | Add-Member -MemberType ScriptProperty -Name DoubleAge -Value { $this.Age * 2 } -SecondValue { $this.Age = $args[0] / 2 }
    $g1 = $o.DoubleAge
    $o | Add-Member -NotePropertyName SnapAge -NotePropertyValue ($o.Age * 2)
    $o.Age = 30
    $g2 = $o.DoubleAge
    $o.DoubleAge = 80
    ($g1 -eq 40) -and ($g2 -eq 60) -and ($o.Age -eq 40) -and ($o.DoubleAge -eq 80) -and ($o.SnapAge -eq 40)
}

Invoke-Check 'script_method_this_param_and_args_bool' {
    $sm = [pscustomobject]@{ Prefix = 'Hi' }
    $sm | Add-Member -MemberType ScriptMethod -Name Greet -Value { param($who) "$($this.Prefix)-$who-$($args.Count)" }
    $sm | Add-Member -MemberType ScriptMethod -Name Sum -Value { $a = $args[0]; $b = $args[1]; $this.Prefix + ':' + ($a + $b) }
    $s1 = $sm.Greet('bob')
    $s2 = $sm.Greet('ann', 'extra')
    $s3 = $sm.Sum(3, 4)
    ($s1 -eq 'Hi-bob-0') -and ($s2 -eq 'Hi-ann-1') -and ($s3 -eq 'Hi:7')
}

Invoke-Check 'duplicate_member_fqid_and_force_override_bool' {
    $expectedFqid = 'MemberAlreadyExists,Microsoft.PowerShell.Commands.AddMemberCommand'
    $fd = [pscustomobject]@{ City = 'Old' }
    $caughtFqid = ''
    $caughtType = ''
    try {
        Add-Member -InputObject $fd -NotePropertyName City -NotePropertyValue 'New' -ErrorAction Stop
    } catch {
        $caughtFqid = $_.FullyQualifiedErrorId
        $caughtType = $_.Exception.GetType().FullName
    }
    $s2 = [pscustomobject]@{ City = 'Old' }
    $ev = $null
    Add-Member -InputObject $s2 -NotePropertyName City -NotePropertyValue 'New' -ErrorVariable ev -ErrorAction SilentlyContinue
    $s2 | Add-Member -NotePropertyName City -NotePropertyValue 'Forced' -Force
    $afterForceNote = $s2.City
    $s2 | Add-Member -MemberType ScriptProperty -Name City -Value { 'ScriptedCity' } -Force
    ($caughtFqid -eq $expectedFqid) -and ($caughtType -eq 'System.InvalidOperationException') -and ($s2.City -eq 'ScriptedCity') -and ($s2.psobject.Members['City'].MemberType.ToString() -eq 'ScriptProperty') -and ($afterForceNote -eq 'Forced') -and ($s2.psobject.Members['City'].Value -eq 'ScriptedCity') -and ($ev.Count -eq 1) -and ($ev[0].FullyQualifiedErrorId -eq $expectedFqid)
}

Invoke-Check 'force_real_property_and_adapter_boundaries_bool' {
    $str = [psobject]'hello'
    $str | Add-Member -MemberType ScriptProperty -Name Length -Value { 999 } -Force -ErrorAction Stop
    $s = 'hello'
    $s | Add-Member -NotePropertyName Length -NotePropertyValue 999 -Force -ErrorAction Stop
    $s2 = 'world'
    $noForceFqid = ''
    try {
        $s2 | Add-Member -NotePropertyName Length -NotePropertyValue 1 -ErrorAction Stop
    } catch {
        $noForceFqid = $_.FullyQualifiedErrorId
    }
    ($str.Length -eq 999) -and ($str.psobject.Members['Length'].MemberType.ToString() -eq 'ScriptProperty') -and ($s.Length -eq 5) -and ($s.psobject.Members['Length'].MemberType.ToString() -eq 'Property') -and ($noForceFqid -eq 'MemberAlreadyExists,Microsoft.PowerShell.Commands.AddMemberCommand') -and ($s2.Length -eq 5)
}

Invoke-Check 'reference_sharing_clone_and_value_semantics_bool' {
    $x = [pscustomobject]@{ A = 1 }
    $y = $x
    $x | Add-Member -NotePropertyName Shared -NotePropertyValue 10
    $orig = [pscustomobject]@{ Name = 'n1'; V = 1 }
    $clone = $orig | Select-Object Name, V
    $orig | Add-Member -NotePropertyName Later -NotePropertyValue 99
    $sharedList = New-Object System.Collections.ArrayList
    [void]$sharedList.Add('x')
    $a = [pscustomobject]@{ Id = 1 }
    $b = [pscustomobject]@{ Id = 2 }
    $a | Add-Member -NotePropertyName Items -NotePropertyValue $sharedList
    $b | Add-Member -NotePropertyName Items -NotePropertyValue $sharedList
    [void]$a.Items.Add('y')
    ($y.Shared -eq 10) -and ($orig.Later -eq 99) -and ($null -eq $clone.psobject.Properties['Later']) -and ($b.Items.Count -eq 2)
}

Invoke-Check 'pipeline_batch_and_passthru_count_bool' {
    $a = [pscustomobject]@{ Id = 1 }
    $b = [pscustomobject]@{ Id = 2 }
    $out1 = @($a, $b) | Add-Member -NotePropertyName Env -NotePropertyValue 'dev'
    $c = [pscustomobject]@{ Id = 3 }
    $d = [pscustomobject]@{ Id = 4 }
    $out2 = @($c, $d) | Add-Member -NotePropertyName Env -NotePropertyValue 'prod' -PassThru
    ($null -eq $out1) -and ($a.Env -eq 'dev') -and ($b.Env -eq 'dev') -and ($out2.Count -eq 2) -and ([object]::ReferenceEquals($out2[0], $c)) -and ([object]::ReferenceEquals($out2[1], $d)) -and ($c.Env -eq 'prod') -and ($d.Env -eq 'prod')
}

Invoke-Check 'remove_member_and_hashtable_key_distinction_bool' {
    $o = [pscustomobject]@{ A = 1 }
    $o | Add-Member -NotePropertyName Temp -NotePropertyValue 2
    $before = $null -ne $o.psobject.Properties['Temp']
    $o.psobject.Members.Remove('Temp')
    $after = $null -eq $o.psobject.Properties['Temp']
    $gmCount = @($o | Get-Member -Name Temp).Count
    $strictFqid = ''
    try {
        & { Set-StrictMode -Version Latest; $null = $o.Temp }
    } catch {
        $strictFqid = $_.FullyQualifiedErrorId
    }
    $h = @{ Env = 'fromKey'; a = 1 }
    $h | Add-Member -NotePropertyName Env -NotePropertyValue 'fromProp' -ErrorAction Stop
    $h | Add-Member -NotePropertyName Kind -NotePropertyValue 'kindVal' -ErrorAction Stop
    $before -and $after -and ($gmCount -eq 0) -and ($strictFqid -eq 'PropertyNotFoundStrict') -and ($h.Env -eq 'fromProp') -and ($h['Env'] -eq 'fromKey') -and ($h.Count -eq 2) -and ($h.ContainsKey('Env')) -and ($h.Kind -eq 'kindVal') -and (-not $h.ContainsKey('Kind'))
}

$allOk = ($names.Count -eq 10)
foreach ($v in $oks) { if (-not $v) { $allOk = $false } }
if (-not $allOk) { exit 1 }
foreach ($n in $names) { Write-Output ($n + '=true') }
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
no_passthru_returns_null_mutates_original_bool=true
member_type_enum_names_and_common_kinds_bool=true
alias_property_bidirectional_mapping_bool=true
script_property_dynamic_getter_args0_setter_bool=true
script_method_this_param_and_args_bool=true
duplicate_member_fqid_and_force_override_bool=true
force_real_property_and_adapter_boundaries_bool=true
reference_sharing_clone_and_value_semantics_bool=true
pipeline_batch_and_passthru_count_bool=true
remove_member_and_hashtable_key_distinction_bool=true
```

![Add-Member 扩展属性：PassThru 与 setter 坑点实测 终端实测输出截图](/images/ps-addmember-ets-members-scriptproperty-force-output.png)

前两项确认基本返回规则与成员类型全景。`no_passthru_returns_null_mutates_original_bool=true` 用 PSCustomObject 验证：不加 `-PassThru` 时管道返回值严格为 `$null`，但 `$o.City` 已经变成刚写入的 `'SH'`；加 `-PassThru` 后返回对象与 `$o` 满足 `[object]::ReferenceEquals`（同一引用而非副本），改用 `-InputObject` 传目标对象结果也完全一致。`member_type_enum_names_and_common_kinds_bool=true` 把 `PSMemberTypes` 的全部 16 个枚举名按精确顺序与字符串比对通过，同时往对象上挂好四种常用成员后，`Members` 集合里各自的 `MemberType` 精确对应 `NoteProperty`、`AliasProperty`、`ScriptProperty` 和 `ScriptMethod`；`Get-Member -MemberType NoteProperty` 既能查到原有属性 `X` 也能查到新加的 `N`，`ScriptMethod` 与 `ScriptProperty` 调用也分别正常返回脚本块结果。

第三到第五项覆盖三种计算与映射成员。`alias_property_bidirectional_mapping_bool=true` 把 `UserName` 别名指向已有属性 `Name`：初始读别名得到 `'bob'`，给别名赋 `'alice'` 后原属性 `Name` 变成 `'alice'`，再给原属性赋 `'carol'` 后通过别名读到的也是 `'carol'`——读写两个方向都共享同一底层值，没有任何冗余副本，且 `Get-Member` 显示它的成员类型为 `AliasProperty`。`script_property_dynamic_getter_args0_setter_bool=true` 给 `Age` 为 20 的对象加 `DoubleAge`（getter 为 `$this.Age * 2`，setter 为 $this.Age = $args[0] / 2）：初始读得 40，把 `Age` 改成 30 后立刻读得 60（每次现算），而同样按初始值算好存进去的 `NoteProperty` `SnapAge` 仍停留在 40（静态快照）；随后给 `DoubleAge` 赋 80，setter 用 `$args[0]` 拿到 80 除以 2 写回 `Age`，于是 `$o.Age` 变成 40、`$o.DoubleAge` 再次读出 80。`script_method_this_param_and_args_bool=true` 实测两种参数绑定：写 `param($who)` 的 `Greet` 方法传入 `'bob'` 时拼出 `Hi-bob-0`（形参消费后 `$args` 为空、计数为 0），传 `'ann'` 加 `'extra'` 两个实参时得到 `Hi-ann-1`（命名形参消费第一个，剩余进 `$args`）；不写 `param` 的 `Sum` 直接取 `$args[0]` 与 `$args[1]` 相加拼前缀得到 `Hi:7`。

第六到第八项处理重名冲突、`-Force` 边界与引用共享。`duplicate_member_fqid_and_force_override_bool=true` 在 `-ErrorAction Stop` 下精确捕获重名 `City` 的 `FullyQualifiedErrorId`（`MemberAlreadyExists,Microsoft.PowerShell.Commands.AddMemberCommand`）和异常类型全名（`System.InvalidOperationException`）；改用 `-ErrorAction SilentlyContinue` 配 `-ErrorVariable ev` 时原值保持 `'Old'` 不变、`$ev` 收到 1 条同 FQID 的错误记录且进程 stderr 保持干净。随后两次 `-Force` 先把 `City` 值覆盖成 `'Forced'`，再覆盖成返回 `'ScriptedCity'` 的 `ScriptProperty`，值与 `MemberType` 同步变成新脚本属性——`-Force` 连成员类型都能替换。`force_real_property_and_adapter_boundaries_bool=true` 揭示包装形态对原生属性优先级的影响：对显式 `[psobject]'hello'` 用 `-Force` 挂 `ScriptProperty` 的 `Length` 后，`$str.Length` 变为 999 且 `Members['Length']` 类型为 `ScriptProperty`；但对普通字符串变量 `$s` 用 `-Force` 挂 `NoteProperty` 的 `Length` 后，`$s.Length` 仍读作原生值 `5`，`Members['Length']` 的类型仍是适配器的 `Property`；不加 `-Force` 给普通字符串挂 `Length` 则直接报 `MemberAlreadyExists` FQID 且原值不变。`reference_sharing_clone_and_value_semantics_bool=true` 确认三点引用语义：$y = $x 指向同一 PSCustomObject 时给 `$x` 加成员 `$y` 立即可见；`Select-Object` 先投影出的克隆对象之后再对原对象加属性不会出现在克隆里（克隆是当时的独立快照）；`NoteProperty` 的值若是 `ArrayList` 引用，挂到两个对象上后往一个列表里追加元素会让另一个对象的 `.Items.Count` 也跟着变成 2（复制的是值引用而非深拷贝内容）。

最后两项覆盖批量管道与删除、哈希表特性。`pipeline_batch_and_passthru_count_bool=true` 把两个对象组成的数组管道传给 `Add-Member`：不加 `-PassThru` 时返回值为 `$null` 但两个原对象的 `Env` 都被改成 `'dev'`；加 `-PassThru` 后返回数组含 2 个元素且与原变量一一满足 `ReferenceEquals`，原对象上的值同样已更新。`remove_member_and_hashtable_key_distinction_bool=true` 演示没有内置 `Remove-Member` 时的标准删除方法：调用 `$o.psobject.Members.Remove('Temp')` 后 `Properties['Temp']` 为 `$null`、`Get-Member -Name Temp` 返回 0 条；非严格模式下读取已删属性得空值，而在子作用域开 `Set-StrictMode -Version Latest` 后读取同一属性会抛 `PropertyNotFoundException`、捕获的 FQID 精确为 `PropertyNotFoundStrict`。同一检查还测试了哈希表：对已有键 `Env` 的哈希表挂同名 `NoteProperty` **不需要 `-Force` 就能成功**（字典键名与 ETS 成员名不共用同一冲突检查），之后点号 `$h.Env` 读到 ETS 新属性值 `'fromProp'`，索引器 `$h['Env']` 仍取字典里的 `'fromKey'`，字典键总数 `$h.Count` 不变；再加一个键里不存在的 `Kind` 属性，点号能读到值而 `$h.ContainsKey('Kind')` 仍为假——扩展成员只加在对象属性层上，不会往哈希表字典塞键。

## 常见报错与排查对照

下面这张排查表列出了在 PowerShell 5.1 中用 `Add-Member` 与访问扩展成员时最常见到的报错 ID 或现象，以及对应的根因和可直接操作的修正方法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| MemberAlreadyExists（AddMemberCommand） | 目标对象上已存在同名 ETS 成员或原生属性，未加 `-Force` | 确认不是重复执行脚本；确实要替换时加 `-Force`，或先 `Members.Remove` 再添加 |
| 管道下游拿到 `$null`，以为添加失败 | `Add-Member` 默认不输出对象，只在目标对象上原地修改 | 需要把结果继续传给管道或赋给新变量时加 `-PassThru`；否则直接用原变量即可 |
| 赋值给只读 ScriptProperty 报 `SetWithoutSetterFromScriptProperty` | 创建 `ScriptProperty` 时只给了 `-Value` getter，没有提供 `-SecondValue` setter | 属性本就不该被外部修改则保留只读；需要可写时补 `-SecondValue` 脚本块 |
| ScriptProperty setter 执行后属性值变成 `$null` | setter 里误用了 `$_` 或 `$PSItem` 取赋入值，而这两个变量在 setter 里为 `$null` | 改用 `$args[0]` 或在 setter 脚本块首行写 `param($value)` 接收赋入的新值 |
| 字符串变量上 `Add-Member` 后原变量点读不到新属性 | 字符串底层包装方式特殊，未加 `-PassThru` 时附加成员留在临时包装层上 | 通过管道传给带 `-PassThru` 的 `Add-Member` 并把返回值赋给新变量再读，或先显式转成 `[psobject]` 包装对象 |
| 写别名字段报 `AliasLookupMemberNotPresent` | 创建 `AliasProperty` 时 `-Value` 指向了一个对象上不存在的目标属性 | 先用 `Get-Member` 核对目标属性真实名称；注意目标缺失时创建本身不报错，读取为 `$null`，写入才报错 |
| 参数绑定报 `MissingMandatoryParameter`（AddMemberCommand） | 用了通用的 `-Name` 和 `-Value` 参数，却漏传 `-MemberType` | 补齐 `-MemberType NoteProperty` 等明确成员类型，或直接用 `-NotePropertyName` 简写参数集 |
| 导入 CLIXML 后修改源属性，`ScriptProperty` 数值不再变化 | 序列化到 CLIXML 时动态属性已被求值并固化为静态值，导入后成为 `NoteProperty` | 需要跨进程保留动态 getter 行为时改为导入后重新 `Add-Member -Force` 挂载脚本块 |

## ETS 序列化行为、包装器生命周期与成员类型迁移

进阶脚本进一步探测字符串与整数的包装器差异、setter 中 `$_` 与 `$args[0]` 的精确对照、只读成员异常类型、目标缺失别名、`verify` 之外的参数绑定细节、getter 调用次数统计、JSON 与 CLIXML 类型转换，以及 `-Force` 在多种成员类型之间迁移的效果。

```powershell
$ErrorActionPreference = 'Stop'
$names = New-Object System.Collections.ArrayList
$oks = New-Object System.Collections.ArrayList

function Invoke-Check([string]$Name, [scriptblock]$Action) {
    $ok = $false
    $detail = ''
    try {
        $r = & $Action
        if ($r -is [bool]) { $ok = $r } else { $ok = $false; $detail = "returned non-bool: $($r.GetType().FullName)" }
    } catch {
        $ok = $false
        $detail = $_.FullyQualifiedErrorId + ' / ' + $_.Exception.GetType().FullName
    }
    [void]$names.Add($Name)
    [void]$oks.Add($ok)
    if (-not $ok) {
        [Console]::Error.WriteLine("FAILED_CHECK $Name $detail")
    }
}

Invoke-Check 'string_vs_int_passthru_wrapper_semantics_bool' {
    $chars = [char[]]@(97, 98, 99)
    $s1 = [string]::new($chars)
    $s1 | Add-Member -NotePropertyName Extra -NotePropertyValue 1 -ErrorAction Stop
    $s2 = [string]::new($chars)
    $r = $s2 | Add-Member -NotePropertyName Extra2 -NotePropertyValue 2 -PassThru -ErrorAction Stop
    $jObj = $r | ConvertTo-Json -Compress | ConvertFrom-Json
    $n1 = 100
    $n1 | Add-Member -NotePropertyName MarkInt -NotePropertyValue 7 -ErrorAction Stop
    $ps = [psobject]'abc'
    $ps | Add-Member -NotePropertyName MarkP -NotePropertyValue 5 -ErrorAction Stop
    ($null -eq $s1.Extra) -and ($r.Extra2 -eq 2) -and ($r.GetType().FullName -eq 'System.String') -and ($null -eq $s2.Extra2) -and ($jObj.Extra2 -eq 2) -and ($jObj.value -eq 'abc') -and ($n1.MarkInt -eq 7) -and ($ps.MarkP -eq 5)
}

Invoke-Check 'script_setter_args0_vs_underscore_null_bool' {
    $o1 = [pscustomobject]@{ V = 1 }
    $o1 | Add-Member -MemberType ScriptProperty -Name SP -Value { $this.V } -SecondValue { param($v) $this.V = $v * 10 }
    $o1.SP = 5
    $o2 = [pscustomobject]@{ V = 9; FromArgs = $null; FromUnder = 'init'; FromPSItem = 'init' }
    $o2 | Add-Member -MemberType ScriptProperty -Name BadSet -Value { $this.V } -SecondValue { $this.FromArgs = $args[0]; $this.FromUnder = $_; $this.FromPSItem = $PSItem; $this.V = $_ }
    $o2.BadSet = 55
    ($o1.V -eq 50) -and ($o2.FromArgs -eq 55) -and ($null -eq $o2.FromUnder) -and ($null -eq $o2.FromPSItem) -and ($null -eq $o2.V)
}

Invoke-Check 'readonly_script_property_missing_setter_fqid_bool' {
    $o = [pscustomobject]@{ Age = 20 }
    $o | Add-Member -MemberType ScriptProperty -Name RO -Value { $this.Age * 3 }
    $getVal = $o.RO
    $fqid = ''
    $exType = ''
    try {
        $o.RO = 10
    } catch {
        $fqid = $_.FullyQualifiedErrorId
        $exType = $_.Exception.GetType().FullName
    }
    ($getVal -eq 60) -and ($fqid -eq 'SetWithoutSetterFromScriptProperty') -and ($exType -eq 'System.Management.Automation.SetValueException') -and ($o.Age -eq 20)
}

Invoke-Check 'alias_missing_target_and_script_alias_bool' {
    $o = [pscustomobject]@{ Name = 'bob'; Age = 20 }
    Add-Member -InputObject $o -MemberType AliasProperty -Name Nope -Value MissingProp -ErrorAction Stop
    $readNull = $null -eq $o.Nope
    $wFqid = ''
    $wType = ''
    try {
        $o.Nope = 'assigned'
    } catch {
        $wFqid = $_.FullyQualifiedErrorId
        $wType = $_.Exception.GetType().FullName
    }
    $o | Add-Member -MemberType ScriptProperty -Name DoubleAge -Value { $this.Age * 2 }
    $o | Add-Member -MemberType AliasProperty -Name DA -Value DoubleAge
    $v1 = $o.DA
    $o.Age = 25
    $v2 = $o.DA
    $readNull -and ($wFqid -eq 'AliasLookupMemberNotPresent') -and ($wType -eq 'System.Management.Automation.ExtendedTypeSystemException') -and ($v1 -eq 40) -and ($v2 -eq 50) -and ($o.psobject.Members['DA'].MemberType.ToString() -eq 'AliasProperty')
}

Invoke-Check 'generic_name_value_requires_membertype_bool' {
    $o = [pscustomobject]@{ A = 1 }
    Add-Member -InputObject $o -MemberType NoteProperty -Name N -Value 5 -ErrorAction Stop
    $fqid = ''
    try {
        Add-Member -InputObject $o -Name Bad -Value 5 -ErrorAction Stop
    } catch {
        $fqid = $_.FullyQualifiedErrorId
    }
    Add-Member -InputObject $o -MemberType ScriptMethod -Name Twice -Value { $args[0] * 2 } -ErrorAction Stop
    ($o.N -eq 5) -and ($o.psobject.Members['N'].MemberType.ToString() -eq 'NoteProperty') -and ($fqid -eq 'MissingMandatoryParameter,Microsoft.PowerShell.Commands.AddMemberCommand') -and ($null -eq $o.psobject.Members['Bad']) -and ($o.Twice(6) -eq 12)
}

Invoke-Check 'script_getter_runs_each_access_and_in_json_bool' {
    $o = [pscustomobject]@{ Count = 0; Base = 10 }
    $o | Add-Member -MemberType ScriptProperty -Name Tick -Value { $this.Count = $this.Count + 1; return $this.Base * $this.Count }
    $v1 = $o.Tick
    $v2 = $o.Tick
    $null = $o | Get-Member -Name Tick
    $cAfterGM = $o.Count
    $j = $o | ConvertTo-Json -Compress
    $cAfterJson = $o.Count
    $jObj = $j | ConvertFrom-Json
    ($v1 -eq 10) -and ($v2 -eq 20) -and ($cAfterGM -eq 2) -and ($cAfterJson -gt $cAfterGM) -and ($jObj.Tick -gt 0)
}

Invoke-Check 'json_and_clixml_serialization_type_changes_bool' {
    $o = [pscustomobject]@{ Base = 2 }
    $o | Add-Member -NotePropertyName N -NotePropertyValue 'noteVal'
    $o | Add-Member -MemberType ScriptProperty -Name Computed -Value { $this.Base * 100 }
    $jObj = $o | ConvertTo-Json -Compress | ConvertFrom-Json
    $tmp = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), ('bf_ps_clixml_' + [guid]::NewGuid().ToString('N') + '.xml'))
    try {
        $o2 = [pscustomobject]@{ Base = 3 }
        $o2 | Add-Member -NotePropertyName Note -NotePropertyValue 'kept'
        $o2 | Add-Member -MemberType ScriptProperty -Name Calc -Value { $this.Base * 10 }
        $o2 | Export-Clixml -Path $tmp -Force
        $back = Import-Clixml -Path $tmp
        $back.Base = 99
        ($jObj.N -eq 'noteVal') -and ($jObj.Computed -eq 200) -and ($back.Note -eq 'kept') -and ($back.psobject.Members['Note'].MemberType.ToString() -eq 'NoteProperty') -and ($back.psobject.Members['Calc'].MemberType.ToString() -eq 'NoteProperty') -and ($back.Calc -eq 30)
    } finally {
        Remove-Item -Path $tmp -Force -ErrorAction SilentlyContinue
    }
}

Invoke-Check 'select_object_materializes_and_snapshots_bool' {
    $o = [pscustomobject]@{ Base = 3 }
    $o | Add-Member -NotePropertyName Note -NotePropertyValue 'kept'
    $o | Add-Member -MemberType ScriptProperty -Name Comp -Value { $this.Base * 10 }
    $c1 = $o | Select-Object *
    $o.Base = 50
    $o | Add-Member -NotePropertyName AfterSel -NotePropertyValue 1
    $c2 = $o | Select-Object Base, Note
    ($c1.psobject.Properties['Comp'].MemberType.ToString() -eq 'NoteProperty') -and ($c1.Comp -eq 30) -and ($c1.Note -eq 'kept') -and ($c1.Base -eq 3) -and ($null -eq $c1.psobject.Properties['AfterSel']) -and ($c2.Base -eq 50) -and ($c2.Note -eq 'kept') -and ($null -eq $c2.psobject.Properties['Comp'])
}

Invoke-Check 'remove_readd_and_membership_queries_bool' {
    $o = [pscustomobject]@{ Base = 1 }
    $o | Add-Member -NotePropertyName Score -NotePropertyValue 10
    $mBeforeAddMethod = @($o.psobject.Members).Count
    $pBeforeAddMethod = @($o.psobject.Properties).Count
    $o | Add-Member -MemberType ScriptMethod -Name M -Value { 1 }
    $mAfterAddMethod = @($o.psobject.Members).Count
    $pAfterAddMethod = @($o.psobject.Properties).Count
    $o.psobject.Members.Remove('Score')
    $absentAfterRemove = $null -eq $o.psobject.Members['Score']
    $o | Add-Member -MemberType ScriptProperty -Name Score -Value { 99 } -ErrorAction Stop
    $afterReadd = $o.Score
    $reType = $o.psobject.Members['Score'].MemberType.ToString()
    ($mAfterAddMethod -eq ($mBeforeAddMethod + 1)) -and ($pAfterAddMethod -eq $pBeforeAddMethod) -and $absentAfterRemove -and ($afterReadd -eq 99) -and ($reType -eq 'ScriptProperty') -and (@($o | Get-Member -Name Score).Count -eq 1)
}

Invoke-Check 'force_transitions_and_overwrite_preservation_bool' {
    $fd = [pscustomobject]@{ City = 'Old' }
    $fd | Add-Member -MemberType ScriptProperty -Name Calc -Value { 'calc_old' }
    $fd | Add-Member -MemberType ScriptMethod -Name Act -Value { 'act_old' }
    try { Add-Member -InputObject $fd -NotePropertyName City -NotePropertyValue 'New' -ErrorAction Stop } catch { }
    $afterFailedAdd = $fd.City
    $fd | Add-Member -NotePropertyName Calc -NotePropertyValue 'now_note' -Force
    $calcType = $fd.psobject.Members['Calc'].MemberType.ToString()
    $calcVal = $fd.Calc
    $fd | Add-Member -MemberType AliasProperty -Name City -Value Calc -Force
    $cityType = $fd.psobject.Members['City'].MemberType.ToString()
    $cityAliasVal = $fd.City
    $fd | Add-Member -NotePropertyName Act -NotePropertyValue 'note_instead_of_method' -Force
    $actType = $fd.psobject.Members['Act'].MemberType.ToString()
    ($afterFailedAdd -eq 'Old') -and ($calcType -eq 'NoteProperty') -and ($calcVal -eq 'now_note') -and ($cityType -eq 'AliasProperty') -and ($cityAliasVal -eq 'now_note') -and ($actType -eq 'NoteProperty') -and ($fd.Act -eq 'note_instead_of_method')
}

$allOk = ($names.Count -eq 10)
foreach ($v in $oks) { if (-not $v) { $allOk = $false } }
if (-not $allOk) { exit 1 }
foreach ($n in $names) { Write-Output ($n + '=true') }
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
string_vs_int_passthru_wrapper_semantics_bool=true
script_setter_args0_vs_underscore_null_bool=true
readonly_script_property_missing_setter_fqid_bool=true
alias_missing_target_and_script_alias_bool=true
generic_name_value_requires_membertype_bool=true
script_getter_runs_each_access_and_in_json_bool=true
json_and_clixml_serialization_type_changes_bool=true
select_object_materializes_and_snapshots_bool=true
remove_readd_and_membership_queries_bool=true
force_transitions_and_overwrite_preservation_bool=true
```

前两项把包装器差异与 setter 变量钉死。`string_vs_int_passthru_wrapper_semantics_bool=true` 用 `[string]::new` 创建两个内容相同但相互独立的字符串实例避开驻留干扰：第一个不加 `-PassThru` 添加后原变量 `.Extra` 读出来是 `$null`；第二个加 `-PassThru` 赋给 `$r` 后，`$r.Extra2` 为 2 而原变量 `$s2.Extra2` 仍是 `$null`——尽管 `$r.GetType().FullName` 仍是 `System.String`（带扩展属性的包装上下文交给了结果变量 `$r` 持有），且 `$r` 经 JSON 往返后得到一个含 `value`（原字符串 `'abc'`）与 `Extra2`（2）字段的对象；同一项里对整型 $n1 = 100 不加 `-PassThru` 挂属性后 `$n1.MarkInt` 却能读到 7（值类型装箱引用盒子上保留了成员），先显式包成 `[psobject]` 再不加 `-PassThru` 添加字符串属性同样能点读出来。`script_setter_args0_vs_underscore_null_bool=true` 先验证规范写法：setter 写 param($v) $this.V = $v * 10 时给属性赋 5 会把底层 `V` 改成 50；再让另一个 setter 把 `$args[0]`、`$_` 和 `$PSItem` 分别写进 `$this` 上预先建好的记录属性后赋入 55，结果 `$args[0]` 记录精确为 55，而 `$_` 与 `$PSItem` 记录都是 `$null`，连被赋值的业务属性本身也被 `$_` 覆盖成了 `$null`——用 `$_` 写 setter 不抛任何错就把字段清空了，极其隐蔽。

第三到第六项覆盖精确错误 ID、别名目标与参数集、getter 调用时机。`readonly_script_property_missing_setter_fqid_bool=true` 对无 setter 的属性读取得到 60，执行赋值时在 `try/catch` 里捕获到 `FullyQualifiedErrorId` 精确为 `SetWithoutSetterFromScriptProperty`、异常类型为 `System.Management.Automation.SetValueException`，且底层 `Age` 保持 20 不变。`alias_missing_target_and_script_alias_bool=true` 实测两点：`AliasProperty` 指向不存在的属性时创建本身**不报错**，读取别名返回 `$null`，但**写入**别名会抛 `ExtendedTypeSystemException`、FQID 为 `AliasLookupMemberNotPresent`；而把别名指向已有的 `ScriptProperty` 则合法可用，别名自身 `MemberType` 是 `AliasProperty`，读别名会沿目标触发动态 getter——把 `Age` 从 20 改成 25 后别名读数从 40 变 50。`generic_name_value_requires_membertype_bool=true` 对照参数集：写 `-MemberType NoteProperty -Name N -Value 5` 正常；省略 `-MemberType` 直接用 `-Name` 和 `-Value` 在绑定阶段失败，捕获 FQID 为 `MissingMandatoryParameter,Microsoft.PowerShell.Commands.AddMemberCommand` 且对象上不留半截成员；用 `-MemberType ScriptMethod` 配 `-Name`/`-Value` 创建的方法调用 `$o.Twice(6)` 返回 12。`script_getter_runs_each_access_and_in_json_bool=true` 让 getter 自增对象内的计数器并返回 `Base * Count`：连续两次读取依次得 10 和 20（无缓存），调用 `Get-Member` 查看元数据后计数不变（查成员定义不执行脚本块）；随后执行 `ConvertTo-Json -Compress` 后计数器变大且 JSON 解析回来带有计算出的数值字段——序列化会真实执行 ScriptProperty 的代码，getter 里若有副作用或重计算会在导出时被放大。

第七到第九项处理序列化往返与成员集合。`json_and_clixml_serialization_type_changes_bool=true` 对比两种格式：JSON 中 `NoteProperty` 原样输出，`ScriptProperty` 被求值成数字 200；CLIXML 导出再导入后，`Note` 保持 `NoteProperty` 类型，但原来的 `ScriptProperty` `Calc` 的 `MemberType` 变成了 **`NoteProperty`**、静态值为 30——之后把 `$back.Base` 改成 99，`$back.Calc` 依然停在 30 不重算（临时 XML 文件用 GUID 文件名生成并在 `finally` 里强制删除）。`select_object_materializes_and_snapshots_bool=true` 显示 `Select-Object *` 会把后加的 `ScriptProperty` 也物化成新对象上的 `NoteProperty`（类型变为 `NoteProperty`、值为当时的 30）；之后改原对象 `Base` 或新增属性都不会影响已投影出的 `$c1`；而显式指定列名的 `Select-Object Base, Note` 只保留指定两列，未选中的 `Comp` 不在新对象属性列表中。`remove_readd_and_membership_queries_bool=true` 验证两点：加 `ScriptMethod` 后 `@($o.psobject.Members).Count` 增 1 而 `@($o.psobject.Properties).Count` 不变（`.Members` 含方法、`.Properties` 只含属性；PS 5.1 直接对 `.Members.Count` 插值会被枚举展开成数组，必须包 `@(...)` 统计）；成员被 `Remove` 后不加 `-Force` 就能用原名重加为 `ScriptProperty` 并读到 99（重名冲突只针对当前仍存在的成员）。

最后一项 `force_transitions_and_overwrite_preservation_bool=true` 走完整覆盖与保护流程：对象初始有 `City` 静态属性、`Calc` 脚本属性和 `Act` 脚本方法。先不加 `-Force` 覆盖 `City` 为 `'New'`，异常被捕获后 `$fd.City` 仍为 `'Old'`——失败的添加不会部分破坏原属性值。随后三次 `-Force` 跨类型替换：把 `ScriptProperty` 用 `NoteProperty` 覆盖后类型变为 `NoteProperty`、值变静态文本；把 `NoteProperty` 用指向 `Calc` 的 `AliasProperty` 覆盖后，`City` 类型变为 `AliasProperty` 且读到别名目标映射后的值；甚至把 `ScriptMethod` 用 `NoteProperty` 覆盖后，`Act` 的类型也变成 `NoteProperty`，点读得到普通字符串而不再是可调用的方法。这提醒我们 `-Force` 改写的可能是成员种类与调用契约本身，而不只是属性值。

## 注意事项与适用边界

- 中文系统下错误 `.Message` 是本地化文本且受控制台编码页影响；跨机器断言请检查 `FullyQualifiedErrorId` 与异常类型全名，不要比对中文消息原文。
- 测试只读属性赋值或缺失别名写入等预期错误时，在 `try/catch` 内配合默认 Stop 偏好或显式 `-ErrorAction Stop` 捕获，避免错误记录漏进 stderr。
- `-Force` 会连同成员类型一起覆盖（包括把方法覆盖成普通属性）；对普通字符串原生 `Length` 的遮蔽行为与 `[psobject]` 包装对象不同，批量处理混合类型对象前先确认底层类型与适配器属性优先级。
- `ScriptProperty` getter 在每次属性读取和 JSON 序列化时都会执行；不要在 getter 里做网络请求、写文件等昂贵或有副作用的操作，需要昂贵计算时可先在业务代码算好再用 `NoteProperty` 存快照。
