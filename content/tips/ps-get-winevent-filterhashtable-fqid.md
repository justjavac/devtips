---
title: Get-WinEvent 只读筛选与无匹配事件 FQID 精确捕获
slug: ps-get-winevent-filterhashtable-fqid
summary: 只读掌握 FilterHashtable 过滤与 NoMatchingEventsFound 的精确捕获
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-09-11'
publishedAt: '2026-09-11'
tags:
- powershell
- winevent
- windows
- logging
- scripting
---

在 Windows 巡检脚本里用 Get-WinEvent 查事件日志，最头疼的不是查不到数据，而是「一条匹配事件都没有」时脚本突然变红、错误消息随系统语言本地化、管道输出里混进错误对象，或者因为过滤条件拼错而得到假阴性；本文在 PowerShell 5.1 上以严格只读方式实测 FilterHashtable、XPath、参数集与错误流行为，给出稳定可断言的捕获模板。

Get-WinEvent 查询本机 Application 日志不需要管理员权限，纯只读调用不会改动系统日志状态。返回记录完整类型名是 EventLogRecord：TimeCreated 为 DateTime，Id 为 Int32，RecordId 为 Int64，Level 为 Byte 且数值在 0 到 5 之间。用 MaxEvents 限制条数时，断言应写返回条数不超过上限且每条都满足过滤条件，不要硬编码日志里恰有多少条，因为在线日志随时在写入与滚动覆盖。

处理零匹配最干净的写法是 try/catch 配合显式 ErrorAction Stop。查不到事件时默认产生非终止错误：不加 Stop 或显式用 Continue 覆盖全局首选项时，脚本不中断且返回空结果，但错误仍计入全局 Error 列表。加 Stop 后被提升为可捕获终止错误，catch 住就不会往 stderr 泄漏中文本地化报错。FullyQualifiedErrorId 按逗号取首段精确为 NoMatchingEventsFound，跨语言区域稳定可靠。

不能把所有错误都当成加 Continue 就能忽略的非终止错误。FilterHashtable 漏写日志来源键时报 LogProviderOrPathNeeded 属于终止错误，即使显式传 Continue 或 SilentlyContinue 也照样抛出，只能靠 try/catch 接住；MaxEvents 传 0 或负数报参数校验错，混传互斥参数集参数报参数集歧义错，同样在 Continue 下照常抛异常。分清这三层分类才不会留下未捕获致命异常。

## 操作与核心参数

下面这段 PowerShell 5.1 代码严格只读地查询本机 Application 日志与配置，演示记录类型、ToXml 结构、容量属性名、Level 4 过滤，以及用 try/catch 捕获零匹配错误码。全程不写入或清空任何事件日志，输出固定不变。

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Get-FqidPrefix([scriptblock]$Action) {
    try {
        $null = & $Action
        return 'NO_THROW'
    } catch {
        return ($_.FullyQualifiedErrorId -split ',')[0]
    }
}

$r = @(Get-WinEvent -LogName 'Application' -MaxEvents 1 -ErrorAction Stop)
Write-Output ("got_record=" + ($r.Count -eq 1))
if ($r.Count -eq 1) {
    $rec = $r[0]
    Write-Output ("type_ok=" + ($rec.GetType().FullName -eq 'System.Diagnostics.Eventing.Reader.EventLogRecord'))
    [xml]$x = $rec.ToXml()
    Write-Output ("xml_root_event=" + ($x.DocumentElement.LocalName -eq 'Event'))
}

$cfg = Get-WinEvent -ListLog 'Application' -ErrorAction Stop
Write-Output ("max_size_prop_ok=" + ($cfg.MaximumSizeInBytes -gt 0 -and $null -eq $cfg.MaximumSize))
Write-Output ("no_MaximumCount=" + ($cfg.PSObject.Properties.Name -notcontains 'MaximumCount'))

$lvl = @(Get-WinEvent -FilterHashtable @{ LogName='Application'; Level=4 } -MaxEvents 2 -ErrorAction Stop)
$allFour = @($lvl | Where-Object { $_.Level -ne 4 }).Count -eq 0
Write-Output ("filter_level4_ok=" + ($lvl.Count -le 2 -and $allFour))

$fqId = Get-FqidPrefix { Get-WinEvent -FilterHashtable @{ LogName='Application'; Id = 2147483647 } -ErrorAction Stop }
$fqTime = Get-FqidPrefix { Get-WinEvent -FilterHashtable @{ LogName='Application'; StartTime = (Get-Date).AddYears(3) } -ErrorAction Stop }
Write-Output ("impossible_id_fqid=" + $fqId)
Write-Output ("future_start_fqid=" + $fqTime)

