---
title: PowerShell 5.1 用 XmlSerializer 序列化 POCO 实测：UTF-16 声明陷阱、BOM 差异、命名空间压制与反序列化容错
slug: ps-xmlserializer-poco-namespaces-roundtrip
summary: 实测 XmlSerializer 编码声明差异、命名空间压制与反序列化异常链。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-10-13'
publishedAt: '2026-10-13'
tags:
- powershell
- xml
- 序列化
- dotnet
- 编码
---

在 Windows PowerShell 5.1（基于 .NET Framework）里处理 XML，大家最熟悉的是 `[xml]` 类型转换、`Select-Xml` 或 `System.Xml.Linq.XElement`——但当对象结构固定（比如对接企业 WebService、SOAP 接口、行业交换格式订单/报文 schema），用强类型 C# POCO 配合 `System.Xml.Serialization.XmlSerializer` 做「对象 ↔ XML」自动映射和往返（roundtrip）往往比手写 DOM 拼节点干净得多。

我们在 Windows PowerShell 5.1.26100.10248 上通过 `Add-Type` 定义带 `[XmlRoot]`、`[XmlAttribute]`、`[XmlElement]`、`[XmlIgnore]` 特性的 POCO 类，对 `XmlSerializer` 的序列化、命名空间控制和反序列化做了完整实机测试，发现了一堆在 PowerShell 场景下特别高频、但中文资料很少讲准的坑——尤其是 **`StringWriter` 和 `MemoryStream` 序列化出来的 XML 声明头不一样，把字符串转成 UTF-8 字节再用流反序列化会直接报错**、以及**非空命名空间根本压不掉，会退化成 `q1:` 自动前缀**：

1. **最直接的差异：`StringWriter` 序列化声明 `encoding="utf-16"`，`MemoryStream` 序列化无 BOM 且声明里没有 `encoding` 属性！** 同一个对象、同一个 `XmlSerializer` 实例，实测结果对照如下：
   - 用 `New-Object System.IO.StringWriter`（或 `[System.IO.StringWriter]::new()`）传给 `$ser.Serialize($sw, $obj)`，得到的字符串第一行精确是 `<?xml version="1.0" encoding="utf-16"?>`——因为 .NET `StringWriter` 的 `Encoding` 属性固定返回 `Encoding.Unicode`（UTF-16），`XmlSerializer` 按 writer 声明的编码如实写进了 XML 声明头！根元素默认还会自动带上两个命名空间声明：`xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"`，根属性形如 `<Order xmlns:xsd="..." xmlns:xsi="..." id="7">`，子元素缩进两个空格（`  <Customer>ACME Corp</Customer>`），行间换行是 `\r\n`。
   - 用 `MemoryStream` 直接传给 `$ser.Serialize($ms, $obj)`，取出的字节数组**前三个字节十六进制是 `3c 3f 78`（即字符 `<`、`?`、`x`），没有任何 UTF-8 BOM（不是 `ef bb bf`）**！用 UTF-8 解码后的第一行声明精确是 **`<?xml version="1.0"?>`——连 `encoding` 属性都没有写**！正文同样是 UTF-8 编码的字节、带两个 `xmlns:xsd`/`xmlns:xsi` 默认声明和两个空格缩进。
2. **经典爆炸坑：把 `StringWriter` 产出的「`encoding="utf-16"` 声明字符串」用 UTF-8 存盘/编码成字节流，再交给 `Deserialize` 按流读取，会直接抛异常！** 这是 Windows PowerShell 脚本里最高发的 XML 文件写入事故链条：
   - 第 1 步：`$xml = $sw.ToString()` 拿到一个声明 `encoding="utf-16"` 的字符串；
   - 第 2 步：有人图方便写 `[System.IO.File]::WriteAllText($path, $xml)`（.NET 该方法默认写 **UTF-8 无 BOM** 字节）或者用 `[System.Text.Encoding]::UTF8.GetBytes($xml)` 转成 UTF-8 字节数组放进 `MemoryStream`；
   - 第 3 步：拿这个流去调 `$ser.Deserialize($stream)` 或 `[xml]` 流解析——实测**必抛异常**！我们在 PS 5.1 下捕获到的完整异常类型链是：最外层 PowerShell 包装的 `System.Management.Automation.MethodInvocationException`（消息含「使用 1 个参数调用 Deserialize 时发生异常」）→ 内层 `System.InvalidOperationException`（消息为「XML 文档(0, 0)中有错误。」）→ 最内层 **`System.Xml.XmlException`**（消息为「没有 Unicode 字节顺序标记。不能切换到 Unicode。」，英文系统为 `"There is no Unicode byte order mark. Cannot switch to Unicode."`）。原理很简单：XML 解析器按规则先看流的前几个字节——没有 BOM 默认按 UTF-8 解析，但读到声明里写着 `encoding="utf-16"` 就想切换到 UTF-16，而流里明明没有 UTF-16 应有的字节顺序标记（FF FE 或 FE FF），于是立刻报「没有 Unicode 字节顺序标记，不能切换到 Unicode」。
   - **正确解法三选一**：(a) 直接用 `MemoryStream` 或 `FileStream` 序列化到字节流/文件流（自带自洽的 UTF-8 字节，声明省略 `encoding` 按 XML 规范默认 UTF-8 处理，往返无任何歧义）；(b) 如果一定要先序列化成字符串再落盘，落盘时用**匹配声明编码**的写法——比如用 `UTF8` 字节存盘，就把字符串里的 `encoding="utf-16"` 替换为 `encoding="utf-8"`，或者自定义一个继承 `StringWriter` 重写 `Encoding` 返回 `Encoding.UTF8` 的小类（C# 里三行搞定，传给 `Add-Type` 编译即可）让声明天生写 `utf-8`；(c) 最稳的 UTF-8 落盘方式是用 `new System.IO.StreamWriter(stream, (New-Object System.Text.UTF8Encoding($true)))`（显式带 BOM 的 `UTF8Encoding(true)`）包一层再调 `Serialize`——实测这样产出的字节前 4 个字节 hex 精确是 **`ef bb bf 3c`**（EF BB BF BOM + `<`），声明精确包含 **`encoding="utf-8"`**，而且这个字节流原样喂给 `Deserialize` **往返完全成功**（`Id`、列表顺序与内容全部恢复）。
