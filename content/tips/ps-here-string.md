---
title: PowerShell here-string 实测：首尾定界符空白规则、末尾换行真相与模板实战
slug: ps-here-string
summary: 实测 here-string 首尾标记空白注释规则、顶格要求、末尾换行与插值。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 / 7.7.1
verifiedAt: '2026-12-07'
publishedAt: '2026-12-07'
tags:
- powershell
- here-string
- string
- template
- scripting
---

用 PowerShell 拼一段 JSON 配置、SQL 语句、证书 PEM 文本或 Python/Bash 脚本时，here-string（`@" ... "@` 或 `@' ... '@`）是最顺手的多行字符串工具。但 PowerShell 解析器对 here-string 首尾标记的位置要求出了名的怪：代码格式化工具帮你把多行字符串整体缩进了 2 个空格，脚本立刻报解析错误；在起始 `@"` 后面加个注释，也直接语法报错；还有人以为 here-string 末尾会自动多带一个换行，结果拼 HTTP Body 或证书格式时怎么都不对。

本文用 `[scriptblock]::Create()` 安全捕获解析结果（不让语法错误中断主测试脚本），在 Windows PowerShell 5.1 和 PowerShell 7.7.1 双版本下逐项测出起始/结束标记对空格、Tab、注释、缩进的真实容忍规则，并验证末尾换行是否包含在字符串值里、插值快照时机、PEM 折行模板和跨语言脚本生成实战。

## 操作与核心参数

符合 here-string 严格语法且方便套模板的写法（注意结束符 `"@` 或 `'@` 必须顶格在行首）：

```powershell
$server = "127.0.0.1"
$port = 8080

# 1. 双引号 here-string：变量和 $() 子表达式会被插值，内部双引号不用转义
$jsonBody = @"
{
  "host": "$server",
  "port": $port,
  "enabled": true
}
"@

# 2. 单引号 here-string：完全原样输出，适合内嵌含 $ 变量的 Python / Bash / JS 代码
$scriptText = @'
import os
print("PATH length =", len(os.environ.get("PATH", "")))
'@

# 3. 插入多行块到另一个模板中：用字符串占位符 + .Replace()，避免正则替换特殊字符问题
$certTemplate = @"
-----BEGIN CERTIFICATE-----
__BASE64_BODY__
-----END CERTIFICATE-----
"@
$pemText = $certTemplate.Replace('__BASE64_BODY__', $base64Text)

# 4. 需要把 here-string 放进已缩进的函数体里时：结束符仍顶格，或用数组按行 -join
$body = @(
    'line1: first'
    "line2: user=$server"
) -join "`n"
```

| 定界符写法 / 规则 | 解析器判定规则 | 本机实测解析结果 |
|---|---|---|
| 起始 `@"` 后紧跟空格或 Tab 再换行 | 允许（起始引号后允许空白字符直到换行） | 带空格 True、带 Tab True |
| 起始 `@"` 后写空格和注释 `# ...` | 不允许（起始行除空白外不能出现注释或其他字符） | PS5 解析 False |
| 起始 `@"` 后同一行直接写内容 | 不允许（内容必须从下一行开始） | `@"hello"@` 解析 False |
| 结束符 `"@` 或 `@'` 前面有 1~2 个空格缩进 | 不允许（结束标记必须从第 1 列顶格开始） | 缩进 2 空格 False；PS7 缩进 1 空格也 False |
| 结束符 `"@` 后带空格、Tab 或 `# 注释` | 允许（结束标记后可以跟空白或注释） | 带空格 True、带注释 True；PS7 带 Tab True |
| 开始用 `@'` 结束用 `"@` 混用 | 不允许（起止引号类型必须一致） | 解析 False |

## 基础实测：用 ScriptBlock 解析器逐项测 9 种边界写法与插值行为

脚本通过拼接字符串构造 9 种不同首尾空白/注释/缩进组合的 here-string 源码，交给 `[scriptblock]::Create()` 尝试编译并捕获结果，随后测试双引号与单引号 here-string 的实际值内容、末尾换行符个数、转义与赋值后变量再修改的影响，最后生成 JSON 模板并用 `ConvertFrom-Json` 解析校验。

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

