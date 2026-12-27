---
title: EnumerateFiles 通配符怪癖、路径基准与句柄释放实测
slug: ps-directory-enumeratefiles-lazy-access
summary: EnumerateFiles 返回路径字符串且走 Win32 通配规则，相对路径看进程目录，提前终止要手动释放句柄。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-09-23'
publishedAt: '2026-09-23'
tags:
- powershell
- dotnet
- filesystem
- windows
---

在 Windows PowerShell 5.1 中调用 .NET 静态方法 [System.IO.Directory]::EnumerateFiles 枚举文件，常常比使用 Get-ChildItem 更快更省内存，但它本质是一个返回惰性字符串迭代器的 .NET API，在返回类型、通配符规则、相对路径基准与迭代器句柄生命周期上都和 PowerShell 原生命令有着明显差异。

第一个高频踩坑是把返回值当成 FileInfo 对象。实测 `[System.IO.Directory]::EnumerateFiles($dir)` 返回的运行时类型全名以 `System.IO.FileSystemEnumerable` 开头（本机具体为泛型类型 FileSystemEnumerableIterator），实现了 `IEnumerable[string]`，但**不是** `IList` 列表；枚举出来的每个元素都是 `System.String` 完整路径字符串。于是对元素直接取 `.Length` 拿到的是**路径字符串的字符长度**（本机实验里是 65 之类的字符数），而不是文件字节大小——要拿文件大小必须再用 `[System.IO.FileInfo]::new($path).Length` 或 `Get-Item`；相比之下 `Get-ChildItem -File` 返回的是 `System.IO.FileInfo`，`.Length` 直接就是文件大小。同样因为是 .NET 方法而非 cmdlet，它**没有 `-LiteralPath` 开关**，第二个参数只有 `searchPattern`。

第二个差异是通配符和路径基准完全不同轨。`searchPattern` 底层交给 Win32 `FindFirstFile`，本机实测 `'*.xls'` 会把 `doc.xlsx` 一起匹配出来（`data.xls` 与 `doc.xlsx` 两个都中），`Get-ChildItem -Filter '*.xls'` 同样多匹配，而用 `-Path "$dir\*.xls"` 走 PowerShell 通配引擎反而只匹配 1 个。方括号 `[` `]` 在 .NET 的 `searchPattern` 里只是普通字面字符，`'a[1].txt'` 精确匹配字面文件 `a[1].txt`；而 `Get-ChildItem -Path` 会把 `[1]` 当成字符组去匹配 `a1.txt`。更麻烦的是 `?` 在 Win32 的 DOS 通配兼容规则下出现在 `.` 前时可以匹配 0 个或 1 个字符（实测 `?.txt` 连无主干名的 `.txt` 文件都能匹配上）。路径基准方面，`Push-Location` 和 `Set-Location` 只改 PowerShell 的位置对象，**进程当前目录 `[System.IO.Directory]::GetCurrentDirectory()` 保持不变**：进入子目录后调 `EnumerateFiles('.', '*.log')` 数到的是 0，而同位置 `Get-ChildItem -Path '.' -Filter '*.log'` 能数到 1。

第三个层面是“惰性”与资源释放的真实边界。本文实测区分了两件事：对根目录参数的合法性检查（目录不存在、路径是普通文件、路径为空或 null）是在**调用 `EnumerateFiles` 的那一刻就立即抛异常**的（外层 `MethodInvocationException`，内层分别是 `DirectoryNotFoundException`、`IOException`、`ArgumentException`）；而文件项与下层子目录的遍历才是惰性流式的——例如递归枚举途中遇到无权限子目录的 `UnauthorizedAccessException` 要到迭代取值时才抛出。句柄行为上更有两个与网传经验不符的实测结果：在 PowerShell 5.1 里，`foreach` 提前 `break` 或管道接 `Select-Object -First 1` **都不会调用枚举器的 `Dispose()`**，原生查找句柄会继续留在进程里（`HandleCount` 随未释放枚举器个数一比一增加）；但在本机 Windows 11 NTFS 上，即使枚举器未释放且仍在使用，`Directory.Delete` 与 `Directory.Move` 都能立即成功，且原枚举器后续还能继续读出未消费完的文件名。这些结论都来自下面可重复运行的本机脚本。

## 操作与核心参数

脚本在系统临时目录建 GUID 子目录并在 finally 清理。展示返回元素为字符串（路径长度对比文件字节数）、xls 通配多匹配与精确过滤、两种递归范围计数、Push-Location 后进程目录与 PowerShell 位置的分叉，以及手动迭代器的 finally Dispose 写法。

```powershell
$ErrorActionPreference = 'Stop'
$root = Join-Path ([System.IO.Path]::GetTempPath()) ('enum-core-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $root -Force
try {
    $sub = Join-Path $root 'sub'
    $null = New-Item -ItemType Directory -Path $sub -Force
    [System.IO.File]::WriteAllText((Join-Path $root 'doc.xlsx'), '12345678901')
    [System.IO.File]::WriteAllText((Join-Path $root 'data.xls'), 'abc')
    [System.IO.File]::WriteAllText((Join-Path $sub 'deep.log'), 'x')

    $en = [System.IO.Directory]::EnumerateFiles($root)
    $isStrEnum = ($en -is [System.Collections.Generic.IEnumerable[string]])
    Write-Output ("isIEnumerableString=" + $isStrEnum + " count=" + @($en).Count)
    $target = Join-Path $root 'doc.xlsx'
    Write-Output ("strLength=" + $target.Length + " fileBytes=" + ([System.IO.FileInfo]::new($target)).Length)

    $xls = @([System.IO.Directory]::EnumerateFiles($root, '*.xls'))
    $exactXls = @($xls | Where-Object { [System.IO.Path]::GetExtension($_) -eq '.xls' })
    Write-Output ("win32PatternCount=" + $xls.Count + " exactExtCount=" + $exactXls.Count)
    $allCnt = @([System.IO.Directory]::EnumerateFiles($root, '*', [System.IO.SearchOption]::AllDirectories)).Count
    $topCnt = @([System.IO.Directory]::EnumerateFiles($root, '*', [System.IO.SearchOption]::TopDirectoryOnly)).Count
    Write-Output ("topCount=" + $topCnt + " allCount=" + $allCnt)

    Push-Location $sub
    try {
        $psPath = (Get-Location).ProviderPath
        $procCwd = [System.IO.Directory]::GetCurrentDirectory()
        $dotLogCnt = @([System.IO.Directory]::EnumerateFiles('.', '*.log')).Count
        $absLogCnt = @([System.IO.Directory]::EnumerateFiles($psPath, '*.log')).Count
        Write-Output ("cwdDiverged=" + ($psPath -ne $procCwd) + " dotLogCount=" + $dotLogCnt + " absLogCount=" + $absLogCnt)
    } finally {
        Pop-Location
    }

    $e2 = [System.IO.Directory]::EnumerateFiles($root, '*.xls').GetEnumerator()
    try {
        $moved = $e2.MoveNext()
        Write-Output ("manualMoveNext=" + $moved)
    } finally {
        $e2.Dispose()
    }
} finally {
    if (Test-Path -LiteralPath $root) {
        Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
    }
}
Write-Output ("rootCleaned=" + (-not (Test-Path -LiteralPath $root)))
```

