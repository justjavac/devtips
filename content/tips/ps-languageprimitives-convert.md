---
title: PowerShell LanguagePrimitives 类型转换实测：数组转字符串、逗号剥除、文化日期、bool 真值与 TryConvertTo
slug: ps-languageprimitives-convert
summary: 实测 LanguagePrimitives 转换边界、区域文化与 TryConvertTo。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-11-04'
publishedAt: '2026-11-04'
tags:
- powershell
- languageprimitives
- type-conversion
- culture
- dotnet
---

在 PowerShell 里写参数绑定器、配置解析器或跨语言数据转换工具时，PowerShell 引擎底层的类型转换核心其实是内部公开 API `System.Management.Automation.LanguagePrimitives`。你在脚本里写 `[int]'42'`、`[string](1,2,3)` 或参数 `[int]$p = '10'` 背后走的就是它的转换逻辑。但它的很多行为和直觉（以及 .NET 原生 `Convert` 类）完全不同：比如把 `'1,5'` 转成数字会得到 `15` 而不是 `1.5`（小数点逗号被当千分位剥掉！），把字符串 `'false'` 转成 `[bool]` 得到的居然是 `$true`（非空字符串就是真！），字符串数组转成 `[string]` 变成一整个空格拼接字符串而不是数组……本篇在 Windows PowerShell 5.1.26100.10248 中把这些边界逐条实测清楚，并实测 `TryConvertTo` 与泛型转换在 PS 5.1 中的正确调用姿势。

实测核心结论：

- **`ConvertTo` 的非泛型静态调用签名只有 `(Object, Type)` 和 `(Object, Type, IFormatProvider)` 两种（没有单参数非泛型重载）；单参数泛型 `ConvertTo<T>(object)` 在 PS 5.1 中不能写 `::ConvertTo[int](...)` 方括号语法！**：本机反射枚举 `LanguagePrimitives.GetMethods()` 确认：非泛型 `ConvertTo` 只有 `Object, Type`（2 参数）和 `Object, Type, IFormatProvider`（3 参数）两种签名；而单参数版本（`Object` 参数名为 `valueToConvert`）是**泛型方法定义 `ConvertTo<T>`**（`IsGenericMethodDefinition` 为 `True`）。在 PowerShell 5.1 里写 `[LanguagePrimitives]::ConvertTo[int](42)` 经 `Parser::ParseInput` 解析会产生**精确 `2` 个语法错误**（因为 PS 5.1 解析器不支持泛型方法的 `[T]` 直接调用语法，会把 `[int]` 当成数组索引/类型字面量解析冲突——PS 7.1+ 才支持该语法！）。在 PS 5.1 里要用单参数泛型方法只能用反射 `$method.MakeGenericMethod([目标类型]).Invoke($null, [object[]]@($value))`：本机用 `MakeGenericMethod([string]).Invoke($null, [object[]]@(42))` 得到精确 `string` 类型 `'42'`；而 `MakeGenericMethod([int]).Invoke(...)` 传入 `'xyz'` 时抛外层 `MethodInvocationException`、内层 `PSInvalidCastException`（完整命名空间 `System.Management.Automation.PSInvalidCastException`）。日常最省事的还是直接用非泛型两/三参数重载 `$lp::ConvertTo($value, [目标类型])` 或 `$lp::ConvertTo($value, [目标类型], $culture)`。

- **数组转标量字符串会被拼接成一个带空格的单个 `string`（如 `'1 2 3'`），而标量转数组类型会包装成长度为 1 的数组；数组转数组则逐元素转换**：本机 `$lp::ConvertTo([int[]]@(1,2,3), [string])` 返回对象的 `.GetType().FullName` 精确为 `'System.String'`（**不是 `String[]`**！），值精确为 `'1 2 3'`，长度精确为 `5`（3 个数字字符加 2 个空格拼接）。反向把字符串数组转整数数组 `$lp::ConvertTo([string[]]@('10','20'), [int[]])` 返回 `System.Int32[]`（`int[]`）包含 `10, 20`；而传单个标量字符串 `'5'` 转 `[int[]]` 会自动包装成**长度为 1** 的 `int[]`（`$fromScalar -is [int[]]` 为 True、`Count -eq 1`、`[0] -eq 5`）。这就是 PowerShell 参数 `[string[]]` 绑定单值时自动帮你包装成数组的底层来源。

- **字符串转数字时逗号 `,` 被当作千分位分组符直接剥掉（与文化无关！），不是小数点分隔符**：本机最震撼的实测之一——用 `$lp::ConvertTo('1234,56', [decimal], $cFr)`（法语文化 `fr-FR`）得到的结果是 **`123456`**（十二万三千四百五十六），用 `$cEn`（美式 `en-US`）得到的结果也是 **`123456`**！也就是说 `LanguagePrimitives` 转数字默认把 `,` 视为分组符号忽略掉，完全不按法语的小数逗号语义解析！对比 .NET 原生 `[double]::Parse('1234,56', $cFr)`：法语文化下精确返回 **`1234.56`**，而美式文化下返回 `123456`（`[double]::Parse` 才真正按文化小数点解析）。所以如果你的输入是本地化带小数逗号的数值字符串（如欧洲格式的 `'1.234,56'`），**不要靠 `LanguagePrimitives::ConvertTo`**，直接用 `[decimal]::Parse($s, $culture)` 或 `[double]::Parse($s, $culture)` 明确指定文化规则。

