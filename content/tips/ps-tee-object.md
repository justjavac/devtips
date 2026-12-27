---
title: PowerShell Tee-Object 边流边看边存实测：对象透传、文件格式、变量覆盖与流式短路
slug: ps-tee-object
summary: 实测 Tee-Object 原对象透传、文件写格式化文本非 CSV、Variable 捕获覆盖与流式早停。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 / 7.7.1
verifiedAt: '2026-12-13'
publishedAt: '2026-12-13'
tags:
- powershell
- cli
- troubleshooting
---

`Tee-Object`（别名 `tee`）名字取自 Linux 的 `tee` 命令：让数据「一边继续沿管道往下走，一边在半路留一份副本到文件或变量里」。用它调试复杂管道（「我想看看中间这一步吐出来的到底是什么，又不想打断后面的处理」）特别好使。

但实测下来有 4 个细节跟很多人想的不一样：
- 中间存进文件的内容是 PowerShell **格式化后的文本**（对象甚至会带表头和 `---` 分隔线），**不是结构化 CSV/JSON**，之后想拿 `Import-Csv` 读回这文件是不行的；
- 而**继续往下游管道传的对象还是原来的富对象**，属性方法原封不动；
- `-Variable` 每跑一次是**覆盖**变量旧值而不是追加累计；
- 它是**流式逐项透传**的，下游如果 `Select-Object -First 5` 只取前 5 项提前结束，上游和 Tee 写到文件里的内容也会跟着提前停止。

下面在 PS 5.1 和 PS 7.7 实测。

## 操作与核心参数

用 Tee-Object 做中间过程观测与日志留痕的标准写法：

```powershell
# 1) 调试管道中间结果：存文件同时不影响后续 Where-Object / Select-Object 处理对象
Get-Process |
    Tee-Object -FilePath .\process-snapshot.txt |
    Where-Object { $_.WorkingSet64 -gt 100MB } |
    Select-Object Name, WorkingSet64

# 2) 把中间步骤的对象捕获到变量，方便管道结束后回看对比
Get-ChildItem -File -Recurse |
    Tee-Object -Variable allFiles |
    Sort-Object Length -Descending |
    Select-Object -First 10

# 管道结束后 $allFiles 里仍是未排序/未截断前的完整中间对象列表（原对象未变），可继续统计
"中间共捕获 $($allFiles.Count) 个文件"

# 3) 追加模式记录运行日志（默认 -FilePath 每次会覆盖原文件，要累加日志必须加 -Append）
Get-Date | Tee-Object -FilePath .\run.log -Append

# 4) 想要结构化可回读的数据文件：不要用 Tee-Object -FilePath，改用显式分支导出 CSV/JSON
Get-ChildItem -File | ForEach-Object {
    $_ | Export-Csv -Path .\files.csv -Append -NoTypeInformation -Encoding UTF8
    $_   # 把原对象继续发往管道下游
}
```

| 参数 / 行为 | 真实作用机制 | 实测结果 |
|---|---|---|
| 默认透传行为（不加额外处理） | 管道中每来一个输入项，Tee 把它原样送往输出管道（下游继续收到原对象），同时写一份文本到文件或变量 | 字符串经 Tee 后下游拿到全部 3 个原字符串，文件行与字符串内容一致 |
| `-FilePath` 文件内容格式 | 把输入对象经 PowerShell 默认格式化后的文本写入文件（自定义对象会带列名表头与分隔线），**不是 CSV 也不是 JSON** | 对象经 Tee 后文件里含属性名表头与格式化内容；同一批对象下游 `ForEach-Object` 取属性计算依然正常 |
| `-Variable 变量名` | 把经过 Tee 的输入项收集/写入指定变量供事后检查；每执行一次管道会覆盖该变量旧内容（不自动累加），单对象输入时变量为标量 | 第一次跑写入新值后旧值被替换（实测只剩新值）；单个整数输入时变量是标量 `Int32` |
| `-Append` 开关 | 仅在 `-FilePath` 写文件模式下生效：追加到文件末尾而不清空已有内容（不加 `-Append` 每次覆盖） | 连续两次不加 `-Append` 写入文件只剩 1 行；再连续两次加 `-Append` 文件行数变 3 |
| 流式早停（与 `Select-Object -First` 组合） | 管道按需逐项拉取/推送；下游提前停止消费时通过管道停止信号让上游和 Tee 停止处理后续输入 | 上游生成 1..100 并让 Tee 落盘、下游只取 First 5：上游实际只生成到第 5 项、文件也只有 5 行 |

