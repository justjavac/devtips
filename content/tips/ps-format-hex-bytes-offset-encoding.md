---
title: Format-Hex 对象模型实测：字节行结构与 Raw 边界
slug: ps-format-hex-bytes-offset-encoding
summary: Format-Hex 返回结构化字节行而非纯文本；参数集与输入类型决定切分，-Raw 只管整数管道。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-09-09'
publishedAt: '2026-09-09'
tags:
- powershell
- format-hex
- bytes
- encoding
- windows
---

在 Windows PowerShell 5.1 里，`Format-Hex` 绝不只是把十六进制字符画到屏幕上的打印命令：管道真正吐出来的是 `ByteCollection` 行对象，带有 `.Bytes`、`.Offset`、`.Path` 三个属性，而理解它的三个参数集、输入类型分派和 `-Encoding` 与 `-Raw` 的真实作用范围，才能既正确解析字节又不踩绑定错误。

多数人对 `Format-Hex` 的第一层误解来自「屏幕上的行数」和「管道里的对象个数」不一致。本机读取系统模块脚本 `Microsoft.PowerShell.Utility.psm1` 并实测验证：文件输入按固定 16 字节缓冲循环读取，34 字节文件返回 3 个 `ByteCollection` 对象，每行 `.Bytes.Count` 依次是 16、16、2，`.Offset` 是类型为 `UInt32` 的整数 0、16、32，末行只有两个剩余字节而绝不会把复用缓冲里的旧尾巴塞进来；但用 `-InputObject` 直接传一个 34 字节的 `byte[]` 或一个 40 字符的字符串时，函数直接把整组字节交给一次行对象构造，返回的是 1 个装着全部 34 或 40 字节的 `.Bytes` 数组的对象！之所以你在控制台看它的字符串输出仍有三个地址行，是因为 `.ToString()` 自己在文本内部做了 16 字节分行——看对象数量和看格式化文本行数是两回事。

第二层坑是参数集与管道绑定。`Format-Hex` 有 `Path`、`LiteralPath`、`ByInputObject` 三个参数集，`-Raw` 和 `-Encoding` 只存在于 `ByInputObject`，所以给 `-LiteralPath` 或 `-Path` 后面顺手补上 `-Raw` 或 `-Encoding` 会直接抛参数绑定异常。更反直觉的是 `-Raw` 在代码里只作用于「管道传来的单个 `[int]` 整数」：对 `byte[]` 或字符串传不传 `-Raw`，`.Bytes`、`.ToString()` 甚至 `Out-String` 结果都一模一样；而对整数管道，普通模式会把 0 到 255 的整数压成单字节，`-Raw` 则把每个 `int` 按小端四字节写进流式缓冲，原本 16 个数字一行就变成 64 字节分 4 行。同时 `-Path` 参数本身没有按值从管道绑定，直接把文件路径字符串通过管道符传给 `Format-Hex` 会走 `InputObject` 分支，显示的居然是路径这段文字本身的 ASCII 字节而不是文件内容。

第三层坑藏在编码与字符串化副作用里。`-Encoding Unicode` 在 PowerShell 里指 UTF-16LE 小端而非大端或 UTF-8，传 `AB` 会得到 `65,0,66,0` 四个带零字节的整数；`-Encoding UTF8` 调 `Encoding.GetBytes` 编码字符串本身，不会额外塞 UTF-8 BOM 三字节。传 `[byte[]]` 时 `-Encoding` 会被完全忽略；传 `System.Char` 或 `string[]` 给 `-InputObject` 则会报类型不支持错误，必须显式转成 `[string]`。还有一个脚本实测才发现的对象副作用：对一个内部含多行文本的 `ByteCollection` 调用 `.ToString()` 后，实例自身的 `.Offset` 属性值会被推进到最后一行文本偏移（34 字节样例从 0 变成 32），而 `.Bytes` 保持不变。所以写批处理时永远优先读 `.Bytes`、`.Offset`、`.Path` 结构化属性，并在调用 `.ToString()` 之前先取好偏移快照。

## 操作与核心参数

下面代码不建临时文件，全部在内存里用 `-InputObject` 和数字管道演示 16 字节流式切分与 `.Bytes` 还原、行对象属性名、ASCII 与 UTF-16 大小端及 UTF-8 字节差异、`-Raw` 的不同效果以及 `Char` 输入拒绝。

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Get-HexString($Rows) {
    $hex = @()
    foreach ($r in $Rows) { foreach ($b in $r.Bytes) { $hex += $b.ToString('X2') } }
    return ($hex -join ' ')
}

$stream = @(1..20 | Format-Hex)
$s1 = @($stream[0].Bytes).Count
$s2 = @($stream[1].Bytes).Count
$off1 = $stream[1].Offset
$props = (@($stream[0].psobject.Properties | ForEach-Object { $_.Name } | Sort-Object) -join ',')
Write-Output ("stream_rows=2 counts=$s1,$s2 second_offset=$off1 props=$props")

$ba = @(Format-Hex -InputObject ([byte[]](48,49,50,51)))
Write-Output ("bytearray_rows=" + $ba.Count + " type=" + $ba[0].GetType().Name + " hex=" + (Get-HexString $ba))

$asciiHex = Get-HexString @(Format-Hex -InputObject ([string]'AB') -Encoding ASCII)
$uniHex = Get-HexString @(Format-Hex -InputObject ([string]'AB') -Encoding Unicode)
$beHex = Get-HexString @(Format-Hex -InputObject ([string]'AB') -Encoding BigEndianUnicode)
Write-Output "ascii_AB=$asciiHex"
Write-Output "unicode_AB=$uniHex"
Write-Output "bigendian_AB=$beHex"

$zhUtf8 = Get-HexString @(Format-Hex -InputObject ([string][char]0x4E2D) -Encoding UTF8)
Write-Output "utf8_zh=$zhUtf8"

$rawInts = @(48..63 | Format-Hex -Raw)
Write-Output ("raw_ints_rows=" + $rawInts.Count + " first4_hex=" + ($rawInts[0].Bytes[0..3] | ForEach-Object { $_.ToString('X2') }) -join ' ')

$rawBytesHex = Get-HexString @(Format-Hex -InputObject ([byte[]](10,20,30)) -Raw)
Write-Output "raw_bytearray_unchanged=$($rawBytesHex -eq '0A 14 1E')"