3. **字段映射特性与默认值/容错规则：`[XmlIgnore]` 不序列化也不反填，XML 名字大小写敏感，缺节点有默认值，多余节点/属性默认被忽略**：用 `[XmlAttribute("id")] public int Id`、`[XmlElement("Customer")] public string Customer`、未加特性的 `public string Note`（默认按属性名映射为同名子元素 `<Note>`）、`[XmlIgnore] public string Secret` 的类实测：
   - 设 `Secret = 'SHOULD_NOT_APPEAR_SECRET'` 序列化后，XML 里**完全不包含** `Secret` 的值；反序列化回来后 `Id`、`Customer`、`Note` 全部精确复原，`Secret` 保持 **`$null`**。
   - XML 元素名和属性名匹配**严格区分大小写**：`<Order ID="12">`（属性名大写 `ID`）反序列化后 `$obj.Id` 是 **`0`**（因为没匹配上小写 `id` 属性，`int` 保持 C# 默认值 `0`），但 `Customer` 正常解析；而 `<Order id="12"><customer>lower</customer></Order>`（子元素小写 `customer`）解析后 `Id` 为 `12` 而 `$obj.Customer` 为 **`$null`**。
   - 缺失节点的默认值规则与 C# 字段初始默认一致：`<Order id="99"><Customer>OnlyCust</Customer></Order>` 缺少 `<Note>` 时，`Id` 为 `99`、`Customer` 为 `'OnlyCust'`、`Note` 为 **`$null`**（引用类型默认 `null`）；整个 `id` 属性都不写时，`int` 类型的 `Id` 默认为 **`0`**（不是 `$null`！值类型不会变 null）。
   - **对未知内容非常宽容**：XML 里多出未知子元素 `<UnknownExtra>ignored</UnknownExtra>` 或未知属性 `extraAttr="ignored"`，默认**不抛任何异常**，忽略它们并正常解析其余已知字段。只有**根元素名对不上**（比如拿 `[XmlRoot("Order")]` 的序列化器去读 `<WrongRoot id="1"/>`）才报错——异常链同样是 `MethodInvocationException → InvalidOperationException → InvalidOperationException`，最内层 `InvalidOperationException` 的 `Message` 里包含具体的意外根名（实测消息含 ASCII 子串 `'WrongRoot'`，形如「不应有 `<WrongRoot ...>`」，用 `.Contains('WrongRoot')` 检查不依赖中文系统区域设置）。而字段类型转换失败（如把 `id="not-an-int"` 赋给 `int Id`）也抛带 `InvalidOperationException` 外壳的异常，但其**最内层 `InnerException` 类型是 `System.FormatException`**（数字格式解析失败的真实根因藏在 InnerException 链里，外层只看到「XML 文档有错误」）。在 PowerShell 里因为 `$ser.Deserialize(...)` 是 .NET 方法调用，`catch` 到的 `$_.Exception` 最外层常是 `MethodInvocationException`，**排查根因时一定要沿 `.InnerException` 一路往下看类型和消息**，只打印 `$_.Exception.Message` 永远只能看到一句「XML 文档(x, y)中有错误」！
4. **`XmlSerializerNamespaces` 控制命名空间的精确规则（本节结论全来自实测输出字符串）**：
   - **去掉默认的 `xsd`/`xsi` 声明**：`$ns = New-Object System.Xml.Serialization.XmlSerializerNamespaces; $ns.Add('', '')` 然后调 `$ser.Serialize($writer, $obj, $ns)`（三参数重载），对 `[XmlRoot("Order")]`（根命名空间为空）的类，输出的根元素变成干净的 **`<Order id="7">`**，不再带 `xmlns:xsd` 和 `xmlns:xsi`。
   - **空字符串前缀 `''` 映射非空命名空间，对空命名空间根元素无效**：`$ns.Add('', 'urn:devtips:order')`（`ToArray()` 里确实能看到这条 `=urn:devtips:order` 映射记录），序列化出来**依然是 `<Order id="7">`，根上并没有出现 `xmlns="urn:devtips:order"`**！因为根元素本身的 CLR 命名空间是 `""`，序列化器不会给它硬套一个 `urn:` 默认命名空间。
   - **加非空前缀 `'o'` 则会输出 `xmlns:o` 声明，但根元素本身仍无前缀**：`$nsPfx.Add('o', 'urn:order-ns')` 后序列化得到 `<Order xmlns:o="urn:order-ns" id="7">`——命名空间声明挂上了，但根标签叫 `<Order>`（没变成 `<o:Order>`），因为元素自己的命名空间还是空。想给元素名本身加命名空间，要么在类的 `[XmlRoot("Order", Namespace="urn:devtips:order")]` 上指定 `Namespace`（默认序列化就输出 `xmlns="urn:devtips:order"` 根默认命名空间），要么用双参数构造器 `New-Object System.Xml.Serialization.XmlSerializer([Type], 'urn:ctor-ns')`（或 `[XmlSerializer]::new([Type], 'urn:ctor-ns')`）给整个序列化器指定 `defaultNamespace`——实测这个双参构造器产出的根 XML 确实带上了 `xmlns="urn:ctor-ns"`。
   - **想压制非空 `XmlRoot` 命名空间（`$ns.Add('', '')`）是做不到的——序列化器会自动生成前缀 `q1` 保留命名空间**：对 `[XmlRoot("Order", Namespace="urn:devtips:order")]` 的类，正常序列化有 `xmlns="urn:devtips:order"`；但传入 `$nsSup.Add('', '')` 后，输出变成了 **`<q1:Order id="3" xmlns:q1="urn:devtips:order">`**（子元素也变成 `<q1:Customer>`），即没有 `xmlns="urn:devtips:order"` 默认命名空间声明了，却生成了 `q1:` 前缀继续声明该命名空间——命名空间 URI 本身始终被保留！而且这份带自动前缀的 XML **再用同一个 `XmlSerializer` 反序列化回来完全正常**（`Id`、`Customer` 精确复原）。所以如果你的下游系统严格要求「无命名空间裸 XML」，光在序列化时传 `Namespaces` 是压不掉类上 `Namespace` 的，要么把类的 `Namespace` 设为 `""`（省略 `Namespace=`），要么对输出 XML 字符串/XML DOM 显式去命名空间（后者要注意 `xmlns` 和带前缀节点一起改，用 `XmlDocument` 处理比字符串替换安全）。
5. **集合与基础泛型列表支持**：在 POCO 里声明 `[XmlElement("Item")] public System.Collections.Generic.List[string] Items` 类型的属性（C# 泛型 `List<string>`），给 `Items` 加入 `'alpha'`、`'beta'` 后序列化会输出**两个重复的 `<Item>` 元素**（`<Item>alpha</Item>` 和 `<Item>beta</Item>`，而不是包一层 `<Items><string>...` 默认数组风格——`[XmlElement]` 特性让它以扁平重复子元素形式输出），反序列化回来后 `Items.Count` 精确为 `2`、顺序保持 `'alpha'`、`'beta'`，且同级的 `Id` 和 `Customer` 字段不受影响。注意用 PowerShell 给该属性赋值时要先实例化列表：`$po.Items = [System.Collections.Generic.List[string]]::new(); $po.Items.Add('alpha')`（不要直接赋普通 PowerShell 数组 `@('a','b')`，避免 .NET 属性 setter 类型转换包装差异）。

本文所有 XML 片段、异常类型链、十六进制字节头与命名空间输出都在 Windows PowerShell 5.1 实机运行验证；配套基础脚本 10 项和进阶脚本 10 项在独立子进程中逐字稳定输出 `true`。

## 操作与核心参数

下面的核心示例在 PowerShell 5.1 中编译一个示例订单类，对比 `StringWriter` 与 `MemoryStream` 的输出差异，演示命名空间精简、UTF-8 编码字符串导致的解析异常以及正确的 UTF-8 带 BOM 流写入方式：

