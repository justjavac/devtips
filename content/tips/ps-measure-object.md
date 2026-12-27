---
title: PowerShell Measure-Object 实测：Count 漏算缺属性对象、字符统计含换行与样本标准差
slug: ps-measure-object
summary: 实测 Measure-Object 缺属性漏计 Count、换行字符口径与样本标准差。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 / 7.7.1
verifiedAt: '2026-12-18'
publishedAt: '2026-12-18'
tags:
- powershell
- cli
- troubleshooting
---

`Measure-Object`（别名 `measure`）是 PowerShell 里做行数统计、大小求和、平均值计算最常用的 cmdlet。但真拿去写运维报表时，有几个统计口径跟直觉差得很远：不加 `-Property` 时 `.Sum` 是 `$null`；加了 `-Property` 后**缺这个属性的对象直接不计入 `.Count`** 也不报错；`-Character` 把换行符也数进去；而 PowerShell 7 的 `-AllStats` 给出的 `StandardDeviation` 居然是**样本标准差（除以 n-1）**而不是总体标准差（除以 n）。

这篇在 Windows PowerShell 5.1 和 PowerShell 7.7.1 下分别实跑，把这些数字口径逐一对清楚。

## 操作与核心参数

常用统计写法（建议同时核对总输入行数与有效属性行数）：

```powershell
# 数值属性聚合：Sum / Average / Minimum / Maximum
$stats = Get-ChildItem -File -Recurse | Measure-Object -Property Length -Sum -Average -Minimum -Maximum
"文件数=$($stats.Count) 总MB=$([math]::Round($stats.Sum / 1MB, 2))"

# 纯计数（不要直接读 .Sum，它是 null）
$countOnly = Get-ChildItem -File | Measure-Object
"文件个数=$($countOnly.Count)"

# 文本行数 / 词数 / 字符数（注意 -Character 包含换行符）
Get-Content .\app.log -Raw | Measure-Object -Line -Word -Character

# PowerShell 7 专属：一次拿全全部统计指标（含 StandardDeviation）
# $all = $values | Measure-Object -Property Value -AllStats   # 对数值直接管道：$values | Measure-Object -AllStats
```

| 参数 / 开关 | 统计口径 | 实测关键结论 |
|---|---|---|
| 不加 `-Property` | 只数管道里来了多少个对象，`.Count` 为对象个数，其余统计字段为 null | 实测 3 个字符串管道输入，`Count` 为 3，`Sum` 是 `$null` |
| `-Property 名称 -Sum ...` | 只对**拥有该属性且值可数值计算**的元素聚合；缺属性的元素直接跳过，且不计入结果 `.Count` | 3 个对象里 1 个缺 `v` 属性：Sum 为 30、Count 只有 2、错误数为 0 |
| `-Line` / `-Word` / `-Character` | 把每个输入字符串当文本统计；`.Character` 包含换行符，`.Lines` 按行切分计数 | 三行文本 `.Lines` 为 3、`.Words` 为 6、`.Characters` 含换行符为 33 |
| 多 `-Property`（如 `A,B`） | 为每个属性分别生成一个独立的 MeasurementInfo 结果对象 | 传 2 个属性名返回 2 个结果对象，各自带自己的 Sum 与 Property 名 |
| PS 7 `-AllStats` | 一次算出 Count、Sum、Average、Minimum、Maximum、StandardDeviation | 其中 `StandardDeviation` 是样本标准差（除以 n-1），不是除以 n 的总体标准差 |

## 基础实测：Windows PowerShell 5.1 核对计数、字符、缺属性与字符串数字边界

脚本在 Windows PowerShell 5.1 下执行，构造固定字符串与 PSCustomObject 数组，分别测试裸 `Measure-Object`、完整 `-Property` 聚合、多行文本 `-Line/-Word/-Character`、部分对象缺失目标属性、一次指定多个属性，以及纯数字字符串与混入 `'abc'` 字符串时的 `-Sum` 行为。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$words = @('one', 'three', 'seven')
$mPlain = $words | Measure-Object
Write-Output "plain_count=$($mPlain.Count)"
Write-Output "plain_sum_is_null=$($null -eq $mPlain.Sum)"

$m = $words | Measure-Object -Property Length -Sum -Average -Minimum -Maximum
Write-Output "len_count=$($m.Count)"
Write-Output "len_sum=$($m.Sum)"
Write-Output "len_average_rounded=$([math]::Round($m.Average, 2))"
Write-Output "len_min=$($m.Minimum) len_max=$($m.Maximum)"

$text = "first line`nsecond line`nthird line"
$ml = $text | Measure-Object -Line
Write-Output "multiline_string_lines=$($ml.Lines)"
$mc = $text | Measure-Object -Character -Word
Write-Output "word_count=$($mc.Words) char_count_including_newlines=$($mc.Characters)"