- **日期时间字符串转换 `DateTime` 时 `IFormatProvider` 文化参数确实生效（`fr-FR` 按 `dd/MM`，`en-US` 按 `MM/dd`）**：与上面数字逗号形成鲜明对比——本机 `$lp::ConvertTo('12/11/2026', [datetime], $cFr)` 得到的日期 `.ToString('yyyy-MM-dd')` 精确为 `'2026-11-12'`（2026 年 11 月 12 日，法语 dd/MM/yyyy 把 12 当日、11 当月）；而同一字符串用 `$cEn` 转换得到 **`'2026-12-11'`**（2026 年 12 月 11 日，美式 MM/dd 把 12 当月、11 当日）！所以日期解析传入正确的 `CultureInfo` 有效且必要，歧义斜杠日期在不同文化下会指向完全不同的日子。

- **字符串 `'1.5'`、`'2.5'` 转 `[int]` 采用银行家舍入（MidpointRounding.ToEven，四舍六入五取偶）而非四舍五入**：本机以 `InvariantCulture` 实测：`$lp::ConvertTo('1.5', [int], $cInv)` 精确为 `2`；`'2.5'` 转为 **`2`**（不是 3！）；负数同样： `'-1.5'` 转为 **`-2`**，`'-2.5'` 转为 **`-2`**（离 0 更远/偶数方向取整到 `-2`）——并且返回值类型确认是 `[int]`。这个行为与 PowerShell 里 `[int]'2.5'` 一致，写金融或精确计数代码时要留意 `2.5 -> 2` 的银行家舍入特性。

- **`ConvertTo(..., [bool])` 对字符串采用 PowerShell 语言真值规则（任何非空字符串都是 `$true`！），连 `'false'` 和 `'0'` 转出来都是 `$true`**：本机实测 `$lp::ConvertTo('false', [bool])` 返回 **`True`**、`$lp::ConvertTo('0', [bool])`（字符串 `'0'`）返回 **`True`**、`$lp::ConvertTo('yes', [bool])` 返回 `True`；只有空字符串 `''` 返回 `False`；整数 `0` 返回 `False`、整数 `1` 返回 `True`。而作为对比，.NET 的 `[System.Convert]::ToBoolean('false')` 精确返回 **`False`**！这是 PowerShell 新手最容易栽跟头的经典陷阱：从 JSON 文本或环境变量读到字符串 `'false'` 直接强转 `[bool]` 得到 `$true`——解析布尔配置字符串应当写显式判断（如 `$s -eq 'true'` 或与 `'true'/'false'` 不区分大小写比对，或用 `System.Convert::ToBoolean` 处理标准 true/false 文本并处理异常）。

- **枚举转换大小写不敏感、支持数字字符串值，非法枚举字符串抛内层 `PSInvalidCastException`；`TryConvertTo` 支持 `[ref]` 直接调用，失败时返回 `$false` 且把输出变量设为 `$null`（不是 `0`）**：本机用 `[System.IO.FileAccess]` 枚举（成员 `Read=1, Write=2, ReadWrite=3`）测试：`ConvertTo('Read', ...)` 得 `1`、`ConvertTo('read', ...)`（全小写）也得 **`1`**（大小写不敏感！）且 `.ToString()` 为 `'Read'`；传数字字符串 `'3'` 得枚举值 `ReadWrite`（`[int]` 为 `3`）；传 `'bogus_enum'` 时 `$lp::ConvertTo` 抛出异常，外层是 `MethodInvocationException`，`$_.Exception.InnerException.GetType().FullName` 精确为 `'System.Management.Automation.PSInvalidCastException'`。`TryConvertTo` 直接用 `[ref]` 在 PS 5.1 调用完全可行：`$r = 999; $ok = $lp::TryConvertTo('xyz', [int], [ref]$r)` 返回 `$false` 且 **`$null -eq $r` 为 `True`**（尽管调用前预置了 `999`，失败后被写回成了 `$null`！类型 `-is [int]` 也变成 False）；成功调用 `TryConvertTo('456', [int], [ref]$rOk)` 返回 `$true` 且 `$rOk` 为 `[int]` `456`。四参数带文化重载 `TryConvertTo('1.5', [int], $cEn, [ref]$r)` 同样可用：返回 `$true` 且值精确为 `2`（同样走银行家舍入）；传 `'not-a-number'` 返回 `$false`。`TryConvertTo` 转枚举 `'read'` 和 `'3'` 都成功，传 `'bogus_enum'` 在 `try` 块中正常执行到下一行、返回 `$false` 不抛错。

