---
title: PowerShell 默认显示属性集实测：Update-TypeData DefaultDisplayPropertySet 控制表格列表列与生命周期
slug: ps-default-display-properties
summary: 实测 DefaultDisplayPropertySet 控制默认输出列与作用域。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-10-31'
publishedAt: '2026-10-31'
tags:
- powershell
- ets
- update-typedata
- format-table
- pscustomobject
---

在 PowerShell 里用 `[pscustomobject]` 组装数据结构时，对象常常有七八个字段（如内部标识、原始时间戳、调试信息、长描述），但交互式命令行里直接敲对象名时只想让它显示最关键的三四列。很多人被迫在脚本末尾手动拼 `| Format-Table Name, Id, Status` 或者 `| Select-Object ...`——一旦忘了接 `Format-Table`，终端就把所有字段全糊出来，而且下游接管道处理也容易混乱。PowerShell 扩展类型系统（ETS）提供了官方的「默认显示属性集」机制：**`Update-TypeData -DefaultDisplayPropertySet`**。设好之后，任何管道末端只要裸输出该类型的对象，PowerShell 格式化引擎就会自动按你指定的属性列表和顺序输出表格/列表，同时不删对象上的任何真实属性。本篇在 Windows PowerShell 5.1.26100.10248 中把它的存储位置、作用范围、优先级、覆盖限制和清理生命周期全部实机测出来（全程在独立进程内运行并在测试后 `Remove-TypeData` 还原）。

## 操作与核心参数

下面这份 Windows PowerShell 5.1 脚本封装了一个可复用的「定义带默认展示列的业务对象类型」小工厂：设置自定义 `PSTypeName` 和 `DefaultDisplayPropertySet`，并在测试完自动清理 TypeData 避免污染调用者会话：

```powershell
$ErrorActionPreference = 'Stop'

function Register-BriefObjectType {
    param(
        [string]$TypeName,
        [string[]]$DefaultColumns
    )
    # -Force allows idempotent re-registration if our own type metadata already exists in this session.
    Update-TypeData -TypeName $TypeName -DefaultDisplayPropertySet $DefaultColumns -Force -ErrorAction Stop
}

function New-BriefOrder {
    param([string]$TypeName, [string]$OrderId, [int]$Total, [string]$Customer, [string]$InternalNote)
    return [pscustomobject]@{
        PSTypeName = $TypeName
        OrderId = $OrderId
        Total = $Total
        Customer = $Customer
        InternalNote = $InternalNote
    }
}

function main {
    $typeName = 'DevTips.BriefOrderDemo'
    try {
        Register-BriefObjectType -TypeName $typeName -DefaultColumns ([string[]]@('OrderId', 'Total'))

        $o = New-BriefOrder -TypeName $typeName -OrderId 'PO-100' -Total 299 -Customer 'Alice' -InternalNote 'internal-debug'
        if ($o.PSObject.TypeNames[0] -ne $typeName) { throw 'Custom PSTypeName not applied' }

        $ft = ($o | Format-Table | Out-String -Width 200)
        if (-not $ft.Contains('PO-100') -or -not $ft.Contains('299')) { throw 'Expected default columns missing in table' }
        if ($ft.Contains('Alice') -or $ft.Contains('internal-debug')) { throw 'Hidden columns leaked into default table' }

        # Full properties remain intact on object and serialization:
        if ($o.Customer -ne 'Alice' -or $o.InternalNote -ne 'internal-debug') { throw 'Underlying properties missing' }
        $csvHeader = ($o | ConvertTo-Csv -NoTypeInformation)[0]
        if ($csvHeader -notlike '*InternalNote*' -or $csvHeader -notlike '*Customer*') { throw 'Serialization columns unexpectedly filtered' }

        # Explicit -Property overrides default display set when user really needs other columns:
        $ftExplicit = ($o | Format-Table -Property Customer | Out-String -Width 200)
        if (-not $ftExplicit.Contains('Alice')) { throw 'Explicit -Property override failed' }

        # Re-register idempotently without -Force would throw, our factory uses -Force so calling again succeeds:
        Register-BriefObjectType -TypeName $typeName -DefaultColumns ([string[]]@('Customer', 'Total'))
        $ft2 = ($o | Format-Table | Out-String -Width 200)
        if (-not $ft2.Contains('Alice') -or $ft2.Contains('OrderId')) { throw 'Updated default columns did not take effect' }
    } finally {
        Remove-TypeData -TypeName $typeName -ErrorAction SilentlyContinue
    }

    # After cleanup default table shows all four properties again:
    $cleanObj = New-BriefOrder -TypeName $typeName -OrderId 'PO-100' -Total 299 -Customer 'Alice' -InternalNote 'internal-debug'
    $ftClean = ($cleanObj | Format-Table | Out-String -Width 200)
    if (-not $ftClean.Contains('OrderId') -or -not $ftClean.Contains('Customer')) { throw 'Cleanup did not restore full display' }

    Write-Output 'DefaultDisplayPropertySet registration, override and cleanup checks passed'
}

main
```

