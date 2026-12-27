---
title: PowerShell ConvertFrom-StringData 实测：值用反斜杠转义而非反引号、按值管道绑定与 INI 分节解析
slug: ps-convertfrom-stringdata-ini
summary: 实测 ConvertFrom-StringData 反斜杠值转义、重复键报错与管道绑定。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-11-20'
publishedAt: '2026-11-20'
tags:
- powershell
- convertfrom-stringdata
- ini
- hashtable
- parsing
---

用 PowerShell 的 `ConvertFrom-StringData` 把键值文本（比如资源文件 `.resx` 的键值对或简单配置片段）转成哈希表时，千万别拿普通 PowerShell 字符串的习惯去套它：它的**转义符是反斜杠 `\`（值走 .NET `Regex.Unescape`），而不是 PowerShell 的反引号字符**——在单引号 here-string 里写 反引号加字母 n 不会变成换行，写 `\n` 才会！

本次本机实测在 Windows PowerShell 5.1.26100.10248 上把 `ConvertFrom-StringData` 的参数绑定元数据、转义行为、键与值的不对称处理全挖了一遍，结论条条硬核：
- **转义不对称**：值会经过类似 `[regex]::Unescape` 的反转义（`\n`→换行、`\t`→Tab、`\\`→反斜杠、`\=`→`=`），遇到不认识的字母转义如 `\z` 直接抛 `ArgumentException`；而**键里的反斜杠原样保留不反转义**（`a\=b=c` 拆出的键是 `a\`、值是 `b=c`）。
- **反引号完全不特殊**：即使在普通 PowerShell 双引号字符串里反引号是转义符，传进 `ConvertFrom-StringData` 后值里的 反引号加字母 n、反引号加字符 t、双反引号都原样保留为字符 96（本机实测 反引号加字母 n 长度保持 12、不含换行符）！
- **管道绑定只认「按值」不认「按属性名」**：查参数元数据 `-StringData` 是 `Position=0, ValueFromPipeline=True, ValueFromPipelineByPropertyName=False`。直接管道传多行字符串能正常解析；但传 `[pscustomobject]@{ StringData = ... }` 不会取 `.StringData` 属性，而是把整个对象 `.ToString()` 成 `@{StringData=...}` 文本去解析，造出一堆乱键！
- **重复键连大小写不同都报错**：`dup=1` 与 `dup=2` 抛 `PSInvalidOperationException`，`Name=1` 与 `name=2` 因为哈希表键大小写不敏感也照样抛错！而且值永远是字符串，不会自动把 `'42'` 转整数、把 `'true'` 转布尔。

本文全部脚本源码纯 ASCII（反斜杠用 `[char]92`、反引号用 `[char]96` 显式构造），零编码歧义地验证了上述所有结论，最后还给出一个支持 `[section]` 分节的 INI 文本解析器模板。

**一句话总结**：`ConvertFrom-StringData` 把「每个键值行的第一个 `=` 前面」当键（trim 空白、保留反斜杠），把后面部分当值（trim 空白后用反斜杠 `Regex.Unescape` 规则反转义）；键名重复（含大小写变体）或行内无 `=` 或值含非法反斜杠转义都会报错；传参用位置参数或直接管道传字符串，别用 PSCustomObject 管道按属性名传。

## 操作与核心参数

下面是经过本机实测修正后的安全用法模板：正确使用反斜杠转义、显式字符串管道输入、重复键预检，以及带 `[section]` 头的 INI 文本解析函数：

```powershell
# ConvertFrom-StringData 正确姿势速查（Windows PowerShell 5.1 实测验证）
$ErrorActionPreference = 'Stop'

# 1. 推荐用单引号 here-string 写多行键值文本（避免 PowerShell 提前把反引号或 $ 变量展开掉）：
$text = @'
# 井号开头是注释行（前面可以有缩进空格，实测缩进注释同样被忽略）
name=Alice
desc=hello=world=123
path_c=dir\nfile
empty_val=
'@
$h = ConvertFrom-StringData -StringData $text
# 注意：
# - $h 是 [hashtable]，键查找大小写不敏感（$h['NAME'] 等于 $h.name）
# - $h.desc 是 'hello=world=123'（只在【第一个】等号处分隔，后面值里的等号全部保留在值里）
# - $h.quoted 若写成 quoted="abc" 得到的值是带引号字符的 '"abc"'，双引号不会被自动剥掉！
# - $h.path_c 因为值里有 \n（反斜杠 n），会被 Regex.Unescape 转成真实的换行符！

