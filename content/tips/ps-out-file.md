---
title: PowerShell Out-File 与 > 重定向实测：5.1 三种默认编码、UTF-16 BOM 与 -Width 截断
slug: ps-out-file
summary: 实测 PS 5.1 重定向与 Out-File 默认 UTF-16 编码差异、BOM 字节与表格输出宽度截断。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 与 7.7.1
verifiedAt: '2026-12-19'
publishedAt: '2026-12-19'
tags:
- powershell
- cli
- troubleshooting
---

PowerShell 里写文件有好几种常见姿势：管道 `| Out-File`、重定向 `>`、`Set-Content`，还有 .NET 方法 `WriteAllText`。最折磨人的是：同样一个中文变量，用不同命令导出来的文件编码居然不一样——在 Windows 自带的 PowerShell 5.1 里，一个导出后给别的程序读就报格式错（开头带 UTF-16 BOM），换成 Linux 程序读又是另一种坑。

另外「`Out-File` 会截断长内容」这个流传很广的说法到底截断什么？这篇用真实文件的字节头（BOM）逐字节验证 PS 5.1 与 PS 7.7.1 的默认编码差异，并测试 `-Width` 在什么对象上截断、纯长字符串会不会被截断。

## 操作与核心参数

跨平台写文件的稳妥写法：显式指定编码（或直接用 .NET API 写 UTF-8 无 BOM）：

```powershell
# PS 5.1 与 PS 7 通用：显式 utf8（注意 5.1 里会带 BOM，7.x 默认 utf8 无 BOM）
$data | Out-File -FilePath './out.txt' -Encoding utf8

# PS 7 专属精细编码参数（5.1 会报 ValidateSet 不支持）：
# utf8NoBom（无 BOM）/ utf8Bom（带 BOM）/ utf16 / ascii 等

# 5.1 与 7 通用、字节完全可控的 .NET 写法（无 BOM UTF-8，推荐跨平台接口文件）
[IO.File]::WriteAllText((Join-Path (Get-Location) 'out.txt'), $content, (New-Object System.Text.UTF8Encoding($false)))
```

| 写法（PS 5.1 默认环境） | 默认编码与 BOM（实测字节头） | 常见踩坑后果 |
|---|---|---|
| `Out-File` 默认（5.1） | UTF-16LE 带 BOM，前 2 字节固定为 `255,254`（十六进制 `FF FE`） | 很多 Linux 工具、`json.loads`、部分后端解析器对 UTF-16 文件直接报错或读出带空格的字节序列 |
| `>` 重定向运算符（5.1） | 本质就是 `Out-File` 的语法糖，默认字节头同样是 `255,254`（UTF-16LE） | 用 `ps > a.txt` 导出的日志想给 Python/bash 直接读时经常踩 UTF-16 的坑 |
| `Set-Content` 默认（5.1，不加 `-Encoding`） | 默认编码是系统 **ANSI（中文 Windows 为 GBK）**——实测 `'中文ABC'` 前 3 字节是 `214,208,206`（GBK 编码的「中」`D6 D0` 和「文」首字节） | 中文在 Windows 记事本能正常看，发给 Linux 按 UTF-8 读就乱码 |
| `Set-Content -Encoding UTF8`（5.1） | UTF-8 **带 BOM**：前 3 字节 `239,187,191`（`EF BB BF`） | 对 Python `json.load`（无 `utf-8-sig`）或部分严格工具可能因文件开头 BOM 报 `Unexpected token` |
| PS 7.x `Out-File` / `>` 默认 | **UTF-8 无 BOM**——实测 `'中文ABC'` 开头字节是 `E4 B8 AD`（「中」的 UTF-8 编码）而不是 `EF BB BF` | PS 7 更适合跨平台默认行为；需要 Excel 双击识别 UTF-8 CSV 时反而要显式 `-Encoding utf8Bom` |
| `-Width` 对表格对象的影响 | 当管道传的是**自定义对象/格式化对象**时 `Out-File` 内部经默认视图格式化成表格文本，默认宽度放不下时右侧列会被截掉（实测默认宽度丢失末尾标记列）；传 `-Width 2000` 后保留；纯字符串则不走表格视图不截断 | 导出表格对象给机器读请优先用 `Export-Csv` 或 `ConvertTo-Json`；给人看文本表格时记得加宽 `-Width` |