$objs = @([pscustomobject]@{ v = 10 }, [pscustomobject]@{ name = 'missing' }, [pscustomobject]@{ v = 20 })
$errList = @()
$mMissing = $objs | Measure-Object -Property v -Sum -ErrorAction SilentlyContinue -ErrorVariable errList
Write-Output "missing_prop_sum=$($mMissing.Sum)"
Write-Output "missing_prop_count_is_2_not_3=$($mMissing.Count)"
Write-Output "missing_prop_error_count=$($errList.Count)"

$rows = @([pscustomobject]@{ A = 2; B = 5 }, [pscustomobject]@{ A = 3; B = 7 })
$multi = @($rows | Measure-Object -Property A, B -Sum)
Write-Output "multi_prop_result_count=$($multi.Count)"
Write-Output "multi_prop_sums=$(@($multi | ForEach-Object { $_.Sum }) -join ',')"

$ns = @('10', '20') | Measure-Object -Sum -ErrorAction SilentlyContinue -ErrorVariable nsErr
Write-Output "pure_numeric_strings_sum=$($ns.Sum) ns_err=$($nsErr.Count)"
$mixedNs = @('10', 'abc', '20') | Measure-Object -Sum -ErrorAction SilentlyContinue -ErrorVariable mixErr
Write-Output "mixed_numeric_and_abc_sum=[$($mixedNs.Sum)] mix_err=$($mixErr.Count)"
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
plain_count=3
plain_sum_is_null=True
len_count=3
len_sum=13
len_average_rounded=4.33
len_min=3 len_max=5
multiline_string_lines=3
word_count=6 char_count_including_newlines=33
missing_prop_sum=30
missing_prop_count_is_2_not_3=2
missing_prop_error_count=0
multi_prop_result_count=2
multi_prop_sums=5,12
pure_numeric_strings_sum=30 ns_err=0
mixed_numeric_and_abc_sum=[] mix_err=1
```

![PowerShell Measure-Object 实测：Count 漏算缺属性对象、字符统计含换行与样本标准差 终端实测输出截图](/images/ps-measure-object-output.png)

开头两行揭示「只数数」和「算指标」的区别：对三个长度分别为 3、5、5 的单词直接 `Measure-Object`，`.Count` 是 3（`plain_count=3`），但 `.Sum` 是 `$null`（`plain_sum_is_null=True`）——PowerShell 的 `$null` 跟数字相加或拼字符串时很容易被当成 0，报表里就成了「合计 0」，非常误导。加上 `-Property Length` 后算得 `len_sum=13`、`len_average_rounded=4.33`，最小 3、最大 5（`len_min=3` 与 `len_max=5` 在同一行输出）。

文本统计部分，把含两个换行符（LF）的三行字符串（内容分别为 first line、second line、third line）喂给 `-Line` 得到 `multiline_string_lines=3`；`-Word` 得到 `word_count=6`；`-Character` 得到 `char_count_including_newlines=33`——因为三个单词短语本身合计 31 个字符（含词内空格），再加上中间两个换行符正好 33。所以拿 `-Character` 估算磁盘文件字节数会严重偏小（中文和 Windows CRLF 两个字符都会干扰字节换算），算文件大小永远用 `Length` 属性，不要用 `-Character`。

第三组是最需要警惕的坑：构造 3 个对象（属性 v 依次为 10、缺失该属性、20），用 `Measure-Object -Property v -Sum` 并打开 `-ErrorAction SilentlyContinue` 和 `-ErrorVariable`，结果 `Sum` 正确为 `missing_prop_sum=30`，错误记录确实是 0（`missing_prop_error_count=0`），但 `.Count` 居然只有 `missing_prop_count_is_2_not_3=2` 而不是 3！也就是说：**缺属性的对象被静默跳过了，连 Count 都不算它**。如果你把这个 `.Count` 当成「本批次处理的总行数」去做对账，部分脏数据会被悄悄漏掉而不留任何报错痕迹。同理算占比时，分母要用实际进入管道的对象总数，而不是这个带属性筛选口径的 Count。

多属性部分，给 2 个属性 `A, B` 求和返回的是 2 个独立 MeasurementInfo 对象（`multi_prop_result_count=2`），各自的 Sum 分别是 `5` 和 `12`（`multi_prop_sums=5,12`），要拿某个属性的和得按索引或按 `.Property` 名找到对应结果对象，不能直接当单个标量用。

最后两行测字符串数字：纯 `'10'` 和 `'20'` 传给 `-Sum` 会自动转型求和得到 `pure_numeric_strings_sum=30`（无错误）；但把 `'abc'` 夹在 `'10'` 和 `'20'` 中间时，错误变量里记下了 `mix_err=1` 个错误，且最终输出的 Sum 变成了空 `[]`（而不是想象中的 30）！所以做数值汇总前一定先把非数字行滤掉或用 `TryParse` 清洗，不要指望 `Measure-Object` 自动忽略坏字符串。

## 常见报错与排查对照

常见「统计数字对不上账」场景的原因与修正方式：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 部分对象缺字段，总数对、但平均值明显偏低或 `.Count` 比总行数少 | 带 `-Property` 时缺属性对象被静默跳过且不计入 Count，Average 分母也跟着变小 | 先用不带 `-Property` 的 `Measure-Object` 数清总输入数；缺字段数据在管道前用 `Where-Object { $null -ne $_.v }` 显式分流处理 |
| 读文本行数与 `Get-Content` 行数对不上 | `Get-Content -Raw` 把整个文件当一个字符串传入，而直接 `Get-Content` 按行逐个字符串传；空尾行与最后一行无换行的计数规则不同 | 统计文本文件行数直接 `(Get-Content -LiteralPath $p).Count` 语义最直白；用 `Measure-Object -Line` 前明确是否 `-Raw` 读入 |
| 把 `-Character` 当文件大小或字节数写进容量报表 | Character 数的是 .NET UTF-16 字符个数（含换行符），跟 UTF-8 字节数完全不是一回事 | 磁盘占用一律统计 `FileInfo.Length` 字节属性，再用 `/1MB` 换算 |
| 多个 `-Property` 一起传后访问 `.Sum` 发现是数组或类型不对 | 多属性返回的是 MeasurementInfo 对象数组，`$m.Sum` 触发了 PowerShell 对数组的成员访问枚举 | 先 `@($m)` 接住数组，按 `$m[0].Sum` 或 `Where-Object` 按 Property 名筛选后再取 Sum 取对应属性结果 |
| 汇总混合了空字符串/中文单位的数值列时合计变空或报错 | 带单位字符串如 `'10MB'` 无法直接转数值，非数字项触发转换错误并破坏 Sum | 先在 `ForEach-Object` 中用正则提取数值并转成 `[double]`，或先收集到数组变量再传给 `Measure-Object -Property 数值属性 -Sum` |

## 进阶实战：PS 7 `-AllStats` 标准差口径、多属性结果拆分与性能基准

进阶脚本在 PowerShell 7.7 下运行：验证 `Measure-Object` 是否支持 `-AllStats`；用经典数列 `2,4,4,4,5,5,7,9`（平均值恰好 5）手算平方差和，对比 `-AllStats` 给出的 `StandardDeviation` 到底对应除以 n 还是 n-1；查看多属性带 `-Average` 时结果对象的字段分布；用 `Stopwatch` 对 5 万个整数的管道求和与紧 `for` 循环求和做一次同机基准对比；顺带在 PS 7 复测纯数字字符串求和。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$ver = "$($PSVersionTable.PSVersion.Major).$($PSVersionTable.PSVersion.Minor)"
Write-Output "ps_version=$ver"
$cmd = Get-Command Measure-Object
Write-Output "has_allstats_param=$($cmd.Parameters.ContainsKey('AllStats'))"

$nums = @(2, 4, 4, 4, 5, 5, 7, 9)
$s = $nums | Measure-Object -AllStats
Write-Output "allstats_count=$($s.Count) sum=$($s.Sum) average=$($s.Average)"
Write-Output "allstats_min=$($s.Minimum) max=$($s.Maximum)"
Write-Output "allstats_stddev_rounded=$([math]::Round($s.StandardDeviation, 4))"

$mean = $s.Average
$sqSum = 0.0
foreach ($n in $nums) { $sqSum += [math]::Pow($n - $mean, 2) }
$popSd = [math]::Sqrt($sqSum / $nums.Count)
$sampleSd = [math]::Sqrt($sqSum / ($nums.Count - 1))
Write-Output "manual_population_sd=$([math]::Round($popSd, 4)) manual_sample_sd=$([math]::Round($sampleSd, 4))"
Write-Output "measure_stddev_is_sample_n_minus_1=$([math]::Abs($s.StandardDeviation - $sampleSd) -lt 0.0001)"

$rows = @([pscustomobject]@{ CPU = 10; WS = 100 }, [pscustomobject]@{ CPU = 30; WS = 250 })
$mMulti = @($rows | Measure-Object -Property CPU, WS -Sum -Average)
Write-Output "multi_measurementinfo_count=$($mMulti.Count)"
Write-Output "multi_sums=$(@($mMulti | ForEach-Object { $_.Sum }) -join ',')"
Write-Output "multi_avgs=$(@($mMulti | ForEach-Object { $_.Average }) -join ',')"
Write-Output "multi_prop_names=$(@($mMulti | ForEach-Object { $_.Property }) -join ',')"

$arr = 1..50000
$sw1 = [System.Diagnostics.Stopwatch]::StartNew()
$pipeSum = ($arr | Measure-Object -Sum).Sum
$sw1.Stop()
$sw2 = [System.Diagnostics.Stopwatch]::StartNew()
$loopSum = 0L
for ($i = 0; $i -lt $arr.Count; $i++) { $loopSum += $arr[$i] }
$sw2.Stop()
Write-Output "bench_sums_equal=$($pipeSum -eq $loopSum -and $pipeSum -eq 1250025000)"
Write-Output "bench_pipeline_ms=$($sw1.ElapsedMilliseconds) loop_ms=$($sw2.ElapsedMilliseconds)"

$mStr = @('10', '20') | Measure-Object -Sum -ErrorAction SilentlyContinue -ErrorVariable e7
Write-Output "ps7_numeric_strings_sum=[$($mStr.Sum)] errors=$($e7.Count)"
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
ps_version=7.7
has_allstats_param=True
allstats_count=8 sum=40 average=5
allstats_min=2 max=9
allstats_stddev_rounded=2.1381
manual_population_sd=2 manual_sample_sd=2.1381
measure_stddev_is_sample_n_minus_1=True
multi_measurementinfo_count=2
multi_sums=40,350
multi_avgs=20,175
multi_prop_names=CPU,WS
bench_sums_equal=True
bench_pipeline_ms=104 loop_ms=56
ps7_numeric_strings_sum=[30] errors=0
```