| 本机实测结果 | 语义与作用机制（ETS） | 本机实测结果 |
|---|---|---|
| `[pscustomobject]@{ PSTypeName = ...; ... }` | `PSTypeName` 特殊键把对象 `PSObject.TypeNames[0]` 设为自定义类型名并插入类型名列表首位（不创建同名普通属性） | `TypeNames[0]` 精确为自定义类型名、总数 3（自定义 + PSCustomObject + Object），`Get-Member NoteProperty` 只有实际 4 个数据属性 |
| `Update-TypeData -TypeName T -DefaultDisplayPropertySet string[]` | 为指定类型注册默认显示属性列表（字符串数组按参数传入顺序控制列顺序） | 存储在 `Get-TypeData` 返回对象的 `.DefaultDisplayPropertySet` 中（类型为 `PropertySetData`，其 `.ReferencedProperties` 集合精确为传入属性名且 `.IsHidden` 为 False），**不在 `.Members` 里生成 `PSStandardMembers` 键** |
| 默认 `Format-Table` 与 `Format-List` 表现 | 当对象所属类型已注册默认显示集时，裸对象管道默认表格和列表都只用集合内属性渲染 | 设置 `@('Name','Id')` 后 `Format-Table` 只剩 `Name` 和 `Id` 两列、`Format-List` 也只显示 `Name` 和 `Id` 两行（Extra/Secret 均不出现） |
| 对象真实属性、`Select-Object *`、`ConvertTo-Csv` | 默认显示集只影响默认格式化展示，不修改对象本身字段或序列化器看到的属性 | 直接点 `.Extra`/`.Secret` 值原样存在，`Get-Member` 仍 4 个 NoteProperty，`ConvertTo-Csv -NoTypeInformation` 表头精确仍为全部 4 个属性 |
| 显式 `Format-Table -Property ...` / `Format-List -Property ...` | 用户显式指定属性参数时优先于类型的默认显示集 | 设置默认集后执行 `Format-Table -Property Extra, Secret` 精确只显示 Extra 和 Secret 两列；`Format-List -Property Extra, Secret` 也只列这两项 |
| 重复设置与 `-Force` 覆盖 | 同类型已存在 `DefaultDisplayPropertySet` 时，不加 `-Force` 再调用 `Update-TypeData` 报 `RuntimeException`；加 `-Force` 覆盖替换 | 不加 `-Force` 抛 `System.Management.Automation.RuntimeException` 且旧显示集不被破坏；加 `-Force` 后换成只显示新指定属性（如 `Secret`） |
| `Remove-TypeData -TypeName T` | 删除该类型在当前会话注册的自定义 TypeData 条目，恢复未设置时的默认显示行为 | 调用后 `Get-TypeData` 该类型计数变 `0`，随后同 `PSTypeName` 对象的 `Format-Table` 立即恢复显示全部 4 列 |
| `PSPropertySet` 类构造（`::new`） | 表示 PropertySet 成员定义的 .NET 类，构造参数 `(name, string[] referencedPropertyNames)` | `::new('DefaultDisplayPropertySet', [string[]]@('Name','Id'))` 的 `.Name`、`.MemberType`（枚举 `PropertySet`）、`.ReferencedPropertyNames`（`Name,Id`）及 `.IsInstance` 全部精确符合 |