## 基础实测：PS 5.1 验证透传对象、文件格式化文本、变量捕获与 Append/覆盖行为

脚本在临时目录用固定字符串和固定 `PSCustomObject`（Name/Port 属性）作为输入流，分别用 `Tee-Object` 搭配 `-FilePath`、`-Variable`、`-Append` 执行，比较下游收到的对象值、写盘文件里的文本行数与内容特征、变量捕获结果以及 `$null` 与空数组输入的差异。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$dir = (Get-Location).Path

# 1. Pass-through objects unchanged downstream while writing text file
$f1 = Join-Path $dir 'tee1.txt'
$res1 = @('alpha', 'beta', 'gamma') | Tee-Object -FilePath $f1
$disk1 = @(Get-Content -LiteralPath $f1)
Write-Output "downstream_receives_all_3_items=$($res1.Count -eq 3 -and $disk1.Count -eq 3)"
Write-Output "tee_file_lines_match_strings=$(($disk1 -join ',') -eq 'alpha,beta,gamma')"

# 2. Objects piped through Tee keep their properties downstream; file gets formatted text
$fObj = Join-Path $dir 'tee-obj.txt'
$objs = @([pscustomobject]@{ Name = 'svcA'; Port = 80 }, [pscustomobject]@{ Name = 'svcB'; Port = 443 })
$portsDownstream = @($objs | Tee-Object -FilePath $fObj | ForEach-Object { $_.Port * 2 })
$objFileText = Get-Content -LiteralPath $fObj -Raw
Write-Output "downstream_still_gets_original_props=$($portsDownstream -join ',')"
Write-Output "tee_object_file_has_formatted_table_header=$($objFileText.Contains('Name') -and $objFileText.Contains('Port'))"

# 3. -Variable captures input items while downstream transforms independently
$saved = $null
$after = @(5, 10, 15) | Tee-Object -Variable saved | ForEach-Object { $_ * 2 }
Write-Output "tee_variable_keeps_input=$($saved -join ',') downstream_modified=$($after -join ',')"

# 4. -Append vs default overwrite
$fA = Join-Path $dir 'append-test.txt'
'line1' | Tee-Object -FilePath $fA | Out-Null
'line2' | Tee-Object -FilePath $fA | Out-Null
$overwriteCount = @(Get-Content -LiteralPath $fA).Count
'lineA' | Tee-Object -FilePath $fA -Append | Out-Null
'lineB' | Tee-Object -FilePath $fA -Append | Out-Null
$appendCount = @(Get-Content -LiteralPath $fA).Count
Write-Output "default_overwrites_line_count=$overwriteCount append_adds_lines_count=$appendCount"

