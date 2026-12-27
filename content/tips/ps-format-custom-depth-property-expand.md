---
title: Format-Custom 格式化对象本质、Depth 与 Expand 实测
slug: ps-format-custom-depth-property-expand
summary: Format-Custom 产出格式化指令对象而非字符串，需接 Out-String 并定宽。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-08-29'
publishedAt: '2026-08-29'
tags:
- powershell
- format-custom
- out-string
- pscustomobject
- windows
---

Format-Custom 在管道里输出的不是字符串而是五个格式化指令对象，只有经过 Out-String 或主机宿主渲染后才变成可见文本，理解这一点并掌握它的 Depth、Expand 与 Property 参数边界，才能避免把业务数据管道和屏幕排版管道混为一谈。

PowerShell 的格式化子系统有一个最常踩、也最反直觉的设计：所有 `Format-*` cmdlet 的职责都是「生成告诉宿主怎么画的排版指令」，而不是「把对象转换成字符串返回」。本篇全程使用纯内存的 `PSCustomObject` 和 `Out-String` 在 Windows PowerShell 5.1 上做实测，样本对象为包含字符串、整数和一层嵌套对象的 `$obj`（`Name` 为 `'alpha'`、`Num` 为 42、`Nested` 内含 `X` 为 7 与 `Y` 为 8）。当你直接收集 `@($obj | Format-Custom)` 时，拿到的是一个 `Object[]` 数组，里面恰好有 5 个对象，按顺序的类型短名依次是 `FormatStartData`、`GroupStartData`、`FormatEntryData`、`GroupEndData`、`FormatEndData`，其中没有任何一个元素是 `[string]`。它们的完整命名空间都在 `Microsoft.PowerShell.Commands.Internal.Format` 下，`FormatEntryData` 上的公开属性是 `formatEntryInfo`、`outOfBand`、`writeStream` 这类排版描述字段，而不是你的业务属性 `Name` 或 `Num`。

如果你在格式化之后继续当数据处理，就会立刻踩到所谓的「格式化左置陷阱」：例如先 `Format-Custom` 再接 `Where-Object` 按属性筛选、调用 `ConvertTo-Json` 导出、或者对变量直接当字符串处理，操作对象已经变成了排版指令而不是业务对象。正确的分工非常清晰：筛选与重组业务数据用 `Select-Object`（实测 `@($obj | Select-Object -Property Name)` 仍返回一个属性数为 1、`GetType().Name` 为 `PSCustomObject` 的业务对象），而 `Format-Custom` 只放在管道最末端，后面需要字符串就显式接 `Out-String -Width 200`。对样本 `$obj` 加 `Out-String -Width 200` 后得到单个字符串对象，长度精确为 143 字符；按换行拆分、剔除空白行并对每行做 `.Trim()` 后共 11 个非空行，依次是类名头 `class PSCustomObject`、花括号块、属性名与值用等号连接的「名称 = 值」行，以及嵌套对象再展开一层的类块。

本篇参数实测还有三个值得写进团队规范的事实。第一，`-Depth` 的合法最小值由 `ValidateRange` 约束为 1（最大 2147483647），传 0 或负数都会报参数验证错误；而且 `-Depth` 并不是越大输出就一定越长，更反直觉的是默认不传 `-Depth` 并不等于固定深度 1——在只有一层标量嵌套的浅对象上默认值恰好与 `-Depth 1` 都是 143 字符，但在五层嵌套对象上默认输出长度 466 与传入 `Int32.MaxValue` 完全一致，说明默认行为是不限制递归展开深度直到叶子。第二，`-Expand` 的合法值严格受 `ValidateSet` 限制为 `CoreOnly`、`EnumOnly`、`Both` 三个，但对本文普通对象、枚举属性对象和数组属性对象实测三档输出全部相同，非法值才会在参数绑定阶段报验证异常。第三，`-View` 找不到视图、参数名不存在、参数值非法会抛出三种互不相同的 FQID 首段，而 `Out-String` 不显式传 `-Width` 时折行宽度依赖宿主窗口宽度，写自动化断言时务必显式指定宽度。

## 操作与核心参数

下面这段核心代码在 Windows PowerShell 5.1 中纯内存运行，先直接收集 `Format-Custom` 的管道输出证明元素个数为 5 且没有任何字符串元素，再用 `Out-String` 落地文本并检查长度 143 与 `-Property Name` 筛选后的长度 52 及子串包含关系。

代码随后验证浅层 `-Depth 1` 与默认输出相等、`-Depth 0` 的验证 FQID、`-Expand` 三档合法值长度与非法值 FQID、无效 `-View` 的 `FormatViewNotFound`，最后对比 120 字符长值在宽度 40 与 200 下的非空行数 7 与 4。全程输出 10 行固定纯 ASCII 结果。

