---
title: PowerShell PSSerializer XML 往返：反序列化类型变化、Deserialized 前缀与 depth 参数边界
slug: ps-psserializer-xml-roundtrip-depth-typename
summary: 实测 PSSerializer 往返类型、深度与异常链。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-09-27'
publishedAt: '2026-09-27'
tags:
- powershell
- psserializer
- xml
- serialization
---

PowerShell 5.1 的 PSSerializer 用明文 XML 在内存中序列化对象，往返后简单值保持原类型，但数组统一变成 ArrayList、OrderedDictionary 变成 Hashtable、枚举变成底层整数，自定义类型名也会自动加上 Deserialized 前缀。

PSSerializer 是 PowerShell 远程通信与后台作业对象封送所用的内置序列化器，提供两个 Serialize 静态重载（单参数版本和带 Int32 深度版本）与一个接收字符串的 Deserialize 方法。它的 XML 并不是把 .NET 类型原样写回去再原样 new 出来的格式：哈希表写成 DCT 字典标签，普通自定义对象写成 MS 成员标签，数组用 LST 列表标签，反序列化器再按这些标签重建为 PowerShell 习惯的运行时结构。理解这一点能避免很多「为什么存之前是数组、读回来不能当强类型数组用」的困惑。

本次在本机 PowerShell 5.1.26100.10248 上做了纯内存往返探针（不落盘、不访问网络），最意外的发现是 Serialize 第二个参数 depth 的作用范围：对哈希表和 PSCustomObject 属性袋，depth 传 1、3 还是默认值产出的 XML 完全一样；而对普通 .NET 类的 CLR 属性对象，默认深度恰好是 1，超出深度的属性对象会被替换为 ToString 文本字符串。此外 depth 传 0 或负数会抛出包装过的 PSArgumentException，非法 XML 的异常链固定是 MethodInvocationException 包 XmlException，布尔字段内容非法时内层还会再包一层 FormatException。下面全部数值与类型名都来自实测输出。

## 操作与核心参数

下面这段代码在 Windows PowerShell 5.1 中直接运行，源码与输出全部为纯 ASCII。它在一个进程里依次完成 CLR 三节点链在两个显式深度下的序列化与反序列化、深度为 0 的异常捕获，以及字符串、哈希表、带自定义类型名的 PSCustomObject、整数数组、有序字典、枚举和深层哈希表的内存往返，最后对非法 XML 和深度 0 的异常链打印完整类型名。所有方法返回值都赋值或丢弃给变量接住，预期异常都在 try 与 catch 内消化，因此进程退出码为 0 且 stderr 为空，也不会创建任何临时文件。

```powershell
$ErrorActionPreference = 'Stop'
$S = [System.Management.Automation.PSSerializer]

function Get-ExChain([scriptblock]$Sb) {
    try {
        $null = & $Sb
        return 'NO_ERROR'
    } catch {
        $names = New-Object System.Collections.Generic.List[string]
        $ex = $_.Exception
        while ($null -ne $ex) {
            $null = $names.Add($ex.GetType().FullName)
            $ex = $ex.InnerException
        }
        return ($names -join ' -> ')
    }
}

Add-Type -TypeDefinition 'namespace DTCoreSer { public class Node { public string Label { get; set; } public Node Child { get; set; } public override string ToString() { return "CLR_NODE_STR"; } } }'
$n = New-Object DTCoreSer.Node
$n.Label = 'L1'
$n.Child = New-Object DTCoreSer.Node
$n.Child.Label = 'L2'
$n.Child.Child = New-Object DTCoreSer.Node
$n.Child.Child.Label = 'L3'
$xD1 = $S::Serialize($n, 1)
$xD2 = $S::Serialize($n, 2)
$oD1 = $S::Deserialize($xD1)
$oD2 = $S::Deserialize($xD2)
$chainDepth0 = Get-ExChain { $null = $S::Serialize($n, 0) }

$xHello = $S::Serialize('hello')
$rootLine = (($xHello -split "`n")[0]).Trim()

$xH = $S::Serialize(@{ name = 'dev'; count = 3 })
$hd = $S::Deserialize($xH)

$p = [pscustomobject]@{ Id = 9; Tag = 'core' }
$p.PSObject.TypeNames.Insert(0, 'DevTips.SampleRecord')
$xp = $S::Serialize($p)
$pd = $S::Deserialize($xp)

$arr = $S::Deserialize($S::Serialize([int[]]@(10, 20)))
$od = $S::Deserialize($S::Serialize([ordered]@{ a = 1; b = 2 }))
$en = $S::Deserialize($S::Serialize([DayOfWeek]::Friday))
$deepH = $S::Deserialize($S::Serialize(@{ a = @{ b = @{ c = 'deep' } } }, 1))

$chainBadXml = Get-ExChain { $null = $S::Deserialize('<not-xml') }

