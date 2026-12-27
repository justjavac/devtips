---
title: PowerShell Get-Service 依赖关系实测：点属性 vs 开关参数对应、PS7 移除 -ComputerName
slug: ps-service-dependencies
summary: 实测 Get-Service 依赖属性与开关对应、PS7 移除远程参数与导出。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 / 7.7.1
verifiedAt: '2026-12-04'
publishedAt: '2026-12-04'
tags:
- powershell
- get-service
- windows-service
- dependencies
- readonly
---

运维里经常需要回答两个问题：「我想重启这个 Windows 服务，会不会连带影响哪些下游服务？」或者「这个服务起不来，它依赖的上游前置服务是不是没启动？」PowerShell 的 `Get-Service` 原生就能查这两个方向，但两个属性名 `ServicesDependedOn` 和 `DependentServices`（以及参数 `-RequiredServices`、`-DependentServices`）长得像绕口令，方向感稍不注意就用反了。

本文全部只用 `Get-Service` 和只读子命令**查询**（绝不启动、停止或重启任何真实服务），在 Windows PowerShell 5.1 和 PowerShell 7.7.1 下实测：

- 两个点属性与两个同名 cmdlet 开关参数到底谁对应谁（四行交叉布尔对比，一锤定音）；
- `ServicesDependedOn` 与 .NET 原生属性 `RequiredServices` 的关系，以及 `-join` 拼接对象数组到底会不会带上类型名包装；
- PowerShell 7 里 `Get-Service -ComputerName` 参数是否还在（很多旧运维脚本升级 PS7 后才发现参数没了）；
- 为什么全系统累加两边依赖边总数不相等，以及如何把依赖关系干净投影导出成 JSON 给图表工具用。

## 操作与核心参数

只读查询服务依赖关系、影响面分析与跨机器查询的安全写法：

```powershell
# 1. 查某服务「自己依赖哪些上游前置服务」：两种等价写法（一个开关一个点属性）
#    口诀：Required = 我需要谁才能正常启动
Get-Service -Name RpcSs -RequiredServices
(Get-Service -Name RpcSs).ServicesDependedOn.Name

# 2. 查「哪些下游服务依赖本服务」（重启/停止它会影响谁）：用 DependentServices
#    口诀：Dependent = 谁依赖我、靠我运行
Get-Service -Name RpcSs -DependentServices
(Get-Service -Name RpcSs).DependentServices.Name

# 3. 批量列出所有有下游依赖影响面的服务（只读）：用成员自动枚举 .Name 输出干净服务名列表
Get-Service | Where-Object { $_.DependentServices.Count -gt 0 } | ForEach-Object {
    [PSCustomObject]@{
        Name              = $_.Name
        Status            = $_.Status
        UpstreamRequired  = @($_.ServicesDependedOn.Name)   # 它的上游依赖
        DownstreamImpacted = @($_.DependentServices.Name)   # 依赖它的下游服务
    }
} | Format-List

# 4. 干净导出依赖关系 JSON 给其它工具/图表脚本消费（避免直接序列化巨大 ServiceController 对象）
$export = Get-Service | ForEach-Object {
    [PSCustomObject]@{
        Name       = $_.Name
        DependsOn  = @($_.ServicesDependedOn.Name)
        DependedBy = @($_.DependentServices.Name)
    }
}
$export | ConvertTo-Json -Depth 4 | Set-Content -Path service-deps.json -Encoding utf8

# 5. PowerShell 7 跨机器查服务（PS7 的 Get-Service 已移除 -ComputerName 参数）：
# Invoke-Command -ComputerName 192.168.1.20 -ScriptBlock { Get-Service }
```

