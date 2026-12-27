---
title: Add-Content 与 Clear-Content 字节编码实测
slug: ps-add-content-clear-content-encoding-bytes
summary: Add-Content 默认写 CRLF 且 UTF8 带 BOM；Clear-Content 原地清零留文件
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-08-18'
publishedAt: '2026-08-18'
tags:
- powershell
- encoding
- utf8
- file-io
- windows
---

在 Windows PowerShell 5.1 里追加或清空文本文件时，`Add-Content` 与 `Clear-Content` 的字节级行为必须用 hex 而不是肉眼看起来的字符数来核对。

为什么强调字节级？PS 5.1 的 `-Encoding UTF8` 带三字节 BOM（`EF BB BF`）而非无 BOM；默认换行是两字节 CRLF（hex `0d0a`）而非单个 LF；`-Encoding Unicode` 指 UTF-16LE 而非 UTF-8；`-Encoding ASCII` 遇到中文不报错不告警，直接静默变成问号 `?`。这些差异肉眼看控制台回显很难察觉，落到十六进制比较就无所遁形。本篇只讲这两个主角，`Set-Content` 与 `Out-File` 的细节交给已有专文。

本篇实测还发现了一条比「BOM 只在开头写一次」更深一层的规则：向已经存在且非空、带 BOM 的文件追加时，PowerShell 会优先按已有 BOM 识别编码，此时你命令行传的 `-Encoding` 参数会被忽略；而向没有 BOM 的非空已有文件追加时，才使用你指定的 `-Encoding`，并且不会因为编码带 BOM 就往文件中间补 BOM。这直接解释了为什么有些日志文件会出现「UTF-8 头接 UTF-16LE 尾巴」或者「无 BOM ASCII 头接 UTF-8 中文尾巴」的混合畸形字节。

文章后半部分用精确断言覆盖 `-PassThru` 返回 `Object[]`、只读文件与 `-Force` 的权限矩阵、`Clear-Content` 保留文件身份与创建时间而 `Remove-Item` 删除目录项的差异、`-LiteralPath` 与 `-Path` 通配符对特殊文件名的不同解析，以及缺文件与缺父目录时完全相反的错误走向。所有文件实验都在 GUID 命名的独立临时目录中进行，`finally` 里统一恢复只读属性、删净目录并断言目录不存在，绝不碰仓库或系统目录。

## 操作与核心参数

核心代码在系统临时目录下新建唯一子目录，依次演示：UTF-8 连续两次追加的 BOM 与长度变化、`-NoNewline` 的无换行拼接、`-Encoding ASCII` 写中文变问号的 hex、只读文件不加与加 `-Force` 的写入差异，以及 `Clear-Content` 清空后长度、存在性与创建时间的变化。文件读取核对统一用 `ReadAllBytes` 转小写 hex，输出全部是固定 ASCII 短行。

脚本外层用 `try/finally` 包裹，在 `finally` 中把所有临时文件的 `IsReadOnly` 恢复为 `$false` 再删除临时目录，因此即使某一步操作失败也不会留下删不掉的只读文件。你可以直接看到 utf8_hex 一行以 `efbbbf` 开头且总长 22 个 hex 字符（11 字节）、ascii_cjk_hex 一行只有 `3f0d0a`，最后一行显示清空后长度为 0、文件仍存在且创建时间相同。

```powershell
$ErrorActionPreference = 'Stop'
function BytesHex([string]$Path) {
    $b = [System.IO.File]::ReadAllBytes($Path)
    ($b | ForEach-Object { $_.ToString('x2') }) -join ''
}
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('dt_core_' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
    $f = Join-Path $tmp 'app.log'
    Add-Content -LiteralPath $f -Value 'ab' -Encoding UTF8
    $len1 = (Get-Item -LiteralPath $f).Length
    Add-Content -LiteralPath $f -Value 'cd' -Encoding UTF8
    Write-Output ("utf8_len1=" + $len1)
    Write-Output ("utf8_hex=" + (BytesHex $f))
    $fNoNl = Join-Path $tmp 'nonl.txt'
    Add-Content -LiteralPath $fNoNl -Value 'ab' -Encoding ASCII -NoNewline
    Add-Content -LiteralPath $fNoNl -Value 'cd' -Encoding ASCII -NoNewline
    Write-Output ("nonl_hex=" + (BytesHex $fNoNl))
    $cjk = [string][char]0x4E2D
    $fAsc = Join-Path $tmp 'ascii.txt'
    Add-Content -LiteralPath $fAsc -Value $cjk -Encoding ASCII
    Write-Output ("ascii_cjk_hex=" + (BytesHex $fAsc))
    $ro = Join-Path $tmp 'ro.txt'
    [System.IO.File]::WriteAllText($ro, 'base')
    (Get-Item -LiteralPath $ro).IsReadOnly = $true
    try {
        Add-Content -LiteralPath $ro -Value 'more' -Encoding ASCII -ErrorAction Stop
    } catch {
        Write-Output ("ro_err=" + ($_.FullyQualifiedErrorId -split ',')[0])
    }
    Add-Content -LiteralPath $ro -Value 'more' -Encoding ASCII -Force
    Write-Output ("ro_force_len=" + (Get-Item -LiteralPath $ro).Length)
    $c0 = (Get-Item -LiteralPath $f).CreationTimeUtc
    Clear-Content -LiteralPath $f
    $c1 = (Get-Item -LiteralPath $f).CreationTimeUtc
    Write-Output ("clear_len=" + (Get-Item -LiteralPath $f).Length + " exists=" + (Test-Path -LiteralPath $f) + " same_ct=" + ($c0 -eq $c1))
} finally {
    if (Test-Path -LiteralPath $tmp) {
        Get-ChildItem -LiteralPath $tmp -Recurse -Force -File -ErrorAction SilentlyContinue | ForEach-Object { $_.IsReadOnly = $false }
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}
```

