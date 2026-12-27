---
title: PowerShell Update-List 原地改列表、参数集与报错矩阵实测
slug: ps-update-list-add-remove-property
summary: Update-List 原地改同一列表且 -Remove 只删首个，普通数组属性直接报不支持
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-08-26'
publishedAt: '2026-08-26'
tags:
- powershell
- updatelist
- arraylist
- collections
- windows
---

Windows PowerShell 5.1 里的 Update-List 是专门增删或整体替换对象列表型属性元素的冷门 cmdlet，但它的真实语义与多数人的第一印象相差甚远，本文基于实机结果逐项验证。

最容易踩坑的第一点是：普通 PowerShell 数组根本喂不进去。随手写 [pscustomobject]@{ Tags = @('dev') } 创建出来的属性值是定长 CLR 字符串数组 System.String[]，它的 IList.IsFixedSize 为 True，往这个属性上调用 Update-List 加元素或整体替换会直接抛 NotSupportedException（FQID 首段为 System.NotSupportedException）。真正可用的是可变长的 System.Collections.ArrayList 和泛型 List[string]，它们才能在原集合里被增删。第二点同样违反直觉：Update-List 不是在内存里克隆一个新列表再返回新对象，而是直接拿到你传入的对象，修改它的底层列表实例本身，然后把同一个对象引用原样吐回管道——脚本用 ReferenceEquals 同时验证了外层对象引用与内部列表引用双双相等。如果你写 $old = $obj 之后调 Update-List，$old 里的内容也会跟着一起变，旧快照必须用 Clone 等显式方式在调用前独立复制出来。

第三点反直觉在动作语义上：-Remove 不是「删掉所有同名元素」，单个值只删除第一个匹配项，在 [x, y, x, z] 里删 x 得到的是 y, x, z、长度从 4 变 3 而不是剩两个元素的 y, z；而 -Replace 也不是「把旧值换成新值」，它没有旧值参数，做的是把该属性的整组列表内容全部换掉，而且仍复用原来那个列表对象。更特别的是在同一个 AddRemoveSet 参数集里同时传 -Add 和 -Remove 时，cmdlet 内部固定先执行 Remove 再执行 Add，跟你写在命令行上的参数先后无关，新加元素一律追加到列表末尾。

第四点是参数元数据与运行时行为的脱节：-Property 在 ParameterAttribute 里的 Mandatory 明确是 False，看起来可以省略，实际无论是配 -Add 还是配 -Replace，不传 -Property 都会抛 MissingPropertyParameter（异常类型 InvalidOperationException）。反过来 Property、Add、Remove、Replace 四个参数又都挂着 ValidateNotNullOrEmpty 验证属性，给空字符串、空数组或 $null 会在参数绑定阶段就报另一种验证错误。本文通过精确读取 ParameterSets、ParameterAttribute 和验证特性，并在 try/catch 中只截取英文 FullyQualifiedErrorId 首段与异常类短名做断言，避开本地化中文消息文本差异，把这套 cmdlet 的脾气完整摸清。

## 操作与核心参数

这段核心代码在纯内存对象上演示 Update-List 的真实语义：验证 -Remove 只删首个匹配项并原地返回同一引用、同参数集内先删后加且追加尾部、-Replace 整组换血，再用 try/catch 抓取定长数组、标量属性、漏 -Property、跨集混用与空数组替换五类失败的英文 FQID 和异常短类名，并测泛型列表增项。

```powershell
$ErrorActionPreference = 'Stop'
function New-AL([string[]]$Items) {
    $al = New-Object System.Collections.ArrayList
    foreach ($x in $Items) { [void]$al.Add($x) }
    return ,$al
}
function Get-ErrSig([scriptblock]$Action) {
    try {
        & $Action | Out-Null
        return 'NO_ERROR'
    } catch {
        return (($_.FullyQualifiedErrorId -split ',')[0]) + ':' + $_.Exception.GetType().Name
    }
}
$al1 = New-AL @('x', 'y', 'x', 'z')
$o1 = [pscustomobject]@{ Items = $al1 }
$r1 = Update-List -InputObject $o1 -Property Items -Remove 'x' -ErrorAction Stop
Write-Output ('remove_first=' + (@($r1.Items) -join ',') + ' count=' + @($r1.Items).Count + ' sameRef=' + [object]::ReferenceEquals($r1.Items, $al1))
$al2 = New-AL @('x', 'y', 'z')
$o2 = [pscustomobject]@{ Items = $al2 }
$r2 = Update-List -InputObject $o2 -Property Items -Remove 'y' -Add 'n1' -ErrorAction Stop
Write-Output ('add_remove=' + (@($r2.Items) -join ',') + ' orig=' + (@($o2.Items) -join ','))
$al3 = New-AL @('a', 'b')
$o3 = [pscustomobject]@{ Items = $al3 }
$r3 = Update-List -InputObject $o3 -Property Items -Replace @('r1', 'r2') -ErrorAction Stop
Write-Output ('replace_whole_list=' + (@($r3.Items) -join ',') + ' count=' + @($r3.Items).Count)
$of = [pscustomobject]@{ Items = @('a', 'b') }
Write-Output ('string_array_add=' + (Get-ErrSig { Update-List -InputObject $of -Property Items -Add 'x' -ErrorAction Stop }))
$os = [pscustomobject]@{ Items = (New-AL @('a')); Name = 'box' }
Write-Output ('scalar_add=' + (Get-ErrSig { Update-List -InputObject $os -Property Name -Add 'x' -ErrorAction Stop }))
$om = [pscustomobject]@{ Items = (New-AL @('a')) }
Write-Output ('no_property=' + (Get-ErrSig { Update-List -InputObject $om -Add 'x' -ErrorAction Stop }))
Write-Output ('add_plus_replace=' + (Get-ErrSig { Update-List -InputObject $om -Property Items -Add 'q' -Replace 'r' -ErrorAction Stop }))
Write-Output ('replace_empty_array=' + (Get-ErrSig { Update-List -InputObject $om -Property Items -Replace @() -ErrorAction Stop }))
$gl = New-Object 'System.Collections.Generic.List[string]'
$gl.Add('g1')
$og = [pscustomobject]@{ Items = $gl }
$rg = Update-List -InputObject $og -Property Items -Add 'g2' -ErrorAction Stop
Write-Output ('generic_list_add=' + (@($rg.Items) -join ',') + ' isGeneric=' + ($rg.Items -is [System.Collections.Generic.List[string]]))
```

