---
title: PowerShell 调用 .NET Path 静态方法避坑：Combine 覆盖、$null 绑定强转、点文件扩展名与 CurrentDirectory
slug: ps-dotnet-path-static-methods-edge-cases
summary: 实测 .NET Path 无效字符、Combine 根替换与 $null 绑定强转。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-10-01'
publishedAt: '2026-10-01'
tags:
- powershell
- dotnet
- path
- filepath
---

PowerShell 调 .NET 的 [System.IO.Path] 静态方法时，拼路径、取扩展名这些看似简单的函数处处是和 PowerShell 原生命令不一样的规则：Combine 遇到第二个以反斜杠开头的路径会丢掉整个第一个参数，$null 传进字符串参数会被 PowerShell 静默转成空字符串，.gitignore 会被当成扩展名本身。

大家在 PowerShell 里处理路径首选 `Join-Path`、`Split-Path`、`Resolve-Path` 这些 cmdlet，因为它们认识 PowerShell 的 PSDrive 和 `~` 家目录展开。但一旦进入 .NET API 层（比如给 `System.IO.File`、`ZipFile.Open`、`StreamWriter` 或外部库拼参数），返回的就是 `System.IO.Path` 这种纯字符串静态方法——它完全不懂 PowerShell provider，也不知道当前 PowerShell 提示符的 `$PWD` 在非文件系统 provider 下变成了 `Env:\`，它只按 .NET Framework 的路径规则做字符串与 Win32 规范化运算。

本篇在 Windows PowerShell 5.1（5.1.26100.10248，底层 .NET Framework）上实测了一批与直觉相差很大的结果：`.gitignore` 的 `GetExtension` 是 `.gitignore`、不带扩展名的部分反而是空字符串；`Combine('C:\a\b', '\c')` 得到的是 `'\c'`（连 `C:` 盘符都没了，而不是 `C:\a\c`）；`ChangeExtension('a.txt', $null)` 得到的是 `'a.'`（末尾留个孤点）而用反射传入真正的 .NET `null` 得到的却是干净的 `'a'`；`IsPathRooted('C:foo')`（盘符相对路径）居然返回 `True`；`GetFullPath` 不会展开 `~` 而是拼出一个名叫 `~` 的真实子目录；`GetDirectoryName('C:\')` 返回的是 `$null` 而不是空字符串。

这篇把 30 个纯字符串 API 实验整理成对照速查表，全部在本机 PS 5.1 实测通过，不依赖任何外部第三方模块。

## 操作与核心参数

下面这段核心脚本演示了无效字符集合大小、点文件扩展名、Combine 根路径替换、`$null` 在 PowerShell 绑定与反射调用下的不同表现、`IsPathRooted` 与根目录边界、波浪号不展开，以及 `Env:` provider 下 `$PWD` 与 .NET `CurrentDirectory` 分离的现象。

所有调用都是纯内存字符串处理（或临时只读的 provider 切换并在 finally 恢复），保存为 `.ps1` 即可在 Windows PowerShell 5.1 运行：

```powershell
$ErrorActionPreference = 'Stop'
$P = [System.IO.Path]

Write-Output ("InvalidFileNameChars count = " + $P::GetInvalidFileNameChars().Count + " | InvalidPathChars count = " + $P::GetInvalidPathChars().Count)
Write-Output (".gitignore ext = [" + $P::GetExtension('.gitignore') + "] | noext len = " + $P::GetFileNameWithoutExtension('.gitignore').Length)
Write-Output ("HasExtension('foo.') = " + $P::HasExtension('foo.') + " | HasExtension('.gitignore') = " + $P::HasExtension('.gitignore'))

# Combine：第二个参数只要 IsPathRooted 为真，会整个替换第一个参数（连盘符前缀都丢）
Write-Output ("Combine('C:\a\b', '\c') = [" + $P::Combine('C:\a\b', '\c') + "]")
Write-Output ("Combine('C:\a\b', 'c\d') = [" + $P::Combine('C:\a\b', 'c\d') + "]")

# PowerShell 方法绑定器把 $null 转成 ''：与 .NET 原生 null 行为不同
Write-Output ("PS ChangeExtension('a.txt', `$null) = [" + $P::ChangeExtension('a.txt', $null) + "]")
$mi = [System.IO.Path].GetMethod('ChangeExtension', [type[]]@([string], [string]))
Write-Output ("Reflection ChangeExtension('a.txt', null) = [" + $mi.Invoke($null, @('a.txt', $null)) + "]")

