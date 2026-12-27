---
title: Out-String 实测：Width 截断表格、Stream 行数组与末尾换行
slug: ps-out-string-width-stream-inputobject
summary: 实测 Out-String 纯文本不折行、表格超宽截断、Stream 行数组与末尾换行规则。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-09-02'
publishedAt: '2026-09-02'
tags:
- powershell
- string
- formatting
- stream
- width
---

PowerShell 的 `Out-String` 负责把管道里的对象渲染成字符串，但它的 `-Width`、`-Stream` 和末尾换行行为与多数人的直觉相差甚远，写日志导出或文本比对前值得先把契约摸清。

在 Windows PowerShell 5.1 上最常见的一个误区是：以为给 `Out-String` 传 `-Width 40` 就能把 120 个字符的普通字符串折成几行。实测结果恰恰相反——120 个 `A` 组成的字符串在默认宽度、`40` 和 `200` 三种宽度下都保持为唯一一行、长度纹丝不动 `120`，连 `-Width 2` 都照样原样输出整串。`-Width` 真正的发力点是在非字符串对象的格式化视图上：把一个带长描述字段的对象经 `Format-Table -AutoSize` 渲染后交给 `Out-String`，给 `-Width 200` 时三行非空行每行长度 `47` 且尾部字段完整保留；改成 `-Width 30` 后行数仍是 `3`，但每行被硬裁成恰好 `30` 字符，最右侧 `ABCDEFGHIJ` 十个字符悄无声息地消失了，既不抛错也不打警告。

第二类坑出在换行符与 `-Stream` 上。把三个长度分别为 `10`、`11`、`10` 的字符串用默认非流式模式转换，得到的是一个长度为 `37` 的单个 `String` 对象：三段字符加三个 CRLF 刚好 `37` 个字符。按 CRLF 切分后会得到 `4` 段、最后一段为空字符串，很多人因此误以为尾部多出了空行；实际上尾部换行字符总个数精确是 `2`（即仅一个 CRLF），那个空尾段只是分隔符切分的自然产物。而加上 `-Stream` 后，同一输入变成 `3` 个干净字符串、内部完全不含换行符；可一旦输入换成格式化对象，`-Stream` 又会把格式化器产生的首尾空行保留为空字符串元素，直接按下标取行就会踩空。

本篇围绕 `Out-String` 自身的参数契约展开，不泛泛综述 `Format-*` 家族。我们用纯内存字符串测试钉死三组关键结论：非流式与流式的精确换算恒等式、`-InputObject` 传数组与管道输入完全等价、表格截断的精确临界宽度 `47` 以及用上游 `-Wrap` 保住内容却对跨行子串搜索依然失效的细节，让以后写导出报表和日志解析脚本时不再靠猜。

## 操作与核心参数

下面这份核心脚本完全在内存里操作字符串与对象，不读写任何磁盘文件，输出全部是固定标签加数字或布尔值的纯 ASCII 短行。前四组对比纯字符串在 `-Width` 下的不折行表现（行长 `120`、尾部换行占 `2` 字符）、默认非流式拼接的 `37` 字符与类型 `String`、`-Stream` 的三个元素长度 `10,11,10`，以及非流式结果与流式数组用 CRLF 重组后完全相等的恒等式。

后三组展示 `-InputObject` 数组参数与管道等价（长度 `6`）、以及示例宽表在三种处理下的对照：宽度 `200` 时 `3` 行非空行、最大行长 `47` 且尾部完整；宽度 `30` 不加换行参数时仍是 `3` 行但尾部丢失；把 `-Wrap` 加在 `Format-Table` 上再配宽度 `30` 后非空行变成 `4`、最大行长仍是 `30` 且尾部重新完整出现。

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$WarningPreference = 'SilentlyContinue'
$nl = [Environment]::NewLine

$s120 = 'A' * 120
$w40 = $s120 | Out-String -Width 40
$l40 = @($w40 -split [regex]::Escape($nl) | Where-Object { $_ -ne '' })
Write-Output ("plain_w40_lines=" + $l40.Count + " line_len=" + $l40[0].Length + " tail_chars=" + ($w40.Length - $w40.TrimEnd().Length))

$in3 = @('first-line', 'second-line', 'third-line')
$def = $in3 | Out-String
$st = @($in3 | Out-String -Stream)
Write-Output ("default_len=" + $def.Length + " type=" + $def.GetType().Name)
Write-Output ("stream_cnt=" + $st.Count + " lens=" + (($st | ForEach-Object { $_.Length }) -join ','))
Write-Output ("identity_ok=" + ($def -eq (($st -join $nl) + $nl)))

$viaParam = Out-String -InputObject @('x', 'y')
Write-Output ("inputobject_len=" + $viaParam.Length + " eq_pipe=" + ($viaParam -eq ('x','y' | Out-String)))