```powershell
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Xml

$cs = @'
using System.Xml.Serialization;

[XmlRoot("Order")]
public class CoreTipOrder {
    [XmlAttribute("id")]
    public int Id { get; set; }

    [XmlElement("Customer")]
    public string Customer { get; set; }

    public string Note { get; set; }

    [XmlIgnore]
    public string Secret { get; set; }
}
'@
Add-Type -TypeDefinition $cs -ReferencedAssemblies @('System.dll', 'System.Xml.dll') -ErrorAction Stop

$ord = [CoreTipOrder]::new()
$ord.Id = 7
$ord.Customer = 'ACME Corp'
$ord.Note = 'hello note'
$ord.Secret = 'TOP_SECRET_VALUE'

$ser = [System.Xml.Serialization.XmlSerializer]::new([CoreTipOrder])

$sw = [System.IO.StringWriter]::new()
try { $ser.Serialize($sw, $ord) } finally { $sw.Dispose() }
$xmlStr = $sw.ToString()
Write-Output ("StringWriter first line: " + ($xmlStr -split "`r?`n")[0])
Write-Output ("StringWriter has xsd/xsi ns: " + $xmlStr.Contains('xmlns:xsd=') + ", leaks secret? " + $xmlStr.Contains('TOP_SECRET_VALUE'))

$nsClean = [System.Xml.Serialization.XmlSerializerNamespaces]::new()
$nsClean.Add('', '')
$sw2 = [System.IO.StringWriter]::new()
try { $ser.Serialize($sw2, $ord, $nsClean) } finally { $sw2.Dispose() }
Write-Output ("Clean namespaces root line: " + (($sw2.ToString() -split "`r?`n")[1]))

$ms = [System.IO.MemoryStream]::new()
try {
    $ser.Serialize($ms, $ord)
    $raw = $ms.ToArray()
} finally { $ms.Dispose() }
$hex3 = $raw[0].ToString('x2') + $raw[1].ToString('x2') + $raw[2].ToString('x2')
Write-Output ("MemoryStream first3 hex = " + $hex3 + " (no BOM); first line = " + ([System.Text.Encoding]::UTF8.GetString($raw) -split "`r?`n")[0])

$utf8Bytes = [System.Text.Encoding]::UTF8.GetBytes($xmlStr)
$msBad = [System.IO.MemoryStream]::new([byte[]]$utf8Bytes)
try {
    $null = $ser.Deserialize($msBad)
    Write-Output 'unexpected success'
} catch {
    $cur = $_.Exception
    $chain = @()
    while ($null -ne $cur) { $chain += $cur.GetType().Name; $cur = $cur.InnerException }
    Write-Output ("Mismatched UTF-8 bytes with utf-16 declaration error chain: " + ($chain -join ' -> '))
} finally { $msBad.Dispose() }

$encBom = [System.Text.UTF8Encoding]::new($true)
$msGood = [System.IO.MemoryStream]::new()
$swGood = [System.IO.StreamWriter]::new($msGood, $encBom)
try {
    $ser.Serialize($swGood, $ord)
    $swGood.Flush()
    $goodBytes = $msGood.ToArray()
} finally {
    $swGood.Dispose()
    $msGood.Dispose()
}
Write-Output ("Explicit UTF8Encoding(true) first 4 hex: " + $goodBytes[0].ToString('x2') + $goodBytes[1].ToString('x2') + $goodBytes[2].ToString('x2') + $goodBytes[3].ToString('x2'))

$msRead = [System.IO.MemoryStream]::new([byte[]]$goodBytes)
try { $back = $ser.Deserialize($msRead) } finally { $msRead.Dispose() }
Write-Output ("Roundtrip via UTF-8 BOM stream: Id=" + $back.Id + " Customer=" + $back.Customer + " SecretNull=" + ($null -eq $back.Secret))
```

| 往返与兼容性要点 | 编码、声明头与命名空间表现 | 往返与兼容性要点 |
|---|---|---|
| `Serialize(StringWriter, obj)`（默认 StringWriter） | 首行 `<?xml version="1.0" encoding="utf-16"?>`，带 `xmlns:xsd` 与 `xmlns:xsi`，两空格缩进，`\r\n` 换行 | 直接用 `StringReader(xmlStr)` 读回往返正常；**但绝不可把该字符串按 UTF-8 编码成字节流后直接 `Deserialize(Stream)`**，会因声明与字节编码不符抛 `XmlException` |
| `Serialize(MemoryStream, obj)`（直接写内存字节流） | 前 3 字节 hex `3c3f78`（`< ? x`），**无 BOM**；首行声明为 `<?xml version="1.0"?>`（不含 `encoding` 属性） | 字节本身按 UTF-8 解码完全正常；字节流重新喂给 `Deserialize` 可正常往返 |
| `StreamWriter(stream, UTF8Encoding(true))` 包装后序列化 | 前 4 字节 hex `efbbbf3c`（带 UTF-8 BOM），声明含 `encoding="utf-8"` | 显式掌控落盘编码与 BOM 的标准做法；产出的字节流可直接 `Deserialize` 往返，跨工具交换也最稳 |
| UTF-16 声明字符串 + UTF-8 字节流喂 `Deserialize` 的错误链 | 抛 `MethodInvocationException` → `InvalidOperationException`（文档 0,0 错误）→ **`System.Xml.XmlException`** | 最内层 `XmlException` 因缺少 Unicode BOM 无法切到 UTF-16 而报错；在 PowerShell 中 `catch` 后务必沿 `InnerException` 链找根因类型 |
| `XmlIgnore` 与字段默认映射 | 未加 `[XmlElement]`/`[XmlAttribute]` 的公共属性默认序列化为同名子元素（如 `<Note>`），`[XmlIgnore]` 完全不序列化 | 反序列化时 `[XmlIgnore]` 字段保持 `$null`；缺失 `<Note>` 时字符串引用为 `$null`，缺失 `id` 属性时 `int` 属性默认 `0` |
| XML 名字大小写与多余内容容忍度 | 属性名和元素名严格区分大小写（`id` 与 `ID` 不同，`<Customer>` 与 `<customer>` 不同） | 大小写不匹配按「缺失」处理（赋默认值）；未知子元素 `<UnknownExtra>` 与未知属性默认忽略不报错；根名不符抛 `InvalidOperationException` 链 |
| 字段值类型转换失败（如 `id="not-an-int"`） | 外层 `InvalidOperationException`（提示 XML 文档错误），最内层 `InnerException` 为 **`System.FormatException`** | 排查时不要只看外层消息，沿异常链查最内层具体类型（`XmlException` 是 XML 结构/编码问题，`FormatException` 是字段文本格式问题） |
| `XmlSerializerNamespaces` 压制默认 `xsd`/`xsi` | `$ns.Add('', '')` 配合三参 `Serialize`：对空命名空间根类输出 `<Order id="7">`，移除 `xmlns:xsd`/`xmlns:xsi` | 简单干净；但若根类本身设了非空 `Namespace`，`Add('', '')` 压不掉命名空间，只会退化成自动前缀 |
| `XmlSerializerNamespaces` 加前缀/默认命名空间映射 | `Add('', 'urn:...')` 对空命名空间根无效（根仍 `<Order>`）；`Add('o', 'urn:...')` 输出 `xmlns:o="..."` 但根仍 `<Order>` | 想让元素本身进入某命名空间，应在 `[XmlRoot(Namespace='...')]` 指定或使用双参构造器 `XmlSerializer(Type, defaultNamespace)`（后者实测输出 `xmlns="..."` 生效） |
| 非空 `XmlRoot(Namespace="urn:...")` 与 `Namespaces.Add('', '')` | 无法删除非空命名空间！输出变成带自动前缀的 `<q1:Order ... xmlns:q1="urn:...">`，子元素也带 `q1:` 前缀 | 命名空间 URI 完整保留，且序列化器能把这个带 `q1:` 前缀的输出正常反序列化回原对象（字段无损往返） |
| `List[string]` 集合属性标 `[XmlElement("Item")]` | 扁平输出重复的 `<Item>...</Item>` 兄弟节点，不加外层包装数组标签 | 往返后列表元素个数、顺序与相邻属性全部精确保留；属性赋值前先在 PowerShell 中实例化泛型 `List` 并 `.Add()` |

## 实测场景：在 PowerShell 5.1 自动化脚本中对接 XML 接口、写配置交换文件时的可靠序列化方案

虽然 PowerShell 原生把 XML 当 `[xml]` DOM 处理很方便，但在结构化报文（订单、工单、财务文件、设备配置 schema）场景下用强类型 POCO + `XmlSerializer` 能让字段类型自动转换、避免手工拼标签。要在 PS 5.1 里把它用得稳，下面五条实战经验每条都来自本文的实测验证。

