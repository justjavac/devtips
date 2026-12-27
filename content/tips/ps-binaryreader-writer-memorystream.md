---
title: PowerShell BinaryWriter/BinaryReader 与 MemoryStream 实测：小端序、7 位长度前缀、leaveOpen
  与缓冲区暴露
slug: ps-binaryreader-writer-memorystream
summary: 实测 BinaryWriter/Reader 编码格式、leaveOpen 与流缓冲区规则。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-11-03'
publishedAt: '2026-11-03'
tags:
- powershell
- binarywriter
- binaryreader
- memorystream
- dotnet
---

在 Windows PowerShell 5.1 里写自定义二进制协议打包器、解析游戏/设备数据文件、构造测试固件头、做二进制文件差异分析或序列化紧凑数据时，.NET 的 `System.IO.BinaryWriter`、`System.IO.BinaryReader` 和 `System.IO.MemoryStream` 是最基础的三件套。但直接把 PowerShell 思维套上去很容易踩坑：`BinaryWriter.Write('字符串')` 写出去的不是纯文本字节而是多了一截 7 位编码长度前缀、`MemoryStream` 的 `leaveOpen` 默认会把底层流一起关掉、同样传一个 `byte[]` 给 `MemoryStream` 居然不能直接 `GetBuffer()` 也不能扩容。本篇在 Windows PowerShell 5.1.26100.10248 上逐条实测这些行为，所有字节位置、编码前缀和异常类型都经过实跑核对。

实测核心结论：

- **数值类型按「小端序（Little-Endian）」写入，写不同类型用对应的精确字节宽度，`BinaryWriter` 公开实例属性只有 `BaseStream`**：本机往全新 `MemoryStream` 用 `BinaryWriter` 依次写 `[int]123456`（Int32，4 字节）、`[uint16]65535`（UInt16，2 字节）、`[byte]7`（Byte，1 字节）、字符串 `'中文A'`、`[single]1.5`（Single，4 字节）后，总长度精确为 **`19` 字节**。前 4 字节十六进制拼接精确为 `'40e20100'`（`0x0001E240` = 123456 的小端存储，低字节 `0x40` 在前）。读取对应字段也严格按宽度消费字节：写完后 `$ms.Position` 精确为 `19`；把同一个流 `Position` 拨回 `0` 后用 `BinaryReader` 依次调 `ReadInt32()`、`ReadUInt16()`、`ReadByte()`、`ReadString()`、`ReadSingle()` 读回，五个值分别精确等于 `123456`、`65535`、`7`、`'中文A'`、`1.5`，读完时 `$ms.Position` 精确回到 **`19`** 等于 `$ms.Length`（读位置和写位置完全对齐，没有多读或少读）。另外 `BinaryWriter` 的公开带 getter 实例属性在本机反射枚举中精确只有 `'BaseStream'`（它通过 `$bw.BaseStream` 返回底层流对象引用，$bw.BaseStream -eq $ms 为 True；**不要写 `$bw.OutStream`——`OutStream` 是 StreamWriter 或旧印象属性，在本机 BinaryWriter 上返回 `$null`**）。

- **`BinaryWriter.Write(string)` 和 `BinaryReader.ReadString()` 不是直接写裸字符串字节：前面会写一段「7 位编码字节长度前缀（7-bit encoded length prefix）」，长度单位是 UTF-8 字节数而不是字符数！**：本机精确字节实测：写入 `'中文A'`（3 个字符，但 UTF-8 字节数是 `3 + 3 + 1 = 7` 个字节）时，前面 7 字节数值占完索引 `0..6`，在**下标 `7`** 处写入的长度前缀字节精确等于 `7`，紧跟其后下标 `8` 开始的 UTF-8 字节首字节为 `228`（`0xE4`，汉字「中」的首字节），整段字符串总共占 `1 + 7 = 8` 字节。写入单个字符 `'a'`（ASCII 97）实测生成的字节数组长度精确为 **`2`**，内容字节值精确为 `'1, 97'`（第 1 字节是长度 `1`，第 2 字节是字符编码 `97`）！所以你必须配套使用 `BinaryWriter.Write(string)` 写和 `BinaryReader.ReadString()` 读（两者会自洽处理这个前缀）；如果你想写不带前缀的纯 UTF-8 文本字节，应该写 `$bw.Write([System.Text.Encoding]::UTF8.GetBytes($s))`（写 `byte[]` 重载不写长度前缀），读取时则按固定长度 `ReadBytes(n)` 后 `GetString` 解码。

- **`leaveOpen` 参数决定 Dispose 读写器时关不关底层流：不传（默认 `$false`）会关闭底层流，显式传 `$true` 则保留底层流可继续读写**：本机对比两种构造方式：① 三参数构造 `[System.IO.BinaryWriter]::new($ms, [Text.Encoding]::UTF8, $true)`（第三个参数 `leaveOpen=$true`），调用 `$bw.Dispose()` 后底层 `$ms` 的 `CanRead` 和 `CanWrite` **依然都为 `True`**（测试中对配对的 `BinaryReader` 也设 `leaveOpen=$true` 并 Dispose 后同样保持可读写）！② 单参数默认构造 `New-Object System.IO.BinaryWriter $msDef`（相当于 `leaveOpen=$false`），`$bwDef.Dispose()` 后底层流 `$msDef.CanRead` 立即变为 **`False`**（流已被一起释放）。写「往共享流或 MemoryStream 追加数据后还想继续操作这个流」的场景一定要传 `leaveOpen=$true`，否则 Dispose 后访问流会报 ObjectDisposedException。重复调用 `.Dispose()` 两次也是安全的幂等操作（本机对 `$bw` 和 `$ms` 连续 Dispose 两次均无异常抛出）。