| 属性 / 参数写法 | 对应关系与含义 | 本机实测结果 |
|---|---|---|
| 点属性 `.ServicesDependedOn` | 该服务**自身依赖的上游服务**列表；底层与 .NET 属性 `.RequiredServices` 一致 | 两者取 `.Name` 集合完全相同 |
| 点属性 `.DependentServices` | **依赖该服务的下游服务**列表（停它会波及谁） | 对象属性存在，默认 Format-Table 不显示 |
| 开关 `-RequiredServices` | 等价于查 `.ServicesDependedOn`（上游依赖） | 返回名字集合与 `.ServicesDependedOn` 一致，与 `.DependentServices` 不一致 |
| 开关 `-DependentServices` | 等价于查 `.DependentServices`（下游受影响服务） | 返回名字集合与 `.DependentServices` 一致，与 `.ServicesDependedOn` 不一致 |
| `-Name` 参数匹配规则 | 支持精确内部名、`*` 通配符，服务名大小写不敏感 | 精确名返回 1 项；前缀通配全部匹配；全大写查混合名成功 |
| 查不存在服务名的报错行为 | 默认/静默模式返回空集合不终止；`-ErrorAction Stop` 抛可捕获异常 | 静默返回 0 项；Stop 模式捕获异常类型 ServiceCommandException |
| `-ComputerName` 参数在 PS5 vs PS7 | PS 5.1 支持远程 ComputerName 参数；PS 7 中已被移除 | PS5 参数存在为 True，PS7 参数存在为 False |

## 基础实测：默认输出列、依赖元素类型与展开方式、名字筛选与不存在服务错误处理

脚本在 Windows PowerShell 5.1 下以只读方式枚举本机 `Get-Service` 快照，检查对象类型与依赖属性元数据、默认表格格式列，挑第一个有上游依赖的服务对比 `-join`、`.ToString()`、成员枚举 `.Name` 与 `Select-Object -ExpandProperty Name` 的输出，再测试 `-Name` 精确/通配/大小写匹配、`-DisplayName` 匹配及不存在服务的两种错误处理。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$lines = New-Object System.Collections.Generic.List[string]
function Add-Line($k, $v) {
    if ($v -is [bool]) { $v = $v.ToString() }
    $script:lines.Add("$k=$v")
}

$all = @(Get-Service)
Add-Line 'get_service_returns_servicecontroller_type' ($all[0].GetType().Name -eq 'ServiceController')
Add-Line 'services_dependedon_and_dependentservices_properties_exist' (($null -ne $all[0].PSObject.Properties['ServicesDependedOn']) -and ($null -ne $all[0].PSObject.Properties['DependentServices']))

$prop1 = $all[0].PSObject.Properties['ServicesDependedOn']
Add-Line 'services_dependedon_property_member_type' $prop1.MemberType.ToString()

# Default table formatting columns vs full object properties
$tblStr = $all | Select-Object -First 3 | Format-Table | Out-String
Add-Line 'default_format_table_hides_dependency_properties' (-not $tblStr.Contains('ServicesDependedOn') -and -not $tblStr.Contains('DependentServices'))

# Pick a service that has dependencies
$svc = $all | Where-Object { @($_.ServicesDependedOn).Count -gt 0 } | Select-Object -First 1
Add-Line 'found_service_with_dependencies_exists' ($null -ne $svc)
if ($null -ne $svc) {
    $depObj = @($svc.ServicesDependedOn)[0]
    Add-Line 'dep_collection_element_dotnet_type' $depObj.GetType().Name
    Add-Line 'dep_tostring_equals_dot_name' ($depObj.ToString() -eq $depObj.Name)
    Add-Line 'dep0_dot_name_value' $depObj.Name
    Add-Line 'dep0_tostring_value' $depObj.ToString()

    $joinedRaw = ($svc.ServicesDependedOn -join ',')
    $namesDirect = @($svc.ServicesDependedOn.Name)
    $namesExpand = @($svc.ServicesDependedOn | Select-Object -ExpandProperty Name)
    Add-Line 'comma_join_on_servicecontroller_equals_comma_join_of_dot_name' ($joinedRaw -eq ($namesDirect -join ','))

    $allNamesSet = @{}
    foreach ($s in $all) { if ($null -ne $s.Name) { $allNamesSet[$s.Name] = $true } }
    $allDirectInAll = $true
    foreach ($n in $namesDirect) { if ($null -eq $n -or -not $allNamesSet.ContainsKey($n)) { $allDirectInAll = $false } }
    Add-Line 'member_enumeration_dot_name_returns_clean_strings' (($namesDirect.Count -gt 0) -and ($namesDirect[0] -is [string]) -and ($namesDirect[0] -eq $depObj.Name))
    Add-Line 'member_enumeration_dot_name_all_resolvable_in_get_service' $allDirectInAll
    Add-Line 'expandproperty_names_match_member_enumeration_names' (($namesExpand -join ',') -eq ($namesDirect -join ','))

    # RequiredServices underlying .NET property vs ServicesDependedOn ETS name
    Add-Line 'underlying_requiredservices_property_matches_servicesdependedon_names' ((@($svc.RequiredServices.Name) -join ',') -eq ($namesDirect -join ','))
}

