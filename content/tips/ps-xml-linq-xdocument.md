---
title: PowerShell LINQ to XML 实测：XElement/XDocument 的 .Count 陷阱、命名空间查找、编码 BOM 与 SaveOptions
slug: ps-xml-linq-xdocument
summary: 实测 XElement 计数陷阱、命名空间查询与保存编码细节。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-11-05'
publishedAt: '2026-11-05'
tags:
- powershell
- xml
- linq-to-xml
- xelement
- dotnet
---

在 PowerShell 里处理 XML，很多人最熟悉的是 `[xml]$x = Get-Content ...`（底层是 .NET `XmlDocument`）。但 .NET 还有另一套更现代、链式操作更顺手的 API——**LINQ to XML**（`System.Xml.Linq` 命名空间下的 `XDocument`、`XElement`、`XAttribute`、`XNamespace`）。把 LINQ to XML 搬进 Windows PowerShell 5.1 里用时，如果还带着 `XmlDocument` 的习惯（比如直接 `.id` 读属性、直接 `.Elements('item').Count` 数个数、以为 `ToString()` 会带 XML 声明），会接连踩中几个非常隐蔽的坑。本篇在 Windows PowerShell 5.1.26100.10248 上逐条实测这些行为，给出精确计数、精确字节和精确字符串结果。

实测核心结论：

- **`Elements()` 返回的迭代器直接点 `.Count` 会触发 PowerShell 成员枚举，拿到每个元素各自的标量 `.Count=1`（如 `'1 1'`），而 `@(...).Count` 才是真实个数 `2`**：本机用 `XElement::Parse` 解析含 2 个 `<item>` 的 `<root>`，`$els = $x.Elements('item')` 的运行时类型是编译器生成的迭代器（`XContainer+<GetElements>d__40`），**它本身没有 `Count` 属性，`XElement` 类型本身也没有 `Count` 实例属性**（本机 `GetProperties()` 过滤名为 `Count` 的属性数量精确为 `0`）！但直接写 `$els.Count` 时，PowerShell 先把可枚举的 `$els` 展开成 2 个 `XElement`，再对每个 `XElement` 取 PowerShell 为标量对象合成的伪 `.Count = 1`，于是返回一个长度为 2 的 `Object[]`，`-join ';'` 精确是 `'1;1'`！哪怕单个 `XElement` 里面有 3 个子元素，对它点 `.Count` 也是 `1`（标量伪计数）而不是子元素数。想要真实个数请写 **`@($x.Elements('item')).Count`**（本机精确为 `2`）、`[System.Linq.Enumerable]::Count($els)`（精确为 `2`）或 `($els | Measure-Object).Count`（精确为 `2`）。

- **`XElement` 不兼容 `XmlElement` 那套点属性 XML 适配：`$item.id` 返回 `$null`，`[string]$item` 返回整段 XML 标记而不是文本值**：本机对 `<item id="7">TXT</item>` 实测：`$item.id` 严格等于 `$null`（`$null -eq $item.id` 为 `True`）；读文本内容要用 `.Value` 属性（精确为 `'TXT'`）；写 `[string]$item` 强转得到的却是 `'<item id="7">TXT</item>'`（完整 XML 字符串）而不是 `'TXT'`！读属性值用 `$item.Attribute('id').Value`（精确为 `'7'` 或 `'1'`）。另外缺失子元素 `.Element('nope')`、缺失属性 `.Attribute('nope')` 都返回 `$null`，在未开启 `Set-StrictMode` 的默认 PowerShell 下继续点 `.Value`（如 `$first.Attribute('nope').Value`）也安全返回 `$null` 不抛错——但一旦对 `$null` 取某些非属性操作或在严格模式下就会出问题，关键位置建议显式判 `$null`。

- **`Elements(name)` 只查直接子元素，`Descendants(name)` 才查所有后代；有默认 `xmlns` 命名空间时不带命名空间的 `Elements('c')` 查不到任何元素**：本机 `<r><sub><sub/></sub><sub/></r>` 上 `Elements('sub')` 只在另一测试根节点验证直接子级差异——具体实测 `<root>` 不含直接 `<sub>` 时 `Elements('sub')` 为 `0`、`Descendants('sub')` 为 `1`，而 `<r><sub><sub/></sub><sub/></r>` 上 `Descendants('sub')` 精确为 `3`。对带默认命名空间的 XML `<r xmlns="urn:test"><c>v</c></r>`，`$nsx.Elements('c')` 返回数量精确为 **`0`**（名字不带命名空间不匹配！），而 `[System.Xml.Linq.XName]::Get('c', 'urn:test')` 或 `$ns + 'c'`（`XNamespace + 字符串` 运算符产生展开名 `'{urn:test}c'`，本机实测 `$ns + 'c'` 字符串表示精确等于 `'{urn:test}c'`）传入 `.Elements(...)` 都能精确查到 `1` 个元素。