- **`MemoryStream.SetLength` 缩短时会同步钳制 `Position` 不超过新长度，扩容新增的字节全部自动填 `0` 且不移动当前 `Position`（只要新长度 >= 当前 Position）**：本机先向空流写入 5 个字节 `[10, 20, 30, 40, 50]`（此时 Length=5, Position=5），调用 `SetLength(3)` 后：`Length` 变为 `3`、`Position` 被钳制变为 **`3`**、`ToArray()` 长度也精确变为 `3`。随后调用 `SetLength(8)` 扩容到 8：Length 变为 `8`，而 `Position` 仍保持在 **`3`** 不变（留在索引 3 处正好可以紧接着写新数据！），下标 `3..7` 新增的 5 个字节**全部精确为 `0`**，前 3 个字节 `[10, 20, 30]` 完整保留。

- **读取时 `ReadBytes(n)` 遇到流末尾会返回「实际读到的少于 n 的字节数组」不报错，而 `ReadInt32()` 等定长类型读到一半不够字节会抛 `EndOfStreamException` 并把 Position 推到流末尾**：本机在只有 3 字节 `[1,2,3]` 的流上用 `BinaryReader.ReadBytes(10)` 读取：不抛异常，返回数组长度精确为 **`3`**，流 `Position` 变为 `3`。把 `Position` 重置为 `0` 后调 `ReadInt32()`（需要 4 字节但流只有 3 字节）：抛出异常的内层类型精确为 **`System.IO.EndOfStreamException`**（外层为 PowerShell 包装异常），而且失败后流 `Position` 已经是 **`3`**（它尝试读满 4 字节，把流里剩下的 3 字节都消费掉了才报 EOF——所以失败后不能把 Position 原地留着重试不同宽度，需要手动重置 Position）！

- **`MemoryStream(byte[])` 直接包装原数组（不复制）：`CanWrite=True` 可在数组范围内原位修改并直接反映到原数组上，但容量固定不可 `SetLength` 扩容，且默认调 `GetBuffer()` 会抛 `UnauthorizedAccessException`**：本机用 `[System.IO.MemoryStream]::new($fixedBytes)`（`$fixedBytes` 为 4 元素数组）创建流：`.CanWrite` 为 `True`、`.CanSeek` 为 `True`、`Capacity` 精确为 `4`、`Length` 精确为 `4`、`Position` 为 `0`。在 Position 0 调用 `WriteByte(99)` **成功写入**——之后 `$fixedBytes[0]` 原数组第一个元素直接变成了 `99`（证明是共享底层数组引用，没有复制）！但它的限制有两个：① 调用 `SetLength(8)` 超出原数组长度时抛内层异常，类型精确为 **`System.NotSupportedException`**（容量锁死）；② 调用 `GetBuffer()` 直接抛内层异常，类型精确为 **`System.UnauthorizedAccessException`**——因为默认单参 `byte[]` 构造器创建的流 `publiclyVisible` 为 `false`（缓冲区不公开），即使你是可写模式也拿不到裸 Buffer！

- **想让包装数组的流支持 `GetBuffer()` 拿原始数组引用，必须在构造时把 `publiclyVisible` 设为 `$true`（五参构造器）；普通 `ToArray()` 则始终可用（只拷贝有效段 `[Origin, Origin+Length)`）**：本机用五参数构造器 `[System.IO.MemoryStream]::new($arrPub, 0, 4, $true, $true)`（参数依次：缓冲区、起始索引、计数、是否可写 `writable`、是否公开缓冲区 `publiclyVisible`）创建后：`GetBuffer()` 正常返回且长度精确为 `4`，通过流在 Position 1 处写入 `42` 后 `$arrPub[1]` 原数组值也同步变为 `42`（真正共享底层数组）。而如果用 `publiclyVisible=$false`（第 5 个参数为假）且 `index=1, count=2` 构造：调 `GetBuffer()` 抛内层 `System.UnauthorizedAccessException`，但调用 `ToArray()` 正常成功返回长度 **`2`** 的数组（内容精确为有效窗口里的 `[6, 7]`，而不是包含越界前后的完整 4 元素原数组）。另外默认无参构造 `[System.IO.MemoryStream]::new()` 是可动态扩容的公开缓冲区流（写入 1 字节后 `GetBuffer().Length` 实测 `>= 256`，默认初始容量为 256）。

