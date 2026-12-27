---
title: Convert-String 实测：Example 三种合法格式、转义与报错矩阵
slug: ps-convert-string-example-dsl-transform
summary: 实测 Convert-String 示例格式、等号反斜杠转义与精确报错类型。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-08-24'
publishedAt: '2026-08-24'
tags:
- powershell
- convert-string
- flashfill
- text-transform
---

本篇实测 Windows PowerShell 5.1 自带但极易用错的字符串转换 cmdlet `Convert-String`：它用示例对归纳字符串变换规则并泛化到新输入，本篇把三种合法示例格式、单字符串等号与反斜杠转义、管道批量行为和十余组精确报错信息全部跑通验证。

`Convert-String` 属于 `Microsoft.PowerShell.Utility` 模块，底层由微软 FlashFill 程序合成库驱动。它不是做字符串查找替换，也不是执行你写的正则或脚本块，而是从「输入示例到期望输出」的配对里归纳出一个变换程序再应用到新输入。所以给示例 `'Alice Smith'` 映射到 `'Smith, Alice'`，喂入没见过的 `'John Smith'` 会得到 `'Smith, John'`。它与 `ConvertFrom-String` 定位不同：后者按模板或分隔符抽取字段成对象，而本命令只转换字符串本身；本机离线 `Get-Help` 又没有示例 XML 可抄，网上不少教程因此把参数和格式写混。

参数元数据与反射揭示了第一个反差点：排除通用参数后自有参数精确只有 `'Example'` 和 `'InputObject'` 两个，没有 `-Template` 或 `-Delimiter`；`Example` 元数据 `Mandatory` 为假，不传却抛空引用错。`Example` 的接收类型是 `List<PSObject>` 示例项列表，每项只能是三种形态之一：`before` 与 `after` 键的哈希表、`Before` 与 `After` 属性的 `PSCustomObject`，或用单个裸等号分隔的字符串。写成转换脚本块、两字符串数组、冒号或箭头分隔、哈希表键名误写为 `input` 与 `output` 等写法全都会被拒绝，哈希表错键与对象错属性的 FQID 也不同。

单字符串格式的解析器把分隔与转义规则收得很紧：反射静态字段确认分隔符 `ExampleSeparator` 字符码是 `61`（即 `=`），转义符 `EscapeChar` 是 `92`（即反斜杠），可转义字符数组 `EscapableChars` 恰好只有这两个元素。因此内容里的字面等号要写成 `\=`、字面反斜杠写成 `\\`，裸等号只留给输入与输出之间那一个分隔符。最坑的是把分隔符多写成一个大于号变成 `=>`：命令不报错，却会把大于号当成期望输出的首字符学进合成结果。程序合成的泛化能力在超出训练示例形态时也不能盲目外推，本文用三段姓名与空字符串的实测结果说明为什么必须给合成结果配代表性测试护栏。

## 操作与核心参数

下面这段核心代码用紧凑变量复用示例，演示三种合法示例格式产出同一结果、多示例对三段姓名的合成值、管道三项转换与空串跳过、以及等号与反斜杠的转义效果。

所有预期报错的 `Convert-String` 调用都被放进带 `-ErrorAction Stop` 的小函数里用 `try/catch` 捕获，只提取 FQID 首段与异常短类名拼接返回，不打印任何中文报错正文。脚本末尾输出九行纯 ASCII 演示结果，并用 `if` 检查关键结果不符时以非零码退出。

```powershell
$ErrorActionPreference = 'Stop'
$ex = @{ before = 'Alice Smith'; after = 'Smith, Alice' }
function Get-ErrTag([scriptblock]$ScriptBlock) {
    try {
        $null = @(& $ScriptBlock)
        return 'NO_ERROR'
    } catch {
        $fq = ($_.FullyQualifiedErrorId -split ',')[0]
        return ($fq + '|' + $_.Exception.GetType().Name)
    }
}
$r1 = @(Convert-String -Example $ex -InputObject 'John Smith')
$r2 = @(Convert-String -Example 'Alice Smith=Smith, Alice' -InputObject 'John Smith')
$r3 = @(Convert-String -Example ([pscustomobject]@{ Before = 'Alice Smith'; After = 'Smith, Alice' }) -InputObject 'John Smith')
if ($r1[0] -ne 'Smith, John' -or $r2[0] -ne 'Smith, John' -or $r3[0] -ne 'Smith, John') { exit 1 }
$multi = @(@{ before = 'Alice Smith'; after = 'Smith, Alice' }, @{ before = 'Bob Jones'; after = 'Jones, Bob' })
$rm = @(Convert-String -Example $multi -InputObject 'John Paul Smith')
$pipe3 = @(@('John Smith', 'Alice Brown', 'Carol White') | Convert-String -Example $ex)
$pipeE = @(@('John Smith', '', 'Alice Brown') | Convert-String -Example $ex)
$escEq = @(Convert-String -Example 'a\=b=L' -InputObject 'x=1')
$escBs = @(Convert-String -Example 'a\\b=Z' -InputObject 'x=1')
$weird = @(Convert-String -Example 'Alice Smith=>Smith, Alice' -InputObject 'John Smith')
if ($rm[0] -ne 'Paul Smith, John') { exit 1 }
if ($pipe3.Count -ne 3 -or $pipe3[1] -ne 'Brown, Alice') { exit 1 }
if ($pipeE.Count -ne 2 -or $pipeE[1] -ne 'Brown, Alice') { exit 1 }
if ($escEq[0] -ne 'L' -or $escBs[0] -ne 'Z' -or $weird[0] -ne '>Smith, Alice') { exit 1 }
$e1 = Get-ErrTag { Convert-String -Example @{ input = 'a'; output = 'b' } -InputObject 'a' -ErrorAction Stop }
$e2 = Get-ErrTag { Convert-String -Example { $_ } -InputObject 'a' -ErrorAction Stop }
$e3 = Get-ErrTag { Convert-String -InputObject 'a' -ErrorAction Stop }
$e4 = Get-ErrTag { Convert-String -Example $ex -InputObject @('a', 'b') -ErrorAction Stop }
$e5 = Get-ErrTag { Convert-String -Example @{ before = 'a'; after = $null } -InputObject 'a' -ErrorAction Stop }
Write-Output ('ht_psobj_ss_first=' + $r1[0] + '/' + $r3[0] + '/' + $r2[0])
Write-Output ('three_word_multi_result=' + $rm[0])
Write-Output ('pipe3_count=' + $pipe3.Count + ' pipe_with_empty_count=' + $pipeE.Count)
Write-Output ('escaped_eq=' + $escEq[0] + ' escaped_backslash=' + $escBs[0])
Write-Output ('double_arrow_literal=' + $weird[0])
Write-Output ('err_ht_keys=' + $e1)
Write-Output ('err_scriptblock=' + $e2)
Write-Output ('err_no_example=' + $e3)
Write-Output ('err_array_input=' + $e4 + ' err_null_after=' + $e5)
```

