---
title: ConvertTo-Xml 反直觉：默认深度产坏 XML 与 As 模式坑
slug: ps-convertto-xml-as-string-document-depth
summary: 嵌套 PSCustomObject 默认深度产非良构 XML 须加 Depth 2；Stream 返回四段字符串数组。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-08-30'
publishedAt: '2026-08-30'
tags:
- powershell
- convertto-xml
- xml
- dom
- windows
---

ConvertTo-Xml 是 Windows PowerShell 5.1 自带的通用对象转 XML cmdlet，本篇用 DOM 解析与异常链钻取实测它的 As 三种模式、Depth 默认值缺陷与点属性适配器陷阱。

一听到「PowerShell 导出 XML」，不少人会先想到 Export-Clixml 或给对象加类型加速器 [xml]；ConvertTo-Xml 走的是另一条路——它把对象序列化成以 Objects 为根元素、每个对象包在带 Type 属性的 Object 元素里、每个属性变成带 Name 和 Type 属性的 Property 元素的通用 XML 树，而且根标签是 Objects 而不是 CLIXML 协议的 Objs。它只有 As、Depth、InputObject、NoTypeInformation 四个自有参数，既没有 Encoding 参数也没有 Path 参数，结果是直接返回在内存里的 .NET 对象。本机版本 5.1.26100.10248 实测省略 As 时返回的是 System.Xml.XmlDocument（等价于 As Document）而不是 String，尽管 ValidateSet 列表里 Stream 排在第一位、String 排在第二位。

真正能在 CI 里把人搞懵的是嵌套 PSCustomObject 在默认深度下的表现。假设一个 PSCustomObject 里 Name 是字符串、Num 是整数，而 Nested 属性又是一个 [pscustomobject]，那么默认（也就是等价 Depth 1）调用 As Document 或直接省略 As 会直接抛出 XmlException，钻取异常链可读到稳定的 LineNumber 10、LinePosition 12；更诡异的是换用 As String 命令本身不报错，反而返回一个长度 580 的字符串，但把这段字符串交给 XmlDocument.LoadXml 或 [xml] 强转照样失败——它根本不是良构 XML。实测还发现这段 As String 默认输出与显式 Depth 1 输出用区分大小写的 -ceq 比较完全相等，证明 As String 的默认深度就是 1；而一旦显式指定 Depth 2，字符串长度反而缩短为 477 且连续 Depth 2、3、4、5 输出完全相同，DOM 层级与子属性类型全部恢复正常。

除了深度缺陷，另外三个实测反差点也经常让脚本悄悄出错。第一，As Stream 名字叫 Stream，返回值类型却是 Object[] 对象数组，里面是四段字符串，对返回值直接取 .Length 得到的是段数 4 而不是 XML 字符长度，拼接必须用空分隔符 -join 再加 LoadXml 验证。第二，PowerShell 的 XML 点属性适配器会优先把同名 XML 属性映射到点成员上，所以 Property 节点的 .Name 返回的是 XML 的 Name 属性值（例如字符串 Name 或 Num），真正的元素标签名要用 .LocalName 取。第三，XmlException 的 .Message 文案存在本地化中英文跳变风险，做自动化断言时应锁定异常类型、FullyQualifiedErrorId 首段和行列整数，而不是整句消息文本。

## 操作与核心参数

下面这段核心代码全部在内存中构造一个平面对象 flat 和一个含一层嵌套 PSCustomObject 的对象 nest，不创建任何临时文件。代码依次验证：flat 默认 Document 的 OuterXml 长度 237 与 As String 美化字符串长度 261；nest 在默认 Document 模式与 As String 默认字符串 LoadXml 时都失败在 10 行 12 列，而 [xml] 强转失败首段错误码为 InvalidCastToXmlDocument；显式 Depth 2 得到 477 字符良构字符串且嵌套 X、Y 的值拼成 1,2；-NoTypeInformation 把 Type= 出现次数降为 0；As Stream 四段空串拼接后 LoadXml 根为 Objects；数组作为 InputObject 与经管道输入的 Object 节点数分别为 1 和 2；Property 节点 .Name 与 .LocalName 分别为 Name 与 Property；Depth 0 首段错误码为 ParameterArgumentValidationError。每行结果都与预期硬比较，完全一致才打印这 10 行。

