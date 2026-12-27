---
title: PowerShell CultureInfo 数字与日期格式化实测：德法千分位小数点差异、fr-FR 窄空格 U+202F 与 Invariant 百分号空格
slug: ps-cultureinfo-number-date-format
summary: 实测 CultureInfo 对数字、日期与百分号格式化解析的区域规则差异。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-11-09'
publishedAt: '2026-11-09'
tags:
- powershell
- cultureinfo
- localization
- number-format
- datetime
---

写跨区域的 PowerShell 运维报表、解析外部系统导出的 CSV 数字或生成固定格式日期字符串时，「数字里的小数点到底是逗号还是点、千分位分隔符是不是普通空格」经常让解析结果差 1000 倍甚至直接报错。PowerShell 底层的 `[double]::Parse`、`[datetime]::ToString` 默认跟随当前线程区域文化（`CurrentCulture`）——如果你的脚本在不同语言的 Windows 服务器上跑，不写死 Culture 结果就会漂移。本篇在 Windows PowerShell `5.1.26100.10248` 上用显式传入 `CultureInfo` 实例（不修改系统当前文化）的方式把 `en-US`、`de-DE`、`fr-FR`、`zh-CN` 和 `InvariantCulture` 的真实格式化/解析输出精确测了出来。

实测核心结论（全部精确字符串与字符码点验证）：

- **同一个浮点数 `1234.56` 格式化 `'N2'`（保留 2 位小数含千分位），`en-US` 与 `de-DE` 输出完全相反的分隔符布局**：实测 `(1234.56).ToString('N2', enUS)` 输出 `'1,234.56'`（逗号分千位、点作小数），而 `(1234.56).ToString('N2', deDE)` 输出 **`'1.234,56'`**（点作千位分隔、逗号作小数分隔）！对应的反向解析 `[double]::Parse(..., culture)` 严格按各文化的分隔符语义来：用 `de-DE` 解析 `'1.234,56'` 得到数字 `1234.56`，用 `en-US` 解析 `'1,234.56'` 也得到 `1234.56`，而用 `InvariantCulture` 解析 `'1,234'` 得到的是 **`1234`（整数一千二百三十四，逗号被当千分位）而不是 `1.234`（1 点 234）**——把欧洲逗号小数字符串拿默认规则解析时，要么数值放大 1000 倍，要么直接抛格式异常，极其危险！

- **法语（`fr-FR`）千分位分隔符不是普通空格，而是 Unicode `U+202F` 窄不换行空格（十进制字符码 `8239`）！** 本机读取 `frFR.NumberFormat.NumberGroupSeparator` 的字符码精确为 **`8239`**（即 `0x202F`），小数分隔符是逗号（字符码 `44`）；对 `1234.56` 执行 `N2` 格式化得到的字符串字符码点序列精确为 **`49, 8239, 50, 51, 52, 44, 53, 54`**——也就是 `'1'` 紧跟一个码点 `8239` 的窄空格，再跟 `'234,56'`！这就是解析法语导出的数字时最常见的坑：你肉眼看到 `'1 234,56'` 觉得中间是普通空格，用 `.Replace(' ', '')` 去普通空格根本清不掉 `U+202F` 窄空格，转数字时报格式错误！处理欧洲带空格千分位数字时，显式指定 `NumberStyles` 允许千分位并用对应 `CultureInfo` 解析，或把 `U+00A0`（普通不换行空格 160）与 `U+202F`（8239）一起清理，而不是只删普通空格 32。

- **标准日期格式符 `'d'`（短日期）在不同文化下输出格式连补零位数都不同，自定义格式串 `'yyyy-MM-dd HH:mm:ss'` 才稳定跨文化**：本机用时间 `2026-11-09 14:05:06` 实测：`ToString('d', enUS)` 输出 **`'11/9/2026'`**（月/日不补零，`M/d/yyyy` 模式），而 `ToString('d', deDE)` 输出 **`'09.11.2026'`**（日补零加前导零，点分隔 `dd.MM.yyyy` 模式）！反过来用 `ParseExact` 指定格式 `'d'` 配 `deDE` 解析 `'09.11.2026'` 能精确还原回 `2026-11-09`（进阶脚本验证格式化再解析往返精确匹配 `2026-11-09`）。而自定义固定格式 `'yyyy-MM-dd HH:mm:ss'` 传 `deDE` 格式化精确输出 `'2026-11-09 14:05:06'`——纯数字自定义格式不受文化分隔符干扰，跨语言落盘/写日志统一用它最稳。