| PowerShell 5.1 实测行为与结果 | 真实类型与规则说明 | PowerShell 5.1 实测行为与结果 |
|---|---|---|
| `-Example` 参数与别名 `-E` | 类型为 `List<PSObject>` 泛型列表，属性含参数与别名两种特性类 | 别名 `-E` 实测可用；元数据 `Mandatory` 为假但不传会报空引用错 |
| `before` 与 `after` 哈希表格式 | 键名须为 `before` 与 `after`，字符串值直接写原样无需转义 | 对 `'John Smith'` 应用姓名示例后精确输出 `'Smith, John'` |
| `PSCustomObject` 属性示例格式 | 属性名用 `Before` 与 `After`（或 `before`、`after`），查找不区分大小写 | 返回单个字符串结果；属性名错写成 `Input`、`Output` 会报错 |
| `Example` 单字符串等号分隔格式说明 | 仅取第一个未转义等号分隔，内容里的等号写反斜杠加等号 | 分隔符换成箭头或冒号报错；多写大于号会把大于号吃进结果 |
| 多示例数组与 `InputObject` 参数 | 多个示例项组成数组传入；`InputObject` 参数类型是标量字符串 | 双示例对双词姓名稳定；参数直接传字符串数组在绑定阶段报错 |
| `InputObject` 管道逐个绑定方式 | `InputObject` 的 `ValueFromPipeline` 为真，逐个字符串元素绑定执行 | 三个名字产出三个对应结果；中间空字符串被静默跳过导致少一项 |
| `FQID` 首段与异常短类名对照速查表 | 参数绑定错误进参数绑定异常类，示例校验错进参数异常类 | 哈希错键 FQID 为 `InvalidExample`，脚本块错为 `InvalidPsObjectExample` |

## 批量清洗姓名列表为姓氏优先格式

假设运维或 HR 数据脚本里有一批形如 `'Alice Smith'` 的英文双词姓名文本行，下游报表系统要求改成 `'Smith, Alice'` 这种「姓加逗号空格加名」的格式，并且希望不写繁琐的正则替换逻辑，而是给几个样例让工具自己学规则。使用 `Convert-String` 时第一步先把示例格式定下来：团队里最容易读、也最不容易受转义干扰的是哈希表写法，键固定用 `before` 和 `after`，例如先准备 `$ex = @{ before = 'Alice Smith'; after = 'Smith, Alice' }`。如果要同时给多个示例，把它们作为哈希表元素放进数组传给 `-Example`，不要把输入和输出拆成两个平行字符串数组。

第二步处理批量数据时务必走管道而不是参数直传：把非空字符串收集到数组里，用 `@(...)` 数组经管道送入 `Convert-String` 并加 `-Example` 与 `-ErrorAction Stop`，靠 `ValueFromPipeline` 逐个绑定到标量字符串参数 `InputObject` 上。千万不要把数组变量直接赋给 `-InputObject` 参数，因为参数类型是 `System.String` 单字符串，`System.Object[]` 数组无法直接转换会在参数绑定阶段就失败。同时警惕空字符串的下标错位：实测管道里夹一个空串时它会被静默跳过、不产出对应元素，因此如果下游要把第 N 个输出写回第 N 行原记录，必须在转换前先过滤空行、单独给空行留占位，或者用带原始索引的结构包装输入，绝不能假设输出数组长度恒等于输入数组长度。

第三步也是程序合成工具特有的上线护栏：用业务真实存在的代表性边界样本做预跑断言，而不只拿两个词的示例自测。本篇实测两个双词姓名示例应用到三段姓名 `'John Paul Smith'` 上时，合成结果固定为 `'Paul Smith, John'` 而不是简单交换首尾两段；这说明 FlashFill 归纳出的程序有自己的组合逻辑，不能把它当成你脑中某条固定 `split` 规则。对于超示例结构的输入（复姓、三段姓名、前后缀、多余空格），要么补充覆盖对应结构的示例并验证合成结果，要么在合成后增加格式白名单断言，把不符合预期模式的输出行单独挑出交给确定性代码处理。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'