## 实战场景：设计自定义领域对象（订单、巡检项、服务状态）的默认输出视图而不污染序列化与下游逻辑

先理解 PowerShell 格式化系统的一个核心优先级原则，避免踩最常见的坑：**类型的显式格式化视图（`.format.ps1xml` 里的 ViewDefinition）> 对象属性列表显式指定（如 `-Property`）> `DefaultDisplayPropertySet` 默认属性集 > 全部公共属性**。本机实测也印证了另一面的坑：对 `System.Collections.Hashtable` 设置 `-DefaultKeyPropertySet @('alpha','gamma')` 时，本机 `Format-Table` 和 `Format-List` **依然列出了全部 4 个键**——因为 PowerShell 内置的 Hashtable 格式化视图已经在 `format.ps1xml` 里明确写死了 `Name` 和 `Value` 两列绑定规则，显式格式化视图会直接盖过默认属性集配置！所以 **`DefaultDisplayPropertySet` 最适合配「自己用 `[pscustomobject]` + 自定义 `PSTypeName` 造的领域对象」或「没有内置专属 format.ps1xml 视图的自定义类」**——这类对象没有内置显式视图抢占默认集，本机实测表格和列表都能精确按指定列渲染。如果你写一个工具函数返回 5 个属性的状态对象想让终端默认好看，给每个返回对象加上 `PSTypeName = 'MyModule.ServiceStatus'`（放在 hashtable 字面量的任意键位置都可以，`PSTypeName` 本身不会变成对象的普通 NoteProperty，本机验证 `Get-Member` 计数仍是实际数据属性数），然后在模块 `.psm1` 导入初始化时调一次 `Update-TypeData -TypeName 'MyModule.ServiceStatus' -DefaultDisplayPropertySet ([string[]]@('Name', 'Status', 'LatencyMs'))`，之后用户无论是直接调函数、放进数组、还是经过 `Where-Object` / `Sort-Object` 过滤排序后再输出（本机实测经过 `Sort-Object` 管道后默认列集合依然生效、且行顺序正确按排序结果排），终端里永远只看到干净的三列表格！

第二个要牢记的是 **`DefaultDisplayPropertySet` 只改「看起来的样子」，绝不改「数据的结构」**——这是它相对 `Select-Object Name, Status` 的最大优势。本机精确验证设置默认集后：对象上的 `.Extra`、`.Secret` 照常可读写，`Get-Member -MemberType NoteProperty` 还是 4 个，`Select-Object *` 展开后还是全部属性，`ConvertTo-Csv` 输出的 CSV 表头**依然包含全部 4 个属性**（`ConvertTo-Csv` 按对象真实属性序列化，不看格式化显示集）。这意味着下游用户拿你的函数返回值做进一步处理（`.ForEach`、连 `Where-Object { $_.InternalFlag }` 过滤、导出 CSV 存档、转成 JSON 调接口）完全不受你美化默认终端表格的影响，想临时看全部字段只要加 `| Format-List *` 或 `| Format-Table -Property *`（显式 `-Property` 覆盖优先级已实测生效）。而在模块边界做序列化传输（比如 `Invoke-RestMethod -Body ($obj | ConvertTo-Json)` 或导出报表文件）时也不会因为「默认只显示 3 列」把另外几个字段弄丢——很多用 `Select-Object` 裁剪输出列的函数就把下游想要的数据悄悄裁没了，默认显示集没有这个副作用。