```powershell
$ErrorActionPreference = 'Stop'

function Get-CleanLineCount {
    param([string]$Text)
    return @($Text -split '\r?\n' | Where-Object { $_.Trim().Length -gt 0 }).Count
}

$obj = [pscustomobject]@{ Name = 'alpha'; Num = 42; Nested = [pscustomobject]@{ X = 7; Y = 8 } }
$fo = @($obj | Format-Custom)
$tNames = ($fo | ForEach-Object { $_.GetType().Name }) -join ','
$sDef = $obj | Format-Custom | Out-String -Width 200
$sP1 = $obj | Format-Custom -Property Name | Out-String -Width 200
$sD1 = $obj | Format-Custom -Depth 1 | Out-String -Width 200

$fqD0 = 'NONE'
try { $null = ($obj | Format-Custom -Depth 0 -ErrorAction Stop | Out-String -Width 200) } catch { $fqD0 = ($_.FullyQualifiedErrorId -split ',')[0] }

$lenEnum = ($obj | Format-Custom -Expand EnumOnly | Out-String -Width 200).Length
$lenCore = ($obj | Format-Custom -Expand CoreOnly | Out-String -Width 200).Length
$lenBoth = ($obj | Format-Custom -Expand Both | Out-String -Width 200).Length

$fqExp = 'NONE'; $exExp = 'NONE'
try { $null = ($obj | Format-Custom -Expand BadVal -ErrorAction Stop | Out-String -Width 200) } catch { $fqExp = ($_.FullyQualifiedErrorId -split ',')[0]; $exExp = $_.Exception.GetType().Name }

$fqView = 'NONE'
try { $null = ($obj | Format-Custom -View dt_no_such_view_zz99 -ErrorAction Stop | Out-String -Width 200) } catch { $fqView = ($_.FullyQualifiedErrorId -split ',')[0] }

$longObj = [pscustomobject]@{ Blob = ('x' * 120) }
$nNarrow = Get-CleanLineCount ($longObj | Format-Custom | Out-String -Width 40)
$nWide = Get-CleanLineCount ($longObj | Format-Custom | Out-String -Width 200)

[Console]::Out.WriteLine('format_obj_count=' + $fo.Count + ' any_string=' + (@($fo | Where-Object { $_ -is [string] }).Count -gt 0))
[Console]::Out.WriteLine('types=' + $tNames)
[Console]::Out.WriteLine('out_string_len=' + $sDef.Length + ' is_string=' + ($sDef -is [string]))
[Console]::Out.WriteLine('property_name_len=' + $sP1.Length + ' has_alpha=' + $sP1.Contains('alpha') + ' has_42=' + $sP1.Contains('42'))
[Console]::Out.WriteLine('shallow_depth1_eq_default=' + ($sD1 -ceq $sDef) + ' depth1_len=' + $sD1.Length)
[Console]::Out.WriteLine('depth0_fqid=' + $fqD0)
[Console]::Out.WriteLine('expand_valid_lens=' + $lenEnum + ',' + $lenCore + ',' + $lenBoth)
[Console]::Out.WriteLine('expand_bad=' + $fqExp + ' ex=' + $exExp)
[Console]::Out.WriteLine('bad_view_fqid=' + $fqView)
[Console]::Out.WriteLine('width40_lines=' + $nNarrow + ' width200_lines=' + $nWide)
exit 0
```

| PowerShell 5.1 本机实测行为 | 作用与元数据约束 | PowerShell 5.1 本机实测行为 |
|---|---|---|
| `Property` | 字符串数组筛选显示属性，无 `ValidateSet` 限制，接受任意属性名 | 对样本传单个 `Name` 后输出长度 52，含 `alpha` 且不含 `42`、`Nested` 和 `Num` 标签 |
| `Depth` | 控制嵌套对象展开深度，`ValidateRange` 最小 1、最大 2147483647 | 传 0 或负数触发参数验证异常；浅样本 1、2、3、5 档均长 143；深样本按层级递增后饱和 |
| `Expand` | 自定义视图展开方式，ValidateSet 精确为 `CoreOnly,EnumOnly,Both` | 三档对本文普通、枚举属性、数组属性样本均执行成功且输出长度一致；非法值报参数验证异常 |
| `View` | 按名称选择自定义格式化视图，普通字符串参数无 ValidateSet | 传不存在的视图名时参数绑定能通过，格式化引擎报 FQID 首段 `FormatViewNotFound` |
| `GroupBy` 与 `Force` | 按属性分组输出；`Force` 用于覆盖部分视图限制等场景 | 样本按 `Name` 分组后输出长度为 162 且仍包含类名文本；自有参数共 9 个 |
| `Out-String -Width` | 把格式化指令对象渲染成 `System.String` 的关键配套命令 | 120 字符属性值在宽度 40 下折成 7 个非空行、在宽度 200 下为 4 行且长串不断裂 |
| `Select-Object`（对比项） | 数据管道阶段筛选与投影属性，返回业务数据对象而非排版指令 | 传 `Name` 后得到单个 `PSCustomObject` 且属性数为 1，适合放在 `Format-*` 之前 |

## 在 CI 日志与快照测试中稳定导出嵌套对象文本

想象你在维护一条 Windows CI 流水线，需要把部署前生成的配置检查对象（比如服务名、重试次数、嵌套的超时与限流子配置）导出成文本写进构建日志或文件快照，方便失败时直接对比差异。新手最自然的写法是把 `Format-Custom` 的输出赋给 `$text` 然后直接调用 `$text.Contains('timeout')` 或把 `$text` 传给 `Set-Content`，结果不是得到预期文本而是发现管道里流过的全是 `FormatStartData` 之类的内部类型——在主机控制台交互运行时屏幕明明显示得好好的，一改成变量赋值或字符串处理就全乱套。根本原因就是主机宿主在背后默默帮你把格式化指令渲染成了文本，而你的脚本接管管道后，主机不再替你完成这一步。

正确的流水线写法是把「业务数据筛选 → 格式化指令生成 → 字符串落地」三段严格按顺序串起来，并且每一步显式固定参数。例如你只想在快照里保留服务名和关键数值字段，应该先用 `Select-Object` 指定 `ServiceName` 与 `Retries` 把业务对象裁成干净的投影（这样下游拿到的仍然是属性齐全的业务对象，可以继续做断言），再在这条精简后的对象流上调用 `Format-Custom` 并加 `-ErrorAction Stop`，最后显式接 `Out-String -Width 200`（或者更宽的 300）。为什么一定要加 `-Width`？本机实测把 120 个连续 `x` 字符放进单个 `Blob` 属性后，宽度 40 会把这一长串值拆成 7 个非空行，而宽度 200 只有 4 个非空行，且宽度 200 下完整的 120 字符连续子串原样保留、宽度 40 下连续子串被换行截断。不显式传宽度时 `Out-String` 默认宽度依赖当前宿主缓冲区宽度（本机非交互环境实测落到 5 行），换到窗口更窄的构建代理节点上折行数就会悄悄变化，基于字符串包含或快照比对的测试随之出现跨机器抖动。

当你把导出结果写进自动化断言时，建议不要拿整段原始字符串直接跟带换行符的字面量硬比——`Out-String` 结果末尾自带换行符，且不同层级缩进空格容易因编辑器配置被改动。本文测试脚本采用的做法既简单又稳健：先确认返回值是字符串，再按正则换行 `'\r?\n'` 拆分，过滤掉 `.Trim().Length` 为 0 的空白行，对剩余每行调用 `.Trim()` 去掉首尾缩进空格，最后得到确定顺序的非空内容行数组（本机样本为 11 行）逐行比对。业务报错排查时同样按阶段抓固定标识：在调用处统一加 `-ErrorAction Stop` 并用 `try/catch` 包住，在 `catch` 块里只读取 `$_.FullyQualifiedErrorId` 按逗号拆分的第一段和 `$_.Exception.GetType().Name`，绝不把本地化语言的 `.Message` 写进跨机器断言——本文在跨语言区域设置差异下都能稳定断言 `ParameterArgumentValidationError`、`NamedParameterNotFound` 与 `FormatViewNotFound` 这三个纯 ASCII 标识。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'

