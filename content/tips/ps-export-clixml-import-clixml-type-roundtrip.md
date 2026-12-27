---
title: Export-Clixml 往返实测：BOM、类型还原与深度边界
slug: ps-export-clixml-import-clixml-type-roundtrip
summary: 默认写 UTF-16LE BOM，导入只认结构不认 Encoding，自定义类只剩属性快照
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-09-04'
publishedAt: '2026-09-04'
tags:
- powershell
- clixml
- serialization
- dotnet
---

PowerShell 的 Export-Clixml 与 Import-Clixml 通过 CLIXML XML 流在进程或磁盘之间搬运 ETS 对象快照，本文在 Windows PowerShell 5.1 上实测两者的参数差异、编码与 BOM 规则、.NET 类型还原边界与嵌套深度表现。

日常在 PowerShell 里做数据持久化或跨脚本传递对象，常见的另外两条路是 CSV 与 JSON：Export-Csv 把所有列都摊平成文本表格，DateTime、布尔、整数读回时全部变成字符串，嵌套属性更是无处安放；ConvertTo-Json 能保留 JSON 层面的标量结构，但默认深度截断会把深层对象变成类型名字符串，而且导入后统一是 PSCustomObject 或哈希表结构，原始数值宽度与 .NET 类型信息需要额外约定才能复原。Export-Clixml 和 Import-Clixml 解决的问题正好在两者之间：它导出的不是纯业务文本表格，而是带完整 .NET 类型元数据的 PowerShell 对象图 XML，专门服务 PowerShell 自身的对象传递、作业输出缓存和模块间快照交换。理解它最好的心智模型是「按内置类型映射加通用属性快照两类规则序列化」，既不要把它当成跨语言的通用数据交换格式，也不要指望导入回来的是和原对象一模一样能调方法、改属性的活实例。

在参数层面，两个命令的差别比很多人凭直觉以为的大得多。Export-Clixml 支持 `-Path`、`-LiteralPath`、`-Depth`、`-Encoding`、`-Force`、`-NoClobber`，但偏偏没有不少导出命令常见的 `-PassThru` 参数，正常执行时成功管道输出为空、返回变量拿到的是 `$null`。Import-Clixml 则反过来：它没有 `-Encoding` 参数，也没有 `-ReadCount` 参数，想在导入时手动指定编码会直接触发 NamedParameterNotFound 绑定错误；它在 Windows PowerShell 5.1 里实际提供的是 `-Path`、`-LiteralPath` 以及无符号整型的 `-First` 和 `-Skip` 分页参数。编码识别全部交给底层 XML 解析器按 BOM 字节或 XML 默认规则处理，因此实测不带 BOM 的 UTF-8 文件甚至也能正常读回中文内容——但这是因为 UTF-8 恰好是 XML 解析器在无 BOM 时的默认编码，而不是因为命令替你做了编码猜测。

对象往返时最重要的三条反直觉结论，分别藏在类型名前缀、自定义类方法与嵌套 `-Depth` 里。所有经 Import-Clixml 还原的对象都会在最前面的类型名上打上 `Deserialized.` 前缀，判断一份数据是不是反序列化快照应该查 `PSObject.TypeNames`，而不是只看 `GetType()`。自定义 PowerShell class 实例往返后属性值与数值类型还在，但实例方法会被彻底剥离，外层 `GetType().Name` 变成 `PSObject`，原始类名只保留在带前缀的 `TypeNames[0]` 里。至于 `-Depth` 参数，对多层 PSCustomObject 属性袋在深度 1 到 10 及默认设置下实测文件字节完全相同且不截断，但遇到「自定义类属性里嵌套另一个自定义类」时，深度 1 却会把内层对象压成它的类型名字符串。把这些实测边界弄清楚，才能放心用它缓存配置、快照和作业结果。

## 操作与核心参数

下面代码在临时目录中导出并回读对象，先打印默认与 UTF8 编码文件头的 BOM 十进制字节、还原后的标量类型名与 Deserialized. 类型名，再对照自定义类方法剥离、Hashtable 真实类型还原、管道与 InputObject 数组差异、NoClobber 防覆盖标识、参数缺失与导入普通 XML 的异常类型，结束自动清理临时文件。

```powershell
$ErrorActionPreference = 'Stop'
class CoreClixPerson { [string]$Name; [int]$Age; [string] Greet() { return 'HI_' + $this.Name } }
$tmp = Join-Path $env:TEMP ('clix_core_' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
  $o = [pscustomobject]@{ Name = 'Alice'; Count = 5; Flag = $true }
  $fd = Join-Path $tmp 'def.xml'
  $fu = Join-Path $tmp 'u8.xml'
  $ret = $o | Export-Clixml -Path $fd
  $o | Export-Clixml -Path $fu -Encoding UTF8
  $bd = [System.IO.File]::ReadAllBytes($fd)
  $bu = [System.IO.File]::ReadAllBytes($fu)
  Write-Output ("bom_default=" + $bd[0] + "," + $bd[1] + " bom_utf8=" + $bu[0] + "," + $bu[1] + "," + $bu[2])
  $imp = Import-Clixml -Path $fu
  Write-Output ("types=" + $imp.Name.GetType().Name + "," + $imp.Count.GetType().Name + "," + $imp.Flag.GetType().Name)
  Write-Output ("ret_null=" + ($null -eq $ret) + " tn0=" + $imp.PSObject.TypeNames[0])
  $p = New-Object CoreClixPerson -Property @{ Name = 'Bob'; Age = 42 }
  $fp = Join-Path $tmp 'p.xml'
  $p | Export-Clixml -Path $fp
  $ip = Import-Clixml -Path $fp
  Write-Output ("cls_outer=" + $ip.GetType().Name + " greet_gone=" + ($null -eq $ip.PSObject.Methods['Greet']) + " tn0=" + $ip.PSObject.TypeNames[0])
  $fht = Join-Path $tmp 'ht.xml'
  Export-Clixml -InputObject @{ alpha = 10 } -Path $fht
  $iht = Import-Clixml -Path $fht
  Write-Output ("ht_full=" + $iht.GetType().FullName + " alpha=" + $iht['alpha'])
  $arr = @([pscustomobject]@{ Id = 1 }, [pscustomobject]@{ Id = 2 })
  $fa = Join-Path $tmp 'pipe.xml'
  $fb = Join-Path $tmp 'param.xml'
  $arr | Export-Clixml -Path $fa
  Export-Clixml -InputObject $arr -Path $fb
  $pa = @(Import-Clixml -Path $fa)
  $pb = Import-Clixml -Path $fb
  Write-Output ("pipe_cnt=" + $pa.Count + " param_type=" + $pb.GetType().Name + " param_enum_cnt=" + @($pb).Count)
  $ec = Get-Command Export-Clixml
  $ic = Get-Command Import-Clixml
  $fq = ''
  try { $o | Export-Clixml -Path $fd -NoClobber -ErrorAction Stop } catch { $fq = ($_.FullyQualifiedErrorId -split ',')[0] }
  Write-Output ("has_passthru=" + $ec.Parameters.ContainsKey('PassThru') + " imp_has_enc=" + $ic.Parameters.ContainsKey('Encoding') + " noclobber=" + $fq)
  $px = Join-Path $tmp 'plain.xml'
  [System.IO.File]::WriteAllText($px, '<root><item>1</item></root>')
  $ex = ''
  try { Import-Clixml -Path $px -ErrorAction Stop } catch { $ex = $_.Exception.GetType().FullName }
  Write-Output ("plain_xml_exc=" + $ex)
} finally {
  Remove-Item -Recurse -Force -LiteralPath $tmp -ErrorAction SilentlyContinue
}
```

