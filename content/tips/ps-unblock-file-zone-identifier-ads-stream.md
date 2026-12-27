---
title: Unblock-File 与 NTFS 流实测：解封范围与 ADS 参数陷阱
slug: ps-unblock-file-zone-identifier-ads-stream
summary: 实测 PS 5.1 的 ADS -Stream 参数矩阵、编码换行细节与 Unblock-File 解封边界。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-08-12'
publishedAt: '2026-08-12'
tags:
- powershell
- ntfs
- ads
- motw
- unblock-file
---

本篇在 Windows PowerShell 5.1 与 NTFS 临时目录里实测文件系统提供程序的 -Stream 参数读写删除、NTFS 备用数据流信息对象结构，以及 Unblock-File 解除网络标记的精确边界。

Windows 下载的文件常被加上网络来源标记（Mark of the Web，简称 MOTW）。它在 NTFS 上的实体不是文件正文里的字节，而是附着在文件名旁边的备用数据流（Alternate Data Stream，简称 ADS）Zone.Identifier，里面保存类似 INI 的文本（如 ZoneId=3 表示 Internet 区域标识）。所以资源管理器里文件大小看似不变，脚本或文档打开时却被按网络来源拦截。很多人知道用 Unblock-File 解封，却不清楚它会不会误删其它自定义 ADS、会不会改动文件哈希。

本机实测揭示了一批反直觉事实：Get-Item 与 Remove-Item 的 -Stream 是字符串数组，Get-Content 等只收标量字符串；Test-Path 与 Unblock-File 没有 -Stream 参数，Get-Item、Get-Content、Test-Path 也不支持 -Confirm。普通 Length 只算默认流，流对象没有 Name 属性。冒号路径更分裂：Get-Content 能读，Test-Path 却抛 NotSupportedException，.NET WriteAllBytes 也抛内层异常。

全文所有文件都放在本机 NTFS 卷的随机临时目录中：MOTW 用 Set-Content -Stream 写固定字节本地等价复现，不下载网络文件、不改执行策略；所有带 ADS 的临时文件在 finally 里整体清理并断言目录已消失。读完后你能建立一套统一规范：列流查存在读写删走原生 -Stream，解除 MOTW 用 Unblock-File 且只针对可信来源。

## 操作与核心参数

核心代码完全在单个 PowerShell 进程内演示最干净的 ADS 与解封闭环，不启动子进程、不用 -WhatIf（避免宿主预演提示文本混入输出）：先在临时文件默认流写 5 字节二进制内容，再用 -Encoding Byte 精确写入 Zone.Identifier（10 字节含 CRLF）与自定义流 tag_keep，验证主流 Length 不受 ADS 影响且 ADS 读回字节逐一相等。

随后调用 Unblock-File 解除标记，检查 Zone.Identifier 消失而 tag_keep 保留，再用 Base64 比对确认主文件默认流字节在解封前后完全未变，最后 finally 删除整个临时目录并在删除后断言路径不存在。标准输出固定为五行英文检查标签，跨多轮运行逐字节一致，退出码为 0 且 stderr 为空。

```powershell
$ErrorActionPreference = 'Stop'
$tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('dt_core_ub_' + [guid]::NewGuid().ToString('N'))
$null = [System.IO.Directory]::CreateDirectory($tmpRoot)
try {
    $f = Join-Path $tmpRoot 'sample.bin'
    $mainB = [byte[]](10, 20, 30, 40, 50)
    $zidB = [byte[]](90, 111, 110, 101, 73, 100, 61, 51, 13, 10)
    [System.IO.File]::WriteAllBytes($f, $mainB)
    $null = Set-Content -LiteralPath $f -Stream 'Zone.Identifier' -Value $zidB -Encoding Byte -Confirm:$false -ErrorAction Stop
    $null = Set-Content -LiteralPath $f -Stream 'tag_keep' -Value ([byte[]](65, 66, 67)) -Encoding Byte -Confirm:$false -ErrorAction Stop
    $mainLen = (Get-Item -LiteralPath $f -ErrorAction Stop).Length
    $sAll = @(Get-Item -LiteralPath $f -Stream * -ErrorAction Stop)
    if ($mainLen -ne 5 -or $sAll.Count -ne 3) { throw 'main length check failed' }
    Write-Output 'main_stream_length_independent_ok'

    $zidBack = [byte[]](Get-Content -LiteralPath $f -Stream 'Zone.Identifier' -Encoding Byte -ErrorAction Stop)
    if (($zidBack.Length -ne $zidB.Length) -or ([System.Convert]::ToBase64String($zidBack) -ne [System.Convert]::ToBase64String($zidB))) { throw 'ads readback failed' }
    Write-Output 'ads_bytes_readback_exact_ok'

    $null = Unblock-File -LiteralPath $f -Confirm:$false -ErrorAction Stop
    $zidStill = @(Get-Item -LiteralPath $f -Stream 'Zone.Identifier' -ErrorAction SilentlyContinue).Count
    $keepStill = @(Get-Item -LiteralPath $f -Stream 'tag_keep' -ErrorAction SilentlyContinue).Count
    if ($zidStill -ne 0 -or $keepStill -ne 1) { throw 'unblock scope failed' }
    Write-Output 'unblock_removes_only_zone_identifier_ok'

    $mainAfter = [System.IO.File]::ReadAllBytes($f)
    if ([System.Convert]::ToBase64String($mainAfter) -ne [System.Convert]::ToBase64String($mainB)) { throw 'main bytes changed' }
    Write-Output 'main_bytes_unchanged_after_unblock_ok'
} finally {
    Remove-Item -LiteralPath $tmpRoot -Recurse -Force -Confirm:$false -ErrorAction SilentlyContinue
}
if (Test-Path -LiteralPath $tmpRoot) { throw 'temp dir not cleaned' }
Write-Output 'temp_dir_cleaned_ok'
```

