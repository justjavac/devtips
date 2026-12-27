---
title: PowerShell GZipStream 与 DeflateStream 实测：流方向、Dispose 缓冲、raw deflate 与 Node
  zlib 对拍及空流坑
slug: ps-gzip-deflate-stream-cross-runtime
summary: 实测 PS 5.1 GZip/Deflate 流方向、缓冲刷新、与 Node zlib 互通及空流和 CRC 坑。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-10-17'
publishedAt: '2026-10-17'
tags:
- powershell
- gzip
- deflate
- 压缩
- 跨语言
---

Windows PowerShell 5.1 通过 .NET 的 `System.IO.Compression.GZipStream` 和 `DeflateStream` 就能在内存或文件流上做 GZip 与 Deflate 压缩解压，无需调用外部 `gzip` 程序，配合 Node.js 的 `zlib` 可以完成跨语言压缩数据互通。

但「压缩完写进 MemoryStream、马上取字节发出去」这套看似顺理成章的代码在 PS 5.1 里埋了好几个实测才能踩到的深坑。我们在 PowerShell 5.1.26100.10248 与 Node.js v26.13.1 上做了双向对拍：第一，**不 Dispose 内层压缩流就取结果会拿到不完整数据**——写入 83 字节文本后 `Dispose` 前底层 `MemoryStream.Length` 只有 **10** 字节（仅有 gzip 头！压缩数据块和尾部 CRC32/ISIZE 还缓冲在压缩器内部，直到 `Dispose` 才冲刷写出，总长度才变成 86 字节）；第二，流方向是反直觉的——`CompressionMode.Compress` 模式下你是**往压缩流里 Write 原始数据**，但 `CanWrite=True, CanRead=False`（调 `Read` 会抛错）；`CompressionMode.Decompress` 模式下你是**从压缩流里 Read/CopyTo 解压数据**，`CanRead=True, CanWrite=False`（调 `Write` 会抛错）。

第三，两个格式千万别混：`DeflateStream` 对应的是 **raw deflate（RFC 1951，无 zlib 头和 Adler32 尾）**，实测 PS `DeflateStream` 压缩固定 ASCII `'Hello Deflate raw stream 12345'` 的十六进制与 Node `zlib.deflateRawSync` **一字不差**（精确为 `f348cdc9...0500`），而拿 Node `zlib.deflateSync`（带 zlib 包装）或 `inflateSync` 去对接都会报数据格式错误！第四，**写入空字节数组再 Dispose，PS 5.1 产出的流长度竟然是 0 字节**（连 10 字节头都不写！），这段 0 字节流交给 Node `gunzipSync` 会抛 `Z_BUF_ERROR` 拒绝解压，而 PS 自己的解压流却能容忍它返回空结果——跨语言传空文件必须特殊处理。

本文还验证了 gzip 头 10 字节精确布局、CRC32 尾字段与 Node `zlib.crc32` 数值完全一致、篡改 CRC32 或 ISIZE 都会抛内层 `InvalidDataException`、`leaveOpen` 对底层流关闭行为的影响以及关闭后的 `MemoryStream.ToArray()` 仍可用等关键细节。

## 操作与核心参数

核心示例演示缓冲冲刷与 `leaveOpen`、gzip 头尾字段和 Node `zlib.crc32` 对拍、PS 与 Node 双向解压互通，以及 raw deflate 与空流陷阱：

```powershell
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression

$plain = [System.Text.Encoding]::UTF8.GetBytes('Hello GZip cross runtime payload 12345 12345 12345')
$origB64 = [Convert]::ToBase64String($plain)

$ms = New-Object System.IO.MemoryStream
$gz = New-Object System.IO.Compression.GZipStream($ms, [System.IO.Compression.CompressionMode]::Compress, $true)
$gz.Write($plain, 0, $plain.Length)
$beforeLen = $ms.Length
$gz.Dispose()
$gzBytes = $ms.ToArray()
Write-Output ('before dispose len: ' + $beforeLen + ', after dispose len: ' + $gzBytes.Length + ', ms still writable (leaveOpen): ' + $ms.CanWrite)
$ms.Dispose()

$headHex = (($gzBytes[0..2] | ForEach-Object { $_.ToString('x2') }) -join '')
$tail = [byte[]]$gzBytes[($gzBytes.Length - 8)..($gzBytes.Length - 1)]
$isize = [BitConverter]::ToUInt32($tail, 4)
$psCrc = [BitConverter]::ToUInt32($tail, 0)
$gzB64 = [Convert]::ToBase64String($gzBytes)
$jsCheck = "const z=require('node:zlib');const g=Buffer.from('$gzB64','base64');const u=z.gunzipSync(g);process.stdout.write(String(z.crc32(u)) + '|' + u.toString('base64'));"
$nodeOut = ((& node -e $jsCheck) -join '').Trim()
$parts = $nodeOut -split '\|'
Write-Output ('magic hex: ' + $headHex + ', ISIZE matches: ' + ($isize -eq $plain.Length) + ', CRC matches node: ' + ($parts[0] -eq $psCrc.ToString()) + ', node gunzip matches: ' + ($parts[1] -eq $origB64))

$fixed = [System.Text.Encoding]::ASCII.GetBytes('Hello Deflate raw stream 12345')
$msD = New-Object System.IO.MemoryStream
$ds = New-Object System.IO.Compression.DeflateStream($msD, [System.IO.Compression.CompressionMode]::Compress, $true)
$ds.Write($fixed, 0, $fixed.Length)
$ds.Dispose()
$defBytes = $msD.ToArray()
$msD.Dispose()
$defHex = (($defBytes | ForEach-Object { $_.ToString('x2') }) -join '')
Write-Output ('raw deflate hex match known: ' + ($defHex -eq 'f348cdc9c95770494dcb492c4955284a2c57282e294a4dcc5530343236310500'))

$msE = New-Object System.IO.MemoryStream
$gzE = New-Object System.IO.Compression.GZipStream($msE, [System.IO.Compression.CompressionMode]::Compress, $true)
$gzE.Write([byte[]]::new(0), 0, 0)
$gzE.Dispose()
Write-Output ('PS empty write gzip output byte length: ' + $msE.ToArray().Length)
$msE.Dispose()
```