function Get-CleanLines {
    param([string]$Text)
    return @($Text -split '\r?\n' | Where-Object { $_.Trim().Length -gt 0 } | ForEach-Object { $_.Trim() })
}

$obj = [pscustomobject]@{ Name = 'alpha'; Num = 42; Nested = [pscustomobject]@{ X = 7; Y = 8 } }
$cmd = Get-Command Format-Custom
$results = @()

$ok1 = $false
try {
    $ownNames = @('Property', 'Depth', 'GroupBy', 'View', 'ShowError', 'DisplayError', 'Force', 'Expand', 'InputObject')
    $allPresent = $true
    foreach ($n in $ownNames) {
        if (-not $cmd.Parameters.ContainsKey($n)) { $allPresent = $false }
    }
    $sortedJoin = (($ownNames | Sort-Object) -join ',')
    $ok1 = (@($cmd.ParameterSets).Count -eq 1) -and ($cmd.ParameterSets[0].Name -eq '__AllParameterSets') -and $allPresent -and ($sortedJoin -eq 'Depth,DisplayError,Expand,Force,GroupBy,InputObject,Property,ShowError,View')
} catch { $ok1 = $false }
$results += ('param_set_and_own_params=' + $(if ($ok1) { 'true' } else { 'false' }))

$ok2 = $false
try {
    $expAttr = @($cmd.Parameters['Expand'].Attributes | Where-Object { $_ -is [System.Management.Automation.ValidateSetAttribute] })[0]
    $propVs = @($cmd.Parameters['Property'].Attributes | Where-Object { $_ -is [System.Management.Automation.ValidateSetAttribute] })
    $ok2 = ($null -ne $expAttr) -and (($expAttr.ValidValues -join ',') -eq 'CoreOnly,EnumOnly,Both') -and ($propVs.Count -eq 0)
} catch { $ok2 = $false }
$results += ('expand_validateset_and_property_free=' + $(if ($ok2) { 'true' } else { 'false' }))

$ok3 = $false
try {
    $fo = @($obj | Format-Custom)
    $typeNames = ($fo | ForEach-Object { $_.GetType().Name }) -join ','
    $strCount = @($fo | Where-Object { $_ -is [string] }).Count
    $ok3 = ($fo.GetType().Name -eq 'Object[]') -and ($fo.Count -eq 5) -and ($typeNames -eq 'FormatStartData,GroupStartData,FormatEntryData,GroupEndData,FormatEndData') -and ($strCount -eq 0) -and ($fo[2].GetType().FullName -eq 'Microsoft.PowerShell.Commands.Internal.Format.FormatEntryData')
} catch { $ok3 = $false }
$results += ('format_output_not_strings=' + $(if ($ok3) { 'true' } else { 'false' }))

$ok4 = $false
try {
    $sDef = $obj | Format-Custom | Out-String -Width 200
    $ls = @(Get-CleanLines $sDef)
    $expectJoin = 'class PSCustomObject|{|Name = alpha|Num = 42|Nested =|class PSCustomObject|{|X = 7|Y = 8|}|}'
    $ok4 = ($sDef -is [string]) -and ($sDef.Length -eq 143) -and ($ls.Count -eq 11) -and (($ls -join '|') -eq $expectJoin)
} catch { $ok4 = $false }
$results += ('out_string_default_lines_exact=' + $(if ($ok4) { 'true' } else { 'false' }))

$ok5 = $false
try {
    $sP1 = $obj | Format-Custom -Property Name | Out-String -Width 200
    $lsP1 = @(Get-CleanLines $sP1)
    $ok5 = ($sP1 -is [string]) -and ($sP1.Length -eq 52) -and $sP1.Contains('alpha') -and (-not $sP1.Contains('42')) -and (-not $sP1.Contains('Nested')) -and (-not $sP1.Contains('Num')) -and ($lsP1.Count -eq 4)
} catch { $ok5 = $false }
$results += ('property_filter_name_only=' + $(if ($ok5) { 'true' } else { 'false' }))

$ok6 = $false
try {
    $sD1 = $obj | Format-Custom -Depth 1 | Out-String -Width 200
    $sD2 = $obj | Format-Custom -Depth 2 | Out-String -Width 200
    $sD3 = $obj | Format-Custom -Depth 3 | Out-String -Width 200
    $sD5 = $obj | Format-Custom -Depth 5 | Out-String -Width 200
    $sDef = $obj | Format-Custom | Out-String -Width 200
    $ok6 = ($sD1.Length -eq 143) -and ($sD2.Length -eq 143) -and ($sD3.Length -eq 143) -and ($sD5.Length -eq 143) -and ($sDef -ceq $sD1) -and $sD1.Contains('X = 7') -and $sD1.Contains('Y = 8')
} catch { $ok6 = $false }
$results += ('shallow_depth1_eq_default_143=' + $(if ($ok6) { 'true' } else { 'false' }))

$ok7 = $false
try {
    $rangeAttr = @($cmd.Parameters['Depth'].Attributes | Where-Object { $_ -is [System.Management.Automation.ValidateRangeAttribute] })[0]
    $fq0 = 'NONE'; $ex0 = 'NONE'; $fqNeg = 'NONE'
    try { $null = ($obj | Format-Custom -Depth 0 -ErrorAction Stop | Out-String -Width 200) } catch { $fq0 = ($_.FullyQualifiedErrorId -split ',')[0]; $ex0 = $_.Exception.GetType().Name }
    try { $null = ($obj | Format-Custom -Depth -1 -ErrorAction Stop | Out-String -Width 200) } catch { $fqNeg = ($_.FullyQualifiedErrorId -split ',')[0] }
    $ok7 = ($null -ne $rangeAttr) -and ($rangeAttr.MinRange -eq 1) -and ($rangeAttr.MaxRange -eq 2147483647) -and ($fq0 -eq 'ParameterArgumentValidationError') -and ($ex0 -eq 'ParameterBindingValidationException') -and ($fqNeg -eq 'ParameterArgumentValidationError')
} catch { $ok7 = $false }
$results += ('depth_range_min_one_validation=' + $(if ($ok7) { 'true' } else { 'false' }))

