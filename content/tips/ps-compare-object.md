---
title: PowerShell Compare-Object 箭头方向、-PassThru 与对象字段对比实战
slug: ps-compare-object
summary: 分清 <= 与 => 箭头方向，实测 -PassThru 附加属性、空数组与 $null 参数边界。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 与 7.7.1
verifiedAt: '2026-12-23'
publishedAt: '2026-12-23'
tags:
- powershell
- cli
---

`Compare-Object` 是 PowerShell 里对比两组数据的标配命令，但上手第一周几乎人人都踩过两个坑：把 `<=` 和 `=>` 的方向记反（把「只有期望列表里有」看成了「多出」），或者以为加了 `-PassThru` 就能拿到干干净净的原对象，结果导出 CSV 时多出一列 `SideIndicator`。

这篇文章在 PS 5.1 和 7.7.1 上把方向、`-Property` 多列对比、`-PassThru` 的对象形态、大小写开关、空数组与 `$null` 参数边界全部实测一遍。

## 操作与核心参数

记住一句话：**`<=` 指向 ReferenceObject（左边/参照组独有），`=>` 指向 DifferenceObject（右边/对比组独有）**。永远用命名参数 `-ReferenceObject` / `-DifferenceObject` 代替裸位置参数可读性最好：

```powershell
$expected = @('api-svc', 'worker-svc', 'web-svc')
$running = @('worker-svc', 'web-svc', 'cron-svc')

# 找出期望在运行、但实际没在运行的服务（参照组独有）
$missing = Compare-Object -ReferenceObject $expected -DifferenceObject $running |
    Where-Object SideIndicator -eq '<=' |
    ForEach-Object InputObject

# 用 -Property 对比对象多列；-PassThru 只返回有差异那一侧的完整对象
$changes = Compare-Object -ReferenceObject $cfgA -DifferenceObject $cfgB -Property Name, Port -PassThru
```

| 参数 / 标记 | 实测含义 | 使用建议 |
|---|---|---|
| `<=`（SideIndicator） | 仅存在于 `ReferenceObject`（参照组有、对比组没有） | 核对「缺失项」「应有却没有」时过滤这个方向 |
| `=>`（SideIndicator） | 仅存在于 `DifferenceObject`（对比组有、参照组没有） | 核对「多出来的项」「实际多装了什么」时过滤这个方向 |
| `-IncludeEqual` | 相等项也输出，SideIndicator 为 `==` | 默认不带该参数时相等项被隐藏；做全量报表时开启 |
| `-Property Name, Port, ...` | 按指定属性逐字段组合比较，而非整对象引用 | 输出对象的属性变成所给列加 `SideIndicator`；不按单个主键智能归并 |
| `-PassThru` | 只输出有差异项的值/原对象，不包成 `MatchInfo` 式对照壳 | 实测仍会在原对象上附加 `SideIndicator` NoteProperty，导出前显式 `Select-Object` 挑列 |
| `-CaseSensitive` | 开启区分大小写比较 | 默认忽略大小写：实测 `'ABC'` 与 `'abc'` 差异数为 `0` |

## 本机实测：箭头方向、相等标记、PassThru 属性与空值参数

基础脚本用文件列表 `a,b,c` 对 `b,c,d` 验证 `<=` 与 `=>` 归属，测试 `-IncludeEqual` 与 `-PassThru` 的对象属性构成，并实测空数组 `@()` 与 `$null` 作为 `-ReferenceObject` 时的真实行为（很多人凭直觉猜两者都会报错，实测并非如此）。

下面这份完整演示脚本会自动在临时目录准备测试素材并执行上述流程（实测时执行的命令：`powershell -File .\demo.ps1`），你可以直接复制保存后运行复现：

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$ref = @('a.txt', 'b.txt', 'c.txt')
$dif = @('b.txt', 'c.txt', 'd.txt')

$cmp = @(Compare-Object -ReferenceObject $ref -DifferenceObject $dif)
$onlyRef = @($cmp | Where-Object SideIndicator -eq '<=' | ForEach-Object InputObject | Sort-Object)
$onlyDif = @($cmp | Where-Object SideIndicator -eq '=>' | ForEach-Object InputObject | Sort-Object)

$all = @(Compare-Object -ReferenceObject $ref -DifferenceObject $dif -IncludeEqual)
$eq = @($all | Where-Object SideIndicator -eq '==')

$pass = @(Compare-Object -ReferenceObject $ref -DifferenceObject $dif -PassThru | Sort-Object)