| PS 5.1 实测字节与边界 | 作用与默认规则 | PS 5.1 实测字节与边界 |
|---|---|---|
| `-Value` 字符串内容参数 | 指定要追加的内容；支持直接传参或从管道按值绑定输入 | 默认在每条值末尾追加 CRLF 即 `0d0a`；新文件默认编码对纯 ASCII 无 BOM |
| `-Encoding` 编码参数 | 选择写入编码；无 ValidateSet 特性，内部按枚举类型转换校验 | PS 5.1 的 UTF8 带 BOM、Unicode 指 UTF-16LE；不支持 PS 7 的 `utf8NoBom` |
| `-NoNewline` 换行开关 | 关闭每条值末尾的默认 CRLF 换行追加 | 两次写 ab 与 cd 得无换行拼接 hex `61626364`；关闭换行后末尾也不补 CRLF |
| `-PassThru` 回传开关 | 追加完成后把写入的值对象输出到管道（仅 Add-Content 支持） | 返回 `Object[]` 数组，单值为长度 1、元素是不含 CRLF 的字符串；不加时返回空 |
| `-Force` 强制写入开关 | 强制写入带只读属性保护的目标文件 | 绕过只读完成追加或清空，但不清除文件的 `IsReadOnly` 属性，操作后仍为 True |
| `-Path` 与 `-LiteralPath` | 指定目标路径；前者解析通配符，后者按字面路径处理 | 文件名含方括号时 `-LiteralPath` 正常写入，`-Path` 把方括号当通配字符类解析失败 |
| `Clear-Content` 参数集 | 原地截断已有文件内容到 0 字节；无值输入与编码类参数 | 无 `Encoding`、`NoNewline`、`PassThru`、`Value`；误传这些参数报参数绑定异常 |
| 管道对象输入 `Add-Content` | 逐个管道对象走 `-Value` 路径写入，每个对象独立换行 | 两个短字符串管道输入生成 `70310d0a70320d0a`，数组值同样每个元素带 CRLF |

## 多脚本共享日志文件的追加与定时原地清空

设想一个运维场景：一台 Windows 服务器上的定时任务和外部采集脚本共同往一个固定路径的日志文件写运行记录，目录里对该文件配置了专门的 NTFS 权限策略（允许服务账户修改文件内容，但不允许删除文件目录项），同时外部还有一个进程长期持有该文件的句柄或监控它的创建时间。每隔一段时间需要归档前把日志清空重来，平时业务脚本不断往里追加 UTF-8 文本行，文件里偶尔还会出现中文路径或中文错误描述。在这个场景里，如果把日志文件删掉再重建（用 `Remove-Item` 或者删后重写）就会破坏文件原有权限继承链或触发其他程序找不到目录项；正确做法正是 `Add-Content` 配 `Clear-Content`。

标准操作流程分三步走。第一步先确认目标父目录存在：因为 `Add-Content` 只自动新建文件、不自动新建父目录，目录不存在会抛 `DirectoryNotFoundException`（FQID 首段 `GetContentWriterDirectoryNotFoundError`），所以初始化脚本里先用 `New-Item -ItemType Directory -Path $dir -Force` 把目录建好。第二步所有追加调用统一写成带 `-LiteralPath`、显式 `-Encoding UTF8` 的形式；如果某条日志是拼接片段，确认好是否需要换行再决定是否加 `-NoNewline`，需要每条记录独占一行就保持默认换行，不要把换行交给字符串内容里手拼。第三步执行清空任务时先 `Test-Path -LiteralPath $log` 判断存在再调用 `Clear-Content -LiteralPath $log -ErrorAction Stop`（若脚本业务要求「缺文件也算成功」就自己补上这个判断，因为 `Clear-Content` 对不存在的文件会直接抛 `ItemNotFoundException` 和 `PathNotFound`）。

跑完这套流程后按字节核对预期结果：清空前记录一次 `(Get-Item -LiteralPath $log).CreationTimeUtc`，清空后文件仍然存在、`.Length` 精确为 0、`CreationTimeUtc` 与清空前相等、`Clear-Content` 命令本身返回 `$null`；紧接着下一次 `Add-Content -Encoding UTF8` 写入新日志时，因为文件长度已归零、流位置回到 0，会在新日志开头写入一次新的 `EF BB BF` BOM（实测清空后写 `new` 得到 hex `efbbbf6e65770d0a`），之后继续追加不再重复插 BOM。同时提醒：全程不要给中文日志写 `-Encoding ASCII`（会把汉字永久变成 `?`），如果团队工具链硬性要求无 BOM UTF-8，应改用 .NET 的 UTF8Encoding 构造写入器或升级到支持 `utf8NoBom` 的 PowerShell 7，不要指望在 PS 5.1 的 `-Encoding UTF8` 上得到无 BOM 输出。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$WarningPreference = 'SilentlyContinue'
Set-StrictMode -Off

function BytesHex([string]$p) {
    $b = [System.IO.File]::ReadAllBytes($p)
    ($b | ForEach-Object { $_.ToString('x2') }) -join ''
}

function FqidHead($rec) {
    (($rec.FullyQualifiedErrorId -split ',')[0]).Trim()
}

function Invoke-Check([scriptblock]$Action) {
    try {
        $r = @(& $Action)
        return ($r.Count -eq 1 -and $r[0] -is [bool] -and $r[0])
    } catch {
        return $false
    }
}

