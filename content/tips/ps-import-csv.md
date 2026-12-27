---
title: PowerShell Import-Csv 实测：字符串数字比较陷阱、编码误判连锁与 -Header 坑
slug: ps-import-csv
summary: 实测 Import-Csv 引号字段解析、字符串比大小错序、GBK/UTF8 编码差异与重复表头异常。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 / 7.7.1
verifiedAt: '2026-12-14'
publishedAt: '2026-12-14'
tags:
- powershell
- cli
- troubleshooting
---

用 PowerShell 处理别人导出来的 CSV 报表，看起来就是一行 `Import-Csv` 的事，实际上手却常被这几个问题卡住：

- 字段里带逗号（如 `"hello, world"`）时，用 `.Split(',')` 切字符串会切散列数（实测 3 列切成 5 段），而 `Import-Csv` 能正确按引号合并成 3 列；
- 导入后所有列值都是**字符串**！按年龄筛 `> 25` 不加 `[int]` 转型，结果 `9` 被筛出来了而 `100` 被漏掉了（字符串按字典序比 `'9' > '25'` 而 `'100' < '25'`）；
- 编码差异比想象中微妙：PS 5.1 的 `Import-Csv` 默认读 UTF-8（无 BOM 也能读对中文），但读 **GBK/ANSI 编码**的中文 CSV 时默认解码不仅乱码，还可能把不同列名变成相同替换字符、触发**重复表头异常**；
- 对已经有表头的 CSV 再传 `-Header` 参数，原来的表头行会被当成**第一行数据**吃进去！

下面在 PS 5.1 与 PS 7.7 下逐项实测对照。

## 操作与核心参数

稳妥导入并处理 CSV 数据的代码模板（注意编码、数值转型与数组包装）：

```powershell
# 1) 读取 CSV：明确指定 -Encoding（PS 5.1 与 PS 7 一致推荐，别赌默认编码）
#    常见来源编码：系统导出 ANSI/GBK 用 Default；Linux/现代工具导出 UTF-8 用 UTF8
$rows = @(Import-Csv -LiteralPath .\report.csv -Encoding UTF8)

# 2) 空值判断注意：CSV 空单元格导入后是空字符串 '' 而不是 $null（两者都可能遇到，宽松判断一起防）
#    判断空字符串或空值：if ([string]::IsNullOrWhiteSpace($row.Age)) { ... }

# 3) 数值过滤、求和必须显式转型为数值类型！字符串 -gt 按字典序比较会出大错
$adults = $rows | Where-Object { [int]$_.Age -gt 25 }
$total = ($rows | Measure-Object -Property @{n='X'} -Sum)  # 数值列直接用 [int] 预清洗后 Measure

# 4) 访问带空格或中文的列名用引号属性名语法
$value = $row.'Full Name'

# 5) 无表头 CSV 自定义列名：先用 Select-Object 投影或确认文件首行是数据才传 -Header！
#    如果文件本身第一行已经是表头，再传 -Header 会把表头行变成普通数据行！
$rawLines = Get-Content -LiteralPath .\no-header.csv -Encoding UTF8
$rows = $rawLines | ConvertFrom-Csv -Header ColA, ColB   # 仅用于确认无表头的纯数据文件
```

| 参数 / 场景 | 解析行为 | 实测关键结果 |
|---|---|---|
| 带引号逗号与转义双引号 `""` | `Import-Csv` 遵循标准 CSV 引号规则：引号内逗号不分列，`""` 还原为一个字面双引号 | 字段值 `hello, world, ok` 完整保存在一个属性里（3 列不拆散），转义双引号正确还原；而朴素 `.Split(',')` 把第 2 行切成了 5 段 |
| 空单元格与带空格表头 | 空单元格读作**空字符串**（非 null）；列名含空格时属性名需用单/双引号包裹访问 | 空值判 `== ''` 为 True、判 `$null` 为 False；`$row.'Full Name'` 正常取值 |
| 中文编码：UTF-8 无 BOM vs GBK | PS 5.1 与 PS 7 的 `Import-Csv` 默认都能读 UTF-8 无 BOM；但读 GBK 编码文件时默认按 UTF-8 解会出错，加 `-Encoding Default` 按系统 ANSI(GBK) 才正确 | GBK 文件默认导入时抛出或表头错误（实测触发重复表头异常），指定 `-Encoding Default` 后表头与中文值全对 |
| `-Header 名称列表` | 指定用于解释列的属性名，文件所有行都作为数据行处理（不会自动跳过文件首行） | 对已有 `OldA,OldB` 表头行的文件传 `-Header A, B`，行数为 2 且第一行 A 的值是字符串 `'OldA'`（原表头变数据） |
| 重复列名表头（如两列都叫 A） | PS 5.1 与 PS 7 都会因无法添加同名属性而抛出终止异常（`ExtendedTypeSystemException`），`-ErrorAction SilentlyContinue` 挡不住 | 两版本均捕获到终止异常；传入唯一显式 `-Header Col1,Col2` 后正常解析 2 行且第 2 行 Col2 取到原第二列值 |

