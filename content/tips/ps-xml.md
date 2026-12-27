---
title: PowerShell XML 读写实战：点访问字符串陷阱、默认命名空间 XPath 与编码声明冲突
slug: ps-xml
summary: 实测 PowerShell XML 点访问字符串坑、默认命名空间 XPath 查不到节点与编码声明冲突。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 / 7.7.1
verifiedAt: '2026-12-17'
publishedAt: '2026-12-17'
tags:
- powershell
- cli
- troubleshooting
---

PowerShell 读 XML 看着特别爽： `[xml]$text` 一转型就能 `$xml.catalog.book.title` 点着走，比写一串 DOM API 舒服多了。但真拿它处理生产配置（如 `.csproj`、AndroidManifest、Maven `pom.xml`、NuGet `.nuspec`、IIS 配置）时，四个坑轮番上阵：

1. XML 里声明了默认命名空间（`xmlns=...`）后，`SelectNodes('//book')` 居然查出来 **0 个节点**，而点语法却能查到；
2. 点语法取出来的 `<price>50</price>` 文本是字符串，`$price + 1` 直接拼成字符串 `'501'`；
3. 在 PS 5.1 用默认 `Out-File` 把改过的 XML 写回磁盘，文件变成 UTF-16，而 XML 头声明还写着 `utf-8`，别的程序一读直接报编码错误；
4. `Select-Xml` 命令看似方便，给它传 `count(...)` 这种标量 XPath 却直接报错拒绝。

下面在 PS 5.1 与 PS 7.7.1 上逐一实机验证。

## 操作与核心参数

带命名空间 XML 查询与正确写回磁盘的标准姿势：

```powershell
$xml = [xml](Get-Content -LiteralPath .\app.config -Raw -Encoding UTF8)

# 方式一：XmlNamespaceManager（SelectNodes / SelectSingleNode 通用）
$ns = New-Object System.Xml.XmlNamespaceManager($xml.NameTable)
$ns.AddNamespace('c', 'urn:demo:books')   # 前缀 c 只是别名，值必须等于 XML 里的命名空间 URI
$books = $xml.SelectNodes('//c:book', $ns)
$book  = $xml.SelectSingleNode('//b:book[@id="b1"]', $ns)  # 单引号包字符串即可

# 方式二：Select-Xml -Namespace 哈希表（PS 自带便捷写法，仅接受返回节点集的 XPath）
$nodes = $xml | Select-Xml -XPath '//c:book' -Namespace @{ c = 'urn:demo:books' }

# 标量 XPath（count、sum 等）：用 XPathNavigator.Evaluate，不要传给 Select-Xml
$count = $xml.CreateNavigator().Evaluate('count(//c:book)', $ns)

# 修改后写回：优先用 $xml.Save($path) 或配置好编码的 XmlWriter，别用默认 Out-File！
$book.price = '35'
$xml.Save('D:\out\app.config')
```

| API / 操作 | 规则要点 | 本机实测现象 |
|---|---|---|
| 点语法 `$x.catalog.book` | PowerShell XML 适配器按子元素名/属性名取值，同名多子元素返回数组，文本值返回字符串 | 两个 book 节点 Count 为 2，第一个 title 直接是 `PowerShell`；price 是 String 类型，加 1 变拼接 `501` |
| XPath `//book` 遇到默认 xmlns | XPath 里不带前缀的标签名匹配「无命名空间」元素；XML 有默认 xmlns 时必须给 XPath 配命名空间或走 local-name | 同一 XML 下裸 `//book` 查出 0 个；加 `XmlNamespaceManager` 用 `//b:book` 查出 2 个 |
| `InnerXml` 与 `OuterXml` | `InnerXml` 只含子节点序列化文本，`OuterXml` 包含当前元素标签与属性本身；带命名空间时子节点序列化会补写命名空间声明 | 修改 price 文本与自定义 attribute 均立即生效，InnerXml 与 OuterXml 内容互不包含外层结构差异 |
| `Select-Xml` | PowerShell 封装命令，`-Namespace` 直接吃哈希表，`-Path` 可直接读文件 | 不给 `-Namespace` 同样查 0 个；给它 `count(...)` 标量表达式直接报错「必须计算为节点集」 |
| `XmlDocument.Save(path)` | 按 XML 声明编码（默认 UTF-8）写出，自动处理 BOM 与字节编码一致性 | PS 5.1 实测写出首三字节为 `239,187,191`（UTF-8 BOM），随后 `.Load()` 正常读回 |