function Invoke-Case([scriptblock]$ScriptBlock) {
    try {
        $r = @(& $ScriptBlock)
        $allStr = $true
        foreach ($x in $r) { if (-not ($x -is [string])) { $allStr = $false } }
        $v0 = if ($r.Count -gt 0) { [string]$r[0] } else { '' }
        $v1 = if ($r.Count -gt 1) { [string]$r[1] } else { '' }
        $v2 = if ($r.Count -gt 2) { [string]$r[2] } else { '' }
        return [pscustomobject]@{ Kind = 'OK'; Count = $r.Count; AllStr = $allStr; V0 = $v0; V1 = $v1; V2 = $v2; Err = '' }
    } catch {
        $fq = ($_.FullyQualifiedErrorId -split ',')[0]
        return [pscustomobject]@{ Kind = 'ERR'; Count = 0; AllStr = $false; V0 = ''; V1 = ''; V2 = ''; Err = ($fq + '|' + $_.Exception.GetType().Name) }
    }
}

function Test-Flag([scriptblock]$ScriptBlock) {
    try {
        $v = & $ScriptBlock
        return ($v -eq $true -and $v -is [bool])
    } catch {
        return $false
    }
}

$cmd = Get-Command Convert-String -ErrorAction Stop
$it = $cmd.ImplementingType
$bf = [System.Reflection.BindingFlags]'Public,NonPublic,Static'

$o1 = Invoke-Case { Convert-String -Example @{ before = 'Alice Smith'; after = 'Smith, Alice' } -InputObject 'John Smith' -ErrorAction Stop }
$o2 = Invoke-Case { Convert-String -Example ([pscustomobject]@{ Before = 'Alice Smith'; After = 'Smith, Alice' }) -InputObject 'John Smith' -ErrorAction Stop }
$o3 = Invoke-Case { Convert-String -Example 'Alice Smith=Smith, Alice' -InputObject 'John Smith' -ErrorAction Stop }
$o4 = Invoke-Case { Convert-String -E @{ before = 'Alice Smith'; after = 'Smith, Alice' } -InputObject 'John Smith' -ErrorAction Stop }

$o6 = Invoke-Case { @('John Smith', 'Alice Brown', 'Carol White') | Convert-String -Example @{ before = 'Alice Smith'; after = 'Smith, Alice' } -ErrorAction Stop }
$o7 = Invoke-Case { @('John Smith', '', 'Alice Brown') | Convert-String -Example @{ before = 'Alice Smith'; after = 'Smith, Alice' } -ErrorAction Stop }
$o8 = Invoke-Case { Convert-String -Example @(@{ before = 'Alice Smith'; after = 'Smith, Alice' }, @{ before = 'Bob Jones'; after = 'Jones, Bob' }) -InputObject 'John Smith' -ErrorAction Stop }

$o9a = Invoke-Case { Convert-String -Example 'a\=b=L' -InputObject 'x=1' -ErrorAction Stop }
$o9b = Invoke-Case { Convert-String -Example 'k=x\=y' -InputObject 'x=1' -ErrorAction Stop }
$o9c = Invoke-Case { Convert-String -Example @{ before = 'a=b'; after = 'L' } -InputObject 'x=1' -ErrorAction Stop }
$o9d = Invoke-Case { Convert-String -Example @{ before = 'k'; after = 'x=y' } -InputObject 'x=1' -ErrorAction Stop }

$o10a = Invoke-Case { Convert-String -Example 'a\\b=Z' -InputObject 'x=1' -ErrorAction Stop }
$o10b = Invoke-Case { Convert-String -Example @{ before = 'a\b'; after = 'Z' } -InputObject 'x=1' -ErrorAction Stop }

$b1 = Test-Flag { ($o1.Kind -eq 'OK') -and ($o1.Count -eq 1) -and ($o1.AllStr) -and ($o1.V0 -eq 'Smith, John') }
$b2 = Test-Flag { ($o2.Kind -eq 'OK') -and ($o2.Count -eq 1) -and ($o2.AllStr) -and ($o2.V0 -eq 'Smith, John') }
$b3 = Test-Flag { ($o3.Kind -eq 'OK') -and ($o3.Count -eq 1) -and ($o3.AllStr) -and ($o3.V0 -eq 'Smith, John') }
$b4 = Test-Flag { ($o4.Kind -eq 'OK') -and ($o4.V0 -eq 'Smith, John') -and ($cmd.Parameters['Example'].Aliases -contains 'E') }