$before = $Error.Count
$out = @(Get-WinEvent -FilterHashtable @{ LogName='Application'; Id = 2147483647 } -ErrorAction Continue 2>$null)
Write-Output ("continue_empty_and_logged=" + ($out.Count -eq 0 -and ($Error.Count - $before) -eq 1))
```

| 实测边界与注意事项 | 作用与默认规则 | 实测边界与注意事项 |
|---|---|---|
| `-FilterHashtable` 哈希表过滤参数 | 仅属于 HashQuerySet 参数集，键里可放 LogName、Id、Level、StartTime 等 | 不能在外部再与 `-LogName` 同传，否则抛 AmbiguousParameterSet；缺日志来源键抛 LogProviderOrPathNeeded |
| `-FilterXPath` 查询字符串参数 | 属于 FileSet、GetLogSet、GetProviderSet 参数集，可与 `-LogName` 组合 | 写 Level 过滤用形如 System 节点内 Level 等于 4 的表达式，条数仍建议配 `-MaxEvents` 封顶 |
| `-FilterXml` 完整 XML 查询 | 属于 XmlQuerySet 参数集，接受包含 QueryList 与 Query、Select 节点的 XML | 用 Select 子句指定日志路径与 Level 条件实测可正常返回记录，不要与 `-FilterHashtable` 混传 |
| `-MaxEvents` 条数上限与 `-Oldest` 开关 | MaxEvents 限制最多返回条数，Oldest 从最旧事件端开始读 | MaxEvents 为 0 或负数报 ParameterArgumentValidationError；Oldest 只存在于五个非列表参数集 |
| `-ListLog` 与 `-ListProvider` 元信息查询 | 分别属于 ListLogSet 与 ListProviderSet，查看日志配置或提供程序元数据 | 列表参数集都不含 MaxEvents；日志配置容量属性叫 MaximumSizeInBytes，不是 MaximumCount |
| `FullyQualifiedErrorId` 错误标识符 | PowerShell 错误记录的限定错误 ID，常以逗号后接来源命令全名 | 用 `-split ","` 取首段比对 NoMatchingEventsFound 等英文常量最干净稳定 |
| `ToXml()` 与 `EventLogRecord` 属性 | ToXml 把单条事件序列化为字符串，记录对象暴露结构化属性 | 属性含 Bookmark、Properties 等；Message 可能含换行与本地化文本，断言与日志输出里应避免直接打印 |

## 只读巡检脚本中的事件筛选与零匹配处理

假设你要写一个部署在多台 Windows 服务器上的只读健康巡检脚本，检查 Application 日志里近期的 Information 级别（Level 为 4）事件概况，或者核对某个自定义事件 ID 最近有没有出现，并把结果汇总成机器可读的文本供后续程序消费。这类脚本最容易翻车的场景是目标事件恰好零条：如果用默认的 Continue 让错误直接打印出来，输出里会混入一大段随系统界面语言变化的中文报错文本和位置信息，下游解析器立刻失效；如果把全局 `$ErrorActionPreference = 'Stop'` 一设了之却忘了 try/catch，整个巡检脚本会在第一台没匹配事件的服务器上直接中断退出，后面几十台机器都检查不到。

推荐的落地模板是：脚本开头设置 `$ErrorActionPreference = 'Stop'` 和 `$ProgressPreference = 'SilentlyContinue'`，所有正常的 `Get-WinEvent` 调用都放在 try 块里并显式带上 `-ErrorAction Stop`，外层用 catch 接住后用 `($_.FullyQualifiedErrorId -split ',')[0]` 提取限定错误码首段。只有当首段等于 `NoMatchingEventsFound` 时，才把它翻译成「该过滤条件下 0 条记录」这一正常业务结论（例如输出空数组、计数写 0 并继续巡检下一台机器）；如果是 `NoMatchingLogsFound`（日志名不存在）或 `NoMatchingProvidersFound`（提供程序不存在），则说明目标配置写错或目标角色未安装，应走配置告警分支；其余未知 FQID 再向上抛出或记入失败列表，做到错误不静默吞掉也不把正常零匹配当事故。

在构造过滤条件时还要注意几个实测出来的细节。第一，FilterHashtable 的 Level 请优先写整数（如 4 表示 Information、2 表示 Error），本机实测写整数 4 或数字字符串 '4' 都能正确过滤出 Level 为 4 的记录，而写英文级别名字符串 'Information' 或 'Error' 既不报参数错误也匹配不到任何事件，只得到 NoMatchingEventsFound——因为即使日志里明明存在 Level 2 的事件，写 `Level='Error'` 依然返回零匹配，说明它根本没有把英文名称映射成枚举值。第二，哈希表的键名拼写错误也不会报「未知键」异常：在 `@{ LogName='Application'; Level=4 }` 里多加一个 `BogusKey` 键，结果同样是零匹配错误，排错时若遇到「明明有事件却查不到」，先逐字符核对哈希表键名与 Level 写法。第三，需要多个级别或多个事件 ID 取并集时，Level 和 Id 都支持传整数数组（如 Level 为 2 和 4 的数组），每条返回记录都会落在给定集合内。

如果你的脚本还涉及日志列表或提供程序列表的枚举，避免随便用 `ProviderName='*'` 或 `-ListProvider *` 这类大通配符：本机实测由于某个第三方驱动提供程序（网卡/串口类驱动项）的清单元数据损坏，通配符查询会触发 ProviderMetadataUnavailable 或 LogInfoUnavailable 非终止错误——在 Stop 下直接中断整个命令，在 Continue 或 `2>$null` 下又可能悄悄返回不完整的部分结果。对确定性要求高的脚本，请像本文测试一样优先指定明确的 `LogName = 'Application'`，需要具体提供程序配置时就用已存在的精确 ProviderName 去查。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$script:results = @()

function Invoke-Check([string]$Name, [scriptblock]$Action) {
    $ok = $false
    try {
        $ok = [bool](& $Action)
    } catch {
        $ok = $false
    }
    $script:results += [pscustomobject]@{ Name = $Name; Ok = $ok }
}

function Get-CaughtError([scriptblock]$Action) {
    try {
        $null = & $Action
        return $null
    } catch {
        return $_
    }
}

try {
    Invoke-Check 'maxevents_record_type_and_props' {
        $recs = @(Get-WinEvent -LogName 'Application' -MaxEvents 3 -ErrorAction Stop)
        if ($recs.Count -lt 1 -or $recs.Count -gt 3) { return $false }
        foreach ($r in $recs) {
            if ($r.GetType().FullName -ne 'System.Diagnostics.Eventing.Reader.EventLogRecord') { return $false }
        }
        $r0 = $recs[0]
        return (
            ($r0.TimeCreated -is [datetime]) -and ($r0.Id -is [int]) -and ($r0.RecordId -is [long]) -and
            ($r0.Level -is [byte]) -and $r0.Level -ge 0 -and $r0.Level -le 5 -and
            $r0.LogName -eq 'Application' -and ($r0.ProviderName -is [string]) -and $r0.ProviderName.Length -gt 0
        )
    }

    Invoke-Check 'toxml_event_system_structure' {
        $recs = @(Get-WinEvent -LogName 'Application' -MaxEvents 1 -ErrorAction Stop)
        if ($recs.Count -ne 1) { return $false }
        $rawXml = $recs[0].ToXml()
        if (-not ($rawXml -is [string])) { return $false }
        [xml]$x = $rawXml
        $evIdNode = $x.SelectSingleNode('//*[local-name()="EventID"]')
        return (
            $x.DocumentElement.LocalName -eq 'Event' -and
            ($null -ne $x.Event.System) -and
            ($null -ne $x.Event.System.Channel) -and
            ($null -ne $x.Event.System.Provider) -and
            ($null -ne $evIdNode) -and
            $evIdNode.InnerText -eq [string]$recs[0].Id
        )
    }

    Invoke-Check 'listlog_property_names_exact' {
        $cfg = Get-WinEvent -ListLog 'Application' -ErrorAction Stop
        $names = $cfg.PSObject.Properties.Name
        return (
            $cfg.LogName -eq 'Application' -and
            ($names -contains 'RecordCount') -and $cfg.RecordCount -ge 0 -and
            ($names -contains 'MaximumSizeInBytes') -and $cfg.MaximumSizeInBytes -gt 0 -and
            ($names -notcontains 'MaximumCount') -and ($null -eq $cfg.MaximumSize)
        )
    }

    Invoke-Check 'parameter_sets_sorted_exact' {
        $cmd = Get-Command Get-WinEvent
        $sets = @($cmd.ParameterSets.Name | Sort-Object)
        $fhSets = @($cmd.ParameterSets | Where-Object { $_.Parameters.Name -contains 'FilterHashtable' })
        return (
            $sets.Count -eq 7 -and
            ($sets -join ',') -eq 'FileSet,GetLogSet,GetProviderSet,HashQuerySet,ListLogSet,ListProviderSet,XmlQuerySet' -and
            $fhSets.Count -eq 1 -and $fhSets[0].Name -eq 'HashQuerySet' -and
            [string]::IsNullOrEmpty($cmd.DefaultParameterSetName)
        )
    }

    Invoke-Check 'filterhashtable_level4_maxevents_cap' {
        $r = @(Get-WinEvent -FilterHashtable @{ LogName='Application'; Level=4 } -MaxEvents 2 -ErrorAction Stop)
        $rStr = @(Get-WinEvent -FilterHashtable @{ LogName='Application'; Level='4' } -MaxEvents 2 -ErrorAction Stop)
        $bad1 = @($r | Where-Object { $_.Level -ne 4 }).Count
        $bad2 = @($rStr | Where-Object { $_.Level -ne 4 }).Count
        return ($r.Count -le 2 -and $rStr.Count -le 2 -and $bad1 -eq 0 -and $bad2 -eq 0)
    }

    Invoke-Check 'filterxpath_level4_matches' {
        $xp = @(Get-WinEvent -FilterXPath '*[System[Level=4]]' -MaxEvents 2 -ErrorAction Stop)
        $both = @(Get-WinEvent -LogName 'Application' -FilterXPath '*[System[Level=4]]' -MaxEvents 2 -ErrorAction Stop)
        $badXp = @($xp | Where-Object { $_.Level -ne 4 }).Count
        $badBoth = @($both | Where-Object { $_.Level -ne 4 -or $_.LogName -ne 'Application' }).Count
        return ($xp.Count -le 2 -and $both.Count -le 2 -and $badXp -eq 0 -and $badBoth -eq 0)
    }

    Invoke-Check 'no_matching_events_fqid_exact' {
        $e1 = Get-CaughtError { Get-WinEvent -FilterHashtable @{ LogName='Application'; Id = 2147483647 } -ErrorAction Stop }
        $e2 = Get-CaughtError { Get-WinEvent -FilterHashtable @{ LogName='Application'; StartTime = (Get-Date).AddYears(3) } -ErrorAction Stop }
        $expFq = 'NoMatchingEventsFound,Microsoft.PowerShell.Commands.GetWinEventCommand'
        foreach ($e in @($e1, $e2)) {
            if ($null -eq $e) { return $false }
            if (($e.FullyQualifiedErrorId -split ',')[0] -ne 'NoMatchingEventsFound') { return $false }
            if ($e.FullyQualifiedErrorId -ne $expFq) { return $false }
            if ($e.Exception.GetType().FullName -ne 'System.Exception') { return $false }
            if ([string]$e.CategoryInfo.Category -ne 'ObjectNotFound') { return $false }
        }
        return $true
    }

    Invoke-Check 'erroraction_continue_records_in_error' {
        $before = $Error.Count
        $out = @(Get-WinEvent -FilterHashtable @{ LogName='Application'; Id = 2147483647 } -ErrorAction Continue 2>$null)
        $after = $Error.Count
        return (
            $out.Count -eq 0 -and ($after - $before) -eq 1 -and
            ($Error[0].FullyQualifiedErrorId -split ',')[0] -eq 'NoMatchingEventsFound' -and
            [string]$Error[0].CategoryInfo.Category -eq 'ObjectNotFound'
        )
    }

    Invoke-Check 'filterxml_select_level4' {
        $xml = '<QueryList><Query Id="0" Path="Application"><Select Path="Application">*[System[Level=4]]</Select></Query></QueryList>'
        $r = @(Get-WinEvent -FilterXml $xml -MaxEvents 2 -ErrorAction Stop)
        $bad = @($r | Where-Object { $_.Level -ne 4 }).Count
        return ($r.Count -le 2 -and $bad -eq 0)
    }

    Invoke-Check 'listprovider_exact_and_param_set_rules' {
        $r0 = @(Get-WinEvent -LogName 'Application' -MaxEvents 1 -ErrorAction Stop)[0]
        $pn = $r0.ProviderName
        $cfg = @(Get-WinEvent -ListProvider $pn -ErrorAction Stop)
        $cmdSets = (Get-Command Get-WinEvent).ParameterSets
        $listProvSet = @($cmdSets | Where-Object { $_.Name -eq 'ListProviderSet' })[0]
        $listLogSet = @($cmdSets | Where-Object { $_.Name -eq 'ListLogSet' })[0]
        $e = Get-CaughtError { Get-WinEvent -ListLog 'Application' -MaxEvents 1 -ErrorAction Stop 2>$null }
        return (
            $cfg.Count -eq 1 -and $cfg[0].Name -eq $pn -and
            ($listProvSet.Parameters.Name -notcontains 'MaxEvents') -and
            ($listLogSet.Parameters.Name -notcontains 'MaxEvents') -and
            $null -ne $e -and ($e.FullyQualifiedErrorId -split ',')[0] -eq 'AmbiguousParameterSet'
        )
    }

    $badCount = @($script:results | Where-Object { -not $_.Ok }).Count
    if ($script:results.Count -ne 10 -or $badCount -ne 0) {
        throw 'basic assertion failed'
    }
    foreach ($item in $script:results) {
        Write-Output ($item.Name + '=true')
    }
} catch {
    exit 1
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
maxevents_record_type_and_props=true
toxml_event_system_structure=true
listlog_property_names_exact=true
parameter_sets_sorted_exact=true
filterhashtable_level4_maxevents_cap=true
filterxpath_level4_matches=true
no_matching_events_fqid_exact=true
erroraction_continue_records_in_error=true
filterxml_select_level4=true
listprovider_exact_and_param_set_rules=true
```

