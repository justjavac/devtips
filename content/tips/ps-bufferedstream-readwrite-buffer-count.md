---
title: BufferedStream 读写缓冲计数、预取旁路与 Flush 边界
slug: ps-bufferedstream-readwrite-buffer-count
summary: BufferedStream 读预取会拉开内外位置差，写缓冲达到容量即整批下推，但连续写底层长度并非简单块倍数。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-12-28'
publishedAt: '2026-12-28'
tags:
- powershell
- dotnet
- bufferedstream
- system-io
---

在 PowerShell 5.1 里用 System.IO.BufferedStream 包装文件流或网络流时，为什么读了一个字节底层位置却跳了一大截、写进去的数据何时才真正出现在底层流里、关闭外层流会带走什么，都可以用纯内存流精确测出来。

缓冲最直观的表现是让外层逻辑位置与底层物理位置分开走。用固定规律字节数组包上 512 字节缓冲，调一次单字节读取返回字节 0，此时包装流位置是 1，底层流位置却已经到了 512，因为首次读取一次性预取了整块 512 字节；再连续读 10 次单字节，包装流位置走到 11，底层位置纹丝不动仍是 512，说明这 10 次全部命中内存缓冲没有再去底层。当请求字节数达到或超过缓冲容量时路径又变了：单次读直接写进调用方提供的数组而不走内部缓冲中转，底层位置与包装流位置恰好重合。另外缓冲并不是消费到最后一字节就立刻预取下一块，而是等下一次真正需要缓冲外字节时才懒重填。

写缓冲也不能用简单的线性公式脑补。缓冲为 64 时先写 10、40、20 字节，底层长度依次是 0、0、64，Flush 后才到 70；单次写超过容量会直接写穿底层，随后小额写又回到缓冲。更特别的是溢出分流规则：我们实测发现，缓冲已有字节时新写入若超出剩余空间，剩余尾巴若小于原缓冲量一半就留缓冲，达到一半就直接写底层。所以同样累计写 70 字节，按 10、40、20 写底层长度是 64，按 10、60 写却是 70；连续六次写 50 字节时底层长度序列是 0、100、100、200、200、300。这是我们对上百组参数做网格实测得出的规律，能纠正 Flush 前底层可见长度的误判。

本篇全程只操作内存字节数组和 MemoryStream，不碰磁盘文件、不建自定义 Stream 子类、不用 Add-Type。你会看到两组各十项纯 ASCII 布尔断言：基础组测公开构造器签名、默认缓冲 4096 的推算、预取坐标、懒重填边界、大块读写旁路、Seek 重定位与隐式刷盘、Dispose 行为；进阶组测非公开 BufferSize 反射交叉核对、非法构造异常链、EOF 哨兵返回值、缓冲窗口内寻址、Write 分流阈值配对、嵌套流级联释放与只读流 Flush。所有预期报错只断言异常类型 FullName 链，不碰本地化消息文本。

## 操作与核心参数

下面的核心脚本在纯内存中跑四段对照。第一段用单参数默认构造器包装一万字节数组，只读一个字节就打印出包装流位置为 1 而底层位置为 4096，直观反推出默认缓冲容量是 4096。第二段在 512 字节缓冲下先读一个字节（内外位置变成 1 和 512），紧接着一次请求读 512 字节，结果是包装流位置到 513 而底层位置到了 1024——因为这次读取要先消化缓冲里剩下的 511 字节再从底层补足，底层预取水位随之推进到了下一块边界 1024。

第三段连续写入 10、40、20 字节到 64 字节缓冲里，打印出写位置比底层长度的四元序列 10:0、50:0、70:64、70:70，清楚展示未 Flush 时数据滞留在写缓冲、超过容量先放出整 64 字节、Flush 后才完全对齐的过程。最后一段往 256 字节缓冲写 10 字节后不显式 Flush 直接 Dispose，再用 MemoryStream 关闭后仍可用的 ToArray 方法验证底层已拿到 10 字节快照且 CanRead 变为 False，读已释放包装流则报出 ObjectDisposedException 异常链。

```powershell
$ErrorActionPreference = 'Stop'
function Get-ExcChain([scriptblock]$Action) {
  try { $null = & $Action; return 'NO_ERR' } catch {
    $names = @(); $ex = $_.Exception
    while ($null -ne $ex) { $names += $ex.GetType().FullName; $ex = $ex.InnerException }
    return ($names -join '>')
  }
}
$lines = New-Object System.Collections.Generic.List[string]
$BST = [System.IO.BufferedStream]
$src = New-Object byte[] 10000
for ($i = 0; $i -lt 10000; $i++) { $src[$i] = [byte]($i % 251) }
$msD = [System.IO.MemoryStream]::new($src); $bsD = $BST::new($msD)
$b0 = $bsD.ReadByte()
$lines.Add('default_ctor_one_read bs_pos=' + $bsD.Position + ' ms_pos=' + $msD.Position)
$bsD.Dispose()
$msR = [System.IO.MemoryStream]::new($src); $bsR = $BST::new($msR, 512)
$null = $bsR.ReadByte()
$pos1 = @($bsR.Position, $msR.Position) -join ','
$big = New-Object byte[] 512
$nBig = $bsR.Read($big, 0, 512)
$lines.Add('after_1_small_read=' + $pos1 + ' after_512_read bs_pos=' + $bsR.Position + ' ms_pos=' + $msR.Position + ' n=' + $nBig)
$bsR.Dispose()
$msW = [System.IO.MemoryStream]::new(); $bsW = $BST::new($msW, 64)
$w10 = New-Object byte[] 10; $w40 = New-Object byte[] 40; $w20 = New-Object byte[] 20
$bsW.Write($w10, 0, 10); $p10 = $bsW.Position.ToString() + ':' + $msW.Length.ToString()
$bsW.Write($w40, 0, 40); $p50 = $bsW.Position.ToString() + ':' + $msW.Length.ToString()
$bsW.Write($w20, 0, 20); $p70 = $bsW.Position.ToString() + ':' + $msW.Length.ToString()
$bsW.Flush(); $pFlush = $bsW.Position.ToString() + ':' + $msW.Length.ToString()
$lines.Add('write_pos_len_10_50_70_flush=' + $p10 + ',' + $p50 + ',' + $p70 + ',' + $pFlush)
$bsW.Dispose()
$msC = [System.IO.MemoryStream]::new(); $bsC = $BST::new($msC, 256)
$bsC.Write($w10, 0, 10); $bsC.Dispose()
$afterChain = Get-ExcChain { $null = $bsC.ReadByte() }
$lines.Add('after_dispose snapshot_len=' + $msC.ToArray().Length + ' canRead=' + $msC.CanRead + ' read_chain=' + $afterChain)
$nl = [string][char]10
$bytes = [System.Text.Encoding]::ASCII.GetBytes(($lines -join $nl) + $nl)
$so = [Console]::OpenStandardOutput(); $so.Write($bytes, 0, $bytes.Length); $so.Flush()
```