```powershell
$ErrorActionPreference = 'Stop'
function Get-XmlPos([System.Exception]$Exception) {
  $c = $Exception
  while ($null -ne $c -and $c -isnot [System.Xml.XmlException]) { $c = $c.InnerException }
  if ($null -ne $c) { return ('{0},{1}' -f $c.LineNumber, $c.LinePosition) }
  return 'none'
}
$flat = [pscustomobject]@{ Name = 'alpha'; Num = 3 }
$nest = [pscustomobject]@{ Name = 'alpha'; Num = 3; Nested = [pscustomobject]@{ X = 1; Y = 2 } }
$dDef = ConvertTo-Xml -InputObject $flat -As Document -ErrorAction Stop
$sFlat = ConvertTo-Xml -InputObject $flat -As String -ErrorAction Stop
$sDef = ConvertTo-Xml -InputObject $nest -As String -ErrorAction Stop
$sD2 = ConvertTo-Xml -InputObject $nest -As String -Depth 2 -ErrorAction Stop
$dD2 = New-Object System.Xml.XmlDocument
$dD2.LoadXml($sD2)
$inner = ($dD2.SelectNodes("/Objects/Object/Property[@Name='Nested']/*") | ForEach-Object { $_.InnerText }) -join ','
$sNT = ConvertTo-Xml -InputObject $flat -As String -NoTypeInformation -ErrorAction Stop
$sStream = ConvertTo-Xml -InputObject $flat -As Stream -ErrorAction Stop
$dS = New-Object System.Xml.XmlDocument
$dS.LoadXml($sStream -join '')
$dA = New-Object System.Xml.XmlDocument
$dA.LoadXml((ConvertTo-Xml -InputObject @('a','b') -As String -Depth 2 -ErrorAction Stop))
$dP = New-Object System.Xml.XmlDocument
$dP.LoadXml((@('a','b') | ConvertTo-Xml -As String -Depth 2 -ErrorAction Stop))
$posStr = 'ok'
try { $t = New-Object System.Xml.XmlDocument; $t.LoadXml($sDef) } catch { $posStr = Get-XmlPos $_.Exception }
$posDoc = ''
try { ConvertTo-Xml -InputObject $nest -As Document -ErrorAction Stop | Out-Null } catch { $posDoc = Get-XmlPos $_.Exception }
$fqCast = ''
try { [xml]$sDef | Out-Null } catch { $fqCast = ($_.FullyQualifiedErrorId -split ',')[0] }
$fqDepth = ''
try { ConvertTo-Xml -InputObject $flat -Depth 0 -ErrorAction Stop | Out-Null } catch { $fqDepth = ($_.FullyQualifiedErrorId -split ',')[0] }
$prop = $dD2.SelectNodes('/Objects/Object/Property')[0]
$lines = @(
  ('default_and_string_len=' + $dDef.OuterXml.Length + ':' + $sFlat.Length),
  ('nest_default_doc_pos=' + $posDoc),
  ('string_default_loadxml=' + $posStr),
  ('depth2_len_and_nested=' + $sD2.Length + ':' + $inner),
  ('notypeinfo_type_count=' + ([regex]::Matches($sNT, 'Type=')).Count),
  ('stream_count_root=' + @($sStream).Count + ':' + $dS.DocumentElement.LocalName),
  ('array_vs_pipe_obj_count=' + $dA.SelectNodes('/Objects/Object').Count + ':' + $dP.SelectNodes('/Objects/Object').Count),
  ('adapter_name_vs_localname=' + $prop.Name + ':' + $prop.LocalName),
  ('cast_fqid=' + $fqCast),
  ('depth0_fqid=' + $fqDepth)
)
$exp = @('default_and_string_len=237:261','nest_default_doc_pos=10,12','string_default_loadxml=10,12','depth2_len_and_nested=477:1,2','notypeinfo_type_count=0','stream_count_root=4:Objects','array_vs_pipe_obj_count=1:2','adapter_name_vs_localname=Name:Property','cast_fqid=InvalidCastToXmlDocument','depth0_fqid=ParameterArgumentValidationError') -join "`n"
if (($lines -join "`n") -cne $exp) { [Console]::Error.WriteLine('coreCode mismatch'); exit 1 }
foreach ($l in $lines) { Write-Output $l }
```

| 实测返回类型、长度与 DOM 结构 | 默认与约束规则 | 实测返回类型、长度与 DOM 结构 |
|---|---|---|
| 省略 As 或显式指定 Document | As 校验集顺序为 Stream,String,Document，但省略参数时默认行为等价于 Document | 返回单个 XmlDocument 对象，根 LocalName 为 Objects，平面对象 OuterXml 长度为 237 |
| As String 美化字符串序列化模式 | 返回带 XML 声明、换行与缩进格式的字符串，默认深度输出与显式 Depth 1 完全一致 | 平面对象返回单个 System.String 长度 261，比默认 Document 的 OuterXml 多出 24 个字符 |
| As Stream 分段片段输出模式 | 名字虽叫 Stream 但 cmdlet 分段写入管道，调用方实际收到的是字符串对象数组 | 平面对象返回 Object[] 共四段字符串，段长依次为 38,9,190,10，空串拼接总长为 247 |
| Depth 序列化展开深度数值参数 | ValidateRange 属性限定最小值 1 与最大值 2147483647，传 0 或负数触发参数验证异常 | Depth 0 与负数的首段错误码均为 ParameterArgumentValidationError，内层为验证元数据异常 |
| InputObject 参数直接接收数组值 | 把字符串数组作为参数值整体传入时，数组本身被当成一个复合对象序列化包装 | 解析 DOM 只有 1 个 Object 节点且 Type 属性为 System.Object[]，内部含两个 Property 子元素 |
| 经 PowerShell 管道逐项输入元素 | 管道把数组中的每个元素逐项送入 InputObject，结果汇总在同一个根节点下输出 | 返回单个 System.String 字符串，DOM 有 2 个并列 Object 且 Type 均为 System.String |
| NoTypeInformation 开关参数 | 类型为开关参数的布尔选项，只移除 Object 与 Property 上的 Type 属性而保留名称 | 平面对象 Type 属性标注从三处降为零、Name 属性仍保留两处，DOM 里读 Type 返回空字符串 |
| 非法 As 枚举值与不存在的参数名 | 传不在校验集合内的 As 取值触发参数验证失败；传编码参数则因不存在该参数失败 | 非法 As 值首段错误码为 ParameterArgumentValidationError；未知参数报 NamedParameterNotFound |

## PowerShell 配置导出外部系统的稳妥流程

设想你的自动化发布脚本需要把一组 PowerShell 配置对象导出成 XML 交给非 PowerShell 系统（例如 Java 后端、Python 工具或配置审计平台）解析。对方要求 XML 根节点清晰、属性名固定为 Name、值文本放在元素内容里，而且不希望看到一大堆 PowerShell 专有的 CLR 类型全名；同时你的配置对象里往往嵌套着一层子配置块。如果你直接写 ConvertTo-Xml 然后 Out-File，有几件事很容易踩空：输出可能是 XmlDocument 对象交给 Out-File 后格式与 As String 不同；嵌套子配置块在默认深度下要么让命令直接报错，要么在 As String 下产出对方解析器一加载就拒绝的残缺 XML；若你以为加了 NoTypeInformation 就能顺带解决报错，实测它依然会在默认深度下抛出同样的 XmlException。

稳妥的第一步是根据消费方选择正确的序列化形态。如果消费方就是 .NET 或后续还要在 PowerShell 里用 XPath 检查，省略 As 或显式 As Document 直接拿到 XmlDocument 最省事；如果要拿到可落盘、可传输的单段字符串，显式写 As String 并配好需要的 Depth，不要拿 Document 的 OuterXml 长度去断言 String 模式的字节数（本篇实测同一平面对象两者分别是 237 与 261，差 24 个格式化字符）。若要把内容写文件，因为 cmdlet 本身没有 Encoding 与 Path 参数，应由调用方显式选择编码（例如用 .NET 的 UTF8Encoding 明确决定是否带 BOM）写盘，而不是猜默认编码。

第二步是针对嵌套 PSCustomObject 强制显式深度并做良构自检。只要对象里嵌套的属性值是 [pscustomobject] 而不是哈希表，就显式加上至少为 2 的 Depth（例如本篇两层结构用 Depth 2 即可，更深的对象按实际层数增加并实测验证），然后在脚本里把产出的字符串用新的 XmlDocument.LoadXml 实际加载一遍，或者用 [xml] 强转包在 try/catch 里验证。自检通过后，若消费方不需要类型标注再加上 NoTypeInformation，这时只移除 Type 属性而保留 Name 属性，下游按属性名读值即可。最后提醒脚本里解析这些 XML 时统一使用 SelectNodes、SelectSingleNode、GetAttribute、LocalName 与 InnerText，少用 .Name、.Type 这类容易被同名 XML 属性遮蔽的点属性，跨机器运行时脚本行为才不会因为对象结构微调而悄悄变样。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'

function Find-XmlError([System.Exception]$Exception) {
  $cur = $Exception
  while ($null -ne $cur -and $cur -isnot [System.Xml.XmlException]) { $cur = $cur.InnerException }
  return $cur
}

function Invoke-Capture([scriptblock]$Action) {
  try {
    $val = & $Action
    return [pscustomobject]@{ Ok = $true; Val = $val; ExType = ''; ExName = ''; Fqid = ''; InnerName = ''; Chain = ''; L = 0; P = 0 }
  } catch {
    $err = $_
    $xe = Find-XmlError $err.Exception
    $ln = 0; $lp = 0
    if ($null -ne $xe) { $ln = [int]$xe.LineNumber; $lp = [int]$xe.LinePosition }
    $inName = if ($null -ne $err.Exception.InnerException) { $err.Exception.InnerException.GetType().FullName } else { '' }
    $names = @()
    $c = $err.Exception
    while ($null -ne $c) { $names += $c.GetType().Name; $c = $c.InnerException }
    return [pscustomobject]@{
      Ok = $false; Val = $null; ExType = $err.Exception.GetType().FullName; ExName = $err.Exception.GetType().Name
      Fqid = ($err.FullyQualifiedErrorId -split ',')[0]; InnerName = $inName; Chain = ($names -join '>'); L = $ln; P = $lp
    }
  }
}

function Load-XmlOk([string]$Text) {
  $doc = New-Object System.Xml.XmlDocument
  try {
    $doc.LoadXml($Text)
    return [pscustomobject]@{ Ok = $true; Doc = $doc }
  } catch {
    $xe = Find-XmlError $_.Exception
    $ln = 0; $lp = 0
    if ($null -ne $xe) { $ln = [int]$xe.LineNumber; $lp = [int]$xe.LinePosition }
    return [pscustomobject]@{ Ok = $false; Doc = $null; L = $ln; P = $lp }
  }
}

$cmd = Get-Command ConvertTo-Xml
$common = [System.Management.Automation.PSCmdlet]::CommonParameters + [System.Management.Automation.PSCmdlet]::OptionalCommonParameters
$ownPs = @($cmd.ParameterSets[0].Parameters | Where-Object { $common -notcontains $_.Name } | ForEach-Object { $_.Name })
$vs = ($cmd.Parameters['As'].Attributes | Where-Object { $_ -is [System.Management.Automation.ValidateSetAttribute] }).ValidValues -join ','
$vr = $cmd.Parameters['Depth'].Attributes | Where-Object { $_ -is [System.Management.Automation.ValidateRangeAttribute] }
$metaOk = (@($cmd.ParameterSets | ForEach-Object { $_.Name }) -join ',') -ceq '__AllParameterSets'
$metaOk = $metaOk -and ($ownPs -join ',') -ceq 'Depth,InputObject,NoTypeInformation,As'
$metaOk = $metaOk -and (($ownPs | Sort-Object) -join ',') -ceq 'As,Depth,InputObject,NoTypeInformation'
$metaOk = $metaOk -and $vs -ceq 'Stream,String,Document' -and [int]$vr.MinRange -eq 1 -and [int]$vr.MaxRange -eq 2147483647
$metaOk = $metaOk -and (-not $cmd.Parameters.ContainsKey('Encoding')) -and (-not $cmd.Parameters.ContainsKey('Path'))

$eDepth0 = Invoke-Capture { ConvertTo-Xml -InputObject ([pscustomobject]@{ Name = 'alpha' }) -Depth 0 -ErrorAction Stop }
$eDepthN = Invoke-Capture { ConvertTo-Xml -InputObject ([pscustomobject]@{ Name = 'alpha' }) -Depth -1 -ErrorAction Stop }
$eAsBad = Invoke-Capture { ConvertTo-Xml -InputObject ([pscustomobject]@{ Name = 'alpha' }) -As BadValue -ErrorAction Stop }
$eEnc = Invoke-Capture { ConvertTo-Xml -InputObject ([pscustomobject]@{ Name = 'alpha' }) -Encoding utf8 -ErrorAction Stop }
$valOk = ($eDepth0.ExName -ceq 'ParameterBindingValidationException') -and ($eDepth0.Fqid -ceq 'ParameterArgumentValidationError') -and ($eDepth0.InnerName -ceq 'System.Management.Automation.ValidationMetadataException')
$valOk = $valOk -and ($eDepthN.Fqid -ceq 'ParameterArgumentValidationError') -and ($eDepthN.ExName -ceq 'ParameterBindingValidationException')
$valOk = $valOk -and ($eAsBad.Fqid -ceq 'ParameterArgumentValidationError') -and ($eAsBad.ExName -ceq 'ParameterBindingValidationException')
$valOk = $valOk -and ($eEnc.Fqid -ceq 'NamedParameterNotFound') -and ($eEnc.ExType -ceq 'System.Management.Automation.ParameterBindingException')

$flat = [pscustomobject]@{ Name = 'alpha'; Num = 3 }
$nest = [pscustomobject]@{ Name = 'alpha'; Num = 3; Nested = [pscustomobject]@{ X = 1; Y = 2 } }
$dDef = ConvertTo-Xml -InputObject $flat -As Document -ErrorAction Stop
$dDef2 = ConvertTo-Xml -InputObject $flat -ErrorAction Stop
$docOk = ($dDef.GetType().FullName -ceq 'System.Xml.XmlDocument') -and (@($dDef2).Count -eq 1)
$docOk = $docOk -and ($dDef.DocumentElement.LocalName -ceq 'Objects') -and ($dDef.OuterXml.Length -eq 237)
$docOk = $docOk -and $dDef.OuterXml.StartsWith('<?xml version="1.0" encoding="utf-8"?><Objects>')
$docOk = $docOk -and ($dDef.OuterXml -ceq $dDef2.OuterXml) -and (-not $dDef.OuterXml.Contains('<Objs>'))

$sFlat = ConvertTo-Xml -InputObject $flat -As String -ErrorAction Stop
$sFlatLenOk = ($sFlat.GetType().FullName -ceq 'System.String') -and (@($sFlat).Count -eq 1) -and ($sFlat.Length -eq 261) -and (($sFlat.Length - $dDef.OuterXml.Length) -eq 24)
$sFlatLenOk = $sFlatLenOk -and $sFlat.StartsWith('<?xml version="1.0" encoding="utf-8"?>') -and (-not $sFlat.StartsWith('<?xml version="1.0" encoding="utf-8"?><Objects>'))
[xml]$castFlat = $sFlat
$sFlatLenOk = $sFlatLenOk -and ($castFlat.DocumentElement.LocalName -ceq 'Objects') -and ($castFlat.SelectNodes('/Objects/Object/Property').Count -eq 2)

$sStream = ConvertTo-Xml -InputObject $flat -As Stream -ErrorAction Stop
$stLens = ($sStream | ForEach-Object { $_.Length }) -join ','
$allStr = $true
foreach ($seg in $sStream) { if ($seg -isnot [string]) { $allStr = $false } }
$docJ = Load-XmlOk ($sStream -join '')
$stOk = ($sStream.GetType().FullName -ceq 'System.Object[]') -and (@($sStream).Count -eq 4) -and $allStr -and ($sStream.Length -eq 4)
$stOk = $stOk -and ($stLens -ceq '38,9,190,10') -and ($sStream[0] -ceq '<?xml version="1.0" encoding="utf-8"?>') -and ($sStream[1] -ceq '<Objects>') -and ($sStream[3] -ceq '</Objects>')
$stOk = $stOk -and (($sStream -join '').Length -eq 247) -and $docJ.Ok -and ($docJ.Doc.DocumentElement.LocalName -ceq 'Objects') -and ($docJ.Doc.SelectNodes('/Objects/Object').Count -eq 1)
$stOk = $stOk -and ($sStream -isnot [System.IO.Stream])

$objs = $dDef.SelectNodes('/Objects/Object')
$props = $dDef.SelectNodes('/Objects/Object/Property')
$miss = $objs[0].GetAttribute('NoSuchAttr')
$domOk = ($objs.Count -eq 1) -and ($objs[0].GetAttribute('Type') -ceq 'System.Management.Automation.PSCustomObject')
$domOk = $domOk -and ($miss -ceq '') -and ($miss -is [string]) -and (-not ($null -eq $miss))
$domOk = $domOk -and ($props.Count -eq 2) -and ($props[0].Name -ceq 'Name') -and ($props[0].LocalName -ceq 'Property') -and ($props[1].Name -ceq 'Num') -and ($props[1].LocalName -ceq 'Property')
$domOk = $domOk -and ($props[0].InnerText -ceq 'alpha') -and ($props[1].InnerText -ceq '3') -and ($props[0].GetAttribute('Type') -ceq 'System.String') -and ($props[1].GetAttribute('Type') -ceq 'System.Int32')

$nNoAs = Invoke-Capture { ConvertTo-Xml -InputObject $nest -ErrorAction Stop }
$nDoc = Invoke-Capture { ConvertTo-Xml -InputObject $nest -As Document -ErrorAction Stop }
$nD1 = Invoke-Capture { ConvertTo-Xml -InputObject $nest -As Document -Depth 1 -ErrorAction Stop }
$nOk = $true
foreach ($r in @($nNoAs, $nDoc, $nD1)) {
  if ($r.Ok -or ($r.ExType -cne 'System.Xml.XmlException') -or ($r.Fqid -cne 'System.Xml.XmlException') -or ($r.L -ne 10) -or ($r.P -ne 12)) { $nOk = $false }
}

$sDef = ConvertTo-Xml -InputObject $nest -As String -ErrorAction Stop
$sD1 = ConvertTo-Xml -InputObject $nest -As String -Depth 1 -ErrorAction Stop
$ld1 = Load-XmlOk $sDef
$cast1 = Invoke-Capture { [xml]$sDef }
$malOk = ($sDef.GetType().FullName -ceq 'System.String') -and ($sDef.Length -eq 580) -and ($sDef -ceq $sD1)
$malOk = $malOk -and (-not $ld1.Ok) -and ($ld1.L -eq 10) -and ($ld1.P -eq 12)
$malOk = $malOk -and (-not $cast1.Ok) -and ($cast1.Fqid -ceq 'InvalidCastToXmlDocument') -and ($cast1.ExName -ceq 'RuntimeException') -and ($cast1.Chain -ceq 'RuntimeException>PSInvalidCastException>XmlException') -and ($cast1.L -eq 10) -and ($cast1.P -eq 12)
$malOk = $malOk -and $sDef.Contains('System.Management.Automation.PSNoteProperty')

$sD2 = ConvertTo-Xml -InputObject $nest -As String -Depth 2 -ErrorAction Stop
$sD3 = ConvertTo-Xml -InputObject $nest -As String -Depth 3 -ErrorAction Stop
$sD4 = ConvertTo-Xml -InputObject $nest -As String -Depth 4 -ErrorAction Stop
$dD2a = ConvertTo-Xml -InputObject $nest -As Document -Depth 2 -ErrorAction Stop
$dD3 = ConvertTo-Xml -InputObject $nest -As Document -Depth 3 -ErrorAction Stop
$dD4 = ConvertTo-Xml -InputObject $nest -As Document -Depth 4 -ErrorAction Stop
$l2 = Load-XmlOk $sD2
$l3 = Load-XmlOk $sD3
$l4 = Load-XmlOk $sD4
$d2Ok = ($sD2.Length -eq 477) -and ($sD2 -ceq $sD3) -and ($sD2 -ceq $sD4)
$d2Ok = $d2Ok -and ($dD2a.DocumentElement.LocalName -ceq 'Objects') -and ($dD3.DocumentElement.LocalName -ceq 'Objects') -and ($dD4.DocumentElement.LocalName -ceq 'Objects')
$d2Ok = $d2Ok -and $l2.Ok -and $l3.Ok -and $l4.Ok -and ($l2.Doc.SelectNodes('/Objects/Object').Count -eq 1) -and ($l2.Doc.SelectNodes('/Objects/Object[1]/*').Count -eq 3)
$kids = $l2.Doc.SelectNodes('/Objects/Object[1]/*')
$childTags = ($kids | ForEach-Object { $_.LocalName }) -join ','
$childNames = ($kids | ForEach-Object { $_.GetAttribute('Name') }) -join ','
$nestedNodes = $l2.Doc.SelectNodes("/Objects/Object/Property[@Name='Nested']/*")
$nestedFmt = ($nestedNodes | ForEach-Object { $_.LocalName + ':' + $_.InnerText + ':' + $_.GetAttribute('Type') }) -join ','
$d2Ok = $d2Ok -and ($childTags -ceq 'Property,Property,Property') -and ($childNames -ceq 'Name,Num,Nested')
$d2Ok = $d2Ok -and ($nestedFmt -ceq 'Property:1:System.Int32,Property:2:System.Int32') -and ($l2.Doc.SelectNodes('/Objects/Object')[0].GetAttribute('Type') -ceq 'System.Management.Automation.PSCustomObject')

$sNTflat = ConvertTo-Xml -InputObject $flat -As String -NoTypeInformation -ErrorAction Stop
$sFlatPlain = ConvertTo-Xml -InputObject $flat -As String -ErrorAction Stop
$lNT = Load-XmlOk $sNTflat
$ntDoc = ConvertTo-Xml -InputObject $nest -As Document -NoTypeInformation -Depth 2 -ErrorAction Stop
$ntDefaultDoc = Invoke-Capture { ConvertTo-Xml -InputObject $nest -As Document -NoTypeInformation -ErrorAction Stop }
$ntOk = ([regex]::Matches($sNTflat, 'Type=')).Count -eq 0 -and ([regex]::Matches($sFlatPlain, 'Type=')).Count -eq 3 -and ([regex]::Matches($sNTflat, 'Name=')).Count -eq 2
$ntOk = $ntOk -and $sNTflat.Length -lt $sFlatPlain.Length -and $lNT.Ok -and ($lNT.Doc.DocumentElement.LocalName -ceq 'Objects')
$ntObj = $lNT.Doc.SelectNodes('/Objects/Object')[0]
$ntProp = $lNT.Doc.SelectNodes('/Objects/Object/Property')[0]
$ntOk = $ntOk -and ($ntObj.GetAttribute('Type') -ceq '') -and ($ntProp.GetAttribute('Name') -ceq 'Name') -and ($ntProp.InnerText -ceq 'alpha')
$ntOk = $ntOk -and (-not $ntDefaultDoc.Ok) -and ($ntDefaultDoc.L -eq 10) -and ($ntDefaultDoc.P -eq 12) -and ($ntDoc.DocumentElement.LocalName -ceq 'Objects') -and ($ntDoc.SelectNodes('/Objects/Object')[0].GetAttribute('Type') -ceq '')

$checks = @()
$checks += [pscustomobject]@{ Name = 'param_metadata_and_validate_sets'; Ok = $metaOk }
$checks += [pscustomobject]@{ Name = 'param_validation_failures_fqids'; Ok = $valOk }
$checks += [pscustomobject]@{ Name = 'flat_default_document_and_outerxml'; Ok = $docOk }
$checks += [pscustomobject]@{ Name = 'flat_as_string_261_wellformed'; Ok = $sFlatLenOk }
$checks += [pscustomobject]@{ Name = 'as_stream_four_strings_join_247'; Ok = $stOk }
$checks += [pscustomobject]@{ Name = 'dom_localname_vs_name_attribute_adapter'; Ok = $domOk }
$checks += [pscustomobject]@{ Name = 'nest_default_depth_xml_exception_l10_p12'; Ok = $nOk }
$checks += [pscustomobject]@{ Name = 'nest_string_default_580_malformed_cast_and_loadxml'; Ok = $malOk }
$checks += [pscustomobject]@{ Name = 'nest_explicit_depth2_3_4_wellformed_dom'; Ok = $d2Ok }
$checks += [pscustomobject]@{ Name = 'notypeinfo_strips_type_keeps_name'; Ok = $ntOk }

$bad = @($checks | Where-Object { $_.Ok -ne $true } | ForEach-Object { $_.Name })
if ($bad.Count -gt 0 -or $checks.Count -ne 10) {
  [Console]::Error.WriteLine('failed:' + ($bad -join ','))
  exit 1
}
foreach ($p in $checks) { Write-Output ($p.Name + '=true') }
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
param_metadata_and_validate_sets=true
param_validation_failures_fqids=true
flat_default_document_and_outerxml=true
flat_as_string_261_wellformed=true
as_stream_four_strings_join_247=true
dom_localname_vs_name_attribute_adapter=true
nest_default_depth_xml_exception_l10_p12=true
nest_string_default_580_malformed_cast_and_loadxml=true
nest_explicit_depth2_3_4_wellformed_dom=true
notypeinfo_strips_type_keeps_name=true
```

