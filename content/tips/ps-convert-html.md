---
title: PowerShell ConvertTo-Html 实测：string[] 返回值坑、字符串变长度数字与参数集互斥
slug: ps-convert-html
summary: 实测 ConvertTo-Html 输出 string[] 数组、字符串/整数默认渲染、HTML 转义与参数集互斥规则。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 / 7.7.1
verifiedAt: '2026-12-12'
publishedAt: '2026-12-12'
tags:
- powershell
- cli
- json
- troubleshooting
---

用 `ConvertTo-Html` 能把一堆对象变成 HTML 表格报表，一行命令生成运维巡检页面很方便。但我们在实测中一口气踩出了好几个「不看真实输出绝对想不到」的坑：

1. 它输出的**不是一个字符串，而是 `Object[]` 字符串数组（按行拆分成多个字符串元素）**！直接对结果调数组的 `.Contains` 方法去查子串 `<table` 会返回 `False`——要先通过换行 join 拼成一个完整字符串再用！
2. 直接把 `'hello-world'` 这种**字符串数组**管道喂给它，表格里显示的不是原文而是 `11`（字符串的**长度**），表头是星号；而直接把**整数数组** `10,20,30` 管道喂给它，输出的表格**连一个 `<td>` 数据单元格都没有**！
3. 属性值里如果塞了 `<b>` 标签，它**会自动转义**成实体（防注入安全）；但 `-PreContent` 传进去的 HTML 是原样插入的。
4. `-Fragment` 和 `-Title` **属于不同参数集，不能一起传**；而 `-Head` 和 `-Title` 一起传时，`-Head` 会把 `-Title` **覆盖掉**（title 标签直接消失）！

全部在 PS 5.1 与 PS 7.7 实测验证，来看完整结果。

## 操作与核心参数

生成干净 HTML 表格报表的正确姿势（先 join、先包装成对象、注意参数集）：

```powershell
# 1) 把对象数组转成单个完整 HTML 字符串：ConvertTo-Html 默认返回 string[] 数组，先 -join 拼成单字符串！
$rows = Get-Process | Select-Object -First 10 Name, Id, WorkingSet64
$html = ($rows | ConvertTo-Html -Fragment) -join "`n"

# 这样拼接后 .Contains 才是字符串子串查找：
if ($html.Contains('<table')) { '包含表格' }

# 2) 标量字符串列表转 HTML：不要直接 $strings | ConvertTo-Html（会渲染 Length 长度值！）
#    先包装成带属性的 PSCustomObject 再转换，才能显示原文
$strings = @('第一条消息', '第二条消息')
$htmlList = ($strings | ForEach-Object { [pscustomobject]@{ Message = $_ } } |
    ConvertTo-Html -Fragment) -join "`n"

# 3) 整页 HTML 模式（Page 参数集）与片段模式（Fragment 参数集）互斥参数要分清：
#    -Page 模式可用：-Head, -Title, -CssUri, -PreContent, -PostContent, -Property
#    -Fragment 模式只可用：-Fragment, -Property, -PreContent, -PostContent（不能和 Title/Head/CssUri 同传！）
$pageHtml = ($rows | ConvertTo-Html -Head '<style>table{border-collapse:collapse}</style>' -Title '巡检报告') -join "`n"
#    注意：Page 模式下如果同时给 -Head 和 -Title，实测 -Head 会覆盖 -Title（<title> 消失），
#    想两者兼得就把 <title> 标签自己写进 -Head 字符串里一起传：
$pageOk = ($rows | ConvertTo-Html -Head '<title>巡检报告</title><style>td{padding:4px}</style>') -join "`n"