**1. 落盘统一走「字节流」思维，绕开 `StringWriter` 的 `utf-16` 声明陷阱。** 最省事、几乎零出错的方式是：`$fs = [System.IO.File]::Create($path)`，然后直接 `$ser.Serialize($fs, $obj)`，在 `finally` 里 `$fs.Dispose()`——直接对 `FileStream` 序列化时，产出的文件字节与本文 `MemoryStream` 测试一致（UTF-8 无 BOM、声明 `<?xml version="1.0"?>`），重新用 `$fsRead = [System.IO.File]::OpenRead($path); $ser.Deserialize($fsRead)` 读取 100% 自洽。如果接收方系统明确要求「文件必须是 UTF-8 且 XML 声明里写明 `encoding="utf-8"`」，就用本文验证过的 `StreamWriter` 包装法：`$fs = [System.IO.File]::Create($path)`，包一层 `$sw = [System.IO.StreamWriter]::new($fs, [System.Text.UTF8Encoding]::new($true))`，调 `$ser.Serialize($sw, $obj)`，再显式 `$sw.Flush()` 并在 `finally` 里释放 `$sw` 和 `$fs`（注意**不要先 Dispose 了底层 `MemoryStream` 再去 `.ToArray()`**，本文示例都是在 `finally` 释放前先把 `$ms.ToArray()` 取到变量里再关闭流）。反过来绝对要避免的组合是：用默认 `StringWriter` 拿到 `encoding="utf-16"` 字符串后丢给 `Out-File -Encoding utf8` 或 `Set-Content -Encoding UTF8`——PS 5.1 的 `Out-File -Encoding utf8` 会加 BOM 但内部编码转换同样和 UTF-16 声明冲突（如果带 BOM，XML 解析器看到 UTF-8 BOM 再读到 `utf-16` 声明一样报编码切换冲突），而 `[IO.File]::WriteAllText` 无 BOM 则直接触发本文实测的 `XmlException`。

**2. `Add-Type` 编译 POCO 类在 PS 5.1 的两个实操细节。** 第一，PS 5.1 的 C# 编译器（老版 .NET Framework csc）不支持 C# 8+ 语法（如可空引用类型 `string?`、顶级语句、`record` 记录类等）——写 POCO 时用经典写法 `public string Name { get; set; }` 最稳；引用 `List<T>`、`XmlSerializer` 都在 `mscorlib`/`System`/`System.Xml` 里，本文实测 `Add-Type -TypeDefinition $cs -ReferencedAssemblies @('System.dll', 'System.Xml.dll')` 一次编译成功。第二，**同一个 PowerShell 会话里不能两次 `Add-Type` 定义完全同名的类**（会报类型已存在错误）——如果你在交互式终端反复调试同一个 `$cs` 源码片段，改一次类名加后缀（如 `OrderV2`）或重开一个 `powershell` 子进程测试最省心（本文的基础/进阶测试脚本因为每次都在全新子进程里跑，同名类毫无冲突）。

**3. 序列化输出精简与命名空间处理：先想清楚下游要不要命名空间，再决定特性怎么标。** 很多外部 SOAP/REST XML 接口（特别是 Java/.NET WCF 老服务）对命名空间极其挑剔：
- 如果对方 XSD 里 `targetNamespace="http://example.com/order"`，你必须在类的 `[XmlRoot("Order", Namespace="http://example.com/order")]` 或子元素 `[XmlElement("Customer", Namespace="...")]` 上精确对齐命名空间，而不是靠 `XmlSerializerNamespaces` 去「变出」命名空间——本文实测了 `XmlSerializerNamespaces` 只能控制「已存在的命名空间用什么前缀（或默认命名空间）输出」，**不能改变元素自身所属的命名空间 URI**：空命名空间的根用 `$ns.Add('', 'urn:...')` 依然出不来默认 `xmlns`；非空命名空间的根用 `$ns.Add('', '')` 也删不掉命名空间只会变成 `q1:` 前缀。要彻底改元素所属命名空间，正确入口是 `[XmlRoot(Namespace=...)]`、`[XmlElement(Namespace=...)]` 或双参 `XmlSerializer` 构造器的 `defaultNamespace`。
- 如果只是想让序列化结果清爽不带 `xmlns:xsd`/`xmlns:xsi`（很多自研接口喜欢干净报文），对 `Namespace` 留空的类执行 `$ns.Add('', '')` 加三参数 `Serialize` 是最干净标准的官方做法，输出 `<Order id="7">` 直接可解析、往返无损。不要图省事对生成的 XML 字符串跑 `-replace 'xmlns:xsd="[^"]*"', ''`——字符串正则替换很容易误伤属性值里恰好含类似文本或处理不当多引号，用 `XmlSerializerNamespaces` 让序列化器原生控制才稳。
- 反序列化时你不需要传 `XmlSerializerNamespaces`（反序列化按元素命名空间 URI 匹配），只要对方报文带了命名空间而你的 `[XmlRoot]` 没写对应 `Namespace`（即 `""`），根名匹配就会失败并抛 `InvalidOperationException`（内层消息提示意外的元素名及 `xmlns`）。排查「根元素明明叫 Order 为什么提示找不到 `<Order xmlns="...">`」这类报错时，把根标签上那一串 `xmlns="..."` 原样复制到 `[XmlRoot(..., Namespace="...")]` 里立刻就好。

**4. 反序列化外部 XML 的异常处理模板：抓内层根因，宽容处理可选字段。** 外部合作方发来的 XML 经常字段不全、编码声明五花八门。用 `XmlSerializer` 时要知道它默认对「多出来的字段/属性」是宽容跳过的（前向兼容性很好——对方新版本加了新字段，你老版本 POCO 照样能读），对「少写了可选字段」按 C# 默认值填充（字符串 `null`、数字 `0`），这点比直接强转 `[xml]` 再手动点属性省心。但要注意两个雷：一是 **C# 属性默认值和 XML 默认值是两回事**——如果你在 POCO 属性里写了初始化器（比如 `public int Status { get; set; } = 5;`）而 XML 里没写 `Status`，反序列化器是 `Activator.CreateInstance` 调无参构造器先让初始值生效再覆盖存在的节点，所以缺节点时会保留你的初始值 `5`（而本文没写初始化器的 `int` 默认自然是 `0`）；二是错误诊断**一定写异常链展开函数**（像本文脚本里的 `Has-InnerType` 或打印链），因为 PS 5.1 的方法调用包装会把异常套在 `MethodInvocationException` 里，外层消息永远是泛泛的「XML 文档(1, 2)中有错误」，只有展开到最内层才能看到到底是编码声明不符（`XmlException`）、根名不对（内层 `InvalidOperationException` 含根名）还是数字格式写错（`FormatException`）。

**5. 安全提醒：反序列化不可信 XML 时注意 `XmlSerializer` 的类型面。** 纯 POCO（只有固定 `int`、`string`、已知集合属性、没有 `object` 类型成员、没有 `[XmlInclude]` 开放多态子类型）的 `XmlSerializer` 相对安全，不像 `BinaryFormatter` 那样臭名昭著；但如果 POCO 里包含 `object` 类型属性、`[XmlAnyElement]` 或大段不受信 XML 外部实体（DTD）解析场景，仍需留意 XML 炸弹（Billion Laughs 实体扩展）与外部实体（XXE）风险——`XmlSerializer.Deserialize(Stream)` 内部使用默认 `XmlReader` 设置（现代 .NET Framework 默认已禁用 DTD 处理或设为 Prohibit），自行用 `XmlReader.Create` 传入解析器时显式设置 `$settings.DtdProcessing = [System.Xml.DtdProcessing]::Prohibit` 最稳妥。另外属性 `[XmlAttribute]` 和元素 `[XmlElement]` 名字在 XML 里严格区分大小写，对接前建议先用一份对方真实样例 XML 做一次离线往返单测（就像我们基础/进阶脚本那样断言关键字段值），比上线后看 `$null` 排查半天快得多。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Xml

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