![ConvertTo-Xml 反直觉：默认深度产坏 XML 与 As 模式坑 终端实测输出截图](/images/ps-convertto-xml-as-string-document-depth-output.png)

前两行断言锁定命令元数据与参数校验行为，完全不受对象内容影响。`param_metadata_and_validate_sets=true` 确认参数集只有一个且名为 __AllParameterSets，剔除通用参数后的自有参数原顺序拼接精确是 Depth,InputObject,NoTypeInformation,As，排序后为 As,Depth,InputObject,NoTypeInformation；As 的 ValidateSet 原顺序为 Stream,String,Document（Stream 排在首位但默认不是它），Depth 上的 ValidateRangeAttribute 最小值 1、最大值 2147483647，参数表不含 Encoding 与 Path。`param_validation_failures_fqids=true` 验证所有预期报错都不漏到 stderr：Depth 0 与 Depth -1 以及 As BadValue 三者外层异常类型名都是 ParameterBindingValidationException、FullyQualifiedErrorId 首段都是 ParameterArgumentValidationError、InnerException 类型都是 System.Management.Automation.ValidationMetadataException——ValidateRange 与 ValidateSet 失败归在同一个首段 FQID 下，只有异常内层链与约束细节可进一步区分；而强行传 -Encoding utf8 抛的是 ParameterBindingException，首段 FQID 为 NamedParameterNotFound。