$charBlocked = $false
try { $null = Format-Hex -InputObject ([char]0x41) -ErrorAction Stop 2>$null } catch {
    $charBlocked = ($_.FullyQualifiedErrorId -like 'FormatHexFailureTypeNotSupported*')
}
Write-Output "char_object_rejected=$charBlocked"
```

| PowerShell 5.1 实测行为 | 作用与绑定规则 | PowerShell 5.1 实测行为 |
|---|---|---|
| `-Path` 与 `-LiteralPath` | 路径参数集，按文件流每次读取最多 16 字节生成行对象 | 位置 0 参数绑定到 `-Path`；文件每行最多 16 字节、`.Offset` 步长 16，`.Path` 为解析后的文件全路径 |
| `-InputObject` 传 `byte[]` | 直接按原始字节构造对象，不经过字符编码转换 | 34 字节数组只返回 1 个 `.Bytes.Count` 为 34 的对象，`.Path` 为空字符串；即使同传编码参数也不改编字节 |
| `-InputObject` 传 `string` | 按 `-Encoding` 把字符串转成字节数组后构造单个行对象 | `AB` 用 ASCII 得 2 字节，`Unicode` 得 `65,0,66,0`；UTF-8 编码字符串本身不前置 BOM 字节 |
| `-Encoding` 编码参数与默认取值规则 | 仅 `ByInputObject` 参数集可用，默认值为 ASCII，受固定集合校验 | PowerShell 的 `Unicode` 是 UTF-16LE 小端，大端要传 `BigEndianUnicode`；非法编码名在参数绑定阶段抛验证异常 |
| `-Raw` 开关参数所属参数集与作用范围 | 仅存在于 `ByInputObject`，源码中只在单整数输入分支读取该开关 | 对 `byte[]` 和字符串结果零影响；管道 `48..63` 整数默认得 16 字节 1 行，加 `-Raw` 变 64 字节 4 行 |
| 管道输入的整数与单字节流式累积处理规则说明 | 按管道元素逐个进入 `process` 块，在流式列表里累积满 16 字节出队 | 无 `-Raw` 的整数按可容范围压成 1、2 或 4 字节小端；流式行 `.Path` 是单个空格字符而非空串 |
| `.Bytes` `.Offset` `.Path` | 每行对象的三个公开属性，排序后属性名为 `Bytes,Offset,Path` | `.Bytes` 为 `byte[]` 可无损拼回；`.Offset` 是 `UInt32`；格式化串可能含 127 码字符 |

## 批量校验二进制文件并混查字符串编码的脚本改造

设想你在写一个 Windows 运维小工具：既要校验一批固件或资源分片文件的头部魔数与字节完整性，又要在同一套函数里检查接口下发的文本按 ASCII、UTF-8、UTF-16LE 编码后到底落成哪些字节。团队里最初的写法是把 `Format-Hex` 当文本命令用——直接拿管道输出拼字符串，或者为了拿路径信息给 `-Path` 传一个逗号分隔的文件数组。结果一跑就遇到几类莫名其妙的问题：把两个文件路径组成数组传给 `-Path` 或 `-LiteralPath`，报的是路径找不到的 `ItemNotFoundException`；把文件路径字符串直接 `$f | Format-Hex` 管道进去，确实「成功」出了十六进制，`.Bytes` 长度却变成六十多个字符——它把 `D:\...` 这段路径文字的 ASCII 码打出来了；有人想把字符串编码统一改成 UTF-8，顺手给路径模式加上 `-Encoding UTF8`，直接撞上 `AmbiguousParameterSet` 参数集冲突。

改造的第一步是按「要字节还是按编码转字节」把参数集彻底分开。检查文件字节只用 `-LiteralPath` 传单个明确路径（文件名带方括号等通配符元字符时尤其安全，本机实测同名 `lit[1].bin` 与 `lit1.bin` 同时存在时，`-LiteralPath` 精确打开方括号文件而 `-Path` 把方括号当通配符去开了另一个文件）；需要一次查多个文件时，不要往 `-Path` 塞字符串数组，而是用 `(Get-Item -LiteralPath $f1, $f2) | Format-Hex` 把 `FileInfo` 对象喂进管道——源码对 `FileSystemInfo` 有专门分支逐个按文件读取，每个文件各自输出 16 字节分组行，而且每个文件的 `.Offset` 都从 0 重新开始。拿到结果后按 `.Path` 分组即可还原每个文件自己的字节序列：把各行 `.Bytes` 按顺序展平，长度和每一个字节值都与 `[System.IO.File]::ReadAllBytes` 的原数组完全一致，比解析屏幕文本可靠得多。

改造的第二步是处理文本编码与纯内存输入。所有字符串检查统一走 `-InputObject ([string]$s) -Encoding <编码名>`，不要先把字符串塞进路径参数；含中文等字符时若手里是 `[char]` 单字符对象，先显式 `[string]` 强转，否则 `Char` 类型会触发 `FormatHexFailureTypeNotSupported` 写入错误。解析 `-Encoding` 时牢记 `Unicode` 是 UTF-16LE 小端、`BigEndianUnicode` 才是大端，做网络协议字节比对优先用 UTF-8 或 ASCII 核对 hex 值。脚本内部还要养成三个习惯：第一，所有预期报错测试都放在 `try/catch` 里配 `-ErrorAction Stop` 并加 `2>$null` 接住错误流，或者配 `-ErrorAction SilentlyContinue -ErrorVariable` 检查错误记录，绝不让未捕获的非终止错误把本地化中文报错文本刷到 stderr；第二，临时文件建在 `$env:TEMP` 下的 GUID 目录并在 `finally` 里 `Remove-Item` 清理，路径只做相等布尔比较绝不打印；第三，对多行内容的对象如果要读 `.Offset` 做断言，在调用 `.ToString()` 之前先把数值取出来，或者干脆全程只用 `.Bytes` 与 `.ToString('X2')` 生成干净的十六进制串。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Get-FlatIntString {
    param([object[]]$Rows)
    $list = @()
    foreach ($r in $Rows) {
        foreach ($b in $r.Bytes) {
            $list += [int]$b
        }
    }
    return ($list -join ',')
}

function Get-JoinedCounts {
    param([object[]]$Rows)
    $vals = @()
    foreach ($r in $Rows) {
        $vals += $r.Bytes.Count
    }
    return ($vals -join ',')
}

function Get-JoinedOffsets {
    param([object[]]$Rows)
    $vals = @()
    foreach ($r in $Rows) {
        $vals += [uint32]$r.Offset
    }
    return ($vals -join ',')
}

$dir = Join-Path $env:TEMP ('fh0909b_' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $dir -Force

try {
    $fSmall = Join-Path $dir 'small11.bin'
    $f34 = Join-Path $dir 'f34.bin'
    [System.IO.File]::WriteAllBytes($fSmall, [byte[]](0,1,2,3,4,5,6,7,8,9,255))
    [System.IO.File]::WriteAllBytes($f34, [byte[]](0..33))

    try {
        $cmd = Get-Command Format-Hex
        $psMap = @{}
        foreach ($ps in $cmd.ParameterSets) {
            $psMap[$ps.Name] = @($ps.Parameters | ForEach-Object { $_.Name })
        }
        $pNames = $psMap['Path']
        $lNames = $psMap['LiteralPath']
        $iNames = $psMap['ByInputObject']
        $ok1 = (
            $cmd.ParameterSets.Count -eq 3 -and
            $psMap.Count -eq 3 -and
            ($pNames -contains 'Path') -and
            (-not ($pNames -contains 'Raw')) -and
            (-not ($pNames -contains 'Encoding')) -and
            (-not ($pNames -contains 'InputObject')) -and
            ($lNames -contains 'LiteralPath') -and
            (-not ($lNames -contains 'Raw')) -and
            (-not ($lNames -contains 'Encoding')) -and
            (-not ($lNames -contains 'InputObject')) -and
            ($iNames -contains 'InputObject') -and
            ($iNames -contains 'Raw') -and
            ($iNames -contains 'Encoding') -and
            (-not ($iNames -contains 'Path')) -and
            (-not ($iNames -contains 'LiteralPath'))
        )
    } catch { $ok1 = $false }

    try {
        $rows = @(Format-Hex -Path $fSmall -ErrorAction Stop)
        $r = $rows[0]
        $props = (@($r.psobject.Properties | ForEach-Object { $_.Name } | Sort-Object) -join ',')
        $pos = @(Format-Hex $fSmall -ErrorAction Stop)
        $ok2 = (
            $rows.Count -eq 1 -and
            $r.GetType().FullName -eq 'Microsoft.PowerShell.Commands.ByteCollection' -and
            $props -eq 'Bytes,Offset,Path' -and
            $r.Bytes.Count -eq 11 -and
            [int]$r.Bytes[0] -eq 0 -and
            [int]$r.Bytes[10] -eq 255 -and
            $r.Offset -is [uint32] -and
            [uint32]$r.Offset -eq 0 -and
            $r.Path -eq $fSmall -and
            $pos.Count -eq 1 -and
            $pos[0].Path -eq $fSmall -and
            $pos[0].Bytes.Count -eq 11
        )
    } catch { $ok2 = $false }

    try {
        $rows34 = @(Format-Hex -LiteralPath $f34 -ErrorAction Stop)
        $allUint = $true
        $allPath = $true
        foreach ($row in $rows34) {
            if (-not ($row.Offset -is [uint32])) { $allUint = $false }
            if ($row.Path -ne $f34) { $allPath = $false }
        }
        $ok3 = (
            $rows34.Count -eq 3 -and
            (Get-JoinedCounts $rows34) -eq '16,16,2' -and
            (Get-JoinedOffsets $rows34) -eq '0,16,32' -and
            $allUint -and
            $allPath -and
            [int]$rows34[2].Bytes[0] -eq 32 -and
            [int]$rows34[2].Bytes[1] -eq 33 -and
            (Get-FlatIntString $rows34) -eq ((0..33) -join ',')
        )
    } catch { $ok3 = $false }

    try {
        $inRows = @(Format-Hex -InputObject ([byte[]](0..33)) -ErrorAction Stop)
        $offBefore = $inRows[0].Offset
        $ts = $inRows[0].ToString()
        $offAfterFirst = $inRows[0].Offset
        $tsAgain = $inRows[0].ToString()
        $offAfterSecond = $inRows[0].Offset
        $tsLines = @($ts -split "`r?`n" | Where-Object { $_.Trim().Length -gt 0 })
        $badChars = @($ts.ToCharArray() | Where-Object { [int]$_ -ne 13 -and [int]$_ -ne 10 -and ([int]$_ -lt 32 -or [int]$_ -gt 126) }).Count
        $ok4 = (
            $inRows.Count -eq 1 -and
            $inRows[0].Bytes.Count -eq 34 -and
            $offBefore -is [uint32] -and
            $offBefore -eq 0 -and
            $offAfterFirst -eq 32 -and
            $offAfterSecond -eq 32 -and
            $ts -eq $tsAgain -and
            $inRows[0].Path.Length -eq 0 -and
            (Get-FlatIntString $inRows) -eq ((0..33) -join ',') -and
            $tsLines.Count -eq 3 -and
            $ts.Contains('00000000') -and
            $ts.Contains('00000010') -and
            $ts.Contains('00000020') -and
            $badChars -eq 0
        )
    } catch { $ok4 = $false }

    try {
        $asciiAB = @(Format-Hex -InputObject ([string]'AB') -Encoding ASCII -ErrorAction Stop)
        $defAB = @(Format-Hex -InputObject ([string]'AB') -ErrorAction Stop)
        $uniAB = @(Format-Hex -InputObject ([string]'AB') -Encoding Unicode -ErrorAction Stop)
        $beAB = @(Format-Hex -InputObject ([string]'AB') -Encoding BigEndianUnicode -ErrorAction Stop)
        $zh = [string][char]0x4E2D
        $u8Zh = @(Format-Hex -InputObject $zh -Encoding UTF8 -ErrorAction Stop)
        $uniZh = @(Format-Hex -InputObject $zh -Encoding Unicode -ErrorAction Stop)
        $beZh = @(Format-Hex -InputObject $zh -Encoding BigEndianUnicode -ErrorAction Stop)
        $hexZh = (@($u8Zh[0].Bytes | ForEach-Object { $_.ToString('X2') }) -join ' ')
        $ok5 = (
            (Get-FlatIntString $asciiAB) -eq '65,66' -and
            (Get-FlatIntString $defAB) -eq '65,66' -and
            (Get-FlatIntString $uniAB) -eq '65,0,66,0' -and
            (Get-FlatIntString $beAB) -eq '0,65,0,66' -and
            $u8Zh[0].Bytes.Count -eq 3 -and
            $hexZh -eq 'E4 B8 AD' -and
            (Get-FlatIntString $uniZh) -eq '45,78' -and
            (Get-FlatIntString $beZh) -eq '78,45' -and
            $asciiAB[0].Offset -is [uint32] -and
            $uniAB[0].Offset -eq 0
        )
    } catch { $ok5 = $false }

    try {
        $rawBytes = [byte[]](10,20,30,255)
        $bDefault = @(Format-Hex -InputObject $rawBytes -ErrorAction Stop)
        $bWithEnc = @(Format-Hex -InputObject $rawBytes -Encoding Unicode -ErrorAction Stop)
        $emptyB = @(Format-Hex -InputObject ([byte[]]@()) -ErrorAction Stop)
        $emptyS = @(Format-Hex -InputObject ([string]'') -Encoding ASCII -ErrorAction Stop)
        $ok6 = (
            $bDefault.Count -eq 1 -and
            $bDefault[0].Bytes.Count -eq 4 -and
            (Get-FlatIntString $bDefault) -eq '10,20,30,255' -and
            $bDefault[0].Path.Length -eq 0 -and
            $bWithEnc.Count -eq 1 -and
            (Get-FlatIntString $bWithEnc) -eq '10,20,30,255' -and
            $emptyB.Count -eq 0 -and
            $emptyS.Count -eq 0
        )
    } catch { $ok6 = $false }

    try {
        $charErr = $false
        try { $null = Format-Hex -InputObject ([char]0x4E2D) -Encoding UTF8 -ErrorAction Stop 2>$null } catch {
            $charErr = ($_.Exception.GetType().FullName -eq 'Microsoft.PowerShell.Commands.WriteErrorException' -and $_.FullyQualifiedErrorId -like 'FormatHexFailureTypeNotSupported*')
        }
        $arrErr = $false
        try { $null = Format-Hex -InputObject ([string[]]@('AB','CD')) -Encoding ASCII -ErrorAction Stop 2>$null } catch {
            $arrErr = ($_.Exception.GetType().FullName -eq 'Microsoft.PowerShell.Commands.WriteErrorException' -and $_.FullyQualifiedErrorId -like 'FormatHexFailureTypeNotSupported*')
        }
        $strOk = @(Format-Hex -InputObject ([string][char]0x41) -Encoding ASCII -ErrorAction Stop)
        $ok7 = ($charErr -and $arrErr -and $strOk.Count -eq 1 -and [int]$strOk[0].Bytes[0] -eq 65)
    } catch { $ok7 = $false }

    try {
        $blocks = @(
            { Format-Hex -LiteralPath $fSmall -Raw -ErrorAction Stop 2>$null },
            { Format-Hex -Path $fSmall -Encoding ASCII -ErrorAction Stop 2>$null },
            { Format-Hex -InputObject ([byte[]](1,2)) -Path $fSmall -ErrorAction Stop 2>$null },
            { Format-Hex -InputObject ([byte[]](1,2)) -LiteralPath $fSmall -ErrorAction Stop 2>$null }
        )
        $allBindErr = $true
        foreach ($blk in $blocks) {
            try {
                $null = & $blk 2>$null
                $allBindErr = $false
            } catch {
                if ($_.Exception.GetType().FullName -ne 'System.Management.Automation.ParameterBindingException' -or $_.FullyQualifiedErrorId -notlike 'AmbiguousParameterSet*') {
                    $allBindErr = $false
                }
            }
        }
        $ok8 = $allBindErr
    } catch { $ok8 = $false }

    try {
        $flit = Join-Path $dir 'lit[1].bin'
        $fnorm = Join-Path $dir 'lit1.bin'
        $fa = Join-Path $dir 'alpha.bin'
        $fb = Join-Path $dir 'beta.bin'
        [System.IO.File]::WriteAllBytes($flit, [byte[]](7,8,9))
        [System.IO.File]::WriteAllBytes($fnorm, [byte[]](99))
        [System.IO.File]::WriteAllBytes($fa, [byte[]](1..11))
        [System.IO.File]::WriteAllBytes($fb, [byte[]](21..25))
        $rLit = @(Format-Hex -LiteralPath $flit -ErrorAction Stop)
        $rPath = @(Format-Hex -Path $flit -ErrorAction Stop)
        $rWildOne = @(Format-Hex -Path (Join-Path $dir 'alph*.bin') -ErrorAction Stop)
        $multiWildFqid = ''
        try { $null = Format-Hex -Path (Join-Path $dir '*.bin') -ErrorAction Stop 2>$null } catch { $multiWildFqid = $_.FullyQualifiedErrorId }
        $ok9 = (
            $rLit.Count -eq 1 -and
            (Get-FlatIntString $rLit) -eq '7,8,9' -and
            $rLit[0].Path -eq $flit -and
            $rPath.Count -eq 1 -and
            (Get-FlatIntString $rPath) -eq '99' -and
            $rPath[0].Path -eq $fnorm -and
            $rWildOne.Count -eq 1 -and
            $rWildOne[0].Path -eq $fa -and
            $multiWildFqid -like 'FormatHexResolvePathError*'
        )
    } catch { $ok9 = $false }

    try {
        $miss = Join-Path $dir 'definitely_missing_12345.bin'
        $missErr = $null
        $rMiss = @(Format-Hex -LiteralPath $miss -ErrorAction SilentlyContinue -ErrorVariable missErr 2>$null)
        $caughtType = ''
        $caughtFqid = ''
        try { $null = Format-Hex -LiteralPath $miss -ErrorAction Stop 2>$null } catch {
            $caughtType = $_.Exception.GetType().FullName
            $caughtFqid = $_.FullyQualifiedErrorId
        }
        $sub = Join-Path $dir 'sub_clean_case'
        $null = New-Item -ItemType Directory -Path $sub -Force
        [System.IO.File]::WriteAllBytes((Join-Path $sub 't.bin'), [byte[]](1,2))
        try {
            $subExisted = Test-Path -LiteralPath $sub
        } finally {
            Remove-Item -LiteralPath $sub -Recurse -Force -ErrorAction SilentlyContinue
        }
        $subGone = -not (Test-Path -LiteralPath $sub)
        $ok10 = (
            $rMiss.Count -eq 0 -and
            @($missErr).Count -ge 1 -and
            $missErr[0].FullyQualifiedErrorId -like 'PathNotFound*' -and
            $caughtType -eq 'System.Management.Automation.ItemNotFoundException' -and
            $caughtFqid -like 'PathNotFound*' -and
            $subExisted -and
            $subGone
        )
    } catch { $ok10 = $false }
} finally {
    Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
}

$names = @(
    'parameter_sets_separate_path_and_input_object_options',
    'file_rows_are_bytecollection_with_bytes_offset_path',
    'file_rows_group_16_bytes_with_uint32_offsets',
    'inputobject_byte_array_single_object_vs_tostring_lines',
    'string_encodings_ascii_utf16_utf8_byte_widths',
    'bytearray_input_ignores_encoding_and_empty_inputs',
    'char_and_string_array_input_types_rejected',
    'raw_and_encoding_conflict_with_path_parameter_sets',
    'literalpath_brackets_vs_path_wildcard_semantics',
    'missing_path_errors_and_temp_subdir_cleanup'
)
$vals = @($ok1, $ok2, $ok3, $ok4, $ok5, $ok6, $ok7, $ok8, $ok9, $ok10)
$allPass = ($vals.Count -eq 10)
for ($i = 0; $i -lt $vals.Count; $i++) {
    if (-not ($vals[$i] -is [bool] -and $vals[$i] -eq $true)) { $allPass = $false }
}
if (-not $allPass) {
    for ($i = 0; $i -lt $vals.Count; $i++) {
        Write-Output ($names[$i] + '=' + [string]$vals[$i])
    }
    exit 1
}
foreach ($n in $names) {
    Write-Output ($n + '=true')
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
parameter_sets_separate_path_and_input_object_options=true
file_rows_are_bytecollection_with_bytes_offset_path=true
file_rows_group_16_bytes_with_uint32_offsets=true
inputobject_byte_array_single_object_vs_tostring_lines=true
string_encodings_ascii_utf16_utf8_byte_widths=true
bytearray_input_ignores_encoding_and_empty_inputs=true
char_and_string_array_input_types_rejected=true
raw_and_encoding_conflict_with_path_parameter_sets=true
literalpath_brackets_vs_path_wildcard_semantics=true
missing_path_errors_and_temp_subdir_cleanup=true
```