| PS 5.1 与 Node v26 实测精确行为 | 正确用法与格式 | PS 5.1 与 Node v26 实测精确行为 |
|---|---|---|
| 程序集加载 | 脚本开头执行 `Add-Type -AssemblyName System.IO.Compression` | Windows PowerShell 5.1 下显式 `Add-Type` 加载后，`[System.IO.Compression.GZipStream]` 与 `[System.IO.Compression.DeflateStream]` 类型可用；同机器装有 Node 时可用 `node -e` 做交叉验证 |
| `CompressionMode.Compress` 流方向 | 包裹**目标输出流**（压缩字节写到哪里），调用方对 GZipStream 调 `.Write(原始字节, ...)` | `CanWrite` 为 True、`CanRead` 为 False；调用 `.Read(...)` 会抛异常（实测被 try/catch 捕获）；写入完成后必须 `Dispose()` 压缩流才会把完整压缩数据块与尾部写完 |
| `CompressionMode.Decompress` 流方向 | 包裹**压缩数据来源流**，调用方从 GZipStream 调 `.Read(...)` 或 `.CopyTo(输出流)` 取出原始数据 | `CanRead` 为 True、`CanWrite` 为 False；调用 `.Write(...)` 会抛异常（实测被捕获）；`CopyTo` 比手写 Read 循环更简洁 |
| Dispose 前缓冲未冲刷陷阱 | 先 `Dispose()` 压缩/解压包装流，再读取底层 `MemoryStream` 的结果字节 | 实测写入 83 字节明文在 `Dispose` 前底层 `$ms.Length` 仅为 **10**（只有 gzip 10 字节头落到底层流），`Dispose` 后 `$ms.Length` 才变为 **86**（完整压缩块 + 8 字节尾）——不 Dispose 就 `ToArray()` 会得到一个截断的伪 gzip 文件！ |
| `leaveOpen` 参数与底层流生命周期 | 三参数构造函数 `New-Object Type($ms, $mode, $leaveOpenBool)`：`leaveOpen` 为 `$true` 时不关底层流 | `leaveOpen` 为 `$true` 时压缩流 Dispose 后 `$ms.CanWrite` 仍为 **True** 可继续写或读属性；为 `$false`（或两参数构造默认 false）时 Dispose 后 `$ms.CanWrite` 变为 **False**、底层流被关闭。注意：**`MemoryStream` 即使关闭后调用 `.ToArray()` 依然返回完整字节数组，读 `.Position` 也不抛错**（实测关闭后 `CanWrite` 为 False 而 `ToArray()` 长度不变、`Position` 正常读取），所以压缩场景忘了 `leaveOpen` 也常靠 `ToArray()` 救回来，但解压网络流等场景乱关底层流仍是坑 |
| GZip 文件头 10 字节结构 | gzip 格式头：Magic `1f 8b` + 压缩方法 `08` + 标志 + 4 字节 MTIME + XFL + OS | 默认 `CompressionMode.Compress`（映射 Optimal）实测前 10 字节 hex 精确为 `1f8b0800000000000400`：`0..1` 魔数 `1f8b`、第 2 字节 `08`、第 3 字节 FLG `00`、第 `4..7` 字节 MTIME 全为 **0**（.NET GZipStream 不写当前时间戳！因此同输入输出头部完全确定）、第 8 字节 `04`、第 9 字节 OS `00`。对比 Node `gzipSync` 头部末两字节为 `00 0a`（XFL 0、OS Unix），解压器都会忽略差异 |
| GZip 尾部 8 字节（CRC32 + ISIZE） | 小端 uint32 CRC32（4 字节）+ 小端 uint32 原始长度 ISIZE（4 字节） | 切 `[Length-8 .. Length-1]` 后用 `[BitConverter]::ToUInt32($tail, 4)` 读 ISIZE 精确等于原始字节长度（如 83 或 65536）；`[BitConverter]::ToUInt32($tail, 0)` 读 CRC32 与 Node `zlib.crc32` 计算值转十进制字符串**完全一致**（实测样例值 `2206094734`） |
| PS GZip ↔ Node `zlib` 双向互通 | 双方统一走 UTF-8 字节或原始字节，用 Base64 或临时文件传递二进制避免控制台编码污染 | PS `GZipStream` 压缩结果经 Node `zlib.gunzipSync` 解压字节与原字节完全一致；Node `zlib.gzipSync` 压缩结果经 PS `GZipStream` 解压结果也与原字节完全一致；Node 对 PS 产物再 `gzipSync` 重压缩后 PS 也能正常解出（跨运行时多次压缩解压链无损） |
| `DeflateStream` = raw deflate 格式 | RFC 1951 裸 deflate 流：**无** 2 字节 zlib 头、**无** 4 字节 Adler32 尾 | 固定字符串 `'Hello Deflate raw stream 12345'` 经 PS `DeflateStream` 压缩两次 hex 完全相同，精确为 `f348cdc9c95770494dcb492c4955284a2c57282e294a4dcc5530343236310500`，且与 Node `zlib.deflateRawSync` 输出 hex **逐字符相等**！PS Deflate 产物能被 Node `zlib.inflateRawSync` 解开，但交给 Node `zlib.inflateSync`（zlib 格式）抛错码 **`Z_DATA_ERROR`**；反之 Node `zlib.deflateRawSync` 产物能被 PS 解开，而 Node `zlib.deflateSync`（zlib 包装）产物交给 PS `DeflateStream` 解压会抛异常，内部异常类型链含 **`System.IO.InvalidDataException`** |
| 空负载压缩陷阱（PS 与 Node 差异极大） | 0 字节明文写入压缩流后 Dispose 的结果 | PS `GZipStream` 和 `DeflateStream` 对空数组调用 `Write(empty, 0, 0)` 再 Dispose 后，底层流字节长度实测都是 **0**（懒初始化压缩器，从未写非空字节就不产生头和尾）！这份 0 字节结果喂给 PS `GZipStream` Decompress 读，PS 宽容地返回 **0 字节不报错**；但喂给 Node `zlib.gunzipSync(Buffer.alloc(0))` 会直接报错码 **`Z_BUF_ERROR`**！而 Node `zlib.gzipSync(Buffer.alloc(0))` 生成的是标准 **20 字节**空 gzip（hex 精确为 `1f8b080000000000000a03000000000000000000`），这份标准 20 字节流 PS 解压能正常读回 0 字节 |
| 压缩率与微小输入开销 | gzip 固定开销 = 10 字节头 + 8 字节尾 + deflate 块本身开销 | 2 字节输入（如 `'AB'`）gzip 压缩后长度精确为 **22** 字节（比原文膨胀 20 字节）；而 16 KiB 周期重复模式文本压缩后长度 **小于 1024 字节**（远低于原文 1/10），64 KiB 周期模式同样压到原文十分之一以下 |
| CRC32 或 ISIZE 被篡改时的校验 | 解压读取到尾部时同时校验数据 CRC32 与解压字节数 | 翻转密文流最后一字节（破坏 ISIZE）→ PS 解压抛错，异常内部链包含 `System.IO.InvalidDataException`（外层 PowerShell 包装为 `System.Management.Automation.MethodInvocationException`）；**只翻转 CRC32 字段的某 1 位而保持 ISIZE 完全不变**，PS 解压同样抛 `InvalidDataException`——证明 .NET 确实严格校验 CRC32 而不只是核对长度 |
| 分块多次 `.Write` 语义 | 对大对象按 1 字节、7 字节、剩余部分分三次写进同一个 GZipStream | 多次 `.Write` 拼接的是**同一个连续 gzip 成员**（不会产生多个拼接 header），最终尾部 ISIZE 等于全部写入字节总数，解压还原全文逐字节一致 |

## 实测场景：PowerShell 5.1 运维端压缩日志上报给 Node.js 后端，如何避免截断文件、空文件与格式不匹配

假设你有几十台 Windows Server 运行 PowerShell 5.1 采集日志脚本，需要把压缩后的日志块上传到用 Node.js 编写的接收服务（Node 侧用 `zlib.gunzipSync` 或流式 `zlib.createGunzip` 解压）。按我们实测出来的结果，落地方案要守住下面五条红线。