## 本机实测：PS 5.1 四种写法导出的前 3 字节对比与默认宽度截断

基础脚本在 Windows PowerShell 5.1 下把同一个 `'中文ABC'` 分别用 `Out-File`（默认）、`>`（默认）、`Set-Content`（默认）、`Set-Content -Encoding UTF8` 写进 4 个文件并读取各自前 3 个字节值，再构造含长属性 `ColA`（250 个 `x`）和末尾标记列 `TailMarker` 的自定义对象分别用默认 `Out-File` 与 `Out-File -Width 2000` 导出，检查末尾标记是否保留，同时测 500 字符纯字符串是否完整。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$lab = Join-Path (Get-Location).Path 'outfile-lab'
New-Item -ItemType Directory -Path $lab -Force | Out-Null
$s = '中文ABC'

# 1. Default encodings in Windows PowerShell 5.1
$fOutFile = Join-Path $lab 'outfile-default.txt'
$fRedirect = Join-Path $lab 'redirect-default.txt'
$fSetContent = Join-Path $lab 'setcontent-default.txt'
$fSetUtf8 = Join-Path $lab 'setcontent-utf8.txt'

$s | Out-File -FilePath $fOutFile
$s > $fRedirect
Set-Content -Path $fSetContent -Value $s
Set-Content -Path $fSetUtf8 -Value $s -Encoding UTF8

function FirstBytes($p, $n = 3) {
  $b = [IO.File]::ReadAllBytes($p)
  return (($b[0..([Math]::Min($n, $b.Length) - 1)]) -join ',')
}

$bOut = FirstBytes $fOutFile
$bRed = FirstBytes $fRedirect
$bSetDef = FirstBytes $fSetContent
$bSetU8 = FirstBytes $fSetUtf8

# 2. -Width truncation applies to FORMATTED TABLE output, test default width vs wide width on long table property
$wObj = [pscustomobject]@{ ColA = ('x' * 250); TailMarker = 'MARKER_TAIL_END_999' }
$wDefault = Join-Path $lab 'table-default-width.txt'
$wWide = Join-Path $lab 'table-wide.txt'
$wObj | Out-File -FilePath $wDefault
$wObj | Out-File -FilePath $wWide -Width 2000

$tDef = [IO.File]::ReadAllText($wDefault)
$tWide = [IO.File]::ReadAllText($wWide)
$defHasMarker = $tDef.Contains('MARKER_TAIL_END_999')
$wideHasMarker = $tWide.Contains('MARKER_TAIL_END_999')

# Pure long string without Format-Table
$sLong = 'x' * 500 + 'ENDOFPURESTRING'
$pLong = Join-Path $lab 'pure-long.txt'
$sLong | Out-File -FilePath $pLong -Encoding UTF8
$pureLongOk = ([IO.File]::ReadAllText($pLong)).Trim().EndsWith('ENDOFPURESTRING')

if (-not ($bOut.StartsWith('255,254') -and $bRed.StartsWith('255,254') -and $bSetU8.StartsWith('239,187,191'))) {
  throw "PS5 default encoding byte checks failed: $bOut / $bRed / $bSetU8"
}
if (-not ($wideHasMarker -and $pureLongOk)) { throw 'wide/pure string checks failed' }