$ok8 = $false
try {
    $sEnumOnly = $obj | Format-Custom -Expand EnumOnly -ErrorAction Stop | Out-String -Width 200
    $sCoreOnly = $obj | Format-Custom -Expand CoreOnly -ErrorAction Stop | Out-String -Width 200
    $sBoth = $obj | Format-Custom -Expand Both -ErrorAction Stop | Out-String -Width 200
    $ok8 = ($sEnumOnly.Length -eq 143) -and ($sCoreOnly.Length -eq 143) -and ($sBoth.Length -eq 143)
} catch { $ok8 = $false }
$results += ('expand_three_modes_ok_on_obj=' + $(if ($ok8) { 'true' } else { 'false' }))

$ok9 = $false
try {
    $fqE = 'NOERR'; $exE = 'NONE'
    try { $null = ($obj | Format-Custom -Expand InvalidExpandVal -ErrorAction Stop | Out-String -Width 200) } catch { $fqE = ($_.FullyQualifiedErrorId -split ',')[0]; $exE = $_.Exception.GetType().Name }
    $ok9 = ($fqE -eq 'ParameterArgumentValidationError') -and ($exE -eq 'ParameterBindingValidationException')
} catch { $ok9 = $false }
$results += ('expand_invalid_value_validation_err=' + $(if ($ok9) { 'true' } else { 'false' }))

$ok10 = $false
try {
    $fqV = 'NOERR'; $exV = 'NONE'
    try { $null = ($obj | Format-Custom -View dt_no_such_view_zz99 -ErrorAction Stop | Out-String -Width 200) } catch { $fqV = ($_.FullyQualifiedErrorId -split ',')[0]; $exV = $_.Exception.GetType().Name }
    $ok10 = ($fqV -eq 'FormatViewNotFound') -and ($exV -eq 'PipelineStoppedException')
} catch { $ok10 = $false }
$results += ('view_not_found_fqid_distinct=' + $(if ($ok10) { 'true' } else { 'false' }))