$b5 = Test-Flag {
    $own = @($cmd.Parameters.Keys | Where-Object { $_ -notin [System.Management.Automation.Cmdlet]::CommonParameters })
    $paEx = @($cmd.Parameters['Example'].Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] })
    $paIn = @($cmd.Parameters['InputObject'].Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] })
    $attrTypes = (@($cmd.Parameters['Example'].Attributes | ForEach-Object { $_.GetType().FullName }) -join ',')
    $allFlags = [System.Reflection.BindingFlags]'Public,NonPublic,Static,Instance'
    $mNames = @($it.GetMethods($allFlags) | ForEach-Object { $_.Name })
    $needM = @('LoadFlashLibraries', 'CreateExampleList', 'GetPsobjectExample', 'ParseInputOutputExample', 'IsSingleStringExample', 'IsEscapable')
    $missM = @($needM | Where-Object { $mNames -notcontains $_ })
    ($cmd.CommandType -eq 'Cmdlet') -and ($cmd.ModuleName -eq 'Microsoft.PowerShell.Utility') -and
    ($cmd.ParameterSets.Count -eq 1) -and ($cmd.ParameterSets[0].Name -eq '__AllParameterSets') -and
    (($own -join ',') -eq 'Example,InputObject') -and ($missM.Count -eq 0) -and
    ($attrTypes -eq 'System.Management.Automation.ParameterAttribute,System.Management.Automation.AliasAttribute') -and
    ($cmd.Parameters['Example'].ParameterType.FullName.StartsWith('System.Collections.Generic.List')) -and
    ($cmd.Parameters['InputObject'].ParameterType.FullName -eq 'System.String') -and
    ($paEx.Count -eq 1 -and $paIn.Count -eq 1) -and
    ($paEx[0].Mandatory -eq $false) -and ($paIn[0].Mandatory -eq $true) -and
    ($paEx[0].ValueFromPipeline -eq $false) -and ($paIn[0].ValueFromPipeline -eq $true) -and
    ($it.FullName -eq 'Microsoft.PowerShell.Commands.StringManipulation.ConvertStringCommand')
}
$b6 = Test-Flag { ($o6.Kind -eq 'OK') -and ($o6.Count -eq 3) -and ($o6.AllStr) -and ($o6.V0 -eq 'Smith, John') -and ($o6.V1 -eq 'Brown, Alice') -and ($o6.V2 -eq 'White, Carol') }
$b7 = Test-Flag { ($o7.Kind -eq 'OK') -and ($o7.Count -eq 2) -and ($o7.AllStr) -and ($o7.V0 -eq 'Smith, John') -and ($o7.V1 -eq 'Brown, Alice') }
$b8 = Test-Flag { ($o8.Kind -eq 'OK') -and ($o8.Count -eq 1) -and ($o8.AllStr) -and ($o8.V0 -eq 'Smith, John') }
$b9 = Test-Flag {
    ($o9a.Kind -eq 'OK') -and ($o9a.V0 -eq 'L') -and ($o9b.Kind -eq 'OK') -and ($o9b.V0 -eq 'x=y') -and
    ($o9c.Kind -eq 'OK') -and ($o9c.V0 -eq 'L') -and ($o9d.Kind -eq 'OK') -and ($o9d.V0 -eq 'x=y')
}
$b10 = Test-Flag { ($o10a.Kind -eq 'OK') -and ($o10a.V0 -eq 'Z') -and ($o10b.Kind -eq 'OK') -and ($o10b.V0 -eq 'Z') }