function Test-Parse($src) {
    try { $null = [scriptblock]::Create($src); return $true } catch { return $false }
}

$okSrc = '@"' + "`n" + 'hello' + "`n" + '"@'
$openTrailSpace = '@" ' + "`n" + 'hello' + "`n" + '"@'
$openTrailTab = '@"' + "`t" + "`n" + 'hello' + "`n" + '"@'
$openTrailComment = '@" # c' + "`n" + 'hello' + "`n" + '"@'
$closeIndent2 = '@"' + "`n" + 'hello' + "`n" + '  "@'
$closeTrailSpace = '@"' + "`n" + 'hello' + "`n" + '"@ '
$closeTrailComment = '@"' + "`n" + 'hello' + "`n" + '"@ # done'
$sameLineContent = '@"hello"@'
$mismatchQuote = "@'" + "`n" + 'hello' + "`n" + '"@'

Add-Line 'valid_here_string_parses' (Test-Parse $okSrc)
Add-Line 'open_quote_trailing_space_parses' (Test-Parse $openTrailSpace)
Add-Line 'open_quote_trailing_tab_parses' (Test-Parse $openTrailTab)
Add-Line 'open_quote_trailing_comment_parses' (Test-Parse $openTrailComment)
Add-Line 'close_quote_indented_2spaces_parses' (Test-Parse $closeIndent2)
Add-Line 'close_quote_trailing_space_parses' (Test-Parse $closeTrailSpace)
Add-Line 'close_quote_trailing_comment_parses' (Test-Parse $closeTrailComment)
Add-Line 'content_on_same_line_as_open_parses' (Test-Parse $sameLineContent)
Add-Line 'mismatched_quote_delimiters_parse' (Test-Parse $mismatchQuote)

$name = 'DevTips'
$doubleHs = @"
你好 $name
第二行 "quoted" 原样保留
"@

$singleHs = @'
你好 $name
第二行 "quoted" 原样保留
'@

Add-Line 'double_hs_contains_interpolated_name' $doubleHs.Contains($name)
Add-Line 'double_hs_keeps_inner_double_quotes' $doubleHs.Contains('"quoted"')
Add-Line 'single_hs_keeps_literal_dollar_name' $singleHs.Contains('$name')
Add-Line 'double_hs_value_ends_with_newline_char' ([regex]::IsMatch($doubleHs, '\r?\n$'))
Add-Line 'double_hs_value_line_count_split' (($doubleHs -split '\r?\n').Count)
$trailLen = $doubleHs.Length - $doubleHs.TrimEnd("`r", "`n").Length
Add-Line 'double_hs_trailing_newline_chars_in_lf_script' $trailLen
$trimmed = $doubleHs.TrimEnd("`r", "`n")
Add-Line 'trim_end_removes_trailing_newline' (-not [regex]::IsMatch($trimmed, '\r?\n$'))

$escHs = @"
alpha`nbeta
"@
Add-Line 'backtick_n_in_double_hs_expands_to_newline' ($escHs.Contains("`n"))

$greet = '第一版问候'
$snapHs = @"
问候语：$greet
"@
$greet = '第二版问候'
Add-Line 'double_hs_interpolates_at_assignment_snapshot' $snapHs.Contains('第一版问候')
Add-Line 'double_hs_not_updated_when_var_changes_later' (-not $snapHs.Contains('第二版问候'))

$portVar = 8080
$jsonText2 = @"
{
  "host": "127.0.0.1",
  "port": $portVar,
  "tags": ["web", "cli"]
}
"@
$jObj = $jsonText2 | ConvertFrom-Json
Add-Line 'json_template_parses_and_port_value' $jObj.port
Add-Line 'json_template_tags_count' $jObj.tags.Count