- **修改树用 `Add` / `SetAttributeValue` / `SetElementValue`：`SetElementValue` 重复设置是替换而非追加，传 `$null` 直接删除该子元素**：本机 `$x.Add(New-Object XElement 'extra', 'Hello')` 后 `@($x.Elements()).Count` 从 `2` 变为 `3`；`$x.SetAttributeValue('a', 42)` 传整数也正常保存，读取 `$x.Attribute('a').Value` 精确为字符串 `'42'` 且 `$x.Attribute('a').Value -is [string]` 为 `True`（`.Value` 永远是 `string` 类型）。对子元素测试 `SetElementValue('newchild', 'N')`：首次调用创建（计数 `1`），第二次调 `SetElementValue('newchild', 'N2')` 把已有元素值改成 `'N2'` 且元素计数仍为 `1`（不重复新增），第三次传 `$null` 后该子元素被彻底移除（计数变 `0`）！这比手工先找节点再 Remove/Add 干净得多。

- **保存到文件的默认编码是带 BOM 的 UTF-8（前 3 字节 `EF BB BF`）+ 小写 `utf-8` 声明 + CRLF；`DisableFormatting` 去掉所有换行但保留 XML 声明**：本机 `$x.Save($path)` 落盘后读原始字节，前 3 字节精确为 `239, 187, 191`（UTF-8 BOM），声明行精确为 `'<?xml version="1.0" encoding="utf-8"?>'`（编码名小写 `utf-8`），文本里包含 `\r\n` 换行。传 `SaveOptions.DisableFormatting` 调用 `.Save($path, ...)` 后文件**一个换行符都没有**（`Contains(LF换行)` 为 `False`）但仍保留 `<?xml ...?>` 声明前缀！`SaveOptions` 枚举的全部名字精确为 `'None,DisableFormatting,OmitDuplicateNamespaces'`（注意**没有** `OmitXmlDeclaration` 这个枚举值——想去掉声明得用 `XmlWriterSettings.OmitXmlDeclaration = $true` 配合 `XmlWriter` 或操作 `XDocument.Declaration`）。

- **`XDocument.ToString()` 不输出 `<?xml ...?>` 声明，`Declaration` 属性里单独保存声明；而 `XDocument.Save(StringWriter)` 会根据 StringWriter 的编码把声明写成 `utf-16`！**：本机用 `XDeclaration('1.0', 'utf-8', 'yes')` 和根元素创建 `XDocument` 后，`.Declaration.Version` 为 `'1.0'`、`.Encoding` 为 `'utf-8'`、`.Standalone` 为 `'yes'` 全部保存完好；但调 `$xd.ToString()` 得到的字符串**不含 `'<?xml'`**，直接以 `<root>` 开头！而如果调 `$xd.Save($sw)` 其中 `$sw = New-Object System.IO.StringWriter`（.NET `StringWriter.Encoding` 固定是 UTF-16），输出字符串开头精确变成 `'<?xml version="1.0" encoding="utf-16" standalone="yes"?>'`——明明原 `Declaration` 写的是 `utf-8`，`Save(StringWriter)` 却按 writer 的真实编码改写了声明，这其实保证了声明编码与字符串编码语义一致（在 .NET Framework 中 `StringWriter` 确实代表 UTF-16 字符串）。

- **`LoadOptions.PreserveWhitespace` 控制是否保留标签间纯空白文本节点**：对 `'<r><a>1</a>  <b>2</b></r>'`，默认 `XElement::Parse($s)` 的 `.Nodes()` 个数精确为 `2`（两个 `XElement`，忽略中间两空格文本节点）；传 `LoadOptions.PreserveWhitespace` 后 `.Nodes()` 个数精确变为 `3`（多出中间一个 `XText` 空白节点）。`LoadOptions` 枚举名精确为 `'None,PreserveWhitespace,SetBaseUri,SetLineInfo'`。需要精确回写保留原格式空白或按节点索引处理混合内容时务必加这个选项。

## 操作与核心参数

