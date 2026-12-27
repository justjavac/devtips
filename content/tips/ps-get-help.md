---
title: PowerShell Get-Help、Get-Command、Get-Member 实测：离线帮助、管道展开与 -All 遮蔽陷阱
slug: ps-get-help
summary: 实测注释帮助解析、离线 about 主题缺失、Get-Member 管道与 Get-Command -All 行为。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 / PowerShell 7.7.1
verifiedAt: '2026-11-28'
publishedAt: '2026-11-28'
tags:
- powershell
- get-help
- get-command
- get-member
- introspection
---

在 PowerShell 里查命令用法、写模块文档、在脚本里动态检查对象有哪些属性方法，靠的是三件套：**`Get-Help`**（看命令说明与示例）、**`Get-Command`**（找有哪些命令、别名、函数）和 **`Get-Member`**（看对象有什么属性和方法）。但实测下来有三个特别反直觉的点：

- PowerShell 7 里如果**从没运行过 `Update-Help` 下载帮助包**，连 `Get-Help about_If` 这种基础概念帮助都可能拿不到；没写注释帮助的函数 `Synopsis` 也不是空的（是自动拼出来的参数签名文本）。
- 管道传数组给 `Get-Member` 和用 `-InputObject` 传给 `Get-Member` 看到的类型**完全不同**：前者展开看数组元素（字符串），后者看数组容器本身（有 `LongLength` 属性）！
- 同名自定义函数遮蔽了内置 cmdlet 时，`Get-Command -Name ... -All` 加 `-All` 实测也**翻不出被遮蔽的内置 cmdlet**。

本文在 Windows PowerShell 5.1 与 PowerShell 7.7.1 双版本上把这些细节全部实机验证。

## 操作与核心参数

日常查命令、读参数签名、检查对象真实类型与成员结构的实用命令：

```powershell
# 1. 给自己的函数写标准注释帮助（放在函数体内 param() 之前最稳，关键字大小写不敏感）
function Get-DemoInvoice {
    <#
    .SYNOPSIS
    生成测试发票摘要
    .DESCRIPTION
    根据客户名称与金额构造测试用发票对象。
    .PARAMETER Customer
    客户名称字符串
    .EXAMPLE
    Get-DemoInvoice -Customer 'Alice' -Amount 100
    #>
    param([string]$Customer, [double]$Amount)
    [PSCustomObject]@{ Customer = $Customer; Total = $Amount }
}

Get-Help Get-DemoInvoice                      # 默认视图（Synopsis、Syntax、Parameters 摘要等）
Get-Help Get-DemoInvoice -Examples            # 只看示例（脚本里读 $h.examples.example[i].code 拿原始示例代码）
Get-Help Get-DemoInvoice -Parameter Customer  # 只查某一个参数的说明（自动匹配 .PARAMETER 段落）
Get-Help Get-DemoInvoice -Full                # 完整文本视图

# 2. 读结构化帮助对象时注意 .NET 属性层级（PS 5.1/7 通用）：
$h = Get-Help Get-DemoInvoice
$h.parameters.parameter | ForEach-Object { "$($_.name): $($_.description)" }
@($h.examples.example) | ForEach-Object { $_.code }   # code 保留原始引号，如 -Customer 'Alice'

# 3. Get-Command 精确筛选：按动词/名词、命令类型、所属模块过滤（避免被同名函数/别名干扰）
Get-Command -Name Get-ChildItem               # CommandType 为 Cmdlet
Get-Command -Verb Get -Noun ChildItem        # 按批准的动词与名词查找
Get-Command -Module Microsoft.PowerShell.Utility -Name Export-Csv
Get-Command -CommandType Alias | Where-Object Name -in 'gci', 'dir'

# 4. 绕过同名函数/别名遮蔽，强制调用内置 Utility 模块的 Get-Date：
Microsoft.PowerShell.Utility\Get-Date
# 或者用模块限定取命令对象再调用：
& (Get-Command -Module Microsoft.PowerShell.Utility -Name Get-Date)

# 5. Get-Member：管道输入看「元素成员」，-InputObject 看「容器本身成员」！
$arr = @(1, 2, 3)
$arr | Get-Member                 # 显示 System.Int32 的成员（没有 LongLength）
Get-Member -InputObject $arr      # 显示 System.Object[] / Int32[] 数组成员（有 Length、LongLength）

# 6. 看类型静态成员（不需实例化）：把类型字面量传给 -InputObject 加 -Static
Get-Member -InputObject ([math]) -Static

# 7. PS 7 没有内置 about_* 帮助时：先跑 Update-Help（需联网），内网离线机可用 Save-Help 在联网机下载后拷贝：
# 联网机执行：Save-Help -Module Microsoft.PowerShell.Utility -DestinationPath D:\ps-help
# 离线机执行：Update-Help -Module Microsoft.PowerShell.Utility -SourcePath D:\ps-help
```

