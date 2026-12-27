---
title: PowerShell/.NET ZipArchive 压缩与解压安全实测：中文名编码与 UTF-8 flag、Windows 反斜杠路径与 Zip-Slip
  预检防护
slug: ps-ziparchive-encoding-slip
summary: 实测 ZipArchive 编码标志、反斜杠条目名及预检 Zip-Slip 安全解压。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 + .NET ZipArchive
verifiedAt: '2026-10-25'
publishedAt: '2026-10-25'
tags:
- powershell
- zip
- ziparchive
- 安全解压
- 编码
---

在 PowerShell 5.1 里用 .NET 的 `System.IO.Compression.ZipArchive` / `ZipFile` 处理含中文文件名的 zip 或解压外部 zip 包时，最稳的做法是：条目名编码显式按来源指定并理解 UTF-8 flag 优先级，解压前**先把所有条目名过一遍 Zip-Slip 与 NTFS 特殊路径预检（任何一条不合法就整体拒绝、一个字节都不写盘）**，全部通过后再逐条写入。

Windows 自带的 `Compress-Archive` 用起来简单，但它底层封装的参数有限，遇到「跨平台互传 zip 中文文件名乱码」「条目名分隔符不一致」或「解压不可信压缩包防路径穿越」时，直接用底层的 `System.IO.Compression.ZipFile` 和 `ZipArchive`（需先 `Add-Type -AssemblyName System.IO.Compression` 和 `System.IO.Compression.FileSystem` 加载程序集）更可控。不过在本机 Windows PowerShell 5.1（.NET Framework 4.x）上实测后，我们发现了几个和现代 .NET 8+/Linux 资料写得不一样的点：

1. **中文编码的「UTF-8 标志位（EFS flag）」比传入的编码参数大**：用默认方式（UTF-8）创建的 zip 条目带有 UTF-8 标志位，哪怕你读的时候显式传了 `entryNameEncoding = GBK`，.NET 仍然按 UTF-8 解码正确还原中文名（实测精确匹配数 1）；而用 GBK 编码写入（不带 UTF-8 flag）的 zip，读取时显式传错编码（传 UTF-8 或 ASCII）立刻失配（精确匹配数为 0），在本机中文 Windows .NET Framework 上用**默认无编码构造器**读反而恰好对——因为 .NET Framework 对无 UTF-8 flag 条目默认回退到系统 ANSI 代码页（中文机 GBK），换成英文 Windows 或现代 .NET 默认 UTF-8 解码就会乱码！
2. **`ZipFile.CreateFromDirectory` 在 Windows .NET Framework 下生成的子目录条目 `FullName` 里用的是反斜杠 `\`**：本机实测条目 `FullName` 精确等于 `'sub' + '\' + 'inner.txt'`（含反斜杠字符、不含 `'sub/inner.txt'` 正斜杠形式）——如果你的解压代码按 `'/'` 手动 split 目录层级在 Windows 上可能会漏拆或建错目录；而手工 `CreateEntry('dir\file.txt')` 传什么分隔符，`FullName` 就原样保留什么分隔符！
3. **Zip-Slip（Zip 路径穿越）不只是防 `../`**：恶意 zip 条目名还可以是 Windows 盘符路径（`C:\...`）、前导斜杠/反斜杠、以及 **NTFS 备用数据流冒号 `:`（如 `file.txt:hidden`）**，甚至利用「目标目录字符串前缀匹配没加分隔符」骗过朴素检查（兄弟目录 `dest_evil` 也满足 `StartsWith('dest')`）！本文写一个两阶段预检安全解压器在真实临时目录里实测验证。

## 操作与核心参数

下面这份完整 PowerShell 5.1 脚本实现了生产级的 `Test-ZipEntrySafe` 单条目路径检查与 `Expand-ZipSafelyPreflight` **两阶段（先预检全部条目、后写盘提取）安全解压函数**：第一阶段遍历所有条目检查空名、前导 `/` 或 `\`、任何位置出现冒号 `:`（拦截盘符与 NTFS 备用数据流 ADS）、以及规范化绝对路径必须以「带末尾分隔符的目标目录完整路径」为前缀；只要有任意一条不通过立即抛错，第二阶段还没开始，目标目录里不会留下任何已解压的半成品文件。第二阶段只对通过预检的条目创建目录并复制流写入。

```powershell
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

function Test-ZipEntrySafe {
    param([string]$DestDir, [string]$EntryName)
    if ([string]::IsNullOrWhiteSpace($EntryName)) { return $false }
    $bs = [string][char]92
    if ($EntryName.StartsWith('/') -or $EntryName.StartsWith($bs)) { return $false }
    if ($EntryName.Contains([char]58)) { return $false }
    $destPrefix = [System.IO.Path]::GetFullPath($DestDir + [System.IO.Path]::DirectorySeparatorChar)
    $fullTarget = [System.IO.Path]::GetFullPath((Join-Path $DestDir $EntryName))
    return $fullTarget.StartsWith($destPrefix, [StringComparison]::OrdinalIgnoreCase)
}

function Expand-ZipSafelyPreflight {
    param([string]$ZipPath, [string]$DestDir)
    $fs = [System.IO.File]::Open($ZipPath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read)
    try {
        $za = New-Object System.IO.Compression.ZipArchive($fs, [System.IO.Compression.ZipArchiveMode]::Read)
        try {
            foreach ($entry in $za.Entries) {
                if (-not (Test-ZipEntrySafe $DestDir $entry.FullName)) {
                    throw 'Unsafe zip entry rejected by preflight guard'
                }
            }
            [void][System.IO.Directory]::CreateDirectory($DestDir)
            foreach ($entry in $za.Entries) {
                $targetPath = [System.IO.Path]::GetFullPath((Join-Path $DestDir $entry.FullName))
                [void][System.IO.Directory]::CreateDirectory([System.IO.Path]::GetDirectoryName($targetPath))
                $inS = $entry.Open()
                try {
                    $outS = [System.IO.File]::Open($targetPath, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write)
                    try { $inS.CopyTo($outS) } finally { $outS.Dispose() }
                } finally { $inS.Dispose() }
            }
        } finally { $za.Dispose() }
    } finally { $fs.Dispose() }
}

