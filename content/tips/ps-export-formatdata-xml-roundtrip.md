---
title: PowerShell 5.1 导出格式 XML：默认剥离脚本与空导出连环坑
slug: ps-export-formatdata-xml-roundtrip
summary: 实测 Export-FormatData：默认把脚本块改成空语句，不加 Force 也覆盖，字符串输入导出空壳。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-08-14'
publishedAt: '2026-08-14'
tags:
- powershell
- xml
- ets
- export-formatdata
- automation
---

本文在 Windows PowerShell 5.1（5.1.26100.10248）上只做读取与导出实测，逐字节和逐 DOM 节点拆解 Export-FormatData 导出的 .ps1xml 文件及其参数陷阱。

很多人把 Export-FormatData 当成「把当前格式化视图无损备份成文件」的简单命令：需要备份时跑一下，看到文件存在、命令没报错就归档；写自动化脚本时直接把类型名字符串传给 InputObject，或者用 -Path 指向带方括号的临时目录文件。实测结果几乎每一步都与直觉相反：默认导出确实保留了 ScriptBlock 节点，却把里面的脚本体全部替换成了单个分号空语句；你以为不加 -Force 会因文件已存在而报错，它却直接把 50000 字节的旧文件覆盖成了 1871 字节的新 XML；反过来真正禁止覆盖的开关是 -NoClobber。最危险的是给路径加上方括号：-Path 走的是通配解析，在目录里恰好有同名匹配项时它不会报错，而是静默把 XML 写进另一个文件。

这篇另一个重灾区是「空产物」与 PowerShell 的 XML 对象适配。空管道导出不会报错，而是生成一个恒定 88 字节的合法 XML 骨架；把字符串类型名直接塞给 InputObject 或管道，同样得到逐字节相同的 88 字节空壳。等你拿 [xml] 去解析这个空壳做节点统计时，又会撞上 PowerShell 对象适配器的特殊规则：点号属性取出的空元素不再是 XmlElement 而是 String，对它调 SelectNodes 直接报 MethodNotFound；而数组子表达式包住一个不存在的属性值时，Count 算出来居然是 1。不把这些机制拆开做实验，CI 里很容易一路绿灯地发布空配置。

全文严格遵守一条安全边界：所有测试只调用 Get-FormatData 读取定义、调用 Export-FormatData 写出到独立临时目录文件，然后用 ReadAllBytes、ReadAllText 和 XML DOM/XPath 验证结果；全程绝不执行 Import-FormatData 或 Update-FormatData，避免改动会话格式缓存。自定义视图如何设计（例如 Update-TypeData 或新增显示列）已有专门文章讲解，这里只在解释 ScriptBlock 来源时一句话提及，主角始终是导出产物的文件字节、参数语义和回读解析方法。

## 操作与核心参数

下面这段 coreCode 会在系统临时目录下新建随机子目录，读取系统自带的 Process 格式定义并做两组对照导出：一组只加 -Force 使用默认行为，另一组额外加 -IncludeScriptBlock 并写到带方括号文件名的路径（刻意使用 -LiteralPath）。随后用显式 UTF-8 编码的 ReadAllText 读入 XML 文档对象，统计 ScriptBlock 与 PropertyName 节点，并测试 -NoClobber 冲突和字符串类型名输入。所有断言都在脚本内部完成，任何一步不符预期都会主动抛错退出。

输出固定为 7 行纯 ASCII 文本，在 Windows PowerShell 5.1 下多次运行逐字节一致。阅读时重点对照三行：default_scriptblock_semicolon_count=4 与 include_scriptblock_kept=4 propertyname_unchanged=5 说明分号裁剪只作用于脚本体而不动普通属性列；string_input_bytes_and_views=88,0 直观展示传字符串类型名的空产物结果；最后 temp_dir_removed=True 证明临时目录在 finally 中被彻底清理。所有 Export-FormatData 返回值都用 $null 接住，不会往成功输出流里漏任何杂项。

```powershell
$ErrorActionPreference = 'Stop'
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('core_efmt_' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $tmp
$outLines = @()
try {
    $procFd = Get-FormatData -TypeName 'System.Diagnostics.Process'
    $fA = Join-Path $tmp 'a.ps1xml'
    $fB = Join-Path $tmp 'b[1].ps1xml'
    $null = Export-FormatData -InputObject $procFd -LiteralPath $fA -Force
    $null = Export-FormatData -InputObject $procFd -LiteralPath $fB -Force -IncludeScriptBlock
    $xA = [xml][System.IO.File]::ReadAllText($fA, [System.Text.Encoding]::UTF8)
    $xB = [xml][System.IO.File]::ReadAllText($fB, [System.Text.Encoding]::UTF8)
    $sbA = @($xA.SelectNodes('//*[local-name()="ScriptBlock"]') | ForEach-Object { $_.InnerText })
    $sbB = @($xB.SelectNodes('//*[local-name()="ScriptBlock"]') | ForEach-Object { $_.InnerText })
    $pnA = $xA.SelectNodes('//*[local-name()="PropertyName"]').Count
    $pnB = $xB.SelectNodes('//*[local-name()="PropertyName"]').Count
    if (-not ($sbA.Count -eq 4 -and @($sbA | Where-Object { $_ -ne ';' }).Count -eq 0)) { throw 'default scriptblock strip failed' }
    if (-not ($sbB.Count -eq 4 -and @($sbB | Where-Object { $_ -eq ';' }).Count -eq 0 -and $pnA -eq 5 -and $pnB -eq 5)) { throw 'include scriptblock failed' }

    $ncFqid = ''
    try {
        $null = Export-FormatData -InputObject $procFd -LiteralPath $fA -NoClobber -ErrorAction Stop
    } catch {
        $ncFqid = (($_.FullyQualifiedErrorId -split ',')[0])
    }
    if ($ncFqid -ne 'NoClobber') { throw 'noclobber contract failed' }

    $fStr = Join-Path $tmp 'str.ps1xml'
    $null = Export-FormatData -InputObject 'System.Diagnostics.Process' -Path $fStr -Force
    $strLen = (Get-Item -LiteralPath $fStr).Length
    $xStr = [xml][System.IO.File]::ReadAllText($fStr, [System.Text.Encoding]::UTF8)
    $strViews = $xStr.SelectNodes('//*[local-name()="View"]').Count
    if ($strLen -ne 88 -or $strViews -ne 0) { throw 'string input empty xml mismatch' }

    $outLines += ('root_and_views=' + $xA.DocumentElement.LocalName + ',' + $xA.SelectNodes('//*[local-name()="View"]').Count)
    $outLines += ('default_scriptblock_semicolon_count=' + @($sbA | Where-Object { $_ -eq ';' }).Count)
    $outLines += ('include_scriptblock_kept=' + $sbB.Count + ' propertyname_unchanged=' + $pnA)
    $outLines += ('literalpath_brackets_ok=' + (Test-Path -LiteralPath $fB))
    $outLines += ('noclobber_fqid=' + $ncFqid)
    $outLines += ('string_input_bytes_and_views=' + $strLen + ',' + $strViews)
} finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
$outLines += ('temp_dir_removed=' + (-not (Test-Path -LiteralPath $tmp)))
foreach ($ln in $outLines) {
    [Console]::Out.WriteLine($ln)
}
```