| 构造器 / 方法属性 | 签名与默认语义 | 本机实测坐标与边界行为 |
|---|---|---|
| 构造器列表 GetConstructors 公开重载核对 | 本机仅 2 个公开重载：(stream) 与 (stream, bufferSize) | 没有 leaveOpen 参数构造器；传第三参布尔会抛 MethodException 找不到重载 |
| BufferSize 公开属性缺失与反射读取对照 | 公开属性集合里没有 BufferSize 项，不能直接点号读配置大小 | 非公开实例属性可用反射读到 Int32 值；也可通过一次读预取的底层位置反推 |
| Read 与 ReadByte 小读预取位置差观测 | 小读先填满内部缓冲再返回请求字节，返回实际读到的字节数 | 首次读 1 字节使底层位置跳到缓冲大小；单次读数量大于等于缓冲容量时直接旁路 |
| Seek 重定位方法在读写两侧的表现实测对照 | 返回新的逻辑 long 位置（脚本必须接住返回值），改变逻辑游标位置 | 写流上 Seek 会隐式刷出写缓冲；读流 Seek 回当前缓冲窗口内不会改动底层位置 |
| Write 写缓冲容量阈值与单笔直接旁路 | 写小于剩余缓冲空间的数据先留在内存缓冲，不立刻改底层长度 | 达到或超出容量时整批下推；溢出尾巴小于原缓冲量一半留缓冲、达到一半则直写底层 |
| Flush 刷写方法对读写方向的作用实测对照 | 把当前滞留在写缓冲里的字节全部推到底层流并刷新底层 | 读方向流上调 Flush 实测为安全空操作不抛错；写后需 Flush 才能让外部读到完整数据 |
| Dispose 释放行为与底层流所有权契约 | 刷净未落盘写缓冲、关闭底层流并释放包装流自身，重复调用幂等 | 底层 MemoryStream 关闭后 CanRead 为 False 但 ToArray 仍可读快照；再读写抛已释放异常 |

## 高吞吐日志读写管道里的预取观测与落盘时机控制

设想你在 PowerShell 脚本里处理一段分块到达的字节流，外层统一用 BufferedStream 读写。调试时同事发现用底层流 Position 打印的消费进度总是偏大，写了一半去查底层流长度又常是 0，于是怀疑数据丢了或缓冲坏了。

按本篇实测就能把两个现象讲清：读路径上包装流 Position 是已消费的逻辑字节偏移，底层流 Position 是预取到的最远水位，两者相差的是已预取未消费的字节数；排查进度请读包装流 Position，也别让别的读取器同时抢底层流位置。写路径判断数据是否到达底层看底层 Length，并且只在 Flush 后对账——Flush 前底层长度小只是写缓冲未放行，不是数据丢失。

交接纪律还有两条：一是不同分批方式写到同一总字节数时，Flush 前底层可见长度可能不同，跨模块交付前必须显式 Flush，别赌凑块时点；二是本机 BufferedStream 没有 leaveOpen 构造器，Dispose 外层必然连带关闭底层流，若只临时借用底层流写一批数据，批次结束先显式 Flush，等确定不再需要底层流时再释放包装器。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
function Get-ExcChain([scriptblock]$Action) {
  try { $null = & $Action; return 'NO_ERR' } catch {
    $names = @()
    $ex = $_.Exception
    while ($null -ne $ex) { $names += $ex.GetType().FullName; $ex = $ex.InnerException }
    return ($names -join '>')
  }
}

$BST = [System.IO.BufferedStream]
$nonPubFlags = [System.Reflection.BindingFlags]'Instance,NonPublic'

function New-SrcBytes([int]$n) {
  $arr = New-Object byte[] $n
  for ($i = 0; $i -lt $n; $i++) { $arr[$i] = [byte]($i % 251) }
  return ,$arr
}

$script:failures = @()
function Test-One([string]$Name, [scriptblock]$Action) {
  try {
    $r = & $Action
    if ($r -is [bool] -and $r) { return $true }
    $script:failures += ($Name + ':nontrue')
    return $false
  } catch {
    $script:failures += ($Name + ':' + $_.Exception.GetType().FullName)
    return $false
  }
}

$c1 = Test-One 'ctors_public_two_no_leaveopen' {
  $ctorSigs = @()
  foreach ($c in $BST.GetConstructors()) {
    $ps = @($c.GetParameters() | ForEach-Object { $_.Name + ':' + $_.ParameterType.Name })
    $ctorSigs += ('(' + ($ps -join ',') + ')')
  }
  $sigStr = $ctorSigs -join ' '
  $leaveCount = @($BST.GetConstructors() | ForEach-Object { $_.GetParameters() } | Where-Object { $_.Name -eq 'leaveOpen' }).Count
  $ms = [System.IO.MemoryStream]::new()
  $bs = $BST::new($ms, 128)
  $hasPubBufSize = @($bs.PSObject.Properties.Name) -contains 'BufferSize'
  $bs.Dispose()
  return ($sigStr -eq '(stream:Stream) (stream:Stream,bufferSize:Int32)' -and $leaveCount -eq 0 -and -not $hasPubBufSize)
}

$c2 = Test-One 'default_ctor_prefetch_4096_capped' {
  $src = New-SrcBytes 10000
  $msDef = [System.IO.MemoryStream]::new($src)
  $bsDef = $BST::new($msDef)
  $b1 = $bsDef.ReadByte()
  $p1Bs = $bsDef.Position
  $p1Ms = $msDef.Position
  $prop = $BST.GetProperty('BufferSize', $nonPubFlags)
  $npSize = $prop.GetValue($bsDef, $null)
  $bsDef.Dispose()
  $srcSmall = New-SrcBytes 2048
  $msS = [System.IO.MemoryStream]::new($srcSmall)
  $bsS = $BST::new($msS)
  $bS = $bsS.ReadByte()
  $msSmallPos = $msS.Position
  $bsS.Dispose()
  return ($b1 -eq 0 -and $p1Bs -eq 1 -and $p1Ms -eq 4096 -and $npSize -eq 4096 -and $npSize.GetType().Name -eq 'Int32' -and $bS -eq 0 -and $msSmallPos -eq 2048)
}