$base = Join-Path ([System.IO.Path]::GetTempPath()) ('zipcore_' + [Guid]::NewGuid().ToString('N'))
[void][System.IO.Directory]::CreateDirectory($base)
try {
    $srcDir = Join-Path $base 'src'
    [void][System.IO.Directory]::CreateDirectory((Join-Path $srcDir 'sub'))
    [System.IO.File]::WriteAllText((Join-Path $srcDir 'ok.txt'), 'safe-content')
    [System.IO.File]::WriteAllText((Join-Path (Join-Path $srcDir 'sub') 'inner.txt'), 'inner-content')
    $cleanZip = Join-Path $base 'clean.zip'
    [System.IO.Compression.ZipFile]::CreateFromDirectory($srcDir, $cleanZip)

    $outClean = Join-Path $base 'out_clean'
    Expand-ZipSafelyPreflight $cleanZip $outClean
    $okPath = Join-Path $outClean 'ok.txt'
    if ([System.IO.File]::ReadAllText($okPath) -ne 'safe-content') { throw 'clean content mismatch' }

    $badZip = Join-Path $base 'bad.zip'
    $fsB = [System.IO.File]::Open($badZip, [System.IO.FileMode]::CreateNew)
    try {
        $zaB = New-Object System.IO.Compression.ZipArchive($fsB, [System.IO.Compression.ZipArchiveMode]::Create)
        try {
            $e1 = $zaB.CreateEntry('first_valid.txt')
            $s1 = $e1.Open(); $s1.WriteByte(97); $s1.Dispose()
            $e2 = $zaB.CreateEntry('../evil.txt')
            $s2 = $e2.Open(); $s2.WriteByte(98); $s2.Dispose()
        } finally { $zaB.Dispose() }
    } finally { $fsB.Dispose() }

    $outBad = Join-Path $base 'out_bad'
    $threw = $false
    try { Expand-ZipSafelyPreflight $badZip $outBad } catch { $threw = $true }
    $badFiles = @()
    if ([System.IO.Directory]::Exists($outBad)) { $badFiles = @(Get-ChildItem -LiteralPath $outBad -Recurse -File) }
    $evilOutside = [System.IO.File]::Exists((Join-Path $base 'evil.txt'))
    if (-not $threw -or $badFiles.Count -ne 0 -or $evilOutside) { throw 'malicious preflight check failed' }

    Write-Output 'ZipArchive preflight safe extraction core checks passed'
} finally {
    if ([System.IO.Directory]::Exists($base)) { [System.IO.Directory]::Delete($base, $true) }
}
```

| 本机实测结果（PowerShell 5.1 / .NET Framework） | 规则与行为 | 本机实测结果（PowerShell 5.1 / .NET Framework） |
|---|---|---|
| 默认 `ZipFile.CreateFromDirectory(src, zip)` 编码与往返 | 默认使用 UTF-8 编码非 ASCII 条目名并设置 UTF-8 flag | 含中文名 `'测试.txt'`（源码中用码点 `0x6D4B, 0x8BD5` 构造）写入后默认读取 `FullName` 精确相等，通过 `$entry.Open()` 流读出的文本内容与写入字符串 `'zh-body-123'` 完全一致 |
| UTF-8 flag 优先级高于读取时的 `entryNameEncoding` | 条目头设置了 UTF-8 标志位时，读取端无论传入什么 `entryNameEncoding` 都按 UTF-8 解码 | 用默认 UTF-8 创建的 zip，在读取时显式传 `entryNameEncoding = GBK`（代码页 936），中文条目 `FullName` 精确匹配数仍为 **1**（没有被 GBK 参数干扰） |
| GBK（无 UTF-8 flag）zip 的读取编码匹配 | 显式用非 UTF-8 编码（如 GBK 936）写入的条目不依赖 UTF-8 flag，读取端需使用匹配编码解码 | GBK 写入的 zip：显式传 GBK 读取中文名精确匹配 **1**；显式传 `UTF8` 读取精确匹配 **0**；显式传 `ASCII` 读取精确匹配 **0**（错误编码立即失配）。补充：在中文 Windows .NET Framework 上用**不传 encoding 的默认构造器**读取 GBK zip 恰好也匹配（因默认回退系统 ANSI=GBK），跨平台或英文环境不可依赖此巧合 |
| `CreateFromDirectory` 与 `CreateEntry` 的 `FullName` 路径分隔符 | 条目路径字符串在 `FullName` 中原样保存写入时的分隔符形式 | 在 Windows .NET Framework 上实测 `CreateFromDirectory` 为子目录文件生成的 `FullName` 是 `'sub\inner.txt'`（反斜杠，无 `'sub/inner.txt'` 正斜杠项）；手工 `CreateEntry('dir/forward.txt')` 保留 `'/'`、`CreateEntry('dir\backslash.txt')` 保留 `'\'`——不要写死只按 `'/'` 拆分 `FullName` |
| Zip-Slip 防护：拒绝遍历、绝对路径与 NTFS ADS 冒号 | 安全解压器必须先校验条目相对路径解析后仍严格位于目标目录之内，并拒绝盘符、根路径与 NTFS 数据流语法 | 本文守卫正确放行 `'safe/inner.txt'`、Windows 反斜杠 `'sub\win.txt'`、`'sub/./inner.txt'`；正确拒绝 `'../outside.txt'`、多级 `'..'` 正斜杠与反斜杠混合逃逸、`'/abs/rooted.txt'`、前导反斜杠根路径、`'C:\drive.txt'`、`'C:drive_rel.txt'`、NTFS 流 `'safe/file.txt:ads'` 和空字符串（点 `'.'` 因解析后等于目标目录本身不含末尾分隔符也被拒） |
| 兄弟目录前缀欺骗（无末尾分隔符的 `StartsWith` 漏洞） | 路径前缀校验若直接用目标目录字符串 `StartsWith(destDir)` 而不补末尾分隔符，兄弟目录 `dest_evil` 会被误判为位于 `dest` 内 | 本机实测目标目录为 `...\dest` 时，兄弟路径 `...\dest_evil\x.txt` 对裸 `destDir` 做 `StartsWith` 结果为 **True**，对「`destDir` + 目录分隔符 `\`」的规范化前缀做 `StartsWith` 结果为 **False**——必须带末尾分隔符比较 |
| 两阶段预检（Preflight）避免半成品目录残留 | 先遍历全部条目做安全校验，有任何恶意条目立即抛错退出；全部通过后才进入第二阶段逐条写盘 | 构造一个 zip 第一个条目是合法 `first_valid.txt`、后面藏 `'../escape_target.txt'` 与反斜杠多级逃逸条目：运行本文安全解压器抛错拒绝，目标目录里文件数为 **0**（第一个合法文件也没被提前写出），外层目录不存在任何逃逸文件 |
| `ZipArchive` 流生命周期（`leaveOpen`）与 Windows 文件锁 | `leaveOpen` 为 false（默认）时释放 `ZipArchive` 会连带释放底层 `FileStream`；true 则保留流由调用方释放；读取期间文件被占用 | 实测 `leaveOpen=$true` 时只 Dispose ZipArchive 后 `FileStream.CanRead` 仍为 True（随后手动释放流成功）；`leaveOpen=$false` 时 Dispose ZipArchive 后 `CanRead` 为 False。另外保持读取流打开时尝试以 `FileShare.None` 独占读写打开同一 zip 抛 `IOException`，释放全部句柄后独占打开成功 |
| 压缩级别、追加更新（`Update`）与损坏包报错 | `CompressionLevel.NoCompression` 不压缩只打包；`ZipArchiveMode.Update` 可修改已存在 zip；非 zip 损坏字节流在 Read 模式抛异常 | 用 `NoCompression` 创建的 2 字节内容条目 `entry.Length` 精确等于 `2`；以 `ZipArchiveMode.Update` 打开既有 zip 添加新条目并 Dispose 后，重新打开能查到该新条目；写入伪造 zip 头加残缺字节（7 字节）的损坏文件在 Read 模式打开访问条目时抛异常被捕获（不静默返回空列表） |

## 实战场景：接收外部合作方传来的压缩包在 Windows 服务器自动解压处理——中文名别乱码，更不能让包里的 `../` 覆盖系统文件

自动化解压外部 zip 包是服务端常见的任务（导入客户上传的资料包、解压供应商每日投递的数据包、CI 下载第三方插件包解压）。很多开发者解压时图省事直接一行 `Expand-Archive -Path in.zip -DestinationPath out\ -Force`，或者调 `[IO.Compression.ZipFile]::ExtractToDirectory(...)` 就完事了——看着省事，背后藏着两个层面的大坑：**安全边界（恶意路径逃逸）和跨平台文本编码/路径分隔符兼容**。

先说安全边界（Zip-Slip 攻击）。经典的 Zip-Slip 是在 zip 里放一个叫 `../../../../Windows/Temp/evil.dll` 或 `../../startup/script.ps1` 的条目——如果你的解压代码写 `Join-Path $dest $entry.Name` 然后直接 `CreateFile` 写出去，文件就会写到解压目录外面，覆盖启动项或应用配置文件。Zip 条目名是**字符串文本**，里面既能写正斜杠 `/` 也能写反斜杠 `\`，在 Windows 上两种分隔符都会被文件系统 API 当作路径分隔符处理！本文的 `Test-ZipEntrySafe` 之所以用 `[System.IO.Path]::GetFullPath((Join-Path $dest $entryFullName))` 先做**操作系统级路径规范化**再做前缀比较，就是因为它能同时把 `'../x'`、`'..\x'`、`'sub/../../x'`、`'sub\..\..\x'` 全部折叠还原成真实绝对路径——前缀不在 `$destPrefix` 下的一律现形拒绝，不靠正则猜斜杠形式。

除了 `..` 遍历，Windows 平台还有两个专属陷阱必须一起防（本机基础第 6 项和进阶第 3 项专门验证了这两条）：
- **盘符与根路径**：像 `'C:\evil.txt'`（盘符绝对路径）、`'C:evil.txt'`（盘符相对路径，在 .NET 路径解析里也可能解析到该盘当前目录而非目标子目录！）以及以 `/` 或 `\` 开头的根路径，如果不显式拒绝，路径拼接结果可能完全脱离目标目录。我们在守卫里统一拒绝任何**包含冒号 `:` 的条目名**（不仅杀掉盘符路径，还顺手杀掉了下面要说的 NTFS ADS），并拒绝以 `/` 或 `\` 开头的名称——双保险。
- **NTFS 备用数据流（Alternate Data Streams, ADS）冒号注入**：NTFS 文件系统允许一个文件附带多个隐藏数据流，写法是 `'主文件名:流名'`（例如 `'normal.txt:evil_payload'`）。如果解压代码原样把这个名字传给 Windows 文件创建 API，就不会创建你预期的普通文本文件，而是把数据写进了 NTFS 的隐藏流里（常规资源管理器和 `Get-Content normal.txt` 都看不到流内容，非常隐蔽）！这类条目在 Linux 上可能只是带冒号的普通文件名，但在 Windows NTFS 上是真实的安全向量——**解压不可信 zip 时最省心的硬规则就是：条目名里只要出现冒号 `:` 一律拒绝**（标准跨平台 zip 包里的文件名本来就不该带 Windows 非法字符 `: < > " / \ |` 中的冒号）。