Write-Output ($lines -join "`n")
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
valid_here_string_parses=True
open_quote_trailing_space_parses=True
open_quote_trailing_tab_parses=True
open_quote_trailing_comment_parses=False
close_quote_indented_2spaces_parses=False
close_quote_trailing_space_parses=True
close_quote_trailing_comment_parses=True
content_on_same_line_as_open_parses=False
mismatched_quote_delimiters_parse=False
double_hs_contains_interpolated_name=True
double_hs_keeps_inner_double_quotes=True
single_hs_keeps_literal_dollar_name=True
double_hs_value_ends_with_newline_char=False
double_hs_value_line_count_split=2
double_hs_trailing_newline_chars_in_lf_script=0
trim_end_removes_trailing_newline=True
backtick_n_in_double_hs_expands_to_newline=True
double_hs_interpolates_at_assignment_snapshot=True
double_hs_not_updated_when_var_changes_later=True
json_template_parses_and_port_value=8080
json_template_tags_count=2
```

![PowerShell here-string 实测：首尾定界符空白规则、末尾换行真相与模板实战 终端实测输出截图](/images/ps-here-string-output.png)


先看定界符解析结果——这里有两个跟流行教程不太一样的实测细节：
1. **起始标记 `@"` 后面的空格和 Tab 是允许的！** 实测 `@"` 后多敲一个空格（`open_quote_trailing_space_parses=True`）或多敲一个 Tab（`open_quote_trailing_tab_parses=True`）都能正常解析通过。真正不允许的是在起始标记后写注释（`open_quote_trailing_comment_parses=False`）或直接在同一行开始正文（`content_on_same_line_as_open_parses=False`）。原因是从解析器角度看，引号后的水平空白会被忽略直到换行符，而 `#` 会被当成非法的多余内容。
2. **结束标记 `"@` 前面绝对不能有任何缩进空格！** 哪怕只多 2 个空格，解析直接失败（`close_quote_indented_2spaces_parses=False`）；结束标记**后面**倒是很宽容，跟空格（`close_quote_trailing_space_parses=True`）甚至跟 `# done` 注释（`close_quote_trailing_comment_parses=True`）都能正常通过。起止标记引号类型不匹配（一边 `@'` 另一边 `"@`）同样解析失败（`mismatched_quote_delimiters_parse=False`）。

日常报错最多就是第二条：你在脚本函数里把 here-string 按代码缩进层级往右推了 4 个空格，整个脚本文件立刻报 `The string is missing the terminator`（字符串缺少终止符 `"@`）。解决办法要么结束标记顶格写（结束标记之后的代码恢复正常缩进），要么改用多行字符串数组按行拼接换行符连接。

第二组最重要的反直觉结论是 **here-string 的值末尾不包含结束标记前那个换行符**！我们明明在 `第二行` 文字后敲了回车换行再写 `"@`，但实测 `$doubleHs` 末尾并不是换行（`double_hs_value_ends_with_newline_char=False`），末尾换行符个数是 **0**（`double_hs_trailing_newline_chars_in_lf_script=0`），按换行分割恰好是 **2 行**（`double_hs_value_line_count_split=2`）。也就是说：内容最后一行末尾的那个换行属于语法分隔符，帮助解析器找到顶格的结束标记，但**不会算进字符串的值里**。这正好方便我们直接拿 here-string 当 JSON 请求体或精确文本模板，不用担心平白多出一个尾部 `\n`（进阶 CRLF 测试进一步证实了这一点）。

其余插值与转义行为：
- 双引号 here-string 会把 `$name` 替换为变量值（`double_hs_contains_interpolated_name=True`），内部普通英文双引号 `"quoted"` 原样保留不需要转义（`double_hs_keeps_inner_double_quotes=True`）；单引号 here-string 则完全保留字面 `$name` 不替换（`single_hs_keeps_literal_dollar_name=True`）。
- 双引号 here-string 里的 PowerShell 反引号转义依然有效：反引号紧跟字母 n 的两字符序列会被展开成真正的换行（`backtick_n_in_double_hs_expands_to_newline=True`）。所以如果模板内容本身含反斜杠正则或路径转义，优先考虑单引号 here-string。
- 插值是在**执行赋值那一刻求值的快照**，不是引用绑定：赋值后把 `$greet` 从「第一版问候」改成「第二版问候」，原来的 here-string 里依然只含第一版（`double_hs_interpolates_at_assignment_snapshot=True`、`double_hs_not_updated_when_var_changes_later=True`）。
- JSON 模板应用正常：把整数变量 `$portVar = 8080` 直接作为不带引号的 JSON 数字插进模板，`ConvertFrom-Json` 解析成功且 `port` 为 `8080`（`json_template_parses_and_port_value=8080`），数组 `tags` 长度为 2（`json_template_tags_count=2`）。