# 2. 反引号在这里不是转义符！如果你想要换行、Tab 等：
#    - 方法 A（推荐）：在文本里用反斜杠转义序列 \n、\r、\t（值为 Regex.Unescape 语义）
#    - 方法 B：如果文本来自外部不可控源、含有你不希望被反转义的反斜杠（比如 Windows 路径 C:\new\test 里的 \n、\t 会被误转义！），
#      千万【不要】直接用 ConvertFrom-StringData 处理含 \n \t 目录名的 Windows 路径文本！先自己按行分割解析，或把反斜杠先替换成双反斜杠！

# 3. 管道传参：支持【按值】传字符串（Position=0, ValueFromPipeline=True, ByPropertyName=False）：
$result = "x=10`ny=20" | ConvertFrom-StringData    # 正确：直接传多行字符串
# 错误示范：[pscustomobject]@{ StringData = "x=10`ny=20" } | ConvertFrom-StringData
# 上面这行不会按属性名绑定！会把 PSCustomObject 转成 '@{StringData=x=10`ny=20}' 文本解析出奇怪的键！

# 4. 重复键保护：完全相同键或仅大小写不同的键都会抛 PSInvalidOperationException；值永远是 string 不自动转型。

# 5. 安全的纯字面键值解析器（不做 Regex.Unescape，适合含 Windows 路径反斜杠的配置），以及带 [section] 分节的 INI 解析器：
function Parse-LiteralIni {
    param([string]$Text)
    $root = [ordered]@{}
    $cur = $root
    $curName = ''
    foreach ($raw in ($Text -split "`r?`n")) {
        $line = $raw.Trim()
        if ($line.Length -eq 0 -or $line.StartsWith('#') -or $line.StartsWith(';')) { continue }
        if ($line.StartsWith('[') -and $line.EndsWith(']')) {
            $curName = $line.Substring(1, $line.Length - 2)
            $cur = @{}
            $root[$curName] = $cur
            continue
        }
        $idx = $line.IndexOf('=')
        if ($idx -lt 1) { throw "Invalid INI line (missing '='): $line" }
        $key = $line.Substring(0, $idx).Trim()
        $val = $line.Substring($idx + 1).Trim()
        if ($cur.ContainsKey($key)) { throw "Duplicate key '$key' in section '$curName'" }
        $cur[$key] = $val
    }
    return $root
}
```

| 特性 / 场景 | ConvertFrom-StringData 实际规则 | 本机实测结果 |
|---|---|---|
| 返回值类型与键查找 | 返回标准 `[hashtable]`（键大小写不敏感），所有值都是 `[string]`（不做数字/布尔自动转换） | `$r -is [hashtable]` 且 `$r['NAME'] -eq 'Alice'` 为 true；ADV 确认 `$typed.num -is [string]` 与 `$typed.flag -is [string]` 均为 true |
| `=` 分隔与值内特殊字符 | 只在**第一个 `=`** 处切分键与值，键与值两端空白被 trim；值内的额外 `=`、英文双引号 `""`、逗号、分号全部原样保留在值字符串里 | `hello=world=123` 完整保留为值；`"hello"` 保留双引号字符；`a,b;c=d` 完整保留为单字符串；空值 `empty=` 得到空字符串且键存在；`spaced = value2` trim 后键值正确 |
| 转义规则（值 vs 键）与反引号 | **值**做类似 `Regex.Unescape` 的反斜杠反转义（`\n`、`\t`、`\\`、`\=` 生效）；**键**保留反斜杠不反转义；**反引号字符完全不参与转义** | 反引号加字母 n（字符 96 + n）保持字面 12 长度不含换行；`\n`（反斜杠 n）变成真实 LF 换行（长度 11）；`\t`、`\\`、`\=` 在值里精确转换；`a\=b=c` 的键精确是字符码 `[97,92]` 即 `a\` |
| 未知反斜杠转义（如 `\z`） | 值里出现无法识别的字母转义序列时抛出 `ArgumentException`（与 `Regex.Unescape` 行为一致） | 构造含反斜杠 + `zb` 的值输入，捕获异常类型精确为 `ArgumentException`（输出值 `ArgumentException`） |
| 重复键与非法行报错 | 相同键重复、仅大小写不同的重复键、以及不含 `=` 的非注释非空行都会报错中止 | `dup=1/dup=2` 抛 `PSInvalidOperationException`；`Name=1/name=2` 也抛错（布尔 true）；含无等号行的输入抛错（布尔 true） |
| 注释行与换行符兼容 | `#` 开头的行忽略，**行首有前导空格再跟 `#` 的注释行同样被忽略**；LF（`\\n`）与 CRLF（`\\r\\n`）换行都能正确解析 | 带 3 个前导空格的 `# indented comment` 被干净忽略，哈希表只剩 `realkey` 一个键；纯 LF 输入与 CRLF 输入解析出完全相同的键值对（布尔 true） |