- **对象类型间转换的限制：`PSCustomObject` 不能靠 `LanguagePrimitives::ConvertTo` 转成 `[hashtable]`，而 `Hashtable` 传给目标 `[pscustomobject]` 会原样返回 `Hashtable`（不是 PSCustomObject）**：本机实测 `$lp::ConvertTo([pscustomobject]@{ Name = 'Alice'; Age = 30 }, [hashtable])` 抛错且内层异常类型精确为 `'System.Management.Automation.PSInvalidCastException'`——PS 引擎属性包不能直接通过 `LanguagePrimitives` 自动转成哈希表。反过来 `$lp::ConvertTo(@{ Name = 'Bob' }, [pscustomobject])` 返回对象的 `.GetType().FullName` 精确为 `'System.Collections.Hashtable'`（`.Name` 属性值为 `'Bob'`，原样透传没有重新包装！）；而作为对比原生类型字面量强转 `[pscustomobject]@{ Name = 'Bob' }` 得到的对象 `.GetType().Name` 是 `'PSCustomObject'`。想从 Hashtable 转 PSCustomObject 应该用 `[pscustomobject]$ht` 强转语法或构造器，而不是 `LanguagePrimitives::ConvertTo`。

## 操作与核心参数

下面这份 Windows PowerShell 5.1 可运行脚本演示安全地使用 `LanguagePrimitives` 做类型转换，并用自定义函数包装「按真字符串解析 bool」与「按文化解析小数」避免踩坑：

```powershell
$ErrorActionPreference = 'Stop'

function ConvertTo-StrictBool {
    param([object]$Value)
    if ($Value -is [bool]) { return $Value }
    $s = [string]$Value
    if ($s -ieq 'true') { return $true }
    if ($s -ieq 'false') { return $false }
    throw [System.FormatException]::new("Cannot parse boolean from string: $s")
}

function ConvertFrom-CultureNumber {
    param([string]$Text, [Globalization.CultureInfo]$Culture)
    return [double]::Parse($Text, $Culture)
}

function main {
    $lp = [System.Management.Automation.LanguagePrimitives]
    $cFr = [Globalization.CultureInfo]::GetCultureInfo('fr-FR')
    $cEn = [Globalization.CultureInfo]::GetCultureInfo('en-US')

    if ((ConvertTo-StrictBool 'false') -ne $false) { throw 'strict bool false failed' }
    if ((ConvertTo-StrictBool 'TRUE') -ne $true) { throw 'strict bool TRUE failed' }
    $lpBoolTrap = $lp::ConvertTo('false', [bool])
    if (-not $lpBoolTrap) { throw 'LP bool conversion should return true for non-empty string' }

    $numFr = ConvertFrom-CultureNumber '1234,56' $cFr
    if ($numFr -ne 1234.56) { throw "Culture double parse failed: $numFr" }
    if ($lp::ConvertTo('1234,56', [double], $cFr) -ne 123456) { throw 'LP comma behavior mismatch' }

    $dtFr = $lp::ConvertTo('12/11/2026', [datetime], $cFr)
    if ($dtFr.ToString('yyyy-MM-dd') -ne '2026-11-12') { throw 'fr-FR date mismatch' }

    $outVal = $null
    $ok = $lp::TryConvertTo('42', [int], [ref]$outVal)
    if (-not $ok -or $outVal -ne 42) { throw 'TryConvertTo success path failed' }
    $outBad = $null
    $okBad = $lp::TryConvertTo('bad', [int], [ref]$outBad)
    if ($okBad -or ($null -ne $outBad)) { throw 'TryConvertTo failure path mismatch' }

    $arr = $lp::ConvertTo('7', [int[]])
    if (-not ($arr -is [int[]]) -or $arr.Count -ne 1 -or $arr[0] -ne 7) { throw 'Scalar to array wrap failed' }

    $tokens = $null
    $errs = $null
    $null = [System.Management.Automation.Language.Parser]::ParseInput('[System.Management.Automation.LanguagePrimitives]::ConvertTo[int](1)', [ref]$tokens, [ref]$errs)
    if ($errs.Count -lt 1) { throw 'PS 5.1 generic method syntax should fail parsing' }

    $mDef = @($lp.GetMethods() | Where-Object { $_.Name -eq 'ConvertTo' -and $_.IsGenericMethodDefinition -and $_.GetParameters().Count -eq 1 })[0]
    $mClosed = $mDef.MakeGenericMethod([string])
    $viaGen = $mClosed.Invoke($null, [object[]]@(123))
    if ($viaGen -isnot [string] -or $viaGen -ne '123') { throw 'MakeGenericMethod conversion failed' }

    Write-Output 'LanguagePrimitives conversion safety checks passed'
}

main
```