![Format-Hex 对象模型实测：字节行结构与 Raw 边界 终端实测输出截图](/images/ps-format-hex-bytes-offset-encoding-output.png)

第一行把参数集结构查清楚，后面所有绑定现象都有了骨架。`parameter_sets_separate_path_and_input_object_options=true` 用 `Get-Command Format-Hex` 取出三个参数集，把每个 `ParameterSetInfo.Parameters` 投影成 `.Name` 字符串列表后用 `-contains` 判断（这里刻意没用 `.ContainsKey`，因为集合里是 `CommandParameterInfo` 对象而不是字典）：实测 `Path` 集含 `Path` 但不含 `Raw`、`Encoding`、`InputObject`；`LiteralPath` 集含 `LiteralPath` 同样不含 `Raw`、`Encoding`；只有 `ByInputObject` 同时含 `InputObject`、`Raw`、`Encoding` 而不含 `Path` 和 `LiteralPath`。第二行验证文件模式输出的对象模型。`file_rows_are_bytecollection_with_bytes_offset_path=true` 对一个 11 字节小文件跑 `Format-Hex -Path`：管道 `@(...)` 只收到 1 个对象，完整类型名是 `Microsoft.PowerShell.Commands.ByteCollection`，排序后的属性名精确为 `Bytes,Offset,Path`；`.Bytes.Count` 为 11、首字节为 0、末字节为 255，`.Offset` 是 `[uint32]` 且数值为 0，`.Path` 与传入绝对路径字符串 `-eq` 相等；同时还验证了直接 `Format-Hex $f` 不传参数名的位置 0 调用也绑定到 `Path`，结果同样是 1 行且 `.Path` 等于文件路径。