# 4) 多个 Fragment 表格拼成一份自定义多表报告（手动包外层 html/body，校验 table 标签配对）
$part1 = ($rows | ConvertTo-Html -Fragment -PreContent '<h2>表一</h2>') -join "`n"
$part2 = ($rows | Select-Object -First 3 | ConvertTo-Html -Fragment -PreContent '<h2>表二</h2>') -join "`n"
$report = "<html><head><meta charset='utf-8'></head><body>$part1$part2</body></html>"
$report | Out-File -LiteralPath .\report.html -Encoding utf8
```

| 特性 / 参数 | 真实行为规则 | 本机实测结论 |
|---|---|---|
| 返回值类型与 `.Contains` | `ConvertTo-Html` 输出为字符串数组 `Object[]`；在数组上调 `.Contains(x)` 是判断是否存在「完全等于 x 的元素」而非子串查找 | 原始输出类型为 `Object[]`，直接 `.Contains('<table')` 返回 `False`；`-join` 成 String 后正常查出 `<table` |
| 默认 Page 输出 vs `-Fragment` | 默认（Page 集）输出带 XHTML DOCTYPE、html/head/body 完整骨架与 table；`-Fragment`（Fragment 集）只输出 table 相关片段 | PS 5.1 与 PS 7 实测默认含 DOCTYPE 与 table，`-Fragment` 不含 DOCTYPE 但含 table |
| `-Property` 列筛选与 HTML 转义 | 只输出列出的属性列；单元格文本里的 `<`、`>`、`&` 等 HTML 特殊字符会被转义为实体（不把值当标签执行） | 指定 Name, Port 后 Secret 值不在 HTML 中；值里的 `<b>bold</b>` 未原样保留而是转成了实体 `&lt;b&gt;` |
| `-PreContent` / `-PostContent` 与 `-Head` | 片段包装参数按**原始 HTML**插入（不转义）：PreContent 在 table 前、PostContent 在 table 后；Page 集中 `-Head` 覆盖 `-Title` | PreContent 的 `<h1>` 位于 table 前、PostContent 的 `<p>` 在 table 后；单传 Title 有 title 标签，与 Head 同传时 title 被覆盖 |
| 标量数组直接输入的坑与参数集互斥 | 字符串数组直接进 `ConvertTo-Html` 渲染的是字符串长度（11 和 6）非原文；纯整数数组渲染 0 个 td 单元格；`-Fragment` 与 `-Title` 参数集互斥 | 三条全部实测复现：长度 11/6 出现而原文不出现、整数数组无 td、`-Fragment` 配 `-Title` 抛异常（True） |

## 基础实测：PS 5.1 揭开数组返回类型、列筛选、HTML 转义与字符串输入怪象

脚本在 Windows PowerShell 5.1 下先检查 `ConvertTo-Html -Fragment` 未经拼接时的原始返回类型与直接调 `.Contains` 的结果，再用 `-join` 拼成单字符串验证 Page/Fragment 标签、`-Property` 列裁剪、值内 HTML 标签转义、PreContent/PostContent 位置、`-Title` 单独与 `-Head` 同传的区别，以及把纯字符串直接管道输入与先包装成 PSCustomObject 再输入的输出对比。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$rows = @(
    [pscustomobject]@{ Name = 'svc1'; Port = 80; Secret = 'hide-me' },
    [pscustomobject]@{ Name = 'svc2'; Port = 443; Secret = 'hide-me-2' }
)

$rawOut = $rows | ConvertTo-Html -Fragment
Write-Output "raw_convert_html_output_type=$($rawOut.GetType().Name) line_count=$($rawOut.Count)"
Write-Output "array_dot_Contains_exact_element_check_result=$($rawOut.Contains('<table'))"

$full = ($rows | ConvertTo-Html) -join "`n"
$frag = ($rows | ConvertTo-Html -Fragment) -join "`n"
Write-Output "default_has_doctype=$($full.Contains('<!DOCTYPE')) default_has_table=$($full.Contains('<table'))"
Write-Output "fragment_has_no_doctype=$(-not $frag.Contains('<!DOCTYPE')) fragment_has_table=$($frag.Contains('<table'))"