| 本机实测精确结果 | 规则与陷阱说明 | 本机实测精确结果 |
|---|---|---|
| `LanguagePrimitives.ConvertTo(value, [type])` 数组相关 | 数组转标量字符串按空格拼成一个 `String`；标量转数组包装为长度 1 数组；数组转数组逐元素转 | `int[](1,2,3)` 转 `string` 得 `'1 2 3'`（长度 5 的单个字符串）；`'5'` 转 `int[]` 得长度 1 的 `[5]` |
| 数字字符串转换与 `,` 逗号 | 把 `,` 当分组符忽略，跨文化行为一致；不能用文化逗号解析小数点 | `'1234,56'` 转 decimal 在 `fr-FR` 和 `en-US` 下都得 `123456`；`[double]::Parse` 在 `fr-FR` 下得 `1234.56` |
| 日期转换与 `IFormatProvider` | 日期解析使用目标文化的日期格式规则（短日期模式），文化参数有效 | `'12/11/2026'` 在 `fr-FR` 下为 `'2026-11-12'`、在 `en-US` 下为 `'2026-12-11'` |
| 浮点/小数字符串转 `[int]` | 银行家舍入（`MidpointRounding.ToEven`） | `'1.5'->2`、`'2.5'->2`、`'-1.5'->-2`、`'-2.5'->-2` |
| 字符串转 `[bool]` | 非空字符串一律 `$true`（含 `'false'` 和 `'0'`），空字符串 `''` 为 `$false`；整数 `0` 为 `$false` | `ConvertTo('false',[bool])` 为 True、`ConvertTo('0',[bool])` 为 True；`[Convert]::ToBoolean('false')` 为 False |
| 枚举转换与 `TryConvertTo` | 枚举名忽略大小写、支持数字字符串；`TryConvertTo` 用 `[ref]` 传 out，失败返回 False 且变量被置 `$null` | `'read'` 转 FileAccess 得 `Read`；失败 `TryConvertTo` 把预置 `999` 覆盖为 `$null`；泛型方法用 `MakeGenericMethod` |

## 实战场景：解析外部配置文件和环境变量时正确处理 bool 字符串、本地化数字与异常类型

DevOps 工具链里最经典的隐蔽 bug 之一就是「配置里写了 `enabled=false`，结果程序行为还是 enabled=true」。根源在于很多人写 `$enabled = [bool]$env:FEATURE_ENABLED` 或 `$lp::ConvertTo($cfg.enabled, [bool])`——只要环境变量不是空字符串，PowerShell 的布尔转换规则就是 `$true`（本机用 `LanguagePrimitives::ConvertTo` 实测 `'false'`、`'0'`、`'yes'` 全部得到 `True`）！所以在解析配置文件、JSON 字符串值、环境变量这类**文本型布尔值**时，永远不要直接用 PowerShell 的 `[bool]` 强转或 `LanguagePrimitives::ConvertTo`；像核心示例里那样写一个显式的 `ConvertTo-StrictBool` 辅助函数（识别 `'true'`/`'false'` 忽略大小写并返回对应 bool，其他值抛 `FormatException` 明确报错，或者白名单支持 `'1'/'0'`、`'yes'/'no'`），把模糊输入直接挡在边界上。

第二个跨地区部署坑是数字与日期格式：如果你在面向多国家用户的系统中解析用户本地输入的数字金额，`ConvertTo` 会把逗号当千分位剥掉（本机实测 `fr-FR` 下 `'1234,56'` 也变成 `123456`，1000 倍错误！），因此本地化小数必须显式用 `[decimal]::Parse($text, $culture)` 或 `[double]::Parse` 指定 `CultureInfo`。而日期字符串用 `LanguagePrimitives::ConvertTo($s, [datetime], $culture)` 是正确传文化的（本机 `fr-FR` 的 `'12/11/2026'` 得 `2026-11-12`、美文化得 `2026-12-11`），但遇到「`'2026-12-11'` ISO 格式」或固定接口格式时，比 `ConvertTo` 更稳的是 `[datetime]::ParseExact($s, 'yyyy-MM-dd', [Globalization.CultureInfo]::InvariantCulture)`——明确格式模板就不会有美式/欧式日月颠倒的歧义。顺带记住舍入规则：`ConvertTo` 把浮点/小数字符串转整数走**银行家舍入（`2.5 -> 2`）**，如果业务要传统四舍五入用 `[Math]::Round($val, 0, [MidpointRounding]::AwayFromZero)` 显式指定。