| 本机实测行为与边界 | 支持与类型元数据 | 本机实测行为与边界 |
|---|---|---|
| `Get-Item -Stream` 查流 | Stream 类型 String[] 支持数组；不支持 -Confirm 与 -WhatIf | 不存在流抛 FileNotFoundException（FQID 首段 AlternateDataStreamNotFound），静默查计数为 0 |
| `Get-Content -Stream` 读流 | Stream 类型 String 标量；不支持 -Confirm；可加 -Raw 或 -Encoding Byte | 按行读去掉换行，-Raw 保留 CRLF；配 -Encoding Byte 返回原始字节数组，最适合无损读 ADS |
| `Set-Content -Stream` 覆盖 | Stream 类型 String；支持 -Confirm:$false；不加 -Encoding 用默认编码 | 返回 $null；文本值默认末尾追加 CRLF（8 字符变 10 字节尾 0D0A）；`-Encoding Byte` 写字节不追加 |
| `Add-Content` 与 `Clear-Content` | Stream 类型 String；均支持 -Confirm:$false 与 -WhatIf | Add 末尾追加并补 CRLF（16 字节加 MORE 变 22）；Clear 把流清成 0 字节但保留流条目 |
| `Remove-Item -Stream` 删流 | Stream 类型 String[] 可一次传多个流名；支持 -Confirm:$false | 彻底删除指定流条目（删两个后只剩默认流与未指定的流），主文件默认流长度与内容不变 |
| `Test-Path` 与冒号路径 | 不支持 -Stream 参数；也不支持 -Confirm 与 -WhatIf | 普通路径返回布尔；冒号路径抛 NotSupportedException，FQID 为 ItemExistsNotSupportedError |
| `Unblock-File` 解封参数集 | 默认参数集 ByPath（Path 位置 0、String[]）；另有 ByLiteralPath | 只删 Zone.Identifier；Path 的 vpbn 为 False 而 LiteralPath 的 vpbn 为 True，支持管道与通配 |

## 批量解除可信下载包的网络区域标记

运维或研发在内网分发经安全审批的工具压缩包时，常遇到一批文件仍带旧的 Zone.Identifier 标记，解压后脚本被受保护视图或执行策略拦截。你想写自动化解封脚本：批量解除确认目录的 MOTW，保留文件上其它系统写入的自定义 ADS，保证解封后 zip 的 SHA256 与发布清单一致，并在正式执行前能预演。

第一步避开判断流雷区：不要写 Test-Path 加冒号路径判断标记（抛 NotSupportedException 而非返回 False，被外层 try 吞掉就会误判），也不要给 Test-Path 传 -Stream。统一用 Get-Item 配 -LiteralPath、-Stream、-ErrorAction SilentlyContinue 再套数组取计数判断存在（不要看 Length 大于 0，0 字节空流仍存在），先筛出确有 Zone.Identifier 的文件形成清单便于审计计数。

第二步先预演再执行：在隔离子进程加 -WhatIf 验证目标拼接后，正式用 `Unblock-File -Path` 配通配路径或把 `Get-ChildItem` 结果管道传给 Unblock-File，路径含字面方括号用 `-LiteralPath`。Unblock-File 天然幂等；不存在路径抛 FileNotFoundException，列表可能含已清理路径时选 SilentlyContinue。最后核对前后 SHA256 一致并抽查自定义 ADS 保留，底线是只解封确认可信来源的文件。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'

function Write-AdsBytes([string]$FilePath, [string]$StreamName, [byte[]]$Bytes) {
    $null = Set-Content -LiteralPath $FilePath -Stream $StreamName -Value $Bytes -Encoding Byte -Confirm:$false -ErrorAction Stop
}
function Read-AdsBytes([string]$FilePath, [string]$StreamName) {
    return [byte[]](Get-Content -LiteralPath $FilePath -Stream $StreamName -Encoding Byte -ErrorAction Stop)
}
function Test-AdsListed([string]$FilePath, [string]$StreamName) {
    $arr = @(Get-Item -LiteralPath $FilePath -Stream $StreamName -ErrorAction SilentlyContinue)
    return ($arr.Count -gt 0)
}

$tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('dt_ads_b_' + [guid]::NewGuid().ToString('N'))
$null = [System.IO.Directory]::CreateDirectory($tmpRoot)
$catchInfo = ''