- **`PeekChar()` 不推进流位置且到流末尾返回 `-1`；`ReadChar()` 按 UTF-8 完整解码一个字符并推进对应字节数；`Seek` 返回移动后的新位置、覆写不改变文件总长；`WriteTo` 无视当前 Position 从流开头复制全部内容**：本机逐项实测：① 在 ASCII 字节 `[65, 66]`（`'AB'`）流上连续调两次 `PeekChar()` 返回值都是 **`65`**（数字编码而非字符），读第一个 `ReadChar()` 得到 `'A'` 且流 `Position` 精确为 `1`（ASCII 1 字节），读完 `'B'` 后到达末尾 `PeekChar()` 精确返回 **`-1`** 且 `Position` 保持 `2`；② 在 UTF-8 编码的 `'中'`（3 字节 `E4 B8 AD`）流上调 `ReadChar()` 精确返回字符串/字符 `'中'`，流 `Position` 精确前进 **`3`** 字节（按字符解码消费完整多字节序列）；③ `BinaryWriter` 的 `Seek(offset, origin)` 实测返回值就是移动后的新 `Position`：先写 `int 0`（4 字节）后 `Seek(0, End)` 返回 `4`，在末尾写一字节 `0xAA` 后 Length 为 `5`；再 `Seek(0, Begin)` 返回 `0`，写一字节 `0xBB` 后 `ToArray()` 字节拼接精确为 `'187,0,0,0,170'`（第 0 字节被覆盖为 `187`，后面的字节保留，**没有像 SetLength 那样截断**）；④ `MemoryStream.WriteTo(otherStream)` 把**整个流内容从头开始**写入目标流，无视源 `MemoryStream` 当前 `Position`——本机写 4 字节 `[11,22,33,44]` 后故意把 `Position` 设到 `3`，调 `WriteTo($target)` 后 `$target` 里依然拿到全部 4 字节 `'11,22,33,44'`。

## 操作与核心参数

下面这份 Windows PowerShell 5.1 脚本演示如何按自定义二进制格式规范写入带魔数、版本号、UTF-8 字符串和原始负载的报文到内存流，再严格按字段顺序读出验证并安全释放资源：

```powershell
$ErrorActionPreference = 'Stop'

function Write-Packet([System.IO.MemoryStream]$stream, [string]$tag, [byte[]]$payload) {
    $bw = [System.IO.BinaryWriter]::new($stream, [System.Text.Encoding]::UTF8, $true)
    try {
        $bw.Write([byte]0x44)          # Magic byte 'D'
        $bw.Write([byte]0x54)          # Magic byte 'T'
        $bw.Write([byte]1)             # Protocol version 1
        $bw.Write($tag)                # 7-bit length-prefixed UTF-8 string
        $bw.Write([int]$payload.Length) # Int32 payload byte length (4 bytes LE)
        $bw.Write($payload)            # Raw payload bytes (no length prefix on byte[] overload)
        $bw.Flush()
    } finally {
        $bw.Dispose()  # leaveOpen=$true keeps $stream open
    }
}

function Read-Packet([System.IO.MemoryStream]$stream) {
    $br = [System.IO.BinaryReader]::new($stream, [System.Text.Encoding]::UTF8, $true)
    try {
        $m1 = $br.ReadByte()
        $m2 = $br.ReadByte()
        $ver = $br.ReadByte()
        if ($m1 -ne 0x44 -or $m2 -ne 0x54 -or $ver -ne 1) {
            throw 'Bad packet magic or version'
        }
        $tag = $br.ReadString()
        $len = $br.ReadInt32()
        $body = $br.ReadBytes($len)
        if ($body.Length -ne $len) { throw 'Truncated payload' }
        return ,([pscustomobject]@{ Tag = $tag; Payload = $body; BytesRead = $stream.Position })
    } finally {
        $br.Dispose()
    }
}

function main {
    $ms = [System.IO.MemoryStream]::new()
    try {
        $payload = [byte[]](10, 20, 30, 40)
        Write-Packet $ms 'demo' $payload
        if (-not $ms.CanRead) { throw 'Stream should remain open after Write-Packet' }

        $ms.Position = 0
        $pkt = Read-Packet $ms
        if ($pkt.Tag -ne 'demo') { throw "Tag mismatch: $($pkt.Tag)" }
        if ($pkt.Payload.Length -ne 4 -or $pkt.Payload[2] -ne 30) { throw 'Payload bytes mismatch' }

        # Header layout: 2 magic + 1 version + 1 strlen prefix + 4 tag chars ('demo') + 4 payload length + 4 payload = 16 bytes
        if ($ms.Length -ne 16 -or $pkt.BytesRead -ne 16 -or $ms.Position -ne 16) {
            throw "Unexpected packet byte length: $($ms.Length) read pos $($pkt.BytesRead)"
        }

        # ReadBytes partial vs strict EndOfStream check
        $msSmall = [System.IO.MemoryStream]::new([byte[]](1, 2, 3))
        $brSmall = [System.IO.BinaryReader]::new($msSmall)
        try {
            $eofCaught = $false
            try { $null = $brSmall.ReadInt32() } catch { $eofCaught = $_.Exception.InnerException -is [System.IO.EndOfStreamException] }
            if (-not $eofCaught) { throw 'Expected EndOfStreamException' }
        } finally {
            $brSmall.Dispose()
            $msSmall.Dispose()
        }
    } finally {
        $ms.Dispose()
    }

    Write-Output 'binary packet write/read and leaveOpen checks passed'
}

main
```