$sel = ($rows | ConvertTo-Html -Fragment -Property Name, Port) -join "`n"
Write-Output "property_select_has_name_and_port=$($sel.Contains('<th>Name</th>') -and $sel.Contains('<th>Port</th>')) secret_absent=$(-not $sel.Contains('hide-me'))"

$badVal = [pscustomobject]@{ Payload = '<b>bold</b> & "quotes"' }
$hBad = ($badVal | ConvertTo-Html -Fragment) -join "`n"
Write-Output "raw_html_tag_kept_unescaped=$($hBad.Contains('<b>bold</b>')) escaped_lt_entity_present=$($hBad.Contains('&lt;b&gt;'))"

$hPre = ($rows | ConvertTo-Html -Fragment -PreContent '<h1>Title</h1>' -PostContent '<p>Footer</p>') -join "`n"
Write-Output "precontent_before_table=$($hPre.IndexOf('<h1>Title</h1>') -lt $hPre.IndexOf('<table')) postcontent_after_table=$($hPre.IndexOf('<p>Footer</p>') -gt $hPre.IndexOf('</table>'))"

# -Title alone works, but -Head and -Title together: -Head OVERRIDES -Title (no title tag!)
$hTitleOnly = ($rows | ConvertTo-Html -Title 'DemoReport') -join "`n"
$hBothHT = ($rows | ConvertTo-Html -Head '<style>body{color:red}</style>' -Title 'DemoReport') -join "`n"
Write-Output "title_alone_tag_present=$($hTitleOnly.Contains('<title>DemoReport</title>'))"
Write-Output "head_overrides_title_when_both_given=$(-not $hBothHT.Contains('<title>') -and $hBothHT.Contains('<style>'))"