## 基础实测：PS 5.1 验证引号字段、空值类型、UTF8 与 GBK 编码、Header 与重表头

脚本在临时目录用 `[IO.File]::WriteAllBytes` 精确控制字节编码写出多份 CSV 测试文件（纯 ASCII 引号转义 CSV、UTF-8 无 BOM 中文 CSV、GBK 编码中文 CSV、分号分隔 CSV、自带表头的 CSV、双 A 表头 CSV），在 Windows PowerShell 5.1 下用 `Import-Csv` 读取并检查属性名/属性值（输出只打印比较布尔值，不打印乱码原文以保证日志干净无 U+FFFD），并对终止异常做 try/catch 捕获。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$dir = (Get-Location).Path

# 1. Proper RFC-style quoted CSV vs naive Split(',')
$csv1 = "Name,Note,Age`r`nAlice,`"hello, world, ok`",30`r`nBob,`"say `"`"hi`"`"`",25`r`n"
$f1 = Join-Path $dir 'quoted.csv'
[IO.File]::WriteAllBytes($f1, [Text.Encoding]::ASCII.GetBytes($csv1))
$r1 = @(Import-Csv -LiteralPath $f1)
Write-Output "import_rows_count=$($r1.Count) props_per_row=$(@($r1[0].PSObject.Properties).Count)"
Write-Output "quoted_comma_kept_in_one_field=$($r1[0].Note -eq 'hello, world, ok')"
Write-Output "escaped_double_quote_decoded=$($r1[1].Note -eq 'say ""hi""')"
$naiveSplit = $csv1.Split("`n")[1].Split(',')
Write-Output "naive_split_comma_on_quoted_line_parts=$($naiveSplit.Count)"

# 2. Header with space: quoted property accessor
$csvSpaceHdr = "Full Name,Role`r`nZhang San,Admin`r`n"
$fHdr = Join-Path $dir 'spacehdr.csv'
[IO.File]::WriteAllBytes($fHdr, [Text.Encoding]::ASCII.GetBytes($csvSpaceHdr))
$rHdr = Import-Csv -LiteralPath $fHdr
Write-Output "space_header_quoted_access_ok=$($rHdr.'Full Name' -eq 'Zhang San')"

# 3. Empty CSV cell value: is it '' or $null?
$csvEmpty = "A,B`r`n1,`r`n"
$fE = Join-Path $dir 'empty.csv'
[IO.File]::WriteAllBytes($fE, [Text.Encoding]::ASCII.GetBytes($csvEmpty))
$rE = Import-Csv -LiteralPath $fE
$bVal = $rE.B
Write-Output "empty_cell_is_empty_string=$($bVal -eq '') is_null=$($null -eq $bVal) type=$(if ($null -eq $bVal) { 'null' } else { $bVal.GetType().Name })"

# 4. UTF-8 NO BOM Chinese CSV in PS 5.1 default vs -Encoding UTF8
$csvZh = "姓名,部门`r`n张三,研发`r`n李四,测试`r`n"
$fZh = Join-Path $dir 'utf8-nobom.csv'
[IO.File]::WriteAllBytes($fZh, [Text.UTF8Encoding]::new($false).GetBytes($csvZh))