| 本机实测精确结果 | 语义与底层格式规则 | 本机实测精确结果 |
|---|---|---|
| `BinaryWriter.Write(int)` 等数值重载 | 按小端序写入固定宽度字节；`Write(byte[])` 写原始字节不附加长度 | `123456` 首 4 字节 hex 精确为 `'40e20100'`；读回各数值类型顺序完全对齐 |
| `Write(string)` 与 `ReadString()` | 字符串前置 7 位编码的「UTF-8 字节长度」前缀；字符数与 UTF-8 字节数不同步 | `'中文A'` 前缀字节为 `7`（UTF-8 7 字节）；`'a'` 写入共 2 字节 `[1, 97]` |
| `BinaryWriter(stream[, encoding, leaveOpen])` 与 `.Dispose()` | 默认 `leaveOpen=false` Dispose 时关闭底层流；显式 `$true` 保留底层流；重复 Dispose 幂等安全；公开实例属性为 `BaseStream` | `leaveOpen=$true` 下 Dispose 后 `CanRead`/`CanWrite` 仍为 True；默认构造 Dispose 后 `CanRead` 变 False |
| `MemoryStream.SetLength(n)` | 缩短时 `Position` 若超过新长度则被钳制到新长度；扩容尾部补零且不推进 Position | 5 字节缩到 3：Length/Position/ToArray 长度均 3；再扩到 8：Position 仍 3、新字节全 0、前 3 字节保留 |
| `ReadBytes(n)` vs `ReadInt32()` 遇 EOF | `ReadBytes` 返回实际剩余字节（可少于 n）不抛错；定长 `ReadInt32` 字节不足抛 `EndOfStreamException` 且消费掉剩余字节 | 3 字节流 `ReadBytes(10)` 返回长度 3；`ReadInt32()` 抛内层 `System.IO.EndOfStreamException` 且 Position 变为 3 |
| `MemoryStream(byte[])` 与 `publiclyVisible` 五参构造 | 包装原数组不复制、共享修改；固定容量不可 SetLength 扩容；默认不公开缓冲区 `GetBuffer()` 抛错；`publiclyVisible=$true` 才允许 GetBuffer | `MemoryStream(byte[])` 写第 0 字节后原数组 `fixed[0]` 变 99；`SetLength` 报 `NotSupportedException`；`GetBuffer` 报 `UnauthorizedAccessException` |
| `PeekChar()`、`ReadChar()`、`Seek()`、`WriteTo()`、`ToArray()` | `PeekChar` 返回整数编码不推进位置、EOF 为 -1；`ReadChar` 解码一个完整 UTF-8 字符；`Seek` 返回新位置且覆写不截断；`WriteTo` 从 0 复制全长；`ToArray` 返回有效窗口副本 | `PeekChar` 两次均 65、末尾 -1；`ReadChar` 读中文 Position 进 3；`Seek` 写回后字节为 `'187,0,0,0,170'`；`Position=3` 时 `WriteTo` 仍复制全部 4 字节 |

## 实战场景：编写自定义二进制文件/网络包解析器时避免格式错位、流提前关闭与缓冲区误用

解析自定义二进制协议或文件格式时，最常犯的错误是**字符串编码格式不对齐**：标准 .NET `BinaryWriter.Write('abc')` 用的是「7 位变长字节长度前缀 + UTF-8 字节」，而很多外部协议（比如网络协议 RFC、C++ 结构体、Python `struct.pack`）用的是「固定 4 字节小端 uint32 长度前缀 + 字符串字节」或者「固定 32 字节定长补零字符串」！如果你用 `BinaryWriter.Write($s)` 去拼一个和 C 程序对接的数据包，对方按 uint32 读长度时第一个字节读到的是长度（比如 4）后面紧跟的是你的字符串 ASCII 字节 `'a'`——对方会把 `'a'` 当成 uint32 高位字节读出一个天文数字长度！所以对接外部格式时一定要先弄清楚字符串字段到底是哪种编码约定：是 BinaryWriter 风格就用配套 `Write($s)`/`ReadString()`（内部就是 7-bit 变长编码长度）；是固定 4 字节长度前缀就自己写 `$bw.Write([int]$byteCount)` 再写 `$bw.Write($utf8Bytes)`（分两条语句写 byteCount 和 byte[] 原始字节，不要用自动加前缀的 string 重载！）；是定长字段就用固定长度数组补零。本机实测 `'中文A'` 前缀字节是 `7`（按 UTF-8 **字节数**而非字符数 3），这也提醒你计算多语言字符串前缀时必须用 `Encoding.UTF8.GetByteCount($s)` 而不是 `$s.Length`（PowerShell 字符串 `.Length` 是 UTF-16 代码单元数）！

第二个常见坑是**流生命周期被读写器顺手关掉**：比如你写了一个函数接收外部传进来的 `Stream`（可能是 `FileStream`、网络 `NetworkStream` 或调用方共享的 `MemoryStream`），在函数内部 `New-Object System.IO.BinaryWriter $stream` 然后用完 `$bw.Dispose()`——默认 `leaveOpen=$false` 会把调用方还要接着用的流一起关掉，调用方下一行往流里写数据就炸 `ObjectDisposedException`（本机实测默认构造 Dispose 后 `CanRead` 立即变 False）。所以**在工具函数内部创建 `BinaryWriter`/`BinaryReader` 包装外部流时，养成一律用三参数构造并传 `leaveOpen = $true` 的习惯**（本机实测 PS 5.1 下 `[System.IO.BinaryWriter]::new($ms, [Text.Encoding]::UTF8, $true)` 完全可用，注意编码参数不能省略——三参构造要求显式传一个 Encoding，想默认 UTF-8 就传 `[System.Text.Encoding]::UTF8`，它不带 BOM 写入到字节流里）。然后在 `try/finally` 中 Dispose 读写器本身，把底层流的 Dispose 留给真正拥有它的外层调用方。