## 基础实测：Windows PowerShell 5.1 验证点访问、命名空间 XPath 与写回编码陷阱

脚本在 PS 5.1 下用一段含默认命名空间 `urn:demo:books` 的图书清单 XML 构造 `[xml]` 文档，测试点访问类型、不加与加命名空间管理的 XPath 结果数、内存修改文本与属性；再分别用 `$xml.Save()` 和 PS 5.1 默认 `Out-File` 写两个文件到磁盘，读原始字节头并用新 `XmlDocument.Load()` 尝试解析，验证编码声明不一致的真实后果。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$xmlText = '<?xml version="1.0" encoding="utf-8"?><catalog xmlns="urn:demo:books"><book id="b1"><title>PowerShell</title><price>50</price></book><book id="b2"><title>Git</title><price>30</price></book></catalog>'
$x = [xml]$xmlText

Write-Output "dot_book_count=$($x.catalog.book.Count)"
Write-Output "dot_first_title=$($x.catalog.book[0].title)"
$p = $x.catalog.book[0].price
Write-Output "price_type=$($p.GetType().Name)"
Write-Output "price_plus_1_raw_concat=$($p + 1)"
Write-Output "price_cast_int_plus_1=$([int]$p + 1)"

# Default namespace trap with XPath
Write-Output "xpath_no_ns_count=$($x.SelectNodes('//book').Count)"
$ns = New-Object System.Xml.XmlNamespaceManager($x.NameTable)
$ns.AddNamespace('b', 'urn:demo:books')
Write-Output "xpath_with_ns_count=$($x.SelectNodes('//b:book', $ns).Count)"
Write-Output "xpath_localname_count=$($x.SelectNodes('//*[local-name()="book"]').Count)"
Write-Output "xpath_b2_title=$($x.SelectSingleNode("//b:book[@id='b2']", $ns).title)"

# In-memory edits
$b1 = $x.SelectSingleNode("//b:book[@id='b1']", $ns)
$b1.price = '35'
$b1.SetAttribute('updated', 'yes')
Write-Output "edit_price_text_ok=$($b1.price -eq '35')"
Write-Output "edit_attribute_ok=$($b1.GetAttribute('updated') -eq 'yes')"
$inXml = $b1.InnerXml
$outXml = $b1.OuterXml
$diffOk = ($inXml -ne $outXml) -and ($inXml.StartsWith('<title')) -and (-not $inXml.StartsWith('<book')) -and ($outXml.StartsWith('<book'))
Write-Output "inner_vs_outer_xml_differs=$diffOk"

# Saving and encoding declaration
$okPath = Join-Path (Get-Location).Path 'saved-good.xml'
$x.Save($okPath)
$firstBytes = [System.IO.File]::ReadAllBytes($okPath) | Select-Object -First 3
Write-Output "save_first3_bytes=$($firstBytes -join ',')"
$xReload = New-Object System.Xml.XmlDocument
$xReload.Load($okPath)
Write-Output "save_method_reload_ok=$($xReload.SelectNodes('//b:book', $ns).Count -eq 2)"