# 默认忽略大小写
$ciEq = @(Compare-Object -ReferenceObject 'ABC' -DifferenceObject 'abc')
$csDiff = @(Compare-Object -ReferenceObject 'ABC' -DifferenceObject 'abc' -CaseSensitive)

# 空数组 vs $null 参数边界
$emptyErr = ''
$emptyResCount = -1
try {
  $emptyResCount = @(Compare-Object -ReferenceObject @() -DifferenceObject @('x') -ErrorAction Stop).Count
} catch {
  $emptyErr = $_.FullyQualifiedErrorId
}
$nullErr = ''
try {
  Compare-Object -ReferenceObject $null -DifferenceObject @('x') -ErrorAction Stop | Out-Null
} catch {
  $nullErr = $_.FullyQualifiedErrorId
}

Write-Output ("left_arrow_<= (only in ReferenceObject): " + ($onlyRef -join ','))
Write-Output ("right_arrow_=> (only in DifferenceObject): " + ($onlyDif -join ','))
Write-Output ("IncludeEqual: total=$($all.Count) equal_marker_count=$($eq.Count) equal_marker=[$(@($eq[0].SideIndicator)[0])]")
Write-Output ("PassThru: count=$($pass.Count) values=$($pass -join ',') has_SideIndicator_property=$($pass[0].PSObject.Properties.Name -contains 'SideIndicator')")
Write-Output ("case_default_diff_count=$($ciEq.Count) case_sensitive_diff_count=$($csDiff.Count)")
Write-Output ("empty_array_result_count=$emptyResCount empty_array_err=[$emptyErr] null_err_fqid=$nullErr")

if ($onlyRef.Count -ne 1 -or $onlyRef[0] -ne 'a.txt') { throw 'onlyRef mismatch' }
if ($onlyDif.Count -ne 1 -or $onlyDif[0] -ne 'd.txt') { throw 'onlyDif mismatch' }
if ($eq.Count -ne 2 -or $all.Count -ne 4) { throw 'IncludeEqual mismatch' }
if ($pass.Count -ne 2 -or $pass[0] -ne 'a.txt' -or $pass[1] -ne 'd.txt') { throw 'PassThru mismatch' }
if ($ciEq.Count -ne 0 -or $csDiff.Count -ne 2) { throw 'CaseSensitive mismatch' }
if ($emptyResCount -ne 1 -or $emptyErr -ne '' -or $nullErr -notlike 'ParameterArgumentValidationErrorNullNotAllowed*') { throw 'empty/null argument behavior mismatch' }
Write-Output 'ALL_ASSERTIONS_PASSED'
exit 0
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 的真实输出如下（本次执行退出码为 0）：

```text
left_arrow_<= (only in ReferenceObject): a.txt
right_arrow_=> (only in DifferenceObject): d.txt
IncludeEqual: total=4 equal_marker_count=2 equal_marker=[==]
PassThru: count=2 values=a.txt,d.txt has_SideIndicator_property=True
case_default_diff_count=0 case_sensitive_diff_count=2
empty_array_result_count=1 empty_array_err=[] null_err_fqid=ParameterArgumentValidationErrorNullNotAllowed,Microsoft.PowerShell.Commands.CompareObjectCommand
ALL_ASSERTIONS_PASSED
```

![PowerShell Compare-Object 箭头方向、-PassThru 与对象字段对比实战 终端实测输出截图](/images/ps-compare-object-output.png)

结果一目了然：参照组 `a,b,c` 对差异组 `b,c,d`，`<=` 方向只有 `a.txt`（参照组有而对比组没有），`=>` 方向只有 `d.txt`，共有的 `b`、`c` 默认被隐藏。加 `-IncludeEqual` 后总数变 `total=4`、相等项 `equal_marker_count=2` 且标记是 `==`（输出里的 `equal_marker=[==]`）。`-PassThru` 返回了 `count=2` 条原始值，但注意 `has_SideIndicator_property=True`——值本身没有差异包装层，却挂着 `SideIndicator` 附加属性。边界测试更有价值：`@()` 空数组是合法参照集（`empty_array_result_count=1`，`x` 被判定为 `=>`），而 `$null` 直接报参数绑定错误（`ParameterArgumentValidationErrorNullNotAllowed`）。变量可能为空时先转成 `@($var)` 数组最稳。

## 常见报错与排查对照