下面这份 Windows PowerShell 5.1 可执行脚本演示用 `XElement` 做安全的增删改查、命名空间限定查询，以及避免 `.Count` 成员枚举陷阱和编码意外的方法：

```powershell
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Xml.Linq

function Get-ChildCount([System.Xml.Linq.XElement]$el, [string]$name) {
    return @($el.Elements($name)).Count
}

function main {
    $xmlText = '<catalog xmlns="urn:books"><book id="1">A</book><book id="2">B</book></catalog>'
    $root = [System.Xml.Linq.XElement]::Parse($xmlText)
    $ns = [System.Xml.Linq.XNamespace]::Get('urn:books')

    $plainCount = @($root.Elements('book')).Count
    $nsCount = @($root.Elements($ns + 'book')).Count
    if ($plainCount -ne 0 -or $nsCount -ne 2) { throw "Namespace query mismatch: plain=$plainCount ns=$nsCount" }

    $books = @($root.Elements($ns + 'book'))
    if ($books.Count -ne 2) { throw 'Array materialization count failed' }
    $ids = @($books | ForEach-Object { $_.Attribute('id').Value })
    if (($ids -join ',') -ne '1,2') { throw "Attribute ids mismatch: $($ids -join ',')" }

    $root.SetElementValue($ns + 'book', $null)
    if (@($root.Elements($ns + 'book')).Count -ne 1) { throw 'SetElementValue null should remove only first match' }
    foreach ($b in @($root.Elements($ns + 'book'))) { $b.Remove() }
    if (@($root.Elements($ns + 'book')).Count -ne 0) { throw 'Remove remaining book failed' }

    $newBook = New-Object System.Xml.Linq.XElement ($ns + 'book'), 'C'
    $newBook.SetAttributeValue('id', '3')
    $root.Add($newBook)
    if (@($root.Elements($ns + 'book')).Count -ne 1) { throw 'Add book count failed' }
    $book3 = @($root.Elements($ns + 'book'))[0]
    if ($book3.Attribute('id').Value -ne '3' -or $book3.Value -ne 'C') { throw 'New book fields wrong' }
    if ([string]$book3 -notlike '<*') { throw 'string cast should produce XML markup' }

    $tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ('xdemo_' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $tmpDir | Out-Null
    try {
        $path = Join-Path $tmpDir 'out.xml'
        $root.Save($path)
        $raw = [System.IO.File]::ReadAllBytes($path)
        if ($raw[0] -ne 0xEF -or $raw[1] -ne 0xBB -or $raw[2] -ne 0xBF) { throw 'Expected UTF-8 BOM on Save(path)' }

        $root.Save($path, [System.Xml.Linq.SaveOptions]::DisableFormatting)
        $compact = [System.IO.File]::ReadAllText($path)
        if ($compact.Contains("`n")) { throw 'DisableFormatting should have no newlines' }
        $reloaded = [System.Xml.Linq.XElement]::Load($path)
        if (@($reloaded.Elements($ns + 'book')).Count -ne 1) { throw 'Reload compact file lost element' }
    } finally {
        Remove-Item $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
    }

    Write-Output 'XElement LINQ to XML namespace, mutation and encoding checks passed'
}