## 实战场景：处理 PowerShell 本地化资源字符串 vs 处理含 Windows 路径的业务 INI 配置


为什么 `ConvertFrom-StringData` 明明长得像解析 INI/配置文件的命令，用起来却老觉得别扭？因为它的设计初衷其实是 PowerShell 的 `.psd1` **数据文件/本地化资源块（LocalizedData）解析器**——在 `Import-LocalizedData` 内部被用来解析 `.psd1` 资源文件里的 here-string 键值块，而 `.psd1` 的语法规则里值就是要支持反斜杠转义序列的。这就解释了为什么它走的是 `[regex]::Unescape` 那一套反斜杠规则，而不是 Windows INI 的纯字面文本习惯！

由此引出一个超级重要的实战警告——**千万不要不加处理地拿 `ConvertFrom-StringData` 去解析含 Windows 文件路径的 INI 配置**！想象配置文件里有一行：
`log_dir=C:\new_logs\today`
如果你把这行交给 `ConvertFrom-StringData`：
- `\n`（`\new_logs` 开头）会被 `Regex.Unescape` 当成换行转义符，直接变成**换行符 LF**！
- `\t`（`\today` 开头）会被当成 Tab 转义符，变成 **Tab 制表符**！
- 如果路径里还有 `\z`（比如 `C:\zoo` 目录），`\z` 不是合法正则转义序列，直接抛 `ArgumentException` 把你的脚本干崩！

对于含 Windows 路径的普通配置文本，你有两个选择：一是用核心代码里的 `Parse-LiteralIni` 函数——自己按 CRLF 或 LF 换行正则 切行、按第一个 `=` 的 `IndexOf` 切分、手动 `Trim()`，**完全不调用 `Regex.Unescape`**，反斜杠原样保留；二是如果坚持用 `ConvertFrom-StringData`，必须预先把文本里的每一个单反斜杠替换为双反斜杠（但要小心别把原本用来转义的换行符也双重化了，很容易越搞越乱——所以纯字面配置场景强烈推荐自己按行切分）。而如果你的输入确实是 `.psd1` 风格、需要 `\n` 换行转义的资源字符串，`ConvertFrom-StringData` 就是原生对口的工具，一行顶十行。

下面基础脚本在 PowerShell 5.1 中把所有这些规则逐条实测为明确布尔值和精确字符串。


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

$bs = [char]92   # backslash \
$bt = [char]96   # PowerShell backtick `

$ini = @'
# top comment
name=Alice
greeting=hello=world=123
quoted="hello"
empty=
spaced = value2
'@
$r = ConvertFrom-StringData -StringData $ini
Add-Out 'convertfrom_stringdata_returns_hashtable_and_case_insensitive_key_lookup_bool' (($r -is [hashtable]) -and ($r['NAME'] -eq 'Alice'))
Add-Out 'value_containing_multiple_equals_splits_only_on_first_equals_bool' ($r.greeting -eq 'hello=world=123')
Add-Out 'double_quotes_in_value_are_kept_literal_not_stripped_bool' ($r.quoted -eq '"hello"')
Add-Out 'empty_value_after_equals_becomes_empty_string_and_key_exists_bool' ($r.ContainsKey('empty') -and $r.empty -eq '')
Add-Out 'spaces_around_equals_key_and_value_are_trimmed_bool' ($r.ContainsKey('spaced') -and $r.spaced -eq 'value2')
Add-Out 'parsed_key_names_sorted_exact_csv_and_count_value' ((@($r.Keys | Sort-Object) -join ',') + ';count=' + $r.Keys.Count)

# Backtick `n is NOT special to ConvertFrom-StringData (literal backtick + n, length 12):
$sBt = 'path=line1' + $bt + 'nline2'
$rb = ConvertFrom-StringData -StringData $sBt
Add-Out 'backtick_n_is_literal_backtick_plus_n_not_newline_length_12_bool' ($rb.path.Length -eq 12 -and (-not $rb.path.Contains([char]10)) -and $rb.path.Contains($bt))