| 实测行为与注意点 | 绑定规则与类型元数据 | 实测行为与注意点 |
|---|---|---|
| -Path | ByPath 参数集，String 类型且 Mandatory；Position 为最小整数表示纯命名参数 | 走文件系统通配解析：方括号被当成字符类通配符，可能解析失败或命中邻近文件 |
| -LiteralPath | ByLiteralPath 参数集，String 类型且 Mandatory；同为纯命名参数、不走管道按值绑定 | 按字面路径精确写入，含方括号路径可正常创建；含特殊字符路径应优先使用它 |
| -InputObject | ExtendedTypeDefinition[] 类型，Mandatory，ValueFromPipeline 为 True，属于所有参数集 | 接受 Get-FormatData 返回的定义对象；实测直接传类型名字符串不报错却导出空骨架 |
| -Force | SwitchParameter 开关，默认关闭，属于 __AllParameterSets | 与是否保留脚本完全正交；普通已有文件不加它也会被默认覆盖，它不是覆盖许可开关 |
| -NoClobber | SwitchParameter 开关，默认关闭，属于所有参数集 | 目标文件已存在时抛 IOException 且错误标识首段为 NoClobber，原文件内容保持不变 |
| -IncludeScriptBlock | SwitchParameter 开关，默认关闭，属于所有参数集 | 不加时把 ScriptBlock 内容改成单个分号但保留节点数；加上才保留原始脚本表达式 |
| Encoding（不存在） | cmdlet 参数集合里没有 Encoding 参数，编码不可通过参数指定 | 文件固定输出 UTF-8 无 BOM，XML 声明写 encoding="utf-8"；回读无 BOM 文件要防 ANSI 解码 |

## CI 流水线备份与迁移进程格式视图的安全导出

设想团队在内部 CI 里定期把 System.Diagnostics.Process 和 PSVariable 的显示格式导出成 .ps1xml 构件，供离线审计或安全评审后分发。流水线里常见的验收只是「文件存在且非空、[xml] 能解析出 View」，再写到带方括号标记的构建目录里。按直觉写会同时暴露在写到错误文件、产物是空壳、默认导出丢脚本导致计算列失效、回读 XML 统计失真四类风险下。

正确的流水线从路径与输入绑定做起。路径一律显式写 -LiteralPath：-Path 是纯命名参数且先做通配展开，含方括号路径在空目录下会抛 FileNotFoundException（FileOpenFailure），而一旦目录里恰好有匹配字符类的邻近文件（如目标 pth[1].ps1xml 对应的 pth1.ps1xml），它会在零报错下把 XML 覆盖到邻近文件里。输入侧先用 Get-FormatData -TypeName 拿到 ExtendedTypeDefinition 对象再传给管道或 -InputObject，别直接传字符串类型名——实测字符串输入静默产出 88 字节空 XML。

接着按用途选开关并理解取舍。产物若只做列结构审计，默认不加 -IncludeScriptBlock 正好符合最小权限原则：Process 的 4 个 ScriptBlock 骨架保留但内容变成分号，5 个 PropertyName 普通属性列原封不动；代价是 NPM(K)、PM(K)、WS(K)、CPU(s) 这类脚本计算列失去原表达式，默认导出不是无损备份。确需完整备份计算视图时必须显式加 -IncludeScriptBlock，并把 .ps1xml 当作含可执行代码的资产做来源审查。另外 -Force 与 -IncludeScriptBlock 正交，加 -Force 不会保留脚本；要防覆盖已有归档用 -NoClobber，捕获 IOException 且错误标识首段为 NoClobber 时走「归档已存在」分支。