function Has-InnerType([object]$ExObj, [string]$FullName) {
    $cur = $ExObj
    while ($null -ne $cur) {
        if ($cur.GetType().FullName -eq $FullName) { return $true }
        $cur = $cur.InnerException
    }
    return $false
}

function Has-InnerMsg([object]$ExObj, [string]$Sub) {
    $cur = $ExObj
    while ($null -ne $cur) {
        if ($null -ne $cur.Message -and $cur.Message.Contains($Sub)) { return $true }
        $cur = $cur.InnerException
    }
    return $false
}

$cs = @'
using System;
using System.Xml.Serialization;

[XmlRoot("Order")]
public class BasicDemoOrder {
    [XmlAttribute("id")]
    public int Id { get; set; }

    [XmlElement("Customer")]
    public string Customer { get; set; }

    public string Note { get; set; }

    [XmlIgnore]
    public string Secret { get; set; }
}
'@
Add-Type -TypeDefinition $cs -ReferencedAssemblies @('System.dll', 'System.Xml.dll') -ErrorAction Stop

$ord = New-Object BasicDemoOrder
$ord.Id = 7
$ord.Customer = 'ACME Corp'
$ord.Note = 'hello note'
$ord.Secret = 'SHOULD_NOT_APPEAR_SECRET'
$ser = New-Object System.Xml.Serialization.XmlSerializer([BasicDemoOrder])

$sw1 = New-Object System.IO.StringWriter
try { $ser.Serialize($sw1, $ord) } finally { $sw1.Dispose() }
$xmlDefault = $sw1.ToString()

$c1a = $xmlDefault.Contains('<?xml version="1.0" encoding="utf-16"?>')
$c1b = $xmlDefault.Contains('xmlns:xsd="http://www.w3.org/2001/XMLSchema"') -and $xmlDefault.Contains('xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"')
$c1 = $c1a -and $c1b
Emit 'stringwriter_declares_utf16_and_default_xsd_xsi_namespaces_bool' $c1

$c2a = $xmlDefault.Contains('<Order ') -and $xmlDefault.Contains('id="7"')
$c2b = $xmlDefault.Contains('<Customer>ACME Corp</Customer>') -and $xmlDefault.Contains('<Note>hello note</Note>')
$c2c = -not $xmlDefault.Contains('SHOULD_NOT_APPEAR_SECRET')
$c2 = $c2a -and $c2b -and $c2c
Emit 'xml_attribute_customer_element_note_element_and_xmlignore_hides_secret_bool' $c2

$ms = New-Object System.IO.MemoryStream
try {
    $ser.Serialize($ms, $ord)
    $bytes = $ms.ToArray()
} finally { $ms.Dispose() }
$h0 = $bytes[0].ToString('x2')
$h1 = $bytes[1].ToString('x2')
$h2 = $bytes[2].ToString('x2')
$utf8Text = [System.Text.Encoding]::UTF8.GetString($bytes)
$c3a = ($h0 -eq '3c') -and ($h1 -eq '3f') -and ($h2 -eq '78')
$c3b = $utf8Text.Contains('<?xml version="1.0"?>') -and $utf8Text.Contains('<Order ')
$c3 = $c3a -and $c3b
Emit 'memorystream_has_no_bom_starts_3c3f78_and_declaration_omits_encoding_bool' $c3

$sr = New-Object System.IO.StringReader($xmlDefault)
try { $back = $ser.Deserialize($sr) } finally { $sr.Dispose() }
$c4a = ($back.GetType().FullName -eq 'BasicDemoOrder') -and ($back.Id -eq 7) -and ($back.Customer -eq 'ACME Corp')
$c4b = ($back.Note -eq 'hello note') -and ($null -eq $back.Secret)
$c4 = $c4a -and $c4b
Emit 'deserialize_roundtrip_restores_mapped_fields_secret_stays_null_bool' $c4

$nsEmpty = New-Object System.Xml.Serialization.XmlSerializerNamespaces
$nsEmpty.Add('', '')
$sw2 = New-Object System.IO.StringWriter
try { $ser.Serialize($sw2, $ord, $nsEmpty) } finally { $sw2.Dispose() }
$xmlSup = $sw2.ToString()
$c5a = $xmlSup.Contains('<Order id="7">')
$c5b = -not $xmlSup.Contains('xmlns:xsd') -and -not $xmlSup.Contains('xmlns:xsi')
$c5 = $c5a -and $c5b
Emit 'serializer_namespaces_empty_default_suppresses_xsd_and_xsi_bool' $c5

$nsCustom = New-Object System.Xml.Serialization.XmlSerializerNamespaces
$nsCustom.Add('', 'urn:devtips:order')
$sw3 = New-Object System.IO.StringWriter
try { $ser.Serialize($sw3, $ord, $nsCustom) } finally { $sw3.Dispose() }
$xmlCustom = $sw3.ToString()
$c6a = $xmlCustom.Contains('<Order id="7">')
$c6b = -not $xmlCustom.Contains('xmlns="urn:devtips:order"')
$c6 = $c6a -and $c6b
Emit 'empty_default_namespace_mapping_ignored_for_empty_ns_root_element_bool' $c6

$nsPfx = New-Object System.Xml.Serialization.XmlSerializerNamespaces
$nsPfx.Add('o', 'urn:order-ns')
$swP = New-Object System.IO.StringWriter
try { $ser.Serialize($swP, $ord, $nsPfx) } finally { $swP.Dispose() }
$xmlPfx = $swP.ToString()
$c7a = $xmlPfx.Contains('xmlns:o="urn:order-ns"')
$c7b = $xmlPfx.Contains('<Order xmlns:o="urn:order-ns" id="7">')
$c7 = $c7a -and $c7b
Emit 'named_prefix_namespace_adds_xmlns_decl_but_root_stays_unprefixed_bool' $c7

$utf8Bytes = [System.Text.Encoding]::UTF8.GetBytes($xmlDefault)
$msU = New-Object System.IO.MemoryStream(, $utf8Bytes)
$misEx = $null
try { $null = $ser.Deserialize($msU) } catch { $misEx = $_.Exception } finally { $msU.Dispose() }
$c8a = ($null -ne $misEx) -and (Has-InnerType $misEx 'System.Xml.XmlException')
$c8b = Has-InnerType $misEx 'System.InvalidOperationException'
$c8 = $c8a -and $c8b
Emit 'utf8_bytes_with_utf16_declaration_fail_deserialize_with_inner_xmlexception_bool' $c8

$srM = New-Object System.IO.StringReader('<Order id="99"><Customer>OnlyCust</Customer></Order>')
try { $bm = $ser.Deserialize($srM) } finally { $srM.Dispose() }
$srA = New-Object System.IO.StringReader('<Order><Customer>NoId</Customer></Order>')
try { $ba = $ser.Deserialize($srA) } finally { $srA.Dispose() }
$c9a = ($bm.Id -eq 99) -and ($bm.Customer -eq 'OnlyCust') -and ($null -eq $bm.Note)
$c9b = ($ba.Id -eq 0) -and ($ba.Customer -eq 'NoId')
$c9 = $c9a -and $c9b
Emit 'missing_element_gives_null_ref_missing_attribute_gives_zero_int_bool' $c9