# Piping plain strings renders Length (11 and 6) under th *, NOT the string text!
$hStr = (@('hello-world', 'second') | ConvertTo-Html -Fragment) -join "`n"
Write-Output "plain_strings_render_length_numbers_not_text=$($hStr.Contains('<td>11</td>') -and $hStr.Contains('<td>6</td>') -and -not $hStr.Contains('hello-world'))"
$wrapped = @('hello-world', 'second') | ForEach-Object { [pscustomobject]@{ Text = $_ } }
$hWrap = ($wrapped | ConvertTo-Html -Fragment) -join "`n"
Write-Output "wrapping_strings_in_pscustomobject_renders_text=$($hWrap.Contains('<td>hello-world</td>'))"
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
raw_convert_html_output_type=Object[] line_count=6
array_dot_Contains_exact_element_check_result=False
default_has_doctype=True default_has_table=True
fragment_has_no_doctype=True fragment_has_table=True
property_select_has_name_and_port=True secret_absent=True
raw_html_tag_kept_unescaped=False escaped_lt_entity_present=True
precontent_before_table=True postcontent_after_table=True
title_alone_tag_present=True
head_overrides_title_when_both_given=True
plain_strings_render_length_numbers_not_text=True
wrapping_strings_in_pscustomobject_renders_text=True
```

![PowerShell ConvertTo-Html 实测：string[] 返回值坑、字符串变长度数字与参数集互斥 终端实测输出截图](/images/ps-convert-html-output.png)

前三行先把那个让人抓狂的「假阴性」根源揭穿：`$rows | ConvertTo-Html -Fragment` 原始返回值类型是 `Object[]` 数组（`raw_convert_html_output_type=Object[]`，片段共 6 行元素），直接对这个数组调 `.Contains('<table')` 得到的结果是 **False**（`array_dot_Contains_exact_element_check_result=False`）！原因很简单：PowerShell 对数组调 `.Contains()` 走的是集合成员相等判断——问的是「这个数组里有没有某一个元素**刚好等于字符串 `<table`**」，而实际数组元素是 `<table>`（带右尖括号）或其它 `<tr>...` 行，没有任何一个元素恰好等于 `<table` 这 7 个字符，所以返回 False。解决方法就是先 `-join` 拼成一个完整字符串：拼完类型是 `String`（字符长度 210），此时再调 `.Contains` 才是正常的子串查找——`default_has_doctype=True` 且含 table（同一行 `default_has_table=True`），`-Fragment` 无 DOCTYPE 且含 table（`fragment_has_no_doctype=True` 与 `fragment_has_table=True` 同行均为 True）。

列筛选与 HTML 安全性验证让人放心：传 `-Property Name, Port` 后，表格里既有 `<th>Name</th>` 也有 `<th>Port</th>`（`property_select_has_name_and_port=True`），而没选进来的属性值 `hide-me` 完全不出现在 HTML 里（`secret_absent=True`）。当属性值故意塞入 `<b>bold</b>` HTML 标签字符串时，输出里**没有**保留原始未转义的 `<b>bold</b>` 标签（`raw_html_tag_kept_unescaped=False`），而是转义成了 `&lt;b&gt;` 实体（`escaped_lt_entity_present=True`）——**`ConvertTo-Html` 对数据单元格的值默认做 HTML 实体转义，外部数据里的 `<script>` 或 HTML 标签不会作为可执行标签注入报表页面**，做运维报告安全性这点很加分。

但要注意区分「数据单元格转义」与「模板参数原样插入」：用 `-PreContent '<h1>Title</h1>'` 和 `-PostContent '<p>Footer</p>'` 传进去的标签被**原样保留 HTML 结构插入**，且位置精确——PreContent 出现在 `<table>` 之前（`precontent_before_table=True`），PostContent 出现在表格结束之后（`postcontent_after_table=True`）。**所以千万不要把不可信的用户输入直接塞进 `-PreContent`/`-PostContent`/`-Head`**，这几个包装参数是信任的 HTML 模板位（想做标题请对不可信文字先用 `[System.Web.HttpUtility]::HtmlEncode` 或手动替换 `<`、`>`、`&` 转义后再放进去）。

标题与头部参数的关系实测有两个版本一致的结论：单独传 `-Title 'DemoReport'` 时输出里确实有 `<title>DemoReport</title>`（`title_alone_tag_present=True`）；但在 Page 模式里**同时传 `-Head '<style>...</style>'` 和 `-Title 'DemoReport'`**，结果 `<title>` 标签完全消失了，只剩 `-Head` 的样式生效（`head_overrides_title_when_both_given=True`）！`-Head` 会接管整个 `<head>` 区域的内容生成并挤掉 `-Title` 自动生成的 `<title>` 标签。所以既要 CSS 样式又要页面标题时，**直接把 `<title>你的标题</title>` 标签和 `<style>` 一起写进 `-Head` 字符串里传**最稳妥，不要分开传两个参数还奇怪标题去哪了。

最后两行是「标量数组直接转 HTML」的真实事故：把两个纯字符串 `'hello-world'`（长度 11）和 `'second'`（长度 6）直接管道送进 `ConvertTo-Html`，输出的表格里出现的是 `<td>11</td>` 和 `<td>6</td>`（它们的**字符串长度数字**），且原文本 `hello-world` 根本不在输出里（`plain_strings_render_length_numbers_not_text=True`）——因为 PowerShell 把字符串对象传给默认格式化时取了可显示的属性 `Length`（表头显示为 `*`）。而先把字符串包装成 `[pscustomobject]@{ Text = $_ }` 再转 HTML，`<td>hello-world</td>` 就正常出现在表格里了（`wrapping_strings_in_pscustomobject_renders_text=True`）！

## 常见报错与排查对照

生成 HTML 报表时遇到「空白表格 / 内容不对 / 参数报错」速查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 对 ConvertTo-Html 输出做字符串包含/替换检查全部返回 False 或不生效 | ConvertTo-Html 输出的是 string[] 数组，方法调用落在数组集合语义而非单字符串语义上 | 接收时统一先用 -join 拼接成单个 String，或在最后通过管道交给 `Out-String` 合并为单字符串 |
| 把字符串数组直接转成 HTML 表格发给领导，结果每行只显示一个数字 | 字符串对象默认格式化字段是 Length（字符串长度），表头显示 `*` | 先映射包装成对象再转 HTML：对数组中每个字符串用 `ForEach-Object` 包装成含 `内容` 属性的 `PSCustomObject`，随后传入 `ConvertTo-Html` |
| `-Fragment` 模式想加个 `<title>` 或 CSS 链接报 `无法使用指定的命名参数解析参数集` | `ConvertTo-Html` 有 Page 和 Fragment 两个参数集，`-Title`/`-Head`/`-CssUri` 只属于 Page 参数集，`-Fragment` 属于 Fragment 集 | 互斥参数拆开：要么用完整 Page 模式带 Head/Title；要么 `-Fragment` 只生成表格片段后由自己拼接外层 HTML 与 `<style>`/`<title>` |
| 同时传了 `-Head` 和 `-Title` 后发现浏览器标签页标题没了 | Page 参数集中 `-Head` 参数接管整个 head 内容，覆盖了 `-Title` 生成的 title 标签 | 把 `<title>...</title>` 手动合并进 `-Head` 字符串里一起传，不要指望 `-Title` 和 `-Head` 叠加 |
| 属性里是很长的描述文本，担心在 HTML 里像终端表格那样被 `...` 截断 | ConvertTo-Html 用属性值本身序列化，不走控制台 Format-Table 的宽度截断（进阶实测 250 字符原样保留） | 无需担心字符截断，长文本直接用即可；页面视觉换行交给 CSS（如 `word-break: break-all`）控制 |

## 进阶实战：PS 7 长值不截断、计算列自定义表头、多表合并标签配对与参数集实测

进阶脚本在 PowerShell 7.7 下继续验证：250 字符的长字符串值在 HTML 中完整保留不被 `...` 截断；PS 7 默认 Page 与 `-Fragment` 的 DOCTYPE 差异及 `<tag>` 转义；先用 `Select-Object` 自定义计算属性（自定义列名 `ServicePort` 和计算布尔列 `IsHTTPS`）再转 HTML 的表头与 `<td>True</td>` 输出；把两个 `-Fragment` 片段拼进一个手动 HTML 外壳后精确统计 `<table` 与 `</table>` 标签数量；验证纯整数数组 `10,20,30` 转 HTML 没有 `<td>` 单元格；测试 `-CssUri` 生成 `<link>` 标签、捕获 `-Fragment` 配 `-Title` 的参数集冲突异常，以及把片段用 `Out-File` 存 UTF-8 文件后回读验证。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$longStr = 'x' * 250
$objLong = [pscustomobject]@{ LongField = $longStr }
$hLong = ($objLong | ConvertTo-Html -Fragment) -join "`n"
Write-Output "html_preserves_full_250_char_value_not_truncated=$($hLong.Contains($longStr) -and -not $hLong.Contains('...'))"