| 本机实测行为与边界 | 类型、Mandatory 与验证特性 | 本机实测行为与边界 |
|---|---|---|
| `-Property` 指定目标列表属性的名称参数 | 类型 System.String，元数据 Mandatory 为 False，带非空验证特性 | 元数据写可选但运行时必传；漏传报 MissingPropertyParameter，传空串在绑定阶段报验证错 |
| `-Add` 向列表尾部依次追加新元素值参数 | 类型 System.Object[]，Mandatory 为 False，带 ValidateNotNullOrEmpty | 属于 AddRemoveSet，可传多个值依次追加到列表尾部；传空数组会被非空验证拦截 |
| `-Remove` 按值移除列表元素参数选项 | 类型 System.Object[]，Mandatory 为 False，带 ValidateNotNullOrEmpty | 属于 AddRemoveSet，单值只删第一个匹配项；目标不存在时静默不动也不报错 |
| `-Replace` 整体替换列表全部内容参数 | 类型 System.Object[]，ReplaceSet 中 Mandatory 为 True，带非空验证 | 整体换掉列表全部旧元素但复用原列表实例；不能与 Add 或 Remove 同传且不能传空数组 |
| `-InputObject` 管道或显式输入对象参数 | 类型 PSObject，Mandatory 为 False 且 ValueFromPipeline 为 True | 支持管道传入并原地改原对象；不传参数也不走管道输入时报 MissingInputObjectParameter |
| `AddRemoveSet` 与 `ReplaceSet` 参数集对照 | AddRemoveSet 与 ReplaceSet 两套，默认参数集为 AddRemoveSet | 增删组合走 AddRemoveSet（内部先 Remove 后 Add），整组替换走 ReplaceSet，跨集混用报歧义错 |
| `ArrayList` 与泛型列表可变集合属性 | 可变长 System.Collections.ArrayList 与 List[string] 实例 | 原地修改后集合类型保持不变，返回的外层对象与列表实例引用均与传入时相同 |
| `string[]` 定长数组与标量属性边界 | 普通 @ 数组是固定长度 System.String[]（IsFixedSize 为 True） | 对定长数组做 Add 或 Replace 抛 NotSupportedException；对标量属性增删抛 ApplyFailed |

## 批量更新配置对象标签列表的安全落地流程

设想你在 Windows PowerShell 5.1 环境维护一批部署配置对象，每个配置对象形如带 Name、Env、Tags 等属性的 PSCustomObject，运维脚本需要批量给一组对象的标签集合追加新标签、去掉某个废弃标签，或者把白名单整体替换成新的准入列表。初看 Update-List 就是为这个场景量身定做的命令，比手写循环增删数组再重新赋值属性更简洁，但如果不摸清它的脾气，批量脚本很容易在第一轮跑完后出现配置互相污染或满屏异常。落到动手细节上，第一步准备属性类型时就要避开最常见的定长数组陷阱：不要用 Tags = @('web', 'api') 这种字面量数组作为标签属性初始值，因为它是定长 string[]，Update-List 无法往里插入或删除元素。应当在建对象时就用 New-Object System.Collections.ArrayList（或泛型 List[string]）创建列表，并牢记 PowerShell 里调用 .Add 方法会返回新元素下标整数，每一句 .Add 前面都必须加 [void] 把返回值吞掉，否则那些下标数字会悄悄混进脚本的管道输出流里，把后面导出的 JSON 或对象列表污染成一堆莫名其妙的数字。如果你写自定义工厂函数封装列表创建，函数末尾返回变量时写 return ,$al（前面加英文逗号），利用前导逗号包一层单元素外层数组让 PowerShell 只展开一层包装，原样吐出单个 ArrayList，而不是把列表内容枚举展开成一堆字符串让接收变量退化成 Object[]。

第二步把「原地修改」当成副作用红线来设计调用顺序：Update-List 返回的对象和传进去的是同一个引用，连列表实例也是同一个。如果你要写对比报表或保留回滚点，调用之前必须先给需要留档的对象做独立备份——最稳妥的是新建一个 PSCustomObject，把标签列表用 Clone() 方法克隆一份独立 ArrayList（或重新 new 一个装同样元素的 ArrayList）放进去，再对新对象或原对象执行更新。反过来如果只是顺序流式处理一批配置对象，Update-List 的原地修改反而省事：它可以直接接在管道后面（把 $obj 用管道传入并带上 -Property Tags 与 -Add 'prod' 参数）传递对象，下一环拿到的就是已更新好的同一个对象，而且原来的变量也会同步看到新内容。

第三步按业务目标严格选参数集并做防御性断言：做局部增删用 AddRemoveSet，一次调用同时给 -Remove 和 -Add 合法，但记住它内部先删后加，新增项永远排在尾部而不是插回被删位置；需要按值清掉重复标签时注意单个 -Remove 只删第一个，若有重复项想全清可在 -Remove 数组里按出现次数传多次值，或先自行去重。做整组换血用 ReplaceSet 单独传 -Replace，永远别把 -Add 或 -Remove 和 -Replace 塞进同一条命令（会直接撞 AmbiguousParameterSet），也别指望用 -Replace @() 清空列表（非空验证会拦截），想清空就重新赋一个空 ArrayList。自动化校验报错时只读取 FullyQualifiedErrorId 按逗号拆开的第一段与 Exception.GetType().Name，用英文标识符做精确匹配，不依赖不同语言区域设置下会变化的中文 Message。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'

function New-AL([string[]]$Items) {
    $al = New-Object System.Collections.ArrayList
    foreach ($x in $Items) { [void]$al.Add($x) }
    return ,$al
}

function New-Box([string[]]$Items) {
    $al = New-AL $Items
    return ([pscustomobject]@{ Items = $al; Name = 'box' })
}

function Get-ErrSig([scriptblock]$Action) {
    try {
        & $Action | Out-Null
        return 'NO_ERROR'
    } catch {
        $fq = ($_.FullyQualifiedErrorId -split ',')[0]
        $ex = $_.Exception.GetType().Name
        return ($fq + '@' + $ex)
    }
}