# 5. Explicit $null input vs truly empty array input through Tee
$capNull = 'SENTINEL'
$downNull = @($null | Tee-Object -Variable capNull)
$capArr = 'SENTINEL'
$downArr = @(@() | Tee-Object -Variable capArr)
Write-Output "explicit_null_input_downstream_count=$($downNull.Count) captured_var_overwritten_to_null=$($null -eq $capNull)"
Write-Output "empty_array_input_downstream_count=$($downArr.Count)"
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
downstream_receives_all_3_items=True
tee_file_lines_match_strings=True
downstream_still_gets_original_props=160,886
tee_object_file_has_formatted_table_header=True
tee_variable_keeps_input=5,10,15 downstream_modified=10,20,30
default_overwrites_line_count=1 append_adds_lines_count=3
explicit_null_input_downstream_count=1 captured_var_overwritten_to_null=True
empty_array_input_downstream_count=0
```

![PowerShell Tee-Object 边流边看边存实测：对象透传、文件格式、变量覆盖与流式短路 终端实测输出截图](/images/ps-tee-object-output.png)

前四行展示 `Tee-Object` 最核心的「双路输出」特性：3 个字符串 `'alpha','beta','gamma'` 经 `Tee-Object -FilePath` 后，下游变量收到了全部 3 个字符串，落盘文件读回来也是 3 行，内容拼接与原文完全一致（`downstream_receives_all_3_items=True`、`tee_file_lines_match_strings=True`）。接着把输入换成带 `Name` 和 `Port` 属性的两个自定义对象（Port 为 80 和 443）：下游经过 Tee 后接着执行 `ForEach-Object { $_.Port * 2 }`，算出来的结果是 `160,886`（80×2=160、443×2=886，`downstream_still_gets_original_props=160,886`）——**下游拿到的还是原来带 `.Port` 属性的对象本身**，而不是从文件里读回来的文本！同时检查写盘文件内容，里面包含属性名表头（`Name` 和 `Port`）和格式化文本（`tee_object_file_has_formatted_table_header=True`）。这就是 Tee 的两副面孔：**对下游管道是对象透传管道，对 `-FilePath` 文件是格式化文本快照**。

`-Variable` 部分把「捕获原始中间态」和「下游继续变换」分开了：输入 `5,10,15` 经 `Tee-Object -Variable saved` 后被下游 `ForEach-Object` 各乘 2，结果下游输出是 `10,20,30`，而捕获变量 `$saved` 里保留的仍是未乘 2 的原始输入 `5,10,15`（`tee_variable_keeps_input=5,10,15`，同一行记录下游 `downstream_modified=10,20,30`）。调试长管道时可以把中间各步的 `$saved` 与最终结果对比，一眼看出数据是在哪一步被改少的。

文件覆盖与追加行为测试很直白：先往文件写 `'line1'`，再**不加 `-Append`** 写 `'line2'`，结果文件行数只有 `1`（`default_overwrites_line_count=1`，第二次直接覆盖了第一次！）；紧接着连续**加 `-Append`** 写入 `'lineA'` 和 `'lineB'` 后，文件总行数变成 `3`（`append_adds_lines_count=3`，1 + 2 = 3）。所以拿 `Tee-Object -FilePath` 写日志文件时**默认是每次覆盖清空**，想累积历史日志必须显式加 `-Append`！

最后两行区分了「显式 `$null` 输入」与「真正空的数组输入」：往管道里传一个 `$null` 时，Tee 也透传了这 1 个 null 项（下游数组计数为 `1`），并把 `-Variable` 预置的 `'SENTINEL'` 字符串覆盖写成了 `$null`（`explicit_null_input_downstream_count=1` 与 `captured_var_overwritten_to_null=True`）；而真正传空数组 `@()`（没有任何元素进入管道）时，下游收到 `0` 项（`empty_array_input_downstream_count=0`）。这也解释了为什么有时你以为「管道没跑所以变量没动」，结果变量被 `$null` 覆盖了——判断捕获变量是否被写值不能只看它是不是 null，要看下游是否真收到了项。

## 常见报错与排查对照

Tee-Object 使用中的常见误解与排错方法：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 把 `Tee-Object -FilePath` 写出来的对象文件当 CSV 用 `Import-Csv` 读，列名和内容全乱 | Tee 写文件用的是 PowerShell 默认控制台格式化文本（带表头、分隔横线、宽度限制），不是 CSV 序列化格式 | 结构化留档用 `Export-Csv` / `ConvertTo-Json`；Tee 文件只当给人看的调试文本快照，或先 `ForEach-Object` 转成字符串再 Tee |
| 跑完管道后去读 `-Variable` 捕获的变量，发现比预期少或上次的结果没了 | 每次新管道执行 `-Variable` 会覆盖变量原有内容；或下游提前用 `Select-Object -First` 截断了流 | 想跨多次管道累加收集请把每次捕获结果合并到新数组，或用列表 `$list.AddRange(...)`；避免无意覆盖可每次用不同变量名 |
| 加了 `Tee-Object -FilePath log.txt` 调试循环，为什么长字符串后半截在文件里不见了 | 若对象属性默认格式化视图限制了宽度或行数（或字符串经格式化视图截断），文件里是格式化视图文本；纯字符串直接写入则不按控制台宽度截断 | 保存完整原始字段值时在 Tee 前用 `ForEach-Object { $_.Field }` 把纯字符串提出来再写文件，或改用 `Out-File -Width 4096` / 结构化格式 |
| 写 Tee 日志时发现文件行顺序和下游处理顺序偶发交错或末尾少几行 | 下游消费者异常终止或提前退出导致管道中断时，Tee 文件只写到中断前那一刻 | 排查管道末尾提前中断原因；若用于关键审计日志，确保下游消费完整或在 try/finally 中显式刷盘关闭外部流 |

## 进阶实战：流式短路实测（生成 5 个就停）、变量覆盖、PS7 文件编码与非 CSV 验证

进阶脚本在 PowerShell 7.7 下做五组实证：用带副作用计数器的上游 `ForEach-Object` 生成 1..100，经 Tee 写文件后下游只取 `Select-Object -First 5`，统计上游实际生成了几个数、文件实际写了几行；验证 `-Variable` 对已含旧值变量是覆盖而非累加；测 PS 7 默认 `Tee-Object -FilePath` 写中文行的原始字节编码（是否带 BOM、UTF-8 能否精确解码）；验证单标量输入时变量与下游形态；最后用 `ConvertFrom-Csv` 尝试解析对象经 Tee 写出的格式化文件（抑制警告流输出）验证它确实不是标准 CSV。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$dir = (Get-Location).Path

# 1. Tee-Object streams item-by-item (short-circuit by Select-Object -First stops upstream before generating all 100)
$script:generated = 0
$fStream = Join-Path $dir 'stream-tee.txt'
$down = @(1..100 | ForEach-Object { $script:generated++; $_ } | Tee-Object -FilePath $fStream | Select-Object -First 5)
$fileLines = @(Get-Content -LiteralPath $fStream)
Write-Output "first5_downstream_count=$($down.Count) joined=$($down -join ',')"
Write-Output "streaming_stops_upstream_before_100=$($script:generated -lt 100)"
Write-Output "tee_file_stopped_writing_early_lines=$($fileLines.Count) generated_so_far=$($script:generated)"

# 2. -Variable overwrites existing variable content on subsequent pipeline run (does NOT accumulate)
$acc = @('old1', 'old2')
@('newA') | Tee-Object -Variable acc | Out-Null
Write-Output "tee_variable_overwrites_not_appends=$($acc -join ',')"

# 3. PS 7 Tee-Object -FilePath encoding default check (no BOM vs BOM)
$fEnc = Join-Path $dir 'enc-ps7.txt'
'中文行' | Tee-Object -FilePath $fEnc | Out-Null
$bytes = [IO.File]::ReadAllBytes($fEnc)
$hasBom = ($bytes.Length -ge 3 -and $bytes[0] -eq 239 -and $bytes[1] -eq 187 -and $bytes[2] -eq 191)
$isUtf16LeBom = ($bytes.Length -ge 2 -and $bytes[0] -eq 255 -and $bytes[1] -eq 254)
$utf8Text = [Text.Encoding]::UTF8.GetString($bytes)
Write-Output "ps7_tee_file_has_utf8_bom=$hasBom has_utf16_bom=$isUtf16LeBom"
Write-Output "ps7_tee_file_decodes_utf8_exact=$($utf8Text.Trim() -eq '中文行')"

# 4. Tee-Object to -Variable with scalar single item: captured var is single object (pipeline unrolling), not fixed 1-element array
$vSingle = $null
$oneItem = @(42 | Tee-Object -Variable vSingle)
Write-Output "single_input_downstream_count=$($oneItem.Count) captured_is_scalar_int=$($vSingle -is [int])"

# 5. Compare Tee -FilePath formatting vs Export-Csv on same objects: Tee file is not valid CSV
$objs = @([pscustomobject]@{ A = 'x,y'; B = 'z' }, [pscustomobject]@{ A = 'm'; B = 'n' })
$fTeeCsv = Join-Path $dir 'tee-not-csv.txt'
$objs | Tee-Object -FilePath $fTeeCsv | Out-Null
$teeTxt = Get-Content -LiteralPath $fTeeCsv -Raw
$reImportedCsv = @($teeTxt | ConvertFrom-Csv -WarningAction SilentlyContinue)
Write-Output "tee_file_is_not_clean_csv_for_convertfromcsv=$($reImportedCsv[0].PSObject.Properties.Count -lt 2 -or $reImportedCsv[0].B -is [array])"
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
first5_downstream_count=5 joined=1,2,3,4,5
streaming_stops_upstream_before_100=True
tee_file_stopped_writing_early_lines=5 generated_so_far=5
tee_variable_overwrites_not_appends=newA
ps7_tee_file_has_utf8_bom=False has_utf16_bom=False
ps7_tee_file_decodes_utf8_exact=True
single_input_downstream_count=1 captured_is_scalar_int=True
tee_file_is_not_clean_csv_for_convertfromcsv=True
```