$results = @(
    [pscustomobject]@{ Key = 'ht_before_after_exact_output'; Ok = $b1 }
    [pscustomobject]@{ Key = 'psobject_before_after_exact_output'; Ok = $b2 }
    [pscustomobject]@{ Key = 'single_eq_string_format_output'; Ok = $b3 }
    [pscustomobject]@{ Key = 'alias_e_example_works'; Ok = $b4 }
    [pscustomobject]@{ Key = 'cmdlet_module_param_metadata_exact'; Ok = $b5 }
    [pscustomobject]@{ Key = 'pipe_three_names_three_strings'; Ok = $b6 }
    [pscustomobject]@{ Key = 'pipe_empty_string_skipped_count2'; Ok = $b7 }
    [pscustomobject]@{ Key = 'multi_example_two_ht_consistent'; Ok = $b8 }
    [pscustomobject]@{ Key = 'escaped_eq_and_ht_raw_eq_match'; Ok = $b9 }
    [pscustomobject]@{ Key = 'escaped_backslash_ss_and_ht_match'; Ok = $b10 }
)
$bad = @($results | Where-Object { $_.Ok -ne $true })
if ($results.Count -ne 10 -or $bad.Count -ne 0 -or (@($results.Key | Sort-Object -Unique).Count -ne 10)) {
    foreach ($x in $bad) { [Console]::Error.WriteLine('FAILED_KEY=' + $x.Key) }
    exit 1
}
foreach ($r in $results) { Write-Output ($r.Key + '=true') }
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
ht_before_after_exact_output=true
psobject_before_after_exact_output=true
single_eq_string_format_output=true
alias_e_example_works=true
cmdlet_module_param_metadata_exact=true
pipe_three_names_three_strings=true
pipe_empty_string_skipped_count2=true
multi_example_two_ht_consistent=true
escaped_eq_and_ht_raw_eq_match=true
escaped_backslash_ss_and_ht_match=true
```

![Convert-String 实测：Example 三种合法格式、转义与报错矩阵 终端实测输出截图](/images/ps-convert-string-example-dsl-transform-output.png)

前四行证明三种合法示例形态殊途同归。`ht_before_after_exact_output=true` 传入哈希表 `before` 为 `'Alice Smith'`、`after` 为 `'Smith, Alice'`，对 `'John Smith'` 转换返回恰好一个元素，类型为 `System.String`，值精确等于 `'Smith, John'`——注意 `'John Smith'` 并没有出现在示例里，说明它不是把 `'Alice'` 字面替换成 `'Smith'`，而是归纳出了「两段互换并插入逗号空格」的结构程序。`psobject_before_after_exact_output=true` 用 `[pscustomobject]` 加 `Before`、`After` 属性得到完全相同的 `'Smith, John'`；`single_eq_string_format_output=true` 用单字符串 `'Alice Smith=Smith, Alice'`（中间只有一个裸等号）同样精确得到 `'Smith, John'`；`alias_e_example_works=true` 确认参数 `Example` 的 `Aliases` 集合包含 `'E'`，使用短别名 `-E` 传入哈希表依然输出 `'Smith, John'`。三种写法产出的都是普通字符串对象进入管道，脚本用 `@(...)` 在内存接住即可，不需要也不会默认替你写屏幕。

`cmdlet_module_param_metadata_exact=true` 这一行浓缩了参数元数据与反射的身份证据。它断言 `CommandType` 为 `'Cmdlet'`、`ModuleName` 为 `'Microsoft.PowerShell.Utility'`、参数集只有 `__AllParameterSets` 一个，排除 `[System.Management.Automation.Cmdlet]::CommonParameters` 后自有参数精确为 `'Example,InputObject'`——确实没有 `-Template`、`-Delimiter` 或 `-PropertyNames`。读 `Mandatory` 和 `ValueFromPipeline` 时要留意 PowerShell 元数据的一个细节：这两个属性挂在 `.Attributes` 里的 `ParameterAttribute` 实例上（脚本按类型过滤取得恰好一个实例），而不是直接挂在 `ParameterMetadata` 顶层属性上；实测 `Example` 的 `Mandatory` 为假、`ValueFromPipeline` 为假，`InputObject` 的 `Mandatory` 为真、`ValueFromPipeline` 为真，且 `InputObject` 的参数类型全名精确为 `'System.String'` 标量字符串。`Example` 的参数类型全名以 `'System.Collections.Generic.List'` 开头（`List<PSObject>`）。属性列表里只有 `ParameterAttribute` 与 `AliasAttribute` 两种类型，没有自定义转换特性；实现类型全名精确为 `Microsoft.PowerShell.Commands.StringManipulation.ConvertStringCommand`，且反射确认类上存在 `LoadFlashLibraries`、`CreateExampleList`、`GetPsobjectExample`、`ParseInputOutputExample`、`IsSingleStringExample`、`IsEscapable` 这些方法名——这是它背后驱动 FlashFill 程序合成库的代码级证据。

第六到第八行验证批量与多示例组合。`pipe_three_names_three_strings=true` 把 `'John Smith'`、`'Alice Brown'`、`'Carol White'` 三个字符串通过管道送入同一个姓名示例，返回元素个数精确为 `3` 且全部是字符串，三个下标的值分别精确等于 `'Smith, John'`、`'Brown, Alice'`、`'White, Carol'`（脚本逐项用独立 `-eq` 比较，避免值本身含逗号时拼接字符串产生歧义）。`pipe_empty_string_skipped_count2=true` 在 `'John Smith'` 和 `'Alice Brown'` 中间夹一个空字符串 `''`，输入明明有三项，输出个数却只有 `2`：两个结果分别是 `'Smith, John'` 和 `'Brown, Alice'`，中间的空串被静默丢弃、没有产出任何结果项，导致后面的输出整体前移一位。`multi_example_two_ht_consistent=true` 把两个一致规则的哈希表示例组成数组传 `-Example`，应用到 `'John Smith'` 上稳定返回 `'Smith, John'`，说明多示例之间规则一致时合成方向明确。

最后两行验证转义与哈希表免转义的一致性。`escaped_eq_and_ht_raw_eq_match=true` 一次核对四组断言：单字符串 `'a\=b=L'`（注意在脚本源文件里实际是单个反斜杠加等号的写法）对输入 `'x=1'` 输出 `'L'`，单字符串 `'k=x\=y'` 对输入 `'x=1'` 输出 `'x=y'`；而对应的两个哈希表因为字符串分别放在独立键值里，内容里的等号原样直写不用加反斜杠，输出值同样分别是 `'L'` 和 `'x=y'`。`escaped_backslash_ss_and_ht_match=true` 再核对反斜杠本身：单字符串里用两个反斜杠字符 `\` 表示一个字面反斜杠，与哈希表里 `before` 直接写一个 `'a\b'` 形式的字符串值效果一致，对 `'x=1'` 都输出 `'Z'`。这里之所以强调「单字符串写法」，是因为把 before、分隔符、after 三段挤进同一个字符串时必须让解析器分清哪个等号是分隔符；哈希表和 PSObject 没有这个问题。还要记住 PowerShell 字符串里反斜杠本身不是转义前缀（PowerShell 用反引号做转义），所以单引号里写反斜杠看到几个字符就是几个。

## 常见报错与排查对照

下表汇总了 `Convert-String` 最常见的错误写法、触发原因与对应 FQID 和异常类特征，方便遇到报错时快速对号入座。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `NamedParameterNotFound` 参数未找到 | 把兄弟命令的参数 `-Template` 传给了 `Convert-String` | 去掉 `-Template`；本命令只有 `Example` 与 `InputObject` 两个自有参数 |
| `System.NullReferenceException` 空引用 | 漏传 `-Example` 虽然元数据非必填，运行时空示例表引发空引用 | 始终显式传入至少一个合法示例项，不要依赖 `Mandatory` 元数据 |
| `InvalidExample` 配参数异常类 | 哈希表键名错写为 `input` 与 `output` 或 `from` 与 `to`，或 `after` 为 `$null` | 哈希表键固定用 `before` 与 `after`，并保证 `after` 不为 `$null` |
| `InvalidPsObjectExample` 参数异常 | 传了脚本块、两字符串数组、错属性名 PSObject 或未转义多等号单串 | 改用三种合法形态之一；单字符串内容等号写为转义形式 |
| `CannotConvertArgument` 参数绑定异常 | 直接把字符串数组传给标量 `System.String` 类型的 `-InputObject` 参数 | 批量输入改用 `@(...)` 数组经管道传给 `Convert-String` |
| 单字符串分隔写双箭头导致多出大于号 | 单字符串分隔符误写成双字符箭头形式，解析器只切第一个等号 | 单字符串只用单个裸等号分隔，或干脆改用哈希表写法彻底避开 |
| 管道输出数量比输入少且下标错位 | 输入流中夹有空字符串被 cmdlet 静默跳过不产出项 | 转换前先过滤或记录非空项，不要按下标把输出硬贴回原数组 |

## 报错矩阵、空值边界与合成泛化边界

进阶脚本把网络上常见但会翻车的写法与边界值集中放进统一的 `try/catch` 测试矩阵，逐一对齐 FQID 首段和异常短类名，包含脚本块示例、两字符串数组、哈希表与对象属性名错误的 FQID 差异、数组直传参数、双箭头和箭头冒号分隔符等。

同时验证三类非报错却暗藏风险的输出边界：三段姓名的合成结果、空 `before` 与空 `after` 截然不同的走向、`after` 为 `$null` 时的拒绝行为，并用反射整数断言核对分隔符与转义符常量。所有报错都在内存捕获，不会往控制台错误流泄漏中文报错文本。

```powershell
$ErrorActionPreference = 'Stop'