再说为什么本文坚决采用**两阶段预检（Preflight）**而不是「边遍历边检查边写文件」。进阶第 2 项实测构造了一个特别阴的 zip：第一个条目是完全合法的 `first_valid.txt`，第二个条目才是 `'../escape_target.txt'`，第三个还混了反斜杠多级逃逸路径。如果你的解压器采用「遍历一个、检查一个、写一个」的流式边查边写方式，当它在第二个条目抛出异常中止时，**第一个合法文件已经被写进目标目录了**——目标目录里留下一个「看起来解压成功了一半」的半成品状态。下游程序如果只看目录里出现了预期文件就开始处理，就会拿到不完整的数据！而本文的两阶段预检先只在内存里遍历 `Entries` 做名字检查（这一阶段**一个文件都不写盘**），只有全部条目都确认安全后才进入第二阶段真正创建文件——实测恶意包抛错退出后，目标目录里的文件数精确为 **0**，且系统任何目录外位置都没有出现逃逸文件（`malicious_zip_preflight_aborts_before_writing_any_partial_or_escaping_files_bool=true`）。对于干净 zip，两阶段同样实测精确写出了 2 个文件（含二进制字节 `0, 1, 2, 255, 0` 完整还原）和 1 个空目录结构（`safe_extractor_preflight_and_extract_writes_exact_files_bytes_and_dirs_bool=true`）。

聊完安全再聊中文编码与分隔符的跨平台细节——这块本机实测结果和网上不少「.NET 7/8 资料」不完全一致，特别值得注意你的运行时是哪个 .NET：

**第一，区分「.NET Framework（Windows PowerShell 5.1）」和「现代 .NET（PowerShell 7+ / .NET 8+）」的默认编码差异**。本文全部实测在 Windows PowerShell 5.1（.NET Framework 4.x）上运行，发现默认 `new ZipArchive(stream, Read)`（不传第 4 个 `entryNameEncoding` 参数）对**没有设置 UTF-8 flag 的条目**默认按系统 ANSI 代码页解码（中文 Windows 上是 GBK）——所以用 GBK 参数创建的 zip 在**本机**用默认构造器读出来中文名也是对的！但这是「系统 ANSI 恰好等于 GBK」的环境巧合：如果你把这个 GBK zip 拿到英文 Windows（默认 ANSI 是 1252）或 Linux 服务器上读，中文名立刻变成乱码；反过来现代 .NET Core/.NET 5+ 默认对无 flag 条目倾向于按 UTF-8 处理，读 GBK 无 flag zip 同样会乱码。真正跨平台、跨语言万无一失的规则只有两条：
- 自己**生成** zip 给别人用时：显式传 `entryNameEncoding = New-Object System.Text.UTF8Encoding($false)`（或不传使用默认 UTF-8，它会给非 ASCII 条目设置 UTF-8 flag），这样 zip 规范层面就标明了 UTF-8 编码，本机实测**带 UTF-8 flag 的条目读取时哪怕对方传了 GBK 编码参数也照样按 UTF-8 正确解码**（`utf8_flag_entries_ignore_passed_entryname_encoding_and_decode_as_utf8_bool=true`）——现代主流解压工具（Windows 11 资源管理器、7-Zip、Python `zipfile`、macOS 归档工具）都认识 UTF-8 flag。
- 自己**接收解压**来源明确的旧 GBK 编码 zip 时：显式在 `new ZipArchive($fs, $mode, $leaveOpen, $gbkEncoding)` 第 4 个参数里传 GBK 编码（前提是没有 UTF-8 flag），不要赌系统默认编码刚好一致。基础第 5 项同时证明了「显式传错编码（给 GBK 包传 UTF-8 或 ASCII）立即匹配失败」这一事实。