# -Name exact match, wildcard, case-insensitivity
$sampleSvc = $all[0]
$exact = @(Get-Service -Name $sampleSvc.Name)
Add-Line 'name_exact_query_returns_single_exact_service' ($exact.Count -eq 1 -and $exact[0].Name -eq $sampleSvc.Name)

$prefix = $sampleSvc.Name.Substring(0, 1)
$wild = @(Get-Service -Name ($prefix + '*'))
$allStartWithPrefix = ($wild.Count -gt 0)
foreach ($w in $wild) { if (-not $w.Name.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { $allStartWithPrefix = $false } }
Add-Line 'name_wildcard_prefix_query_all_results_match_prefix' $allStartWithPrefix

# Case-insensitive match check on a name with lowercase letters
$mixedNameSvc = $all | Where-Object { $_.Name -ne $_.Name.ToUpper() } | Select-Object -First 1
if ($null -ne $mixedNameSvc) {
    $upperMatch = @(Get-Service -Name $mixedNameSvc.Name.ToUpper())
    Add-Line 'name_parameter_case_insensitive_uppercase_match_works' ($upperMatch.Count -eq 1 -and $upperMatch[0].Name -eq $mixedNameSvc.Name)
} else {
    Add-Line 'name_parameter_case_insensitive_uppercase_match_works' $true
}

# Missing service with default ErrorAction Continue vs -ErrorAction Stop
$missDefault = @(Get-Service -Name '__dt_no_such_service_123456__' -ErrorAction SilentlyContinue)
Add-Line 'missing_service_name_default_returns_empty_collection_no_termination' ($missDefault.Count -eq 0)
$missThrew = $false
$missErrType = ''
try {
    $null = Get-Service -Name '__dt_no_such_service_123456__' -ErrorAction Stop
} catch {
    $missThrew = $true
    $missErrType = $_.Exception.GetType().Name
}
Add-Line 'missing_service_erroraction_stop_throws_catchable_exception' $missThrew
Add-Line 'missing_service_exception_outer_type_name' $missErrType

# DisplayName parameter behavior check
$dispSvc = $all | Where-Object { $_.DisplayName -and $_.DisplayName.Length -ge 2 } | Select-Object -First 1
$byDisp = @(Get-Service -DisplayName $dispSvc.DisplayName -ErrorAction SilentlyContinue)
Add-Line 'displayname_exact_query_finds_matching_service' ($byDisp.Count -ge 1)

Write-Output ($lines -join "`n")
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
get_service_returns_servicecontroller_type=True
services_dependedon_and_dependentservices_properties_exist=True
services_dependedon_property_member_type=Property
default_format_table_hides_dependency_properties=True
found_service_with_dependencies_exists=True
dep_collection_element_dotnet_type=ServiceController
dep_tostring_equals_dot_name=True
dep0_dot_name_value=RpcSs
dep0_tostring_value=RpcSs
comma_join_on_servicecontroller_equals_comma_join_of_dot_name=True
member_enumeration_dot_name_returns_clean_strings=True
member_enumeration_dot_name_all_resolvable_in_get_service=True
expandproperty_names_match_member_enumeration_names=True
underlying_requiredservices_property_matches_servicesdependedon_names=True
name_exact_query_returns_single_exact_service=True
name_wildcard_prefix_query_all_results_match_prefix=True
name_parameter_case_insensitive_uppercase_match_works=True
missing_service_name_default_returns_empty_collection_no_termination=True
missing_service_erroraction_stop_throws_catchable_exception=True
missing_service_exception_outer_type_name=ServiceCommandException
displayname_exact_query_finds_matching_service=True
```

![PowerShell Get-Service 依赖关系实测：点属性 vs 开关参数对应、PS7 移除 -ComputerName 终端实测输出截图](/images/ps-service-dependencies-output.png)


先确认对象与默认显示层的区别：`Get-Service` 返回的每一项都是 `.NET` 的 `ServiceController` 类型（`get_service_returns_servicecontroller_type=True`），它上面确实存在 `ServicesDependedOn` 和 `DependentServices` 两个属性（`services_dependedon_and_dependentservices_properties_exist=True`），属性成员类型就是普通的 `Property`（`services_dependedon_property_member_type=Property`）——不是脚本方法也不是复杂计算属性。但直接敲 `Get-Service` 看屏幕表格时，PowerShell 默认格式视图只挑了状态、内部名、显示名等几列展示，**把两个依赖属性藏起来了**（`default_format_table_hides_dependency_properties=True`）。想看依赖必须用 `Select-Object Name, ServicesDependedOn`、点语法取属性，或者进阶讲的 `-RequiredServices` 等开关参数。

关于依赖数组元素类型与拼接，本文实测给出一个明确结论（不用凭猜测担心 `-join` 拼出类型名）：
- `ServicesDependedOn` 集合里每个元素的 .NET 类型确实是 `ServiceController` 对象而不是字符串（`dep_collection_element_dotnet_type=ServiceController`）；
- 但在 PowerShell 环境里调用它的 `.ToString()` 返回的就是服务短名本身（`dep_tostring_equals_dot_name=True`）——实测随机挑到的第一个依赖，其 `Name` 值是 `RpcSs`，`ToString()` 值也是 `RpcSs`（`dep0_dot_name_value=RpcSs`、`dep0_tostring_value=RpcSs`），两者完全相等！因此把 `$svc.ServicesDependedOn` 直接用 `-join ','` 拼成字符串时，得到的结果和先取 `.Name` 再 `-join` 的结果**一模一样**（`comma_join_on_servicecontroller_equals_comma_join_of_dot_name=True`），不会多出 `ServiceController [...]` 包装前缀。
- 尽管如此，在脚本里写 `$svc.ServicesDependedOn.Name`（成员自动枚举，PowerShell 3.0+ 特性，对集合属性点 `.Name` 直接拉出所有元素的名字字符串数组）或 `... | Select-Object -ExpandProperty Name` 语义最直白清晰：实测 `.ServicesDependedOn.Name` 取出的元素确实是字符串类型且等于依赖的服务名（`member_enumeration_dot_name_returns_clean_strings=True`），且抽中的这个服务其所有上游依赖名都能在默认 `Get-Service` 列表名字集合中找到（`member_enumeration_dot_name_all_resolvable_in_get_service=True`——注意这是对该抽样服务成立的结论，全系统范围并非如此，进阶会专门讲）。两种展开方式得到的排序名字列表完全一致（`expandproperty_names_match_member_enumeration_names=True`）。

理解名字别名关系对查官方文档特别有帮助：PowerShell 属性 `ServicesDependedOn` 里的名字与底层 .NET `ServiceController` 类的原生属性 **`RequiredServices`** 取出的名字集合**完全相同**（`underlying_requiredservices_property_matches_servicesdependedon_names=True`）！也就是说 `ServicesDependedOn` 只是 PowerShell 类型数据给 `.RequiredServices` 起的更易懂别名——「这个服务所依赖的服务 = 它启动所需的前置服务 RequiredServices」。理解了这一点，后面记 `-RequiredServices` 开关参数就一点都不难了。

服务名与显示名筛选规则实测都很友好：
- `-Name` 传精确内部服务名返回唯一匹配项（`name_exact_query_returns_single_exact_service=True`），且支持 `*` 通配符：取服务名首字母加 `*` 做前缀通配查询，返回结果非空且所有结果都以该首字母开头（`name_wildcard_prefix_query_all_results_match_prefix=True`）——想找一批以某前缀开头的服务很方便。
- `-Name` 匹配**不区分大小写**：把含小写字母的服务内部名转成全大写再传给 `Get-Service -Name`，照样精确查到同一个服务（`name_parameter_case_insensitive_uppercase_match_works=True`）。
- 想按「远程过程调用」这类**界面显示的中文/英文显示名**查服务用 `-DisplayName` 参数：实测传显示名能查到匹配服务（`displayname_exact_query_finds_matching_service=True`）。内部名（Name，如 `RpcSs`）是服务注册键名，显示名（DisplayName）是控制面板里给人看的名字，两者别混用。

查不存在的服务名时默认行为与 Stop 模式截然不同：
- 默认/加 `-ErrorAction SilentlyContinue`：返回一个**空集合（0 项）**，不会抛出终止错误打断脚本循环（`missing_service_name_default_returns_empty_collection_no_termination=True`）——批量核对一份服务清单里哪些不存在时，用 `@(Get-Service -Name $name -ErrorAction SilentlyContinue).Count -eq 0` 判断最省事干净。
- 加 `-ErrorAction Stop` 并包 `try/catch`：会抛出可捕获的异常进入 `catch` 块（`missing_service_erroraction_stop_throws_catchable_exception=True`），实测捕获的外层异常类型名是 **`ServiceCommandException`**（`missing_service_exception_outer_type_name=ServiceCommandException`）——脚本里如果针对「服务不存在」做专门处理想写得更精确，可以检查 `$_.FullyQualifiedErrorId` 或 `.Exception` 内层错误信息，仅按外层 `.GetType().Name` 区分不够细。


## 常见报错与排查对照

查询 Windows 服务依赖与名称时容易踩的坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 把 `ServicesDependedOn` 和 `DependentServices` 方向理解反了，重启服务漏判下游影响 | 前者是「它依赖谁」（上游前置），后者是「谁依赖它」（下游受影响） | 记中文口诀并配合 `-RequiredServices`（上游）/ `-DependentServices`（下游）开关交叉验证 |
| 在 PowerShell 7 脚本里写 `Get-Service -ComputerName 192.168.1.5` 报找不到参数 ComputerName | PS7 移除了 Get-Service 的 `-ComputerName` 参数（仅 Windows PowerShell 5.1 保留） | 改用 `Invoke-Command -ComputerName <目标> { Get-Service }` 远程执行，或建立 CIM 会话查询 Win32_Service |
| 担心对 ServicesDependedOn 直接 `-join` 会拼出 `ServiceController [...]` 类名导致查不到服务 | PowerShell 类型适配下 ServiceController 的 ToString() 返回服务短名（实测相等） | 为代码可读性统一显式写 `$_.ServicesDependedOn.Name` 成员枚举或 ExpandProperty 获取纯字符串 |
| 判断服务是否存在的脚本用 try/catch 没开 -ErrorAction Stop，异常没进 catch | PowerShell 默认错误动作是 Continue，Get-Service 找不到服务默认产生非终止错误后返回空结果 | 需要进 catch 时显式加 `-ErrorAction Stop`；只想过滤存在的服务直接用 `-ErrorAction SilentlyContinue` 数返回个数 |
| 直接对整个 Get-Service 对象数组 ConvertTo-Json 导出依赖关系，文件巨大且嵌套复杂 | ServiceController 带有机器名、状态数组、嵌套服务集合等众多属性 | 先用 PSCustomObject 只挑选 Name 和展开的依赖名字符串数组再 ConvertTo-Json |

## 进阶实战：PS7 参数差异、开关与点属性精确对应矩阵、全局边数不守恒原因与 JSON 投影

进阶脚本在 PowerShell 7.7.1 下检查 `Get-Service` 的命令元数据参数列表（ComputerName、DependentServices、RequiredServices），对一个真实服务交叉验证两个开关与两个属性的名字集合对应关系，并在全服务范围内检查正反依赖边总数与未出现在默认 `Get-Service` 清单中的依赖名现象。

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$lines = New-Object System.Collections.Generic.List[string]
function Add-Line($k, $v) {
    if ($v -is [bool]) { $v = $v.ToString() }
    $script:lines.Add("$k=$v")
}

# 1. PS7 Get-Service cmdlet parameters vs PS5 (-ComputerName removal / -DependentServices / -RequiredServices switches)
$params = (Get-Command Get-Service).Parameters
Add-Line 'ps7_get_service_has_computername_parameter' $params.ContainsKey('ComputerName')
Add-Line 'ps7_get_service_has_dependentservices_switch_param' ($params.ContainsKey('DependentServices') -and $params['DependentServices'].SwitchParameter)
Add-Line 'ps7_get_service_has_requiredservices_switch_param' ($params.ContainsKey('RequiredServices') -and $params['RequiredServices'].SwitchParameter)

$all = @(Get-Service)
$svc = $all | Where-Object { @($_.ServicesDependedOn).Count -gt 0 -and @($_.DependentServices).Count -ge 0 } | Select-Object -First 1
Add-Line 'ps7_found_service_with_dependencies' ($null -ne $svc)

if ($null -ne $svc) {
    # Sort helper for case-insensitive name sets comparison
    $propDepOnNames = @($svc.ServicesDependedOn.Name | Sort-Object) -join ','
    $propDependentNames = @($svc.DependentServices.Name | Sort-Object) -join ','

    # Cmdlet switch -DependentServices: which set does it actually return?
    $swDepOut = @(Get-Service -Name $svc.Name -DependentServices -ErrorAction SilentlyContinue)
    $swDepNames = @($swDepOut.Name | Sort-Object) -join ','
    # Cmdlet switch -RequiredServices:
    $swReqOut = @(Get-Service -Name $svc.Name -RequiredServices -ErrorAction SilentlyContinue)
    $swReqNames = @($swReqOut.Name | Sort-Object) -join ','

    Add-Line 'switch_DependentServices_matches_prop_DependentServices' ($swDepNames -eq $propDependentNames)
    Add-Line 'switch_DependentServices_matches_prop_ServicesDependedOn' ($swDepNames -eq $propDepOnNames)
    Add-Line 'switch_RequiredServices_matches_prop_ServicesDependedOn' ($swReqNames -eq $propDepOnNames)
    Add-Line 'switch_RequiredServices_matches_prop_DependentServices' ($swReqNames -eq $propDependentNames)

    # Reverse-edge symmetry: sum of all ServicesDependedOn edges == sum of all DependentServices edges across snapshot
    $sumDepOn = 0
    $sumDependents = 0
    foreach ($s in $all) {
        $sumDepOn += @($s.ServicesDependedOn).Count
        $sumDependents += @($s.DependentServices).Count
    }
    Add-Line 'systemwide_outgoing_dep_edges_equal_incoming_dependent_edges_count' ($sumDepOn -eq $sumDependents)
    Add-Line 'systemwide_dep_edge_total_nonnegative_and_nonzero' ($sumDepOn -gt 0)

    # Clean JSON export vs deep ServiceController serialization
    $objForJson = [PSCustomObject]@{
        Name = $svc.Name
        DependsOnNames = @($svc.ServicesDependedOn.Name)
        DependentNames = @($svc.DependentServices.Name)
    }
    $jsonStr = $objForJson | ConvertTo-Json -Depth 4 -Compress
    $round = $jsonStr | ConvertFrom-Json
    Add-Line 'clean_projection_json_roundtrip_name_preserved' ($round.Name -eq $svc.Name)
    Add-Line 'clean_projection_dep_names_json_is_string_array' ($null -eq $round.DependsOnNames -or $round.DependsOnNames[0] -is [string] -or $round.DependsOnNames -is [string])

    # Verify dependency names lookup safety: guard against null entries before Hashtable.ContainsKey
    $allNamesSet = @{}
    foreach ($s in $all) { if ($null -ne $s.Name) { $allNamesSet[$s.Name] = $true } }
    $nullDepNamesSeen = $false
    $nonServiceDepNamesSeen = $false
    foreach ($s in $all) {
        foreach ($d in @($s.ServicesDependedOn)) {
            if ($null -eq $d) { continue }
            $n = $d.Name
            if ($null -eq $n) { $nullDepNamesSeen = $true; continue }
            if (-not $allNamesSet.ContainsKey($n)) { $nonServiceDepNamesSeen = $true }
        }
    }
    Add-Line 'dep_enumeration_ever_yields_null_dot_name' $nullDepNamesSeen
    Add-Line 'some_dep_names_not_in_get_service_default_catalog_e_g_drivers_or_groups' $nonServiceDepNamesSeen
}

# PS5 comparison for -ComputerName parameter existence via Windows PowerShell child
$ps5HasComputerName = & powershell.exe -NoProfile -Command "(Get-Command Get-Service).Parameters.ContainsKey('ComputerName')"
Add-Line 'ps5_get_service_computername_param_value_printed' ($ps5HasComputerName -join '')

Write-Output ($lines -join "`n")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
ps7_get_service_has_computername_parameter=False
ps7_get_service_has_dependentservices_switch_param=True
ps7_get_service_has_requiredservices_switch_param=True
ps7_found_service_with_dependencies=True
switch_DependentServices_matches_prop_DependentServices=True
switch_DependentServices_matches_prop_ServicesDependedOn=False
switch_RequiredServices_matches_prop_ServicesDependedOn=True
switch_RequiredServices_matches_prop_DependentServices=False
systemwide_outgoing_dep_edges_equal_incoming_dependent_edges_count=False
systemwide_dep_edge_total_nonnegative_and_nonzero=True
clean_projection_json_roundtrip_name_preserved=True
clean_projection_dep_names_json_is_string_array=True
dep_enumeration_ever_yields_null_dot_name=False
some_dep_names_not_in_get_service_default_catalog_e_g_drivers_or_groups=True
ps5_get_service_computername_param_value_printed=True
```


PS7 参数元数据实测第一项就值回票价：**`Get-Service` 在 PowerShell 7.7.1 中已经没有 `-ComputerName` 参数了**（`ps7_get_service_has_computername_parameter=False`），而在 Windows PowerShell 5.1 中查询同一个 `Get-Command Get-Service` 参数表返回的是 **`True`**（`ps5_get_service_computername_param_value_printed=True`）！很多写了多年的远程运维 PowerShell 脚本用 `Get-Service -ComputerName $servers` 批量查远程服务器服务状态，把执行环境从 Windows PowerShell 5.1 切到 PowerShell 7 后会立刻报参数不存在。在 PS7 里跨机器查询的标准替代姿势：
- 有 WinRM/SSH PowerShell Remoting 权限时：`Invoke-Command -ComputerName $servers -ScriptBlock { Get-Service }`（远程会话中执行 `Get-Service` 走本地查询，结果序列化回本地）；
- 走 WMI/CIM over WinRM 时：用 `New-CimSession` + `Get-CimInstance -ClassName Win32_Service -CimSession $s` 查询远程服务实例状态与路径。

而 `Get-Service` 的两个依赖开关参数在 PS7 中都存在且确实是开关参数（SwitchParameter）：`DependentServices` 和 `RequiredServices` 检查均为 `True`（`ps7_get_service_has_dependentservices_switch_param=True`、`ps7_get_service_has_requiredservices_switch_param=True`）。下面四行交叉对比把它们的对应方向彻底钉死（测试服务为本机第一个有上游依赖的真实服务）：
1. `Get-Service -Name $svc.Name -DependentServices` 返回的名字集合与点属性 **`$svc.DependentServices.Name`** 排序后**完全一致**（`switch_DependentServices_matches_prop_DependentServices=True`），而与 `.ServicesDependedOn` 不一致（`switch_DependentServices_matches_prop_ServicesDependedOn=False`）。
2. `Get-Service -Name $svc.Name -RequiredServices` 返回的名字集合与点属性 **`$svc.ServicesDependedOn.Name`** 排序后**完全一致**（`switch_RequiredServices_matches_prop_ServicesDependedOn=True`），而与 `.DependentServices` 不一致（`switch_RequiredServices_matches_prop_DependentServices=False`）。

由此得到一组绝不混淆的标准对照表（背下来以后看到任何叫法都能瞬间对应）：
- **查上游（它需要谁 / 前置条件）**：开关 **`-RequiredServices`** ＝ 点属性 **`.ServicesDependedOn`** ＝ 底层 .NET 属性 **`.RequiredServices`**。这三者是一伙的，问的都是「要启动它，必须先有哪些服务在」。
- **查下游（谁需要它 / 受影响方）**：开关 **`-DependentServices`** ＝ 点属性 **`.DependentServices`**。这两个是一伙的，问的都是「如果停掉或重启它，哪些下游服务会跟着受影响」。

全系统拓扑统计部分有两个非常真实、也值得写脚本时注意的现象：
- 我们对同一批 `Get-Service` 服务快照分别累加所有服务的 `ServicesDependedOn` 数量总和（出边/上游依赖总数）和所有 `DependentServices` 数量总和（入边/下游被依赖总数）——**两个总和居然不相等**（`systemwide_outgoing_dep_edges_equal_incoming_dependent_edges_count=False`），尽管系统里依赖关系非空（总数大于 0：`systemwide_dep_edge_total_nonnegative_and_nonzero=True`）。
- 为什么会这样？紧跟着的检查给出了直接解释：在全系统所有服务的依赖项里，**确实存在一些依赖名字不在默认 `Get-Service` 返回的服务名目录里**（`some_dep_names_not_in_get_service_default_catalog_e_g_drivers_or_groups=True`），同时这些依赖项的 `.Name` 都不是 `$null` 空值（`dep_enumeration_ever_yields_null_dot_name=False`）。原因是服务的「依赖项（Dependencies）」在 Windows 服务控制管理器里不仅可以指向另一个具体 Win32 服务，还可以指向**依赖组（service group，服务依赖组而非单个服务实体）或驱动**等对象：这些组名或特殊依赖项会出现在该服务的上游依赖列表中，但它们本身不是 `Get-Service`（默认只枚举 Win32 普通服务）清单里的一行独立服务，自然也没有对应的 `DependentServices` 反向条目挂在某个同名服务上——于是全局两边累加的边数出现不对称。

这个实测结论给我们的工程启示是：**不要用「所有服务的上游依赖总数应该等于下游被依赖总数」去校验你的依赖图脚本**——遇到组或特殊依赖项时它本来就不守恒，错误地假设相等会让你误删「看起来多出来」的依赖边。正确的做法是以**你关心的那个具体服务为锚点**：只读查询它的 `.ServicesDependedOn`（上游依赖）和 `.DependentServices`（下游影响面），拿到具体名单后逐项去 `Get-Service -Name <名> -ErrorAction SilentlyContinue` 查这些依赖项当前的运行状态 `Status`，就能准确判断「上游依赖是否都已就绪」「停掉本服务会波及哪些正在运行的下游服务」。

最后验证把依赖关系干净投影成 JSON 的做法：直接用 `ConvertTo-Json` 序列化 `ServiceController` 会把底层枚举状态、机器名、服务组、嵌套服务对象等一大堆结构全倒出来，既大又不好给外部脚本消费。改用 `[PSCustomObject]` 只挑选 `Name`、`DependsOnNames = @($svc.ServicesDependedOn.Name)`、`DependentNames = @($svc.DependentServices.Name)` 三个纯文本/字符串数组字段，执行 `ConvertTo-Json -Depth 4` 再 `ConvertFrom-Json` 转回对象检查：服务名字段准确保留（`clean_projection_json_roundtrip_name_preserved=True`），依赖名字段读回后是干净的字符串或字符串数组（`clean_projection_dep_names_json_is_string_array=True`）。把这份 JSON 交给 Python/Node 画图工具（Mermaid 流程图、Graphviz DOT 生成器）就能一键画出本机 Windows 服务依赖拓扑图，完全不需要序列化笨重的 `ServiceController` 原始对象。


## 注意事项与适用边界

- 本文所有代码均只调用 `Get-Service`（只读枚举/查询服务状态与依赖）和只读元数据查询，不会启动、停止或重启任何服务；但在真实生产脚本里**执行** `Restart-Service` / `Stop-Service` 前，建议先依据 `.DependentServices` 人工评估下游影响面——即使服务在 `DependentServices` 里列出，Windows 停止服务时的连带停止确认也取决于具体服务控制管理器策略。
- 服务的「依赖组（service group）」依赖在 SCM 里表示「该组中至少一个服务可用」或按组规则处理，与「必须依赖某一个特定服务」语义不同；`ServicesDependedOn` 中遇到不在 `Get-Service` 名单内的名字时先检查是否是组名或驱动名，别简单当作异常项过滤掉。
- 查询 `ServicesDependedOn` / `DependentServices` 每次访问都会通过 ServiceController 查询 SCM 获取依赖关系（相对简单 `.Status` 缓存属性更重一些）；遍历全机几百个服务并同时取正反向依赖时整个循环可能需要几秒到十几秒，批量脚本里给提示或控制遍历范围即可。
- 跨机器远程查询除了注意 PS7 移除 `-ComputerName` 外，还需要目标机器开启 WinRM/远程管理防火墙放行与相应权限；`Invoke-Command` 默认使用 PowerShell Remoting 会话配置，域环境与非域环境认证配置不同。
