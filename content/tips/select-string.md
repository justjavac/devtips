---
title: PowerShell Select-String 搜索文件：AllMatches、编码矩阵与 LF 吞行陷阱
slug: select-string
summary: Select-String 的 -AllMatches、编码默认值与 PS 5.1 换行丢失陷阱实测。
category: terminal-shell
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 (Windows)
verifiedAt: '2026-12-23'
publishedAt: '2026-12-23'
tags:
- powershell
- cli
- troubleshooting
---

在 Windows 上排查日志，很多人第一反应是找 grep——Windows 自带 PowerShell 里对应的命令就是 `Select-String`。基础用法一行就会：`Select-String -Path app.log -Pattern 'ERROR'`。

但真拿去统计错误码次数、过滤跨平台拉回来的中文日志时，问题一个接一个：同一行出现两次错误为什么只返回一条结果？为什么中文 UTF-8 日志用 `Get-Content` 读出来是乱码，用 `Select-String` 却能搜到中文？为什么纯 LF 换行的文件在 PS 5.1 里行号对不上？下面在系统自带的 PS 5.1.26100.10248 上全部实测出答案。

## 操作与核心参数

日常按行过滤用基础调用；统计所有出现次数或提取多次匹配子串时务必加 `-AllMatches` 并读 `.Matches`：

```powershell
# 按行过滤：返回 MatchInfo 对象（含 Path、LineNumber、Line、Matches 等属性）
Select-String -Path './app.log' -Pattern 'ERROR' -CaseSensitive

# 提取每行所有出现的订单号/错误码（一行内多次匹配不遗漏）
$m = Select-String -Path './app.log' -Pattern 'ERR-\d{4}' -AllMatches
$codes = $m | ForEach-Object { $_.Matches | ForEach-Object Value }
$codes | Group-Object | Sort-Object Count -Descending

# 字面文本搜索：Pattern 里含 [ ] ( ) + ? * 等正则元字符时加 -SimpleMatch
Select-String -Path './app.log' -Pattern '[payment]' -SimpleMatch
```

| 参数 | 实测行为与默认值 | 典型场景 |
|---|---|---|
| `-Pattern` | 接受正则表达式；默认**不区分大小写** | 多正则可用逗号传数组；只要字面匹配配合 `-SimpleMatch` |
| `-AllMatches` | 不加时每个匹配行返回 1 个 MatchInfo 且 `.Matches` 里只有首个匹配；加上后 `.Matches` 含该行全部匹配 | 统计关键词出现次数、提取所有错误码必加 |
| `-SimpleMatch` | 把 Pattern 当纯字面字符串，不解析正则 | 搜索 `a+b`、`[INFO]`、`$100` 等含特殊字符文本 |
| `-CaseSensitive` | 开启区分大小写；不加时 `'ERROR'` 同时命中第 2 行大写与第 3 行小写 | 错误级别严格区分 `ERROR` 与 `error` |
| `-Context 前行数,后行数`（或 `-Context N`） | 在 `.Context.PreContext` 与 `.Context.PostContext` 数组里附带上下文行 | 查看报错前后的堆栈与请求参数 |
| `-Encoding`（默认实测为 UTF-8） | 实测 PS 5.1 的 `Select-String` 默认按 UTF-8 解码文件（注意与 `Get-Content` 默认 ANSI 不同） | 读老 GBK/ANSI 编码日志必须显式传 `-Encoding Default` |

## 本机实测：一行两个 ERROR、大小写、正则与字面量、上下文行号

基础脚本生成 5 行测试日志（第 2 行含两个大写 `ERROR`，第 3 行是小写 `error` 含 `lower-case`，第 4 行含字面 `a+b`，第 5 行含 `aaab`），对比 `Select-String` 不加与加 `-AllMatches` 时的 `.Matches.Count`、大小写命中数、`a+b` 三种正则/字面写法命中的行号以及 `-Context 1,1` 的前后行内容。

下面这份完整演示脚本会自动在临时目录准备测试素材并执行上述流程（实测时执行的命令：`powershell -File .\demo.ps1`），你可以直接复制保存后运行复现：

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$lab = Join-Path (Get-Location).Path 'sls-lab'
New-Item -ItemType Directory -Path $lab -Force | Out-Null
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$log = Join-Path $lab 'app.log'