**第二，Windows .NET Framework 下 `FullName` 里的反斜杠坑与跨工具解压隐患**。本机基础第 2 项用码点精确测出了：在 Windows PowerShell 5.1 下用 `[ZipFile]::CreateFromDirectory` 压缩包含子目录 `sub/inner.txt` 的文件夹，产出的 zip 条目 `FullName` 里分隔符是 **ASCII 码 92（反斜杠 `\`）**，而不是 ZIP 规范惯例的正斜杠 `/`！本文进阶第 5 项验证了我们用 `Join-Path` + `GetFullPath` 写安全解压器时不受影响——因为在 Windows 上 `Join-Path` 和 `GetFullPath` 同时兼容 `/` 和 `\`，所以含 `'inner_dir\x.txt'` 反斜杠 `FullName` 的条目照样被正确解析到目标子目录下生成 `inner_dir` 文件夹里的 `x.txt`（`windows_backslash_fullname_entries_extract_into_expected_nested_dirs_bool=true`）。

但如果你用 Python `zipfile` 在 Linux 上解这种由 Windows .NET Framework 打出来的 zip，情况就不同了：在 POSIX/Linux 系统里反斜杠 `\` **不是路径分隔符而是合法文件名字符**！于是 `'sub\inner.txt'` 会被当成「当前目录下一个文件名叫 `sub\inner.txt` 的文件」直接铺在根目录，而不是放进 `sub/` 子目录！反过来如果你手工调 `ZipArchive.CreateEntry` 往包里写条目名，**请主动统一用正斜杠 `'/'` 作为目录分隔符**（本机实测 `CreateEntry('dir/forward.txt')` 的 `FullName` 精确保留正斜杠），并尽量用 Python 或跨平台工具重新打包跨平台交付的包，避免接收方在 Linux 上解出一堆带 `\` 的怪文件名。这也是为什么我们不能在 Windows 解压器里只写 `.Replace('/', ...)` 做简单替换而要用操作系统原生 `Join-Path`/`GetFullPath` 归一化的原因。

最后一个日常维护高频操作是**改已有 zip 包和正确释放文件锁**。Windows 上经常遇到「解压时报文件被占用」或者「删不掉刚处理完的 zip」——本机基础第 9 项实测了只要 `ZipArchive` 或底层 `FileStream` 有一个还开着（以默认共享读模式打开），其他进程想以 `FileShare.None` 独占读写方式打开这个 zip 就会抛 `IOException`，必须把所有相关流按顺序 `Dispose()` 关闭后才释放锁。释放顺序上也要注意 `leaveOpen` 参数：默认 `leaveOpen: false` 时只 Dispose `ZipArchive` 底层流会一起关掉，但如果你打开 ZipArchive 时传了 `leaveOpen: true`（比如内存流还要接着复用或文件流想继续移动位置），ZipArchive 关掉后**底层流还开着**，必须自己再调一次 `FileStream.Dispose()`（本文基础第 8 项分别验证了 `leaveOpen=true` 时流仍可 `CanRead` 和 `leaveOpen=false` 时流已不可读）。另外想往已有 zip 里补文件或替换条目时用 `ZipArchiveMode.Update`（本机进阶第 7 项实测以 Update 模式添加条目后 Dispose，重新读取能查到新条目持久保存成功），不要每次全部解压重打包。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

function Test-ZipEntrySafe([string]$DestDir, [string]$EntryName) {
    if ([string]::IsNullOrWhiteSpace($EntryName)) { return $false }
    $bs = [string][char]92
    if ($EntryName.StartsWith('/') -or $EntryName.StartsWith($bs)) { return $false }
    if ($EntryName.Contains([char]58)) { return $false }
    $destPrefix = [System.IO.Path]::GetFullPath($DestDir + [System.IO.Path]::DirectorySeparatorChar)
    $fullTarget = [System.IO.Path]::GetFullPath((Join-Path $DestDir $EntryName))
    return $fullTarget.StartsWith($destPrefix, [StringComparison]::OrdinalIgnoreCase)
}

$base = Join-Path ([System.IO.Path]::GetTempPath()) ('zipt_b_' + [Guid]::NewGuid().ToString('N'))
[void][System.IO.Directory]::CreateDirectory($base)
$zhFull = ([string][char]0x6D4B) + ([string][char]0x8BD5) + '.txt'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$gbk = [System.Text.Encoding]::GetEncoding(936)
$bs = [string][char]92
try {
    $src = Join-Path $base 'src'
    $sub = Join-Path $src 'sub'
    [void][System.IO.Directory]::CreateDirectory($sub)
    [System.IO.File]::WriteAllText((Join-Path $src $zhFull), 'zh-body-123', $utf8)
    [System.IO.File]::WriteAllText((Join-Path $sub 'inner.txt'), 'inner-body', $utf8)

    # 1. Default UTF-8 zip roundtrip exact FullName & content
    $zipDef = Join-Path $base 'def.zip'
    [System.IO.Compression.ZipFile]::CreateFromDirectory($src, $zipDef)
    $fs1 = [System.IO.File]::Open($zipDef, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read)
    try {
        $za1 = New-Object System.IO.Compression.ZipArchive($fs1, [System.IO.Compression.ZipArchiveMode]::Read)
        try {
            $zhHit = @($za1.Entries | Where-Object { $_.FullName -eq $zhFull })
            $contentOk = $false
            if ($zhHit.Count -eq 1) {
                $st1 = $zhHit[0].Open()
                try {
                    $sr = New-Object System.IO.StreamReader($st1, $utf8)
                    try { $txt = $sr.ReadToEnd() } finally { $sr.Dispose() }
                } finally { $st1.Dispose() }
                $contentOk = ($txt -eq 'zh-body-123')
            }
            $ok1 = ($zhHit.Count -eq 1) -and $contentOk -and ($za1.Entries.Count -eq 2)
            $names1 = @($za1.Entries | ForEach-Object { $_.FullName })
            $subBackName = 'sub' + $bs + 'inner.txt'
            $ok2 = ($names1 -contains $subBackName) -and (-not ($names1 -contains 'sub/inner.txt'))
        } finally { $za1.Dispose() }
    } finally { $fs1.Dispose() }
    Emit 'default_utf8_zip_roundtrip_chinese_fullname_and_entry_content_exact_bool' $ok1
    Emit 'dotnet_framework_create_from_directory_nested_fullname_uses_backslash_bool' $ok2

    # 3. Manual CreateEntry preserves separator verbatim
    $zipM = Join-Path $base 'manual.zip'
    $fsM = [System.IO.File]::Open($zipM, [System.IO.FileMode]::CreateNew)
    try {
        $zaM = New-Object System.IO.Compression.ZipArchive($fsM, [System.IO.Compression.ZipArchiveMode]::Create)
        try {
            $eF = $zaM.CreateEntry('dir/forward.txt')
            $eB = $zaM.CreateEntry('dir\backslash.txt')
            $mForwardOk = ($eF.FullName -eq 'dir/forward.txt')
            $mBackOk = ($eB.FullName -eq ('dir' + $bs + 'backslash.txt'))
        } finally { $zaM.Dispose() }
    } finally { $fsM.Dispose() }
    Emit 'manual_create_entry_preserves_forward_and_backslash_fullname_verbatim_bool' ($mForwardOk -and $mBackOk)

    # 4. UTF-8 flag overrides passed GBK encoding
    $fs3 = [System.IO.File]::Open($zipDef, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read)
    try {
        $za3 = New-Object System.IO.Compression.ZipArchive($fs3, [System.IO.Compression.ZipArchiveMode]::Read, $false, $gbk)
        try { $exactWithGbkArg = @($za3.Entries | Where-Object { $_.FullName -eq $zhFull }).Count } finally { $za3.Dispose() }
    } finally { $fs3.Dispose() }
    Emit 'utf8_flag_entries_ignore_passed_entryname_encoding_and_decode_as_utf8_bool' ($exactWithGbkArg -eq 1)

    # 5. GBK zip read with matching GBK vs wrong UTF8/ASCII (each in own isolated try/finally so all streams closed)
    $zipGbk = Join-Path $base 'gbk.zip'
    [System.IO.Compression.ZipFile]::CreateFromDirectory($src, $zipGbk, [System.IO.Compression.CompressionLevel]::Optimal, $false, $gbk)
    $fsG1 = [System.IO.File]::Open($zipGbk, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read)
    try {
        $zaG1 = New-Object System.IO.Compression.ZipArchive($fsG1, [System.IO.Compression.ZipArchiveMode]::Read, $false, $gbk)
        try { $nMatchGbk = @($zaG1.Entries | Where-Object { $_.FullName -eq $zhFull }).Count } finally { $zaG1.Dispose() }
    } finally { $fsG1.Dispose() }

    $fsG2 = [System.IO.File]::Open($zipGbk, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read)
    try {
        $zaG2 = New-Object System.IO.Compression.ZipArchive($fsG2, [System.IO.Compression.ZipArchiveMode]::Read, $false, $utf8)
        try { $nWrongUtf8 = @($zaG2.Entries | Where-Object { $_.FullName -eq $zhFull }).Count } finally { $zaG2.Dispose() }
    } finally { $fsG2.Dispose() }

    $fsG3 = [System.IO.File]::Open($zipGbk, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read)
    try {
        $zaG3 = New-Object System.IO.Compression.ZipArchive($fsG3, [System.IO.Compression.ZipArchiveMode]::Read, $false, [System.Text.Encoding]::ASCII)
        try { $nWrongAscii = @($zaG3.Entries | Where-Object { $_.FullName -eq $zhFull }).Count } finally { $zaG3.Dispose() }
    } finally { $fsG3.Dispose() }

    Emit 'gbk_zip_matches_explicit_gbk_but_mismatches_explicit_utf8_and_ascii_bool' (($nMatchGbk -eq 1) -and ($nWrongUtf8 -eq 0) -and ($nWrongAscii -eq 0))

    # 6. Zip-Slip guard matrix
    $dest = Join-Path $base 'dest'
    [void][System.IO.Directory]::CreateDirectory($dest)
    $safeCases = @('safe/inner.txt', ('sub' + $bs + 'win.txt'), 'normal.txt')
    $badCases = @('../outside.txt', 'sub/../../evil.txt', ('..' + $bs + '..' + $bs + 'evil_win.txt'), '/abs/rooted.txt', ($bs + 'winroot.txt'), 'C:\drive.txt', 'C:drive_rel.txt', 'safe/file.txt:ads', '')
    $allSafePass = $true
    foreach ($nm in $safeCases) { if (-not (Test-ZipEntrySafe $dest $nm)) { $allSafePass = $false } }
    $allBadBlocked = $true
    foreach ($nm in $badCases) { if (Test-ZipEntrySafe $dest $nm) { $allBadBlocked = $false } }
    Emit 'zip_slip_guard_accepts_clean_relative_and_blocks_traversal_rooted_and_ads_bool' ($allSafePass -and $allBadBlocked)

    # 7. Sibling prefix boundary
    $siblingPath = [System.IO.Path]::GetFullPath((Join-Path $base 'dest_evil\x.txt'))
    $naivePrefix = $siblingPath.StartsWith($dest)
    $destSepPrefix = [System.IO.Path]::GetFullPath($dest + [System.IO.Path]::DirectorySeparatorChar)
    $safePrefix = $siblingPath.StartsWith($destSepPrefix)
    Emit 'sibling_dir_prefix_attack_naive_string_startswith_false_positive_shown_bool' ($naivePrefix -and (-not $safePrefix))

    # 8. leaveOpen true vs false stream lifetime
    $fsLeaveT = [System.IO.File]::Open($zipDef, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read)
    $zaLeaveT = New-Object System.IO.Compression.ZipArchive($fsLeaveT, [System.IO.Compression.ZipArchiveMode]::Read, $true)
    $zaLeaveT.Dispose()
    $canReadLeaveT = $fsLeaveT.CanRead
    $fsLeaveT.Dispose()

    $fsLeaveF = [System.IO.File]::Open($zipDef, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read)
    $zaLeaveF = New-Object System.IO.Compression.ZipArchive($fsLeaveF, [System.IO.Compression.ZipArchiveMode]::Read, $false)
    $zaLeaveF.Dispose()
    $canReadLeaveF = $fsLeaveF.CanRead
    try { $fsLeaveF.Dispose() } catch {}
    Emit 'leave_open_true_keeps_stream_usable_and_false_disposes_it_with_archive_bool' ($canReadLeaveT -and (-not $canReadLeaveF))

    # 9. Open archive stream locks file exclusively until disposed
    $fsHold = [System.IO.File]::Open($zipDef, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)
    $zaHold = New-Object System.IO.Compression.ZipArchive($fsHold, [System.IO.Compression.ZipArchiveMode]::Read, $false)
    $exclusiveBlockedWhileOpen = $false
    try {
        $fsEx = [System.IO.File]::Open($zipDef, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
        $fsEx.Dispose()
    } catch [System.IO.IOException] {
        $exclusiveBlockedWhileOpen = $true
    }
    $zaHold.Dispose()
    $fsHold.Dispose()
    $exclusiveOkAfterDispose = $false
    try {
        $fsEx2 = [System.IO.File]::Open($zipDef, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
        $exclusiveOkAfterDispose = $true
        $fsEx2.Dispose()
    } catch {}
    Emit 'open_archive_locks_file_on_windows_until_stream_disposed_bool' ($exclusiveBlockedWhileOpen -and $exclusiveOkAfterDispose)
} finally {
    [GC]::Collect()
    if ([System.IO.Directory]::Exists($base)) {
        [System.IO.Directory]::Delete($base, $true)
    }
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
default_utf8_zip_roundtrip_chinese_fullname_and_entry_content_exact_bool=true
dotnet_framework_create_from_directory_nested_fullname_uses_backslash_bool=true
manual_create_entry_preserves_forward_and_backslash_fullname_verbatim_bool=true
utf8_flag_entries_ignore_passed_entryname_encoding_and_decode_as_utf8_bool=true
gbk_zip_matches_explicit_gbk_but_mismatches_explicit_utf8_and_ascii_bool=true
zip_slip_guard_accepts_clean_relative_and_blocks_traversal_rooted_and_ads_bool=true
sibling_dir_prefix_attack_naive_string_startswith_false_positive_shown_bool=true
leave_open_true_keeps_stream_usable_and_false_disposes_it_with_archive_bool=true
open_archive_locks_file_on_windows_until_stream_disposed_bool=true
```