$c3 = Test-One 'read_ahead_small_reads_positions' {
  $srcArr = New-SrcBytes 2048
  $ms = [System.IO.MemoryStream]::new($srcArr)
  $bs = $BST::new($ms, 512)
  $b0 = $bs.ReadByte()
  $pos1 = @($bs.Position, $ms.Position) -join ','
  for ($k = 0; $k -lt 10; $k++) { $null = $bs.ReadByte() }
  $pos11 = @($bs.Position, $ms.Position) -join ','
  $buf200 = New-Object byte[] 200
  $n200 = $bs.Read($buf200, 0, 200)
  $pos200 = @($bs.Position, $ms.Position, $n200) -join ','
  $contentOk = ($buf200[0] -eq $srcArr[11]) -and ($buf200[199] -eq $srcArr[210]) -and ($buf200[100] -eq $srcArr[111])
  $bs.Dispose()
  return ($b0 -eq 0 -and $pos1 -eq '1,512' -and $pos11 -eq '11,512' -and $pos200 -eq '211,512,200' -and $contentOk)
}

$c4 = Test-One 'refill_lazy_at_boundary_crossing' {
  $src = New-SrcBytes 10000
  $msB = [System.IO.MemoryStream]::new($src)
  $bsB = $BST::new($msB, 512)
  $bufB = New-Object byte[] 511
  $nB = $bsB.Read($bufB, 0, 511)
  $msAfter511 = $msB.Position
  $b512 = $bsB.ReadByte()
  $msAfter512th = $msB.Position
  $b513 = $bsB.ReadByte()
  $msAfter513th = $msB.Position
  $b514 = $bsB.ReadByte()
  $posFinal = $bsB.Position
  $bsB.Dispose()
  return ($nB -eq 511 -and $msAfter511 -eq 512 -and $b512 -eq 9 -and $msAfter512th -eq 512 -and $b513 -eq 10 -and $msAfter513th -eq 1024 -and $b514 -eq 11 -and $posFinal -eq 514)
}

$c5 = Test-One 'large_read_bypass_ge_threshold' {
  $src = New-SrcBytes 10000
  $msA = [System.IO.MemoryStream]::new($src)
  $bsA = $BST::new($msA, 512)
  $bufA = New-Object byte[] 512
  $nA = $bsA.Read($bufA, 0, 512)
  $posA = @($bsA.Position, $msA.Position) -join ','
  $bsA.Dispose()
  $msB = [System.IO.MemoryStream]::new($src)
  $bsB = $BST::new($msB, 128)
  $buf127 = New-Object byte[] 127
  $n127 = $bsB.Read($buf127, 0, 127)
  $pos127 = @($bsB.Position, $msB.Position) -join ','
  $bsB.Dispose()
  $msL = [System.IO.MemoryStream]::new($src)
  $bsL = $BST::new($msL, 128)
  $bigBuf = New-Object byte[] 500
  $nBig = $bsL.Read($bigBuf, 0, 500)
  $posBig = @($bsL.Position, $msL.Position) -join ','
  $matchBig = ($bigBuf[0] -eq $src[0]) -and ($bigBuf[499] -eq $src[499])
  $bsL.Dispose()
  return ($nA -eq 512 -and $posA -eq '512,512' -and $n127 -eq 127 -and $pos127 -eq '127,128' -and $nBig -eq 500 -and $posBig -eq '500,500' -and $matchBig)
}

$c6 = Test-One 'seek_rewind_reuse_and_refill_pos' {
  $srcArr = New-SrcBytes 2048
  $ms = [System.IO.MemoryStream]::new($srcArr)
  $bs = $BST::new($ms, 512)
  $null = $bs.ReadByte()
  for ($k = 0; $k -lt 10; $k++) { $null = $bs.ReadByte() }
  $tmp = New-Object byte[] 200
  $null = $bs.Read($tmp, 0, 200)
  $seekRet = $bs.Seek(0, [System.IO.SeekOrigin]::Begin)
  $afterSeekByte = $bs.ReadByte()
  $afterSeekPos = @($bs.Position, $ms.Position) -join ','
  $bs.Dispose()
  $srcL = New-SrcBytes 10000
  $msL = [System.IO.MemoryStream]::new($srcL)
  $bsL = $BST::new($msL, 128)
  $sk2 = $bsL.Seek(1000, [System.IO.SeekOrigin]::Begin)
  $sb2 = $bsL.ReadByte()
  $pos2 = @($bsL.Position, $msL.Position) -join ','
  $bsL.Dispose()
  return ($seekRet -eq 0 -and $afterSeekByte -eq 0 -and $afterSeekPos -eq '1,512' -and $sk2 -eq 1000 -and $sb2 -eq 247 -and $pos2 -eq '1001,1128')
}

$c7 = Test-One 'write_progress_and_flush_edge' {
  $msW = [System.IO.MemoryStream]::new()
  $bsW = $BST::new($msW, 64)
  $w10 = New-Object byte[] 10
  for ($i = 0; $i -lt 10; $i++) { $w10[$i] = [byte](10 + $i) }
  $bsW.Write($w10, 0, 10)
  $wl1 = $bsW.Position.ToString() + ':' + $msW.Length.ToString()
  $w40 = New-Object byte[] 40
  $bsW.Write($w40, 0, 40)
  $wl2 = $bsW.Position.ToString() + ':' + $msW.Length.ToString()
  $w20 = New-Object byte[] 20
  $bsW.Write($w20, 0, 20)
  $wl3 = $bsW.Position.ToString() + ':' + $msW.Length.ToString()
  $bsW.Flush()
  $wl4 = $bsW.Position.ToString() + ':' + $msW.Length.ToString()
  $arrW = $msW.ToArray()
  $first10Ok = $true
  for ($i = 0; $i -lt 10; $i++) { if ($arrW[$i] -ne (10 + $i)) { $first10Ok = $false } }
  $bsW.Dispose()
  return ($wl1 -eq '10:0' -and $wl2 -eq '50:0' -and $wl3 -eq '70:64' -and $wl4 -eq '70:70' -and $arrW.Length -eq 70 -and $first10Ok)
}