function Invoke-Case([scriptblock]$ScriptBlock) {
    try {
        $r = @(& $ScriptBlock)
        $allStr = $true
        foreach ($x in $r) { if (-not ($x -is [string])) { $allStr = $false } }
        $v0 = if ($r.Count -gt 0) { [string]$r[0] } else { '' }
        $v1 = if ($r.Count -gt 1) { [string]$r[1] } else { '' }
        $v2 = if ($r.Count -gt 2) { [string]$r[2] } else { '' }
        return [pscustomobject]@{ Kind = 'OK'; Count = $r.Count; AllStr = $allStr; V0 = $v0; V1 = $v1; V2 = $v2; Err = '' }
    } catch {
        $fq = ($_.FullyQualifiedErrorId -split ',')[0]
        return [pscustomobject]@{ Kind = 'ERR'; Count = 0; AllStr = $false; V0 = ''; V1 = ''; V2 = ''; Err = ($fq + '|' + $_.Exception.GetType().Name) }
    }
}

function Test-Flag([scriptblock]$ScriptBlock) {
    try {
        $v = & $ScriptBlock
        return ($v -eq $true -and $v -is [bool])
    } catch {
        return $false
    }
}

$cmd = Get-Command Convert-String -ErrorAction Stop
$it = $cmd.ImplementingType
$bf = [System.Reflection.BindingFlags]'Public,NonPublic,Static'

$o1 = Invoke-Case { Convert-String -Example 'Alice Smith=>Smith, Alice' -InputObject 'John Smith' -ErrorAction Stop }
$o2a = Invoke-Case { Convert-String -Example 'Alice Smith->Smith, Alice' -InputObject 'John Smith' -ErrorAction Stop }
$o2b = Invoke-Case { Convert-String -Example 'Alice Smith:Smith, Alice' -InputObject 'John Smith' -ErrorAction Stop }
$o3 = Invoke-Case { Convert-String -Example { $_ -replace ' ', ',' } -InputObject 'Alice Smith' -ErrorAction Stop }
$o4 = Invoke-Case { Convert-String -Example @('Alice Smith', 'Smith, Alice') -InputObject 'John Smith' -ErrorAction Stop }
$o5a = Invoke-Case { Convert-String -Example @{ input = 'Alice Smith'; output = 'Smith, Alice' } -InputObject 'John Smith' -ErrorAction Stop }
$o5b = Invoke-Case { Convert-String -Example @{ from = 'Alice Smith'; to = 'Smith, Alice' } -InputObject 'John Smith' -ErrorAction Stop }
$o5c = Invoke-Case { Convert-String -Example ([pscustomobject]@{ Input = 'Alice Smith'; Output = 'Smith, Alice' }) -InputObject 'John Smith' -ErrorAction Stop }
$o6a = Invoke-Case { Convert-String -InputObject 'Hello World' -ErrorAction Stop }
$o6b = Invoke-Case { Convert-String -Template 'x' -InputObject 'Hello World' -ErrorAction Stop }
$o7 = Invoke-Case { Convert-String -InputObject @('John Smith', 'Alice Brown') -Example @{ before = 'Alice Smith'; after = 'Smith, Alice' } -ErrorAction Stop }
$o8a = Invoke-Case { Convert-String -Example 'a=b=L' -InputObject 'x=1' -ErrorAction Stop }
$o8b = Invoke-Case { Convert-String -Example 'k=x=y' -InputObject 'x=1' -ErrorAction Stop }
$multi = @(@{ before = 'Alice Smith'; after = 'Smith, Alice' }, @{ before = 'Bob Jones'; after = 'Jones, Bob' })
$o9a = Invoke-Case { Convert-String -Example $multi -InputObject 'John Paul Smith' -ErrorAction Stop }
$o9b = Invoke-Case { Convert-String -Example @{ before = ''; after = 'x' } -InputObject 'a' -ErrorAction Stop }

$o10a = Invoke-Case { Convert-String -Example @{ before = 'a'; after = $null } -InputObject 'a' -ErrorAction Stop }
$o10b = Invoke-Case { Convert-String -Example @{ before = $null; after = 'x' } -InputObject 'a' -ErrorAction Stop }
$o10c = Invoke-Case { Convert-String -Example @{ before = 'Alice Smith'; after = '' } -InputObject 'John Smith' -ErrorAction Stop }