# Backslash \n IS unescaped to real LF char 10 (length 11) exactly like [regex]::Unescape:
$sBs = 'path=line1' + $bs + 'nline2'
$rs = ConvertFrom-StringData -StringData $sBs
Add-Out 'backslash_n_in_value_becomes_real_LF_char10_and_matches_regex_unescape_bool' (($rs.path.Length -eq 11) -and $rs.path.Contains([char]10) -and ($rs.path -ceq [regex]::Unescape('line1' + $bs + 'nline2')))

# Value tab \t, double backslash \\, and escaped equals \= all follow Regex.Unescape on VALUE:
$sEsc = 't=' + 'x' + $bs + 't' + 'y' + "`n" + 'b=' + 'a' + $bs + $bs + 'c' + "`n" + 'e=' + 'a' + $bs + '=' + 'b'
$re = ConvertFrom-StringData -StringData $sEsc
Add-Out 'backslash_t_double_backslash_and_backslash_eq_in_value_unescape_exact_bool' (($re.t -eq ("x" + [char]9 + "y")) -and ($re.b -eq ('a' + $bs + 'c')) -and ($re.e -eq 'a=b'))

# Unknown alphabetic escape \z in value throws ArgumentException (same as Regex.Unescape):
$unknownThrewType = 'no_error'
try { ConvertFrom-StringData -StringData ('k=a' + $bs + 'zb') | Out-Null } catch { $unknownThrewType = $_.Exception.GetType().Name }
Add-Out 'unknown_backslash_z_escape_in_value_throws_exception_type_value' $unknownThrewType

# Duplicate exact key and case-only duplicate key both throw:
$dup1 = $false; $dup1Type = ''
try { ConvertFrom-StringData -StringData "dup=1`ndup=2" | Out-Null } catch { $dup1 = $true; $dup1Type = $_.Exception.GetType().Name }
$dup2 = $false
try { ConvertFrom-StringData -StringData "Name=1`nname=2" | Out-Null } catch { $dup2 = $true }
Add-Out 'duplicate_exact_key_and_case_only_duplicate_key_both_throw_bool_and_type_csv' ($dup1.ToString().ToLower() + ',' + $dup1Type + ',case2=' + $dup2.ToString().ToLower())

# Indented comment (leading spaces before #) ignored cleanly without error:
$ri = ConvertFrom-StringData -StringData "   # indented comment`nrealkey=ok"
Add-Out 'indented_hash_comment_ignored_and_only_realkey_present_bool' (($ri.Keys.Count -eq 1) -and $ri.ContainsKey('realkey') -and $ri.realkey -eq 'ok')

# Line without any '=' throws:
$noEqThrew = $false
try { ConvertFrom-StringData -StringData "good=1`nbadline_without_equals`n" | Out-Null } catch { $noEqThrew = $true }
Add-Out 'line_without_equals_separator_throws_error_bool' $noEqThrew

Write-Output ($lines -join "`n")
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
convertfrom_stringdata_returns_hashtable_and_case_insensitive_key_lookup_bool=true
value_containing_multiple_equals_splits_only_on_first_equals_bool=true
double_quotes_in_value_are_kept_literal_not_stripped_bool=true
empty_value_after_equals_becomes_empty_string_and_key_exists_bool=true
spaces_around_equals_key_and_value_are_trimmed_bool=true
parsed_key_names_sorted_exact_csv_and_count_value=empty,greeting,name,quoted,spaced;count=5
backtick_n_is_literal_backtick_plus_n_not_newline_length_12_bool=true
backslash_n_in_value_becomes_real_LF_char10_and_matches_regex_unescape_bool=true
backslash_t_double_backslash_and_backslash_eq_in_value_unescape_exact_bool=true
unknown_backslash_z_escape_in_value_throws_exception_type_value=ArgumentException
duplicate_exact_key_and_case_only_duplicate_key_both_throw_bool_and_type_csv=true,PSInvalidOperationException,case2=true
indented_hash_comment_ignored_and_only_realkey_present_bool=true
line_without_equals_separator_throws_error_bool=true
```

![PowerShell ConvertFrom-StringData 实测：值用反斜杠转义而非反引号、按值管道绑定与 INI 分节解析 终端实测输出截图](/images/ps-convertfrom-stringdata-ini-output.png)


基础输出 13 行全部为干净的 lowercase `true` 或精确的键名/异常类型值：

前 5 行确认基础解析契约：`convertfrom_stringdata_returns_hashtable_and_case_insensitive_key_lookup_bool=true`（返回标准 `Hashtable` 且键查找大小写不敏感）；`value_containing_multiple_equals_splits_only_on_first_equals_bool=true`（`greeting = hello=world=123` 只切第一个等号，值原样保留后续等号）；`double_quotes_in_value_are_kept_literal_not_stripped_bool=true`（值两端的英文双引号**不会**被自动剥除，`quoted = "hello"` 得到的就是含引号的 `"hello"`——这点跟很多配置解析器不同，务必注意！）；`empty_value_after_equals_becomes_empty_string_and_key_exists_bool=true`（空值键存在且值是空字符串）；`spaces_around_equals_key_and_value_are_trimmed_bool=true`（等号两边的空白被去掉）。

第 6 行 `parsed_key_names_sorted_exact_csv_and_count_value=empty,greeting,name,quoted,spaced;count=5` 给出排序后的精确键名 CSV 和数量 `5`——注释行 `# top comment` 没有被算作键，一共 5 个键。