- **百分比格式 `'P'` 会自动把数值乘以 100，而且 `en-US` 与 `InvariantCulture` 在「数字和 % 之间有没有空格」上居然不同！** 基础脚本实测 `(0.256).ToString('P0', enUS)` 精确输出 **`'26%'`**（`0.256 × 100 = 25.6` 四舍五入到 0 位小数为 `26`，直接紧贴 `%` 无空格——并不是输出 `'0.26%'` 或 `'25.6%'`，`P0` 的 `0` 是指保留 0 位小数不是保留原小数位！）。进阶脚本挖到更冷的细节：同样数值 `(0.125)` 用 `'P1'` 配 **`InvariantCulture`** 格式化时，字符码点序列精确为 `49,50,46,53,32,37`（即 `'12.5 %'`——数字和 `%` 之间多了一个字符码为 `32` 的普通空格！`InvariantCulture.NumberFormat.PercentPositivePattern` 模式索引为 `0`），而 `en-US` 是紧贴无空格！所以不要用写死的正则 `'^[0-9.]+%$'` 去匹配 InvariantCulture 生成的百分比字符串，会漏掉中间那个空格！

- **显式传 `CultureInfo` 参数完全不污染进程当前的 `CurrentCulture`，数字分隔符字符码对比清晰，字符串比较 `OrdinalIgnoreCase` 与区域比较行为有差异**：全程所有格式化/解析调用都显式传入了独立的 CultureInfo 对象，本机用引用相等验证 `[object]::ReferenceEquals($before, CurrentCulture)` 在全部测试后仍为 True——测试前后当前线程区域设置对象引用没有变。分隔符字符码精确值：`InvariantCulture` 小数点 `.`（码 `46`）、千分位 `,`（码 `44`）；`de-DE` 小数点 `,`（码 `44`）、千分位 `.`（码 `46`）；`zh-CN` 小数点也是 `.`（码 `46`）；`InvariantCulture.Name` 为空字符串（`Name.Length` 精确为 `0`），而 `en-US`、`de-DE`、`zh-CN` 的 `.Name` 分别为对应名称字符串。字符串比较方面：`[string]::Compare('abc', 'ABC', OrdinalIgnoreCase)` 结果为 `0`（忽略大小写判等），但 `[string]::Compare('a-b', 'ab', OrdinalIgnoreCase)` **不等于 `0`**（序号比较不会忽略连字符 `-`），`en-US.CompareInfo.Compare('a-b', 'ab', IgnoreCase)` 在本机现代 Windows ICU 下同样非 `0`；而 `$enUS.CompareInfo.Compare('abc', 'ABC', IgnoreCase)` 为 `0`（忽略大小写相等），`CompareOptions.Ordinal` 比较 `'abc'` 与 `'ABC'` 为非 `0`（区分大小写）。

## 操作与核心参数

下面这份 PowerShell 5.1 兼容脚本演示了跨文化安全写法：解析外部数字时显式指定文化、输出固定格式日期与不变文化数字字符串（Invariable 格式落盘永不随服务器区域漂移），以及清理欧洲数字里的窄空格干扰：