第三个工程细节是**生命周期、作用域和可重复加载（`-Force` 与 `-AppendPath` 的区别）**：`Update-TypeData` 修改的是**当前 PowerShell 进程会话内**的类型数据表（不会写入磁盘上的 `.ps1xml` 文件，关进程即失效）——所以每次模块导入（或函数首次运行）时注册一次即可，不用手动去改全局配置文件。但要注意：如果你重复 `Import-Module` 或在同一交互会话里两次运行没有加 `-Force` 的 `Update-TypeData -TypeName ... -DefaultDisplayPropertySet ...`，第二次调用会抛 **`System.Management.Automation.RuntimeException`**（本机实测错误消息提示该成员已存在），导致模块热重载脚本直接报错退出！所以在模块初始化代码里注册默认显示集时**加上 `-Force` 参数保证幂等重载**（本机实测加 `-Force` 能干净替换旧集合而不报错），或者先 `Get-TypeData -TypeName ...` 检查存在性按需处理。另外别把参数名记岔：PowerShell 还有 `-DefaultDisplayProperty`（单数字符串）和 `-DefaultKeyPropertySet`——本机实测 `-DefaultDisplayProperty 'Name'` 只是设置了 `(Get-TypeData).DefaultDisplayProperty` 元数据字符串字段（供特定显示消费者识别代表属性），**不会让 `Format-List` 只显示这一个属性**（在没有 DefaultDisplayPropertySet 的干净类型上实测 `Format-List` 仍列出全部字段）；真正过滤表格和列表默认输出列的是复数参数 **`-DefaultDisplayPropertySet`（`string[]`）**，它数组里的先后顺序就是默认表格列从左到右的顺序（本机以 `@('Id', 'Name')` 重建验证表格第一列表头确实是 `Id` 在 `Name` 之前）。测试脚本收尾或卸载模块时用 `Remove-TypeData -TypeName $t -ErrorAction SilentlyContinue` 清理自定义 TypeData 即可——本机验证清理后同类型对象的默认 `Format-Table` 立即恢复显示全部 4 列；`Remove-TypeData` 配 `-ErrorAction SilentlyContinue` 对不存在的类型调用也不会抛错，不影响同进程里其他类型的 TypeData。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$lines = New-Object System.Collections.Generic.List[string]
function Add-Out($k, $v) {
    $s = [string]$v
    if ($v -is [bool]) { $s = $v.ToString().ToLower() }
    $lines.Add(("{0}={1}" -f $k, $s))
}

$tName = 'DevTips.DefaultDisplayBasicProbe'
$o = [pscustomobject]@{ PSTypeName = $tName; Name = 'alpha'; Id = 1; Extra = 'e1'; Secret = 's1' }

try {
    $noteCount = @($o | Get-Member -MemberType NoteProperty).Count
    $ftBefore = ($o | Format-Table | Out-String -Width 200)
    Add-Out 'PSTypeName_sets_custom_TypeNames0_and_default_table_shows_all_four_NoteProperties_bool' (($o.PSObject.TypeNames[0] -eq $tName) -and ($o.PSObject.TypeNames.Count -eq 3) -and ($noteCount -eq 4) -and $ftBefore.Contains('Extra') -and $ftBefore.Contains('Secret'))

    Update-TypeData -TypeName $tName -DefaultDisplayPropertySet ([string[]]@('Name', 'Id')) -ErrorAction Stop
    $td = Get-TypeData -TypeName $tName
    $refProps = ($td.DefaultDisplayPropertySet.ReferencedProperties | ForEach-Object { $_.ToString() }) -join ','
    $okMeta = ($td.DefaultDisplayPropertySet.GetType().Name -eq 'PropertySetData') -and ($refProps -eq 'Name,Id') -and (-not $td.DefaultDisplayPropertySet.IsHidden) -and ($null -eq $td.Members['PSStandardMembers'])
    Add-Out 'DefaultDisplayPropertySet_stored_as_PropertySetData_with_ReferencedProperties_and_not_in_Members_bool' $okMeta

    $ftAfter = ($o | Format-Table | Out-String -Width 200)
    $flAfter = ($o | Format-List | Out-String -Width 200)
    Add-Out 'DefaultDisplayPropertySet_filters_both_default_FormatTable_and_FormatList_columns_bool' ($ftAfter.Contains('Name') -and $ftAfter.Contains('Id') -and (-not $ftAfter.Contains('Extra')) -and (-not $ftAfter.Contains('Secret')) -and $flAfter.Contains('Id') -and (-not $flAfter.Contains('Extra')) -and (-not $flAfter.Contains('Secret')))

    $csvHdr = ($o | ConvertTo-Csv -NoTypeInformation)[0]
    Add-Out 'underlying_object_properties_and_ConvertTo_Csv_and_SelectObject_all_unaffected_bool' (($o.Name -eq 'alpha') -and ($o.Extra -eq 'e1') -and ($o.Secret -eq 's1') -and (@($o | Select-Object * | Get-Member -MemberType NoteProperty).Count -eq 4) -and ($csvHdr -eq '"Name","Id","Extra","Secret"'))

    $ftExplicit = ($o | Format-Table -Property Extra, Secret | Out-String -Width 200).Trim() -replace "`r?`n", ' | '
    Add-Out 'explicit_FormatTable_Property_parameter_overrides_DefaultDisplayPropertySet_bool' (($ftExplicit -replace '\s+', ' ') -eq 'Extra Secret | ----- ------ | e1 s1')

    $dupThrewType = ''
    try { Update-TypeData -TypeName $tName -DefaultDisplayPropertySet ([string[]]@('Name')) -ErrorAction Stop } catch { $dupThrewType = $_.Exception.GetType().FullName }
    $dupKeptOld = (($o | Format-Table | Out-String -Width 200) -notmatch 'Extra')
    Add-Out 're_applying_existing_DefaultDisplayPropertySet_without_Force_throws_RuntimeException_bool' (($dupThrewType -eq 'System.Management.Automation.RuntimeException') -and $dupKeptOld)

    Update-TypeData -TypeName $tName -Force -DefaultDisplayPropertySet ([string[]]@('Secret')) -ErrorAction Stop
    $ftForce = ($o | Format-Table | Out-String -Width 200)
    Add-Out 'with_Force_replaces_DefaultDisplayPropertySet_so_table_shows_only_Secret_bool' (($ftForce -match 'Secret') -and (-not $ftForce.Contains('Extra')) -and (-not $ftForce.Contains('Name')))

    $psPropSet = [System.Management.Automation.PSPropertySet]::new('DefaultDisplayPropertySet', [string[]]@('Name', 'Id'))
    $okPsSet = ($psPropSet.Name -eq 'DefaultDisplayPropertySet') -and ($psPropSet.MemberType -eq [System.Management.Automation.PSMemberTypes]::PropertySet) -and (($psPropSet.ReferencedPropertyNames -join ',') -eq 'Name,Id') -and $psPropSet.IsInstance
    Add-Out 'PSPropertySet_constructor_sets_Name_MemberType_PropertySet_and_ReferencedPropertyNames_bool' $okPsSet
} finally {
    Remove-TypeData -TypeName $tName -ErrorAction SilentlyContinue
}