# 纯字符串路径 API 的怪癖
Write-Output ("IsPathRooted('C:foo') = " + $P::IsPathRooted('C:foo'))
Write-Output ("GetDirectoryName('C:\') is `$null = " + ($null -eq $P::GetDirectoryName('C:\')))
Write-Output ("GetFullPath('~\a.txt') ends with = " + $P::GetFullPath('~\a.txt').EndsWith('~\a.txt'))

# PowerShell 非文件系统 provider 下 $PWD 与 .NET CurrentDirectory 不一致
$cwd0 = [Environment]::CurrentDirectory
Push-Location Env:
try {
    Write-Output ("In Env: PWD.Path=[" + $PWD.Path + "] CurrentDirectory same=" + ([Environment]::CurrentDirectory -eq $cwd0))
} finally {
    Pop-Location
}
```

| 关键提醒 | 本机 PS 5.1 实测返回 | 关键提醒 |
|---|---|---|
| GetInvalidFileNameChars() / GetInvalidPathChars() | 前者长度 **41**（0-31 控制字符加双引号、星号、斜杠、冒号、尖括号、问号、反斜杠、竖线字符共 9 个符号），后者长度 **36**（比文件名少星号、正斜杠、冒号、问号、反斜杠这 5 个符号） | 拼单个文件名用前者；后者允许冒号和斜杠是因为完整路径本身包含盘符与分隔符 |
| GetExtension('.gitignore') / GetFileNameWithoutExtension('.gitignore') | 扩展名返回 `'.gitignore'`，去扩展名部分返回**空字符串** `''`；`HasExtension('.gitignore')` 为 True | 判隐藏文件不要靠 `HasExtension` 或 `GetExtension` 为空，自己看文件名是否以点开头的业务规则 |
| GetExtension('foo.') 与 HasExtension('foo.') | 扩展名是空字符串 `''`（长度 0 非 null），`GetFileNameWithoutExtension` 是 `'foo'`，`HasExtension('foo.')` 为 **False** | 以点结尾的文件名在扩展名判断中视为没有扩展名 |
| ChangeExtension('a.txt', $null) 或 '' | 在 PowerShell 里两者都返回 **`'a.'`**（末尾保留点号）；无扩展名 `'noext'` 传 `''` 变成 `'noext.'` | 想去掉扩展名不要留尾巴点，用反射传真 null 或字符串去掉扩展名逻辑 |
| Combine('C:\a\b', '\c') | 返回 **`'\c'`**（第二个参数被 IsPathRooted 判为根路径，直接整体替换第一个参数，连盘符都不保留） | 若期望 `'C:\a\b\c'` 这种子路径拼接，先去掉第二段开头的斜杠（TrimStart）或用 Join-Path |
| IsPathRooted('C:foo') / IsPathRooted('/foo') | 两者都返回 **True**；但 `'C:foo'` 的 `GetPathRoot` 是 `'C:'`（无尾斜杠，盘符相对当前目录的相对路径） | IsPathRooted 不等于「完整绝对路径」，PS 5.1 没有 `IsPathFullyQualified` 方法可用 |

## 用户输入路径与拼接子目录时最容易被 `$null`、波浪号和盘符坑到的三个场景

第一个场景：拼接一个「用户可选传入的子路径」。你写了 `$full = [System.IO.Path]::Combine($baseDir, $userSubDir)`。如果用户传了 `'\logs'`，你以为是往 `$baseDir` 下加 `logs` 子目录，结果得到的是 `'\logs'`——因为 .NET `Combine` 只要发现后面某个参数满足 `Path.IsPathRooted`（以 `\` 或 `/` 开头、或以盘符冒号开头），就会直接丢弃前面所有已拼接部分，从这个根参数重新开始！如果后面参数是 `'\c'`（当前盘根相对路径），返回字符串甚至只有 `'\c'`（没有盘符字母）。同理 `'C:\a\b'` 拼 `'D:\c'` 返回 `'D:\c'`。更麻烦的是 `$null` 参数：在 .NET 原生 API 里给 `Combine(string, string)` 传 `null` 会抛 `ArgumentNullException`（我们用反射 `.Invoke($null, @('a', $null))` 绕开 PowerShell 绑定器实测确实抛内层 `System.ArgumentNullException`，参数名 `path2`），但在 PowerShell 里直接写 `Combine('a', $null)` 却**不抛错**，返回 `'a'`——因为 PowerShell 的方法重载解析器在把参数绑定到 `[string]` 形参时会自动把 `$null` 转成空字符串 `''`，`Combine('a', '')` 自然返回 `'a'`。连显式写 `[string]$null` 转一下再传进去也一样被转成空串！

这个 `$null -> ''` 绑定规则在 `ChangeExtension` 上制造了一个连很多 .NET 老手都会愣住的分歧。原生的 .NET `Path.ChangeExtension("a.txt", null)` 语义是「移除扩展名」，返回干净的 `"a"`；而 `Path.ChangeExtension("a.txt", "")`（空字符串）语义是「扩展名设为空」，结果是**保留那个分隔点** `"a."`！我们通过 `GetMethod(...).Invoke` 反射实测验证了这个差别：反射传 `$null` 返回 `'a'`（`'a.b.c'` 传 null 得 `'a.b'`），而在 PowerShell 里直接写 `[System.IO.Path]::ChangeExtension('a.txt', $null)` 因为 `$null` 被绑定器提前变成了 `''`，返回的是带尾巴点的 **`'a.'`**，连点文件 `ChangeExtension('.gitignore', $null)` 直接调用都得到 `'.'`（而反射传 null 得到 `''` 空字符串）！如果你的下游程序拿返回路径直接打开文件，`'a.'` 在 Windows 上会被 Win32 规范化成不带点的 `'a'`（或者触发奇怪的文件名行为），非常难查。在 PS 5.1 里想要真正移除扩展名，推荐用 `$P::GetFileNameWithoutExtension` 配合目录拼接，或者显式 `.TrimEnd('.')`（注意别把隐藏文件前导点误删），了解原理后用反射传真 null 也可以但没必要为了这点事日常写反射。

第三个场景是路径规范化与 PowerShell 当前目录错位。`GetFullPath` 在 .NET Framework 下会做几件很有年代感的事：把正斜杠 `/` 统一转成反斜杠 `\`（而 `Combine` 不会帮你规范化第一段里的正斜杠——实测 `Combine('a/b', 'c')` 返回的是 **`'a/b\c'`**，一半正斜杠一半反斜杠，`GetFullPath` 才会转成全 `\`）；消解掉中间的 `.` 和 `..`（`GetFullPath('C:\..\..\up.txt')` 会夹到盘根得到 `'C:\up.txt'`，不会越过盘根往上跑）；**剥掉文件名末尾的点和空格**（`GetFullPath('foo. ')` 结果以 `'foo'` 结尾，末尾点和空格都没了；`GetFullPath('foo.abc.')` 末尾那个点也被剥掉变成 `'foo.abc'`）；以及把 `~` 当成普通目录名处理——`GetFullPath('~\foo.txt')` 拼出来是「当前 .NET 工作目录下的 `~\foo.txt`」，绝不会变成 `C:\Users\你的名字\foo.txt`！在 PowerShell 里展开 `~` 要用 `$HOME` 变量或 `Resolve-Path` cmdlet。

另外 `$PWD` 与 `[Environment]::CurrentDirectory` 在 PowerShell 里并不总是同步：我们实测 `Push-Location Env:` 切到环境变量 provider 后，`$PWD.Path` 立刻变成 `'Env:\'`，而 `[Environment]::CurrentDirectory` 依然是切换前的磁盘目录（`CurrentDirectory same=True`），`GetFullPath('rel.txt')` 依然解析在磁盘目录下而不是 `Env:\` 下；`Pop-Location` 弹栈回文件系统后 `$PWD` 恢复而 `CurrentDirectory` 一直未变（连进程当前目录本身都没变）。所以调 `[System.IO.Path]::GetFullPath` 解析相对路径时，永远要确认你的基准目录真的是 `[Environment]::CurrentDirectory`——在 `Set-Location` 进了注册表 `HKLM:` 或环境变量 `Env:` provider 时，用户看到的提示符路径和 .NET 解析相对路径用的基准完全是两个地方！

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'

$script:order = New-Object System.Collections.Generic.List[string]
$script:results = @{}

function Add-Check {
    param([string]$Name, [scriptblock]$Body)
    try {
        $res = @(& $Body)
        $ok = ($res.Count -eq 1 -and [bool]$res[0])
    } catch {
        $ok = $false
    }
    $script:order.Add($Name)
    $script:results[$Name] = $ok
}

function Get-InnerFullName([scriptblock]$sb) {
    try {
        $null = & $sb
        return 'NO_ERROR'
    } catch {
        if ($null -ne $_.Exception.InnerException) {
            return $_.Exception.InnerException.GetType().FullName
        }
        return $_.Exception.GetType().FullName
    }
}

Add-Check 'invalid_filename_41_path_36_and_exact_codepoint_sets' {
    $f = [System.IO.Path]::GetInvalidFileNameChars()
    $p = [System.IO.Path]::GetInvalidPathChars()
    $expF = [int[]]((0..31) + @(34,42,47,58,60,62,63,92,124)) | Sort-Object
    $expP = [int[]]((0..31) + @(34,60,62,124)) | Sort-Object
    $fCodes = ($f | ForEach-Object { [int][char]$_ } | Sort-Object) -join ','
    $pCodes = ($p | ForEach-Object { [int][char]$_ } | Sort-Object) -join ','
    return ($f.Count -eq 41 -and $p.Count -eq 36 -and $fCodes -eq (($expF) -join ',') -and $pCodes -eq (($expP) -join ',') -and (($fCodes.Length) -gt ($pCodes.Length)))
}

Add-Check 'getextension_dotfile_trailing_dot_multidot_and_dir_dot_cases' {
    $e1 = [System.IO.Path]::GetExtension('.gitignore')
    $n1 = [System.IO.Path]::GetFileNameWithoutExtension('.gitignore')
    $e2 = [System.IO.Path]::GetExtension('archive.tar.gz')
    $n2 = [System.IO.Path]::GetFileNameWithoutExtension('archive.tar.gz')
    $e3 = [System.IO.Path]::GetExtension('foo.')
    $n3 = [System.IO.Path]::GetFileNameWithoutExtension('foo.')
    $e4 = [System.IO.Path]::GetExtension('C:\dir.with.dot\file')
    return ($e1 -eq '.gitignore' -and $n1 -eq '' -and $n1.Length -eq 0 -and $e2 -eq '.gz' -and $n2 -eq 'archive.tar' -and $e3 -eq '' -and $e3.Length -eq 0 -and $n3 -eq 'foo' -and $e4 -eq '')
}

Add-Check 'hasextension_and_changeextension_ps_null_binder_leaves_dot' {
    $h1 = [System.IO.Path]::HasExtension('foo.')
    $h2 = [System.IO.Path]::HasExtension('foo.txt')
    $h3 = [System.IO.Path]::HasExtension('.gitignore')
    $c1 = [System.IO.Path]::ChangeExtension('a.txt', '.md')
    $c2 = [System.IO.Path]::ChangeExtension('a.txt', 'md')
    $c3 = [System.IO.Path]::ChangeExtension('a.txt', $null)
    $c4 = [System.IO.Path]::ChangeExtension('a.txt', '')
    $c5 = [System.IO.Path]::ChangeExtension('noext', '')
    $c6 = [System.IO.Path]::ChangeExtension('.gitignore', '.txt')
    return ((-not $h1) -and $h2 -and $h3 -and $c1 -eq 'a.md' -and $c2 -eq 'a.md' -and $c3 -eq 'a.' -and $c4 -eq 'a.' -and $c5 -eq 'noext.' -and $c6 -eq '.txt')
}

Add-Check 'combine_rooted_second_argument_replaces_entire_first_even_backslash' {
    $r1 = [System.IO.Path]::Combine('C:\a\b', 'c\d')
    $r2 = [System.IO.Path]::Combine('C:\a\b', '\c')
    $r3 = [System.IO.Path]::Combine('C:\a\b', 'D:\c')
    $r4 = [System.IO.Path]::Combine('', 'b')
    $r5 = [System.IO.Path]::Combine('a', '')
    $r6 = [System.IO.Path]::Combine('C:\a\', '\b')
    return ($r1 -eq 'C:\a\b\c\d' -and $r2 -eq '\c' -and $r3 -eq 'D:\c' -and $r4 -eq 'b' -and $r5 -eq 'a' -and $r6 -eq '\b')
}

Add-Check 'combine_null_ps_binder_coerces_empty_vs_reflection_argumentnullexception' {
    $p1 = [System.IO.Path]::Combine('a', $null)
    $p2 = [System.IO.Path]::Combine([string]'a', [string]$null)
    $p3 = [System.IO.Path]::Combine([string[]]@('a', $null, 'b'))
    $mi = [System.IO.Path].GetMethod('Combine', [type[]]@([string], [string]))
    $inner = 'none'
    try { $null = $mi.Invoke($null, @('a', $null)) } catch { $inner = $_.Exception.InnerException.GetType().FullName }
    return ($p1 -eq 'a' -and $p2 -eq 'a' -and $p3 -eq 'a\b' -and $inner -eq 'System.ArgumentNullException')
}

Add-Check 'ispathrooted_drive_relative_and_slash_roots_and_missing_newer_methods' {
    $t1 = [System.IO.Path]::IsPathRooted('C:\foo')
    $t2 = [System.IO.Path]::IsPathRooted('/foo')
    $t3 = [System.IO.Path]::IsPathRooted('\foo')
    $t4 = [System.IO.Path]::IsPathRooted('C:foo')
    $t5 = [System.IO.Path]::IsPathRooted('\\server\share\x')
    $f1 = [System.IO.Path]::IsPathRooted('foo\bar')
    $hasFQ = $null -ne [System.IO.Path].GetMethod('IsPathFullyQualified')
    $hasEnds = $null -ne [System.IO.Path].GetMethod('EndsInDirectorySeparator', [type[]]@([string]))
    return ($t1 -and $t2 -and $t3 -and $t4 -and $t5 -and (-not $f1) -and (-not $hasFQ) -and (-not $hasEnds))
}

Add-Check 'getfullpath_dotdot_trailing_dot_space_forward_slash_and_tilde_literal' {
    $cwd = [Environment]::CurrentDirectory
    $p1 = [System.IO.Path]::GetFullPath('sub\..\file.txt')
    $p2 = [System.IO.Path]::GetFullPath('foo. ')
    $p3 = [System.IO.Path]::GetFullPath('foo.abc.')
    $p4 = [System.IO.Path]::GetFullPath('a/b/c.txt')
    $p5 = [System.IO.Path]::GetFullPath('~\foo.txt')
    return ($p1 -eq [System.IO.Path]::Combine($cwd, 'file.txt') -and $p2 -eq [System.IO.Path]::Combine($cwd, 'foo') -and $p3 -eq [System.IO.Path]::Combine($cwd, 'foo.abc') -and $p4 -eq [System.IO.Path]::Combine($cwd, 'a\b\c.txt') -and $p5 -eq [System.IO.Path]::Combine($cwd, '~\foo.txt'))
}

Add-Check 'getfullpath_quote_empty_whitespace_throw_inner_argumentexception' {
    $bad = 'a"b'
    $e1 = Get-InnerFullName { [System.IO.Path]::GetFullPath($bad) }
    $e2 = Get-InnerFullName { [System.IO.Path]::GetFullPath('') }
    $e3 = Get-InnerFullName { [System.IO.Path]::GetFullPath('   ') }
    return ($e1 -eq 'System.ArgumentException' -and $e2 -eq 'System.ArgumentException' -and $e3 -eq 'System.ArgumentException')
}

Add-Check 'getdirectoryname_root_returns_null_relative_empty_and_unc_root_exact' {
    $d1 = [System.IO.Path]::GetDirectoryName('C:\')
    $d2 = [System.IO.Path]::GetDirectoryName('relative.txt')
    $d3 = [System.IO.Path]::GetDirectoryName('C:\a\')
    $d4 = [System.IO.Path]::GetFileName('C:\a\')
    $rUnc = [System.IO.Path]::GetPathRoot('\\server\share\x')
    $dUnc = [System.IO.Path]::GetDirectoryName('\\server\share\x')
    return ($null -eq $d1 -and $null -ne $d2 -and $d2.Length -eq 0 -and $d3 -eq 'C:\a' -and $d4 -eq '' -and $rUnc -eq '\\server\share' -and $rUnc.Length -eq 14 -and $dUnc -eq '\\server\share')
}

Add-Check 'env_currentdirectory_vs_pwd_and_gettemppath_and_randomfilename_pure' {
    $cwdBefore = [Environment]::CurrentDirectory
    $locBefore = $PWD.Path
    Push-Location Env:
    try {
        $okEnv = ($PWD.Path -eq 'Env:\' -and [Environment]::CurrentDirectory -eq $cwdBefore -and [System.IO.Path]::GetFullPath('rel.txt') -eq [System.IO.Path]::Combine($cwdBefore, 'rel.txt'))
    } finally {
        Pop-Location
    }
    $tmpP = [System.IO.Path]::GetTempPath()
    $rf = [System.IO.Path]::GetRandomFileName()
    $rfExists = Test-Path -LiteralPath ([System.IO.Path]::Combine($tmpP, $rf))
    return ($okEnv -and ($PWD.Path -eq $locBefore) -and ([Environment]::CurrentDirectory -eq $cwdBefore) -and $tmpP.EndsWith('\') -and $rf.Length -eq 12 -and ($rf -match '^[a-z0-9]{8}\.[a-z0-9]{3}$') -and (-not $rfExists))
}

if ($script:order.Count -ne 10) { throw "Expected 10 checks, got $($script:order.Count)" }
foreach ($k in $script:order) {
    $v = if ($script:results[$k]) { 'true' } else { 'false' }
    Write-Output "$k=$v"
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
invalid_filename_41_path_36_and_exact_codepoint_sets=true
getextension_dotfile_trailing_dot_multidot_and_dir_dot_cases=true
hasextension_and_changeextension_ps_null_binder_leaves_dot=true
combine_rooted_second_argument_replaces_entire_first_even_backslash=true
combine_null_ps_binder_coerces_empty_vs_reflection_argumentnullexception=true
ispathrooted_drive_relative_and_slash_roots_and_missing_newer_methods=true
getfullpath_dotdot_trailing_dot_space_forward_slash_and_tilde_literal=true
getfullpath_quote_empty_whitespace_throw_inner_argumentexception=true
getdirectoryname_root_returns_null_relative_empty_and_unc_root_exact=true
env_currentdirectory_vs_pwd_and_gettemppath_and_randomfilename_pure=true
```

![PowerShell 调用 .NET Path 静态方法避坑：Combine 覆盖、$null 绑定强转、点文件扩展名与 CurrentDirectory 终端实测输出截图](/images/ps-dotnet-path-static-methods-edge-cases-output.png)

基础脚本 10 行全部 `=true`，按主题对照实测精确值：

- 两组无效字符集合精确码点：`invalid_filename_41_path_36_and_exact_codepoint_sets=true` 用精确码点数组断言：`GetInvalidFileNameChars()` 是 `0..31` 共 32 个控制字符加上 `34, 42, 47, 58, 60, 62, 63, 92, 124`（即 `"`、`*`、`/`、`:`、`<`、`>`、`?`、`\`、`|` 共 9 个，32+9=41）；`GetInvalidPathChars()` 是 `0..31` 加上 `34, 60, 62, 124`（`"`、`<`、`>`、`|`，32+4=36）。差集正好是 `42, 47, 58, 63, 92`（`*`、`/`、`:`、`?`、`\` 这 5 个文件系统分隔/通配/盘符专用字符）。注意**空格（码 32）和感叹号（码 33）都不在这两个无效字符集合里**——空格被 API 视为合法字符（虽然 Win32 层面对文件名末尾空格另有限制）。
- 扩展名与点文件边界：`getextension_dotfile_trailing_dot_multidot_and_dir_dot_cases=true` 与 `hasextension_and_changeextension_ps_null_binder_leaves_dot=true` 完整覆盖了 `.gitignore`（扩展名为 `.gitignore`、noext 为空串）、`archive.tar.gz`（`.gz` 和 `archive.tar`）、`foo.`（ext 是空串而非点、`noext` 是 `foo`、`HasExtension` 为 False）、目录名含点但文件名无点（`C:\dir.with.dot\file` 的扩展名为空——只看最后一个 `\` 之后的文件名部分找点）。`ChangeExtension` 只认最后一个点替换，不影响目录名里的点。
- Combine 根路径替换与 `$null` 分歧：`combine_rooted_second_argument_replaces_entire_first_even_backslash=true` 把 `'\c'` 得到 `'\c'`、`'D:\c'` 得到 `'D:\c'`、空首段和空尾段的保留行为全部固定。`combine_null_ps_binder_coerces_empty_vs_reflection_argumentnullexception=true` 对比直接调用 `Combine('a', $null)`（返回 `'a'`）、显式 `[string]$null` 转换（仍 `'a'`）、`string[]` 数组含 null 元素 `Combine([string[]]@('a', $null, 'b'))`（返回 `'a\b'`，null 元素按空段处理）与反射 Invoke 抛 `ArgumentNullException`——四者同场验证。
- 根路径判定与 `GetFullPath`：`ispathrooted_drive_relative_and_slash_roots_and_missing_newer_methods=true` 确认 `C:\foo`、`/foo`（正斜杠开头也算 rooted）、`\foo`、`C:foo`（盘符相对也算 rooted）、UNC 路径 5 种全 True，`foo\bar` False，且 PS 5.1 里 `IsPathFullyQualified` 和 `EndsInDirectorySeparator(string)` 两个较新 .NET 方法反射查询均为 `$null`（不存在）。`getfullpath_dotdot_trailing_dot_space_forward_slash_and_tilde_literal=true` 验证了相对 `..` 消解、剥尾点尾空格、斜杠转正以及 `~` 按普通目录名拼在 `CurrentDirectory` 下。`getfullpath_quote_empty_whitespace_throw_inner_argumentexception=true` 确认含双引号、空字符串 `''`、纯空格 `'   '` 三种输入全部抛外层 `MethodInvocationException`、内层 `System.ArgumentException`（本机 PS 5.1 纯空白路径也不被当作合法路径接受）。
- 目录名/根目录返回值 null 还是空串：`getdirectoryname_root_returns_null_relative_empty_and_unc_root_exact=true` 把容易混淆的「空字符串 vs `$null`」区分清楚——`GetDirectoryName('C:\')`（盘根没有父目录）返回真正的 **`$null`**；而 `GetDirectoryName('relative.txt')`（无目录前缀的相对文件名）返回**空字符串 `''`**（非 null，长度 0）；`GetFileName('C:\a\')`（以分隔符结尾没有文件名部分）返回 `''`。UNC 根 `GetPathRoot('\\server\share\x')` 精确是 `'\\server\share'`（长度 **14**，末尾**没有**反斜杠，这点和盘根 `'C:\'` 末尾带反斜杠不同！）。
- 环境目录与临时文件辅助：`env_currentdirectory_vs_pwd_and_gettemppath_and_randomfilename_pure=true` 验证了 `Env:` provider 下 `$PWD` 与 `CurrentDirectory` 分离、`Pop-Location` 恢复、`GetTempPath()` 以 `\` 结尾，以及 `GetRandomFileName()` 长度 **12**、符合 `^[a-z0-9]{8}\.[a-z0-9]{3}$` 8.3 小写字母数字命名格式且**不会在磁盘上真的创建文件**（`Test-Path` 为 False，纯随机名字生成器）。

## 常见报错与排查对照

下表把 PS 5.1 下调 .NET Path 静态方法时的常见意外结果与原因整理成排错表。遇到路径行为诡异时，先问自己：这是 PowerShell 绑定器/ Cmdlet 干的，还是 .NET `System.IO.Path` 本身的规则？

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| Combine 拼完路径连原来的盘符和前缀都没了 | 后续参数以 `\` 或 `/` 开头或带盘符，被 IsPathRooted 判为根路径触发整体替换 | 拼接用户子路径前先对子路径 `TrimStart('\', '/')`（或先检查 `IsPathRooted` 显式处理） |
| Remove 扩展名调用 ChangeExtension 传 `$null` 结果多出末尾点 `a.` | PowerShell 方法绑定器把 `$null` 强转成了 `''`（空字符串），触发保留分隔点的空串分支 | 改用 `GetFileNameWithoutExtension` 取主体或显式处理去掉末尾点；原生 null 只有绕过 PS 绑定器（如反射 Invoke）才会传入 |
| 解析相对路径得到的完整路径不在当前提示符目录下 | 当前 PowerShell 位置在非文件系统 provider（如 Env:、HKLM:），或 .NET CurrentDirectory 与 $PWD 不同步 | 解析前显式把基准目录写全（如 `Set-Location` 回文件系统路径，或基于 `$PWD.ProviderPath` 手动 `Combine`） |
| 想展开 `~\file.txt` 结果路径里出现了字面 `~` 文件夹 | `[System.IO.Path]::GetFullPath` 不认识 PowerShell 家目录别名 `~` | 用 `$HOME` 拼接（`Join-Path $HOME 'file.txt'`）或先用 PowerShell `Resolve-Path` / 提供程序路径转换 |
| 拿 `GetInvalidPathChars()` 过滤文件名，结果冒号和斜杠漏检了 | Path 集合本来就是为了允许路径分隔符与盘符冒号而设计的，比 FileName 集合少 5 个字符 | 校验单个文件/目录叶名必须用 `GetInvalidFileNameChars()`（41 个字符那组） |
| 判断路径是不是绝对完整路径用 `IsPathRooted` 判断 `C:foo` 通过了 | `IsPathRooted` 把盘符相对路径 `C:foo` 和当前盘根相对路径 `\foo` 都算作 rooted | 真正的「完全限定路径」要自己额外排除以盘符加冒号但后接非斜杠开头的形态（如 `^[A-Za-z]:(?![\\/])` 否定匹配，或检查 `GetFullPath` 规范化后的结果） |

## 进阶实测：斜杠混合、反射 null 对照、码点细节、8.3 随机名与重载签名

进阶脚本对基础部分中容易含糊的细节做了更深一层的精确验证，包括：混合分隔符保留行为、反射 `null` 与 PowerShell `$null` 的并排数值对照、无效路径字符集合中的具体允许项、`..` 在 UNC 共享根与盘根的夹取边界、随机文件名 20 连发唯一性验证、真实 `GetTempFileName` 创建空文件并在 finally 清理，以及 `Combine` 四个重载的参数类型签名。

这些测试除了 `GetTempFileName` 一项在系统临时目录短暂创建一个 0 字节文件并立即在 `finally` 中删除验证（连删除后 `Test-Path` 为 False 都断言在内）外，其余全部为零副作用的纯内存或纯元数据反射调用。

```powershell
$ErrorActionPreference = 'Stop'

$script:order = New-Object System.Collections.Generic.List[string]
$script:results = @{}

function Add-Check {
    param([string]$Name, [scriptblock]$Body)
    try {
        $res = @(& $Body)
        $ok = ($res.Count -eq 1 -and [bool]$res[0])
    } catch {
        $ok = $false
    }
    $script:order.Add($Name)
    $script:results[$Name] = $ok
}

Add-Check 'combine_preserves_forward_slash_in_first_part_and_3_4_arg_and_array_overloads' {
    $c1 = [System.IO.Path]::Combine('a/b', 'c')
    $c2 = [System.IO.Path]::Combine('a', 'b', 'c')
    $c3 = [System.IO.Path]::Combine('a', 'b', 'c', 'd')
    $c4 = [System.IO.Path]::Combine([string[]]@('a', 'b', 'c'))
    return ($c1 -eq 'a/b\c' -and $c2 -eq 'a\b\c' -and $c3 -eq 'a\b\c\d' -and $c4 -eq 'a\b\c')
}

Add-Check 'reflection_null_changeextension_removes_dot_cleanly_vs_ps_null_keeps_dot' {
    $miCE = [System.IO.Path].GetMethod('ChangeExtension', [type[]]@([string], [string]))
    $r1 = $miCE.Invoke($null, @('a.txt', $null))
    $r2 = $miCE.Invoke($null, @('a.b.c', $null))
    $p1 = [System.IO.Path]::ChangeExtension('a.txt', $null)
    $r3 = $miCE.Invoke($null, @('archive.tar.gz', '.zip'))
    return ($r1 -eq 'a' -and $r2 -eq 'a.b' -and $p1 -eq 'a.' -and $r3 -eq 'archive.tar.zip')
}

Add-Check 'double_dot_extension_and_dir_root_extension_empty_strings_not_null' {
    $e1 = [System.IO.Path]::GetExtension('foo..bar')
    $n1 = [System.IO.Path]::GetFileNameWithoutExtension('foo..bar')
    $er = [System.IO.Path]::GetExtension('C:\')
    $fnr = [System.IO.Path]::GetFileName('C:\')
    $rt = [System.IO.Path]::GetPathRoot('C:\')
    return ($e1 -eq '.bar' -and $n1 -eq 'foo.' -and $null -ne $er -and $er.Length -eq 0 -and $fnr -eq '' -and $rt -eq 'C:\')
}

Add-Check 'invalid_path_chars_allows_colon_star_slash_question_backslash_but_quote_lt_gt_pipe_forbidden' {
    $p = [System.IO.Path]::GetInvalidPathChars()
    $codes = @($p | ForEach-Object { [int][char]$_ })
    $hasAll5 = ($codes -contains 42) -or ($codes -contains 47) -or ($codes -contains 58) -or ($codes -contains 63) -or ($codes -contains 92)
    $bothQuoteLtGtPipe = ($codes -contains 34) -and ($codes -contains 60) -and ($codes -contains 62) -and ($codes -contains 124)
    $spaceNotIncluded = -not ($codes -contains 32)
    $bangNotIncluded = -not ($codes -contains 33)
    $ctrl31Included = $codes -contains 31
    return ((-not $hasAll5) -and $bothQuoteLtGtPipe -and $spaceNotIncluded -and $bangNotIncluded -and $ctrl31Included)
}

Add-Check 'getfullpath_unc_share_boundary_and_drive_root_clamps_dotdot' {
    $u = [System.IO.Path]::GetFullPath('\\server\share\dir\..\file.txt')
    $c = [System.IO.Path]::GetFullPath('C:\..\..\up.txt')
    $r1 = [System.IO.Path]::GetPathRoot('C:foo')
    $r2 = [System.IO.Path]::GetPathRoot('/foo')
    return ($u -eq '\\server\share\file.txt' -and $c -eq 'C:\up.txt' -and $r1 -eq 'C:' -and $r2 -eq '\')
}

Add-Check 'getrandomfilename_20_unique_8dot3_lowercase_alnum_and_no_file_created' {
    $tmpP = [System.IO.Path]::GetTempPath()
    $set = @{}
    $ok = $true
    for ($i = 0; $i -lt 20; $i++) {
        $n = [System.IO.Path]::GetRandomFileName()
        if ($set.ContainsKey($n)) { $ok = $false }
        $set[$n] = $true
        if ($n.Length -ne 12 -or $n -notmatch '^[a-z0-9]{8}\.[a-z0-9]{3}$') { $ok = $false }
        if (Test-Path -LiteralPath ([System.IO.Path]::Combine($tmpP, $n))) { $ok = $false }
    }
    return ($ok -and $set.Count -eq 20)
}

Add-Check 'gettempfilename_creates_zero_byte_tmp_file_and_removed_after_finally' {
    $tf = ''
    $insideOk = $false
    try {
        $tf = [System.IO.Path]::GetTempFileName()
        $item = Get-Item -LiteralPath $tf
        $expectedDir = [System.IO.Path]::GetTempPath().TrimEnd('\')
        $insideOk = ($item.Exists -and $item.Length -eq 0 -and $tf.EndsWith('.tmp') -and [System.IO.Path]::GetDirectoryName($tf) -eq $expectedDir)
    } finally {
        if ($tf -ne '') {
            Remove-Item -LiteralPath $tf -Force -ErrorAction SilentlyContinue
        }
    }
    $goneAfter = -not (Test-Path -LiteralPath $tf)
    return ($insideOk -and $goneAfter)
}

Add-Check 'combine_reflection_overloads_param_counts_1_2_3_4_and_string_array_signature' {
    $ms = @([System.IO.Path].GetMethods() | Where-Object { $_.Name -eq 'Combine' })
    $counts = @($ms | ForEach-Object { $_.GetParameters().Count } | Sort-Object -Unique)
    $okTypes = $true
    foreach ($m in $ms) {
        $ps = $m.GetParameters()
        if ($ps.Count -eq 1) {
            if ($ps[0].ParameterType.FullName -ne 'System.String[]') { $okTypes = $false }
        } else {
            foreach ($p in $ps) { if ($p.ParameterType.FullName -ne 'System.String') { $okTypes = $false } }
        }
    }
    return ($ms.Count -eq 4 -and (($counts -join ',') -eq '1,2,3,4') -and $okTypes)
}

Add-Check 'getdirectoryname_normalizes_forward_slash_and_ends_with_separator_variants' {
    $d1 = [System.IO.Path]::GetDirectoryName('a/b/c.txt')
    $d2 = [System.IO.Path]::GetDirectoryName('C:\a\b\')
    $fn1 = [System.IO.Path]::GetFileName('a/b/c.txt')
    $hasExtDot = [System.IO.Path]::HasExtension('dir.name\plain')
    $rootRel = [System.IO.Path]::GetPathRoot('relative.txt')
    return ($d1 -eq 'a\b' -and $d2 -eq 'C:\a\b' -and $fn1 -eq 'c.txt' -and (-not $hasExtDot) -and $null -ne $rootRel -and $rootRel -eq '')
}

Add-Check 'changeextension_replaces_only_last_extension_and_preserves_directory_dots' {
    $c1 = [System.IO.Path]::ChangeExtension('C:\dir.ext\a.b.txt', '.log')
    $c2 = [System.IO.Path]::ChangeExtension('dir.with.dot\file', '.md')
    $c3 = [System.IO.Path]::GetExtension('dir.with.dot\file.md')
    $c4 = [System.IO.Path]::ChangeExtension('.gitignore', $null)
    $miCE = [System.IO.Path].GetMethod('ChangeExtension', [type[]]@([string], [string]))
    $c5 = $miCE.Invoke($null, @('.gitignore', $null))
    return ($c1 -eq 'C:\dir.ext\a.b.log' -and $c2 -eq 'dir.with.dot\file.md' -and $c3 -eq '.md' -and $c4 -eq '.' -and $c5 -eq '')
}

if ($script:order.Count -ne 10) { throw "Expected 10 checks, got $($script:order.Count)" }
foreach ($k in $script:order) {
    $v = if ($script:results[$k]) { 'true' } else { 'false' }
    Write-Output "$k=$v"
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
combine_preserves_forward_slash_in_first_part_and_3_4_arg_and_array_overloads=true
reflection_null_changeextension_removes_dot_cleanly_vs_ps_null_keeps_dot=true
double_dot_extension_and_dir_root_extension_empty_strings_not_null=true
invalid_path_chars_allows_colon_star_slash_question_backslash_but_quote_lt_gt_pipe_forbidden=true
getfullpath_unc_share_boundary_and_drive_root_clamps_dotdot=true
getrandomfilename_20_unique_8dot3_lowercase_alnum_and_no_file_created=true
gettempfilename_creates_zero_byte_tmp_file_and_removed_after_finally=true
combine_reflection_overloads_param_counts_1_2_3_4_and_string_array_signature=true
getdirectoryname_normalizes_forward_slash_and_ends_with_separator_variants=true
changeextension_replaces_only_last_extension_and_preserves_directory_dots=true
```

进阶 10 条全部 `=true`，精确数值对照如下：

- `Combine` 与斜杠混合：`combine_preserves_forward_slash_in_first_part_and_3_4_arg_and_array_overloads=true` 验证 `Combine('a/b', 'c')` 精确得到 `'a/b\c'`（第一段的正斜杠原样保留，只在两段之间补 `\`），3 参数 `'a','b','c'` 得 `'a\b\c'`，4 参数 `'a','b','c','d'` 得 `'a\b\c\d'`，传 `[string[]]` 数组同样拼接正确。
- 反射 null 与 PS `$null` 并排对比：`reflection_null_changeextension_removes_dot_cleanly_vs_ps_null_keeps_dot=true` 用同一个 `ChangeExtension` 反射方法对象分别传 `'a.txt', $null` 得到干净的 **`'a'`**，传 `'a.b.c', $null` 得到 **`'a.b'`**，同时 PowerShell 直接调用 `ChangeExtension('a.txt', $null)` 得到 `'a.'`——用实测数字无可辩驳地证明了 `$null -> ''` 绑定强转发生在 PowerShell 调用层而不是 .NET 方法内部。
- 双点扩展名与目录根：`double_dot_extension_and_dir_root_extension_empty_strings_not_null=true` 确认 `'foo..bar'` 扩展名取最后一个点得 `'.bar'`，`GetFileNameWithoutExtension` 得 `'foo.'`（连第一个点也保留为文件名的一部分）；`GetExtension('C:\')` 返回长度 0 的 `''`（非 null）。`changeextension_replaces_only_last_extension_and_preserves_directory_dots=true` 还验证了一个有意思的边界：PS 下 `ChangeExtension('.gitignore', $null)` 得到 **`'.'`**（先把 `.gitignore` 的扩展名看成 `.gitignore` 去掉剩空前缀再加替换后的 `''` 或点），而反射传 null 时连点一起去掉得到 `''`。
- 无效字符允许项细节：`invalid_path_chars_allows_colon_star_slash_question_backslash_but_quote_lt_gt_pipe_forbidden=true` 断言 `GetInvalidPathChars()` 的码点集合里**不含** `42(*)`、`47(/)`、`58(:)`、`63(?)`、`92(\)` 中任何一个，但**含** `34(")`、`60(<)`、`62(>)`、`124(|)`；同时确认空格（32）、感叹号（33）不在集合里，而控制字符上界 **31** 在集合里。
- 根边界夹取与随机名/临时文件：`getfullpath_unc_share_boundary_and_drive_root_clamps_dotdot=true` 验证 `\\server\share\dir\..\file.txt` 规范化为 `\\server\share\file.txt`（保留 UNC 共享根），`C:\..\..\up.txt` 夹到盘根得 `C:\up.txt`，以及 `GetPathRoot('C:foo')` 是 `'C:'`、`GetPathRoot('/foo')` 是 `'\'`（正斜杠根转成 `'\'`）。`getrandomfilename_20_unique_8dot3_lowercase_alnum_and_no_file_created=true` 连取 20 个随机文件名全部互不重复、全为 8 小写字母数字+点+3 位格式且磁盘上均无对应文件。`gettempfilename_creates_zero_byte_tmp_file_and_removed_after_finally=true` 实测 `GetTempFileName()` 真建了一个 0 字节文件，以 `.tmp` 结尾、父目录等于 `GetTempPath()` 去掉末尾反斜杠，并在 `finally` 中删除后确认 `Test-Path` 为 False（磁盘零残留）。
- 反射重载与目录解析边界：`combine_reflection_overloads_param_counts_1_2_3_4_and_string_array_signature=true` 枚举所有名为 `Combine` 的静态方法，确认恰好 4 个重载，形参个数集合为 `1,2,3,4`：1 参数版本的形参类型是 `System.String[]`（即 C# `params string[]` 可变参数数组，对应在 PS 里传数组或单串时也可匹配），2/3/4 参数版本的每个形参类型都是 `System.String`。`getdirectoryname_normalizes_forward_slash_and_ends_with_separator_variants=true` 验证 `GetDirectoryName('a/b/c.txt')` 把正斜杠规范化成反斜杠返回 `'a\b'`；而路径末尾本身带目录分隔符时（`'C:\a\b\'`）`GetDirectoryName` 返回去掉末尾分隔符后的路径本身 `'C:\a\b'`（基础脚本里 `'C:\a\'` 同理得 `'C:\a'`）——所以 `GetDirectoryName` 不能简单理解成「对以 `\` 结尾的路径也往上退一级父目录」，有尾斜杠和没尾斜杠语义不同！

## 注意事项与适用边界

- 本文所有具体返回字符串、方法存在性（如无 `IsPathFullyQualified`、`EndsInDirectorySeparator`）与无效字符数量（41/36）均基于 Windows PowerShell 5.1 的 .NET Framework 实现实测；在 PowerShell 7（.NET 8/9）或 Linux/macOS 上，部分 API（`GetInvalidPathChars` 在 Unix 上只含 NUL 和 `/`，`GetFullPath` 不剥末尾点空格等）行为会有很大差异，跨平台脚本不要照搬 Windows 专属断言。
- PowerShell 把 `$null` 传给 `[string]` 形参时静默转成 `''` 是语言级方法绑定行为：这不仅影响 `Path.Combine`/`ChangeExtension`，也影响你自己定义的 `[string]$x` 参数函数或 .NET 方法调用；对不允许空字符串的 API 请在调用前显式 `if ($null -eq $x) { throw ... }` 自查。
- 判断文件是否已存在、路径是否可写或执行文件系统操作时，优先使用 PowerShell 原生命令（`Test-Path -LiteralPath`、`Join-Path`、`Resolve-Path`、`Get-Item`）而不是裸 .NET 路径字符串方法——.NET `Path` 类不懂 PowerShell 的 `-LiteralPath` 通配符豁免、PSDrive 映射和 `~` 展开语义。
- 处理用户可控输入路径拼接（尤其是解压归档、下载文件落盘、插件目录加载）时，不能只用 `Combine` 拼完就算完：要防止 `..\` 路径穿越逃出目标根目录，应在 `GetFullPath` 规范化后检查完整路径是否以预期根目录的完全限定前缀（带结尾分隔符）开头，防止 `C:\safe2` 误判为 `C:\safe` 前缀下的目录。