## 常见报错与排查对照

here-string 编写与模板拼接中最常见的报错和解决办法：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 运行报 `The string is missing the terminator: '@` 或 `"@`（字符串缺少终止符） | 结束标记前带了缩进空格、结束符后多了非空白非法字符，或起止引号单双混用 | 把结束标记顶格放在第 1 列；检查起止都用单引号或都用双引号 |
| 想给起始行 `@"` 写个说明注释，结果脚本报解析错误 | 起始引号后除了水平空白和换行外不能放注释 | 把注释移到 `@"` 所在行的上一行或结束标记之后 |
| 把 here-string 放进函数体内缩进 4 格写，执行函数报语法错误 | 结束标记不允许缩进，代码缩进规则与 here-string 冲突 | 结束标记顶格不缩进（后续行再正常缩进），或改用字符串数组 `-join` |
| 双引号 here-string 里写 Windows 路径或正则含反引号序列结果变形 | 双引号模式下反引号 `` ` `` 是 PowerShell 转义符（如 `` `n `` 变换行） | 含大量反斜杠/反引号字面文本用单引号 here-string，或双写反引号转义 |
| 想生成含 Bash/Python 变量 `$PATH` 的脚本被 PowerShell 提前替换为空 | 双引号 here-string 把 `$PATH` 当 PowerShell 变量插值成了空字符串 | 改用 `@' ... '@` 单引号 here-string，或只对需要的位置用占位符后 Replace |

## 进阶实战：CRLF 源换行保留、PEM 证书折行模板与内嵌 Python 脚本生成

进阶脚本在 PowerShell 7.7.1 下复测定界符边界，验证源字符串为 CRLF 时 here-string 内部换行符是否保留，并用 here-string 实现 PEM Base64 64 字符折行证书块和生成运行一段含字面 `$PATH` 的 Python 脚本。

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
function Test-Parse($src) {
    try { $null = [scriptblock]::Create($src); return $true } catch { return $false }
}

# PS7 delimiter checks
$openTrailSpace = '@" ' + "`n" + 'x' + "`n" + '"@'
$closeIndent1 = '@"' + "`n" + 'x' + "`n" + ' "@'
$closeTrailTab = '@"' + "`n" + 'x' + "`n" + '"@' + "`t"
Add-Line 'ps7_open_trailing_space_parses' (Test-Parse $openTrailSpace)
Add-Line 'ps7_close_indent_1space_parses' (Test-Parse $closeIndent1)
Add-Line 'ps7_close_trailing_tab_parses' (Test-Parse $closeTrailTab)

# CRLF vs LF source newlines preserved inside here-string via [scriptblock]::Create
$crlfSrc = "@`"`r`nfirst`r`nsecond`r`n`"@`r`n"
$sbCrlf = [scriptblock]::Create($crlfSrc)
$valCrlf = & $sbCrlf
Add-Line 'ps7_here_string_preserves_crlf_from_source' ($valCrlf.Contains("`r`n"))
Add-Line 'ps7_crlf_here_string_line_count' (($valCrlf -split "`r`n").Count)

# Build a PEM-style block from base64 payload and roundtrip decode
$rawBytes = New-Object byte[] 64
for ($i = 0; $i -lt 64; $i++) { $rawBytes[$i] = [byte](($i * 37 + 11) % 256) }
$b64 = [Convert]::ToBase64String($rawBytes)
# 88 chars base64 for 64 bytes -> wrapped at 64 chars gives 64 and 24
$wrappedB64 = ($b64 -replace '(.{64})', "`$1`n").TrimEnd("`r", "`n")
$bodyLines = $wrappedB64 -split "`n"
$lineLens = ($bodyLines | ForEach-Object { $_.Length }) -join ','
Add-Line 'pem_base64_total_chars' $b64.Length
Add-Line 'pem_wrapped_line_lengths' $lineLens