![Get-WinEvent 只读筛选与无匹配事件 FQID 精确捕获 终端实测输出截图](/images/ps-get-winevent-filterhashtable-fqid-output.png)

前四项输出 `maxevents_record_type_and_props=true`、`toxml_event_system_structure=true`、`listlog_property_names_exact=true` 与 `parameter_sets_sorted_exact=true` 建立了对象与元数据的基线。Application 日志取最多 3 条时返回条数在 1 到 3 之间，每条完整类型名精确为 System.Diagnostics.Eventing.Reader.EventLogRecord，首条记录的 TimeCreated 是 datetime 类型、Id 是 int、RecordId 是 long、Level 是 byte 且在 0 到 5 之间、LogName 精确等于 Application、ProviderName 是非空字符串。取首条调 ToXml 并转成 xml 对象后，根元素 LocalName 为 Event，System 子节点非空且含 Channel、Provider，按本地名 XPath 选出的 EventID 节点 InnerText 与记录 Id 的字符串形式完全一致，说明 XML 元数据与对象属性是一一对应的。

第三项针对 `-ListLog` 返回的日志配置对象：LogName 为 Application，PSObject.Properties.Name 里包含 RecordCount 和 MaximumSizeInBytes，RecordCount 非负、MaximumSizeInBytes 大于 0；同时明确不含 MaximumCount 属性，`MaximumSize` 属性值也是 null——很多脚本把最大容量写成 MaximumSize 或 MaximumCount 然后得到空值静默通过判断，根源就在属性名记错。第四项核对参数集静态定义：七个参数集名字排序后用逗号连接，精确等于 `FileSet,GetLogSet,GetProviderSet,HashQuerySet,ListLogSet,ListProviderSet,XmlQuerySet`，包含 FilterHashtable 的参数集只有一个即 HashQuerySet，而且 Get-Command 查得的 DefaultParameterSetName 是空字符串。