$row = [pscustomobject]@{ Name = 'abcdefghij'; Description = 'klmnopqrstuvwxyz0123456789ABCDEFGHIJ' }
$wide = $row | Format-Table -AutoSize | Out-String -Width 200
$narrow = $row | Format-Table -AutoSize | Out-String -Width 30
$wrapped = $row | Format-Table -Wrap -AutoSize | Out-String -Width 30
$nWide = @($wide -split [regex]::Escape($nl) | Where-Object { $_ -ne '' })
$nNarrow = @($narrow -split [regex]::Escape($nl) | Where-Object { $_ -ne '' })
$nWrap = @($wrapped -split [regex]::Escape($nl) | Where-Object { $_ -ne '' })
Write-Output ("w200_lines=" + $nWide.Count + " max=" + ($nWide | Measure-Object Length -Maximum).Maximum + " tail=" + $wide.Contains('ABCDEFGHIJ'))
Write-Output ("w30_lines=" + $nNarrow.Count + " max=" + ($nNarrow | Measure-Object Length -Maximum).Maximum + " tail=" + $narrow.Contains('ABCDEFGHIJ'))
Write-Output ("wrap_lines=" + $nWrap.Count + " max=" + ($nWrap | Measure-Object Length -Maximum).Maximum + " tail=" + $wrapped.Contains('ABCDEFGHIJ'))
```

| 本机实测行为与边界 | 默认值与参数元数据 | 本机实测行为与边界 |
|---|---|---|
| `Stream`（流式逐行字符串输出开关参数） | 开关参数类型为 `SwitchParameter`，默认不加；加上后每个输出行作为独立字符串对象流出 | 每个元素内部不含换行符；但格式化器产生的空行会保留为空字符串元素，纯字符串输入则没有多余空元素 |
| `Width`（显示渲染宽度整数参数项说明） | 类型为 `Int32`，仅命名参数不接收位置绑定；取值范围校验下限为 `2`、上限为 32 位整数最大值 | 对普通纯字符串完全不折行也不截断；对表格视图非空行宽严格裁剪在指定宽度内，超宽右侧字段被静默丢掉 |
| `InputObject`（显式输入对象参数） | 类型为 `PSObject`，支持从管道按值绑定，仅命名参数（位置绑定属性值为未指定） | 传字符串数组时输出与管道逐行输入完全相等；数组不会被当成单个整体只输出一行，逐行展开成多行文本 |
| 默认非流式字符串拼接模式（不加流式开关项） | 把上游所有行的格式化结果拼接成单个字符串返回，类型名为 `String`，每行后补系统换行符 | 三个测试字符串拼接后长度精确为 `37`（三段字符数加三个 CRLF），末尾只多一个换行符而不是多出两个空行 |
| 与 `Format-Table -AutoSize` 搭配 | 上游表格格式化器先产出表格结构记录，再由 `Out-String` 按指定显示宽度渲染成文本行 | 示例对象自然表宽为 `47`：宽度给到 `47` 完整保留尾部字段，`46` 立即截断丢失尾部，不加换行开关时行数不变 |
| 与 `Format-Table -Wrap` 搭配 | 换行开关加在上游 `Format-Table` 上而不是 `Out-String` 上；`Out-String` 自身没有 `-Wrap` 参数 | 宽度 `30` 下非空行从 `3` 变 `4`，每行长度仍严格为 `30` 且尾部内容回来；但跨行断开的子串搜索仍会失败 |
| 默认格式化视图选择与多对象合并行为规则说明 | 不加 `Format-Table` 直接把对象交给 `Out-String` 时，内部走默认格式化视图：少属性走表、多属性走列表 | 两属性对象走表视图共 `3` 行非空行；五属性对象切到列表视图非空行变 `5` 行；同结构两对象合并进同一张表 |

## 运维巡检导出宽表报表防丢列与正则清洗

设想你负责一套 Windows 服务器巡检脚本：每天把自定义的巡检结果对象（主机名、状态、长说明字段）导出成纯文本报告发给运维群归档，同时还要把同一份输出逐行扫进正则规则里提取告警关键字。脚本最初写法很顺手：对象经表格格式化后直接 `Out-String` 写文件，或者为省事统一拼 `Out-String` 再对整段文本跑正则。跑了一段时间后收到两类投诉：有人发现说明字段特别长的机器在报告里少了后半句结论；有人按预期行长写正则匹配完整字段值却经常漏报。排查时先用本机实测的三组对照重现现象。构造固定测试对象：名称字段为十个字符的 `abcdefghij`，描述字段是包含 `ABCDEFGHIJ` 结尾片段的长字符串。经 `Format-Table -AutoSize` 后交给 `Out-String`：宽度给 `200`（或任何不小于 `47` 的宽度如 `48`、`80`）时，输出三个非空行，长度都是 `47`——这就是该表格在当前列内容下的自然总宽度；给到 `47` 时尾部完整保留，给到 `46` 时立即截成三行 `46` 字符并丢失尾部；给到 `30` 时三行长度整齐划一全是 `30`，看起来像排版良好的报表，实则右侧数据已被砍掉。很多人检查报表只看「行有没有对齐」，恰恰漏掉了这种无声截断。

修复报表导出只要一步：把 `-Wrap` 加在上游的 `Format-Table` 上（`Out-String` 本身没有这个参数），再配合 `Out-String -Width` 指定目标纸张或窗口宽度。实测在宽度 `30` 下，非空行从 `3` 变成 `4`，四行长度仍然都是 `30` 不超宽，末尾的 `ABCDEFGHIJ` 也完整回来了——脚本里四行非空文本分别对应表头行、分隔线行和两段数据内容行。但要立刻提醒下游写正则的同事：`-Wrap` 只是保证所有字符都出现在文本里，并不保证原字段值在文本里仍然连续。实测折行后的第三行以 `012` 结尾、下一行缩进十一个空格后接 `3456789` 开头，所以搜索跨越折行点的连续片段会返回假——验证字段完整性的正确做法是在格式化之前对原始对象属性做断言或匹配。

如果巡检后处理需要的是干净的行列表喂给逐行正则匹配，直接用 `Out-String -Stream` 并用数组收集，省去按 CRLF 切分再清理尾空元素的步骤；处理纯文本字符串行时它返回的行内部完全不含换行符，原样保留字符内容。只有当确实需要一整段文本（例如整体写入日志文件或一次性正则多行匹配）时才用默认非流式，并记得它末尾自带一个 CRLF，字符串相等比较前先 `TrimEnd()`，或者用 `-Stream` 结果自己控制分隔符重新拼接。落地时还要在团队编码规范里写明两条审查要点。第一，导出表格类报告不允许出现光秃秃的 `Format-Table` 后直接接窄宽度 `Out-String` 的写法，代码评审看到固定宽度参数时必须追问一句「右侧最长字段超宽时怎么办」；第二，凡是把 `Out-String` 结果当机器可解析接口用的脚本，都要明确它消费的是「人读报表」还是「行数据流」，前者接受表头、分隔线和空行，后者配合 `Where-Object` 滤掉空行再逐行处理。把这两道关口前置到编码阶段，比上线后对着残缺的归档日志反查历史原因省事得多。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function Invoke-Check {
    param([scriptblock]$ScriptBlock)
    try {
        $r = & $ScriptBlock
        return ($r -is [bool] -and $r -eq $true)
    } catch {
        return $false
    }
}

$c1 = {
    $cmd = Get-Command Out-String
    $w = $cmd.Parameters['Width']
    $vr = $w.Attributes | Where-Object { $_ -is [System.Management.Automation.ValidateRangeAttribute] }
    ($cmd.Parameters.ContainsKey('Stream') -and
        $cmd.Parameters.ContainsKey('Width') -and
        $cmd.Parameters.ContainsKey('InputObject') -and
        (-not $cmd.Parameters.ContainsKey('Wrap')) -and
        $w.ParameterType.FullName -eq 'System.Int32' -and
        $cmd.Parameters['Stream'].ParameterType.FullName -eq 'System.Management.Automation.SwitchParameter' -and
        $null -ne $vr -and $vr.MinRange -eq 2 -and $vr.MaxRange -eq 2147483647)
}

$c2 = {
    $s120 = 'A' * 120
    $d = $s120 | Out-String
    $w40 = $s120 | Out-String -Width 40
    $w200 = $s120 | Out-String -Width 200
    $w2 = $s120 | Out-String -Width 2
    $allOne = $true
    foreach ($s in @($d, $w40, $w200, $w2)) {
        $lines = @($s -split "`r`n" | Where-Object { $_ -ne '' })
        if ($lines.Count -ne 1 -or $lines[0].Length -ne 120 -or $s.Length -ne 122 -or (-not $s.EndsWith("`r`n"))) {
            $allOne = $false
        }
    }
    ($allOne -and $d -eq $w40 -and $w40 -eq $w200)
}

$c3 = {
    $in3 = @('first-line', 'second-line', 'third-line')
    $ns = $in3 | Out-String
    $parts = $ns -split "`r`n"
    $nonEmpty = @($parts | Where-Object { $_ -ne '' })
    $tailRun = $ns.Length - $ns.TrimEnd([char[]]"`r`n").Length
    ($ns.GetType().Name -eq 'String' -and $ns.Length -eq 37 -and $parts.Count -eq 4 -and
        $nonEmpty.Count -eq 3 -and $parts[3].Length -eq 0 -and $tailRun -eq 2 -and $ns.TrimEnd().Length -eq 35)
}

$c4 = {
    $in3 = @('first-line', 'second-line', 'third-line')
    $st = @($in3 | Out-String -Stream)
    $lens = ($st | ForEach-Object { $_.Length }) -join ','
    $anyNl = @($st | Where-Object { $_.Contains("`n") -or $_.Contains("`r") }).Count
    ($st.Count -eq 3 -and $lens -eq '10,11,10' -and $anyNl -eq 0 -and
        $st[0].GetType().Name -eq 'String' -and ($st -join '|') -eq 'first-line|second-line|third-line')
}

$c5 = {
    $in3 = @('first-line', 'second-line', 'third-line')
    $ns = $in3 | Out-String
    $st = @($in3 | Out-String -Stream)
    $nsI = 1, 2, 3 | Out-String
    $stI = @(1, 2, 3 | Out-String -Stream)
    $obj = [pscustomobject]@{ Name = 'abc'; Num = 7 }
    $nsO = $obj | Out-String
    $stO = @($obj | Out-String -Stream)
    $idS = ($ns -eq (($st -join "`r`n") + "`r`n"))
    $idI = ($nsI -eq (($stI -join "`r`n") + "`r`n") -and $nsI.Length -eq 9 -and ($stI -join '|') -eq '1|2|3')
    $idO = ($nsO -eq (($stO -join "`r`n") + "`r`n"))
    ($idS -and $idI -and $idO)
}

$c6 = {
    $obj = [pscustomobject]@{ Name = 'abc'; Num = 7 }
    $ns = $obj | Out-String
    $st = @($obj | Out-String -Stream)
    $partLens = (($ns -split "`r`n") | ForEach-Object { $_.Length }) -join ','
    $stLens = ($st | ForEach-Object { $_.Length }) -join ','
    $nonEmptySt = @($st | Where-Object { $_ -ne '' })
    ($ns.Length -eq 36 -and $partLens -eq '0,8,8,8,0,0,0' -and $st.Count -eq 6 -and
        $stLens -eq '0,8,8,8,0,0' -and $nonEmptySt.Count -eq 3 -and $nonEmptySt[0] -eq 'Name Num')
}

$c7 = {
    $viaPipe = 'x', 'y' | Out-String
    $viaParam = Out-String -InputObject @('x', 'y')
    $stParam = @(Out-String -InputObject @('x', 'y') -Stream)
    ($viaPipe -eq $viaParam -and $viaPipe.Length -eq 6 -and $stParam.Count -eq 2 -and ($stParam -join '|') -eq 'x|y')
}

$c8 = {
    $row = [pscustomobject]@{ Name = 'abcdefghij'; Description = 'klmnopqrstuvwxyz0123456789ABCDEFGHIJ' }
    $wide = $row | Format-Table -AutoSize | Out-String -Width 200
    $ne = @($wide -split "`r`n" | Where-Object { $_ -ne '' })
    $lens = ($ne | ForEach-Object { $_.Length }) -join ','
    $tailRun = $wide.Length - $wide.TrimEnd([char[]]"`r`n").Length
    ($wide.GetType().Name -eq 'String' -and $ne.Count -eq 3 -and $lens -eq '47,47,47' -and
        $wide.Contains('ABCDEFGHIJ') -and $tailRun -eq 6)
}

$c9 = {
    $row = [pscustomobject]@{ Name = 'abcdefghij'; Description = 'klmnopqrstuvwxyz0123456789ABCDEFGHIJ' }
    $narrow = $row | Format-Table -AutoSize | Out-String -Width 30
    $ne = @($narrow -split "`r`n" | Where-Object { $_ -ne '' })
    $lens = ($ne | ForEach-Object { $_.Length }) -join ','
    $direct = $row | Out-String -Width 30
    ($ne.Count -eq 3 -and $lens -eq '30,30,30' -and (-not $narrow.Contains('ABCDEFGHIJ')) -and
        (-not $direct.Contains('ABCDEFGHIJ')))
}

$c10 = {
    $row = [pscustomobject]@{ Name = 'abcdefghij'; Description = 'klmnopqrstuvwxyz0123456789ABCDEFGHIJ' }
    $wrap = $row | Format-Table -Wrap -AutoSize | Out-String -Width 30
    $ne = @($wrap -split "`r`n" | Where-Object { $_ -ne '' })
    $lens = ($ne | ForEach-Object { $_.Length }) -join ','
    $maxLen = ($ne | Measure-Object Length -Maximum).Maximum
    ($wrap.Contains('ABCDEFGHIJ') -and $ne.Count -eq 4 -and $lens -eq '30,30,30,30' -and
        $maxLen -eq 30 -and (-not (Get-Command Out-String).Parameters.ContainsKey('Wrap')))
}

$results = @(
    [pscustomobject]@{ Key = 'param_surface_and_range'; Ok = (Invoke-Check $c1) }
    [pscustomobject]@{ Key = 'plain_string_never_wraps'; Ok = (Invoke-Check $c2) }
    [pscustomobject]@{ Key = 'nonstream_exact_37_chars'; Ok = (Invoke-Check $c3) }
    [pscustomobject]@{ Key = 'stream_clean_three_items'; Ok = (Invoke-Check $c4) }
    [pscustomobject]@{ Key = 'stream_join_identity_holds'; Ok = (Invoke-Check $c5) }
    [pscustomobject]@{ Key = 'object_stream_keeps_blanks'; Ok = (Invoke-Check $c6) }
    [pscustomobject]@{ Key = 'inputobject_matches_pipe'; Ok = (Invoke-Check $c7) }
    [pscustomobject]@{ Key = 'table_wide_keeps_tail'; Ok = (Invoke-Check $c8) }
    [pscustomobject]@{ Key = 'table_narrow_drops_tail'; Ok = (Invoke-Check $c9) }
    [pscustomobject]@{ Key = 'format_wrap_restores_tail'; Ok = (Invoke-Check $c10) }
)

$badCount = @($results | Where-Object { $_.Ok -ne $true }).Count
if ($results.Count -ne 10 -or $badCount -ne 0) { exit 1 }
foreach ($r in $results) { Write-Output ($r.Key + '=true') }
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
param_surface_and_range=true
plain_string_never_wraps=true
nonstream_exact_37_chars=true
stream_clean_three_items=true
stream_join_identity_holds=true
object_stream_keeps_blanks=true
inputobject_matches_pipe=true
table_wide_keeps_tail=true
table_narrow_drops_tail=true
format_wrap_restores_tail=true
```