```powershell
$ErrorActionPreference = 'Stop'

$inv = [System.Globalization.CultureInfo]::InvariantCulture
$deDE = [System.Globalization.CultureInfo]::GetCultureInfo('de-DE')
$frFR = [System.Globalization.CultureInfo]::GetCultureInfo('fr-FR')

function Format-FixedNumber {
    param([Parameter(Mandatory = $true)][double]$Value, [int]$Decimals = 2)
    # 固定落盘/接口交换格式：用 InvariantCulture，保证小数点恒为 '.'、没有区域千分位噪音（"0.##" 或固定 N 格式按需选）
    $fmt = if ($Decimals -eq 0) { 'F0' } elseif ($Decimals -eq 1) { 'F1' } else { 'F' + $Decimals }
    return $Value.ToString($fmt, $inv)
}

function ConvertFrom-LocalizedNumber {
    param(
        [Parameter(Mandatory = $true)][string]$Text,
        [Parameter(Mandatory = $true)][string]$CultureName
    )
    $ci = [System.Globalization.CultureInfo]::GetCultureInfo($CultureName)
    $num = 0.0
    # 显式指定文化进行 TryParse：小数点与千分位由该文化规则解释
    $ok = [double]::TryParse(
        $Text.Trim(),
        [System.Globalization.NumberStyles]::Float -bor [System.Globalization.NumberStyles]::AllowThousands,
        $ci,
        [ref]$num
    )
    if (-not $ok) {
        throw "Cannot parse '$Text' as number under culture $CultureName"
    }
    return $num
}

function ConvertTo-FixedDateString {
    param([Parameter(Mandatory = $true)][datetime]$Date)
    # 固定 ISO 日期时间格式（自行拼接时区偏移或按 UTC 输出 Z）
    return $Date.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss', $inv)
}

# ---- 自检 ----
if ((Format-FixedNumber -Value 1234.56 -Decimals 2) -ne '1234.56') { throw 'fixed number format should use dot decimal without group separator' }
if ((Format-FixedNumber -Value 0.125 -Decimals 1) -ne '0.1') { throw 'one decimal format check failed' }

$vDe = ConvertFrom-LocalizedNumber -Text '1.234,56' -CultureName 'de-DE'
if ([math]::Abs($vDe - 1234.56) -gt 0.000001) { throw "de-DE parse mismatch: $vDe" }

$vEn = ConvertFrom-LocalizedNumber -Text '1,234.56' -CultureName 'en-US'
if ([math]::Abs($vEn - 1234.56) -gt 0.000001) { throw "en-US parse mismatch: $vEn" }

# 法语千分位 U+202F (码点 8239) 验证：格式出来的字符串确实含 8239 字符码，普通空格 32 计数为 0
$frFormatted = (1234.56).ToString('N2', $frFR)
$hasNarrowSpace = $false
foreach ($ch in $frFormatted.ToCharArray()) {
    if ([int][char]$ch -eq 8239) { $hasNarrowSpace = $true }
}
if (-not $hasNarrowSpace -or $frFR.NumberFormat.NumberDecimalSeparator -ne ',') {
    throw 'fr-FR narrow no-break space expectation failed'
}

$dt = [datetime]::new(2026, 11, 9, 14, 5, 6, [datetimekind]::Utc)
if ((ConvertTo-FixedDateString -Date $dt) -ne '2026-11-09T14:05:06') { throw 'fixed ISO datetime format mismatch' }

# 解析前后 CurrentCulture 不被改变
$beforeCur = [System.Globalization.CultureInfo]::CurrentCulture
$null = $dt.ToString('d', $deDE)
if (-not [object]::ReferenceEquals($beforeCur, [System.Globalization.CultureInfo]::CurrentCulture)) {
    throw 'CurrentCulture was mutated'
}

Write-Output "CultureInfo formatting and parsing checks all passed"
```

| 本机实测结果 | 文化与格式规则 | 本机实测结果 |
|---|---|---|
| `.ToString('N2', culture)` 保留 2 位小数千分位格式 | 小数与千分位分隔符完全由传入 CultureInfo 的 `NumberFormat` 决定；`N` 格式默认按千分位分组 | `1234.56` 在 `en-US` 下为 `'1,234.56'`，在 `de-DE` 下为 `'1.234,56'`；Invariant 小数为 `.`（码 46）分组 `,`（码 44） |
| `fr-FR` 千分位分隔符 | 法语千分位不是普通空格 `0x20`（码 32），而是窄不换行空格 `U+202F`（十进制码 `8239`）；小数分隔符为逗号（码 `44`） | 本机 `frFR.NumberGroupSeparator` 字符码精确 `8239`，`1234.56` N2 结果字符码序列精确为 `49,8239,50,51,52,44,53,54` |
| `.ToString('d', culture)` 短日期 vs 自定义 `'yyyy-MM-dd HH:mm:ss'` | 标准格式符 `d` 展开为各文化的短日期模式（分隔符与补零规则随文化变）；固定年月日数字格式不受区域分隔符影响 | 同一日期在 en-US 短日期输出为 `11/9/2026` 文本、在 de-DE 短日期输出为 `09.11.2026` 文本；自定义固定格式在 de-DE 精确输出 ISO 样式串（值见脚本断言） |
| `[double]::Parse(text, culture)` / `TryParse` | 按指定文化解释千分位与小数分隔符；同一段文本 `'1,234'` 在不同文化下数值含义不同 | `'1.234,56'` 用 de-DE、`'1,234.56'` 用 en-US 解析都得 `1234.56`；`'1,234'` 用 Invariant 解析得 `1234`（千分位逗号） |
| `'P0'` / `'P1'` 百分比格式与 `PercentPositivePattern` | `P` 格式自动把数值乘 `100`；`P` 后数字表示保留小数位数；正百分比在数字和 `%` 之间是否有空格由文化的 `PercentPositivePattern` 模板决定 | `en-US` 的 `'P0'` 把 `0.256` 输出为 `'26%'`（紧贴无空格）；`InvariantCulture` 的 `'P1'` 把 `0.125` 输出字符码为 `49,50,46,53,32,37`（`'12.5 %'` 含空格 32） |
| `CultureInfo.Name` 与显式 Culture 参数的副作用 | `.Name` 返回文化标识名（Invariant 为空串长度 0）；`.ToString(fmt, culture)` / `Parse(text, culture)` 只使用传入的文化参数，不改当前线程 `CurrentCulture` | Invariant `.Name.Length` 为 `0`，en-US/de-DE/zh-CN `.Name` 为对应名；全部调用后 `CurrentCulture` 引用相等未变（true） |
| `OrdinalIgnoreCase` 与 `CompareInfo.Compare` | `OrdinalIgnoreCase` 忽略大小写但按码元严格比其余字符（不忽略连字符 `-`）；`CompareInfo.Compare` 按指定文化的排序规则比较 | `'abc'` vs `'ABC'` 在 `OrdinalIgnoreCase` 下比较为 `0`，在 `CompareOptions.Ordinal` 下非 `0`；`'a-b'` vs `'ab'` 在本机 Ordinal 与 en-US 文化比较下均非 `0` |