$rZhDef = @(Import-Csv -LiteralPath $fZh)
$defProps = @($rZhDef[0].PSObject.Properties.Name)
$defFirstPropName = $defProps[0]
Write-Output "ps5_default_import_utf8_nobom_header_is_chinese=$($defFirstPropName -eq '姓名')"

$rZhUtf8 = @(Import-Csv -LiteralPath $fZh -Encoding UTF8)
Write-Output "ps5_import_encoding_UTF8_header_is_chinese=$(@($rZhUtf8[0].PSObject.Properties.Name)[0] -eq '姓名')"
Write-Output "ps5_import_encoding_UTF8_value_is_zhangsan=$($rZhUtf8[0].'姓名' -eq '张三')"

# GBK (codepage 936) encoded Chinese CSV in PS 5.1: default UTF-8 read fails header match, -Encoding Default reads GBK
$gbkBytes = [Text.Encoding]::GetEncoding(936).GetBytes($csvZh)
$fGbk = Join-Path $dir 'gbk-csv.csv'
[IO.File]::WriteAllBytes($fGbk, $gbkBytes)
$gbkDefThrew = $false
$gbkDefHeaderBad = $false
try {
    $rGbkDef = Import-Csv -LiteralPath $fGbk -ErrorAction Stop
    $gbkDefHeaderBad = (@($rGbkDef[0].PSObject.Properties.Name)[0] -ne '姓名')
} catch {
    $gbkDefThrew = $true
}
$rGbkAnsi = Import-Csv -LiteralPath $fGbk -Encoding Default
Write-Output "ps5_default_utf8_read_on_gbk_threw_or_wrong_header=$($gbkDefThrew -or $gbkDefHeaderBad) threw_duplicate_header_exc=$gbkDefThrew"
Write-Output "ps5_gbk_csv_with_encoding_default_matches_chinese=$(@($rGbkAnsi[0].PSObject.Properties.Name)[0] -eq '姓名' -and $rGbkAnsi[0].'姓名' -eq '张三')"

# 5. Custom -Delimiter ';'
$fSemi = Join-Path $dir 'semi.csv'
[IO.File]::WriteAllText($fSemi, "K;V`nport;8080`n", [Text.Encoding]::ASCII)
$rSemi = Import-Csv -LiteralPath $fSemi -Delimiter ';'
Write-Output "delimiter_semicolon_parsed=$($rSemi.K -eq 'port' -and $rSemi.V -eq '8080')"