第三到第五行比较三种 As 模式在平面对象（Name 为 alpha、Num 为整数 3）上的真实产物。`flat_default_document_and_outerxml=true` 证明默认返回 System.Xml.XmlDocument、DocumentElement.LocalName 为 Objects、OuterXml.Length 精确为 237 且以 XML 声明紧接 Objects 开标签开头，省略 As 与显式 As Document 的 OuterXml 用 -ceq 比较完全相等，并且 OuterXml 不包含 CLIXML 的 Objs 根标签。`flat_as_string_261_wellformed=true` 则确认 As String 返回单个 System.String（不是字符串数组），长度 261 恰好比 237 多 24 个字符（来自美化缩进与换行），声明后不是紧跟 Objects 开标签而是换行，用 [xml] 强转可以成功解析出 Objects 根和两个 Property 子节点——所以 Document 和 String 描述同一棵逻辑树，但原始字符串文本与字节长度不能混比。

`as_stream_four_strings_join_247=true` 是「Stream 不是流」的完整实证。返回值类型是 System.Object[] 而非 System.IO.Stream，包装计数为 4 个元素且每个元素都是 [string]，因此直接读数组的 .Length 得到的是 4（段数），四段各自长度依次为 38、9、190、10；第 0 段精确为 XML 声明字符串（38 字符），第 1 段精确为 <Objects>（9 字符），第 3 段精确为 </Objects>（10 字符），第 2 段是格式化的 Object 片段。把这四段用空字符串 -join 拼接后总长度 38+9+190+10 等于 247，交给 XmlDocument.LoadXml 一次加载成功，根为 Objects 且顶层 Object 计数为 1。这同时解释了工程后果：调 As Stream 想得到单段 XML 文本时务必写 ($s -join '')，想把结果当文件流做 CopyTo 或读取 Length 当字节长度都错了。