中间三项过滤输出 `filterhashtable_level4_maxevents_cap=true`、`filterxpath_level4_matches=true` 与 `filterxml_select_level4=true` 分别覆盖三种查询语法。FilterHashtable 用整数 Level 4 或字符串数字 4 配 MaxEvents 2 时，返回数组长度都不超过 2 且每条 Level 都等于 4；FilterXPath 单独写 Level 等于 4 的查询、以及与 `-LogName 'Application'` 组合使用时，同样返回不超过 2 条且全部满足 Level 与 LogName 条件。FilterXml 传入标准 QueryList/Query/Select 结构（Select 的 Path 为 Application、查询体为 Level=4）也能正常返回不超过 2 条的 Level 4 记录。这些断言全部写成「数量小于等于上限且过滤谓词全真」，所以无论后台同时写入多少新日志，结果都稳定为真。

最后两项聚焦零匹配错误的精确形态与参数集互斥。`no_matching_events_fqid_exact=true` 分别构造不可能存在的最大整数事件 ID（2147483647）和未来三年后的 StartTime 过滤条件，在 `-ErrorAction Stop` 下捕获到的 ErrorRecord 都满足：完全限定错误 ID 完整等于 `NoMatchingEventsFound,Microsoft.PowerShell.Commands.GetWinEventCommand`、按逗号拆分首段为 `NoMatchingEventsFound`、异常实例类型全名就是 `System.Exception`、CategoryInfo.Category 为 ObjectNotFound。`erroraction_continue_records_in_error=true` 验证显式参数覆盖全局首选项：脚本顶层虽然设了全局 Stop，但加 `-ErrorAction Continue` 并配 `2>$null` 后该行不抛出异常、脚本继续往下走，返回数组为空且 $Error 计数恰好增加 1，最新一条 $Error 的错误码首段同样是 NoMatchingEventsFound。最后一项 `listprovider_exact_and_param_set_rules=true` 用首条真实事件自带的 ProviderName 精确查询 ListProvider，返回 1 个配置对象且 Name 完全相等；同时断言 ListProviderSet 和 ListLogSet 的参数表都不含 MaxEvents，并实测 `-ListLog 'Application' -MaxEvents 1` 触发 AmbiguousParameterSet。