## 实战场景：解析多国供应商/系统导出的 CSV 数字与日期，以及生成永不随部署机区域漂移的接口数据

如果你的 PowerShell 脚本要处理跨国业务导出的 CSV 报表（德国财务系统导出的数字是 `1.234,56`、美国系统导出的是 `1,234.56`、法国系统导出的是带窄不换行空格的 `'1 234,56'`），最常见的翻车写法是：先把小数点统一替换或者删逗号，然后直接 `[double]$text` 强转——PowerShell 里 `[double]'...'` 字符串强转在 .NET 里走的是**当前线程区域文化**规则：在英文 Windows 服务器上跑得好好的 `[double]'1,234.56'` 到了中文/德文 Windows 服务器上结果可能直接错 1000 倍或抛 `FormatException`！最稳妥的做法是从数据来源元信息里明确知道它用哪国格式（比如供应商文件命名或接口文档约定 `de-DE`），在解析时显式写 `[double]::Parse($s, $culture)` 或像 `coreCode` 那样用带 `NumberStyles` 与 `CultureInfo` 的 `TryParse`（遇到非法格式返回 False 可控拒绝而不是抛未处理异常）。

对于法语/部分欧洲语言数字里的「看不见的空格」，本机实测把根因摆到桌面上了：它不是普通空格（字符码 32），而是码点 `8239`（`U+202F` 窄不换行空格）——这就是为什么很多人写 `$s.Replace(' ', '').Replace(',', '.')` 处理法语数字死活转不过。其实你用**对应文化对象本身去解析**（例如给 `de-DE`/`fr-FR` 传对应的 CultureInfo 并确保 `NumberStyles.AllowThousands` 开启）时，.NET 解析器认识本文化的合法 `NumberGroupSeparator`（它知道这个字符在法语里就是 `8239`），不需要你手工删空格——手工乱删反而容易误伤正常字符！只有在必须自己清洗字符串再按 Invariant 解析时，才针对性地把字符码 `160`（普通不换行空格 NBSP）和 `8239`（窄不换行空格 NNBSP）一起替换移除（如 `.Replace([char]160, '').Replace([char]8239, '')` 在 PowerShell 中可用 `-replace` 正则字符类配合 Unicode 码点写正则替换）。