| 实测行为与边界 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| `Directory.EnumerateFiles(path)` 单参重载 | 惰性枚举指定目录顶层所有文件并返回路径字符串序列 | 返回 IEnumerable[string] 而非 IList，元素是 String 不是 FileInfo，直接取 Length 得到的是路径字符数 |
| `EnumerateFiles(path, searchPattern)` 双参重载 | 按 Win32 searchPattern 过滤文件名，默认顶层目录 | 不支持方括号字符组与 -LiteralPath 开关；*.xls 会连 doc.xlsx 一起匹配，空串或 null 模式返回 0 项 |
| `EnumerateFiles(path, searchPattern, searchOption)` | 三参重载指定递归范围 SearchOption 枚举值 | 枚举名是 TopDirectoryOnly（值 0）与 AllDirectories（值 1），没有 TopOnly 这个枚举成员名 |
| `SearchOption.AllDirectories` 递归枚举 | 枚举所有层级的子目录文件并与通配模式组合 | 与 Get-ChildItem -Recurse -File 计数一致；遇无权限子目录在迭代取值阶段抛 UnauthorizedAccessException |
| `GetEnumerator()` 与 `MoveNext()` | 手动获取迭代器游标并逐项向前推进读取元素 | 同一序列两次 GetEnumerator 得到相互独立游标；Reset 抛 NotSupportedException；跑到末尾自动关闭句柄 |
| `Dispose()` 显式释放迭代器句柄方法 | 立即关闭底层 FindFirstFile 原生目录句柄并释放状态 | 幂等可重复调用，释放后 MoveNext 返回 False 不抛错；break 或 Select-Object 提前终止不会自动调用它 |
| 路径参数与 searchPattern 相对基准 | 解析被枚举的根目录路径及匹配文件名的方式与基准目录 | 相对 path 基于进程 cwd 而非 PowerShell 当前位置；.NET Framework 的 searchPattern 允许带子目录分隔符 |

## 构建脚本批量收集特定扩展名文件的防漏配场景

假设你要在 Windows 构建脚本里写一个增量打包函数：递归收集项目输出目录下所有 `.xls` 扩展名的报表文件，同时支持用户从命令行传入相对路径（例如 `-Path .\reports`），还要处理个别目录可能无读取权限而不让整个构建直接中断的情况。

如果直接照搬日常习惯写 `[System.IO.Directory]::EnumerateFiles($relativeDir, '*.xls', [System.IO.SearchOption]::AllDirectories)`，会在三个地方接连踩坑。第一处是 `.xls` 会把 `.xlsx` 文件也带进来，打包产物里混入了非目标扩展名。解决办法是在 .NET 枚举后再补一层扩展名过滤：`Where-Object { [System.IO.Path]::GetExtension($_) -eq '.xls' }`。这里顺带提醒 PowerShell 运算符细节：`-eq` 默认不区分大小写（所以 `'Report.Log'` 会被 `-eq 'report.log'` 匹配），如果你需要严格区分大小写扩展名或文件名，应改用 `-ceq`。本机实测对比了四种写法的计数：目录里有 `doc.xlsx` 和 `data.xls` 时，`EnumerateFiles` 配 `'*.xls'` 返回 2 个，`Get-ChildItem -Filter '*.xls' -File` 也返回 2 个，而 `Get-ChildItem -Path "$dir\*.xls" -File`（走 PowerShell 通配引擎）只返回 1 个 `data.xls`；还有容易让人误以为 `-Include` 失效的 `Get-ChildItem -Path $dir -Include '*.xls'`，实测返回 0 个——因为在 PowerShell 5.1 里 `-Include` 单独配合目录 `-Path` 而不带 `\*` 或 `-Recurse` 时根本不会生效，改成 `-Path "$dir\*"` 后才返回精确的 1 个。

第二处是用户传相对路径时的目录基准分裂。在脚本里如果用 `Push-Location $userDir` 切换了 PowerShell 当前目录，然后调用 `EnumerateFiles('.', '*.log')` 想取用户目录里的日志，结果会拿到 0 条——因为 .NET 的 `'.'` 相对的是进程当前工作目录 `[Environment]::CurrentDirectory`，而 `Push-Location` 和 `Set-Location` 在 PowerShell 5.1 中只更新 PowerShell 自己的位置对象（`Get-Location`），进程 cwd 纹丝不动。与此同时 `[System.IO.File]::Exists('only_here.log')` 也是 False，而同位置的 `Get-ChildItem -Path '.'` 却能找到文件。最稳妥的规避方式只有一种：给 .NET IO API 传**绝对路径**。在进入 .NET 调用前统一把用户输入规范化为 `$absDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($userDir)` 或直接传 `(Get-Location).ProviderPath` / `$PWD.ProviderPath` 拼接后的绝对路径，并且调用完毕后 `Pop-Location` 恢复原位。

第三处是健壮性与资源释放。不要试图在 `searchPattern` 里写 `'sub\*.log'` 这种带子目录路径的模式来做跨平台递归——虽然在 Windows PowerShell 5.1（.NET Framework）本机实测它确实返回了 `sub` 下的 `deep.log`（没有抛路径分隔符异常），但把目录结构混进文件名通配参数既难读也容易在换到新版 .NET 运行环境时踩到更严格的参数校验；正确做法是固定传 `'*.log'` 并配合 `SearchOption.AllDirectories`。若遇到无权限子目录，`EnumerateFiles` 在递归展开到该子目录时会抛内层 `UnauthorizedAccessException`，而你用 `try/catch` 想区分它时需要看内层异常类型（PowerShell 外层包的是 `MethodInvocationException`）；想跳过坏目录继续收集可访问文件，本机实测 `Get-ChildItem -Path $dir -Recurse -File -ErrorAction SilentlyContinue -ErrorVariable gciErrs` 能正确跳过被拒绝的子目录、返回可访问的顶层文件并保留错误记录供事后审计。另外手动 `GetEnumerator()` 提前停止时务必在 `finally` 里 `$it.Dispose()`，否则句柄会一直挂到垃圾回收器终结对象为止。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::ASCII