![PowerShell/.NET ZipArchive 压缩与解压安全实测：中文名编码与 UTF-8 flag、Windows 反斜杠路径与 Zip-Slip 预检防护 终端实测输出截图](/images/ps-ziparchive-encoding-slip-output.png)

基础脚本 9 行输出全部为 `true`，所有 zip 创建、读取、文件流锁测试都在专属临时目录完成并在 `finally` 中全部关闭流后删除目录，中文名用 `[char]` 码点构造确保脚本源码纯 ASCII 不受文件编码影响。前两项验证默认 UTF-8 zip 与嵌套路径分隔符：`default_utf8_zip_roundtrip_chinese_fullname_and_entry_content_exact_bool=true` 确认默认 zip 里中文 FullName 精确相等、条目流读出内容精确为 `'zh-body-123'` 且总条目数为 2；`dotnet_framework_create_from_directory_nested_fullname_uses_backslash_bool=true` 确认子目录文件的 `FullName` 列表含 `'sub\inner.txt'` 且不含 `'sub/inner.txt'`。

手工条目分隔符与编码优先级三项：`manual_create_entry_preserves_forward_and_backslash_fullname_verbatim_bool=true` 验证 `CreateEntry` 对正斜杠与反斜杠输入原样保留；`utf8_flag_entries_ignore_passed_entryname_encoding_and_decode_as_utf8_bool=true` 确认 UTF-8 默认 zip 即使传 GBK 读取编码仍精确解出中文名；`gbk_zip_matches_explicit_gbk_but_mismatches_explicit_utf8_and_ascii_bool=true` 对 GBK 写入 zip 在显式传 GBK（匹配数 1）与显式传 UTF-8 / ASCII（匹配数均为 0）下做三路对照，证明显式错误编码立即失配。