$srE = New-Object System.IO.StringReader('<Order id="5"><Customer>C</Customer><UnknownExtra>ignored</UnknownExtra></Order>')
$be = $null
$extraThrew = $false
try { $be = $ser.Deserialize($srE) } catch { $extraThrew = $true } finally { $srE.Dispose() }
$srW = New-Object System.IO.StringReader('<WrongRoot id="1"/>')
$wEx = $null
try { $null = $ser.Deserialize($srW) } catch { $wEx = $_.Exception } finally { $srW.Dispose() }
$c10a = (-not $extraThrew) -and ($null -ne $be) -and ($be.Id -eq 5) -and ($be.Customer -eq 'C')
$c10b = ($null -ne $wEx) -and (Has-InnerType $wEx 'System.InvalidOperationException') -and (Has-InnerMsg $wEx 'WrongRoot')
$c10 = $c10a -and $c10b
Emit 'unknown_child_ignored_wrong_root_throws_invalidoperation_with_root_name_bool' $c10
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
stringwriter_declares_utf16_and_default_xsd_xsi_namespaces_bool=true
xml_attribute_customer_element_note_element_and_xmlignore_hides_secret_bool=true
memorystream_has_no_bom_starts_3c3f78_and_declaration_omits_encoding_bool=true
deserialize_roundtrip_restores_mapped_fields_secret_stays_null_bool=true
serializer_namespaces_empty_default_suppresses_xsd_and_xsi_bool=true
empty_default_namespace_mapping_ignored_for_empty_ns_root_element_bool=true
named_prefix_namespace_adds_xmlns_decl_but_root_stays_unprefixed_bool=true
utf8_bytes_with_utf16_declaration_fail_deserialize_with_inner_xmlexception_bool=true
missing_element_gives_null_ref_missing_attribute_gives_zero_int_bool=true
unknown_child_ignored_wrong_root_throws_invalidoperation_with_root_name_bool=true
```

![PowerShell 5.1 用 XmlSerializer 序列化 POCO 实测：UTF-16 声明陷阱、BOM 差异、命名空间压制与反序列化容错 终端实测输出截图](/images/ps-xmlserializer-poco-namespaces-roundtrip-output.png)

基础脚本在 PowerShell 5.1 独立子进程内通过 `Add-Type` 编译带 4 个字段（属性 `id`、元素 `Customer`、默认同名元素 `Note`、`[XmlIgnore]` 的 `Secret`）的 POCO 类，10 个检查键全部实测输出 `true`。

前三条对比两种写入介质的原始字节与声明头：`stringwriter_declares_utf16_and_default_xsd_xsi_namespaces_bool=true` 确认 `StringWriter` 首行精确为 `<?xml version="1.0" encoding="utf-16"?>` 且带 `xmlns:xsd`/`xmlns:xsi` 声明；`xml_attribute_customer_element_note_element_and_xmlignore_hides_secret_bool=true` 验证根标签带 `id` 设为 `"7"`、子元素 `<Customer>` 与 `<Note>` 精确出现且秘密字符串完全未泄漏进 XML；`memorystream_has_no_bom_starts_3c3f78_and_declaration_omits_encoding_bool=true` 实测 `MemoryStream` 字节前三位 hex 为 `3c`、`3f`、`78`（无 BOM），声明省略 `encoding` 属性。

第四、五条验证正常往返与清理命名空间：`deserialize_roundtrip_restores_mapped_fields_secret_stays_null_bool=true` 确认反序列化后类型名为 `BasicDemoOrder`，`Id`、`Customer`、`Note` 精确复原且 `Secret` 为 `$null`；`serializer_namespaces_empty_default_suppresses_xsd_and_xsi_bool=true` 验证 `$ns.Add('', '')` 后输出含干净的 `<Order id="7">` 且不含 `xmlns:xsd`/`xmlns:xsi`。

第六、七条测试 `XmlSerializerNamespaces` 的非直觉映射行为：`empty_default_namespace_mapping_ignored_for_empty_ns_root_element_bool=true` 证明 `$ns.Add('', 'urn:devtips:order')` 对空命名空间根类不会生成 `xmlns` 设为 `"urn:..."`，根仍是 `<Order id="7">`；`named_prefix_namespace_adds_xmlns_decl_but_root_stays_unprefixed_bool=true` 验证 `$ns.Add('o', 'urn:order-ns')` 产出 `<Order xmlns:o="urn:order-ns" id="7">`——声明在、根元素标签仍无前缀。

最后三条核对错误链、默认值与容错：`utf8_bytes_with_utf16_declaration_fail_deserialize_with_inner_xmlexception_bool=true` 把 UTF-16 声明字符串编码为 UTF-8 字节流喂 `Deserialize`，确认抛出的异常链同时包含 `System.Xml.XmlException` 和 `System.InvalidOperationException`；`missing_element_gives_null_ref_missing_attribute_gives_zero_int_bool=true` 验证缺 `<Note>` 时引用类型为 `$null`、缺 `id` 属性时 `int` 默认为 `0`；`unknown_child_ignored_wrong_root_throws_invalidoperation_with_root_name_bool=true` 对比未知子元素 `<UnknownExtra>` 被静默忽略（`Id` 设为 `5`、`Customer` 设为 `'C'` 正常读出）与 `<WrongRoot>` 触发 `InvalidOperationException` 链（内层消息含 `'WrongRoot'`）的区别。

## 常见报错与排查对照

在 PowerShell 中使用 `XmlSerializer` 时最常见的六个坑与正确做法：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用 `StringWriter` 生成 XML 后直接用 `Set-Content -Encoding UTF8` 或 `[IO.File]::WriteAllText` 存盘 | 字符串声明写的是 `encoding="utf-16"`，落盘字节却是 UTF-8；无 BOM 时再按流 `Deserialize` 会抛 `XmlException`（缺 Unicode BOM 不能切 Unicode） | 直接对 `FileStream`/`MemoryStream` 调 `Serialize`；或用 `StreamWriter(stream, UTF8Encoding($true))` 包装，让声明与真实字节编码一致 |
| 以为 `tls`/`Deserialize` 不匹配会简单返回空或只看外层 `catch` 消息 | `Deserialize` 失败直接抛异常，且 PowerShell 最外层常是 `MethodInvocationException`，消息只有「XML 文档有错误」 | 用 `try/catch` 包住并在异常处理里沿 `$_.Exception.InnerException` 链遍历检查具体类型（`XmlException`/`FormatException`/`InvalidOperationException`） |
| 以为 `$ns.Add('', '')` 能把非空 `XmlRoot(Namespace="...")` 也压成无命名空间 XML | 非空命名空间压不掉，序列化器自动生成 `q1` 前缀写成 `<q1:Order xmlns:q1="...">` 保留命名空间 URI | 不需要命名空间时在类的 `[XmlRoot("Name")]` 里不要写 `Namespace=`（保持空命名空间），`$ns.Add('', '')` 只用来清理 `xsd`/`xsi` |
| 想给空命名空间根元素加默认命名空间而调用 `$ns.Add('', 'urn:foo')` | 实测根元素依然是无命名空间的 `<Order>`，`urn:foo` 不会套到根元素上 | 给 `[XmlRoot]` 指定 `Namespace` 属性，或使用 `XmlSerializer(Type, defaultNamespace)` 双参数构造器 |
| 把 XML 里大小写不同的属性/元素名当成同一个字段 | XML 名称严格区分大小写：`ID="12"` 匹配不到 `[XmlAttribute("id")]`（`Id` 保持 `0`），`<customer>` 匹配不到 `Customer`（为 `$null`） | POCO 特性上的名称字符串与对方 XSD/样例 XML 逐字符核对一致；对接前用样例 XML 做一次字段非空断言测试 |
| 看到 `int` 属性反序列化后是 `0` 以为 XML 里写了 `0` | XML 里漏写该属性（或大小写写错）时，`int` 值类型也会默认变成 `0`，与显式写 `0` 无法区分 | 对「必须区分未提供与显式零值」的字段，在 POCO 中用可空类型 `int?` 或按 XmlSerializer 约定加 `public bool IdSpecified` 属性控制 |

## 进阶验证：`XmlRoot` 命名空间与 `q1` 前缀退化往返、泛型 `List` 重复元素映射、大小写敏感实证、未知属性容忍、双参构造器默认命名空间、`UTF8Encoding` 控制 BOM 与声明、`FormatException` 内层根因

进阶脚本在 PowerShell 5.1 全新子进程中定义两个不同命名空间配置的类，用 10 组实验覆盖命名空间底层行为、集合序列化结构、XML 名称匹配大小写、UTF-8 BOM 精确字节控制以及字段类型转换失败的异常链根因。

```powershell
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Xml

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