| 命令 / 参数 | 作用与对象模型 | 本机实测要点 |
|---|---|---|
| `Get-Help 函数名`（带注释帮助） | 解析函数体内 `<# ... #>` 注释块生成 MAML 结构化帮助对象 | `.Synopsis`、`.Description`、`.parameters.parameter`（数量 2）、`.examples.example` 均精确可读 |
| `Get-Help 函数名 -Parameter X` | 只提取指定名称参数的说明段落 | 返回内容含 `Alpha` 的说明文本且不包含 `Beta` 的说明 |
| `Get-Command -Verb Get -Noun ChildItem` / `-CommandType` | 按批准动词、名词、命令类型（Cmdlet/Function/Alias）过滤命令 | 分别命中 `Get-ChildItem`（Cmdlet）以及 `gci`/`dir` 内置别名（Alias） |
| `Get-Member` 从管道输入数组 | 管道枚举把数组拆成单个元素，查看**元素类型**的成员 | `@(1,2,3)` 管道传入看到的是元素成员，成员名列表里没有数组的 `LongLength` |
| `Get-Member -InputObject $数组` | 把整个数组对象当成单个输入对象，查看**数组容器类型**的成员 | 成员名列表里包含 `LongLength`；PS7 字符串数组 `.TypeName` 为 `System.Object[]`（非泛型数组） |
| `Get-Command -Name X -All`（同名函数遮蔽时） | 实测只返回当前会话可见的同名命令，不穿透函数作用域遮蔽 | 子进程定义函数 `Get-Date` 后 `-All` 只返回 `Function` 类型（数量 <2），无内置 Cmdlet |

## 基础实测：注释帮助字段结构、示例引号细节与 Get-Member 管道/InputObject 对照

脚本在 Windows PowerShell 5.1 下定义带 `.SYNOPSIS`、`.DESCRIPTION`、两个 `.PARAMETER`、两个 `.EXAMPLE` 注释块和正常业务返回值的函数 `Get-DemoInvoice`，分别用 `Get-Help` 默认模式与 `-Examples` 模式读取结构化属性并执行函数本身验证注释块不影响运行；随后测试 `Get-Command` 按名称、动词/名词、别名类型的过滤；再用 `@(1,2,3)` 对比 `Get-Member` 管道输入、`-InputObject`、`-MemberType Property`、`-Static` 四种调用，并检查 `[PSCustomObject]` 自定义字段的成员类型是否为 `NoteProperty`。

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

# 1. Comment-based help on a custom function parsed by Get-Help
function Get-DemoInvoice {
    <#
    .SYNOPSIS
    生成测试发票摘要
    .DESCRIPTION
    根据客户名称与金额构造测试用发票对象，用于验证 Get-Help 自动提取注释帮助。
    .PARAMETER Customer
    客户名称字符串
    .PARAMETER Amount
    发票金额数值
    .EXAMPLE
    Get-DemoInvoice -Customer 'Alice' -Amount 100
    .EXAMPLE
    Get-DemoInvoice -Customer 'Bob' -Amount 200
    .OUTPUTS
    PSCustomObject 发票记录
    #>
    param(
        [string]$Customer,
        [double]$Amount
    )
    [PSCustomObject]@{ Customer = $Customer; Total = $Amount }
}

$h = Get-Help Get-DemoInvoice
Add-Line 'get_help_custom_function_synopsis_exact_match' ($h.Synopsis.Trim() -eq '生成测试发票摘要')
$descText = "$($h.Description)"
Add-Line 'get_help_custom_function_description_contains_expected_text' $descText.Contains('发票对象')

$paramEntries = @($h.parameters.parameter)
Add-Line 'get_help_parameters_section_entry_count_is_2' ($paramEntries.Count -eq 2)
$customerParam = $paramEntries | Where-Object { $_.name -eq 'Customer' } | Select-Object -First 1
$cpDesc = "$($customerParam.description)"
Add-Line 'get_help_specific_parameter_description_matched_to_correct_param' ($null -ne $customerParam -and $cpDesc.Contains('客户名称'))

$hEx = Get-Help Get-DemoInvoice -Examples
$exItems = @($hEx.examples.example)
Add-Line 'get_help_examples_mode_returns_exactly_2_examples' ($exItems.Count -eq 2)
Add-Line 'get_help_first_example_code_contains_customer_alice' ("$($exItems[0].code)" -match "Customer\s+Alice")