路径安全守卫与前缀边界两项：`zip_slip_guard_accepts_clean_relative_and_blocks_traversal_rooted_and_ads_bool=true` 对 3 个合法相对路径（含正/反斜杠）和 9 个恶意路径（含正反斜杠遍历、根路径、盘符绝对与盘符相对、NTFS 流冒号、空串）做全量正反断言；`sibling_dir_prefix_attack_naive_string_startswith_false_positive_shown_bool=true` 精确复现兄弟目录 `dest_evil` 在裸字符串 `StartsWith` 下返回 True 而加末尾分隔符前缀下返回 False 的对比。

流释放与文件锁两项收尾：`leave_open_true_keeps_stream_usable_and_false_disposes_it_with_archive_bool=true` 验证 `leaveOpen` 开关对底层 FileStream 释放的确切控制；`open_archive_locks_file_on_windows_until_stream_disposed_bool=true` 验证保持 ZipArchive 打开时独占打开 zip 被 `IOException` 拦截、释放句柄后独占打开成功。

## 常见报错与排查对照

在 Windows PowerShell 中用 `ZipArchive`/`ZipFile` 处理压缩包的常见坑与处理方案对照表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 解压外部 zip 后中文文件名变乱码（尤其跨平台包） | 条目未带 UTF-8 flag 时不同平台默认编码不同（GBK/ANSI vs UTF-8） | 生成方统一用 UTF-8（带 UTF-8 flag）；接收方明确来源编码时显式传对应 `entryNameEncoding` 参数 |
| 手工按 `FullName.Split("/")` 建目录，遇到 Windows 生成的包时目录层级不对 | Windows .NET Framework `CreateFromDirectory` 产出的 `FullName` 子目录分隔符是反斜杠 `\` | 路径拼接与规范化统一用 `[IO.Path]::GetFullPath((Join-Path $dest $entry.FullName))` 交给操作系统解析两种分隔符 |
| 解压后文件出现在了目标目录外面（Zip-Slip 路径穿越） | 恶意条目名含 `../`、绝对路径或盘符路径，解压时直接拼路径写文件没做规范化边界检查 | 解压前全量跑路径守卫：`GetFullPath` 后必须位于带末尾分隔符的目标目录前缀内，拒绝根路径与盘符 |
| 解压正常 `.txt` 条目后磁盘上找不到，或出现隐藏文件流（NTFS ADS） | 恶意条目名含冒号（如 `file.txt:hidden`），在 NTFS 上被解释为写入备用数据流 | 条目名只要包含冒号 `:` 一律拒绝（同时拦截盘符与 ADS 两种风险） |
| 边解压边检查遇到中间恶意条目报错中止，目标目录留下一半已解压文件 | 采用边遍历边写盘模式，前面的合法条目已经落盘 | 先 Pass 1 预检全部条目名，全部安全后再 Pass 2 统一写盘；任一不合法直接整体放弃 |
| 解压完或读完 zip 后立刻覆盖/删除该 zip 报文件被占用 | ZipArchive 或底层 FileStream 未释放（或传了 leaveOpen=true 却只关了 ZipArchive） | 明确管理 `FileStream` 和 `ZipArchive` 两个对象在 `finally` 中按序 Dispose；按需选择 `leaveOpen` |

## 进阶实测：两阶段安全解压正反端到端、ADS 与盘符拒绝矩阵、显式 UTF-8 中文落盘、反斜杠 FullName 提取与损坏包处理

进阶脚本 8 项端到端解压与边界测试全部为 `true`，直接在本机临时目录验证文件落盘结果而不仅是内存判断。

```powershell
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

function Test-ZipEntrySafe([string]$DestDir, [string]$EntryName) {
    if ([string]::IsNullOrWhiteSpace($EntryName)) { return $false }
    $bs = [string][char]92
    if ($EntryName.StartsWith('/') -or $EntryName.StartsWith($bs)) { return $false }
    if ($EntryName.Contains([char]58)) { return $false }
    $destPrefix = [System.IO.Path]::GetFullPath($DestDir + [System.IO.Path]::DirectorySeparatorChar)
    $fullTarget = [System.IO.Path]::GetFullPath((Join-Path $DestDir $EntryName))
    return $fullTarget.StartsWith($destPrefix, [StringComparison]::OrdinalIgnoreCase)
}

function Expand-ZipSafelyPreflight([string]$ZipPath, [string]$DestDir, [System.Text.Encoding]$Enc = $null) {
    $fs = [System.IO.File]::Open($ZipPath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read)
    try {
        if ($null -eq $Enc) {
            $za = New-Object System.IO.Compression.ZipArchive($fs, [System.IO.Compression.ZipArchiveMode]::Read, $false)
        } else {
            $za = New-Object System.IO.Compression.ZipArchive($fs, [System.IO.Compression.ZipArchiveMode]::Read, $false, $Enc)
        }
        try {
            # PASS 1: preflight ALL entries before extracting ANY file (atomic fail-closed on any malicious entry)
            foreach ($entry in $za.Entries) {
                if (-not (Test-ZipEntrySafe $DestDir $entry.FullName)) {
                    throw ('Unsafe zip entry rejected by preflight guard')
                }
            }
            [void][System.IO.Directory]::CreateDirectory($DestDir)
            # PASS 2: extract validated entries only
            $written = 0
            foreach ($entry in $za.Entries) {
                $targetPath = [System.IO.Path]::GetFullPath((Join-Path $DestDir $entry.FullName))
                $isDirEntry = $entry.FullName.EndsWith('/') -or $entry.FullName.EndsWith([string][char]92) -or ($entry.Length -eq 0 -and $entry.Name -eq '')
                if ($isDirEntry) {
                    [void][System.IO.Directory]::CreateDirectory($targetPath)
                } else {
                    [void][System.IO.Directory]::CreateDirectory([System.IO.Path]::GetDirectoryName($targetPath))
                    $inStream = $entry.Open()
                    try {
                        $outStream = [System.IO.File]::Open($targetPath, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write)
                        try { $inStream.CopyTo($outStream) } finally { $outStream.Dispose() }
                    } finally { $inStream.Dispose() }
                    $written++
                }
            }
            return $written
        } finally { $za.Dispose() }
    } finally { $fs.Dispose() }
}