Write-Output ("xml_root_line = " + $rootLine)
Write-Output ("string_xml_contains_S_tag = " + $xHello.Contains('<S>hello</S>'))
Write-Output ("hashtable_back_type = " + $hd.GetType().FullName)
Write-Output ("hashtable_name_value = " + $hd['name'] + ", count_type = " + $hd['count'].GetType().FullName)
Write-Output ("custom_xml_has_T_tag = " + $xp.Contains('<T>DevTips.SampleRecord</T>'))
Write-Output ("deser_custom_typename0 = " + $pd.PSObject.TypeNames[0])
Write-Output ("int_array_back_type_and_count = " + $arr.GetType().FullName + " len=" + $arr.Count + " isArray=" + ($arr -is [array]))
Write-Output ("ordered_dict_back_type = " + $od.GetType().FullName)
Write-Output ("enum_friday_back_type_and_value = " + $en.GetType().FullName + " value=" + $en)
Write-Output ("hashtable_depth1_keeps_deep_c = " + $deepH.a.b.c)
Write-Output ("clr_xml_differs_between_depth1_and_2 = " + ($xD1 -ne $xD2))
Write-Output ("depth1_child_back_type_and_val = " + $oD1.Child.GetType().FullName + " val=" + $oD1.Child)
Write-Output ("depth2_child_type_label_and_l3_str = " + $oD2.Child.GetType().FullName + " label=" + $oD2.Child.Label + " l3type=" + $oD2.Child.Child.GetType().FullName + " l3val=" + $oD2.Child.Child)
Write-Output ("bad_xml_exception_chain = " + $chainBadXml)
Write-Output ("depth0_exception_chain = " + $chainDepth0)
```

| 类型兼容要点 | XML 标签特征与反序列化结果 | 类型兼容要点 |
|---|---|---|
| Serialize 与 Deserialize 签名 | Serialize 有单参和带 Int32 深度两个静态重载，均返回 String；Deserialize 接收 String 返回 Object | 第二参必须显式写整数或传入可转整型的值；深度参数最小合法值为 1 |
| 字符串、整数、布尔与空值四种标量 | 根元素 Objs 带版本与固定命名空间，子标签为 S、I32、B、Nil；反序列化保持原标量类型 | 简单标量类型保真度高；数字字符串 123 写成 S 标签回来仍是字符串而非整数 |
| 数组和单元素数组往返后的具体类型 | 数组带 TN 类型名加 LST 与元素标签，反序列化得到 ArrayList；单元素数组也是 ArrayList 且不是数组类型 | 读取元素用下标或 Count；需要强类型数组时自行调用类型转换，不要依赖 is array |
| 哈希表与有序字典的往返保型差异 | 哈希表写 DCT 与 En 项、Key 与 Value 属性节点；有序字典写 OrderedDictionary 类型名，但回来变成 Hashtable | 键值用方括号索引或点号访问；依赖插入顺序的逻辑不要指望 OrderedDictionary 往返保型 |
| PSCustomObject 与自定义类型名 | 属性写 MS 下的名称属性节点；插入的自定义类型名在 XML 的 T 标签中无前缀，反序列化后 TypeNames 全部加 Deserialized 点号前缀 | 用 pstypenames 或 PSObject.TypeNames 判断来源类型时匹配带 Deserialized 前缀的完整名称 |
| DateTime、Guid、枚举与异常链 | DT、G、D、C 标签分别还原为 DateTime、Guid、Decimal、Char；枚举写 ToString 加整数节点，回来变成 Int32 | 枚举还原后需手动强转回枚举类型；捕获反序列化错误时按 InnerException 链类型判断而非本地消息 |

## 把自定义记录对象经 PSSerializer 存入内存字符串再读回时核对类型与元数据

假设你在 PowerShell 5.1 脚本里把一批配置记录先序列化成 XML 字符串放进缓存变量，稍后反序列化回来做属性判断和类型分支。如果原对象是普通哈希表，往返后你拿到的依然是 Hashtable（is hashtable 为真），可以用方括号按键名取值也可以用点号访问键（实测 hd.name 与 hd 索引 name 都返回 dev），整数值 3 读回来 GetType 是 Int32，布尔值 false 对应 B 标签读回来是 Boolean。不过 XML 里的键值顺序按哈希表内部枚举顺序排列（实测键 count 与 name 在输出里和字面量书写顺序不同），所以不要靠 XML 文本里 En 节点的先后顺序判断哈希表内容。

如果记录是 PSCustomObject，序列化产物里 TN 列出 System.Management.Automation.PSCustomObject 与 System.Object 两层类型名，属性放在 MS 节点下，例如 S 标签带 N 属性写 Name，I32 标签带 N 属性写 Age。反序列化回来的对象 is PSCustomObject 为真，Age 仍是 Int32 30，嵌套在里面的哈希表仍是 Hashtable。但一旦你检查它的类型名集合（PSObject.TypeNames 或 pstypenames 两个属性在本机指向同一序列），会发现元素并不是原来的 PSCustomObject 全名，而是前面被统一加上了 Deserialized. 前缀的两个字符串：Deserialized.System.Management.Automation.PSCustomObject 和 Deserialized.System.Object。若你在序列化前用 TypeNames.Insert 在第 0 位插入自定义名称 DevTips.SampleRecord，XML 的 T 标签里写的是不带前缀的 DevTips.SampleRecord，而反序列化后的 TypeNames 第 0 项变成 Deserialized.DevTips.SampleRecord，后面仍跟着 Deserialized.PSCustomObject 与 Deserialized.Object 两项。如果你清空 TypeNames 后只添加一个自定义名称，XML 的 TN 里就只出现这一个 T 标签，反序列化后 TypeNames.Count 只有 1，但对象本身依然可以用 is PSCustomObject 判定为真并读取属性。

数组与有序字典是另一类高发误判点。本机把 Int32 数组（3 个元素）序列化后反序列化，得到的是 System.Collections.ArrayList，is array 判断为 False，连单元素数组（只有 7 一个元素）反序列化后也是 Count 为 1 的 ArrayList 而不是数组；字符串数组同理变成 ArrayList 但每个元素仍是 String。有序字典 OrderedDictionary 在 XML 的 T 标签里保留了它的完整类型名，读回来后却变成 Hashtable（BaseObject 类型也是 Hashtable）。好消息是字符串与整数的区分在 XML 标签层面是清晰的：同为 123，字符串存成 S 标签、整数存成 I32 标签，往返后类型严格分开；XML 特殊字符如尖括号与和号会被转义为 XML 实体，属于纯文本转义而不是加密，序列化后的 XML 里肉眼可以直接读到属性值原文。

异常处理方面不要用字符串匹配中文报错文案（不同系统区域设置下文案会乱码或变化）。实测调用静态方法触发非 PowerShell 原生异常时，外层异常类型统一是 MethodInvocationException：传非 XML 文本、未闭合标签、空字符串、只有空壳 Objs 但缺内容或缺命名空间的合法 XML，InnerException 都是 System.Xml.XmlException（缺命名空间的 Objs 同样落入这一类）；如果外层 XML 结构正确但元素值不合法（例如 B 标签里写非布尔文本、I32 标签里写非数字文本），链条会延伸成 MethodInvocationException、XmlException、FormatException 三层。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'

$S = [System.Management.Automation.PSSerializer]
$script:order = New-Object System.Collections.Generic.List[string]
$script:results = @{}

function Add-Check {
    param([string]$Name, [scriptblock]$Body)
    try {
        $res = @(& $Body)
        $ok = ($res.Count -eq 1 -and [bool]$res[0])
    } catch {
        $ok = $false
    }
    $null = $script:order.Add($Name)
    $script:results[$Name] = $ok
}

function Get-ExChain([scriptblock]$Sb) {
    try {
        $null = & $Sb
        return 'NO_ERROR'
    } catch {
        $names = New-Object System.Collections.Generic.List[string]
        $ex = $_.Exception
        while ($null -ne $ex) {
            $null = $names.Add($ex.GetType().FullName)
            $ex = $ex.InnerException
        }
        return ($names -join ' -> ')
    }
}

Add-Check 'overloads_signatures_and_primitive_string_return_type' {
    $pub = [System.Reflection.BindingFlags]::Public -bor [System.Reflection.BindingFlags]::Static
    $serMethods = @($S.GetMethods($pub) | Where-Object { $_.Name -eq 'Serialize' })
    $desMethods = @($S.GetMethods($pub) | Where-Object { $_.Name -eq 'Deserialize' })
    $ser1 = $S.GetMethod('Serialize', [type[]]@([object]))
    $ser2 = $S.GetMethod('Serialize', [type[]]@([object], [int]))
    $des1 = $S.GetMethod('Deserialize', [type[]]@([string]))
    $hasOverloads = ($null -ne $ser1 -and $null -ne $ser2 -and $null -ne $des1 -and $serMethods.Count -eq 2 -and $desMethods.Count -eq 1)
    $retOk = ($ser1.ReturnType.FullName -eq 'System.String' -and $ser2.ReturnType.FullName -eq 'System.String' -and $des1.ReturnType.FullName -eq 'System.Object')
    $x = $S::Serialize('hello')
    $back = $S::Deserialize($x)
    return ($hasOverloads -and $retOk -and $x.GetType().FullName -eq 'System.String' -and $back -is [string] -and $back -eq 'hello')
}

Add-Check 'root_objs_version_namespace_and_primitive_tags' {
    $xs = $S::Serialize('hello')
    $xi = $S::Serialize(42)
    $xb = $S::Serialize($true)
    $ns = 'xmlns="http://schemas.microsoft.com/powershell/2004/04"'
    $bi = $S::Deserialize($xi)
    $bb = $S::Deserialize($xb)
    return ($xs.Contains('<Objs Version="1.1.0.1"') -and $xs.Contains($ns) -and $xs.Contains('<S>hello</S>') -and $xs.Contains('</Objs>') -and $xi.Contains('<I32>42</I32>') -and $xb.Contains('<B>true</B>') -and $bi.GetType().FullName -eq 'System.Int32' -and $bi -eq 42 -and $bb.GetType().FullName -eq 'System.Boolean' -and $bb -eq $true)
}

Add-Check 'null_roundtrip_nil_tag_and_strict_null' {
    $xn = $S::Serialize($null)
    $nd = $S::Deserialize($xn)
    return ($xn.Contains('<Nil />') -and $null -eq $nd)
}

Add-Check 'int_array_roundtrip_arraylist_likes_tags_and_single_element' {
    $xa = $S::Serialize([int[]]@(1, 2, 3))
    $arr = $S::Deserialize($xa)
    $x1 = $S::Serialize([int[]]@(7))
    $one = $S::Deserialize($x1)
    return ($xa.Contains('<T>System.Int32[]</T>') -and $xa.Contains('<LST>') -and $xa.Contains('<I32>2</I32>') -and $arr.GetType().FullName -eq 'System.Collections.ArrayList' -and -not ($arr -is [array]) -and $arr.Count -eq 3 -and $arr[1] -eq 2 -and $arr.psobject.BaseObject.GetType().FullName -eq 'System.Collections.ArrayList' -and $x1.Contains('<LST>') -and $one.GetType().FullName -eq 'System.Collections.ArrayList' -and $one.Count -eq 1 -and -not ($one -is [array]))
}

Add-Check 'string_array_roundtrip_arraylist_and_element_types' {
    $xs = $S::Serialize([string[]]@('alpha', 'beta'))
    $sa = $S::Deserialize($xs)
    return ($xs.Contains('<T>System.String[]</T>') -and $sa.GetType().FullName -eq 'System.Collections.ArrayList' -and $sa.Count -eq 2 -and $sa[0] -eq 'alpha' -and $sa[1] -eq 'beta' -and $sa[0].GetType().FullName -eq 'System.String')
}

Add-Check 'hashtable_dct_en_tags_and_key_value_roundtrip_types' {
    $h = @{ name = 'dev'; count = 3; ok = $false }
    $xh = $S::Serialize($h)
    $hd = $S::Deserialize($xh)
    return ($xh.Contains('<T>System.Collections.Hashtable</T>') -and $xh.Contains('<DCT>') -and $xh.Contains('<En>') -and $xh.Contains('<S N="Key">name</S>') -and $xh.Contains('<S N="Value">dev</S>') -and $xh.Contains('<I32 N="Value">3</I32>') -and $xh.Contains('<B N="Value">false</B>') -and $hd.GetType().FullName -eq 'System.Collections.Hashtable' -and $hd -is [hashtable] -and $hd['name'] -eq 'dev' -and $hd.name -eq 'dev' -and $hd['count'] -is [int] -and $hd['ok'] -eq $false -and $hd.Keys.Count -eq 3)
}

Add-Check 'pscustomobject_ms_tags_and_deserialized_typenames_prefix' {
    $p = [pscustomobject]@{ Name = 'Alice'; Age = 30 }
    $xp = $S::Serialize($p)
    $pd = $S::Deserialize($xp)
    $tn = $pd.PSObject.TypeNames
    return ($xp.Contains('<T>System.Management.Automation.PSCustomObject</T>') -and $xp.Contains('<MS>') -and $xp.Contains('<S N="Name">Alice</S>') -and $xp.Contains('<I32 N="Age">30</I32>') -and $pd -is [pscustomobject] -and $pd.Name -eq 'Alice' -and $pd.Age -eq 30 -and $pd.Age.GetType().FullName -eq 'System.Int32' -and $tn.Count -eq 2 -and $tn[0] -eq 'Deserialized.System.Management.Automation.PSCustomObject' -and $tn[1] -eq 'Deserialized.System.Object')
}

Add-Check 'plaintext_values_xml_escaped_not_encrypted_and_types_preserved' {
    $h = @{ s = '123'; i = 123; lt = '<tag>&' }
    $xh = $S::Serialize($h)
    $hb = $S::Deserialize($xh)
    return ($xh.Contains('&lt;tag&gt;&amp;') -and -not $xh.Contains('<S N="Value"><tag>&</S>') -and $xh.Contains('<S N="Value">123</S>') -and $xh.Contains('<I32 N="Value">123</I32>') -and $hb.s.GetType().FullName -eq 'System.String' -and $hb.s -eq '123' -and $hb.i.GetType().FullName -eq 'System.Int32' -and $hb.lt -eq '<tag>&')
}

Add-Check 'invalid_xml_and_wrong_root_all_chain_to_xmlexception' {
    $c1 = Get-ExChain { $S::Deserialize('not xml at all') }
    $c2 = Get-ExChain { $S::Deserialize('<unclosed>') }
    $c3 = Get-ExChain { $S::Deserialize('<Objs></Objs>') }
    $c4 = Get-ExChain { $S::Deserialize('') }
    $c5 = Get-ExChain { $S::Deserialize('<Objs><S>hi</S></Objs>') }
    $exp = 'System.Management.Automation.MethodInvocationException -> System.Xml.XmlException'
    return ($c1 -eq $exp -and $c2 -eq $exp -and $c3 -eq $exp -and $c4 -eq $exp -and $c5 -eq $exp)
}

Add-Check 'datetime_guid_decimal_char_special_tags_and_types_roundtrip' {
    $dt = [DateTime]::new(2026, 9, 27, 12, 34, 56, [DateTimeKind]::Utc)
    $g = [Guid]::new('11111111-2222-3333-4444-555555555555')
    $sp = [pscustomobject]@{ DT = $dt; G = $g; Dec = [decimal]12.5; Ch = [char]'X' }
    $x = $S::Serialize($sp)
    $o = $S::Deserialize($x)
    return ($x.Contains('<DT N="DT">2026-09-27T12:34:56Z</DT>') -and $x.Contains('<G N="G">11111111-2222-3333-4444-555555555555</G>') -and $x.Contains('<D N="Dec">12.5</D>') -and $x.Contains('<C N="Ch">88</C>') -and $o.DT.GetType().FullName -eq 'System.DateTime' -and $o.DT.Kind -eq [DateTimeKind]::Utc -and $o.DT -eq $dt -and $o.G.GetType().FullName -eq 'System.Guid' -and $o.G -eq $g -and $o.Dec.GetType().FullName -eq 'System.Decimal' -and $o.Dec -eq [decimal]12.5 -and $o.Ch.GetType().FullName -eq 'System.Char' -and $o.Ch -eq [char]'X')
}

if ($script:order.Count -ne 10) { throw "Expected 10 checks, got $($script:order.Count)" }
foreach ($k in $script:order) {
    $v = if ($script:results[$k]) { 'true' } else { 'false' }
    Write-Output "$k=$v"
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
overloads_signatures_and_primitive_string_return_type=true
root_objs_version_namespace_and_primitive_tags=true
null_roundtrip_nil_tag_and_strict_null=true
int_array_roundtrip_arraylist_likes_tags_and_single_element=true
string_array_roundtrip_arraylist_and_element_types=true
hashtable_dct_en_tags_and_key_value_roundtrip_types=true
pscustomobject_ms_tags_and_deserialized_typenames_prefix=true
plaintext_values_xml_escaped_not_encrypted_and_types_preserved=true
invalid_xml_and_wrong_root_all_chain_to_xmlexception=true
datetime_guid_decimal_char_special_tags_and_types_roundtrip=true
```