foreach ($r in $results) { [Console]::Out.WriteLine($r) }
$bad = @($results | Where-Object { $_ -like '*=false' })
if ($bad.Count -gt 0) { exit 1 }
exit 0
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
param_set_and_own_params=true
expand_validateset_and_property_free=true
format_output_not_strings=true
out_string_default_lines_exact=true
property_filter_name_only=true
shallow_depth1_eq_default_143=true
depth_range_min_one_validation=true
expand_three_modes_ok_on_obj=true
expand_invalid_value_validation_err=true
view_not_found_fqid_distinct=true
```

![Format-Custom 格式化对象本质、Depth 与 Expand 实测 终端实测输出截图](/images/ps-format-custom-depth-property-expand-output.png)

basic 脚本的 10 项检查从参数元数据开始，逐步验证格式化对象类型、`Out-String` 行结构以及核心参数的行为与报错边界。第一行 `param_set_and_own_params=true` 断言 `Get-Command Format-Custom` 只返回 1 个参数集且名称为 `'__AllParameterSets'`，同时脚本列出的 9 个自有参数名全部存在于 `$cmd.Parameters` 字典中，排序后的逗号拼接串精确等于 `'Depth,DisplayError,Expand,Force,GroupBy,InputObject,Property,ShowError,View'`。这 9 个参数是不含通用参数（如 `-ErrorAction`、`-Verbose`）的自有参数清单，按排序后比较的好处是不依赖 `Get-Command` 内部字典枚举顺序。`expand_validateset_and_property_free=true` 进一步对比了两个参数的值约束差异：`Expand` 上存在 `ValidateSetAttribute` 且其 `ValidValues` 按原顺序拼接精确为 `'CoreOnly,EnumOnly,Both'`，而 `Property` 上的 `ValidateSet` 特性数组长度精确为 0——所以 `Property` 传自定义属性名时属于显示层筛选而不是固定枚举校验，传不存在属性名不会报 ValidateSet 错误；而 `Expand` 传三个值之外的字面值会在参数绑定阶段被直接拦下。

第三项 `format_output_not_strings=true` 是全篇最重要的认知锚点。把样本 `$obj` 送入 `@($obj | Format-Custom)` 后，外层容器 `.GetType().Name` 是 `'Object[]'`，元素个数精确为 5，五个元素的 `.GetType().Name` 用逗号拼接精确等于 `'FormatStartData,GroupStartData,FormatEntryData,GroupEndData,FormatEndData'`，其中满足 `$_ -is [string]` 的元素个数为 0。脚本还断言 `$fo[2].GetType().FullName` 精确等于 `'Microsoft.PowerShell.Commands.Internal.Format.FormatEntryData'`，确认核心数据体条目对象是格式化命名空间下的专用类型。这里也顺带验证了一个进阶细节：即使加了 `-Property Name`，管道输出的仍是 5 个格式化指令对象（索引 0 仍是 `FormatStartData`、索引 2 仍是 `FormatEntryData`），只是 `FormatEntryData` 里要画的属性块内容变少了——格式化指令的类型骨架并没有因为筛了一个属性就变成原始 `PSCustomObject`。

`out_string_default_lines_exact=true` 验证显式落地字符串后的确定结构。`$obj | Format-Custom | Out-String -Width 200` 的返回值满足是字符串类型且 `.Length` 精确为 143。把字符串按正则 `'\r?\n'` 拆开、剔除纯空白行并对每行 `.Trim()` 后得到 11 行（数组 `.Count` 精确为 11）。脚本用竖线拼接这 11 行并与预期字符串做整串相等比较，确保顺序和内容一字不差。从内容结构上看：第 0 行是类名头 `class PSCustomObject`，接着是花括号开闭符，`Name`、`Num` 两行以属性名加等号加值的「名称 = 值」格式展示，`Nested` 行后并没有直接打印对象的默认字符串转换结果，而是紧接着又展开了一个 `class PSCustomObject` 子块（内含 `X` 与 `Y` 两行）然后层层闭合花括号。注意比较的是 `.Trim()` 后的行，所以脚本断言里的 143 是原始带缩进与换行的完整长度，而 11 行拼接串是去缩进后的内容序列——正文描述与脚本口径保持一致。

`property_filter_name_only=true` 检查 `-Property Name` 的显示筛选效果：经 `Out-String -Width 200` 后字符串长度精确变为 52（相比完整版 143 明显缩短），包含子串 `'alpha'` 为真，包含 `'42'`、`'Nested'` 以及 `'Num'` 全部为假，非空 trim 行数精确为 4 行（类头、开花括号、`Name` 值行、闭花括号）。因为 `Num` 标签本身在文本里完全没出现，所以不会存在「未选属性标签碰巧残留导致误判」的歧义。但要注意这 52 字符的结果仍然要先接 `Out-String` 才能拿到，不加 `Out-String` 时管道里依然是排版指令对象。

中间两项 `shallow_depth1_eq_default_143=true` 与 `depth_range_min_one_validation=true` 展示 `-Depth` 在浅对象上的「不敏感」与参数下界硬约束。脚本对 `-Depth` 传 1、2、3、5 四档分别 `Out-String -Width 200`，四个字符串长度全部精确为 143，默认不传 `-Depth` 的输出与 `-Depth 1` 用区分大小写比较运算符 `-ceq` 判断结果为真，且文本里包含 'X = 7' 与 'Y = 8' 两个嵌套标量行。之所以四档全一样，是因为 `Nested` 的属性全是标量，在 Depth 1 这一层就已经把子块里的字段全部展开完了，继续加深深度没有任何更深对象可展开。但这绝不能反推「默认深度就是 1」——进阶脚本用三层和五层嵌套对象推翻了这个浅层假象。参数范围方面，`Depth` 上的 `ValidateRange` 特性 `MinRange` 精确为 1、`MaxRange` 精确为 2147483647（`Int32.MaxValue`），实测 `-Depth 0` 与 `-Depth -1` 都在 `try/catch` 中捕获到 FQID 首段 `ParameterArgumentValidationError`，`-Depth 0` 的异常类短名精确为 `ParameterBindingValidationException`。

最后三项 `expand_three_modes_ok_on_obj=true`、`expand_invalid_value_validation_err=true` 与 `view_not_found_fqid_distinct=true` 把合法值与两类不同报错阶段区分开。对 `$obj` 分别指定 `EnumOnly`、`CoreOnly`、`Both` 三个合法 Expand 模式（脚本内传参时加 `-ErrorAction Stop` 确保任何错误都会被捕获），三者全部正常执行完成，经 `Out-String -Width 200` 后字符串长度都精确为 143——不要因为 `-Expand` 名字里有枚举（Enum）字样就误以为遇到普通 `PSCustomObject` 会报错，实测普通对象下三档全部安静成功。把 `-Expand` 改成非法字符串 `'InvalidExpandVal'` 后，触发的是参数值校验失败：FQID 首段精确为 `'ParameterArgumentValidationError'`，异常类短名精确为 `'ParameterBindingValidationException'`，与 `-Depth 0` 完全同属一个异常家族。而传 `-View dt_no_such_view_zz99` 时 FQID 首段变成了 `'FormatViewNotFound'`，异常类短名也换成了 `'PipelineStoppedException'`——因为 `View` 只是普通字符串参数，参数绑定顺利通过，直到格式化引擎查找命名视图失败时才中止管道。

## 常见报错与排查对照

下表列出使用 `Format-Custom` 与 `Out-String` 时最常见的踩坑现象、对应 FQID 或底层原因以及可直接套用的修复方法，覆盖管道误用、深度与展开参数、视图名称和宽度折行四类高频问题。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 对 `Format-Custom` 结果直接做字符串包含匹配失败 | 管道输出是 `FormatStartData` 等排版对象数组而非字符串 | 在 `Format-Custom` 后显式接 `Out-String -Width 200` 再做字符串处理 |
| 下游按业务属性筛选格式化结果全部落空 | 在 `Format-*` 之后继续当业务对象筛选，属性已不在原结构里 | 把 `Select-Object` 筛选放到 `Format-*` 之前，格式化放在管道最末端 |
| 指定深度为 0 或负数直接报错 | `Depth` 有 `ValidateRange` 约束，最小允许值是 1 | 把深度参数改为大于等于 1 的整数；最大合法值是 2147483647 |
| 加大深度后字符串长度不变误以为参数没生效 | 嵌套子块在当前深度已展开完毕，或遇到标量叶子不再递归 | 构造真正的多层嵌套链验证，并比较行数组或 `-ceq` 而不是只看是否变大 |
| 自定义视图名写错得到非参数验证类报错 | `View` 无 ValidateSet，参数绑定通过后才在格式化引擎查视图失败 | 核对 FQID 首段是否为 `FormatViewNotFound`，并检查已加载的格式视图名 |
| `try/catch` 抓不到格式化命令的报错 | 未加 `-ErrorAction Stop`，非终止性错误默认只写入错误流不进入 catch | 给预期报错的调用显式加 `-ErrorAction Stop` 并在 catch 中读取 FQID 与异常短类名 |
| 长字符串字段在不同机器上换行数不一致 | `Out-String` 未指定 `-Width` 时使用宿主窗口默认宽度自动折行 | 统一显式传 `-Width 200` 或更大宽度，比较前按非空 trim 行序列处理 |

## 深层嵌套深度曲线与三层报错定位实测

adv 脚本用三层与五层嵌套的纯内存对象画出真实的 `-Depth` 输出曲线，纠正浅对象得出的「默认深度是 1」直觉，并验证达到叶子层后 `-Depth` 输出饱和相等的特性。

脚本还补齐 `NamedParameterNotFound` 报错与前两类组成三层 FQID 定位表，测试枚举与数组属性在三档 `Expand` 下的一致性，验证长值在窄宽与宽幅下的连续子串保留差异，以及 `Select-Object`、`-GroupBy` 与多属性筛选的组合表现。

```powershell
$ErrorActionPreference = 'Stop'

function Get-CleanLines {
    param([string]$Text)
    return @($Text -split '\r?\n' | Where-Object { $_.Trim().Length -gt 0 } | ForEach-Object { $_.Trim() })
}

$obj = [pscustomobject]@{ Name = 'alpha'; Num = 42; Nested = [pscustomobject]@{ X = 7; Y = 8 } }
$results = @()