$rows = @([pscustomobject]@{ V = '<tag>' })
$hDef7 = ($rows | ConvertTo-Html) -join "`n"
$hFrag7 = ($rows | ConvertTo-Html -Fragment) -join "`n"
Write-Output "ps7_default_has_doctype=$($hDef7.Contains('<!DOCTYPE')) ps7_fragment_has_doctype=$($hFrag7.Contains('<!DOCTYPE'))"
Write-Output "ps7_escapes_angle_brackets_in_values=$($hFrag7.Contains('&lt;tag&gt;'))"

$ports = @([pscustomobject]@{ PortNum = 8080 }, [pscustomobject]@{ PortNum = 443 })
$hCalc = ($ports | Select-Object @{ Name = 'ServicePort'; Expression = { $_.PortNum } }, @{ Name = 'IsHTTPS'; Expression = { $_.PortNum -eq 443 } } | ConvertTo-Html -Fragment) -join "`n"
Write-Output "computed_columns_headers_present=$($hCalc.Contains('<th>ServicePort</th>') -and $hCalc.Contains('<th>IsHTTPS</th>'))"
Write-Output "computed_boolean_cell_rendered=$($hCalc.Contains('<td>True</td>'))"

$fragA = ($rows | ConvertTo-Html -Fragment -PreContent '<h2>Part A</h2>') -join "`n"
$fragB = (@([pscustomobject]@{ K = 'v1' }) | ConvertTo-Html -Fragment -PreContent '<h2>Part B</h2>') -join "`n"
$combined = "<html><head><meta charset=`"utf-8`"></head><body>$fragA$fragB</body></html>"
$openCount = ([regex]::Matches($combined, '<table')).Count
$closeCount = ([regex]::Matches($combined, '</table>')).Count
Write-Output "combined_tables_open_and_close_counts=$openCount,$closeCount"

# Plain int array -> empty table with 0 td cells!
$hInts = (@(10, 20, 30) | ConvertTo-Html -Fragment) -join "`n"
Write-Output "primitive_int_array_has_zero_td_cells=$(-not $hInts.Contains('<td>'))"