![PowerShell PSSerializer XML 往返：反序列化类型变化、Deserialized 前缀与 depth 参数边界 终端实测输出截图](/images/ps-psserializer-xml-roundtrip-depth-typename-output.png)

基础脚本在 PowerShell 5.1 沙盒中执行，十个检查键全部输出 true，没有任何文件写入。下面按真实输出键解释对应实测依据：

- 方法与标量根结构：`overloads_signatures_and_primitive_string_return_type` 通过反射验证公共静态方法里 Serialize 恰好 2 个重载、Deserialize 恰好 1 个重载，两个 Serialize 的返回类型都是 System.String，Deserialize 返回类型声明为 System.Object，序列化字符串输出本身是 String 且反序列化回字符串。`root_objs_version_namespace_and_primitive_tags` 检查根标签 Objs 的版本 1.1.0.1 属性与 PowerShell XML 命名空间，确认字符串、整数 42、布尔真分别写成 S、I32、B 标签，反序列化后的运行时类型精确是 String、Int32、Boolean。`null_roundtrip_nil_tag_and_strict_null` 确认空值序列化出 Nil 自闭合标签，反序列化回来与 null 严格相等。
- 数组往返类型：`int_array_roundtrip_arraylist_likes_tags_and_single_element` 和 `string_array_roundtrip_arraylist_and_element_types` 固定了数组不还原为原强类型数组的事实——XML 里 TN 写着 System.Int32[] 或 System.String[] 并带 LST 标签，但反序列化后 GetType().FullName 都是 System.Collections.ArrayList，is array 都是 False，BaseObject 也是 ArrayList；整数数组计数为 3 且第二个元素为 2，字符串数组两个元素都是 String 且值不变。单元素整数数组同样保持 ArrayList 包装与 Count 等于 1。
- 哈希表与自定义对象：`hashtable_dct_en_tags_and_key_value_roundtrip_types` 验证 DCT、En、Key 与 Value 标签结构以及 B 标签布尔值写法，反序列化回来 is hashtable 为真、键名点访问与索引访问一致、布尔值为假且 Keys 计数为 3。`pscustomobject_ms_tags_and_deserialized_typenames_prefix` 确认 PSCustomObject 使用 MS 成员标签，往返后属性值与数值类型保留，TypeNames 长度恰为 2 且依次是带 Deserialized 前缀的 PSCustomObject 与 System.Object。
- 明文可读与异常链：`plaintext_values_xml_escaped_not_encrypted_and_types_preserved` 把三个易混值放在一起：字符串 123 写 S 标签回来是 String、整数 123 写 I32 标签回来是 Int32，含尖括号和和号的字符串在 XML 中呈现为实体转义文本、原文不以未转义标签形式出现，反序列化后又精确还原原始字符。`invalid_xml_and_wrong_root_all_chain_to_xmlexception` 对五类坏输入（普通非 XML 文本、未闭合标签、空 Objs 标签、空字符串、缺命名空间的 Objs 包字符串）逐一取异常类型链，结果都精确等于 MethodInvocationException 箭头连接 System.Xml.XmlException。
- 特殊值类型还原：`datetime_guid_decimal_char_special_tags_and_types_roundtrip` 验证四个专用标签与往返类型：UTC 时间写成带 Z 后缀的 DT 标签，回来 Kind 仍为 Utc 且与原始时间用等号比较为真；Guid 写 G 标签还原为 System.Guid；Decimal 12.5 写 D 标签还原为 System.Decimal；字符 X 写 C 标签且内容是编码值 88，回来类型是 System.Char 且值仍是 X。

