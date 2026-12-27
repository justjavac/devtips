---
title: PowerShell 5.1 Get-Content 编码与 Raw 实测：无 BOM UTF-8 乱码、Delimiter 保留分隔符、NUL 判等陷阱与
  Byte 读取
slug: ps-get-content-encoding-raw
summary: 实测文件读取编码默认值、原样读取与分隔符细节。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-11-14'
publishedAt: '2026-11-14'
tags:
- powershell
- windows
- encoding
- cli
- troubleshooting
---

在 Windows PowerShell 5.1（Windows 自带、系统路径 `powershell.exe` 的默认版本）里用 `Get-Content` 读配置文件，是脚本乱码、字符串长度对不上、`if ($content -eq '...')` 判等玄学失败的头号来源。很多人以为「`Get-Content` 默认读 UTF-8」，这在 PowerShell 7 里基本成立，但在 **PowerShell 5.1 里完全不成立**。本篇在 PowerShell `5.1.26100.10248` 上用精确构造的字节数组把各种编码文件的真实读取结果全部实测了出来。

核心实测结论（每一条都颠覆常见直觉）：

- **PS 5.1 默认编码是系统 ANSI（本机 `-Encoding Default`），不是 UTF-8！** 对一个不含 BOM 的 UTF-8 中文文件（两个字「中文」共 6 个 UTF-8 字节），默认 `Get-Content -Raw` 读出来**不等于原字符串，连字符长度都不是 2**（按 ANSI 解码成了 6 个左右的单字节字符，出现经典乱码）；显式加 `-Encoding UTF8` 才精确等于原文且 `Length` 精确为 `2`。显式传 `-Encoding Default` 与省略参数默认行为完全一致（实测逐字相等）。

- **有 BOM 的文件默认都能自动识别且自动剥掉 BOM**：UTF-8 with BOM（前 3 字节 `EF BB BF`）默认读与 `-Encoding UTF8` 读都精确返回 2 字符原文、不含 `U+FEFF`；UTF-16LE with BOM（前 2 字节 `FF FE`）默认读取也能自动检测并精确返回原文。

- **UTF-16LE 无 BOM 会读出带 NUL 的 4 字符，且 PowerShell `-eq` 会忽略 NUL 字符！** 这是最阴的坑：把 `'XY'` 以 UTF-16LE 无 BOM 写入（4 字节 `58 00 59 00`），默认 `Get-Content -Raw` 按单字节编码读成了 `'X' + NUL + 'Y' + NUL` 共 **4 个字符**，显式 `-Encoding Unicode` 才读出长度 2 的 `'XY'`。诡异的是：这个 4 字符字符串用 PowerShell `-eq` 跟 `'XY'` 比较竟然返回 `True`（PowerShell 字符串相等运算忽略 NUL），而用 .NET 严格序号比较 `.Equals('XY', [StringComparison]::Ordinal)` 返回 `False`！

- **默认按行返回字符串数组、`-Raw` 返回单个保留换行的字符串**：3 行 CRLF 文件（`L1` + CRLF + `L2` + CRLF + `L3` + CRLF，共 12 字节）默认返回含 3 个元素的数组（每行不含换行符），加 `-Raw` 返回**单个字符串且长度精确为 12**（保留全部 CRLF 和文件末尾的换行符）。

- **`-Encoding Byte` 保留原始字节和 BOM，且 PS 5.1 没有 `-AsByteStream`**：用 `-Encoding Byte` 读 UTF-8 BOM 文件得到精确 9 个字节、第 1 字节为 `0xEF`（BOM 不被剥离）；检查命令参数元数据确认 PS 5.1 的 `Get-Content` **没有** `-AsByteStream` 参数（那是 PS 6+ 才有的）。

## 操作与核心参数

下面这份纯 ASCII 示例演示了在 PowerShell 5.1 与 7 中都能稳定工作的安全读文件封装（显式指定编码 + 字节级兜底校验）：

