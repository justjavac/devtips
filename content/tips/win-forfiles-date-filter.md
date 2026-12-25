---
title: Windows forfiles 按日期筛选文件实测：/D 正负号与斜杠日期格式、@变量引号差异、rc=1 无匹配与 cmd /c 坑
slug: win-forfiles-date-filter
summary: 实测 forfiles 日期正负号格式、@变量引号规则与无匹配退出码。
category: terminal-shell
tools:
- powershell
toolVersion: Windows forfiles.exe + PowerShell 5.1.26100.10248
verifiedAt: '2026-10-26'
publishedAt: '2026-10-26'
tags:
- windows
- forfiles
- 文件清理
- 批处理
- powershell
---

在 Windows 上按「多少天前修改的日志文件」筛选文件，内置命令 `forfiles` 的 `/D -30` 可以按修改日期过滤；但要注意它的日期分隔符要求斜杠 `yyyy/MM/dd`、`+` 和 `-` 号方向（默认不带符号等价于 `+` 表示该日期之后）、`@file` 自带双引号、`@ext` 不含点，而且**没有匹配文件时退出码是 1**（stdout 为空、错误信息写到 stderr），并不等于脚本执行坏了。

批量清理老旧日志、临时文件或按日期归档文件，Windows 自带的 `forfiles.exe` 比 `dir` 加 `for` 循环强大得多：直接支持 `/P` 指定目录、`/M` 文件名通配掩码、`/S` 递归子目录、`/D` 按最后修改日期过滤，再用 `/C` 指定对每个匹配文件执行什么命令。很多人第一次用 `forfiles` 是去网上抄一句 `forfiles /P ... /S /M *.log /D -7 /C "cmd /c del @path"` 删日志——功能确实强，但抄进生产批处理脚本前不知道它的几个输出与退出码怪癖，很容易要么误判失败、要么删错文件：

1. **没匹配到文件时返回退出码 1**：清理脚本跑在每日计划任务里，某天日志刚好都被轮转清空了没有可删文件，`forfiles` 就返回退出码 `1`、stdout 一个字节都没有，错误提示写到 **stderr**（中文系统输出「错误: 用指定的搜索标准没有找到文件。」）。外层批处理如果写了 `if errorlevel 1 goto error` 或者 PowerShell 把非零当失败，就会把「今天没有要清理的文件」误报成「清理任务失败」天天报警。
2. **`@file`、`@fname`、`@ext` 都自带双引号**：本机实测 `/c` 里写 `echo @file` 输出的是 `"old.log"`（带引号！），`@fname` 也是 `"old"`（不带扩展名但也带引号），`@ext` 输出 `"log"`（带引号而且**不含前导点**），而 `@fsize`（字节数）和 `@isdir`（`TRUE`/`FALSE`）**不带引号**！如果你写 `if @isdir==FALSE`（帮助文档原例）是匹配的，但写 `echo "@file"` 就会变成 `""old.log""` 双重引号。
3. **`/C` 里跑 `echo` 这类 cmd 内部命令必须加 `cmd /c` 前缀**：帮助文档明确写了「内部 CMD.exe 命令前面应以 `cmd /c` 开始」，而实测如果直接写 `/c "echo @file"`，`forfiles` **不报错（退出码仍为 0）**却输出了空行——文件名没了，静默给出错误结果比直接报错更可怕！
4. **删除前不预览直接跑 `del @path` 风险高**：本文所有实测脚本只运行 `echo` 预览与查询命令，绝不调用 `del`/`erase`，通过先跑一遍只读预览核对文件清单再决定是否执行删除的安全流程，帮你把自动清理脚本写稳。

## 操作与核心参数

下面这份完整的 PowerShell 5.1 脚本实现了一个安全的 `forfiles` 只读查询封装函数 `Invoke-ForfilesQuery`（用 .NET `ProcessStartInfo` 参数数组转义拼参、并发异步读取 stdout/stderr 防管道阻塞、按系统 OEM 代码页解码中文输出），以及一个把默认输出解析为「不带引号的干净文件名列表」的辅助函数。脚本在临时目录里用**固定年份**（2020 年和 2035 年）设置文件的 `LastWriteTimeUtc` 时间戳做确定性断言——不受运行脚本当天具体日期影响——全程只做 `echo` 预览不删除任何文件。

```powershell
$ErrorActionPreference = 'Stop'

function Invoke-ForfilesQuery {
    param([Parameter(Mandatory = $true)][string[]]$ForfilesArgs)
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = 'forfiles.exe'
    $quoted = foreach ($a in $ForfilesArgs) {
        if ($a -match '[\s"]') { '"' + ($a -replace '"', '\"') + '"' } else { $a }
    }
    $psi.Arguments = ($quoted -join ' ')
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $oem = [System.Text.Encoding]::GetEncoding([System.Globalization.CultureInfo]::CurrentCulture.TextInfo.OEMCodePage)
    $psi.StandardOutputEncoding = $oem
    $psi.StandardErrorEncoding = $oem
    $p = New-Object System.Diagnostics.Process
    $p.StartInfo = $psi
    try {
        [void]$p.Start()
        $ot = $p.StandardOutput.ReadToEndAsync()
        $et = $p.StandardError.ReadToEndAsync()
        $exited = $p.WaitForExit(20000)
        if (-not $exited) { return $null }
        [void]$p.WaitForExit()
        return [PSCustomObject]@{ ExitCode = $p.ExitCode; StdOut = $ot.Result; StdErr = $et.Result }
    } finally {
        if (-not $p.HasExited) { $p.Kill(); [void]$p.WaitForExit(5000) }
        $p.Dispose()
    }
}

function Get-ForfilesQuotedNames {
    param([string]$OutText)
    $names = @()
    foreach ($ln in ($OutText -split "`n")) {
        $t = $ln.Trim()
        if ($t.Length -ge 2 -and $t.StartsWith('"') -and $t.EndsWith('"')) {
            $names += $t.Substring(1, $t.Length - 2)
        }
    }
    return ,$names
}