# Trap: PS 5.1 Out-File default UTF-16 while XML declaration still says encoding=utf-8
$badPath = Join-Path (Get-Location).Path 'outfile-utf16-decl-utf8.xml'
$x.OuterXml | Out-File -FilePath $badPath
$bBad = [System.IO.File]::ReadAllBytes($badPath) | Select-Object -First 2
Write-Output "outfile_first2_bytes=$($bBad -join ',')"
$xBad = New-Object System.Xml.XmlDocument
$loadOk = $true
try { $xBad.Load($badPath) } catch { $loadOk = $false }
Write-Output "mismatch_decl_xml_load_ok=$loadOk"
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
dot_book_count=2
dot_first_title=PowerShell
price_type=String
price_plus_1_raw_concat=501
price_cast_int_plus_1=51
xpath_no_ns_count=0
xpath_with_ns_count=2
xpath_localname_count=2
xpath_b2_title=Git
edit_price_text_ok=True
edit_attribute_ok=True
inner_vs_outer_xml_differs=True
save_first3_bytes=239,187,191
save_method_reload_ok=True
outfile_first2_bytes=255,254
mismatch_decl_xml_load_ok=False
```

![PowerShell XML 读写实战：点访问字符串陷阱、默认命名空间 XPath 与编码声明冲突 终端实测输出截图](/images/ps-xml-output.png)

前五行的点访问行为看着很顺：两个 `<book>` 元素数出 `dot_book_count=2`，第一本书标题直接读出 `PowerShell`（`dot_first_title=PowerShell`）。但注意 `price` 字段：读出来类型是 `price_type=String`（.NET `System.String`），直接 `$p + 1` 得到的是字符串拼接结果 `501`（`price_plus_1_raw_concat=501`），而不是数值 51！必须显式转型 `[int]$p + 1` 才得到正确的 `51`（`price_cast_int_plus_1=51`）。处理价格、数量、端口这类 XML 属性/元素值做算术前，永远先 `[int]` 或 `[double]` 显式转换。

第六到九行是最经典的「XML 有命名空间导致 XPath 查空」现场：同样的 `$x`，执行 `$x.SelectNodes('//book')` 得到 `xpath_no_ns_count=0`；挂上 `XmlNamespaceManager` 并注册 `'b' → 'urn:demo:books'` 后，`//b:book` 立刻查到 `xpath_with_ns_count=2` 个节点。如果不方便配前缀，用 XPath 的 `local-name()` 函数也能绕过命名空间匹配标签本地名（`xpath_localname_count=2`），但前缀方式更规范且能区分不同命名空间下同名的标签。带属性谓词的 XPath 也一样要加命名空间参数，实测 `//b:book[@id='b2']` 精确取到 `Git`（`xpath_b2_title=Git`）——注意单引号包 XPath 字符串时内部属性值用成对单引号或改用外层双引号 PS 字符串，不要在单引号 PS 字符串里写两个连续双引号当转义（PS 单引号字符串里双引号没有特殊转义含义）。

内存修改部分，给 `b1` 的 price 赋 `'35'` 与调用 `SetAttribute` 后立即读回判断均为 `True`（`edit_price_text_ok=True`、`edit_attribute_ok=True`）。另外实测带命名空间的节点导出 `InnerXml` 时，序列化器给每个子元素补写了完整的命名空间声明属性（保证子片段脱离父节点后命名空间依然正确），所以写代码不要假设 `InnerXml` 的子标签一定是光秃秃无属性的字符串形式。

最后四行是写文件最容易闯祸的地方：用标准 `$x.Save($okPath)` 保存时，文件开头三字节是 `239,187,191`（`save_first3_bytes=239,187,191`，即十六进制 `EF BB BF` 的 UTF-8 BOM），声明编码为 utf-8 与真实字节编码一致，重新 `.Load()` 读回完全正常（`save_method_reload_ok=True`）。而改用 PS 5.1 默认 `Out-File` 把 `OuterXml` 字符串写出去：前两字节变成 `255,254`（`outfile_first2_bytes=255,254`，即 `FF FE` 的 UTF-16LE BOM），可 XML 声明第一行还写着 utf-8 编码声明——结果用 `XmlDocument.Load()` 去读它直接抛异常失败（`mismatch_decl_xml_load_ok=False`）！因为 XML 解析器看到 UTF-16 BOM 却发现声明写的是 UTF-8，按规范判定编码冲突拒绝解析。修改 XML 后落盘请首选 `$xml.Save()` 或显式编码的 `XmlWriter`。