## 常见报错与排查对照

下表整理使用 Get-WinEvent 做只读自动化查询时最常见的八类报错与异常现象，逐一给出对应的 FullyQualifiedErrorId 首段、触发原因与可落地的处理方法，帮助你把「正常零匹配」「目标不存在」「过滤写法错误」与「环境元数据损坏」清晰区分开。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| FQID 首段为 NoMatchingEventsFound | FilterHashtable 或 XPath 条件在目标日志中匹配到 0 条记录，含故意构造的极大 Id | 用 try/catch 加 ErrorAction Stop 捕获，确认 FQID 首段后按 0 条结果继续处理 |
| FQID 首段为 NoMatchingLogsFound | 传入的 LogName 字符串在当前机器事件日志服务里不存在 | 先用 ListLog 核对准确日志名（含通道全名），不要把 Application 拼成其他名字 |
| FQID 首段为 NoMatchingProvidersFound | 指定的 ProviderName 未注册，或在哈希表里同时指定的提供程序无法匹配 | 用精确注册的提供程序名重试，避免依赖含义模糊的大通配符过滤 |
| 报 LogProviderOrPathNeeded 且 Continue 也拦不住 | FilterHashtable 里只写了 Level 等条件而漏掉 LogName、ProviderName、Path 来源键 | 这是终止错误，必须补全来源键并用 try/catch 包裹，不能只靠调低 ErrorAction |
| 报 AmbiguousParameterSet 参数绑定异常 | 同时传了不同参数集的互斥参数，例如 LogName 与 FilterHashtable 同传，或 ListLog 配 MaxEvents | 每次调用只选一个参数集的核心开关：哈希表过滤只用 FilterHashtable，条数上限写哈希表外的 MaxEvents |
| 报 ParameterArgumentValidationError | MaxEvents 参数传了 0 或负数触发参数范围校验失败 | 把 MaxEvents 改成正整数；该错误属于参数绑定异常，Continue 模式下同样会抛出 |
| Level 写英文名称却得到零匹配 | FilterHashtable 的 Level 值写成了 Information、Error 等英文单词字符串 | 改用整数值 Level 或数字字符串；需要多级别时用整数数组并集，别用英文级别名 |
| 通配枚举报 ProviderMetadataUnavailable 或 LogInfoUnavailable | 本机存在清单损坏或权限受限的第三方提供程序/日志项，通配查询触发非终止元数据错误 | 改用明确的 LogName 或精确 ProviderName 查询；若用全局 Stop 需为这类非致命错误单独分支 |

## 非终止错误分流、参数集互斥与 Level 陷阱

进阶脚本在严格只读、绝不向 stderr 泄漏任何错误文本的前提下，把 PowerShell 5.1 的错误处理机制与 Get-WinEvent 过滤细节往深推一层：对比 Continue 与 SilentlyContinue 对 $Error 全局列表的影响、2>&1 与 ErrorVariable 的实际捕获形态、哪些错误在 Continue 下仍强制终止、英文 Level 名称与整数 Level 的分野、Level/Id 数组并集、未知哈希表键与 Oldest/时间窗口行为，以及记录属性与 XML 核心节点的稳定性。

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$script:results = @()

function Invoke-Check([string]$Name, [scriptblock]$Action) {
    $ok = $false
    try {
        $ok = [bool](& $Action)
    } catch {
        $ok = $false
    }
    $script:results += [pscustomobject]@{ Name = $Name; Ok = $ok }
}

function Get-CaughtError([scriptblock]$Action) {
    try {
        $null = & $Action
        return $null
    } catch {
        return $_
    }
}