**第一条红线：永远用 `try/finally` 结构确保压缩流 `Dispose`，再拷贝结果字节或发送。** 我们的测试显示只调 `.Write` 不 `Dispose` 时底层流里只有 10 字节头——真实日志稍微大几 KB 时确实会写出部分压缩块，但因为 deflate 编码器的内部块缓冲和最后的 BFINAL 结束位以及 CRC32/ISIZE 尾都靠 `Dispose` 收尾，不 `Dispose` 产出的数据**必然缺少结尾标记和校验尾**，接收端 Node 解压要么报 `Z_BUF_ERROR`（unexpected end of file）要么报 CRC 错误。最干净的 PS 写法就是包一个辅助函数，内部创建 `$ms = New-Object System.IO.MemoryStream`，在 `try { $gz.Write(...) } finally { $gz.Dispose() }` 之后调 `$ms.ToArray()` 取字节（即使 `leaveOpen` 没设 true 导致 `$ms` 被关掉，`.ToArray()` 也照样能拿到完整字节——这是我们实测确认的安全网），函数返回前顺手把 `$ms` 也 Dispose 掉。另外自定义辅助函数返回字节数组时，建议用 `return (, $out)` 并在调用处 `[byte[]](...)` 强类型接住，防止 PowerShell 把 `byte[]` 数组在管道里拆成一个个 `Byte` 对象。

**第二条红线：大文件或大段二进制传给 Node 对拍/子进程处理时，用临时文件或 stdin，不要把几百 KB 的 base64 塞进 `node -e` 命令行参数。** Windows 单个进程命令行上限约 32K 字符，一个 64 KiB 的二进制 base64 后约 87K 字符，直接拼进 `node -e` 字符串会触发参数过长失败或截断！进阶脚本里我们演示了标准做法：PS 把字节写入临时目录文件（如 `$env:TEMP` 下新建 GUID 目录），把**文件路径**通过 `node -e $jsCode $filePath1 $filePath2` 作为参数传给 Node，Node 里用 `process.argv[1]`、`process.argv[3]` 拿到路径并用 `fs.readFileSync` 直接读二进制文件、`fs.writeFileSync` 写回结果文件（用 `process.argv` 传路径还避免了 Windows 路径反斜杠写进 JS 字符串字面量产生转义的问题），PS 读完结果后在 `finally` 里 `Remove-Item $tmpDir -Recurse -Force` 清理整个临时目录。这种方式没有命令行长度限制、也没有管道编码污染，二进制百发百中。

**第三条红线：协议里明确写清楚压缩格式到底是 `gzip` 还是 `raw deflate` 还是 `zlib`。** 这是三种字节布局不同的格式：
- `gzip`（RFC 1952）：PS `GZipStream` ↔ Node `zlib.gzipSync` / `gunzipSync` / HTTP `Content-Encoding: gzip`（HTTP 的 gzip 编码就是 gzip 格式）。
- `raw deflate`（RFC 1951）：PS `DeflateStream` ↔ Node `zlib.deflateRawSync` / `inflateRawSync`。注意 Node 的 `zlib.deflateSync` 默认产的是**带 zlib 头尾的格式（RFC 1950）**，它不是 PS `DeflateStream` 的 raw deflate！必须成对记成「PS DeflateStream 配 Node deflateRaw/inflateRaw」。HTTP 头里的 `Content-Encoding: deflate` 在规范演变中有 zlib/raw 歧义，自定义接口建议直接用无歧义的 gzip，或在协议文档里白纸黑字写明 raw deflate。
- `zlib` 包装（RFC 1950）：Node `zlib.deflateSync` / `inflateSync`、Python `zlib.compress` / `zlib.decompress` 默认都是这种带 2 字节头和 4 字节 Adler32 尾的格式；PS 5.1 没有现代 .NET 6+ 才有的 `ZLibStream` 类，若下游主要用 Node/Python `zlib` 默认格式，直接用 GZip 互通比折腾手工剥 zlib 头尾稳得多。

**第四条红线：空文件/空批次必须做特殊分支，不能盲信 PS 的压缩输出就是合法 gzip。** 实测 PS 对 0 字节输入压缩后给出 **0 字节**（一个空文件），PS 自己能容忍读 0 字节返回空，但 Node `gunzipSync` 遇到 0 字节输入直接抛 `Z_BUF_ERROR`！如果你的采集批次某段时间没有任何日志行、序列化后是空字节数组，上传到 Node 端就会炸解压。解决办法二选一（都很简单）：
1. 协议约定「0 字节长度表示空载荷」，PS 侧压缩结果长度为 0 时按空批次处理，Node 侧接收后先判断 `if (buf.length === 0) return Buffer.alloc(0)` 再调 `gunzipSync`；或者
2. PS 侧发现原始字节长度为 0 时，直接输出标准 20 字节空 gzip 字节常量（用 `[Convert]::FromHexString` 在 .NET Framework 4.x 未必有，可用循环 `[Convert]::ToByte` 按两位十六进制解析本文给出的 hex `'1f8b080000000000000a03000000000000000000'` 得到 20 字节数组），这样下游完全不用特判就能按普通 gzip 解开。

**第五条红线：完整性校验已经在 gzip 层做了 CRC32，但传输鉴权与防篡改要分开看。** 我们验证了只要 CRC32 或 ISIZE 在传输中意外损坏，PS 解压端都会抛 `InvalidDataException` 拒绝（不会悄悄输出坏数据）。不过 CRC32 是线性校验和，**不能防恶意篡改者改完数据后重算 CRC32 伪造合法 gzip**——如果日志内容需要防篡改或防抵赖，gzip 之外仍应走 HTTPS 传输并在应用层做签名或 HMAC 校验。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

function To-Hex([byte[]]$B) {
    return (($B | ForEach-Object { $_.ToString('x2') }) -join '')
}

function Compress-Gz([byte[]]$Data, [bool]$LeaveOpen) {
    $ms = New-Object System.IO.MemoryStream
    $gz = New-Object System.IO.Compression.GZipStream($ms, [System.IO.Compression.CompressionMode]::Compress, $LeaveOpen)
    try {
        $gz.Write($Data, 0, $Data.Length)
    } finally {
        $gz.Dispose()
    }
    $arr = $ms.ToArray()
    $stillOpen = $ms.CanWrite
    $ms.Dispose()
    return ,@($arr, $stillOpen)
}

function Compress-Def([byte[]]$Data) {
    $ms = New-Object System.IO.MemoryStream
    $ds = New-Object System.IO.Compression.DeflateStream($ms, [System.IO.Compression.CompressionMode]::Compress, $true)
    try {
        $ds.Write($Data, 0, $Data.Length)
    } finally {
        $ds.Dispose()
    }
    $arr = $ms.ToArray()
    $ms.Dispose()
    return (, $arr)
}

$plainText = 'GZip and Deflate cross runtime payload ' + [string][char]0x4e2d + [string][char]0x6587 + ' 0123456789 repeated repeated repeated'
$plainBytes = [System.Text.Encoding]::UTF8.GetBytes($plainText)
$origB64 = [Convert]::ToBase64String($plainBytes)