$lines = @(
  '2026-12-23 10:00:01 INFO boot ok',
  '2026-12-23 10:00:02 ERROR db timeout; retry ERROR still failing',
  '2026-12-23 10:00:03 error lower-case timeout',
  '2026-12-23 10:00:04 INFO expr a+b literal test',
  '2026-12-23 10:00:05 INFO math aaab matched by regex'
)
[IO.File]::WriteAllText($log, ($lines -join "`n") + "`n", $utf8NoBom)

# 1. 默认一行一个 MatchInfo；先看不加 CaseSensitive 时大小写都命中几行
$mErrCi = @(Select-String -Path $log -Pattern 'ERROR')
$mErrCs = @(Select-String -Path $log -Pattern 'ERROR' -CaseSensitive)
$mAll = @(Select-String -Path $log -Pattern 'ERROR' -AllMatches)
$line2NoAll = @($mErrCs | Where-Object LineNumber -eq 2)[0].Matches.Count
$line2WithAll = @($mAll | Where-Object LineNumber -eq 2)[0].Matches.Count
$line2Values = (@($mAll | Where-Object LineNumber -eq 2)[0].Matches | ForEach-Object Value) -join ','

# 2. -CaseSensitive 小写 error
$mCase = @(Select-String -Path $log -Pattern 'error' -CaseSensitive)

# 3. 正则 vs -SimpleMatch
$rePlus = @(Select-String -Path $log -Pattern 'a+b')
$simplePlus = @(Select-String -Path $log -Pattern 'a+b' -SimpleMatch)
$escapedPlus = @(Select-String -Path $log -Pattern ([regex]::Escape('a+b')))

# 4. -Context
$ctx = @(Select-String -Path $log -Pattern 'lower-case' -Context 1, 1)
$preCount = $ctx[0].Context.PreContext.Count
$postCount = $ctx[0].Context.PostContext.Count

Write-Output ("pattern_ERROR_case_insensitive_lines=$($mErrCi.Count) (lines: $(($mErrCi | ForEach-Object LineNumber) -join ',')) case_sensitive_uppercase_lines=$($mErrCs.Count)")
Write-Output ("on_line2_without_AllMatches .Matches.Count=$line2NoAll with_AllMatches .Matches.Count=$line2WithAll values=$line2Values")
Write-Output ("case_sensitive_lowercase_error_hits=$($mCase.Count) on_line=$(($mCase | ForEach-Object LineNumber) -join ',')")
Write-Output ("pattern_a+b regex_line=$($rePlus[0].LineNumber) simple_line=$($simplePlus[0].LineNumber) escaped_line=$($escapedPlus[0].LineNumber)")
Write-Output ("context_pre=$preCount post=$postCount pre_text=$($ctx[0].Context.PreContext[0])")
Write-Output ("matchinfo_display_string=$($mErrCs[0].ToString().Replace($log, '<log-path>'))")

if ($mErrCi.Count -ne 2 -or $mErrCs.Count -ne 1) { throw 'MatchInfo case sensitivity line count mismatch' }
if ($line2NoAll -ne 1 -or $line2WithAll -ne 2) { throw "AllMatches mismatch: $line2NoAll vs $line2WithAll" }
if ($mCase.Count -ne 1 -or $mCase[0].LineNumber -ne 3) { throw 'CaseSensitive lowercase mismatch' }
if ($rePlus.Count -ne 1 -or $simplePlus.Count -ne 1 -or $escapedPlus.Count -ne 1) { throw 'pattern match mismatch' }
if ($rePlus[0].LineNumber -eq $simplePlus[0].LineNumber) { throw 'regex a+b should match aaab line not literal a+b line' }
if ($preCount -ne 1 -or $postCount -ne 1) { throw 'Context mismatch' }
Write-Output 'ALL_ASSERTIONS_PASSED'
exit 0
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 的真实输出如下（本次执行退出码为 0）：

```text
pattern_ERROR_case_insensitive_lines=2 (lines: 2,3) case_sensitive_uppercase_lines=1
on_line2_without_AllMatches .Matches.Count=1 with_AllMatches .Matches.Count=2 values=ERROR,ERROR
case_sensitive_lowercase_error_hits=1 on_line=3
pattern_a+b regex_line=5 simple_line=4 escaped_line=4
context_pre=1 post=1 pre_text=2026-12-23 10:00:02 ERROR db timeout; retry ERROR still failing
matchinfo_display_string=<log-path>:2:2026-12-23 10:00:02 ERROR db timeout; retry ERROR still failing
ALL_ASSERTIONS_PASSED
```