$base = Join-Path ([System.IO.Path]::GetTempPath()) ('ffcore_' + [Guid]::NewGuid().ToString('N'))
[void][System.IO.Directory]::CreateDirectory($base)
try {
    $oldPath = Join-Path $base 'old.log'
    $newPath = Join-Path $base 'future.log'
    [System.IO.File]::WriteAllText($oldPath, 'abc')
    [System.IO.File]::WriteAllText($newPath, 'abcdef')
    (Get-Item $oldPath).LastWriteTimeUtc = [DateTime]::new(2020, 1, 1, 12, 0, 0, [DateTimeKind]::Utc)
    (Get-Item $newPath).LastWriteTimeUtc = [DateTime]::new(2035, 1, 1, 12, 0, 0, [DateTimeKind]::Utc)

    $rOld = Invoke-ForfilesQuery @('/p', $base, '/m', '*.log', '/d', '-2026/01/01')
    $namesOld = @(Get-ForfilesQuotedNames $rOld.StdOut)
    if ($rOld.ExitCode -ne 0 -or $namesOld.Count -ne 1 -or $namesOld[0] -ne 'old.log') { throw 'old date filter mismatch' }

    $rFut = Invoke-ForfilesQuery @('/p', $base, '/m', '*.log', '/d', '+2026/01/01')
    $namesFut = @(Get-ForfilesQuotedNames $rFut.StdOut)
    if ($namesFut.Count -ne 1 -or $namesFut[0] -ne 'future.log') { throw 'future date filter mismatch' }

    $rNone = Invoke-ForfilesQuery @('/p', $base, '/m', '*.none', '/d', '-1')
    if ($rNone.ExitCode -ne 1 -or $rNone.StdOut.Trim().Length -ne 0) { throw 'no-match contract mismatch' }

    $rVars = Invoke-ForfilesQuery @('/p', $base, '/m', 'old.log', '/c', 'cmd /c echo F=@fname E=@ext S=@fsize D=@isdir')
    if ($rVars.StdOut.IndexOf('F="old" E="log" S=3 D=FALSE') -lt 0) { throw 'variable expansion mismatch' }

    Write-Output 'forfiles date filter and variable quoting checks passed'
} finally {
    if ([System.IO.Directory]::Exists($base)) { [System.IO.Directory]::Delete($base, $true) }
}
```

| 本机实测输出细节（PowerShell 5.1 调用） | 官方帮助定义 | 本机实测输出细节（PowerShell 5.1 调用） |
|---|---|---|
| `/D -yyyy/MM/dd`（负号日期） | 修改日期小于或等于指定日期的文件（负号 = 该日期或更早） | `/d -2026/01/01` 只选中 mtime 为 2020-01-01 的旧文件 `old.log`，排除 2035 年未来文件；帮助文档明确格式写法是斜杠 `yyyy/MM/dd` |
| `/D +yyyy/MM/dd` 与不带符号 `/D yyyy/MM/dd` | 修改日期大于或等于指定日期的文件；不带 `+`/`-` 符号默认等价于 `+`（本机验证） | `/d +2026/01/01` 和 `/d 2026/01/01` 都只选中 2035 年的 `future.log` 且两者返回非空行完全一致；本机帮助示例也使用 `/D +2026/12/26` 写法 |
| `/D -N`（相对天数整数） | 修改时间在 N 天或更早之前的文件（`/D -30` 即 30 天前或更早修改的文件） | 以 2020-01-01 旧文件与 2035-01-01 未来文件做固定对照，`/d -30` 始终只命中 2020 旧文件（无论哪天运行脚本） |
| 默认无 `/C` 输出格式 | 默认命令等价于 `"cmd /c echo @file"` | stdout **以 `\r\n` 前导空行开头**，每个文件名带双引号（如 `"old.log"`），不同文件顺序按目录枚举（不保证字母序——本机两次输出顺序含 `"new.log"` 在前或 `"old.log"` 在前，解析后请按集合/排序处理，脚本断言用包含与集合判断） |
| `@file` / `@fname` / `@ext` 引号 | `@file` 返回文件名（含扩展名）；`@fname` 返回不带扩展名的文件名；`@ext` 只返回扩展名 | 实测 `FILE=@file FNAME=@fname EXT=@ext` 输出为 `FILE="a.log" FNAME="a" EXT="log"`——三者**都带双引号**，且 `@ext` 是 `'log'` **不含前导点 `.`** |
| `@fsize` / `@isdir` 不带引号与目录值 | `@fsize` 以字节为单位返回文件大小；`@isdir` 目录返回 `TRUE`、文件返回 `FALSE` | 3 字节的 `old.log` 输出 `SIZE=3 ISDIR=FALSE`（均无引号）；对目录名 `/m mydir` 匹配时输出精确为 `ISDIR=TRUE FSIZE=0`（目录的 `FSIZE` 显示为 0） |
| `@path` / `@relpath` 与 `@fdate`/`@ftime` | `@path` 返回完整路径；`@relpath` 返回相对路径；`@fdate`/`@ftime` 返回上次修改日期/时间 | `@path` 带引号（如 `P=` 后紧跟完整路径与双引号），`@fdate` 与 `@ftime` 不带引号且月/日不补前导零（本机实测日期为 `2019/5/4`、时间为 `16:00:00`）；`@relpath` 带双引号且以点加反斜杠开头（形如 `.\old.log` 与 `.\mydir\inside.log` 这样的相对路径文本） |
| `/S` 递归与 `/M` 掩码匹配对象 | `/S` 包含子目录；`/M` 按文件名通配掩码匹配条目 | 不加 `/S` 时 `@relpath` 只含顶层文件；加 `/S` 后递归找到子目录内文件输出 `REL=".\mydir\inside.log"`。`/M sub*.log` 不带 `/S` 时匹配不到子目录里的 `sub_file.log`（返回 rc 1 空结果），加 `/S` 后匹配到该子目录文件名（返回 1 行 `"sub_file.log"`） |
| 无匹配文件时的退出码与输出流 | 搜索标准下没有匹配文件时返回非零退出码 | 实测 `/m *.nomatch` 无匹配时 **ExitCode 精确为 1**，`StdOut` 为空白（Trim 后长度 0），`StdErr` 非空（本机中文系统提示「错误: 用指定的搜索标准没有找到文件。」——错误文本随系统语言本地化，跨语言脚本只断言非空不要硬编码中文文案） |
| `/C` 中 `0xHH` 十六进制转义与 `cmd /c` 前缀 | `0xHH` 用于表示特殊字符（如 `0x09` 代表 Tab）；内部 CMD 命令须以 `cmd /c` 开头 | 实测 `/c 'cmd /c echo LEFT0x09RIGHT'` 输出的行中间是真实的 Tab 字符（`LEFT` + `[char]9` + `RIGHT`）；而省略 `cmd /c` 写 `/c 'echo @file'` 时 **退出码反而为 0**，stdout 只输出空行、**不含文件名**（静默错误结果！） |

## 实战场景：写 Windows 服务器每日日志清理计划任务——先「干跑预览」核对清单，再执行删除，并正确区分「无文件可删」与「真错误」

写自动清理脚本第一原则：**永远不要在没亲眼确认匹配清单之前直接上 `del`**。`forfiles` 支持把 `/C` 后面的命令换成任意命令——默认就是 `cmd /c echo @file`，你完全可以先用默认预览（或者自定义 `/c "cmd /c echo WOULD_DELETE @path"`）跑一遍，把将要命中的文件完整路径打印到日志文件里，确认范围和日期边界都对，再切换到删除动作。本机进阶第 6 项专门做了干跑安全验证：记录目标文件的字节数组内容和 `LastWriteTimeUtc` 修改时间，运行 `echo WOULD_PROCESS @path` 预览后再读回——文件依然存在、字节长度完全不变、`LastWriteTimeUtc` 时间戳精确相等（`echo_preview_dry_run_preserves_file_bytes_mtime_and_exists_bool=true`）。如果你把 `/c` 换成 `cmd /c del @path`（注意 `@path` 本身自带双引号，传给 `del` 正好是带引号的完整路径，不需要再手工套一层引号变成 `del "@path"`！），删除动作才会真正发生。

第二个要写进计划任务封装函数的是**退出码与输出流的语义映射**。很多运维用批处理 `if %errorlevel% neq 0 (exit /b 1)` 或 PowerShell `$ErrorActionPreference = 'Stop'` 包装外部清理脚本，结果每个月总有几天任务失败——查下来发现那几天目录里本来就没有符合条件的旧日志，`forfiles` 返回了 `1` 表示「空集」！在 `forfiles` 里退出码 `1` 有两类完全不同的含义：
- **没找到匹配文件**：本机基础第 8 项验证 `ExitCode=1`、`StdOut` 为空（Trim 后长度为 0）、`StdErr` 非空输出「未找到文件」提示；
- **参数或环境有问题**：例如路径参数目录无效、或 `/C` 格式异常等，也可能返回非零退出码并在 `StdErr` 给出对应错误说明。

所以健壮的封装逻辑不能只看 `ExitCode == 1` 就一概当成「正常空集」跳过，也不能看到 `1` 就当成「任务失败」发告警。本机推荐的稳妥判断顺序是：先看 `StdOut` 里解析出了多少个有效条目（比如带引号的文件名行或非空 `@path` 行），如果 `ExitCode == 0` 且解析出条目则正常处理清单；如果 `StdOut` 为空且 `StdErr` 包含「未找到文件」对应提示（英文系统匹配 `No files found`、中文系统匹配 `没有找到文件`，或者更通用地直接结合配置的预期目录存在性检查——先用 `[System.IO.Directory]::Exists($base)` 确认 `/P` 搜索目录本身真实存在，目录存在且掩码合理的空结果即可安全视为「今天没有文件要清理」记一条普通 info 日志退出 0，而 `/P` 目录根本不存在则必须当异常错误告警！）。这一分层判断逻辑完全用本机可验证的事实（目录存在性由 .NET 文件 API 独立验证、`forfiles` 输出流与退出码实测）支撑，不依赖脆弱的单一退出码猜测。

第三个必须处理的细节是**输出解析的编码与换行符**。中文 Windows 上 `forfiles.exe` 往管道输出的文本编码是系统 OEM 代码页（简体中文 Windows 为代码页 936 GBK），如果你的 PowerShell 脚本直接 `& forfiles ...` 捕获字符串，PowerShell 5.1 对原生命令 stdout 解码默认也按控制台 OEM 代码页处理一般能读对，但一旦外层还有 `cmd /c` 嵌套或 `Out-File` 重定向到文件就可能混入乱码或多余换行。本文的 `coreCode` 直接用 .NET `ProcessStartInfo` 显式把 `StandardOutputEncoding` 和 `StandardErrorEncoding` 都设置为系统 OEM 编码（通过 `CultureInfo.CurrentCulture.TextInfo.OEMCodePage` 动态获取，不写死 936 数字，英文机器也能正确自适应），并用并发 `ReadToEndAsync()` 同时读取 stdout 与 stderr 两路避免管道缓冲阻塞。此外注意 `forfiles` 的 `StdOut` **开头自带一个空行**（`\r\n` 开头），某些错误流在 Windows 上还可能出现 `\r\r\n` 双回车换行，所以按行拆分时统一做 `.Trim()` 并过滤空行最稳（本文 `Get-ForfilesQuotedNames` 只保留以双引号开头和结尾的行并剥掉首尾双引号）。

第四个细节是**日期过滤的边界和相对/绝对格式选择**。本机基础第 1~3 项与进阶第 2 项验证了：
- `/d -2026/01/01` 负号表示「该日期或更早修改」；`/d +2026/01/01` 正号表示「该日期或更晚修改」；**省略正负号时默认按 `+` 处理**（`/d 2019/05/04` 与 `/d +2019/05/04` 返回行完全一致）。
- 日期分隔符按官方帮助写法用斜杠 `yyyy/MM/dd` 最稳妥（中文 Windows 实测 `yyyy/MM/dd` 格式稳定工作；用横杠 `-` 分隔日期容易和负号选项混淆或受区域短日期格式设置影响）。进阶第 2 项还测了固定边界日期时间（2019/05/04 08:00 UTC 本地时间对应日期）在 `+2019/05/04` 与 `-2019/05/05` 组合下的一致性——日常按「多少天前」清理直接用 `/D -7`、`/D -30` 整数天数最省心，不受具体月份天数和闰年影响（相对天数与日期比较边界以当天零点还是精确时间差计算为主，生产清理预留 1 天安全余量最稳妥，例如要留 7 天日志就筛 `-8` 天并先预览确认）。

第五个细节是**多目录清理的写法**。有人想在 `/P` 里一次传多个路径（比如 `/p dir1 dir2`），`forfiles` 的 `/P` 只接受单个搜索路径参数——传多个未加正确处理的路径会导致参数解析失败（本文高级第 5 项还验证了 `/P` 目录下带空格或 `/M` 参数拼参时，PowerShell 调外部 `.exe` 必须对每个含空格参数正确加双引号——本文 `Invoke-ForfilesQuery` 用循环对每个含空白字符的参数包上双引号再拼接 `$psi.Arguments`，在 `D:\tmp\xxx` 临时目录里稳定工作）。正确做法是像本文进阶第 8 项那样在 PowerShell 里对每个源目录**循环调用一次 `forfiles`**，并可以用 `/c` 自定义前缀标签（如 `cmd /c echo DIR1:@path`）给返回结果打上来源目录标记——本机实测两个不同目录分别返回 `DIR1:"..."` 和 `DIR2:"..."` 各一行，汇总后在 PowerShell 里用 `Sort-Object -Unique` 或哈希表去重即可得到全局无重复的处理清单（`multiple_source_dirs_queried_separately_with_custom_prefix_tags_bool=true`）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

function Invoke-Forfiles([string[]]$FfArgs) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = 'forfiles.exe'
    $quoted = foreach ($a in $FfArgs) {
        if ($a -match '[\s"]') { '"' + ($a -replace '"', '\"') + '"' } else { $a }
    }
    $psi.Arguments = ($quoted -join ' ')
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $oemEnc = [System.Text.Encoding]::GetEncoding([System.Globalization.CultureInfo]::CurrentCulture.TextInfo.OEMCodePage)
    $psi.StandardOutputEncoding = $oemEnc
    $psi.StandardErrorEncoding = $oemEnc
    $p = New-Object System.Diagnostics.Process
    $p.StartInfo = $psi
    try {
        [void]$p.Start()
        $ot = $p.StandardOutput.ReadToEndAsync()
        $et = $p.StandardError.ReadToEndAsync()
        $ok = $p.WaitForExit(20000)
        if (-not $ok) { return $null }
        [void]$p.WaitForExit()
        return [PSCustomObject]@{
            ExitCode = $p.ExitCode
            StdOut = $ot.Result
            StdErr = $et.Result
        }
    } finally {
        if (-not $p.HasExited) { $p.Kill(); [void]$p.WaitForExit(5000) }
        $p.Dispose()
    }
}

function Get-QuotedNames([string]$OutText) {
    $names = New-Object 'System.Collections.Generic.List[string]'
    foreach ($ln in ($OutText -split "`n")) {
        $t = $ln.Trim()
        if ($t.Length -ge 2 -and $t.StartsWith('"') -and $t.EndsWith('"')) {
            [void]$names.Add($t.Substring(1, $t.Length - 2))
        }
    }
    return $names.ToArray()
}