第六行 `dom_localname_vs_name_attribute_adapter=true` 展示了 PowerShell XML 适配器最容易坑人的一处：对形如 Property 标签上写着 Name 等于 Name 属性的节点，$node.Name 返回的是 XML 属性值 Name 而不是标签名 Property，下一个节点的 .Name 则变成 Num，而 .LocalName 始终稳定返回 Property。另一方面对不存在的 XML 属性调用 GetAttribute('NoSuchAttr') 返回的是空字符串 ''（断言 -is [string] 且 -ceq '' 且不等于 $null 全为 True），不是 $null。Object 的 Type 属性精确为 System.Management.Automation.PSCustomObject，两个 Property 的 Type 分别为 System.String 与 System.Int32、InnerText 分别为 alpha 与 3——这就是统一用 LocalName、GetAttribute、SelectNodes 最稳妥的直接证据。

第七到第九行把嵌套缺陷的完整证据链走了一遍。`nest_default_depth_xml_exception_l10_p12=true` 确认 nest（多一个值为 [pscustomobject] 且含 X=1、Y=2 的 Nested 属性）在省略 As、As Document 与 As Document Depth 1 三种调用下全部失败，异常类型 FullName 与首段 FQID 都是 System.Xml.XmlException，沿 InnerException 链找到的 XmlException 行列号恒为 10 和 12（断言完全不碰 .Message）。`nest_string_default_580_malformed_cast_and_loadxml=true` 证明 As String 默认模式不抛错、返回 580 字符字符串，且用区分大小写的 -ceq 与显式 Depth 1 输出完全相等（坐实默认深度就是 1）；但这 580 字符不是合法 XML——LoadXml 失败且 XmlException 行列同样是 10 与 12，[xml] 强转失败首段 FQID 为 InvalidCastToXmlDocument，最外层异常类型名是 RuntimeException，异常类型链精确为 RuntimeException 大于号连接 PSInvalidCastException 再连接 XmlException，最终内层 XmlException 行列仍为 10 和 12，字符串里还能看到畸形类型标注 System.Management.Automation.PSNoteProperty。

`nest_explicit_depth2_3_4_wellformed_dom=true` 给出了对比鲜明的解法与长度反常现象：显式 Depth 2、3、4 的 As Document 都成功返回根为 Objects 的 XmlDocument，As String 三者长度全部精确为 477 且彼此 -ceq 相等（比坏掉的默认 580 短了 103 个字符），LoadXml 全部成功，顶层 Object 数 1、直接子节点数 3。DOM 细查三个直接子节点 LocalName 拼起来是 Property,Property,Property，GetAttribute('Name') 拼起来严格按插入顺序是 Name,Num,Nested；沿 XPath 取 Nested 下的子元素格式化后精确等于 Property:1:System.Int32,Property:2:System.Int32——此时 X 和 Y 的类型恢复为干净的 System.Int32 而不是畸形的 PSNoteProperty。

最后一行 `notypeinfo_strips_type_keeps_name=true` 划清了 NoTypeInformation 的作用与边界。对 flat 输出做正则计数，Type= 子串从默认的 3 处（1 个 Object 加 2 个 Property）降为 0，而 Name= 仍保留 2 处，字符串总长度变小；DOM 里 Object 的 GetAttribute('Type') 返回空字符串，第一个 Property 的 Name 属性仍是 Name、InnerText 仍是 alpha，说明属性名与值完整保留。但它不是深度 bug 的解药：nest 加 NoTypeInformation 在默认深度下依然失败于 10 行 12 列；只有同时加 Depth 2 才成功返回 Objects 根，且去类型后 Object 的 Type 属性读取为空串。根因是坏在嵌套 Property 标签层级结构而非 Type 属性本身。

## 常见报错与排查对照

下面这张排查表覆盖了 ConvertTo-Xml 在 PowerShell 5.1 下最容易遇到的报错、非良构输出与类型误判。排查建议按「先看返回类型与 As 模式，再看 Depth 是否显式指定，最后用标准 DOM 方法而不是本地化异常文本做断言」的顺序走，能一次性把绝大多数序列化事故收敛到确定原因。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 嵌套 PSCustomObject 导出抛 XmlException | 默认深度等价 Depth 1，嵌套 NoteProperty 片段生成缺陷导致 Object 与根标签闭合层级错位 | 显式添加 Depth 2 或更高合适深度，并对输出用 XmlDocument.LoadXml 做一次良构自检 |
| As String 返回了字符串但解析报错 | As String 默认深度仍是 1，命令本身只生成字符串不负责保证该深度下 XML 一定良构 | 不要以 cmdlet 没报错当作成功标准，始终对字符串执行 [xml] 强转或 LoadXml 验证 |
| catch 里读 LineNumber 得到空值 | 经 [xml] 强转失败时最外层是 RuntimeException，本身没有 LineNumber 属性 | 写循环沿 InnerException 向下钻取到 System.Xml.XmlException 再读其 LineNumber 与 LinePosition |
| 把异常消息写进断言后时过时不过 | XmlException 的 Message 受线程本地化资源影响可能在中英文之间跳变 | 断言异常类型 FullName、FullyQualifiedErrorId 首段以及整数 LineNumber、LinePosition |
| As Stream 结果做 CopyTo 报错或长度不对 | 返回值是 Object[] 字符串数组而非 Stream，数组 Length 属性是段数 4 | 用空字符串把四段拼接成文本即 -join 空串，再 LoadXml 验证或自行指定编码写字节 |
| 读取节点 .Name 得到的不是元素标签名 | XML 属性恰好也叫 Name，PowerShell XML 适配器把属性值映射优先于 DOM Name 属性 | 取标签名用 LocalName，取 XML 属性用 GetAttribute，查子集合用 SelectNodes 或 XPath |
| 传 -Depth 0 或 -Encoding 报参数错误 | Depth 的 ValidateRange 最小值为 1；ConvertTo-Xml 是纯内存 cmdlet 不提供 Encoding 参数 | Depth 从 1 起步按嵌套层数设置；需要落盘时在拿到结果后自行用指定编码写文件 |
| 数组序列化后只有一个 Object 节点 | 用 -InputObject 直接传数组时数组整体被当成 System.Object[] 单个对象包装 | 需要 N 条记录平铺成 N 个并列 Object 时改用管道逐项传入，需要整体包装时用 -InputObject |