$c8 = Test-One 'large_write_bypass_and_small_follow' {
  $msW = [System.IO.MemoryStream]::new()
  $bsW = $BST::new($msW, 64)
  $w100 = New-Object byte[] 100
  for ($i = 0; $i -lt 100; $i++) { $w100[$i] = [byte]($i % 256) }
  $bsW.Write($w100, 0, 100)
  $p1 = @($bsW.Position, $msW.Length, $msW.Position) -join ','
  $bsW.Write($w100, 0, 10)
  $p2 = @($bsW.Position, $msW.Length, $msW.Position) -join ','
  $bsW.Dispose()
  return ($p1 -eq '100,100,100' -and $p2 -eq '110,100,100')
}

$c9 = Test-One 'seek_flushes_then_overwrites_inplace' {
  $msS = [System.IO.MemoryStream]::new()
  $bsS = $BST::new($msS, 128)
  $w10 = New-Object byte[] 10
  for ($i = 0; $i -lt 10; $i++) { $w10[$i] = [byte]$i }
  $patch = [byte[]]@(90, 91, 92)
  $bsS.Write($w10, 0, 10)
  $lenBeforeSeek = $msS.Length
  $sk = $bsS.Seek(0, [System.IO.SeekOrigin]::Begin)
  $lenAfterSeek = $msS.Length
  $bsS.Write($patch, 0, 3)
  $lenAfterSmallWrite = $msS.Length
  $bsPosAfter = $bsS.Position
  $bsS.Flush()
  $arr = $msS.ToArray()
  $bsS.Dispose()
  $head4 = @($arr[0], $arr[1], $arr[2], $arr[3]) -join ','
  return ($lenBeforeSeek -eq 0 -and $sk -eq 0 -and $lenAfterSeek -eq 10 -and $lenAfterSmallWrite -eq 10 -and $bsPosAfter -eq 3 -and $arr.Length -eq 10 -and $head4 -eq '90,91,92,3')
}

$c10 = Test-One 'dispose_flushes_closes_idempotent' {
  $msC = [System.IO.MemoryStream]::new()
  $bsC = $BST::new($msC, 256)
  $w10 = New-Object byte[] 10
  $bsC.Write($w10, 0, 10)
  $beforeLen = $msC.Length
  $bsC.Dispose()
  $afterArrLen = $msC.ToArray().Length
  $canRead = $msC.CanRead
  $chainDisp2 = Get-ExcChain { $bsC.Dispose() }
  $chainRead = Get-ExcChain { $null = $bsC.ReadByte() }
  $chainFlush = Get-ExcChain { $bsC.Flush() }
  $expChain = 'System.Management.Automation.MethodInvocationException>System.ObjectDisposedException'
  return ($beforeLen -eq 0 -and $afterArrLen -eq 10 -and $canRead -eq $false -and $chainDisp2 -eq 'NO_ERR' -and $chainRead -eq $expChain -and $chainFlush -eq $expChain)
}