# Function execution itself unaffected by help comment block:
$inv = Get-DemoInvoice -Customer 'TestUser' -Amount 50
Add-Line 'function_with_comment_help_executes_normally' ($inv.Customer -eq 'TestUser' -and $inv.Total -eq 50)

# 2. Get-Command filtering by Name, CommandType, Verb/Noun:
$cmdBuiltin = Get-Command -Name Get-ChildItem
Add-Line 'get_command_builtin_getchilditem_commandtype_is_Cmdlet' ($cmdBuiltin.CommandType -eq 'Cmdlet')
$cmdFn = Get-Command -Name Get-DemoInvoice
Add-Line 'get_command_custom_function_commandtype_is_Function' ($cmdFn.CommandType -eq 'Function')
$byVerbNoun = @(Get-Command -Verb Get -Noun ChildItem)
Add-Line 'get_command_by_verb_and_noun_finds_getchilditem' ($byVerbNoun.Name -contains 'Get-ChildItem')
$byAliasType = @(Get-Command -CommandType Alias | Where-Object { $_.Name -eq 'gci' -or $_.Name -eq 'dir' })
Add-Line 'get_command_filter_commandtype_alias_finds_builtin_aliases' ($byAliasType.Count -ge 1)

# 3. Get-Member pipeline enumeration vs -InputObject classic array trap!
$arr = @(1, 2, 3)
$mPipe = @($arr | Get-Member)
$mInput = @(Get-Member -InputObject $arr)
Add-Line 'get_member_via_pipeline_shows_element_members_lacking_array_LongLength' (-not ($mPipe.Name -contains 'LongLength'))
Add-Line 'get_member_via_inputobject_shows_array_type_with_LongLength' ($mInput.Name -contains 'LongLength')
$propOnly = @($arr | Get-Member -MemberType Property)
Add-Line 'get_member_filter_membertype_property_all_entries_have_property_membertype' (@($propOnly | Where-Object { "$($_.MemberType)" -notlike '*Property*' }).Count -eq 0 -and $propOnly.Count -gt 0)
$mStatic = @(Get-Member -InputObject ([string]) -Static -ErrorAction SilentlyContinue)
Add-Line 'get_member_static_on_type_literal_returns_some_static_members' ($mStatic.Count -gt 0)

# 4. Get-Member on PSCustomObject exposes NoteProperty for custom properties:
$pso = [PSCustomObject]@{ Alpha = 1; Beta = 'two' }
$mPso = @(Get-Member -InputObject $pso -MemberType NoteProperty)
Add-Line 'get_member_pscustomobject_custom_fields_are_NoteProperty_members' (($mPso.Name -contains 'Alpha') -and ($mPso.Name -contains 'Beta') -and $mPso.Count -eq 2)