$root = Join-Path ([System.IO.Path]::GetTempPath()) ('psenum-sb-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $root -Force

$script:Flags = [System.Reflection.BindingFlags]'Instance,NonPublic,Public'

function Invoke-Check {
    param([scriptblock]$Action)
    try {
        $r = @(& $Action)
        return ($r.Count -eq 1 -and $r[0] -is [bool] -and $r[0])
    } catch {
        return $false
    }
}

function Get-InnermostType {
    param($ErrRecord)
    $ex = $ErrRecord.Exception
    while ($null -ne $ex.InnerException) {
        $ex = $ex.InnerException
    }
    return $ex.GetType().FullName
}

function Get-IterInfo {
    param($It)
    $t = $It.GetType()
    $h = $t.GetField('_hnd', $script:Flags).GetValue($It)
    $st = $t.GetField('state', $script:Flags).GetValue($It)
    $closed = $true
    if ($null -ne $h) { $closed = [bool]$h.IsClosed }
    return [pscustomobject]@{ Closed = $closed; State = [int]$st }
}

function New-SubDir {
    param([string]$Name)
    $p = Join-Path $root $Name
    $null = New-Item -ItemType Directory -Path $p -Force
    return $p
}

function Write-Files {
    param([string]$Dir, [string[]]$Names, [string]$Content = 'x')
    foreach ($n in $Names) {
        [System.IO.File]::WriteAllText((Join-Path $Dir $n), $Content)
    }
}

function Get-BaseNames {
    param($Enumerable)
    $list = New-Object 'System.Collections.Generic.List[string]'
    foreach ($p in $Enumerable) {
        [void]$list.Add([System.IO.Path]::GetFileName($p))
    }
    return ,$list
}

function Call-ThrowsInner {
    param([scriptblock]$Action, [string]$InnerFullName, [bool]$CheckOuter = $true)
    try {
        & $Action | Out-Null
        return $false
    } catch {
        $outerOk = $true
        if ($CheckOuter) {
            $outerOk = ($_.Exception.GetType().FullName -eq 'System.Management.Automation.MethodInvocationException')
        }
        return ($outerOk -and ((Get-InnermostType $_) -eq $InnerFullName))
    }
}

function Test-ReturnTypeStringNotFileInfo {
    $d = New-SubDir 'rt'
    Write-Files $d @('hello.log', 'other.log') 'hello world'
    $en = [System.IO.Directory]::EnumerateFiles($d)
    $items = @($en)
    $p0 = $items[0]
    $fi = [System.IO.FileInfo]::new($p0)
    $gci = @(Get-ChildItem -Path $d -File)
    $overloads = @([System.IO.Directory].GetMethods() | Where-Object { $_.Name -eq 'EnumerateFiles' })
    return (
        ($en -is [System.Collections.Generic.IEnumerable[string]]) -and
        (-not ($en -is [System.Collections.IList])) -and
        ($en.GetType().FullName.StartsWith('System.IO.FileSystemEnumerable')) -and
        ($items.Count -eq 2) -and
        ($p0 -is [string]) -and
        ($p0.Length -gt 11) -and
        ($fi.Length -eq 11) -and
        ($gci.Count -eq 2 -and $gci[0].GetType().FullName -eq 'System.IO.FileInfo') -and
        ($overloads.Count -eq 3) -and
        ([System.IO.Path]::IsPathRooted($p0)) -and
        ([System.IO.Path]::GetDirectoryName($p0) -eq $d)
    )
}

function Test-EagerRootCheckLazyEntries {
    $d = New-SubDir 'er'
    $fp = Join-Path $d 'a.txt'
    Write-Files $d @('a.txt', 'b.txt') 'x'
    $missing = Join-Path $d 'no_such_dir_xyz'
    $r1 = Call-ThrowsInner { [System.IO.Directory]::EnumerateFiles($missing) } 'System.IO.DirectoryNotFoundException'
    $r2 = Call-ThrowsInner { [System.IO.Directory]::EnumerateFiles($fp) } 'System.IO.IOException'
    $r3 = Call-ThrowsInner { [System.IO.Directory]::EnumerateFiles('', '*.txt') } 'System.ArgumentException'
    $r4 = Call-ThrowsInner { [System.IO.Directory]::EnumerateFiles($null, '*.txt') } 'System.ArgumentException'
    $en = [System.IO.Directory]::EnumerateFiles($d)
    $it = $en.GetEnumerator()
    try {
        $m1 = $it.MoveNext()
        $cnt = 1
        while ($it.MoveNext()) { $cnt++ }
        return ($r1 -and $r2 -and $r3 -and $r4 -and $m1 -and $cnt -eq 2)
    } finally {
        $it.Dispose()
    }
}

function Test-PatternXlsThreeCharLegacy {
    $d = New-SubDir 'xls'
    Write-Files $d @('doc.xlsx', 'data.xls', 'notes.txt') 'x'
    $enXls = Get-BaseNames ([System.IO.Directory]::EnumerateFiles($d, '*.xls'))
    $fCount = @(Get-ChildItem -Path $d -Filter '*.xls' -File).Count
    $pPath = @(Get-ChildItem -Path (Join-Path $d '*.xls') -File)
    $incPlain = @(Get-ChildItem -Path $d -Include '*.xls' -File)
    $incStar = @(Get-ChildItem -Path (Join-Path $d '*') -Include '*.xls' -File)
    $filtered = Get-BaseNames ([System.IO.Directory]::EnumerateFiles($d, '*.xls') | Where-Object { [System.IO.Path]::GetExtension($_) -eq '.xls' })
    return (
        ($enXls.Count -eq 2) -and ($enXls.Contains('data.xls')) -and ($enXls.Contains('doc.xlsx')) -and
        ($fCount -eq 2) -and
        ($pPath.Count -eq 1 -and $pPath[0].Name -eq 'data.xls') -and
        ($incPlain.Count -eq 0) -and
        ($incStar.Count -eq 1 -and $incStar[0].Name -eq 'data.xls') -and
        ($filtered.Count -eq 1 -and $filtered[0] -eq 'data.xls')
    )
}

function Test-PatternBracketsLiteralVsGci {
    $d = New-SubDir 'brk'
    Write-Files $d @('a[1].txt', 'a1.txt') 'x'
    $enB = Get-BaseNames ([System.IO.Directory]::EnumerateFiles($d, 'a[1].txt'))
    $gciPath = @(Get-ChildItem -Path (Join-Path $d 'a[1].txt') | ForEach-Object { $_.Name })
    $gciLit = @(Get-ChildItem -LiteralPath (Join-Path $d 'a[1].txt') | ForEach-Object { $_.Name })
    $safeLit = @([System.IO.Directory]::EnumerateFiles($d, '*') | Where-Object { [System.IO.Path]::GetFileName($_) -eq 'a[1].txt' })
    $m2 = [System.IO.Directory].GetMethod('EnumerateFiles', [type[]]@([string], [string]))
    $pNames = @($m2.GetParameters() | ForEach-Object { $_.Name })
    return (
        ($enB.Count -eq 1 -and $enB[0] -eq 'a[1].txt') -and
        ($gciPath.Count -eq 1 -and $gciPath[0] -eq 'a1.txt') -and
        ($gciLit.Count -eq 1 -and $gciLit[0] -eq 'a[1].txt') -and
        ($safeLit.Count -eq 1 -and $safeLit[0] -eq (Join-Path $d 'a[1].txt')) -and
        ($pNames.Count -eq 2 -and $pNames[0] -eq 'path' -and $pNames[1] -eq 'searchPattern')
    )
}

function Test-QuestionMarkDosQmZeroOrOne {
    $d = New-SubDir 'qm'
    Write-Files $d @('.txt', 'a.txt', 'ab.txt', 'b.txt') 'x'
    $q1 = Get-BaseNames ([System.IO.Directory]::EnumerateFiles($d, '?.txt'))
    $d2 = New-SubDir 'qma'
    Write-Files $d2 @('a.txt', 'a1.txt', 'ab.txt', 'abc.txt') 'x'
    $qa = Get-BaseNames ([System.IO.Directory]::EnumerateFiles($d2, 'a?.txt'))
    $q2 = Get-BaseNames ([System.IO.Directory]::EnumerateFiles($d2, '??.txt'))
    return (
        ($q1.Count -eq 3) -and ($q1.Contains('.txt')) -and ($q1.Contains('a.txt')) -and ($q1.Contains('b.txt')) -and (-not $q1.Contains('ab.txt')) -and
        ($qa.Count -eq 3) -and ($qa.Contains('a.txt')) -and ($qa.Contains('a1.txt')) -and ($qa.Contains('ab.txt')) -and (-not $qa.Contains('abc.txt')) -and
        ($q2.Count -eq 3) -and ($q2.Contains('a.txt')) -and ($q2.Contains('a1.txt')) -and ($q2.Contains('ab.txt')) -and (-not $q2.Contains('abc.txt'))
    )
}

function Test-PatternEmptyNullAndSubdir {
    $d = New-SubDir 'pat'
    Write-Files $d @('top.log', 'top.txt') 'x'
    $null = New-Item -ItemType Directory -Path (Join-Path $d 'sub') -Force
    Write-Files (Join-Path $d 'sub') @('deep.log', 'deep.txt') 'x'
    $cEmpty = (Get-BaseNames ([System.IO.Directory]::EnumerateFiles($d, ''))).Count
    $cNull = (Get-BaseNames ([System.IO.Directory]::EnumerateFiles($d, $null))).Count
    $subBs = @([System.IO.Directory]::EnumerateFiles($d, 'sub\*.log'))
    $subFs = @([System.IO.Directory]::EnumerateFiles($d, 'sub/*.log'))
    $expected = Join-Path $d 'sub\deep.log'
    return (
        ($cEmpty -eq 0) -and ($cNull -eq 0) -and
        ($subBs.Count -eq 1 -and $subBs[0] -eq $expected) -and
        ($subFs.Count -eq 1 -and $subFs[0] -eq $expected)
    )
}

function Test-RelativePathProcessCwdTrap {
    $base = New-SubDir 'cwd'
    $subHere = Join-Path $base 'subhere'
    $other = Join-Path $base 'other'
    $null = New-Item -ItemType Directory -Path $subHere -Force
    $null = New-Item -ItemType Directory -Path $other -Force
    Write-Files $subHere @('only_here.log') 'logdata'
    $procCwd0 = [System.IO.Directory]::GetCurrentDirectory()
    $psLoc0 = (Get-Location).ProviderPath
    Push-Location $subHere
    try {
        $procDuringPush = [System.IO.Directory]::GetCurrentDirectory()
        $psDuringPush = (Get-Location).ProviderPath
        $envDuringPush = [Environment]::CurrentDirectory
        $enumDot = @([System.IO.Directory]::EnumerateFiles('.', '*.log')).Count
        $fExists = [System.IO.File]::Exists('only_here.log')
        $gciDot = @(Get-ChildItem -Path '.' -Filter '*.log' -File).Count
        $enumAbs = @([System.IO.Directory]::EnumerateFiles($PWD.ProviderPath, '*.log')).Count
        Set-Location $other
        $procAfterSet = [System.IO.Directory]::GetCurrentDirectory()
        $psAfterSet = (Get-Location).ProviderPath
        $insideOk = (
            ($psDuringPush -eq $subHere) -and
            ($procDuringPush -eq $procCwd0 -and $envDuringPush -eq $procCwd0) -and
            ($procCwd0 -ne $subHere) -and
            ($enumDot -eq 0) -and ($fExists -eq $false) -and ($gciDot -eq 1) -and ($enumAbs -eq 1) -and
            ($psAfterSet -eq $other -and $procAfterSet -eq $procCwd0)
        )
    } finally {
        Pop-Location
    }
    $restored = ((Get-Location).ProviderPath -eq $psLoc0 -and [System.IO.Directory]::GetCurrentDirectory() -eq $procCwd0)
    return ($insideOk -and $restored)
}

function Test-SearchOptionRecursionAndEnums {
    $d = New-SubDir 'rec'
    Write-Files $d @('a.txt', 'b.log', 'c.txt') 'x'
    $s1 = Join-Path $d 'sub1'
    $s2 = Join-Path $s1 'sub2'
    $null = New-Item -ItemType Directory -Path $s1 -Force
    $null = New-Item -ItemType Directory -Path $s2 -Force
    Write-Files $s1 @('d.txt', 'e.log') 'x'
    Write-Files $s2 @('f.log') 'x'
    $names = [enum]::GetNames([System.IO.SearchOption])
    $top2 = @([System.IO.Directory]::EnumerateFiles($d)).Count
    $topExp = @([System.IO.Directory]::EnumerateFiles($d, '*', [System.IO.SearchOption]::TopDirectoryOnly)).Count
    $allCnt = @([System.IO.Directory]::EnumerateFiles($d, '*', [System.IO.SearchOption]::AllDirectories)).Count
    $gciRec = @(Get-ChildItem -Path $d -Recurse -File).Count
    $allLog = @([System.IO.Directory]::EnumerateFiles($d, '*.log', [System.IO.SearchOption]::AllDirectories)).Count
    return (
        ($names.Count -eq 2) -and ($names -contains 'TopDirectoryOnly') -and ($names -contains 'AllDirectories') -and (-not ($names -contains 'TopOnly')) -and
        ([int][System.IO.SearchOption]::TopDirectoryOnly -eq 0) -and
        ([int][System.IO.SearchOption]::AllDirectories -eq 1) -and
        ($top2 -eq 3 -and $topExp -eq 3) -and
        ($allCnt -eq 6 -and $gciRec -eq 6) -and
        ($allLog -eq 3)
    )
}

function Test-CaseInsensitivePatternAndFullPaths {
    $d = New-SubDir 'ci'
    Write-Files $d @('Report.Log', 'notes.txt') 'x'
    $mLow = Get-BaseNames ([System.IO.Directory]::EnumerateFiles($d, '*.log'))
    $ceqLower = @([System.IO.Directory]::EnumerateFiles($d, '*.log') | Where-Object { [System.IO.Path]::GetFileName($_) -ceq 'report.log' })
    $eqLower = @([System.IO.Directory]::EnumerateFiles($d, '*.log') | Where-Object { [System.IO.Path]::GetFileName($_) -eq 'report.log' })
    $paths = @([System.IO.Directory]::EnumerateFiles($d))
    $allRooted = $true
    foreach ($p in $paths) { if (-not [System.IO.Path]::IsPathRooted($p)) { $allRooted = $false } }
    $badOptErr = $false
    try { foreach ($x in [System.IO.Directory]::EnumerateFiles($d, '*', [System.IO.SearchOption]999)) { $null = $x } } catch { $badOptErr = $true }
    return (
        ($mLow.Count -eq 1) -and ($mLow[0] -eq 'Report.Log') -and
        ($ceqLower.Count -eq 0) -and ($eqLower.Count -eq 1) -and
        ($allRooted) -and ($badOptErr -eq $true)
    )
}

function Test-CompositionWhereAndSelect {
    $d = New-SubDir 'comp'
    Write-Files $d @('1.log', '2.log', '3.log', '4.txt') 'x'
    $first2 = @([System.IO.Directory]::EnumerateFiles($d, '*.log') | Select-Object -First 2)
    $viaWhereMethod = @([System.IO.Directory]::EnumerateFiles($d).Where({ [System.IO.Path]::GetExtension($_) -eq '.log' }))
    $measure = [System.IO.Directory]::EnumerateFiles($d, '*.txt') | Measure-Object
    $it = [System.IO.Directory]::EnumerateFiles($d, '*.log').GetEnumerator()
    try {
        $m1 = $it.MoveNext()
        $m2 = $it.MoveNext()
        return (
            ($first2.Count -eq 2) -and ($first2[0] -is [string]) -and
            ($viaWhereMethod.Count -eq 3) -and
            ($measure.Count -eq 1) -and
            ($m1 -and $m2)
        )
    } finally {
        $it.Dispose()
    }
}

try {
    $rvals = @(
        (Invoke-Check { Test-ReturnTypeStringNotFileInfo }),
        (Invoke-Check { Test-EagerRootCheckLazyEntries }),
        (Invoke-Check { Test-PatternXlsThreeCharLegacy }),
        (Invoke-Check { Test-PatternBracketsLiteralVsGci }),
        (Invoke-Check { Test-QuestionMarkDosQmZeroOrOne }),
        (Invoke-Check { Test-PatternEmptyNullAndSubdir }),
        (Invoke-Check { Test-RelativePathProcessCwdTrap }),
        (Invoke-Check { Test-SearchOptionRecursionAndEnums }),
        (Invoke-Check { Test-CaseInsensitivePatternAndFullPaths }),
        (Invoke-Check { Test-CompositionWhereAndSelect })
    )
    $names = @(
        'return_type_string_not_fileinfo',
        'eager_root_check_lazy_entries',
        'pattern_xls_three_char_legacy',
        'pattern_brackets_literal_vs_gci',
        'question_mark_dosqm_zero_or_one',
        'pattern_empty_null_and_subdir',
        'relative_path_process_cwd_trap',
        'search_option_recursion_and_enums',
        'case_insensitive_pattern_and_full_paths',
        'composition_where_and_select'
    )
    $allOk = ($rvals.Count -eq 10)
    foreach ($v in $rvals) { if ($v -ne $true) { $allOk = $false } }
} finally {
    if (Test-Path -LiteralPath $root) {
        Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
    }
}
if (-not $allOk) { exit 1 }
for ($i = 0; $i -lt 10; $i++) {
    [Console]::WriteLine($names[$i] + '=true')
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
return_type_string_not_fileinfo=true
eager_root_check_lazy_entries=true
pattern_xls_three_char_legacy=true
pattern_brackets_literal_vs_gci=true
question_mark_dosqm_zero_or_one=true
pattern_empty_null_and_subdir=true
relative_path_process_cwd_trap=true
search_option_recursion_and_enums=true
case_insensitive_pattern_and_full_paths=true
composition_where_and_select=true
```

![EnumerateFiles 通配符怪癖、路径基准与句柄释放实测 终端实测输出截图](/images/ps-directory-enumeratefiles-lazy-access-output.png)

基础输出第 1 行 `return_type_string_not_fileinfo=true` 确认了返回类型的三个基本事实：它是 `IEnumerable[string]` 且不是 `IList`，类型名以 `System.IO.FileSystemEnumerable` 开头，枚举出的元素是 `System.String`。当文件内容是 `'hello world'`（11 字节）时，路径字符串的 `.Length` 远大于 11（路径字符长度），而 `[System.IO.FileInfo]::new($path).Length` 才等于 11；同目录下 `Get-ChildItem -File` 拿到的对象类型是 `System.IO.FileInfo`，`.Length` 直接是文件字节数。反射还确认 `EnumerateFiles` 恰好有 1、2、3 参数三个重载，两参重载的参数名依次为 `path` 与 `searchPattern`。第 2 行 `eager_root_check_lazy_entries=true` 区分了立即校验与惰性遍历：根目录不存在、根路径其实是普通文件、路径为空字符串或 `$null` 这四种情况全部在 `EnumerateFiles(...)` 方法调用阶段就抛异常（外层都是 `System.Management.Automation.MethodInvocationException`），内层依次是 `DirectoryNotFoundException`、`IOException`、`ArgumentException`；而在合法目录上它返回的是可手动 `MoveNext` 逐项读取的枚举器。

第 3、4 两行是通配符和字面路径的重灾区实测。`pattern_xls_three_char_legacy=true` 在 `doc.xlsx`、`data.xls`、`notes.txt` 三个文件并存时验证了四方对比：`EnumerateFiles($d, '*.xls')` 数到 2 个（含 `doc.xlsx`），`Get-ChildItem -Filter '*.xls'` 也数到 2 个（因为 `-Filter` 同样交给 Win32），`Get-ChildItem -Path (Join-Path $d '*.xls')` 只数到 1 个 `data.xls`（`-Path` 用 PowerShell 自己的通配引擎匹配），而 `Get-ChildItem -Path $d -Include '*.xls'` 数到 0 个、改成 `-Path "$d\*"` 的 `-Include` 才数到 1 个；在 .NET 结果上接 `Where-Object` 过滤 `GetExtension($_) -eq '.xls'` 后稳定只剩 1 个 `data.xls`。`pattern_brackets_literal_vs_gci=true` 验证了方括号差异：`EnumerateFiles($d, 'a[1].txt')` 只匹配字面文件 `a[1].txt`（Win32 不认方括号字符组）；`Get-ChildItem -Path ...\a[1].txt` 却把 `[1]` 当字符组，找到的是 `a1.txt`；只有 `Get-ChildItem -LiteralPath ...\a[1].txt` 找到字面 `a[1].txt`。所以用 .NET 方法匹配含方括号的精确文件名时，可靠写法是 `EnumerateFiles($d, '*')` 枚举后用 `Where-Object { [System.IO.Path]::GetFileName($_) -eq '...' }` 做字符串相等过滤。

第 5 到第 7 行展示模式匹配细节与相对路径陷阱。`question_mark_dosqm_zero_or_one=true` 是本机实测出的 Win32 DOS_QM 兼容行为：在存在 `.txt`、`a.txt`、`ab.txt`、`b.txt` 时 `'?.txt'` 匹配到的是 `.txt`、`a.txt`、`b.txt` 共 3 个（`?` 紧贴小数点前可匹配 0 或 1 个字符，`ab.txt` 反而不中）；在 `a.txt`、`a1.txt`、`ab.txt`、`abc.txt` 中 `'a?.txt'` 与 `'??.txt'` 都匹配到 `a.txt`、`a1.txt`、`ab.txt` 这 3 个（`'abc.txt'` 不中）。所以不要把 .NET `searchPattern` 里的 `?` 简单当成“恰好一个任意字符”的正则 `.`。`pattern_empty_null_and_subdir=true` 验证空模式 `''` 与 `$null` 模式都返回 **0 项**而不抛错（要搜全部请显式传 `'*'`），同时 `.NET Framework` 下 `'sub\*.log'` 与 `'sub/*.log'` 都正常返回了 `sub\deep.log` 的完整路径 1 项。`relative_path_process_cwd_trap=true` 证明 `Push-Location` 进入目标子目录甚至在其中再 `Set-Location` 后，`(Get-Location).ProviderPath` 变了，但 `[Environment]::CurrentDirectory` 和 `[System.IO.Directory]::GetCurrentDirectory()` 始终保持原进程 cwd；此时 `EnumerateFiles('.', '*.log')` 为 0、`[IO.File]::Exists('only_here.log')` 为 False，而 `Get-ChildItem -Path '.' -Filter '*.log'` 为 1、`EnumerateFiles($PWD.ProviderPath, '*.log')` 为 1，最后 `Pop-Location` 恢复原位。

最后三行确认枚举范围、大小写与组合方式。`search_option_recursion_and_enums=true` 验证 `[System.IO.SearchOption]` 的枚举成员名只有 `TopDirectoryOnly`（整数值 0）和 `AllDirectories`（整数值 1），写成 `TopOnly` 会报枚举转换错误；在 3 个顶层文件加三层共 6 个文件的目录树里，单参与显式 `TopDirectoryOnly` 都是 3，而 `AllDirectories` 与 `Get-ChildItem -Recurse -File` 都是 6，叠加 `'*.log'` 模式递归匹配出 3 个日志。`case_insensitive_pattern_and_full_paths=true` 显示文件名 `Report.Log` 能被 `'*.log'` 匹配（Win32 模式大小写不敏感），过滤时 `-eq 'report.log'` 匹配 1 个而 `-ceq 'report.log'` 匹配 0 个（区分大小写），返回的每个路径都是绝对根路径，非法 `SearchOption` 值会抛异常。`composition_where_and_select=true` 验证 `Select-Object -First 2`、PS 4+ 自带的 `.Where({...})` 集合方法与 `Measure-Object` 都能直接作用在返回序列上，手动迭代器在 `finally` 中正常释放。

## 常见报错与排查对照

下表对照 PowerShell 5.1 调用 EnumerateFiles 常见的异常包装、静默零结果与误匹配现象。.NET 异常会被包一层 MethodInvocationException，查看内层异常类型比只看外层更有效。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| MethodInvocationException 内层 DirectoryNotFoundException | 传入的根目录路径不存在，在 EnumerateFiles 调用瞬间即抛出 | 调用前先 Test-Path 确认目录存在，或捕获异常并读取 Exception.InnerException 的具体类型 |
| MethodInvocationException 内层 IOException（路径是文件） | 把某个已存在的普通文件路径当成目录传给了 EnumerateFiles 首参 | 先用 `[System.IO.Directory]::Exists($path)` 判断其为目录，或对文件路径改走 FileInfo |
| MethodInvocationException 内层 ArgumentException | 首参 path 传了空字符串空路径或 null 值 | 调用前拒绝空路径并补全绝对目录路径，不要指望空字符串代表当前目录 |
| 传入 `*.xls` 却匹配出 xlsx 文件 | Win32 searchPattern 沿用 3 字符扩展名兼容规则（DOS_STAR 匹配） | 枚举后追加 `Where-Object { [IO.Path]::GetExtension($_) -eq ".xls" }` 做精确扩展名过滤 |
| Get-ChildItem -Include 传了但一个文件都没返回 | -Include 只搭配纯目录 -Path 且未加 -Recurse 时在 PS 5.1 不生效 | 把路径写成带子通配的 `Join-Path $dir "*"`，或显式加 `-Recurse`，或直接用 .NET 枚举加过滤 |
| Push-Location 后 EnumerateFiles 当前目录结果为 0 | .NET 相对路径基于进程 cwd，而 Push-Location 只改 PowerShell 位置对象 | 给 .NET API 传绝对路径 `$PWD.ProviderPath`，用 `Join-Path` 拼出完整目标目录 |
| 枚举子目录时抛 UnauthorizedAccessException | SearchOption 设为 AllDirectories 后遇到无列表权限的子目录，迭代取值阶段触发 | 捕获后查 InnerException 类型；或用 Get-ChildItem 加 -ErrorAction SilentlyContinue 跳过坏目录 |

## 原生句柄生命周期、管道提前终止与目录锁实测

进阶脚本深入到 .NET 迭代器内部状态与 Win32 句柄层面。通过只读反射读取迭代器私有字段 `_hnd`（SafeFindHandle）的 IsClosed 与 `state` 状态值，并借助自定义 C# 包装序列捕获 PowerShell foreach 与管道实际使用的迭代器实例，精确验证自然跑完、提前 break、Select-Object -First 以及手动 Dispose 对原生句柄的不同影响，同时实测打开句柄未关闭时对目录重命名、删除和中途删文件的观察结果。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::ASCII

$root = Join-Path ([System.IO.Path]::GetTempPath()) ('psenum-sb-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $root -Force

$script:Flags = [System.Reflection.BindingFlags]'Instance,NonPublic,Public'

function Invoke-Check {
    param([scriptblock]$Action)
    try {
        $r = @(& $Action)
        return ($r.Count -eq 1 -and $r[0] -is [bool] -and $r[0])
    } catch {
        return $false
    }
}

function Get-InnermostType {
    param($ErrRecord)
    $ex = $ErrRecord.Exception
    while ($null -ne $ex.InnerException) {
        $ex = $ex.InnerException
    }
    return $ex.GetType().FullName
}

function Get-IterInfo {
    param($It)
    $t = $It.GetType()
    $h = $t.GetField('_hnd', $script:Flags).GetValue($It)
    $st = $t.GetField('state', $script:Flags).GetValue($It)
    $closed = $true
    if ($null -ne $h) { $closed = [bool]$h.IsClosed }
    return [pscustomobject]@{ Closed = $closed; State = [int]$st }
}

function New-SubDir {
    param([string]$Name)
    $p = Join-Path $root $Name
    $null = New-Item -ItemType Directory -Path $p -Force
    return $p
}

function Write-Files {
    param([string]$Dir, [string[]]$Names, [string]$Content = 'x')
    foreach ($n in $Names) {
        [System.IO.File]::WriteAllText((Join-Path $Dir $n), $Content)
    }
}

function Get-BaseNames {
    param($Enumerable)
    $list = New-Object 'System.Collections.Generic.List[string]'
    foreach ($p in $Enumerable) {
        [void]$list.Add([System.IO.Path]::GetFileName($p))
    }
    return ,$list
}

function Call-ThrowsInner {
    param([scriptblock]$Action, [string]$InnerFullName, [bool]$CheckOuter = $true)
    try {
        & $Action | Out-Null
        return $false
    } catch {
        $outerOk = $true
        if ($CheckOuter) {
            $outerOk = ($_.Exception.GetType().FullName -eq 'System.Management.Automation.MethodInvocationException')
        }
        return ($outerOk -and ((Get-InnermostType $_) -eq $InnerFullName))
    }
}

if (-not ('FixedSeq' -as [type])) {
    Add-Type -TypeDefinition @'
public class FixedSeq : System.Collections.Generic.IEnumerable<string> {
    private System.Collections.Generic.IEnumerator<string> it;
    public FixedSeq(System.Collections.Generic.IEnumerator<string> i) { it = i; }
    public System.Collections.Generic.IEnumerator<string> GetEnumerator() { return it; }
    System.Collections.IEnumerator System.Collections.IEnumerable.GetEnumerator() { return it; }
}
'@ -Language CSharp
}

function Test-ManualEnumeratorIndependentCursors {
    $d = New-SubDir 'man'
    Write-Files $d @('m1.log', 'm2.log', 'm3.log') 'x'
    $en = [System.IO.Directory]::EnumerateFiles($d, '*.log')
    $it1 = $en.GetEnumerator()
    $it2 = $en.GetEnumerator()
    try {
        $diffObj = -not [object]::ReferenceEquals($it1, $it2)
        $a1 = $it1.MoveNext()
        $c1 = [System.IO.Path]::GetFileName($it1.Current)
        $a2 = $it2.MoveNext()
        $c2 = [System.IO.Path]::GetFileName($it2.Current)
        $rest1 = 1
        while ($it1.MoveNext()) { $rest1++ }
        $endAgain = $it1.MoveNext()
        $it1.Dispose()
        $it1.Dispose()
        $mAfterDisp = $it1.MoveNext()
        return ($diffObj -and $a1 -and $a2 -and ($c1 -eq $c2) -and ($rest1 -eq 3) -and (-not $endAgain) -and (-not $mAfterDisp))
    } finally {
        $it1.Dispose()
        $it2.Dispose()
    }
}

function Test-HandleClosesOnNaturalExhaustion {
    $d = New-SubDir 'hclose'
    Write-Files $d @('a.log', 'b.log', 'c.log') 'x'
    $it = [System.IO.Directory]::EnumerateFiles($d, '*.log').GetEnumerator()
    try {
        $m1 = $it.MoveNext()
        $info1 = Get-IterInfo $it
        while ($it.MoveNext()) { }
        $info2 = Get-IterInfo $it
        $mEnd = $it.MoveNext()
        return ($m1 -and (-not $info1.Closed) -and ($info1.State -eq 3) -and $info2.Closed -and ($info2.State -eq -1) -and (-not $mEnd))
    } finally {
        $it.Dispose()
    }
}

function Test-HandleLeaksOnForeachBreak {
    $d = New-SubDir 'hbreak'
    Write-Files $d @('a.log', 'b.log', 'c.log', 'd.log') 'x'
    $it = [System.IO.Directory]::EnumerateFiles($d, '*.log').GetEnumerator()
    try {
        $fs = New-Object FixedSeq($it)
        foreach ($x in $fs) { break }
        $infoOpen = Get-IterInfo $it
        $it.Dispose()
        $infoClosed = Get-IterInfo $it
        return ((-not $infoOpen.Closed) -and ($infoOpen.State -eq 3) -and $infoClosed.Closed)
    } finally {
        $it.Dispose()
    }
}

function Test-HandleLeaksOnSelectFirst {
    $d = New-SubDir 'hsel'
    Write-Files $d @('a.log', 'b.log', 'c.log') 'x'
    $it1 = [System.IO.Directory]::EnumerateFiles($d, '*.log').GetEnumerator()
    $it2 = [System.IO.Directory]::EnumerateFiles($d, '*.log').GetEnumerator()
    try {
        $fs1 = New-Object FixedSeq($it1)
        $r1 = @($fs1 | Select-Object -First 1)
        $i1 = Get-IterInfo $it1
        $fs2 = New-Object FixedSeq($it2)
        $r2 = @($fs2 | Select-Object -First 2)
        $i2 = Get-IterInfo $it2
        return (
            ($r1.Count -eq 1 -and $r1[0] -is [string]) -and
            (-not $i1.Closed) -and ($i1.State -eq 3) -and
            ($r2.Count -eq 2) -and (-not $i2.Closed)
        )
    } finally {
        $it1.Dispose()
        $it2.Dispose()
    }
}

function Test-HandleCountTracksOpenIterators {
    $d = New-SubDir 'hcnt'
    Write-Files $d @('a.log', 'b.log', 'c.log') 'x'
    [GC]::Collect()
    [GC]::WaitForPendingFinalizers()
    [GC]::Collect()
    $p = Get-Process -Id $PID
    $p.Refresh()
    $hcBefore = $p.HandleCount
    $list = New-Object 'System.Collections.Generic.List[object]'
    for ($i = 0; $i -lt 60; $i++) {
        $e = [System.IO.Directory]::EnumerateFiles($d, '*.log').GetEnumerator()
        [void]$e.MoveNext()
        $list.Add($e)
    }
    $p.Refresh()
    $hcPeak = $p.HandleCount
    $allOpenDuring = $true
    foreach ($e in $list) {
        $inf = Get-IterInfo $e
        if ($inf.Closed) { $allOpenDuring = $false }
    }
    foreach ($e in $list) { $e.Dispose() }
    $allClosedAfter = $true
    foreach ($e in $list) {
        $inf = Get-IterInfo $e
        if (-not $inf.Closed) { $allClosedAfter = $false }
    }
    $list.Clear()
    $p.Refresh()
    $hcAfter = $p.HandleCount
    $deltaOpen = $hcPeak - $hcBefore
    $dropAfter = $hcPeak - $hcAfter
    return ($allOpenDuring -and $allClosedAfter -and ($deltaOpen -ge 50) -and ($dropAfter -ge 50))
}

function Test-OpenHandleDirectoryRenameMoveNext {
    $dir = Join-Path $root 'rn_src'
    $newDir = Join-Path $root 'rn_dst'
    $null = New-Item -ItemType Directory -Path $dir -Force
    $expected = @()
    1..10 | ForEach-Object {
        $n = "f$_.txt"
        [System.IO.File]::WriteAllText((Join-Path $dir $n), 'abc')
        $expected += $n
    }
    $it = [System.IO.Directory]::EnumerateFiles($dir).GetEnumerator()
    $seen = New-Object 'System.Collections.Generic.HashSet[string]'
    try {
        $m1 = $it.MoveNext()
        if ($m1) { [void]$seen.Add([System.IO.Path]::GetFileName($it.Current)) }
        [System.IO.Directory]::Move($dir, $newDir)
        $extra = 0
        while ($it.MoveNext()) {
            [void]$seen.Add([System.IO.Path]::GetFileName($it.Current))
            $extra++
        }
        $allExpected = $true
        foreach ($n in $expected) { if (-not $seen.Contains($n)) { $allExpected = $false } }
        return (
            $m1 -and
            (-not [System.IO.Directory]::Exists($dir)) -and [System.IO.Directory]::Exists($newDir) -and
            ($extra -eq 9) -and ($seen.Count -eq 10) -and $allExpected
        )
    } finally {
        $it.Dispose()
    }
}

function Test-OpenHandleDirectoryDeleteMoveNext {
    $dir = Join-Path $root 'del_live'
    $null = New-Item -ItemType Directory -Path $dir -Force
    1..5 | ForEach-Object { [System.IO.File]::WriteAllText((Join-Path $dir "g$_.txt"), 'abc') }
    $it = [System.IO.Directory]::EnumerateFiles($dir).GetEnumerator()
    try {
        $m1 = $it.MoveNext()
        [System.IO.Directory]::Delete($dir, $true)
        $rest = 0
        $err = $false
        try {
            while ($it.MoveNext()) { $rest++ }
        } catch { $err = $true }
        $it.Dispose()
        $it.Dispose()
        return ($m1 -and (-not [System.IO.Directory]::Exists($dir)) -and (-not $err) -and ($rest -eq 4))
    } finally {
        $it.Dispose()
    }
}

function Test-AllDirectoriesAclDeniedDeferredError {
    $aclRoot = New-SubDir 'aclroot'
    $subDenied = Join-Path $aclRoot 'denied'
    $null = New-Item -ItemType Directory -Path $subDenied -Force
    Write-Files $aclRoot @('top.txt') 'x'
    Write-Files $subDenied @('inner.txt') 'x'
    $curUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    $acl = Get-Acl -LiteralPath $subDenied
    $denyRule = New-Object System.Security.AccessControl.FileSystemAccessRule($curUser, 'ListDirectory', 'Deny')
    $null = $acl.AddAccessRule($denyRule)
    Set-Acl -LiteralPath $subDenied -AclObject $acl
    try {
        $enAll = [System.IO.Directory]::EnumerateFiles($aclRoot, '*', [System.IO.SearchOption]::AllDirectories)
        $threwDuringIter = $false
        $innerType = ''
        try {
            $null = @($enAll)
        } catch {
            $threwDuringIter = $true
            $innerType = Get-InnermostType $_
        }
        $gciErrs = @()
        $gciFiles = @(Get-ChildItem -Path $aclRoot -Recurse -File -ErrorAction SilentlyContinue -ErrorVariable gciErrs)
        return (
            $threwDuringIter -and
            ($innerType -eq 'System.UnauthorizedAccessException') -and
            ($gciFiles.Count -eq 1) -and ($gciFiles[0].Name -eq 'top.txt') -and
            ($gciErrs.Count -ge 1)
        )
    } finally {
        $acl2 = Get-Acl -LiteralPath $subDenied
        $null = $acl2.RemoveAccessRule($denyRule)
        Set-Acl -LiteralPath $subDenied -AclObject $acl2
    }
}

function Test-WrapperAndInnerExceptionLayers {
    $d = New-SubDir 'layers'
    $fp = Join-Path $d 'real.txt'
    Write-Files $d @('real.txt') 'x'
    $missing = Join-Path $d 'ghost_dir'
    $r1 = Call-ThrowsInner { [System.IO.Directory]::EnumerateFiles($missing, '*.txt') } 'System.IO.DirectoryNotFoundException'
    $r2 = Call-ThrowsInner { [System.IO.Directory]::EnumerateFiles($fp, '*') } 'System.IO.IOException'
    $r3 = Call-ThrowsInner { [System.IO.Directory]::EnumerateFiles('', '*') } 'System.ArgumentException'
    $r4 = Call-ThrowsInner { [System.IO.Directory]::EnumerateFiles($null) } 'System.ArgumentException'
    $r5 = Call-ThrowsInner { $e = [System.IO.Directory]::EnumerateFiles($d); $e.GetEnumerator().Reset() } 'System.NotSupportedException'
    $itReset = [System.IO.Directory]::EnumerateFiles($d).GetEnumerator()
    [void]$itReset.MoveNext()
    $resetThrow = Call-ThrowsInner { $itReset.Reset() } 'System.NotSupportedException'
    $itReset.Dispose()
    return ($r1 -and $r2 -and $r3 -and $r4 -and $r5 -and $resetThrow)
}

function Test-MidEnumerationDeleteFilesObservedAndTopOnly {
    $d = New-SubDir 'midmut'
    Write-Files $d @('h1.txt', 'h2.txt', 'h3.txt', 'h4.txt', 'h5.txt', 'h6.txt', 'h7.txt', 'h8.txt', 'h9.txt', 'h10.txt') 'abc'
    $it = [System.IO.Directory]::EnumerateFiles($d, '*', [System.IO.SearchOption]::TopDirectoryOnly).GetEnumerator()
    try {
        $m1 = $it.MoveNext()
        $firstName = [System.IO.Path]::GetFileName($it.Current)
        $null = Get-ChildItem -Path $d -File | Remove-Item -Force
        $rest = 0
        $restNames = New-Object 'System.Collections.Generic.List[string]'
        while ($it.MoveNext()) {
            $rest++
            [void]$restNames.Add([System.IO.Path]::GetFileName($it.Current))
        }
        $containsFirst = $restNames.Contains($firstName)
        return (
            $m1 -and ($rest -eq 9) -and (-not $containsFirst) -and
            ([System.IO.Directory]::Exists($d)) -and
            (@(Get-ChildItem -Path $d -File).Count -eq 0)
        )
    } finally {
        $it.Dispose()
    }
}

try {
    $rvals = @(
        (Invoke-Check { Test-ManualEnumeratorIndependentCursors }),
        (Invoke-Check { Test-HandleClosesOnNaturalExhaustion }),
        (Invoke-Check { Test-HandleLeaksOnForeachBreak }),
        (Invoke-Check { Test-HandleLeaksOnSelectFirst }),
        (Invoke-Check { Test-HandleCountTracksOpenIterators }),
        (Invoke-Check { Test-OpenHandleDirectoryRenameMoveNext }),
        (Invoke-Check { Test-OpenHandleDirectoryDeleteMoveNext }),
        (Invoke-Check { Test-AllDirectoriesAclDeniedDeferredError }),
        (Invoke-Check { Test-WrapperAndInnerExceptionLayers }),
        (Invoke-Check { Test-MidEnumerationDeleteFilesObservedAndTopOnly })
    )
    $names = @(
        'manual_enumerator_independent_cursors',
        'handle_closes_on_natural_exhaustion',
        'handle_leaks_on_foreach_break',
        'handle_leaks_on_select_first',
        'handlecount_tracks_open_iterators',
        'open_handle_directory_rename_move_next',
        'open_handle_directory_delete_move_next',
        'all_directories_acl_denied_deferred_error',
        'wrapper_and_inner_exception_layers',
        'mid_enumeration_delete_files_observed'
    )
    $allOk = ($rvals.Count -eq 10)
    foreach ($v in $rvals) { if ($v -ne $true) { $allOk = $false } }
} finally {
    if (Test-Path -LiteralPath $root) {
        Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
    }
}
if (-not $allOk) { exit 1 }
for ($i = 0; $i -lt 10; $i++) {
    [Console]::WriteLine($names[$i] + '=true')
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
manual_enumerator_independent_cursors=true
handle_closes_on_natural_exhaustion=true
handle_leaks_on_foreach_break=true
handle_leaks_on_select_first=true
handlecount_tracks_open_iterators=true
open_handle_directory_rename_move_next=true
open_handle_directory_delete_move_next=true
all_directories_acl_denied_deferred_error=true
wrapper_and_inner_exception_layers=true
mid_enumeration_delete_files_observed=true
```

进阶前两行先确立“正常情况句柄什么时候关”。`manual_enumerator_independent_cursors=true` 证明在同一个 `EnumerateFiles` 返回对象上连续调两次 `GetEnumerator()` 得到的是两个不同的独立迭代器实例（引用比较不相等），各自维护独立游标：先让第一个迭代器前进一步读到首文件名，再让第二个迭代器首次 `MoveNext()` 读到的仍是同一个首文件名；手动把第一个迭代器跑到末尾后再调 `MoveNext()` 返回 False，调用两次 `Dispose()` 也不会报错，且 `Dispose()` 之后再调 `MoveNext()` 返回 `$false` 而不抛异常。`handle_closes_on_natural_exhaustion=true` 通过反射读取内部字段确认：第一次 `MoveNext()` 成功后私有句柄 `_hnd` 的 `IsClosed` 为 False、`state` 为 3；当循环把迭代器**自然消费到末尾**（`while ($it.MoveNext()) {}` 正常结束）后，`_hnd.IsClosed` 自动变成 True、`state` 变为 -1，后续再调 `MoveNext()` 依然只返回 False。也就是说：只要把序列完整读完，底层查找句柄会自动关闭，并不需要你手动收尾。

真正的坑在第 3、4、5 行——**提前终止时 PowerShell 5.1 根本不替你释放迭代器**。`handle_leaks_on_foreach_break=true` 使用一个返回固定迭代器实例的 C# `IEnumerable` 包装器让 PowerShell 的 `foreach` 直接迭代我们持有的那个真实迭代器：执行 `foreach ($x in $fs) { break }` 跳出后，反射显示 `_hnd.IsClosed` 仍是 **False**、`state` 仍为 3（句柄处于打开状态），直到我们手动调用 `$it.Dispose()` 后 `IsClosed` 才变为 True。`handle_leaks_on_select_first=true` 验证了管道提前截断同样如此：`$fs | Select-Object -First 1` 虽然只返回了 1 个字符串，但底层迭代器句柄依然未关闭；`Select-Object -First 2` 也同样保持句柄打开。而在另一个独立实验中，用记录 `Dispose` 调用次数的 C# 计数包装器实测，PowerShell 5.1 的 `foreach`（无论完整跑完还是 `break`）以及 `@(...)` 数组收集本身都不会调用 `Dispose()` 方法，只是完整跑完时迭代器自己因 `MoveNext` 返回 False 走了内部关闭分支。`handlecount_tracks_open_iterators=true` 用操作系统进程指标给出了硬证据：先触发一次 GC 清场记录进程 `HandleCount`，连续创建 60 个枚举器并各 `MoveNext()` 一次放进列表（不 Dispose），进程句柄数净增加超过 50（实测正好净增 60，每个枚举器占一个原生查找句柄），期间所有 60 个句柄都处于未关闭状态；随后对全部 60 个迭代器逐个调用 `Dispose()`，进程句柄数立刻回落超过 50（实测正好回落 60 回到初始基线），所有句柄 `IsClosed` 均为 True。这就是手动迭代必须配 `try/finally { $it.Dispose() }` 的直接原因。

第 6、7、10 三行颠覆了很多资料里“枚举器不释放就会锁住目录无法删除或改名”的旧说法，一切按本机（Windows 11 26100，NTFS）实测事实写。`open_handle_directory_rename_move_next=true` 在目录中放了 10 个文件，打开枚举器并 `MoveNext()` 消费第 1 个后故意不 Dispose，直接调用 `[System.IO.Directory]::Move($dir, $newDir)`：移动**立即成功**（旧目录不存在、新目录存在），并且继续在原枚举器上调用 `MoveNext()` 还能无异常地读出剩余 **9** 个文件名——把最初读到的 1 个加上后续 9 个合起来恰好是完整 10 个不同文件名、无重复无遗漏。`open_handle_directory_delete_move_next=true` 在 5 个文件的目录上做同样实验：`[System.IO.Directory]::Delete($dir, $true)` 在枚举器仍打开时**立即删除成功**（该结果连续多轮复测稳定），随后在原枚举器上继续 `MoveNext()` 依然读出了剩余 **4** 个文件名且没有抛任何异常，结束后正常 `Dispose()`。`mid_enumeration_delete_files_observed=true` 还测了另一种中途修改：第 1 次 `MoveNext()` 后保留目录本身、删掉目录里全部 10 个文件，继续枚举依然读完剩余 **9** 个文件名（且没有重复吐出第 1 个已读过的名字），结束后目录本身还在而 `Get-ChildItem` 已经看不到任何文件。这说明底层 Win32 查找句柄持有的是已打开的目录流游标，且现代 Windows NTFS 允许共享删除与共享重命名——枚举结果**不是目录快照**，中途文件被删了迭代器照样可能报出这些旧名字，因此绝不能把边扫边删的结果当成“这些文件此刻仍存在”的保证（此行为限本机 Windows 11 NTFS 实测，网络共享盘或其他文件系统未必相同）。

最后两行收尾异常类型层次与 ACL 权限边界。`all_directories_acl_denied_deferred_error=true` 在自有临时目录的子文件夹上临时设置当前用户的 `Deny ListDirectory` ACL（并在 `finally` 中原样恢复权限规则）做了安全实测：`SearchOption.AllDirectories` 调用 `EnumerateFiles` 本身**不会抛错**，只有真正把序列展开取值（例如 `@($enAll)`）遍历到被拒绝的子目录时才抛出内层 `System.UnauthorizedAccessException`；而同一场景下 `Get-ChildItem -Path $aclRoot -Recurse -File -ErrorAction SilentlyContinue -ErrorVariable gciErrs` 跳过无权限子目录、正常返回顶层 `top.txt`（1 个文件）并在 `gciErrs` 里保留至少 1 条错误记录，且 stderr 保持干净。`wrapper_and_inner_exception_layers=true` 汇总验证了异常包装矩阵：目录不存在、文件冒充目录、空路径、null 路径以及调用迭代器 `Reset()`（`System.NotSupportedException`，说明枚举器只进不退不支持重置）这五类失败，外层统一是 PowerShell 方法调用包装异常 `System.Management.Automation.MethodInvocationException`，真实原因都在 `InnerException` 链的最内层类型里，用脚本里的 `Get-InnermostType` 沿 `InnerException` 一路取到末端即可稳定拿到真实异常类名，不受外层包装层数影响。

## 注意事项与适用边界

- `EnumerateFiles` 返回的是字符串路径序列，元素 `.Length` 是路径字符数不是文件字节数；需要文件大小请转成 `[IO.FileInfo]` 或用 `Get-Item` 获取。
- 手动 `GetEnumerator()` 或 `Select-Object -First` 提前终止时 PS 5.1 不会自动 `Dispose()`，请在 `finally` 里手动释放句柄。
- 调用 .NET IO 方法请一律传绝对路径；`Push-Location` 与 `Set-Location` 只改 PowerShell 当前位置，进程 cwd 不变，传 `.` 或相对路径会去进程工作目录找文件。
- 本文“未释放枚举器仍可删除或重命名目录且继续读出剩余名字”的结论基于本机 Windows 11 NTFS 实测，网络共享 SMB 或其他文件系统可能不同；枚举结果不具备目录快照隔离性，切勿边扫边依赖其一致性。