第三个是 PowerShell 5.1 与 7+ 的代码兼容问题：如果你要在两台机器上共用一套 `.ps1` 模块，写泛型方法调用时别在模块顶层直接写 `[SomeType]::GenericMethod[int]($x)`——这在 PS 5.1 里**连脚本加载解析都过不去**（本机 `Parser::ParseInput` 实测产生 2 个语法错误，整个脚本文件会报解析错误无法运行！）。PS 5.1 兼容写法要么用非泛型重载（`LanguagePrimitives` 的 2 参/3 参非泛型 `ConvertTo` 和 3 参/4 参非泛型 `TryConvertTo` 完全够日常用，本机实测 `TryConvertTo($v, [type], [ref]$out)` 和 `TryConvertTo($v, [type], $culture, [ref]$out)` 直接调用都正常），要么像核心代码那样用反射 `MakeGenericMethod` 包装在一个小 helper 函数里。最后捕获 `LanguagePrimitives::ConvertTo` 异常时记住它的双层包装结构：PS 静态方法调用抛出的外层通常是 `MethodInvocationException`，真正的转换失败原因在 `$_.Exception.InnerException`（通常是 `PSInvalidCastException`），写用户友好错误提示时读内层 `.Message` 会更清楚。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$lines = New-Object System.Collections.Generic.List[string]
function Add-Out($k, $v) {
    if ($v -is [bool]) { $s = $v.ToString().ToLower() } else { $s = [string]$v }
    $lines.Add(("{0}={1}" -f $k, $s))
}

$lp = [System.Management.Automation.LanguagePrimitives]
$cFr = [System.Globalization.CultureInfo]::GetCultureInfo('fr-FR')
$cEn = [System.Globalization.CultureInfo]::GetCultureInfo('en-US')
$cInv = [System.Globalization.CultureInfo]::InvariantCulture

$rStr = $lp::ConvertTo([int]42, [string])
$rArrStr = $lp::ConvertTo([int[]]@(1, 2, 3), [string])
Add-Out 'ConvertTo_scalar_to_string_and_int_array_joins_with_space_into_one_string_bool' (($rStr -is [string]) -and ($rStr -eq '42') -and ($rArrStr -is [string]) -and ($rArrStr.GetType().FullName -eq 'System.String') -and ($rArrStr -eq '1 2 3') -and ($rArrStr.Length -eq 5))

$fromArr = $lp::ConvertTo([string[]]@('10', '20'), [int[]])
$fromScalar = $lp::ConvertTo('5', [int[]])
Add-Out 'ConvertTo_string_array_to_int_array_elementwise_and_scalar_wraps_len1_bool' (($fromArr -is [int[]]) -and ($fromArr.Count -eq 2) -and ($fromArr[0] -eq 10) -and ($fromArr[1] -eq 20) -and ($fromScalar -is [int[]]) -and ($fromScalar.Count -eq 1) -and ($fromScalar[0] -eq 5))

$nFr = $lp::ConvertTo('1234,56', [decimal], $cFr)
$nEn = $lp::ConvertTo('1234,56', [decimal], $cEn)
$pFr = [double]::Parse('1234,56', $cFr)
$pEn = [double]::Parse('1234,56', $cEn)
Add-Out 'ConvertTo_comma_stripped_as_group_separator_in_both_cultures_unlike_double_Parse_bool' (($nFr -eq 123456) -and ($nEn -eq 123456) -and ($pFr -eq 1234.56) -and ($pEn -eq 123456))

$dFr = $lp::ConvertTo('12/11/2026', [datetime], $cFr)
$dEn = $lp::ConvertTo('12/11/2026', [datetime], $cEn)
Add-Out 'ConvertTo_datetime_respects_IFormatProvider_day_month_vs_month_day_bool' (($dFr.ToString('yyyy-MM-dd') -eq '2026-11-12') -and ($dEn.ToString('yyyy-MM-dd') -eq '2026-12-11'))

Add-Out 'ConvertTo_string_to_int_uses_banker_rounding_to_even_pos_and_neg_bool' (($lp::ConvertTo('1.5', [int], $cInv) -eq 2) -and ($lp::ConvertTo('2.5', [int], $cInv) -eq 2) -and ($lp::ConvertTo('-1.5', [int], $cInv) -eq -2) -and ($lp::ConvertTo('-2.5', [int], $cInv) -eq -2) -and ($lp::ConvertTo('2.5', [int], $cInv) -is [int]))

$bF = $lp::ConvertTo('false', [bool])
$bZeroStr = $lp::ConvertTo('0', [bool])
$bYes = $lp::ConvertTo('yes', [bool])
$bEmpty = $lp::ConvertTo('', [bool])
$bZeroInt = $lp::ConvertTo(0, [bool])
$bOneInt = $lp::ConvertTo(1, [bool])
$sysB = [System.Convert]::ToBoolean('false')
Add-Out 'ConvertTo_bool_non_empty_string_always_true_unlike_Convert_ToBoolean_bool' ($bF -and $bZeroStr -and $bYes -and (-not $bEmpty) -and (-not $bZeroInt) -and $bOneInt -and (-not $sysB))