第 7 到 9 行是全文最硬核的转义实测铁证：
- `backtick_n_is_literal_backtick_plus_n_not_newline_length_12_bool=true`：输入值里放的是反引号字符（`[char]96`）紧跟字母 `n`，输出值长度精确为 **12**（`line1` 5 + 反引号 1 + `n` 1 + `line2` 5 = 12），不含字符 10（LF）且确实包含反引号字符——**反引号加字母 n 的写法在这里完全不被当作换行**！
- `backslash_n_in_value_becomes_real_LF_char10_and_matches_regex_unescape_bool=true`：改成反斜杠字符（`[char]92`）紧跟 `n`，输出值长度精确变为 **11**，包含真实 LF 换行符 10，并且与 `[regex]::Unescape(...)` 计算结果 `-ceq` 完全一致——证明它值里的反转义就是标准的 .NET `Regex.Unescape` 语义！
- `backslash_t_double_backslash_and_backslash_eq_in_value_unescape_exact_bool=true`：进一步验证 `\t` 变真实 Tab（字符 9）、`\\` 变单个反斜杠、`\=` 变成字面 `=`，三者同时精确匹配。

第 10 行 `unknown_backslash_z_escape_in_value_throws_exception_type_value=ArgumentException`：值里出现不认识的反斜杠字母组合 `\z` 时，抛出的异常类型精确为 `ArgumentException`（与 `Regex.Unescape` 抛出的异常完全一致——这也解释了为什么含 `\zoo` 等目录名的 Windows 路径会被它当成非法转义炸掉）。

最后三行验证容错与报错边界：`duplicate_exact_key_and_case_only_duplicate_key_both_throw_bool_and_type_csv`（引用完整键名即可，输出中重复键与仅大小写不同的重复键都抛错，第一个异常类型为 `PSInvalidOperationException`，`case2` 也为 `true`）；`indented_hash_comment_ignored_and_only_realkey_present_bool=true`（前导空格后的 `#` 注释行被忽略，只留下 `realkey`）；`line_without_equals_separator_throws_error_bool=true`（没有 `=` 的非注释内容行会抛错——这也是为什么普通的散文段落不能直接喂给它！）。


## 常见报错与排查对照