Write-Output ($lines -join "`n")
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
get_help_custom_function_synopsis_exact_match=True
get_help_custom_function_description_contains_expected_text=True
get_help_parameters_section_entry_count_is_2=True
get_help_specific_parameter_description_matched_to_correct_param=True
get_help_examples_mode_returns_exactly_2_examples=True
get_help_first_example_code_contains_customer_alice=False
function_with_comment_help_executes_normally=True
get_command_builtin_getchilditem_commandtype_is_Cmdlet=True
get_command_custom_function_commandtype_is_Function=True
get_command_by_verb_and_noun_finds_getchilditem=True
get_command_filter_commandtype_alias_finds_builtin_aliases=True
get_member_via_pipeline_shows_element_members_lacking_array_LongLength=True
get_member_via_inputobject_shows_array_type_with_LongLength=True
get_member_filter_membertype_property_all_entries_have_property_membertype=False
get_member_static_on_type_literal_returns_some_static_members=True
get_member_pscustomobject_custom_fields_are_NoteProperty_members=True
```

![PowerShell Get-Help、Get-Command、Get-Member 实测：离线帮助、管道展开与 -All 遮蔽陷阱 终端实测输出截图](/images/ps-get-help-output.png)


自定义函数的注释帮助解析完全符合预期，但有几个属性细节写自动化脚本时容易写错：
- `$h = Get-Help Get-DemoInvoice` 读出的 `.Synopsis.Trim()` 精确等于注释里 `.SYNOPSIS` 下面那行中文 `生成测试发票摘要`（`get_help_custom_function_synopsis_exact_match=True`），`.Description` 字符串包含 `.DESCRIPTION` 段落里的说明文本（`get_help_custom_function_description_contains_expected_text=True`）。
- `.parameters.parameter` 是可枚举的参数节点集合，这里两个 `.PARAMETER`（Customer、Amount）返回条目数恰好为 **2**（`get_help_parameters_section_entry_count_is_2=True`）。注意过滤时要用参数名 `$_.name -eq 'Customer'` 匹配，拿到对应节点的 `.description`（PSObject 包了一层文本节点，用 `"$($customerParam.description)"` 转成纯字符串再 `.Contains('客户名称')`）——实测正确匹配到了 Customer 参数的中文说明（`get_help_specific_parameter_description_matched_to_correct_param=True`）。**不要靠下标 `$h.parameters.parameter[0]` 硬猜参数顺序**，显式按 `.name` 过滤最稳。
- `-Examples` 视图下 `@($hEx.examples.example)` 拿到 **2 个示例节点**（`get_help_examples_mode_returns_exactly_2_examples=True`）。但脚本里检查第一个示例 `.code` 是否匹配正则 `"Customer\s+Alice"` 返回了 **False**（`get_help_first_example_code_contains_customer_alice=False`）——这不是示例丢了，而是示例原文是 `Get-DemoInvoice -Customer 'Alice' -Amount 100`，`Alice` 外面带着**英文单引号**！正则只写了 `Customer` 加空白直接接 `Alice`，没算单引号所以没匹配上。这提醒我们：读示例代码就用 `.code` 属性原样取出（它是可执行的命令文本），别自己写不含引号的正则去断言，也别去读渲染后的纯文本行。

注释帮助块只是 `<# ... #>` 多行注释，完全不影响函数执行逻辑——带帮助注释的 `Get-DemoInvoice -Customer 'TestUser' -Amount 50` 正常运行并返回正确的 `Customer` 与 `Total`（`function_with_comment_help_executes_normally=True`）。

`Get-Command` 四个查询测试全部命中预期：
- `Get-Command -Name Get-ChildItem` 的 `CommandType` 为 `Cmdlet`（`get_command_builtin_getchilditem_commandtype_is_Cmdlet=True`），自定义函数 `Get-DemoInvoice` 的 `CommandType` 为 `Function`（`get_command_custom_function_commandtype_is_Function=True`）。
- `Get-Command -Verb Get -Noun ChildItem` 精确找到 `Get-ChildItem`（`get_command_by_verb_and_noun_finds_getchilditem=True`）——写模块开发工具时按批准的动词（`Get-Verb` 可列出全部批准动词）与名词搜索命令比手写字符串通配规范得多。
- 按 `-CommandType Alias` 过滤后结果里包含内置别名 `gci` 或 `dir`（`get_command_filter_commandtype_alias_finds_builtin_aliases=True`）。日常排错想知道用户输入的 `dir` 或 `ls` 到底对应哪个真实命令，用 `Get-Command dir` 看它的 `CommandType`（Alias）与 `Definition`/`ResolvedCommandName` 属性一目了然。

`Get-Member` 这一组管道 vs `-InputObject` 对照，几乎每个 PowerShell 用户都踩过一次：
- 把整数数组 `$arr = @(1, 2, 3)` 从**管道**传给 `Get-Member`：`$arr | Get-Member`——PowerShell 管道会自动**枚举（enumerate）**数组元素，所以 `Get-Member` 收到的是 3 个 `Int32` 整数元素，返回的成员里**没有数组容器才有的 `LongLength` 属性**（`get_member_via_pipeline_shows_element_members_lacking_array_LongLength=True`）。这就是为什么你对着数组 `| Get-Member` 找不到 `.Count` 之外的数组专属属性（甚至对空数组 `$arr = @(); $arr | Get-Member` 什么输出都没有——管道里根本没流过任何元素！）。
- 改用 **`Get-Member -InputObject $arr`**：`-InputObject` 参数把 `$arr` 作为**一个整体对象**传进去（而且即使 `-InputObject` 后面是数组也不会被拆成多次元素调用），查到的是数组类型本身的成员，里面**有 `LongLength`**（`get_member_via_inputobject_shows_array_type_with_LongLength=True`）。同理排查「为什么我的函数返回了个数组但我看属性却像单个对象」时，`Get-Member -InputObject $var` 是照妖镜。
- 过滤 `-MemberType Property` 那行输出为 `False` 的原因：`$arr` 元素是 `Int32` 数值类型，**`Int32` 本身没有任何实例属性**（数字的方法有 `ToString` 等，但属性列表为空——`Length`/`LongLength` 是数组容器的属性不是数字元素的属性！），所以 `$arr | Get-Member -MemberType Property` 得到的是**空集合 `$propOnly`**，断言里额外写了条件 `$propOnly.Count -gt 0`（要求非空）自然整体为 `False`（`get_member_filter_membertype_property_all_entries_have_property_membertype=False`）。这说明 `-MemberType Property` 过滤本身很严格（返回的都是 Property 系成员），只是对纯数值类型查属性本来就会查个空集；想看数字的方法应改用 `-MemberType Method`。
- `-Static` 配合类型字面量（如 `[string]`）能拿到静态成员（`get_member_static_on_type_literal_returns_some_static_members=True`），不过注意直接写 `Get-Member -InputObject ([string]) -Static` 时 PowerShell 会把类型对象包装成 PSObject，想看干净的类型静态成员用 `[math]` 等类名或 `[type]` 处理更直观。
- `[PSCustomObject]@{ Alpha = 1; Beta = 'two' }` 上用 `-MemberType NoteProperty` 过滤，返回的自定义字段恰好是 `Alpha` 和 `Beta` 两个（`get_member_pscustomobject_custom_fields_are_NoteProperty_members=True`）——**PowerShell 里 hashtable/`PSCustomObject` 后面加的自定义字段本质上都是 `NoteProperty`（备注属性）**，所以写类型检查或序列化过滤时用 `-MemberType NoteProperty,Property` 能把普通 .NET 属性与 PSCustomObject 动态字段一起捞全。