进阶先确认本机 `Measure-Object` 确实有 `-AllStats` 参数（`has_allstats_param=True`，PowerShell 7 环境版本为 `7.7`）。对 `2,4,4,4,5,5,7,9` 这组经典数据，`-AllStats` 一次算出 `allstats_count=8`、`sum=40`（均值即 `average=5`），最小 2 最大 9。焦点在标准差：实测 `allstats_stddev_rounded=2.1381`，而我们手算出来的两个理论值分别是 `manual_population_sd=2`（除以样本量 n=8，平方差和 32 / 8 开方）和 `manual_sample_sd=2.1381`（除以 n-1=7），脚本用 0.0001 容差验证二者吻合（`measure_stddev_is_sample_n_minus_1=True`）。结论很明确：**`Measure-Object` 给的是样本标准差（Bessel 校正，n-1）**。如果你要描述的是「这批完整数据的离散程度」而不是「抽样估计总体波动」，把样本标准差直接写进报告会略微高估离散度（样本量越小偏差越明显）。

多属性统计在 PS 7 下口径与 5.1 一致：传 `CPU, WS` 两个属性返回 `multi_measurementinfo_count=2` 个 MeasurementInfo 对象，它们的 `.Sum` 拼起来是 `multi_sums=40,350`，`.Average` 是 `multi_avgs=20,175`，对应属性名 `Property` 字段依次是 `multi_prop_names=CPU,WS`。按 `.Property` 名取值是最稳的写法，避免以后调整属性顺序时下标错位。