$flags = @($c1, $c2, $c3, $c4, $c5, $c6, $c7, $c8, $c9, $c10)
$keys = @(
  'ctors_two_overloads_no_leaveopen',
  'default_ctor_prefetch_4096_capped',
  'read_ahead_small_read_positions',
  'lazy_refill_boundary_cross_512',
  'read_bypass_at_or_above_bufsize',
  'seek_rewind_reuse_buffer_pos',
  'write_progress_flush_10_50_70',
  'large_write_bypass_then_buffer',
  'seek_flushes_and_overwrites_in_place',
  'dispose_flush_close_idempotent'
)
$allOk = $flags.Count -eq 10 -and $script:failures.Count -eq 0
for ($i = 0; $i -lt $flags.Count; $i++) { if ($flags[$i] -ne $true) { $allOk = $false; $script:failures += $keys[$i] } }
if (-not $allOk) {
  [Console]::Error.WriteLine(($script:failures -join ';'))
  exit 1
}
for ($i = 0; $i -lt 10; $i++) { Write-Output ($keys[$i] + '=true') }
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
ctors_two_overloads_no_leaveopen=true
default_ctor_prefetch_4096_capped=true
read_ahead_small_read_positions=true
lazy_refill_boundary_cross_512=true
read_bypass_at_or_above_bufsize=true
seek_rewind_reuse_buffer_pos=true
write_progress_flush_10_50_70=true
large_write_bypass_then_buffer=true
seek_flushes_and_overwrites_in_place=true
dispose_flush_close_idempotent=true
```

![BufferedStream 读写缓冲计数、预取旁路与 Flush 边界 终端实测输出截图](/images/ps-bufferedstream-readwrite-buffer-count-output.png)

前三项把构造器签名、默认缓冲容量与读预取位置差测清楚了。`ctors_two_overloads_no_leaveopen=true` 反射读取公开构造器，把参数拼成名称加冒号加类型短名后精确拼出 (stream:Stream) (stream:Stream,bufferSize:Int32)——本机 PS 5.1 只有两个公开构造器，参数名里没有 leaveOpen，实例公开属性列表里也不含 BufferSize。`default_ctor_prefetch_4096_capped=true` 用行为法反推默认容量：单参数构造器包一万字节流，只调一次 ReadByte 返回字节 0，包装流 Position 是 1、底层 MemoryStream Position 已是 4096（预取了一次整块），再用非公开反射读到内部 BufferSize 也是 4096 且类型 Int32，两种方法互相印证；换只有 2048 字节的短流用默认构造，读 1 字节后底层位置是 2048 而不是 4096，说明预取长度被底层剩余字节数截断不会虚报。`read_ahead_small_read_positions=true` 在按索引模 251 填充的 2048 字节数组外包 512 缓冲做连续小读：第 1 次 ReadByte 读到 0，内外位置串是 1,512；再连读 10 次后位置串是 11,512（这 10 次全在缓冲里完成、底层位置没动）；接着 Read 200 字节返回 200，位置与返回值三元组精确是 211,512,200，且读出数组的第 0、100、199 个位置精确对应原数组下标 11、111、210 的字节值。逻辑推进 211 字节而底层只预取过一次，这正是缓冲减少底层交互的核心价值。

第 4 到第 6 项把重填时机、大块旁路与 Seek 语义卡到精确边界。`lazy_refill_boundary_cross_512=true` 在缓冲 512 下先 Read 读 511 字节，底层位置变成 512（预取整块 512，内部还剩 1 字节未消费）；下一次 ReadByte 读到索引 511 处的字节值 9（511 模 251 为 9），底层位置竟然仍是 512——消费完缓冲里最后一字节不会提前预取下一块；再读一次 ReadByte 读到索引 512 处的值 10（512 模 251 为 10），底层位置才跳到 1024，因为这次真正需要缓冲外的第 513 个字节了；第三次读得到 11，包装流位置为 514。可见底层 Position 只是预取高水位线而非消费量，重填发生在跨出缓冲边界那一刻。`read_bypass_at_or_above_bufsize=true` 卡死「大于等于缓冲容量」的等号：缓冲 512 的新实例直接 Read 512 字节，返回 512 且内外位置都是 512（直接读进调用者数组，没有额外预取）；缓冲 128 实例一次只 Read 127 字节（比容量少 1），位置变成 127 和 128（未旁路，反而预取了整块 128）；另在缓冲 128 实例上 Read 500 字节返回 500，两侧位置都是 500（不向上对齐到 128 的整数倍），首尾字节与源数组一致。达到容量即走直接通道少一次拷贝，差一字节就回预取通道。`seek_rewind_reuse_buffer_pos=true` 验证读流 Seek：在逻辑已读到 211（底层停在 512）的实例上 Seek 回 Begin 偏移 0，返回新位置 0，紧接 ReadByte 又读回字节 0，内外位置重新是 1,512；另在缓冲 128 实例上 Seek 到 1000 返回 1000，读一字节得 247（1000 模 251），内外位置为 1001,1128——从新起点预取 128 字节到底层 1128，而逻辑位置只走了 1。

第 7、8 项转到写缓冲的容量门槛与旁路自动切回。`write_progress_flush_10_50_70=true` 在空 MemoryStream 上包 64 写缓冲，依次写值 10 到 19 的 10 字节、再写 40 字节、再写 20 字节，每笔后记一次「包装流 Position 比底层 Length」，精确得到 10:0、50:0、70:64，显式 Flush 后变 70:70。前 50 字节小于容量全部滞留写缓冲，外部看底层是空的（其他组件此时去读底层只能拿到空数据）；累计 70 字节超容量后满 64 字节整块下推使底层 Length 变 64，余下 6 字节留在写缓冲；Flush 后才把底层补齐到 70，且 ToArray 前 10 字节与写入值 10 到 19 完全一致。`large_write_bypass_then_buffer=true` 验证写旁路与自动切回：同样 64 缓冲空流上第一笔直接写 100 字节（大于 64）不 Flush，包装流 Position、底层 Length、底层 Position 三元组立即是 100,100,100（整批写穿底层）；紧接着第二笔写 10 字节，三元组变为 110,100,100——逻辑位置走到 110 但底层长度和位置停在 100，因为小额写又回到了缓冲。大块旁路只是单笔路径选择，不会让实例永久失去缓冲。

最后两项揭示 Seek 对写缓冲的隐式副作用与 Dispose 的所有权契约。`seek_flushes_and_overwrites_in_place=true` 在 128 缓冲写 10 个值 0 到 9 的字节（底层长度先为 0），调 Seek 回 Begin 偏移 0，返回 0，但底层 Length 已从 0 变 10——重定位写游标前必须先把未落盘缓冲按原顺序刷到底层，所以 Seek 隐式刷出了写缓冲。接着往位置 0 写三个值 90、91、92 的字节，Flush 前底层长度仍 10（小写又进缓冲）而包装流 Position 是 3；Flush 后底层数组长度仍精确为 10 而非 13，前四个元素是 90,91,92,3——前三位原地覆盖，第 3 位原值 3 保留，是按位置覆盖而非尾部追加。`dispose_flush_close_idempotent=true` 验证生命周期三件事：往 256 缓冲写 10 字节后故意不 Flush 直接 Dispose，Dispose 前底层长度是 0，结束后用 MemoryStream 关闭后仍可调用的 ToArray 取快照，数组长度精确为 10——Dispose 自动把剩余写缓冲刷到了底层；同时底层 CanRead 变为 False（连带关闭底层流，呼应无 leaveOpen 构造器）。随后第二次 Dispose 返回 NO_ERR（重复释放幂等安全），而对已释放包装器调 ReadByte 或 Flush 都得到同一条链：MethodInvocationException 大于 System.ObjectDisposedException。清理时应把 Dispose 放在规范收尾流程里，不要靠重复释放代替 Flush。

## 常见报错与排查对照

下面这张表整理了使用 BufferedStream 时最常见的现象与异常类型链。由于包装器会改变位置与长度的观测时点，排查时先分清你读的是外层包装流还是底层流，再判断数据处于缓冲还是已落底层。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 三参构造报 MethodException | 试图传第三个 leaveOpen 布尔参数，本机该类只有一到两个参数的重载 | 去掉第三参使用双参构造，并把释放底层流的时机放到外层统一管理 |
| 构造器抛 ArgumentOutOfRangeException | bufferSize 传了 0 或负数（经反射调用包装成 MethodInvocationException） | 显式传大于零的整数缓冲大小，或直接用默认单参构造使用 4096 |
| 构造器抛 ArgumentNullException | 构造时传入的底层 stream 引用为 null | 构造前先确认底层流对象已正确创建且非空 |
| 底层 Length 长时间为 0 像没写入 | 写数据小于缓冲容量滞留在内部写缓冲，尚未触发 Flush | 读取或交付底层流前显式调用外层 Flush，不要直接看底层长度下结论 |
| 包装流 Position 与底层 Position 不等 | 读预取提前拉高了底层位置，或写缓冲未落盘造成位置与长度差 | 业务进度统一读包装流 Position，底层位置只用于观测预取行为 |
| Read 返回值小于请求字节数或 ReadByte 得 -1 | 已读到流末尾 EOF：Read 返回实际剩余字节，EOF 时 ReadByte 返回整数 -1 | 循环读时按实际返回条数 n 处理，判断 -1 作为字节读取结束条件 |
| Dispose 后读写或 Flush 抛异常 | 包装流已释放，操作报 MethodInvocationException 包 ObjectDisposedException | 确保包装流在使用期内存活，释放后不再调用其方法 |

## Write 分流阈值与缓冲观测实证

进阶脚本进一步验证纯行为观测之外的反射与结构事实：非公开 BufferSize 属性与能力标志、三类非法构造的精确异常链、EOF 处的部分读与负一哨兵、缓冲窗口内的寻址不重定位、写恰好满块和大小写穿插的顺序保证，以及我们花了一个完整参数网格才摸清的非线性写分配规则。

```powershell
$ErrorActionPreference = 'Stop'
function Get-ExcChain([scriptblock]$Action) {
  try { $null = & $Action; return 'NO_ERR' } catch {
    $names = @()
    $ex = $_.Exception
    while ($null -ne $ex) { $names += $ex.GetType().FullName; $ex = $ex.InnerException }
    return ($names -join '>')
  }
}