![Out-String 实测：Width 截断表格、Stream 行数组与末尾换行 终端实测输出截图](/images/ps-out-string-width-stream-inputobject-output.png)

第一组三条验证参数表与纯字符串行为。`param_surface_and_range=true` 确认 `Out-String` 的专属参数表里 `Stream`、`Width`、`InputObject` 全部存在而 `Wrap` 不存在；`Width` 类型为 `Int32` 且范围校验特性写明最小值 `2`、最大值 `2147483647`，`Stream` 类型为 `SwitchParameter`。`plain_string_never_wraps=true` 把 120 个 `A` 分别按默认、`40`、`200` 和 `2` 四种宽度转换：四种结果彼此完全相等，按 CRLF 切分并滤掉空段后都只有 `1` 行且长度为 `120`，字符串总长 `122`（120 加末尾两个字符的 CRLF）。这说明对普通字符串来说 `-Width` 既不触发折行也不触发截断，连 `-Width 2` 都不例外。第 3 条 `nonstream_exact_37_chars=true` 在长度 `10`、`11`、`10` 的三行输入上算出默认结果总长精确 `37`，类型名为 `String`，按 CRLF 切分得 `4` 段、非空 `3` 段、最后一段长度为 `0`，尾部连续换行字符个数为 `2`（剥离首尾空白后正文长度为 `35`）——彻底把「末尾多了一个切分空段」和「末尾有多个空行」区分开。