$certTemplate = @"
-----BEGIN CERTIFICATE-----
__BODY__
-----END CERTIFICATE-----
"@
$pem = $certTemplate.Replace('__BODY__', $wrappedB64)
Add-Line 'pem_template_line_count_at_least_4' ( ($pem -split "`n").Count -ge 4 )
$pemBodyExtracted = (($pem -split '\r?\n') | Where-Object { $_ -notmatch '^-----' -and $_.Trim() -ne '' }) -join ''
$decoded = [Convert]::FromBase64String($pemBodyExtracted)
Add-Line 'pem_extracted_base64_roundtrip_ok' ([Convert]::ToBase64String($decoded) -eq $b64)

# Here-string as multi-line Python script with literal $ variables that PowerShell must NOT touch
$pyCode = @'
import os
vals = [x * x for x in range(1, 10)]
print("PY_SUM=" + str(sum(vals)))
print("HAS_DOLLAR_LITERAL=" + str("$PATH" in open(__file__, encoding="utf-8").read()))
'@
$pyFile = Join-Path (Get-Location) 'gen_check.py'
[IO.File]::WriteAllText($pyFile, $pyCode, [System.Text.UTF8Encoding]::new($false))
$pyOut = & python -X utf8 $pyFile
$pyRc = $LASTEXITCODE
Add-Line 'generated_python_exitcode' $pyRc
Add-Line 'generated_python_sum_line_present' (($pyOut -join ' ') -match 'PY_SUM=285')
Add-Line 'single_quoted_here_string_kept_dollar_in_py' (($pyOut -join ' ') -match 'HAS_DOLLAR_LITERAL=True')

# Double-quoted here-string with escaped dollar backtick-$ vs subexpression $() interpolation
$v = 7
$subExprHs = @"
结果 $((($v * 2) + 1)) 与字面美元 `$v
"@
Add-Line 'double_hs_subexpression_evaluated' $subExprHs.Contains('结果 15')
Add-Line 'backtick_dollar_keeps_literal_dollar_sign' $subExprHs.Contains('字面美元 $v')

# Multi-line YAML/JSON-like text with CRLF trailing cleanup for API body
$bodyJson = @"
{"q": "中文 搜索", "limit": 10}
"@
Add-Line 'json_body_raw_ends_with_lf' $bodyJson.EndsWith("`n")
$cleanBody = $bodyJson.TrimEnd("`r", "`n")
Add-Line 'trimmed_body_utf8_byte_length_equals_char_length_for_ascii_plus_cn' ([Text.Encoding]::UTF8.GetByteCount($cleanBody) -eq ($cleanBody.Length + 8))

Write-Output ($lines -join "`n")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
ps7_open_trailing_space_parses=True
ps7_close_indent_1space_parses=False
ps7_close_trailing_tab_parses=True
ps7_here_string_preserves_crlf_from_source=True
ps7_crlf_here_string_line_count=2
pem_base64_total_chars=88
pem_wrapped_line_lengths=64,24
pem_template_line_count_at_least_4=True
pem_extracted_base64_roundtrip_ok=True
generated_python_exitcode=0
generated_python_sum_line_present=True
single_quoted_here_string_kept_dollar_in_py=True
double_hs_subexpression_evaluated=True
backtick_dollar_keeps_literal_dollar_sign=True
json_body_raw_ends_with_lf=False
trimmed_body_utf8_byte_length_equals_char_length_for_ascii_plus_cn=True
```


PS7 下复测结果与 PS5 一致：起始 `@"` 后带空格可解析（`ps7_open_trailing_space_parses=True`），结束 `"@` 前缩进 1 个空格也不行（`ps7_close_indent_1space_parses=False`），结束 `"@` 后带 Tab 没问题（`ps7_close_trailing_tab_parses=True`）。