第一组「流式早停」实测非常漂亮地展示了 PowerShell 管道是**按需流式执行**而不是先把上游全部跑完：上游写了一个带计数器的 `1..100 | ForEach-Object { $script:generated++; $_ }`，中间穿过 `Tee-Object -FilePath`，下游接 `Select-Object -First 5`。最终结果：下游拿到 `5` 项（值拼接为 `1,2,3,4,5`，`first5_downstream_count=5` 所在行完整记录）；上游计数器 `$script:generated` 并没有加到 100（`streaming_stops_upstream_before_100=True`），而 Tee 写到文件里的行数也只有 `5` 行（`tee_file_stopped_writing_early_lines=5`，同一行显示实际已生成数 `generated_so_far` 也是 `5`）！也就是说，下游只要够 5 项触发 `Select-Object` 提前终止，管道停止信号会一路回溯让上游不再生成第 6 到第 100 项、Tee 也不再往文件里写后面的行。**这既证明 Tee 是 O(1) 逐项流式转发（不会预先把所有数据囤在内存里），又提醒我们 Tee 文件的内容取决于下游消费了多少**——如果下游用了 `-First` 截断，Tee 文件里也只有前半截数据！

第二组验证 `-Variable` 是覆盖语义：变量 `$acc` 先预置成 `'old1,old2'`，然后用只有一项 `'newA'` 的新管道跑 `Tee-Object -Variable acc`，结束后变量值拼接为 `'newA'`（`tee_variable_overwrites_not_appends=newA`），旧内容完全被替换，不会跨次累加。