第三行展示文件输入的标准 16 字节切分与无损还原。`file_rows_group_16_bytes_with_uint32_offsets=true` 写入内容正好是整数 `0..33` 的 34 字节文件并用 `-LiteralPath` 查看：返回 3 行，`.Bytes.Count` 依次拼成 `16,16,2`，`.Offset` 依次拼成 `0,16,32`，每一行的 `.Offset` 都是 `[uint32]`、每一行的 `.Path` 都等于该文件路径，最后一行首两字节是整数 32 和 33；最关键的是脚本把所有行的 `.Bytes` 逐字节展平成整数数组后，拼出的序列与原始 `0..33` 完全相同——这从数据上证明行对象不是「显示用的近似文本」，而是可以反推出原始文件字节的结构化切片。第四行则是本机最有价值的对象与文本差异实验。`inputobject_byte_array_single_object_vs_tostring_lines=true` 直接给 `-InputObject` 传 34 字节数组：对象层面只返回 1 个 `.Bytes.Count` 为 34 的行，调用 `.ToString()` 之前的 `.Offset` 快照是类型 `[uint32]` 的 0，`.Path` 长度为空；然而这一个对象的 `.ToString()` 字符串按换行切开后有 3 行文本，分别包含十六进制地址 `00000000`、`00000010`、`00000020`，去掉换行符后所有字符码都在 32 到 126 的可打印范围内。该检查还抓到了那个隐藏副作用：调用第一次 `.ToString()` 后再读同一实例的 `.Offset` 变成了 32（最后一行文本的偏移），第二次 `.ToString()` 后仍是 32 且两次字符串完全相等，同时 `.Bytes` 依然是原始 34 字节未变——所以「先读属性还是先 ToString」在这个类型上真的会改变后续读到的 `.Offset` 数值。