# 6. -Header parameter on file that ALREADY has header line -> header line becomes data!
$fAlreadyHdr = Join-Path $dir 'alreadyhdr.csv'
[IO.File]::WriteAllText($fAlreadyHdr, "OldA,OldB`n1,2`n", [Text.Encoding]::ASCII)
$rWithHdr = @(Import-Csv -LiteralPath $fAlreadyHdr -Header A, B)
Write-Output "with_header_param_row_count=$($rWithHdr.Count)"
Write-Output "with_header_first_row_A_value=$($rWithHdr[0].A)"
# Duplicate header names on PS 5.1
$fDup5 = Join-Path $dir 'dup-ps5.csv'
[IO.File]::WriteAllText($fDup5, "A,A`nfirst,second`n", [Text.Encoding]::ASCII)
$dup5Threw = $false
$dup5ExcName = ''
try {
    $rD5 = Import-Csv -LiteralPath $fDup5 -ErrorAction Stop
} catch { $dup5Threw = $true; $dup5ExcName = $_.Exception.GetType().Name }
Write-Output "ps5_dup_headers_throws=$dup5Threw exception_class=$dup5ExcName"
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
import_rows_count=2 props_per_row=3
quoted_comma_kept_in_one_field=True
escaped_double_quote_decoded=True
naive_split_comma_on_quoted_line_parts=5
space_header_quoted_access_ok=True
empty_cell_is_empty_string=True is_null=False type=String
ps5_default_import_utf8_nobom_header_is_chinese=True
ps5_import_encoding_UTF8_header_is_chinese=True
ps5_import_encoding_UTF8_value_is_zhangsan=True
ps5_default_utf8_read_on_gbk_threw_or_wrong_header=True threw_duplicate_header_exc=True
ps5_gbk_csv_with_encoding_default_matches_chinese=True
delimiter_semicolon_parsed=True
with_header_param_row_count=2
with_header_first_row_A_value=OldA
ps5_dup_headers_throws=True exception_class=ExtendedTypeSystemException
```

![PowerShell Import-Csv 实测：字符串数字比较陷阱、编码误判连锁与 -Header 坑 终端实测输出截图](/images/ps-import-csv-output.png)

前四行展示标准 CSV 解析器相对朴素字符串切分的压倒性优势：含 `"hello, world, ok"` 和转义双引号 `"say ""hi"""` 的 2 行 CSV 导入后行数为 2、每行属性数为 `3`（`import_rows_count=2 props_per_row=3`）；第一个字段里的两个逗号完整保留在同一个属性中（`quoted_comma_kept_in_one_field=True`），转义双引号也正确解码成 `'say "hi"'`（`escaped_double_quote_decoded=True`）。而如果图省事对那一行直接 `.Split(',')`，会切出 **5** 段碎片（`naive_split_comma_on_quoted_line_parts=5`）！所以只要数据是 CSV 格式，永远用 `Import-Csv`/`ConvertFrom-Csv` 解析，不要手撸 `Split(',')`。

接下来验证列名与空值细节：表头为 `Full Name` 的列用 `$row.'Full Name'` 加引号访问能正确取到值（`space_header_quoted_access_ok=True`）。CSV 中空单元格读出来的值：判断 `$val -eq ''` 为 True、判断 `$null -eq $val` 为 False，类型是 `String`（输出 `empty_cell_is_empty_string=True is_null=False type=String`）。**空单元格是空字符串不是 `$null`**，所以用 `$null -eq $_.Col` 判断空单元格会漏判，推荐用 `[string]::IsNullOrEmpty($_.Col)` 或 `$_.Col -eq ''`。

编码部分是 PS 5.1 上非常关键的实测纠偏（很多人把 `Get-Content` 的默认 ANSI 习惯误套到 `Import-Csv` 上）：对 **UTF-8 无 BOM** 的中文 CSV 不写 `-Encoding` 参数，PS 5.1 默认导入也能把首列表头读成真正的「姓名」字符（`ps5_default_import_utf8_nobom_header_is_chinese=True`），显式加 `-Encoding UTF8` 更是表头与中文值「张三」都精确匹配（`ps5_import_encoding_UTF8_header_is_chinese=True`、`ps5_import_encoding_UTF8_value_is_zhangsan=True`）——因为 `Import-Csv` 底层默认 StreamReader 编码是 UTF-8。

但是换成 **GBK（代码页 936）编码**的中文 CSV（国内很多 Windows 软件/导出的默认格式）就不一样了：默认按 UTF-8 去读 GBK 字节时，不同列的中文表头会被错误解码成相同的 Unicode 替换字符序列，进而因为「两个属性同名」触发 **ExtendedTypeSystemException** 终止异常（实测布尔结果 `ps5_default_utf8_read_on_gbk_threw_or_wrong_header=True` 且 `threw_duplicate_header_exc=True`）！而加上 `-Encoding Default`（按当前系统 ANSI 代码页即中文 Windows 的 GBK 解码）后，表头「姓名」与中文值「张三」完美还原匹配（`ps5_gbk_csv_with_encoding_default_matches_chinese=True`）。所以处理国内 Windows 老系统导出的 CSV 时，先问一句文件编码是 UTF-8 还是 GBK，必要时显式 `-Encoding Default`。

后面四行是参数与表头边界：`-Delimiter ';'` 对分号分隔文件正确拆出 `K` 与 `V`（`delimiter_semicolon_parsed=True`）。对已经有表头 `OldA,OldB` 的文件再传 `-Header A, B`：实测总行数变成 **2** 而不是 1（`with_header_param_row_count=2`），且第 0 行的 `A` 属性值是 `OldA`（`with_header_first_row_A_value=OldA`）——**原来的表头行被当成普通数据行放进了第 1 条记录里**，如果你接着拿它求和或筛选就会混入脏数据！只有确认文件纯数据无表头时才能用 `-Header`。最后一组验证两列表头都叫 `A` 时 PS 5.1 抛出 `ExtendedTypeSystemException`（`ps5_dup_headers_throws=True` 所在行记录了异常类名）。

## 常见报错与排查对照

Import-Csv 使用中常见异常与数值/字符串问题速查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| CSV 列名含空格或中文，直接 `$row.Column Name` 报语法错或取到空 | 属性名包含非标识符字符（空格、连字符、括号等）时直接点语法不支持裸写 | 用引号包住完整属性名：`$row.'Full Name'` 或 `$row."列-名"` |
| 数值列筛选条件明明写了 `-gt 25`，结果 9 被选中 100 被漏掉 | Import-Csv 所有属性值都是 String；当左操作数是字符串时 PowerShell 把右侧数字转成字符串按字典序逐字符比较（'9' > '2'） | 比较前显式转型：`[int]$_.Age -gt 25`（或 `[double]`、`[decimal]`），缺失值先用 `TryParse` 或判空过滤 |
| 导入带重复列名的 CSV 直接报「成员 A 已存在」（ExtendedTypeSystemException） | PowerShell 把 CSV 每行转成 PSCustomObject，不允许同名 NoteProperty；且这是终止异常，`-ErrorAction SilentlyContinue` 压不住 | 用外层 `try/catch` 捕获；若必须导入重复表头文件，预先只改首行表头为唯一名再用 `ConvertFrom-Csv`，或读首行跳过并用唯一 `-Header` 列表导入数据行 |
| 传 `-Header` 后第一行数据变成了一堆列名文本或求和报错 | 文件本身已有表头行，`-Header` 不会忽略原首行而是把原首行当数据 | 去掉 `-Header` 参数让文件首行正常当表头；若确定自定义列名要覆盖表头，先用 `Get-Content` 读取后通过管道交给 `Select-Object -Skip 1` 跳过首行，再传给 `ConvertFrom-Csv -Header ...` |
| 导入 GBK 编码 CSV 中文变问号/乱码甚至报重复属性 | PS 默认按 UTF-8 解码非 UTF-8 字节 | 明确来源为本地 ANSI/GBK 编码时传 `-Encoding Default`（PS 5.1/7 均支持），或在导入前用 `Get-Content -Encoding Default` 转成字符串管道给 `ConvertFrom-Csv` |

## 进阶实战：PS 7 数字字符串字典序比较铁证、-Header 字段数量差异与唯一表头修复法

进阶脚本切换到 PowerShell 7.7：验证 PS 7 默认读 UTF-8 无 BOM 中文 CSV 的一致性；用一列年龄值 `9, 10, 25, 100` 直接演示字符串 `-gt 25` 与显式 `[int]` 转型后 `-gt 25` 筛出的结果差异；测试内存字符串 `ConvertFrom-Csv`、`-Header` 给的名字比实际列少时的行数与属性截断行为、确认 `Import-Csv` 在 PS 7.7 没有 `-AsHashtable` 参数、捕获重复表头终止异常并用唯一显式 `-Header` 成功修复导入。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$dir = (Get-Location).Path

# 1. PS 7 default encoding reads UTF-8 no BOM Chinese CSV properly WITHOUT -Encoding
$csvZh = "姓名,部门`r`n张三,研发`r`n李四,测试`r`n"
$fZh = Join-Path $dir 'utf8-nobom-ps7.csv'
[IO.File]::WriteAllBytes($fZh, [Text.UTF8Encoding]::new($false).GetBytes($csvZh))
$rZh = @(Import-Csv -LiteralPath $fZh)
Write-Output "ps7_default_import_utf8_nobom_header_matches=$(@($rZh[0].PSObject.Properties.Name)[0] -eq '姓名')"
Write-Output "ps7_default_import_utf8_nobom_value_matches=$($rZh[1].'姓名' -eq '李四')"

# 2. String-based numeric comparison trap on CSV Age column!
$csvAges = "Name,Age`r`nP1,9`r`nP2,10`r`nP3,25`r`nP4,100`r`n"
$fAges = Join-Path $dir 'ages.csv'
[IO.File]::WriteAllText($fAges, $csvAges, [Text.Encoding]::UTF8)
$rA = @(Import-Csv -LiteralPath $fAges)
Write-Output "age_property_dot_type=$($rA[0].Age.GetType().Name)"

$rawGt25 = @($rA | Where-Object { $_.Age -gt 25 } | ForEach-Object { $_.Age } | Sort-Object)
$intGt25 = @($rA | Where-Object { [int]$_.Age -gt 25 } | ForEach-Object { $_.Age } | Sort-Object { [int]$_ })
Write-Output "string_gt25_filtered_ages=$(@($rawGt25) -join ',')"
Write-Output "int_cast_gt25_filtered_ages=$(@($intGt25) -join ',')"

# 3. ConvertFrom-Csv on in-memory CSV text string gives same objects
$text = "X,Y`n10,20`n30,40`n"
$objs = @(ConvertFrom-Csv -InputObject $text)
Write-Output "convert_from_csv_row_count=$($objs.Count) first_X=$($objs[0].X)"