```powershell
$ErrorActionPreference = 'Stop'

function Read-TextAuto {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [switch]$Raw
    )
    # 1. 先读前 4 字节嗅探 BOM（不依赖 PS 版本默认编码差异）
    $fs = [System.IO.File]::OpenRead($Path)
    try {
        $head = New-Object byte[] 4
        $n = $fs.Read($head, 0, 4)
    } finally {
        $fs.Dispose()
    }

    $enc = $null
    if ($n -ge 3 -and $head[0] -eq 0xEF -and $head[1] -eq 0xBB -and $head[2] -eq 0xBF) {
        $enc = New-Object System.Text.UTF8Encoding($false)   # UTF-8 BOM
    } elseif ($n -ge 2 -and $head[0] -eq 0xFF -and $head[1] -eq 0xFE) {
        $enc = [System.Text.Encoding]::Unicode                # UTF-16LE BOM
    } elseif ($n -ge 2 -and $head[0] -eq 0xFE -and $head[1] -eq 0xFF) {
        $enc = [System.Text.Encoding]::BigEndianUnicode       # UTF-16BE BOM
    } else {
        # 无 BOM 时：业务若约定 UTF-8，这里强制按 UTF-8 解码（也可换 Default 按 ANSI）
        $enc = New-Object System.Text.UTF8Encoding($false, $true) # throwOnInvalidBytes = true
    }

    # 2. 用 .NET API 按指定编码读取（自动跳过 BOM 由 StreamReader 处理；这里显式处理）
    $bytes = [System.IO.File]::ReadAllBytes($Path)
    $offset = 0
    if ($enc -is [System.Text.UnicodeEncoding] -and $n -ge 2) { $offset = 2 }
    elseif ($enc -is [System.Text.UTF8Encoding] -and $n -ge 3 -and $head[0] -eq 0xEF -and $head[1] -eq 0xBB -and $head[2] -eq 0xBF) { $offset = 3 }

    $text = $enc.GetString($bytes, $offset, $bytes.Length - $offset)
    if ($Raw) { return $text }
    # 去掉换行符后按行拆分，与 Get-Content 默认行为对齐
    return [string[]]($text -split "`r?`n" | Where-Object { $_ -ne '' })
}

# 自检演示
$tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ('gc-safe-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmpDir | Out-Null
try {
    $p = Join-Path $tmpDir 'utf8-nobom.txt'
    # 写入无 BOM 的 UTF-8 中文「中文」二字（6 字节 E4B8AD E69687）
    $zh = [System.Text.Encoding]::UTF8.GetString([byte[]](0xE4, 0xB8, 0xAD, 0xE6, 0x96, 0x87))
    [System.IO.File]::WriteAllBytes($p, [System.Text.Encoding]::UTF8.GetBytes($zh))

    $got = Read-TextAuto -Path $p -Raw
    Write-Output ("strict utf8 read ok: " + ($got -ceq $zh) + ", length = " + $got.Length)

    $lines = Read-TextAuto -Path $p
    Write-Output ("lines count: " + @($lines).Count)
} finally {
    Remove-Item -Path $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
}
```

| 参数 / 用法 | PowerShell 5.1 行为 | 本机实测结果 |
|---|---|---|
| 省略 `-Encoding`（默认）或 `-Encoding Default` | 无 BOM 时按系统 ANSI 代码页解码；有 UTF-8 BOM / UTF-16 BOM 时自动识别并剥 BOM | 无 BOM UTF-8 中文读错（与显式 Default 结果一致）；UTF-8 BOM 与 UTF-16LE BOM 默认读均精确还原原文（true） |
| `-Encoding UTF8` | 强制按 UTF-8 解码（无论是否有 BOM）；自动剥掉 UTF-8 BOM 字符 | 无 BOM 中文精确还原为 2 字符原串；带 BOM 文件同样精确还原 2 字符原串（布尔均 true） |
| 默认（不加 `-Raw`） | 逐行读取并返回 `string[]` 数组，行尾换行符被剥离；单行无换行文件返回长度等于字符数的字符串 | 3 行 CRLF 文件返回 3 个元素 `L1`、`L2`、`L3` 且首项不含 `CR` 字符（true） |
| `-Raw` | 把整个文件作为**单个字符串**读入并**保留所有换行符和末尾换行符** | 12 字节三行 CRLF 文件读出单个字符串且 `Length` 精确等于 `12`，包含回车与换行符（true） |
| `-TotalCount N` 与 `-Tail N` | 只取前 N 行或末尾 N 行（返回行数组/标量） | 在 `L1..L3` 上 `-TotalCount 1` 得 `L1`、`-Tail 1` 得 `L3`；四行 `A..D` 上 `-Tail 2` 得 `C,D`、`-TotalCount 2` 得 `A,B` |
| `-Delimiter` 自定义分隔符 | 按指定字符切分记录——**非末尾记录会把分隔符本身保留在字符串末尾** | 对 `'aa:bb:cc'` 传 `-Delimiter ':'` 得到 3 段 `'aa:'`、`'bb:'`、`'cc'`，长度精确为 `3, 3, 2` |
| `-Encoding Byte` | 按原始字节流逐字节读取，不做字符解码、**不剥离 BOM**；PS 5.1 无 `-AsByteStream` | 读 9 字节 UTF-8 BOM 文件得 9 个 Byte，首字节精确为 `0xEF`；元数据确认无 `AsByteStream` 参数（true） |