$deep = [pscustomobject]@{ L1 = [pscustomobject]@{ L2 = [pscustomobject]@{ L3 = [pscustomobject]@{ V = 99 } } } }
$ok1 = $false
try {
    $d1 = $deep | Format-Custom -Depth 1 | Out-String -Width 200
    $d2 = $deep | Format-Custom -Depth 2 | Out-String -Width 200
    $d3 = $deep | Format-Custom -Depth 3 | Out-String -Width 200
    $l1 = @(Get-CleanLines $d1)
    $l2 = @(Get-CleanLines $d2)
    $l3 = @(Get-CleanLines $d3)
    $j1 = 'class PSCustomObject|{|L1 =|class PSCustomObject|{|L2 = @{L3=}|}|}'
    $j3 = 'class PSCustomObject|{|L1 =|class PSCustomObject|{|L2 =|class PSCustomObject|{|L3 =|class PSCustomObject|{|V = 99|}|}|}|}'
    $ok1 = ($d1.Length -eq 104) -and ($d2.Length -eq 174) -and ($d3.Length -eq 253) -and ($l1.Count -eq 8) -and ($l2.Count -eq 12) -and ($l3.Count -eq 16) -and (($l1 -join '|') -eq $j1) -and (($l3 -join '|') -eq $j3) -and (-not $d1.Contains('99')) -and $d2.Contains('99')
} catch { $ok1 = $false }
$results += ('depth_on_deep3_curve_exact=' + $(if ($ok1) { 'true' } else { 'false' }))

$ok2 = $false
try {
    $five = [pscustomobject]@{ A = [pscustomobject]@{ B = [pscustomobject]@{ C = [pscustomobject]@{ D = [pscustomobject]@{ E = [pscustomobject]@{ V = 77 } } } } } }
    $sDef = $five | Format-Custom | Out-String -Width 200
    $sD4 = $five | Format-Custom -Depth 4 | Out-String -Width 200
    $sD5 = $five | Format-Custom -Depth 5 | Out-String -Width 200
    $sMax = $five | Format-Custom -Depth ([int]::MaxValue) | Out-String -Width 200
    $ok2 = ($sDef.Length -eq 466) -and ($sD4.Length -eq 355) -and ($sD5.Length -eq 466) -and (-not $sD4.Contains('V = 77')) -and $sDef.Contains('V = 77') -and ($sMax -ceq $sDef)
} catch { $ok2 = $false }
$results += ('deep_default_depth_eq_int_max=' + $(if ($ok2) { 'true' } else { 'false' }))

$ok3 = $false
try {
    $s3 = $deep | Format-Custom -Depth 3 | Out-String -Width 200
    $s4 = $deep | Format-Custom -Depth 4 | Out-String -Width 200
    $s6 = $deep | Format-Custom -Depth 6 | Out-String -Width 200
    $sDef = $deep | Format-Custom | Out-String -Width 200
    $s1 = $deep | Format-Custom -Depth 1 | Out-String -Width 200
    $ok3 = ($s3 -ceq $s4) -and ($s3 -ceq $s6) -and ($sDef -ceq $s3) -and ($sDef -cne $s1)
} catch { $ok3 = $false }
$results += ('depth_saturates_after_leaf_level=' + $(if ($ok3) { 'true' } else { 'false' }))

$ok4 = $false
try {
    $fqN = 'NOERR'; $exN = 'NONE'
    try { $null = ($obj | Format-Custom -NonExistParam 1 -ErrorAction Stop | Out-String -Width 200) } catch { $fqN = ($_.FullyQualifiedErrorId -split ',')[0]; $exN = $_.Exception.GetType().Name }
    $ok4 = ($fqN -eq 'NamedParameterNotFound') -and ($exN -eq 'ParameterBindingException')
} catch { $ok4 = $false }
$results += ('named_param_not_found_fqid=' + $(if ($ok4) { 'true' } else { 'false' }))

$ok5 = $false
try {
    $fqName = 'NOERR'; $fqRange = 'NOERR'; $fqView = 'NOERR'
    try { $null = ($obj | Format-Custom -NonExistParam 1 -ErrorAction Stop | Out-String) } catch { $fqName = ($_.FullyQualifiedErrorId -split ',')[0] }
    try { $null = ($obj | Format-Custom -Depth 0 -ErrorAction Stop | Out-String) } catch { $fqRange = ($_.FullyQualifiedErrorId -split ',')[0] }
    try { $null = ($obj | Format-Custom -View dt_no_such_view_zz99 -ErrorAction Stop | Out-String) } catch { $fqView = ($_.FullyQualifiedErrorId -split ',')[0] }
    $distinct = ($fqName -ne $fqRange) -and ($fqName -ne $fqView) -and ($fqRange -ne $fqView)
    $ok5 = $distinct -and ($fqName -eq 'NamedParameterNotFound') -and ($fqRange -eq 'ParameterArgumentValidationError') -and ($fqView -eq 'FormatViewNotFound')
} catch { $ok5 = $false }
$results += ('three_fqid_layers_distinct=' + $(if ($ok5) { 'true' } else { 'false' }))

$ok6 = $false
try {
    $eo = [pscustomobject]@{ Day = [DayOfWeek]::Monday; Label = 'work' }
    $eDef = $eo | Format-Custom | Out-String -Width 200
    $eCore = $eo | Format-Custom -Expand CoreOnly | Out-String -Width 200
    $eEnum = $eo | Format-Custom -Expand EnumOnly | Out-String -Width 200
    $eBoth = $eo | Format-Custom -Expand Both | Out-String -Width 200
    $arrObj = [pscustomobject]@{ Items = @(1, 2, 3); Tag = 'arr' }
    $aDef = $arrObj | Format-Custom | Out-String -Width 200
    $aCore = $arrObj | Format-Custom -Expand CoreOnly | Out-String -Width 200
    $aEnum = $arrObj | Format-Custom -Expand EnumOnly | Out-String -Width 200
    $aBoth = $arrObj | Format-Custom -Expand Both | Out-String -Width 200
    $enumOk = ($eDef.Length -eq 68) -and $eDef.Contains('Day = Monday') -and ($eCore -ceq $eDef) -and ($eEnum -ceq $eDef) -and ($eBoth -ceq $eDef)
    $arrOk = ($aDef.Length -eq 108) -and ($aCore -ceq $aDef) -and ($aEnum -ceq $aDef) -and ($aBoth -ceq $aDef)
    $ok6 = $enumOk -and $arrOk
} catch { $ok6 = $false }
$results += ('expand_on_enum_and_array_consistent=' + $(if ($ok6) { 'true' } else { 'false' }))