$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('dt_addc_' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp -ErrorAction Stop | Out-Null

$checks = [ordered]@{}

try {
    $checks['cmdlet_param_split'] = {
        $cmdA = Get-Command Add-Content
        $cmdC = Get-Command Clear-Content
        $hasA = $cmdA.Parameters.ContainsKey('Encoding') -and $cmdA.Parameters.ContainsKey('PassThru') -and $cmdA.Parameters.ContainsKey('NoNewline') -and $cmdA.Parameters.ContainsKey('Value') -and $cmdA.Parameters.ContainsKey('Force')
        $noC = (-not $cmdC.Parameters.ContainsKey('Encoding')) -and (-not $cmdC.Parameters.ContainsKey('NoNewline')) -and (-not $cmdC.Parameters.ContainsKey('PassThru')) -and (-not $cmdC.Parameters.ContainsKey('Value')) -and $cmdC.Parameters.ContainsKey('Force')
        $vsCount = @($cmdA.Parameters['Encoding'].Attributes | Where-Object { $_.TypeId.Name -eq 'ValidateSetAttribute' }).Count
        ($hasA -and $noC -and ($vsCount -eq 0))
    }.GetNewClosure()

    $checks['default_and_ascii_crlf_bytes'] = {
        $f1 = Join-Path $tmp 'def.txt'
        $f2 = Join-Path $tmp 'asc.txt'
        $pre = (-not (Test-Path -LiteralPath $f1)) -and (-not (Test-Path -LiteralPath $f2))
        $null = Add-Content -LiteralPath $f1 -Value 'abc' -ErrorAction Stop
        $null = Add-Content -LiteralPath $f2 -Value 'abc' -Encoding ASCII -ErrorAction Stop
        ($pre -and ((BytesHex $f1) -ceq '6162630d0a') -and ((Get-Item -LiteralPath $f1).Length -eq 5) -and ((BytesHex $f2) -ceq '6162630d0a'))
    }.GetNewClosure()

    $checks['utf8_bom_single_new_twice'] = {
        $f = Join-Path $tmp 'utf8_twice.txt'
        $null = Add-Content -LiteralPath $f -Value 'ab' -Encoding UTF8 -ErrorAction Stop
        $len1 = (Get-Item -LiteralPath $f).Length
        $null = Add-Content -LiteralPath $f -Value 'cd' -Encoding UTF8 -ErrorAction Stop
        $hex = BytesHex $f
        $len2 = (Get-Item -LiteralPath $f).Length
        $bomCount = [int](($hex.Length - ($hex.Replace('efbbbf', '').Length)) / 6)
        ($len1 -eq 7 -and $len2 -eq 11 -and ($hex -ceq 'efbbbf61620d0a63640d0a') -and $bomCount -eq 1)
    }.GetNewClosure()

    $checks['utf8_append_to_nobom_no_insert'] = {
        $fMix = Join-Path $tmp 'mix_xy.txt'
        [System.IO.File]::WriteAllBytes($fMix, [byte[]]@(88, 89))
        $null = Add-Content -LiteralPath $fMix -Value 'ZZ' -Encoding UTF8 -ErrorAction Stop
        $emptyF = Join-Path $tmp 'empty0.txt'
        [System.IO.File]::WriteAllBytes($emptyF, [byte[]]@())
        $null = Add-Content -LiteralPath $emptyF -Value 'B' -Encoding UTF8 -NoNewline -ErrorAction Stop
        ((BytesHex $fMix) -ceq '58595a5a0d0a') -and ((Get-Item -LiteralPath $fMix).Length -eq 6) -and ((BytesHex $emptyF) -ceq 'efbbbf42')
    }.GetNewClosure()

    $checks['bom_detect_overrides_param_encoding'] = {
        $fa = Join-Path $tmp 'bom_u16.txt'
        $fb = Join-Path $tmp 'bom_utf8.txt'
        $null = Add-Content -LiteralPath $fa -Value 'A' -Encoding Unicode -NoNewline -ErrorAction Stop
        $null = Add-Content -LiteralPath $fa -Value '中' -Encoding UTF8 -NoNewline -ErrorAction Stop
        $null = Add-Content -LiteralPath $fb -Value 'A' -Encoding UTF8 -NoNewline -ErrorAction Stop
        $null = Add-Content -LiteralPath $fb -Value '中' -Encoding ASCII -NoNewline -ErrorAction Stop
        ((BytesHex $fa) -ceq 'fffe41002d4e') -and ((BytesHex $fb) -ceq 'efbbbf41e4b8ad')
    }.GetNewClosure()

    $checks['ascii_cjk_lossy_question_mark'] = {
        $f1 = Join-Path $tmp 'cjk_ascii.txt'
        $f2 = Join-Path $tmp 'cjk_utf8.txt'
        $null = Add-Content -LiteralPath $f1 -Value '中' -Encoding ASCII -ErrorAction Stop
        $null = Add-Content -LiteralPath $f2 -Value '中' -Encoding UTF8 -ErrorAction Stop
        ((BytesHex $f1) -ceq '3f0d0a') -and ((Get-Item -LiteralPath $f1).Length -eq 3) -and ((BytesHex $f2) -ceq 'efbbbfe4b8ad0d0a') -and ((Get-Item -LiteralPath $f2).Length -eq 8)
    }.GetNewClosure()

    $checks['unicode_utf16le_bytes'] = {
        $f1 = Join-Path $tmp 'u16_a.txt'
        $f2 = Join-Path $tmp 'u16_ab.txt'
        $null = Add-Content -LiteralPath $f1 -Value 'A' -Encoding Unicode -ErrorAction Stop
        $null = Add-Content -LiteralPath $f2 -Value 'A' -Encoding Unicode -NoNewline -ErrorAction Stop
        $null = Add-Content -LiteralPath $f2 -Value 'B' -Encoding Unicode -NoNewline -ErrorAction Stop
        ((BytesHex $f1) -ceq 'fffe41000d000a00') -and ((Get-Item -LiteralPath $f1).Length -eq 8) -and ((BytesHex $f2) -ceq 'fffe41004200')
    }.GetNewClosure()

    $checks['nonewline_array_pipe_values'] = {
        $f1 = Join-Path $tmp 'nn.txt'
        $f2 = Join-Path $tmp 'arr.txt'
        $f3 = Join-Path $tmp 'pipe.txt'
        $null = Add-Content -LiteralPath $f1 -Value 'ab' -Encoding ASCII -NoNewline -ErrorAction Stop
        $null = Add-Content -LiteralPath $f1 -Value 'cd' -Encoding ASCII -NoNewline -ErrorAction Stop
        $null = Add-Content -LiteralPath $f2 -Value @('x', 'y') -Encoding ASCII -ErrorAction Stop
        $null = ('p1', 'p2' | Add-Content -Path $f3 -Encoding ASCII -ErrorAction Stop)
        ((BytesHex $f1) -ceq '61626364') -and ((Get-Item -LiteralPath $f1).Length -eq 4) -and ((BytesHex $f2) -ceq '780d0a790d0a') -and ((BytesHex $f3) -ceq '70310d0a70320d0a')
    }.GetNewClosure()

    $checks['missing_file_and_dir_errors'] = {
        $newF = Join-Path $tmp 'auto_new.txt'
        $preMissing = -not (Test-Path -LiteralPath $newF)
        $null = Add-Content -LiteralPath $newF -Value 'ok' -Encoding ASCII -ErrorAction Stop
        $nowExists = Test-Path -LiteralPath $newF

        $badDirFqid = ''
        $badDirType = ''
        try {
            $null = Add-Content -LiteralPath (Join-Path $tmp 'no_such_dir\a.txt') -Value 'x' -Encoding ASCII -ErrorAction Stop
        } catch {
            $badDirType = $_.Exception.GetType().Name
            $badDirFqid = FqidHead $_
        }

        $missingClr = Join-Path $tmp 'never_there.txt'
        $clrFqid = ''
        $clrType = ''
        try {
            $null = Clear-Content -LiteralPath $missingClr -ErrorAction Stop
        } catch {
            $clrType = $_.Exception.GetType().Name
            $clrFqid = FqidHead $_
        }

        ($preMissing -and $nowExists -and $badDirType -eq 'DirectoryNotFoundException' -and $badDirFqid -eq 'GetContentWriterDirectoryNotFoundError' -and $clrType -eq 'ItemNotFoundException' -and $clrFqid -eq 'PathNotFound' -and (-not (Test-Path -LiteralPath $missingClr)))
    }.GetNewClosure()

    $checks['clear_keeps_file_creation_time'] = {
        $f = Join-Path $tmp 'log_keep.txt'
        $frm = Join-Path $tmp 'log_rm.txt'
        [System.IO.File]::WriteAllText($f, 'some content here')
        [System.IO.File]::WriteAllText($frm, 'temp')
        $c0 = (Get-Item -LiteralPath $f).CreationTimeUtc
        $retClr = Clear-Content -LiteralPath $f -ErrorAction Stop
        $c1 = (Get-Item -LiteralPath $f).CreationTimeUtc
        $len1 = (Get-Item -LiteralPath $f).Length
        $empty2 = Join-Path $tmp 'already_empty.txt'
        [System.IO.File]::WriteAllBytes($empty2, [byte[]]@())
        $null = Clear-Content -LiteralPath $empty2 -ErrorAction Stop
        Remove-Item -LiteralPath $frm -Force -ErrorAction Stop
        ($null -eq $retClr) -and (Test-Path -LiteralPath $f) -and ($len1 -eq 0) -and ($c0 -eq $c1) -and ((Get-Item -LiteralPath $empty2).Length -eq 0) -and (-not (Test-Path -LiteralPath $frm))
    }.GetNewClosure()

    $results = [ordered]@{}
    foreach ($k in $checks.Keys) {
        $results[$k] = Invoke-Check $checks[$k]
    }
} finally {
    if (Test-Path -LiteralPath $tmp) {
        Get-ChildItem -LiteralPath $tmp -Recurse -Force -File -ErrorAction SilentlyContinue | ForEach-Object {
            $_.IsReadOnly = $false
        }
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

if (Test-Path -LiteralPath $tmp) {
    exit 1
}
if ($results.Count -ne 10) {
    exit 1
}
foreach ($k in $results.Keys) {
    if (-not $results[$k]) {
        [Console]::Error.WriteLine("failed: $k")
        exit 1
    }
}
foreach ($k in $results.Keys) {
    [Console]::WriteLine("$k=true")
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
cmdlet_param_split=true
default_and_ascii_crlf_bytes=true
utf8_bom_single_new_twice=true
utf8_append_to_nobom_no_insert=true
bom_detect_overrides_param_encoding=true
ascii_cjk_lossy_question_mark=true
unicode_utf16le_bytes=true
nonewline_array_pipe_values=true
missing_file_and_dir_errors=true
clear_keeps_file_creation_time=true
```

![Add-Content 与 Clear-Content 字节编码实测 终端实测输出截图](/images/ps-add-content-clear-content-encoding-bytes-output.png)

基础脚本十行全部通过，说明从参数元数据到字节十六进制的十组事实在 PS 5.1.26100.10248 上完全成立。`cmdlet_param_split=true` 用 `Get-Command` 对比了两个命令的参数集合：`Add-Content` 拥有 `Encoding`、`PassThru`、`NoNewline`、`Value` 与 `Force`，而 `Clear-Content` 只有 `Force` 和路径过滤类参数，前面四个参数一个都没有；同时验证了 `Add-Content` 的 `Encoding` 参数属性列表里 `ValidateSet` 特性数量为 0——编码值不是简单的字符串白名单校验，而是绑定到 `FileSystemCmdletProviderEncoding` 枚举类型做转换，这一点直接决定了非法编码名的报错形态。

`default_and_ascii_crlf_bytes=true` 给出最基础的字节锚点：对全新路径调用不加 `-Encoding` 的 `Add-Content` 写 `abc`，调用前 `Test-Path` 为 False、调用后文件生成且长度为 5 字节，hex 精确为 `6162630d0a`。拆解这十个十六进制字符：`61 62 63` 对应小写字母 a、b、c，`0d 0a` 是回车加换行的 Windows CRLF，开头直接是 `61` 而不是 `efbbbf`，说明默认编码下纯 ASCII 写入没有 BOM。显式 `-Encoding ASCII` 写 `abc` 得到一模一样的 `6162630d0a`。注意默认编码在 PS 5.1 里是系统 ANSI 代码页（Default），所以本文只对纯 ASCII 字符断言默认编码的通用 hex，非 ASCII 字符的字节在不同区域设置的机器上会随系统代码页变化。

接下来三行是 BOM 与编码规则的核心。`utf8_bom_single_new_twice=true` 记录第一次 UTF-8 写 `ab` 后长度为 7（3 字节 BOM `efbbbf` 加 `6162` 加 `0d0a`），第二次追加 `cd` 后长度为 11，最终 hex 精确为 `efbbbf61620d0a63640d0a`，而且统计 `efbbbf` 在 hex 里只出现 1 次——追加不会往文件中间插第二个 BOM。`utf8_append_to_nobom_no_insert=true` 做了两个补充实验：用 `WriteAllBytes` 预写无 BOM 的 `XY`（`58 59`）再追加 `-Encoding UTF8` 的 `ZZ`，得到 `58595a5a0d0a`，没有插入 BOM；而对一个已经存在的 0 字节空文件写 UTF-8 `B`，得到 `efbbbf42`——说明 BOM 写入的真正触发点是「流写入位置为 0」，不是「文件是否预先存在」。`unicode_utf16le_bytes=true` 则显示 `Unicode` 编码写单个 `A` 加换行产生 8 字节 `fffe41000d000a00`（2 字节 `fffe` BOM 加 2 字节 `4100` 加 4 字节 UTF-16LE 的 CRLF），连 ASCII 字符和换行符都占双字节。

`bom_detect_overrides_param_encoding=true` 是本次实测最值得划线记住的一行。脚本先用 `Unicode`（UTF-16LE）写 `A` 建立带 `fffe` BOM 的文件，随后明确指定 `-Encoding UTF8` 追加中文（不加换行），结果 hex 是 `fffe41002d4e`——追加的字节 `2d4e` 是 UTF-16LE 编码，完全无视了命令里的 UTF8 参数；反过来，先用 UTF-8 建立带 `efbbbf` 的文件再传 `-Encoding ASCII` 写中文，结果 `efbbbf41e4b8ad` 保留了完整的 UTF-8 三字节 `e4b8ad`，没有变成问号。结论非常明确：只要已有非空文件带可识别 BOM，PS 5.1 就按 BOM 对应的编码续写，命令行 `-Encoding` 不生效。

其余四行补齐其余关键差异。`ascii_cjk_lossy_question_mark=true` 对比同一字符在两种编码下的命运：ASCII 模式下得到 `3f0d0a`（3 字节，`3f` 就是问号，汉字永久丢失且零报错），UTF-8 模式下得到 `efbbbfe4b8ad0d0a`（8 字节无损）。`nonewline_array_pipe_values=true` 同时验证 `-NoNewline` 两次追加无缝拼成 `61626364`、`@("x","y")` 数组产生带尾换行的 `780d0a790d0a`、管道字符串产生 `70310d0a70320d0a`。`missing_file_and_dir_errors=true` 把三种缺失场景分开：目标文件不存在时 `Add-Content` 自动建文件；父目录不存在时报 `DirectoryNotFoundException` 和 FQID `GetContentWriterDirectoryNotFoundError`；`Clear-Content` 目标文件不存在时报 `ItemNotFoundException` 和 `PathNotFound` 且不建空文件。最后 `clear_keeps_file_creation_time=true` 确认清空后返回 `$null`、文件存在、长度归 0、`CreationTimeUtc` 不变，而对另一个文件 `Remove-Item` 后 `Test-Path` 变 False。

## 常见报错与排查对照

PowerShell 文件写入脚本出问题后最难排查的一类现象是「命令显示成功了，但文件大小、编码或内容不对」，因为编码有损替换、BOM 叠加策略和只读属性处理都不会弹红色报错框。下表把本机实测的异常类名、FQID 首段、字节异常现象与处理动作一一对应，排错时优先抓 `FullyQualifiedErrorId` 逗号前的首段和 `ReadAllBytes` 的 hex 前 6 位。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 目录不存在报 DirectoryNotFoundException | `Add-Content` 只自动建文件不建父目录，FQID 为 GetContentWriterDirectoryNotFoundError | 先用 `New-Item -ItemType Directory -Force` 创建父目录再追加 |
| 清空不存在文件报 ItemNotFoundException | `Clear-Content` 不自动建文件，FQID 为 PathNotFound，调用后文件仍不存在 | 清空前先 `Test-Path -LiteralPath` 判断，缺失时按业务需求跳过或新建 |
| 日志中文全部变成问号且命令返回成功 | 误用 `-Encoding ASCII` 写非 ASCII 字符，0x3F 不可逆替换且零告警 | 改显式用 `-Encoding UTF8` 并核对 hex 中出现 `e4b8ad` 类多字节 |
| 文件开头是 EF BB BF 但正文解析异常 | 把 PS 5.1 的 `-Encoding UTF8` 当成无 BOM UTF-8，或未料到已有 BOM 决定编码 | 统一从一开始用同一编码写文件；追加前先确认目标文件 BOM 类型 |
| 无 BOM 文件后面拼接出乱码或双字节 | 已有文件无 BOM 时 `-Encoding` 生效且不补 BOM，跨编码追加造成混合格式 | 保持同文件同一编码写入；发现混码后停止追加并统一重写编码 |
| 报 ParameterBindingException 无法转换 Encoding | 写了 PS 7 专有的 `utf8NoBom` 或其他非法编码名，FQID 为 CannotConvertArgumentNoMessage | PS 5.1 只用枚举内编码名如 UTF8、Unicode、ASCII，勿写 `utf8NoBom` |
| 报 UnauthorizedAccessException 但按 FQID 分支没匹配 | 只按异常类名写判断，混淆了 Add 与 Clear 不同的 FQID 前缀 | Add 匹配 `GetContentWriter...` 前缀，Clear 匹配 `ClearContent...` 前缀（写全 FQID 首段） |
| 文件名带方括号时写入失败或清空范围扩大 | 把含方括号的路径传给 `-Path` 触发通配符解析，或 `-Path` 传宽通配模式 | 固定单文件统一改用 `-LiteralPath`，批量清理前先预览匹配列表 |

## 实测 Force 权限矩阵与 PassThru 边界

进阶脚本聚焦生产环境里真正会咬人的组合行为：只读文件在不加与加 `-Force` 下的异常类型、FQID 首段和长度变化（并验证 `-Force` 结束后只读属性是否还在）、`Clear-Content` 加 `-Force` 的真实结果、`Add-Content` 的 `-PassThru` 返回对象结构与返回值细节、非法编码名的内层异常类型，以及 `-Value` 传数字、布尔、`$null` 和空字符串时的字节级差别。

另外一组实验专门验证路径与清理后的回环行为：含方括号文件名在 `-LiteralPath` 与 `-Path` 下的不同表现、`Clear-Content -Path` 带通配符时一次清空多个文件的副作用，以及「先清空再用 UTF-8 追加」后 BOM 和创建时间的精确表现。所有只读文件最终都由 `finally` 统一恢复属性并删除临时目录，并断言临时目录已不存在。

```powershell
$ErrorActionPreference = 'Stop'
$WarningPreference = 'SilentlyContinue'
Set-StrictMode -Off

function BytesHex([string]$p) {
    $b = [System.IO.File]::ReadAllBytes($p)
    ($b | ForEach-Object { $_.ToString('x2') }) -join ''
}

function FqidHead($rec) {
    (($rec.FullyQualifiedErrorId -split ',')[0]).Trim()
}

function Invoke-Check([scriptblock]$Action) {
    try {
        $r = @(& $Action)
        return ($r.Count -eq 1 -and $r[0] -is [bool] -and $r[0])
    } catch {
        return $false
    }
}

$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('dt_addca_' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp -ErrorAction Stop | Out-Null

$checks = [ordered]@{}

try {
    $checks['readonly_add_force_matrix'] = {
        $f = Join-Path $tmp 'ro_add.txt'
        [System.IO.File]::WriteAllText($f, 'base')
        (Get-Item -LiteralPath $f).IsReadOnly = $true

        $errType = ''
        $errFqid = ''
        try {
            $null = Add-Content -LiteralPath $f -Value 'more' -Encoding ASCII -ErrorAction Stop
        } catch {
            $errType = $_.Exception.GetType().Name
            $errFqid = FqidHead $_
        }
        $lenBeforeForce = (Get-Item -LiteralPath $f).Length

        $null = Add-Content -LiteralPath $f -Value 'more' -Encoding ASCII -Force -ErrorAction Stop
        $lenAfterForce = (Get-Item -LiteralPath $f).Length
        $hexAfter = BytesHex $f
        $roStill = (Get-Item -LiteralPath $f).IsReadOnly

        ($errType -eq 'UnauthorizedAccessException' -and $errFqid -eq 'GetContentWriterUnauthorizedAccessError' -and $lenBeforeForce -eq 4 -and $lenAfterForce -eq 10 -and ($hexAfter -ceq '626173656d6f72650d0a') -and $roStill)
    }.GetNewClosure()

    $checks['readonly_clear_force_and_error_fqid'] = {
        $f = Join-Path $tmp 'ro_clr.txt'
        [System.IO.File]::WriteAllText($f, 'ro_data')
        (Get-Item -LiteralPath $f).IsReadOnly = $true

        $errType = ''
        $errFqid = ''
        try {
            $null = Clear-Content -LiteralPath $f -ErrorAction Stop
        } catch {
            $errType = $_.Exception.GetType().Name
            $errFqid = FqidHead $_
        }
        $lenBeforeForce = (Get-Item -LiteralPath $f).Length
        $hexBeforeForce = BytesHex $f

        $null = Clear-Content -LiteralPath $f -Force -ErrorAction Stop
        $lenAfterForce = (Get-Item -LiteralPath $f).Length
        $roStill = (Get-Item -LiteralPath $f).IsReadOnly

        ($errType -eq 'UnauthorizedAccessException' -and $errFqid -eq 'ClearContentUnauthorizedAccessError' -and $lenBeforeForce -eq 7 -and ($hexBeforeForce -ceq '726f5f64617461') -and $lenAfterForce -eq 0 -and $roStill)
    }.GetNewClosure()

    $checks['pass_thru_and_default_return'] = {
        $f = Join-Path $tmp 'pt.txt'
        $noPt = Add-Content -LiteralPath $f -Value 'first' -Encoding ASCII -ErrorAction Stop
        $pt1 = Add-Content -LiteralPath $f -Value 'q' -Encoding ASCII -PassThru -ErrorAction Stop
        $pt2 = Add-Content -LiteralPath $f -Value @('m1', 'm2') -Encoding ASCII -PassThru -ErrorAction Stop

        ($null -eq $noPt) -and ($pt1.GetType().Name -eq 'Object[]') -and ($pt1.Length -eq 1) -and ($pt1[0].GetType().Name -eq 'String') -and ([string]$pt1[0] -ceq 'q') -and ($pt2.GetType().Name -eq 'Object[]') -and ($pt2.Length -eq 2) -and ([string]$pt2[0] -ceq 'm1') -and ([string]$pt2[1] -ceq 'm2')
    }.GetNewClosure()

    $checks['encoding_param_enum_conversion'] = {
        $f = Join-Path $tmp 'enc_no_bom.txt'
        $errType = ''
        $errFqid = ''
        $innerType = ''
        try {
            $null = Add-Content -LiteralPath $f -Value 'x' -Encoding utf8NoBom -ErrorAction Stop
        } catch {
            $errType = $_.Exception.GetType().Name
            $errFqid = FqidHead $_
            if ($null -ne $_.Exception.InnerException) {
                $innerType = $_.Exception.InnerException.GetType().Name
            }
        }
        $notCreated = -not (Test-Path -LiteralPath $f)
        $null = Add-Content -LiteralPath $f -Value 'x' -Encoding UTF8 -NoNewline -ErrorAction Stop

        ($errType -eq 'ParameterBindingException' -and $errFqid -eq 'CannotConvertArgumentNoMessage' -and $innerType -eq 'PSInvalidCastException' -and $notCreated -and ((BytesHex $f) -ceq 'efbbbf78'))
    }.GetNewClosure()

    $checks['existing_nobom_cross_encoding_no_bom'] = {
        $f1 = Join-Path $tmp 'nobom_u16.txt'
        $f2 = Join-Path $tmp 'nobom_utf8.txt'
        [System.IO.File]::WriteAllBytes($f1, [byte[]]@(88, 89))
        [System.IO.File]::WriteAllBytes($f2, [byte[]]@(88, 89))
        $null = Add-Content -LiteralPath $f1 -Value '中' -Encoding Unicode -NoNewline -ErrorAction Stop
        $null = Add-Content -LiteralPath $f2 -Value '中' -Encoding UTF8 -NoNewline -ErrorAction Stop

        ((BytesHex $f1) -ceq '58592d4e') -and ((BytesHex $f2) -ceq '5859e4b8ad')
    }.GetNewClosure()

    $checks['literal_vs_path_wildcard_brackets'] = {
        $fb = Join-Path $tmp 'log[1].txt'
        [System.IO.File]::WriteAllText($fb, 'start')
        $null = Add-Content -LiteralPath $fb -Value 'end' -Encoding ASCII -ErrorAction Stop
        $hexLit = BytesHex $fb

        $pErrType = ''
        $pErrFqid = ''
        try {
            $null = Add-Content -Path $fb -Value 'p' -Encoding ASCII -ErrorAction Stop
        } catch {
            $pErrType = $_.Exception.GetType().Name
            $pErrFqid = FqidHead $_
        }
        $hexAfterPath = BytesHex $fb

        $wa = Join-Path $tmp 'wa.log'
        $wb = Join-Path $tmp 'wb.log'
        [System.IO.File]::WriteAllText($wa, 'aaa')
        [System.IO.File]::WriteAllText($wb, 'bbb')
        $null = Clear-Content -Path (Join-Path $tmp 'w*.log') -ErrorAction Stop

        ($hexLit -ceq '7374617274656e640d0a') -and ($pErrType -eq 'ParameterBindingException') -and ($pErrFqid -eq 'NamedParameterNotFound') -and ($hexAfterPath -ceq '7374617274656e640d0a') -and ((Get-Item -LiteralPath $wa).Length -eq 0) -and ((Get-Item -LiteralPath $wb).Length -eq 0) -and (Test-Path -LiteralPath $wa) -and (Test-Path -LiteralPath $wb)
    }.GetNewClosure()

    $checks['value_coercion_null_and_empty'] = {
        $f = Join-Path $tmp 'vals.txt'
        $fe = Join-Path $tmp 'empty_val.txt'
        $null = Add-Content -LiteralPath $f -Value @(123, $true) -Encoding ASCII -ErrorAction Stop
        $hexBeforeNull = BytesHex $f
        $null = Add-Content -LiteralPath $f -Value $null -Encoding ASCII -ErrorAction Stop
        $hexAfterNull = BytesHex $f
        [System.IO.File]::WriteAllBytes($fe, [byte[]]@(88))
        $null = Add-Content -LiteralPath $fe -Value '' -Encoding ASCII -ErrorAction Stop

        ($hexBeforeNull -ceq '3132330d0a547275650d0a') -and ($hexAfterNull -ceq '3132330d0a547275650d0a') -and ((BytesHex $fe) -ceq '580d0a')
    }.GetNewClosure()

    $checks['clear_then_utf8_recreate_bom_reset'] = {
        $f = Join-Path $tmp 'reused_log.txt'
        $null = Add-Content -LiteralPath $f -Value 'old_line' -Encoding UTF8 -ErrorAction Stop
        $c0 = (Get-Item -LiteralPath $f).CreationTimeUtc
        $null = Clear-Content -LiteralPath $f -ErrorAction Stop
        $lenZero = (Get-Item -LiteralPath $f).Length
        $null = Add-Content -LiteralPath $f -Value 'new' -Encoding UTF8 -ErrorAction Stop
        $hex = BytesHex $f
        $c1 = (Get-Item -LiteralPath $f).CreationTimeUtc

        ($lenZero -eq 0 -and ($hex -ceq 'efbbbf6e65770d0a') -and ($c0 -eq $c1))
    }.GetNewClosure()

    $checks['clear_unknown_params_rejected'] = {
        $f = Join-Path $tmp 'clear_params.txt'
        [System.IO.File]::WriteAllText($f, 'keepme')
        $h0 = BytesHex $f

        $t1 = ''; $q1 = ''
        try {
            $null = Clear-Content -LiteralPath $f -Encoding UTF8 -ErrorAction Stop
        } catch {
            $t1 = $_.Exception.GetType().Name
            $q1 = FqidHead $_
        }
        $t2 = ''; $q2 = ''
        try {
            $null = Clear-Content -LiteralPath $f -Value 'x' -ErrorAction Stop
        } catch {
            $t2 = $_.Exception.GetType().Name
            $q2 = FqidHead $_
        }

        ($t1 -eq 'ParameterBindingException' -and $q1 -eq 'NamedParameterNotFound' -and $t2 -eq 'ParameterBindingException' -and $q2 -eq 'NamedParameterNotFound' -and ((BytesHex $f) -ceq $h0))
    }.GetNewClosure()

    $checks['readonly_manual_restore_and_delete'] = {
        $f = Join-Path $tmp 'manual_ro.txt'
        [System.IO.File]::WriteAllText($f, 'locked_content')
        (Get-Item -LiteralPath $f).IsReadOnly = $true
        $wasRo = (Get-Item -LiteralPath $f).IsReadOnly
        (Get-Item -LiteralPath $f).IsReadOnly = $false
        $nowRo = (Get-Item -LiteralPath $f).IsReadOnly
        Remove-Item -LiteralPath $f -Force -ErrorAction Stop

        ($wasRo -and (-not $nowRo) -and (-not (Test-Path -LiteralPath $f)))
    }.GetNewClosure()

    $results = [ordered]@{}
    foreach ($k in $checks.Keys) {
        $results[$k] = Invoke-Check $checks[$k]
    }
} finally {
    if (Test-Path -LiteralPath $tmp) {
        Get-ChildItem -LiteralPath $tmp -Recurse -Force -File -ErrorAction SilentlyContinue | ForEach-Object {
            $_.IsReadOnly = $false
        }
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

if (Test-Path -LiteralPath $tmp) {
    exit 1
}
if ($results.Count -ne 10) {
    exit 1
}
foreach ($k in $results.Keys) {
    if (-not $results[$k]) {
        [Console]::Error.WriteLine("failed: $k")
        exit 1
    }
}
foreach ($k in $results.Keys) {
    [Console]::WriteLine("$k=true")
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
readonly_add_force_matrix=true
readonly_clear_force_and_error_fqid=true
pass_thru_and_default_return=true
encoding_param_enum_conversion=true
existing_nobom_cross_encoding_no_bom=true
literal_vs_path_wildcard_brackets=true
value_coercion_null_and_empty=true
clear_then_utf8_recreate_bom_reset=true
clear_unknown_params_rejected=true
readonly_manual_restore_and_delete=true
```

先看只读权限矩阵两行，里面有几个只靠手册根本猜不准的点。`readonly_add_force_matrix=true` 对预写 4 字节 `base` 并把 IsReadOnly 属性设为 `$true` 的文件测试：不加 `-Force` 追加 `more` 抛 `UnauthorizedAccessException`，FQID 首段是 `GetContentWriterUnauthorizedAccessError`，失败后文件长度仍是 4（连一个换行字节都没写进去）；加 `-Force` 后追加成功，长度变为 10（`base` 4 字节加 `more` 4 字节加 `0d0a` 2 字节），完整 hex 为 `626173656d6f72650d0a`，而最关键的收尾断言是此时 `IsReadOnly` 仍为 True——`-Force` 只是本次操作绕过只读检查，并没有把文件的只读属性清掉。`readonly_clear_force_and_error_fqid=true` 验证了清空侧：对 7 字节 `ro_data` 不加 `-Force` 同样抛 `UnauthorizedAccessException`，但 FQID 首段变成了 `ClearContentUnauthorizedAccessError`，长度保持 7 且原始字节 hex 未变；加 `-Force` 后 `Clear-Content` 在只读文件上同样成功，长度归 0，且 `IsReadOnly` 依然是 True。如果你的脚本用 FQID 做精细化分支重试，两个前缀必须分别写对，不能图省事只判断异常类名。

第二组两行讲返回通道与编码参数转换。`pass_thru_and_default_return=true` 验证：不加 `-PassThru` 时 `Add-Content` 的返回值为 `$null`，不往调用方函数的输出流里塞任何东西；加 `-PassThru` 写单个 `q` 时，接住返回值的变量类型名是 `Object[]`、`.Length` 为 1，第 0 个元素类型是 `String` 且值就是 `q`（字符编码 hex 只有 `71`，不带写入文件时的 CRLF 换行）；传数组 `@("m1","m2")` 加 `-PassThru` 得到长度为 2 的 `Object[]`。这意味着封装函数时一旦加上 `-PassThru`，你的函数就会向管道吐出内容字符串；调用方若用变量接住函数返回值，接到的会变成包含这些字符串的混合对象数组。`encoding_param_enum_conversion=true` 则给出 `utf8NoBom` 的精确报错档案：异常类型 `ParameterBindingException`、FQID 首段 `CannotConvertArgumentNoMessage`、内层异常 `PSInvalidCastException`，失败后目标文件根本没被创建；改用合法的 `-Encoding UTF8` 写 `x` 立即生成 4 字节 `efbbbf78`。这也再次解释了为什么参数上找不到 `ValidateSet` 特性：它的白名单来自枚举转换而不是特性标签。

第三组两行把「无 BOM 已有文件」的追加规则推到极端场景。`existing_nobom_cross_encoding_no_bom=true` 从同样以 `5859`（`XY`）开头的两个无 BOM 文件出发：一个用 `-Encoding Unicode -NoNewline` 追加中文，最终 hex 为 `58592d4e`——前两个字节还是 ASCII 的 X 和 Y，后面直接拼上中文的 UTF-16LE 码元，连 `fffe` 文件头 BOM 都没补；另一个用 `-Encoding UTF8 -NoNewline` 追加同一个汉字，最终 hex 为 `5859e4b8ad`——ASCII 前缀后接 UTF-8 三字节但文件头依然没有 BOM。这就构成了非常棘手的跨工具兼容陷阱：其他软件靠 BOM 嗅探文件编码，看到一个没有 BOM 的文件会默认按 ANSI 猜编码，读到后半截的多字节序列时就会解出乱码。因此「一个文件从生到死固定一种编码」不是洁癖，而是避免混合字节格式的底线。

最后四行覆盖路径、值转换与状态复原。`literal_vs_path_wildcard_brackets=true` 显示对文件名 `log[1].txt` 用 `-LiteralPath` 追加正常得到预期字节，用 `-Path` 传同样字符串则因方括号被当通配符解析而抛 `ParameterBindingException`（FQID `NamedParameterNotFound`），原文件字节分毫未动；同一段还用 `Clear-Content -Path` 配 `w*.log` 通配模式同时把 `wa.log` 和 `wb.log` 清零为 0 字节且两个文件都还在——通配符配合原地清零非常危险，模式一宽就会误清一批日志。`value_coercion_null_and_empty=true` 揭示非字符串值转换细节：传 `@(123, $true)` 落盘为 `123` 和 `True` 加 CRLF（布尔值大写 T 拼成 `True` 而非小写 true），传 `$null` 时一个字节都不写（连换行都不加），而传空字符串 `""` 却会写入一对 CRLF 换行字节。`clear_then_utf8_recreate_bom_reset=true` 验证了清空再写入的完整闭环：UTF-8 旧日志清空到 0 字节后 `CreationTimeUtc` 不变，紧接着 UTF-8 追加 `new` 得到 `efbbbf6e65770d0a`，新 BOM 干净地落在文件第 0 位置。最后 `readonly_manual_restore_and_delete=true` 确认手动把 `IsReadOnly` 改回 `$false` 后文件可正常移除，与脚本 `finally` 清理逻辑相互印证。

## 注意事项与适用边界

- PS 5.1 的 `-Encoding UTF8` 带 BOM，不支持 `utf8NoBom`；传它会抛 `ParameterBindingException`。
- `-Encoding ASCII` 遇到中文直接静默替换为 `0x3F` 问号且不抛异常不告警；处理任何可能含非英文字符的文本时都不要用 ASCII 编码写入。
- 已有非空文件带 BOM 时追加会忽略 `-Encoding` 参数按 BOM 编码续写；已有文件无 BOM 时按 `-Encoding` 追加且不补 BOM，跨编码追加会制造混合编码文件。
- `Clear-Content -Path` 支持通配符匹配多个文件，一旦模式过宽会把所有匹配文件同时原地截断为 0 字节且不进回收站；脚本里处理确定文件优先用 `-LiteralPath`。