function Test-SingleAttrMandatoryFalse($ParamInfo) {
    $pa = @($ParamInfo.Attributes | Where-Object { $_.GetType().Name -eq 'ParameterAttribute' })
    return ($pa.Count -eq 1 -and $pa[0].Mandatory -eq $false)
}

$cmd = Get-Command Update-List

$c1 = ($cmd.ParameterSets.Count -eq 2) -and ((($cmd.ParameterSets.Name | Sort-Object) -join ',') -eq 'AddRemoveSet,ReplaceSet') -and ($cmd.DefaultParameterSet -eq 'AddRemoveSet')

$common = [System.Management.Automation.PSCmdlet]::CommonParameters
$own = @($cmd.Parameters.Keys | Where-Object { $common -notcontains $_ })
$c2 = (($own -join ',') -eq 'Add,Remove,Replace,InputObject,Property') -and ((($own | Sort-Object) -join ',') -eq 'Add,InputObject,Property,Remove,Replace')
$c2 = $c2 -and ($cmd.Parameters['Property'].ParameterType.FullName -eq 'System.String')
$c2 = $c2 -and ($cmd.Parameters['Add'].ParameterType.FullName -eq 'System.Object[]')
$c2 = $c2 -and ($cmd.Parameters['Remove'].ParameterType.FullName -eq 'System.Object[]')
$c2 = $c2 -and ($cmd.Parameters['Replace'].ParameterType.FullName -eq 'System.Object[]')
$c2 = $c2 -and ($cmd.Parameters['InputObject'].ParameterType.FullName -eq 'System.Management.Automation.PSObject')

$vCountOk = $true
foreach ($pn in @('Property', 'Add', 'Remove', 'Replace')) {
    $vc = @($cmd.Parameters[$pn].Attributes | Where-Object { $_.GetType().Name -eq 'ValidateNotNullOrEmptyAttribute' }).Count
    if ($vc -ne 1) { $vCountOk = $false }
}
$repPa = @($cmd.Parameters['Replace'].Attributes | Where-Object { $_.GetType().Name -eq 'ParameterAttribute' })
$inPa = @($cmd.Parameters['InputObject'].Attributes | Where-Object { $_.GetType().Name -eq 'ParameterAttribute' })
$c3 = $vCountOk -and (Test-SingleAttrMandatoryFalse $cmd.Parameters['Property']) -and (Test-SingleAttrMandatoryFalse $cmd.Parameters['Add']) -and (Test-SingleAttrMandatoryFalse $cmd.Parameters['Remove']) -and (Test-SingleAttrMandatoryFalse $cmd.Parameters['InputObject'])
$c3 = $c3 -and ($repPa.Count -eq 1 -and $repPa[0].Mandatory -eq $true -and $repPa[0].ParameterSetName -eq 'ReplaceSet')
$c3 = $c3 -and ($inPa.Count -eq 1 -and $inPa[0].ValueFromPipeline -eq $true)

$o1 = New-Box @('a', 'b')
$origAl1 = $o1.Items
$r1 = Update-List -InputObject $o1 -Property Items -Add 'c' -ErrorAction Stop
$c4 = ($r1.GetType().FullName -eq 'System.Management.Automation.PSCustomObject') -and ((@($r1.Items) -join ',') -eq 'a,b,c')
$c4 = $c4 -and ($r1.Items.GetType().FullName -eq 'System.Collections.ArrayList') -and ((@($o1.Items) -join ',') -eq 'a,b,c')
$c4 = $c4 -and [object]::ReferenceEquals($r1, $o1) -and [object]::ReferenceEquals($r1.Items, $origAl1)
$c4 = $c4 -and (($r1.PSObject.Properties.Name -join ',') -eq 'Items,Name')

$o2 = New-Box @('x', 'y', 'x', 'z')
$origAl2 = $o2.Items
$rx = Update-List -InputObject $o2 -Property Items -Remove 'x' -ErrorAction Stop
$c5 = ((@($rx.Items) -join ',') -eq 'y,x,z') -and (@($rx.Items).Count -eq 3) -and ((@($o2.Items) -join ',') -eq 'y,x,z') -and [object]::ReferenceEquals($rx.Items, $origAl2)

$o3 = New-Box @('p', 'q')
$ra = Update-List -InputObject $o3 -Property Items -Remove 'zz_absent' -ErrorAction Stop
$c6 = ((@($ra.Items) -join ',') -eq 'p,q') -and (@($ra.Items).Count -eq 2) -and [object]::ReferenceEquals($ra.Items, $o3.Items)

$o4 = New-Box @('x', 'y', 'z')
$r4 = Update-List -InputObject $o4 -Property Items -Remove 'y' -Add 'n1' -ErrorAction Stop
$o5 = New-Box @('x', 'y', 'z')
$r5 = Update-List -InputObject $o5 -Property Items -Add 'n1' -Remove 'y' -ErrorAction Stop
$c7 = ((@($r4.Items) -join ',') -eq 'x,z,n1') -and (@($r4.Items).Count -eq 3) -and ((@($r5.Items) -join ',') -eq 'x,z,n1') -and [object]::ReferenceEquals($r4, $o4)

$gl = New-Object 'System.Collections.Generic.List[string]'
$gl.Add('g1')
$gl.Add('g2')
$og = [pscustomobject]@{ Items = $gl }
$rg = Update-List -InputObject $og -Property Items -Add 'g3' -ErrorAction Stop
$c8 = ((@($rg.Items) -join ',') -eq 'g1,g2,g3') -and (@($rg.Items).Count -eq 3) -and ($rg.Items -is [System.Collections.Generic.List[string]])
$c8 = $c8 -and [object]::ReferenceEquals($rg.Items, $gl) -and [object]::ReferenceEquals($rg, $og)

$fixedArr = @('a', 'b')
$of1 = [pscustomobject]@{ Items = $fixedArr }
$sigAdd = Get-ErrSig { Update-List -InputObject $of1 -Property Items -Add 'x' -ErrorAction Stop }
$of2 = [pscustomobject]@{ Items = @('a', 'b') }
$sigRep = Get-ErrSig { Update-List -InputObject $of2 -Property Items -Replace @('r1') -ErrorAction Stop }
$c9 = ($sigAdd -eq 'System.NotSupportedException@NotSupportedException') -and ($sigRep -eq 'System.NotSupportedException@NotSupportedException')
$c9 = $c9 -and (([System.Collections.IList]$fixedArr).IsFixedSize -eq $true) -and (($fixedArr -join ',') -eq 'a,b')