## 常见报错与排查对照

PSSerializer 的报错链条结构稳定，但序列化往返中的类型变形多数不会报错。排查时优先核对反序列化后的实际类型与 TypeNames，再看 XML 标签结构。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 反序列化回来的数组强转失败或不能直接用数组方法 | 反序列化器把 LST 列表标签统一重建为 ArrayList，即使 XML 类型名写的是数组类型 | 用数组下标和 Count 访问；确需强类型数组时用类型字面量显式转换（如 [int[]] 转换） |
| 按原类型名匹配 pstypenames 全部落空 | 反序列化器给 TN 中的每个类型名都加上 Deserialized 前缀再放进 TypeNames | 匹配带 Deserialized. 前缀的名称，或改用属性结构判断记录字段是否存在 |
| 序列化枚举后再读回比较枚举名失败 | 枚举以类型名加 ToString 文本加整数值的 Obj 结构保存，反序列化还原的是底层整数值 | 读回后显式强转为原枚举类型，例如 [DayOfWeek] 转换，或在判断时比较数值 |
| 给 Serialize 传深度 0 或负数时报参数异常 | 深度参数要求大于等于 1，底层校验失败抛 PSArgumentException 并被外层包装 | try 与 catch 捕获后检查 InnerException 链上的类型全名是否为 PSArgumentException，不要比对本地化文本 |
| Deserialize 解析看似合法的 XML 仍报异常 | XML 必须匹配 PowerShell 序列化命名空间、根结构及元素内容类型，空 Objs 也会触发读取失败 | 检查根命名空间是否为 PowerShell 序列化命名空间，并沿 InnerException 链确认是 XmlException 还是 FormatException |
| 有序字典往返后遍历顺序发生不确定变化 | 有序字典被反序列化器重建为普通 Hashtable，丢失了 OrderedDictionary 类型与顺序保证 | 需要保序的场景改用有序键列表加哈希表、或序列化为带顺序索引的数组结构保存 |