try {
    $cGetItem = Get-Command Get-Item
    $cGetContent = Get-Command Get-Content
    $cSet = Get-Command Set-Content
    $cAdd = Get-Command Add-Content
    $cClear = Get-Command Clear-Content
    $cRemove = Get-Command Remove-Item
    $cTest = Get-Command Test-Path
    $cUnblock = Get-Command Unblock-File

    $ok1 = (
        $cGetItem.Parameters['Stream'].ParameterType.Name -eq 'String[]' -and
        $cRemove.Parameters['Stream'].ParameterType.Name -eq 'String[]' -and
        $cGetContent.Parameters['Stream'].ParameterType.Name -eq 'String' -and
        $cSet.Parameters['Stream'].ParameterType.Name -eq 'String' -and
        $cAdd.Parameters['Stream'].ParameterType.Name -eq 'String' -and
        $cClear.Parameters['Stream'].ParameterType.Name -eq 'String' -and
        (-not $cTest.Parameters.ContainsKey('Stream')) -and
        (-not $cUnblock.Parameters.ContainsKey('Stream')) -and
        (-not $cGetItem.Parameters.ContainsKey('Confirm')) -and
        (-not $cGetContent.Parameters.ContainsKey('Confirm')) -and
        (-not $cTest.Parameters.ContainsKey('Confirm')) -and
        $cGetItem.Parameters.ContainsKey('WhatIf') -eq $false -and
        $cSet.Parameters.ContainsKey('WhatIf') -eq $true -and
        $cAdd.Parameters.ContainsKey('WhatIf') -eq $true -and
        $cClear.Parameters.ContainsKey('WhatIf') -eq $true -and
        $cRemove.Parameters.ContainsKey('WhatIf') -eq $true -and
        $cUnblock.Parameters.ContainsKey('WhatIf') -eq $true -and
        $cTest.Parameters.ContainsKey('WhatIf') -eq $false
    )

    $ub = $cUnblock
    $psByPath = $ub.ParameterSets | Where-Object { $_.Name -eq 'ByPath' } | Select-Object -First 1
    $psByLit = $ub.ParameterSets | Where-Object { $_.Name -eq 'ByLiteralPath' } | Select-Object -First 1
    $pPath = $psByPath.Parameters | Where-Object { $_.Name -eq 'Path' } | Select-Object -First 1
    $pLit = $psByLit.Parameters | Where-Object { $_.Name -eq 'LiteralPath' } | Select-Object -First 1
    $aPath = @($pPath.Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] })[0]
    $aLit = @($pLit.Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] })[0]
    $ok2 = (
        $ub.DefaultParameterSet -eq 'ByPath' -and
        $ub.ParameterSets.Count -eq 2 -and
        $psByPath.IsDefault -eq $true -and
        $psByLit.IsDefault -eq $false -and
        $pPath.ParameterType.Name -eq 'String[]' -and
        [int]$pPath.Position -eq 0 -and
        $aPath.Mandatory -eq $true -and
        $aPath.ValueFromPipeline -eq $false -and
        $aPath.ValueFromPipelineByPropertyName -eq $false -and
        $pLit.ParameterType.Name -eq 'String[]' -and
        [int]$pLit.Position -eq [int]::MinValue -and
        $aLit.Mandatory -eq $true -and
        $aLit.ValueFromPipelineByPropertyName -eq $true
    )

    $fDot = Join-Path $tmpRoot 'dotnet_colon.txt'
    [System.IO.File]::WriteAllBytes($fDot, [System.Text.Encoding]::ASCII.GetBytes('MAIN_DOT'))
    $dotOuter = ''
    $dotInner = ''
    $dotFqid = ''
    try {
        [System.IO.File]::WriteAllBytes(($fDot + ':Zone.Identifier'), [byte[]](1, 2, 3))
    } catch {
        $dotOuter = $_.Exception.GetType().Name
        if ($_.Exception.InnerException) { $dotInner = $_.Exception.InnerException.GetType().Name } else { $dotInner = 'NONE' }
        $dotFqid = ($_.FullyQualifiedErrorId -split ',')[0]
    }
    $dotAdsAfter = Test-AdsListed $fDot 'Zone.Identifier'
    $ok3 = (
        $dotOuter -eq 'MethodInvocationException' -and
        $dotInner -eq 'NotSupportedException' -and
        $dotFqid -eq 'NotSupportedException' -and
        ($dotAdsAfter -eq $false) -and
        ([System.Text.Encoding]::ASCII.GetString([System.IO.File]::ReadAllBytes($fDot)) -eq 'MAIN_DOT')
    )

    $f1 = Join-Path $tmpRoot 'main_streams.txt'
    $mainB = [System.Text.Encoding]::ASCII.GetBytes('DEFAULT_MAIN_BYTES')
    $zidB = [System.Text.Encoding]::ASCII.GetBytes('ZoneId=3' + [string][char]13 + [string][char]10)
    [System.IO.File]::WriteAllBytes($f1, $mainB)
    Write-AdsBytes $f1 'Zone.Identifier' $zidB
    Write-AdsBytes $f1 'custom_extra' ([System.Text.Encoding]::ASCII.GetBytes('EXTRA_ADS_123456'))

    $itemMain = Get-Item -LiteralPath $f1 -ErrorAction Stop
    $sAll = @(Get-Item -LiteralPath $f1 -Stream * -ErrorAction Stop)
    $namesJoin = ($sAll | ForEach-Object { $_.Stream }) -join '|'
    $lenJoin = ($sAll | ForEach-Object { $_.Stream + ':' + $_.Length }) -join '|'
    $props = @($sAll[0].PSObject.Properties.Name)
    $ok4 = (
        $itemMain.Length -eq 18 -and
        $mainB.Length -eq 18 -and
        $sAll.Count -eq 3 -and
        $namesJoin -eq ':$DATA|custom_extra|Zone.Identifier' -and
        $lenJoin -eq ':$DATA:18|custom_extra:16|Zone.Identifier:10' -and
        ($props -contains 'FileName') -and ($props -contains 'Stream') -and ($props -contains 'Length') -and
        (-not ($props -contains 'Name')) -and
        ($sAll[0].FileName -eq $f1)
    )

    $sOne = @(Get-Item -LiteralPath $f1 -Stream 'Zone.Identifier' -ErrorAction Stop)
    $sTwo = @(Get-Item -LiteralPath $f1 -Stream @('Zone.Identifier', 'custom_extra') -ErrorAction Stop)
    $missType = ''
    $missFqid = ''
    try {
        $null = Get-Item -LiteralPath $f1 -Stream 'nonexistent_stream_qq' -ErrorAction Stop
    } catch {
        $missType = $_.Exception.GetType().Name
        $missFqid = ($_.FullyQualifiedErrorId -split ',')[0]
    }
    $missSilCount = @(Get-Item -LiteralPath $f1 -Stream 'nonexistent_stream_qq2' -ErrorAction SilentlyContinue).Count
    $ok5 = (
        $sOne.Count -eq 1 -and $sOne[0].Stream -eq 'Zone.Identifier' -and $sOne[0].Length -eq 10 -and
        $sTwo.Count -eq 2 -and
        $missType -eq 'FileNotFoundException' -and
        $missFqid -eq 'AlternateDataStreamNotFound' -and
        $missSilCount -eq 0
    )

    $gcLines = @(Get-Content -LiteralPath $f1 -Stream 'Zone.Identifier' -ErrorAction Stop)
    $gcBytes = Read-AdsBytes $f1 'Zone.Identifier'
    $gcRaw = Get-Content -LiteralPath $f1 -Stream 'Zone.Identifier' -Raw -ErrorAction Stop
    $ok6 = (
        $gcLines.Count -eq 1 -and $gcLines[0] -eq 'ZoneId=3' -and
        $gcBytes.Length -eq 10 -and
        ([System.Convert]::ToBase64String($gcBytes) -eq [System.Convert]::ToBase64String($zidB)) -and
        ($gcRaw.GetType().Name -eq 'String') -and
        ([string]$gcRaw).Length -eq 10 -and
        ([string]$gcRaw).Trim() -eq 'ZoneId=3'
    )

    $fDef = Join-Path $tmpRoot 'def_enc.txt'
    [System.IO.File]::WriteAllBytes($fDef, [byte[]](77, 65, 73, 78))
    $setRet = Set-Content -LiteralPath $fDef -Stream 'Zone.Identifier' -Value 'ZoneId=3' -Confirm:$false -ErrorAction Stop
    $defItem = Get-Item -LiteralPath $fDef -Stream 'Zone.Identifier' -ErrorAction Stop
    $defBytes = Read-AdsBytes $fDef 'Zone.Identifier'
    $lastTwoHex = ('{0:X2}{1:X2}' -f $defBytes[$defBytes.Length - 2], $defBytes[$defBytes.Length - 1])
    $ok7 = ($null -eq $setRet) -and ($defItem.Length -eq 10) -and ($defBytes.Length -eq 10) -and ($lastTwoHex -eq '0D0A')

    $null = Add-Content -LiteralPath $f1 -Stream 'custom_extra' -Value 'MORE' -Confirm:$false -ErrorAction Stop
    $lenAfterAdd = (Get-Item -LiteralPath $f1 -Stream 'custom_extra' -ErrorAction Stop).Length
    $null = Set-Content -LiteralPath $f1 -Stream 'custom_extra' -Value 'SHORT' -Confirm:$false -ErrorAction Stop
    $lenAfterSet = (Get-Item -LiteralPath $f1 -Stream 'custom_extra' -ErrorAction Stop).Length
    $strAfterSet = ([string](Get-Content -LiteralPath $f1 -Stream 'custom_extra' -Raw -ErrorAction Stop)).Trim()
    $mainAfter = [System.Convert]::ToBase64String([System.IO.File]::ReadAllBytes($f1))
    $ok8 = ($lenAfterAdd -eq 22) -and ($lenAfterSet -eq 7) -and ($strAfterSet -eq 'SHORT') -and ($mainAfter -eq [System.Convert]::ToBase64String($mainB))

    $null = Clear-Content -LiteralPath $f1 -Stream 'custom_extra' -Confirm:$false -ErrorAction Stop
    $stillListed = Test-AdsListed $f1 'custom_extra'
    $lenAfterClear = (Get-Item -LiteralPath $f1 -Stream 'custom_extra' -ErrorAction Stop).Length
    $mainLenAfterClear = (Get-Item -LiteralPath $f1 -ErrorAction Stop).Length
    $ok9 = ($stillListed -eq $true) -and ($lenAfterClear -eq 0) -and ($mainLenAfterClear -eq 18)

    $itemDefMain = Get-Item -LiteralPath $fDef -ErrorAction Stop
    $sDefAll = @(Get-Item -LiteralPath $fDef -Stream * -ErrorAction Stop)
    $sumStreamLens = 0
    foreach ($so in $sDefAll) { $sumStreamLens += $so.Length }
    $sDefZid = @(Get-Item -LiteralPath $fDef -Stream 'Zone.Identifier' -ErrorAction Stop)
    $ok10 = (
        $itemDefMain.Length -eq 4 -and
        $sDefAll.Count -eq 2 -and
        $sumStreamLens -eq 14 -and
        $sumStreamLens -gt $itemDefMain.Length -and
        $sDefZid.Count -eq 1 -and
        ($sDefZid[0].PSChildName -eq 'def_enc.txt:Zone.Identifier') -and
        ($sDefZid[0].FileName -eq $fDef)
    )
} catch {
    $catchInfo = $_.Exception.GetType().Name + ':' + $_.InvocationInfo.ScriptLineNumber
} finally {
    Remove-Item -LiteralPath $tmpRoot -Recurse -Force -Confirm:$false -ErrorAction SilentlyContinue
}