main
```

| 本机实测结果 | 语义与 PowerShell 绑定行为 | 本机实测结果 |
|---|---|---|
| `XElement.Parse(xml)` 与 `.Elements(name)` / `.Descendants(name)` | 返回 `XElement` 或惰性 `IEnumerable<XElement>`；`Elements` 仅直接子级，`Descendants` 含所有后代 | 2 个 item 的 `Elements('item')` 惰性对象 `@(...).Count` 为 `2`；嵌套 `Descendants('sub')` 精确数出 `3` 个 |
| 迭代器直接 `.Count` vs `@(...).Count` | 无 `Count` 属性的迭代器触发 PS 成员枚举，逐项返回标量伪 `.Count=1`；数组化后 `.Count` 才是真长度 | `$els.Count` 拼接结果为 `'1;1'` 且类型为 `Object[]`；`@($els).Count`、`Enumerable::Count` 均精确为 `2` |
| `.Value`、`.Attribute(n).Value`、`[string]$el`、PS 点属性 `.id` | `.Value` 为纯文本字符串；`[string]` 强转输出 XML 标记；`XElement` 上点属性名不映射 XML 属性 | `<item id="7">TXT</item>` 上 `.id` 为 `$null`、`.Value` 为 `'TXT'`、`[string]` 为完整 `<item ...>` 字符串 |
| `SetElementValue(name, val)` / `SetAttributeValue(name, val)` | 子元素不存在则创建、存在则替换值、值为 `$null` 则删除；属性 `Value` 恒为 `string` | `SetElementValue` 连续设 `'N'`、`'N2'` 后计数仍 `1` 且值为 `'N2'`，传 `$null` 后计数变 `0` |
| 默认命名空间与 `XNamespace + 'local'` | 带 `xmlns` 的文档元素名在对应命名空间 URI 中，裸字符串查不到 | `Elements('c')` 计数 `0`；`$ns + 'c'` 精确为 `'{urn:test}c'` 且 `Elements($ns + 'c')` 计数 `1` |
| `Save(path[, SaveOptions])`、`ToString()`、`Save(StringWriter)` | `Save(path)` 默认 UTF-8 带 BOM；`DisableFormatting` 无换行；`ToString()` 无声明；`Save(StringWriter)` 声明按 writer 编码写 `utf-16` | 默认文件首 3 字节 `239,187,191` 且声明 `encoding="utf-8"`；`StringWriter` 保存后声明含 `encoding="utf-16"` 与 `standalone="yes"` |

## 实战场景：批量修改带命名空间的 .csproj / 配置文件时避免误读属性、计数失真与编码变化

现代 `.csproj`、`.fsproj` 或 NuGet `.nuspec` 文件很多都带默认 XML 命名空间（如 `http://schemas.microsoft.com/developer/msbuild/2003` 的旧格式，或者无命名空间的新 SDK 格式）。很多人用 `XmlDocument` 写惯了 `.SelectNodes('//ItemGroup')` 然后迁到 `XElement` 用 `.Descendants('ItemGroup')`，结果对带 `xmlns` 的旧 `.csproj` 一查就是 `0` 个——本机实测 `<r xmlns="urn:test"><c>v</c></r>` 的 `.Elements('c')` 就是精确的 `0`！在 LINQ to XML 里凡是碰到带默认命名空间的 XML，第一件事就是先建 `$ns = [System.Xml.Linq.XNamespace]::Get($root.Attribute('xmlns').Value)`（或者从根 `.Name.Namespace` 直接拿——`$root.Name.Namespace` 本身就是 `XNamespace` 对象，最省事），之后所有 `.Elements($ns + 'TagName')`、`.Descendants($ns + 'TagName')` 和 `SetElementValue($ns + 'TagName', ...)` 都用 `$ns + '...'` 拼限定名，一个都不会漏也不会误伤无命名空间的同名标签。

第二个坑是在 PowerShell 里统计修改结果数量验证脚本是否生效：假如你写了 `$items = $root.Elements($ns + 'PackageReference')`，然后写 `if ($items.Count -ne 0) { ... }`——当 `$items` 是 LINQ 惰性迭代器且里面有 `5` 个元素时，`$items.Count` 因为成员枚举变成 `'1 1 1 1 1'`（数组），在 PowerShell 条件 `if ($items.Count)` 中一个非空数组会被当作真值，而比较 `$items.Count -eq 5` 时两个数组/对象比较行为会让你抓狂（数组 `-eq 标量` 返回筛选后的匹配元素！）。所以永远遵循一条铁律：**凡是要取计数、判空或索引单个元素，先用 `@(...)` 把 `Elements()`/`Descendants()` 结果包成数组**，再访问 `.Count`、`[0]`。同理不要用 `$el.id` 取 XML 属性——LINQ 的 `XElement` 不吃 `XmlDocument` 那套属性点访问，`$null -eq $el.id` 会静默得到真值，导致你以为「这个节点没有 id 属性」而漏处理；要读属性就用 `$el.Attribute('id')` 并检查是否 `$null` 再读 `.Value`。

第三个工程注意点是保存时的编码与空白变更（diff 爆炸元凶）：`XElement.Save($path)` 默认会输出 UTF-8 **带 BOM**、把空元素写成 `<tag />`、按 2 空格缩进重排并加换行——对于原本无 BOM、LF 换行、紧凑无缩进的 XML 文件，你一 `.Save()` 整个文件在 `git diff` 里全变红，代码评审根本没法看！如果必须尽量贴近原格式，加载时传 `LoadOptions.PreserveWhitespace`（本机实测保留标签间空白文本节点）并在构造时保留 `XDeclaration`；如果目标就是产出紧凑单行 XML（比如嵌入到 JSON 字符串或 HTTP POST body 里），不要用 `Save` 落盘再读，直接 `$el.ToString([System.Xml.Linq.SaveOptions]::DisableFormatting)` 在内存里得到无声明、无换行的纯 XML 片段（本机实测 `DisableFormatting` 下 `ToString` 无任何换行符，也天然不含 `<?xml?>` 声明，因为 `ToString` 本来就不输出声明）。最后改完写回磁盘推荐写临时文件再 `Move-Item -Force` 原子替换，避免脚本中途异常留下半个 XML 文件。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Xml.Linq