## 进阶：触发边界、异常链层级与三种产物 DOM 等价性

基础脚本已经证明默认深度对嵌套 PSCustomObject 会破坏 XML，但工程上更关心「边界到底画在哪」。进阶脚本进一步对照哈希表嵌套与 PSCustomObject 嵌套的差异、数组参数值与管道输入在 DOM 子节点层面的精细结构、Stream 分段边界与错误拼接方式、强转异常链的层级类型，以及标量对象在不同 Depth 下是否变化、XPath 查询返回集合的真实 .NET 类型，最后验证 As String、As Document 与 Stream 空串拼接三种产物解析成 DOM 后是否指向完全相同的规范化结构。全部检查只使用内存对象与 DOM API，耗时在一秒左右。

```powershell
$ErrorActionPreference = 'Stop'

function Find-XmlError([System.Exception]$Exception) {
  $cur = $Exception
  while ($null -ne $cur -and $cur -isnot [System.Xml.XmlException]) { $cur = $cur.InnerException }
  return $cur
}

function Invoke-Capture([scriptblock]$Action) {
  try {
    $val = & $Action
    return [pscustomobject]@{ Ok = $true; Val = $val; ExType = ''; ExName = ''; Fqid = ''; HasOuterLine = $false; L = 0; P = 0 }
  } catch {
    $err = $_
    $xe = Find-XmlError $err.Exception
    $ln = 0; $lp = 0
    if ($null -ne $xe) { $ln = [int]$xe.LineNumber; $lp = [int]$xe.LinePosition }
    $hasLine = $null -ne $err.Exception.PSObject.Properties['LineNumber']
    return [pscustomobject]@{ Ok = $false; Val = $null; ExType = $err.Exception.GetType().FullName; ExName = $err.Exception.GetType().Name; Fqid = ($err.FullyQualifiedErrorId -split ',')[0]; HasOuterLine = $hasLine; L = $ln; P = $lp }
  }
}

function Load-XmlOk([string]$Text) {
  $doc = New-Object System.Xml.XmlDocument
  try {
    $doc.LoadXml($Text)
    return [pscustomobject]@{ Ok = $true; Doc = $doc; L = 0; P = 0 }
  } catch {
    $xe = Find-XmlError $_.Exception
    $ln = 0; $lp = 0
    if ($null -ne $xe) { $ln = [int]$xe.LineNumber; $lp = [int]$xe.LinePosition }
    return [pscustomobject]@{ Ok = $false; Doc = $null; L = $ln; P = $lp }
  }
}

$flat = [pscustomobject]@{ Name = 'alpha'; Num = 3 }
$nest = [pscustomobject]@{ Name = 'alpha'; Num = 3; Nested = [pscustomobject]@{ X = 1; Y = 2 } }

$nh = [pscustomobject]@{ Name = 'alpha'; Nested = @{ X = 1 } }
$h1 = Invoke-Capture { ConvertTo-Xml -InputObject $nh -As Document -ErrorAction Stop }
$h2 = Invoke-Capture { ConvertTo-Xml -InputObject $nh -As Document -Depth 2 -ErrorAction Stop }
$sNH = ConvertTo-Xml -InputObject $nh -As String -Depth 2 -ErrorAction Stop
$lh = Load-XmlOk $sNH
$hOk = $h1.Ok -and $h2.Ok -and $lh.Ok -and ($h1.Val.DocumentElement.LocalName -ceq 'Objects') -and ($h2.Val.DocumentElement.LocalName -ceq 'Objects') -and ($lh.Doc.DocumentElement.LocalName -ceq 'Objects') -and ($lh.Doc.SelectNodes('/Objects/Object').Count -eq 1)

$sArr = ConvertTo-Xml -InputObject @('a', 'b') -As String -Depth 2 -ErrorAction Stop
$sPipe = @('a', 'b') | ConvertTo-Xml -As String -Depth 2 -ErrorAction Stop
$lArr = Load-XmlOk $sArr
$lPipe = Load-XmlOk $sPipe
$aObj = $lArr.Doc.SelectNodes('/Objects/Object')
$pObj = $lPipe.Doc.SelectNodes('/Objects/Object')
$arrKids = @($aObj[0].ChildNodes | ForEach-Object { $_.LocalName + ':' + $_.InnerText })
$arrTypes = @($aObj[0].ChildNodes | ForEach-Object { $_.GetAttribute('Type') })
$pipeTypes = ($pObj | ForEach-Object { $_.GetAttribute('Type') }) -join ','
$pipeInner = ($pObj | ForEach-Object { $_.InnerText }) -join ','
$aOk = ($sArr.GetType().FullName -ceq 'System.String') -and ($sPipe.GetType().FullName -ceq 'System.String')
$aOk = $aOk -and ($aObj.Count -eq 1) -and ($pObj.Count -eq 2) -and ($lArr.Doc.SelectNodes('//Objects').Count -eq 1) -and ($lPipe.Doc.SelectNodes('//Objects').Count -eq 1)
$aOk = $aOk -and ($aObj[0].GetAttribute('Type') -ceq 'System.Object[]') -and ($pipeTypes -ceq 'System.String,System.String')
$aOk = $aOk -and ($pipeInner -ceq 'a,b') -and (($arrKids -join ',') -ceq 'Property:a,Property:b') -and (($arrTypes -join ',') -ceq 'System.String,System.String')
$aOk = $aOk -and ($sArr.Length -eq 207) -and ($sPipe.Length -eq 147) -and ($pObj[0].FirstChild.LocalName -ceq '#text')

$sStream = ConvertTo-Xml -InputObject $flat -As Stream -ErrorAction Stop
$seg2Ok = $sStream[2].StartsWith('<Object Type="System.Management.Automation.PSCustomObject">') -and $sStream[2].TrimEnd().EndsWith('</Object>') -and $sStream[2].Contains('Name="Name"') -and $sStream[2].Contains('Type="System.Int32"')
$commaJoin = $sStream -join ','
$lc = Load-XmlOk $commaJoin
$sNestStream = ConvertTo-Xml -InputObject $nest -As Stream -ErrorAction Stop
$lnStream = Load-XmlOk ($sNestStream -join '')
$stOk = $seg2Ok -and (-not $lc.Ok) -and (-not $lnStream.Ok) -and ($lnStream.L -eq 7) -and ($lnStream.P -eq 16) -and (@($sNestStream).Count -eq 4) -and (($sNestStream -join '').Length -eq 559)

$sDef = ConvertTo-Xml -InputObject $nest -As String -ErrorAction Stop
$castCap = Invoke-Capture { [xml]$sDef }
$d2Doc = ConvertTo-Xml -InputObject $nest -As Document -Depth 2 -ErrorAction Stop
$reloaded = Load-XmlOk $d2Doc.OuterXml
$chainOk = (-not $castCap.Ok) -and (-not $castCap.HasOuterLine) -and ($castCap.L -eq 10) -and ($castCap.P -eq 12)
$chainOk = $chainOk -and ($castCap.ExType -ceq 'System.Management.Automation.RuntimeException') -and ($castCap.Fqid -ceq 'InvalidCastToXmlDocument')
$chainOk = $chainOk -and $reloaded.Ok -and ($reloaded.Doc.OuterXml -ceq $d2Doc.OuterXml) -and ($reloaded.Doc.SelectNodes('/Objects/Object/Property').Count -eq 3)

$sFlat1 = ConvertTo-Xml -InputObject $flat -As String -Depth 1 -ErrorAction Stop
$sFlatDef = ConvertTo-Xml -InputObject $flat -As String -ErrorAction Stop
$dFlatD1 = ConvertTo-Xml -InputObject $flat -As Document -Depth 1 -ErrorAction Stop
$dFlatD2 = ConvertTo-Xml -InputObject $flat -As Document -Depth 2 -ErrorAction Stop
$dFlatD100 = ConvertTo-Xml -InputObject $flat -As Document -Depth 100 -ErrorAction Stop
$fOk = ($sFlat1 -ceq $sFlatDef) -and ($sFlat1.Length -eq 261) -and ($dFlatD1.OuterXml.Length -eq 237)
$fOk = $fOk -and ($dFlatD2.OuterXml -ceq $dFlatD1.OuterXml) -and ($dFlatD100.OuterXml -ceq $dFlatD1.OuterXml) -and ($dFlatD2.DocumentElement.LocalName -ceq 'Objects')

$cmd = Get-Command ConvertTo-Xml
$vr = $cmd.Parameters['Depth'].Attributes | Where-Object { $_ -is [System.Management.Automation.ValidateRangeAttribute] }
$swType = $cmd.Parameters['NoTypeInformation'].ParameterType.FullName
$rangeMetaOk = ([int]$vr.MinRange -eq 1) -and ([int]$vr.MaxRange -eq 2147483647) -and ($vr.MinRange.GetType().FullName -ceq 'System.Int32') -and ($swType -ceq 'System.Management.Automation.SwitchParameter')
$rangeMetaOk = $rangeMetaOk -and (-not $cmd.Parameters['Depth'].IsMandatory) -and (-not $cmd.Parameters['As'].IsMandatory) -and (-not $cmd.Parameters['NoTypeInformation'].IsMandatory)

$selProp = $d2Doc.SelectSingleNode("/Objects/Object/Property[@Name='Num']")
$selMiss = $d2Doc.SelectSingleNode('/Objects/MissingNode')
$nodeList = $d2Doc.SelectNodes('/Objects/Object/Property')
$xpathOk = ($null -ne $selProp) -and ($selProp.InnerText -ceq '3') -and ($selProp.GetAttribute('Type') -ceq 'System.Int32') -and ($null -eq $selMiss)
$xpathOk = $xpathOk -and ($nodeList -is [System.Xml.XmlNodeList]) -and ($nodeList.Count -eq 3) -and ($d2Doc.SelectNodes("//Property[@Type='System.Int32']").Count -eq 3)

$sFlatStr = ConvertTo-Xml -InputObject $flat -As String -ErrorAction Stop
$lsFlat = Load-XmlOk $sFlatStr
$dFlatDoc = ConvertTo-Xml -InputObject $flat -As Document -ErrorAction Stop
$sDocEq = $lsFlat.Ok -and ($lsFlat.Doc.DocumentElement.OuterXml -ceq $dFlatDoc.DocumentElement.OuterXml) -and ($lsFlat.Doc.SelectNodes('//*').Count -eq $dFlatDoc.SelectNodes('//*').Count)
$sDocEq = $sDocEq -and ($lsFlat.Doc.DocumentElement.LocalName -ceq 'Objects') -and ($lsFlat.Doc.SelectNodes('/Objects/Object/Property').Count -eq 2)

$lsStream = Load-XmlOk ($sStream -join '')
$streamDomOk = $lsStream.Ok -and ($lsStream.Doc.DocumentElement.LocalName -ceq 'Objects') -and ($lsStream.Doc.DocumentElement.OuterXml -ceq $dFlatDoc.DocumentElement.OuterXml)
$streamDomOk = $streamDomOk -and ($lsStream.Doc.SelectNodes('/Objects/Object/Property').Count -eq 2) -and ($lsStream.Doc.SelectNodes('/Objects/Object/Property')[1].InnerText -ceq '3')

$nestSc = ConvertTo-Xml -InputObject $nest -As String -Depth 5 -ErrorAction Stop
$sDepth5Ok = ($nestSc.Length -eq 477) -and ($nestSc -ceq (ConvertTo-Xml -InputObject $nest -As String -Depth 2 -ErrorAction Stop))
$doc5 = Load-XmlOk $nestSc
$nestObj = $doc5.Doc.SelectNodes('/Objects/Object')[0]
$nameNodes = $doc5.Doc.SelectNodes("/Objects/Object/Property[@Name='Name']")
$sDepth5Ok = $sDepth5Ok -and $doc5.Ok -and ($doc5.Doc.SelectNodes('/Objects/Object/Property[@Name="MissingProp"]').Count -eq 0) -and ($nameNodes.Count -eq 1) -and ($nameNodes[0].InnerText -ceq 'alpha') -and ($nestObj.ChildNodes.Count -eq 3)

$checks = @()
$checks += [pscustomobject]@{ Name = 'hashtable_nested_survives_default_document'; Ok = $hOk }
$checks += [pscustomobject]@{ Name = 'array_inputobject_vs_pipeline_dom_details'; Ok = $aOk }
$checks += [pscustomobject]@{ Name = 'stream_segments_boundaries_and_bad_join'; Ok = $stOk }
$checks += [pscustomobject]@{ Name = 'exception_chain_drilldown_and_doc_roundtrip'; Ok = $chainOk }
$checks += [pscustomobject]@{ Name = 'flat_explicit_depths_stable_outerxml'; Ok = $fOk }
$checks += [pscustomobject]@{ Name = 'depth_range_max_and_switch_metadata'; Ok = $rangeMetaOk }
$checks += [pscustomobject]@{ Name = 'dom_selectsingle_xpath_and_nodelist_types'; Ok = $xpathOk }
$checks += [pscustomobject]@{ Name = 'string_and_document_dom_equivalence'; Ok = $sDocEq }
$checks += [pscustomobject]@{ Name = 'stream_join_dom_matches_document_mode'; Ok = $streamDomOk }
$checks += [pscustomobject]@{ Name = 'depth5_stable_xpath_filters_and_childnodes'; Ok = $sDepth5Ok }

$bad = @($checks | Where-Object { $_.Ok -ne $true } | ForEach-Object { $_.Name })
if ($bad.Count -gt 0 -or $checks.Count -ne 10) {
  [Console]::Error.WriteLine('failed:' + ($bad -join ','))
  exit 1
}
foreach ($p in $checks) { Write-Output ($p.Name + '=true') }
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
hashtable_nested_survives_default_document=true
array_inputobject_vs_pipeline_dom_details=true
stream_segments_boundaries_and_bad_join=true
exception_chain_drilldown_and_doc_roundtrip=true
flat_explicit_depths_stable_outerxml=true
depth_range_max_and_switch_metadata=true
dom_selectsingle_xpath_and_nodelist_types=true
string_and_document_dom_equivalence=true
stream_join_dom_matches_document_mode=true
depth5_stable_xpath_filters_and_childnodes=true
```