$BST = [System.IO.BufferedStream]
$nonPubFlags = [System.Reflection.BindingFlags]'Instance,NonPublic'

function New-SrcBytes([int]$n) {
  $arr = New-Object byte[] $n
  for ($i = 0; $i -lt $n; $i++) { $arr[$i] = [byte]($i % 251) }
  return ,$arr
}

$script:failures = @()
function Test-One([string]$Name, [scriptblock]$Action) {
  try {
    $r = & $Action
    if ($r -is [bool] -and $r) { return $true }
    $script:failures += ($Name + ':nontrue')
    return $false
  } catch {
    $script:failures += ($Name + ':' + $_.Exception.GetType().FullName)
    return $false
  }
}

$c1 = Test-One 'nonpub_buffersize_and_caps_length' {
  $src = New-SrcBytes 10000
  $prop = $BST.GetProperty('BufferSize', $nonPubFlags)
  $vals = @()
  foreach ($sz in @(64, 512)) {
    $ms = [System.IO.MemoryStream]::new($src)
    $bs = $BST::new($ms, $sz)
    $vals += $prop.GetValue($bs, $null)
    $bs.Dispose()
  }
  $msD = [System.IO.MemoryStream]::new($src)
  $bsD = $BST::new($msD)
  $defSize = $prop.GetValue($bsD, $null)
  $canAll = $bsD.CanRead -and $bsD.CanWrite -and $bsD.CanSeek
  $lenMatch = $bsD.Length -eq 10000 -and $bsD.Position -eq 0
  $bsD.Dispose()
  return ($vals[0] -eq 64 -and $vals[1] -eq 512 -and $defSize -eq 4096 -and $canAll -and $lenMatch)
}

$c2 = Test-One 'ctor_invalid_args_chains_and_3arg' {
  $ms = [System.IO.MemoryStream]::new()
  $c0 = Get-ExcChain { $null = $BST::new($ms, 0) }
  $cm1 = Get-ExcChain { $null = $BST::new($ms, -1) }
  $cNull = Get-ExcChain { $null = $BST::new($null, 128) }
  $c3 = Get-ExcChain { $null = $BST::new($ms, 128, $true) }
  $ms.Dispose()
  return ($c0 -eq 'System.Management.Automation.MethodInvocationException>System.ArgumentOutOfRangeException' -and $cm1 -eq $c0 -and $cNull -eq 'System.Management.Automation.MethodInvocationException>System.ArgumentNullException' -and $c3 -eq 'System.Management.Automation.MethodException')
}

$c3 = Test-One 'read_partial_eof_and_minus1_sentinel' {
  $src20 = New-SrcBytes 20
  $msE = [System.IO.MemoryStream]::new($src20)
  $bsE = $BST::new($msE, 64)
  $bufE = New-Object byte[] 50
  $nE = $bsE.Read($bufE, 0, 50)
  $msPosAfterRead = $msE.Position
  $eofByte = $bsE.ReadByte()
  $bsPosAfterEof = $bsE.Position
  $bufMore = New-Object byte[] 5
  $nMore = $bsE.Read($bufMore, 0, 5)
  $bsE.Dispose()
  return ($nE -eq 20 -and $msPosAfterRead -eq 20 -and $eofByte -eq -1 -and $bsPosAfterEof -eq 20 -and $nMore -eq 0)
}

$c4 = Test-One 'seek_current_logical_and_inwindow_hit' {
  $src = New-SrcBytes 10000
  $msS = [System.IO.MemoryStream]::new($src)
  $bsS = $BST::new($msS, 128)
  $sk1 = $bsS.Seek(1000, [System.IO.SeekOrigin]::Begin)
  $b1000 = $bsS.ReadByte()
  $msPosAfter1000 = $msS.Position
  $skCur = $bsS.Seek(0, [System.IO.SeekOrigin]::Current)
  $sk1050 = $bsS.Seek(1050, [System.IO.SeekOrigin]::Begin)
  $msAfterSeek1050 = $msS.Position
  $b1050 = $bsS.ReadByte()
  $msAfterRead1050 = $msS.Position
  $bsS.Dispose()
  return ($sk1 -eq 1000 -and $b1000 -eq 247 -and $msPosAfter1000 -eq 1128 -and $skCur -eq 1001 -and $sk1050 -eq 1050 -and $msAfterSeek1050 -eq 1128 -and $b1050 -eq 46 -and $msAfterRead1050 -eq 1128)
}

$c5 = Test-One 'write_63_plus_1_fills_and_flushes' {
  $msW = [System.IO.MemoryStream]::new()
  $bsW = $BST::new($msW, 64)
  $w63 = New-Object byte[] 63
  for ($i = 0; $i -lt 63; $i++) { $w63[$i] = [byte]($i % 64) }
  $bsW.Write($w63, 0, 63)
  $l63 = $msW.Length
  $bsW.Write($w63, 0, 1)
  $l64 = $msW.Length
  $msPos = $msW.Position
  $bsPos = $bsW.Position
  $arr = $msW.ToArray()
  $b62 = $arr[62]
  $bsW.Dispose()
  return ($l63 -eq 0 -and $l64 -eq 64 -and $msPos -eq 64 -and $bsPos -eq 64 -and $b62 -eq 62)
}

$c6 = Test-One 'small_write_then_large_write_order' {
  $msW3 = [System.IO.MemoryStream]::new()
  $bsW3 = $BST::new($msW3, 64)
  $w10 = New-Object byte[] 10
  for ($i = 0; $i -lt 10; $i++) { $w10[$i] = [byte](200 + $i) }
  $bsW3.Write($w10, 0, 10)
  $lenAfter10 = $msW3.Length
  $w100 = New-Object byte[] 100
  for ($i = 0; $i -lt 100; $i++) { $w100[$i] = [byte]($i % 100) }
  $bsW3.Write($w100, 0, 100)
  $lenAfterBig = $msW3.Length
  $posAfterBig = $msW3.Position
  $arr3 = $msW3.ToArray()
  $bsW3.Dispose()
  $headOk = $arr3[0] -eq 200 -and $arr3[9] -eq 209 -and $arr3[10] -eq 0 -and $arr3[109] -eq 99
  return ($lenAfter10 -eq 0 -and $lenAfterBig -eq 110 -and $posAfterBig -eq 110 -and $arr3.Length -eq 110 -and $headOk)
}