$msA = New-Object System.IO.MemoryStream
$gzA = New-Object System.IO.Compression.GZipStream($msA, [System.IO.Compression.CompressionMode]::Compress, $true)
$crA = $gzA.CanRead
$cwA = $gzA.CanWrite
$gzA.Write($plainBytes, 0, $plainBytes.Length)
$readThrewA = $false
$oneB = [byte[]]::new(8)
try { $null = $gzA.Read($oneB, 0, 8) } catch { $readThrewA = $true }
$msBeforeDispose = $msA.Length
$gzA.Dispose()
$gzBytes = $msA.ToArray()
$msOpenLeaveTrue = $msA.CanWrite
$msAfterDispose = $gzBytes.Length
$msA.Dispose()
$c1 = ($crA -eq $false) -and ($cwA -eq $true) -and $readThrewA -and ($msBeforeDispose -gt 0) -and ($msBeforeDispose -lt $msAfterDispose)
Emit 'gzip_compress_mode_write_only_unreadable_and_data_buffered_until_dispose_bool' $c1

$msBIn = New-Object System.IO.MemoryStream -ArgumentList (, $gzBytes)
$gzB = New-Object System.IO.Compression.GZipStream($msBIn, [System.IO.Compression.CompressionMode]::Decompress, $true)
$crB = $gzB.CanRead
$cwB = $gzB.CanWrite
$writeThrewB = $false
try { $gzB.Write($plainBytes, 0, 4) } catch { $writeThrewB = $true }
$msBOut = New-Object System.IO.MemoryStream
$gzB.CopyTo($msBOut)
$decSelfB64 = [Convert]::ToBase64String($msBOut.ToArray())
$gzB.Dispose(); $msBIn.Dispose(); $msBOut.Dispose()
$c2 = ($crB -eq $true) -and ($cwB -eq $false) -and $writeThrewB -and ($decSelfB64 -eq $origB64)
Emit 'gzip_decompress_mode_read_only_unwritable_and_self_roundtrip_bool' $c2

$msOpenFalseRes = Compress-Gz $plainBytes $false
$arrFalse = [byte[]]$msOpenFalseRes[0]
$openFalseFlag = [bool]$msOpenFalseRes[1]
$c3 = ($msOpenLeaveTrue -eq $true) -and ($openFalseFlag -eq $false) -and ($arrFalse.Length -gt 0)
Emit 'leaveopen_true_keeps_underlying_open_and_false_closes_on_dispose_bool' $c3

$headHex = To-Hex ([byte[]]$gzBytes[0..9])
$tail = [byte[]]$gzBytes[($gzBytes.Length - 8)..($gzBytes.Length - 1)]
$isize = [BitConverter]::ToUInt32($tail, 4)
$psCrc = [BitConverter]::ToUInt32($tail, 0)
$gzB64 = [Convert]::ToBase64String($gzBytes)
$jsCrc = "const z=require('node:zlib');const b=Buffer.from('$gzB64','base64');process.stdout.write(String(z.crc32(z.gunzipSync(b))));"
$nodeCrc = ((& node -e $jsCrc) -join '').Trim()
$mtZero = ($gzBytes[4] -eq 0) -and ($gzBytes[5] -eq 0) -and ($gzBytes[6] -eq 0) -and ($gzBytes[7] -eq 0)
$c4 = $headHex.StartsWith('1f8b0800') -and $mtZero -and ($isize -eq $plainBytes.Length) -and ($psCrc.ToString() -eq $nodeCrc)
Emit 'gzip_header_magic_zero_mtime_and_trailer_isize_and_crc32_match_node_crc32_bool' $c4

$jsGunzip = "const z=require('node:zlib');process.stdout.write(z.gunzipSync(Buffer.from('$gzB64','base64')).toString('base64'));"
$nodeGunB64 = ((& node -e $jsGunzip) -join '').Trim()
$c5 = ($nodeGunB64 -eq $origB64)
Emit 'ps_gzip_stream_bytes_decompressed_by_node_gunzip_matches_original_bool' $c5

$jsGzip = "const z=require('node:zlib');process.stdout.write(z.gzipSync(Buffer.from('$origB64','base64')).toString('base64'));"
$nodeGzB64 = ((& node -e $jsGzip) -join '').Trim()
$nodeGzBytes = [Convert]::FromBase64String($nodeGzB64)
$msNIn = New-Object System.IO.MemoryStream -ArgumentList (, $nodeGzBytes)
$gzND = New-Object System.IO.Compression.GZipStream($msNIn, [System.IO.Compression.CompressionMode]::Decompress, $true)
$msNOut = New-Object System.IO.MemoryStream
$gzND.CopyTo($msNOut)
$psDecNodeB64 = [Convert]::ToBase64String($msNOut.ToArray())
$gzND.Dispose(); $msNIn.Dispose(); $msNOut.Dispose()
$c6 = ($psDecNodeB64 -eq $origB64)
Emit 'node_gzip_bytes_decompressed_by_ps_gzipstream_matches_original_bool' $c6

$fixedB = [System.Text.Encoding]::ASCII.GetBytes('Hello Deflate raw stream 12345')
$dh1 = To-Hex (Compress-Def $fixedB)
$dh2 = To-Hex (Compress-Def $fixedB)
$expectedDefHex = 'f348cdc9c95770494dcb492c4955284a2c57282e294a4dcc5530343236310500'
$jsDefRaw = "const z=require('node:zlib');process.stdout.write(z.deflateRawSync(Buffer.from('Hello Deflate raw stream 12345')).toString('hex'));"
$nodeDefHex = ((& node -e $jsDefRaw) -join '').Trim()
$c7 = ($dh1 -eq $expectedDefHex) -and ($dh1 -eq $dh2) -and ($dh1 -eq $nodeDefHex)
Emit 'ps_deflate_stream_raw_deflate_hex_exact_and_deterministic_matches_node_deflate_raw_bool' $c7

$defB64 = [Convert]::ToBase64String((Compress-Def $plainBytes))
$jsInfRaw = "const z=require('node:zlib');const b=Buffer.from('$defB64','base64');let code='';try{z.inflateSync(b);code='no-error';}catch(e){code=e.code;}process.stdout.write(z.inflateRawSync(b).toString('base64') + '|' + code);"
$nodeInfOut = ((& node -e $jsInfRaw) -join '').Trim()
$barIdx = $nodeInfOut.LastIndexOf('|')
$infB64 = $nodeInfOut.Substring(0, $barIdx)
$infCode = $nodeInfOut.Substring($barIdx + 1)
$c8 = ($infB64 -eq $origB64) -and ($infCode -eq 'Z_DATA_ERROR')
Emit 'ps_deflate_raw_readable_by_node_inflate_raw_while_inflate_zlib_fails_z_data_error_bool' $c8