if ($catchInfo -ne '') {
    Write-Output ('CAUGHT_UNEXPECTED ' + $catchInfo)
    exit 1
}
if (Test-Path -LiteralPath $tmpRoot) {
    Write-Output 'TMP_NOT_CLEANED'
    exit 1
}

$names = @(
    'stream_param_matrix_ok',
    'unblock_param_sets_ok',
    'dotnet_colon_write_throws_ok',
    'main_length_and_stream_star_ok',
    'stream_query_and_missing_ok',
    'read_stream_modes_ok',
    'set_stream_default_crlf_ok',
    'add_set_stream_effects_ok',
    'clear_stream_keeps_zero_ok',
    'stream_childname_and_sum_lens_ok'
)
$vals = @($ok1, $ok2, $ok3, $ok4, $ok5, $ok6, $ok7, $ok8, $ok9, $ok10)
for ($i = 0; $i -lt 10; $i++) {
    if ($vals[$i] -ne $true) {
        Write-Output ('ASSERT_FAIL ' + $names[$i])
        exit 1
    }
}
foreach ($n in $names) {
    Write-Output ($n + '=true')
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
stream_param_matrix_ok=true
unblock_param_sets_ok=true
dotnet_colon_write_throws_ok=true
main_length_and_stream_star_ok=true
stream_query_and_missing_ok=true
read_stream_modes_ok=true
set_stream_default_crlf_ok=true
add_set_stream_effects_ok=true
clear_stream_keeps_zero_ok=true
stream_childname_and_sum_lens_ok=true
```

![Unblock-File 与 NTFS 流实测：解封范围与 ADS 参数陷阱 终端实测输出截图](/images/ps-unblock-file-zone-identifier-ads-stream-output.png)

前三行核对元数据契约与 .NET 红线。`stream_param_matrix_ok=true` 枚举八个 cmdlet：Get-Item 和 Remove-Item 的 Stream 类型是 `String[]`（可传数组），Get-Content、Set-Content、Add-Content、Clear-Content 是标量 `String`；Test-Path 与 Unblock-File 没有 Stream 参数。WhatIf 与 Confirm 同步：Get-Item、Get-Content、Test-Path 都不支持 `-WhatIf` 与 `-Confirm`（传 `-Confirm:$false` 会参数绑定报错），Set、Add、Clear、Remove 四个与 Unblock-File 都支持。`unblock_param_sets_ok=true` 验证 Unblock-File 有 ByPath 与 ByLiteralPath 两参数集，默认 ByPath：Path 类型 `String[]`、Position 为 0（可位置传参）、Mandatory True、vfp 与 vpbn 均 False；LiteralPath 纯命名（Position 等于 `[int]::MinValue` 即 -2147483648）、Mandatory True、vfp False 而 vpbn 为 True。`dotnet_colon_write_throws_ok=true` 验证给 `[System.IO.File]::WriteAllBytes` 传冒号流路径：外层抛 MethodInvocationException、InnerException 类型 NotSupportedException、FQID 首段也是 NotSupportedException，失败后主文件内容未动且没生成流。原因是 .NET Framework 路径规范化不支持非盘符冒号；写普通主文件（无冒号路径）用 .NET 正常，命名 ADS 一律用原生 `-Stream`。

中间两行验证流对象字段与存在性闭环。`main_length_and_stream_star_ok=true` 显示：主流写 18 字节，加 10 字节 Zone.Identifier 与 16 字节 custom_extra 后普通 `Get-Item` 的 Length 仍为 18——`.Length` 只算默认流 `:$DATA` 不含 ADS（带 MOTW 文件大小看似不变的原因）。`-Stream *` 返回 3 个对象，`.Stream` 拼接精确为 `:$DATA|custom_extra|Zone.Identifier`（默认流 `.Stream` 是带冒号的 `:$DATA` 而非空串，命名流是裸流名；过滤命名 ADS 用 `.Stream -ne ':$DATA'`），长度拼接为 `:$DATA:18|custom_extra:16|Zone.Identifier:10`。属性名含 PSPath 等七个提供程序通用字段加 FileName、Stream、Length，没有 Name——所属文件名读 `.FileName`（实测等于主文件完整路径），读 `.Name` 得空值。`stream_query_and_missing_ok=true` 验证单流名查询返回 1 个对象（Length 10）、两流名数组返回 2 个；不存在流配 Stop 抛 `FileNotFoundException` 且 FQID 首段 `AlternateDataStreamNotFound`（不是 ItemNotFound），配 SilentlyContinue 数组计数为 0。`stream_childname_and_sum_lens_ok=true` 补充：主流 4 字节、ADS 10 字节时主流 Length 为 4、`-Stream *` 共 2 个流、流 Length 合计 14，`PSChildName` 精确为 `def_enc.txt:Zone.Identifier`，`.FileName` 仍是主文件完整路径。

第 6、7 行聚焦编码与换行。`read_stream_modes_ok=true` 对比 10 字节标记流三种读法：默认 `Get-Content -Stream` 按行返回 1 行且行内容长度为 8 个字符（去掉了 CRLF）；`-Encoding Byte` 读出 10 字节且 Base64 与写入字节完全相等（无损读写首选，读时用 `[byte[]]` 接住）；加 `-Raw` 返回 String 类型、Length 精确为 10（保留 CRLF 两字符），`.Trim()` 后变回 8 字符。`set_stream_default_crlf_ok=true` 验证不传 `-Encoding` 的 `Set-Content -Stream` 写八字符标记文本：返回 `$null`，流 Length 与字节数都是 10，末两字节大写十六进制精确为 `'0D0A'`（CRLF）——不是 UTF-16LE 也不是 UTF-8 BOM（EF BB BF），而是默认编码单字节字符加两字节 CRLF。要严格长度、固定编码或无 BOM（PS 5.1 的 `-Encoding UTF8` 也带 BOM），先用 .NET Encoding 转好 `[byte[]]` 再用 `-Encoding Byte` 写。

最后三行串起写删改清。`add_set_stream_effects_ok=true` 对 16 字节流 `Add-Content -Stream` 传 `'MORE'` 后长度变 22（16 加 4 字符加 2 字节 CRLF 末尾追加），再 `Set-Content -Stream` 传 `'SHORT'` 覆盖：`-Raw` Trim 后为 `'SHORT'`、Length 实测 7（5 加 2），主流 Base64 仍等于原 18 字节——Set 覆盖、Add 追加。`clear_stream_keeps_zero_ok=true` 验证 `Clear-Content -Stream` 后流仍在（计数为 True）、Length 变 0、主流仍 18：Clear 清零内容但保留流条目，故判存在必须用 `.Count` 而非 Length 大于 0（0 字节空流会被误判不存在），彻底删流条目用 `Remove-Item -Stream`。所有断言通过且 `finally` 把带多 ADS 的临时目录递归强制删除后，脚本确认目录已不存在才输出十行 `=true`，证明含多命名 ADS 的文件能被干净删除。

## 常见报错与排查对照

下面这张对照表汇总了在 PowerShell 5.1 脚本里处理 NTFS 备用流与执行 Unblock-File 时最常见的报错、静默错值和参数绑定失败现象，便于按异常类型或 FQID 首段快速定位。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| Test-Path 传 -Stream 报参数不存在 | Test-Path 元数据里没有 Stream 参数（Unblock-File 也没有） | 改用 Get-Item -LiteralPath 文件 -Stream 流名 加 SilentlyContinue 取对象计数判断 |
| Test-Path 冒号路径抛 NotSupported | -LiteralPath 传冒号流路径触发不支持检查，FQID 为 ItemExistsNotSupportedError | 不要用冒号路径配合 Test-Path 判断流；用 -Stream 查询计数代替，避免被 try 吞掉误判 |
| `.NET WriteAllBytes` 写流报错 | File.WriteAllBytes 收非盘符冒号路径，内层抛 NotSupportedException | 主文件普通路径可用 .NET 写；命名 ADS 统一改用原生 Set-Content/Get-Content 配 -Stream |
| 流对象 `Name` 属性读到空值 | 流信息对象只有 FileName、Stream、Length 等字段，没有 Name 属性 | 所属文件完整路径读 `.FileName`，流名读 `.Stream`，字节长度读 `.Length` |
| Set-Content 写流多出两字节 | 不传 -Encoding 时按默认编码写入并在末尾自动追加 CRLF（末两字节 0D0A） | 严格字节格式先用 .NET 编码成 `[byte[]]` 并以 -Encoding Byte 写，避免默认编码与 BOM |
| `Clear-Content` 后误判流已删 | Clear-Content -Stream 只清零内容为 0 字节，流条目仍保留 | 用对象计数判存在；要彻底删流条目用 Remove-Item -Stream 或 Unblock-File |
| 给查询命令传 -Confirm 报错 | Get-Item、Get-Content、Test-Path 元数据 whatIf 为 False 不支持 -Confirm | 只对 Set/Add/Clear/Remove-Item 与 Unblock-File 加 `-Confirm:$false`，查询命令不加 |

## 冒号路径兼容性排雷与解封边界对照

进阶脚本聚焦 Unblock-File 的解封范围、哈希完整性与批量输入方式，并对照冒号路径在三个 cmdlet 上的分裂表现：数组删流、冒号路径三态、目录 `-Stream *`、保留非 Zone 流、SHA256 不变、幂等与缺失路径差异、管道与通配、隔离子进程 `-WhatIf`、二进制 ADS 保留。

只有 `-WhatIf` 放进隔离子进程测（避免预演提示污染宿主 stdout）：用 Process 启动当前 powershell.exe，写 UTF-8 带 BOM 子脚本、重定向输出与错误并设 20 秒超时保护，过滤固定标记行比对。普通 Unblock-File 返回 `$null` 且不写 stdout，进程内用 `$null =` 接住即可。

```powershell
$ErrorActionPreference = 'Stop'

function Write-AdsBytes([string]$FilePath, [string]$StreamName, [byte[]]$Bytes) {
    $null = Set-Content -LiteralPath $FilePath -Stream $StreamName -Value $Bytes -Encoding Byte -Confirm:$false -ErrorAction Stop
}
function Read-AdsBytes([string]$FilePath, [string]$StreamName) {
    return [byte[]](Get-Content -LiteralPath $FilePath -Stream $StreamName -Encoding Byte -ErrorAction Stop)
}
function Test-AdsListed([string]$FilePath, [string]$StreamName) {
    $arr = @(Get-Item -LiteralPath $FilePath -Stream $StreamName -ErrorAction SilentlyContinue)
    return ($arr.Count -gt 0)
}
function Get-BytesSha256([byte[]]$Bytes) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { return [System.Convert]::ToBase64String($sha.ComputeHash($Bytes)) } finally { $sha.Dispose() }
}
function Invoke-CapProc {
    param([string]$ExePath, [string]$ArgLine, [string]$Cwd)
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $ExePath
    $psi.Arguments = $ArgLine
    $psi.WorkingDirectory = $Cwd
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo = $psi
    $null = $proc.Start()
    try {
        $so = $proc.StandardOutput.ReadToEnd()
        $se = $proc.StandardError.ReadToEnd()
        $ex = $proc.WaitForExit(20000)
        if (-not $ex) { try { $proc.Kill() } catch {}; throw 'PROC_TIMEOUT' }
        return [pscustomobject]@{ Rc = $proc.ExitCode; Out = $so; Err = $se }
    } finally { $proc.Dispose() }
}

$tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('dt_ads_a_' + [guid]::NewGuid().ToString('N'))
$null = [System.IO.Directory]::CreateDirectory($tmpRoot)
$catchInfo = ''

try {
    $zidB = [System.Text.Encoding]::ASCII.GetBytes('ZoneId=3' + [string][char]13 + [string][char]10)
    $mainB = [System.Text.Encoding]::ASCII.GetBytes('DEFAULT_MAIN_BYTES')

    $fRm = Join-Path $tmpRoot 'rm_streams.txt'
    [System.IO.File]::WriteAllBytes($fRm, [byte[]](65, 66, 67))
    Write-AdsBytes $fRm 's_one' ([System.Text.Encoding]::ASCII.GetBytes('111'))
    Write-AdsBytes $fRm 's_two' ([System.Text.Encoding]::ASCII.GetBytes('2222'))
    Write-AdsBytes $fRm 's_three' ([System.Text.Encoding]::ASCII.GetBytes('33333'))
    $null = Remove-Item -LiteralPath $fRm -Stream @('s_one', 's_two') -Confirm:$false -ErrorAction Stop
    $afterRmNames = @((Get-Item -LiteralPath $fRm -Stream * -ErrorAction Stop) | ForEach-Object { $_.Stream }) -join '|'
    $afterRmMainLen = (Get-Item -LiteralPath $fRm -ErrorAction Stop).Length
    $afterRmMainText = [System.Text.Encoding]::ASCII.GetString([System.IO.File]::ReadAllBytes($fRm))
    $ok1 = ($afterRmNames -eq ':$DATA|s_three') -and ($afterRmMainLen -eq 3) -and ($afterRmMainText -eq 'ABC')

    $fCol = Join-Path $tmpRoot 'colon_read.txt'
    [System.IO.File]::WriteAllBytes($fCol, [byte[]](1, 2, 3, 4))
    Write-AdsBytes $fCol 'Zone.Identifier' $zidB
    $ci = Get-Item -LiteralPath ($fCol + ':Zone.Identifier') -ErrorAction Stop
    $cc = @(Get-Content -LiteralPath ($fCol + ':Zone.Identifier') -ErrorAction Stop)
    $tpErrType = ''
    $tpFqid = ''
    try {
        $null = Test-Path -LiteralPath ($fCol + ':Zone.Identifier') -ErrorAction Stop
    } catch {
        $tpErrType = $_.Exception.GetType().Name
        $tpFqid = ($_.FullyQualifiedErrorId -split ',')[0]
    }
    $ciNameEmpty = ($null -eq $ci.Name) -or ([string]$ci.Name -eq '')
    $ok2 = (
        $ci.Length -eq 10 -and $ci.Stream -eq 'Zone.Identifier' -and $ci.FileName -eq $fCol -and $ciNameEmpty -and
        $cc.Count -eq 1 -and $cc[0] -eq 'ZoneId=3' -and
        $tpErrType -eq 'NotSupportedException' -and $tpFqid -eq 'ItemExistsNotSupportedError'
    )

    $dirS = @(Get-Item -LiteralPath $tmpRoot -Stream * -ErrorAction Stop)
    $ok3 = ($dirS.Count -eq 0)

    $fU = Join-Path $tmpRoot 'unblock_me.txt'
    [System.IO.File]::WriteAllBytes($fU, $mainB)
    Write-AdsBytes $fU 'Zone.Identifier' $zidB
    Write-AdsBytes $fU 'non_zone_ads' ([System.Text.Encoding]::ASCII.GetBytes('NON_ZONE_STREAM_KEEP'))
    $retU = Unblock-File -LiteralPath $fU -Confirm:$false -ErrorAction Stop
    $zidAfterU = Test-AdsListed $fU 'Zone.Identifier'
    $otherAfterU = Test-AdsListed $fU 'non_zone_ads'
    $sAfterNames = @((Get-Item -LiteralPath $fU -Stream * -ErrorAction Stop) | ForEach-Object { $_.Stream }) -join '|'
    $otherBytesAfter = Read-AdsBytes $fU 'non_zone_ads'
    $otherTextAfter = [System.Text.Encoding]::ASCII.GetString($otherBytesAfter)
    $ok4 = (
        ($null -eq $retU) -and ($zidAfterU -eq $false) -and ($otherAfterU -eq $true) -and
        ($sAfterNames -eq ':$DATA|non_zone_ads') -and ($otherTextAfter -eq 'NON_ZONE_STREAM_KEEP')
    )

    $fH = Join-Path $tmpRoot 'hash_check.txt'
    [System.IO.File]::WriteAllBytes($fH, $mainB)
    Write-AdsBytes $fH 'Zone.Identifier' $zidB
    $hBefore = Get-BytesSha256 ([System.IO.File]::ReadAllBytes($fH))
    $lenBeforeH = (Get-Item -LiteralPath $fH -ErrorAction Stop).Length
    $null = Unblock-File -LiteralPath $fH -Confirm:$false -ErrorAction Stop
    $hAfter = Get-BytesSha256 ([System.IO.File]::ReadAllBytes($fH))
    $lenAfterH = (Get-Item -LiteralPath $fH -ErrorAction Stop).Length
    $existsH = Test-Path -LiteralPath $fH -ErrorAction Stop
    $ok5 = ($hBefore -eq $hAfter) -and ($lenBeforeH -eq 18) -and ($lenAfterH -eq 18) -and ($existsH -eq $true)

    $ubRepeatRes = 'NO_ERR'
    try { $null = Unblock-File -LiteralPath $fU -Confirm:$false -ErrorAction Stop } catch { $ubRepeatRes = $_.Exception.GetType().Name }
    $ubDirRes = 'NO_ERR'
    try { $null = Unblock-File -LiteralPath $tmpRoot -Confirm:$false -ErrorAction Stop } catch { $ubDirRes = $_.Exception.GetType().Name }
    $ok6 = ($ubRepeatRes -eq 'NO_ERR') -and ($ubDirRes -eq 'NO_ERR')

    $missFileRes = 'NO_ERR'
    $missFileFqid = ''
    try {
        $null = Unblock-File -LiteralPath (Join-Path $tmpRoot 'definitely_missing_999.txt') -Confirm:$false -ErrorAction Stop
    } catch {
        $missFileRes = $_.Exception.GetType().Name
        $missFileFqid = ($_.FullyQualifiedErrorId -split ',')[0]
    }
    $ok7 = ($missFileRes -eq 'FileNotFoundException') -and ($missFileFqid -eq 'FileNotFound')

    $fPipe = Join-Path $tmpRoot 'pipe_unblock_1.txt'
    [System.IO.File]::WriteAllBytes($fPipe, [byte[]](80, 80))
    Write-AdsBytes $fPipe 'Zone.Identifier' $zidB
    $pipeUbRes = 'NO_ERR'
    try {
        Get-Item -LiteralPath $fPipe -ErrorAction Stop | Unblock-File -Confirm:$false -ErrorAction Stop
    } catch {
        $pipeUbRes = $_.Exception.GetType().Name
    }
    $pipeZid = Test-AdsListed $fPipe 'Zone.Identifier'

    $b1 = Join-Path $tmpRoot 'batch_a.txt'
    $b2 = Join-Path $tmpRoot 'batch_b.txt'
    foreach ($bp in @($b1, $b2)) {
        [System.IO.File]::WriteAllBytes($bp, [byte[]](66, 66))
        Write-AdsBytes $bp 'Zone.Identifier' $zidB
    }
    $null = Unblock-File -Path (Join-Path $tmpRoot 'batch_*.txt') -Confirm:$false -ErrorAction Stop
    $bothWildCleared = ((-not (Test-AdsListed $b1 'Zone.Identifier')) -and (-not (Test-AdsListed $b2 'Zone.Identifier')))
    $ok8 = ($pipeUbRes -eq 'NO_ERR') -and ($pipeZid -eq $false) -and $bothWildCleared

    $wfChild = Join-Path $tmpRoot 'ub_wf_child.ps1'
    $wfScript = @'
$ErrorActionPreference = 'Stop'
$f = Join-Path ([System.IO.Path]::GetTempPath()) ('ubwf_' + [guid]::NewGuid().ToString('N') + '.txt')
try {
    [System.IO.File]::WriteAllBytes($f, [byte[]](87))
    $null = Set-Content -LiteralPath $f -Stream 'Zone.Identifier' -Value ([byte[]](90, 105, 100)) -Encoding Byte -Confirm:$false -ErrorAction Stop
    $null = Unblock-File -LiteralPath $f -WhatIf -Confirm:$false
    $present = $true
    try { $s = Get-Item -LiteralPath $f -Stream 'Zone.Identifier' -ErrorAction Stop } catch { $present = $false }
    Write-Output ('UBWF_ZID_PRESENT=' + $present)
} finally {
    Remove-Item -LiteralPath $f -Force -Confirm:$false -ErrorAction SilentlyContinue
}
'@
    [System.IO.File]::WriteAllText($wfChild, $wfScript, (New-Object System.Text.UTF8Encoding($true)))
    $psExe = (Get-Process -Id $PID).Path
    $rWf = Invoke-CapProc -ExePath $psExe -ArgLine ('-NoProfile -ExecutionPolicy Bypass -File "' + $wfChild + '"') -Cwd $tmpRoot
    $wfLines = @($rWf.Out -split "`r?`n" | Where-Object { $_.StartsWith('UBWF_ZID_PRESENT=') })
    $ok9 = ($rWf.Rc -eq 0) -and ($rWf.Err -eq '') -and ($wfLines.Count -eq 1) -and ($wfLines[0] -eq 'UBWF_ZID_PRESENT=True')

    $fBin = Join-Path $tmpRoot 'bin_ads.txt'
    [System.IO.File]::WriteAllBytes($fBin, $mainB)
    $allBytes = [byte[]](0..255)
    Write-AdsBytes $fBin 'bin_payload' $allBytes
    Write-AdsBytes $fBin 'Zone.Identifier' $zidB
    $null = Unblock-File -LiteralPath $fBin -Confirm:$false -ErrorAction Stop
    $binBack = Read-AdsBytes $fBin 'bin_payload'
    $ok10 = (
        (Test-AdsListed $fBin 'Zone.Identifier') -eq $false -and
        $binBack.Length -eq 256 -and
        ([System.Convert]::ToBase64String($binBack) -eq [System.Convert]::ToBase64String($allBytes)) -and
        ([System.IO.File]::ReadAllBytes($fBin).Length -eq 18)
    )
} catch {
    $catchInfo = $_.Exception.GetType().Name + ':' + $_.InvocationInfo.ScriptLineNumber
} finally {
    Remove-Item -LiteralPath $tmpRoot -Recurse -Force -Confirm:$false -ErrorAction SilentlyContinue
}