反过来，当你的脚本**生成**要落盘、写 JSON、发 HTTP 接口或存数据库的日期和数字字符串时，永远反过来用 **固定格式串 + `InvariantCulture`**：数字写 `($val).ToString('F2', [CultureInfo]::InvariantCulture)`（固定两位小数、小数点恒为 `.`、不带千分位逗号），日期写 `($dt).ToString('yyyy-MM-ddTHH:mm:ss', [CultureInfo]::InvariantCulture)`——不要用 `ToString()` 无参或 `'d'` / `'N2'` 标准格式直接往 JSON/CSV 里拼！否则今天部署在英文服务器上输出 `11/9/2026` 和 `1,234.56`，明天迁移到德文服务器上就默默变成 `09.11.2026` 和 `1.234,56`，下游解析程序直接崩溃。用 `ParseExact` 解析时同理把格式串、风格和 `CultureInfo` 三件套给齐（本机 `ParseExact('09.11.2026', 'd', deDE)` 往返验证成功），就不怕服务器区域设置差异。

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

$curBefore = [System.Globalization.CultureInfo]::CurrentCulture
$enUS = [System.Globalization.CultureInfo]::GetCultureInfo('en-US')
$deDE = [System.Globalization.CultureInfo]::GetCultureInfo('de-DE')
$frFR = [System.Globalization.CultureInfo]::GetCultureInfo('fr-FR')
$inv = [System.Globalization.CultureInfo]::InvariantCulture

$dt = [datetime]::new(2026, 11, 9, 14, 5, 6)
Add-Out 'custom_numeric_datetime_format_invariant_across_cultures_bool' ($dt.ToString('yyyy-MM-dd HH:mm:ss', $deDE) -eq '2026-11-09 14:05:06')
Add-Out 'short_date_standard_format_d_differs_enUS_vs_deDE_exact_bool' (($dt.ToString('d', $enUS) -eq '11/9/2026') -and ($dt.ToString('d', $deDE) -eq '09.11.2026'))
Add-Out 'N2_number_format_swaps_thousands_and_decimal_separators_bool' (((1234.56).ToString('N2', $enUS) -eq '1,234.56') -and ((1234.56).ToString('N2', $deDE) -eq '1.234,56'))

$frText = (1234.56).ToString('N2', $frFR)
$frCodePoints = New-Object System.Collections.Generic.List[int]
foreach ($ch in $frText.ToCharArray()) { $frCodePoints.Add([int][char]$ch) }
Add-Out 'frFR_group_separator_is_U202F_char_8239_not_plain_space_bool' (([int][char]$frFR.NumberFormat.NumberGroupSeparator -eq 8239) -and ([int][char]$frFR.NumberFormat.NumberDecimalSeparator -eq 44) -and (($frCodePoints -join ',') -eq '49,8239,50,51,52,44,53,54'))

Add-Out 'double_Parse_respects_explicit_culture_decimal_and_group_separators_bool' (([double]::Parse('1.234,56', $deDE) -eq 1234.56) -and ([double]::Parse('1,234.56', $enUS) -eq 1234.56) -and ([double]::Parse('1,234', $inv) -eq 1234))
Add-Out 'P0_percent_format_multiplies_value_by_100_and_appends_percent_sign_bool' ((0.256).ToString('P0', $enUS) -eq '26%')

Add-Out 'OrdinalIgnoreCase_ignores_case_not_hyphen_vs_culture_compare_nonzero_bool' (([string]::Compare('abc', 'ABC', [StringComparison]::OrdinalIgnoreCase) -eq 0) -and ([string]::Compare('a-b', 'ab', [StringComparison]::OrdinalIgnoreCase) -ne 0) -and ($enUS.CompareInfo.Compare('a-b', 'ab', [System.Globalization.CompareOptions]::IgnoreCase) -ne 0))

Add-Out 'explicit_culture_arguments_do_not_mutate_CurrentCulture_reference_bool' ([object]::ReferenceEquals($curBefore, [System.Globalization.CultureInfo]::CurrentCulture))