第三个高频坑来自 `MemoryStream` 和 PowerShell 数组合并特性的叠加：一是想直接改字节数组内容时用 `MemoryStream($arr)` 很快（共享内存零拷贝、写进去直接改原数组，本机实测 `fixed[0]` 立即变），但要知道它是**固定容量不可扩容**的（`SetLength` 超界抛 `NotSupportedException`），而且想拿 `GetBuffer()` 拿裸数组时必须用第 5 参 `publiclyVisible=$true` 的构造器（默认直接报 `UnauthorizedAccessException`）；平时只是想把 `MemoryStream` 里已写入的字节取出来，**直接用 `$ms.ToArray()` 最省心最安全**——它不受 `publiclyVisible` 限制、不受当前 `Position` 影响（本机验证 `Position` 在末尾或任意位置时 `ToArray()` 都返回长度等于 `Length` 的完整有效内容副本，非零 Origin 窗口也精确截取窗口段），唯一小代价是多做一次数组复制。二是读取二进制包时如果包声明的负载长度来自不可信输入（比如报文头里写了个 `len = 2000000000` 的 `Int32`），千万不要不加检查直接 `ReadBytes($len)` 或分配 `New-Object byte[] $len`——先检查 `$len` 是否在业务合理上限内以及是否超过流剩余字节数 `$ms.Length - $ms.Position`（本机实测超剩余长度 `ReadInt32` 直接抛 `EndOfStreamException` 并把 Position 推到末尾），防止恶意畸形包头撑爆内存或导致后续字段读取全部错位。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$lines = New-Object System.Collections.Generic.List[string]
function Add-Out($k, $v) {
    if ($v -is [bool]) { $s = $v.ToString().ToLower() } else { $s = [string]$v }
    $lines.Add(("{0}={1}" -f $k, $s))
}

$ms = [System.IO.MemoryStream]::new()
$bw = [System.IO.BinaryWriter]::new($ms, [System.Text.Encoding]::UTF8, $true)
$bw.Write([int]123456)
$bw.Write([uint16]65535)
$bw.Write([byte]7)
$bw.Write('中文A')
$bw.Write([single]1.5)
$bw.Flush()
$bytes = $ms.ToArray()
$hex4 = ($bytes[0..3] | ForEach-Object { $_.ToString('x2') }) -join ''
Add-Out 'binarywriter_int32_little_endian_uint16_byte_utf8_string_lenprefix_and_single_lengths_bool' (($bytes.Length -eq 19) -and ($hex4 -eq '40e20100') -and ($bytes[6] -eq 7) -and ($bytes[7] -eq 7) -and ($bytes[8] -eq 228) -and ($ms.Position -eq 19))

$msR = [System.IO.MemoryStream]::new()
$bwR = [System.IO.BinaryWriter]::new($msR, [System.Text.Encoding]::UTF8, $true)
$bwR.Write([int]123456)
$bwR.Write([uint16]65535)
$bwR.Write([byte]7)
$bwR.Write('中文A')
$bwR.Write([single]1.5)
$bwR.Flush()
$msR.Position = 0
$brR = [System.IO.BinaryReader]::new($msR, [System.Text.Encoding]::UTF8, $true)
$iV = $brR.ReadInt32()
$uV = $brR.ReadUInt16()
$bV = $brR.ReadByte()
$sV = $brR.ReadString()
$fV = $brR.ReadSingle()
Add-Out 'binaryreader_matching_read_methods_roundtrip_values_and_end_position_equals_length_bool' (($iV -eq 123456) -and ($uV -eq 65535) -and ($bV -eq 7) -and ($sV -eq '中文A') -and ($fV -eq [single]1.5) -and ($msR.Position -eq 19) -and ($msR.Length -eq 19))
$brR.Dispose()
$bwR.Dispose()
$msR.Dispose()

$msStr = [System.IO.MemoryStream]::new()
$bwStr = [System.IO.BinaryWriter]::new($msStr, [System.Text.Encoding]::UTF8, $true)
$bwStr.Write('a')
$bwStr.Flush()
$bStr = $msStr.ToArray()
Add-Out 'binarywriter_write_single_char_string_writes_2_bytes_prefix1_plus_97_bool' (($bStr.Length -eq 2) -and ($bStr[0] -eq 1) -and ($bStr[1] -eq 97))
$bwStr.Dispose()
$msStr.Dispose()

$msLO = [System.IO.MemoryStream]::new()
$bwLO = [System.IO.BinaryWriter]::new($msLO, [System.Text.Encoding]::UTF8, $true)
$bwLO.Dispose()
$okLO = $msLO.CanRead -and $msLO.CanWrite
$msLO.Dispose()

$msDef = [System.IO.MemoryStream]::new()
$bwDef = [System.IO.BinaryWriter]::new($msDef)
$bwDef.Dispose()
$okDef = -not $msDef.CanRead

$props = ($bw.GetType().GetProperties() | Where-Object { $_.GetGetMethod() -ne $null } | ForEach-Object { $_.Name }) -join ','
Add-Out 'leaveOpen_true_keeps_stream_open_default_false_closes_and_basestream_property_bool' ($okLO -and $okDef -and ($props -eq 'BaseStream') -and ($bw.BaseStream -eq $ms))
$bw.Dispose()
$ms.Dispose()