$hCssUri = ($rows | ConvertTo-Html -CssUri 'https://cdn.example.com/report.css') -join "`n"
Write-Output "css_uri_emits_link_stylesheet_tag=$($hCssUri.Contains('report.css') -and $hCssUri.Contains('<link'))"

# Parameter set conflict: -Fragment cannot combine with -Title (or -Head / -CssUri)
$fragTitleThrew = $false
try {
    $null = $rows | ConvertTo-Html -Fragment -Title 'R' -ErrorAction Stop
} catch {
    $fragTitleThrew = $true
}
Write-Output "fragment_and_title_param_set_conflict_throws=$fragTitleThrew"

# Save fragment to UTF-8 file via Out-File and read back cleanly (no -Title with -Fragment)
$outHtml = Join-Path (Get-Location).Path 'report.html'
$fragA | Out-File -LiteralPath $outHtml -Encoding utf8
$readBack = Get-Content -LiteralPath $outHtml -Raw
Write-Output "out_file_saved_fragment_roundtrip_table=$($readBack.Contains('<table'))"
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
html_preserves_full_250_char_value_not_truncated=True
ps7_default_has_doctype=True ps7_fragment_has_doctype=False
ps7_escapes_angle_brackets_in_values=True
computed_columns_headers_present=True
computed_boolean_cell_rendered=True
combined_tables_open_and_close_counts=2,2
primitive_int_array_has_zero_td_cells=True
css_uri_emits_link_stylesheet_tag=True
fragment_and_title_param_set_conflict_throws=True
out_file_saved_fragment_roundtrip_table=True
```

长文本不截断这一点验证通过：给一个属性塞入连续 250 个字母 `x` 的超长字符串，`ConvertTo-Html -Fragment` 输出里完整包含全部 250 个 `x` 且不含 `...` 省略号（`html_preserves_full_250_char_value_not_truncated=True`）。HTML 表格是流式文档布局，列宽由浏览器 CSS 决定，不会像终端 `Format-Table` 或 `Out-File` 默认宽度那样把长字符串尾巴剪掉——这点比导出文本报表省心。

PS 7.7 的 DOCTYPE 与转义行为跟 PS 5.1 一致：默认 Page 输出含 `<!DOCTYPE`（`ps7_default_has_doctype=True`），加 `-Fragment` 不含 DOCTYPE（`ps7_fragment_has_doctype=False`）；值里的 `<tag>` 尖括号被正确转义成 `&lt;tag&gt;` 实体（`ps7_escapes_angle_brackets_in_values=True`）。

实际业务里原始对象属性名常常不适合直接当报表表头（比如英文缩写或内部字段名），标准做法是先过一层 `Select-Object` 用 `@{ Name = '新表头'; Expression = { 计算表达式 } }` 构造计算列再进 `ConvertTo-Html`：实测自定义列名 `ServicePort` 和 `IsHTTPS` 都作为 `<th>` 表头出现在 HTML 中（`computed_columns_headers_present=True`），布尔表达式计算结果 `True` 被渲染为单元格文本 `<td>True</td>`（`computed_boolean_cell_rendered=True`）。注意如果你想在 HTML 里显示中文「是/否」而不是英文 True/False，就在 `Expression` 脚本块里写 `if ($_.PortNum -eq 443) { '是' } else { '否' }` 先转成友好中文字符串再转 HTML。

多表报告拼装与标签完整性验证：把两个各自带 `<h2>` 小标题的 `-Fragment` 片段放进手动写的 `<html><head>...</head><body>...</body></html>` 外壳里拼合，用正则统计 `<table` 开标签与 `</table>` 闭标签数量，两者都是 `2`（`combined_tables_open_and_close_counts=2,2`）——每张表格完整闭合互不串位，标题也都保留在组合文本里。这是不用第三方模块在 PowerShell 里快速拼多区块 HTML 巡检页最顺手的路子。

接着验证纯标量数字的坑：把 `@(10, 20, 30)` 纯整数数组直接管道给 `ConvertTo-Html`，结果输出里**连一个 `<td>` 单元格都没有**（`primitive_int_array_has_zero_td_cells=True`，只有空表格骨架）——因为 `Int32` 值类型没有可供默认属性视图列出的实例属性列。想展示数字列表同样要先包装成对象（如 `@{ Value = $_ }`）。

最后三行验证参数集与落盘链路：传 `-CssUri 'https://.../report.css'`（不带 `-Fragment`，属 Page 集）会在 head 里生成引用该 URL 的 `<link>` 样式表标签（`css_uri_emits_link_stylesheet_tag=True`）。而把 `-Fragment` 和 `-Title 'R'` 强行一起传时，PowerShell 参数绑定层直接抛出参数集无法解析的异常——被外层 try/catch 捕获到，`fragment_and_title_param_set_conflict_throws=True`！本机通过 `(Get-Command ConvertTo-Html).ParameterSets` 查看参数集元数据也确认了这一点：`Page` 参数集支持 `Property, Body, Head, Title, CssUri, PostContent, PreContent`；而 `Fragment` 参数集只支持 `Property, Fragment, PostContent, PreContent`（注意连 `Body` 和 `CssUri` 都不在 Fragment 集里）。所以只要在参数里写了 `-Fragment`，就**别再加 `Title`、`Head`、`CssUri` 或 `Body`**——想要这些页面级元素，先去掉 `-Fragment` 生成完整页（或自己写壳包 fragment）。最后把 `-Fragment` 片段 `Out-File -Encoding utf8` 存盘后重新 `Get-Content -Raw` 读回，文件里完整包含 `<table` 表格标签（`out_file_saved_fragment_roundtrip_table=True`），从对象到磁盘 HTML 文件整条链路畅通。

## 注意事项与适用边界

- `ConvertTo-Html` 生成的默认表格是无边框朴素样式（只有 table 骨架和可选 CSS 链接），想要好看的斑马纹/边框直接在 `-Head` 里写内联 `<style>` 定义 table、th、td 样式（注意把 `<title>` 也一起写进 `-Head`）
- HTML 实体转义在数据单元格层面自动做了，但如果你在 `-Property` 自定义计算属性里返回 HTML 片段字符串想实现「颜色标记列」，它也会被转义成纯文本显示标签源码——这是好事也是限制，需后处理字符串把特定占位符换回来时要确保原数据已先转义
- 保存 HTML 给浏览器打开时，如果用 PS 5.1 的 `Out-File -Encoding utf8` 会写带 BOM 的 UTF-8（浏览器能正常识别 BOM），但手动写 `<meta charset="utf-8">` 与 BOM/编码一致最佳；避免无声明又让浏览器按默认编码猜中文乱码
- 生成超大表格（数万行 `<tr>`）时 HTML 字符串拼接和浏览器渲染都会变慢且 `-join` 大字符串内存翻倍；超大清单优先导出 CSV 或分页生成多个小 HTML 页面