$e1 = $lp::ConvertTo('Read', [System.IO.FileAccess])
$e2 = $lp::ConvertTo('read', [System.IO.FileAccess])
$e3 = $lp::ConvertTo('3', [System.IO.FileAccess])
$enumInner = ''
try { $null = $lp::ConvertTo('bogus_enum', [System.IO.FileAccess]) } catch { $enumInner = $_.Exception.InnerException.GetType().FullName }
Add-Out 'ConvertTo_enum_case_insensitive_numeric_string_bogus_inner_PSInvalidCast_bool' (([int]$e1 -eq 1) -and ([int]$e2 -eq 1) -and ($e2.ToString() -eq 'Read') -and ([int]$e3 -eq 3) -and ($e3.ToString() -eq 'ReadWrite') -and ($enumInner -eq 'System.Management.Automation.PSInvalidCastException'))

$rBad = 999
$okBad = $lp::TryConvertTo('xyz', [int], [ref]$rBad)
$rOk = $null
$okOk = $lp::TryConvertTo('456', [int], [ref]$rOk)
Add-Out 'TryConvertTo_ref_failure_returns_false_and_sets_out_null_even_pre999_success_sets_int_bool' ((-not $okBad) -and ($null -eq $rBad) -and $okOk -and ($rOk -is [int]) -and ($rOk -eq 456))