$sep = $it.GetField('ExampleSeparator', $bf).GetValue($null)
$esc = $it.GetField('EscapeChar', $bf).GetValue($null)
$escChars = $it.GetField('EscapableChars', $bf).GetValue($null)
$codes = @($escChars | ForEach-Object { [int]$_ })

$b1 = Test-Flag { ($o1.Kind -eq 'OK') -and ($o1.Count -eq 1) -and ($o1.AllStr) -and ($o1.V0 -eq '>Smith, Alice') }
$b2 = Test-Flag { ($o2a.Err -eq 'InvalidPsObjectExample|ArgumentException') -and ($o2b.Err -eq 'InvalidPsObjectExample|ArgumentException') }
$b3 = Test-Flag { ($o3.Kind -eq 'ERR') -and ($o3.Err -eq 'InvalidPsObjectExample|ArgumentException') }
$b4 = Test-Flag { ($o4.Kind -eq 'ERR') -and ($o4.Err -eq 'InvalidPsObjectExample|ArgumentException') }
$b5 = Test-Flag {
    ($o5a.Err -eq 'InvalidExample|ArgumentException') -and ($o5b.Err -eq 'InvalidExample|ArgumentException') -and
    ($o5c.Err -eq 'InvalidPsObjectExample|ArgumentException')
}
$b6 = Test-Flag {
    ($o6a.Err -eq 'System.NullReferenceException|NullReferenceException') -and
    ($o6b.Err -eq 'NamedParameterNotFound|ParameterBindingException')
}
$b7 = Test-Flag { ($o7.Kind -eq 'ERR') -and ($o7.Err -eq 'CannotConvertArgument|ParameterBindingException') }
$b8 = Test-Flag { ($o8a.Err -eq 'InvalidPsObjectExample|ArgumentException') -and ($o8b.Err -eq 'InvalidPsObjectExample|ArgumentException') }
$b9 = Test-Flag {
    ($o9a.Kind -eq 'OK') -and ($o9a.Count -eq 1) -and ($o9a.V0 -eq 'Paul Smith, John') -and
    ($o9b.Kind -eq 'OK') -and ($o9b.Count -eq 1) -and ($o9b.V0 -eq 'x')
}
$b10 = Test-Flag {
    ($o10a.Err -eq 'InvalidExample|ArgumentException') -and
    ($o10b.Err -eq 'InvalidExample|ArgumentException') -and
    ($o10c.Kind -eq 'OK') -and ($o10c.Count -eq 0) -and
    ([int][char]$sep -eq 61) -and ([int][char]$esc -eq 92) -and
    ($codes.Count -eq 2) -and ($codes[0] -eq 61) -and ($codes[1] -eq 92) -and
    ($escChars.Count -eq 2)
}