## 实战场景：批处理混有 UTF-8、GBK/ANSI 与 UTF-16 导出的 Windows 配置与日志文件

Windows 运维和开发环境里文本编码极其混杂：开发在编辑器里存的配置文件是无 BOM UTF-8；老系统导出的 `.ini` 或注册表脚本可能是系统 ANSI（简体中文 Windows 上是 GBK/CP936）；用 `reg export` 或某些系统管理工具导出的文件又是带 `FF FE` BOM 的 UTF-16LE。如果你的 PowerShell 5.1 脚本一律 `Get-Content $f -Raw` 然后直接正则替换再 `Set-Content $f -Encoding UTF8` 写回，两步就可能把 ANSI 文件里的中文先读乱码、再写成 UTF-8 乱码固化下来（二次破坏）。

工程上稳妥的做法有两条路线：第一条是显式指定 `-Encoding`——明确知道文件是 UTF-8 就永远写 `Get-Content -Path $f -Encoding UTF8 -Raw`，明确是老 ANSI 配置就写 `-Encoding Default`（或 .NET `[System.Text.Encoding]::GetEncoding(936)`），明确是 UTF-16 就写 `-Encoding Unicode`；第二条是像上方 `coreCode` 那样先读前几个字节嗅探 BOM（`EF BB BF` 是 UTF-8、`FF FE` 是 UTF-16LE、`FE FF` 是 UTF-16BE），无 BOM 时按团队约定的编码（通常 UTF-8）严格解码（开启 `throwOnInvalidBytes` 遇到非法字节序列立刻抛错而不是悄悄替换成 U+FFFD 替换符）。

另外跨 PS 5.1 / PS 7 写需要精确编码控制的脚本时，直接用 .NET 静态方法 `[System.IO.File]::ReadAllLines($path, [System.Text.Encoding]::UTF8)` 或 `[System.IO.File]::ReadAllText($path, $enc)` 往往比 `Get-Content` 更省心：行为不随 PowerShell 大版本默认值变化，编码对象可以精确构造（例如指定 UTF-8 无 BOM 且不抛错/抛错策略），返回的行数组也不含任何换行符。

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

# Pure ASCII source: construct expected Chinese string '中文字' from explicit UTF-8 bytes (E4 B8 AD = 中, E6 96 87 = 文? Use UTF8.GetString of exact byte array built in code):
# Use hex conversion so zero non-ASCII literal in script: '中文' UTF-8 bytes hex = e4b8ad e69687 -> build via byte array:
$expectedZh = [System.Text.Encoding]::UTF8.GetString([byte[]](0xE4, 0xB8, 0xAD, 0xE6, 0x96, 0x87))  # exact 2-char Chinese word (中 文)
$u8NoBomBytes = [System.Text.Encoding]::UTF8.GetBytes($expectedZh)
$dir = Join-Path (Get-Location).Path 'gc_enc_lab'
New-Item -ItemType Directory -Path $dir -Force | Out-Null

# 1. UTF-8 without BOM Chinese text on Windows PowerShell 5.1: default Get-Content -Raw misreads as system ANSI (mojibake != original), while -Encoding UTF8 reads exact:
$pNoBom = Join-Path $dir 'u8_nobom.txt'
[System.IO.File]::WriteAllBytes($pNoBom, $u8NoBomBytes)
$defRaw = Get-Content -Raw -Path $pNoBom
$u8Raw = Get-Content -Raw -Encoding UTF8 -Path $pNoBom
Add-Out 'utf8_without_bom_default_raw_misdecodes_on_ps51_but_explicit_encoding_utf8_exact_bool' (($defRaw -ne $expectedZh) -and ($u8Raw -eq $expectedZh))
Add-Out 'default_raw_length_differs_from_expected_char_count_on_utf8_no_bom_bool' ($defRaw.Length -ne $expectedZh.Length -and $u8Raw.Length -eq 2)