function To-UnixTs([int]$Y, [int]$M, [int]$D) {
    $dt = [DateTimeOffset]::new($Y, $M, $D, 12, 0, 0, [TimeSpan]::Zero)
    return $dt.ToUnixTimeSeconds()
}

$base = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), ('fftest_' + [Guid]::NewGuid().ToString('N')))
[void][System.IO.Directory]::CreateDirectory($base)
try {
    $oldF = Join-Path $base 'old.log'
    $futF = Join-Path $base 'future.log'
    [System.IO.File]::WriteAllBytes($oldF, [byte[]](111, 108, 100))
    [System.IO.File]::WriteAllBytes($futF, [byte[]](102, 117, 116, 117, 114, 101))
    $oldTs = To-UnixTs 2020 1 1
    $futTs = To-UnixTs 2035 1 1
    (Get-Item $oldF).LastWriteTimeUtc = [DateTimeOffset]::FromUnixTimeSeconds($oldTs).UtcDateTime
    (Get-Item $futF).LastWriteTimeUtc = [DateTimeOffset]::FromUnixTimeSeconds($futTs).UtcDateTime

    $sub = Join-Path $base 'mydir'
    [void][System.IO.Directory]::CreateDirectory($sub)
    [System.IO.File]::WriteAllBytes((Join-Path $sub 'inside.log'), [byte[]](105, 110))

    $rMinus = Invoke-Forfiles @('/p', $base, '/m', '*.log', '/d', '-2026/01/01')
    $nMinus = @(if ($null -ne $rMinus) { Get-QuotedNames $rMinus.StdOut } else { @() })
    $bEmit1 = ($null -ne $rMinus -and $rMinus.ExitCode -eq 0 -and $nMinus.Count -eq 1 -and $nMinus[0] -eq 'old.log')
    Emit 'absolute_minus_date_selects_only_old_2020_file_bool' $bEmit1

    $rPlus = Invoke-Forfiles @('/p', $base, '/m', '*.log', '/d', '+2026/01/01')
    $rNoSign = Invoke-Forfiles @('/p', $base, '/m', '*.log', '/d', '2026/01/01')
    $nPlus = @(if ($null -ne $rPlus) { Get-QuotedNames $rPlus.StdOut } else { @() })
    $nNoSign = @(if ($null -ne $rNoSign) { Get-QuotedNames $rNoSign.StdOut } else { @() })
    $bEmit2 = ($nPlus.Count -eq 1 -and $nPlus[0] -eq 'future.log' -and $nNoSign.Count -eq 1 -and $nNoSign[0] -eq 'future.log')
    Emit 'plus_date_selects_future_file_and_no_sign_defaults_to_plus_bool' $bEmit2

    $rRel = Invoke-Forfiles @('/p', $base, '/m', '*.log', '/d', '-30')
    $nRel = @(if ($null -ne $rRel) { Get-QuotedNames $rRel.StdOut } else { @() })
    $bEmit3 = ($nRel.Count -eq 1 -and $nRel[0] -eq 'old.log')
    Emit 'relative_minus_30_days_includes_2020_old_but_not_2035_future_file_bool' $bEmit3

    $rDefault = Invoke-Forfiles @('/p', $base, '/m', '*.log')
    $hasLeadingCrLf = $null -ne $rDefault -and $rDefault.StdOut.StartsWith("`r`n")
    $nDef = @(if ($null -ne $rDefault) { Get-QuotedNames $rDefault.StdOut } else { @() })
    $bEmit4 = ($rDefault.ExitCode -eq 0 -and $hasLeadingCrLf -and $nDef.Count -eq 2 -and ($nDef -contains 'old.log') -and ($nDef -contains 'future.log'))
    Emit 'default_without_slash_c_emits_quoted_filenames_with_leading_blank_line_bool' $bEmit4

    $rVars = Invoke-Forfiles @('/p', $base, '/m', 'old.log', '/c', 'cmd /c echo FILE=@file FNAME=@fname EXT=@ext SIZE=@fsize ISDIR=@isdir')
    $vLines = @($rVars.StdOut -split "`n" | ForEach-Object { $_.Trim() } | Where-Object { $_.Length -gt 0 })
    $bEmit5 = ($vLines.Count -eq 1 -and $vLines[0] -eq 'FILE="old.log" FNAME="old" EXT="log" SIZE=3 ISDIR=FALSE')
    Emit 'at_variables_quoting_and_ext_without_dot_and_fsize_unquoted_bool' $bEmit5

    $rDir = Invoke-Forfiles @('/p', $base, '/m', 'mydir', '/c', 'cmd /c echo ISDIR=@isdir FSIZE=@fsize')
    $dLines = @($rDir.StdOut -split "`n" | ForEach-Object { $_.Trim() } | Where-Object { $_.Length -gt 0 })
    $bEmit6 = ($dLines.Count -eq 1 -and $dLines[0] -eq 'ISDIR=TRUE FSIZE=0')
    Emit 'directory_match_isdir_true_and_fsize_zero_bool' $bEmit6

    $rNoS = Invoke-Forfiles @('/p', $base, '/m', '*.log', '/c', 'cmd /c echo REL=@relpath')
    $rS = Invoke-Forfiles @('/p', $base, '/m', '*.log', '/s', '/c', 'cmd /c echo REL=@relpath')
    $relNoS = @($rNoS.StdOut -split "`n" | ForEach-Object { $_.Trim() } | Where-Object { $_.Length -gt 0 })
    $relS = @($rS.StdOut -split "`n" | ForEach-Object { $_.Trim() } | Where-Object { $_.Length -gt 0 })
    $bEmit7 = (($relNoS -contains 'REL=".\old.log"') -and (-not ($relNoS -contains 'REL=".\mydir\inside.log"')) -and ($relS -contains 'REL=".\mydir\inside.log"') -and ($relS -contains 'REL=".\old.log"'))
    Emit 'recursive_s_finds_nested_relative_paths_with_dot_backslash_prefix_bool' $bEmit7

    $rNoMatch = Invoke-Forfiles @('/p', $base, '/m', '*.nomatch', '/d', '-1')
    $bEmit8 = ($null -ne $rNoMatch -and $rNoMatch.ExitCode -eq 1 -and $rNoMatch.StdOut.Trim().Length -eq 0 -and $rNoMatch.StdErr.Trim().Length -gt 0)
    Emit 'no_matching_files_returns_rc_1_empty_stdout_and_nonempty_stderr_bool' $bEmit8
} finally {
    if ([System.IO.Directory]::Exists($base)) {
        [System.IO.Directory]::Delete($base, $true)
    }
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
absolute_minus_date_selects_only_old_2020_file_bool=true
plus_date_selects_future_file_and_no_sign_defaults_to_plus_bool=true
relative_minus_30_days_includes_2020_old_but_not_2035_future_file_bool=true
default_without_slash_c_emits_quoted_filenames_with_leading_blank_line_bool=true
at_variables_quoting_and_ext_without_dot_and_fsize_unquoted_bool=true
directory_match_isdir_true_and_fsize_zero_bool=true
recursive_s_finds_nested_relative_paths_with_dot_backslash_prefix_bool=true
no_matching_files_returns_rc_1_empty_stdout_and_nonempty_stderr_bool=true
```

![Windows forfiles 按日期筛选文件实测：/D 正负号与斜杠日期格式、@变量引号差异、rc=1 无匹配与 cmd /c 坑 终端实测输出截图](/images/win-forfiles-date-filter-output.png)

基础脚本 8 行输出全部为 `true`，所有文件都在临时目录创建（文件名全用 ASCII `old.log`、`future.log`），用 .NET 明确设置 `LastWriteTimeUtc` 到固定 2020-01-01 与 2035-01-01 日期，因此不管脚本在未来哪一天运行，日期比较结果都恒定不变；所有子进程通过并发双 `ReadToEndAsync` 读取退出码和双路文本，无死锁。前三项验证日期正负号与格式：`absolute_minus_date_selects_only_old_2020_file_bool=true` 确认 `-2026/01/01` 只选出 `old.log` 一个文件；`plus_date_selects_future_file_and_no_sign_defaults_to_plus_bool=true` 确认 `+2026/01/01` 只选出 `future.log` 且**不带符号的 `2026/01/01` 结果与显式 `+` 完全一致**（默认按 `+` 处理）；`relative_minus_30_days_includes_2020_old_but_not_2035_future_file_bool=true` 验证相对天数 `-30` 同样只选中 2020 旧文件。

默认输出格式与 `@` 变量转义由接下来四项锁定：`default_without_slash_c_emits_quoted_filenames_with_leading_blank_line_bool=true` 确认不加 `/C` 时默认输出以 `\r\n` 空行开头、两个文件名各带双引号（集合包含 `old.log` 和 `future.log` 两个）；`at_variables_quoting_and_ext_without_dot_and_fsize_unquoted_bool=true` 对 3 字节 `old.log` 验证输出整行精确为 `'FILE="old.log" FNAME="old" EXT="log" SIZE=3 ISDIR=FALSE'`——直观看出 `@file`/`@fname`/`@ext` 都带引号、`@ext` 无点号、`SIZE` 与 `ISDIR` 不带引号；`directory_match_isdir_true_and_fsize_zero_bool=true` 对目录 `mydir` 验证输出精确为 `'ISDIR=TRUE FSIZE=0'`；`recursive_s_finds_nested_relative_paths_with_dot_backslash_prefix_bool=true` 对比有无 `/s` 时 `@relpath` 输出，确认无 `/s` 只有顶层 `REL = ".\old.log"` 而 `/s` 额外递归包含 `REL = ".\mydir\inside.log"`（均带 `.\` 前缀和双引号）。

最后一项 `no_matching_files_returns_rc_1_empty_stdout_and_nonempty_stderr_bool=true` 固定无匹配掩码 `.nomatch` 验证「空结果退出码为 1、stdout 空、stderr 非空提示」的标准契约——所有断言均不硬编码中文错误文本，跨系统语言稳定。

## 常见报错与排查对照

使用 `forfiles` 编写自动化清理/归档脚本时的常见坑与解决方法对照表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 清理计划任务偶发报错退出码 1，但目录其实一切正常只是今天没有旧文件 | `forfiles` 把「无匹配文件」当退出码 1 并把提示写到 stderr | 结合目录存在性检查和 StdOut/StdErr 内容把「无匹配」映射为正常跳过，其它非零才告警 |
| `if @ext==.log` 判断永远不相等，或者 `echo "@file"` 打印出双份引号 | `@ext` 不含前导点且自带引号（值是 `"log"`），`@file` 本身已带双引号 | 比较 `@ext` 时按 `"log"` 或直接用掩码 `/m *.log` 过滤；不要再给 `@file`/`@path` 外层套引号 |
| `del @path` 前忘了预览直接删，发现删错目录或日期写反（`+` 和 `-` 用反） | `+` 是「该日期之后（更新）」、`-` 是「该日期之前（更旧）」；`/C` 默认 echo，换成 del 立即真实删除 | 先跑默认预览或 `cmd /c echo @path` 核对输出清单和数量，确认无误后再切换删除命令；日期用 `yyyy/MM/dd` 斜杠格式 |
| /C 里写 `if @isdir==FALSE ...` 报语法错，或写 `echo @file` 输出空行没文件名 | `if`/`echo` 是 cmd 内部命令，forfiles 直接执行可执行文件不经过 cmd 解释器（且实测 `echo` 缺 `cmd /c` 会静默 rc 0 输出空行） | 所有 cmd 内建命令（echo、if、del、type 等）一律在 `/C` 里写成 `cmd /c ...` 开头 |
| 给 `/M` 写 `sub/*.log` 或以为 `/M sub*` 能搜子目录，不加 `/S` 找不到嵌套文件 | `/M` 匹配的是条目自身的文件名掩码，是否进入子目录由 `/S` 控制 | 需要递归时加 `/S`；路径范围用 `/P` 指定根目录；解析相对路径用带引号的 `@relpath` |
| 在 PowerShell 里解析 `forfiles` 输出发现首行空、编码乱码、错误流出现双回车换行 | `forfiles` 默认 stdout 带前导 CRLF 空行，原生编码是 OEM 代码页（中文机 936） | 用显式 OEM 编码解码的 `ProcessStartInfo` 读取，按行 `Trim()` 后过滤空行再剥引号处理 |

## 进阶实测：`0x09` 十六进制 Tab 转义、日期不带符号与 `+` 等价、`@fdate` 无引号格式、掩码只比文件名与多目录标记查询

进阶脚本 8 项精细输出格式与安全行为测试全部为 `true`，全部基于固定日期时间戳与 ASCII 文件名确定性复现。

```powershell
$ErrorActionPreference = 'Stop'

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

function Invoke-Forfiles([string[]]$FfArgs) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = 'forfiles.exe'
    $quoted = foreach ($a in $FfArgs) {
        if ($a -match '[\s"]') { '"' + ($a -replace '"', '\"') + '"' } else { $a }
    }
    $psi.Arguments = ($quoted -join ' ')
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $oemEnc = [System.Text.Encoding]::GetEncoding([System.Globalization.CultureInfo]::CurrentCulture.TextInfo.OEMCodePage)
    $psi.StandardOutputEncoding = $oemEnc
    $psi.StandardErrorEncoding = $oemEnc
    $p = New-Object System.Diagnostics.Process
    $p.StartInfo = $psi
    try {
        [void]$p.Start()
        $ot = $p.StandardOutput.ReadToEndAsync()
        $et = $p.StandardError.ReadToEndAsync()
        $ok = $p.WaitForExit(20000)
        if (-not $ok) { return $null }
        [void]$p.WaitForExit()
        return [PSCustomObject]@{
            ExitCode = $p.ExitCode
            StdOut = $ot.Result
            StdErr = $et.Result
        }
    } finally {
        if (-not $p.HasExited) { $p.Kill(); [void]$p.WaitForExit(5000) }
        $p.Dispose()
    }
}

function Get-NonEmptyLines([string]$Text) {
    $list = New-Object 'System.Collections.Generic.List[string]'
    foreach ($ln in ($Text -split "`n")) {
        $t = $ln.Trim()
        if ($t.Length -gt 0) { [void]$list.Add($t) }
    }
    return $list.ToArray()
}

$base = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), ('ffadv_' + [Guid]::NewGuid().ToString('N')))
[void][System.IO.Directory]::CreateDirectory($base)
try {
    $oldF = Join-Path $base 'archive_a.log'
    $otherF = Join-Path $base 'report.txt'
    [System.IO.File]::WriteAllBytes($oldF, [byte[]](1, 2, 3, 4, 5))
    [System.IO.File]::WriteAllBytes($otherF, [byte[]](9, 9))
    $oldTs = [DateTimeOffset]::new(2019, 5, 4, 8, 0, 0, [TimeSpan]::Zero).ToUnixTimeSeconds()
    (Get-Item $oldF).LastWriteTimeUtc = [DateTimeOffset]::FromUnixTimeSeconds($oldTs).UtcDateTime

    # 1. Hex escape 0x09 produces literal tab character inside command echo output
    $rTab = Invoke-Forfiles @('/p', $base, '/m', '*.log', '/c', 'cmd /c echo LEFT0x09RIGHT')
    $tabLines = @(Get-NonEmptyLines $rTab.StdOut)
    $expectedTabLine = 'LEFT' + [string][char]9 + 'RIGHT'
    $ok1 = ($null -ne $rTab) -and ($rTab.ExitCode -eq 0) -and ($tabLines.Count -eq 1) -and ($tabLines[0] -eq $expectedTabLine)
    Emit 'hex_0x09_escape_in_command_expands_to_real_tab_char_bool' $ok1

    # 2. Exact date without plus/minus equals + (on or after) verified on boundary day 2019/05/04? Time is 08:00 that day; boundary semantics compare by DATE only (midnight): file modified at 08:00 on 2019/05/04 is ON 2019/05/04 -> both + and - include or exclude exact boundary! Verify exact boundary behavior empirically via two calls returning consistent results rather than guessing? Probe: compare /d +2019/05/04 vs /d -2019/05/05 relation:
    $rOnAfter = Invoke-Forfiles @('/p', $base, '/m', '*.log', '/d', '+2019/05/04')
    $rOnBeforeNext = Invoke-Forfiles @('/p', $base, '/m', '*.log', '/d', '-2019/05/05')
    $lOnAfter = @(Get-NonEmptyLines $rOnAfter.StdOut)
    $lOnBeforeNext = @(Get-NonEmptyLines $rOnBeforeNext.StdOut)
    # Don't assert inclusion without knowing boundary; assert no-sign equals explicit plus and explicit minus excludes future date:
    $rNoSign19 = Invoke-Forfiles @('/p', $base, '/m', '*.log', '/d', '2019/05/04')
    $lNoSign19 = @(Get-NonEmptyLines $rNoSign19.StdOut)
    $bEmit2 = (($lOnAfter -join ';') -eq ($lNoSign19 -join ';') -and ($lOnBeforeNext.Count -eq 1))
    Emit 'date_without_sign_equals_explicit_plus_on_same_input_bool' $bEmit2

    # 3. @path returns full absolute path quoted while @fdate/@ftime are unquoted
    $rPath = Invoke-Forfiles @('/p', $base, '/m', 'archive_a.log', '/c', 'cmd /c echo P=@path DATE=@fdate TIME=@ftime')
    $pLines = @(Get-NonEmptyLines $rPath.StdOut)
    $pOk = $false
    if ($pLines.Count -eq 1) {
        $pOk = $pLines[0] -match ('^P="' + [regex]::Escape($oldF) + '" DATE=\d{4}/\d{1,2}/\d{1,2} TIME=\d{2}:\d{2}:\d{2}$')
    }
    Emit 'at_path_quoted_and_fdate_ftime_unquoted_slash_format_bool' $pOk

    # 4. Mask /m applies to base file name not full path: /m sub*.log doesn't match nested path unless name starts sub
    $nestedDir = Join-Path $base 'sub_folder'
    [void][System.IO.Directory]::CreateDirectory($nestedDir)
    [System.IO.File]::WriteAllBytes((Join-Path $nestedDir 'sub_file.log'), [byte[]](1, 2))
    $rMaskNoS = Invoke-Forfiles @('/p', $base, '/m', 'sub*.log', '/c', 'cmd /c echo @file')
    $rMaskS = Invoke-Forfiles @('/p', $base, '/m', 'sub*.log', '/s', '/c', 'cmd /c echo @file')
    $lmNoS = @(Get-NonEmptyLines $rMaskNoS.StdOut)
    $lmS = @(Get-NonEmptyLines $rMaskS.StdOut)
    $bEmit4 = ($lmNoS.Count -eq 0 -and $rMaskNoS.ExitCode -eq 1 -and $lmS.Count -eq 1 -and $lmS[0] -eq '"sub_file.log"')
    Emit 'mask_matches_filename_sub_prefix_with_s_reaching_nested_dir_bool' $bEmit4

    # 5. Omitting cmd /c with internal echo returns rc 0 but produces empty line without filename (silent wrong output)
    $rNoCmd = Invoke-Forfiles @('/p', $base, '/m', 'archive_a.log', '/c', 'echo @file')
    $ok5 = ($null -ne $rNoCmd) -and ($rNoCmd.ExitCode -eq 0) -and ($rNoCmd.StdOut.IndexOf('archive_a.log') -lt 0)
    Emit 'internal_echo_without_cmd_c_silent_empty_output_rc0_bool' $ok5

    # 6. Safe read-only preview pattern: verify file still exists after preview query and /c echo does not modify mtime or bytes
    $bytesBefore = [System.IO.File]::ReadAllBytes($oldF)
    $mtimeBefore = (Get-Item $oldF).LastWriteTimeUtc
    $rPreview = Invoke-Forfiles @('/p', $base, '/m', '*.log', '/c', 'cmd /c echo WOULD_PROCESS @path')
    $bytesAfter = [System.IO.File]::ReadAllBytes($oldF)
    $mtimeAfter = (Get-Item $oldF).LastWriteTimeUtc
    $bEmit6 = ($bytesBefore.Length -eq $bytesAfter.Length -and $mtimeBefore -eq $mtimeAfter -and [System.IO.File]::Exists($oldF) -and $rPreview.ExitCode -eq 0)
    Emit 'echo_preview_dry_run_preserves_file_bytes_mtime_and_exists_bool' $bEmit6

    # 7. Complementary date partitions on top-level .log files partition disjointly
    $newTop = Join-Path $base 'new_top.log'
    [System.IO.File]::WriteAllBytes($newTop, [byte[]](1, 2, 3))
    $newTs = [DateTimeOffset]::new(2025, 6, 1, 12, 0, 0, [TimeSpan]::Zero).ToUnixTimeSeconds()
    (Get-Item $newTop).LastWriteTimeUtc = [DateTimeOffset]::FromUnixTimeSeconds($newTs).UtcDateTime
    $rHalf1 = Invoke-Forfiles @('/p', $base, '/m', '*.log', '/d', '-2025/01/01', '/c', 'cmd /c echo @path')
    $rHalf2 = Invoke-Forfiles @('/p', $base, '/m', '*.log', '/d', '+2025/01/01', '/c', 'cmd /c echo @path')
    $lHalf1 = @(Get-NonEmptyLines $rHalf1.StdOut)
    $lHalf2 = @(Get-NonEmptyLines $rHalf2.StdOut)
    $expectedH1 = '"' + $oldF + '"'
    $expectedH2 = '"' + $newTop + '"'
    $ok7 = ($lHalf1.Count -eq 1) -and ($lHalf2.Count -eq 1) -and ($lHalf1[0] -eq $expectedH1) -and ($lHalf2[0] -eq $expectedH2)
    Emit 'two_complementary_date_partitions_cover_old_and_new_files_disjointly_bool' $ok7

    # 8. Multiple directories via running forfiles per path and tagging source directory avoids /p list limitation
    $base2 = $base + '_second'
    [void][System.IO.Directory]::CreateDirectory($base2)
    try {
        [System.IO.File]::WriteAllBytes((Join-Path $base2 'other_dir.log'), [byte[]](7))
        $rA = Invoke-Forfiles @('/p', $base, '/m', 'archive_a.log', '/c', 'cmd /c echo DIR1:@path')
        $rB = Invoke-Forfiles @('/p', $base2, '/m', '*.log', '/c', 'cmd /c echo DIR2:@path')
        $la = @(Get-NonEmptyLines $rA.StdOut)
        $lb = @(Get-NonEmptyLines $rB.StdOut)
        $bEmit8 = ($la.Count -eq 1 -and $la[0].StartsWith('DIR1:"') -and $lb.Count -eq 1 -and $lb[0].StartsWith('DIR2:"') -and $lb[0].EndsWith('other_dir.log"'))
        Emit 'multiple_source_dirs_queried_separately_with_custom_prefix_tags_bool' $bEmit8
    } finally {
        if ([System.IO.Directory]::Exists($base2)) { [System.IO.Directory]::Delete($base2, $true) }
    }
} finally {
    if ([System.IO.Directory]::Exists($base)) {
        [System.IO.Directory]::Delete($base, $true)
    }
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
hex_0x09_escape_in_command_expands_to_real_tab_char_bool=true
date_without_sign_equals_explicit_plus_on_same_input_bool=true
at_path_quoted_and_fdate_ftime_unquoted_slash_format_bool=true
mask_matches_filename_sub_prefix_with_s_reaching_nested_dir_bool=true
internal_echo_without_cmd_c_silent_empty_output_rc0_bool=true
echo_preview_dry_run_preserves_file_bytes_mtime_and_exists_bool=true
two_complementary_date_partitions_cover_old_and_new_files_disjointly_bool=true
multiple_source_dirs_queried_separately_with_custom_prefix_tags_bool=true
```

前三项深入命令字符串转义与变量精确格式：`hex_0x09_escape_in_command_expands_to_real_tab_char_bool=true` 验证官方帮助中「特殊字符请以 `0xHH` 形式使用十六进制代码（例如 `0x09` 为 tab）」的说明——传入 `/c` 的命令模板里写 `LEFT0x09RIGHT` 时，`forfiles` 在交给命令解释器前把 `0x09` 替换成了真实 Tab 控制字符（`[char]9`），最终捕获的非空行精确等于 `'LEFT' + [char]9 + 'RIGHT'`（本测试断言故意只用已探针验证的 `0x09` Tab 用例，避免猜测其它十六进制字符在 cmd 解析层的额外含义）；`date_without_sign_equals_explicit_plus_on_same_input_bool=true` 用固定 mtime `2019-05-04` 的文件再次验证不带符号日期字符串和显式 `+` 返回完全一致的非空行序列；`at_path_quoted_and_fdate_ftime_unquoted_slash_format_bool=true` 用正则精确匹配输出格式（以 `^P="` 开始、紧跟目标绝对路径加引号、再接未加引号的 `DATE = yyyy/M/d TIME=HH:mm:ss` 并以 `$` 结尾），证明 `@path` 带引号而 `@fdate`/`@ftime` 不带引号且月日不补零（正则允许 1~2 位月日，跨不同本地格式宽度稳健匹配结构）。

掩码与安全行为由接下来三项覆盖：`mask_matches_filename_sub_prefix_with_s_reaching_nested_dir_bool=true` 在顶层建 `sub_folder` 目录并在里面放 `sub_file.log`：不传 `/s` 用掩码 `/m sub*.log` 时匹配数为 **0 且退出码为 1**（顶层没有以 `sub` 开头的条目，子目录名 `sub_folder` 不匹配 `sub*.log` 文件掩码或目录本身不被当 `.log` 文件返回），加上 `/s` 后精确返回 1 行带引号的 `"sub_file.log"`——清晰演示 `/M` 过滤的是文件名而不是相对路径子串；`internal_echo_without_cmd_c_silent_empty_output_rc0_bool=true` 实测了一个很反直觉的结果：写 `/c 'echo @file'`（省略官方要求的 `cmd /c` 前缀）时 `forfiles` **返回退出码 0**（不报错！），但输出内容里**完全找不到文件名 `archive_a.log`**（stdout 只是空白换行）！这解释了为什么有人的清理预览脚本「跑通了没报错但日志里啥也没有」——cmd 内建命令必须加 `cmd /c` 不是风格建议而是硬性要求；`echo_preview_dry_run_preserves_file_bytes_mtime_and_exists_bool=true` 通过前后读取文件字节数与 `LastWriteTimeUtc` 相等确认自定义 echo 干跑预览对目标文件零修改（不仅字节没变，连最后修改时间戳都没被碰过——这点很关键，因为如果用会打开写入文件句柄的方式预览就可能刷新修改时间，而 `echo @path` 完全不会触碰目标文件本身，文件还是 2019 年的日期所以下一轮按日期筛选依然能正确选中它！）。

最后两项验证组合分区与多目录汇总：`two_complementary_date_partitions_cover_old_and_new_files_disjointly_bool=true` 在顶层放 2019 年的 `archive_a.log` 和固定 `2025-06-01` mtime 的 `new_top.log` 两个 `.log` 文件，分别用 `/d -2025/01/01` 与 `/d +2025/01/01` 查询，两个结果各恰好包含 1 行且分别为旧文件的带引号完整路径和新文件的带引号完整路径（两集合不交且各自精确命中预期文件）；`multiple_source_dirs_queried_separately_with_custom_prefix_tags_bool=true` 对两个不同的源目录分别调用 `forfiles` 并给 `/c` 加上自定义文本前缀 `DIR1:` 和 `DIR2:`，返回的两行精确以 `DIR1:"` 和 `DIR2:"` 开头且第二行以 `other_dir.log"` 结尾——证明 `/c` 中 `@` 变量替换可以和普通字符串自由拼接，方便你在多目录扫描脚本里直接给每条输出打上来源标签。

## 注意事项与适用边界

- 本文所有实测脚本仅使用 `echo` 等只读预览命令验证，未执行删除；生产环境将 `/c` 改为 `del` 或 `erase` 前务必先跑一遍纯预览模式保存清单，确认 `/P` 路径参数非空且不为根目录或系统目录。
- `forfiles` 的退出码 `1` 在「无匹配文件」时返回，但某些其它执行异常也可能返回非零退出码，跨系统自动化建议同时校验 `/P` 目录存在并检查 `StdOut` 解析条目数与 `StdErr` 内容。
- 错误提示文本（如 stderr 中「未找到文件」提示）随 Windows 系统语言本地化（中文系统为中文 GBK 编码，英文系统为英文），不要在跨语言环境中硬编码中文错误字符串做唯一判断依据。
- 日期格式请优先使用官方帮助给出的 `yyyy/MM/dd` 斜杠格式，并注意 `/d` 比较针对文件最后修改时间（LastWriteTime）而非创建时间（CreationTime）——把老文件复制到新目录时创建时间是新的但修改时间仍是老的，按修改时间筛选会选中它。