Write-Output ("ps_version=" + $PSVersionTable.PSVersion)
Write-Output ("default_bytes_first3: Out-File=" + $bOut + " gt_redirect=" + $bRed + " (255,254 = UTF-16LE BOM FF FE)")
Write-Output ("SetContent_default_first3=" + $bSetDef + " SetContent_UTF8_first3=" + $bSetU8)
Write-Output ("table_pipeline_default_width_keeps_tail_marker=" + $defHasMarker + " with_width_2000_keeps_marker=" + $wideHasMarker)
Write-Output ("pure_500_char_string_not_truncated_by_OutFile=" + $pureLongOk)
Write-Output 'ALL_ASSERTIONS_PASSED'
exit 0
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
ps_version=5.1.26100.10248
default_bytes_first3: Out-File=255,254,45 gt_redirect=255,254,45 (255,254 = UTF-16LE BOM FF FE)
SetContent_default_first3=214,208,206 SetContent_UTF8_first3=239,187,191
table_pipeline_default_width_keeps_tail_marker=False with_width_2000_keeps_marker=True
pure_500_char_string_not_truncated_by_OutFile=True
ALL_ASSERTIONS_PASSED
```

![PowerShell Out-File 与 > 重定向实测：5.1 三种默认编码、UTF-16 BOM 与 -Width 截断 终端实测输出截图](/images/ps-out-file-output.png)

字节头对比一目了然：前两种 `Out-File` 默认和 `>` 默认的前 3 个字节都是 `255,254,45`——前两个字节 `255,254`（`FF FE`）正是 UTF-16LE 的 BOM 头，`45`（`0x2D`）则是第一个汉字「中」在 UTF-16LE 里的低字节！这证实了在 5.1 里 `>` 完全等价于 `Out-File`，默认写出 UTF-16 文本。第三项 `Set-Content` 默认（不加 `-Encoding`）的前 3 字节是 `214,208,206`（十六进制 `D6 D0 CE`）——这正是 GBK 里「中」（`D6 D0`）加「文」的首字节 `CE`，证明 PS 5.1 的 `Set-Content` 默认走的是**系统 ANSI/GBK** 而不是 Unicode 宽字符。第四项 `Set-Content -Encoding UTF8` 前 3 字节是 `239,187,191`（`EF BB BF` UTF-8 BOM）。所以 5.1 里「写文本文件」三件事三种默认编码，跨平台交接文件时**必须显式指定编码，绝不能靠默认**。宽度测试纠正了另一个常见误解：不需要手动写 `Format-Table`——把自定义对象直接 `| Out-File` 时内部也会走默认对象格式化视图，`table_pipeline_default_width_keeps_tail_marker=False` 说明右侧的 `TailMarker` 列在默认宽度下被截掉了；加上 `-Width 2000` 后 `with_width_2000_keeps_marker=True` 保留完整。而纯字符串不走对象格式化器，`pure_500_char_string_not_truncated_by_OutFile=True` 500 个字符原样完整落盘。

## 常见报错与排查对照

PowerShell 导出文件时出问题怎么查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 导出的 `.ps1` 或 JSON 文件被别的程序读取报首字符乱码/非法字符 | 文件开头有 UTF-8 BOM（`EF BB BF`）或 UTF-16LE BOM（`FF FE`），消费方用严格无 BOM UTF-8 解析 | 5.1 跨平台无 BOM 写法用 `[IO.File]::WriteAllText(路径, 文本, [Text.UTF8Encoding]::new($false))`；PS 7 用 `-Encoding utf8NoBom` |
| 把 `Get-ChildItem` 或 `Get-Process` 的结果用 `>` 导出来做数据解析，结果列被截断或格式错乱 | 对象管道到文件重定向会走人类阅读的格式化视图（受 `-Width` 和表头排版影响），列中间还会夹分隔横线 | 需要结构化数据解析就用 `Export-Csv` / `ConvertTo-Json` / `Out-String -Width 4096`（表格查看场景），不要把格式化后的屏幕外观当数据格式 |
| `Out-File -Encoding utf8NoBom` 在 5.1 直接报错参数值无效 | `utf8NoBom`、`utf8Bom` 枚举值是 PowerShell 6/7 才加入的，5.1 的 `Encoding` 枚举只认 `utf8`（带 BOM）等老值 | 兼容 5.1 和 7 的脚本里判断 `$PSVersionTable.PSVersion.Major`，或统一用 .NET `UTF8Encoding($false)` 绕开版本参数差异 |
| 重定向外部 `.exe` 的中文输出到文件后中文全变成 `??` 或乱码 | PowerShell 调用原生 exe 时先按 `[Console]::OutputEncoding` 把子进程字节解码成 .NET 字符串，再按文件编码写出；若解码环节用错编码信息已丢失 | 原生 exe 重定向前对齐子进程编码与 `[Console]::OutputEncoding`（如 chcp 936 的程序配 GBK/936 解码），或直接用 `ProcessStartInfo` 指定 `StandardOutputEncoding` 捕获（参考 certutil 文章） |
| `2>&1 > file.txt` 写法以为把 stderr 和 stdout 都写进了同一个文件 | PowerShell 重定向顺序与语义：`2>&1` 把错误流合并进成功流管道（若中间被 `Where-Object` 拦截会改变类型），标准正确姿势是 `> file.txt 2>&1` 或直接 `*>` 合并所有流 | 推荐 `& $exe args > $outFile 2>&1`（把成功流定向到文件、错误流合并到成功流）；想 stdout 和 stderr 分文件记录则用 `ProcessStartInfo` 分别重定向（本文进阶演示） |

## 进阶实战：PowerShell 7.7.1 下默认无 BOM 与 utf8Bom/utf8NoBom 字节头及原生流分离

进阶脚本切换到 PowerShell 7.7.1（`pwsh`）下对比同一个字符串 `Out-File` 默认、`-Encoding utf8Bom`、`-Encoding utf8NoBom` 三种写法的前 5 个字节十六进制码（不再只看十进制整数，直接对照 `E4 B8 AD` 等十六进制字符编码）；并用 `ProcessStartInfo` 运行系统 `cmd.exe` 分别向 stdout 和 stderr 打印一行内容，演示把两个流独立捕获不混淆。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$lab = Join-Path (Get-Location).Path 'outfile-ps7-lab'
New-Item -ItemType Directory -Path $lab -Force | Out-Null
$s = '中文ABC'

$fDef = Join-Path $lab 'ps7-default.txt'
$fBom = Join-Path $lab 'ps7-bom.txt'
$fNoBom = Join-Path $lab 'ps7-nobom.txt'
$s | Out-File -FilePath $fDef
$s | Out-File -FilePath $fBom -Encoding utf8Bom
$s | Out-File -FilePath $fNoBom -Encoding utf8NoBom

function BytesHeadHex($p, $n = 5) {
  $b = [IO.File]::ReadAllBytes($p)
  $cnt = [Math]::Min($n, $b.Length)
  return (($b[0..($cnt - 1)] | ForEach-Object { $_.ToString('X2') }) -join ' ')
}

$hDef = BytesHeadHex $fDef
$hBom = BytesHeadHex $fBom
$hNoBom = BytesHeadHex $fNoBom

# Native command redirection in PS7: > vs 2>&1 vs *>
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = 'C:\Windows\System32\cmd.exe'
$psi.Arguments = '/c "echo native-stdout-1 & echo native-stderr-1 1>&2"'
$psi.UseShellExecute = $false
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.StandardOutputEncoding = [Text.Encoding]::ASCII
$psi.StandardErrorEncoding = [Text.Encoding]::ASCII
$psi.CreateNoWindow = $true
$p = [Diagnostics.Process]::Start($psi)
$so = $p.StandardOutput.ReadToEnd().Trim()
$se = $p.StandardError.ReadToEnd().Trim()
$p.WaitForExit()

if (-not ($hBom.StartsWith('EF BB BF') -and -not $hDef.StartsWith('EF BB BF'))) { throw "PS7 encoding headers unexpected: $hDef / $hBom" }
if (-not ($so -eq 'native-stdout-1' -and $se -eq 'native-stderr-1')) { throw 'native stream capture failed' }

Write-Output ("ps_version=" + $PSVersionTable.PSVersion)
Write-Output ("PS7_OutFile_default_hex_head=[" + $hDef + "] (no EF BB BF = UTF-8 no BOM; contrast PS5 default FF FE UTF-16LE)")
Write-Output ("PS7_utf8Bom_hex_head=[" + $hBom + "] utf8NoBom_hex_head=[" + $hNoBom + "]")
Write-Output ("native_streams_separated: stdout=[" + $so + "] stderr=[" + $se + "] exit_code=" + $p.ExitCode)
Write-Output 'ALL_ASSERTIONS_PASSED'
exit 0
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
ps_version=7.7.1
PS7_OutFile_default_hex_head=[E4 B8 AD E6 96] (no EF BB BF = UTF-8 no BOM; contrast PS5 default FF FE UTF-16LE)
PS7_utf8Bom_hex_head=[EF BB BF E4 B8] utf8NoBom_hex_head=[E4 B8 AD E6 96]
native_streams_separated: stdout=[native-stdout-1] stderr=[native-stderr-1] exit_code=0
ALL_ASSERTIONS_PASSED
```