$ok7 = $false
try {
    $longObj = [pscustomobject]@{ Blob = ('x' * 120) }
    $sNarrow = $longObj | Format-Custom | Out-String -Width 40
    $sWide = $longObj | Format-Custom | Out-String -Width 200
    $nNarrow = @(Get-CleanLines $sNarrow).Count
    $nWide = @(Get-CleanLines $sWide).Count
    $blobRun = 'x' * 120
    $ok7 = ($nNarrow -eq 7) -and ($nWide -eq 4) -and ($nNarrow -gt $nWide) -and ($sWide.Contains($blobRun)) -and (-not $sNarrow.Contains($blobRun))
} catch { $ok7 = $false }
$results += ('out_string_width_wrap_counts=' + $(if ($ok7) { 'true' } else { 'false' }))

$ok8 = $false
try {
    $longObj = [pscustomobject]@{ Blob = ('x' * 120) }
    $sNoW = $longObj | Format-Custom | Out-String
    $nNoW = @(Get-CleanLines $sNoW).Count
    $ok8 = ($sNoW -is [string]) -and ($nNoW -ge 4) -and ($nNoW -le 7)
} catch { $ok8 = $false }
$results += ('out_string_default_width_host_bound=' + $(if ($ok8) { 'true' } else { 'false' }))

$ok9 = $false
try {
    $sel = @($obj | Select-Object -Property Name)
    $fmtObj = @($obj | Format-Custom -Property Name)
    $ok9 = ($sel.Count -eq 1) -and ($sel[0].GetType().Name -eq 'PSCustomObject') -and ($sel[0].Name -eq 'alpha') -and ($sel[0].PSObject.Properties.Count -eq 1) -and ($fmtObj[2].GetType().Name -eq 'FormatEntryData') -and ($fmtObj[0].GetType().Name -eq 'FormatStartData')
} catch { $ok9 = $false }
$results += ('select_object_keeps_data_object=' + $(if ($ok9) { 'true' } else { 'false' }))

$ok10 = $false
try {
    $sGroup = $obj | Format-Custom -GroupBy Name | Out-String -Width 200
    $sTwoProp = $obj | Format-Custom -Property Name,Num | Out-String -Width 200
    $ok10 = ($sGroup.Length -eq 162) -and $sGroup.Contains('class') -and $sTwoProp.Contains('alpha') -and $sTwoProp.Contains('42') -and (-not $sTwoProp.Contains('Nested'))
} catch { $ok10 = $false }
$results += ('groupby_and_multi_property_work=' + $(if ($ok10) { 'true' } else { 'false' }))