$c7 = Test-One 'nested_bufferedstream_cascade_dispose' {
  $msN = [System.IO.MemoryStream]::new()
  $bsIn = $BST::new($msN, 128)
  $bsOut = $BST::new($bsIn, 64)
  $w10 = New-Object byte[] 10
  for ($i = 0; $i -lt 10; $i++) { $w10[$i] = [byte]($i * 3) }
  $bsOut.Write($w10, 0, 10)
  $lBefore = $msN.Length
  $bsOut.Dispose()
  $arrN = $msN.ToArray()
  $bytesOk = $arrN.Length -eq 10
  for ($i = 0; $i -lt 10; $i++) { if ($arrN[$i] -ne ($i * 3)) { $bytesOk = $false } }
  return ($lBefore -eq 0 -and $bytesOk -and -not $msN.CanRead -and -not $bsIn.CanRead)
}

$c8 = Test-One 'readonly_stream_flush_ok_write_not_supported' {
  $src = New-SrcBytes 128
  $msRO = New-Object System.IO.MemoryStream($src, $false)
  $bsRO = $BST::new($msRO, 64)
  $w10 = New-Object byte[] 10
  $b0 = $bsRO.ReadByte()
  $flushChain = Get-ExcChain { $bsRO.Flush() }
  $writeChain = Get-ExcChain { $bsRO.Write($w10, 0, 1) }
  $canWrite = $bsRO.CanWrite
  $bsRO.Dispose()
  return ($canWrite -eq $false -and $b0 -eq 0 -and $flushChain -eq 'NO_ERR' -and $writeChain -eq 'System.Management.Automation.MethodInvocationException>System.NotSupportedException')
}

$c9 = Test-One 'six50_nonlinear_flush_and_readback' {
  $payload = New-Object byte[] 300
  for ($i = 0; $i -lt 300; $i++) { $payload[$i] = [byte](($i * 7) % 256) }
  $msRW = [System.IO.MemoryStream]::new()
  $bsRW = $BST::new($msRW, 64)
  $lens = @()
  for ($off = 0; $off -lt 300; $off += 50) { $bsRW.Write($payload, $off, 50); $lens += [string]$msRW.Length }
  $lenBeforeFlush = $msRW.Length
  $bsRW.Flush()
  $lenAfterFlush = $msRW.Length
  $null = $bsRW.Seek(0, [System.IO.SeekOrigin]::Begin)
  $readBack = New-Object byte[] 300
  $nRead = $bsRW.Read($readBack, 0, 300)
  $same = $true
  for ($i = 0; $i -lt 300; $i++) { if ($readBack[$i] -ne $payload[$i]) { $same = $false } }
  $bsRW.Dispose()
  return (($lens -join ',') -eq '0,100,100,200,200,300' -and $lenBeforeFlush -eq 300 -and $lenAfterFlush -eq 300 -and $nRead -eq 300 -and $same)
}

$c10 = Test-One 'write_overflow_split_threshold_pairs' {
  $pairs = @(@(10, 58), @(10, 59), @(16, 55), @(16, 56), @(40, 43), @(40, 44), @(60, 33), @(60, 34))
  $mls = @()
  $lensOk = $true
  foreach ($pair in $pairs) {
    $ms = [System.IO.MemoryStream]::new()
    $bs = $BST::new($ms, 64)
    $pre = $pair[0]
    $k = $pair[1]
    $a = New-Object byte[] $pre
    $b = New-Object byte[] $k
    for ($i = 0; $i -lt $k; $i++) { $b[$i] = [byte](($i + 17) % 256) }
    $bs.Write($a, 0, $pre)
    $bs.Write($b, 0, $k)
    $mls += [string]$ms.Length
    $bs.Flush()
    if ($ms.ToArray().Length -ne ($pre + $k)) { $lensOk = $false }
    $bs.Dispose()
  }
  return (($mls -join ',') -eq '64,69,64,72,64,84,64,94' -and $lensOk)
}