最后把产物验收写成代码断言而非只看退出码：用 [System.IO.File]::ReadAllText($file, [System.Text.Encoding]::UTF8) 显式按 UTF-8 读入并转 [xml]，在 XmlDocument 上用 XPath 或 ChildNodes 索引统计节点，例如 Process 单独导出断言 2 个 View，联合导出断言 3 个 View。别对空骨架的点号属性写数组子表达式 Count（实测得 1），也别直接对点号取出的 ViewDefinitions 调 SelectNodes（被适配成 String 会报 MethodNotFound）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('dt_befmt_' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $tmp
$okSets = $false
$okPathMeta = $false
$okInputMeta = $false
$okCombined = $false
$okSbDefault = $false
$okSbInclude = $false
$okPropKeep = $false
$okOverwrite = $false
$okNoClobber = $false
$okStrEmpty = $false

try {
    $cmd = Get-Command Export-FormatData
    $sets = @($cmd.ParameterSets | ForEach-Object { $_.Name })
    $okSets = (
        $sets.Count -eq 2 -and
        ($sets -join ',') -eq 'ByPath,ByLiteralPath' -and
        $cmd.DefaultParameterSet -eq 'ByPath' -and
        ($null -eq $cmd.Parameters['Encoding'])
    )

    function Test-PathParamMeta($ParamObj, $ExpectedSet) {
        $pType = $ParamObj.ParameterType.Name
        $pa = @($ParamObj.Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] })
        if ($pa.Count -ne 1) { return $false }
        $a = $pa[0]
        return (
            $pType -eq 'String' -and
            $a.Mandatory -eq $true -and
            $a.Position -eq [int]::MinValue -and
            $a.ValueFromPipeline -eq $false -and
            $a.ValueFromPipelineByPropertyName -eq $false -and
            $a.ParameterSetName -eq $ExpectedSet
        )
    }

    $okPathMeta = (Test-PathParamMeta $cmd.Parameters['Path'] 'ByPath') -and (Test-PathParamMeta $cmd.Parameters['LiteralPath'] 'ByLiteralPath')

    $inObj = $cmd.Parameters['InputObject']
    $inPa = @($inObj.Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] })
    $swOk = $true
    foreach ($sn in @('Force', 'NoClobber', 'IncludeScriptBlock')) {
        $sp = $cmd.Parameters[$sn]
        $spa = @($sp.Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] })
        if (-not ($sp.ParameterType.Name -eq 'SwitchParameter' -and $spa.Count -eq 1 -and $spa[0].Mandatory -eq $false -and $spa[0].ParameterSetName -eq '__AllParameterSets' -and $spa[0].Position -eq [int]::MinValue)) {
            $swOk = $false
        }
    }
    $okInputMeta = (
        $inObj.ParameterType.FullName -eq 'System.Management.Automation.ExtendedTypeDefinition[]' -and
        $inObj.ParameterType.Name -eq 'ExtendedTypeDefinition[]' -and
        $inPa.Count -eq 1 -and
        $inPa[0].Mandatory -eq $true -and
        $inPa[0].ValueFromPipeline -eq $true -and
        $inPa[0].ValueFromPipelineByPropertyName -eq $false -and
        $inPa[0].ParameterSetName -eq '__AllParameterSets' -and
        $swOk
    )

    $procFd = @(Get-FormatData -TypeName 'System.Diagnostics.Process')
    $varFd = @(Get-FormatData -TypeName 'System.Management.Automation.PSVariable')
    $fdCountsOk = ($procFd.Count -eq 1 -and $varFd.Count -eq 1 -and @($procFd[0].FormatViewDefinition).Count -eq 2 -and @($varFd[0].FormatViewDefinition).Count -eq 1)

    $oneFile = Join-Path $tmp 'one.ps1xml'
    $retOne = @($procFd[0], $varFd[0]) | Export-FormatData -Path $oneFile -Force
    $bytesOne = [System.IO.File]::ReadAllBytes($oneFile)
    $rawOne = [System.IO.File]::ReadAllText($oneFile, [System.Text.Encoding]::UTF8)
    $linesOne = [System.IO.File]::ReadAllLines($oneFile).Count
    $first3Hex = ('{0:X2}{1:X2}{2:X2}' -f $bytesOne[0], $bytesOne[1], $bytesOne[2])
    $x1 = [xml]$rawOne
    $viewNodes = $x1.SelectNodes('/*[local-name()="Configuration"]/*[local-name()="ViewDefinitions"]/*')
    $viewNames = @($x1.SelectNodes('//*[local-name()="View"]/*[local-name()="Name"]') | ForEach-Object { $_.InnerText }) -join '|'
    $selTypes = @($x1.SelectNodes('//*[local-name()="TypeName"]') | ForEach-Object { $_.InnerText } | Sort-Object -Unique) -join '|'
    $firstViewChildNames = @($x1.DocumentElement.ChildNodes[0].FirstChild.ChildNodes | ForEach-Object { $_.LocalName }) -join ','
    $okCombined = (
        $fdCountsOk -and
        ($null -eq $retOne) -and
        $bytesOne.Length -gt 0 -and
        $linesOne -eq 1 -and
        (-not $rawOne.Contains([char]10)) -and
        (-not $rawOne.Contains([char]13)) -and
        $first3Hex -eq '3C3F78' -and
        $rawOne.StartsWith('<?xml version="1.0" encoding="utf-8"?><Configuration>') -and
        $x1.DocumentElement.LocalName -eq 'Configuration' -and
        $x1.DocumentElement.NamespaceURI -eq '' -and
        $x1.DocumentElement.GetAttribute('Version') -eq '' -and
        $x1.DocumentElement.ChildNodes.Count -eq 1 -and
        $viewNodes.Count -eq 3 -and
        $viewNames -eq 'process|process|Variable' -and
        $selTypes -eq 'System.Diagnostics.Process|System.Management.Automation.PSVariable' -and
        $firstViewChildNames -eq 'Name,ViewSelectedBy,TableControl'
    )

    $fileA = Join-Path $tmp 'procA.ps1xml'
    $fileB = Join-Path $tmp 'procB.ps1xml'
    $retA = Export-FormatData -InputObject $procFd[0] -Path $fileA -Force
    $retB = Export-FormatData -InputObject $procFd[0] -Path $fileB -Force -IncludeScriptBlock
    $xA = [xml][System.IO.File]::ReadAllText($fileA, [System.Text.Encoding]::UTF8)
    $xB = [xml][System.IO.File]::ReadAllText($fileB, [System.Text.Encoding]::UTF8)
    $sbA = @($xA.SelectNodes('//*[local-name()="ScriptBlock"]') | ForEach-Object { $_.InnerText })
    $sbB = @($xB.SelectNodes('//*[local-name()="ScriptBlock"]') | ForEach-Object { $_.InnerText })
    $okSbDefault = ($null -eq $retA) -and ($sbA.Count -eq 4) -and (@($sbA | Where-Object { $_ -ne ';' }).Count -eq 0)
    $expectedSb = '[long]($_.NPM / 1024) || [long]($_.PM / 1024) || [long]($_.WS / 1024) || if ($_.CPU -ne $()) { $_.CPU.ToString("N") }'
    $okSbInclude = ($null -eq $retB) -and ($sbB.Count -eq 4) -and (($sbB -join ' || ') -eq $expectedSb)

    $pnA = $xA.SelectNodes('//*[local-name()="PropertyName"]').Count
    $pnB = $xB.SelectNodes('//*[local-name()="PropertyName"]').Count
    $viewChildrenOk = (@($xA.SelectNodes('//*[local-name()="View"]') | ForEach-Object { $_.ChildNodes.Count } | Where-Object { $_ -ne 3 }).Count -eq 0)
    $okPropKeep = ($pnA -eq 5 -and $pnB -eq 5 -and $viewChildrenOk)

    $owFile = Join-Path $tmp 'ow.ps1xml'
    [System.IO.File]::WriteAllText($owFile, ('X' * 50000), [System.Text.Encoding]::ASCII)
    $retOw = Export-FormatData -InputObject $procFd[0] -Path $owFile
    $owLen = (Get-Item -LiteralPath $owFile).Length
    $owXml = [xml][System.IO.File]::ReadAllText($owFile, [System.Text.Encoding]::UTF8)
    $okOverwrite = ($null -eq $retOw -and $owLen -eq 1871 -and $owLen -lt 50000 -and $owXml.SelectNodes('//*[local-name()="View"]').Count -eq 2)

    $beforeNc = [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($owFile))
    $ncType = ''
    $ncFqid = ''
    try {
        $null = Export-FormatData -InputObject $procFd[0] -Path $owFile -NoClobber -ErrorAction Stop
    } catch {
        $ncType = $_.Exception.GetType().Name
        $ncFqid = (($_.FullyQualifiedErrorId -split ',')[0])
    }
    $afterNc = [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($owFile))
    $okNoClobber = ($ncType -eq 'IOException' -and $ncFqid -eq 'NoClobber' -and $beforeNc -eq $afterNc)

    $strInFile = Join-Path $tmp 'strin.ps1xml'
    $strPipeFile = Join-Path $tmp 'strpipe.ps1xml'
    $emptyFile = Join-Path $tmp 'empty.ps1xml'
    $retStr = Export-FormatData -InputObject 'System.Diagnostics.Process' -Path $strInFile -Force
    $retPipeStr = 'System.Diagnostics.Process' | Export-FormatData -Path $strPipeFile -Force
    $retEmpty = @() | Export-FormatData -Path $emptyFile -Force
    $expectedEmptyText = '<?xml version="1.0" encoding="utf-8"?><Configuration><ViewDefinitions /></Configuration>'
    $rawStr = [System.IO.File]::ReadAllText($strInFile, [System.Text.Encoding]::UTF8)
    $rawPipeStr = [System.IO.File]::ReadAllText($strPipeFile, [System.Text.Encoding]::UTF8)
    $rawEmpty = [System.IO.File]::ReadAllText($emptyFile, [System.Text.Encoding]::UTF8)
    $xs = [xml]$rawStr
    $okStrEmpty = (
        ($null -eq $retStr) -and ($null -eq $retPipeStr) -and ($null -eq $retEmpty) -and
        $rawStr -eq $expectedEmptyText -and $rawPipeStr -eq $expectedEmptyText -and $rawEmpty -eq $expectedEmptyText -and
        (Get-Item -LiteralPath $strInFile).Length -eq 88 -and
        $xs.SelectNodes('//*[local-name()="View"]').Count -eq 0
    )
} finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