foreach ($r in $results) { [Console]::Out.WriteLine($r) }
$bad = @($results | Where-Object { $_ -like '*=false' })
if ($bad.Count -gt 0) { exit 1 }
exit 0
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
depth_on_deep3_curve_exact=true
deep_default_depth_eq_int_max=true
depth_saturates_after_leaf_level=true
named_param_not_found_fqid=true
three_fqid_layers_distinct=true
expand_on_enum_and_array_consistent=true
out_string_width_wrap_counts=true
out_string_default_width_host_bound=true
select_object_keeps_data_object=true
groupby_and_multi_property_work=true
```

前三项 `depth_on_deep3_curve_exact=true`、`deep_default_depth_eq_int_max=true` 与 `depth_saturates_after_leaf_level=true` 共同推翻了「`Format-Custom` 默认深度等于 1」这个看似合理的猜测，给出了完整的实测证据链。先看三层嵌套样本 `$deep`（`L1` 套 `L2`、`L2` 套 `L3`、`L3` 里放标量 `V` 等于 99）：传 `-Depth 1` 时输出长度只有 104、非空 trim 行数为 8，拼接串显示 `L1` 展开为子块，但里面的 `L2` 被折叠成了内联哈希表记法（形如 L2 = @{L3=} 的单行紧凑表示，该片段写在代码块外时用普通文本阅读），整个字符串不含子串 `'99'`。传 `-Depth 2` 时长度增长到 174、非空行数 12，此时字符串包含 `'99'` 为真——但原因要精确理解：99 出现在内联哈希表记法里，并不是单独成行的 'V = 99' 属性行。一直传到 `-Depth 3` 长度才达到 253、非空行数 16，此时拼接串精确显示 `L3` 也展开成了独立 `class PSCustomObject` 块，里面有单独成行的 'V = 99' 文本行。这就是为什么不能只靠 `.Contains('99')` 判断深层字段是否按块展开——内联哈希表示法同样含有数字 99。

再看长度饱和与默认值的精确定位。对同一个 `$deep`，脚本断言 `-Depth 4` 与 `-Depth 6` 的输出字符串分别用 `-ceq` 跟 `-Depth 3` 比较都为真（长度都停在 253），而不传 `-Depth` 的默认输出也跟 `-Depth 3` 完全相等、与 `-Depth 1` 不相等。为了区分「默认固定是 3」和「默认不限制深度」这两种可能，脚本又构造了一个五层嵌套对象（`A` 到 `E` 五层子对象，最里层标量 `V` 为 77）：实测默认输出长度是 466，`-Depth 4` 长度只有 355 且不含 'V = 77' 独立行（探针实测 1 到 5 档长度依次为 101、169、253、355、466），`-Depth 5` 长度达到 466，而传 `-Depth ([int]::MaxValue)` 即 2147483647（正好是 `ValidateRange` 的 `MaxRange`）得到的字符串与默认输出用 `-ceq` 比较为真。这组证据清晰说明：`Format-Custom` 默认不传 `-Depth` 时的展开上限行为与传最大整数深度一致，也就是默认一直展开到叶子层；在浅样本 `$obj` 上默认恰好等于 `-Depth 1`，纯粹因为 `$obj` 的第 1 层子对象里已经全是标量叶子了。以后写深度相关测试，用 `-ceq` 全串比较或精确非空行数组比对，远比猜测深度默认值可靠。

`named_param_not_found_fqid=true` 与 `three_fqid_layers_distinct=true` 把报错定位做成了一个干净的三层决策表。`-NonExistParam 1` 报出的 FQID 首段是 `'NamedParameterNotFound'`，异常类短名是 `'ParameterBindingException'`；`-Depth 0` 或非法 `-Expand` 报出的 FQID 首段是 `'ParameterArgumentValidationError'`，异常类短名是 `'ParameterBindingValidationException'`；不存在的 `-View` 报出的 FQID 首段是 `'FormatViewNotFound'`，异常类短名是 `'PipelineStoppedException'`。脚本断言这三个 FQID 字符串两两互不相等。从执行管线阶段看，这三者分别对应：参数绑定器连参数名都没匹配上（最早阶段，命令主体逻辑还没运行）、参数名找到了但参数值没通过 `ValidateSet` 或 `ValidateRange` 属性校验（参数绑定校验阶段）、参数绑定全部通过后进入格式化引擎查找命名视图失败（管道执行与格式化阶段，所以异常外层表现为管道停止类 `PipelineStoppedException`）。在运维脚本里捕获 `$_` 后按 `(FullyQualifiedErrorId -split ',')[0]` 取首段查这张表，一眼就能判断是脚本参数拼错了、参数值越界了，还是格式化配置文件或视图名出了问题，而且不受中文或英文异常消息文本差异影响。

`expand_on_enum_and_array_consistent=true` 用两组专门设计的对象检验 `-Expand` 三个合法值是否真像字面意思那样产生输出差异。第一组对象 `$eo` 包含一个真实的 .NET 枚举属性 `Day`（取值为 `[DayOfWeek]::Monday`）和字符串属性 `Label`：实测默认渲染长度为 68 字符，文本包含 'Day = Monday'（枚举显示为成员名字符串 `'Monday'`），而分别指定 `CoreOnly`、`EnumOnly`、`Both` 得到的字符串用 `-ceq` 与默认输出比较全部相等。第二组对象包含一个数组属性 Items = @(1, 2, 3) 和 `Tag` 属性：默认 `Format-Custom` 渲染长度为 108 字符，非空行共 10 行，依次为类头、花括号、`Items` 标签行、左右方括号行与 `1`、`2`、`3` 三个元素行、`Tag` 属性行，三种 `Expand` 模式同样全部 `-ceq` 相等。结合 basic 里 `$obj` 三档同为 143 的结果，本文在三类不同对象上都没有观察到 `-Expand` 合法值改变输出文本——所以对它们最诚实的断言就是「三种模式全部成功执行且结果一致」。`Expand` 参数确实提供三种受 ValidateSet 约束的枚举展开策略选项，具体差异只会在其对应格式化视图机制触发的特定类型场景显现；当你的对象不在这些场景内时，不要编造某档会报错或某档字符串一定更长的预期。

`out_string_width_wrap_counts=true` 与 `out_string_default_width_host_bound=true` 用精确的数值证明显式 `-Width` 对字符串稳定性的作用。对属性值为 120 个连续 `'x'` 的对象，用 `Out-String -Width 40` 后非空 trim 行数为 7，用 `-Width 200` 后非空 trim 行数为 4，前者严格大于后者（7 > 4）。更关键的是脚本直接对 120 个连续 `'x'` 组成的完整子串做了 `.Contains()` 测试：宽度 200 下结果为真，宽度 40 下结果为假。这意味着窄宽度不是只在末尾加了几个空行，而是真的把字段值从中间切开插入了换行——如果你原本用「文本里是否包含完整长字符串」来断言导出正确性，窄宽度下即使值完整渲染了也会误判失败。不传 `-Width` 时，本机非交互 PowerShell 宿主探针测得的默认行数是 5（对应宿主默认宽度回退值），由于默认宽度依赖宿主窗口与控制台缓冲区设置，脚本里对不带 `-Width` 的计数断言采用稳健的闭区间范围 4 到 7 而不断言精确 5，把精确断言留给显式宽度的 7 和 4。

最后两项 `select_object_keeps_data_object=true` 与 `groupby_and_multi_property_work=true` 把数据阶段与显示阶段的分工落到实处。`$obj | Select-Object -Property Name` 用 `@(...)` 包起来后数组长度 1，元素 `.GetType().Name` 精确为 `'PSCustomObject'`，`.Name` 精确为 `'alpha'`，且 `.PSObject.Properties.Count` 精确为 1（真的把原对象的其他属性裁掉了，业务数据结构保持完好）；作为对照，同样只传 `-Property Name` 给 `Format-Custom` 得到的数组索引 2 类型名仍是 `FormatEntryData`、索引 0 类型名是 `FormatStartData`。这里还有一个 PowerShell 类型判断小细节：探针中发现对格式化指令对象直接做 `-is [pscustomobject]` 测试返回了真（因为 PowerShell 的 `[pscustomobject]` 类型加速器在 `-is` 语义上有特殊适配逻辑），所以判断对象的真实底层类型时最稳妥的是像脚本这样写 `.GetType().Name` 精确比较，而不是依赖 `-is [pscustomobject]`。最后的参数组合测试确认：`-GroupBy Name` 经 `Out-String -Width 200` 后长度为 162 且包含类名文本 `'class'`，同时传多个属性的 `-Property Name,Num` 输出里包含 `'alpha'` 和 `'42'` 但不包含 `'Nested'`——说明 `Property` 作为无 ValidateSet 的字符串数组参数可以一次接收多个属性名并按指定子集渲染。

## 注意事项与适用边界

- 所有 `Format-*` 输出都是格式化指令对象而非字符串或原始业务对象；要继续筛选数据用 `Select-Object` 放在格式化之前，要拿文本必须显式接 `Out-String`。
- `-Depth` 合法范围是 1 到 2147483647，传 0 会报参数验证错误；默认不传深度等价于持续展开到叶子，且到达叶子后加大深度输出不变，勿用浅对象推断默认深度。
- `Out-String` 不显式传 `-Width` 时按宿主窗口宽度折行，长字段可能被切断；自动化断言与日志导出建议固定传 200 以上宽度，并按非空 trim 行序列比较。
- 预期报错必须加 `-ErrorAction Stop` 配 `try/catch`，只校验 FQID 首段与异常 `.GetType().Name`，不要依赖本地化 `.Message` 文本。