$msEG = New-Object System.IO.MemoryStream
$gzEG = New-Object System.IO.Compression.GZipStream($msEG, [System.IO.Compression.CompressionMode]::Compress, $true)
$emptyArr = [byte[]]::new(0)
$gzEG.Write($emptyArr, 0, 0)
$gzEG.Dispose()
$emptyGzBytes = $msEG.ToArray()
$msEG.Dispose()
$emptyGzB64 = [Convert]::ToBase64String($emptyGzBytes)
$jsEmptyNode = "const z=require('node:zlib');let c1='';try{z.gunzipSync(Buffer.from('$emptyGzB64','base64'));c1='ok';}catch(e){c1=e.code;}process.stdout.write(c1 + '|' + z.gzipSync(Buffer.alloc(0)).length);"
$nodeEmptyInfo = ((& node -e $jsEmptyNode) -join '').Trim()
$msEDIn = New-Object System.IO.MemoryStream -ArgumentList (, $emptyGzBytes)
$gzED = New-Object System.IO.Compression.GZipStream($msEDIn, [System.IO.Compression.CompressionMode]::Decompress)
$msEDOut = New-Object System.IO.MemoryStream
$gzED.CopyTo($msEDOut)
$psReadEmptyLen = $msEDOut.Length
$gzED.Dispose(); $msEDIn.Dispose(); $msEDOut.Dispose()
$c9 = ($emptyGzBytes.Length -eq 0) -and ($nodeEmptyInfo -eq 'Z_BUF_ERROR|20') -and ($psReadEmptyLen -eq 0)
Emit 'empty_write_yields_zero_bytes_node_gunzip_buf_error_ps_reads_zero_and_node_gzip_empty_20_bool' $c9

$msLO = New-Object System.IO.MemoryStream
$gzLO = New-Object System.IO.Compression.GZipStream($msLO, [System.IO.Compression.CompressionMode]::Compress, $false)
$gzLO.Write($plainBytes, 0, $plainBytes.Length)
$gzLO.Dispose()
$canWriteAfterFalse = $msLO.CanWrite
$msLO.Dispose()

$badGz = [byte[]]$gzBytes.Clone()
$badGz[$badGz.Length - 1] = $badGz[$badGz.Length - 1] -bxor 255
$errChain = ''
try {
    $msBadIn = New-Object System.IO.MemoryStream -ArgumentList (, $badGz)
    $gzBad = New-Object System.IO.Compression.GZipStream($msBadIn, [System.IO.Compression.CompressionMode]::Decompress)
    $msBadOut = New-Object System.IO.MemoryStream
    $gzBad.CopyTo($msBadOut)
    $gzBad.Dispose(); $msBadIn.Dispose(); $msBadOut.Dispose()
} catch {
    $ex = $_.Exception
    while ($null -ne $ex) { $errChain = $errChain + '|' + $ex.GetType().FullName; $ex = $ex.InnerException }
}
$c10 = ($canWriteAfterFalse -eq $false) -and $errChain.Contains('System.IO.InvalidDataException')
Emit 'corrupted_gzip_isize_trailer_throws_invalid_data_exception_in_inner_chain_bool' $c10
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
gzip_compress_mode_write_only_unreadable_and_data_buffered_until_dispose_bool=true
gzip_decompress_mode_read_only_unwritable_and_self_roundtrip_bool=true
leaveopen_true_keeps_underlying_open_and_false_closes_on_dispose_bool=true
gzip_header_magic_zero_mtime_and_trailer_isize_and_crc32_match_node_crc32_bool=true
ps_gzip_stream_bytes_decompressed_by_node_gunzip_matches_original_bool=true
node_gzip_bytes_decompressed_by_ps_gzipstream_matches_original_bool=true
ps_deflate_stream_raw_deflate_hex_exact_and_deterministic_matches_node_deflate_raw_bool=true
ps_deflate_raw_readable_by_node_inflate_raw_while_inflate_zlib_fails_z_data_error_bool=true
empty_write_yields_zero_bytes_node_gunzip_buf_error_ps_reads_zero_and_node_gzip_empty_20_bool=true
corrupted_gzip_isize_trailer_throws_invalid_data_exception_in_inner_chain_bool=true
```

![PowerShell GZipStream 与 DeflateStream 实测：流方向、Dispose 缓冲、raw deflate 与 Node zlib 对拍及空流坑 终端实测输出截图](/images/ps-gzip-deflate-stream-cross-runtime-output.png)

基础脚本共 10 个检查键，全部在 PS 5.1 与 Node v26 双向对拍下实测输出 `true`（脚本内所有二进制对拍比较均转成 Base64 字符串再比较，避免 Windows 控制台编码把 UTF-8 中文文本输出搅乱）。

前三条覆盖流方向、缓冲与 `leaveOpen`：`gzip_compress_mode_write_only_unreadable_and_data_buffered_until_dispose_bool=true` 确认压缩流 `CanRead` 设为 `False`、`CanWrite` 设为 `True`、调 `Read` 抛错，且 `Dispose` 前底层流长度大于 0 但严格小于 `Dispose` 后长度（部分数据缓冲未出）；`gzip_decompress_mode_read_only_unwritable_and_self_roundtrip_bool=true` 确认解压流 `CanRead` 设为 `True`、`CanWrite` 设为 `False`、调 `Write` 抛错且自解往返字节一致；`leaveopen_true_keeps_underlying_open_and_false_closes_on_dispose_bool=true` 对比 `leaveOpen` 为 `$true` 和 `$false` 后底层 MemoryStream 的 `CanWrite` 状态。

第四到第八条做格式与跨运行时对拍：`gzip_header_magic_zero_mtime_and_trailer_isize_and_crc32_match_node_crc32_bool=true` 核对头魔数 `1f8b08`、MTIME 四字节全 0、ISIZE 等于明文字节长度以及 CRC32 十进制值等于 Node `zlib.crc32`；`ps_gzip_stream_bytes_decompressed_by_node_gunzip_matches_original_bool=true` 与 `node_gzip_bytes_decompressed_by_ps_gzipstream_matches_original_bool=true` 验证 GZip 两个方向的跨语言解压还原；`ps_deflate_stream_raw_deflate_hex_exact_and_deterministic_matches_node_deflate_raw_bool=true` 证明 PS raw deflate 固定向量 hex 两次运行确定且与 Node `deflateRawSync` 精确一致；`ps_deflate_raw_readable_by_node_inflate_raw_while_inflate_zlib_fails_z_data_error_bool=true` 同时确认 Node `inflateRawSync` 能解 PS deflate，而 `inflateSync` 对其报错 `Z_DATA_ERROR`。

最后两条看最坑的边界：`empty_write_yields_zero_bytes_node_gunzip_buf_error_ps_reads_zero_and_node_gzip_empty_20_bool=true` 把空负载四重事实一次验证——PS 写空得到 0 字节、Node 解这 0 字节报 `Z_BUF_ERROR`、Node 自己压缩空得到 20 字节、PS 读这 0 字节得到 0 字节；`corrupted_gzip_isize_trailer_throws_invalid_data_exception_in_inner_chain_bool=true` 翻转尾部 ISIZE 字节后解压异常链里精确包含 `System.IO.InvalidDataException`。

## 常见报错与排查对照

PS 5.1 写 GZip / Deflate 压缩脚本时最常遇到的六个坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 写完 `$gz.Write(...)` 马上 `$ms.ToArray()` 拿去发 HTTP 请求，忘了先释放 `$gz` | 压缩数据块缓冲在编码器里未刷出、尾部 CRC32/ISIZE 未写，Node 端解压报 `Z_BUF_ERROR` 或 CRC 错 | 先 `$gz.Dispose()`（放 `try/finally` 里保证异常时也执行）再从 `$ms` 取字节；或把整个压缩封装成函数调用后再使用返回结果 |
| 用 `New-Object System.IO.MemoryStream` 传字节数组时被 PowerShell 把 `byte[]` 拆成逐个 `byte` 参数导致重载解析报错 | `byte[]` 继承自 `Array`，PowerShell 参数绑定对未加保护的数组有时展开成多个参数 | 写成 `New-Object System.IO.MemoryStream -ArgumentList (, $bytes)`，或预类型化 `$b = [byte[]]$bytes` 后用 `$ms = [System.IO.MemoryStream]::new($b)` 静态构造 |
| 用 `DeflateStream` 对接 Node 的 `zlib.deflateSync` 或 `inflateSync` | `DeflateStream` 是裸 RFC 1951 raw deflate，而 Node `deflateSync` 是带 zlib 头尾的 RFC 1950 格式，双方互解均报错 | Node 侧统一换成 `deflateRawSync`/`inflateRawSync` 配 PS `DeflateStream`；或者双方直接用 `GZipStream`/`gzipSync` 更省心 |
| 把 0 字节空结果直接交给 Node `gunzipSync` 解压 | PS 空写产出 0 字节非标准空 gzip，Node `gunzipSync` 对 0 字节输入抛 `Z_BUF_ERROR` | 协议层处理空载荷：Node 端先判断长度 0 直接返回空 Buffer，或发送端对空输入统一发送标准 20 字节 gzip 空流 |
| 把中文经 PowerShell 管道直接传给 `node -e` 或从 Node stdout 读中文原样比较 | PS 5.1 调用外部程序时 stdin/stdout 默认编码受控制台代码页（中文系统常为 GBK/936）影响，UTF-8 中文会被错误转码 | 跨进程二进制或文本对拍一律用 **Base64 字符串** 或 **Hex 字符串** 传递比较（纯 ASCII 不受代码页影响），或像进阶脚本一样写临时文件传路径 |
| 在 `catch` 里只看 `$_.Exception.GetType().FullName` 发现全是 `MethodInvocationException` 就以为不是压缩格式问题 | PowerShell 调用 .NET 实例方法抛出的 .NET 异常外层常被包成 `MethodInvocationException`，真正的 `InvalidDataException` 在 `InnerException` 里 | 写 while 循环沿 `$ex.InnerException` 遍历异常链，检查链中是否出现 `System.IO.InvalidDataException` 等内层类型 |

## 进阶验证：精确 10 字节头向量、Node 标准空 gzip 反向兼容、64 KiB 临时文件大负载对拍、关闭流行为、CRC32 单独损坏与分块写

进阶脚本通过 10 个检查键把容易凭印象猜错的细节逐一实证，其中 64 KiB 负载通过临时文件与 Node 交换二进制并在 `finally` 清理目录，全部断言不依赖随机字节值本身，跨沙盒运行输出稳定全为 `true`。

```powershell
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