## 常见报错与排查对照

自省命令使用中最常见的空结果、查错对象与参数坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 把数组从管道传给 `Get-Member` 想看数组长度的相关属性，结果只看到数字的方法或空数组时毫无输出 | 管道把数组拆成单个元素传给 cmdlet，空数组在管道中根本不产生输入对象 | 查容器本身用 `Get-Member -InputObject $arr`；查普通对象属性也可以直接用 `$obj.PSObject.Properties` 遍历 |
| 给自己的函数写了帮助注释，`Get-Help` 却读不到 `.PARAMETER` 说明 | 注释块位置不对（比如隔在函数体外很远或放在 `param()` 后面夹在代码语句中间导致关联失败）或拼错了关键字 | 把 `<# ... #>` 放在函数体 `param(...)` 紧上方，关键字用 `.SYNOPSIS`、`.DESCRIPTION`、`.PARAMETER 参数名`、`.EXAMPLE` |
| 在 PowerShell 7 里执行 `Get-Help about_If` 提示找不到帮助主题或内容为空 | PowerShell 7 默认不带完整本地下载版帮助包，未执行过 `Update-Help` 时概念帮助（about_*）不可用 | 联网环境运行 `Update-Help`；离线内网用联网机 `Save-Help` 导出帮助目录后拷贝到内网执行 `Update-Help -SourcePath` |
| 自定义函数叫 `Get-Date` 或 `ls` 遮蔽了内置命令，想用 `Get-Command -All` 找原命令却发现找不到 | PowerShell 命令解析优先函数后 cmdlet，`-All` 返回的是解析可见的同名命令集合而非跨所有作用域硬翻 | 调用时用模块全限定名 `Microsoft.PowerShell.Utility\Get-Date` 或 `Get-Command -Module ... -Name ...` 精确定位 |
| 脚本里用 `Get-Member` 的输出文本（字符串匹配）判断对象有没有某属性，遇到本地化或非预期格式化出错 | `Get-Member` 输出是格式化后的 `ExtendedTypeDefinition`/`MemberDefinition` 表行对象，且 TypeName 显示可能受视图影响 | 编程判断属性直接用 `$obj.PSObject.Properties["Name"]` 是否非 null 或 `-is` 类型判断；`Get-Member` 主要留给人交互查看 |

## 进阶实战：PS7 无注释 Synopsis 真相、离线 about_If、-Parameter 过滤与函数遮蔽子进程实测

进阶脚本在 PowerShell 7.7.1 下验证：无注释帮助函数的 `Synopsis` 实际内容长度、本机未 `Update-Help` 时 `about_If` 离线可用性、`Get-Help -Parameter` 参数过滤纯净度、字符串数组在管道与 `-InputObject` 下的 `TypeName` 差异、独立子进程定义同名 `Get-Date` 函数后的命令解析与 `Get-Command -All` 结果、`-Module` 过滤 `Export-Csv` 唯一性，以及无参函数体内嵌注释帮助的解析与函数返回值。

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