$res = [ordered]@{
    parameter_sets_and_no_encoding = $okSets
    path_literal_metadata_named_only = $okPathMeta
    inputobject_and_switches_metadata = $okInputMeta
    combined_export_xml_shape = $okCombined
    scriptblock_default_semicolon = $okSbDefault
    scriptblock_include_exact_code = $okSbInclude
    propertyname_nodes_unaffected = $okPropKeep
    default_overwrite_without_force = $okOverwrite
    noclobber_error_and_file_intact = $okNoClobber
    string_input_empty_skeleton = $okStrEmpty
}
$bad = @($res.GetEnumerator() | Where-Object { $_.Value -ne $true })
if ($bad.Count -gt 0 -or $res.Count -ne 10) {
    foreach ($b in $bad) { [Console]::Error.WriteLine('FAILED ' + $b.Key) }
    exit 1
}
foreach ($kv in $res.GetEnumerator()) {
    [Console]::Out.WriteLine($kv.Key + '=true')
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
parameter_sets_and_no_encoding=true
path_literal_metadata_named_only=true
inputobject_and_switches_metadata=true
combined_export_xml_shape=true
scriptblock_default_semicolon=true
scriptblock_include_exact_code=true
propertyname_nodes_unaffected=true
default_overwrite_without_force=true
noclobber_error_and_file_intact=true
string_input_empty_skeleton=true
```

![PowerShell 5.1 导出格式 XML：默认剥离脚本与空导出连环坑 终端实测输出截图](/images/ps-export-formatdata-xml-roundtrip-output.png)

基础脚本前十行输出从参数元数据一路追到真实文件字节。`parameter_sets_and_no_encoding=true` 确认 cmdlet 只有 ByPath 和 ByLiteralPath 两个参数集、默认参数集为 ByPath，且参数表里没有 Encoding 项。`path_literal_metadata_named_only=true` 和 `inputobject_and_switches_metadata=true` 把六个核心参数的 ParameterAttribute 逐一核对：Path 与 LiteralPath 都是 String、Mandatory 为 True、Position 等于最小有符号整数（即不是可位置传入的参数，必须显式写 -Path 或 -LiteralPath），不支持管道按值或按属性名绑定路径；InputObject 的 ParameterType 完整名是 ExtendedTypeDefinition 数组，Mandatory 为 True，ValueFromPipeline 为 True 但按属性名绑定为 False，ParameterSetName 是 __AllParameterSets；Force、NoClobber、IncludeScriptBlock 三个都是 SwitchParameter，Mandatory 为 False 且属于全部参数集。

`combined_export_xml_shape=true` 验证了联合导出的完整物理与逻辑结构。Process 的 Get-FormatData 返回 1 个对象但内含 2 个 FormatViewDefinition，PSVariable 返回 1 个对象内含 1 个 FormatViewDefinition，把这两个定义对象一起经管道导出后，函数返回值精确为 $null。生成文件用 ReadAllLines 读行数是 1，文本里既不含 LF 字符也不含 CR 字符——连 XML 声明和根元素之间都没有任何换行或缩进，直接首尾相接。文件前三个字节十六进制是 3C3F78，对应 ASCII 字符 <?x，说明没有 EF BB BF 的 UTF-8 BOM；文本以声明加 Configuration 开标签的原样前缀开头。DOM 层面根 LocalName 是 Configuration、NamespaceURI 为空串、GetAttribute 读 Version 也是空串、根 ChildNodes.Count 为 1（唯一子节点就是 ViewDefinitions）。

同一行还核对了 XPath 选出的 3 个 View 子节点、三个 Name 连起来的顺序以及类型集合：三个 Name 依次是 process、process、Variable——前两个都叫小写 process！因为 Process 自带的两个视图一个是表格控件、一个是宽列表控件，视图名并不保证在同一类型内唯一区分，工程代码不能拿 Name 当唯一键。类型绑定信息挂在 ViewSelectedBy 下的 TypeName 里，所以按 TypeName 去重排序得到的集合恰好是 Process 与 PSVariable 两个全名；第一个 View 的子元素名按顺序为 Name、ViewSelectedBy、TableControl。

`scriptblock_default_semicolon=true` 与 `scriptblock_include_exact_code=true` 构成了本篇最核心的安全对照。两次导出都加了 -Force，唯一差别是有没有 -IncludeScriptBlock。默认那次 XML 里 ScriptBlock 节点数量仍然是 4，但这 4 个节点的 InnerText 全部精确等于长度为 1 的分号字符——节点骨架被保留，可执行脚本体被替换成了空语句。加上 -IncludeScriptBlock 后节点数还是 4，但四段 InnerText 依次原样保留为 NPM 除以 1024 转 long、PM 除以 1024 转 long、WS 除以 1024 转 long，以及条件判断 CPU 非空时按 N 格式转字符串的那段 if 脚本。`propertyname_nodes_unaffected=true` 进一步验证：普通属性列 PropertyName 节点在两种导出下都是 5 个，数量完全不受 IncludeScriptBlock 影响，且三个 View 各自的直接子节点数都为 3。这说明裁剪是精确针对 ScriptBlock 内容的，而不是粗暴删掉整个 View 或把普通列一起抹掉。

`default_overwrite_without_force=true` 纠正了一个普遍误传：先往目标文件写 50000 个字节 X，然后不加 -Force 调用导出，实测没有报错、返回 $null，文件长度直接缩到 1871 字节并能解析出 Process 的 2 个 View。所以 -Force 根本不是覆盖普通已存在文件的前提，默认就是直接覆盖。`noclobber_error_and_file_intact=true` 验证了真正防覆盖的 -NoClobber：捕获到的异常类型名为 IOException，FullyQualifiedErrorId 按逗号切分的第一段是 NoClobber，而且导出前后文件的 Base64 字节串完全相等，原文件分毫未动。最后 `string_input_empty_skeleton=true` 证明直接 -InputObject 传类型名字符串、把字符串通过管道传入、以及空管道输入这三种方式全部返回 $null、不报错，生成的文件文本都精确等于声明加 Configuration 空 ViewDefinitions 的固定骨架，长度为 88 字节、View 节点数为 0。

## 常见报错与排查对照

排查 Export-FormatData 相关问题时应按「文件落在哪、输入是什么类型、开关如何组合、回读用什么对象」的顺序检查。下表第 1 列给出本机实测的异常类名、错误标识首段或产物特征，第 2 列解释触发原因，第 3 列给出可以直接落地的修正写法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| FileNotFoundException 配 FileOpenFailure | 含方括号路径交给 -Path 做通配解析，目录中又没有可展开的匹配文件 | 改用 -LiteralPath 传字面完整路径，并确保路径由调用方明确构造 |
| 目标文件未生成但邻近文件被覆盖成 XML | -Path 把字符类方括号解析到了已存在的同目录普通文件并静默覆盖 | 全面改用 -LiteralPath；排查受污染目录时不要只检查字面目标路径 |
| 导出成功但文件固定只有 88 字节 | InputObject 直接传了字符串类型名或管道输入为空，未产生有效视图 | 先 Get-FormatData 拿定义对象再传入，导出后断言 XPath 下 View 数大于零 |
| IOException 且错误标识首段 NoClobber | 目标文件已存在且显式指定了 -NoClobber，原文件字节未被改动 | 需要保留旧归档时换唯一文件名；确认允许重写时再按流程覆盖 |
| 默认导出后计算列脚本变成分号 | 未加 -IncludeScriptBlock 时导出器故意把 ScriptBlock 内容裁剪为分号 | 仅做列结构审计用默认；确需完整备份则显式加开关并审查脚本来源 |
| 空元素上 SelectNodes 报 MethodNotFound | PowerShell XML ETS 把无子元素的 ViewDefinitions 适配成了 String | 在 XmlDocument 根上跑 XPath，或走 DocumentElement.ChildNodes[0] 索引 |
| 用数组子表达式统计空节点得到 Count 为 1 | 取不到的点号属性返回单个 $null，数组子表达式把它包成单元素数组 | 先判 $null 是否相等，或改用 ChildNodes.Count 与 SelectNodes().Count |
| 非 ASCII 标签回读变成乱码风险 | 文件是无 BOM 的 UTF-8，而 PS 5.1 的 Get-Content 默认按系统 ANSI 读无 BOM 文件 | 用显式 UTF8 编码的 ReadAllText 或带 Encoding UTF8 参数的读取方式 |

## 方括号通配误写与空 XML 适配连环坑

进阶脚本聚焦两类最容易在自动化里造成「静默事故」的机制：一类是 -Path 与 -LiteralPath 对方括号路径的分歧，不仅复现空目录下的报错，还专门预置一个可被通配符匹配上的邻近文件，实测它如何在零报错下被覆盖；另一类是围绕 88 字节空骨架把 PowerShell XML ETS 适配、SelectNodes 方法解析、@($null).Count 计数规则以及 ChildNodes 索引的真实节点类型连成一组对照实验。最后额外验证 PSVariable 单视图导出及联合导出在 IncludeScriptBlock 下的节点守恒，并确认会话格式缓存未被改动、临时目录已回收。

```powershell
$ErrorActionPreference = 'Stop'
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('dt_aefmt_' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $tmp
$okLit = $false
$okPthMiss = $false
$okPthSibling = $false
$okEmptyExact = $false
$okEtsString = $false
$okMethodNotFound = $false
$okAtNull = $false
$okChildNodes = $false
$okVarViews = $false
$okCache = $false
$cleanupOk = $false

try {
    $procFd = @(Get-FormatData -TypeName 'System.Diagnostics.Process')
    $varFd = @(Get-FormatData -TypeName 'System.Management.Automation.PSVariable')

    $brLit = Join-Path $tmp 'lit[1].ps1xml'
    $retLit = Export-FormatData -InputObject $procFd[0] -LiteralPath $brLit -Force -ErrorAction Stop
    $xLit = [xml][System.IO.File]::ReadAllText($brLit, [System.Text.Encoding]::UTF8)
    $okLit = ($null -eq $retLit -and (Test-Path -LiteralPath $brLit) -and $xLit.SelectNodes('//*[local-name()="View"]').Count -eq 2)

    $missDir = Join-Path $tmp 'miss'
    $null = New-Item -ItemType Directory -Path $missDir
    $brPathMiss = Join-Path $missDir 'pth[1].ps1xml'
    $missType = ''
    $missFqid = ''
    try {
        $null = Export-FormatData -InputObject $procFd[0] -Path $brPathMiss -Force -ErrorAction Stop
    } catch {
        $missType = $_.Exception.GetType().Name
        $missFqid = (($_.FullyQualifiedErrorId -split ',')[0])
    }
    $okPthMiss = ($missType -eq 'FileNotFoundException' -and $missFqid -eq 'FileOpenFailure' -and (-not (Test-Path -LiteralPath $brPathMiss)) -and (@(Get-ChildItem -LiteralPath $missDir).Count -eq 0))

    $sibDir = Join-Path $tmp 'sib'
    $null = New-Item -ItemType Directory -Path $sibDir
    $targetBracket = Join-Path $sibDir 'pth[1].ps1xml'
    $siblingPlain = Join-Path $sibDir 'pth1.ps1xml'
    [System.IO.File]::WriteAllText($siblingPlain, 'ORIGINAL_CONTENT', [System.Text.Encoding]::ASCII)
    $sibErr = ''
    try {
        $null = Export-FormatData -InputObject $procFd[0] -Path $targetBracket -Force -ErrorAction Stop
    } catch {
        $sibErr = (($_.FullyQualifiedErrorId -split ',')[0])
    }
    $sibText = [System.IO.File]::ReadAllText($siblingPlain, [System.Text.Encoding]::UTF8)
    $xSib = [xml]$sibText
    $okPthSibling = (
        $sibErr -eq '' -and
        (-not (Test-Path -LiteralPath $targetBracket)) -and
        (Test-Path -LiteralPath $siblingPlain) -and
        (Get-Item -LiteralPath $siblingPlain).Length -eq 1871 -and
        $sibText.StartsWith('<?xml') -and
        $xSib.SelectNodes('//*[local-name()="View"]').Count -eq 2 -and
        (@(Get-ChildItem -LiteralPath $sibDir).Count -eq 1)
    )

    $emptyFile = Join-Path $tmp 'empty.ps1xml'
    $retEmpty = @() | Export-FormatData -Path $emptyFile -Force
    $rawEmpty = [System.IO.File]::ReadAllText($emptyFile, [System.Text.Encoding]::UTF8)
    $xe = [xml]$rawEmpty
    $expectedEmptyText = '<?xml version="1.0" encoding="utf-8"?><Configuration><ViewDefinitions /></Configuration>'
    $okEmptyExact = (
        ($null -eq $retEmpty) -and
        (Get-Item -LiteralPath $emptyFile).Length -eq 88 -and
        $rawEmpty -eq $expectedEmptyText -and
        $xe.DocumentElement.LocalName -eq 'Configuration' -and
        $xe.DocumentElement.ChildNodes.Count -eq 1 -and
        $xe.DocumentElement.ChildNodes[0].LocalName -eq 'ViewDefinitions' -and
        $xe.SelectNodes('/*[local-name()="Configuration"]/*[local-name()="ViewDefinitions"]/*').Count -eq 0
    )

    $vdVal = $xe.DocumentElement.ViewDefinitions
    $okEtsString = ($vdVal -is [string] -and $vdVal.GetType().FullName -eq 'System.String' -and $vdVal.Length -eq 0 -and ($vdVal -eq ''))

    $mnFqid = ''
    $mnCat = ''
    $mnType = ''
    try {
        $null = $xe.DocumentElement.ViewDefinitions.SelectNodes('*')
    } catch {
        $mnFqid = (($_.FullyQualifiedErrorId -split ',')[0])
        $mnCat = $_.CategoryInfo.Category.ToString()
        $mnType = $_.Exception.GetType().FullName
    }
    $okMethodNotFound = ($mnFqid -eq 'MethodNotFound' -and $mnCat -eq 'InvalidOperation' -and $mnType -eq 'System.Management.Automation.RuntimeException')

    $atCount = @($xe.DocumentElement.ViewDefinitions.View).Count
    $viewPropNull = ($null -eq $xe.DocumentElement.ViewDefinitions.View)
    $vdChildCount = $xe.DocumentElement.ChildNodes[0].ChildNodes.Count
    $okAtNull = ($atCount -eq 1 -and $viewPropNull -and $vdChildCount -eq 0)

    $child0 = $xe.DocumentElement.ChildNodes[0]
    $childSelCount = $child0.SelectNodes('*').Count
    $procFile = Join-Path $tmp 'proc_full.ps1xml'
    $null = Export-FormatData -InputObject $procFd[0] -Path $procFile -Force -IncludeScriptBlock
    $xp = [xml][System.IO.File]::ReadAllText($procFile, [System.Text.Encoding]::UTF8)
    $procChild0 = $xp.DocumentElement.ChildNodes[0]
    $procViewChildCounts = @($xp.SelectNodes('//*[local-name()="View"]') | ForEach-Object { $_.ChildNodes.Count }) -join ','
    $okChildNodes = (
        ($child0 -is [System.Xml.XmlElement]) -and
        $childSelCount -eq 0 -and
        ($procChild0 -is [System.Xml.XmlElement]) -and
        $procChild0.ChildNodes.Count -eq 2 -and
        $procViewChildCounts -eq '3,3'
    )

    $va = Join-Path $tmp 'var_a.ps1xml'
    $vb = Join-Path $tmp 'var_b.ps1xml'
    $null = Export-FormatData -InputObject $varFd[0] -Path $va -Force
    $null = Export-FormatData -InputObject $varFd[0] -Path $vb -Force -IncludeScriptBlock
    $xva = [xml][System.IO.File]::ReadAllText($va, [System.Text.Encoding]::UTF8)
    $xvb = [xml][System.IO.File]::ReadAllText($vb, [System.Text.Encoding]::UTF8)
    $combFile = Join-Path $tmp 'comb_inc.ps1xml'
    $null = @($procFd[0], $varFd[0]) | Export-FormatData -Path $combFile -Force -IncludeScriptBlock
    $xc = [xml][System.IO.File]::ReadAllText($combFile, [System.Text.Encoding]::UTF8)
    $okVarViews = (
        $xva.SelectNodes('//*[local-name()="View"]').Count -eq 1 -and
        $xva.SelectNodes('//*[local-name()="View"]/*[local-name()="Name"]')[0].InnerText -eq 'Variable' -and
        $xva.SelectNodes('//*[local-name()="ScriptBlock"]').Count -eq 0 -and
        $xva.SelectNodes('//*[local-name()="PropertyName"]').Count -eq 2 -and
        $xvb.SelectNodes('//*[local-name()="PropertyName"]').Count -eq 2 -and
        $xc.SelectNodes('//*[local-name()="View"]').Count -eq 3 -and
        $xc.SelectNodes('//*[local-name()="ScriptBlock"]').Count -eq 4 -and
        $xc.SelectNodes('//*[local-name()="PropertyName"]').Count -eq 7
    )

    $procAgain = Get-FormatData -TypeName 'System.Diagnostics.Process'
    $varAgain = Get-FormatData -TypeName 'System.Management.Automation.PSVariable'
    $okCache = (@($procAgain.FormatViewDefinition).Count -eq 2 -and @($varAgain.FormatViewDefinition).Count -eq 1)
} finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

$cleanupOk = (-not (Test-Path -LiteralPath $tmp))

$res = [ordered]@{
    literalpath_brackets_exact_file = $okLit
    path_brackets_missing_target_error = $okPthMiss
    path_brackets_overwrites_sibling = $okPthSibling
    empty_skeleton_exact_88_bytes = $okEmptyExact
    ets_empty_vd_adapted_to_string = $okEtsString
    ets_string_selectnodes_methodnotfound = $okMethodNotFound
    at_null_count_is_one_pitfall = $okAtNull
    childnodes_index_yields_xmlelement = $okChildNodes
    psvariable_and_combined_views = $okVarViews
    format_cache_intact_and_cleaned = ($okCache -and $cleanupOk)
}
$bad = @($res.GetEnumerator() | Where-Object { $_.Value -ne $true })
if ($bad.Count -gt 0 -or $res.Count -ne 10) {
    foreach ($b in $bad) { [Console]::Error.WriteLine('FAILED ' + $b.Key) }
    exit 1
}
foreach ($kv in $res.GetEnumerator()) {
    [Console]::Out.WriteLine($kv.Key + '=true')
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
literalpath_brackets_exact_file=true
path_brackets_missing_target_error=true
path_brackets_overwrites_sibling=true
empty_skeleton_exact_88_bytes=true
ets_empty_vd_adapted_to_string=true
ets_string_selectnodes_methodnotfound=true
at_null_count_is_one_pitfall=true
childnodes_index_yields_xmlelement=true
psvariable_and_combined_views=true
format_cache_intact_and_cleaned=true
```

`literalpath_brackets_exact_file=true` 与 `path_brackets_missing_target_error=true` 给出了干净目录下的基准对照。文件名 lit[1].ps1xml 通过 -LiteralPath 加 -Force 导出时毫无障碍，Test-Path 加 -LiteralPath 确认字面文件存在，解析出 2 个 Process View。换成文件名 pth[1].ps1xml 用 -Path 加 -Force 指向一个全新的空子目录时，捕获到异常类名 FileNotFoundException、FullyQualifiedErrorId 首段 FileOpenFailure，字面路径没有被创建，目录里文件数依然是 0。原因很直接：在 PowerShell 文件系统 provider 的通配语法里方括号是字符类表达式，`pth[1]` 的含义是 pth 后面跟一个方括号内列出的字符 1，而不是字面的方括号加数字。

`path_brackets_overwrites_sibling=true` 则实测了比报错危险得多的分支。我们在子目录里预先写入内容 ORIGINAL_CONTENT 的普通文件 pth1.ps1xml，然后对带方括号的 pth[1].ps1xml 路径调用 -Path 导出。实测结果是没有进入 catch、错误标识为空，字面带方括号的文件仍然没有生成，但那个预先存在的 pth1.ps1xml 被覆盖成了长度 1871 字节、以 XML 声明开头且含 2 个 Process View 的新文件，目录里始终只有 1 个文件。这证实了 -Path 解析时把通配匹配到的邻近文件当成了目标路径，而不是因为字面路径打不开就中止。正文因此特别提醒：方括号通配的风险不只是抛错中断任务，更可能是静默改写你不打算碰的文件；任何来自外部输入或自动拼接的导出目标路径，只要含通配元字符就应当使用 -LiteralPath。

`empty_skeleton_exact_88_bytes=true` 锁死了空管道产物的精确形态：@() 管道输入返回 $null，文件恒为 88 字节，全文精确等于 XML 声明紧接 Configuration 根和带空格自闭合的 ViewDefinitions 标签。骨架全是 ASCII 字符，故字符数等于字节数；DOM 上根名 Configuration、根子节点数 1、首子节点 LocalName 为 ViewDefinitions，XPath 选其下子元素计数为 0。

`ets_empty_vd_adapted_to_string=true` 与 `ets_string_selectnodes_methodnotfound=true` 揭示了 PowerShell 特有的 XML 适配行为。点号读取 `$xe.DocumentElement.ViewDefinitions` 时实测 `-is [string]` 为真、GetType().FullName 为 System.String，值是长度为 0 的空串。原因是元素没有子元素时，ETS 属性适配器直接返回它的文本内容（空 InnerText）而不是 XmlElement 节点。接着对这个字符串调 SelectNodes，捕获到的异常完整类型是 RuntimeException（命名空间 System.Management.Automation），错误标识首段 MethodNotFound，错误类别 InvalidOperation。对 XML 点号链式调用不做判型，遇到空视图就会在这里断掉。

`at_null_count_is_one_pitfall=true` 展示配套计数陷阱：点号取 `$xe.DocumentElement.ViewDefinitions.View` 确实得到 $null，但 `@(...).Count` 却是 1——数组子表达式把「一个值为 $null 的输出项」当作一个元素收集进数组。因此在空 XML 上用点号属性加数组子表达式数节点会虚报 1，必须先判 $null 或改用原生集合属性。

`childnodes_index_yields_xmlelement=true` 给出两条可靠替代路径：在 XmlDocument（本例 $xe）上直接调 SelectNodes 走 XPath；或用索引器 `$xe.DocumentElement.ChildNodes[0]` 拿真实 System.Xml.XmlElement（-is 判断为 True），在真实节点上调 ChildNodes 或 SelectNodes：空骨架上子元素数为 0，非空 Process 导出文件上 ChildNodes[0] 含 2 个 View。`psvariable_and_combined_views=true` 做规模对照：PSVariable 单导出 1 个 View（Name 为 Variable）、0 个 ScriptBlock、2 个 PropertyName，与 IncludeScriptBlock 无关；Process 加 PSVariable 带 IncludeScriptBlock 联合导出得到 3 个 View、4 个 ScriptBlock、7 个 PropertyName（5 加 2）。`format_cache_intact_and_cleaned=true` 收尾确认会话里 Process 仍为 2 视图、PSVariable 仍为 1 视图且临时目录已删除，格式缓存全程未被改动。

## 注意事项与适用边界

- Export-FormatData 无 Encoding 参数，固定输出无 BOM 的 UTF-8；PS 5.1 的 Get-Content -Raw 对无 BOM 文件默认按系统 ANSI 解码，含中文标签时务必显式指定 UTF8 读取。
- 默认导出不加 -IncludeScriptBlock 会把派生列脚本体换成空语句分号；拿默认导出文件做完整视图恢复会丢失计算列逻辑，不能把它当成无损备份归档。
- 测试或业务脚本中若只需验证导出结构，不要顺手调用 Import-FormatData 或 Update-FormatData 回灌文件——那会改变当前会话格式缓存并影响后续渲染。
- Path 与 LiteralPath 都是 Position 为最小整数的纯命名参数，不能写成位置参数形式直接跟在命令名后传路径；脚本里务必显式写 -LiteralPath 或 -Path。