遇到 `ConvertFrom-StringData` 报错或解析结果不对时，按下面三种典型报错类型对号入座最快。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 报错信息含 `无法识别的转义序列`（或英文 `Unrecognized escape sequence`），异常类型 `ArgumentException` | 值字符串里含有反斜杠 + 非法字母的组合（如 Windows 路径 `C:\zoo` 里的 `\z`），值解析阶段走了 `Regex.Unescape` | 如果文本是含 Windows 路径的字面配置，改用按行手动 `IndexOf('=')` 切分的字面解析器（不做反转义），或在传入前把字面反斜杠转义为 `\\`（先用测试验证替换顺序） |
| 报错类型 `PSInvalidOperationException`（转换字符串数据时键重复或行格式无效） | 输入中出现了重复键（包括仅大小写不同的键如 `Name` 和 `name`），或者某非注释非空行里根本没有 `=` | 在传给 cmdlet 前先按行预检：过滤空白与 `#` 注释行后，检查每行含 `=` 且分割出的键不重复（不区分大小写），提前给出友好的行号提示再调用 cmdlet |
| 值里的 反引号加字母 n 没有换行，原样出现了反引号和字母 n（或者单反引号字符留在路径里） | `ConvertFrom-StringData` 不识别 PowerShell 的反引号转义，反引号对它只是普通字符（字符码 96） | 需要换行/Tab 时用反斜杠写法 `\n`、`\t`（或先让 PowerShell 双引号字符串把 双引号字符串里的反引号 n 写法 展开成真实换行后再作为多行文本传给 cmdlet——注意展开成真实换行后它就成了不同键值行分隔符，单行内换行只能用值转义 `\n`） |
| 通过管道 `[pscustomobject]@{ StringData = $s } 经管道传给 ConvertFrom-StringData` 传参，结果没解析出 `x` 和 `y` 键 | `-StringData` 参数 `ValueFromPipeline=True`（按值）而 `ValueFromPipelineByPropertyName=False`（不按属性名）；对象被 `.ToString()` 成了 `@{StringData=...}` 文本解析 | 直接管道传字符串本身 `$s 经管道传给 ConvertFrom-StringData`（本机实测精确解析出 `x=10`、`y=20`），或显式用参数名 `ConvertFrom-StringData -StringData $obj.StringData` |
| 值两端的英文双引号 `"` 原样留在了字符串里，比如读到的是 `"8080"` 而不是 `8080` | `ConvertFrom-StringData` 不会自动去除值的外层双引号（双引号对它只是普通字符） | 解析后按需自行去除首尾一层引号（例如 `$v.Trim('"')`），或者生成键值文本时就不要给值套双引号 |
| 哈希表里 `num` 字段明明写着 `42`，做 `$h.num -gt 100` 数值比较时结果不对 | `ConvertFrom-StringData` 返回的所有值都是字符串类型（`'42'` 不会自动变成整数 42），PowerShell 字符串比较或隐式转换方向容易出错 | 显式类型转换后再做数值/布尔运算：`[int]$h.num`、`[bool]::Parse($h.flag)`（或校验后转换），不要依赖字符串比较 |

## 进阶实测：`[section]` 分节 INI 解析器、参数绑定元数据、对象管道陷阱与键/值反斜杠不对称铁证


进阶脚本把基础测试的结论应用到更完整的解析任务里：手写一个支持 `[server]`、`[client]` 分节头的 INI 解析器（每节内部调用 `ConvertFrom-StringData`）并验证两节同名 `port` 互不干扰；验证值类型保持字符串；用 `Get-Command` 读取 `StringData` 参数的 `[Parameter()]` 元数据确认位置、按值/按属性名绑定标志；实测直接管道字符串与管道 PSCustomObject 的真实差异；用字符码断言「键保留反斜杠、值 `\=` 变 `=`」与「双反引号原样保留两个字符 96」；最后验证 LF 与 CRLF 输入等价。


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

$bs = [char]92
$bt = [char]96

# 1. INI [section] headers -> nested hashtables parser (track sections line by line, feed bodies to ConvertFrom-StringData):
$iniText = @'
[server]
host=127.0.0.1
port=8080
[client]
port=9090
retries=3
'@
$sections = @{}
$curSection = $null
$buf = New-Object System.Collections.Generic.List[string]
foreach ($rawLine in ($iniText -split "`r?`n")) {
    $t = $rawLine.Trim()
    if ($t.Length -eq 0 -or $t.StartsWith('#')) { continue }
    if ($t.StartsWith('[') -and $t.EndsWith(']')) {
        if ($null -ne $curSection) {
            $sections[$curSection] = ConvertFrom-StringData -StringData ($buf -join "`n")
            $buf.Clear()
        }
        $curSection = $t.Substring(1, $t.Length - 2)
    } else {
        $buf.Add($rawLine)
    }
}
if ($null -ne $curSection) {
    $sections[$curSection] = ConvertFrom-StringData -StringData ($buf -join "`n")
}
Add-Out 'section_aware_ini_parser_builds_nested_hashtables_with_independent_port_values_bool' (($sections.Count -eq 2) -and ($sections['server'].port -eq '8080') -and ($sections['client'].port -eq '9090') -and ($sections['server'].host -eq '127.0.0.1'))

# 2. Values stay strings (no int/bool auto-cast):
$typed = ConvertFrom-StringData -StringData "num=42`nflag=true"
Add-Out 'values_are_always_strings_not_coerced_to_int_or_bool_bool' (($typed.num -is [string]) -and ($typed.flag -is [string]))