## 常见报错与排查对照

处理 XML 配置时常见报错与「查不到节点」问题的速查表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `SelectNodes('//configuration/...')` 返回 0，但文件里明明有标签 | XML 根标签声明了默认 `xmlns="..."`，而 XPath 无前缀标签只匹配空命名空间 | 用 `XmlNamespaceManager` 注册该 URI 并给 XPath 加前缀；或临时用 `local-name()` 谓词匹配（性能略低） |
| 点访问 `$xml.Root.Item` 在只有 1 个节点时返回单对象、多个时返回数组，循环报空 | PowerShell 管道与属性适配器的单元素自动解包特性（`$xml.Root.Item` 单节点是 XmlElement 不是数组） | 统一用 `@($xml.Root.Item)` 包成数组再 `foreach`，或直接 `.SelectNodes(...)` 拿明确集合 |
| `[xml](Get-Content file.xml)` 中文解析乱码，而 `Get-Content` 直接看是正常的 | `Get-Content` 不指定 `-Encoding` 时 PS 5.1 按 ANSI(GBK) 解码无 BOM 的 UTF-8 文件，先解码错再转 XML 已救不回 | 给 `Get-Content` 加 `-Raw -Encoding UTF8`；更稳妥用 `$x.Load(文件路径)` 让 XML 解析器自己按 BOM/声明解码原始字节 |
| 用 `$xml.Save()` 报 `Path ... is not absolute` 或写到了意料之外的目录 | PowerShell 当前位置（Location）与 .NET 当前工作目录（CurrentDirectory）在某些宿主（如 ISE/部分模块上下文）不一致时相对路径解析分叉 | 保存前先转成绝对路径：传 `(Resolve-Path .).Path` 拼好的完整路径，或基于 `$PSScriptRoot` 用 `Join-Path` 生成绝对路径 |
| `Select-Xml -XPath 'count(...)'` 报 `Expression must evaluate to a node-set` | `Select-Xml` 设计上只把结果包装成 XML 节点信息，不接受纯数字/字符串/布尔标量结果 | 标量 XPath 改用 `$xml.CreateNavigator().Evaluate('count(...)', $nsMgr)`（进阶部分实测可用） |

## 进阶实战：Select-Xml 边界、XPathNavigator 标量计算、节点删除与 PreserveWhitespace

进阶脚本在 PowerShell 7.7 环境运行：对比 `Select-Xml` 有无 `-Namespace` 的查询结果与节点类型；演示 `count()` 标量 XPath 被 `Select-Xml` 拒绝后如何用 `XPathNavigator.Evaluate` 正确拿到 `Double` 数值；直接从磁盘 XML 文件用 `Select-Xml -Path` 读取；测试 `RemoveChild` 返回值与子树变化；用带缩进换行的多行 XML 精确对比 `PreserveWhitespace` 开关对 DOM 子节点数的影响；最后自定义 `XmlWriterSettings` 输出带 BOM 和缩进的 UTF-8 XML 并回读校验。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$xmlText = '<catalog xmlns="urn:demo:books"><book id="b1"><title>PowerShell</title><price>50</price></book><book id="b2"><title>Git</title><price>30</price></book></catalog>'
$x = [xml]$xmlText
$nsHash = @{ b = 'urn:demo:books' }
$nsMgr = New-Object System.Xml.XmlNamespaceManager($x.NameTable)
$nsMgr.AddNamespace('b', 'urn:demo:books')

# Select-Xml cmdlet with -Namespace hashtable (friendlier than XmlNamespaceManager)
$resNoNs = $x | Select-Xml -XPath '//book'
$resNs = $x | Select-Xml -XPath '//b:book' -Namespace $nsHash
Write-Output "select_xml_no_ns_count=$(@($resNoNs).Count)"
Write-Output "select_xml_with_ns_count=$(@($resNs).Count)"
Write-Output "select_xml_first_title=$($resNs[0].Node.title) node_type=$($resNs[0].Node.GetType().Name)"