![PowerShell Select-String 搜索文件：AllMatches、编码矩阵与 LF 吞行陷阱 终端实测输出截图](/images/select-string-output.png)

第一组对比直接纠正两个常见误区：模式写 `'ERROR'` 不加 `-CaseSensitive` 时大小写不敏感，`pattern_ERROR_case_insensitive_lines=2` 把第 2、3 行都匹配了，只有加 `-CaseSensitive` 后 `case_sensitive_uppercase_lines=1` 才只留第 2 行；而小写模式 `'error'` 加 `-CaseSensitive` 只命中第 3 行（`case_sensitive_lowercase_error_hits=1`）。第 2 行里明明有 2 个 `ERROR`，不加 `-AllMatches` 时 `.Matches.Count=1`，加了 `-AllMatches` 才得到 `Count=2`、`values=ERROR,ERROR`——但 `MatchInfo` 对象本身始终是 1 行 1 个（想拿「总匹配次数」要用 `$m | ForEach-Object { $_.Matches.Count } | Measure-Object -Sum` 求和，而不是 `($m).Count`）。正则 `'a+b'` 命中的是第 5 行 `aaab`（`regex_line=5`），而字面第 4 行 `a+b` 要用 `-SimpleMatch` 或 `[regex]::Escape` 才能命中（后两者都是 `line=4`）。最后 `matchinfo_display_string` 显示形如 `<log-path>:2:2026-12-23 ...`——`路径:行号:正文` 只是它 `.ToString()` 的显示外观，编程取值请访问 `.Path`、`.LineNumber`、`.Line` 属性。

## 常见报错与排查对照

在中文 Windows 环境用 `Select-String` 排查日志，最容易踩的坑集中在这张表里：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 统计错误次数得到的结果比人工看到的少很多 | 一是把 `MatchInfo` 条数当成匹配次数（一行多个只算 1）；二是没加 `-AllMatches` 导致 `.Matches` 里也只有 1 个 | 统计出现次数必须加 `-AllMatches` 并累加 `$_.Matches.Count`；想按行去重统计才用 `MatchInfo` 条数 |
| 老系统拷来的中文 GBK 日志，中文关键字搜出来 0 条 | PS 5.1 `Select-String` 默认按 UTF-8 解码，GBK 字节按 UTF-8 解后中文关键字匹配不上（进阶实测矩阵为 `hits=0`） | 对 ANSI/GBK 编码日志显式加 `-Encoding Default`（实测同一 GBK 文件加后命中数变为 1） |
| 先用 `Get-Content` 过滤再用 `.Where()` 匹配中文，结果乱码或漏行 | PS 5.1 `Get-Content` 默认按 ANSI/GBK 解码 UTF-8 无 BOM 文件，既把中文解成乱码，还可能吞掉换行字节 | 改用 `Select-String`（默认 UTF-8）或直接给 `Get-Content` 显式加 `-Encoding UTF8` |
| 搜 `user[1]`、`a+b`、`C:\temp\*` 这类字面字符串结果不对 | 把正则当纯文本传，方括号/加号/星号被当正则元字符解析 | 加 `-SimpleMatch` 或对模式套 `[regex]::Escape(...)` |
| 把 `Select-String` 结果直接 `ForEach-Object { $_ }` 写文件后，每行都带上了文件路径和行号前缀 | 字符串插值或重定向触发 MatchInfo 的 `ToString()` 默认格式 | 只要正文写 `$_.Line`，只要匹配到的片段写 `$_.Matches.Value` |

## 进阶实战：跨目录错误码统计、PS5 编码矩阵与 LF 吞换行根因验证

进阶脚本递归筛选所有 `.log` 文件（排除同名 `.txt` 干扰文件）统计错误码次数与匹配行数；随后构造无 BOM UTF-8（CRLF）、ANSI/GBK（CRLF）两种编码文件测出 `Select-String` 默认、`-Encoding Default`、`Get-Content` 默认的真实组合矩阵，并专门验证纯 LF 换行 UTF-8 中文日志在 PS 5.1 `Get-Content` 下的吞换行现象。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$lab = Join-Path (Get-Location).Path 'sls-adv'
New-Item -ItemType Directory -Path (Join-Path $lab 'sub') -Force | Out-Null
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

$f1 = Join-Path $lab 'a.log'
$f2 = Join-Path (Join-Path $lab 'sub') 'b.log'
$f3 = Join-Path $lab 'ignore.txt'