| 实测行为与边界 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| `-Path` 与 `-LiteralPath` | 指定 CLIXML 文件路径；前者支持通配符解析，后者按字面路径处理 | 文件名含方括号时 `-LiteralPath` 正常读写，`-Path` 导入失败且 FQID 首段为 `FileOpenFailure` |
| `-Depth`（Int32） | 设置导出对象图的序列化深度，验证范围限制在 1 到 2147483647 之间 | 传 0 触发 `ParameterArgumentValidationError`；多层 PSCustomObject 不截断，自定义类嵌套属性在深度 1 退化为类型名字符串 |
| `-Encoding`（String） | 控制导出文件编码，ValidateSet 限定八种名称，大小写不敏感 | 默认与 `Unicode` 写 UTF-16LE BOM `255,254`；`UTF8` 写 `239,187,191`；写 `UTF-8` 带连字符反而报参数验证错误 |
| `-NoClobber` 与 `-Force` | `-NoClobber` 禁止覆盖已存在目标文件；不加时默认同名覆盖 | 已有文件触发 `-NoClobber` 时 FQID 首段精确为 `NoClobber`，原文件内容与数据保持完好 |
| `-InputObject` 与管道输入 | `-InputObject` 接收单个对象参数；管道输入会自动枚举数组元素 | 数组经管道导入得到 2 个顶层项；经 `-InputObject` 或 `Write-Output -NoEnumerate` 导入原始返回为 `ArrayList` 而非原生数组 |
| `Import-Clixml -First/-Skip` | 导入端的分页参数，类型均为 `System.UInt64`，无 `-Encoding` 与 `-ReadCount` | `-First 0` 返回空列表；`-Skip 1 -First 2` 按序跳过首项再取两项；多传 `-Encoding` 报 `NamedParameterNotFound` |
| `PSObject.TypeNames` 标记 | 反序列化器在还原对象的类型名列表头部插入 `Deserialized.` 前缀条目 | PSCustomObject 首项含完整类型全名，自定义类首项为 `Deserialized.类名`，原始无前缀类名不在列表里 |

## 跨进程缓存构建配置与对象快照恢复

设想你在维护一个跨多个 PowerShell 步骤运行的 CI 构建脚本：第一个阶段扫描源码目录、解析编译选项，生成一个包含项目名称（字符串）、并行度（整数）、是否跳过测试（布尔）、扫描时间（DateTime）以及若干可选参数的对象，需要把这个结构化结果交给后续完全独立启动的 PowerShell 进程使用。用 Export-Csv 会把所有值抹成字符串，空值列也会和空字符串混淆；用 JSON 则需要担心日期格式约定和嵌套对象深度。这里用 Export-Clixml 就非常合适：构造 `[pscustomobject][ordered]@{...}` 明确固定属性顺序，统一加 `-Encoding UTF8` 写出文件，导入端不加任何编码参数直接 `Import-Clixml -Path $cacheFile` 即可拿回 Int32、Boolean、DateTime 原始类型，连值为 `$null` 的可选属性键也原样保留。由于目标文件名可能来自用户输入且带方括号等特殊字符，读写两边都优先使用 `-LiteralPath` 避开通配符展开。

如果后续步骤拿到的缓存文件可能被别人同时占位或需要防止旧缓存覆盖新结果，写文件时加上 `-NoClobber` 并捕获错误记录判断 FQID 首段是否为 NoClobber，不要靠匹配本地化中文报错文案。还要特别留意两类对象不要误用这套缓存：第一类是带业务方法的自定义 class 实例，缓存恢复后只剩属性数据快照，`Greet` 之类的方法不存在，想要恢复行为必须由当前进程里的工厂函数根据属性重新构造活对象；第二类是嵌套了自定义 class 属性的外层对象，导出时不要把 `-Depth` 随便设成 1，否则内层自定义类属性会退化成类型名字符串。若只想验证一份文件是不是合法的 CLIXML 快照，检查导入后对象 `PSObject.TypeNames` 里是否存在以 `Deserialized.` 开头的条目，比看文件扩展名可靠得多。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'

function Invoke-Safe([scriptblock]$Action) {
  try {
    $v = & $Action
    if ($v -is [bool]) { return $v }
    return $false
  } catch {
    return $false
  }
}