if ($catchInfo -ne '') {
    Write-Output ('CAUGHT_UNEXPECTED ' + $catchInfo)
    exit 1
}
if (Test-Path -LiteralPath $tmpRoot) {
    Write-Output 'TMP_NOT_CLEANED'
    exit 1
}

$names = @(
    'remove_stream_array_keeps_rest_ok',
    'colon_literal_path_triple_ok',
    'directory_stream_star_empty_ok',
    'unblock_only_zone_id_removed_ok',
    'unblock_main_hash_unchanged_ok',
    'unblock_repeat_and_dir_noerr_ok',
    'unblock_missing_file_fqid_ok',
    'unblock_pipe_and_wildcard_ok',
    'unblock_whatif_child_keeps_zid_ok',
    'binary_ads_survives_unblock_ok'
)
$vals = @($ok1, $ok2, $ok3, $ok4, $ok5, $ok6, $ok7, $ok8, $ok9, $ok10)
for ($i = 0; $i -lt 10; $i++) {
    if ($vals[$i] -ne $true) {
        Write-Output ('ASSERT_FAIL ' + $names[$i])
        exit 1
    }
}
foreach ($n in $names) {
    Write-Output ($n + '=true')
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
remove_stream_array_keeps_rest_ok=true
colon_literal_path_triple_ok=true
directory_stream_star_empty_ok=true
unblock_only_zone_id_removed_ok=true
unblock_main_hash_unchanged_ok=true
unblock_repeat_and_dir_noerr_ok=true
unblock_missing_file_fqid_ok=true
unblock_pipe_and_wildcard_ok=true
unblock_whatif_child_keeps_zid_ok=true
binary_ads_survives_unblock_ok=true
```

前两行对照删流粒度与冒号路径分歧。`remove_stream_array_keeps_rest_ok=true` 给主内容 3 字节的文件挂 s_one、s_two、s_three 三个流，执行 `Remove-Item -Stream @('s_one', 's_two')` 后剩余 `.Stream` 拼接精确为 `:$DATA|s_three`——两个指定流条目彻底删除，未指定的 s_three 与默认流保留，主流长度仍 3、文本精确为 ABC，体现 String[] 多流名批量删流不伤主流。`colon_literal_path_triple_ok=true` 对同一文件的冒号路径配 `-LiteralPath` 测三连：Get-Item 能成功返回 Length 10、`.Stream` 为 Zone.Identifier、`.FileName` 等于主文件完整路径的对象，但 `.Name` 为空（返回的是 FileName/Stream/Length 体系的流信息对象）；Get-Content 也能读出 1 行且第 0 行是八字符标记文本；轮到 Test-Path 却抛 `NotSupportedException`（FQID 首段 `ItemExistsNotSupportedError`）而不返回 `$false`。读侧偶尔能跑通冒号路径不代表判断侧兼容，统一用 `-Stream` 才行为可预测。

第 3 到第 5 行给出解封范围与哈希完整性的铁证。`directory_stream_star_empty_ok=true` 验证目录路径 `-Stream *` 配 Stop 不报错且返回 0 个流对象（目录没有普通文件那种 `:$DATA` 默认文件流条目）。`unblock_only_zone_id_removed_ok=true` 在含主流 18 字节、Zone.Identifier 和 `non_zone_ads`（内容 `NON_ZONE_STREAM_KEEP`）的文件上执行 Unblock-File：返回 `$null`，Zone.Identifier 不再列出（计数 0），`non_zone_ads` 仍在且读回字节转 ASCII 精确为 `NON_ZONE_STREAM_KEEP`，剩余 `.Stream` 拼接精确为 `:$DATA|non_zone_ads`——它只删固定名称的 MOTW 流，不会清空文件所有 ADS，企业标签或自定义元数据流不受影响。`unblock_main_hash_unchanged_ok=true` 进一步证明主文件未动：解封前后读取主文件默认流字节计算 SHA256 转 Base64 完全相等，Length 前后都是 18，文件本身仍存在（无冒号普通路径 `Test-Path` 正常返回 True）。原理是删的是旁边的标记流而非改写文件内容，所以安装包与压缩包本体哈希不变；改变的是 Windows 和 Office 判断「网络来源文件」的依据（来源提示与受保护视图依据流中区域号决定是否拦截），安全权衡是必须只解封可信来源文件。

第 6 到第 9 行验证幂等、错误码、批量与预演。`unblock_repeat_and_dir_noerr_ok=true` 确认对已解封文件第二次调 Unblock-File 配 Stop 无异常（天然幂等，批量脚本无需先判断有没有流再调，当然为统计解封数量先筛一遍更有用），对目录路径调 Unblock-File 同样无异常静默成功。`unblock_missing_file_fqid_ok=true` 测不存在路径抛 `FileNotFoundException`，FQID 逗号前首段精确为 `FileNotFound` 而不是 PathNotFound 或 ItemNotFound——按 FQID 处理清理竞态时写错标识会漏分支，列表可能含已清理路径时可用 SilentlyContinue。`unblock_pipe_and_wildcard_ok=true` 验证两种批量模式：先建带标记的 pipe 文件执行 `Get-Item -LiteralPath $fPipe | Unblock-File` 无报错且标记流消失（尽管参数集里 Path 的 vfp 为 False，实测管道对象绑定经文件系统适配路径属性正确路由到了目标文件，与 LiteralPath 的 vpbn 为 True 一起解释了管道可用性）；再对 `batch_a.txt`、`batch_b.txt` 用 `-Path` 传 `batch_*.txt` 通配路径，两个文件的 Zone.Identifier 都被清除。注意 `-Path` 会展开通配符，路径含字面方括号时用 `-LiteralPath` 避免字符类误解析。`unblock_whatif_child_keeps_zid_ok=true` 在隔离子进程里对带标记文件跑 `-WhatIf`：子进程 rc 精确为 0、stderr 为空字符串，stdout 中以 UBWF_ZID_PRESENT= 开头的行过滤后恰一行且精确为 UBWF_ZID_PRESENT=True（不带反引号的原始标记）——True 证明 Zone.Identifier 预演后仍在未删。把 `-WhatIf` 放子进程既验证了无副作用，又隔离了 WhatIf 提示文本，让外层 runner 只打印十行 `=true`。

最后的 `binary_ads_survives_unblock_ok=true` 把二进制无损边界推满：往 `bin_payload` 流写入 `[byte[]](0..255)` 共 256 个覆盖全部字节值（含 0x00 与 0xFF）的字节，同时写入 Zone.Identifier，执行 Unblock-File 后 Zone.Identifier 计数为 0、主流长度仍 18，`bin_payload` 用 `Get-Content -Stream -Encoding Byte` 读回长度精确 256 且 Base64 与原 256 字节完全一致。这同时证明两点：一是 Unblock-File 对非 Zone.Identifier 的 ADS 是原样保留而不是重写或清空，二是 `-Encoding Byte` 通道对任意二进制（含 NUL 字节）读写都无损，不会像文本模式那样受换行拆分或编码转换影响。所有测试文件连同临时目录在 finally 里递归强制删除，脚本收尾再次检查临时目录路径不存在后才打印十行结果。

## 注意事项与适用边界

- 读写删除命名 ADS 一律用原生 -Stream 参数，不要给 .NET File.WriteAllBytes 传冒号路径（抛 NotSupportedException），也不要用 Test-Path 冒号路径判断流存在。
- 判断流存在用 Get-Item -Stream 加 SilentlyContinue 的计数，不要用 Length 大于 0；Get 与 Test-Path 类命令不支持 -Confirm 不要传。
- Set-Content -Stream 默认按系统编码写入并自动追加 CRLF；对字节长度、编码或 BOM 有严格要求的流请用 -Encoding Byte 写字节数组。
- Unblock-File 只应作用于确认可信来源的文件，解封意味着去掉网络来源安全提示；批量执行前先筛选目标并用预演或哈希核对范围与结果。