try {
    Invoke-Check 'continue_and_silentlycontinue_both_log_error' {
        $b1 = $Error.Count
        $o1 = @(Get-WinEvent -FilterHashtable @{ LogName='Application'; Id = 2147483647 } -ErrorAction Continue 2>$null)
        $d1 = $Error.Count - $b1
        $b2 = $Error.Count
        $o2 = @(Get-WinEvent -FilterHashtable @{ LogName='Application'; Id = 2147483647 } -ErrorAction SilentlyContinue 2>$null)
        $d2 = $Error.Count - $b2
        return (
            $o1.Count -eq 0 -and $o2.Count -eq 0 -and $d1 -eq 1 -and $d2 -eq 1 -and
            ($Error[0].FullyQualifiedErrorId -split ',')[0] -eq 'NoMatchingEventsFound'
        )
    }

    Invoke-Check 'redirect_2to1_and_errorvariable_keep_errorrecord' {
        $before = $Error.Count
        $merged = @(Get-WinEvent -FilterHashtable @{ LogName='Application'; Id = 2147483647 } -ErrorAction Continue 2>&1)
        $afterMerge = $Error.Count
        $ev = $null
        $out = @(Get-WinEvent -FilterHashtable @{ LogName='Application'; Id = 2147483647 } -ErrorAction Continue -ErrorVariable ev 2>$null)
        $evArr = @($ev)
        return (
            $merged.Count -eq 1 -and ($merged[0] -is [System.Management.Automation.ErrorRecord]) -and
            ($afterMerge - $before) -eq 1 -and
            ($merged[0].FullyQualifiedErrorId -split ',')[0] -eq 'NoMatchingEventsFound' -and
            $out.Count -eq 0 -and $evArr.Count -eq 1 -and ($evArr[0] -is [System.Management.Automation.ErrorRecord]) -and
            ($evArr[0].FullyQualifiedErrorId -split ',')[0] -eq 'NoMatchingEventsFound'
        )
    }

    Invoke-Check 'param_and_ambiguous_errors_throw_even_on_continue' {
        $e1 = Get-CaughtError { Get-WinEvent -LogName 'Application' -MaxEvents 0 -ErrorAction Continue 2>$null }
        $e2 = Get-CaughtError { Get-WinEvent -LogName 'Application' -FilterHashtable @{ LogName='Application' } -ErrorAction Continue 2>$null }
        return (
            $null -ne $e1 -and ($e1.FullyQualifiedErrorId -split ',')[0] -eq 'ParameterArgumentValidationError' -and
            $e1.Exception.GetType().FullName -eq 'System.Management.Automation.ParameterBindingValidationException' -and
            [string]$e1.CategoryInfo.Category -eq 'InvalidData' -and
            $null -ne $e2 -and ($e2.FullyQualifiedErrorId -split ',')[0] -eq 'AmbiguousParameterSet' -and
            $e2.Exception.GetType().FullName -eq 'System.Management.Automation.ParameterBindingException' -and
            [string]$e2.CategoryInfo.Category -eq 'InvalidArgument'
        )
    }

    Invoke-Check 'missing_log_key_terminating_ignores_continue_and_silent' {
        $e1 = Get-CaughtError { Get-WinEvent -FilterHashtable @{ Level=4 } -ErrorAction Continue 2>$null }
        $e2 = Get-CaughtError { Get-WinEvent -FilterHashtable @{ Level=4 } -ErrorAction SilentlyContinue 2>$null }
        foreach ($e in @($e1, $e2)) {
            if ($null -eq $e) { return $false }
            if (($e.FullyQualifiedErrorId -split ',')[0] -ne 'LogProviderOrPathNeeded') { return $false }
            if ([string]$e.CategoryInfo.Category -ne 'InvalidArgument') { return $false }
        }
        return $true
    }

    Invoke-Check 'no_matching_logs_and_providers_fqid' {
        $e1 = Get-CaughtError { Get-WinEvent -LogName 'NoSuchLog_12345_XYZ' -ErrorAction Stop }
        $e2 = Get-CaughtError { Get-WinEvent -ProviderName 'NoSuchProvider_12345_XYZ' -ErrorAction Stop }
        if ($null -eq $e1 -or $null -eq $e2) { return $false }
        return (
            ($e1.FullyQualifiedErrorId -split ',')[0] -eq 'NoMatchingLogsFound' -and
            ($e2.FullyQualifiedErrorId -split ',')[0] -eq 'NoMatchingProvidersFound' -and
            [string]$e1.CategoryInfo.Category -eq 'ObjectNotFound' -and
            [string]$e2.CategoryInfo.Category -eq 'ObjectNotFound'
        )
    }

    Invoke-Check 'level_string_names_differ_from_numeric_values' {
        $rNum = @(Get-WinEvent -FilterHashtable @{ LogName='Application'; Level=4 } -MaxEvents 3 -ErrorAction Stop)
        $badNum = @($rNum | Where-Object { $_.Level -ne 4 }).Count
        $eInfo = Get-CaughtError { Get-WinEvent -FilterHashtable @{ LogName='Application'; Level='Information' } -MaxEvents 3 -ErrorAction Stop }
        $eErr = Get-CaughtError { Get-WinEvent -FilterHashtable @{ LogName='Application'; Level='Error' } -MaxEvents 3 -ErrorAction Stop }
        $rTwo = @(Get-WinEvent -FilterHashtable @{ LogName='Application'; Level=2 } -MaxEvents 1 -ErrorAction Stop)
        return (
            $rNum.Count -le 3 -and $badNum -eq 0 -and
            $null -ne $eInfo -and ($eInfo.FullyQualifiedErrorId -split ',')[0] -eq 'NoMatchingEventsFound' -and
            $null -ne $eErr -and ($eErr.FullyQualifiedErrorId -split ',')[0] -eq 'NoMatchingEventsFound'
        )
    }

    Invoke-Check 'level_and_id_arrays_act_as_or_filters' {
        $lvArr = @(2, 4)
        $rLv = @(Get-WinEvent -FilterHashtable @{ LogName='Application'; Level=$lvArr } -MaxEvents 6 -ErrorAction Stop)
        $badLv = @($rLv | Where-Object { $lvArr -notcontains [int]$_.Level }).Count
        $idArr = @(1000, 1001, 1026, 4624)
        $rId = @(Get-WinEvent -FilterHashtable @{ LogName='Application'; Id=$idArr } -MaxEvents 4 -ErrorAction Stop)
        $badId = @($rId | Where-Object { $idArr -notcontains [int]$_.Id }).Count
        return ($rLv.Count -le 6 -and $badLv -eq 0 -and $rId.Count -le 4 -and $badId -eq 0)
    }

    Invoke-Check 'unknown_hashtable_key_yields_zero_matches' {
        $e = Get-CaughtError { Get-WinEvent -FilterHashtable @{ LogName='Application'; Level=4; BogusKey=1 } -MaxEvents 2 -ErrorAction Stop }
        $eNoLog = Get-CaughtError { Get-WinEvent -FilterHashtable @{ LogName='Application'; ProviderName='NoSuchProvider_99999' } -MaxEvents 1 -ErrorAction Stop }
        return (
            $null -ne $e -and ($e.FullyQualifiedErrorId -split ',')[0] -eq 'NoMatchingEventsFound' -and
            $null -ne $eNoLog -and ($eNoLog.FullyQualifiedErrorId -split ',')[0] -eq 'NoMatchingProvidersFound'
        )
    }

    Invoke-Check 'oldest_switch_and_time_window_bounds' {
        $new = @(Get-WinEvent -LogName 'Application' -MaxEvents 2 -ErrorAction Stop)
        $old = @(Get-WinEvent -LogName 'Application' -Oldest -MaxEvents 2 -ErrorAction Stop)
        $newOk = ($new.Count -le 1) -or ($new[0].RecordId -ge $new[1].RecordId)
        $oldOk = ($old.Count -le 1) -or ($old[0].RecordId -le $old[1].RecordId)
        $st = (Get-Date).AddYears(-2)
        $en = (Get-Date).AddYears(3)
        $win = @(Get-WinEvent -FilterHashtable @{ LogName='Application'; StartTime=$st; EndTime=$en } -MaxEvents 2 -ErrorAction Stop)
        $badWin = @($win | Where-Object { $_.TimeCreated -lt $st -or $_.TimeCreated -gt $en }).Count
        $listSetsWithOldest = @((Get-Command Get-WinEvent).ParameterSets | Where-Object { $_.Parameters.Name -contains 'Oldest' }).Count
        return ($newOk -and $oldOk -and $win.Count -le 2 -and $badWin -eq 0 -and $listSetsWithOldest -eq 5)
    }

    Invoke-Check 'record_property_names_and_xml_core_nodes' {
        $r = @(Get-WinEvent -LogName 'Application' -MaxEvents 1 -ErrorAction Stop)[0]
        $names = $r.PSObject.Properties.Name
        $required = @('TimeCreated', 'Id', 'RecordId', 'Level', 'LogName', 'ProviderName', 'Message', 'Bookmark', 'Properties')
        $missing = @($required | Where-Object { $names -notcontains $_ }).Count
        [xml]$x = $r.ToXml()
        $sysNames = @($x.Event.System.ChildNodes | ForEach-Object { $_.LocalName })
        $coreNodes = @('Provider', 'EventID', 'Version', 'Level', 'Channel', 'Computer')
        $missingXml = @($coreNodes | Where-Object { $sysNames -notcontains $_ }).Count
        return ($missing -eq 0 -and $missingXml -eq 0)
    }

    $badCount = @($script:results | Where-Object { -not $_.Ok }).Count
    if ($script:results.Count -ne 10 -or $badCount -ne 0) {
        throw 'adv assertion failed'
    }
    foreach ($item in $script:results) {
        Write-Output ($item.Name + '=true')
    }
} catch {
    exit 1
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
continue_and_silentlycontinue_both_log_error=true
redirect_2to1_and_errorvariable_keep_errorrecord=true
param_and_ambiguous_errors_throw_even_on_continue=true
missing_log_key_terminating_ignores_continue_and_silent=true
no_matching_logs_and_providers_fqid=true
level_string_names_differ_from_numeric_values=true
level_and_id_arrays_act_as_or_filters=true
unknown_hashtable_key_yields_zero_matches=true
oldest_switch_and_time_window_bounds=true
record_property_names_and_xml_core_nodes=true
```

第一组把 `-ErrorAction` 与错误记录流的去向彻底理清。`continue_and_silentlycontinue_both_log_error=true` 在全局首选项已经是 Stop 的前提下，分别用显式 Continue 和 SilentlyContinue 调用零匹配过滤：两者都没有抛出异常中断流程、返回数组长度都是 0，而且两次调用各自都让 `$Error.Count` 精确增加了 1，$Error 最新元素的错误码首段仍是 NoMatchingEventsFound。这说明 SilentlyContinue 的「静默」只是不向宿主界面显示错误文本，它照样把错误写进自动变量 `$Error`，所以脚本里如果需要靠 `$Error` 统计失败次数，用 SilentlyContinue 并不能阻止计数增长。

`redirect_2to1_and_errorvariable_keep_errorrecord=true` 进一步测试重定向的边界。对同一零匹配调用加 `-ErrorAction Continue` 并用 `2>&1` 把错误流合并进成功输出流后，原本长度为 0 的输出数组变成**恰好 1 个元素**，且该元素是 `[System.Management.Automation.ErrorRecord]` 实例，其 FQID 首段为 NoMatchingEventsFound，同时全局 `$Error.Count` 依然增加了 1——把错误流重定向到变量里并不会阻止错误被记入 `$Error`。而改用 `-ErrorVariable ev` 参数并配 `2>$null` 时，正常输出数组保持为 0 个元素，变量 `ev` 里恰好收集到 1 个 ErrorRecord，FQID 首段同样精确匹配，方便在不污染输出管道的前提下逐条核对命令级错误。

第二组区分「非终止错误」与「怎么调参数都强制终止的错误」。`param_and_ambiguous_errors_throw_even_on_continue=true` 验证：`-MaxEvents 0` 即使传了 `-ErrorAction Continue` 也抛出 FQID 首段为 `ParameterArgumentValidationError` 的异常，类型是 ParameterBindingValidationException、类别 InvalidData；`-LogName` 与 `-FilterHashtable` 同传在 Continue 下也抛出 `AmbiguousParameterSet`，类型是 ParameterBindingException、类别 InvalidArgument。`missing_log_key_terminating_ignores_continue_and_silent=true` 验证 FilterHashtable 只给整数 Level 4 而不给任何日志来源键时，报 `LogProviderOrPathNeeded`（类别 InvalidArgument）——在 Continue 和 SilentlyContinue 下两者都照样抛出，只能由 catch 捕获。这也解释了为什么脚本顶层加 `try/catch` 或外层兜底必不可少：参数绑定与终止性参数错误根本不吃 `-ErrorAction` 那一套。对应的 `no_matching_logs_and_providers_fqid=true` 则确认不存在的日志名和不存在的提供程序名分别在 Stop 下给出 FQID 首段 `NoMatchingLogsFound` 与 `NoMatchingProvidersFound`，类别同为 ObjectNotFound。

第三组实测 FilterHashtable 的键与值语义，这部分结论与不少教程直觉相反。`level_string_names_differ_from_numeric_values=true` 确认整数 `Level` 给 4 时正常返回不超过 3 条且全部 Level 为 4 的记录，而 `Level` 传英文级别单词字符串时都在 Stop 下抛出 NoMatchingEventsFound。脚本额外对照了整数 Level 给 2 在同一日志里能取到记录这一背景（结果结构允许非零上限断言，逻辑上排除了「只是碰巧没有 Error 日志」的解释）：英文级别字符串并没有按名称映射到对应级别号，而是产出了零匹配查询。稳妥写法永远是整数 Level 值（0 到 5）或纯数字字符串。

`level_and_id_arrays_act_as_or_filters=true` 验证集合参数的并集语义：FilterHashtable 的 Level 传整数数组 `@(2,4)` 时，最多取 6 条，返回的每条记录 Level 都落在 2 或 4 之内；Id 传整数数组 `@(1000,1001,1026,4624)` 时，最多取 4 条，每条记录 Id 都属于给定数组，说明数组值在哈希表过滤里被当成 OR 条件而非同时相等的 AND 条件。`unknown_hashtable_key_yields_zero_matches=true` 揭示键名错误的静默后果：在合法的 `LogName` 和整数 Level 4 之外多塞一个拼错的未知布尔键 BogusKey，PowerShell 既不报参数错误也不忽略该键返回正常 Level 4 结果，而是报 `NoMatchingEventsFound`；同项还确认在哈希表里同时写 Application 的 `LogName` 和不存在的 `ProviderName` 会触发 `NoMatchingProvidersFound`，说明两个键都参与了查询构造。

最后一组核对顺序、时间窗口与结构不变量。`oldest_switch_and_time_window_bounds=true` 验证默认读取时相邻两条的 RecordId 满足非递增关系、加 `-Oldest` 后满足非递减关系（只比较大小关系不读具体数值）；FilterHashtable 用过去两年 StartTime 与未来三年 EndTime 构造宽窗口时，最多返回 2 条且每条 TimeCreated 都严格落在闭区间范围内；参数集元数据里包含 `Oldest` 开关的参数集精确为 5 个（列表类两个参数集没有该开关）。`record_property_names_and_xml_core_nodes=true` 断言记录对象属性名完整包含 TimeCreated、Id、RecordId、Level、LogName、ProviderName、Message、Bookmark、Properties 九个常用属性，且 ToXml 解析后的 System 子节点包含 Provider、EventID、Version、Level、Channel、Computer 六个核心节点——注意 System 下某些可选子节点（如 Correlation 等）是否存在取决于具体事件，所以断言用「核心节点子集齐全」而不是「子节点列表逐项全等」最稳。

## 注意事项与适用边界

- 本篇所有脚本严格只读，只调用 Get-WinEvent 和查看命令元数据的 Get-Command；实际运维中切勿为测试过滤条件去新建、写入或清空事件日志，那些操作既需要管理员权限又会破坏系统审计记录。
- 本机 Windows 中文界面下错误消息正文是本地化中文，且不同提供程序的错误文本可能含换行；自动化脚本务必捕获后只看英文 FQID 首段和 Category，不要把异常 Message 原样拼进 JSON 或 stdout 结果里。
- PowerShell 5.1 非终止分支想完全不碰 stderr，请把错误流重定向到空设备；主推 try/catch 配 ErrorAction Stop 写法，异常被捕获后一行也不会写进 stderr。
- 事件 ID 上限整数、未来 StartTime 等零匹配构造依赖 Application 日志本身存在可读；在精简版或容器化 Windows 环境中请先确认目标日志通道存在且当前用户有读取权限，避免把权限问题与零匹配混为一谈。