第二组三条看 `-Stream` 与非流式的关系。`stream_clean_three_items=true` 显示同一三行输入加 `-Stream` 后得到 `3` 个字符串元素，长度依次为 `10,11,10`，没有任何元素包含 CR 或 LF 字符，用竖线符号拼接概念上恰好等于三段原文顺序相连（脚本断言用固定分隔连接串比对）。`stream_join_identity_holds=true` 验证了一条极其实用的恒等式：非流式字符串等于「流式字符串数组用 CRLF 连接后再补一个尾部 CRLF」——不仅在字符串上成立，在整数序列 `1, 2, 3` 上也成立（非流式长度 `9`，流式三元素拼接为 `1` 分隔 `2` 分隔 `3` 的形式），在两属性格式化对象上同样成立。理解这条恒等式后，默认模式和流式模式的差异就再也不是黑盒：默认模式就是逐行追加 CRLF 的一次性字符串结果，`-Stream` 是不带行尾 CRLF 的逐行对象流。

第三组提醒 `-Stream` 的空行保留与 `-InputObject` 等价性。`object_stream_keeps_blanks=true` 把一个两属性小对象直接交给 `Out-String`：非流式字符串长度为 `36`，按 CRLF 切分得到 `7` 段，各段长度依次为 `0,8,8,8,0,0,0`（表前空行、表头、分隔线、数据行加表后空行结构）；`-Stream` 收集到 `6` 个元素、长度序列 `0,8,8,8,0,0`，非空元素只有 `3` 个且首个非空元素恰为表头文本。也就是说 `-Stream` 去掉的是每行末尾的行终止符，并不会替你把格式化器的排版空行删掉。`inputobject_matches_pipe=true` 则验证 `-InputObject` 参数传两个单字符数组与直接管道输入产出的字符串完全相等、长度都是 `6`（两个字节字符加两个 CRLF），而 `-InputObject` 配 `-Stream` 返回两个干净元素——数组参数在这个 cmdlet 上依然按多行输入处理。