第五、第六行把字符串编码和原始字节输入的边界划清。`string_encodings_ascii_utf16_utf8_byte_widths=true` 实测字符串 `AB`：`-Encoding ASCII` 与省略 `-Encoding` 的默认行为都得到整数 `65,66`（默认编码就是 ASCII），`Unicode` 得到 `65,0,66,0`（`0x41` 低字节在前紧跟零字节的高字节），`BigEndianUnicode` 得到 `0,65,0,66`；对用 `[string][char]0x4E2D` 显式构造的中文字符，`UTF8` 给出 3 字节、按 `X2` 拼成大写十六进制正好是 `E4 B8 AD`，`Unicode` 给出 `45,78`（码位低字节 `0x2D` 等于十进制 45、高字节 `0x4E` 等于 78），`BigEndianUnicode` 则是 `78,45`，所有行 `.Offset` 初始都是 `UInt32` 的 0。`bytearray_input_ignores_encoding_and_empty_inputs=true` 验证 `byte[]` 输入的直通特性：传 `[byte[]](10,20,30,255)` 不改编码时得到 1 行 4 字节原样数值、`.Path` 为空；即使故意同传 `-Encoding Unicode`，输出的字节仍然是 `10,20,30,255`——因为源码里 `byte[]` 分支排在字符串编码分支之前并直接返回，根本不看编码参数。空输入方面，空 `byte[]` 与空字符串 `''` 在脚本里都返回 0 行对象而不是一行空 `.Bytes` 对象。

第七到第十行覆盖错误类型、参数冲突、通配符与清理。`char_and_string_array_input_types_rejected=true` 实测把 `[char]` 字符对象传给 `-InputObject` 会抛 `Microsoft.PowerShell.Commands.WriteErrorException`，错误标识（`FullyQualifiedErrorId`）以 `FormatHexFailureTypeNotSupported` 开头；把字符串数组 `[string[]]@('AB','CD')` 整体作为 `-InputObject` 参数传入也抛同样类型和标识的错误，而显式写成 `[string][char]0x41` 转成单元素字符串后正常得到 1 字节 65。`raw_and_encoding_conflict_with_path_parameter_sets=true` 对四组冲突调用（`-LiteralPath` 配 `-Raw`、`-Path` 配 `-Encoding`、`-InputObject` 分别配 `-Path` 或 `-LiteralPath`）全部在内部捕获到 `System.Management.Automation.ParameterBindingException`，错误标识前缀都是 `AmbiguousParameterSet`。`literalpath_brackets_vs_path_wildcard_semantics=true` 在同目录同时放置 `lit[1].bin`（内容 `7,8,9`）和 `lit1.bin`（内容 `99`）两个文件做实测：`-LiteralPath` 按字面打开方括号文件得到 `7,8,9`，而 `-Path` 把方括号里的 `1` 当字符类通配去匹配到了 `lit1.bin` 得到 `99` 且 `.Path` 指向普通文件名；单个通配 `alph*.bin` 只命中一个文件时正常返回该文件行，通配 `*.bin` 同时命中多个 `.bin` 文件时以 `-ErrorAction Stop` 触发错误标识以 `FormatHexResolvePathError` 开头的错误——模块源码明确拒绝把一次解析出的多个文件路径混在一起输出。`missing_path_errors_and_temp_subdir_cleanup=true` 验证不存在的精确字面路径在 `-ErrorAction SilentlyContinue -ErrorVariable` 下返回 0 行且错误变量捕获到 `PathNotFound` 开头的错误记录，在 `-ErrorAction Stop` 下捕获到类型为 `System.Management.Automation.ItemNotFoundException` 的异常且标识同为 `PathNotFound` 前缀；同时测试用的临时子目录在 `finally` 清理后 `Test-Path` 为 False，外层 `finally` 也会兜底清理整个临时目录。

## 常见报错与排查对照

Format-Hex 在脚本里出错常常不是「十六进制算错」，而是参数集绑错、把路径文字当文件读、编码宽度理解偏差或错误流污染日志。下面按本机实测异常类型、错误标识和数据特征给出对照排查表。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| Path 或 LiteralPath 配 Encoding 报参数集错 | Encoding 与 Raw 只属于 ByInputObject 参数集，与路径参数互斥 | 字符串编码检查改用 `-InputObject`；查文件字节时去掉 Encoding 参数 |
| 路径字符串经管道传入后字节数等于路径长度 | Path 参数无 ValueFromPipeline，字符串按值绑定到 InputObject 被当文本编码 | 改用 `Get-Item` 传 FileInfo 对象走管道，或直接显式写 `-LiteralPath` |
| 给 Path 传两个路径数组报 PathNotFound | 模块内部辅助函数参数是单字符串类型，数组被拼成一个带空格的路径字符串 | 循环逐个路径调用，或用 `Get-Item` 拿 FileInfo 集合经管道传入 |
| Char 或 string[] 输入报类型不支持 | Format-Hex 只接受 string 或 byte[] 等分支类型，Char 不匹配 string 判断 | 单字符先显式转 `[string]`；字符串数组改用管道逐元素传入而非整体传参 |
| 中文或 ASCII 字符串加 Encoding 后长度翻倍带零 | PowerShell 的 Unicode 编码指 UTF-16LE，每个 ASCII 字符都带一个零高字节 | 需要紧凑字节流时显式用 UTF8 或 ASCII；核对小端用 Unicode 大端用 BigEndianUnicode |
| 二进制 ToString 文本里出现码位 127 控制字符 | ASCII 字符列把 0x7F 原始值直接放进字符串，非打印字节并非都变成点号 | 不要裸打印任意二进制格式化串；改用 `.Bytes` 与十六进制编码做断言 |
| 读完多字节对象 Offset 发现从 0 变成 32 | 对含多行文本的 ByteCollection 调用 ToString 会推进实例自身偏移属性值 | 在 ToString 前先快照 Offset，或只依赖不被改写的 `.Bytes` 内容 |
| 通配符路径无报错却返回零行的现象 | Path 通配模式未命中匹配文件时本机实测静默返回空结果，方括号也被当通配符 | 对通配结果先检查行数大于零；已知精确文件名优先用 LiteralPath |

## Raw 整数流机制、类型分派与多文件管道进阶

进阶脚本围绕源码分支与结构化属性深挖六类组合行为：`-Raw` 在整数流与字节数组上的天壤之别、整数默认窄化的字节宽度规则与流式缓冲跨行累计、编码 ValidateSet 大小写与拒绝时机、路径字符串与 `FileInfo` 管道分派的本质差异、多文件按 `.Path` 分组偏移各自归零、数组参数失败原因，以及 `.ToString()` 和 `Out-String` 文本视图的安全用法与统一对象模式。

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Get-FlatIntString {
    param([object[]]$Rows)
    $list = @()
    foreach ($r in $Rows) {
        foreach ($b in $r.Bytes) {
            $list += [int]$b
        }
    }
    return ($list -join ',')
}

function Get-JoinedCounts {
    param([object[]]$Rows)
    $vals = @()
    foreach ($r in $Rows) {
        $vals += $r.Bytes.Count
    }
    return ($vals -join ',')
}

function Get-JoinedOffsets {
    param([object[]]$Rows)
    $vals = @()
    foreach ($r in $Rows) {
        $vals += [uint32]$r.Offset
    }
    return ($vals -join ',')
}