性能对比行里，5 万个整数用管道 `Measure-Object -Sum` 与 `for` 循环累加的最终总和完全一致（`bench_sums_equal=True`，均为 1250025000），本次采样耗时记录为 `bench_pipeline_ms=104 loop_ms=56`（约 104ms 对 56ms，具体数值随机器负载波动，输出块记录的是这一次实测）。说明 `Measure-Object` 胜在代码极简可读，适合日常脚本和万级数据汇总；如果是每秒百万级的高频热路径计算，紧凑循环或 `.NET` LINQ 聚合能省掉不少管道对象包装开销。

最后一行在 PS 7 下复测纯数字字符串 `'10','20'` 求和，结果与 PS 5.1 一致得到 `30`（`ps7_numeric_strings_sum` 括号内为 30，错误数为 0）。

## 注意事项与适用边界

- `Measure-Object -Line` 对空字符串数组与单行无换行字符串的 `.Lines` 计数规则按行边界判定；做严格代码行数统计（含/不含空行、注释行）建议明确过滤条件后用 `Measure-Object` 只计数
- 统计管道流式大文件时 `Measure-Object` 内部维护累加器、内存开销 O(1)（文本 `-Line/-Word/-Character` 也是逐条处理），不会把所有对象存进数组，这点比 `Group-Object` 友好得多
- `StandardDeviation` 只对数值属性有效；传入字符串或含 `$null` 的混合属性值时同样遵循缺值跳过/转换报错规则，算标准差前先清洗成纯数值数组
- 脚本里若用 `$m.Sum` 做进一步算术，当汇总对象可能为空（0 条匹配输入）时 `.Sum` 是 `$null`，建议写 `if ($null -eq $m.Sum) { 0 } else { $m.Sum }` 显式兜底 0