## 进阶实测：CLR 属性 depth 截断、属性袋免疫深度与枚举/字典降型细节

进阶脚本把焦点放在 depth 参数到底管什么，以及反序列化器在容器与特殊类型上的精确还原规则。脚本通过 Add-Type 定义了一个只有 Label 和 Child 两个属性的普通 .NET 类并覆写 ToString 返回固定字符串 CLR_NODE_STR，构造三层节点链（L1 指向 L2、L2 指向 L3），用同一个双参数 Serialize 重载分别传 1 和 2 观察嵌套对象在第几层变成字符串。同时对比哈希表与 PSCustomObject 属性袋在不同深度下 XML 是否逐字节相等，并验证类型名清空重插、枚举值降型、异常链最内层 FormatException 等精确边界。

```powershell
$ErrorActionPreference = 'Stop'

$S = [System.Management.Automation.PSSerializer]
$script:order = New-Object System.Collections.Generic.List[string]
$script:results = @{}

try {
    Add-Type -TypeDefinition 'namespace DevTipsSerProbe { public class Node { public string Label { get; set; } public Node Child { get; set; } public override string ToString() { return "CLR_NODE_STR"; } } }' -ErrorAction Stop
    $script:clrReady = $true
} catch {
    $script:clrReady = $false
}

function New-NodeChain {
    $n1 = New-Object DevTipsSerProbe.Node
    $n1.Label = 'L1'
    $n2 = New-Object DevTipsSerProbe.Node
    $n2.Label = 'L2'
    $n3 = New-Object DevTipsSerProbe.Node
    $n3.Label = 'L3'
    $n1.Child = $n2
    $n2.Child = $n3
    return $n1
}

function Add-Check {
    param([string]$Name, [scriptblock]$Body)
    try {
        $res = @(& $Body)
        $ok = ($res.Count -eq 1 -and [bool]$res[0])
    } catch {
        $ok = $false
    }
    $null = $script:order.Add($Name)
    $script:results[$Name] = $ok
}

function Get-ExChain([scriptblock]$Sb) {
    try {
        $null = & $Sb
        return 'NO_ERROR'
    } catch {
        $names = New-Object System.Collections.Generic.List[string]
        $ex = $_.Exception
        while ($null -ne $ex) {
            $null = $names.Add($ex.GetType().FullName)
            $ex = $ex.InnerException
        }
        return ($names -join ' -> ')
    }
}

Add-Check 'clr_depth_default_equals_one_and_child_stringified_to_tostring' {
    if (-not $script:clrReady) { return $false }
    $n = New-NodeChain
    $xd = $S::Serialize($n)
    $x1 = $S::Serialize($n, 1)
    $x2 = $S::Serialize($n, 2)
    return ($xd -eq $x1 -and $xd -ne $x2 -and $x1.Contains('<Props>') -and $x1.Contains('<S N="Label">L1</S>') -and $x1.Contains('<S N="Child">CLR_NODE_STR</S>') -and -not $x1.Contains('L2') -and -not $x1.Contains('L3'))
}

Add-Check 'clr_depth_two_and_three_truncate_beyond_limit_to_tostring_string' {
    if (-not $script:clrReady) { return $false }
    $n = New-NodeChain
    $x2 = $S::Serialize($n, 2)
    $x3 = $S::Serialize($n, 3)
    $o2 = $S::Deserialize($x2)
    $o3 = $S::Deserialize($x3)
    return ($x2.Contains('<S N="Label">L2</S>') -and -not $x2.Contains('L3') -and $x3.Contains('<S N="Label">L3</S>') -and $x3.Contains('<Nil N="Child" />') -and $o2.Child.GetType().FullName -eq 'System.Management.Automation.PSObject' -and $o2.Child.Label -eq 'L2' -and $o2.Child.Child.GetType().FullName -eq 'System.String' -and $o2.Child.Child -eq 'CLR_NODE_STR' -and $o3.Child.Child.Label -eq 'L3' -and $null -eq $o3.Child.Child.Child)
}

Add-Check 'clr_depth_zero_and_negative_throw_psargumentexception_inner' {
    $c0 = Get-ExChain { $null = $S::Serialize(@{ a = 1 }, 0) }
    $cm1 = Get-ExChain { $null = $S::Serialize(@{ a = 1 }, -1) }
    $exp = 'System.Management.Automation.MethodInvocationException -> System.Management.Automation.PSArgumentException'
    return ($c0 -eq $exp -and $cm1 -eq $exp)
}

Add-Check 'hashtable_and_pscustomobject_property_bags_ignore_depth_argument' {
    $deep = @{ a = @{ b = @{ c = 'deep' } } }
    $dh1 = $S::Serialize($deep, 1)
    $dh3 = $S::Serialize($deep, 3)
    $dhDef = $S::Serialize($deep)
    $odh = $S::Deserialize($dh1)
    $psc = [pscustomobject]@{ l1 = [pscustomobject]@{ l2 = [pscustomobject]@{ l3 = 'end' } } }
    $dp1 = $S::Serialize($psc, 1)
    $dp4 = $S::Serialize($psc, 4)
    $ops = $S::Deserialize($dp1)
    return ($dh1 -eq $dh3 -and $dh1 -eq $dhDef -and $odh.a.b.c -eq 'deep' -and $odh.a.b.c.GetType().FullName -eq 'System.String' -and $dp1 -eq $dp4 -and $ops.l1.l2.l3 -eq 'end')
}

Add-Check 'custom_typename_inserted_xml_t_unprefixed_deser_dot_prefixed' {
    $c = [pscustomobject]@{ Id = 7; Label = 'row' }
    $c.PSObject.TypeNames.Insert(0, 'DevTips.SampleRecord')
    $xc = $S::Serialize($c)
    $cd = $S::Deserialize($xc)
    $tn = $cd.PSObject.TypeNames
    return ($xc.Contains('<T>DevTips.SampleRecord</T>') -and -not $xc.Contains('<T>Deserialized.DevTips.SampleRecord</T>') -and $xc.Contains('<T>DevTips.SampleRecord</T>') -and $tn.Count -eq 3 -and $tn[0] -eq 'Deserialized.DevTips.SampleRecord' -and $tn[1] -eq 'Deserialized.System.Management.Automation.PSCustomObject' -and $tn[2] -eq 'Deserialized.System.Object' -and ($cd.pstypenames -join ',') -eq ($tn -join ',') -and $cd -is [pscustomobject] -and $cd.Id -eq 7)
}

Add-Check 'typename_cleared_and_replaced_single_custom_t_in_tn' {
    $c = [pscustomobject]@{ Id = 1 }
    $c.PSObject.TypeNames.Clear()
    $null = $c.PSObject.TypeNames.Add('DevTips.CustomOnly')
    $xc = $S::Serialize($c)
    $co = $S::Deserialize($xc)
    return ($xc.Contains('<T>DevTips.CustomOnly</T>') -and -not $xc.Contains('<T>System.Management.Automation.PSCustomObject</T>') -and $co.PSObject.TypeNames.Count -eq 1 -and $co.PSObject.TypeNames[0] -eq 'Deserialized.DevTips.CustomOnly' -and $co -is [pscustomobject] -and $co.Id -eq 1)
}

Add-Check 'enum_roundtrip_xml_tostring_plus_i32_deserializes_to_int32' {
    $e = [DayOfWeek]::Monday
    $xe = $S::Serialize($e)
    $eb = $S::Deserialize($xe)
    $holder = [pscustomobject]@{ E = [DayOfWeek]::Friday }
    $oh = $S::Deserialize($S::Serialize($holder))
    return ($xe.Contains('<T>System.DayOfWeek</T>') -and $xe.Contains('<ToString>Monday</ToString>') -and $xe.Contains('<I32>1</I32>') -and $eb.GetType().FullName -eq 'System.Int32' -and $eb -eq 1 -and -not ($eb -is [DayOfWeek]) -and $oh.E.GetType().FullName -eq 'System.Int32' -and $oh.E -eq 5)
}

Add-Check 'ordered_dictionary_roundtrip_turns_into_hashtable' {
    $od = [ordered]@{ z = 1; a = 'two' }
    $xo = $S::Serialize($od)
    $odd = $S::Deserialize($xo)
    return ($xo.Contains('<T>System.Collections.Specialized.OrderedDictionary</T>') -and $odd.GetType().FullName -eq 'System.Collections.Hashtable' -and $odd -is [hashtable] -and -not ($odd -is [System.Collections.Specialized.OrderedDictionary]) -and $odd.psobject.BaseObject.GetType().FullName -eq 'System.Collections.Hashtable' -and $odd['z'] -eq 1 -and $odd['a'] -eq 'two')
}

Add-Check 'invalid_bool_and_int_values_inner_chain_ends_formatexception' {
    $ns = 'xmlns="http://schemas.microsoft.com/powershell/2004/04"'
    $xb = '<Objs ' + $ns + '><B>notbool</B></Objs>'
    $xi = '<Objs ' + $ns + '><I32>abc</I32></Objs>'
    $cb = Get-ExChain { $null = $S::Deserialize($xb) }
    $ci = Get-ExChain { $null = $S::Deserialize($xi) }
    $exp = 'System.Management.Automation.MethodInvocationException -> System.Xml.XmlException -> System.FormatException'
    return ($cb -eq $exp -and $ci -eq $exp)
}

Add-Check 'tnref_type_reuse_and_psobject_wrapper_baseobject_consistency' {
    $h2 = @{ a = @{ x = 1 }; b = @{ y = 2 } }
    $x2 = $S::Serialize($h2)
    $o2 = $S::Deserialize($x2)
    $v = $S::Deserialize($S::Serialize('hi'))
    return ($x2.Contains('<TNRef RefId=') -and $o2.a.x -eq 1 -and $o2.b.y -eq 2 -and $o2.a.GetType().FullName -eq 'System.Collections.Hashtable' -and $v -is [string] -and $v.psobject.BaseObject -eq 'hi' -and $v.GetType().FullName -eq 'System.String')
}

if ($script:order.Count -ne 10) { throw "Expected 10 checks, got $($script:order.Count)" }
foreach ($k in $script:order) {
    $v = if ($script:results[$k]) { 'true' } else { 'false' }
    Write-Output "$k=$v"
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
clr_depth_default_equals_one_and_child_stringified_to_tostring=true
clr_depth_two_and_three_truncate_beyond_limit_to_tostring_string=true
clr_depth_zero_and_negative_throw_psargumentexception_inner=true
hashtable_and_pscustomobject_property_bags_ignore_depth_argument=true
custom_typename_inserted_xml_t_unprefixed_deser_dot_prefixed=true
typename_cleared_and_replaced_single_custom_t_in_tn=true
enum_roundtrip_xml_tostring_plus_i32_deserializes_to_int32=true
ordered_dictionary_roundtrip_turns_into_hashtable=true
invalid_bool_and_int_values_inner_chain_ends_formatexception=true
tnref_type_reuse_and_psobject_wrapper_baseobject_consistency=true
```