$msLen = [System.IO.MemoryStream]::new()
$src5 = [byte[]](10, 20, 30, 40, 50)
$msLen.Write($src5, 0, 5)
$msLen.SetLength(3)
$okShrink = ($msLen.Length -eq 3) -and ($msLen.Position -eq 3) -and ($msLen.ToArray().Length -eq 3)
$msLen.SetLength(8)
$a8 = $msLen.ToArray()
$zerosOk = (($a8[3..7] | Where-Object { $_ -ne 0 }).Count -eq 0)
Add-Out 'memorystream_setlength_shrink_clamps_position_grow_zero_fills_and_keeps_prefix_bool' ($okShrink -and ($msLen.Length -eq 8) -and ($msLen.Position -eq 3) -and $zerosOk -and ($a8[0] -eq 10) -and ($a8[2] -eq 30))
$msLen.Dispose()

$msShort = [System.IO.MemoryStream]::new([byte[]](1, 2, 3))
$brS = [System.IO.BinaryReader]::new($msShort)
$few = $brS.ReadBytes(10)
$msShort.Position = 0
$eofInner = ''
try { $null = $brS.ReadInt32() } catch { $eofInner = $_.Exception.InnerException.GetType().FullName }
Add-Out 'readbytes_partial_returns_available_3_readint32_short_throws_EndOfStreamException_pos3_bool' (($few.Length -eq 3) -and ($eofInner -eq 'System.IO.EndOfStreamException') -and ($msShort.Position -eq 3))
$brS.Dispose()

$fixed = [byte[]](10, 20, 30, 40)
$msF = [System.IO.MemoryStream]::new($fixed)
$msF.WriteByte(99)
$setLenInner = ''
try { $msF.SetLength(8) } catch { $setLenInner = $_.Exception.InnerException.GetType().FullName }
$gbInner = ''
try { $null = $msF.GetBuffer() } catch { $gbInner = $_.Exception.InnerException.GetType().FullName }
Add-Out 'memorystream_bytearray_wraps_in_place_writable_but_fixed_capacity_non_exposable_bool' (($msF.CanWrite) -and ($fixed[0] -eq 99) -and ($msF.Capacity -eq 4) -and ($msF.Length -eq 4) -and ($setLenInner -eq 'System.NotSupportedException') -and ($gbInner -eq 'System.UnauthorizedAccessException'))
$msF.Dispose()

$arrPub = [byte[]](1, 2, 3, 4)
$msPub = [System.IO.MemoryStream]::new($arrPub, 0, 4, $true, $true)
$bufPub = $msPub.GetBuffer()
$msPub.Position = 1
$msPub.WriteByte(42)
$msD = [System.IO.MemoryStream]::new()
$msD.WriteByte(1)
Add-Out 'publiclyVisible_true_allows_GetBuffer_shares_array_and_default_capacity_256_bool' (($bufPub.Length -eq 4) -and ($arrPub[1] -eq 42) -and ($msD.GetBuffer().Length -ge 256))
$msPub.Dispose()
$msD.Dispose()