$dir = Join-Path $env:TEMP ('fh0909a_' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $dir -Force

try {
    $f1 = Join-Path $dir 'alpha.bin'
    $f2 = Join-Path $dir 'beta.bin'
    [System.IO.File]::WriteAllBytes($f1, [byte[]](0..33))
    [System.IO.File]::WriteAllBytes($f2, [byte[]](30..52))

    try {
        $dInts = @(48..63 | Format-Hex -ErrorAction Stop)
        $rInts = @(48..63 | Format-Hex -Raw -ErrorAction Stop)
        $expRaw = @()
        foreach ($n in 48..63) { $expRaw += $n; $expRaw += 0; $expRaw += 0; $expRaw += 0 }
        $ok1 = (
            $dInts.Count -eq 1 -and
            $dInts[0].Bytes.Count -eq 16 -and
            (Get-FlatIntString $dInts) -eq ((48..63) -join ',') -and
            $dInts[0].Path -eq ' ' -and
            $dInts[0].Offset -is [uint32] -and
            $dInts[0].Offset -eq 0 -and
            $rInts.Count -eq 4 -and
            (Get-JoinedCounts $rInts) -eq '16,16,16,16' -and
            (Get-JoinedOffsets $rInts) -eq '0,16,32,48' -and
            (Get-FlatIntString $rInts) -eq ($expRaw -join ',') -and
            $rInts[0].GetType().FullName -eq 'Microsoft.PowerShell.Commands.ByteCollection'
        )
    } catch { $ok1 = $false }

    try {
        $b4 = [byte[]](48,49,50,51)
        $ia = @(Format-Hex -InputObject $b4 -ErrorAction Stop)
        $ib = @(Format-Hex -InputObject $b4 -Raw -ErrorAction Stop)
        $sa = @(Format-Hex -InputObject ([string]'AB') -Encoding ASCII -ErrorAction Stop)
        $sb = @(Format-Hex -InputObject ([string]'AB') -Encoding ASCII -Raw -ErrorAction Stop)
        $osA = ($ia | Out-String)
        $osB = ($ib | Out-String)
        $ta = $ia[0].ToString()
        $tb = $ib[0].ToString()
        $ok2 = (
            $ia.Count -eq 1 -and
            $ib.Count -eq 1 -and
            $ib[0].GetType().FullName -eq 'Microsoft.PowerShell.Commands.ByteCollection' -and
            (Get-FlatIntString $ia) -eq '48,49,50,51' -and
            (Get-FlatIntString $ia) -eq (Get-FlatIntString $ib) -and
            $ta -eq $tb -and
            $ta.Length -eq 76 -and
            $ta.Contains('30 31 32 33') -and
            ($osA -eq $osB) -and
            (Get-FlatIntString $sa) -eq (Get-FlatIntString $sb) -and
            (Get-FlatIntString $sa) -eq '65,66'
        )
    } catch { $ok2 = $false }

    try {
        $expDef = @{ '255' = '255'; '256' = '0,1'; '300' = '44,1'; '-1' = '255,255'; '40000' = '64,156,0,0' }
        $expRawI = @{ '255' = '255,0,0,0'; '256' = '0,1,0,0'; '300' = '44,1,0,0'; '-1' = '255,255,255,255'; '40000' = '64,156,0,0' }
        $narrowOk = $true
        foreach ($key in $expDef.Keys) {
            $n = [int]$key
            $rd = @($n | Format-Hex -ErrorAction Stop)
            $rr = @($n | Format-Hex -Raw -ErrorAction Stop)
            if ((Get-FlatIntString $rd) -ne $expDef[$key] -or (Get-FlatIntString $rr) -ne $expRawI[$key]) {
                $narrowOk = $false
            }
        }
        $i64 = @(Format-Hex -InputObject ([long]1) -ErrorAction Stop)
        $ok3 = ($narrowOk -and $i64.Count -eq 1 -and (Get-FlatIntString $i64) -eq '1,0,0,0,0,0,0,0' -and $i64[0].Bytes.Count -eq 8)
    } catch { $ok3 = $false }

    try {
        $streamed = @(1..20 | Format-Hex -ErrorAction Stop)
        $bs = [byte[]](65,66,67)
        $bPipe = @($bs | Format-Hex -ErrorAction Stop)
        $bArg = @(Format-Hex -InputObject $bs -ErrorAction Stop)
        $pathAllSpace = $true
        foreach ($r in $streamed) { if ($r.Path -ne ' ') { $pathAllSpace = $false } }
        $ok4 = (
            $streamed.Count -eq 2 -and
            (Get-JoinedCounts $streamed) -eq '16,4' -and
            (Get-JoinedOffsets $streamed) -eq '0,16' -and
            $pathAllSpace -and
            (Get-FlatIntString $streamed) -eq ((1..20) -join ',') -and
            $bPipe.Count -eq 1 -and
            (Get-FlatIntString $bPipe) -eq '65,66,67' -and
            $bPipe[0].Path -eq ' ' -and
            $bArg.Count -eq 1 -and
            (Get-FlatIntString $bArg) -eq '65,66,67' -and
            $bArg[0].Path -eq ''
        )
    } catch { $ok4 = $false }

    try {
        $zhLower = @(Format-Hex -InputObject ([string][char]0x4E2D) -Encoding utf8 -ErrorAction Stop)
        $aUtf8 = @(Format-Hex -InputObject ([string]'AB') -Encoding UTF8 -ErrorAction Stop)
        $badEncType = ''
        $badEncFqid = ''
        try { $null = Format-Hex -InputObject ([string]'AB') -Encoding BOGUS -ErrorAction Stop 2>$null } catch {
            $badEncType = $_.Exception.GetType().FullName
            $badEncFqid = $_.FullyQualifiedErrorId
        }
        $ok5 = (
            (Get-FlatIntString $zhLower) -eq '228,184,173' -and
            (Get-FlatIntString $aUtf8) -eq '65,66' -and
            $badEncType -eq 'System.Management.Automation.ParameterBindingValidationException' -and
            $badEncFqid -like 'ParameterArgumentValidationError*'
        )
    } catch { $ok5 = $false }

    try {
        $pipeStr = @($f1 | Format-Hex -ErrorAction Stop)
        $asciiOfPath = (@([Text.Encoding]::ASCII.GetBytes($f1)) -join ',')
        $pipeFi = @(Get-Item -LiteralPath $f1 | Format-Hex -ErrorAction Stop)
        $argFi = @(Format-Hex -InputObject (Get-Item -LiteralPath $f1) -ErrorAction Stop)
        $ok6 = (
            $pipeStr.Count -eq 1 -and
            $pipeStr[0].Bytes.Count -eq $f1.Length -and
            $pipeStr[0].Path -eq '' -and
            (Get-FlatIntString $pipeStr) -eq $asciiOfPath -and
            $pipeFi.Count -eq 3 -and
            (Get-JoinedCounts $pipeFi) -eq '16,16,2' -and
            $pipeFi[0].Path -eq $f1 -and
            $argFi.Count -eq 3 -and
            $argFi[0].Path -eq $f1
        )
    } catch { $ok6 = $false }

    try {
        $f20 = Join-Path $dir 'twenty.bin'
        $f23 = Join-Path $dir 'twentythree.bin'
        [System.IO.File]::WriteAllBytes($f20, [byte[]](0..19))
        [System.IO.File]::WriteAllBytes($f23, [byte[]](30..52))
        $all = @((Get-Item -LiteralPath $f20, $f23) | Format-Hex -ErrorAction Stop)
        $r20 = @($all | Where-Object { $_.Path -eq $f20 })
        $r23 = @($all | Where-Object { $_.Path -eq $f23 })
        $ok7 = (
            $all.Count -eq 4 -and
            $r20.Count -eq 2 -and
            (Get-JoinedCounts $r20) -eq '16,4' -and
            (Get-JoinedOffsets $r20) -eq '0,16' -and
            (Get-FlatIntString $r20) -eq ((0..19) -join ',') -and
            $r23.Count -eq 2 -and
            (Get-JoinedCounts $r23) -eq '16,7' -and
            (Get-JoinedOffsets $r23) -eq '0,16' -and
            (Get-FlatIntString $r23) -eq ((30..52) -join ',')
        )
    } catch { $ok7 = $false }

    try {
        $pArrType = ''
        $pArrFqid = ''
        $lArrType = ''
        $lArrFqid = ''
        try { $null = Format-Hex -Path @($f1, $f2) -ErrorAction Stop 2>$null } catch {
            $pArrType = $_.Exception.GetType().FullName
            $pArrFqid = $_.FullyQualifiedErrorId
        }
        try { $null = Format-Hex -LiteralPath @($f1, $f2) -ErrorAction Stop 2>$null } catch {
            $lArrType = $_.Exception.GetType().FullName
            $lArrFqid = $_.FullyQualifiedErrorId
        }
        $ok8 = (
            $pArrType -eq 'System.Management.Automation.ItemNotFoundException' -and
            $pArrFqid -like 'PathNotFound*' -and
            $lArrType -eq 'System.Management.Automation.ItemNotFoundException' -and
            $lArrFqid -like 'PathNotFound*'
        )
    } catch { $ok8 = $false }

    try {
        $tmpDigitsRow = @(Format-Hex -InputObject ([byte[]](48,49,50,51)) -ErrorAction Stop)
        $tmpBinRow = @(Format-Hex -InputObject ([byte[]](0,65,127,255)) -ErrorAction Stop)
        $tsDigits = $tmpDigitsRow[0].ToString()
        $digitBadChars = @($tsDigits.ToCharArray() | Where-Object { [int]$_ -lt 32 -or [int]$_ -gt 126 }).Count
        $tsBin = $tmpBinRow[0].ToString()
        $binCodes = @($tsBin.ToCharArray() | ForEach-Object { [int]$_ })
        $dIntRows = @(48..63 | Format-Hex -ErrorAction Stop)
        $rIntRows = @(48..63 | Format-Hex -Raw -ErrorAction Stop)
        $osD = ($dIntRows | Out-String)
        $osR = ($rIntRows | Out-String)
        $mD = [regex]::Matches($osD, '(?m)^[0-9A-F]{8}\s').Count
        $mR = [regex]::Matches($osR, '(?m)^[0-9A-F]{8}\s').Count
        $ok9 = (
            $tsDigits.Length -eq 76 -and
            $digitBadChars -eq 0 -and
            $tsDigits.StartsWith('00000000') -and
            $tsDigits.Contains('30 31 32 33') -and
            ($binCodes -contains 127) -and
            ($binCodes -contains 46) -and
            $mD -eq 1 -and
            $mR -eq 4 -and
            $osD.Contains('30 31 32 33') -and
            $osR.Contains('30 00 00 00')
        )
    } catch { $ok9 = $false }

    try {
        $s1 = @(Format-Hex -Path $f1 -ErrorAction Stop)
        $s2 = @(Format-Hex -LiteralPath $f2 -ErrorAction Stop)
        $s3 = @(Format-Hex -InputObject ([byte[]](10,20,30)) -ErrorAction Stop)
        $s4 = @(Format-Hex -InputObject ([string]'XY') -Encoding UTF8 -ErrorAction Stop)
        $s5 = @(1..20 | Format-Hex -ErrorAction Stop)
        $s6 = @(48..63 | Format-Hex -Raw -ErrorAction Stop)
        $schemaOk = $true
        $nonEmptySources = ($s1.Count -gt 0) -and ($s2.Count -gt 0) -and ($s3.Count -gt 0) -and ($s4.Count -gt 0) -and ($s5.Count -gt 0) -and ($s6.Count -gt 0)
        $allRows = @($s1 + $s2 + $s3 + $s4 + $s5 + $s6)
        foreach ($r in $allRows) {
            $props = (@($r.psobject.Properties | ForEach-Object { $_.Name } | Sort-Object) -join ',')
            if ($r.GetType().FullName -ne 'Microsoft.PowerShell.Commands.ByteCollection' -or $props -ne 'Bytes,Offset,Path' -or -not ($r.Offset -is [uint32]) -or $r.Bytes.Count -lt 1) {
                $schemaOk = $false
            }
            foreach ($b in $r.Bytes) {
                if ([int]$b -lt 0 -or [int]$b -gt 255) { $schemaOk = $false }
            }
        }
        $ok10 = ($nonEmptySources -and $schemaOk)
    } catch { $ok10 = $false }
} finally {
    Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
}

$names = @(
    'raw_flag_changes_int_pipeline_to_four_byte_le',
    'raw_no_effect_on_bytearray_or_string_input',
    'int_narrowing_ranges_and_int64_le_bytes',
    'streamed_ints_and_byte_pipeline_chunking',
    'encoding_cases_and_invalid_encoding_validation',
    'piped_path_string_is_text_vs_fileinfo_reads_file',
    'filesysteminfo_pipeline_per_file_rows_and_offsets',
    'path_and_literalpath_array_arguments_fail_binding',
    'tostring_hex_layout_and_del_char_safety_checks',
    'bytecollection_schema_consistent_across_all_sources'
)
$vals = @($ok1, $ok2, $ok3, $ok4, $ok5, $ok6, $ok7, $ok8, $ok9, $ok10)
$allPass = ($vals.Count -eq 10)
for ($i = 0; $i -lt $vals.Count; $i++) {
    if (-not ($vals[$i] -is [bool] -and $vals[$i] -eq $true)) { $allPass = $false }
}
if (-not $allPass) {
    for ($i = 0; $i -lt $vals.Count; $i++) {
        Write-Output ($names[$i] + '=' + [string]$vals[$i])
    }
    exit 1
}
foreach ($n in $names) {
    Write-Output ($n + '=true')
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
raw_flag_changes_int_pipeline_to_four_byte_le=true
raw_no_effect_on_bytearray_or_string_input=true
int_narrowing_ranges_and_int64_le_bytes=true
streamed_ints_and_byte_pipeline_chunking=true
encoding_cases_and_invalid_encoding_validation=true
piped_path_string_is_text_vs_fileinfo_reads_file=true
filesysteminfo_pipeline_per_file_rows_and_offsets=true
path_and_literalpath_array_arguments_fail_binding=true
tostring_hex_layout_and_del_char_safety_checks=true
bytecollection_schema_consistent_across_all_sources=true
```

前两行直接颠覆很多人对 `-Raw` 的直觉。`raw_flag_changes_int_pipeline_to_four_byte_le=true` 把整数序列 `48..63`（十六进制正好是字符 0 到 ? 的码位）分别用默认管道和加 `-Raw` 送入 `Format-Hex`：默认模式返回 1 行、`.Bytes.Count` 为 16、扁平字节值正好是 `48..63`、`.Path` 是单个空格字符 `' '`、`.Offset` 为 `UInt32` 的 0；加上 `-Raw` 后变成 4 行、`.Bytes.Count` 依次是 `16,16,16,16`、`.Offset` 依次是 `0,16,32,48`、总字节数 64 且前 8 个字节严格按 `48,0,0,0,49,0,0,0` 排列——每个 `int` 被 `[BitConverter]::GetBytes` 写成 4 字节小端，行对象类型仍然是 `ByteCollection`。`raw_no_effect_on_bytearray_or_string_input=true` 则证明 `-Raw` 对其他输入是「假开关」：对 `[byte[]](48,49,50,51)` 传不传 `-Raw`，返回都是 1 个 `ByteCollection`、字节拼回都是 `48,49,50,51`，两个对象的 `.ToString()` 结果完全相等、长度都是 76 且包含 `'30 31 32 33'` 这段十六进制文本，连 `Out-String` 的字符串都逐字相等；对字符串 `'AB'` 配 ASCII 加不加 `-Raw` 字节也都是 `65,66`。原因是本机模块脚本里 `$Raw` 判断只写在 `elseif($InputObject -is [int])` 分支内部，`byte[]` 和 `string` 分支根本不读取它——如果你之前给字节数组加 `-Raw` 以为切换了显示模式，其实它什么都没改。

第三、第四行把输入类型分派与流式缓冲规则讲透。`int_narrowing_ranges_and_int64_le_bytes=true` 用一张期望值表实测五个整数：255 默认给单字节 `255`，而 256 默认给两字节小端 `0,1`（窄化判断是先看能不能转 `byte`、不能再看能不能转 `int16`），300 给 `44,1`，`-1` 给有符号 16 位的 `255,255`，40000 超出 int16 后落到 4 字节 `64,156,0,0`；这五个值加 `-Raw` 后则全部统一成 4 字节小端（例如 `-1` 变成四个 255，`256` 变成 `0,1,0,0`）。同一检查还验证 `-InputObject ([long]1)` 走 `int64` 分支返回 1 行 8 字节小端 `1,0,0,0,0,0,0,0`。`streamed_ints_and_byte_pipeline_chunking=true` 展示流式累积：`1..20` 二十个整数经管道进入时先攒满 16 字节在 `process` 阶段发出第 0 行，剩余 4 字节留到 `end` 块用当前偏移 16 发出第 2 行，因此得到 2 行、计数 `16,4`、偏移 `0,16`、所有行 `.Path` 都等于单个空格 `' '`，拼回的字节精确等于 `1..20`。更有意思的是同一个 `[byte[]](65,66,67)` 变量：用管道 `$bs | Format-Hex` 传入时 PowerShell 会把数组枚举成三个标量 `[byte]` 逐个进入 `byte` 流式分支，最后输出 1 行 `65,66,67` 且 `.Path` 是 `' '`；而用参数 `Format-Hex -InputObject $bs` 整体传入时直接命中 `byte[]` 分支，输出 1 行同样字节但 `.Path` 是空字符串——数据来源相同，仅仅传参方式不同就走进了不同的代码路径和 `.Path` 标记。

第五、第六行检查编码参数校验与最危险的「路径字符串管道」陷阱。`encoding_cases_and_invalid_encoding_validation=true` 验证 `-Encoding utf8` 小写同样被接受并产出 `E4 B8 AD` 对应的十进制 `228,184,173`（ValidateSet 校验不区分大小写），字符串 `'AB'` 用 `UTF8` 编码得到的就是 `65,66` 两个字符字节而没有任何 UTF-8 BOM 前缀；传入非法编码名 `BOGUS` 时根本进不到 `process` 块，而是在参数绑定阶段抛 `System.Management.Automation.ParameterBindingValidationException`，`FullyQualifiedErrorId` 以 `ParameterArgumentValidationError` 开头。`piped_path_string_is_text_vs_fileinfo_reads_file=true` 用一个 34 字节文件做了三组对照：把文件路径字符串 `$f1` 直接用 `$f1 | Format-Hex` 管道传入，得到 1 行对象，`.Bytes.Count` 等于 `$f1.Length` 这个路径字符串的字符数（本机临时路径为 65 个字符），扁平字节逐一等于 `[Text.Encoding]::ASCII.GetBytes($f1)`——也就是路径文字本身的 ASCII 编码，`.Path` 为空；而改用 `Get-Item -LiteralPath $f1 | Format-Hex` 把 `FileInfo` 对象喂进管道时，命中 `FileSystemInfo` 专门分支去读真实文件内容，得到 3 行、计数 `16,16,2` 且 `.Path` 等于文件路径；直接把 `FileInfo` 传给 `-InputObject` 参数同样按文件内容读出 3 行。这就是为什么写批处理脚本绝不能把文件路径字符串随手用管道丢给 `Format-Hex`。

第七、第八行给出批量多文件的正确姿势与数组参数失败机制。`filesysteminfo_pipeline_per_file_rows_and_offsets=true` 准备 20 字节（`0..19`）和 23 字节（`30..52`）两个文件，用 `(Get-Item -LiteralPath $f20, $f23) | Format-Hex` 一次管道传入：总共返回 4 个 `ByteCollection` 对象；按 `.Path` 过滤属于第一个文件的行有 2 行、字节计数 `16,4`、偏移 `0,16`、内容精确还原 `0..19`；属于第二个文件的行也是 2 行、计数 `16,7`、偏移 `0,16`、内容精确还原 `30..52`。两个文件的 `.Offset` 各自从 0 重新开始而不是全局连续累加，所以批量后处理必须按 `.Path` 分组而不能把所有行混在一起重排。`path_and_literalpath_array_arguments_fail_binding=true` 则实测把 `@($f1, $f2)` 分别传给 `-Path` 和 `-LiteralPath`（均带 `-ErrorAction Stop` 并在内部捕获）时，两者都抛 `System.Management.Automation.ItemNotFoundException` 且错误标识以 `PathNotFound` 开头——源码里 `ProcessFileContent` 辅助函数的参数声明是 `[string]$filePath`，外部 `string[]` 数组传进这个函数时被 PowerShell 转成空格连接的单个长字符串，`Resolve-Path` 自然找不到这个文件名。

最后两行收口文本视图的安全边界与跨来源统一模式。`tostring_hex_layout_and_del_char_safety_checks=true` 在纯可打印数字字节上验证单行 `.ToString()` 长度 76、字符码全在 32 到 126、以 `00000000` 开头并包含 `30 31 32 33`；随后对包含 `0`、`65`、`127`、`255` 的字节数组（脚本绝不把这个字符串打印到 stdout）检查其字符码数组：既含有整数 `127` 也含有代表点号的 `46`，直接证实二进制 ASCII 字符列里会原样保留 `0x7F` 字符。该检查还只用正则和 `.Contains` 检查整数管道默认与 `-Raw` 的 `Out-String` 结果：匹配 `^[0-9A-F]{8}` 地址列的行数默认是 1、`-Raw` 是 4，默认文本含 `30 31 32 33` 而 `-Raw` 含 `30 00 00 00`——本机探针里 `Out-String` 还观察到过非 ASCII 字符码，所以脚本只做模式判断而从不把 `Out-String` 原文打到输出里。`bytecollection_schema_consistent_across_all_sources=true` 作为总检查，收集来自 `-Path`、`-LiteralPath`、`-InputObject` 字节数组、`-InputObject` UTF-8 字符串、普通整数管道、`-Raw` 整数管道六种来源的非空行集，对每一行统一断言类型全名是 `ByteCollection`、属性名排序精确为 `Bytes,Offset,Path`、`.Offset` 为 `[uint32]`、`.Bytes.Count` 至少为 1 且每个字节值都在 0 到 255 之间——六路来源全部通过，说明只要绕过字符串视图直接操作属性，所有分支产出的对象模型是一致的。

## 注意事项与适用边界

- 本文结论基于 Windows PowerShell 5.1.26100.10248 脚本模块实测；PowerShell 7 的 Format-Hex 实现与编码默认值可能不同，跨大版本不要照搬源码细节。
- 本文示例里的整数编码如 228、184、173 或 65、0 只代表字节值本身，不包含任何控制台编码假设；把非 ASCII 字节直接转成控制台字符串打印容易受系统代码页影响变成乱码或问号，脚本断言优先比较数值或 X2 十六进制。
- `.Path` 来自模块解析后的提供程序路径；本机传规范化绝对路径时与之精确相等，相对路径或符号链接场景建议改比 `.Bytes` 序列或哈希。
- 验证预期报错要在内部用 `try/catch` 配合 `-ErrorAction Stop` 或 `-ErrorVariable` 并加 `2>$null`，避免模块内部非终止错误把本地化文本写进 stderr。