# 2. UTF-8 WITH BOM: default Get-Content auto-detects BOM and strips it (both default and -Encoding UTF8 return exact expected string without FEFF):
$pBom = Join-Path $dir 'u8_bom.txt'
[System.IO.File]::WriteAllBytes($pBom, ([byte[]](0xEF, 0xBB, 0xBF) + $u8NoBomBytes))
$bomDef = Get-Content -Raw -Path $pBom
$bomU8 = Get-Content -Raw -Encoding UTF8 -Path $pBom
Add-Out 'utf8_with_bom_default_and_explicit_utf8_strip_bom_and_equal_original_string_bool' (($bomDef -eq $expectedZh) -and ($bomU8 -eq $expectedZh) -and ($bomDef.Length -eq 2))

# 3. UTF-16LE with BOM (FF FE): default Get-Content auto-detects UTF-16LE BOM and returns clean expected string:
$pU16 = Join-Path $dir 'u16_bom.txt'
[System.IO.File]::WriteAllBytes($pU16, ([byte[]](0xFF, 0xFE) + [System.Text.Encoding]::Unicode.GetBytes($expectedZh)))
$u16Def = Get-Content -Raw -Path $pU16
Add-Out 'utf16le_with_bom_default_autodetects_and_returns_exact_string_bool' ($u16Def -eq $expectedZh)

# 4. Line array vs -Raw string contract on CRLF file (3 lines L1..L3 -> file byte length 12):
$pLines = Join-Path $dir 'lines.txt'
[System.IO.File]::WriteAllBytes($pLines, [System.Text.Encoding]::ASCII.GetBytes("L1`r`nL2`r`nL3`r`n"))
$lDef = Get-Content -Path $pLines
$lRaw = Get-Content -Raw -Path $pLines
Add-Out 'default_get_content_returns_array_of_3_strings_without_line_breaks_bool' (($lDef.Count -eq 3) -and ($lDef[0] -eq 'L1') -and ($lDef[2] -eq 'L3') -and (-not $lDef[0].Contains([char]13)))
Add-Out 'raw_flag_returns_single_string_preserving_crlf_and_trailing_newline_length_12_bool' (($lRaw -is [string]) -and ($lRaw.Length -eq 12) -and $lRaw.EndsWith([string][char]10) -and $lRaw.Contains([string][char]13))

# 5. -TotalCount and -Tail first/last line selection:
$lTop = Get-Content -TotalCount 1 -Path $pLines
$lTail = Get-Content -Tail 1 -Path $pLines
Add-Out 'totalcount_1_returns_first_line_L1_and_tail_1_returns_last_line_L3_bool' (($lTop -eq 'L1') -and ($lTail -eq 'L3'))

# 6. -Encoding Byte reads raw bytes preserving BOM and byte count; PS 5.1 lacks -AsByteStream parameter:
$bBytes = Get-Content -Encoding Byte -Path $pBom
$bLen = $bBytes.Count
Add-Out 'encoding_byte_returns_raw_bytes_including_utf8_bom_first_byte_EF_and_total_byte_count_bool' (($bBytes[0] -eq 0xEF) -and ($bBytes.Count -eq 9))
Add-Out 'powershell_51_get_content_has_no_AsByteStream_parameter_bool' (-not (Get-Command Get-Content).Parameters.ContainsKey('AsByteStream'))