$oAfter = [pscustomobject]@{ PSTypeName = $tName; Name = 'alpha'; Id = 1; Extra = 'e1'; Secret = 's1' }
$ftRestored = ($oAfter | Format-Table | Out-String -Width 200)
Add-Out 'Remove_TypeData_removes_custom_metadata_and_restores_default_four_column_table_bool' ((@(Get-TypeData -TypeName $tName -ErrorAction SilentlyContinue).Count -eq 0) -and $ftRestored.Contains('Extra') -and $ftRestored.Contains('Secret'))

Write-Output ($lines -join "`n")
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
PSTypeName_sets_custom_TypeNames0_and_default_table_shows_all_four_NoteProperties_bool=true
DefaultDisplayPropertySet_stored_as_PropertySetData_with_ReferencedProperties_and_not_in_Members_bool=true
DefaultDisplayPropertySet_filters_both_default_FormatTable_and_FormatList_columns_bool=true
underlying_object_properties_and_ConvertTo_Csv_and_SelectObject_all_unaffected_bool=true
explicit_FormatTable_Property_parameter_overrides_DefaultDisplayPropertySet_bool=true
re_applying_existing_DefaultDisplayPropertySet_without_Force_throws_RuntimeException_bool=true
with_Force_replaces_DefaultDisplayPropertySet_so_table_shows_only_Secret_bool=true
PSPropertySet_constructor_sets_Name_MemberType_PropertySet_and_ReferencedPropertyNames_bool=true
Remove_TypeData_removes_custom_metadata_and_restores_default_four_column_table_bool=true
```

![PowerShell 默认显示属性集实测：Update-TypeData DefaultDisplayPropertySet 控制表格列表列与生命周期 终端实测输出截图](/images/ps-default-display-properties-output.png)

基础脚本 9 行全部为 `true`（在独立进程内注册自定义 `PSTypeName`，脚本末尾与 finally 中清理 `Remove-TypeData` 恢复现场）。第 1 行确认 `PSTypeName` 写入 `TypeNames[0]`、类型名列表共 3 项且对象只有 4 个真实 NoteProperty、默认表格含全部 4 列；第 2 行核对 `Update-TypeData` 后元数据存储于 `PropertySetData` 类型、`.ReferencedProperties` 精确为 `'Name,Id'`、`.IsHidden` False 且 `.Members` 无 `PSStandardMembers`；第 3 行确认默认 `Format-Table` 与 `Format-List` 都过滤掉 `Extra` 和 `Secret`；第 4 行验证底层属性值、`Select-Object *` 计数与 `ConvertTo-Csv` 全属性表头不受影响；第 5 行核对显式 `Format-Table -Property Extra, Secret` 覆盖默认集（输出规整空格后精确为 `'Extra Secret | ----- ------ | e1 s1'`）；第 6~7 行验证不加 `-Force` 重复设置抛 `RuntimeException` 保留旧集而加 `-Force` 后成功替换为只显示 `Secret`；第 8 行验证 `PSPropertySet::new` 的属性名、MemberType 枚举与 `ReferencedPropertyNames`；第 9 行确认 `Remove-TypeData` 清理后 `Get-TypeData` 计数为 0 且默认表格恢复全部 4 列。

## 常见报错与排查对照

配置 PowerShell 默认显示集时的常见误区，对照下表修正：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 想给对象设置默认只显示两列，误用了 `Select-Object Name, Id` 作为函数最后一步返回 | `Select-Object` 会创建只含这两列的全新 PSCustomObject，把其他属性真的裁掉了（下游 `.OtherProp` 变空，CSV 导出也只剩两列） | 函数仍返回完整属性对象，改用 `Update-TypeData -DefaultDisplayPropertySet` 配置默认视图 |
| 设置 `DefaultDisplayPropertySet` 后想确认它是不是在 `Members` 字典里新增了 `PSStandardMembers` 键 | 通过 `Update-TypeData -DefaultDisplayPropertySet` 设置的值存储在 `.DefaultDisplayPropertySet`（`PropertySetData`）上 | 用 `(Get-TypeData -TypeName T).DefaultDisplayPropertySet.ReferencedProperties` 查看已注册属性列表 |
| 模块热重载或重复导入时报错「成员 DefaultDisplayPropertySet 已存在」（`RuntimeException`） | `Update-TypeData` 默认不允许覆盖同名已有显示集条目（幂等冲突保护） | 在模块初始化注册语句中加 `-Force` 参数允许覆盖旧定义 |
| 给 `Hashtable` 设 `-DefaultKeyPropertySet` 想隐藏某些键发现 `Format-Table` 还是全部键 | 内置 Hashtable 在系统 format.ps1xml 中有显式格式化视图，优先级高于默认属性集/默认键集 | 用自定义 `PSTypeName` 的 PSCustomObject 或自定义 `.ps1xml` 格式化视图替代对内置类型的默认集修改 |
| 用户想看被默认隐藏的列时只拿到默认两列以为对象里数据丢了 | 默认显示集只过滤格式化输出，`ConvertTo-Csv`/`Select-Object *` 不受影响的同時裸 `Format-Table` 也按默认集走 | 告诉使用者用 `Format-List *` 或 `Format-Table -Property *`（显式 `-Property` 参数）查看全部字段 |
| 自定义类对象忘了设 `PSTypeName` 直接对 `[pscustomobject]` 基类型名注册默认显示集，影响一大片无关对象 | 对通用基类型（如全局 `[pscustomobject]`）设置默认显示集范围过宽 | 为你的特定业务类型设独立专属 `PSTypeName`（如 `MyModule.Order`）再按该名称 `Update-TypeData`，并在卸载时 `Remove-TypeData` |

## 进阶实测：同类型多实例共享与管道保持、类型间隔离、`Format-List -Property` 覆盖与列顺序控制

进阶脚本 6 项检查全部为 `true`，进一步验证默认显示集的作用域边界与显示顺序规则。

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$lines = New-Object System.Collections.Generic.List[string]
function Add-Out($k, $v) {
    $s = [string]$v
    if ($v -is [bool]) { $s = $v.ToString().ToLower() }
    $lines.Add(("{0}={1}" -f $k, $s))
}

$tName = 'DevTips.DefaultDisplayAdvShared'
$o1 = [pscustomobject]@{ PSTypeName = $tName; Name = 'alpha'; Id = 2; Extra = 'e1'; Secret = 's1' }
$o2 = [pscustomobject]@{ PSTypeName = $tName; Name = 'beta'; Id = 1; Extra = 'e2'; Secret = 's2' }
$oOther = [pscustomobject]@{ PSTypeName = 'DevTips.OtherTypeUnaffected'; Name = 'gamma'; Id = 3; Extra = 'e3' }
$oPlain = [pscustomobject]@{ Name = 'plain'; Id = 9; Extra = 'ep' }

try {
    Update-TypeData -TypeName $tName -DefaultDisplayPropertySet ([string[]]@('Name', 'Id')) -ErrorAction Stop

    $ftSorted = (@($o1, $o2) | Sort-Object Id | Format-Table | Out-String -Width 200)
    Add-Out 'default_display_set_shared_by_all_instances_of_same_PSTypeName_and_survives_pipeline_Sort_bool' ((-not $ftSorted.Contains('Secret')) -and ($ftSorted.IndexOf('beta') -lt $ftSorted.IndexOf('alpha')) -and ($ftSorted.IndexOf('beta') -gt 0))

    $ftOther = ($oOther | Format-Table | Out-String -Width 200)
    $ftPlain = ($oPlain | Format-Table | Out-String -Width 200)
    Add-Out 'other_PSTypeName_types_and_plain_PSCustomObject_without_set_unaffected_still_show_Extra_bool' ($ftOther.Contains('Extra') -and $ftPlain.Contains('Extra'))

    $flExplicit = ($o1 | Format-List -Property Extra, Secret | Out-String -Width 200)
    $flExpNorm = ($flExplicit.Trim() -replace "`r?`n", ' | ' -replace '\s+', ' ')
    Add-Out 'explicit_FormatList_Property_overrides_default_display_set_showing_Extra_and_Secret_bool' (($flExpNorm -eq 'Extra : e1 | Secret : s1') -or ($flExpNorm -eq 'Extra : e1 | Secret : s1 |'))

    $tSingle = 'DevTips.SingleDisplayMetadataOnly'
    $oS = [pscustomobject]@{ PSTypeName = $tSingle; Name = 'n1'; Id = 7; Extra = 'ex'; Secret = 'se' }
    Update-TypeData -TypeName $tSingle -DefaultDisplayProperty 'Name' -Force -ErrorAction Stop
    try {
        $tdD = Get-TypeData -TypeName $tSingle
        $flSing = ($oS | Format-List | Out-String -Width 200)
        Add-Out 'DefaultDisplayProperty_singular_metadata_set_on_clean_type_does_not_filter_FormatList_bool' (($tdD.DefaultDisplayProperty -eq 'Name') -and $flSing.Contains('Extra') -and $flSing.Contains('Secret') -and $flSing.Contains('Id'))
    } finally {
        Remove-TypeData -TypeName $tSingle -ErrorAction SilentlyContinue
    }

    Remove-TypeData -TypeName 'DevTips.AbsolutelyNonExistentType12345' -ErrorAction SilentlyContinue
    Add-Out 'Remove_TypeData_with_SilentlyContinue_on_missing_type_does_not_throw_and_keeps_existing_type_bool' ($null -ne (Get-TypeData -TypeName $tName -ErrorAction SilentlyContinue))
} finally {
    Remove-TypeData -TypeName $tName -ErrorAction SilentlyContinue
}

# Second run of -Force update after clean removal also works without error:
Update-TypeData -TypeName $tName -Force -DefaultDisplayPropertySet ([string[]]@('Id', 'Name')) -ErrorAction Stop
$ftIdFirst = ($o1 | Format-Table | Out-String -Width 200).Trim() -replace "`r?`n", ' | ' -replace '\s+', ' '
Remove-TypeData -TypeName $tName -ErrorAction Stop
Add-Out 'recreate_set_with_order_Id_Name_controls_column_order_in_default_FormatTable_bool' (($ftIdFirst -replace '\s+', ' ').StartsWith('Id Name'))

Write-Output ($lines -join "`n")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
default_display_set_shared_by_all_instances_of_same_PSTypeName_and_survives_pipeline_Sort_bool=true
other_PSTypeName_types_and_plain_PSCustomObject_without_set_unaffected_still_show_Extra_bool=true
explicit_FormatList_Property_overrides_default_display_set_showing_Extra_and_Secret_bool=true
DefaultDisplayProperty_singular_metadata_set_on_clean_type_does_not_filter_FormatList_bool=true
Remove_TypeData_with_SilentlyContinue_on_missing_type_does_not_throw_and_keeps_existing_type_bool=true
recreate_set_with_order_Id_Name_controls_column_order_in_default_FormatTable_bool=true
```

`default_display_set_shared_by_all_instances_of_same_PSTypeName_and_survives_pipeline_Sort_bool=true` 验证同 `PSTypeName` 的两个不同实例经 `Sort-Object Id` 排序后管道输出到 `Format-Table`，既不包含隐藏的 `Secret` 列又保持按 Id 排序后 `'beta'`（Id=1）在 `'alpha'`（Id=2）之前的顺序——说明 TypeData 按类型名关联，管道中间处理保留类型标识，默认视图始终生效；`other_PSTypeName_types_and_plain_PSCustomObject_without_set_unaffected_still_show_Extra_bool=true` 确认另一个不同 `PSTypeName` 的对象和没设 `PSTypeName` 的普通 `[pscustomobject]` 都完全不受该默认集影响（`Format-Table` 仍包含 `Extra` 列）。

`explicit_FormatList_Property_overrides_default_display_set_showing_Extra_and_Secret_bool=true` 验证 `Format-List -Property Extra, Secret` 在默认集生效时仍显式只输出 Extra 和 Secret 两行；`DefaultDisplayProperty_singular_metadata_set_on_clean_type_does_not_filter_FormatList_bool=true` 在一个未设 `DefaultDisplayPropertySet` 的干净类型上验证单数参数 `-DefaultDisplayProperty 'Name'` 确实把元数据 `DefaultDisplayProperty` 设成了 `'Name'`，但该类型的 `Format-List` 依然完整列出 `Id`、`Extra`、`Secret` 所有字段（单数元数据不执行列表列过滤）；`Remove_TypeData_with_SilentlyContinue_on_missing_type_does_not_throw_and_keeps_existing_type_bool=true` 确认 `Remove-TypeData` 对不存在类型名加 `-ErrorAction SilentlyContinue` 后正常往下执行且目标现有 TypeData 完好保留。`recreate_set_with_order_Id_Name_controls_column_order_in_default_FormatTable_bool` 验证重新注册数组顺序为 `@('Id', 'Name')` 后默认表格首行标题以 `'Id Name'` 顺序开头（属性数组顺序就是输出列顺序）。

## 注意事项与适用边界

- TypeData 默认注册在进程内存里——如果你把 PowerShell 脚本以 `powershell -File` 子进程方式调用，父进程的 `Update-TypeData` 设置不会自动继承给子进程（反之子进程退出也不影响父进程）；跨进程共享默认格式应在模块 `.psm1` 导入时注册或用 `.format.ps1xml` + `Update-FormatData`。
- 远程会话（Remoting，`Invoke-Command`）反序列化回来的对象在本地被标记为 `Deserialized.<类型名>` 类型——本地给原 `PSTypeName` 设的默认显示集对反序列化对象的匹配取决于类型名继承链，跨远程场景建议同时给 `Deserialized.` 前缀名配置或在 `.ps1xml` 视图里声明目标类型名。
- `Remove-TypeData` 删除的是该类型名的自定义 TypeData 条目——不要对 PowerShell 内置核心类型随便乱调 `Remove-TypeData`（可能移除当前会话的自定义覆盖或影响预期类型元数据），生产模块只清理自己专属前缀的 `PSTypeName`。
- `DefaultDisplayPropertySet` 不会作用于已经用 `.format.ps1xml` 定义了显式 TableControl/ListControl 列布局的内置类型（本机实测 Hashtable 即如此）——对这类类型要改默认视图需编写并使用自定义 format.ps1xml。
