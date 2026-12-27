---
title: PowerShell 5.1 FileInfo 快照缓存与属性位运算坑实测
slug: ps-fileinfo-refresh-cache-fileattributes-flags
summary: FileInfo 属性依赖 Refresh 刷新快照，位运算比较优先级高于位与，CopyTo 保留只读导致覆盖失败
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-09-26'
publishedAt: '2026-09-26'
tags:
- powershell
- dotnet
- fileinfo
- fileattributes
---

在 Windows PowerShell 5.1.26100.10248（.NET Framework 4.x）中，System.IO.FileInfo 不是每次读属性都实时访问磁盘的轻量包装，而是带快照缓存和特殊空值行为的对象模型，叠加 PowerShell 运算符优先级与路径解析规则后会产生一批具体坑点。

快照缓存上，磁盘不存在的路径也能 new 出 FileInfo 且 Exists 为 False，但读 Length 在 PowerShell 中拿到空值（反射直调 getter 才抛内层 FileNotFoundException），Attributes 整数变 -1，Mode 六位全亮成 darhsl，LastWriteTime 落在 1601 年。文件先读后由外部改写或删除，不调 Refresh 时 Length、LastWriteTime、Exists 都停旧值；Refresh 后 Exists 变 False、Length 变空、Attributes 为 -1，而 LastWriteTime 保留最后一次缓存值。本机 5.1 实测 IsReadOnly 存在且 setter 可写会同步缓存，但外部静态 SetAttributes 不会刷新已有实例，LinkTarget 成员在 5.1 不存在。

位标志与 Mode 上，Mode 是固定 6 字符（类型位、a 存档、r 只读、h 隐藏、s 系统、l 重解析点）：默认新建文件 Archive 为 32 显示 `-a----`，加只读为 33 显示 `-ar---`，Normal 为 128 单独存在反而显示六减号，Temporary 与 Offline 写进 Attributes 也不进 Mode。Normal 与 ReadOnly 合成 129 在枚举里 HasFlag 都为真，但写入 NTFS 会被归一化只剩 ReadOnly。最坑的是 PS 5.1 中 `-ne`、`-eq` 优先级高于 `-band`：写属性位与再加 `-ne 0` 会先比较出布尔真再和 1 做位与，返回的还是枚举而非布尔，多标志如 Hidden 或 System 会误判，必须加括号或用 HasFlag（注意 HasFlag 传 0 恒真、枚举无 None 名）。

路径与文件操作上，Set-Location 不改进程 CurrentDirectory，导致 `new FileInfo('rel.txt')` 的 FullName 按进程目录拼而 ToString 和 cmdlet 按 PS 当前位置解析原始相对串——同一对象可 Exists 为 False 而 Test-Path 为 True。命名拆分上 .gitignore 的 Extension 是自身而 BaseName 为空，末尾带点的 FullName 去点但 Name 保留。CopyTo 会把只读属性带到目标使后续 overwrite 覆盖也抛拒绝访问；MoveTo 在 5.1 只有单参重载、目标存在抛 IOException，成功后原实例 FullName 立即更新到新路径。

## 操作与核心参数

下面这段 PowerShell 5.1 代码在临时目录执行并在 finally 清理：依次输出外部改写前后同一实例 Length 的缓存差异、加只读后 Mode 与 IsReadOnly 变化、位与不加括号的误判对照、外部删除后 Refresh 前后的 Exists 与 Length 空值状态，以及 .gitignore 拆分与相对路径表现，所有输出都是可核对文本。

```powershell
$ErrorActionPreference = 'Stop'
$dir = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), [guid]::NewGuid().ToString('N'))
$null = [System.IO.Directory]::CreateDirectory($dir)
try {
    $p = Join-Path $dir 'data.txt'
    [System.IO.File]::WriteAllText($p, '0123456789')
    $fi = [System.IO.FileInfo]::new($p)
    Write-Output "initial: Exists=$($fi.Exists) Length=$($fi.Length) Mode=$($fi.Mode) Attr=$($fi.Attributes)"

    [System.IO.File]::WriteAllText($p, '0123456789012345678901234')
    Write-Output "before Refresh: Length=$($fi.Length) newObjLength=$(([System.IO.FileInfo]::new($p)).Length)"
    $fi.Refresh()
    Write-Output "after Refresh: Length=$($fi.Length)"

    $ro = [System.IO.FileAttributes]::ReadOnly
    $fi.Attributes = [System.IO.FileAttributes]([int]$fi.Attributes -bor [int]$ro)
    $fi.Refresh()
    Write-Output "with ReadOnly: Mode=$($fi.Mode) Attr=$($fi.Attributes) IsReadOnly=$($fi.IsReadOnly)"

    $hid = [System.IO.FileAttributes]::Hidden
    $ha = [System.IO.FileAttributes]([int]$hid -bor [int][System.IO.FileAttributes]::Archive)
    $badExpr = $ha -band $hid -ne 0
    $goodExpr = ($ha -band $hid) -ne 0
    Write-Output "band precedence: noParensBool=$([bool]$badExpr) withParens=$goodExpr hasFlag=$($ha.HasFlag($hid))"

    [System.IO.File]::SetAttributes($p, [System.IO.FileAttributes]::Normal)
    $cachedExists = $fi.Exists
    [System.IO.File]::Delete($p)
    Write-Output "after external delete before Refresh: Exists=$($fi.Exists)"
    $fi.Refresh()
    Write-Output "after Refresh: Exists=$($fi.Exists) LengthIsNull=$($null -eq $fi.Length)"

    $g = [System.IO.FileInfo]::new((Join-Path $dir '.gitignore'))
    Write-Output ".gitignore parts: Ext=$($g.Extension) BaseName=$($g.BaseName)"
    $rel = [System.IO.FileInfo]::new('rel_demo.txt')
    Write-Output "relative FileInfo: ToString=$($rel.ToString()) Exists=$($rel.Exists) HasFullName=$($rel.FullName.EndsWith('\rel_demo.txt'))"
} finally {
    if ([System.IO.Directory]::Exists($dir)) {
        foreach ($f in [System.IO.Directory]::GetFiles($dir)) {
            [System.IO.File]::SetAttributes($f, [System.IO.FileAttributes]::Normal)
        }
        [System.IO.Directory]::Delete($dir, $true)
    }
}
```