第一条 `hashtable_nested_survives_default_document=true` 把触发边界精确缩小了：同样外层是 PSCustomObject，当 Nested 属性的值写成哈希表 @{ X = 1 } 而不是 [pscustomobject]@{ X = 1 } 时，省略 As 的默认 Document 模式、显式 As Document Depth 2 以及 As String Depth 2 再 LoadXml 全部成功，根元素都是 Objects，顶层 Object 计数为 1。这个对照与基础脚本在坏片段里看到 PSNoteProperty 类型名完全呼应：[pscustomobject] 的自定义属性属于 PSNoteProperty 适配器成员，在默认 Depth 1 的片段序列化路径里触发了 PowerShell 5.1 的嵌套展开缺陷，而哈希表走键值字典序列化路径不在同一个触发点上。所以不要把结论泛化成「所有嵌套都会坏」，准确说法是嵌套 PSCustomObject 属性值在默认 Depth 1 下会坏。

`array_inputobject_vs_pipeline_dom_details=true` 把两种传数组方式的内部 DOM 形态拆到了元素级。用 -InputObject 传 @('a', 'b') 时返回单个 207 字符的 System.String，根 Objects 下只有一个 Object（全文档 //Objects 计数也只有 1），其 Type 属性是 System.Object[]，它的两个子元素都是 Property 标签且 Type 为 System.String、InnerText 依次是 a 和 b，拼成的 属性标签:值文本 列表精确为 Property:a,Property:b。而经管道输入同样的两个字符串时返回单个 147 字符的 System.String，根 Objects 下有两个并列 Object，Type 拼起来是 System.String,System.String，InnerText 拼起来是 a,b；最有意思的是管道模式下 Object 的 FirstChild.LocalName 实测为 #text——字符串标量值直接以文本节点放在 Object 里面，并没有包一层 Property 子元素！这解释了为什么处理混合结构 XML 时要用 SelectNodes 与 LocalName 显式判断节点类型，而不能假设每个 Object 的孩子一定是 Property。