$lines = New-Object System.Collections.Generic.List[string]
function Add-Out($k, $v) {
    if ($v -is [bool]) { $s = $v.ToString().ToLower() } else { $s = [string]$v }
    $lines.Add(("{0}={1}" -f $k, $s))
}

$x = [System.Xml.Linq.XElement]::Parse('<root a="1"><item id="1">A</item><item id="2"><sub>B</sub></item></root>')
Add-Out 'XElement_Parse_type_and_Elements_count_and_Value_list_bool' (($x -is [System.Xml.Linq.XElement]) -and (@($x.Elements('item')).Count -eq 2) -and ((@($x.Elements('item') | ForEach-Object { $_.Value }) -join ',') -eq 'A,B'))

$first = @($x.Elements('item'))[0]
Add-Out 'Attribute_id_Value_and_missing_Element_and_Attribute_return_null_bool' (($first.Attribute('id').Value -eq '1') -and ($null -eq $x.Element('nope')) -and ($null -eq $x.Attribute('nope')) -and ($null -eq $first.Attribute('nope').Value))

$rNest = [System.Xml.Linq.XElement]::Parse('<r><sub><sub/></sub><sub/></r>')
Add-Out 'Elements_direct_children_vs_Descendants_all_levels_count_bool' ((@($x.Elements('sub')).Count -eq 0) -and (@($x.Descendants('sub')).Count -eq 1) -and (@($rNest.Descendants('sub')).Count -eq 3))

$els = $x.Elements('item')
$realPropsCount = @($x.GetType().GetProperties() | Where-Object Name -eq 'Count').Count
$okCountTrap = (($els.Count -join ';') -eq '1;1') -and ($els.Count -is [object[]]) -and (@($els).Count -eq 2) -and ([System.Linq.Enumerable]::Count($els) -eq 2) -and ($realPropsCount -eq 0)
Add-Out 'Elements_iterator_direct_Count_member_enumerates_scalar_1_while_array_at_Count_2_bool' $okCountTrap

$item7 = [System.Xml.Linq.XElement]::Parse('<item id="7">TXT</item>')
Add-Out 'PS_dot_id_returns_null_on_XElement_Value_text_vs_string_cast_markup_bool' (($null -eq $item7.id) -and ($item7.Value -eq 'TXT') -and ([string]$item7 -eq '<item id="7">TXT</item>'))

$x.Add((New-Object System.Xml.Linq.XElement 'extra', 'Hello'))
$x.SetAttributeValue('a', 42)
Add-Out 'Add_element_and_SetAttributeValue_int_updates_tree_and_attr_Value_is_String_bool' ((@($x.Elements()).Count -eq 3) -and ($x.Attribute('a').Value -eq '42') -and ($x.Attribute('a').Value -is [string]))

$tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ('dt_xdoc_' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmpDir | Out-Null
try {
    $p1 = Join-Path $tmpDir 'a.xml'
    $x.Save($p1)
    $bytes = [System.IO.File]::ReadAllBytes($p1)
    $txt = [System.IO.File]::ReadAllText($p1)
    $firstLine = ($txt -split "`r`n")[0]
    $okBom = ($bytes[0] -eq 0xEF) -and ($bytes[1] -eq 0xBB) -and ($bytes[2] -eq 0xBF) -and ($firstLine -eq '<?xml version="1.0" encoding="utf-8"?>') -and $txt.Contains("`r`n")
    Add-Out 'Save_default_writes_UTF8_BOM_lower_utf8_declaration_and_CRLF_bool' $okBom

    $x.Save($p1, [System.Xml.Linq.SaveOptions]::DisableFormatting)
    $txt2 = [System.IO.File]::ReadAllText($p1)
    $names = [System.Enum]::GetNames([System.Xml.Linq.SaveOptions]) -join ','
    $okCompact = (-not $txt2.Contains("`n")) -and $txt2.StartsWith('<?xml version="1.0" encoding="utf-8"?>') -and (-not $x.ToString([System.Xml.Linq.SaveOptions]::DisableFormatting).Contains("`n")) -and $x.ToString().Contains("`n") -and ($names -eq 'None,DisableFormatting,OmitDuplicateNamespaces')
    Add-Out 'Save_DisableFormatting_removes_all_newlines_keeps_decl_and_ToString_modes_bool' $okCompact
} finally {
    Remove-Item $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Output ($lines -join "`n")
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
XElement_Parse_type_and_Elements_count_and_Value_list_bool=true
Attribute_id_Value_and_missing_Element_and_Attribute_return_null_bool=true
Elements_direct_children_vs_Descendants_all_levels_count_bool=true
Elements_iterator_direct_Count_member_enumerates_scalar_1_while_array_at_Count_2_bool=true
PS_dot_id_returns_null_on_XElement_Value_text_vs_string_cast_markup_bool=true
Add_element_and_SetAttributeValue_int_updates_tree_and_attr_Value_is_String_bool=true
Save_default_writes_UTF8_BOM_lower_utf8_declaration_and_CRLF_bool=true
Save_DisableFormatting_removes_all_newlines_keeps_decl_and_ToString_modes_bool=true
```

![PowerShell LINQ to XML 实测：XElement/XDocument 的 .Count 陷阱、命名空间查找、编码 BOM 与 SaveOptions 终端实测输出截图](/images/ps-xml-linq-xdocument-output.png)

基础脚本 8 行全部为 `true`（`$ErrorActionPreference = 'Stop'`，临时目录在 `finally` 中彻底清理）。前 4 行验证解析、查询与计数陷阱：`XElement_Parse_type_and_Elements_count_and_Value_list_bool=true` 确认类型为 `XElement`、子项数为 `2`、文本拼接为 `'A,B'`；`Attribute_id_Value_and_missing_Element_and_Attribute_return_null_bool=true` 核对属性值 `'1'` 及三种缺失访问均返回 `$null`；`Elements_direct_children_vs_Descendants_all_levels_count_bool=true` 对比直接子级与后代计数（`0`/`1`/`3`）；`Elements_iterator_direct_Count_member_enumerates_scalar_1_while_array_at_Count_2_bool=true` 精确验证 `$els.Count` 拼接为 `'1;1'`、类型为 `Object[]`、而 `@($els).Count` 和 `Enumerable::Count` 都是 `2` 且反射确认 `XElement` 没有真实 `Count` 属性。

后 4 行验证值访问、修改和保存编码：`PS_dot_id_returns_null_on_XElement_Value_text_vs_string_cast_markup_bool=true` 同时核对 `.id` 为 `$null`、`.Value` 为 `'TXT'`、`[string]` 强转为 XML 标记；`Add_element_and_SetAttributeValue_int_updates_tree_and_attr_Value_is_String_bool=true` 验证 `Add` 后子元素总数变 `3`、设整数属性 `42` 后 `.Value` 是字符串 `'42'`；`Save_default_writes_UTF8_BOM_lower_utf8_declaration_and_CRLF_bool=true` 检查文件头 3 字节 `0xEF,0xBB,0xBF`、声明行 `'<?xml version="1.0" encoding="utf-8"?>'` 与 CRLF 换行；`Save_DisableFormatting_removes_all_newlines_keeps_decl_and_ToString_modes_bool=true` 验证紧凑保存无换行仍有声明、`ToString()` 两种模式的换行差异以及 `SaveOptions` 枚举名精确列表。

## 常见报错与排查对照

在 PowerShell 中使用 LINQ to XML 的常见踩坑，对照下表快速定位：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `$els.Count` 显示一串 `1` 或返回数组而不是元素总个数 | `$els` 是无 `Count` 属性的惰性迭代器，PowerShell 成员枚举逐项取标量伪 `.Count=1` | 统一用 `@($el.Elements(...)).Count` 或 `[Linq.Enumerable]::Count($els)` |
| `$item.id` 取不到属性值，或者 `[string]$item` 拿到整段标签 XML | `XElement` 不使用 `XmlElement` 的点属性适配；`[string]` 转换输出标记而非文本 | 属性用 `$item.Attribute('id').Value`，文本用 `$item.Value`，并先判 `$null` |
| 带 `xmlns` 的 XML 用 `.Elements('节点名')` 查出 `0` 个元素 | 元素真实名称是带命名空间的 `{uri}节点名`，裸字符串属于空命名空间 | 先取 `$ns = $el.Name.Namespace`，再写 `.Elements($ns + '节点名')` |
| 以为 `SaveOptions.OmitXmlDeclaration` 能去掉声明，结果报枚举值不存在 | `SaveOptions` 只有 `None`、`DisableFormatting`、`OmitDuplicateNamespaces` 三项 | `ToString()` 本来就无声明；要写文件又不想要声明就用 `XmlWriter` 配 `OmitXmlDeclaration=$true` |
| `$xd.Save($sw)` 写进 `StringWriter` 后声明变成 `utf-16` 与预期 `utf-8` 不符 | `XDocument.Save(TextWriter)` 按 `TextWriter.Encoding` 声明编码（`StringWriter` 固定为 UTF-16） | 要 `utf-8` 声明就直接 `$xd.Save(文件路径)` 或用指定 UTF-8 编码的 `StreamWriter`/`XmlWriter` |
| 期望 `SetElementValue` 多次追加多个同名子节点，结果只剩最后一个 | `SetElementValue` 的语义是「设置值」（存在即替换，传 null 删除）而不是「追加」 | 要添加多个同名子节点用 `$el.Add(New-Object XElement 'name', '值')` 循环添加 |

## 进阶实测：默认命名空间展开名、PreserveWhitespace 节点计数、SetElementValue 生命周期与 utf-16 声明

进阶脚本 5 项检查全部为 `true`，对 `XNamespace` 展开字符串、`LoadOptions`、`SetElementValue` 状态迁移和 `XDocument` 声明处理做了精确断言。

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Xml.Linq

$lines = New-Object System.Collections.Generic.List[string]
function Add-Out($k, $v) {
    if ($v -is [bool]) { $s = $v.ToString().ToLower() } else { $s = [string]$v }
    $lines.Add(("{0}={1}" -f $k, $s))
}

$nsx = [System.Xml.Linq.XElement]::Parse('<r xmlns="urn:test"><c>v</c></r>')
$ns = [System.Xml.Linq.XNamespace]::Get('urn:test')
$okNs = (@($nsx.Elements('c')).Count -eq 0) -and (@($nsx.Elements([System.Xml.Linq.XName]::Get('c', 'urn:test'))).Count -eq 1) -and (($ns + 'c') -eq '{urn:test}c') -and (@($nsx.Elements($ns + 'c')).Count -eq 1)
Add-Out 'default_xmlns_ignores_unqualified_Elements_name_needs_XNamespace_expansion_bool' $okNs

$s1 = '<r><a>1</a>  <b>2</b></r>'
$e1 = [System.Xml.Linq.XElement]::Parse($s1)
$e2 = [System.Xml.Linq.XElement]::Parse($s1, [System.Xml.Linq.LoadOptions]::PreserveWhitespace)
$loNames = [System.Enum]::GetNames([System.Xml.Linq.LoadOptions]) -join ','
Add-Out 'LoadOptions_PreserveWhitespace_keeps_whitespace_text_node_default_strips_bool' ((@($e1.Nodes()).Count -eq 2) -and (@($e2.Nodes()).Count -eq 3) -and ($loNames -eq 'None,PreserveWhitespace,SetBaseUri,SetLineInfo'))

$e3 = [System.Xml.Linq.XElement]::Parse('<r><x>1</x><y>2</y></r>')
$e3.SetElementValue('newchild', 'N')
$c1 = @($e3.Elements('newchild')).Count
$e3.SetElementValue('newchild', 'N2')
$c2 = @($e3.Elements('newchild')).Count
$v2 = $e3.Element('newchild').Value
$e3.SetElementValue('newchild', $null)
$c3 = @($e3.Elements('newchild')).Count
Add-Out 'SetElementValue_creates_replaces_without_duplicate_and_null_removes_bool' (($c1 -eq 1) -and ($c2 -eq 1) -and ($v2 -eq 'N2') -and ($c3 -eq 0))

$xd = New-Object System.Xml.Linq.XDocument ((New-Object System.Xml.Linq.XDeclaration '1.0', 'utf-8', 'yes')), ([System.Xml.Linq.XElement]::Parse('<root><a>Hi</a><b>There</b></root>'))
$decl = $xd.Declaration
$t = $xd.ToString()
$okDocStr = ($decl.Version -eq '1.0') -and ($decl.Encoding -eq 'utf-8') -and ($decl.Standalone -eq 'yes') -and (-not $t.Contains('<?xml')) -and $t.Trim().StartsWith('<root>') -and $t.Contains('<a>Hi</a>') -and ($xd.Root.Name.LocalName -eq 'root')
Add-Out 'XDocument_Declaration_properties_kept_but_ToString_omits_xml_decl_bool' $okDocStr

$sw = New-Object System.IO.StringWriter
$xd.Save($sw)
$s = $sw.ToString()
$sw.Dispose()
$okSw = $s.Contains('encoding="utf-16"') -and $s.Contains('standalone="yes"') -and $s.StartsWith('<?xml version="1.0" encoding="utf-16" standalone="yes"?>')
Add-Out 'XDocument_Save_to_StringWriter_writes_utf_16_encoding_declaration_bool' $okSw

Write-Output ($lines -join "`n")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
default_xmlns_ignores_unqualified_Elements_name_needs_XNamespace_expansion_bool=true
LoadOptions_PreserveWhitespace_keeps_whitespace_text_node_default_strips_bool=true
SetElementValue_creates_replaces_without_duplicate_and_null_removes_bool=true
XDocument_Declaration_properties_kept_but_ToString_omits_xml_decl_bool=true
XDocument_Save_to_StringWriter_writes_utf_16_encoding_declaration_bool=true
```

`default_xmlns_ignores_unqualified_Elements_name_needs_XNamespace_expansion_bool=true` 同时验证四种结果：裸名 `Elements('c')` 计数 `0`、`XName::Get('c', 'urn:test')` 计数 `1`、`$ns + 'c'` 的字符串形式精确为 `'{urn:test}c'`、直接用 `$ns + 'c'` 作为 XName 参数查询计数也是 `1`。`LoadOptions_PreserveWhitespace_keeps_whitespace_text_node_default_strips_bool=true` 验证默认解析 `<r><a>1</a>  <b>2</b></r>` 时 `.Nodes()` 为 `2` 个而加 `PreserveWhitespace` 后为 `3` 个，并核对 `LoadOptions` 全部枚举名精确为 `'None,PreserveWhitespace,SetBaseUri,SetLineInfo'`。

`SetElementValue_creates_replaces_without_duplicate_and_null_removes_bool=true` 连续跟踪 `SetElementValue` 三次调用：初建 `'N'` 后子元素计数 `c1 = 1`、重设 `'N2'` 后计数 `c2 = 1` 且读取值 `$v2 -eq 'N2'`、传 `$null` 后计数 `c3 = 0`，完整覆盖创建-替换-删除生命周期。

`XDocument_Declaration_properties_kept_but_ToString_omits_xml_decl_bool=true` 确认 `XDeclaration` 上的 `Version = '1.0'`、`Encoding = 'utf-8'`、`Standalone = 'yes'` 原样保留，但 `ToString()` 输出不含 `'<?xml'` 且去首尾空白后以 `<root>` 开头（根元素名通过 `.Name.LocalName` 取精确为 `'root'`——注意 `XElement` 本身没有 `.LocalName` 直接属性，直接点会落空）。`XDocument_Save_to_StringWriter_writes_utf_16_encoding_declaration_bool=true` 精确验证 `Save(StringWriter)` 首段字符串精确等于 `'<?xml version="1.0" encoding="utf-16" standalone="yes"?>'`，尽管 `Declaration.Encoding` 原本写的是 `'utf-8'`。

## 注意事项与适用边界

- PowerShell 对 `XElement` 开启 `Set-StrictMode -Version Latest` 后访问不存在的点属性或 `$null.Value` 会抛错——生产脚本开严格模式时务必先 `if ($null -ne $attr)` 再读 `.Value`。
- `XElement.Save(path)` 默认带 UTF-8 BOM 和缩进换行，若下游系统要求无 BOM XML（部分 Java/PHP 老解析器或签名计算场景），改用 `New-Object System.Xml.XmlWriterSettings` 设置 `Encoding = New-Object System.Text.UTF8Encoding($false)` 后用 `Save($writer)` 写出。
- `SetElementValue` / `SetAttributeValue` 只处理第一个匹配的子元素或该元素的属性（本机两个同名 `<book>` 时传 `$null` 只删第一个、还剩 `1` 个）——要删除全部同名子节点请遍历 `@($el.Elements($ns + 'name'))` 逐个调 `.Remove()`；传 `$null` 给 `SetAttributeValue` 则是删除属性，想设空字符串请显式传 `''`。
- 修改 XML 签名（如已签名的 SAML/WS-Security 文档）时，任何空白、命名空间前缀或编码变动都会导致摘要对不上——验签场景不要对树做重排格式化保存。