最后三条闭环演示表格超宽截断与解法。`table_wide_keeps_tail=true` 对测试宽对象经 `Format-Table -AutoSize` 后以 `-Width 200` 输出：类型为字符串，非空行 `3` 行、长度序列 `47,47,47`，包含完整尾部子串 `ABCDEFGHIJ`，且末尾连续换行字符数为 `6`（表格格式化器尾部空行叠加 CRLF 所致，与普通字符串的 `2` 不同）。`table_narrow_drops_tail=true` 把宽度改成 `30` 后，非空行仍是 `3` 行、长度序列 `30,30,30`，但完整尾部子串已经消失；同一检查还验证不经过上游 `Format-Table`、直接把该对象交给 `Out-String -Width 30` 同样丢尾——因为 `Out-String` 对非字符串对象自己会调用默认格式化视图并按宽度渲染。最后 `format_wrap_restores_tail=true` 把 `-Wrap` 加到上游 `Format-Table` 上：尾部子串完整回来，非空行数变成 `4`、长度序列 `30,30,30,30`，最大行长度仍是 `30`，并再次确认 `Out-String` 命令本身没有 `-Wrap` 参数。

## 常见报错与排查对照

日常用 `Out-String` 抓文本、导表格或比对字符串时踩到的问题，几乎都集中在宽度截断、换行尾巴、空行保留和参数位置四处。下表把每类现象的原因与可直接套用的处理方法列在一起，方便写脚本前快速自查。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用 `Out-String` 导出宽表日志发现右边列少了内容还没报错 | 默认不加换行参数时超宽表格行被硬裁剪到宽度上限，右侧放不下的字段内容被静默截掉 | 导出前先确认完整表宽，给足宽度；字段较长时在上游 `Format-Table` 上加 `-Wrap` 或改用逐对象列表视图 |
| 以为加了 `-Width 40` 长字符串会折成多行结果还是一整行 | PowerShell 格式化器对纯字符串输入直接按原文本输出，不对字符串做表格单元格式的折行处理 | 需要对纯文本按宽度硬折行时自己用正则或子串切片分段，不要指望 `Out-String -Width` 代劳 |
| 直接拿 `Out-String` 结果和期望字符串比等号总是不相等 | 非流式模式会在最后一行末尾追加 CRLF（两个字符），字符串尾部多了换行符而原期望值没有 | 比较前调用 `.TrimEnd()` 去掉尾部换行，或用 `-Stream` 拿到不带换行符的行数组后逐行比对 |
| 用 `-split` 按 CRLF 切分非流式结果后末尾多出一个空串元素 | 非流式结果末尾恰好有一个 CRLF，分隔符切分会在末尾留下空尾段；这是切分产物不是多打了一个空行 | 切分后过滤空串，或直接用 `-Stream` 收集数组；理解末尾换行长度差是 `2` 个字符而非 `4` 个 |
| 把 `-Wrap` 参数直接传给 `Out-String` 导致参数绑定报错 | `Out-String` 自身只有 `Stream`、`Width`、`InputObject` 三个专属参数，根本没有 `-Wrap` 参数 | 把 `-Wrap` 移到上游 `Format-Table` 上，再经管道把表格记录交给 `Out-String -Width` 控制最终行宽 |
| 加了 `-Wrap` 保回完整字段后，搜索长 ID 子串仍然搜不到 | 单元格文本在列宽处折成多行并插入列前导填充空格，跨折行点的连续子串在文本里已不再连续 | 在格式化之前对原始对象属性做匹配过滤；必须在文本里查跨行值时先去掉空白拼接行再匹配 |
| 用 `-Stream` 拿行数组直接按下标取内容结果取到空字符串 | 表格和列表格式化输出首尾自带空白间隔行，`-Stream` 会把这些空行原样保留成空字符串元素 | 用 `Where-Object` 过滤掉空字符串元素后再按下标访问，或只按非空行数量做断言 |
| 给 `Out-String` 传 `-Width 0` 或负数想测试极限宽度 | `Width` 参数带有范围校验特性，最小合法值是 `2`，传 `0` 或负数在参数绑定阶段就被拒绝 | 需要窄宽度测试用合法值 `2` 起步；在脚本里捕获预期参数异常时用 `try/catch` 包住避免错误流外泄 |