`stream_segments_boundaries_and_bad_join=true` 进一步检查了 Stream 分段片段与拼接细节。第 2 段（190 字符那段）以带 PSCustomObject 类型的 Object 开标签开始、去掉尾部空白后以 Object 闭标签结束，且内部包含 Name 等于 Name 与 Type 为 System.Int32 的完整标记；如果把四段用逗号 -join 拼接，拼接结果喂给 LoadXml 会失败（逗号落在 XML 声明与根元素之间等位置破坏了语法），所以正确拼法就是空字符串 -join ''。另外 nest 在默认深度下虽然 As Stream 也能拿到 4 段字符串且空串拼接总长为 559，但 LoadXml 同样失败并抛出 XmlException——这里行列号是 7 行 16 列而不是 String/Document 模式的 10 行 12 列，原因是 Stream 分段片段的换行布局与 As String 美化布局不同！这条断言把「非良构结论稳定、行列号随序列化布局变化」区分得很清楚：布局变了不要死背行列数字，锁定 XmlException 类型与行列大于 0 即可。

`exception_chain_drilldown_and_doc_roundtrip=true` 把强转报错时的外层形态与文档自往返验证连了起来：对 nest 的默认 As String 字符串做 [xml] 强转，外层异常 FullName 精确是 System.Management.Automation.RuntimeException，首段 FQID 是 InvalidCastToXmlDocument，外层异常对象上根本没有 LineNumber 属性（通过 PSObject.Properties 检查确认不存在，所以直接写 $_.Exception.LineNumber 只会得到 $null）；钻取 InnerException 链后依然定位到 10 行 12 列的 XmlException。同时把 Depth 2 的 Document 对象取其 OuterXml 再用新 XmlDocument.LoadXml 重新加载，得到的 OuterXml 与原 Document 的 OuterXml 逐字符相等（-ceq 为 True），Property 节点仍为 3 个，说明良构文档的序列化往返是幂等稳定的。

第五、六条分别验证标量对象的深度稳定性与参数元数据边界。`flat_explicit_depths_stable_outerxml=true` 显示平面对象 flat 只有标量属性时，显式 Depth 1 的 As String 与默认 As String 完全 -ceq 相等（长度都是 261），而 Document 模式下 Depth 1、Depth 2、甚至 Depth 100 的 OuterXml 全部逐字符相等且长度恒为 237。这从反面提醒我们：「显式加了 Depth 后字符串变长或变短」并不是判断 Depth 是否生效的通用信号——对含嵌套 PSCustomObject 的对象，Depth 从 1 变 2 是从坏 XML 变 477 的好 XML；对无深层嵌套的对象，加再高的 Depth 也只是原样输出。`depth_range_max_and_switch_metadata=true` 只做安全的元数据检查而不去执行超大深度递归：Depth 的 ValidateRange 最小值 1、最大值 2147483647 且 MinRange 的运行时类型就是 System.Int32；NoTypeInformation 的 ParameterType.FullName 为 System.Management.Automation.SwitchParameter，Depth、As、NoTypeInformation 三个参数的 IsMandatory 均为 False（均可选）。

后四条把 DOM 查询接口与三种模式的规范化等价性彻底打通。`dom_selectsingle_xpath_and_nodelist_types=true` 确认 SelectSingleNode 用属性谓词查 Name 为 Num 的节点返回 InnerText 为 3、Type 为 System.Int32 的节点，而查询不存在的路径返回 $null（不是空集合对象）；SelectNodes 返回的类型满足 [System.Xml.XmlNodeList] 类型判断，顶层 Property 计数为 3，整篇 XML 里 Type 属性等于 System.Int32 的 Property 共 3 个（外层 Num 一个加嵌套 X、Y 两个）。`string_and_document_dom_equivalence=true` 证明把 As String 的 261 字符文本 LoadXml 进新 XmlDocument 后，其 DocumentElement.OuterXml 与默认 Document 模式直接产出的 DocumentElement.OuterXml 逐字符相等，且两棵树的元素总数与 Property 数完全一致——默认 XmlDocument 的 PreserveWhitespace 默认为 False，解析时会丢弃纯空白缩进文本节点，所以美化字符串与紧凑 OuterXml 在规范化 DOM 层面重新合一。

`stream_join_dom_matches_document_mode=true` 进一步证明 Stream 四段空串拼接后 LoadXml 得到的文档，其 DocumentElement.OuterXml 也与默认 Document 模式的 DocumentElement.OuterXml 完全相等，两个 Property 节点中的第二个 InnerText 仍是 3。也就是说，对 flat 而言三种模式在「规范化 DOM」层面是同构的，差异只在外层返回载体（XmlDocument、单字符串、四段字符串数组）和序列化格式化的原始文本上。最后 `depth5_stable_xpath_filters_and_childnodes=true` 复核了 Depth 5 下输出字符串长度仍为 477 且与 Depth 2 的字符串 -ceq 完全相等，LoadXml 后用带 @Name 过滤条件的 XPath 查询不存在的属性返回 Count 为 0 的空集合，查询 Name 属性只有一个命中且 InnerText 为 alpha，顶层 Object 的 ChildNodes.Count 也是 3（纯空白文本节点未混入），DOM 断言全程稳定可靠。

## 注意事项与适用边界

- 本篇全部长度、行列号与 DOM 数值来自 PowerShell 5.1.26100.10248 实测；嵌套 PSCustomObject 默认深度非良构属于特定序列化分支缺陷，勿凭旧印象套用到所有版本。
- 对 ConvertTo-Xml 结果做异常断言时不要硬编码 Message 文本；用 try/catch 配合 -ErrorAction Stop 捕获，沿 InnerException 链找 XmlException 读取行列整数。
- 解析产物节点时优先使用 LocalName、GetAttribute、InnerText、SelectNodes 与 SelectSingleNode；点属性 Name 在带 Name 属性的元素上会被同名 XML 属性覆盖。
- 需要强类型完整往返与复杂嵌套可靠序列化时，ConvertTo-Xml 的通用结构不等同于 CLIXML 协议；对要求严格的场景应评估 CLIXML 或先扁平化对象再导出。