写对比脚本结果不符合预期时，通常是下面五种情况之一：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 结果里该有的没有、不该有的反而出来了（方向反了） | 混淆了 `ReferenceObject` 和 `DifferenceObject` 的左右位置，把 `<=` 当成「多出来」 | 固定把「标准/期望列表」放 `-ReferenceObject`，把「实际列表」放 `-DifferenceObject`，按上表含义读箭头 |
| 报 `ParameterArgumentValidationErrorNullNotAllowed` 参数绑定失败 | 传入了 `$null`（如上游 `Get-ChildItem` 没结果赋给单值变量后为空 `$null`） | 入口统一写 `-ReferenceObject @($refList)` 把 `$null` 包成空数组，或提前 `if ($null -eq $ref) { ... }` 处理 |
| 明明有两条字符串不完全一样，对比结果却为空 | 默认不区分大小写，`'ABC'` 和 `'abc'` 被判为相等 | 需要严格区分大小写时显式加 `-CaseSensitive` |
| 对比对象数组时全部显示不同或结果为空 | 对象直接比引用/字符串化后整段 ToString 文本一致，没指定要比哪些字段 | 必须加 `-Property` 指定关键业务字段（如 Name, Port），不要指望 Compare-Object 自动递归比嵌套对象 |
| 导出对比结果 CSV 多出一列 SideIndicator，或重复元素数量对不上 | 用了 `-PassThru` 但下游工具仍读到了附加 NoteProperty；或输入数组本身含重复项 | 导出前显式 `Select-Object 列1,列2`；需要集合去重时先对两边分别 `Sort-Object -Unique` |

## 进阶实战：对象多列对比的归并陷阱、PassThru 真实属性集与重复项语义

进阶脚本在 PowerShell 7.7.1 里对比「期望配置 vs 实际配置」三组属性对象，观察端口变更时 `-Property` 如何展开差异、`-PassThru` 是否保留未参与比较的业务字段 `ExtraTag`，并测试行文本插入/修改的行级 diff 计数以及输入带重复数字 `80,80` 时的对比行为。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

# 对比两份「期望配置 vs 实际配置」对象列表
$desired = @(
  [pscustomobject]@{ Name = 'svc-a'; Port = 8080; Mode = 'prod' },
  [pscustomobject]@{ Name = 'svc-b'; Port = 9090; Mode = 'prod' },
  [pscustomobject]@{ Name = 'svc-c'; Port = 3000; Mode = 'dev' }
)
$actual = @(
  [pscustomobject]@{ Name = 'svc-a'; Port = 8080; Mode = 'prod' },
  [pscustomobject]@{ Name = 'svc-b'; Port = 9000; Mode = 'prod' },
  [pscustomobject]@{ Name = 'svc-d'; Port = 4000; Mode = 'dev' }
)

$propDiff = @(Compare-Object -ReferenceObject $desired -DifferenceObject $actual -Property Name, Port, Mode)
$propNames = if ($propDiff.Count -gt 0) { ($propDiff[0].PSObject.Properties.Name -join ',') } else { '(none)' }

$diffLines = foreach ($d in $propDiff) {
  $inRef = $d.SideIndicator -eq '<='
  $side = if ($inRef) { 'desired_only' } else { 'actual_only' }
  "{0}: {1}:{2} ({3}) [{4}]" -f $side, $d.Name, $d.Port, $d.Mode, $d.SideIndicator
}
$sortedDiffLines = @($diffLines | Sort-Object)

# -PassThru 返回原对象（保留未参与比较的属性），但仍被附加了 SideIndicator NoteProperty
$desiredX = @($desired | ForEach-Object { $_ | Select-Object Name, Port, Mode, @{ n = 'ExtraTag'; e = { 'tag-' + $_.Name } } })
$actualX = @($actual | ForEach-Object { $_ | Select-Object Name, Port, Mode, @{ n = 'ExtraTag'; e = { 'tag-' + $_.Name } } })
$passProp = @(Compare-Object -ReferenceObject $desiredX -DifferenceObject $actualX -Property Name, Port -PassThru)
$passProps = if ($passProp.Count -gt 0) { ($passProp[0].PSObject.Properties.Name -join ',') } else { '(none)' }
$extraKept = ($passProp[0].PSObject.Properties.Name -contains 'ExtraTag')
$cleanSelect = @($passProp | Select-Object Name, Port | ForEach-Object { "$($_.Name):$($_.Port)" } | Sort-Object)

# 行文本 diff 的局限：中间插入一行 vs 整行替换
$v1 = @('line1', 'line2', 'line3', 'line4')
$v2 = @('line1', 'INSERTED', 'line2', 'line3', 'line4')
$insertDiff = @(Compare-Object $v1 $v2)
$v3 = @('line1', 'CHANGED', 'line3', 'line4')
$v4 = @('line1', 'line2', 'line3', 'line4')
$replaceDiff = @(Compare-Object $v3 $v4)