[IO.File]::WriteAllText($f1, "INFO 启动`n错误 ERR-1001 与 ERR-1001 同时出现`n错误 ERR-2002`n", $utf8NoBom)
[IO.File]::WriteAllText($f2, "WARN ERR-2002 在子目录`n", $utf8NoBom)
[IO.File]::WriteAllText($f3, "ERR-9999 不应被 *.log 匹配到`n", $utf8NoBom)

# 1. 递归所有 .log 文件 + 显式 UTF8 编码 + AllMatches 提取所有错误码
$hits = @(Get-ChildItem -Path $lab -Recurse -File -Filter *.log | Select-String -Pattern 'ERR-\d{4}' -AllMatches -Encoding UTF8)
$lineCount = $hits.Count
$allCodes = @($hits | ForEach-Object { $_.Matches | ForEach-Object Value } | Sort-Object)
$totalMatches = $allCodes.Count
$g = $allCodes | Group-Object | Sort-Object Name | ForEach-Object { "$($_.Name)=$($_.Count)" }

# 2. PS5 编码矩阵（CRLF 文件）：Select-String 默认编码 vs -Encoding Default(ANSI/GBK) vs Get-Content 默认编码
$encDir = Join-Path $lab 'enc'
New-Item -ItemType Directory -Path $encDir -Force | Out-Null
$fU8 = Join-Path $encDir 'u8.txt'
$fGbk = Join-Path $encDir 'gbk.txt'
[IO.File]::WriteAllText($fU8, "第一行`r`n错误在这里`r`n第三行", $utf8NoBom)
[IO.File]::WriteAllText($fGbk, "第一行`r`n错误在这里`r`n第三行", [Text.Encoding]::GetEncoding(936))

$u8Def = @(Select-String -Path $fU8 -Pattern '错误').Count
$u8Ansi = @(Select-String -Path $fU8 -Pattern '错误' -Encoding Default).Count
$gcU8 = @(Get-Content $fU8)
$u8GcLines = $gcU8.Count
$u8Gc = $gcU8[1].Contains('错误')

$gbkDef = @(Select-String -Path $fGbk -Pattern '错误').Count
$gbkAnsi = @(Select-String -Path $fGbk -Pattern '错误' -Encoding Default).Count
$gbkGc = @(Get-Content $fGbk)[1].Contains('错误')

# 3. 纯 LF 换行 UTF-8 中文文件：PS 5.1 Get-Content 默认按 ANSI/GBK 解码吞掉部分 0x0A 换行，而 -Encoding UTF8 与 Select-String 正常
$fLf = Join-Path $encDir 'lf-only.txt'
[IO.File]::WriteAllText($fLf, "第一行`n错误 ERR-1001`n第三行", $utf8NoBom)
$lfGcDefault = @(Get-Content $fLf)
$lfGcUtf8 = @(Get-Content $fLf -Encoding UTF8)
$lfSls = @(Select-String -Path $fLf -Pattern 'ERR-1001')
$lfDefaultCnLost = (-not (($lfGcDefault -join ' ') -match '错误'))

$structured = @($hits | Select-Object -First 2 | ForEach-Object {
  [pscustomobject]@{ File = (Split-Path $_.Path -Leaf); Line = $_.LineNumber; MatchCount = $_.Matches.Count }
} | ForEach-Object { "$($_.File):$($_.Line) matches=$($_.MatchCount)" })

Write-Output ("log_files_hits_lines=$lineCount total_occurrences=$totalMatches grouped_counts=$($g -join ', ')")
Write-Output ("utf8_no_bom_crlf_file: Select-String_default_hits=$u8Def encoding_Default_hits=$u8Ansi Get-Content_lines=$u8GcLines Get-Content_line2_cn_ok=$u8Gc")
Write-Output ("ansi_gbk_crlf_file: Select-String_default_hits=$gbkDef encoding_Default_hits=$gbkAnsi Get-Content_line2_cn_ok=$gbkGc")
Write-Output ("lf_only_utf8_cn_file_on_ps5: Get-Content_default_items=$($lfGcDefault.Count) chinese_lost=$lfDefaultCnLost Get-Content_utf8_items=$($lfGcUtf8.Count) utf8_line2_cn_ok=$($lfGcUtf8[1].Contains('错误')) Select-String_hit_line=$($lfSls[0].LineNumber)")
Write-Output ("structured_rows=" + ($structured -join ' ; '))