进阶脚本十行输出全部为 true，各键对应的实测证据如下：

- CLR 属性对象的深度截断规则：`clr_depth_default_equals_one_and_child_stringified_to_tostring` 在脚本开头先对 CLR 节点链执行序列化，确认单参 Serialize 与显式传 1 的双参 Serialize 输出逐字节相等，而与传 2 的输出不同；深度 1 的 XML 里包含根属性 L1 和 Child 字符串值 CLR_NODE_STR，完全不出现 L2 和 L3 文本。这里要注意同一类型在复杂序列化顺序下的 XML 包裹形态（直接 S 属性标签与 Obj 包 S 标签）都可能把子对象表示为 ToString 字符串，但反序列化后的类型结果一致。`clr_depth_two_and_three_truncate_beyond_limit_to_tostring_string` 验证传 2 时 XML 出现 L2 但不含 L3，传 3 时出现 L3 且因链末端 L3 的 Child 原本为空而带 Nil 子节点；反序列化回来，深度 2 的 Child 类型是 System.Management.Automation.PSObject（不是普通 PSString），其 Label 为 L2，而它的 Child（原 L3 对象）在深度 2 处已被转成字符串 CLR_NODE_STR。`clr_depth_zero_and_negative_throw_psargumentexception_inner` 精确确认深度 0 和 -1 都抛出外层 MethodInvocationException 包内层 PSArgumentException（不是 System.ArgumentOutOfRangeException）。
- 属性袋对 depth 免疫：`hashtable_and_pscustomobject_property_bags_ignore_depth_argument` 把三层嵌套哈希表分别用深度 1、深度 3 和默认深度序列化，三份 XML 字符串完全相等，深度 1 反序列化后最内层值 c 仍是字符串 deep；三层 PSCustomObject 嵌套链在深度 1 与深度 4 下的 XML 同样完全相等，最深层字段原样保留。原因是序列化器对 IDictionary 键值与 PSObject 属性袋走的是独立展开路径，depth 参数只约束普通 CLR 对象的反射属性展开。
- 自定义类型名写入与还原：`custom_typename_inserted_xml_t_unprefixed_deser_dot_prefixed` 确认插入在首位的 DevTips.SampleRecord 在 XML 中直接出现在 T 标签且无 Deserialized 前缀，反序列化后 TypeNames 长度恰好为 3，第 0 项是 Deserialized.DevTips.SampleRecord，后两项依次是带前缀的 PSCustomObject 与 System.Object，pstypenames 与 PSObject.TypeNames 内容一致，对象类型仍可按 PSCustomObject 判断并读回 Id 为 7。`typename_cleared_and_replaced_single_custom_t_in_tn` 把原类型名清空后只加 DevTips.CustomOnly，XML 的 TN 里不再出现 PSCustomObject 的 T 标签，反序列化后 TypeNames 只有 1 个元素即 Deserialized.DevTips.CustomOnly，但 PSCustomObject 兼容判断与 Id 读取依然成立。
- 枚举、有序字典与内层 FormatException：`enum_roundtrip_xml_tostring_plus_i32_deserializes_to_int32` 显示枚举 Monday 的 XML 同时含类型全名 System.DayOfWeek、ToString 节点 Monday 和整数节点 1，但反序列化结果类型是 System.Int32、值为 1 且不是 DayOfWeek 枚举；放在 PSCustomObject 属性里的 Friday 同样还原为 Int32 的 5。`ordered_dictionary_roundtrip_turns_into_hashtable` 确认有序字典在 XML 中保留 OrderedDictionary 全名，但反序列化返回类型与 BaseObject 都是 Hashtable。`invalid_bool_and_int_values_inner_chain_ends_formatexception` 分别构造 B 标签值非布尔与 I32 标签值非整数的两份带正确命名空间的 XML，两者的完整异常类型链都精确是 MethodInvocationException、XmlException、FormatException 三层。
- 类型引用复用与包装器：`tnref_type_reuse_and_psobject_wrapper_baseobject_consistency` 验证嵌套哈希表复用类型信息时 XML 出现 TNRef 引用标签且往返属性值完整正确；反序列化出来的普通字符串虽然 is string 为真，但也能正常通过 psobject.BaseObject 拿到原始对象本身。

## 注意事项与适用边界

- PSSerializer 是 PowerShell 远程封送格式而非通用 .NET 二进制或 DataContract 序列化器，往返存在刻意的降型规则（数组变 ArrayList、枚举变整数、有序字典变哈希表），跨端存储强类型数据时应额外存类型提示字段或做显式映射。
- 反序列化不可信来源的 XML 字符串虽不会像某些 .NET 反序列化器那样直接实例化任意类型执行代码，但畸形输入会消耗 XML 解析与对象构造资源；处理外部输入时应在独立进程或大小受限的缓冲里执行，并捕获完整异常链。
- CLR 属性类型的序列化结果依赖属性发现顺序与序列化上下文状态，不要把「两次 Serialize 返回 XML 字符串逐字节相等」当成跨任意调用顺序的通用不变量；对关键字段应直接断言反序列化后的类型与值。
- 本机实测基于 Windows PowerShell 5.1.26100.10248，PowerShell 7 使用新版 .NET 运行时，部分类型标签、异常包装层次或枚举还原行为可能不同，跨版本部署前需在目标 pwsh 版本上重跑断言。