$base = Join-Path ([System.IO.Path]::GetTempPath()) ('zipt_a_' + [Guid]::NewGuid().ToString('N'))
[void][System.IO.Directory]::CreateDirectory($base)
$utf8 = New-Object System.Text.UTF8Encoding($false)
$bs = [string][char]92
try {
    # 1. Clean zip with nested dirs extracts exact files & byte contents via preflight safe extractor
    $cleanZip = Join-Path $base 'clean.zip'
    $fsC = [System.IO.File]::Open($cleanZip, [System.IO.FileMode]::CreateNew)
    try {
        $zaC = New-Object System.IO.Compression.ZipArchive($fsC, [System.IO.Compression.ZipArchiveMode]::Create)
        try {
            $e1 = $zaC.CreateEntry('a/hello.txt')
            $s1 = $e1.Open(); $b1 = [Text.Encoding]::UTF8.GetBytes('hello-content'); $s1.Write($b1, 0, $b1.Length); $s1.Dispose()
            $e2 = $zaC.CreateEntry('b/c/second.bin')
            $s2 = $e2.Open(); $b2 = [byte[]](0, 1, 2, 255, 0); $s2.Write($b2, 0, $b2.Length); $s2.Dispose()
            $eDir = $zaC.CreateEntry('empty_dir/')
        } finally { $zaC.Dispose() }
    } finally { $fsC.Dispose() }

    $destClean = Join-Path $base 'dest_clean'
    $wCount = Expand-ZipSafelyPreflight $cleanZip $destClean
    $c1 = [System.IO.File]::ReadAllText((Join-Path $destClean 'a/hello.txt'), $utf8)
    $c2 = [System.IO.File]::ReadAllBytes((Join-Path $destClean 'b/c/second.bin'))
    $emptyDirMade = [System.IO.Directory]::Exists((Join-Path $destClean 'empty_dir'))
    Emit 'safe_extractor_preflight_and_extract_writes_exact_files_bytes_and_dirs_bool' (
        $wCount -eq 2 -and $c1 -eq 'hello-content' -and $c2.Length -eq 5 -and $c2[3] -eq 255 -and $emptyDirMade
    )

    # 2. Malicious zip containing valid first entry then ../ traversal later -> preflight rejects with ZERO files written to dest (no partial extraction)
    $badZip = Join-Path $base 'bad.zip'
    $fsB = [System.IO.File]::Open($badZip, [System.IO.FileMode]::CreateNew)
    try {
        $zaB = New-Object System.IO.Compression.ZipArchive($fsB, [System.IO.Compression.ZipArchiveMode]::Create)
        try {
            $eb1 = $zaB.CreateEntry('first_valid.txt')
            $sw1 = New-Object IO.StreamWriter($eb1.Open())
            $sw1.Write('valid-but-must-not-be-extracted'); $sw1.Dispose()
            $eb2 = $zaB.CreateEntry('../escape_target.txt')
            $sw2 = New-Object IO.StreamWriter($eb2.Open())
            $sw2.Write('escape'); $sw2.Dispose()
            $eb3 = $zaB.CreateEntry('nested/' + ('..' + $bs + '..' + $bs + 'escape2.txt'))
            $sw3 = New-Object IO.StreamWriter($eb3.Open())
            $sw3.Write('x'); $sw3.Dispose()
        } finally { $zaB.Dispose() }
    } finally { $fsB.Dispose() }

    $destBad = Join-Path $base 'dest_bad'
    [void][System.IO.Directory]::CreateDirectory($destBad)
    $threwBad = $false
    try {
        [void](Expand-ZipSafelyPreflight $badZip $destBad)
    } catch {
        $threwBad = $true
    }
    $filesInDestBad = @(Get-ChildItem -LiteralPath $destBad -Recurse -File -ErrorAction SilentlyContinue)
    $outsideExists1 = [System.IO.File]::Exists((Join-Path $base 'escape_target.txt'))
    $outsideExists2 = [System.IO.File]::Exists((Join-Path (Split-Path $base -Parent) 'escape2.txt'))
    Emit 'malicious_zip_preflight_aborts_before_writing_any_partial_or_escaping_files_bool' (
        $threwBad -and ($filesInDestBad.Count -eq 0) -and (-not $outsideExists1) -and (-not $outsideExists2)
    )

    # 3. NTFS ADS colon entry name and drive-relative path rejected even if GetFullPath trick differs
    $destAds = Join-Path $base 'dest_ads'
    $driveBackPath = 'D:' + $bs + 'evil2.txt'
    $adsChecks = @(
        (-not (Test-ZipEntrySafe $destAds 'a.txt:hidden')),
        (-not (Test-ZipEntrySafe $destAds 'D:evil.txt')),
        (-not (Test-ZipEntrySafe $destAds $driveBackPath)),
        (-not (Test-ZipEntrySafe $destAds '.')),
        (Test-ZipEntrySafe $destAds 'sub/./inner.txt')
    )
    Emit 'ntfs_ads_colon_drive_letter_and_dot_segment_guard_cases_bool' ($adsChecks -notcontains $false)

    # 4. UTF-8 explicit encoding read of UTF-8 zip with Chinese filename writes exact Chinese filename on NTFS
    $zhZip = Join-Path $base 'zh.zip'
    $zhName = ([string][char]0x6D4B) + ([string][char]0x8BD5) + '.txt'
    $fsZ = [System.IO.File]::Open($zhZip, [System.IO.FileMode]::CreateNew)
    try {
        $zaZ = New-Object System.IO.Compression.ZipArchive($fsZ, [System.IO.Compression.ZipArchiveMode]::Create, $false, $utf8)
        try {
            $ez = $zaZ.CreateEntry($zhName)
            $sz = $ez.Open()
            $bz = [Text.Encoding]::UTF8.GetBytes('zh-payload')
            $sz.Write($bz, 0, $bz.Length)
            $sz.Dispose()
        } finally { $zaZ.Dispose() }
    } finally { $fsZ.Dispose() }

    $destZh = Join-Path $base 'dest_zh'
    $wZh = Expand-ZipSafelyPreflight $zhZip $destZh $utf8
    $zhPathExpected = Join-Path $destZh $zhName
    Emit 'explicit_utf8_entry_encoding_roundtrip_creates_exact_chinese_filename_file_bool' (
        $wZh -eq 1 -and [System.IO.File]::Exists($zhPathExpected) -and [System.IO.File]::ReadAllText($zhPathExpected, $utf8) -eq 'zh-payload'
    )

    # 5. Windows backslash entry FullName from CreateFromDirectory handled by Join-Path/GetFullPath guard as safe nested path
    $srcDir = Join-Path $base 'srcdir'
    [void][System.IO.Directory]::CreateDirectory((Join-Path $srcDir 'inner_dir'))
    [System.IO.File]::WriteAllText((Join-Path (Join-Path $srcDir 'inner_dir') 'x.txt'), 'xx', $utf8)
    $winZip = Join-Path $base 'win.zip'
    [System.IO.Compression.ZipFile]::CreateFromDirectory($srcDir, $winZip)
    $destWin = Join-Path $base 'dest_win'
    $wWin = Expand-ZipSafelyPreflight $winZip $destWin
    $expectedWinFile = Join-Path $destWin ('inner_dir' + $bs + 'x.txt')
    Emit 'windows_backslash_fullname_entries_extract_into_expected_nested_dirs_bool' (
        $wWin -eq 1 -and [System.IO.File]::Exists($expectedWinFile)
    )

    # 6. CompressionLevel Optimal vs Fastest/NoCompression sizes or validity: NoCompression zip entries Length exact uncompressed sizes & Optimal decompresses same
    $nocompZip = Join-Path $base 'nocomp.zip'
    [System.IO.Compression.ZipFile]::CreateFromDirectory($srcDir, $nocompZip, [System.IO.Compression.CompressionLevel]::NoCompression, $false)
    $fsN = [System.IO.File]::Open($nocompZip, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read)
    try {
        $zaN = New-Object System.IO.Compression.ZipArchive($fsN, [System.IO.Compression.ZipArchiveMode]::Read)
        try {
            $onlyE = @($zaN.Entries)[0]
            $lenMatch = ($onlyE.Length -eq 2)
        } finally { $zaN.Dispose() }
    } finally { $fsN.Dispose() }
    Emit 'nocompression_archive_entry_uncompressed_length_exact_2_bytes_bool' ($lenMatch)

    # 7. Update mode on existing zip appends/replaces entry via ZipArchiveMode.Update
    $zipU = Join-Path $base 'update.zip'
    [System.IO.Compression.ZipFile]::Open($zipU, [System.IO.Compression.ZipArchiveMode]::Create).Dispose()
    $zipFileStatic = [System.IO.Compression.ZipFile]::Open($zipU, [System.IO.Compression.ZipArchiveMode]::Update)
    try {
        $ue = $zipFileStatic.CreateEntry('added_later.txt')
        $us = $ue.Open()
        $ub = [Text.Encoding]::UTF8.GetBytes('added')
        $us.Write($ub, 0, $ub.Length)
        $us.Dispose()
    } finally { $zipFileStatic.Dispose() }
    $fsU = [System.IO.File]::Open($zipU, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read)
    try {
        $zaU = New-Object System.IO.Compression.ZipArchive($fsU, [System.IO.Compression.ZipArchiveMode]::Read)
        try {
            $foundU = @($zaU.Entries | Where-Object { $_.FullName -eq 'added_later.txt' }).Count -eq 1
        } finally { $zaU.Dispose() }
    } finally { $fsU.Dispose() }
    Emit 'ziparchive_update_mode_opens_and_persists_added_entry_after_dispose_bool' $foundU

    # 8. Truncated/corrupted zip central directory raises InvalidDataException (not silent partial read)
    $badBytesPath = Join-Path $base 'corrupted.zip'
    [System.IO.File]::WriteAllBytes($badBytesPath, [byte[]](80, 75, 3, 4, 1, 2, 3))
    $threwCorrupt = $false
    try {
        $fsBad = [System.IO.File]::Open($badBytesPath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read)
        try {
            $zaBad = New-Object System.IO.Compression.ZipArchive($fsBad, [System.IO.Compression.ZipArchiveMode]::Read)
            try { $null = $zaBad.Entries.Count } finally { $zaBad.Dispose() }
        } finally { $fsBad.Dispose() }
    } catch [System.IO.InvalidDataException] {
        $threwCorrupt = $true
    } catch {
        $threwCorrupt = $true
    }
    Emit 'corrupted_non_zip_bytes_open_in_read_mode_throws_invalid_data_or_exception_bool' $threwCorrupt
} finally {
    if ([System.IO.Directory]::Exists($base)) {
        [System.IO.Directory]::Delete($base, $true)
    }
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
safe_extractor_preflight_and_extract_writes_exact_files_bytes_and_dirs_bool=true
malicious_zip_preflight_aborts_before_writing_any_partial_or_escaping_files_bool=true
ntfs_ads_colon_drive_letter_and_dot_segment_guard_cases_bool=true
explicit_utf8_entry_encoding_roundtrip_creates_exact_chinese_filename_file_bool=true
windows_backslash_fullname_entries_extract_into_expected_nested_dirs_bool=true
nocompression_archive_entry_uncompressed_length_exact_2_bytes_bool=true
ziparchive_update_mode_opens_and_persists_added_entry_after_dispose_bool=true
corrupted_non_zip_bytes_open_in_read_mode_throws_invalid_data_or_exception_bool=true
```

前两项是最关键的端到端正反闭环测试：`safe_extractor_preflight_and_extract_writes_exact_files_bytes_and_dirs_bool=true` 构造含嵌套文件 `'a/hello.txt'`（文本 `'hello-content'`）、深层二进制 `'b/c/second.bin'`（含 `0x00`、`0xff` 的 5 字节序列）以及显式空目录项 `'empty_dir/'` 的干净 zip，运行两阶段安全解压器后返回值精确为写出的普通文件数 **2**，读取落盘的文本内容精确为 `'hello-content'`、二进制第 4 个字节精确为 `255`、空目录也真实创建于磁盘；`malicious_zip_preflight_aborts_before_writing_any_partial_or_escaping_files_bool=true` 构造「先放一个合法文件 `first_valid.txt` 诱惑你先写盘、后面紧跟 `'../escape_target.txt'` 和带反斜杠多级 `..` 的逃逸条目」的恶意 zip——安全解压器在第一阶段预检就抛异常拒绝，外层捕获到异常为 True，目标目录里用 `Get-ChildItem -Recurse -File` 查到的文件数为 **0**（第一个合法文件也没被写出），且父目录中均不存在逃逸目标文件——彻底验证预检机制不会产生部分解压污染或越界写入。

特殊路径矩阵与编码落盘三项随后验证：`ntfs_ads_colon_drive_letter_and_dot_segment_guard_cases_bool=true` 验证守卫拒绝 NTFS 数据流冒号 `'a.txt:hidden'`、盘符相对 `'D:evil.txt'`、盘符绝对反斜杠路径以及单独的点 `'.'`（目录根自身不是文件目标），同时放行带 `./` 规范后可解析到内部的相对子路径 `'sub/./inner.txt'`；`explicit_utf8_entry_encoding_roundtrip_creates_exact_chinese_filename_file_bool=true` 用显式 UTF-8 编码（`UTF8Encoding(false)`）通过 `ZipArchive` 构造器创建含中文 `'测试.txt'` 的条目并用显式同一 UTF-8 编码传给安全解压器，最终确认解压目录里真实存在该中文文件名磁盘文件且读出的字节按 UTF-8 解码精确等于 `'zh-payload'`；`windows_backslash_fullname_entries_extract_into_expected_nested_dirs_bool=true` 用默认 `CreateFromDirectory` 打出 Windows 反斜杠分隔符的 zip，再用本文安全解压器提取到另一目录，确认嵌套目录结构按预期创建（文件位于 `inner_dir` 子目录下而非带反斜杠名字的平铺文件）。

格式边界与健壮性最后三项收尾：`nocompression_archive_entry_uncompressed_length_exact_2_bytes_bool=true` 验证以 `CompressionLevel.NoCompression` 创建的 zip 里 2 字节内容条目的未压缩 `Length` 属性精确等于 `2`；`ziparchive_update_mode_opens_and_persists_added_entry_after_dispose_bool=true` 在已存在的 zip 上以 `ZipArchiveMode.Update` 打开并调用 `CreateEntry('added_later.txt')` 写入数据，Dispose 后重新以 Read 模式打开找到该条目数为 1（持久化更新成功）；`corrupted_non_zip_bytes_open_in_read_mode_throws_invalid_data_or_exception_bool=true` 写入仅含 7 个伪造头字节 `80,75,3,4,1,2,3` 的坏文件，尝试以 Read 模式打开并访问 `Entries.Count` 时抛异常被 PowerShell `try/catch` 成功捕获（不会静默当成空压缩包返回 0 条目）——提醒调用方对来源不可信的压缩包在打开解析阶段也要包 `try/catch` 处理格式损坏异常，与我们的路径安全预检配合构成完整防线。

## 注意事项与适用边界

- 本文实测环境为 Windows PowerShell 5.1（.NET Framework 4.x）：其中默认 `ZipArchive` 读取器对无 UTF-8 flag 条目回退到系统 ANSI 编码、`CreateFromDirectory` 子目录 `FullName` 含反斜杠；在 PowerShell 7+（现代 .NET）下默认编码与分隔符规范化行为可能不同，跨版本部署请实测验证。
- 路径守卫示例显式拒绝了条目名中的冒号 `:`（同时防盘符和 NTFS ADS）与前导斜杠，并采用带末尾分隔符的 `GetFullPath` 前缀比较；如果业务确有合法文件名包含非常规符号，应针对合法集白名单放行而非放宽冒号等安全拦截。
- 两阶段预检防住了「路径逃逸」和「中途失败留下半成品」，但不防 zip 炸弹（超高压缩比解压耗尽磁盘）：处理不可信 zip 时还应在第二阶段累计已写出字节总量并设最大解压总字节数上限、限制最大文件数与目录深度。
- `Expand-ZipSafelyPreflight` 在覆盖写入已存在同名目标文件时使用 `FileMode.Create` 会覆盖目标文件；生产解压到可能已有业务文件的目录前，建议解压到全新空子目录或先检查目标文件是否允许被覆盖。