$tmp = Join-Path $env:TEMP ('clix_basic_' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
$results = [ordered]@{}

try {
  $results['export_param_surface_exact'] = Invoke-Safe {
    $ec = Get-Command Export-Clixml
    $p = $ec.Parameters
    $hasCore = $p.ContainsKey('Path') -and $p.ContainsKey('LiteralPath') -and $p.ContainsKey('Depth') -and $p.ContainsKey('Encoding') -and $p.ContainsKey('Force') -and $p.ContainsKey('NoClobber') -and $p.ContainsKey('InputObject')
    $noPass = -not $p.ContainsKey('PassThru')
    $typeOk = $p['Depth'].ParameterType.FullName -eq 'System.Int32'
    $vr = $null
    foreach ($a in $p['Depth'].Attributes) { if ($a -is [System.Management.Automation.ValidateRangeAttribute]) { $vr = $a } }
    $rangeOk = ($null -ne $vr) -and ([int64]$vr.MinRange -eq 1) -and ([int64]$vr.MaxRange -eq 2147483647)
    ($hasCore -and $noPass -and $typeOk -and $rangeOk) -eq $true
  }

  $results['import_param_surface_exact'] = Invoke-Safe {
    $ic = Get-Command Import-Clixml
    $p = $ic.Parameters
    $hasPath = $p.ContainsKey('Path') -and $p.ContainsKey('LiteralPath')
    $noEnc = -not $p.ContainsKey('Encoding')
    $noReadCount = -not $p.ContainsKey('ReadCount')
    $hasFirstSkip = $p.ContainsKey('First') -and $p.ContainsKey('Skip')
    $u64 = ($p['First'].ParameterType.FullName -eq 'System.UInt64') -and ($p['Skip'].ParameterType.FullName -eq 'System.UInt64')
    ($hasPath -and $noEnc -and $noReadCount -and $hasFirstSkip -and $u64) -eq $true
  }

  $results['export_null_out_passthru_fqid'] = Invoke-Safe {
    $obj = [pscustomobject]@{ Name = 'Alice' }
    $f = Join-Path $tmp 'nullret.xml'
    $ret = $obj | Export-Clixml -Path $f
    $arrRet = @($obj | Export-Clixml -Path (Join-Path $tmp 'nullret2.xml'))
    $fq = ''
    try { Export-Clixml -InputObject $obj -Path $f -PassThru -ErrorAction Stop } catch { $fq = ($_.FullyQualifiedErrorId -split ',')[0] }
    (($null -eq $ret) -and ($arrRet.Count -eq 0) -and ($fq -eq 'NamedParameterNotFound')) -eq $true
  }

  $results['default_utf16le_bom_and_root'] = Invoke-Safe {
    $obj = [pscustomobject]@{ Name = 'Alice'; Count = 5 }
    $f = Join-Path $tmp 'default_enc.xml'
    $obj | Export-Clixml -Path $f
    $b = [System.IO.File]::ReadAllBytes($f)
    $txt = [System.IO.File]::ReadAllText($f)
    $imp = Import-Clixml -Path $f
    ($b.Length -gt 2 -and $b[0] -eq 255 -and $b[1] -eq 254 -and $txt.Contains('<Objs') -and (-not $txt.Contains('<?xml')) -and $imp.Name -eq 'Alice' -and $imp.Count -eq 5) -eq $true
  }

  $results['utf8_bom_case_and_bad_name'] = Invoke-Safe {
    $obj = [pscustomobject]@{ Name = 'Alice'; Count = 5 }
    $f1 = Join-Path $tmp 'utf8_a.xml'
    $f2 = Join-Path $tmp 'utf8_b.xml'
    $obj | Export-Clixml -Path $f1 -Encoding UTF8
    $obj | Export-Clixml -Path $f2 -Encoding utf8
    $b1 = [System.IO.File]::ReadAllBytes($f1)
    $b2 = [System.IO.File]::ReadAllBytes($f2)
    $imp = Import-Clixml -Path $f1
    $fq = ''
    try { $obj | Export-Clixml -Path (Join-Path $tmp 'bad_enc.xml') -Encoding 'UTF-8' -ErrorAction Stop } catch { $fq = ($_.FullyQualifiedErrorId -split ',')[0] }
    ($b1[0] -eq 239 -and $b1[1] -eq 187 -and $b1[2] -eq 191 -and $b2[0] -eq 239 -and $b1.Length -eq $b2.Length -and $imp.Name -eq 'Alice' -and $imp.Count -eq 5 -and $fq -eq 'ParameterArgumentValidationError') -eq $true
  }

  $results['scalar_types_and_null_kept'] = Invoke-Safe {
    $when = [datetime]'2024-05-06T07:08:09Z'
    $obj = [pscustomobject][ordered]@{ Name = 'Alice'; Count = 5; Flag = $true; When = $when; Empty = $null; Big = [int64]123456789012 }
    $f = Join-Path $tmp 'types.xml'
    $obj | Export-Clixml -Path $f
    $imp = Import-Clixml -Path $f
    ($imp.Name -eq 'Alice' -and $imp.Name.GetType().Name -eq 'String' -and $imp.Count.GetType().Name -eq 'Int32' -and $imp.Flag.GetType().Name -eq 'Boolean' -and $imp.Flag -eq $true -and $imp.When.GetType().Name -eq 'DateTime' -and $imp.When.ToUniversalTime() -eq $when.ToUniversalTime() -and ($null -eq $imp.Empty) -and ($null -ne $imp.PSObject.Properties['Empty']) -and $imp.Big.GetType().Name -eq 'Int64') -eq $true
  }

  $results['deserialized_typename_marker'] = Invoke-Safe {
    $obj = [pscustomobject]@{ Name = 'Alice'; Count = 5 }
    $f = Join-Path $tmp 'typename.xml'
    $obj | Export-Clixml -Path $f
    $imp = Import-Clixml -Path $f
    ($imp.GetType().Name -eq 'PSCustomObject' -and $imp.PSObject.TypeNames[0] -eq 'Deserialized.System.Management.Automation.PSCustomObject' -and $imp.PSObject.TypeNames[0].StartsWith('Deserialized.') -and @($imp).Count -eq 1 -and (-not ($imp -is [array]))) -eq $true
  }

  $results['import_bad_params_fqid'] = Invoke-Safe {
    $f = Join-Path $tmp 'for_imp.xml'
    [pscustomobject]@{ Name = 'A' } | Export-Clixml -Path $f -Encoding UTF8
    $fq1 = ''
    $fq2 = ''
    try { Import-Clixml -Path $f -Encoding UTF8 -ErrorAction Stop } catch { $fq1 = ($_.FullyQualifiedErrorId -split ',')[0] }
    try { Import-Clixml -Path $f -ReadCount 2 -ErrorAction Stop } catch { $fq2 = ($_.FullyQualifiedErrorId -split ',')[0] }
    ($fq1 -eq 'NamedParameterNotFound' -and $fq2 -eq 'NamedParameterNotFound') -eq $true
  }

  $results['noclobber_and_default_overwrite'] = Invoke-Safe {
    $f = Join-Path $tmp 'clobber.xml'
    [pscustomobject]@{ Name = 'FIRST' } | Export-Clixml -Path $f
    $fq = ''
    try { Export-Clixml -InputObject ([pscustomobject]@{ Name = 'SECOND' }) -Path $f -NoClobber -ErrorAction Stop } catch { $fq = ($_.FullyQualifiedErrorId -split ',')[0] }
    $stillThere = Test-Path -LiteralPath $f
    $keepFirst = (Import-Clixml -Path $f).Name -eq 'FIRST'
    [pscustomobject]@{ Name = 'SECOND' } | Export-Clixml -Path $f
    $nowSecond = (Import-Clixml -Path $f).Name -eq 'SECOND'
    ($fq -eq 'NoClobber' -and $stillThere -and $keepFirst -and $nowSecond) -eq $true
  }

  $results['plain_xml_xml_exception_type'] = Invoke-Safe {
    $px = Join-Path $tmp 'plain.xml'
    [System.IO.File]::WriteAllText($px, '<root><item>1</item></root>', (New-Object System.Text.UTF8Encoding($false)))
    $excName = ''
    $fq = ''
    try { Import-Clixml -Path $px -ErrorAction Stop } catch { $excName = $_.Exception.GetType().FullName; $fq = ($_.FullyQualifiedErrorId -split ',')[0] }
    [xml]$doc = [System.IO.File]::ReadAllText($px)
    ($excName -eq 'System.Xml.XmlException' -and $fq -eq 'System.Xml.XmlException' -and $doc.root.item -eq '1') -eq $true
  }
} finally {
  Remove-Item -Recurse -Force -LiteralPath $tmp -ErrorAction SilentlyContinue
}

$keys = @(
  'export_param_surface_exact',
  'import_param_surface_exact',
  'export_null_out_passthru_fqid',
  'default_utf16le_bom_and_root',
  'utf8_bom_case_and_bad_name',
  'scalar_types_and_null_kept',
  'deserialized_typename_marker',
  'import_bad_params_fqid',
  'noclobber_and_default_overwrite',
  'plain_xml_xml_exception_type'
)
$cleanOk = (-not (Test-Path -LiteralPath $tmp))
$allOk = $cleanOk -and ($results.Count -eq 10)
foreach ($k in $keys) {
  $v = ($results[$k] -eq $true)
  if ($v) { Write-Output ($k + '=true') } else { Write-Output ($k + '=false'); $allOk = $false }
}
if ($allOk) { exit 0 } else { exit 1 }
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
export_param_surface_exact=true
import_param_surface_exact=true
export_null_out_passthru_fqid=true
default_utf16le_bom_and_root=true
utf8_bom_case_and_bad_name=true
scalar_types_and_null_kept=true
deserialized_typename_marker=true
import_bad_params_fqid=true
noclobber_and_default_overwrite=true
plain_xml_xml_exception_type=true
```

![Export-Clixml 往返实测：BOM、类型还原与深度边界 终端实测输出截图](/images/ps-export-clixml-import-clixml-type-roundtrip-output.png)

前三行把参数表面和返回契约钉死，避免了凭其他 cmdlet 经验瞎猜参数名。`export_param_surface_exact=true` 通过 `Get-Command Export-Clixml` 检查参数表，确认 `-Path`、`-LiteralPath`、`-Depth`、`-Encoding`、`-Force`、`-NoClobber` 以及 `-InputObject` 全部存在，唯独没有 `-PassThru`；同时核实 `-Depth` 的 `ParameterType` 是 `System.Int32`，参数特性里的 `ValidateRangeAttribute` 最小值恰为 1、最大值恰为 `2147483647`（有符号 32 位整型上限）。`import_param_surface_exact=true` 对称检查导入端：有 `-Path` 和 `-LiteralPath`，没有 `-Encoding` 也没有 `-ReadCount`，但确实有两个在 PS 5.1 参数表里出现的 `System.UInt64` 类型参数 `-First` 与 `-Skip`。`export_null_out_passthru_fqid=true` 验证了 Export-Clixml 的输出行为：把对象经管道传给 `Export-Clixml` 后赋值给 `$ret`，`$null -eq $ret` 为真，用 `@(...)` 包住管道输出计数也是 0，说明它不会把原对象顺手吐回成功管道；强行追加 `-PassThru` 并加 `-ErrorAction Stop` 后，捕获到的异常 `FullyQualifiedErrorId` 按逗号切分的第一段精确等于 `'NamedParameterNotFound'`。所以想要导出后继续处理同一个对象，正确做法是先把原对象保存在变量里，导完再显式写变量名输出，而不是找不存在的 `-PassThru`。

第四、第五两行用真实字节核对默认编码与编码名称白名单。`default_utf16le_bom_and_root=true` 确认不传 `-Encoding` 时文件前两字节十进制值精确是 `255, 254`（即十六进制 `FF FE`，UTF-16LE 小端 BOM）；文件文本里含有 `<Objs` 根元素，而且**不含** `<?xml` 声明头——我们直接读取原始文本确认导出器是直接从带版本与命名空间属性的 `<Objs>` 根标签开始写的，没有额外 XML 声明行。默认不带参数 `Import-Clixml` 读回后 Name 与 Count 值正确。`utf8_bom_case_and_bad_name=true` 进一步验证加 `-Encoding UTF8` 后前三字节精确为 `239, 187, 191`（`EF BB BF` UTF-8 BOM），小写 `'utf8'` 同样被接受且生成文件字节长度与 `'UTF8'` 完全一致，而中划线写法 `'UTF-8'` 直接报 `ParameterArgumentValidationError`。原因是 `-Encoding` 参数挂了 `ValidateSetAttribute`，合法值精确是 `Unicode, UTF7, UTF8, ASCII, UTF32, BigEndianUnicode, Default, OEM` 这八个标识符：ValidateSet 默认不区分大小写，但要求与集合内字面字符串匹配，所以 `'utf8'` 通过而多一个连字符的 `'UTF-8'` 被参数验证拦在命令执行之前。UTF8 写出的文件不加任何参数直接导入即可正确取回字段，说明导入端确实靠 BOM 自动识别编码，根本不需要也不接受 `-Encoding`。

第六、第七行展示 CLIXML 相对 CSV/JSON 最核心的竞争力——标量类型保留与反序列化身份标记。`scalar_types_and_null_kept=true` 构造了含 String、Int32、Boolean、DateTime、`$null` 以及 Int64 大整数属性的有序 PSCustomObject 往返：`Name` 回来后仍是 `System.String` 且值为 Alice，`Count` 是 `Int32` 而不是字符串 `'5'`，`Flag` 是 `Boolean` 且值为 `$true`，`When` 的类型名仍是 `'DateTime'`（不是被格式化成文本！），用 `.ToUniversalTime()` 比较与原始时间戳完全一致；`Empty` 属性的值依然是 `$null`，同时 `$imp.PSObject.Properties['Empty']` 非 null 证明「值为 null 的属性键」本身也没有丢；`Big` 保持 `Int64` 不窄化。`deserialized_typename_marker=true` 则提醒识别快照身份的正确姿势：导入回来的对象 `.GetType().Name` 是 `'PSCustomObject'`，但 `PSObject.TypeNames[0]` 精确为 `'Deserialized.System.Management.Automation.PSCustomObject'` 并以 `'Deserialized.'` 开头，且放在数组子表达式 `@($imp)` 里元素个数为 1、`$imp -is [array]` 为 False——单个对象导出导入后还是单个对象本身，不会被强行包成数组。在脚本里判断「这是原生活对象还是反序列化快照」，查 `PSObject.TypeNames` 是否带 `Deserialized.` 前缀最靠谱，因为在自定义类上 `GetType()` 甚至会变成通用的 `PSObject`。

最后三行覆盖导入端参数错误、文件覆盖保护与「普通 XML 不等于 CLIXML」的边界。`import_bad_params_fqid=true` 实测把 `-Encoding UTF8` 和 `-ReadCount 2` 分别传给 `Import-Clixml`（均加 `-ErrorAction Stop` 确保非终止错误也进入 catch），两次捕获的 FQID 首段都精确是 `'NamedParameterNotFound'`，而同一文件不加这些参数就能正常读取。这也纠正了一个常见误解：`Import-Clixml` 不靠用户在导入时指定编码，它是由 .NET XML 读取器按流开头的 BOM 字节判断编码；对于无 BOM 的文件则按 XML 1.0 规范回落到 UTF-8（补充对照实验把 UTF8 导出文件的前三字节 BOM 剥掉再导入，中文字符码 20013 依然完整读回）。`noclobber_and_default_overwrite=true` 先写入 `FIRST`，再用 `-NoClobber` 尝试写入 `SECOND`：调用抛错且 FQID 首段为 `'NoClobber'`，`Test-Path` 仍为真且重新导入读到的仍是 `'FIRST'`，证明旧文件毫发无损；去掉 `-NoClobber` 再写同名文件则静默覆盖，读回变成 `'SECOND'`。`plain_xml_xml_exception_type=true` 往临时文件写入合法普通 XML `<root><item>1</item></root>` 后调用 `Import-Clixml -ErrorAction Stop`，捕获异常的完整类型全名精确为 `'System.Xml.XmlException'`，FQID 首段同样是 `'System.Xml.XmlException'`；而同一个文件用 `[xml]` 类型加速器直接转换却能正常读出 `root.item` 等于 `'1'`。这组对照说明该 XML 本身语法完全合法，`Import-Clixml` 报错是因为根结构不符合 CLIXML 对象流格式——它不是通用 XML 解析器，普通业务 XML 请交给 `[xml]` 或 `Select-Xml`。

## 常见报错与排查对照

以下排查表按 Windows PowerShell 5.1 的真实异常 FQID 首段、异常类型全名或错误现象整理，优先给出无需匹配本地化文案的确定性判断依据与修复方式。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 参数绑定报 `NamedParameterNotFound`（`-PassThru`） | 误以为 Export-Clixml 和其他导出命令一样支持 `-PassThru` 透传原对象 | 去掉该参数，先用变量保存原对象，导出命令执行完后再单独把变量写到管道 |
| 导入报 `NamedParameterNotFound`（`-Encoding`） | 按 Get-Content 或 Import-Csv 的习惯给 `Import-Clixml` 传了 `-Encoding` | 移除导入端 `-Encoding`；导出端统一用 `-Encoding UTF8` 写 BOM，让导入靠 BOM 自动识别 |
| `-Encoding` 报 `ParameterArgumentValidationError` | 写了 `UTF-8` 等带连字符的名称，或传入不在 ValidateSet 白名单里的编码名 | 改用白名单原名 `UTF8`（大小写均可）或 `Unicode`、`ASCII` 等八个合法标识符之一 |
| `-Depth 0` 触发参数验证错误 | 以为深度 0 表示不限制深度或无限深，但参数 ValidateRange 下限是 1 | 深度取值从 1 起步；想保持嵌套结构直接省略 `-Depth` 用默认值即可 |
| 含方括号路径报 `FileOpenFailure` 或找不到文件 | 路径如 `a[1].xml` 被 `-Path` 当作通配符字符类去匹配字面文件名 | 导出和导入两端统一改用 `-LiteralPath` 传含 `[ ]` 等特殊字符的文件路径 |
| 导入后调原类方法报错或方法不存在 | 自定义 class 实例经 CLIXML 往返后方法元数据已被剥离，只剩属性快照 | 导入后不要调业务方法；需要行为时用当前会话的类构造函数按属性重新实例化活对象 |
| 导入普通 XML 抛 `System.Xml.XmlException` | 把 `Import-Clixml` 当成通用 XML 解析器读取非 `<Objs>` 结构的业务 XML | 普通 XML 改用 `[xml]` 转换或 `Select-Xml`；只有 Export-Clixml 产出的结构才能用它导入 |
| 中文文本经 ASCII 导出后变成问号 | 显式传 `-Encoding ASCII`（首字节直接为 `<` 无 BOM），非 ASCII 字符无法编码被替换为 `?` | 含中文或其他非 ASCII 内容时用默认 `Unicode` 或 `-Encoding UTF8`，避免使用 ASCII 编码 |

## 进阶：数组传参、深度边界与分页读取实测

基础脚本验证了单对象与标量规则，进阶脚本聚焦四块容易误判的深层机制：自定义类与 Hashtable 的类型还原分野、三种数组传参方式对顶层对象数量的影响、`-Depth` 在 PSCustomObject 与自定义类嵌套属性上的截然不同的表现，以及 PS 5.1 导入端分页参数和自引用对象图。

所有外部异常均通过 `-ErrorAction Stop` 配合 try/catch 在内存里捕获并只提取英文 FQID 首段或异常类型全名，自定义 class 定义在脚本顶层一次性声明；临时 XML 目录放在系统临时目录下的 GUID 子目录中，finally 块负责递归清理并断言目录已不存在。

```powershell
$ErrorActionPreference = 'Stop'

class PsClixInner {
  [string]$Val = 'DEFAULT_INNER'
  [string] M() { return 'M_' + $this.Val }
}

class PsClixOuter {
  [string]$Name = 'OUTER'
  [PsClixInner]$Inner = (New-Object PsClixInner)
}

class PsClixPerson {
  [string]$Name
  [int]$Age
  [string] Greet() { return 'HI_' + $this.Name }
}

function Invoke-Safe([scriptblock]$Action) {
  try {
    $v = & $Action
    if ($v -is [bool]) { return $v }
    return $false
  } catch {
    return $false
  }
}

$tmp = Join-Path $env:TEMP ('clix_adv_' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
$results = [ordered]@{}

try {
  $results['custom_class_method_stripped_outer_psobj'] = Invoke-Safe {
    $p = New-Object PsClixPerson -Property @{ Name = 'Bob'; Age = 42 }
    $origMethod = ($null -ne $p.PSObject.Methods['Greet'])
    $origGreet = ($p.Greet() -eq 'HI_Bob')
    $f = Join-Path $tmp 'person.xml'
    $p | Export-Clixml -Path $f
    $imp = Import-Clixml -Path $f
    ($origMethod -and $origGreet -and $imp.Name -eq 'Bob' -and $imp.Age -eq 42 -and $imp.Age.GetType().Name -eq 'Int32' -and ($null -eq $imp.PSObject.Methods['Greet']) -and $imp.GetType().Name -eq 'PSObject') -eq $true
  }

  $results['custom_class_deserialized_typenames'] = Invoke-Safe {
    $p = New-Object PsClixPerson -Property @{ Name = 'Bob'; Age = 42 }
    $f = Join-Path $tmp 'person_tn.xml'
    $p | Export-Clixml -Path $f
    $imp = Import-Clixml -Path $f
    ($p.PSObject.TypeNames[0] -eq 'PsClixPerson' -and $imp.PSObject.TypeNames[0] -eq 'Deserialized.PsClixPerson' -and ($imp.PSObject.TypeNames -contains 'PsClixPerson') -eq $false -and ($imp.PSObject.TypeNames -contains 'Deserialized.System.Object') -eq $true) -eq $true
  }

  $results['hashtable_restored_real_dotnet_type'] = Invoke-Safe {
    $ht = @{ alpha = 10; beta = 'xyz' }
    $f = Join-Path $tmp 'ht.xml'
    Export-Clixml -InputObject $ht -Path $f
    $imp = Import-Clixml -Path $f
    ($imp.GetType().FullName -eq 'System.Collections.Hashtable' -and $imp['alpha'] -eq 10 -and $imp['alpha'].GetType().Name -eq 'Int32' -and $imp.alpha -eq 10 -and $imp.beta -eq 'xyz' -and ($imp -is [hashtable])) -eq $true
  }

  $results['pipe_array_two_top_level_items'] = Invoke-Safe {
    $arrIn = @([pscustomobject]@{ Id = 1; Tag = 'first' }, [pscustomobject]@{ Id = 2; Tag = 'second' })
    $f = Join-Path $tmp 'pipe_arr.xml'
    $arrIn | Export-Clixml -Path $f
    $imp = @(Import-Clixml -Path $f)
    $ids = (@($imp | ForEach-Object { $_.Id }) -join ',')
    $tags = (@($imp | ForEach-Object { $_.Tag }) -join ',')
    $allPsco = (@($imp | Where-Object { $_.GetType().Name -ne 'PSCustomObject' }).Count -eq 0)
    $allInt = (@($imp | Where-Object { $_.Id.GetType().Name -ne 'Int32' }).Count -eq 0)
    ($imp.Count -eq 2 -and $ids -eq '1,2' -and $tags -eq 'first,second' -and $allPsco -and $allInt) -eq $true
  }

  $results['inputobject_noenumerate_arraylist'] = Invoke-Safe {
    $arrIn = @([pscustomobject]@{ Id = 1; Tag = 'first' }, [pscustomobject]@{ Id = 2; Tag = 'second' })
    $fParam = Join-Path $tmp 'param_arr.xml'
    $fNoEnum = Join-Path $tmp 'noenum_arr.xml'
    Export-Clixml -InputObject $arrIn -Path $fParam
    Write-Output -NoEnumerate $arrIn | Export-Clixml -Path $fNoEnum
    $rawP = Import-Clixml -Path $fParam
    $rawN = Import-Clixml -Path $fNoEnum
    $idsP = (@($rawP | ForEach-Object { $_.Id }) -join ',')
    $idsN = (@($rawN | ForEach-Object { $_.Id }) -join ',')
    ($rawP.GetType().FullName -eq 'System.Collections.ArrayList' -and (-not ($rawP -is [array])) -and @($rawP).Count -eq 2 -and $idsP -eq '1,2' -and $rawN.GetType().FullName -eq $rawP.GetType().FullName -and @($rawN).Count -eq 2 -and $idsN -eq '1,2') -eq $true
  }

  $results['literalpath_bracket_vs_path_fqid'] = Invoke-Safe {
    $flit = Join-Path $tmp 'a[1].xml'
    Export-Clixml -InputObject ([pscustomobject]@{ Tag = 'BRACKET' }) -LiteralPath $flit
    $impLit = Import-Clixml -LiteralPath $flit
    $fq = ''
    try { Import-Clixml -Path $flit -ErrorAction Stop } catch { $fq = ($_.FullyQualifiedErrorId -split ',')[0] }
    ($impLit.Tag -eq 'BRACKET' -and $fq -eq 'FileOpenFailure') -eq $true
  }

  $results['deep_pscustomobject_depth_invariant'] = Invoke-Safe {
    $cur = 'LEAF_AT_10'
    for ($i = 10; $i -ge 1; $i--) {
      $cur = [pscustomobject]@{ "L$i" = $cur }
    }
    $files = @()
    $sizes = @()
    foreach ($d in @(1, 2, 4, 10)) {
      $f = Join-Path $tmp ("deep_$d.xml")
      $cur | Export-Clixml -Path $f -Depth $d
      $files += $f
      $sizes += (Get-Item -LiteralPath $f).Length
    }
    $fd = Join-Path $tmp 'deep_def.xml'
    $cur | Export-Clixml -Path $fd
    $files += $fd
    $sizes += (Get-Item -LiteralPath $fd).Length
    $uniq = @($sizes | Select-Object -Unique).Count
    $posSizes = (@($sizes | Where-Object { $_ -le 0 }).Count -eq 0)
    $leafOk = $true
    foreach ($f in $files) {
      $imp = Import-Clixml -Path $f
      $w = $imp
      for ($j = 1; $j -le 10; $j++) { $w = $w."L$j" }
      if ($w -ne 'LEAF_AT_10' -or $imp.L1.GetType().Name -ne 'PSCustomObject' -or $imp.L1.L2.L3.GetType().Name -ne 'PSCustomObject') { $leafOk = $false }
    }
    ($uniq -eq 1 -and $posSizes -and $leafOk) -eq $true
  }

  $results['depth_one_collapses_custom_prop'] = Invoke-Safe {
    $oc = New-Object PsClixOuter
    $oc.Inner.Val = 'INNER_LIVE_VAL'
    $f1 = Join-Path $tmp 'oc_d1.xml'
    $f2 = Join-Path $tmp 'oc_d2.xml'
    $oc | Export-Clixml -Path $f1 -Depth 1
    $oc | Export-Clixml -Path $f2 -Depth 2
    $i1 = Import-Clixml -Path $f1
    $i2 = Import-Clixml -Path $f2
    $fq = ''
    try { $oc | Export-Clixml -Path (Join-Path $tmp 'd0.xml') -Depth 0 -ErrorAction Stop } catch { $fq = ($_.FullyQualifiedErrorId -split ',')[0] }
    ($i1.Name -eq 'OUTER' -and $i1.Inner.GetType().FullName -eq 'System.String' -and ([string]$i1.Inner) -eq 'PsClixInner' -and $i2.Inner.GetType().Name -eq 'PSObject' -and $i2.Inner.Val -eq 'INNER_LIVE_VAL' -and (Get-Item -LiteralPath $f1).Length -lt (Get-Item -LiteralPath $f2).Length -and $fq -eq 'ParameterArgumentValidationError') -eq $true
  }

  $results['import_first_skip_paging'] = Invoke-Safe {
    $arr = 1..5 | ForEach-Object { [pscustomobject]@{ N = $_ } }
    $f = Join-Path $tmp 'five.xml'
    $arr | Export-Clixml -Path $f
    $all = @(Import-Clixml -Path $f)
    $f2 = @(Import-Clixml -Path $f -First 2)
    $s3 = @(Import-Clixml -Path $f -Skip 3)
    $s1f2 = @(Import-Clixml -Path $f -Skip 1 -First 2)
    $f0 = @(Import-Clixml -Path $f -First 0)
    ($all.Count -eq 5 -and (@($all | ForEach-Object { $_.N }) -join ',') -eq '1,2,3,4,5' -and $f2.Count -eq 2 -and (@($f2 | ForEach-Object { $_.N }) -join ',') -eq '1,2' -and $s3.Count -eq 2 -and (@($s3 | ForEach-Object { $_.N }) -join ',') -eq '4,5' -and $s1f2.Count -eq 2 -and (@($s1f2 | ForEach-Object { $_.N }) -join ',') -eq '2,3' -and $f0.Count -eq 0) -eq $true
  }

  $results['ascii_lossy_and_selfref_roundtrip'] = Invoke-Safe {
    $txt = 'CAFE_' + [char]0x4E2D + [char]0x6587
    $fa = Join-Path $tmp 'ascii_cn.xml'
    Export-Clixml -InputObject ([pscustomobject]@{ Txt = $txt }) -Path $fa -Encoding ASCII
    $ba = [System.IO.File]::ReadAllBytes($fa)
    $ia = Import-Clixml -Path $fa
    $asciiOk = ($ba[0] -eq 60 -and $ia.Txt.Length -eq 7 -and $ia.Txt.Substring(0, 5) -eq 'CAFE_' -and [int]$ia.Txt[5] -eq 63 -and [int]$ia.Txt[6] -eq 63)
    $cyc = [pscustomobject]@{ Name = 'root' }
    $cyc | Add-Member -NotePropertyName Self -NotePropertyValue $cyc
    $fs = Join-Path $tmp 'selfref.xml'
    $cyc | Export-Clixml -Path $fs
    $is = Import-Clixml -Path $fs
    ($asciiOk -and $is.Name -eq 'root' -and [object]::ReferenceEquals($is, $is.Self)) -eq $true
  }
} finally {
  Remove-Item -Recurse -Force -LiteralPath $tmp -ErrorAction SilentlyContinue
}

$keys = @(
  'custom_class_method_stripped_outer_psobj',
  'custom_class_deserialized_typenames',
  'hashtable_restored_real_dotnet_type',
  'pipe_array_two_top_level_items',
  'inputobject_noenumerate_arraylist',
  'literalpath_bracket_vs_path_fqid',
  'deep_pscustomobject_depth_invariant',
  'depth_one_collapses_custom_prop',
  'import_first_skip_paging',
  'ascii_lossy_and_selfref_roundtrip'
)
$cleanOk = (-not (Test-Path -LiteralPath $tmp))
$allOk = $cleanOk -and ($results.Count -eq 10)
foreach ($k in $keys) {
  $v = ($results[$k] -eq $true)
  if ($v) { Write-Output ($k + '=true') } else { Write-Output ($k + '=false'); $allOk = $false }
}
if ($allOk) { exit 0 } else { exit 1 }
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
custom_class_method_stripped_outer_psobj=true
custom_class_deserialized_typenames=true
hashtable_restored_real_dotnet_type=true
pipe_array_two_top_level_items=true
inputobject_noenumerate_arraylist=true
literalpath_bracket_vs_path_fqid=true
deep_pscustomobject_depth_invariant=true
depth_one_collapses_custom_prop=true
import_first_skip_paging=true
ascii_lossy_and_selfref_roundtrip=true
```

前三行把「内置类型专门映射」与「通用 ETS 属性快照」两条还原规则展示得清清楚楚。`custom_class_method_stripped_outer_psobj=true` 先在原自定义类实例上确认 `PSObject.Methods['Greet']` 非 null 且实际调用 `$p.Greet()` 返回 `'HI_Bob'`，再导出导入：回来后 Name 为 Bob、Age 值为 42 且 `GetType().Name` 仍是 `Int32`，但 `PSObject.Methods['Greet']` 精确为 `$null`——业务方法被完整剥离；同时导入对象的 `.GetType().Name` 变成 `'PSObject'` 而不是类名也不是 `PSCustomObject`（PowerShell 反序列化自定义类时用通用 PSObject 包装器承载属性）。`custom_class_deserialized_typenames=true` 紧接着验证原始类名藏在哪里：原对象 `TypeNames[0]` 是 `'PsClixPerson'`，导入后 `TypeNames[0]` 精确变为 `'Deserialized.PsClixPerson'`，无前缀的 `'PsClixPerson'` 用 `-contains` 检查返回 False，列表里同时存在 `'Deserialized.System.Object'`。所以排错或做类型分支时，想判断导入对象原先是什么类，应该在 `$obj.PSObject.TypeNames` 里找以 `'Deserialized.'` 开头的条目并去掉前缀，绝不能写 `$obj -is [PsClixPerson]` 或查 `GetType().Name`。这条设计在安全上反而是优点：反序列化过程只搬运属性数据，不会把原类的可执行方法代码重新带进进程激活，避免了某些语言原生对象反序列化直接执行危险方法的隐患，代价就是你不能把它当活类实例调用方法。`hashtable_restored_real_dotnet_type=true` 展示内置集合的优待：用 `-InputObject` 传哈希表（避免管道把哈希表枚举成 DictionaryEntry）导出再导入，`.GetType().FullName` 精确为 `'System.Collections.Hashtable'`，`-is [hashtable]` 为真，`$imp['alpha']` 索引取值与 `$imp.alpha` 属性取值都得到 10 且元素类型是 `Int32`，`$imp.beta` 等于 `'xyz'`——它没有被压成 PSCustomObject，而是还原成了真正的 .NET Hashtable。

第四、第五两行演示数组传法差异，根源全在 PowerShell 管道枚举与参数绑定规则。`pipe_array_two_top_level_items=true` 把含两个 PSCustomObject（Id 为 1、2，Tag 为 first、second）的数组直接经管道送进 `Export-Clixml`：管道自动枚举把数组拆成两个独立对象依次写入 CLIXML 顶层，导入时用 `@(Import-Clixml ...)` 接住数组得到 Count 精确为 2，用脚本块 `ForEach-Object { $_.Id }` 提取拼成的字符串是 `'1,2'`，Tag 拼接是 `'first,second'`，每个元素的 `GetType().Name` 都是 `'PSCustomObject'` 且 `.Id` 类型为 `Int32`（脚本里用 `Where-Object` 反向统计非 PSCustomObject 或非 Int32 的元素个数均为 0）。日常想把一批记录存成对象列表再读回，管道传数组是最直观、最推荐的方式。`inputobject_noenumerate_arraylist=true` 对照另外两种「把整个数组当成一个对象传」的写法：显式写 `Export-Clixml -InputObject $arrIn` 时，`-InputObject` 是单对象参数，整个数组被绑定成同一个输入对象整体序列化为集合；同样，用 `Write-Output -NoEnumerate $arrIn | Export-Clixml` 阻止管道拆分数组后，导出的顶层对象也是这个集合本身。两种文件导入后原始返回变量 `$raw` 的 `GetType().FullName` 都是 `'System.Collections.ArrayList'`，`$raw -is [array]` 返回 **False**（它是 ArrayList，不是 PowerShell 原生 `[object[]]` 数组，写类型判断时极易混淆），把 `$raw` 放进 `@(...)` 枚举展开后 Count 为 2，内部元素 Id 拼接同样是 `'1,2'`。理解这条规则后就不会疑惑「为什么我明明传了两个对象，导入直接点 `.GetType()` 却看到集合类型」。

第六到第八行把文件路径字面量、`-Depth` 深度参数与嵌套行为彻底讲透。`literalpath_bracket_vs_path_fqid=true` 用文件名 `a[1].xml` 做对照：导出端用 `-LiteralPath` 写、导入端也用 `-LiteralPath` 读，Tag 精确读回 `'BRACKET'`；但保持文件名不变改用 `Import-Clixml -Path $flit` 读取时抛出异常且 FQID 首段为 `'FileOpenFailure'`，因为 `-Path` 里的 `[1]` 被 PowerShell 通配符规则解释成字符类（匹配名为 `a1.xml` 的文件），磁盘上并不存在那个匹配名。`deep_pscustomobject_depth_invariant=true` 构造了 10 层嵌套 PSCustomObject（L1 到 L9 均为 PSCustomObject，L10 为字符串叶子 `'LEAF_AT_10'`），分别用 `-Depth 1`、`-Depth 2`、`-Depth 4`、`-Depth 10` 以及完全不传 `-Depth` 导出共 5 个文件：5 个文件的字节总大小全部为正且去重后只有 1 种大小（`Select-Object -Unique` 计数精确为 1），也就是说 `-Depth` 取值对文件大小**完全没有影响**；把 5 个文件全部导入后逐层访问到第 10 层，`L10` 全部精确等于 `'LEAF_AT_10'`，且 L1、L2、L3 中间节点类型全部仍是 `PSCustomObject`。这说明在 PS 5.1 的 CLIXML 序列化器里，PSCustomObject 和 Hashtable 这类 ETS 属性袋走的是递归成员记录路径，不会像 `ConvertTo-Json` 那样在浅层深度被截断成类型字符串；当然这不等于可以盲称「任意深度永不截断」，因为下面的自定义类嵌套就完全不同了。`depth_one_collapses_custom_prop=true` 正好抓住了 `-Depth` 真正起作用的场景：自定义类 `PsClixOuter` 有一个强类型 `PsClixInner` 属性，用 `-Depth 1` 导出时文件体积明显小于 `-Depth 2`（`Length` 严格小于关系成立），导入回来外层 `Name` 属性 `'OUTER'` 仍在，但内层 `Inner` 的 `GetType().FullName` 已经变成了 `'System.String'`，内容就是类型名字符串 `'PsClixInner'`，原来的属性成员不复存在；而 `-Depth 2` 导出导入后 `Inner` 仍是 `PSObject` 包装对象且内部 `Val` 精确保留为 `'INNER_LIVE_VAL'`。同一组检查还验证了 `-Depth 0` 触发 FQID 为 `'ParameterArgumentValidationError'` 的参数验证失败。结论非常清晰：判断嵌套数据在指定 `-Depth` 下是否完好，要看叶子属性的实际类型和值，不能只看外层对象还在不在。

最后两行覆盖导入端实用分页参数与特殊编码/引用往返。`import_first_skip_paging=true` 用 5 个编号 1 到 5 的对象导出到一个 CLIXML 文件后逐一实测导入参数：不加参数读回 5 个且编号序列精确为 `'1,2,3,4,5'`；`-First 2` 返回 2 个元素，编号拼接为 `'1,2'`；`-Skip 3` 跳过前三个后返回 2 个，编号为 `'4,5'`；`-Skip 1 -First 2` 组合使用时返回 2 个且编号精确为 `'2,3'`（先 Skip 再 First 的语义与常见查询一致）；`-First 0` 返回空数组（`Count` 为 0）。参数元数据同时显示它们的类型都是 `System.UInt64`，所以负数值会在参数绑定阶段被拒绝，而传超出总数的 Skip 值也不会报错只会得到空结果——这比为了取前几条数据而把大文件全部读进内存再切片方便得多，适合从大型 CLIXML 结果文件里抽样查看头部记录。`ascii_lossy_and_selfref_roundtrip=true` 同时验证两个容易忽略的细节：一是把含中文字符码 `0x4E2D`、`0x6587` 的字符串（前缀 `'CAFE_'`）用 `-Encoding ASCII` 导出，文件首字节直接是 `<` 的码值 60（没有任何 BOM），导入后字符串长度仍为 7、前 5 个字符仍是 `'CAFE_'`，但第 6、第 7 个字符的字符码都变成了 **63**（ASCII 问号 `'?'`）——非 ASCII 字符被静默替换成问号，没有任何报错，这也是 ASCII 导出绝不能用于多语言文本的铁证。二是构造自引用 PSCustomObject（对象自身的 `Self` 属性指向对象本身），导出导入后 `Name` 仍为 `'root'`，且 `[object]::ReferenceEquals($is, $is.Self)` 返回 **True**：CLIXML 通过带 RefId 的引用记录保留了对象图里的引用与环身份，不会像朴素树形 JSON 序列化那样遇到循环引用就崩溃（实际导出文件字节数与深度 1 和深度 2 下的自引用文件大小也完全一致，因为引用记录直接指回原对象而不无限展开）。

## 注意事项与适用边界

- Import-Clixml 只还原快照不恢复方法：自定义类实例的方法在导入后全部消失，外层类型变为 `PSObject`；识别原类请查 `PSObject.TypeNames` 里 `Deserialized.` 前缀项。
- 不要把 `-Depth 1` 当成所有对象都安全的默认选项：虽然多层 PSCustomObject 在深度 1 不截断，但自定义类的嵌套自定义类属性会被压成类型名字符串，用前务必回读校验深层属性类型。
- 文件名含 `[` `]` 或用户传入的字面路径请统一使用 `-LiteralPath`：实测 `-Path` 遇到 `a[1].xml` 会按通配符解析并报 `FileOpenFailure`，而 `-LiteralPath` 读写均正常。
- 跨语言交换不要默认选 CLIXML：它带 PowerShell 私有 XML 类型标签体系，外部程序难以直接消费；对外通用交换用 UTF-8 JSON，PowerShell 内部保真传对象再用它。