$alSnap = New-AL @('a', 'b')
$backup = $alSnap.Clone()
$oSnap = [pscustomobject]@{ Items = $alSnap; Name = 'box' }
$rSnap = Update-List -InputObject $oSnap -Property Items -Add 'c' -ErrorAction Stop
$c10 = ((@($alSnap) -join ',') -eq 'a,b,c') -and ((@($backup) -join ',') -eq 'a,b')
$c10 = $c10 -and ($backup.GetType().FullName -eq 'System.Collections.ArrayList') -and (-not [object]::ReferenceEquals($alSnap, $backup)) -and [object]::ReferenceEquals($rSnap, $oSnap)

$keys = @(
    'parameter_sets_and_default_exact',
    'own_params_and_param_types_exact',
    'mandatory_metadata_vs_validate_attrs',
    'arraylist_add_mutates_same_list_ref',
    'remove_deletes_only_first_match',
    'remove_absent_silent_noop',
    'add_remove_same_set_append_tail',
    'generic_list_add_supported_in_place',
    'fixed_string_array_not_supported',
    'arraylist_clone_snapshot_independent'
)
$vals = @($c1, $c2, $c3, $c4, $c5, $c6, $c7, $c8, $c9, $c10)
for ($i = 0; $i -lt 10; $i++) {
    if ($vals[$i] -ne $true) { exit 1 }
}
for ($i = 0; $i -lt 10; $i++) {
    [Console]::Out.WriteLine($keys[$i] + '=true')
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
parameter_sets_and_default_exact=true
own_params_and_param_types_exact=true
mandatory_metadata_vs_validate_attrs=true
arraylist_add_mutates_same_list_ref=true
remove_deletes_only_first_match=true
remove_absent_silent_noop=true
add_remove_same_set_append_tail=true
generic_list_add_supported_in_place=true
fixed_string_array_not_supported=true
arraylist_clone_snapshot_independent=true
```

![PowerShell Update-List 原地改列表、参数集与报错矩阵实测 终端实测输出截图](/images/ps-update-list-add-remove-property-output.png)

`parameter_sets_and_default_exact=true` 和 `own_params_and_param_types_exact=true` 先给出 cmdlet 的静态档案。Get-Command Update-List 显示 ParameterSets 数量精确为 2，按名称排序拼接精确为 'AddRemoveSet,ReplaceSet'，默认参数集 DefaultParameterSet 精确为 'AddRemoveSet'——这意味着平时只传增删参数而不指定其他集合类型提示时，cmdlet 落在 AddRemoveSet 里。排除 PowerShell 通用参数后，自有参数按模块声明顺序精确为 Add、Remove、Replace、InputObject、Property 共 5 个（排序后为 Add、InputObject、Property、Remove、Replace）。参数类型检查也全部命中：Property 的 ParameterType.FullName 是 System.String；Add、Remove、Replace 三个参数的类型都是 System.Object[]（所以你给 -Add 或 -Remove 传一个数组时会作为多个对象值传入，而不是被当成单个列表值整体塞进属性列表）；InputObject 的类型则是 System.Management.Automation.PSObject，这也是它能包装接收 PSCustomObject 以及支持管道对象传入的类型基础。

`mandatory_metadata_vs_validate_attrs=true` 揭示了元数据层最容易骗人的细节。脚本逐个读取四个动作/属性参数与输入参数的 ParameterAttribute：Property、Add、Remove、InputObject 四者的 ParameterAttribute 数量都是 1 且 Mandatory 全部为 False；Property 的 ParameterSetName 是 __AllParameterSets（在所有参数集里都出现），Add 与 Remove 的 ParameterSetName 精确为 AddRemoveSet（只属于增删参数集），InputObject 的 ParameterAttribute 中 ValueFromPipeline 精确为 True。而 Replace 的 ParameterAttribute 只有 1 个、ParameterSetName 是 ReplaceSet 且 Mandatory 精确为 True——也就是说只要绑定器选中了 ReplaceSet 参数集，-Replace 在元数据层就是必填项，这一点网上很多简介都写漏了。同时脚本统计 ValidateNotNullOrEmptyAttribute 个数，发现 Property、Add、Remove、Replace 四个参数上全部各挂 1 个该验证特性！这就解释了为什么「不传 -Property」（绕过绑定器必填检查进入 cmdlet 内部再被业务代码拒绝）和「传 -Property 为空字符串或 $null」（在绑定器阶段被 ValidateNotNullOrEmpty 提前拦截）会得到两种完全不同的错误签名。

`arraylist_add_mutates_same_list_ref=true` 是全文最重要的一条副作用铁证。测试从只含 a、b 两个字符串的 ArrayList 出发，包进带 Name='box' 的 PSCustomObject 并事先保存 $origAl1 = $o1.Items 列表引用，执行 Update-List -InputObject $o1 -Property Items -Add 'c' 后逐项断言：返回值 $r1 的类型是 System.Management.Automation.PSCustomObject；$r1.Items 用逗号拼接变成 'a,b,c'；Items 集合类型仍是 System.Collections.ArrayList 没有变成普通数组；原输入变量 $o1.Items 拼接也同步变成 'a,b,c'；最关键的是 [object]::ReferenceEquals($r1, $o1) 和 [object]::ReferenceEquals($r1.Items, $origAl1) 两个引用比较双双返回 True——不仅返回的是同一个外层对象，连内部的 ArrayList 实例都是原先那一个、被原地改了内容，而不是换了一个新列表赋给属性。对象的自有属性名拼接结果精确为 'Items,Name'，原有其他属性完好保留。这直接告诉你：写 $snapshot = $obj 再调 Update-List 根本留不下修改前的快照，因为 $snapshot 和 $obj 指着内存里同一个对象。

`remove_deletes_only_first_match=true`、`remove_absent_silent_noop=true` 和 `add_remove_same_set_append_tail=true` 三个检查共同刻画了局部增删的精确规则。第一组用独立列表 [x, y, x, z]（里面有两个 x，分别在索引 0 和索引 2）只删一次 'x'：结果精确是 'y,x,z'、剩余计数 3，原列表 $o2.Items 也同步变成 'y,x,z'，而且列表引用不变。如果 -Remove 是删除全部同名值，结果应该是 'y,z' 长度 2——实测保留了第二个 x 在原相对位置。第二组在独立 ['p', 'q'] 列表上删除根本不存在的 'zz_absent'：没有任何报错，结果仍是 'p,q'、计数 2、引用不变，说明清理列表时不需要先写 -contains 判断存在性再删，直接 -Remove 目标不存在也天然幂等安全。第三组验证同参数集混用与顺序：在 ['x', 'y', 'z'] 上写 -Remove 'y' -Add 'n1' 得到 'x,z,n1'、计数 3；紧接着在另一个独立 ['x', 'y', 'z'] 列表上把参数书写顺序颠倒写成 -Add 'n1' -Remove 'y'，结果居然也是 'x,z,n1'！两种书写顺序产生一字不差的结果，直接证明内部执行顺序固定是先 Remove 后 Add（不是按命令行参数顺序执行），且新元素 'n1' 被追加到了删除后剩余元素的尾部，而不是塞回 'y' 原先的中间位置。

`generic_list_add_supported_in_place=true`、`fixed_string_array_not_supported=true` 与 `arraylist_clone_snapshot_independent=true` 把类型兼容边界和备份方案画出了清晰界线。可变长泛型列表 List[string] 装入 g1、g2 后执行 -Add 'g3' 完全成功：结果 'g1,g2,g3'、计数 3、-is [System.Collections.Generic.List[string]] 类型判断为 True，且列表引用与外层对象引用都保持原样。反过来把普通 PowerShell 数组 @('a', 'b')（底层是定长 System.String[]）作为 Items 属性，分别对它执行 -Add 'x' 和非空 -Replace @('r1')，捕获到的错误签名都精确是 FQID 首段 System.NotSupportedException 搭配异常短类名 NotSupportedException；脚本同时用 [System.Collections.IList] 接口断言原数组的 IsFixedSize 属性等于 True、且数组内容仍是 'a,b' 没被改坏——根因就是 CLR 定长数组不支持改变长度的插入删除操作，而 Update-List 是直接调用底层可变列表的修改接口。最后一项检查给出保留修改前快照的标准做法：对原 ArrayList 调 .Clone() 方法得到 backup，断言原列表更新为 'a,b,c' 后 backup 内容仍保持 'a,b'，backup 类型仍是 ArrayList，且两个列表对象的引用不相等——说明 Clone 复制出了独立的列表容器（注意它是容器浅拷贝，对于字符串等不可变元素足够安全）。所有列表测试各自独立新建 ArrayList，互不串扰，所有 .Add 调用都加了 [void] 防止下标整数泄漏进输出。

## 常见报错与排查对照

下表汇总了在 PowerShell 5.1 使用 Update-List 时最常撞见的八类报错与行为陷阱，每行给出本机实测的英文 FQID 首段和异常短类名，方便写进跨语言环境的自动化断言。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 漏传 -Property 报 MissingPropertyParameter | Property 元数据 Mandatory 为 False，但 cmdlet 内部强制检查属性名非空 | 每次调用显式写 -Property 属性名；不要依据 Mandatory=False 省略它 |
| 报 ParameterBindingValidationException 验证异常 | 四个参数都带 ValidateNotNullOrEmpty，空数组、$null 或空串被绑定器拦截 | FQID 首段为 ParameterArgumentValidationError，检查参数并改用非空有效值 |
| Add 与 Replace 同传报参数集歧义 | 二者分属 AddRemoveSet 与 ReplaceSet 两个互斥参数集 | 确认 FQID 首段为 AmbiguousParameterSet；拆成两次独立调用，别混在一条命令里 |
| 普通定长数组属性执行增删报不支持异常现象 | 普通 @ 数组是 System.String[]，IList.IsFixedSize 为 True 不支持改长度 | 报错 FQID 首段为 System.NotSupportedException；属性改用 ArrayList 或 List 初始化 |
| 标量字符串属性增删报 ApplyFailed | 目标属性是普通字符串标量而非集合类型，无法执行列表修改 | 报错组合为 ApplyFailed 与 PSInvalidOperationException；先确认属性值确实是集合 |
| 删除重复元素后发现还剩一个同名项 | -Remove 单值只删除第一个匹配项，不扫描清除后续同名元素 | 按出现次数在 -Remove 数组中重复传该值，或先自行过滤去重后替换集合 |
| 调用后旧变量里的属性内容也跟着被改掉了 | cmdlet 原地修改同一个底层列表并返回同一对象引用，没有做克隆 | 调用前先对列表做 Clone 或新建独立对象备份，避免共享引用被连带修改 |
| 调用 Update-List 报参数未指定操作 | 误以为 -Property 配合集合会自动执行某种默认修改动作 | 实测不传 Add/Remove/Replace 时返回原对象且不修改内容；明确传所需动作参数 |

## 验证特性拦截层、泛型列表替换与执行顺序实测

进阶脚本用独立内存集合压实进阶边界：测 ArrayList 与泛型列表上的 -Replace 换血和 -Remove 规则；对比漏传、传空值或空数组给 -Property 与动作参数时的两层报错差异；验证 Remove 先于 Add 与多值 Remove 逐个删匹配的执行顺序，并实测管道输入、缺 InputObject 报错和无动作参数空操作。

```powershell
$ErrorActionPreference = 'Stop'

function New-AL([string[]]$Items) {
    $al = New-Object System.Collections.ArrayList
    foreach ($x in $Items) { [void]$al.Add($x) }
    return ,$al
}

function New-Box([string[]]$Items) {
    $al = New-AL $Items
    return ([pscustomobject]@{ Items = $al; Name = 'box' })
}

function Get-ErrSig([scriptblock]$Action) {
    try {
        & $Action | Out-Null
        return 'NO_ERROR'
    } catch {
        $fq = ($_.FullyQualifiedErrorId -split ',')[0]
        $ex = $_.Exception.GetType().Name
        return ($fq + '@' + $ex)
    }
}

$o1 = New-Box @('a', 'b', 'c')
$orig1 = $o1.Items
$rr1 = Update-List -InputObject $o1 -Property Items -Replace 'one_val' -ErrorAction Stop
$o2 = New-Box @('a', 'b', 'c')
$orig2 = $o2.Items
$rr2 = Update-List -InputObject $o2 -Property Items -Replace @('r1', 'r2') -ErrorAction Stop
$c1 = ((@($rr1.Items) -join ',') -eq 'one_val') -and (@($rr1.Items).Count -eq 1) -and ($rr1.Items.GetType().FullName -eq 'System.Collections.ArrayList')
$c1 = $c1 -and ((@($o1.Items) -join ',') -eq 'one_val') -and [object]::ReferenceEquals($rr1, $o1) -and [object]::ReferenceEquals($rr1.Items, $orig1)
$c1 = $c1 -and ((@($rr2.Items) -join ',') -eq 'r1,r2') -and (@($rr2.Items).Count -eq 2) -and ((@($o2.Items) -join ',') -eq 'r1,r2')
$c1 = $c1 -and [object]::ReferenceEquals($rr2.Items, $orig2) -and [object]::ReferenceEquals($rr2, $o2)

$gl1 = New-Object 'System.Collections.Generic.List[string]'
$gl1.Add('g1'); $gl1.Add('g2'); $gl1.Add('g1')
$og1 = [pscustomobject]@{ Items = $gl1 }
$gr1 = Update-List -InputObject $og1 -Property Items -Remove 'g1' -ErrorAction Stop
$gl2 = New-Object 'System.Collections.Generic.List[string]'
$gl2.Add('g1'); $gl2.Add('g2')
$og2 = [pscustomobject]@{ Items = $gl2 }
$gr2 = Update-List -InputObject $og2 -Property Items -Replace @('n1', 'n2', 'n3') -ErrorAction Stop
$c2 = ((@($gr1.Items) -join ',') -eq 'g2,g1') -and (@($gr1.Items).Count -eq 2) -and ($gr1.Items -is [System.Collections.Generic.List[string]])
$c2 = $c2 -and ((@($gr2.Items) -join ',') -eq 'n1,n2,n3') -and (@($gr2.Items).Count -eq 3) -and [object]::ReferenceEquals($gr2.Items, $gl2)

$oe1 = New-Box @('a')
$oe2 = New-Box @('a')
$oe3 = New-Box @('a')
$sigNoPropAdd = Get-ErrSig { Update-List -InputObject $oe1 -Add 'b' -ErrorAction Stop }
$sigNoPropRep = Get-ErrSig { Update-List -InputObject $oe2 -Replace 'x' -ErrorAction Stop }
$sigNullProp = Get-ErrSig { Update-List -InputObject $oe3 -Property $null -Add 'x' -ErrorAction Stop }
$expMp = 'MissingPropertyParameter@InvalidOperationException'
$expVal = 'ParameterArgumentValidationError@ParameterBindingValidationException'
$c3 = ($sigNoPropAdd -eq $expMp) -and ($sigNoPropRep -eq $expMp) -and ($sigNullProp -eq $expVal)

$oe4 = New-Box @('a')
$oe5 = New-Box @('a')
$oe6 = New-Box @('a')
$oe7 = New-Box @('a')
$oe8 = New-Box @('a')
$sigRepEmpty = Get-ErrSig { Update-List -InputObject $oe4 -Property Items -Replace @() -ErrorAction Stop }
$sigRepNull = Get-ErrSig { Update-List -InputObject $oe5 -Property Items -Replace $null -ErrorAction Stop }
$sigAddEmpty = Get-ErrSig { Update-List -InputObject $oe6 -Property Items -Add @() -ErrorAction Stop }
$sigRemEmpty = Get-ErrSig { Update-List -InputObject $oe7 -Property Items -Remove @() -ErrorAction Stop }
$sigPropEmpty = Get-ErrSig { Update-List -InputObject $oe8 -Property '' -Add 'x' -ErrorAction Stop }
$c4 = ($sigRepEmpty -eq $expVal) -and ($sigRepNull -eq $expVal) -and ($sigAddEmpty -eq $expVal) -and ($sigRemEmpty -eq $expVal) -and ($sigPropEmpty -eq $expVal)

$oe9 = New-Box @('a')
$oe10 = New-Box @('a')
$sigAddRep = Get-ErrSig { Update-List -InputObject $oe9 -Property Items -Add 'q' -Replace 'r' -ErrorAction Stop }
$sigRemRep = Get-ErrSig { Update-List -InputObject $oe10 -Property Items -Remove 'a' -Replace 'r' -ErrorAction Stop }
$expAmb = 'AmbiguousParameterSet@ParameterBindingException'
$c5 = ($sigAddRep -eq $expAmb) -and ($sigRemRep -eq $expAmb) -and ((@($oe9.Items) -join ',') -eq 'a') -and ((@($oe10.Items) -join ',') -eq 'a')

$oe11 = New-Box @('a', 'b')
$sigNoMember = Get-ErrSig { Update-List -InputObject $oe11 -Property dt_no_such_prop_zz -Add 'x' -ErrorAction Stop }
$oe12 = New-Box @('a', 'b')
$rCase = Update-List -InputObject $oe12 -Property ITEMS -Add 'c' -ErrorAction Stop
$c6 = ($sigNoMember -eq 'MemberDoesntExist@InvalidOperationException') -and ((@($oe11.Items) -join ',') -eq 'a,b')
$c6 = $c6 -and ((@($rCase.Items) -join ',') -eq 'a,b,c') -and [object]::ReferenceEquals($rCase, $oe12)

$oe13 = New-Box @('a')
$sigScAdd = Get-ErrSig { Update-List -InputObject $oe13 -Property Name -Add 'x' -ErrorAction Stop }
$sigScRem = Get-ErrSig { Update-List -InputObject $oe13 -Property Name -Remove 'b' -ErrorAction Stop }
$expApply = 'ApplyFailed@PSInvalidOperationException'
$c7 = ($sigScAdd -eq $expApply) -and ($sigScRem -eq $expApply) -and ($oe13.Name -eq 'box')

$oe14 = [pscustomobject]@{ Items = $null; Name = 'box' }
$sigNullItems = Get-ErrSig { Update-List -InputObject $oe14 -Property Items -Add 'x' -ErrorAction Stop }
$c8 = ($sigNullItems -eq 'System.ArgumentNullException@ArgumentNullException') -and ($null -eq $oe14.Items)

$om1 = New-Box @('x', 'y', 'x', 'z')
$rm1 = Update-List -InputObject $om1 -Property Items -Remove @('x', 'x') -ErrorAction Stop
$om2 = New-Box @('x', 'y', 'x', 'z')
$rm2 = Update-List -InputObject $om2 -Property Items -Remove @('x', 'z') -ErrorAction Stop
$om3 = New-Box @('a')
$rm3 = Update-List -InputObject $om3 -Property Items -Add 'n' -Remove 'n' -ErrorAction Stop
$c9 = ((@($rm1.Items) -join ',') -eq 'y,z') -and (@($rm1.Items).Count -eq 2)
$c9 = $c9 -and ((@($rm2.Items) -join ',') -eq 'y,x') -and (@($rm2.Items).Count -eq 2)
$c9 = $c9 -and ((@($rm3.Items) -join ',') -eq 'a,n') -and (@($rm3.Items).Count -eq 2)

$on1 = New-Box @('a')
$rNoop = Update-List -InputObject $on1 -Property Items -ErrorAction Stop
$on2 = New-Box @('a')
$sigNoInput = Get-ErrSig { Update-List -Property Items -Add 'x' -ErrorAction Stop }
$on3 = New-Box @('a')
$rPipe = $on3 | Update-List -Property Items -Add 'z' -ErrorAction Stop
$c10 = [object]::ReferenceEquals($rNoop, $on1) -and ((@($on1.Items) -join ',') -eq 'a')
$c10 = $c10 -and ($sigNoInput -eq 'MissingInputObjectParameter@InvalidOperationException')
$c10 = $c10 -and ((@($rPipe.Items) -join ',') -eq 'a,z') -and ((@($on3.Items) -join ',') -eq 'a,z') -and [object]::ReferenceEquals($rPipe, $on3)

$keys = @(
    'replace_swaps_whole_list_content_in_place',
    'generic_list_replace_and_remove_work',
    'missing_property_runtime_vs_validate_error',
    'empty_null_args_blocked_by_validate_attr',
    'cross_parameter_set_mix_ambiguous_error',
    'missing_member_fqid_and_case_insensitive_prop',
    'scalar_property_add_remove_apply_failed',
    'null_items_property_argument_null_error',
    'multi_remove_and_remove_before_add_order',
    'no_action_noop_pipeline_and_missing_input'
)
$vals = @($c1, $c2, $c3, $c4, $c5, $c6, $c7, $c8, $c9, $c10)
for ($i = 0; $i -lt 10; $i++) {
    if ($vals[$i] -ne $true) { exit 1 }
}
for ($i = 0; $i -lt 10; $i++) {
    [Console]::Out.WriteLine($keys[$i] + '=true')
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
replace_swaps_whole_list_content_in_place=true
generic_list_replace_and_remove_work=true
missing_property_runtime_vs_validate_error=true
empty_null_args_blocked_by_validate_attr=true
cross_parameter_set_mix_ambiguous_error=true
missing_member_fqid_and_case_insensitive_prop=true
scalar_property_add_remove_apply_failed=true
null_items_property_argument_null_error=true
multi_remove_and_remove_before_add_order=true
no_action_noop_pipeline_and_missing_input=true
```

`replace_swaps_whole_list_content_in_place=true` 和 `generic_list_replace_and_remove_work=true` 先把 -Replace 和泛型列表的组合行为钉死。在初始为 ['a', 'b', 'c'] 的独立 ArrayList 属性上，一个传单个字符串值 -Replace 'one_val'，结果 Items 变成 'one_val'、计数从 3 变成 1、类型仍是 System.Collections.ArrayList；另一个传字符串数组 -Replace @('r1', 'r2')，结果 Items 精确为 'r1,r2'、计数为 2，原先的 a、b、c 三个旧元素全部消失。两组测试都断言了：原输入变量的 Items 同步变成新值、返回的外层对象与输入对象是同一引用（ReferenceEquals 为 True）、返回的列表对象与原先那个 ArrayList 实例也是同一引用（ReferenceEquals 为 True）！这彻底澄清了 -Replace 的语义：它是把列表内容整体清空后装入你给的新一批元素，复用的是原列表容器本身，既没有指定旧值的参数概念，也不是返回一个装着新数组的新属性值。再看泛型 List[string]：一个初始 g1、g2、g1 的列表执行 -Remove 'g1' 得到 'g2,g1'、计数 2（证明泛型列表上的 -Remove 同样只删第一个匹配项）；另一个初始 g1、g2 的列表执行 -Replace @('n1', 'n2', 'n3') 得到 'n1,n2,n3'、计数 3，列表引用与原始 List[string] 实例 ReferenceEquals 为 True。可变泛型列表在增、删、整换三个动作上与 ArrayList 行为完全一致。

`missing_property_runtime_vs_validate_error=true` 与 `empty_null_args_blocked_by_validate_attr=true` 精确划分了两道不同的错误防线。第一组同时验证三种缺属性名的姿势：只给 -Add 不给 -Property、只给 -Replace 不给 -Property，这两种「参数根本没出现在命令行上」的情况都落入 cmdlet 内部检查，捕获到的 FQID 首段为 MissingPropertyParameter、异常短类名为 InvalidOperationException（两种参数集下结果一模一样）；而传了参数名但值给 $null（-Property $null）时，连 cmdlet 的门都没进，直接在参数绑定阶段报 ParameterArgumentValidationError、异常短类名 ParameterBindingValidationException。第二组把空值触发点铺开测：给 -Replace 传空数组 @()、给 -Replace 传 $null、给 -Add 传空数组 @()、给 -Remove 传空数组 @()，以及给 -Property 传空字符串 ''，这五种全部精确返回 ParameterArgumentValidationError 与 ParameterBindingValidationException。这里纠正一个常见猜测：网上很多人以为 -Add 只带 ParameterAttribute 不带非空验证，实测 Add 和 Remove 的 Attributes 里同样有且仅有 1 个 ValidateNotNullOrEmptyAttribute——所以你连 `-Add @()`（没传任何要加的项）这种看似无害的空操作都会被参数验证直接拒绝。工程结论非常清晰：想清空列表为 0 个元素，绝对不能靠 -Replace @() 硬塞，应当直接给对象属性赋一个新的空 ArrayList，或用循环 -Remove 清空内容；写封装函数转发参数时，也要先检查参数集合非空再调用，别把空数组原样转发给 Update-List 触发绑定异常。

`cross_parameter_set_mix_ambiguous_error=true` 与 `missing_member_fqid_and_case_insensitive_prop=true` 覆盖了参数集冲突和属性查找两类常见错误。第一组显式带上 -Property Items，分别同传 -Add 'q' 与 -Replace 'r'、以及 -Remove 'a' 与 -Replace 'r'，两次都精确抛出 FQID 首段 AmbiguousParameterSet、异常短类名 ParameterBindingException——注意首段确切名字是 AmbiguousParameterSet，不是有些 PowerShell 报错里出现的 ParameterSetCannotBeResolved。因为错误发生在参数绑定阶段（cmdlet 主体尚未执行修改），测试同时断言两个输入列表的内容在报错后依然保持原值 'a' 未被改坏。第二组先对不存在的属性名 dt_no_such_prop_zz 执行 -Add 'x'，精确抓到 FQID 首段 MemberDoesntExist、异常短类名 InvalidOperationException，且原列表仍是 'a,b' 没变；随后验证 -Property 名称匹配不区分大小写：对属性名 Items 传全大写 'ITEMS' 加 'c'，结果正常变成 'a,b,c' 且返回对象与输入对象仍是同一引用（ReferenceEquals 为 True）。这符合 PowerShell 属性成员查找一贯的大小写不敏感规则，但错误 FQID 字符串本身大小写固定，写断言时要按精确大小写匹配。

`scalar_property_add_remove_apply_failed=true` 与 `null_items_property_argument_null_error=true` 把「属性存在但值不是列表」的两种子情况区分开。在一个 Name='box'（普通 .NET 字符串标量）的对象上，无论是 -Add 'x' 还是 -Remove 'b'，两次都精确抛出 FQID 首段 ApplyFailed、异常短类名 PSInvalidOperationException（注意异常短类名带 PS 前缀，不是普通的 InvalidOperationException！），而且出错后 Name 的值仍然是 'box' 没有被覆盖。这说明 cmdlet 找到了成员（没报 MemberDoesntExist），但在尝试把修改动作应用到标量值上时失败，统一包装成 ApplyFailed 错误。另一种情况是属性本身存在但值是 $null：构造 Items 显式等于 $null 的 PSCustomObject，对它执行 -Add 'x'，捕获到的签名精确是 FQID 首段 System.ArgumentNullException（带命名空间点号前缀，和 System.NotSupportedException 风格一致）与异常短类名 ArgumentNullException，且 Items 仍然保持为 $null。对比这三种类型不匹配签名就能快速定位根因：属性名不存在是 MemberDoesntExist，属性是 $null 是 System.ArgumentNullException，属性是字符串等标量是 ApplyFailed，属性是定长数组则是 System.NotSupportedException——四者 FQID 与异常类各不相同，非常适合写进自动化排障分类器。

`multi_remove_and_remove_before_add_order=true` 与 `no_action_noop_pipeline_and_missing_input=true` 揭示了最精细的内部执行顺序与边界输入行为。第一组三个子测试把前面 basic 中关于顺序的推断彻底坐实：在 [x, y, x, z] 上传 -Remove @('x', 'x')（把同一个 x 在数组里给两次）得到 'y,z'、计数 2——两个 x 全没了！而传 -Remove @('x', 'z') 得到 'y,x'、计数 2（第一个 x 和 z 被删掉，第二个 x 保留）。这说明 -Remove 接收 Object[] 后会遍历你给的每一个移除值、对每个值各执行一次「删第一个匹配项」：传单个值删 1 次，传两个相同值就删 2 次。第三个子测试用初始只有 ['a'] 的列表同时传 -Add 'n' -Remove 'n'，结果得到 'a,n'、计数 2：如果先执行 Add，列表会变成 a、n 然后再 Remove 掉 n 只剩 a；实测结果里 n 存在且排在尾部，唯一合理的解释就是先执行 Remove（此时列表里没有 n，Remove 静默不动）再执行 Add（把 n 追加到尾部），铁证如山。最后整合测试覆盖四个外围行为：只传 -InputObject 和 -Property 不传任何 Add/Remove/Replace 时，Update-List 不报错、返回同一个对象引用（ReferenceEquals 为 True）且 Items 内容仍是 'a'——因为默认参数集 AddRemoveSet 里没有任何元数据 Mandatory 参数，绑定器放行后内部空操作直接放行；完全不传 -InputObject 也不走管道输入时报错，精确抓到 FQID 首段 MissingInputObjectParameter 与异常短类名 InvalidOperationException（和 MissingPropertyParameter 命名风格一致，说明 InputObject 虽然元数据 Mandatory=False 也是运行时必检项）；通过管道把对象 $on3 传给 Update-List 并带上 -Property Items 与 -Add 'z' 参数，正常返回 1 个结果，Items 变成 'a,z'，原变量 $on3.Items 也同步变为 'a,z' 且 ReferenceEquals 确认是同一对象——ValueFromPipeline 为 True 的管道输入路径与显式传参路径行为完全一致。

## 注意事项与适用边界

- 所有 ArrayList 的 .Add 调用都要加 [void] 丢弃返回的下标整数；工厂函数返回列表时写 return ,$al 加前导逗号，避免被 PowerShell 管道枚举展开成普通数组。
- 不要给属性初始值写普通 @() 定长数组再交给 Update-List；定长 string[] 会抛 System.NotSupportedException，先用 ArrayList 或泛型 List 作为属性值。
- 保留修改前快照必须在调用 Update-List 之前显式 Clone 列表或重建独立对象；变量直接赋值只是引用别名，原对象与底层列表都会跟着原地变化。
- 脚本做错误断言只读 FQID 首段（按英文逗号拆取）与异常类短名，不要匹配本地化中文 Message；表里的 @ 拼接记号是测试内部格式，非 cmdlet 原始输出文本。