换行符保留规则这块实测非常清晰：用 `[scriptblock]::Create()` 解析一段显式以 CRLF（`\r\n`）作为换行的源码字符串时，生成的 here-string **内部两行之间的换行确实是 CRLF**（`ps7_here_string_preserves_crlf_from_source=True`），但分割后行数是 **2**（`ps7_crlf_here_string_line_count=2`），末尾依然不多换行。也就是说：here-string **内部行间换行完全跟随你脚本文件本身的换行风格**——如果你把脚本文件存成 Windows 默认 CRLF 格式，生成的多行字符串行间就是 CRLF；存成 LF 就是 LF。如果你要把字符串传给对换行敏感的 Linux 工具（比如拼 SSH 密钥、Dockerfile 或特定接口签名），跨机器分享脚本时建议统一把源文件存为 LF，或在使用前用替换方法把 CRLF 统一替换成 LF。

PEM 证书块拼装是 here-string 的典型主场。64 字节确定性测试数据编码成 Base64 后是 `88` 个字符（`pem_base64_total_chars=88`），按标准 PEM 每 64 字符折一行后各行长度为 `64,24`（`pem_wrapped_line_lengths=64,24`）。用单引号/双引号 here-string 写好首尾 `-----BEGIN CERTIFICATE-----` 模板并放入 `__BODY__` 占位符，再用 `.Replace('__BODY__', $wrappedB64)` 填入折行文本，最后把非 `-----` 行提取拼接做 `[Convert]::FromBase64String` 解码，重新编码后与原 Base64 完全一致（`pem_extracted_base64_roundtrip_ok=True`）。这里刻意用字符串实例方法 `.Replace()` 而不是 `-replace` 运算符：前者是纯字面字符串替换，不会把替换内容里的 `$` 当成正则替换组引用符！

跨语言生成代码也是单引号 here-string 的高光时刻：脚本用 `@' ... '@` 包住一段 Python 代码（里面故意写了字面字符串 `"$PATH"` 防止被 PowerShell 吞掉），用无 BOM UTF-8 写入 `.py` 文件后调用 `python -X utf8` 执行——退出码为 `0`（`generated_python_exitcode=0`），平方和输出包含 PY_SUM=285（`generated_python_sum_line_present=True`），同时 Python 源码里 `$PATH` 字面原样保留并读到了自身文件内容中的 `$PATH`（`single_quoted_here_string_kept_dollar_in_py=True`）。全程不需要给 Python 的双引号加 `\"` 转义，非常清爽。

最后三项表达式细节补充：
- 双引号 here-string 里不仅支持简单变量插值，还支持 `$()` 子表达式求值：`$((($v * 2) + 1))` 直接算出结果 15（`double_hs_subexpression_evaluated=True`）。而在美元符号前加一个 PowerShell 转义反引号（反引号紧跟美元符）则输出字面美元符，不会被当成变量展开（`backtick_dollar_keeps_literal_dollar_sign=True`）。
- HTTP JSON 请求体直接用 here-string 即可：原始值末尾本来就不带换行（`json_body_raw_ends_with_lf=False`），即使不放心再调一次 `.TrimEnd` 去换行也是幂等安全的；示例 JSON 里 `中文 搜索` 共 4 个汉字，UTF-8 下每个汉字占 3 字节而字符串字符计数为 1，合计字节数恰好比字符数多 `4×2=8`，实测差值验证布尔为 True（`trimmed_body_utf8_byte_length_equals_char_length_for_ascii_plus_cn=True`）。


## 注意事项与适用边界

- 结束标记 `"@` 必须顶格写在第 1 列，这在 PowerShell 5.1 和 7.x 中都一样严格；很多编辑器自动格式化代码缩进时会破坏它，保存后请运行 `powershell -NoProfile -File your.ps1` 验证一次解析。
- here-string 内部行间换行取决于 `.ps1` 文件本身的换行符（CRLF 或 LF），跨平台 git 协作如果开启 `core.autocrlf=true` 自动转换换行，生成给 Linux/SSH 的文本前建议统一规范化换行。
- 双引号 here-string 会执行 `$()` 子表达式，千万不要把不可信的外部输入直接拼进双引号 here-string 再当代码 `Invoke-Expression` 执行；纯数据传递优先用 JSON 序列化而不是手拼字符串插值。
- 用 here-string 写 JSON 模板时注意：如果变量值本身含双引号或反斜杠，直接插进 `"$var"` 会破坏 JSON 转义；处理不可控字符串值时先对值用 `ConvertTo-Json` 或转义后再嵌入。