Write-Output ($lines -join "`n")
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
ConvertTo_scalar_to_string_and_int_array_joins_with_space_into_one_string_bool=true
ConvertTo_string_array_to_int_array_elementwise_and_scalar_wraps_len1_bool=true
ConvertTo_comma_stripped_as_group_separator_in_both_cultures_unlike_double_Parse_bool=true
ConvertTo_datetime_respects_IFormatProvider_day_month_vs_month_day_bool=true
ConvertTo_string_to_int_uses_banker_rounding_to_even_pos_and_neg_bool=true
ConvertTo_bool_non_empty_string_always_true_unlike_Convert_ToBoolean_bool=true
ConvertTo_enum_case_insensitive_numeric_string_bogus_inner_PSInvalidCast_bool=true
TryConvertTo_ref_failure_returns_false_and_sets_out_null_even_pre999_success_sets_int_bool=true
```

![PowerShell LanguagePrimitives 类型转换实测：数组转字符串、逗号剥除、文化日期、bool 真值与 TryConvertTo 终端实测输出截图](/images/ps-languageprimitives-convert-output.png)

基础脚本 8 行全部为 `true`（在 `$ErrorActionPreference = 'Stop'` 下运行，所有预期异常均在局部 try/catch 中捕获验证）。前 4 行验证数组/字符串转换和数值/日期文化规则：`ConvertTo_scalar_to_string_and_int_array_joins_with_space_into_one_string_bool=true` 确认标量 42 转字符串 `'42'` 且 `int[](1,2,3)` 转成 `'1 2 3'` 单个长度为 5 的字符串；`ConvertTo_string_array_to_int_array_elementwise_and_scalar_wraps_len1_bool=true` 核对 `['10','20']` 逐元素转为 `[10,20]` 与标量 `'5'` 包装为 `[5]`；`ConvertTo_comma_stripped_as_group_separator_in_both_cultures_unlike_double_Parse_bool=true` 精确比对 LP 在 fr/en 下都得 `123456` 而 `double.Parse` 分别得 `1234.56` 和 `123456`；`ConvertTo_datetime_respects_IFormatProvider_day_month_vs_month_day_bool=true` 精确核对两个格式化日期字符串 `'2026-11-12'` 与 `'2026-12-11'`。

后 4 行验证舍入、bool、枚举和 `TryConvertTo`：`ConvertTo_string_to_int_uses_banker_rounding_to_even_pos_and_neg_bool=true` 确认 `1.5/2.5/-1.5/-2.5` 转为 `2/2/-2/-2` 且类型为 `[int]`；`ConvertTo_bool_non_empty_string_always_true_unlike_Convert_ToBoolean_bool=true` 同时核对 LP 的 6 个 bool 结果和 `System.Convert::ToBoolean('false')` 为 `False`；`ConvertTo_enum_case_insensitive_numeric_string_bogus_inner_PSInvalidCast_bool=true` 验证枚举 `'read'` 忽略大小写、`'3'` 转为 `ReadWrite(3)` 及 bogus 字符串内层异常完整类名；`TryConvertTo_ref_failure_returns_false_and_sets_out_null_even_pre999_success_sets_int_bool=true` 精确确认失败后 `$r` 从 `999` 被改为 `$null` 且成功路径返回 `[int]` `456`。

## 常见报错与排查对照

在 PowerShell 中进行类型转换时的常见误区，对照下表选择正确 API：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `[bool]'false'` 或 `ConvertTo('false', [bool])` 得到 `$true` | PowerShell 语言布尔转换规则：非空字符串一律视为真值 | 解析文本布尔值用显式字符串比较（如 `-ieq 'true'` / `-ieq 'false'`）或 `ConvertTo-StrictBool` 函数 |
| 法语/德语环境用户输入 `'12,5'` 想转成 `12.5` 结果变成 `125` | LP 数字转换把逗号当分组符剥掉，不按文化小数点处理 | 用 `[double]::Parse($text, $culture)` 或 `[decimal]::Parse($text, $culture)` 解析本地化数字 |
| 在 PS 5.1 模块里写 `[LanguagePrimitives]::ConvertTo[int]('5')` 整个脚本无法运行 | PS 5.1 不支持泛型方法 `[T]` 方括号调用语法（PS 7.1+ 才支持），解析期报 2 个语法错误 | PS 5.1 改用非泛型重载 `::ConvertTo('5', [int])` 或反射 `MakeGenericMethod([int])` |
| `ConvertTo` 把 `'2.5'` 转成 `2` 而不是 `3` | 默认使用银行家舍入（MidpointRounding.ToEven） | 需要四舍五入远离零时用 `[Math]::Round` 显式传 `AwayFromZero` |
| `TryConvertTo` 失败后读取输出变量拿到 `999`（预置值）或期待拿到 `0` | PS 中通过 `[ref]` 调用时失败分支会把变量覆写为 `$null`（不是保留旧值也不是 0） | 只在返回值为 `$true` 时信任输出变量，失败后按 `$null` 处理 |
| 用 `LanguagePrimitives::ConvertTo($ht, [pscustomobject])` 想把 Hashtable 变对象结果还是 Hashtable | LP 对该目标类型的转换是直接透传对象引用，不做类型重造；反方向 PSCustomObject 转 Hashtable 则报错 | 从 Hashtable 构造 PSCustomObject 直接用 `[pscustomobject]$ht` 强转 |

## 进阶实测：四参 TryConvertTo 文化重载、泛型语法解析错误数、MakeGenericMethod 异常包装与类型透传

进阶脚本 5 项检查全部为 `true`，覆盖 `TryConvertTo` 文化重载、PS 5.1 语法层限制及对象转换边界。

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$lines = New-Object System.Collections.Generic.List[string]
function Add-Out($k, $v) {
    if ($v -is [bool]) { $s = $v.ToString().ToLower() } else { $s = [string]$v }
    $lines.Add(("{0}={1}" -f $k, $s))
}

$lp = [System.Management.Automation.LanguagePrimitives]
$cEn = [System.Globalization.CultureInfo]::GetCultureInfo('en-US')

$r3 = $null
$okR3 = $lp::TryConvertTo('1.5', [int], $cEn, [ref]$r3)
$r4 = 88
$okR4 = $lp::TryConvertTo('not-a-number', [double], $cEn, [ref]$r4)
Add-Out 'TryConvertTo_4arg_culture_overload_rounds_1_5_to_2_and_returns_false_on_bad_bool' ($okR3 -and ($r3 -eq 2) -and (-not $okR4))

$eA = $null
$okEA = $lp::TryConvertTo('read', [System.IO.FileAccess], [ref]$eA)
$eB = $null
$okEB = $lp::TryConvertTo('3', [System.IO.FileAccess], [ref]$eB)
$reachedAfterBad = $false
$eC = $null
$okEC = $true
try {
    $okEC = $lp::TryConvertTo('bogus_enum', [System.IO.FileAccess], [ref]$eC)
    $reachedAfterBad = $true
} catch {}
Add-Out 'TryConvertTo_enum_case_insensitive_numeric_and_bogus_false_without_throwing_bool' ($okEA -and ($eA -eq [System.IO.FileAccess]::Read) -and $okEB -and ([int]$eB -eq 3) -and $reachedAfterBad -and (-not $okEC) -and ($null -eq $eC))

$tokens = $null
$errs = $null
$null = [System.Management.Automation.Language.Parser]::ParseInput('[System.Management.Automation.LanguagePrimitives]::ConvertTo[int](42)', [ref]$tokens, [ref]$errs)
$oneP = @($lp.GetMethods() | Where-Object { $_.Name -eq 'ConvertTo' -and $_.GetParameters().Count -eq 1 -and $_.IsGenericMethodDefinition })
$closedStr = $oneP[0].MakeGenericMethod([string])
$gs = $closedStr.Invoke($null, [object[]]@([int]42))
Add-Out 'PS5_1_generic_method_bracket_syntax_parse_errors_2_MakeGenericMethod_works_bool' (($errs.Count -eq 2) -and ($oneP.Count -ge 1) -and ($gs -is [string]) -and ($gs -eq '42'))

$gInt = $oneP[0].MakeGenericMethod([int])
$gOuter = ''
$gInner = ''
try {
    $null = $gInt.Invoke($null, [object[]]@('xyz'))
} catch {
    $gOuter = $_.Exception.GetType().FullName
    $gInner = $_.Exception.InnerException.GetType().FullName
}
Add-Out 'reflection_Invoke_generic_ConvertTo_int_bad_string_outer_MethodInvocation_inner_PSInvalidCast_bool' (($gOuter -eq 'System.Management.Automation.MethodInvocationException') -and ($gInner -eq 'System.Management.Automation.PSInvalidCastException'))

$htBadInner = ''
try {
    $null = $lp::ConvertTo([pscustomobject]@{ Name = 'Alice'; Age = 30 }, [hashtable])
} catch {
    $htBadInner = $_.Exception.InnerException.GetType().FullName
}
$htViaLP = $lp::ConvertTo(@{ Name = 'Bob' }, [pscustomobject])
$htViaCast = [pscustomobject]@{ Name = 'Bob' }
Add-Out 'ConvertTo_PSCustomObject_to_Hashtable_fails_Hashtable_to_pscustomobject_noop_unlike_cast_bool' (($htBadInner -eq 'System.Management.Automation.PSInvalidCastException') -and ($htViaLP.GetType().FullName -eq 'System.Collections.Hashtable') -and ($htViaLP.Name -eq 'Bob') -and ($htViaCast.GetType().Name -eq 'PSCustomObject'))

Write-Output ($lines -join "`n")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
TryConvertTo_4arg_culture_overload_rounds_1_5_to_2_and_returns_false_on_bad_bool=true
TryConvertTo_enum_case_insensitive_numeric_and_bogus_false_without_throwing_bool=true
PS5_1_generic_method_bracket_syntax_parse_errors_2_MakeGenericMethod_works_bool=true
reflection_Invoke_generic_ConvertTo_int_bad_string_outer_MethodInvocation_inner_PSInvalidCast_bool=true
ConvertTo_PSCustomObject_to_Hashtable_fails_Hashtable_to_pscustomobject_noop_unlike_cast_bool=true
```

`TryConvertTo_4arg_culture_overload_rounds_1_5_to_2_and_returns_false_on_bad_bool=true` 验证四参数带文化重载 `TryConvertTo('1.5', [int], $cEn, [ref]$r)` 返回 `$true` 且 `$r -eq 2`，传非法数字字符串时返回 `$false`。`TryConvertTo_enum_case_insensitive_numeric_and_bogus_false_without_throwing_bool=true` 确认 `TryConvertTo` 对枚举 `'read'` 返回 `FileAccess.Read`、`'3'` 转为整数数值 `3`，而 `'bogus_enum'` 在 `try` 块中顺利执行到 catch 之后的语句（`$reachedAfterBad` 为 True）返回 `$false` 且 `$eC` 为 `$null`，全程不抛异常。

`PS5_1_generic_method_bracket_syntax_parse_errors_2_MakeGenericMethod_works_bool=true` 用 PowerShell 自己的语言解析器 `Parser::ParseInput` 实测泛型方法方括号字符串产生精确 `2` 个解析错误，同时用 `GetMethods()` 筛选出 `IsGenericMethodDefinition` 且参数数为 1 的 `ConvertTo` 定义，经 `MakeGenericMethod([string])` 反射调用 `42` 得到精确 `string` `'42'`；`reflection_Invoke_generic_ConvertTo_int_bad_string_outer_MethodInvocation_inner_PSInvalidCast_bool=true` 核对坏输入 `'xyz'` 经该反射调用抛出外层精确 `'System.Management.Automation.MethodInvocationException'` 与内层精确 `'System.Management.Automation.PSInvalidCastException'`。

`ConvertTo_PSCustomObject_to_Hashtable_fails_Hashtable_to_pscustomobject_noop_unlike_cast_bool=true` 精确验证三个结果：PSCustomObject 转 Hashtable 内层异常为 `PSInvalidCastException`；LP 转 Hashtable 到 `[pscustomobject]` 结果仍是 `System.Collections.Hashtable`（值为 Bob 正常）；原生 `[pscustomobject]@{...}` 强转得到的类型名精确为 `PSCustomObject`。

## 注意事项与适用边界

- `LanguagePrimitives` 是 PowerShell 引擎内部公开类型，随 PowerShell 版本演进行为可能微调——本文结果基于 Windows PowerShell 5.1.26100.10248 实测，在 PowerShell 7.x 上复用时请对关键边界（如泛型语法支持）重新做版本判断或小测试。
- 反射 `MethodInfo.Invoke` 抛出的异常统一包在 `System.Reflection.TargetInvocationException`（外层再经 PS 调用包成 `MethodInvocationException`）里，排查错误时沿 `.InnerException` 链逐层看真实原因。
- `TryConvertTo` 返回 `$false` 只代表「类型转换失败」，不区分「格式写错」和「值超出目标范围（溢出）」——需要向用户展示具体失败原因时用 `try { ConvertTo } catch` 获取异常消息。
- 文化 `CultureInfo.GetCultureInfo('fr-FR')` 等依赖系统区域数据——Windows 开启「Beta: 使用 Unicode UTF-8 提供全球语言支持」或精简容器镜像可能影响部分非标准区域格式细节，跨环境关键格式优先用 `InvariantCulture` 加明确格式字符串。