| PS 5.1 实测结果与注意事项 | 语义与调用约定 | PS 5.1 实测结果与注意事项 |
|---|---|---|
| new FileInfo(path) 构造器 | 按路径字符串创建 FileInfo 实例，构造本身不要求目标文件已存在 | 路径不存在也能构造成功，空字符串路径则抛内层为 ArgumentException 的异常 |
| Length / Exists / LastWriteTime | 读取文件大小、存在标志与最后写入时间，首次访问后缓存于实例内部 | 外部改写或删除后不 Refresh 仍返回旧值，不存在时 Length 返回空值 |
| FileInfo.Refresh() 无参刷新方法 | 重新查询底层文件系统并刷新该实例的快照缓存字段 | 删除后 Exists 变 False、Length 为空、Attributes 为 -1，LastWriteTime 保留旧缓存 |
| FileInfo.Mode 六位模式字符串 | 按固定六个位置给出类型、存档、只读、隐藏、系统与重解析点标志 | 满六位长度；Normal 显示全减号，目录为 d 开头，联接带末位字母 l |
| 位与运算加括号或调用 HasFlag 方法 | 先括号算位掩码再比较，或用 HasFlag 检查标志包含关系 | 不加括号时比较符优先于位与；HasFlag 传 0 恒为真且多掩码需全含 |
| CopyTo(dest, overwrite) | 把源文件复制到目标路径并返回指向目标的新 FileInfo 实例 | 保留源只读位使覆盖只读目标抛拒绝访问，缺目标目录抛目录未找到 |
| MoveTo(destFileName) | 同卷移动文件，.NET Framework 中只有单个字符串参数重载且返回空 | 目标已存在抛内层 IOException，成功后本实例 FullName 立即指向新路径 |
| Extension 与 BaseName | 取扩展名子串与不含最后扩展名的基名，BaseName 是脚本属性 | 点开头单段文件名 .gitignore 的 Extension 是自身、BaseName 为空字符串 |

## 清理脚本误报文件已删与覆盖失败排查

写 Windows 发布清理脚本时，先取一批 FileInfo 存进变量，再用外部进程或静态方法改写或删除文件，随后直接读 `$fi.Exists` 和 `$fi.Length` 统计剩余文件与释放空间——结果已删文件仍算存在、大小仍是旧值。把这些对象再交给 CopyTo 备份时，源只读属性被一起拷到目标，第二次即便传 overwrite 为真也覆盖不动只读目标而抛拒绝访问；最后清理临时目录时又因残留只读文件导致目录删除失败。