## 进阶参数元数据与六种输入形态恒等式验证

进阶脚本继续深挖 `Out-String` 的参数元数据细节与格式化边界：范围校验下限 `2` 在报错和表格上的双重表现、自然表宽 `47` 的精确临界点、`-Wrap` 折行后子串搜索跨行失效的实证、`-InputObject` 的精确参数类型与位置绑定属性，以及横跨六种不同输入形态的流式重组恒等式。全部检查在内存字符串上执行，异常用 `try/catch` 在进程内捕获，不触碰磁盘也不向错误流写任何内容。

阅读进阶输出时建议把「恒等式成立」与「内部行数多少」分开看：前者在全部六组输入里都稳定成立，说明流式与非流式的对应关系极其规整；后者则会随属性个数、对象数量、混合输入与格式化器空行策略变化，没有任何跨对象通用的固定行数公式。掌握这一点，就不会再凭一个样例的行数去写死通用解析器。

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function Invoke-Check {
    param([scriptblock]$ScriptBlock)
    try {
        $r = & $ScriptBlock
        return ($r -is [bool] -and $r -eq $true)
    } catch {
        return $false
    }
}

$c1 = {
    $cmd = Get-Command Out-String
    $err0Fq = ''
    $errNegFq = ''
    try { $null = 'abc' | Out-String -Width 0 -ErrorAction Stop } catch { $err0Fq = ($_.FullyQualifiedErrorId -split ',')[0] }
    try { $null = 'abc' | Out-String -Width -5 -ErrorAction Stop } catch { $errNegFq = ($_.FullyQualifiedErrorId -split ',')[0] }
    $w2 = 'ABCDEFGHIJ' | Out-String -Width 2
    ($err0Fq -eq 'ParameterArgumentValidationError' -and $errNegFq -eq 'ParameterArgumentValidationError' -and
        $w2.TrimEnd().Length -eq 10 -and $w2.TrimEnd() -eq 'ABCDEFGHIJ')
}

$c2 = {
    $row = [pscustomobject]@{ Name = 'abcdefghij'; Description = 'klmnopqrstuvwxyz0123456789ABCDEFGHIJ' }
    $w2 = $row | Format-Table -AutoSize | Out-String -Width 2
    $ne2 = @($w2 -split "`r`n" | Where-Object { $_ -ne '' })
    $w46 = $row | Format-Table -AutoSize | Out-String -Width 46
    $w47 = $row | Format-Table -AutoSize | Out-String -Width 47
    $ne46 = @($w46 -split "`r`n" | Where-Object { $_ -ne '' })
    $ne47 = @($w47 -split "`r`n" | Where-Object { $_ -ne '' })
    $lens46 = ($ne46 | ForEach-Object { $_.Length }) -join ','
    $lens47 = ($ne47 | ForEach-Object { $_.Length }) -join ','
    ($ne2.Count -eq 0 -and $lens46 -eq '46,46,46' -and (-not $w46.Contains('ABCDEFGHIJ')) -and
        $lens47 -eq '47,47,47' -and $w47.Contains('ABCDEFGHIJ') -and (($w47 -split "`r`n").Count -eq 7))
}

$c3 = {
    $row = [pscustomobject]@{ Name = 'abcdefghij'; Description = 'klmnopqrstuvwxyz0123456789ABCDEFGHIJ' }
    $wrap = $row | Format-Table -Wrap -AutoSize | Out-String -Width 30
    $ne = @($wrap -split "`r`n" | Where-Object { $_ -ne '' })
    $l2ok = ($ne[2] -eq 'abcdefghij klmnopqrstuvwxyz012')
    $l3ok = ($ne[3] -eq '           3456789ABCDEFGHIJ  ')
    ($ne.Count -eq 4 -and $l2ok -and $l3ok -and $wrap.Contains('ABCDEFGHIJ') -and (-not $wrap.Contains('012345')))
}

$c4 = {
    $cmd = Get-Command Out-String
    $ip = $cmd.Parameters['InputObject']
    $paIp = $ip.Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] } | Select-Object -First 1
    $paW = $cmd.Parameters['Width'].Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] } | Select-Object -First 1
    ($ip.ParameterType.FullName -eq 'System.Management.Automation.PSObject' -and
        $paIp.ValueFromPipeline -eq $true -and $paIp.Position -eq [int]::MinValue -and
        $paW.Position -eq [int]::MinValue -and $paW.ValueFromPipeline -eq $false -and
        $cmd.OutputType.Count -eq 1 -and $cmd.OutputType[0].Type.FullName -eq 'System.String')
}