if ($lineCount -ne 3 -or $totalMatches -ne 4) { throw "expected 3 lines and 4 total matches, got $lineCount lines, $totalMatches matches" }
if (($g -join ', ') -ne 'ERR-1001=2, ERR-2002=2') { throw "group counts mismatch: $($g -join ',')" }
if ($u8Def -ne 1 -or $u8Ansi -ne 0 -or $u8GcLines -ne 3 -or $u8Gc -or $gbkDef -ne 0 -or $gbkAnsi -ne 1 -or -not $gbkGc) { throw 'PS5 encoding matrix assertions failed' }
if ($lfGcDefault.Count -ge 3 -or -not $lfDefaultCnLost -or $lfGcUtf8.Count -ne 3 -or -not $lfGcUtf8[1].Contains('错误') -or $lfSls[0].LineNumber -ne 2) { throw 'LF line-ending behavior assertion failed' }
Write-Output 'ALL_ASSERTIONS_PASSED'
exit 0
```

上述进阶脚本同样在临时沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
log_files_hits_lines=3 total_occurrences=4 grouped_counts=ERR-1001=2, ERR-2002=2
utf8_no_bom_crlf_file: Select-String_default_hits=1 encoding_Default_hits=0 Get-Content_lines=3 Get-Content_line2_cn_ok=False
ansi_gbk_crlf_file: Select-String_default_hits=0 encoding_Default_hits=1 Get-Content_line2_cn_ok=True
lf_only_utf8_cn_file_on_ps5: Get-Content_default_items=2 chinese_lost=True Get-Content_utf8_items=3 utf8_line2_cn_ok=True Select-String_hit_line=2
structured_rows=a.log:2 matches=2 ; a.log:3 matches=1
ALL_ASSERTIONS_PASSED
```

统计部分输出 `log_files_hits_lines=3 total_occurrences=4`——匹配行只有 3 行，但实际出现次数是 4 次，分组汇总精确为 `ERR-1001=2, ERR-2002=2`，子目录的 `b.log` 被正确收进来而 `ignore.txt` 没被误匹配。编码矩阵是本文最硬核的部分：对无 BOM UTF-8 文件，`Select-String` 默认命中 1 条中文（`Select-String_default_hits=1`），但显式传 `-Encoding Default` 反而 `hits=0`；同时 `Get-Content` 默认读这个文件的第 2 行 `cn_ok=False`（乱码）！对 GBK 文件正好反过来：`Select-String` 默认 `hits=0`，加 `-Encoding Default` 后 `hits=1`，`Get-Content` 默认 `cn_ok=True`——**PS 5.1 里 `Select-String` 默认 UTF-8 而 `Get-Content` 默认 ANSI，两者默认编码根本不一样**。纯 LF 测试更直观：UTF-8 中文内容用 LF 分隔时，PS 5.1 `Get-Content` 默认读出来只剩 `2` 个对象（本来 3 行）且中文全丢（`chinese_lost=True`）——根因是 GBK 双字节解码错位时把紧随中文字节后的 `0x0A` 换行字节吞掉并变成 `?`（上一探针已亲眼看到换行位置变成 `?`、相邻两行粘连）；而给 `Get-Content` 加 `-Encoding UTF8` 后立刻恢复 `items=3`、第 2 行中文完好，`Select-String` 也准确定位到 `Select-String_hit_line=2`（第 2 行）。处理跨平台日志，永远不要省略 `-Encoding`。

## 注意事项与适用边界

- 默认 `Select-String -Path` 输出里的 `.Path` 是文件系统提供程序路径，做后续 `Test-Path` 拼接时如果带 `Microsoft.PowerShell.Core\FileSystem::` 前缀，用 `.Path` 而不是 `.ToString()` 开头文本更干净（也可读 `.PSPath`）
- 正则性能：在大文件上跑带大量回溯的复杂正则（如嵌套量词）会很慢；简单关键字检索优先 `-SimpleMatch`，它比正则引擎快得多
- 二进制文件或超大日志文件不要一次性全量拉对象进内存做二次 `$hits | Where-Object ...` 链式筛选，管道本身就是流式的，能一个 `-Pattern` 写清就别多次回扫文件
- PS 5.1 的 `-Encoding` 只支持固定枚举值（如 `ASCII`、`UTF8`、`Default`、`Unicode` 等），**不支持** `utf8NoBom` 或 `utf8Bom` 枚举名（那是 PS 7 新增枚举值）；在 PS 5.1 直接写 `-Encoding UTF8`