稳妥顺序是：构造 FileInfo 一律传绝对路径避免相对路径双轨解析；每次做删除判断前先 `$fi.Refresh()` 或独立 `Test-Path`；复制覆盖前若目标已存在先清掉只读属性再调带覆盖参数的 CopyTo；批量删临时目录的 finally 块先递归把文件属性清回 Normal 再删目录树，保证异常中断后不留删不掉的只读残骸。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::Combine([IO.Path]::GetTempPath(), [guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($root) | Out-Null
$initialLoc = Get-Location
function Invoke-Check {
param([scriptblock]$Action)
try {
$out = @(& $Action)
if ($out.Count -ne 1) { return $false }
return ([bool]$out[0])
} catch {
return $false
}
}
function Clear-TreeReadOnly {
param([string]$DirPath)
if ([IO.Directory]::Exists($DirPath)) {
foreach ($f in [IO.Directory]::GetFiles($DirPath, '*', [IO.SearchOption]::AllDirectories)) {
[IO.File]::SetAttributes($f, [IO.FileAttributes]::Normal)
}
foreach ($d in [IO.Directory]::GetDirectories($DirPath, '*', [IO.SearchOption]::AllDirectories)) {
try { [IO.File]::SetAttributes($d, [IO.FileAttributes]::Normal) } catch { }
}
}
}
function New-SubDir {
    param([string]$Name)
    $d = [IO.Path]::Combine($root, $Name)
    $null = [IO.Directory]::CreateDirectory($d)
    return $d
}
$ro = [IO.FileAttributes]::ReadOnly
$hid = [IO.FileAttributes]::Hidden
$arc = [IO.FileAttributes]::Archive
$nor = [IO.FileAttributes]::Normal
$checks = [ordered]@{}
$checks['basic_ctor_missing_snapshot_sentinels'] = {
$dir = New-SubDir 'c1'
$missing = Join-Path $dir 'never.txt'
$fm = [IO.FileInfo]::new($missing)
$emptyArgOk = $false
try { $null = [IO.FileInfo]::new('') } catch { $emptyArgOk = ($_.Exception.InnerException -is [System.ArgumentException]) }
( $fm.Exists -eq $false -and $null -eq $fm.Length -and [int]$fm.Attributes -eq -1 -and $fm.Mode -eq 'darhsl' -and $fm.LastWriteTime.Year -eq 1601 -and $fm.FullName -eq $missing -and [IO.Path]::GetFullPath($fm.DirectoryName) -eq [IO.Path]::GetFullPath($dir) -and $emptyArgOk
)
}
$checks['basic_cache_stale_until_refresh'] = {
$dir = New-SubDir 'c2'
$p = Join-Path $dir 'data.txt'
[IO.File]::WriteAllText($p, '0123456789')
$dt1 = [datetime]::new(2020, 1, 2, 3, 4, 5)
$dt2 = [datetime]::new(2022, 6, 7, 8, 9, 10)
[IO.File]::SetLastWriteTime($p, $dt1)
$fi = [IO.FileInfo]::new($p)
$l0 = $fi.Length
$t0 = $fi.LastWriteTime
[IO.File]::WriteAllText($p, '0123456789012345678901234')
[IO.File]::SetLastWriteTime($p, $dt2)
$lBefore = $fi.Length
$tBefore = $fi.LastWriteTime
$lNewObj = ([IO.FileInfo]::new($p)).Length
$fi.Refresh()
$lAfter = $fi.Length
$tAfter = $fi.LastWriteTime
($l0 -eq 10 -and $t0 -eq $dt1 -and $lBefore -eq 10 -and $tBefore -eq $dt1 -and $lNewObj -eq 25 -and $lAfter -eq 25 -and $tAfter -eq $dt2)
}
$checks['basic_exists_stale_and_delete_refresh'] = {
$dir = New-SubDir 'c3'
$p = Join-Path $dir 'del.txt'
[IO.File]::WriteAllText($p, '0123456789012345')
$fi = [IO.FileInfo]::new($p)
$l0 = $fi.Length
$lwt0 = $fi.LastWriteTime
[IO.File]::Delete($p)
$exBefore = $fi.Exists
$lenBefore = $fi.Length
$fi.Refresh()
$exAfter = $fi.Exists
$lenAfterNull = ($null -eq $fi.Length)
$attrAfter = [int]$fi.Attributes
$lwtSame = ($fi.LastWriteTime -eq $lwt0)
$reflectFnf = $false
try { $null = [IO.FileInfo].GetProperty('Length').GetValue($fi, $null) } catch { $reflectFnf = ($_.Exception.InnerException -is [IO.FileNotFoundException]) }
($l0 -eq 16 -and $exBefore -eq $true -and $lenBefore -eq 16 -and $exAfter -eq $false -and $lenAfterNull -and $attrAfter -eq -1 -and $lwtSame -and $reflectFnf)
}
$checks['basic_attributes_bits_and_mode_six'] = {
$dir = New-SubDir 'c4'
$p = Join-Path $dir 'attr.txt'
[IO.File]::WriteAllText($p, 'x')
$fa = [IO.FileInfo]::new($p)
$initOk = ([int]$fa.Attributes -eq 32 -and $fa.Mode -eq '-a----' -and $fa.Mode.Length -eq 6)
$fa.Attributes = [IO.FileAttributes]([int]$fa.Attributes -bor [int]$ro)
$fa.Refresh()
$roOk = ([int]$fa.Attributes -eq 33 -and $fa.Mode -eq '-ar---' -and $fa.Attributes.HasFlag($ro) -and -not $fa.Attributes.HasFlag($hid))
$fa.Attributes = [IO.FileAttributes]([int]$fa.Attributes -bor [int]$hid)
$fa.Refresh()
$hidOk = ($fa.Mode -eq '-arh--')
$fa.Attributes = $arc
$fa.Refresh()
$clrOk = ($fa.Mode -eq '-a----' -and -not $fa.Attributes.HasFlag($ro))
$fa.Attributes = $nor
$fa.Refresh()
$norOk = ($fa.Mode -eq '------' -and [int]$fa.Attributes -eq 128)
$combo = [IO.FileAttributes]([int]$nor -bor [int]$ro)
[IO.File]::SetAttributes($p, $combo)
$pAfter = [IO.FileInfo]::new($p)
$normComboOk = ([int]$combo -eq 129 -and $combo.HasFlag($nor) -and $combo.HasFlag($ro) -and $combo.ToString() -eq 'ReadOnly, Normal' -and [int]$pAfter.Attributes -eq 1 -and $pAfter.Mode -eq '--r---')
($initOk -and $roOk -and $hidOk -and $clrOk -and $norOk -and $normComboOk)
}
$checks['basic_band_precedence_and_hasflag'] = {
$attr = [IO.FileAttributes]([int]$hid -bor [int]$arc)
$bad = $attr -band [IO.FileAttributes]::Hidden -ne 0
$good = ($attr -band [IO.FileAttributes]::Hidden) -ne 0
$badTypeEnum = ($bad.GetType().FullName -eq 'System.IO.FileAttributes')
$badFalsy = ([int]$bad -eq 0 -and -not [bool]$bad)
$sys = [IO.FileAttributes]::System
$badEq = $sys -band [IO.FileAttributes]::System -eq [IO.FileAttributes]::System
$goodEq = ($sys -band [IO.FileAttributes]::System) -eq [IO.FileAttributes]::System
$names = [enum]::GetNames([IO.FileAttributes])
( $badTypeEnum -and $badFalsy -and ($good -is [bool]) -and $good -eq $true -and $attr.HasFlag($hid) -and ([int]$badEq -eq 0 -and -not [bool]$badEq -and $goodEq -eq $true) -and $arc.HasFlag([IO.FileAttributes]0) -eq $true -and ([IO.FileAttributes]0).ToString() -eq '0' -and $names.Count -eq 16 -and $names -contains 'Normal' -and $names -notcontains 'None'
)
}
$checks['basic_isreadonly_property_and_linktarget'] = {
$dir = New-SubDir 'c6'
$p = Join-Path $dir 'ro.txt'
[IO.File]::WriteAllText($p, 'abc')
$fi = [IO.FileInfo]::new($p)
$hasProp = ($null -ne $fi.PSObject.Properties['IsReadOnly'])
$initRo = $fi.IsReadOnly
[IO.File]::SetAttributes($p, $ro)
$staleRo = $fi.IsReadOnly
$fi.Refresh()
$freshRo = $fi.IsReadOnly
$fi.IsReadOnly = $false
$cleared = -not ([IO.FileInfo]::new($p)).IsReadOnly
$fi.IsReadOnly = $true
$setRo = $fi.IsReadOnly -and $fi.Attributes.HasFlag($ro) -and ([IO.FileInfo]::new($p)).IsReadOnly
$missSetOk = $false
$fm = [IO.FileInfo]::new((Join-Path $dir 'miss.txt'))
try { $fm.IsReadOnly = $true } catch { $missSetOk = ($_.Exception.InnerException -is [IO.FileNotFoundException]) }
$noLinkTarget = ($null -eq $fi.PSObject.Properties['LinkTarget'])
($hasProp -and $initRo -eq $false -and $staleRo -eq $false -and $freshRo -eq $true -and $cleared -and $setRo -and $missSetOk -and $noLinkTarget)
}
$checks['basic_extension_basename_edge_names'] = {
$dir = Join-Path $root 'c7'
$mk = { param($n) [IO.FileInfo]::new((Join-Path $dir $n)) }
$f1 = & $mk '.gitignore'
$f2 = & $mk 'README'
$f3 = & $mk 'archive.tar.gz'
$f4 = & $mk '.config.json'
$f5 = & $mk 'foo.'
$f6 = & $mk 'foo .bar'
( $f1.Extension -eq '.gitignore' -and $f1.BaseName -eq '' -and $f1.Name -eq '.gitignore' -and $f2.Extension -eq '' -and $f2.BaseName -eq 'README' -and $f3.Extension -eq '.gz' -and $f3.BaseName -eq 'archive.tar' -and $f4.Extension -eq '.json' -and $f4.BaseName -eq '.config' -and $f5.Extension -eq '' -and $f5.Name -eq 'foo.' -and $f5.BaseName -eq 'foo.' -and $f5.FullName.EndsWith('\foo') -and $f6.BaseName -eq 'foo ' -and $f6.Extension -eq '.bar' -and ($f1.PSObject.Properties['BaseName'].MemberType -eq 'ScriptProperty')
)
}
$checks['basic_readonly_remove_force_vs_plain'] = {
$dir = New-SubDir 'c8'
$p1 = Join-Path $dir 'p1.txt'
[IO.File]::WriteAllText($p1, 'one')
[IO.File]::SetAttributes($p1, $ro)
$plainFailed = $false
$fqidOk = $false
try { Remove-Item -LiteralPath $p1 } catch { $plainFailed = $true; $fqidOk = $_.FullyQualifiedErrorId.StartsWith('RemoveFileSystemItemUnAuthorizedAccess') }
$stillThere = [IO.File]::Exists($p1)
Remove-Item -LiteralPath $p1 -Force
$forceGone = -not [IO.File]::Exists($p1)
$p2 = Join-Path $dir 'p2.txt'
[IO.File]::WriteAllText($p2, 'two')
[IO.File]::SetAttributes($p2, $ro)
$ioDelOk = $false
try { [IO.File]::Delete($p2) } catch { $ioDelOk = ($_.Exception.InnerException -is [System.UnauthorizedAccessException]) }
$stillThere2 = [IO.File]::Exists($p2)
$fi2 = [IO.FileInfo]::new($p2)
$fi2.IsReadOnly = $false
[IO.File]::Delete($p2)
$fi2.Refresh()
$goneAfter = ($fi2.Exists -eq $false)
($plainFailed -and $fqidOk -and $stillThere -and $forceGone -and $ioDelOk -and $stillThere2 -and $goneAfter)
}
$checks['basic_copyto_overwrite_and_readonly'] = {
$dir = Join-Path $root 'c9'
$sub1 = Join-Path $dir 'sub1'
$null = [IO.Directory]::CreateDirectory($sub1)
$src = Join-Path $dir 'src.txt'
[IO.File]::WriteAllText($src, 'payload-123')
[IO.File]::SetAttributes($src, $ro)
$srcFi = [IO.FileInfo]::new($src)
$dst1 = Join-Path $sub1 'dst.txt'
$ret = $srcFi.CopyTo($dst1)
$retTypeOk = ($ret.GetType().FullName -eq 'System.IO.FileInfo')
$roCopied = ($ret.Exists -and $ret.Length -eq 11 -and $ret.Attributes.HasFlag($ro) -and $ret.Mode -eq '-ar---')
$noOverIo = $false
try { $null = $srcFi.CopyTo($dst1) } catch { $noOverIo = ($_.Exception.InnerException -is [IO.IOException]) }
$overRoFail = $false
try { $null = $srcFi.CopyTo($dst1, $true) } catch { $overRoFail = ($_.Exception.InnerException -is [System.UnauthorizedAccessException]) }
[IO.File]::SetAttributes($dst1, $nor)
$ret2 = $srcFi.CopyTo($dst1, $true)
$afterClearOverOk = ($ret2.Length -eq 11 -and $ret2.Exists)
$overloads = @($srcFi.CopyTo.OverloadDefinitions).Count -eq 2
($retTypeOk -and $roCopied -and $noOverIo -and $overRoFail -and $afterClearOverOk -and $overloads)
}
$checks['basic_moveto_updates_fullname_and_pos'] = {
$dir = Join-Path $root 'c10'
$s1 = Join-Path $dir 's1'
$s2 = Join-Path $dir 's2'
$null = [IO.Directory]::CreateDirectory($s1)
$null = [IO.Directory]::CreateDirectory($s2)
$src = Join-Path $s1 'old_name.txt'
[IO.File]::WriteAllText($src, 'move-me-123')
$dst = Join-Path $s2 'new_name.log'
$fi = [IO.FileInfo]::new($src)
$mvRet = $fi.MoveTo($dst)
$voidOk = ($null -eq $mvRet)
$fullUpdated = ($fi.FullName -eq [IO.Path]::GetFullPath($dst))
$metaOk = ($fi.Exists -eq $true -and $fi.Name -eq 'new_name.log' -and $fi.Extension -eq '.log' -and $fi.Length -eq 11)
$diskOk = (-not [IO.File]::Exists($src) -and [IO.File]::Exists($dst))
$ovCount = (@($fi.MoveTo.OverloadDefinitions).Count -eq 1)
$src2 = Join-Path $s1 'second.txt'
[IO.File]::WriteAllText($src2, 'other')
$fi2 = [IO.FileInfo]::new($src2)
$existFail = $false
try { $fi2.MoveTo($dst) } catch { $existFail = ($_.Exception.InnerException -is [IO.IOException]) }
($voidOk -and $fullUpdated -and $metaOk -and $diskOk -and $ovCount -and $existFail -and [IO.File]::Exists($src2))
}
try {
$results = @()
foreach ($key in $checks.Keys) {
$ok = Invoke-Check $checks[$key]
$results += [PSCustomObject]@{ Key = $key; Ok = $ok }
}
$allOk = ($results.Count -eq 10) -and (($results | Where-Object { -not $_.Ok }).Count -eq 0)
Set-Location -LiteralPath $initialLoc
if (-not $allOk) {
$failed = ($results | Where-Object { -not $_.Ok } | ForEach-Object { $_.Key }) -join ','
[Console]::Error.WriteLine('failed: ' + $failed)
exit 1
}
$sbOut = New-Object System.Text.StringBuilder
foreach ($r in $results) { $null = $sbOut.Append($r.Key + '=true' + "`n") }
[Console]::Out.Write($sbOut.ToString())
} finally {
Set-Location -LiteralPath $initialLoc
Clear-TreeReadOnly $root
if ([IO.Directory]::Exists($root)) {
[IO.Directory]::Delete($root, $true)
}
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
basic_ctor_missing_snapshot_sentinels=true
basic_cache_stale_until_refresh=true
basic_exists_stale_and_delete_refresh=true
basic_attributes_bits_and_mode_six=true
basic_band_precedence_and_hasflag=true
basic_isreadonly_property_and_linktarget=true
basic_extension_basename_edge_names=true
basic_readonly_remove_force_vs_plain=true
basic_copyto_overwrite_and_readonly=true
basic_moveto_updates_fullname_and_pos=true
```

![PowerShell 5.1 FileInfo 快照缓存与属性位运算坑实测 终端实测输出截图](/images/ps-fileinfo-refresh-cache-fileattributes-flags-output.png)

第一段聚焦不存在路径与快照缓存。`basic_ctor_missing_snapshot_sentinels=true` 验证不存在路径能正常构造且 Exists 为 False、Length 返回空值、Attributes 整数为 `-1`、Mode 为全亮的 `'darhsl'`、LastWriteTime 年份为 1601；空字符串构造抛内层 ArgumentException。`basic_cache_stale_until_refresh=true` 先读 10 字节文件建立缓存，外部改写为 25 字节后未 Refresh 的 Length 和时间戳都保持旧值，新构造对象立即读到 25，Refresh 后原实例 Length 和时间同步更新。`basic_exists_stale_and_delete_refresh=true` 验证外部 Delete 后未 Refresh 时 Exists 仍 True、Length 仍 16；Refresh 后 Exists 变 False、Length 为空、Attributes 为 `-1`，而 LastWriteTime 仍等于缓存的旧时间戳；反射调 Length getter 抛内层 FileNotFoundException，说明 PowerShell 属性适配层把文件不存在情况转成了空值返回。

第二段核对属性位、Mode 与运算符优先级。`basic_attributes_bits_and_mode_six=true` 确认默认 Archive（32、Mode `-a----`）经位或加只读后变 33 和 `-ar---`，再加 Hidden 变 `-arh--`，直接赋 Archive 会清掉只读和隐藏位，赋 Normal（128）后 Mode 为六减号 `'------'`；Normal 与 ReadOnly 合成的枚举 129 字符串为 `'ReadOnly, Normal'` 且 HasFlag 两者皆真，但 SetAttributes 写盘后只剩 ReadOnly（整数 1、Mode `'--r---'`）。`basic_band_precedence_and_hasflag=true` 实测优先级陷阱：Hidden 加 Archive 属性写不加括号的位与再 `-ne 0`，得到的是 `System.IO.FileAttributes` 枚举值 0、布尔转值为 False（`-ne` 先算成布尔真转 1 再参与位与），括号版返回类型确认为 `[bool]` 且值为 True；System 标志的不加括号 `-eq` 比较同样得到枚举 0 而括号版为 True。脚本还验证枚举 0 字符串为 `'0'`、HasFlag(0) 恒真、GetNames 共 16 项含 Normal 无 None。

第三段看 IsReadOnly、命名拆分与删除只读文件。`basic_isreadonly_property_and_linktarget=true` 实测本机 5.1 `IsReadOnly` 属性存在：外部改只读后未 Refresh 读实例属性仍旧值，Refresh 后同步，赋该属性 True 或 False 直接改磁盘属性，对不存在文件赋它抛内层 FileNotFoundException，且 `LinkTarget` 成员不存在。`basic_extension_basename_edge_names=true` 确认 `.gitignore` 的 Extension 是 `.gitignore`、BaseName 为空串，README 扩展名为空、BaseName 为自身，`archive.tar.gz` 扩展名 `.gz`、BaseName 为 `archive.tar`，`.config.json` 扩展名 `.json`、BaseName `.config`，`foo.` 扩展名为空但 FullName 末尾去点而 Name 和 BaseName 保留点，`foo .bar` 的 BaseName 保留空格，且 BaseName 成员类型为 ScriptProperty。`basic_readonly_remove_force_vs_plain=true` 验证只读文件 Remove-Item 不加 `-Force` 报错（ErrorId 以 `RemoveFileSystemItemUnAuthorizedAccess` 开头）文件仍在、加 `-Force` 删成功；`[IO.File]::Delete` 直删只读抛内层 UnauthorizedAccessException，清只读后再删并 Refresh 后实例 Exists 变 False。

第四段讲复制与移动差异。`basic_copyto_overwrite_and_readonly=true` 显示 RO 源文件 `CopyTo` 返回目标类型的新 FileInfo 且把只读位一起拷到目标（Mode `-ar---`），因此不带覆盖调用抛内层 IOException，传 overwrite 为 True 也抛内层 UnauthorizedAccessException（只读目标不能被直接覆盖）；把目标改回 Normal 后覆盖 CopyTo 成功，CopyTo 重载确认为 2 个。`basic_moveto_updates_fullname_and_pos=true` 验证 MoveTo 返回空、仅 1 个重载，但成功后原实例 FullName、Name、Extension、Exists 立即更新到新位置无需手动 Refresh，旧路径消失新路径在；移动到已存在目标抛内层 IOException 且源文件保留。

## 常见报错与排查对照

下表把 PowerShell 5.1 中 FileInfo 属性缓存、FileAttributes 位运算、只读删除和复制移动时最常见的报错与静默错误汇总成三列对照，给出具体触发条件与修复动作，适合直接放进运维清理脚本评审清单。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| Length 读到旧值或删除后仍非零 | FileInfo 首次读取后缓存快照，外部改写或删除不会自动触发重读 | 读大小和存在状态前先调用 Refresh()，或每次新建 FileInfo 实例 |
| 删除后读 Attributes 位判断全部命中 | 不存在文件 Refresh 后 Attributes 变为 -1，所有二进制位都被视为置位 | 位运算判断前先检查 Exists，不要把 -1 当成普通标志集合参与 HasFlag |
| 只读隐藏位表达式算出来是 0 或类型不对 | 未给位与加括号导致 -ne/-eq 先执行，把枚举与布尔值 1 或 0 做位与 | 写成括号包住的位与再比较，或直接用 HasFlag 并避免传入 0 |
| Remove-Item 报 RemoveFileSystemItemUnAuthorizedAccess | 目标带只读属性时 Remove-Item 默认拒绝删除 | 确认确实要删后加 -Force，或先清只读属性再删除 |
| CopyTo overwrite 仍报 UnauthorizedAccessException | 第一次拷贝继承了源只读属性，目标只读导致后续覆盖失败 | 覆盖前先把目标 Attributes 设回 Normal 或删除旧目标文件 |
| MoveTo 报内层 IOException 目标已存在 | .NET Framework 的 FileInfo.MoveTo 只有一个参数且不支持覆盖已有文件 | 先判断目标存在并自行处理旧文件后再 MoveTo，或改用 CopyTo 加删除源 |
| Get-Content 读到的内容与 fi.Exists 矛盾 | 相对 FileInfo 的 FullName 按进程目录算而 cmdlet 按 PS 当前位置解析 | 构造 FileInfo 统一使用绝对路径，避免混用 Set-Location 与相对路径 |

## 相对路径双轨解析与目录联接属性进阶

进阶脚本进一步验证相对路径在 .NET 进程目录与 PowerShell 位置之间的双轨解析、六种模式字符中目录联接第 6 位字母 l 与 Temporary 等不进 Mode 的标志、DirectoryInfo 删除缓存、CopyTo/MoveTo 缺目录时的内层异常优先级、枚举 HasFlag 多标志掩码与 Normal 互斥规则、LastWriteTime 赋值对缓存的影响、CopyTo 返回对象独立的快照以及 HasFlag 位运算返回类型，全部在 5.1 实跑断言通过。

```powershell
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::Combine([IO.Path]::GetTempPath(), [guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($root) | Out-Null
$initialLoc = Get-Location
function Invoke-Check {
param([scriptblock]$Action)
try {
$out = @(& $Action)
if ($out.Count -ne 1) { return $false }
return ([bool]$out[0])
} catch {
return $false
}
}
function Clear-TreeReadOnly {
param([string]$DirPath)
if ([IO.Directory]::Exists($DirPath)) {
foreach ($f in [IO.Directory]::GetFiles($DirPath, '*', [IO.SearchOption]::AllDirectories)) {
try { [IO.File]::SetAttributes($f, [IO.FileAttributes]::Normal) } catch { }
}
foreach ($d in [IO.Directory]::GetDirectories($DirPath, '*', [IO.SearchOption]::AllDirectories)) {
try { [IO.File]::SetAttributes($d, [IO.FileAttributes]::Normal) } catch { }
}
}
}
function New-SubDir {
    param([string]$Name)
    $d = [IO.Path]::Combine($root, $Name)
    $null = [IO.Directory]::CreateDirectory($d)
    return $d
}
$ro = [IO.FileAttributes]::ReadOnly
$hid = [IO.FileAttributes]::Hidden
$arc = [IO.FileAttributes]::Archive
$nor = [IO.FileAttributes]::Normal
$sys = [IO.FileAttributes]::System
$checks = [ordered]@{}
$checks['adv_relpath_fullname_vs_ps_providers'] = {
$sub = Join-Path $root 'relbase'
$null = [IO.Directory]::CreateDirectory($sub)
[IO.File]::WriteAllText((Join-Path $sub 'rel.txt'), 'rel-content-42')
$oldLoc = Get-Location
$procBefore = [Environment]::CurrentDirectory
try {
Set-Location -LiteralPath $sub
$procAfter = [Environment]::CurrentDirectory
$relFi = [IO.FileInfo]::new('rel.txt')
$psItem = Get-Item -LiteralPath 'rel.txt'
$tp = Test-Path -LiteralPath $relFi
$gcRaw = (Get-Content -Raw $relFi).Trim()
$gcLit = (Get-Content -Raw -LiteralPath $relFi).Trim()
$toStrOk = ($relFi.ToString() -eq 'rel.txt' -and [string]$relFi -eq 'rel.txt')
$fullExpected = [IO.Path]::Combine($procAfter, 'rel.txt')
( $procBefore -eq $procAfter -and $relFi.FullName -eq $fullExpected -and $relFi.FullName -ne (Join-Path $sub 'rel.txt') -and $relFi.Exists -eq $false -and $psItem.FullName -eq (Join-Path $sub 'rel.txt') -and $tp -eq $true -and $gcRaw -eq 'rel-content-42' -and $gcLit -eq 'rel-content-42' -and $toStrOk
)
} finally {
Set-Location -LiteralPath $oldLoc
}
}
$checks['adv_relpath_param_binding_and_tostring'] = {
$sub = Join-Path $root 'relbind'
$null = [IO.Directory]::CreateDirectory($sub)
$absPath = Join-Path $sub 'abs.txt'
[IO.File]::WriteAllText($absPath, 'bind-ok')
$oldLoc = Get-Location
try {
Set-Location -LiteralPath $sub
$relFi = [IO.FileInfo]::new('abs.txt')
$absFi = [IO.FileInfo]::new($absPath)
$bindFn = { param([string]$Path) $Path }
$boundRel = & $bindFn $relFi
$boundAbs = & $bindFn $absFi
$itemFromFi = (Get-Item -LiteralPath $relFi).FullName
Set-Location -LiteralPath $root
$gcAbs = (Get-Content -Raw $absFi).Trim()
$relFiExistsStillFalse = ($relFi.Exists -eq $false)
( $boundRel -eq 'abs.txt' -and $boundAbs -eq $absFi.FullName -and $itemFromFi -eq $absPath -and $gcAbs -eq 'bind-ok' -and $relFiExistsStillFalse
)
} finally {
Set-Location -LiteralPath $oldLoc
}
}
$checks['adv_mode_junction_and_temporary_flags'] = {
$dir = New-SubDir 'modes'
$psys = Join-Path $dir 'sys.txt'
[IO.File]::WriteAllText($psys, 'x')
[IO.File]::SetAttributes($psys, [IO.FileAttributes]([int]$arc -bor [int]$sys))
$mSys = ([IO.FileInfo]::new($psys)).Mode
[IO.File]::SetAttributes($psys, [IO.FileAttributes]([int]$arc -bor [int][IO.FileAttributes]::Temporary -bor [int][IO.FileAttributes]::Offline))
$tmpFi = [IO.FileInfo]::new($psys)
$tmpModeUnchanged = ($tmpFi.Mode -eq '-a----' -and $tmpFi.Attributes.HasFlag([IO.FileAttributes]::Temporary) -and $tmpFi.Attributes.HasFlag([IO.FileAttributes]::Offline))
[IO.File]::SetAttributes($psys, [IO.FileAttributes]([int]$arc -bor [int]$ro -bor [int]$hid -bor [int]$sys))
$allMode = ([IO.FileInfo]::new($psys)).Mode
[IO.File]::SetAttributes($psys, $nor)
$targetDir = Join-Path $dir 'target_dir'
$null = [IO.Directory]::CreateDirectory($targetDir)
$junc = Join-Path $dir 'junc_dir'
$null = New-Item -ItemType Junction -Path $junc -Target $targetDir
try {
$dj = [IO.DirectoryInfo]::new($junc)
$jOk = ( $dj.Mode -eq 'd----l' -and $dj.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint) -and $dj.Attributes.HasFlag([IO.FileAttributes]::Directory) -and ($dj.LinkType.ToString() -eq 'Junction') -and ($null -eq $dj.PSObject.Properties['LinkTarget'])
)
[IO.Directory]::Delete($junc)
$targetSurvives = [IO.Directory]::Exists($targetDir)
$noJuncAfter = -not [IO.Directory]::Exists($junc)
($mSys -eq '-a--s-' -and $tmpModeUnchanged -and $allMode -eq '-arhs-' -and $jOk -and $targetSurvives -and $noJuncAfter)
} finally {
if ([IO.Directory]::Exists($junc)) {
try { [IO.Directory]::Delete($junc) } catch { }
}
}
}
$checks['adv_directoryinfo_cache_and_refresh'] = {
$d = Join-Path $root 'dircache'
$null = [IO.Directory]::CreateDirectory($d)
[IO.File]::WriteAllText((Join-Path $d 'child.txt'), 'x')
$di = [IO.DirectoryInfo]::new($d)
$ex0 = $di.Exists
$m0 = $di.Mode
$int0 = [int]$di.Attributes
[IO.Directory]::Delete($d, $true)
$exBefore = $di.Exists
$di.Refresh()
$exAfter = $di.Exists
$intAfter = [int]$di.Attributes
$mAfter = $di.Mode
$rootFull = $di.Root.FullName
( $ex0 -eq $true -and $m0 -eq 'd-----' -and $int0 -eq 16 -and $exBefore -eq $true -and $exAfter -eq $false -and $intAfter -eq -1 -and $mAfter -eq 'darhsl' -and $rootFull.EndsWith('\')
)
}
$checks['adv_copyto_moveto_missing_target_dirs'] = {
$dir = New-SubDir 'errdirs'
$src = Join-Path $dir 's.txt'
[IO.File]::WriteAllText($src, 'data')
$srcFi = [IO.FileInfo]::new($src)
$noDirDst = Join-Path $dir 'no_dir\a.txt'
$copyDstMiss = $false
try { $null = $srcFi.CopyTo($noDirDst) } catch { $copyDstMiss = ($_.Exception.InnerException -is [IO.DirectoryNotFoundException]) }
$moveDstMiss = $false
try { $srcFi.MoveTo($noDirDst) } catch { $moveDstMiss = ($_.Exception.InnerException -is [IO.DirectoryNotFoundException]) }
$missSrc = Join-Path $dir 'no_src.txt'
$missFi = [IO.FileInfo]::new($missSrc)
$copySrcMiss = $false
try { $null = $missFi.CopyTo((Join-Path $dir 'out.txt')) } catch { $copySrcMiss = ($_.Exception.InnerException -is [IO.FileNotFoundException]) }
$copyMissBoth = $false
try { $null = $missFi.CopyTo($noDirDst) } catch { $copyMissBoth = ($_.Exception.InnerException -is [IO.FileNotFoundException]) }
($copyDstMiss -and $moveDstMiss -and $copySrcMiss -and $copyMissBoth -and $srcFi.Exists -and -not [IO.File]::Exists($noDirDst))
}
$checks['adv_normal_enum_combinations_and_parse'] = {
$parsed = [enum]::Parse([IO.FileAttributes], 'ReadOnly, Archive')
$dir = New-SubDir 'enumfile'
$p = Join-Path $dir 'e.txt'
[IO.File]::WriteAllText($p, 'x')
$fi = [IO.FileInfo]::new($p)
$fi.Attributes = [IO.FileAttributes]33
$fi.Refresh()
$m1 = $fi.Attributes.HasFlag([IO.FileAttributes]([int]$ro -bor [int]$hid))
$fi.Attributes = [IO.FileAttributes]35
$fi.Refresh()
$m2 = $fi.Attributes.HasFlag([IO.FileAttributes]([int]$ro -bor [int]$hid))
$fi.Attributes = $nor
$fi.Refresh()
$norClearedAll = ($fi.Mode -eq '------' -and -not $fi.Attributes.HasFlag($arc) -and -not $fi.Attributes.HasFlag($ro) -and [int]$fi.Attributes -eq 128)
( ([int]$parsed -eq 33 -and $parsed.ToString() -eq 'ReadOnly, Archive') -and $m1 -eq $false -and $m2 -eq $true -and $norClearedAll -and [enum]::IsDefined([IO.FileAttributes], 3) -eq $false -and [enum]::IsDefined([IO.FileAttributes], 16) -eq $true -and ([IO.FileAttributes]16).ToString() -eq 'Directory'
)
}
$checks['adv_lastwritetime_setter_and_utc_kinds'] = {
$dir = New-SubDir 'lwt'
$p = Join-Path $dir 't.txt'
[IO.File]::WriteAllText($p, '0123456789012345')
$fi = [IO.FileInfo]::new($p)
$len0 = $fi.Length
$dt = [datetime]::new(2021, 3, 4, 5, 6, 7)
$fi.LastWriteTime = $dt
$cachedNow = $fi.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss')
$freshNow = [IO.FileInfo]::new($p).LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss')
$utcMatch = ($fi.LastWriteTime.ToUniversalTime() -eq $fi.LastWriteTimeUtc)
($len0 -eq 16 -and $cachedNow -eq '2021-03-04 05:06:07' -and $freshNow -eq '2021-03-04 05:06:07' -and $fi.LastWriteTime.Kind -eq 'Local' -and $fi.LastWriteTimeUtc.Kind -eq 'Utc' -and $utcMatch)
}
$checks['adv_copy_result_snapshot_independence'] = {
$dir = New-SubDir 'copycache'
$src = Join-Path $dir 'src.txt'
[IO.File]::WriteAllText($src, '123456')
$srcFi = [IO.FileInfo]::new($src)
$dst = Join-Path $dir 'dst.txt'
$ret = $srcFi.CopyTo($dst)
$lenFirst = $ret.Length
[IO.File]::WriteAllText($dst, '123456789012')
$lenStale = $ret.Length
$srcLenUnchanged = ($srcFi.Length -eq 6)
$ret.Refresh()
$lenRefreshed = $ret.Length
$srcNameSame = ($srcFi.Name -eq 'src.txt')
($lenFirst -eq 6 -and $lenStale -eq 6 -and $srcLenUnchanged -and $lenRefreshed -eq 12 -and $srcNameSame -and $ret.FullName -eq [IO.Path]::GetFullPath($dst))
}
$checks['adv_filename_dot_paths_and_fullname_norm'] = {
$dir = Join-Path $root 'norm'
$sub = Join-Path $dir 'sub'
$null = [IO.Directory]::CreateDirectory($sub)
$p = Join-Path $sub 'a.b.c.txt'
$fi = [IO.FileInfo]::new($p)
$dPart = $fi.Directory
$f1 = [IO.FileInfo]::new((Join-Path $dir 'foo'))
$f2 = [IO.FileInfo]::new((Join-Path $dir 'foo.'))
$relDot = [IO.FileInfo]::new('.')
( $fi.Name -eq 'a.b.c.txt' -and $fi.Extension -eq '.txt' -and $fi.BaseName -eq 'a.b.c' -and $fi.DirectoryName -eq $sub -and $dPart.FullName -eq $sub -and $dPart.Name -eq 'sub' -and $fi.FullName -eq (Join-Path $fi.DirectoryName $fi.Name) -and $f1.FullName -eq $f2.FullName -and $f1.Name -eq 'foo' -and $f2.Name -eq 'foo.' -and $relDot.FullName -eq [Environment]::CurrentDirectory
)
}
$checks['adv_bitwise_operator_return_types_and_modes'] = {
$b1 = [int]($arc -band $ro)
$b2 = $arc -band $ro
$b3 = [int]($arc -bor $ro)
$notRo = (-bnot $ro) -band $arc
$fiTest = $arc.HasFlag($ro)
$cmpParent = (($arc -bor $ro) -ne 0) -is [bool]
( $b1 -eq 0 -and $b3 -eq 33 -and $b2.GetType().FullName -eq 'System.IO.FileAttributes' -and [int]$notRo -eq 32 -and $fiTest -eq $false -and $cmpParent -and $arc.ToString() -eq 'Archive' -and ([IO.FileAttributes]39).ToString() -eq 'ReadOnly, Hidden, System, Archive'
)
}
try {
$results = @()
foreach ($key in $checks.Keys) {
$ok = Invoke-Check $checks[$key]
$results += [PSCustomObject]@{ Key = $key; Ok = $ok }
}
$allOk = ($results.Count -eq 10) -and (($results | Where-Object { -not $_.Ok }).Count -eq 0)
Set-Location -LiteralPath $initialLoc
if (-not $allOk) {
$failed = ($results | Where-Object { -not $_.Ok } | ForEach-Object { $_.Key }) -join ','
[Console]::Error.WriteLine('failed: ' + $failed)
exit 1
}
$sbOut = New-Object System.Text.StringBuilder
foreach ($r in $results) { $null = $sbOut.Append($r.Key + '=true' + "`n") }
[Console]::Out.Write($sbOut.ToString())
} finally {
Set-Location -LiteralPath $initialLoc
Clear-TreeReadOnly $root
if ([IO.Directory]::Exists($root)) {
[IO.Directory]::Delete($root, $true)
}
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_relpath_fullname_vs_ps_providers=true
adv_relpath_param_binding_and_tostring=true
adv_mode_junction_and_temporary_flags=true
adv_directoryinfo_cache_and_refresh=true
adv_copyto_moveto_missing_target_dirs=true
adv_normal_enum_combinations_and_parse=true
adv_lastwritetime_setter_and_utc_kinds=true
adv_copy_result_snapshot_independence=true
adv_filename_dot_paths_and_fullname_norm=true
adv_bitwise_operator_return_types_and_modes=true
```

第一组验证路径双轨解析与 Mode 细节。`adv_relpath_fullname_vs_ps_providers=true` 在 Set-Location 到子目录后确认进程 CurrentDirectory 未变，`new FileInfo('rel.txt')` 的 FullName 按进程目录拼所以 `relFi.Exists` 为 False，但 `Test-Path -LiteralPath` 为 True、两种 `Get-Content` 都读到子目录里的 `'rel-content-42'`，而 ToString 和字符串强转仍是 `'rel.txt'`。`adv_relpath_param_binding_and_tostring=true` 进一步确认 `[string]` 参数绑定得到的也是原始短路径字符串，随后 `Get-Item -LiteralPath` 解析出的 FullName 在 PS 当前目录下，而绝对路径 FileInfo 切目录后读内容不受影响且相对实例 Exists 保持 False。`adv_mode_junction_and_temporary_flags=true` 用真实 Junction 验证 Mode 第 6 位字母 l：模式 `'d----l'`、含 ReparsePoint 与 Directory、LinkType 为 `Junction`、LinkTarget 成员不存在；同时确认 System 加 Archive 得 `'-a--s-'`，Temporary 与 Offline 写盘后 HasFlag 为真但 Mode 仍 `'-a----'`，四标志齐加得 `'-arhs-'`，用 Directory.Delete 删联接后目标目录完好。

第二组看目录缓存、异常优先级与枚举掩码。`adv_directoryinfo_cache_and_refresh=true` 证明 DirectoryInfo 同样缓存：外部删目录后不 Refresh 仍 Exists 为 True，Refresh 后变 False 且 Attributes 整数为 `-1`、Mode 为 `'darhsl'`，初始空目录 Attributes 为 16 Mode `'d-----'`。`adv_copyto_moveto_missing_target_dirs=true` 测清缺目录异常：源在而目标目录不存在时 CopyTo 与 MoveTo 内层都是 `DirectoryNotFoundException`，源缺失时 CopyTo 内层是 `FileNotFoundException`；当源与目标目录都缺失时 CopyTo 优先报源缺失的 `FileNotFoundException`。`adv_normal_enum_combinations_and_parse=true` 验证 Parse `'ReadOnly, Archive'` 得 33 且字符串顺序稳定，值 33 对掩码 3 的 HasFlag 为 False 而值 35 为 True（多掩码要全部包含），赋 Normal 清掉其它位，IsDefined 对复合值 3 为 False、对命名值 16 为 True 且 16 字符串为 `'Directory'`。

第三组看时间戳 setter、拷贝快照与路径规范化。`adv_lastwritetime_setter_and_utc_kinds=true` 表明给 LastWriteTime 赋值后实例缓存立即更新无需 Refresh（新对象读值一致），Kind 分别为 Local 和 Utc 且互转后相等。`adv_copy_result_snapshot_independence=true` 显示 CopyTo 返回对象有独立快照：外部把目标从 6 字节改到 12 字节后返回对象 Length 仍 6、源 Length 不变，Refresh 后才变 12。`adv_filename_dot_paths_and_fullname_norm=true` 验证 `a.b.c.txt` 扩展名 `.txt`、BaseName `'a.b.c'`、DirectoryName 与 Directory.FullName 一致，而 `'foo'` 与 `'foo.'` 的 FullName 相等但 Name 不同，传 `'.'` 的 FullName 等于进程 CurrentDirectory——用 FullName 做字典键会把带尾点的两个不同写法合并。

第四组收尾核对位运算类型。`adv_bitwise_operator_return_types_and_modes=true` 确认 PS 5.1 枚举 `-band` 与 `-bor` 返回 FileAttributes 类型而非整数（取反再位与后转 int 为 32），HasFlag 查不含位为 False，括号版比较结果为布尔类型，数值 39 的 ToString 固定输出 `'ReadOnly, Hidden, System, Archive'`。综合这些边界，写 5.1 文件同步脚本应固定使用绝对路径、判断前 Refresh、位判断加括号或 HasFlag、覆盖与删目录前清只读。

## 注意事项与适用边界

- 本文结论均在 PS 5.1.26100.10248（.NET Framework）实测，PS 7 在属性适配与 LinkTarget 上有差异，跨版本复用脚本前需重测。
- 实例 IsReadOnly setter 会同步缓存，外部 SetAttributes 不会；混用不同写入通道后必须先 Refresh 再读 Exists 或 Length。
- 临时目录清理前必须先递归清除所有文件的只读属性再删除，否则 CopyTo 带过来的只读目标会让 Directory.Delete 失败；如果联接目录没被提前删掉，遍历时也要避免误穿透联接清目标目录内容。
- DirectoryInfo 同样遵循快照缓存与 -1 属性哨兵规则，对不存在的目录 Refresh 后 Mode 也显示全标志的 darhsl；判断路径类型或有效性时请优先看 Exists 或直接用 Test-Path 做独立确认。