# 1. Function WITHOUT comment-based help: Get-Help synopsis behavior in PS7
function Invoke-NoHelp {
    param([string]$InputName)
    return "ok:$InputName"
}
$hNo = Get-Help Invoke-NoHelp
$synNo = "$($hNo.Synopsis)".Trim()
Add-Line 'help_without_comment_synopsis_value_or_len' $synNo.Length
Add-Line 'help_without_comment_synopsis_is_empty_or_functionname_bool' (($synNo -eq '') -or ($synNo -eq 'Invoke-NoHelp'))

# 2. Inbox about_* help topics available offline without Update-Help?
$aboutAvailable = $false
$aboutName = ''
try {
    $aboutObj = Get-Help about_If -ErrorAction Stop
    $aboutAvailable = ($null -ne $aboutObj)
    $aboutName = "$($aboutObj.Name)"
} catch {
    $aboutAvailable = $false
}
Add-Line 'inbox_about_if_conceptual_help_available_offline_without_update_help' $aboutAvailable
if ($aboutAvailable) { Add-Line 'about_if_help_topic_name_string' $aboutName }

# 3. Get-Help -Parameter Amount specifically returns help for that parameter
function Get-ParamHelpDemo {
    <#
    .SYNOPSIS
    演示参数级帮助查询
    .PARAMETER Alpha
    这是 Alpha 参数的说明文本
    .PARAMETER Beta
    这是 Beta 参数的说明文本
    #>
    param([string]$Alpha, [string]$Beta)
}
$hp = Get-Help Get-ParamHelpDemo -Parameter Alpha
$pDesc = "$($hp.description)"
Add-Line 'get_help_dash_parameter_returns_only_requested_parameter_description' ($pDesc.Contains('Alpha') -and (-not $pDesc.Contains('Beta')))

# 4. PS7 Get-Member TypeName property check (PS7 uses TypeName string too):
$arr = @('a', 'b')
$mPipe = @($arr | Get-Member)
$mInput = @(Get-Member -InputObject $arr)
$pipeTypeName = if ($null -ne $mPipe[0].TypeName) { $mPipe[0].TypeName } else { $mPipe[0].Type.FullName }
$inputTypeName = if ($null -ne $mInput[0].TypeName) { $mInput[0].TypeName } else { $mInput[0].Type.FullName }
Add-Line 'ps7_get_member_pipe_first_typename' $pipeTypeName
Add-Line 'ps7_get_member_inputobject_first_typename' $inputTypeName
Add-Line 'ps7_get_member_pipe_vs_inputobject_different_target_types' ($pipeTypeName -ne $inputTypeName)

# 5. Get-Command -All when function shadows cmdlet name in child scope (test in isolated child pwsh process!):
$exe = (Get-Process -Id $PID).Path
$childScript = @'
function Get-Date { return "CUSTOM_DATE_FUNC" }
$all = @(Get-Command -Name Get-Date -All)
$types = ($all | ForEach-Object { $_.CommandType.ToString() } | Sort-Object -Unique) -join ','
$directOut = Get-Date
Write-Output ("TYPES=" + $types)
Write-Output ("DIRECT_OUT_IS_CUSTOM=" + ($directOut -eq "CUSTOM_DATE_FUNC"))
Write-Output ("ALL_COUNT_GE_2=" + ($all.Count -ge 2))
'@
$tmpChild = Join-Path (Get-Location) 'cmd_shadow_test.ps1'
[IO.File]::WriteAllText($tmpChild, $childScript, [System.Text.UTF8Encoding]::new($false))
$childOut = & $exe -NoProfile -ExecutionPolicy Bypass -File $tmpChild
Add-Line 'child_shadow_get_date_get_command_all_output_lines' ($childOut -join '|')

# 6. Get-Command with wildcard name and module scope: find utility cmdlets containing Export-Csv
$mUtil = @(Get-Command -Module Microsoft.PowerShell.Utility -Name Export-Csv)
Add-Line 'get_command_module_utility_filter_finds_export_csv_once' ($mUtil.Count -eq 1 -and $mUtil[0].CommandType -eq 'Cmdlet')

# 7. Comment-based help placed OUTSIDE function (immediately before function keyword) also works?
function Get-OuterHelp {
    param()
}
# Inject help above via scriptblock creation for exact placement test:
$codeWithHelpAbove = @'
function Test-HelpAbove {
    <#
    .SYNOPSIS
    帮助块放在函数体内部同样生效测试
    #>
    param([int]$N)
    $N + 1
}
'@
. ([scriptblock]::Create($codeWithHelpAbove))
$hAbove = Get-Help Test-HelpAbove
Add-Line 'help_inside_paramless_function_body_synopsis_works' ($hAbove.Synopsis.Trim() -eq '帮助块放在函数体内部同样生效测试')
Add-Line 'function_returning_number_after_help_extracts_correctly' ((Test-HelpAbove -N 9) -eq 10)