$results = @(
    [pscustomobject]@{ Key = 'double_arrow_weird_gt_output'; Ok = $b1 }
    [pscustomobject]@{ Key = 'arrow_colon_separator_fqid_err'; Ok = $b2 }
    [pscustomobject]@{ Key = 'scriptblock_example_fqid_err'; Ok = $b3 }
    [pscustomobject]@{ Key = 'two_string_array_fqid_err'; Ok = $b4 }
    [pscustomobject]@{ Key = 'ht_vs_psobj_wrong_key_fqid_diff'; Ok = $b5 }
    [pscustomobject]@{ Key = 'no_example_and_template_fqid'; Ok = $b6 }
    [pscustomobject]@{ Key = 'inputobject_array_binding_fqid'; Ok = $b7 }
    [pscustomobject]@{ Key = 'unescaped_extra_eq_fqid_err'; Ok = $b8 }
    [pscustomobject]@{ Key = 'three_word_synth_and_empty_before'; Ok = $b9 }
    [pscustomobject]@{ Key = 'null_after_empty_after_and_const_codes'; Ok = $b10 }
)
$bad = @($results | Where-Object { $_.Ok -ne $true })
if ($results.Count -ne 10 -or $bad.Count -ne 0 -or (@($results.Key | Sort-Object -Unique).Count -ne 10)) {
    foreach ($x in $bad) { [Console]::Error.WriteLine('FAILED_KEY=' + $x.Key) }
    exit 1
}
foreach ($r in $results) { Write-Output ($r.Key + '=true') }
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
double_arrow_weird_gt_output=true
arrow_colon_separator_fqid_err=true
scriptblock_example_fqid_err=true
two_string_array_fqid_err=true
ht_vs_psobj_wrong_key_fqid_diff=true
no_example_and_template_fqid=true
inputobject_array_binding_fqid=true
unescaped_extra_eq_fqid_err=true
three_word_synth_and_empty_before=true
null_after_empty_after_and_const_codes=true
```

第一行 `double_arrow_weird_gt_output=true` 展示的是比直接报错更隐蔽的「半合法」陷阱：传 `'Alice Smith=>Smith, Alice'` 时命令返回 `OK`、数量 `1`、元素为字符串，但精确值是 `'>Smith, Alice'`——期望输出前面凭空多了一个大于号！原因在解析器按第一个未转义 `=` 切分：左边输入示例是 `'Alice Smith'`，右边期望输出示例被当成字面字符串 `'>Smith, Alice'`（紧跟在 `=` 后的是一个大于号字符而不是等号）。FlashFill 忠实地学到「生成以大于号开头的重排结果」这一模式，应用到 `'John Smith'` 时就把这个脏字符一并产出了。`arrow_colon_separator_fqid_err=true` 和 `unescaped_extra_eq_fqid_err=true` 则验证了直接报错的相邻情形：把分隔符换成 `'->'` 箭头或 `':'` 冒号的两个单字符串，以及 `before` 内容里的等号不转义变成两个裸等号（`'a=b=L'` 形态）或 `after` 内容里的等号不转义（`'k=x=y'` 形态），四种情况全部抛出 FQID `InvalidPsObjectExample` 与异常短类名 `ArgumentException`。简单记忆：分隔符只能是干净的一个裸 `=`，内容里的 `=` 和反斜杠按转义常量处理。

第二到第五行把「为什么网上教程写法会炸」拆成精确可辨的 FQID 对照。`scriptblock_example_fqid_err=true` 传入 `{ $_ -replace ' ', ',' }` 这样的脚本块，`two_string_array_fqid_err=true` 传入 `@('Alice Smith', 'Smith, Alice')` 两个普通字符串组成的数组，两者都精确抛出 `InvalidPsObjectExample` 配 `ArgumentException`：`-Example` 接收的是示例数据列表而不是 `ForEach-Object` 那种代码回调，两个字符串放进一个数组又会被当成两个独立示例项分别校验，而它们各自都不含 `=`，自然两项都不合规。`ht_vs_psobj_wrong_key_fqid_diff=true` 揭示了报错矩阵里最容易被忽视的一字之差：同样是把输入输出名字写错成 `input`/`output` 或 `from`/`to`，哈希表抛的 FQID 是 `InvalidExample` 配 `ArgumentException`，而 `PSCustomObject` 属性名写错抛的 FQID 却是 `InvalidPsObjectExample` 配 `ArgumentException`。看 FQID 有没有 `PsObject` 字样，就能反推出解析器当时正按哪一类对象分支解析你的示例项。第六行 `no_example_and_template_fqid=true` 再补两个非示例校验类错误：完全不传 `-Example` 抛 FQID `System.NullReferenceException`（首段带命名空间前缀 `System.`）与异常短类名 `NullReferenceException`；传不存在的 `-Template` 参数则在更早的参数绑定阶段抛 `NamedParameterNotFound` 与 `ParameterBindingException`。

第七行 `inputobject_array_binding_fqid=true` 单独对应 `-InputObject` 直传数组的情形，精确异常组合是 `CannotConvertArgument` 配 `ParameterBindingException`。把这一行与第二行、第三行对比就能看清 PowerShell 参数绑定流水线的层次：参数名找不到（`-Template`）或参数值类型转不动（`Object[]` 转标量 `String`）发生在 cmdlet 的 `BeginProcessing` 之前，属于参数绑定层错误，异常类是 `ParameterBindingException`；而一旦参数绑定成功、进入 cmdlet 内部对 `Example` 列表做内容解析与校验，抛出的就是 `ArgumentException` 系列错误。这也是为什么「管道能传数组、参数不能传数组」：`ValueFromPipeline` 为真时，管道引擎会把数组拆开，每次只拿一个字符串元素绑定到 `InputObject` 再调用一次处理逻辑。

最后三行聚焦合成泛化、空值边界与反射常量铁证。`three_word_synth_and_empty_before=true` 前半断言两个双词姓名示例应用到 `'John Paul Smith'` 上精确产出 `'Paul Smith, John'`（一个字符串元素）——它不是把三段简单交换前两个词或只取首尾，而是程序合成器按自己归纳出的内部变换规则给出的确定输出，所以绝不能把少量示例的成功直接外推成通用 `split` 规则；后半断言 `before` 为空字符串、`after` 为 `'x'` 的哈希表示例不报错，对 `'a'` 返回一个元素 `'x'`——空 `before` 被接受后容易诱导出常量映射之类的退化规则。`null_after_empty_after_and_const_codes=true` 进一步区分了三种「空」：`after` 给 `$null` 抛 `InvalidExample` 配 `ArgumentException`；`before` 给 `$null` 同样抛 `InvalidExample` 配 `ArgumentException`；而 `after` 给空字符串 `''` 时命令不报错但返回对象个数精确为 `0`（管道里不发出任何结果项），这与 `before` 为空字符串 产出一个常量 `'x'`、`after` 为 `$null` 直接报错三者形成鲜明对照。该行最后还断言了反射读出的静态字段：`ExampleSeparator` 转整数为 `61`（`=`）、`EscapeChar` 为 `92`（反斜杠）、`EscapableChars` 数组计数为 `2` 且两个元素码依次是 `61` 和 `92`，从常量层面证明可转义的特殊字符就只有等号和反斜杠这两类。

## 注意事项与适用边界

- 使用 `Convert-String` 必须显式传 `-Example`，不要因参数元数据 `Mandatory` 为假就省略；省略在 PowerShell 5.1 会抛空引用异常而非友好提示。
- 批量转换请把数组经管道送入 `Convert-String`；同时注意输入中的空字符串会被静默跳过，输出数组与输入数组的下标不再一一对应。
- 单字符串格式内容里的字面等号写成 `\=`、字面反斜杠写成 `\\`；若担心转义出错，直接改用哈希表或 PSObject 让字符串放在独立值里最稳妥。
- FlashFill 程序合成结果不等于固定的文本切分规则；超出示例结构的输入可能给出非预期重排，上线前务必用代表性边界样本断言校验。