$c5 = {
    $shapes = @(
        @('first-line', 'second-line', 'third-line'),
        @(1, 2, 3),
        @([pscustomobject]@{ Name = 'abc'; Num = 7 }),
        @([pscustomobject]@{ P1 = 'a'; P2 = 'b'; P3 = 'c'; P4 = 'd'; P5 = 'e' }),
        @([pscustomobject]@{ N = 1 }, [pscustomobject]@{ N = 2 }),
        @('plainA', [pscustomobject]@{ A = 1 }, 'tailB')
    )
    $allId = $true
    foreach ($arr in $shapes) {
        $ns = $arr | Out-String
        $st = @($arr | Out-String -Stream)
        $rawCnt = ($ns -split "`r`n").Count
        if ($ns -ne (($st -join "`r`n") + "`r`n") -or $rawCnt -ne ($st.Count + 1)) {
            $allId = $false
        }
    }
    $allId
}

$c6 = {
    $p5 = [pscustomobject]@{ P1 = 'a'; P2 = 'b'; P3 = 'c'; P4 = 'd'; P5 = 'e' }
    $ns = $p5 | Out-String
    $st = @($p5 | Out-String -Stream)
    $nonEmpty = @($st | Where-Object { $_ -ne '' })
    ($ns -split "`r`n").Count -eq 11 -and $st.Count -eq 10 -and $nonEmpty.Count -eq 5 -and $nonEmpty[0] -eq 'P1 : a'
}

$c7 = {
    $mix = @('plainA', [pscustomobject]@{ A = 1 }, 'tailB')
    $ns = $mix | Out-String
    $st = @($mix | Out-String -Stream)
    ($ns.Length -eq 30 -and ($ns -split "`r`n").Count -eq 9 -and $st.Count -eq 8 -and
        ($ns -eq (($st -join "`r`n") + "`r`n")))
}

$c8 = {
    $two = @([pscustomobject]@{ N = 1 }, [pscustomobject]@{ N = 2 })
    $ns = $two | Out-String
    $st = @($two | Out-String -Stream)
    $lens = ($st | ForEach-Object { $_.Length }) -join ','
    ($lens -eq '0,1,1,1,1,0,0' -and $st.Count -eq 7 -and ($ns -split "`r`n").Count -eq 8 -and
        ($ns -eq (($st -join "`r`n") + "`r`n")))
}

$c9 = {
    $s120 = 'A' * 120
    $st = @($s120 | Out-String -Stream -Width 40)
    $ioScalar = Out-String -InputObject 'single'
    $ioInts = Out-String -InputObject @(1, 2, 3)
    ($st.Count -eq 1 -and $st[0].Length -eq 120 -and $st[0].GetType().FullName -eq 'System.String' -and
        $ioScalar.Length -eq 8 -and $ioScalar -eq ('single' | Out-String) -and
        $ioInts.Length -eq 9 -and $ioInts -eq (1, 2, 3 | Out-String))
}

$c10 = {
    $row = [pscustomobject]@{ Name = 'abcdefghij'; Description = 'klmnopqrstuvwxyz0123456789ABCDEFGHIJ' }
    $wideNoFt = $row | Out-String -Width 200
    $wideFt = $row | Format-Table -AutoSize | Out-String -Width 200
    $trimWideNoFt = $wideNoFt.Trim()
    $trimWideFt = $wideFt.Trim()
    ($trimWideNoFt -eq $trimWideFt -and $wideNoFt.Contains('ABCDEFGHIJ') -and
        ($wideNoFt.Length - $wideNoFt.TrimEnd([char[]]"`r`n").Length) -eq 6)
}

$results = @(
    [pscustomobject]@{ Key = 'width_range_min_two_enforced'; Ok = (Invoke-Check $c1) }
    [pscustomobject]@{ Key = 'table_cutoff_exact_47_chars'; Ok = (Invoke-Check $c2) }
    [pscustomobject]@{ Key = 'wrap_straddling_substring_misses'; Ok = (Invoke-Check $c3) }
    [pscustomobject]@{ Key = 'parameter_metadata_named_only'; Ok = (Invoke-Check $c4) }
    [pscustomobject]@{ Key = 'six_shapes_join_identity_all'; Ok = (Invoke-Check $c5) }
    [pscustomobject]@{ Key = 'five_props_switch_to_list'; Ok = (Invoke-Check $c6) }
    [pscustomobject]@{ Key = 'mixed_input_exact_30_chars'; Ok = (Invoke-Check $c7) }
    [pscustomobject]@{ Key = 'same_schema_single_table'; Ok = (Invoke-Check $c8) }
    [pscustomobject]@{ Key = 'stream_width_still_plain'; Ok = (Invoke-Check $c9) }
    [pscustomobject]@{ Key = 'direct_outstring_default_table'; Ok = (Invoke-Check $c10) }
)