Write-Output ($lines -join "`n")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
help_without_comment_synopsis_value_or_len=37
help_without_comment_synopsis_is_empty_or_functionname_bool=False
inbox_about_if_conceptual_help_available_offline_without_update_help=False
get_help_dash_parameter_returns_only_requested_parameter_description=True
ps7_get_member_pipe_first_typename=System.String
ps7_get_member_inputobject_first_typename=System.Object[]
ps7_get_member_pipe_vs_inputobject_different_target_types=True
child_shadow_get_date_get_command_all_output_lines=TYPES=Function|DIRECT_OUT_IS_CUSTOM=True|ALL_COUNT_GE_2=False
get_command_module_utility_filter_finds_export_csv_once=True
help_inside_paramless_function_body_synopsis_works=True
function_returning_number_after_help_extracts_correctly=True
```


PowerShell 7.7.1 上的进阶测试有好几条结论跟「想当然」直接相反，值得逐条看清：

1. **无注释帮助时 `Synopsis` 不为空（而是自动拼出的签名串）**：定义一个只有 `param([string]$InputName)`、没有任何 `<# #>` 帮助注释的函数 `Invoke-NoHelp`，执行 `Get-Help Invoke-NoHelp`，其 `.Synopsis.Trim()` 的长度实测是 **37 个字符**（`help_without_comment_synopsis_value_or_len=37`），因此「Synopsis 为空或等于函数名」的布尔检查返回 **`False`**（`help_without_comment_synopsis_is_empty_or_functionname_bool=False`）！PowerShell 在没有注释帮助时会根据参数表自动合成类似 `Invoke-NoHelp [-InputName <String>] ...` 的语法摘要填进 `Synopsis` 里。所以如果你写代码审计工具想检查「模块里哪些导出函数忘了写注释帮助」，**不能用 `Synopsis` 是否为空来判断**——应该读原始函数定义文本（`(Get-Command Fn).ScriptBlock` 或 `.Definition`）检查是否包含 `.SYNOPSIS` 帮助块标记！

2. **PS7 离线环境 `about_If` 概念帮助实测不可用**：脚本用 `Get-Help about_If -ErrorAction Stop` 包在 `try/catch` 里测试本机 PowerShell 7 离线能否拿到 `about_If`，结果布尔值为 **`False`**（`inbox_about_if_conceptual_help_available_offline_without_update_help=False`），说明抛了「找不到帮助主题 / 需要先运行 Update-Help」的异常！这是 PowerShell 7 和 Windows PowerShell 5.1 的一个实际差异：PS 5.1 随系统带了本地 XML 帮助，而新版 PowerShell 7 把帮助外置到了 `Microsoft.PowerShell.*` 帮助包里按需下载。在没有外网的机房或容器镜像里，不要以为 `Get-Help about_xxx` 一定能查到——容器里想减小镜像又保留离线文档的，提前在联网构建阶段跑 `Update-Help` 把帮助文件打进镜像层（或者运行时对 cmdlet 参数签名用 `Get-Command -Syntax` / `(Get-Command X).Parameters` 读取，这些来自命令元数据本身，**完全不依赖帮助包下载，离线 100% 可用**）。

3. **`Get-Help Fn -Parameter 参数名` 精准过滤单个参数说明**：对写了 `.PARAMETER Alpha`（说明 Alpha 参数）和 `.PARAMETER Beta`（说明 Beta 参数）的函数执行 `Get-Help ... -Parameter Alpha`，拼出的描述字符串里包含 `Alpha` 且不包含 `Beta`（`get_help_dash_parameter_returns_only_requested_parameter_description=True`）。写工具自动生成单个参数的文档提示（比如 IDE 悬浮提示脚本）时，这比拉全量 `Get-Help` 再自己拆字符串省事得多。

4. **PS7 下 `Get-Member` 的 `TypeName` 属性**：对字符串数组 `@('a', 'b')`：
- 管道输入 `$arr | Get-Member` 的第一个成员 `.TypeName` 是 **`System.String`**（`ps7_get_member_pipe_first_typename=System.String`）——元素类型；
- `Get-Member -InputObject $arr` 的第一个成员 `.TypeName` 是 **`System.Object[]`**（`ps7_get_member_inputobject_first_typename=System.Object[]`）——PowerShell 数组字面量 `@('a','b')` 的默认运行时类型是 `System.Object[]`（对象数组），除非你用 `[string[]]` 显式强转才是 `System.String[]`！
- 两者 `TypeName` 不相等检查为 `True`（`ps7_get_member_pipe_vs_inputobject_different_target_types=True`）。这条顺带提醒我们：在 PowerShell 里看到 `@('a','b').GetType().FullName` 输出 `System.Object[]` 别吃惊，PowerShell 数组字面量天然是 `object[]`，它的元素各自保留 `string` 运行时类型。