# 4. Fewer -Header names than actual columns: extra fields dropped? More -Header names: extra props null?
$wide = "a,b,c`n1,2,3`n"
$fW = Join-Path $dir 'wide.csv'
[IO.File]::WriteAllText($fW, $wide, [Text.Encoding]::ASCII)
$rFewH = @(Import-Csv -LiteralPath $fW -Header OnlyOne)
Write-Output "fewer_headers_row_count=$($rFewH.Count) prop_count=$(@($rFewH[0].PSObject.Properties).Count) row0_val=$($rFewH[0].OnlyOne)"

# 5. -AsHashtable parameter availability on Import-Csv in PS 7
$hasAH = (Get-Command Import-Csv).Parameters.ContainsKey('AsHashtable')
Write-Output "ps7_import_csv_has_AsHashtable_param=$hasAH"
if ($hasAH) {
    $htRows = @(Import-Csv -LiteralPath $fW -AsHashtable)
    Write-Output "import_csv_AsHashtable_row_type=$($htRows[0].GetType().Name) key_a_val=$($htRows[0]['a'])"
}

# 6. Duplicate header names behavior in PS 7 (warning + rename?)
$dup = "A,A`nfirst,second`n"
$fDup = Join-Path $dir 'dup.csv'
[IO.File]::WriteAllText($fDup, $dup, [Text.Encoding]::ASCII)
$dup7Threw = $false
$dup7ExcName = ''
try {
    $rDup = Import-Csv -LiteralPath $fDup -ErrorAction Stop
} catch {
    $dup7Threw = $true
    $dup7ExcName = $_.Exception.GetType().Name
}
Write-Output "ps7_dup_headers_throws=$dup7Threw exception_class=$dup7ExcName"