function Has-InnerType([object]$ExObj, [string]$FullName) {
    $cur = $ExObj
    while ($null -ne $cur) {
        if ($cur.GetType().FullName -eq $FullName) { return $true }
        $cur = $cur.InnerException
    }
    return $false
}

$cs = @'
using System;
using System.Xml.Serialization;

[XmlRoot("Order", Namespace="urn:devtips:order")]
public class AdvNsOrder {
    [XmlElement("Customer")]
    public string Customer { get; set; }

    [XmlAttribute("id")]
    public int Id { get; set; }
}

[XmlRoot("Order")]
public class AdvPlainOrder {
    [XmlAttribute("id")]
    public int Id { get; set; }

    [XmlElement("Customer")]
    public string Customer { get; set; }

    [XmlElement("Item")]
    public System.Collections.Generic.List<string> Items { get; set; }
}
'@
Add-Type -TypeDefinition $cs -ReferencedAssemblies @('System.dll', 'System.Xml.dll') -ErrorAction Stop

$serNs = New-Object System.Xml.Serialization.XmlSerializer([AdvNsOrder])
$no = New-Object AdvNsOrder
$no.Customer = 'C1'
$no.Id = 3

$swN = New-Object System.IO.StringWriter
try { $serNs.Serialize($swN, $no) } finally { $swN.Dispose() }
$xmlNs = $swN.ToString()
$a1 = $xmlNs.Contains('xmlns="urn:devtips:order"') -and $xmlNs.Contains('id="3"')
Emit 'xmlroot_namespace_attribute_emits_default_xmlns_on_root_bool' $a1

$nsSup = New-Object System.Xml.Serialization.XmlSerializerNamespaces
$nsSup.Add('', '')
$swN2 = New-Object System.IO.StringWriter
try { $serNs.Serialize($swN2, $no, $nsSup) } finally { $swN2.Dispose() }
$xmlSupNs = $swN2.ToString()
$b1 = $xmlSupNs.Contains('Order ') -and $xmlSupNs.Contains('xmlns:') -and $xmlSupNs.Contains('="urn:devtips:order"')
$b2 = -not $xmlSupNs.Contains('xmlns="urn:devtips:order"') -and -not $xmlSupNs.Contains('<Order ')
$srSupBack = [System.IO.StringReader]::new($xmlSupNs)
$backSupNs = $null
try { $backSupNs = $serNs.Deserialize($srSupBack) } finally { $srSupBack.Dispose() }
$b3 = ($null -ne $backSupNs) -and ($backSupNs.Id -eq 3) -and ($backSupNs.Customer -eq 'C1')
Emit 'cannot_suppress_nonempty_namespace_falls_back_to_generated_prefix_and_roundtrips_bool' ($b1 -and $b2 -and $b3)

$serPlain = New-Object System.Xml.Serialization.XmlSerializer([AdvPlainOrder])
$po = New-Object AdvPlainOrder
$po.Id = 8
$po.Customer = 'Cust8'
$po.Items = [System.Collections.Generic.List[string]]::new()
$po.Items.Add('alpha')
$po.Items.Add('beta')

$swL = New-Object System.IO.StringWriter
try { $serPlain.Serialize($swL, $po) } finally { $swL.Dispose() }
$xmlL = $swL.ToString()
$c1a = ([regex]::Matches($xmlL, '<Item>')).Count -eq 2
$c1b = $xmlL.Contains('<Item>alpha</Item>') -and $xmlL.Contains('<Item>beta</Item>')
Emit 'generic_list_string_serializes_repeated_item_elements_bool' ($c1a -and $c1b)

$srL = New-Object System.IO.StringReader($xmlL)
try { $backL = $serPlain.Deserialize($srL) } finally { $srL.Dispose() }
$d1a = ($backL.Items.Count -eq 2) -and ($backL.Items[0] -eq 'alpha') -and ($backL.Items[1] -eq 'beta')
$d1b = ($backL.Id -eq 8) -and ($backL.Customer -eq 'Cust8')
Emit 'list_roundtrip_preserves_order_count_and_sibling_fields_bool' ($d1a -and $d1b)

$srCase = New-Object System.IO.StringReader('<Order ID="12"><Customer>X</Customer></Order>')
try { $bc = $serPlain.Deserialize($srCase) } finally { $srCase.Dispose() }
$srCase2 = New-Object System.IO.StringReader('<Order id="12"><customer>lower</customer></Order>')
try { $bc2 = $serPlain.Deserialize($srCase2) } finally { $srCase2.Dispose() }
$e1a = ($bc.Id -eq 0) -and ($bc.Customer -eq 'X')
$e1b = ($bc2.Id -eq 12) -and ($null -eq $bc2.Customer)
Emit 'xml_attribute_and_element_name_matching_is_case_sensitive_bool' ($e1a -and $e1b)

$srNoAttr = New-Object System.IO.StringReader('<Order id="12" extraAttr="ignored"><Customer>Y</Customer></Order>')
$noAttrThrew = $false
try { $bn = $serPlain.Deserialize($srNoAttr) } catch { $noAttrThrew = $true } finally { $srNoAttr.Dispose() }
$f1 = (-not $noAttrThrew) -and ($bn.Id -eq 12) -and ($bn.Customer -eq 'Y')
Emit 'unknown_extra_xml_attribute_tolerated_without_exception_bool' $f1

$serCustom = [System.Xml.Serialization.XmlSerializer]::new([AdvPlainOrder], 'urn:ctor-ns')
$poC = New-Object AdvPlainOrder
$poC.Id = 21
$poC.Customer = 'CtorNs'
$swC = New-Object System.IO.StringWriter
try { $serCustom.Serialize($swC, $poC) } finally { $swC.Dispose() }
$xmlC = $swC.ToString()
$g1 = $xmlC.Contains('xmlns="urn:ctor-ns"') -and $xmlC.Contains('id="21"')
Emit 'serializer_two_arg_ctor_default_namespace_overrides_root_ns_bool' $g1