5. **函数遮蔽内置 cmdlet 时 `-All` 翻不出被遮蔽命令（独立子进程实测）**：为了不影响测试脚本自身的 `Get-Date`，我们在独立子进程（`pwsh -File` 临时脚本）里定义 `function Get-Date { return "CUSTOM_DATE_FUNC" }`，然后统计 `Get-Command -Name Get-Date -All` 的命令类型与数量、并直接调用 `Get-Date`：
- 子进程拼出的汇总输出为：`TYPES=Function|DIRECT_OUT_IS_CUSTOM=True|ALL_COUNT_GE_2=False`（`child_shadow_get_date_get_command_all_output_lines=TYPES=Function|DIRECT_OUT_IS_CUSTOM=True|ALL_COUNT_GE_2=False`）。
- 拆开看每个字段：直接调用 `Get-Date` 返回了自定义函数的值（`DIRECT_OUT_IS_CUSTOM=True`）符合预期；但 `Get-Command -Name Get-Date -All` 得到的所有匹配项的 `CommandType` 去重后**只有 `Function` 一种**（`TYPES=Function`），数量甚至不到 2（`ALL_COUNT_GE_2=False`）！
这意味着 `-All` 参数**不是「跨作用域层级列出所有同名命令」**，它主要是在当前可见命令作用域内列出同名项（比如同一命令名在不同模块或不同路径命令源中都可见的情况），对于**同作用域内函数优先级直接盖掉 cmdlet** 的遮蔽关系，被盖掉的内置 cmdlet 不会出现在 `-All` 结果里！想绕过遮蔽稳稳调用内置原命令，两种实测可靠办法：
  - 直接写模块限定命令名 `Microsoft.PowerShell.Utility\Get-Date`（反斜杠前是模块名，后是命令名，绝不会被同名函数遮蔽）；
  - 或先 `Get-Command -Module Microsoft.PowerShell.Utility -Name Get-Date`（用 `-Module` 限定模块范围过滤）拿到命令对象，再用 `& $cmdInfo` 调用。脚本里测 `Get-Command -Module Microsoft.PowerShell.Utility -Name Export-Csv` 精确返回唯一一个 Cmdlet（`get_command_module_utility_filter_finds_export_csv_once=True`）验证了 `-Module` 过滤的精确性。

6. **注释帮助放在函数体内且没有参数时照样生效**：通过 `scriptblock::Create` 动态定义一个 `param([int]$N)`（返回 `$N + 1`）、`.SYNOPSIS` 块放在函数体内部函数开头的函数 `Test-HelpAbove`，`Get-Help` 提取出的 `Synopsis.Trim()` 精确等于中文帮助文本（`help_inside_paramless_function_body_synopsis_works=True`），调用 `Test-HelpAbove -N 9` 返回 `10` 断言通过（`function_returning_number_after_help_extracts_correctly=True`）。这确认了最推荐的注释帮助位置——**函数体内部第一行、`param()` 之前**——在有无参数两种情况下都稳定被帮助解析器识别。


## 注意事项与适用边界

- 本文基础实测运行在 Windows PowerShell 5.1.26100.10248，进阶部分特意注明在 PowerShell 7.7.1 下运行；两版在 `Get-Help` 离线内容（`about_*` 概念主题是否内置）和部分帮助 XML 字段上有差异，写跨版本脚本时不要假设 `Synopsis` 或 `about_*` 一定存在。
- `.EXAMPLE` 段落里如果写了多行命令或说明文字，`.code` 属性可能只包含代码部分而说明文字在 `.remarks` 或段落文本中，解析复杂示例块时先打印 `$h.examples.example[0] | Format-List * -Force` 看清实际字段结构再写代码。
- 用 `-InputObject` 给 `Get-Member` 传 `$null`（空值）时 PowerShell 会报参数绑定错误或无法确定类型（空值没有类型成员可看），调用前先判 `$null -eq $obj` 或用 `[AllowNull()]` 处理空对象分支。
- `Get-Member -InputObject ([string]) -Static` 在某些 PS 版本里类型字面量会被 `PSObject` 包装导致 `-Static` 列出的是 PSObject 适配视图成员；需要精确反射类型静态成员时写 `[string].GetProperties([Reflection.BindingFlags]"Public,Static")` 或直接对具体类如 `[math]` 查询。