$badCount = @($results | Where-Object { $_.Ok -ne $true }).Count
if ($results.Count -ne 10 -or $badCount -ne 0) { exit 1 }
foreach ($r in $results) { Write-Output ($r.Key + '=true') }
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
width_range_min_two_enforced=true
table_cutoff_exact_47_chars=true
wrap_straddling_substring_misses=true
parameter_metadata_named_only=true
six_shapes_join_identity_all=true
five_props_switch_to_list=true
mixed_input_exact_30_chars=true
same_schema_single_table=true
stream_width_still_plain=true
direct_outstring_default_table=true
```

前三条把宽度参数的边界与折行副作用钉到具体数值上。`width_range_min_two_enforced=true` 实测 `-Width` 传 `0` 和 `-5` 时都在参数绑定阶段抛校验异常，捕获到的 `FullyQualifiedErrorId` 首段都是 `ParameterArgumentValidationError`，进程标准错误保持零输出；而合法下限 `-Width 2` 用在普通字符串上依然原样保留十个字符（去掉尾部空白后长度仍为 `10`）。`table_cutoff_exact_47_chars=true` 展示表格宽度的极限表现：`-Width 2` 时连表头都摆不下，非空行数直接变成 `0`；`-Width 46` 时三行非空行长度全是 `46` 且尾部子串丢失；`-Width 47` 时三行长度全是 `47`、尾部完整保留、按 CRLF 切分原始段数为 `7`——`46` 与 `47` 这一字之差就是丢字段与全保留的分界线。第 3 条 `wrap_straddling_substring_misses=true` 逐字核对了 `-Wrap` 在宽度 `30` 下四个非空行里的第 3、4 行文本：第 3 行以描述字段前段加数字 `012` 结尾，第 4 行先垫十一个空格再接 `3456789` 开头的后段；因此整段文本包含靠后的 `ABCDEFGHIJ` 片段（查询结果为真），但包含跨越折行点的连续数字片段（查询结果为假）。这条证据说明：`-Wrap` 解决的是视觉排版丢字段问题，绝不能把折行后的文本当成原始字段值再做精确子串检索。

第 4 条把参数元数据查得明明白白。`parameter_metadata_named_only=true` 读取 `Get-Command Out-String` 的参数属性集合：`InputObject` 的参数类型全名是 `PSObject`（不是裸 `System.Object`），带管道按值绑定标记为真，位置属性为未指定整数（即只能显式写参数名或走管道，不能用裸位置参数传它）；`Width` 同样是仅命名参数且不从管道按值绑定；命令声明的输出类型只有一项 `System.String`。这解释了为什么管道左侧对象能自动进入 `Out-String`（走 `InputObject` 的 `ValueFromPipeline`），以及为什么脚本里位置传参风格不能乱套。

第 5 到第 8 条用六种输入形态对那条换算恒等式做了地毯式压力验证。`six_shapes_join_identity_all=true` 把六组形态各异的输入依次跑默认非流式与 `-Stream`：三字符串、三整数、两属性对象、五属性对象、两个同结构单属性对象、字符串与对象交替的混合数组。六组全部满足两条精确关系——非流式结果逐字等于「流式数组用 CRLF 连接再加尾部一个 CRLF」，且非流式按 CRLF 切分的段数恒等于流式元素个数加一。这说明该恒等式不是个别样例巧合，而是两种模式在输出路径上的结构性关系。

在这个大前提下，剩下三条分别解释了各形态内部元素数的由来。`five_props_switch_to_list=true` 中五属性对象触发 PowerShell 默认视图从表格切到列表：非流式切分原始段数 `11`、流式数组 `10` 项，其中非空行恰好 `5` 条且首条非空文本为第一个属性的列表标签行（形如属性名冒号加值的格式），其余 `5` 项是列表排版产生的空行字符串。`mixed_input_exact_30_chars=true` 中字符串、对象、字符串混合输入的非流式总长精确为 `30` 个字符、原始切分 `9` 段、流式数组 `8` 项，两者仍满足恒等式——格式化器在遇到对象时插入表头与间隔、遇到字符串时直通文本，流式与非流式只是同一串行的不同封装。`same_schema_single_table=true` 中两个同结构对象只合并渲染成一张表而不是两张独立表：流式数组共 `7` 项，各项长度序列 `0,1,1,1,1,0,0`（一个前导空行、表头、分隔线、两行单字符数据共四个长度为 `1` 的行，再加两个尾部空行），非流式切分 `8` 段。最后两条补充默认视图等价性与纯字符串流式宽度无关性：`stream_width_still_plain=true` 确认纯字符串加 `-Stream` 再配窄宽度 `-Width 40` 仍返回单个长度 `120` 的字符串，`-InputObject` 传单个字符串时总长为 `8` 且与管道等价、传整数数组时总长 `9` 且与管道等价；`direct_outstring_default_table=true` 验证不加 `Format-Table` 直接把宽对象交给 `Out-String` 时，去掉首尾空白后的文本与显式 `Format-Table -AutoSize` 加宽宽度版本完全相等，尾部换行同样为 `6` 个字符且完整包含尾部片段——上游显式写不写 `Format-Table`，决定的是你是否能方便地加 `-Wrap` 这类表格专属参数。

## 注意事项与适用边界

- 本篇结论在 Windows PowerShell 5.1 实测，末尾换行按 CRLF 两字符计；跨平台到 PowerShell 7 或非 Windows 时行尾长度可能不同，断言换行字符数优先用环境换行常量拼接。
- `Out-String` 是面向人眼阅读的格式化渲染器，不是无损序列化器；表格里发生截断或折行后字段边界和原始类型信息已经丢失，程序间传递数据应优先考虑结构化对象或 JSON、CSV 导出命令。
- 使用 `-Stream` 接数组时务必用 `@()` 收集结果，否则只有一行输出时会被 PowerShell 自动展开成单个字符串；纯字符串输入时数组计数为 `1` 而不是原输入行数，这一点与多对象输入不同。
- `-Width` 最小合法值经范围校验钉在 `2`，但对纯字符串即使传 `2` 也不折行不截断；不要把表格对象的截断规律套到纯文本上，两者经过的是完全不同的格式化分支。