Write-Output ($lines -join "`n")
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
custom_numeric_datetime_format_invariant_across_cultures_bool=true
short_date_standard_format_d_differs_enUS_vs_deDE_exact_bool=true
N2_number_format_swaps_thousands_and_decimal_separators_bool=true
frFR_group_separator_is_U202F_char_8239_not_plain_space_bool=true
double_Parse_respects_explicit_culture_decimal_and_group_separators_bool=true
P0_percent_format_multiplies_value_by_100_and_appends_percent_sign_bool=true
OrdinalIgnoreCase_ignores_case_not_hyphen_vs_culture_compare_nonzero_bool=true
explicit_culture_arguments_do_not_mutate_CurrentCulture_reference_bool=true
```

![PowerShell CultureInfo 数字与日期格式化实测：德法千分位小数点差异、fr-FR 窄空格 U+202F 与 Invariant 百分号空格 终端实测输出截图](/images/ps-cultureinfo-number-date-format-output.png)

基础脚本 8 行全部为 `true`，全程只向 API 传显式 CultureInfo 参数不修改全局设置。前三行验证日期与 N2 数字分隔符：`custom_numeric_datetime_format_invariant_across_cultures_bool=true` 确认自定义 `'yyyy-MM-dd HH:mm:ss'` 在 de-DE 下输出精确 `'2026-11-09 14:05:06'`；`short_date_standard_format_d_differs_enUS_vs_deDE_exact_bool=true` 对比标准 `'d'` 短日期在 en-US 为 `'11/9/2026'`、在 de-DE 为 `'09.11.2026'`（精确字符串相等）；`N2_number_format_swaps_thousands_and_decimal_separators_bool=true` 确认 `1234.56` 的 N2 格式在 en-US 为 `'1,234.56'`、de-DE 为 `'1.234,56'`。

法语窄空格行是硬核细节：`frFR_group_separator_is_U202F_char_8239_not_plain_space_bool=true` 同时断言了三个条件——`frFR` 千分位分隔符字符码为 `8239`（`U+202F`）、小数分隔符字符码为 `44`（逗号），且 `1234.56` 格式化出的字符串逐字符转整数码点拼成的 CSV 精确等于 `'49,8239,50,51,52,44,53,54'`（证明千分位处确实是 1 个 8239 字符而非普通空格）。

解析、百分比、字符串比较与无污染四行：`double_Parse_respects_explicit_culture_decimal_and_group_separators_bool=true` 验证 `deDE` 解析 `'1.234,56'`、`enUS` 解析 `'1,234.56'` 都得精确 `1234.56`，而 `Invariant` 解析 `'1,234'` 得 `1234`（逗号按千分位处理）；`P0_percent_format_multiplies_value_by_100_and_appends_percent_sign_bool=true` 确认 `enUS` 下 `'P0'` 把 `0.256` 格式化出精确 `'26%'`（乘 100 且紧贴百分号）；`OrdinalIgnoreCase_ignores_case_not_hyphen_vs_culture_compare_nonzero_bool=true` 验证 `OrdinalIgnoreCase` 对大小写差判相等（结果为 0）但对带不带连字符的 `'a-b'` 与 `'ab'` 判不等（非 0），en-US 文化 `CompareInfo.Compare` 对 `'a-b'` 与 `'ab'` 同样非 0；最后 `explicit_culture_arguments_do_not_mutate_CurrentCulture_reference_bool=true` 确认所有显式文化调用结束后当前线程 `CurrentCulture` 对象引用与测试前完全相同。

## 常见报错与排查对照

区域文化引起的数字/日期解析错误往往数值「看起来转过去了但差几个数量级」，对照下表排查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 解析德语数字 `'1.234,56'` 在默认英文环境下得到 `1.23456` 或抛格式错，数值差了 1000 倍 | 默认按当前 Culture 把点 `.` 当小数点或识别不了欧洲逗号小数点；德语里点是千分位、逗号才是小数点 | 明确数据格式来源后调用 `[double]::Parse($s, $deDE)` 显式传 `de-DE` 文化解析，或 `TryParse` 配对应文化与 `NumberStyles` |
| 清洗法语带空格数字时只 `.Replace(" ", "")` 删普通空格，结果仍报 `FormatException` | 法语千分位分隔符实测是 `U+202F`（码 8239 窄不换行空格）或旧版 NBSP（码 160），不是普通空格（码 32） | 优先直接把对应文化对象传给 .NET 解析器让它识别本文化分组符；手工清洗时用 `-replace` 清除 `\s` 不行（普通字符类不含窄空格属性全匹配），显式移除码点 160 和 8239 |
| 脚本生成的日期 CSV 在德文 Windows 服务器上变成 `09.11.2026` 导致下游按 `yyyy-MM-dd` 解析失败 | 用了标准格式 `'d'` 或无参 `.ToString()` 输出日期，标准格式随运行机器的 `CurrentCulture` 变化 | 落盘/传输日期显式写固定格式与不变文化：`$dt.ToString('yyyy-MM-dd', [CultureInfo]::InvariantCulture)` |
| 用 P0 格式化比率期望得到小数形式结果却带百分号，或用固定正则匹配 Invariant 百分比失败 | P 格式本身就会把数值乘 100（0.256 即 25.6 个百分点取整为 26 加百分号）；InvariantCulture 的百分号模板还在数字和百分号之间加了一个空格 | 理解 P 格式的输入是 0 到 1 的比率；解析百分比字符串时正则允许可选空白再匹配百分号结尾 |
| 在英文系统测试通过的 `[double]$str` 字符串强转，部署到中文服务器解析同一数字结果不同 | `[double]` 类型字面量强转字符串默认走 `CurrentCulture`（受运行 Windows 区域设置影响） | 跨环境脚本一律用带显式 `CultureInfo` 参数的 `[double]::Parse` / `TryParse`（传 `InvariantCulture` 或数据源对应文化），避免裸强转字符串 |
| 误以为调用 `ToString($fmt, $ci)` 会临时切换当前线程 `CurrentCulture`，担心后续代码受影响（或反过来忘了传 culture 参数） | 带 `IFormatProvider`（CultureInfo）重载的 `ToString`/`Parse` 只用传入的文化对象格式化/解析，不修改线程 `CurrentCulture`（本机引用相等验证） | 单次转换显式传 culture 参数最干净安全；不要为了格式化临时 `Set-Culture` 或改全局变量以免异常时忘恢复 |

## 进阶实测：各文化分隔符码表、ParseExact 往返、Invariant 百分号空格与 Ordinal 对比

进阶脚本补充精确验证四个文化的数字分隔符字符码对照、`ParseExact` 按文化短日期格式解析往返一致性、`InvariantCulture` 下 `'P1'` 百分比格式在数字与百分号之间多出的空格（码 32）与模式索引 `0`、以及 `CompareInfo` 在 `IgnoreCase` 与 `Ordinal` 比较选项下的精确返回值对比和 `CultureInfo.Name` 属性值。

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

$enUS = [System.Globalization.CultureInfo]::GetCultureInfo('en-US')
$deDE = [System.Globalization.CultureInfo]::GetCultureInfo('de-DE')
$zhCN = [System.Globalization.CultureInfo]::GetCultureInfo('zh-CN')
$inv = [System.Globalization.CultureInfo]::InvariantCulture

Add-Out 'Invariant_and_deDE_and_zhCN_decimal_and_group_separator_char_codes_exact_bool' (([int][char]$inv.NumberFormat.NumberDecimalSeparator -eq 46) -and ([int][char]$inv.NumberFormat.NumberGroupSeparator -eq 44) -and ([int][char]$deDE.NumberFormat.NumberDecimalSeparator -eq 44) -and ([int][char]$deDE.NumberFormat.NumberGroupSeparator -eq 46) -and ([int][char]$zhCN.NumberFormat.NumberDecimalSeparator -eq 46))

$parsed = [datetime]::ParseExact('09.11.2026', 'd', $deDE)
Add-Out 'ParseExact_short_date_d_format_roundtrips_back_to_original_date_bool' ($parsed.ToString('yyyy-MM-dd', $inv) -eq '2026-11-09')

$p1Inv = (0.125).ToString('P1', $inv)
$p1Codes = New-Object System.Collections.Generic.List[int]
foreach ($ch in $p1Inv.ToCharArray()) { $p1Codes.Add([int][char]$ch) }
Add-Out 'P1_percent_InvariantCulture_inserts_space_32_between_number_and_percent_sign_bool' (($p1Codes -join ',') -eq '49,50,46,53,32,37' -and ([int]$inv.NumberFormat.PercentPositivePattern -eq 0))

$cmpCaseIgnore = $enUS.CompareInfo.Compare('abc', 'ABC', [System.Globalization.CompareOptions]::IgnoreCase)
$cmpOrdinal = $enUS.CompareInfo.Compare('abc', 'ABC', [System.Globalization.CompareOptions]::Ordinal)
Add-Out 'CompareInfo_culture_IgnoreCase_0_vs_CompareOptions_Ordinal_nonzero_bool' (($cmpCaseIgnore -eq 0) -and ($cmpOrdinal -ne 0))

Add-Out 'CultureInfo_Name_property_values_and_Invariant_Name_length_0_bool' (($enUS.Name -eq 'en-US') -and ($deDE.Name -eq 'de-DE') -and ($zhCN.Name -eq 'zh-CN') -and ($inv.Name.Length -eq 0))

Write-Output ($lines -join "`n")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
Invariant_and_deDE_and_zhCN_decimal_and_group_separator_char_codes_exact_bool=true
ParseExact_short_date_d_format_roundtrips_back_to_original_date_bool=true
P1_percent_InvariantCulture_inserts_space_32_between_number_and_percent_sign_bool=true
CompareInfo_culture_IgnoreCase_0_vs_CompareOptions_Ordinal_nonzero_bool=true
CultureInfo_Name_property_values_and_Invariant_Name_length_0_bool=true
```

第一行 `Invariant_and_deDE_and_zhCN_decimal_and_group_separator_char_codes_exact_bool=true` 用纯整数分隔符码（不用肉眼猜字符）锁定：Invariant 小数分隔符码 `46`（`.`）分组码 `44`（`,`）；`de-DE` 小数分隔符码 `44`（`,`）分组码 `46`（`.`）；`zh-CN` 小数分隔符码也是 `46`（`.`）——这组数值与本机字符码检测完全一致。

`ParseExact_short_date_d_format_roundtrips_back_to_original_date_bool=true` 验证把前面 `de-DE` 短日期输出 `'09.11.2026'` 用 `[datetime]::ParseExact('09.11.2026', 'd', $deDE)` 解析回来后，再以固定 `'yyyy-MM-dd'` 格式化精确等于 `'2026-11-09'`——证明只要「格式化用的文化+格式串」与「解析用的文化+格式串」保持一致，标准短日期格式 `'d'` 的往返也是完全可逆无损的；问题只出在格式化与解析两边用了不同文化或不同格式。`P1_percent_InvariantCulture_inserts_space_32_between_number_and_percent_sign_bool=true` 是本批最细的冷知识：`(0.125).ToString('P1', InvariantCulture)` 输出字符串逐字符码点精确为 `49, 50, 46, 53, 32, 37`（数字 `'12.5'` 后先跟一个空格 `32` 再跟百分号 `37`），同时 `InvariantCulture.NumberFormat.PercentPositivePattern` 数值索引精确为 `0`（对应 .NET 正百分比模板 `n %` 含空格那一档模板）——与基础脚本 `en-US` 紧贴 `%` 无空格的 `'26%'` 形成精确对照。

最后两行验证比较与名称属性：`CompareInfo_culture_IgnoreCase_0_vs_CompareOptions_Ordinal_nonzero_bool=true` 确认通过 `$enUS.CompareInfo.Compare` 指定 `CompareOptions.IgnoreCase` 时 `'abc'` 与 `'ABC'` 比较结果精确为 `0`（忽略大小写相等），而指定 `CompareOptions.Ordinal` 时比较结果为**非 0**（序号逐字符比较 `'a' != 'A'` 区分大小写）；`CultureInfo_Name_property_values_and_Invariant_Name_length_0_bool=true` 确认 `en-US`、`de-DE`、`zh-CN` 三个文化的 `.Name` 属性分别为 `'en-US'`、`'de-DE'`、`'zh-CN'`，而 `InvariantCulture` 的 `.Name` 是空字符串（`.Name.Length` 精确为 `0`）——若写代码按 `.Name` 非空判断 CultureInfo 有效性，会把合法的 InvariantCulture 误判成空对象。

## 注意事项与适用边界

- 数字和日期跨机交换要双向一致：解析外部字符串显式指定数据源对应的 `CultureInfo`（注意 `'1,234'` 在 Invariant 下是 1234 不是 1.234），生成接口/文件内容则用 `InvariantCulture` + 固定格式串（如 `'F2'`、`'yyyy-MM-dd'`）。
- 法语 `fr-FR` 千分位是 `U+202F` 窄不换行空格（字符码 `8239`）不是普通空格 `32`：手工 `.Replace(' ', '')` 清不掉它——优先把对应 `CultureInfo` 交给 .NET 解析器处理，或显式清理字符码 160/8239。
- `'P'` 百分比格式会把数值乘 100（`P0` 保留 0 位小数）；`en-US` 输出紧贴 `%`（如 `26%`），而 `InvariantCulture` 输出在数字与 `%` 间带空格（实测 `'12.5 %'`，字符码 32）——写正则解析百分比时留意可选空白。
- 标准短日期格式 `'d'` 在不同文化下分隔符与补零规则都不同（en-US `'11/9/2026'` vs de-DE `'09.11.2026'`）；`InvariantCulture.Name` 是空字符串（长度为 0），别用 `.Name` 非空判断 CultureInfo 有效性。