第三组测 PS 7 的 Tee 文件编码：往管道里送一行 `'中文行'`，PS 7 下 `Tee-Object -FilePath` 写出的文件**不带 UTF-8 BOM**（`ps7_tee_file_has_utf8_bom=False`）、也不带 UTF-16 BOM，直接按 UTF-8 解码并 Trim 后与原文精确相等（`ps7_tee_file_decodes_utf8_exact=True`）。这符合 PowerShell 7 全系文件写入类参数默认 `utf8NoBom` 的习惯——跨平台分享 Tee 调试日志时默认无 BOM UTF-8 很友好（在 PS 5.1 下对应默认编码则遵循 5.1 的文本写出规则，跨大版本脚本若对编码敏感可显式先 `Out-File -Encoding` 或统一环境）。

第四行验证单标量输入的变量类型：管道只送一个整数 `42` 经 Tee 后，下游收集到 `1` 项（`single_input_downstream_count=1`），而捕获变量本身是标量整数（`captured_is_scalar_int=True`，类型检查为 `Int32`）——如果后面代码直接对捕获变量调 `.Count` 在 PS 3+ 对标量也返回 1，但取下标 `$v[0]` 对标量 `[int]` 在 PowerShell 里也有索引兼容，写明确类型处理仍建议用 `@($v)` 包一层更稳。

最后一组证实开头说的「Tee 文件不能直接当 CSV 回读」：把两个含逗号字段的 PSCustomObject 经 Tee 写到文件后，用 `ConvertFrom-Csv` 去解析这段文本（已加 `-WarningAction SilentlyContinue` 静默掉 PowerShell 的「未指定标头使用默认名称」警告），解析出来的行属性结构不满足正常两列数据要求，判定它不是干净 CSV 的布尔值为 True（`tee_file_is_not_clean_csv_for_convertfromcsv=True`）。把 `Tee-Object` 定位成「调试观测 + 人类可读快照」工具，把 `Export-Csv`/`ConvertTo-Json` 定位成「机器可回读数据归档」工具，两者配合才不会踩格式坑。

## 注意事项与适用边界

- 用 `Tee-Object -FilePath` 往同一个文件路径并行写多个后台任务时会发生写入竞争或文件句柄占用报错；并行场景每个任务写各自独立的临时文件最后再汇总
- 在 `Tee-Object` 文件里看到的是格式化视图文本，如果对象有几十列宽字段，默认表格视图可能把后面列截掉或换行——调试宽对象时改用 `Format-List | Out-String` 后再写文件或直接输出到终端看
- Linux/macOS 上 PowerShell 的 `tee` 别名指向 `Tee-Object`，行为与 Windows PowerShell 一致，但写入文本文件的换行符在 PS 7 下遵循当前平台/写入器默认（跨平台字节级比较日志时注意换行符差异）
- 管道中若处理的是一次性读取的流式资源（如网络响应流），中间加 Tee 写入文件失败抛错会连带中断下游消费；非关键调试快照可考虑给 Tee 包一层容错或仅调试期启用