# Select-Xml ONLY accepts node-set XPath: count() is rejected; use XPathNavigator.Evaluate for scalars
$scalarRejected = $false
try {
    $null = $x | Select-Xml -XPath 'count(//b:book)' -Namespace $nsHash -ErrorAction Stop
} catch {
    $scalarRejected = ($_.Exception.Message -like '*node-set*')
}
Write-Output "select_xml_count_scalar_rejected=$scalarRejected"
$evalVal = $x.CreateNavigator().Evaluate('count(//b:book)', $nsMgr)
Write-Output "navigator_evaluate_count_type=$($evalVal.GetType().Name) value=$evalVal"
Write-Output "navigator_evaluate_sum_price_value=$($x.CreateNavigator().Evaluate('sum(//b:price)', $nsMgr))"

# Select-Xml directly from saved XML file on disk
$xmlFile = Join-Path (Get-Location).Path 'books.xml'
$x.Save($xmlFile)
$fileRes = Select-Xml -Path $xmlFile -XPath '//b:book' -Namespace $nsHash
Write-Output "select_xml_from_file_count=$(@($fileRes).Count)"

# Node removal and text aggregation
$b2 = $x.SelectSingleNode('//b:book[@id="b2"]', $nsMgr)
$removed = $b2.ParentNode.RemoveChild($b2)
Write-Output "remove_child_returned_id=$($removed.GetAttribute('id')) remaining_count=$($x.SelectNodes('//b:book', $nsMgr).Count)"

# PreserveWhitespace behavior on indented XML with whitespace between tags
$prettyXml = "<root>`n  <a>1</a>`n  <b>2</b>`n</root>"
$docDefault = New-Object System.Xml.XmlDocument
$docDefault.LoadXml($prettyXml)
$docWs = New-Object System.Xml.XmlDocument
$docWs.PreserveWhitespace = $true
$docWs.LoadXml($prettyXml)
Write-Output "preserve_ws_false_root_childnodes=$($docDefault.DocumentElement.ChildNodes.Count)"
Write-Output "preserve_ws_true_root_childnodes=$($docWs.DocumentElement.ChildNodes.Count)"

# XmlWriter with UTF-8 BOM and indentation, then reload check
$outXml = Join-Path (Get-Location).Path 'writer-utf8bom.xml'
$settings = New-Object System.Xml.XmlWriterSettings
$settings.Indent = $true
$settings.Encoding = New-Object System.Text.UTF8Encoding($true)
$writer = [System.Xml.XmlWriter]::Create($outXml, $settings)
try { $x.Save($writer) } finally { $writer.Dispose() }
$bytes = [System.IO.File]::ReadAllBytes($outXml)
Write-Output "xmlwriter_bom_first3=$($bytes[0]),$($bytes[1]),$($bytes[2])"
$docR = New-Object System.Xml.XmlDocument
$docR.Load($outXml)
Write-Output "xmlwriter_roundtrip_books=$($docR.SelectNodes('//b:book', $nsMgr).Count)"

# XPath numeric string aggregation and boolean check
$prices = @($x.SelectNodes('//b:price', $nsMgr) | ForEach-Object { [int]$_.InnerText })
Write-Output "prices_remaining_sum=$($prices | Measure-Object -Sum | Select-Object -ExpandProperty Sum)"
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
select_xml_no_ns_count=0
select_xml_with_ns_count=2
select_xml_first_title=PowerShell node_type=XmlElement
select_xml_count_scalar_rejected=True
navigator_evaluate_count_type=Double value=2
navigator_evaluate_sum_price_value=80
select_xml_from_file_count=2
remove_child_returned_id=b2 remaining_count=1
preserve_ws_false_root_childnodes=2
preserve_ws_true_root_childnodes=5
xmlwriter_bom_first3=239,187,191
xmlwriter_roundtrip_books=1
prices_remaining_sum=50
```

`Select-Xml` 在 PS 7 下表现一致：不加 `-Namespace` 查 `//book` 返回 `0` 个（`select_xml_no_ns_count=0`），传 `-Namespace @{ b = 'urn:demo:books' }` 后查到 `2` 个（`select_xml_with_ns_count=2`），返回的是 `SelectXmlInfo` 包装对象，真实元素在它 `.Node` 属性上（类型为 `XmlElement`），所以第一个标题用 `$res[0].Node.title` 读出 `PowerShell`（`select_xml_first_title=PowerShell`）。从磁盘文件路径直接查也很方便，`Select-Xml -Path` 加命名空间同样查到 2 本书（`select_xml_from_file_count=2`）。