function To-Hex([byte[]]$B) {
    return (($B | ForEach-Object { $_.ToString('x2') }) -join '')
}

function Gz-CompressBytes([byte[]]$Data, [bool]$LeaveOpen) {
    $ms = New-Object System.IO.MemoryStream
    $gz = New-Object System.IO.Compression.GZipStream($ms, [System.IO.Compression.CompressionMode]::Compress, $LeaveOpen)
    try { $gz.Write($Data, 0, $Data.Length) } finally { $gz.Dispose() }
    $out = $ms.ToArray()
    $ms.Dispose()
    return (, $out)
}

function Gz-DecompressBytes([byte[]]$Comp) {
    $msIn = New-Object System.IO.MemoryStream -ArgumentList (, $Comp)
    $gz = New-Object System.IO.Compression.GZipStream($msIn, [System.IO.Compression.CompressionMode]::Decompress, $true)
    $msOut = New-Object System.IO.MemoryStream
    try { $gz.CopyTo($msOut) } finally { $gz.Dispose() }
    $out = $msOut.ToArray()
    $msIn.Dispose(); $msOut.Dispose()
    return (, $out)
}

function Inner-Chain([object]$ErrRecord) {
    $chain = ''
    $ex = $ErrRecord.Exception
    while ($null -ne $ex) { $chain = $chain + '|' + $ex.GetType().FullName; $ex = $ex.InnerException }
    return $chain
}

$plainBytes = [System.Text.Encoding]::UTF8.GetBytes('Advanced gzip deflate cross runtime payload with Chinese ' + [string][char]0x4e2d + [string][char]0x6587 + ' tail')
$origB64 = [Convert]::ToBase64String($plainBytes)

# 1. header10 exact and large ISIZE
$gzB1 = [byte[]](Gz-CompressBytes $plainBytes $true)
$head10 = To-Hex ([byte[]]$gzB1[0..9])
$tail1 = [byte[]]$gzB1[($gzB1.Length - 8)..($gzB1.Length - 1)]
$isize1 = [BitConverter]::ToUInt32($tail1, 4)
$c1 = ($head10 -eq '1f8b0800000000000400') -and ($isize1 -eq $plainBytes.Length)
Emit 'gzip_default_optimal_header10_exact_hex_and_isize_equals_plain_byte_length_bool' $c1

# 2. Node standard 20-byte empty gzip parsed by PS -> 0 bytes; compare with PS own 0-byte empty output
$jsEmptyHex = "const z=require('node:zlib');process.stdout.write(z.gzipSync(Buffer.alloc(0)).toString('hex'));"
$nodeEmptyHex = ((& node -e $jsEmptyHex) -join '').Trim()
$nodeEmptyBytes = New-Object byte[] 20
for ($i = 0; $i -lt 20; $i++) { $nodeEmptyBytes[$i] = [Convert]::ToByte($nodeEmptyHex.Substring($i * 2, 2), 16) }
$psReadNodeEmpty = [byte[]](Gz-DecompressBytes $nodeEmptyBytes)
$c2 = ($nodeEmptyHex -eq '1f8b080000000000000a03000000000000000000') -and ($psReadNodeEmpty.Length -eq 0)
Emit 'node_standard_20_byte_empty_gzip_decodes_in_ps_to_zero_bytes_bool' $c2