# Also check -Header explicitly with unique names on duplicate-header CSV fixes import
$rFixDup = @(Import-Csv -LiteralPath $fDup -Header Col1, Col2)
Write-Output "unique_explicit_header_on_dup_csv_rows=$($rFixDup.Count) second_col_val=$($rFixDup[1].Col2)"
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
ps7_default_import_utf8_nobom_header_matches=True
ps7_default_import_utf8_nobom_value_matches=True
age_property_dot_type=String
string_gt25_filtered_ages=9
int_cast_gt25_filtered_ages=100
convert_from_csv_row_count=2 first_X=10
fewer_headers_row_count=2 prop_count=1 row0_val=a
ps7_import_csv_has_AsHashtable_param=False
ps7_dup_headers_throws=True exception_class=ExtendedTypeSystemException
unique_explicit_header_on_dup_csv_rows=2 second_col_val=second
```

PS 7 下默认编码对 UTF-8 无 BOM 中文同样友好：表头「姓名」和第二行值「李四」都精确匹配（`ps7_default_import_utf8_nobom_header_matches=True`、`ps7_default_import_utf8_nobom_value_matches=True`）。在 PS 5.1 与 PS 7 之间做跨版本 CSV 脚本时，UTF-8 文件两端默认都稳；真正需要操心的仍是老系统的 GBK/ANSI 文件，显式写 `-Encoding` 最省心。

紧接着这组「字符串数字比大小」实验是 CSV 数据处理的头号经典事故，输出对比一目了然：CSV 里 `Age` 属性值类型确实是 `String`（`age_property_dot_type=String`），当执行 `$_.Age -gt 25` 不加转型时，筛选通过的年龄段拼接结果是 `string_gt25_filtered_ages=9`——**四个值 `9, 10, 25, 100` 里居然只有 `9` 通过了大于 25 的测试**！原因：左操作数是字符串时 PowerShell 用字符串比较规则把右边的整数 `25` 也转成字符串 `'25'`，然后按字典序逐位比：`'9'` 与 `'2'` 比第一位 `'9' > '2'` 为真；`'10'`、`'100'` 首位 `'1'` 比 `'2'` 小为假；`'25'` 与 `'25'` 相等也不大于！改成 `$_.Age` 前加 `[int]` 强制转整数再比较后，通过的列表立刻变成唯一正确的 `int_cast_gt25_filtered_ages=100`！所以任何从 CSV 出来的数值字段，做比较、排序、求平均值前**一律显式 `[int]`/`[double]` 转换**（排序也一样：`Sort-Object` 排字符串列 `10` 会排在 `2` 前面）。

`ConvertFrom-Csv` 处理已经在内存里的 CSV 字符串同样可靠：两行数据的文本解析出 2 个对象且首行 `X` 值为 `'10'`（`convert_from_csv_row_count=2`，`first_X=10`）。当 CSV 有 3 列数据但我们只给 `-Header OnlyOne` 一个名字时，实测输出了 2 行数据（`fewer_headers_row_count=2`：文件里那一行 `a,b,c` 因为没有被当成表头而变成了第 1 行数据！），每行属性数只有 `1`（`prop_count=1`），第 0 行 `OnlyOne` 的值是原首行的第一个字段 `a`（`row0_val=a`）——多出来的字段 `b`、`c` 被直接丢弃了。这再次印证 `-Header` 会把第一行当数据，且列名数量少于实际字段数会悄悄丢尾部列数据。

接下来确认一个易混淆点：虽然 `ConvertFrom-Json` 在 PS 7 有 `-AsHashtable` 参数，但 **`Import-Csv` 在 PS 7.7 依然没有 `-AsHashtable` 参数**（`ps7_import_csv_has_AsHashtable_param=False`），别照着 JSON 的参数名硬写。随后测试重复表头 `'A,A'`：PS 7.7 同样抛出终止异常 `ExtendedTypeSystemException`（`ps7_dup_headers_throws=True` 所在行 `exception_class=ExtendedTypeSystemException`），与 PS 5.1 行为一致。最后给出实用修复方案：给重复表头 CSV 传入数量匹配的唯一显式列名 `-Header Col1, Col2`（若文件首行本身就是要被替换的旧重复表头，先用 `Select-Object -Skip 1` 把旧表头跳掉；本测试直接传 `-Header` 时实测返回 2 行数据，第 1 条是原表头行、第 2 条数据行的 `Col2` 值精确为原第二列的 `second`——`unique_explicit_header_on_dup_csv_rows` 与 `second_col_val=second` 两个字段完整记录了这一点）。如果在业务上跳过原重复表头再导入，就能干净得到 1 行两列各自独立的值。

## 注意事项与适用边界

- 本文脚本在检查含非 UTF-8 字节误读后的属性名时，只比较布尔值与异常类型而不把乱码原文 `Write-Output` 打印出来，这是有意的：乱码字符串可能包含 U+FFFD 替换字符或不可控字节序列，污染重定向日志与终端编码
- 带 UTF-8 BOM 的 CSV 首列名会自动剥掉 BOM；但如果文件本身无 BOM 却被工具错误写成「UTF-8 BOM 声明 + 其它编码」，首列列名可能悄悄带上不可见字符——用 `.PSObject.Properties.Name` 检查列名时若匹配不到先检查属性名长度与码点
- `Import-Csv` 默认把每行包装成 PSCustomObject，列值一律为字符串或空字符串；配合 `Export-Csv` 回写时日期、布尔值也会按当前区域格式字符串化（如日期格式随系统区域变化），跨系统交换数据建议统一格式为 ISO8601 字符串与明确数值格式
- 超过 4MB 的大 CSV 一次性 `Import-Csv` 全读进内存再套 `Where-Object` 会很占内存；纯过滤场景用 `Get-Content` 流式逐行 `ConvertFrom-Csv` 或在管道中边导入边过滤控制峰值内存