$encUtf8 = [System.Text.UTF8Encoding]::new($true)
$msBom = New-Object System.IO.MemoryStream
$streamWriter = [System.IO.StreamWriter]::new($msBom, $encUtf8)
try {
    $serPlain.Serialize($streamWriter, $po)
    $streamWriter.Flush()
    $bWithBom = $msBom.ToArray()
} finally {
    $streamWriter.Dispose()
    $msBom.Dispose()
}
$h0 = $bWithBom[0].ToString('x2')
$h1 = $bWithBom[1].ToString('x2')
$h2 = $bWithBom[2].ToString('x2')
$h3 = $bWithBom[3].ToString('x2')
$txtBom = [System.Text.Encoding]::UTF8.GetString($bWithBom, 3, $bWithBom.Length - 3)
$i1a = ($h0 -eq 'ef') -and ($h1 -eq 'bb') -and ($h2 -eq 'bf') -and ($h3 -eq '3c')
$i1b = $txtBom.Contains('encoding="utf-8"')
Emit 'explicit_streamwriter_utf8encoding_with_bom_controls_bytes_and_decl_bool' ($i1a -and $i1b)

$msBom2 = [System.IO.MemoryStream]::new([byte[]]$bWithBom)
try { $backBom = $serPlain.Deserialize($msBom2) } finally { $msBom2.Dispose() }
$j1 = ($backBom.Id -eq 8) -and ($backBom.Items.Count -eq 2) -and ($backBom.Items[1] -eq 'beta')
Emit 'utf8_bom_stream_roundtrip_deserializes_correctly_bool' $j1

$badXml = '<Order id="not-an-int"><Customer>Z</Customer></Order>'
$srBad = New-Object System.IO.StringReader($badXml)
$badIntEx = $null
try { $null = $serPlain.Deserialize($srBad) } catch { $badIntEx = $_.Exception } finally { $srBad.Dispose() }
$k1a = ($null -ne $badIntEx) -and (Has-InnerType $badIntEx 'System.InvalidOperationException')
$k1b = Has-InnerType $badIntEx 'System.FormatException'
Emit 'non_integer_attribute_text_throws_format_exception_inside_chain_bool' ($k1a -and $k1b)
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
xmlroot_namespace_attribute_emits_default_xmlns_on_root_bool=true
cannot_suppress_nonempty_namespace_falls_back_to_generated_prefix_and_roundtrips_bool=true
generic_list_string_serializes_repeated_item_elements_bool=true
list_roundtrip_preserves_order_count_and_sibling_fields_bool=true
xml_attribute_and_element_name_matching_is_case_sensitive_bool=true
unknown_extra_xml_attribute_tolerated_without_exception_bool=true
serializer_two_arg_ctor_default_namespace_overrides_root_ns_bool=true
explicit_streamwriter_utf8encoding_with_bom_controls_bytes_and_decl_bool=true
utf8_bom_stream_roundtrip_deserializes_correctly_bool=true
non_integer_attribute_text_throws_format_exception_inside_chain_bool=true
```

前两条深入非空命名空间的输出与退化规则：`xmlroot_namespace_attribute_emits_default_xmlns_on_root_bool=true` 验证 `[XmlRoot("Order", Namespace="urn:devtips:order")]` 默认序列化在根标签输出 `xmlns` 设为 `"urn:devtips:order"` 并保留 `id` 设为 `"3"`；`cannot_suppress_nonempty_namespace_falls_back_to_generated_prefix_and_roundtrips_bool=true` 对其使用 `$nsSup.Add('', '')` 后，实测输出变为带前缀的 `<q1:Order ... xmlns:q1="urn:devtips:order">`（子元素同样带 `q1:` 前缀）——没有 `xmlns` 设为 `"urn:..."` 默认声明但 `urn:devtips:order` 完整保留，且把这段带自动前缀的 XML 再交给同一个序列化器 `Deserialize` 后 `Id` 仍为 `3`、`Customer` 仍为 `'C1'`，证明前缀名称只是表示形式、命名空间 URI 才是匹配依据。

第三、四条验证泛型列表集合映射：`generic_list_string_serializes_repeated_item_elements_bool=true` 确认标了 `[XmlElement("Item")]` 的 `List<string>` 加入 `'alpha'`、`'beta'` 后，XML 里精确出现 2 个 `<Item>` 标签且内容分别为 `<Item>alpha</Item>`、`<Item>beta</Item>`；`list_roundtrip_preserves_order_count_and_sibling_fields_bool=true` 验证反序列化回来后列表 `Count` 为 2、第 0 项为 `'alpha'` 第 1 项为 `'beta'`，同级 `Id` 和 `Customer` 同步无损恢复。

第五、六条测试名称大小写敏感与未知属性宽容度：`xml_attribute_and_element_name_matching_is_case_sensitive_bool=true` 实测 `<Order ID="12">` 中 `Id` 保持默认值 `0`（大写 `ID` 不匹配小写 `id`）而 `Customer` 正常为 `'X'`，另一份小写 `<customer>` 则导致 `Customer` 为 `$null`、`Id` 为 `12`；`unknown_extra_xml_attribute_tolerated_without_exception_bool=true` 在根上额外塞一个 `extraAttr` 设为 `"ignored"` 属性，反序列化不抛错且已知字段 `Id`、`Customer` 正常读取。

第七到第十条验证编码构造器与类型转换异常链：`serializer_two_arg_ctor_default_namespace_overrides_root_ns_bool=true` 用 `[System.Xml.Serialization.XmlSerializer]::new([AdvPlainOrder], 'urn:ctor-ns')` 双参构造器对一个 `[XmlRoot("Order")]` 未设 `Namespace` 的类序列化，根 XML 中精确出现 `xmlns` 设为 `"urn:ctor-ns"` 且 `id` 设为 `"21"` 正常；`explicit_streamwriter_utf8encoding_with_bom_controls_bytes_and_decl_bool=true` 用 `StreamWriter` 配 `UTF8Encoding(true)` 序列化到 `MemoryStream`，实测前四字节 hex 依次为 `ef`、`bb`、`bf`、`3c`（BOM 后紧跟 `<`），声明含 `encoding` 设为 `"utf-8"`；`utf8_bom_stream_roundtrip_deserializes_correctly_bool=true` 把这份带 BOM 的字节原样交给 `Deserialize` 后 `Id` 为 `8`、列表 2 项且第二项精确为 `'beta'`；`non_integer_attribute_text_throws_format_exception_inside_chain_bool=true` 给 `int` 属性传 `id` 设为 `"not-an-int"`，验证异常链同时包含外层 `System.InvalidOperationException` 和根因 `System.FormatException`。

## 注意事项与适用边界

- 在 PowerShell 里用 `New-Object System.Xml.Serialization.XmlSerializer(...)` 传多个构造参数时，参数列表解析偶尔会因 PowerShell 参数模式产生歧义；建议统一使用静态方法式调用 `[System.Xml.Serialization.XmlSerializer]::new([YourType], 'namespace')`，类型明确且重载解析可靠。
- 把 `StreamWriter` 包装在 `MemoryStream` 上序列化时，必须确保在读取 `MemoryStream.ToArray()` 之前已经调用过 `$sw.Flush()`（或先 Dispose `$sw` 再取字节），且不要在释放 `$ms` 之后才调用 `$ms.ToArray()`——在 `finally` 释放前先取出字节数组最安全。
- `[XmlIgnore]` 字段、未提供的 XML 子元素和大小写不匹配的元素都会让引用类型字段保持 `$null`；下游代码直接对反序列化结果调 `.Trim()` 或拼接字符串前务必先判断 `$null`，避免触发 `NullReference` 相关错误。
- 本文实测系统区域设置为中文（简体），`XmlException`/`InvalidOperationException` 的 `Message` 文案是本地化的中文；跨语言/跨区域机器编写断言或监控规则时，请匹配异常类型 `FullName` 和稳定标识（如根名字面子串 `'WrongRoot'`、错误位置坐标），不要硬编码整句中文错误消息。