Write-Output ($lines -join "`n")
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
binarywriter_int32_little_endian_uint16_byte_utf8_string_lenprefix_and_single_lengths_bool=true
binaryreader_matching_read_methods_roundtrip_values_and_end_position_equals_length_bool=true
binarywriter_write_single_char_string_writes_2_bytes_prefix1_plus_97_bool=true
leaveOpen_true_keeps_stream_open_default_false_closes_and_basestream_property_bool=true
memorystream_setlength_shrink_clamps_position_grow_zero_fills_and_keeps_prefix_bool=true
readbytes_partial_returns_available_3_readint32_short_throws_EndOfStreamException_pos3_bool=true
memorystream_bytearray_wraps_in_place_writable_but_fixed_capacity_non_exposable_bool=true
publiclyVisible_true_allows_GetBuffer_shares_array_and_default_capacity_256_bool=true
```

![PowerShell BinaryWriter/BinaryReader 与 MemoryStream 实测：小端序、7 位长度前缀、leaveOpen 与缓冲区暴露 终端实测输出截图](/images/ps-binaryreader-writer-memorystream-output.png)

基础脚本 8 行全部为 `true`（在 `$ErrorActionPreference = 'Stop'` 下所有流在操作后显式 Dispose 清理）。第 1 行 `binarywriter_int32_little_endian_uint16_byte_utf8_string_lenprefix_and_single_lengths_bool=true` 精确核对总长 `19`、小端 hex `'40e20100'`、字符串前缀 `7` 与 UTF-8 首字节 `228`；第 2 行验证 5 个类型读回值精确相等且读完 Position 精确为 `19`；第 3 行验证 `Write('a')` 精确产出 2 字节 `[1, 97]`。第 4 行同时核对 `leaveOpen = $true` 保流、`leaveOpen` 默认 False 关流、公开实例属性名拼接精确为 `'BaseStream'` 及 `BaseStream` 引用等于原流；第 5 行验证 `SetLength` 缩容 Position 钳制与扩容补零；第 6 行对比 `ReadBytes` 部分返回与 `ReadInt32` 抛内层 `EndOfStreamException` 且 Position 推到 `3`；第 7 行验证 `MemoryStream(byte[])` 共享原数组写 `99` 成功、`SetLength` 抛 `NotSupportedException`、`GetBuffer` 抛 `UnauthorizedAccessException`；第 8 行验证 `publiclyVisible = $true` 下 `GetBuffer` 返回长度 4 且共享数组以及默认流容量至少 256。

## 常见报错与排查对照

使用 `BinaryWriter`、`BinaryReader`、`MemoryStream` 时的常见异常与原因，对照下表排查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 写了一段字符串给对方程序解析，对方读出巨大或错位的长度 | `Write(string)` 自带的是 7 位变长前缀不是固定 4 字节 Int32 长度，且长度按 UTF-8 字节数算 | 严格按协议规范：协议要求 `int32+utf8` 就手动先 `Write([int]$byteLen)` 再 `Write($utf8Bytes)` |
| 读写器用完 Dispose 后，再访问传入的 MemoryStream/FileStream 报 ObjectDisposedException | 默认构造函数 `leaveOpen` 为 False，Dispose 读写器会连带关闭底层流 | 使用三参数构造显式传 `$true`（`leaveOpen=$true`），流生命周期由外层统一管理 |
| 对 `MemoryStream($byteArray)` 调 `GetBuffer()` 报 `UnauthorizedAccessException`（无法访问内部缓冲区） | `MemoryStream(byte[])` 默认构造的 `publiclyVisible` 为 False，禁止暴露底层数组引用 | 用五参构造器 `::new($arr, 0, $arr.Length, $true, $true)`，或改用返回副本的 `ToArray()` |
| 往 `MemoryStream($byteArray)` 写数据或 `SetLength` 报 `NotSupportedException` | 包装现有 `byte[]` 的流容量固定为数组大小，不能扩容（尽管 `CanWrite` 为 True） | 需要扩容追加就改用默认无参 `MemoryStream()` 让它自动扩容（初始容量 256） |
| `ReadBytes(100)` 返回的数组长度只有几十字节，后续直接按 100 索引越界 | 流剩余字节不足时 `ReadBytes` 只返回实际读到的部分，不保证凑满请求长度 | 检查 `$arr.Length -eq $expected`；定长结构体用 `ReadInt32` 等方法或循环读满缓冲（不足抛 `EndOfStreamException`） |
| 调 `$bw.OutStream` 或 `$bw.Encoding` 拿到空值后续报错 | PS 5.1 对应 .NET Framework `BinaryWriter` 公开属性是 `BaseStream`（非 `OutStream`），公开实例属性仅此一个 | 用 `$bw.BaseStream` 拿底层流；编码参数在构造器里自己保存或传 UTF-8 常量 |

## 进阶实测：`PeekChar` 前瞻不消费、UTF-8 多字节 `ReadChar` 步进、`Seek` 覆写、`WriteTo` 与幂等释放

进阶脚本 6 项检查全部为 `true`，补齐二进制流定位、前瞻、跨流复制与对象释放的边界行为。

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$lines = New-Object System.Collections.Generic.List[string]
function Add-Out($k, $v) {
    if ($v -is [bool]) { $s = $v.ToString().ToLower() } else { $s = [string]$v }
    $lines.Add(("{0}={1}" -f $k, $s))
}

$msP = [System.IO.MemoryStream]::new([byte[]](65, 66))
$brP = [System.IO.BinaryReader]::new($msP)
$pk1 = $brP.PeekChar()
$pk2 = $brP.PeekChar()
$c1 = $brP.ReadChar()
$posAfterOne = $msP.Position
$c2 = $brP.ReadChar()
$pkEnd = $brP.PeekChar()
$posEnd = $msP.Position
Add-Out 'peekchar_does_not_advance_and_returns_1_at_eof_readchar_consumes_1_byte_ascii_bool' (($pk1 -eq 65) -and ($pk2 -eq 65) -and ([int]$c1 -eq 65) -and ($posAfterOne -eq 1) -and ([int]$c2 -eq 66) -and ($pkEnd -eq -1) -and ($posEnd -eq 2))
$brP.Dispose()
$msP.Dispose()

$msCN = [System.IO.MemoryStream]::new([System.Text.Encoding]::UTF8.GetBytes('中'))
$brCN = [System.IO.BinaryReader]::new($msCN)
$cnCh = $brCN.ReadChar()
Add-Out 'readchar_utf8_multibyte_reads_full_char_and_advances_3_bytes_bool' (($cnCh -eq '中') -and ($msCN.Position -eq 3))
$brCN.Dispose()
$msCN.Dispose()

$msS = [System.IO.MemoryStream]::new()
$bwS = [System.IO.BinaryWriter]::new($msS, [System.Text.Encoding]::UTF8, $true)
$bwS.Write([int]0)
$seekEndRet = $bwS.Seek(0, [System.IO.SeekOrigin]::End)
$bwS.Write([byte]0xAA)
$lenAfterEnd = $msS.Length
$seekBegRet = $bwS.Seek(0, [System.IO.SeekOrigin]::Begin)
$bwS.Write([byte]0xBB)
$bwS.Flush()
$bArr = $msS.ToArray()
Add-Out 'binarywriter_seek_returns_new_position_overwrites_bytes_without_truncating_stream_bool' (($seekEndRet -eq 4) -and ($lenAfterEnd -eq 5) -and ($seekBegRet -eq 0) -and (($bArr -join ',') -eq '187,0,0,0,170'))
$bwS.Dispose()
$msS.Dispose()

$msW = [System.IO.MemoryStream]::new()
$src = [byte[]](11, 22, 33, 44)
$msW.Write($src, 0, 4)
$msW.Position = 3
$target = [System.IO.MemoryStream]::new()
$msW.WriteTo($target)
Add-Out 'memorystream_writeto_copies_entire_content_from_start_ignoring_current_position_bool' (($target.Length -eq 4) -and (($target.ToArray() -join ',') -eq '11,22,33,44'))
$target.Dispose()
$msW.Dispose()

$arrPriv = [byte[]](5, 6, 7, 8)
$msPriv = [System.IO.MemoryStream]::new($arrPriv, 1, 2, $true, $false)
$privGetErr = ''
try { $null = $msPriv.GetBuffer() } catch { $privGetErr = $_.Exception.InnerException.GetType().FullName }
$privToArr = $msPriv.ToArray()
Add-Out 'memorystream_nonexposable_ctor_GetBuffer_fails_unauthorized_but_ToArray_works_bool' (($privGetErr -eq 'System.UnauthorizedAccessException') -and ($privToArr.Length -eq 2) -and ($privToArr[0] -eq 6) -and ($privToArr[1] -eq 7))
$msPriv.Dispose()

$msTw = [System.IO.MemoryStream]::new()
$bwTw = [System.IO.BinaryWriter]::new($msTw)
$bwTw.Write([int]7)
$bwTw.Dispose()
$bwTw.Dispose()
$doubleDisposedOk = $true
try { $msTw.Dispose(); $msTw.Dispose() } catch { $doubleDisposedOk = $false }
Add-Out 'binarywriter_and_memorystream_dispose_are_idempotent_double_dispose_no_throw_bool' $doubleDisposedOk

Write-Output ($lines -join "`n")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
peekchar_does_not_advance_and_returns_1_at_eof_readchar_consumes_1_byte_ascii_bool=true
readchar_utf8_multibyte_reads_full_char_and_advances_3_bytes_bool=true
binarywriter_seek_returns_new_position_overwrites_bytes_without_truncating_stream_bool=true
memorystream_writeto_copies_entire_content_from_start_ignoring_current_position_bool=true
memorystream_nonexposable_ctor_GetBuffer_fails_unauthorized_but_ToArray_works_bool=true
binarywriter_and_memorystream_dispose_are_idempotent_double_dispose_no_throw_bool=true
```

`peekchar_does_not_advance_and_returns_1_at_eof_readchar_consumes_1_byte_ascii_bool=true` 在 `[65, 66]` 两字节流上精确验证：两次 `PeekChar` 都返回整数 `65`、第一次 `ReadChar` 读得 `'A'` 且 Position 变 `1`、读完 `'B'` 后 `PeekChar` 返回 `-1` 且 Position 保持 `2`。`readchar_utf8_multibyte_reads_full_char_and_advances_3_bytes_bool=true` 验证对 UTF-8 `'中'` 字节流调用一次 `ReadChar` 得到完整汉字 `'中'` 且流 Position 精确前进到 `3`（字符数与字节偏移不同，ReadChar 按 Encoding 解码字符而不是只读 1 字节）。

`binarywriter_seek_returns_new_position_overwrites_bytes_without_truncating_stream_bool=true` 验证 `Seek(0, End)` 返回 `4`、末尾追加一字节后长度 `5`、`Seek(0, Begin)` 返回 `0`、在开头覆写 `0xBB` 后字节数组精确拼接为 `'187,0,0,0,170'`（总长保持 `5` 不变）。`memorystream_writeto_copies_entire_content_from_start_ignoring_current_position_bool=true` 证明源 `MemoryStream` Position 放在 `3` 时调用 `WriteTo($target)` 仍把全部 4 字节 `'11,22,33,44'` 写入目标流（而 `Read` 方法才受 Position 影响，两者行为不要混淆）。

`memorystream_nonexposable_ctor_GetBuffer_fails_unauthorized_but_ToArray_works_bool=true` 在 `index = 1, count=2, publiclyVisible=$false` 构造下确认 `GetBuffer` 抛内层 `System.UnauthorizedAccessException` 而 `ToArray()` 正常返回有效窗口的 2 字节 `[6, 7]`（证明 `ToArray` 按 `[Origin, Origin+Length)` 区间提取而非从 0 取整个数组）。`binarywriter_and_memorystream_dispose_are_idempotent_double_dispose_no_throw_bool=true` 在 Stop 模式下连续两次 Dispose 同一 `BinaryWriter` 和 `MemoryStream` 均无异常。

## 注意事项与适用边界

- `BinaryWriter`/`BinaryReader` 不是线程安全的——同一个流上并发读写会同时推进共享 `Position` 导致字节交错错乱；多线程写同一输出流请在应用层加锁或每个任务独立流。
- `MemoryStream` 默认扩容策略在频繁追加写入时会按倍数重新分配内部数组（旧数组变垃圾回收对象）——预计要写入很大体积数据（如几十 MB）时建议构造器直接传预估 `capacity` 初始容量（`[MemoryStream]::new($estimatedSize)`）减少扩容拷贝。
- 把 `MemoryStream` 数据写入文件时用 `System.IO.File]::WriteAllBytes($path, $ms.ToArray())` 即可（小中等体积最方便），大文件可直接 `$ms.WriteTo($fileStream)` 避免额外 `ToArray` 复制，但注意调用前不必手动改 Position（`WriteTo` 自动从 0 写全长）。
- 若读的是跨平台/跨语言二进制格式，务必显式确认字节序（.NET BinaryReader/Writer 固定小端；大端网络字节序 Big-Endian 需自行用 `IPAddress.HostToNetworkOrder` 或字节反转数组处理），本篇所有小端序字节断言均以本机实测为准。