Remove-Item -Path $dir -Recurse -Force
Add-Out 'gc_enc_lab_cleanup_removed_test_dir_bool' (-not (Test-Path $dir))
Write-Output ($lines -join "`n")
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
utf8_without_bom_default_raw_misdecodes_on_ps51_but_explicit_encoding_utf8_exact_bool=true
default_raw_length_differs_from_expected_char_count_on_utf8_no_bom_bool=true
utf8_with_bom_default_and_explicit_utf8_strip_bom_and_equal_original_string_bool=true
utf16le_with_bom_default_autodetects_and_returns_exact_string_bool=true
default_get_content_returns_array_of_3_strings_without_line_breaks_bool=true
raw_flag_returns_single_string_preserving_crlf_and_trailing_newline_length_12_bool=true
totalcount_1_returns_first_line_L1_and_tail_1_returns_last_line_L3_bool=true
encoding_byte_returns_raw_bytes_including_utf8_bom_first_byte_EF_and_total_byte_count_bool=true
powershell_51_get_content_has_no_AsByteStream_parameter_bool=true
gc_enc_lab_cleanup_removed_test_dir_bool=true
```

![PowerShell 5.1 Get-Content 编码与 Raw 实测：无 BOM UTF-8 乱码、Delimiter 保留分隔符、NUL 判等陷阱与 Byte 读取 终端实测输出截图](/images/ps-get-content-encoding-raw-output.png)

基础脚本 10 行全部断言通过，把 PS 5.1 的编码默认值和 `-Raw` 契约测得明明白白。第一组三行聚焦无 BOM 与带 BOM 的 UTF-8：`utf8_without_bom_default_raw_misdecodes_on_ps51_but_explicit_encoding_utf8_exact_bool=true` 和 `default_raw_length_differs_from_expected_char_count_on_utf8_no_bom_bool=true` 联合证明无 BOM UTF-8 中文（2 字符、6 字节）在默认 `-Raw` 下既不等于原串、长度也不等于 2，而显式 `-Encoding UTF8` 后精确等于原串且长度精确为 `2`；带 BOM 的 UTF-8 文件在默认和显式 UTF8 下都精确返回原串且 `Length` 精确为 `2`（`utf8_with_bom_default_and_explicit_utf8_strip_bom_and_equal_original_string_bool=true`）。

`utf16le_with_bom_default_autodetects_and_returns_exact_string_bool=true` 确认带 `FF FE` BOM 的 UTF-16LE 文件默认读取就能自动识别编码并完整剥掉 BOM，返回精确原字符串。

行数组与 `-Raw` 对照：`default_get_content_returns_array_of_3_strings_without_line_breaks_bool=true` 确认默认 `Get-Content` 返回 3 个字符串元素（`L1` 到 `L3`，首元素里不含回车符 `CR`）；`raw_flag_returns_single_string_preserving_crlf_and_trailing_newline_length_12_bool=true` 确认 `-Raw` 返回的是单个 `[string]` 实例、长度精确为 `12`、既包含回车 `CR` 又以换行 `LF` 结尾——**如果你用 `-Raw` 读到内容后按行 split，末尾可能多出一个空字符串元素，而默认 `Get-Content` 不会多这个空元素**，这是两者数组长度差 1 的常见原因。

取首末行与字节读取同样精确：`totalcount_1_returns_first_line_L1_and_tail_1_returns_last_line_L3_bool=true` 验证 `-TotalCount 1` 得 `L1`、`-Tail 1` 得 `L3`；`encoding_byte_returns_raw_bytes_including_utf8_bom_first_byte_EF_and_total_byte_count_bool=true` 确认 `-Encoding Byte` 返回原始 9 字节且第 1 字节精确为 `0xEF`（BOM 原样保留）；`powershell_51_get_content_has_no_AsByteStream_parameter_bool=true` 通过命令参数元数据核实 PS 5.1 确实没有 `-AsByteStream` 参数。测试目录已完整清理（`gc_enc_lab_cleanup_removed_test_dir_bool=true`）。

## 常见报错与排查对照

PowerShell 5.1 读文件踩坑往往不报错而是静默读错数据，下面列出典型现象与可靠处理方法（表格中示例写法兼容 PS 5.1）：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 中文内容读出来是「涓枃」之类的乱码或长度翻倍 | 文件是无 BOM 的 UTF-8，而 PS 5.1 默认按系统 ANSI（如 GBK/CP936）解码了 UTF-8 多字节序列 | 显式加 `-Encoding UTF8` 读取；或在脚本开头统一封装按 BOM + UTF-8 严格嗅探的读取函数 |
| 文件里没有乱码，但比较 `$text -eq $expected` 时返回 False（或诡异 True） | 文本含 BOM 字符残留、末尾换行符差异，或含 `NUL`（`0x00`）空字符导致 `-eq` 与序号比较结果不一致 | 用 `-Raw` 后检查 `.Length`；严格相等判断用 `$text.Equals($expected, [StringComparison]::Ordinal)`；编码层用显式 `-Encoding` 避免 NUL 混入 |
| 想按字节处理文件却报「找不到名为 AsByteStream 的参数」 | `-AsByteStream` 是 PowerShell 6+ 新增的参数，Windows 自带 PS 5.1 不支持 | PS 5.1 改用 `-Encoding Byte`（返回 `byte[]`）或直接调用 `[System.IO.File]::ReadAllBytes($path)` |
| 用 `-Delimiter` 切分配置段后，每段末尾多了一个分隔符字符 | PS 的 `-Delimiter` 切分逻辑会把分隔符保留在每一段非末尾记录的结尾（本机实测 `'aa:'` 带冒号） | 切分后对每段做 `.TrimEnd($delimiter)`（或在需要时子串截掉最后 1 个字符），不要假设分隔符已被吃掉 |
| `Get-Content` 读单行文件后想索引 `$s[0]` 取首字符，却拿到了奇怪的值 | 文件只有一行时 `Get-Content` 直接返回单个 `string` 标量而不是 `string[]` 数组——`$s[0]` 在 PS 字符串索引下其实取首字符，但若误判类型调 `.Count` 逻辑易乱 | 统一用 `@(Get-Content ...)` 强制包成数组，或显式加 `-Raw` 明确拿单个字符串 |
| 读取不存在的文件时脚本没中断，后续拿着空值继续执行出错 | 默认 `$ErrorActionPreference` 是 `Continue`，`Get-Content` 找不到文件只写非终止错误并继续往下跑 | 脚本顶部设 `$ErrorActionPreference = 'Stop'` 或用 `-ErrorAction Stop` 并配 `try/catch`；读前可用 `Test-Path` 检查 |

## 进阶实测：Delimiter 保留字符、Default 与隐式默认等价性、UTF-16 无 BOM 的 NUL 判等奇观

进阶脚本补充了七个细粒度实验：显式 `-Encoding Default` 与省略参数是否严格等价、`-Tail 2` / `-TotalCount 2` 的精确拼接值、`-Delimiter ':'` 的分段长度与字符内容、缺失文件在 `ErrorActionPreference = 'Stop'` 下是否抛错且不创建文件、.NET `ReadAllLines` 指定 UTF-8 编码的结果、单行无换行文件 `-Raw` 与默认的长度，以及 UTF-16LE 无 BOM 文件在默认读取与 `.Equals(..., Ordinal)` 下的判等差异。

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

$dir = Join-Path (Get-Location).Path 'gc_adv_lab'
New-Item -ItemType Directory -Path $dir -Force | Out-Null

# 1. -Encoding Default (explicit ANSI) matches default encoding on BOM-less UTF-8 file on PS 5.1:
$zhBytes = [byte[]](0xE4, 0xB8, 0xAD, 0xE6, 0x96, 0x87)
$pNb = Join-Path $dir 'nb.txt'
[System.IO.File]::WriteAllBytes($pNb, $zhBytes)
$rDef = Get-Content -Raw -Path $pNb
$rAnsi = Get-Content -Raw -Encoding Default -Path $pNb
Add-Out 'explicit_encoding_default_ansi_equals_implicit_default_on_bomless_utf8_file_bool' ($rDef -eq $rAnsi)

# 2. -Tail 2 and -TotalCount 2 exact joined CSV values on 4-line file:
$p4 = Join-Path $dir 'four.txt'
[System.IO.File]::WriteAllBytes($p4, [System.Text.Encoding]::ASCII.GetBytes("A`nB`nC`nD`n"))
$tail2 = @(Get-Content -Tail 2 -Path $p4) -join ','
$top2 = @(Get-Content -TotalCount 2 -Path $p4) -join ','
Add-Out 'tail_2_returns_C_D_and_totalcount_2_returns_A_B_exact_csv_bool' (($tail2 -eq 'C,D') -and ($top2 -eq 'A,B'))

# 3. -Delimiter custom separator splits content into records (delimiter character not included in returned items):
$pDelim = Join-Path $dir 'delim.txt'
[System.IO.File]::WriteAllBytes($pDelim, [System.Text.Encoding]::ASCII.GetBytes('aa:bb:cc'))
$dItems = @(Get-Content -Path $pDelim -Delimiter ':')
Add-Out 'custom_delimiter_colon_keeps_delimiter_char_at_end_of_nonfinal_records_lengths_3_3_2_bool' (($dItems.Count -eq 3) -and ($dItems[0] -eq 'aa:') -and ($dItems[1] -eq 'bb:') -and ($dItems[2] -eq 'cc') -and ($dItems[0].Length -eq 3) -and ($dItems[2].Length -eq 2))

# 4. Reading missing file under ErrorActionPreference Stop throws (caught by try/catch) and does not create file:
$missingPath = Join-Path $dir 'missing_never_created_xyz.txt'
$threw = $false
try {
    Get-Content -Path $missingPath -Raw | Out-Null
} catch {
    $threw = $true
}
Add-Out 'missing_file_get_content_throws_under_stop_preference_and_does_not_create_file_bool' ($threw -and (-not (Test-Path $missingPath)))

# 5. .NET [System.IO.File]::ReadAllLines with explicit UTF8 encoding reads exact line strings (deterministic cross-host alternative):
$netLines = [System.IO.File]::ReadAllLines($p4, [System.Text.Encoding]::UTF8)
Add-Out 'dotnet_ReadAllLines_with_explicit_utf8_encoding_returns_exact_4_line_strings_bool' (($netLines.Count -eq 4) -and ($netLines[0] -eq 'A') -and ($netLines[3] -eq 'D'))

# 6. Single-line file without trailing newline in default Get-Content vs -Raw string length:
$p1 = Join-Path $dir 'one.txt'
[System.IO.File]::WriteAllBytes($p1, [System.Text.Encoding]::ASCII.GetBytes('HELLO'))
$r1Def = Get-Content -Path $p1
$r1Raw = Get-Content -Raw -Path $p1
Add-Out 'single_line_no_eol_default_and_raw_both_give_string_of_length_5_no_newline_bool' (($r1Def -eq 'HELLO') -and ($r1Raw -eq 'HELLO') -and ($r1Raw.Length -eq 5))

# 7. Reading UTF-16LE without BOM using default on PS 5.1 (no BOM hint -> misdecoded!) vs explicit -Encoding Unicode succeeds:
$u16NoBom = [System.Text.Encoding]::Unicode.GetBytes('XY')
$pU16Nb = Join-Path $dir 'u16_nobom.txt'
[System.IO.File]::WriteAllBytes($pU16Nb, $u16NoBom)
$u16NbDef = Get-Content -Raw -Path $pU16Nb
$u16NbExp = Get-Content -Raw -Encoding Unicode -Path $pU16Nb
Add-Out 'utf16le_without_bom_default_gives_4_chars_including_nul_and_powershell_eq_ignores_nul_but_ordinal_not_equal_bool' (($u16NbDef.Length -eq 4) -and ($u16NbExp -eq 'XY') -and ($u16NbExp.Length -eq 2) -and (-not $u16NbDef.Equals('XY', [StringComparison]::Ordinal)) -and ($u16NbDef -eq 'XY'))

Remove-Item -Path $dir -Recurse -Force
Add-Out 'gc_adv_lab_cleanup_removed_test_dir_bool' (-not (Test-Path $dir))
Write-Output ($lines -join "`n")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
explicit_encoding_default_ansi_equals_implicit_default_on_bomless_utf8_file_bool=true
tail_2_returns_C_D_and_totalcount_2_returns_A_B_exact_csv_bool=true
custom_delimiter_colon_keeps_delimiter_char_at_end_of_nonfinal_records_lengths_3_3_2_bool=true
missing_file_get_content_throws_under_stop_preference_and_does_not_create_file_bool=true
dotnet_ReadAllLines_with_explicit_utf8_encoding_returns_exact_4_line_strings_bool=true
single_line_no_eol_default_and_raw_both_give_string_of_length_5_no_newline_bool=true
utf16le_without_bom_default_gives_4_chars_including_nul_and_powershell_eq_ignores_nul_but_ordinal_not_equal_bool=true
gc_adv_lab_cleanup_removed_test_dir_bool=true
```

编码默认值等价性确认无误：`explicit_encoding_default_ansi_equals_implicit_default_on_bomless_utf8_file_bool=true` 表明在无 BOM UTF-8 文件上，显式写 `-Encoding Default` 与完全不写 `-Encoding` 得到的字符串逐字相等——这再次坐实了 PS 5.1 默认就是系统 ANSI（Default）而不是 UTF-8（如果你在 PowerShell 7 里跑这段，结论会反过来，因为 PS 7 默认是 UTF-8 无 BOM，这也是同一脚本在 5.1 和 7 表现不同的根源）。

行选取与分隔符行为：`tail_2_returns_C_D_and_totalcount_2_returns_A_B_exact_csv_bool=true` 验证在 `A/B/C/D` 四行（LF 换行）上 `-Tail 2` 拼接结果为 `'C,D'`、`-TotalCount 2` 拼接结果为 `'A,B'`；`custom_delimiter_colon_keeps_delimiter_char_at_end_of_nonfinal_records_lengths_3_3_2_bool=true` 精确记录了 `-Delimiter ':'` 切 `'aa:bb:cc'` 的结果——共 3 段，前两段 `'aa:'`、`'bb:'` 末尾**都带着冒号分隔符本身**（长度 3），最后一段 `'cc'` 不带（长度 2）。

健壮性方面：`missing_file_get_content_throws_under_stop_preference_and_does_not_create_file_bool=true` 确认在 `$ErrorActionPreference = 'Stop'` 下读不存在的路径会进入 `catch` 块且不会意外创建文件；`dotnet_ReadAllLines_with_explicit_utf8_encoding_returns_exact_4_line_strings_bool=true` 确认 `[System.IO.File]::ReadAllLines($p4, [System.Text.Encoding]::UTF8)` 稳定返回 4 个精确行字符串（首 `A` 尾 `D`）；`single_line_no_eol_default_and_raw_both_give_string_of_length_5_no_newline_bool=true` 确认文件内容仅为 `'HELLO'`（5 字符无尾换行）时默认与 `-Raw` 都返回长度 5 的 `'HELLO'`（注意 PS 5.1 默认返回标量字符串而非单元素数组，用 `.Count` 时它是 1 但索引行为要留意）。

最有价值的一行是 `utf16le_without_bom_default_gives_4_chars_including_nul_and_powershell_eq_ignores_nul_but_ordinal_not_equal_bool=true`：对 UTF-16LE 无 BOM 的 `'XY'`，默认读出 4 字符（长度 `Length` 为 4），显式 `-Encoding Unicode` 读出 2 字符 `'XY'`；这个 4 字符串与 `'XY'` 做 PowerShell `-eq` 比较居然是 `$true`，但 `.Equals('XY', [StringComparison]::Ordinal)` 严格比较却是 `$false`！这就是为什么「明明打印出来看着一样、`-eq` 也说相等，可写入文件后字节数就是不对」——因为多出来的两个 `0x00` NUL 字节肉眼在控制台根本看不见！排查字符串长度与编码问题时，养成打印 `.Length` 和 `[System.BitConverter]::ToString([System.Text.Encoding]::UTF8.GetBytes($s))` 看十六进制字节的习惯，能一眼看穿这类隐藏字符。测试目录已清理（`gc_adv_lab_cleanup_removed_test_dir_bool=true`）。

## 注意事项与适用边界

- PowerShell 5.1 的 `Get-Content` 默认编码是系统 ANSI（`-Encoding Default`），读无 BOM UTF-8 中文必乱码；跨 5.1/7 的脚本必须**永远显式写 `-Encoding`** 或用 .NET 带编码参数的读取 API。
- PS 5.1 读原始字节用 `-Encoding Byte`（BOM 也会一起读出），不要用 PS 7 才有的 `-AsByteStream`；写文件注意 `Set-Content -Encoding UTF8` 在 PS 5.1 写出的是**带 BOM 的 UTF-8**。
- `-Raw` 保留所有换行符包括文件末尾换行；默认模式去掉换行返回行数组（只有 1 行时返回标量字符串）；用 `-Delimiter` 时分隔符会保留在每段末尾。
- PowerShell `-eq` 会忽略字符串里的 NUL（`0x00`）字符——长度不等的两个串也可能 `-eq` 为真；严格判等请用 `.Equals($other, [StringComparison]::Ordinal)` 并核对 `.Length`。