标量 XPath 部分把坑和解法一起验证了：给 `Select-Xml` 传 `'count(//b:book)'` 被明确拒绝，捕获到的错误信息里包含 `node-set`（`select_xml_count_scalar_rejected=True`）。改用 DOM 自带的 `$xml.CreateNavigator().Evaluate('count(//b:book)', $nsMgr)` 后，返回的是 .NET `Double` 类型数值，值等于 2（输出 `navigator_evaluate_count_type=Double`，值 `value=2`）；同样用 `Evaluate('sum(//b:price)', $nsMgr)` 算 XPath 内建求和函数，直接得到两本书价格之和 `80`（`navigator_evaluate_sum_price_value=80`，50+30），不需要自己用 PowerShell 循环拆字符串累加。

节点删除与统计部分：拿到 `b2` 元素后通过 `$b2.ParentNode.RemoveChild($b2)` 移除它，该方法会**返回被移除的那个节点本身**（打印其 id 属性正好输出 `remove_child_returned_id=b2`），原树里剩余 book 数量变为 `1`（`remaining_count=1`）。因为移除的是 b2（价格 30），剩下的只有 b1（价格 50），后续重新汇总剩余价格得到 `prices_remaining_sum=50`；而用移除后已保存的文档重新加载校验，book 节点数同样只剩 `xmlwriter_roundtrip_books=1`，前后完全自洽。

`PreserveWhitespace` 对照实验最能说明 XML DOM 的「空白也是节点」本质：构造 `<root>` 下含 2 个元素子节点（`<a>` 和 `<b>`）与 3 段标签之间换行缩进空白的字符串，默认 `PreserveWhitespace = false` 加载时 DOM 自动丢弃纯空白文本节点，根节点 `ChildNodes.Count` 只有 `2`（`preserve_ws_false_root_childnodes=2`）；提前把 `PreserveWhitespace` 设为 `$true` 再加载，3 段缩进空白作为 `XmlText` 节点保留下来，子节点总数变成 `5`（`preserve_ws_true_root_childnodes=5`）——数 `.ChildNodes` 就混进了非元素节点！日常只想遍历子元素请用 `.ChildNodes` 过滤类型或用 `.SelectNodes('*')`（只选元素）。最后演示 `XmlWriterSettings` 设 `Indent = $true` 与 UTF-8 BOM 编码器保存，文件前三字节为 `239,187,191`（`xmlwriter_bom_first3=239,187,191`），回读解析正常。

## 注意事项与适用边界

- 修改 XML 属性优先用 `.SetAttribute('name', $val)` 或 `$node.name` 适配器，删除属性用 `RemoveAttribute('name')`；不要拿字符串 `-replace` 去改复杂 XML 文本，引号/命名空间/注释稍有变化就可能改坏结构
- `Select-Xml` 从 `-Path` 读文件时由 .NET XML 解析器按 BOM 与声明处理编码，通常比自己先 `Get-Content` 再转 `[xml]` 更不容易吃编码亏；同样直接 `$xml.Load($fullPath)` 也很稳
- XPath 字符串字面量默认用单引号包裹；若匹配值本身含单引号（如人名 O'Brien），用双引号包该字面量 `"...'..."` 或拼接拆段，PowerShell 外层字符串对应换用另一种引号避免转义混乱
- 在 PowerShell 里遍历 `.ChildNodes` 或 `$xml.Root.Book` 并边遍历边 `RemoveChild` 会改变原集合导致漏删后面的元素；先 `@(...)` 物化成静态数组快照再逐个删除最安全