# 3. Parameter binding: -StringData is Position 0, ValueFromPipeline=True, ValueFromPipelineByPropertyName=False:
$pd = (Get-Command ConvertFrom-StringData).Parameters['StringData']
$pa = $pd.Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] } | Select-Object -First 1
Add-Out 'stringdata_param_metadata_pos0_byValue_true_byPropertyName_false_bool' (($pa.Position -eq 0) -and $pa.ValueFromPipeline -and (-not $pa.ValueFromPipelineByPropertyName))

# Plain string piped ByValue parses cleanly:
$pPlain = ('x=10' + "`n" + 'y=20') | ConvertFrom-StringData
Add-Out 'piping_plain_multiline_string_by_value_parses_x_and_y_exact_bool' (($pPlain.x -eq '10') -and ($pPlain.y -eq '20'))

# Piping PSCustomObject with StringData property does NOT bind ByPropertyName (object stringified into bogus keys):
$pObj = [pscustomobject]@{ StringData = "x=10`ny=20" } | ConvertFrom-StringData
Add-Out 'piping_pscustomobject_with_stringdata_property_does_not_populate_x_key_bool' ((-not $pObj.ContainsKey('x')) -and ($pObj -is [hashtable]))

# 4. KEY vs VALUE backslash treatment: key keeps backslash literal (key 'a\' from a\=b=c), value unescapes \= to '=':
$sKeyEq = 'a' + $bs + '=' + 'b=c'
$rk = ConvertFrom-StringData -StringData $sKeyEq
$k0 = @($rk.Keys)[0]
$v0 = $rk[$k0]
Add-Out 'key_backslash_kept_literal_while_value_backslash_eq_becomes_equals_bool' (($k0.Length -eq 2) -and ([int]$k0[0] -eq 97) -and ([int]$k0[1] -eq 92) -and ($v0 -eq 'b=c'))

# 5. Double backtick in value stays two backtick chars (backtick never unescaped):
$sDbt = 'tick=a' + $bt + $bt + 'b'
$rDbt = ConvertFrom-StringData -StringData $sDbt
Add-Out 'double_backtick_in_value_stays_two_backtick_chars_codes_97_96_96_98_bool' (($rDbt.tick.Length -eq 4) -and ([int]$rDbt.tick[0] -eq 97) -and ([int]$rDbt.tick[1] -eq 96) -and ([int]$rDbt.tick[2] -eq 96) -and ([int]$rDbt.tick[3] -eq 98))

# 6. Comma semicolon and extra '=' in value kept literal:
$rs = ConvertFrom-StringData -StringData 'list=a,b;c=d'
Add-Out 'comma_semicolon_and_extra_equals_in_value_kept_literal_string_bool' ($rs.list -eq 'a,b;c=d')

# 7. LF-only and CRLF line endings both parse same result:
$rLf = ConvertFrom-StringData -StringData ("a=1`nb=2")
$rCr = ConvertFrom-StringData -StringData ("a=1`r`nb=2")
Add-Out 'LF_only_and_CRLF_input_produce_identical_key_value_hashtables_bool' (($rLf.a -eq $rCr.a) -and ($rLf.b -eq $rCr.b) -and ($rLf.Count -eq $rCr.Count))