PS 7 的编码行为与 5.1 形成鲜明对比：`PS7_OutFile_default_hex_head` 实测为 `E4 B8 AD E6 96`——开头就是「中」字的 UTF-8 三字节编码 `E4 B8 AD`，**没有** `EF BB BF` 前缀（默认即 UTF-8 无 BOM）；`-Encoding utf8Bom` 输出以 `EF BB BF` 开头（带 BOM），而 `-Encoding utf8NoBom` 开头同样是 `E4 B8 AD`（与默认一致无 BOM）。这意味着在 PS 5.1 和 PS 7 混用的团队里，同一个 `> file.txt` 或 `| Out-File file.txt` 写出来的文件格式完全不同：给下游脚本消费文件时建议在团队脚本模板里统一用 .NET `WriteAllText` 或显式 `-Encoding` 参数把格式钉死，不要依赖各版本默认值。最后原生流分离测试里用 `ProcessStartInfo` 同时设置 `RedirectStandardOutput` 和 `RedirectStandardError` 为 `$true` 并指定 ASCII 编码解码，stdout 干净拿到 `native-stdout-1`、stderr 干净拿到 `native-stderr-1`、进程退出码 `0`——**PowerShell 重定向符适合快速写文件，而需要精确区分/处理两个独立流或控制原生编码时，`ProcessStartInfo` 是最可靠的工具**（注意两个流都重定向时数据量很大时要用异步读取或先读 stdout 再读 stderr 防止管道缓冲塞满死锁，本文只有两行测试数据直接同步读取安全）。

## 注意事项与适用边界

- `Set-Content` 除了编码差异外默认还会在每条输入末尾追加系统换行符（Windows 为 CRLF）；若不希望末尾多换行或用数组拼接方式可控写文件，用 `Set-Content -NoNewline` 或 `[IO.File]::WriteAllText`
- `>` 每次执行都是覆盖写文件（追加写要用 `>>`，追加同样带默认编码规则且若目标已有 UTF-16 文件再 `>>` 写入相同编码兼容，混编码文件最危险）
- 重定向文件已存在且被其他程序独占锁定时，`Out-File` 默认报错中止；生产写重要日志建议写临时文件再原子 `Move-Item -Force` 替换
- 导出 CSV 给 Excel 打开时，BOM 反而从「累赘」变成「必需品」——PS 5.1 `-Encoding UTF8`（带 BOM）或 PS 7 `-Encoding utf8Bom` 才能让 Excel 双击识别中文 UTF-8 CSV，具体细节参考本站 `ps-export-csv` 专篇