Write-Output ("property_compare_count=$($propDiff.Count) output_props=$propNames")
foreach ($l in $sortedDiffLines) { Write-Output ("  " + $l) }
Write-Output ("pass_thru_with_property: count=$($passProp.Count) props=[$passProps] ExtraTag_kept=$extraKept selected_clean=[$($cleanSelect -join ', ')]")
Write-Output ("pure_insert_diff_entries=$($insertDiff.Count) side_indicators=[$(($insertDiff | ForEach-Object SideIndicator) -join ',')]")
Write-Output ("one_line_changed_diff_entries=$($replaceDiff.Count) side_indicators=[$(($replaceDiff | ForEach-Object SideIndicator) -join ',')]")

# 用 SyncHashSet 思路核对端口集合时去重的边界
$dupRef = @(80, 80, 443)
$dupDif = @(443)
$dupCmp = @(Compare-Object $dupRef $dupDif)
Write-Output ("duplicate_input_diff_count=$($dupCmp.Count) values=$(($dupCmp | ForEach-Object InputObject) -join ',')")

if ($propDiff.Count -ne 4 -or $insertDiff.Count -ne 1 -or $replaceDiff.Count -ne 2) { throw 'diff count assertions failed' }
if ($passProp.Count -ne 4 -or -not $extraKept -or -not ($passProp[0].PSObject.Properties['SideIndicator'].MemberType -eq 'NoteProperty')) { throw 'PassThru SideIndicator NoteProperty behavior changed' }
Write-Output 'ALL_ASSERTIONS_PASSED'
exit 0
```

上述进阶脚本同样在临时沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
property_compare_count=4 output_props=Name,Port,Mode,SideIndicator
  actual_only: svc-b:9000 (prod) [=>]
  actual_only: svc-d:4000 (dev) [=>]
  desired_only: svc-b:9090 (prod) [<=]
  desired_only: svc-c:3000 (dev) [<=]
pass_thru_with_property: count=4 props=[Name,Port,Mode,ExtraTag,SideIndicator] ExtraTag_kept=True selected_clean=[svc-b:9000, svc-b:9090, svc-c:3000, svc-d:4000]
pure_insert_diff_entries=1 side_indicators=[=>]
one_line_changed_diff_entries=2 side_indicators=[=>,<=]
duplicate_input_diff_count=2 values=80,80
ALL_ASSERTIONS_PASSED
```

这组实测揭示了好几个反直觉细节。第一，`svc-b` 只是端口从 9090 变成 9000，在 `-Property Name, Port, Mode` 输出里却出现**两行**：`desired_only: svc-b:9090 (prod) [<=]` 和 `actual_only: svc-b:9000 (prod) [=>]`——Compare-Object 做的是「整行组合是否存在于另一边」的集合比对，不会自动识别「同一个 Name 的 Port 字段变了」。想要「按 Name 对齐后只列变更字段」，应先按 `Name` 建哈希表索引再逐字段比较。第二，`pass_thru_with_property` 里 `ExtraTag_kept=True` 证明 `-PassThru` 保留完整原对象（连没参与 `-Property` 的 `ExtraTag` 都在），但 `props` 里仍多出 `SideIndicator`（脚本断言它的 `MemberType` 是 `NoteProperty`）；通过 `Select-Object Name, Port` 挑列后得到干净列表。第三，`pure_insert_diff_entries=1`（插入一行只产生 1 个差异项）而改一行值产生 `2` 个差异项（旧的 `<=` 加新的 `=>`）。最后 `duplicate_input_diff_count=2 values=80,80` 证明它按**多重集出现次数**比较——左边两个 `80`、右边零个 `80`，结果里就给你两条 `80`，不是简单去重集合差。

## 注意事项与适用边界

- 对比大列表（几万行以上）时 `Compare-Object` 为集合匹配有额外开销，只追求「是否存在」时用 `[System.Collections.Generic.HashSet[string]]` 或哈希表键查询快得多
- 对比两个文件内容时 `Get-Content` 默认按行返回字符串数组正好契合 Compare-Object；但它是逐行位置不敏感的成员比对，不生成 unified diff 补丁格式，要补丁请用 `git diff --no-index`
- `Compare-Object` 的 `-SyncWindow` 默认只在一个有限窗口内对齐相邻元素，大段乱序行可能出现重复匹配计数，做严格行集合差建议先排序或 `-SyncWindow ([int]::MaxValue)`（大数据量慎用后者）