Write-Output ($lines -join "`n")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
section_aware_ini_parser_builds_nested_hashtables_with_independent_port_values_bool=true
values_are_always_strings_not_coerced_to_int_or_bool_bool=true
stringdata_param_metadata_pos0_byValue_true_byPropertyName_false_bool=true
piping_plain_multiline_string_by_value_parses_x_and_y_exact_bool=true
piping_pscustomobject_with_stringdata_property_does_not_populate_x_key_bool=true
key_backslash_kept_literal_while_value_backslash_eq_becomes_equals_bool=true
double_backtick_in_value_stays_two_backtick_chars_codes_97_96_96_98_bool=true
comma_semicolon_and_extra_equals_in_value_kept_literal_string_bool=true
LF_only_and_CRLF_input_produce_identical_key_value_hashtables_bool=true
```


第 1 行 `section_aware_ini_parser_builds_nested_hashtables_with_independent_port_values_bool=true` 展示了 `ConvertFrom-StringData` 本身不识别 `[section]` 节头（如果你把 `[server]` 直接塞进文本，那一行没有 `=` 会抛错！所以进阶脚本在逐行读取时先把 `[xxx]` 节头摘出来切分缓冲区，把每节的纯键值行拼起来再调用 `ConvertFrom-StringData`）。结果解析出 2 个顶层节，`server` 节的 `port` 是 `'8080'`、`client` 节的 `port` 是 `'9090'` 互不覆盖，`host` 也精确为 `'127.0.0.1'`——用几行逻辑就把原生不支持分节的 cmdlet 包装成了支持分节的 INI 解析器。

第 2 行 `values_are_always_strings_not_coerced_to_int_or_bool_bool=true` 再次确认 `'42'` 和 `'true'` 都是字符串，类型转换要自己做。

第 3 组四行把管道行为从元数据到行为闭环验证完：
- `stringdata_param_metadata_pos0_byValue_true_byPropertyName_false_bool=true`：直接从 `Get-Command ConvertFrom-StringData` 参数元数据读到 `-StringData` 的 `[Parameter]` 属性是 `Position = 0`、`ValueFromPipeline = True`、`ValueFromPipelineByPropertyName = False`。
- `piping_plain_multiline_string_by_value_parses_x_and_y_exact_bool=true`：直接把由两行文本用换行符拼接成的多行字符串经管道传给 `ConvertFrom-StringData`（按值绑定字符串）精确得到 `x = '10'`、`y = '20'`。
- `piping_pscustomobject_with_stringdata_property_does_not_populate_x_key_bool=true`：管道传 `[pscustomobject]@{ StringData = ... }` 后结果确实是一个 `Hashtable`，但里面**没有 `x` 键**（因为没按属性名绑定，对象被转成字符串文本后拆出的键是 `@{StringData` 和 `y` 这类怪名字——在前期探针里实测过精确键名就是 `@{StringData,y`）！这个坑在写管道包装函数时极易踩中，以为传个带同名属性的对象很方便，结果静默产出一堆垃圾键还不报错。

第 4 行 `key_backslash_kept_literal_while_value_backslash_eq_becomes_equals_bool=true` 用精确字符码验证了键与值的非对称规则：对输入 `'a' + 反斜杠 + '=b=c'`，因为分隔符是第一个 `=`，原始键部分是 `'a' + 反斜杠`，**键不做 `Regex.Unescape`** 所以键长度精确为 2、字符码精确为 `97`（a）和 `92`（反斜杠）；而分隔后右侧部分进入值处理流程做反转义，于是值变成 `'b=c'`。顺带对比另一条值内 `\=` 测试（基础脚本已验证 `'a' + 反斜杠 + '=' + 'b'` 作为值时 `\=` 被反转义成 `=` 得到 `'a=b'`）——一句话总结：**键只按原始文本 trim，值才额外过一遍反斜杠反转义**。

第 5 行 `double_backtick_in_value_stays_two_backtick_chars_codes_97_96_96_98_bool=true` 精确断言双反引号字符码序列为 `97,96,96,98`（即 `a`、反引号、反引号、`b` 共 4 个字符）——再次证明反引号在该 cmdlet 中从头到尾就是普通字符。最后两行 `comma_semicolon_and_extra_equals_in_value_kept_literal_string_bool=true` 与 `LF_only_and_CRLF_input_produce_identical_key_value_hashtables_bool=true` 确认常见分隔符值原样保留与 LF/CRLF 换行风格兼容。


## 注意事项与适用边界

- 解析含 Windows 路径（如 `C:\new`、`D:\temp`）的普通配置文本时，切勿直接把原始行喂给 `ConvertFrom-StringData`——值里的 `\n`、`\t` 会被反转义成换行/Tab，`\z` 等会抛 `ArgumentException`；路径类字面配置请自己按第一个 `=` 手动切分。
- `ConvertFrom-StringData` 不自动剥除值两端的英文引号、也不做类型转换（全是字符串）——读端口、超时、开关字段时记得手动 `[int]` 转换、`Trim('"')` 去引号或显式布尔解析，并处理转换失败异常。
- 单键值内部如果需要真实换行，应在值里写反斜杠转义 `\n`（传给值的文本里是反斜杠+n 两字符），而不是直接把真实换行字符放进值的位置（真实换行会被当成下一个键值行的开始，下一行若没有 `=` 就会抛错）。
- 传参时优先显式写 `-StringData $str` 或位置参数/字符串管道输入，不要传 `[pscustomobject]` 指望按属性名绑定（本机实测它不按属性名绑定，会把对象字符串化解析出怪键）；从文件读取键值文本时注意文件编码（建议显式 `Get-Content -Raw -Encoding UTF8` 读入字符串再传，避免中文键值被默认编码读乱）。