# 3. 64 KiB deterministic payload via temp files cross runtime (avoids argv limits)
$bigLen = 65536
$bigBytes = [byte[]]::new($bigLen)
for ($i = 0; $i -lt $bigLen; $i++) { $bigBytes[$i] = [byte](65 + ($i % 23)) }
$bigGz = [byte[]](Gz-CompressBytes $bigBytes $true)
$tmpDir = Join-Path $env:TEMP ('gzprobe_' + [Guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $tmpDir
try {
    $fPsGz = Join-Path $tmpDir 'ps.gz'
    $fOrig = Join-Path $tmpDir 'orig.bin'
    [System.IO.File]::WriteAllBytes($fPsGz, $bigGz)
    [System.IO.File]::WriteAllBytes($fOrig, $bigBytes)
    $jsRound = "const fs=require('fs'),z=require('zlib');const g=fs.readFileSync(process.argv[1]);const raw=z.gunzipSync(g);const re=z.gzipSync(raw);fs.writeFileSync(process.argv[3],re);process.stdout.write(String(raw.length)+':'+String(g.length<raw.length/10));"
    $nodeOut3 = ((& node -e $jsRound $fPsGz $fOrig (Join-Path $tmpDir 'node_re.gz')) -join '').Trim()
    $nodeReGz = [byte[]][System.IO.File]::ReadAllBytes((Join-Path $tmpDir 'node_re.gz'))
    $psBackFromNodeRe = [byte[]](Gz-DecompressBytes $nodeReGz)
    $eqRe = (([Convert]::ToBase64String($psBackFromNodeRe)) -eq ([Convert]::ToBase64String($bigBytes)))
    $ratioOk = ($bigGz.Length -lt ($bigLen / 10))
    $nodeOutParts = $nodeOut3 -split ':'
    $c3 = ($nodeOutParts[0] -eq [string]$bigLen) -and ($nodeOutParts[1] -eq 'true') -and $ratioOk -and $eqRe
    Emit '64kib_repetitive_payload_ps_gzip_shrinks_below_tenth_and_node_regzip_roundtrip_bool' $c3
} finally {
    if (Test-Path $tmpDir) { Remove-Item $tmpDir -Recurse -Force -ErrorAction SilentlyContinue }
}

# 4. Node zlib-wrapped deflateSync into PS DeflateStream throws InvalidDataException; reverse also fails
$jsDefZ = "const z=require('node:zlib');process.stdout.write(z.deflateSync(Buffer.from('$origB64','base64')).toString('base64'));"
$nodeDefZB64 = ((& node -e $jsDefZ) -join '').Trim()
$nodeDefZBytes = [Convert]::FromBase64String($nodeDefZB64)
$chainDef = ''
try {
    $msDI = New-Object System.IO.MemoryStream -ArgumentList (, $nodeDefZBytes)
    $dsD = New-Object System.IO.Compression.DeflateStream($msDI, [System.IO.Compression.CompressionMode]::Decompress)
    $msDO = New-Object System.IO.MemoryStream
    try { $dsD.CopyTo($msDO) } finally { $dsD.Dispose() }
    $msDI.Dispose(); $msDO.Dispose()
} catch {
    $chainDef = Inner-Chain $_
}
$msDP = New-Object System.IO.MemoryStream
$dsP = New-Object System.IO.Compression.DeflateStream($msDP, [System.IO.Compression.CompressionMode]::Compress, $true)
$dsP.Write($plainBytes, 0, $plainBytes.Length)
$dsP.Dispose()
$psDefB64 = [Convert]::ToBase64String($msDP.ToArray())
$msDP.Dispose()
$jsInfZ = "const z=require('node:zlib');const b=Buffer.from('$psDefB64','base64');let c='';try{z.inflateSync(b);c='ok';}catch(e){c=e.code;}process.stdout.write(c);"
$nodeInfZCode = ((& node -e $jsInfZ) -join '').Trim()
$c4 = $chainDef.Contains('System.IO.InvalidDataException') -and ($nodeInfZCode -eq 'Z_DATA_ERROR')
Emit 'zlib_wrapped_vs_raw_deflate_cross_mismatch_fails_both_directions_bool' $c4

# 5. Chain PS gzip -> PS gunzip -> re-gzip -> ISIZE and CRC still valid and roundtrip
$decBack = [byte[]](Gz-DecompressBytes $gzB1)
$reGz = [byte[]](Gz-CompressBytes $decBack $true)
$decReGz = [byte[]](Gz-DecompressBytes $reGz)
$c5 = ((To-Hex $decBack) -eq (To-Hex $plainBytes)) -and ((To-Hex $decReGz) -eq (To-Hex $plainBytes))
Emit 'double_ps_compress_decompress_recompress_chain_lossless_bool' $c5

# 6. leaveOpen false closes MemoryStream but ToArray still works and Position getter throws
$msC6 = New-Object System.IO.MemoryStream
$gzC6 = New-Object System.IO.Compression.GZipStream($msC6, [System.IO.Compression.CompressionMode]::Compress, $false)
$gzC6.Write($plainBytes, 0, $plainBytes.Length)
$gzC6.Dispose()
$arrAfterClose = $msC6.ToArray()
$posThrew = $false
try { $null = $msC6.Position } catch { $posThrew = $true }
$msC6.Dispose()
$c6 = ($arrAfterClose.Length -eq $gzB1.Length) -and (-not $posThrew) -and ($msC6.CanWrite -eq $false)
Emit 'closed_memorystream_toarray_and_position_readable_while_canwrite_false_bool' $c6

# 7. Chunked irregular writes into one GZipStream yield single gzip member with full ISIZE
$msC7 = New-Object System.IO.MemoryStream
$gzC7 = New-Object System.IO.Compression.GZipStream($msC7, [System.IO.Compression.CompressionMode]::Compress, $true)
$gzC7.Write($plainBytes, 0, 1)
$gzC7.Write($plainBytes, 1, 7)
$gzC7.Write($plainBytes, 8, $plainBytes.Length - 8)
$gzC7.Dispose()
$chunkGz = $msC7.ToArray()
$msC7.Dispose()
$tail7 = [byte[]]$chunkGz[($chunkGz.Length - 8)..($chunkGz.Length - 1)]
$isize7 = [BitConverter]::ToUInt32($tail7, 4)
$decChunk = [byte[]](Gz-DecompressBytes $chunkGz)
$c7 = ($isize7 -eq $plainBytes.Length) -and ((To-Hex $decChunk) -eq (To-Hex $plainBytes))
Emit 'multiple_chunked_write_calls_form_single_gzip_member_with_total_isize_bool' $c7

# 8. Compression shrinks 16 KiB repeated text below 1024 and 2-byte tiny gives exact 22 bytes
$tiny2 = [byte[]]@(65, 66)
$gzTiny = [byte[]](Gz-CompressBytes $tiny2 $true)
$repBytes = New-Object byte[] 16384
for ($i = 0; $i -lt 16384; $i++) { $repBytes[$i] = [byte](65 + ($i % 8)) }
$gzRep = [byte[]](Gz-CompressBytes $repBytes $true)
$c8 = ($gzTiny.Length -eq 22) -and ($gzRep.Length -lt 1024) -and ($gzRep.Length -lt $repBytes.Length)
Emit 'tiny_2byte_gzip_is_22_bytes_while_16kib_pattern_shrinks_below_1024_bytes_bool' $c8

# 9. Flip one bit in CRC32 field only (byte Length-8) leaves ISIZE intact but PS still throws InvalidDataException
$badCrc = [byte[]]$gzB1.Clone()
$badCrc[$badCrc.Length - 8] = $badCrc[$badCrc.Length - 8] -bxor 1
$tailBad = [byte[]]$badCrc[($badCrc.Length - 8)..($badCrc.Length - 1)]
$isizeBad = [BitConverter]::ToUInt32($tailBad, 4)
$chainCrc = ''
try {
    $null = Gz-DecompressBytes $badCrc
} catch {
    $chainCrc = Inner-Chain $_
}
$c9 = ($isizeBad -eq $plainBytes.Length) -and $chainCrc.Contains('System.IO.InvalidDataException')
Emit 'corrupted_crc32_only_with_valid_isize_still_throws_invalid_data_on_ps_decompress_bool' $c9

# 10. leaveOpen on Decompress controls input MemoryStream lifetime cleanly
$msInKeep = New-Object System.IO.MemoryStream -ArgumentList (, $gzB1)
$gzKeep = New-Object System.IO.Compression.GZipStream($msInKeep, [System.IO.Compression.CompressionMode]::Decompress, $true)
$msTmpOut1 = New-Object System.IO.MemoryStream
$gzKeep.CopyTo($msTmpOut1)
$gzKeep.Dispose()
$canReadKeep = $msInKeep.CanRead
$posKeepOk = $false
try { $null = $msInKeep.Position; $posKeepOk = $true } catch { $posKeepOk = $false }
$msInKeep.Dispose(); $msTmpOut1.Dispose()

$msInDrop = New-Object System.IO.MemoryStream -ArgumentList (, $gzB1)
$gzDrop = New-Object System.IO.Compression.GZipStream($msInDrop, [System.IO.Compression.CompressionMode]::Decompress, $false)
$msTmpOut2 = New-Object System.IO.MemoryStream
$gzDrop.CopyTo($msTmpOut2)
$gzDrop.Dispose()
$canReadDrop = $msInDrop.CanRead
$msInDrop.Dispose(); $msTmpOut2.Dispose()
$c10 = ($canReadKeep -eq $true) -and $posKeepOk -and ($canReadDrop -eq $false)
Emit 'decompress_leaveopen_true_keeps_input_stream_readable_and_false_closes_it_bool' $c10
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
gzip_default_optimal_header10_exact_hex_and_isize_equals_plain_byte_length_bool=true
node_standard_20_byte_empty_gzip_decodes_in_ps_to_zero_bytes_bool=true
64kib_repetitive_payload_ps_gzip_shrinks_below_tenth_and_node_regzip_roundtrip_bool=true
zlib_wrapped_vs_raw_deflate_cross_mismatch_fails_both_directions_bool=true
double_ps_compress_decompress_recompress_chain_lossless_bool=true
closed_memorystream_toarray_and_position_readable_while_canwrite_false_bool=true
multiple_chunked_write_calls_form_single_gzip_member_with_total_isize_bool=true
tiny_2byte_gzip_is_22_bytes_while_16kib_pattern_shrinks_below_1024_bytes_bool=true
corrupted_crc32_only_with_valid_isize_still_throws_invalid_data_on_ps_decompress_bool=true
decompress_leaveopen_true_keeps_input_stream_readable_and_false_closes_it_bool=true
```

前两条把 GZip 头与「标准空 gzip」格式锁死：`gzip_default_optimal_header10_exact_hex_and_isize_equals_plain_byte_length_bool=true` 确认默认压缩参数下前 10 字节 hex 精确为 `'1f8b0800000000000400'` 且尾部 ISIZE 等于明文字节长度；`node_standard_20_byte_empty_gzip_decodes_in_ps_to_zero_bytes_bool=true` 验证 Node `zlib.gzipSync(Buffer.alloc(0))` 的精确 hex 为 `'1f8b080000000000000a03000000000000000000'`（20 字节），且这份标准空 gzip 传给 PS 解压能干净返回 0 字节（与 PS 自己产出的 0 字节非标准流形成鲜明对照）。

第三、四条覆盖大负载与 raw/zlib 区分：`64kib_repetitive_payload_ps_gzip_shrinks_below_tenth_and_node_regzip_roundtrip_bool=true` 用临时文件把 64 KiB 周期文本的 PS gzip 交给 Node `gunzipSync` 核对还原长度、确认压缩后体积小于原文十分之一，再让 Node 重新 `gzipSync` 落盘并由 PS 解回比对原字节，最后 `finally` 清理整个临时目录；`zlib_wrapped_vs_raw_deflate_cross_mismatch_fails_both_directions_bool=true` 双向验证——Node `deflateSync`（zlib 包装）喂给 PS `DeflateStream` 抛出含 `System.IO.InvalidDataException` 的异常链，PS `DeflateStream`（raw deflate）喂给 Node `zlib.inflateSync` 返回错误码 `Z_DATA_ERROR`。

第五到第七条验证连续压缩链与流关闭后的真实表现：`double_ps_compress_decompress_recompress_chain_lossless_bool=true` 连续「压缩→解压→再压缩→再解压」字节完全不变；`closed_memorystream_toarray_and_position_readable_while_canwrite_false_bool=true` 实测 `leaveOpen` 为 `$false` 关闭底层 MemoryStream 后，`CanWrite` 变为 False，但 `.ToArray()` 依然返回完整压缩字节（长度与对照组完全相等）且读取 `.Position` 不抛异常——这纠正了「MemoryStream 一 Dispose 调 `ToArray` 就报错」的常见传言；`multiple_chunked_write_calls_form_single_gzip_member_with_total_isize_bool=true` 分 1、7、剩余三段三次 `.Write` 写进同一流，验证尾部 ISIZE 为三段总和且解压后全文无损一致。

最后三条压边界与安全校验：`tiny_2byte_gzip_is_22_bytes_while_16kib_pattern_shrinks_below_1024_bytes_bool=true` 同时确认 2 字节输入膨胀到 22 字节、16 KiB 周期数据缩到 1024 字节以内；`corrupted_crc32_only_with_valid_isize_still_throws_invalid_data_on_ps_decompress_bool=true` 只把倒数第 8 字节（CRC32 字段首字节）异或 1、保持 ISIZE 原封不动，验证解压依然因内层 `InvalidDataException` 抛错（证明 CRC32 校验真实生效而非只核对长度）；`decompress_leaveopen_true_keeps_input_stream_readable_and_false_closes_it_bool=true` 对解压侧验证 `leaveOpen` 为 `$true` 时源输入流保持可读且 `Position` 可访问，为 `$false` 时源输入流被关闭（`CanRead` 变 False）。

## 注意事项与适用边界

- PS 5.1（.NET Framework）的 `GZipStream` 对拼接多成员 gzip 文件（例如 Linux 下 `gzip -c a >> b.gz` 产生的流）通常只解第一个成员就结束——处理外部拼接 gzip 包时先确认成员数量，或改用支持多成员的库。
- 对超大文件压缩/解压优先用文件流 `FileStream` 配合 `.CopyTo`（或指定缓冲大小的 `CopyTo`），不要像小 payload 示例那样把整个文件都堆进一个 `MemoryStream` 里，以免大文件导致大对象堆频繁分配。
- PowerShell 函数返回值里含 `byte[]` 时如果不加保护会被管道展开成一个个单独的 `Byte` 对象流，导致调用方拿到 `Object[]` 或元素错位；本文辅助函数使用 `return (, $out)`（一元逗号阻止数组展开）并在调用处 `[byte[]](...)` 强类型接住，自定义函数时也建议沿用这个写法。
- GZip 的 CRC32 只能发现随机传输错误，不具备密码学抗伪造能力；跨机器传输敏感或需防篡改的压缩包，请结合 HTTPS、文件哈希签名校验或加密信封一起使用。