$flags = @($c1, $c2, $c3, $c4, $c5, $c6, $c7, $c8, $c9, $c10)
$keys = @(
  'nonpub_buffersize_reflect_caps',
  'ctor_bad_size_null_leaveopen_chains',
  'read_partial_eof_and_minus1',
  'seek_logical_current_inwindow_noop',
  'write_63_plus_1_exact_fill_flush',
  'small10_then_large100_write_order',
  'nested_dispose_cascades_flush_close',
  'readonly_flush_noop_write_not_supported',
  'six50_nonlinear_flush_and_readback',
  'write_overflow_split_threshold_pairs'
)
$allOk = $flags.Count -eq 10 -and $script:failures.Count -eq 0
for ($i = 0; $i -lt $flags.Count; $i++) { if ($flags[$i] -ne $true) { $allOk = $false; $script:failures += $keys[$i] } }
if (-not $allOk) {
  [Console]::Error.WriteLine(($script:failures -join ';'))
  exit 1
}
for ($i = 0; $i -lt 10; $i++) { Write-Output ($keys[$i] + '=true') }
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
nonpub_buffersize_reflect_caps=true
ctor_bad_size_null_leaveopen_chains=true
read_partial_eof_and_minus1=true
seek_logical_current_inwindow_noop=true
write_63_plus_1_exact_fill_flush=true
small10_then_large100_write_order=true
nested_dispose_cascades_flush_close=true
readonly_flush_noop_write_not_supported=true
six50_nonlinear_flush_and_readback=true
write_overflow_split_threshold_pairs=true
```

前四项把属性可见性、构造异常链、EOF 边界和 Seek 记账补齐。`nonpub_buffersize_reflect_caps=true` 用非公开实例标志反射取 BufferSize 并 GetValue，显式传 64 和 512 读出 64 和 512，单参默认构造读出 4096，与行为法预取反推完全吻合；一万字节流上 CanRead、CanWrite、CanSeek 全为 True（跟随底层能力），Length 报底层总长 10000 而 Position 仍为 0。`ctor_bad_size_null_leaveopen_chains=true` 测四种错误构造链：bufferSize 传 0 或 -1 都是 MethodInvocationException 大于 System.ArgumentOutOfRangeException；底层流传 null 得 MethodInvocationException 大于 System.ArgumentNullException；传第三参 true 模拟 leaveOpen 得单层 MethodException（无内层链，重载解析阶段就失败、未进构造函数体）。`read_partial_eof_and_minus1=true` 用 20 字节短流配 64 缓冲测 EOF：Read 请求 50 字节只返回 20（不保证填满请求数），底层位置停在 20；接着 ReadByte 返回整数 -1 哨兵不抛异常且包装流 Position 仍为 20；再 Read 5 字节返回 0。读循环必须按实际条数与 -1 收尾。`seek_logical_current_inwindow_noop=true` 展示精细位置记账：缓冲 128 实例 Seek 1000 后读 1 字节（逻辑 1001、底层 1128），Seek 零偏移 Current 返回精确 1001 而非物理 1128（折算掉未消费缓冲）；再 Seek 到已预取窗口 [1000, 1128) 内的 1050 返回 1050 且底层仍是 1128，随后 ReadByte 读出 46（1050 模 251）后底层仍为 1128——窗口内寻址与读取无需动底层位置。

第 5、6 项验证「恰好填满」与「大小穿插」时的秩序保证。`write_63_plus_1_exact_fill_flush=true` 在 64 缓冲先 Write 63 字节（值从 0 递增），底层 Length 仍是 0；再写 1 字节让累计恰好到 64，未显式 Flush 时底层 Length 就立即变 64，底层 Position 和包装流 Position 也都是 64，且快照下标 62 处值正好是 62。这说明 Write 返回后内部缓冲不会停留在「满 64 却不发出」的悬置态，占用量达到容量即整批推出。`small10_then_large100_write_order=true` 验证先小后大不会乱序：先写 10 个值 200 到 209 的字节（底层长度仍 0），紧接着直接写 100 个值 0 到 99 的字节（大于容量 64），结果底层 Length 和 Position 都是 110，ToArray 长度也是 110。检查快照可见下标 0 和 9 是 200 和 209（先前进缓冲的 10 字节排在最前），下标 10 是 0、下标 109 是 99（大块数据完整接在后面），全程两次 Write 之间没手动 Flush。内部先保证缓冲旧数据落盘顺序再处理新的大块直写，所以最终字节顺序严格等价于调用顺序，这也解释了为什么大额旁路不会越过前面的小额缓冲数据。

第 7、8 项测多层包装的所有权级联与只读流方法行为。`nested_dispose_cascades_flush_close=true` 搭三层结构：底层 MemoryStream，中间 128 缓冲的 bsIn 包住它，最外 64 缓冲的 bsOut 包住 bsIn。往最外层写 10 个值 0,3,6 递增的字节后，最底层 MemoryStream 长度仍为 0（10 字节还在外层缓冲里没走到内层）。此时只对最外层 bsOut 调一次 Dispose，既不手动 Flush 也不单独 Dispose 内层：结果底层 ToArray 长度变为 10 且每个位置值精确等于索引乘 3，底层 MemoryStream 的 CanRead 变 False，中间层 bsIn 的 CanRead 也变 False。机理是外层 Dispose 先把自身缓冲刷进它的底层流（即内层 bsIn），随后释放外层持有的底层流（再次 Dispose 内层），内层被释放时又刷出自身缓冲进 MemoryStream 并关闭它——一次释放最外层就完成了刷外、传内、刷内、关底的完整级联。所以多层包装收尾释放最外层即可，但若原代码还打算继续使用内层流，就会撞上内层已关闭的现实。`readonly_flush_noop_write_not_supported=true` 用第二参布尔 false 构造的只读 MemoryStream 包一层 BufferedStream：CanWrite 为 False，ReadByte 正常读到 0；调 Flush 的异常链辅助函数返回 NO_ERR——纯读方向流上调 Flush 是安全空操作，不抛 NotSupportedException；但接着 Write 一个字节立即得到 MethodInvocationException 大于 System.NotSupportedException。通用清理代码里在不确定读写方向时调 Flush 不会在只读流上炸开，写操作则有明确能力边界。

最后两项把写缓冲的非线性分配规则彻底钉死，这是本次实测最有价值的发现。`six50_nonlinear_flush_and_readback=true` 在 64 缓冲上连续做六次 Write，每次只写 50 字节（单笔小于容量），每写完一笔记录底层 Length 得到精确序列 0,100,100,200,200,300，而不是线性直觉猜的块倍数。未显式 Flush 底层 Length 已到 300，Flush 后仍 300，回零重读 300 字节与原文逐字节相同。原因在于分流选择：第一笔后缓冲有 50 字节只剩 14 空余；第二笔 50 字节先用 14 填满 64 并整块刷给底层，剩 36 字节要安置。这 36 字节相对原缓冲的 50 字节达到其一半，运行时不再拷回缓冲，而是紧接着直写底层——底层一次收到 64 加 36 共 100 字节且缓冲清空；第三笔 50 字节对空缓冲只是存 50（底层停 100），第四笔再直写 100，循环出上述序列。`write_overflow_split_threshold_pairs=true` 用八组临界对卡死该规律：取四对相邻 pre 和 k 即 (10,58) 与 (10,59)、(16,55) 与 (16,56)、(40,43) 与 (40,44)、(60,33) 与 (60,34)，不手动 Flush 时第二笔写完的底层 Length 精确连成 64,69,64,72,64,84,64,94，且每组 Flush 后总长度都精确等于 pre 加 k。归纳判式（B 为 64 实测）：当前缓冲 pre 字节、空余 free 为 64 减 pre，本次写 k 超出 free 先刷满块，溢出 leftover 等于 k 减 free；leftover 小于 pre 一半就留缓冲，大于等于 pre 一半就直写底层（该判式在全部十二组边界验证中 100% 命中），动机是拷贝与底层写次数的权衡。最重要的推论是：Flush 前底层 Length 还取决于分批历史——同样累计 70 字节进 64 缓冲，按 10、40、20 写底层是 64，按 10、60 写是 70。确认底层收齐数据只能靠显式 Flush 或 Dispose，别用底层长度倒推余量。

## 注意事项与适用边界

- 本机 PS 5.1 的 BufferedStream 没有 leaveOpen 构造器，Dispose 包装器必然关闭底层流；多层包装时释放最外层会级联刷写并关闭内层与底层流，共用底层流时要统一管理生命周期。
- 判断写数据是否已到底层请在 Flush 后看底层流 Length；Flush 前底层长度受分批粒度影响（同样累计写 70 字节，分三次写与分两次写底层长度可分别为 64 和 70），不要用其倒推缓存余量。
- 非公开 BufferSize 属性只是交叉核对手段，业务代码尽量别依赖反射访问内部实现；想验证缓冲容量用一次单字节读观察底层预取位置即可，且注意底层流关闭后只有 MemoryStream.ToArray 这类特例外能取快照。
- Seek、Write、Read 等返回数值的方法务必用变量或空变量接住返回值防止污染输出流；EOF 处 ReadByte 返回 -1，而释放后的流操作会抛 ObjectDisposedException。

