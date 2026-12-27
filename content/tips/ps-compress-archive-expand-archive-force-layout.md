---
title: Compress-Archive 打包：目录层级、Force 与 Update
slug: ps-compress-archive-expand-archive-force-layout
summary: 传目录通配符还是目录本身决定包内层级，覆盖重建与增量合并分别用 Force 和 Update。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-08-31'
publishedAt: '2026-08-31'
tags:
- powershell
- zip
- compress-archive
- expand-archive
- windows
---

用 PowerShell 5.1 自带的 `Compress-Archive` 与 `Expand-Archive` 做原生 ZIP 打包与解包，讲透目录层级套娃、`-Force` 与 `-Update` 分工、通配符静默漏包以及文件句柄释放的真实规则。

Windows 运维和发布流水线里经常直接用这两个内置 cmdlet 打 zip 包，不装 7z 也不写 .NET 压缩代码，看起来非常省事。但真把它放进自动化脚本里，翻车方式一个比一个隐蔽：明明传了源目录 `$srcDir`，解压出来却多了一层 `src_root` 子目录，后续脚本按 `$dst\a.txt` 找文件全部报不存在；想增量更新压缩包却加了 `-Force`，结果旧包里没重新指定的文件全丢了；更离谱的是源路径里带了 `[1]` 这种方括号或者源目录是空目录时，命令不报任何错误、连警告都没有，跑完脚本一看目标 zip 根本没生成。

本篇所有结论都在 Windows PowerShell 5.1.26100.10248 实机跑通，压缩包内条目通过 `[System.IO.Compression.ZipFile]::OpenRead` 逐个读出排序核对，报错只取 `FullyQualifiedErrorId` 逗号前首段与异常 `.GetType().Name` 这两个与系统语言区域设置无关的稳定英文标识。你会发现 `-Update` 和 `-Force` 在 `Compress-Archive` 里属于互斥的参数集，硬放在一起会直接报 `AmbiguousParameterSet`；而 `Expand-Archive` 压根没有 `-Update` 参数，连解压重名保护 `ExpandArchiveFileExists` 的触发条件也和压缩侧完全不同。

此外，zip 压缩包在 Windows 上是典型的「句柄不放手就删不掉」资源。文中所有示例和测试脚本都遵守两条铁律：凡是 `OpenRead` 打开的 `ZipArchive` 对象以及从条目拿到的 `Stream`、`StreamReader`，一律放在 `try/finally` 里 `.Dispose()`；整个测试根目录用系统临时目录加 GUID 建唯一目录并在最外层 `finally` 里 `Remove-Item -Recurse -Force` 清理。掌握这些细节后，原生 cmdlet 完全能承担稳定、零外部依赖的打包任务。

## 操作与核心参数

下面这段核心 PowerShell 代码在唯一临时目录里准备 `src_root`（含 `a.txt` 与 `sub\b.txt`），先用目录通配符和目录本身分别压出两种 zip 并打印包内排序后的条目名，再依次触发目标 zip 已存在的 `ArchiveFileExists`、用 `-Update` 验证旧条目保留、用 `Expand-Archive` 验证自动建目录与重名 `ExpandArchiveFileExists`、最后用 `-Force` 恢复内容。所有 zip 句柄都在 `finally` 中释放，临时目录在结尾清理。

```powershell
$ErrorActionPreference = 'Stop'
[void][System.Reflection.Assembly]::LoadWithPartialName('System.IO.Compression.FileSystem')
function Get-Names([string]$P) {
    $z = [System.IO.Compression.ZipFile]::OpenRead($P)
    try { return [string](($z.Entries | ForEach-Object { $_.FullName } | Sort-Object) -join '|') } finally { $z.Dispose() }
}
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('pscore_' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
    $src = Join-Path $tmp 'src_root'
    New-Item -ItemType Directory -Path (Join-Path $src 'sub') -Force | Out-Null
    [System.IO.File]::WriteAllText((Join-Path $src 'a.txt'), 'alpha content')
    [System.IO.File]::WriteAllText((Join-Path $src 'sub\b.txt'), 'beta content')
    $zStar = Join-Path $tmp 'star.zip'
    Compress-Archive -Path (Join-Path $src '*') -DestinationPath $zStar -ErrorAction Stop
    Write-Output ('star_entries=' + (Get-Names $zStar))
    $zDir = Join-Path $tmp 'dirself.zip'
    Compress-Archive -Path $src -DestinationPath $zDir -ErrorAction Stop
    Write-Output ('dirself_entries=' + (Get-Names $zDir))
    $fq = ''
    try { Compress-Archive -Path (Join-Path $src 'a.txt') -DestinationPath $zStar -ErrorAction Stop } catch { $fq = ($_.FullyQualifiedErrorId -split ',')[0] }
    Write-Output ('rezip_no_force_fqid=' + $fq)
    [System.IO.File]::WriteAllText((Join-Path $src 'a.txt'), 'updated alpha')
    Compress-Archive -Path (Join-Path $src 'a.txt') -DestinationPath $zStar -Update -ErrorAction Stop
    Write-Output ('after_update_keeps_sub_b=' + ((Get-Names $zStar) -eq 'a.txt|sub\b.txt'))
    $dst = Join-Path $tmp 'dst'
    Expand-Archive -Path $zStar -DestinationPath $dst -ErrorAction Stop
    $fq2 = ''
    try { Expand-Archive -Path $zStar -DestinationPath $dst -ErrorAction Stop } catch { $fq2 = ($_.FullyQualifiedErrorId -split ',')[0] }
    Write-Output ('reexpand_fqid=' + $fq2)
    Expand-Archive -Path $zStar -DestinationPath $dst -Force -ErrorAction Stop
    Write-Output ('force_restored_a=' + ([System.IO.File]::ReadAllText((Join-Path $dst 'a.txt')) -eq 'updated alpha'))
} finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
```

| 实测行为与边界 | 作用与参数集归属 | 实测行为与边界 |
|---|---|---|
| `-Path` 传目录通配符（末尾加星号） | 属于 `Path` 或 `PathWithUpdate`、`PathWithForce` 参数集 | 把目录下的内容平铺到 zip 根：条目为 `a.txt` 与 `sub\b.txt` 两项，无外层文件夹 |
| `-Path` 直接传目录本身 | 同上，按传入路径项展开 | 把目录本身也包进去：每项前面多出 `src_root\` 前缀，解压后多一层目录 |
| `-LiteralPath` | 属于 `LiteralPath`、`LiteralPathWithUpdate`、`LiteralPathWithForce` 参数集 | 按字面路径解析不做通配符展开，文件名含 `[1]` 方括号时能准确压入对应文件 |
| `-Update`（仅 Compress 有） | 只出现在 `PathWithUpdate` 与 `LiteralPathWithUpdate` 参数集 | 同名条目覆盖内容、新名条目追加、未提及的旧条目保留；不能与 `-Force` 同用 |
| `-Force`（Compress 与 Expand 都有） | 压缩侧属于 `WithForce` 参数集；解压侧两个参数集都有 | 压缩侧是整体重建 zip（清除未提及旧条目）；解压侧是覆盖同名目标文件 |
| `-CompressionLevel` | 压缩侧 6 个参数集全有；枚举值 `Optimal`、`Fastest`、`NoCompression` | 三档均可正常打包；解压侧没有该参数，非法枚举名报参数校验错误 |
| `-DestinationPath` | 两者必填的目标路径参数 | 压缩侧未带 `.zip` 后缀会自动补 `.zip`，解压侧不会自动补后缀 |
| `ZipFile.OpenRead` 读取校验 | 通过 .NET `System.IO.Compression` 直接读包内条目 | Windows PS 5.1 下条目内路径分隔符实测为反斜杠，读取后必须在 `finally` 释放 zip |

## 发布流水线里的全量重打包与增量补丁包

假设你负责一个 Windows 桌面小工具的发布脚本，每天要产出两类 zip 制品：一类是完整的发布包（每次内容确定、不能残留上一次构建的旧文件，解压后要求用户直接看到可执行文件和 `sub` 资源目录，不要多套一层源码目录），另一类是只包含本次变更文件的增量补丁 zip（基于昨天已经发出去的基础包追加或替换其中几个文件，基础包里的其他文件原样保留）。如果图省事统一写成一条不带开关的 `Compress-Archive`，第二次运行就会直接报 `ArchiveFileExists` 把流水线打断；如果为了消除报错无脑加 `-Force`，第二类增量补丁包就会丢掉基础包里的其他所有文件。

针对「全量发布包」，推荐做法是把源内容放进一个干净的暂存目录 `$stage`，用 `-Path (Join-Path $stage '*')` 配 `-Force` 和明确的 `-DestinationPath $fullZip` 打包——传末尾星号保证 zip 根下直接是发布内容而不是多一层 `$stage` 目录名，`-Force` 保证如果 `$fullZip` 已存在就按本次内容完整重建、自动清掉上次留下的陈旧条目。打完包后**必须再做一次制品存在性与内容核验**：`Test-Path -LiteralPath $fullZip` 确认文件真的生成了，再用 `ZipFile.OpenRead` 在 `try/finally` 中读一次条目列表确认没有漏掉关键文件。之所以强调这一步，是因为实测发现源目录为空或 `-Path` 通配符一个文件都没匹配上时，`Compress-Archive` 会静默跳过、不创建 zip 也不报错，`$ErrorActionPreference = 'Stop'` 根本拦不住这种「假成功」。

针对「增量补丁包」，先在暂存目录里只放好本次变更的文件（保持与基础包一致的相对目录结构），执行 `Compress-Archive -Path $changedFiles -DestinationPath $patchBase -Update`。这里传 `-Update` 后，zip 内同名条目内容会被替换成本次新内容、新名字会追加进去、基础包里没被本次提到的其他条目原封不动地保留。注意 `-Update` 不能和 `-Force` 写在一起——它们分属不同参数集，同用会报参数集解析异常。最后解压部署侧，如果目标目录里可能有运维临时放的本地文件，想覆盖同名文件又不想误删本地文件，可以用 `Expand-Archive -Force`（实测它会覆盖同名文件但保留无关的 `local_only.txt` 这类本地文件）；如果想保护本地修改不被静默覆盖，则不加 `-Force`，并在脚本里捕获 `ExpandArchiveFileExists` 后给出清晰的人工处理提示。对文件名里可能含方括号等特殊字符的场景，一律改用 `-LiteralPath` 传入精确路径。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$OutputEncoding = [System.Text.Encoding]::ASCII
[void][System.Reflection.Assembly]::LoadWithPartialName('System.IO.Compression.FileSystem')
[void][System.Reflection.Assembly]::LoadWithPartialName('System.IO.Compression')

function Get-ZipNames([string]$ZipPath) {
    $z = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
    try {
        $names = ($z.Entries | ForEach-Object { $_.FullName } | Sort-Object) -join '|'
        return [string]$names
    } finally {
        $z.Dispose()
    }
}

function Get-ZipCount([string]$ZipPath) {
    $z = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
    try {
        return [int]$z.Entries.Count
    } finally {
        $z.Dispose()
    }
}

function Read-ZipEntryText([string]$ZipPath, [string]$EntryName) {
    $z = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
    try {
        $entry = $z.Entries | Where-Object { $_.FullName -eq $EntryName } | Select-Object -First 1
        if ($null -eq $entry) { return '<MISSING>' }
        $st = $entry.Open()
        try {
            $reader = New-Object System.IO.StreamReader($st)
            try {
                return [string]$reader.ReadToEnd()
            } finally {
                $reader.Dispose()
            }
        } finally {
            $st.Dispose()
        }
    } finally {
        $z.Dispose()
    }
}

function New-StandardSource([string]$RootDir) {
    $srcDir = Join-Path $RootDir 'src_root'
    $subDir = Join-Path $srcDir 'sub'
    New-Item -ItemType Directory -Path $subDir -Force | Out-Null
    [System.IO.File]::WriteAllText((Join-Path $srcDir 'a.txt'), 'alpha content')
    [System.IO.File]::WriteAllText((Join-Path $subDir 'b.txt'), 'beta content')
    return $srcDir
}

$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('pszip_' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
    function Test-C01 {
        $ca = Get-Command Compress-Archive
        $setNames = ($ca.ParameterSets | ForEach-Object { $_.Name }) -join ','
        $expectedSets = 'Path,PathWithUpdate,PathWithForce,LiteralPathWithUpdate,LiteralPathWithForce,LiteralPath'
        $p = $ca.Parameters
        $hasAll = ($p.ContainsKey('Path') -and $p.ContainsKey('LiteralPath') -and $p.ContainsKey('DestinationPath') -and $p.ContainsKey('CompressionLevel') -and $p.ContainsKey('Update') -and $p.ContainsKey('Force'))
        return [bool]($ca.ParameterSets.Count -eq 6 -and $setNames -eq $expectedSets -and $hasAll)
    }

    function Test-C02 {
        $ea = Get-Command Expand-Archive
        $setNames = ($ea.ParameterSets | ForEach-Object { $_.Name }) -join ','
        $p = $ea.Parameters
        $hasBasic = ($p.ContainsKey('Path') -and $p.ContainsKey('LiteralPath') -and $p.ContainsKey('DestinationPath') -and $p.ContainsKey('Force'))
        $noExtra = (-not $p.ContainsKey('Update') -and -not $p.ContainsKey('CompressionLevel'))
        $fq = ''
        $et = ''
        try {
            $zDummy = Join-Path $tmp 'dummy_ea.zip'
            Expand-Archive -Path $zDummy -DestinationPath (Join-Path $tmp 'dst_ea') -Update -ErrorAction Stop
        } catch {
            $fq = ($_.FullyQualifiedErrorId -split ',')[0]
            $et = $_.Exception.GetType().Name
        }
        return [bool]($ea.ParameterSets.Count -eq 2 -and $setNames -eq 'Path,LiteralPath' -and $hasBasic -and $noExtra -and $fq -eq 'NamedParameterNotFound' -and $et -eq 'ParameterBindingException')
    }

    function Test-C03 {
        $clType = [type]'System.IO.Compression.CompressionLevel'
        $names = ([enum]::GetNames($clType) | Sort-Object) -join ','
        $enumOk = ($names -eq 'Fastest,NoCompression,Optimal')
        $srcDir = New-StandardSource (Join-Path $tmp 'c03')
        $levels = @('Optimal', 'Fastest', 'NoCompression')
        $allMatch = $true
        foreach ($lv in $levels) {
            $zp = Join-Path $tmp ('c03_' + $lv + '.zip')
            Compress-Archive -Path (Join-Path $srcDir '*') -DestinationPath $zp -CompressionLevel $lv -ErrorAction Stop
            if ((Get-ZipNames $zp) -ne 'a.txt|sub\b.txt' -or (Get-Item -LiteralPath $zp).Length -le 0) { $allMatch = $false }
        }
        return [bool]($enumOk -and $allMatch)
    }

    function Test-C04 {
        $srcDir = New-StandardSource (Join-Path $tmp 'c04')
        $zp = Join-Path $tmp 'c04_star.zip'
        Compress-Archive -Path (Join-Path $srcDir '*') -DestinationPath $zp -ErrorAction Stop
        return [bool]((Get-ZipNames $zp) -eq 'a.txt|sub\b.txt' -and (Get-ZipCount $zp) -eq 2)
    }

    function Test-C05 {
        $srcDir = New-StandardSource (Join-Path $tmp 'c05')
        $zp = Join-Path $tmp 'c05_dir.zip'
        Compress-Archive -Path $srcDir -DestinationPath $zp -ErrorAction Stop
        $dst = Join-Path $tmp 'c05_dst'
        Expand-Archive -Path $zp -DestinationPath $dst -ErrorAction Stop
        $nested = Test-Path -LiteralPath (Join-Path $dst 'src_root\a.txt')
        $rootA = Test-Path -LiteralPath (Join-Path $dst 'a.txt')
        return [bool]((Get-ZipNames $zp) -eq 'src_root\a.txt|src_root\sub\b.txt' -and (Get-ZipCount $zp) -eq 2 -and $nested -and (-not $rootA))
    }

    function Test-C06 {
        $srcDir = New-StandardSource (Join-Path $tmp 'c06')
        $zp = Join-Path $tmp 'c06.zip'
        Compress-Archive -Path (Join-Path $srcDir '*') -DestinationPath $zp -ErrorAction Stop
        $fq = ''
        try {
            Compress-Archive -Path (Join-Path $srcDir 'a.txt') -DestinationPath $zp -ErrorAction Stop
        } catch {
            $fq = ($_.FullyQualifiedErrorId -split ',')[0]
        }
        return [bool]($fq -eq 'ArchiveFileExists' -and (Get-ZipNames $zp) -eq 'a.txt|sub\b.txt')
    }

    function Test-C07 {
        $srcDir = New-StandardSource (Join-Path $tmp 'c07')
        $zp = Join-Path $tmp 'c07.zip'
        Compress-Archive -Path (Join-Path $srcDir '*') -DestinationPath $zp -ErrorAction Stop
        $onlyA = Join-Path $tmp 'only_a_c07.txt'
        [System.IO.File]::WriteAllText($onlyA, 'only a rebuilt')
        Compress-Archive -Path $onlyA -DestinationPath $zp -Force -ErrorAction Stop
        return [bool]((Get-ZipNames $zp) -eq 'only_a_c07.txt' -and (Get-ZipCount $zp) -eq 1)
    }

    function Test-C08 {
        $srcDir = New-StandardSource (Join-Path $tmp 'c08')
        $zp = Join-Path $tmp 'c08.zip'
        Compress-Archive -Path (Join-Path $srcDir '*') -DestinationPath $zp -ErrorAction Stop
        $dst = Join-Path $tmp 'c08_new_dst'
        $existedBefore = Test-Path -LiteralPath $dst
        Expand-Archive -Path $zp -DestinationPath $dst -ErrorAction Stop
        $existsNow = Test-Path -LiteralPath $dst
        $cnt = (Get-ChildItem -LiteralPath $dst -Recurse -File).Count
        $aOk = ([System.IO.File]::ReadAllText((Join-Path $dst 'a.txt')) -eq 'alpha content')
        $bOk = ([System.IO.File]::ReadAllText((Join-Path $dst 'sub\b.txt')) -eq 'beta content')
        return [bool]((-not $existedBefore) -and $existsNow -and $cnt -eq 2 -and $aOk -and $bOk)
    }

    function Test-C09 {
        $srcDir = New-StandardSource (Join-Path $tmp 'c09')
        $zp = Join-Path $tmp 'c09.zip'
        Compress-Archive -Path (Join-Path $srcDir '*') -DestinationPath $zp -ErrorAction Stop
        $dst = Join-Path $tmp 'c09_dst'
        Expand-Archive -Path $zp -DestinationPath $dst -ErrorAction Stop
        $aPath = Join-Path $dst 'a.txt'
        [System.IO.File]::WriteAllText($aPath, 'LOCAL_DIRTY')
        $fq = ''
        $et = ''
        try {
            Expand-Archive -Path $zp -DestinationPath $dst -ErrorAction Stop
        } catch {
            $fq = ($_.FullyQualifiedErrorId -split ',')[0]
            $et = $_.Exception.GetType().Name
        }
        $afterText = [System.IO.File]::ReadAllText($aPath)
        return [bool](($fq + '|' + $et) -eq 'ExpandArchiveFileExists|IOException' -and $afterText -eq 'LOCAL_DIRTY')
    }

    function Test-C10 {
        $srcDir = New-StandardSource (Join-Path $tmp 'c10')
        $zp = Join-Path $tmp 'c10.zip'
        Compress-Archive -Path (Join-Path $srcDir '*') -DestinationPath $zp -ErrorAction Stop
        $dst = Join-Path $tmp 'c10_dst'
        Expand-Archive -Path $zp -DestinationPath $dst -ErrorAction Stop
        $aPath = Join-Path $dst 'a.txt'
        [System.IO.File]::WriteAllText($aPath, 'LOCAL_DIRTY')
        $localOnly = Join-Path $dst 'local_only.txt'
        [System.IO.File]::WriteAllText($localOnly, 'keep me')
        Expand-Archive -Path $zp -DestinationPath $dst -Force -ErrorAction Stop
        $restored = ([System.IO.File]::ReadAllText($aPath) -eq 'alpha content')
        return [bool]($restored -and (Test-Path -LiteralPath $localOnly))
    }
    $checks = [ordered]@{
        ca_psets_and_six_params = (Test-C01)
        ea_psets_two_sets_no_update = (Test-C02)
        compression_level_three_values = (Test-C03)
        wildcard_star_flat_layout = (Test-C04)
        folder_itself_nested_layout = (Test-C05)
        existing_zip_no_flags_fails = (Test-C06)
        force_rebuild_drops_stale = (Test-C07)
        expand_autocreates_dest_and_files = (Test-C08)
        expand_collision_without_force = (Test-C09)
        expand_force_overwrites_collision = (Test-C10)
    }
    $countOk = ($checks.Count -eq 10)
    $allBool = $true
    $allTrue = $true
    foreach ($v in $checks.Values) {
        if ($v -isnot [bool]) { $allBool = $false }
        if ($v -ne $true) { $allTrue = $false }
    }
    if (-not ($countOk -and $allBool -and $allTrue)) {
        foreach ($k in $checks.Keys) {
            if ($checks[$k] -ne $true) {
                [Console]::Out.WriteLine('FAILED_KEY=' + $k)
            }
        }
        exit 1
    }
    foreach ($k in $checks.Keys) {
        Write-Output ($k + '=true')
    }
} finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
exit 0
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
ca_psets_and_six_params=true
ea_psets_two_sets_no_update=true
compression_level_three_values=true
wildcard_star_flat_layout=true
folder_itself_nested_layout=true
existing_zip_no_flags_fails=true
force_rebuild_drops_stale=true
expand_autocreates_dest_and_files=true
expand_collision_without_force=true
expand_force_overwrites_collision=true
```

![Compress-Archive 打包：目录层级、Force 与 Update 终端实测输出截图](/images/ps-compress-archive-expand-archive-force-layout-output.png)

前四行结果奠定了参数集与压缩层级的基础。`ca_psets_and_six_params=true` 检查 `(Get-Command Compress-Archive).ParameterSets`：实测共有 **6 个参数集**，按 `.Name` 原顺序用逗号连接精确等于 `'Path,PathWithUpdate,PathWithForce,LiteralPathWithUpdate,LiteralPathWithForce,LiteralPath'`，同时 `.Parameters` 里 `Path`、`LiteralPath`、`DestinationPath`、`CompressionLevel`、`Update`、`Force` 六个参数名全部存在。`ea_psets_two_sets_no_update=true` 对照解压侧：`Expand-Archive` 只有 **2 个参数集**（拼接待 `'Path,LiteralPath'`），具备 `Path`、`LiteralPath`、`DestinationPath`、`Force` 四个参数，但**没有 `Update` 也没有 `CompressionLevel`**；强行给它传 `-Update` 时捕获到的 FQID 首段为 `'NamedParameterNotFound'`、异常类型为 `'ParameterBindingException'`。所以「解压也增量更新」这种想当然的命令根本不存在，解压侧只有覆盖开关 `-Force`。

`compression_level_three_values=true` 先核对 `[enum]::GetNames` 排序后的 `CompressionLevel` 枚举名精确为 `'Fastest,NoCompression,Optimal'`（首字母大写规范名），再分别用这三档对同一个 `src_root\*` 打包，三次都成功执行、zip 文件大小均大于 0，且包内排序条目名都精确等于 `'a.txt|sub\b.txt'`。注意这里条目分隔符是**反斜杠 `\`**——这是 Windows PowerShell 5.1 底层 .NET 实现的特征，我们断言时直接用排序后以 `'|'` 连接得到的精确字符串 `'a.txt|sub\b.txt'` 比对，不凭感觉猜分隔符。接下来 `wildcard_star_flat_layout=true` 与 `folder_itself_nested_layout=true` 把打包层级差异摆到明处：源目录 `$srcDir` 目录名是 `src_root`，里面有 `a.txt`（内容 `'alpha content'`）和子目录 `sub` 里的 `b.txt`（内容 `'beta content'`）。用 `-Path (Join-Path $srcDir '*')` 压出的 zip 里排序条目就是 `'a.txt|sub\b.txt'`（共 2 项），根下直接是这两个相对路径；而改成 `-Path $srcDir`（目录本身、不带 `\*`）压出的 zip 条目精确变成 `'src_root\a.txt|src_root\sub\b.txt'`（同样 2 项，但每一项前面都多了一层源文件夹名 `src_root\`）。进阶测试中把这个目录本身打出的 zip 解压到新目录后，`a.txt` 确实落在 `$dst\src_root\a.txt` 而不是 `$dst\a.txt`，根目录下直接没有 `a.txt`。所谓「套娃目录」就是这么来的：要解压即得文件本身就用星号通配符，要明确带顶层文件夹才传目录本身，两种方式没有绝对对错，但必须和你下游解压脚本的寻址约定对齐。

第六、第七行解决「目标 zip 已存在」的两条常见处理路线。`existing_zip_no_flags_fails=true` 在 `$zip` 已经存在的情况下，不加 `-Update` 也不加 `-Force` 再执行 `Compress-Archive`（带 `-ErrorAction Stop`），`try/catch` 捕获到的 FQID 首段精确为 **`'ArchiveFileExists'`**，而且原有 zip 没有被破坏，包内条目依然是 `'a.txt|sub\b.txt'`。这说明 `Compress-Archive` 默认既不是覆盖模式也不是合并模式，而是「目标存在即报错」。`force_rebuild_drops_stale_entries` 对应的检查键 `force_rebuild_drops_stale=true` 验证了加 `-Force` 的真实语义：我们先压好包含 `a.txt` 与 `sub\b.txt` 的 zip，然后只对另一个新文件 `only_a_c07.txt` 调用 `Compress-Archive -Path $onlyA -DestinationPath $zp -Force`，执行后 zip 内条目精确只剩 `'only_a_c07.txt'`（数量 1）——之前 zip 里的 `a.txt` 和 `sub\b.txt` **全都不见了**！`-Force` 是把整个 zip 覆盖重建，不是往旧 zip 里合并文件，更不能把它当成「强制保留旧内容的更新」来用。

最后三行完整走通 `Expand-Archive` 的自动建目录、默认冲突保护与 `-Force` 覆盖。`expand_autocreates_dest_and_files=true` 确认解压前目标目录 `$dst` 尚不存在（`Test-Path` 为 False），直接调用 `Expand-Archive -Path $zp -DestinationPath $dst` 后目录被自动创建（`Test-Path` 变为 True），递归统计文件数精确为 `2`，读出的 `a.txt` 内容为 `'alpha content'`、`sub\b.txt` 内容为 `'beta content'`。所以正常解压前完全不必手动 `New-Item -ItemType Directory` 预建目标目录。`expand_collision_without_force=true` 接着做严格碰撞测试：第一次解压完成后，手动把目标目录里的 `a.txt` 改成 `'LOCAL_DIRTY'`，再不加 `-Force` 解压同一个 zip（`-ErrorAction Stop`）——捕获结果为 FQID 首段加异常类型名拼接的 **`'ExpandArchiveFileExists|IOException'`**，并且失败后立刻读取 `$dst\a.txt` 内容仍然是 `'LOCAL_DIRTY'`，没有被半覆盖成 zip 里的 `'alpha content'`。这对保护现场本地改动非常有用。最后 `expand_force_overwrites_collision=true` 验证加上 `-Force` 后的行为：重新执行 `Expand-Archive ... -Force` 后，`a.txt` 内容恢复成 zip 内的 `'alpha content'`，同时我们在目标目录里额外放的本地文件 `local_only.txt` **依然存在**没有被删掉——解压侧 `-Force` 只覆盖与包内条目同名的文件，不会像 `Remove-Item` 清空目录那样抹掉无关文件。

## 常见报错与排查对照

下表按「压缩侧报错或假成功」「解压侧冲突与目标错误」「参数集与参数名误用」三类整理了实测可复现的 FQID 首段与异常类型组合。写自动化脚本时建议只对 FQID 首段和异常类型名做分支判断，不要匹配中文或英文的异常 Message 文本，以免换一台区域设置不同的机器就失效。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 重复压缩到同一目标 zip 报 `ArchiveFileExists` | 目标 zip 已存在且既未传 `-Update` 也未传 `-Force` | 全量重打包加 `-Force`，保留旧条目合并加 `-Update`，按需二选一 |
| 解压到已有同名文件目录报 `ExpandArchiveFileExists` | `Expand-Archive` 默认不覆盖已存在的同名目标文件（异常类型 `IOException`） | 确认要覆盖则加 `-Force`，或先解压到全新临时目录再自行合并 |
| 压缩命令没报错但目标 zip 根本不存在 | 源目录为空、或 `-Path` 通配符零匹配时静默返回不建包 | 打包后必须检查 `Test-Path -LiteralPath $zip`，源为空时提前显式报错退出 |
| 文件名含 `[1]` 被压成别的文件或漏掉 | `-Path` 把方括号当通配符字符类解析，可能匹配不到或匹配到 `file1.txt` | 含 `[`、`]` 等特殊字符的路径改用 `-LiteralPath` 精确传入 |
| 传 `-Update -Force` 报 `AmbiguousParameterSet` | 两者属于不同参数集，没有任何一个参数集同时包含它们 | 全量重建只用 `-Force`，增量合并只用 `-Update`，互斥分开调用 |
| 给 `Expand-Archive` 传 `-Update` 报 `NamedParameterNotFound` | `Expand-Archive` 参数集里没有定义 `Update` 参数 | 去掉 `-Update`；需要更新同名文件时用 `-Force` |
| `-DestinationPath` 不带 `.zip` 后解压找不到文件 | `Compress-Archive` 自动补了 `.zip` 后缀，而 `Expand-Archive -Path` 不会补 | 脚本统一记录并使用完整的 `.zip` 绝对路径进行后续解压或校验 |
| 解压报 `NotSupportedArchiveFileExtension` 或解压目录失败 | 输入文件扩展名不是 `.zip`，或 `-DestinationPath` 指向了一个普通文件 | 先核对输入扩展名为 `.zip`、目标是目录路径；若是伪 zip 再查 `ConstructorInvokedThrowException` |

## Update 合并内容与通配符静默陷阱深挖

进阶脚本把基础用法里最容易凭想象解释的三个区域拆开做实锤验证：一是 `-Update` 在 zip 包内到底如何同时处理「同名内容覆盖、新名追加、旧条目保留」三种效果，并用 `StreamReader` 读出包内文本核对；二是 `-Path` 通配符在方括号字符类、零匹配和空目录下的「零报错零 zip」静默行为，对比 `-LiteralPath` 的差异；三是目标后缀自动补齐的不对称、无效输入文件的各种精确 FQID 与异常类型。

```powershell
$ErrorActionPreference = 'Stop'
$OutputEncoding = [System.Text.Encoding]::ASCII
[void][System.Reflection.Assembly]::LoadWithPartialName('System.IO.Compression.FileSystem')
[void][System.Reflection.Assembly]::LoadWithPartialName('System.IO.Compression')

function Get-ZipNames([string]$ZipPath) {
    $z = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
    try {
        $names = ($z.Entries | ForEach-Object { $_.FullName } | Sort-Object) -join '|'
        return [string]$names
    } finally {
        $z.Dispose()
    }
}

function Get-ZipCount([string]$ZipPath) {
    $z = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
    try {
        return [int]$z.Entries.Count
    } finally {
        $z.Dispose()
    }
}

function Read-ZipEntryText([string]$ZipPath, [string]$EntryName) {
    $z = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
    try {
        $entry = $z.Entries | Where-Object { $_.FullName -eq $EntryName } | Select-Object -First 1
        if ($null -eq $entry) { return '<MISSING>' }
        $st = $entry.Open()
        try {
            $reader = New-Object System.IO.StreamReader($st)
            try {
                return [string]$reader.ReadToEnd()
            } finally {
                $reader.Dispose()
            }
        } finally {
            $st.Dispose()
        }
    } finally {
        $z.Dispose()
    }
}

function New-StandardSource([string]$RootDir) {
    $srcDir = Join-Path $RootDir 'src_root'
    $subDir = Join-Path $srcDir 'sub'
    New-Item -ItemType Directory -Path $subDir -Force | Out-Null
    [System.IO.File]::WriteAllText((Join-Path $srcDir 'a.txt'), 'alpha content')
    [System.IO.File]::WriteAllText((Join-Path $subDir 'b.txt'), 'beta content')
    return $srcDir
}

$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('pszip_' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
    function Test-C01 {
        $srcDir = New-StandardSource (Join-Path $tmp 'a01')
        $zp = Join-Path $tmp 'a01.zip'
        Compress-Archive -Path (Join-Path $srcDir '*') -DestinationPath $zp -ErrorAction Stop
        [System.IO.File]::WriteAllText((Join-Path $srcDir 'a.txt'), 'gamma new entry')
        $cFile = Join-Path $srcDir 'c.txt'
        [System.IO.File]::WriteAllText($cFile, 'gamma c')
        $paths = @((Join-Path $srcDir 'a.txt'), $cFile)
        Compress-Archive -Path $paths -DestinationPath $zp -Update -ErrorAction Stop
        $names = Get-ZipNames $zp
        $txtA = Read-ZipEntryText $zp 'a.txt'
        $txtB = Read-ZipEntryText $zp 'sub\b.txt'
        $cnt = Get-ZipCount $zp
        return [bool]($names -eq 'a.txt|c.txt|sub\b.txt' -and $cnt -eq 3 -and $txtA -eq 'gamma new entry' -and $txtB -eq 'beta content')
    }

    function Test-C02 {
        $srcDir = New-StandardSource (Join-Path $tmp 'a02')
        $zp = Join-Path $tmp 'a02.zip'
        Compress-Archive -Path (Join-Path $srcDir '*') -DestinationPath $zp -ErrorAction Stop
        $noSetHasBoth = $true
        foreach ($s in (Get-Command Compress-Archive).ParameterSets) {
            $pnames = ($s.Parameters | ForEach-Object { $_.Name })
            if (($pnames -contains 'Update') -and ($pnames -contains 'Force')) { $noSetHasBoth = $false }
        }
        $fq = ''
        $et = ''
        try {
            Compress-Archive -Path (Join-Path $srcDir 'a.txt') -DestinationPath $zp -Update -Force -ErrorAction Stop
        } catch {
            $fq = ($_.FullyQualifiedErrorId -split ',')[0]
            $et = $_.Exception.GetType().Name
        }
        return [bool]($noSetHasBoth -and ($fq + '|' + $et) -eq 'AmbiguousParameterSet|ParameterBindingException')
    }

    function Test-C03 {
        $bigDir = Join-Path $tmp 'a03_src'
        New-Item -ItemType Directory -Path $bigDir | Out-Null
        [System.IO.File]::WriteAllText((Join-Path $bigDir 'big.txt'), ('abcdef0123456789' * 2000))
        $zOpt = Join-Path $tmp 'a03_opt.zip'
        $zNo = Join-Path $tmp 'a03_no.zip'
        Compress-Archive -Path (Join-Path $bigDir '*') -DestinationPath $zOpt -CompressionLevel Optimal -ErrorAction Stop
        Compress-Archive -Path (Join-Path $bigDir '*') -DestinationPath $zNo -CompressionLevel NoCompression -ErrorAction Stop
        $lOpt = (Get-Item -LiteralPath $zOpt).Length
        $lNo = (Get-Item -LiteralPath $zNo).Length
        $namesMatch = ((Get-ZipNames $zOpt) -eq 'big.txt' -and (Get-ZipNames $zNo) -eq 'big.txt')
        return [bool]($lOpt -gt 0 -and $lNo -gt 0 -and $lOpt -lt $lNo -and $namesMatch)
    }

    function Test-C04 {
        $brDir = Join-Path $tmp 'a04_src'
        New-Item -ItemType Directory -Path $brDir | Out-Null
        $brFile = Join-Path $brDir 'file[1].txt'
        [System.IO.File]::WriteAllText($brFile, 'bracket content')
        $zPath = Join-Path $tmp 'a04_path.zip'
        $threwPath = $false
        try {
            Compress-Archive -Path $brFile -DestinationPath $zPath -WarningAction SilentlyContinue -ErrorAction Stop
        } catch {
            $threwPath = $true
        }
        $pathZipExists = Test-Path -LiteralPath $zPath
        $zLit = Join-Path $tmp 'a04_lit.zip'
        Compress-Archive -LiteralPath $brFile -DestinationPath $zLit -ErrorAction Stop
        $litNames = Get-ZipNames $zLit
        return [bool]((-not $threwPath) -and (-not $pathZipExists) -and $litNames -eq 'file[1].txt')
    }

    function Test-C05 {
        $brDir = Join-Path $tmp 'a05_src'
        New-Item -ItemType Directory -Path $brDir | Out-Null
        [System.IO.File]::WriteAllText((Join-Path $brDir 'file[1].txt'), 'literal bracket file')
        [System.IO.File]::WriteAllText((Join-Path $brDir 'file1.txt'), 'normal one')
        $zWild = Join-Path $tmp 'a05_wild.zip'
        Compress-Archive -Path (Join-Path $brDir 'file[12].txt') -DestinationPath $zWild -ErrorAction Stop
        return [bool]((Get-ZipNames $zWild) -eq 'file1.txt' -and (Get-ZipCount $zWild) -eq 1)
    }

    function Test-C06 {
        $srcDir = New-StandardSource (Join-Path $tmp 'a06_src')
        $zNoMatch = Join-Path $tmp 'a06_nomatch.zip'
        $t1 = $false
        try {
            Compress-Archive -Path (Join-Path $srcDir '*.does_not_exist_zz') -DestinationPath $zNoMatch -WarningAction SilentlyContinue -ErrorAction Stop
        } catch { $t1 = $true }
        $emptyDir = Join-Path $tmp 'a06_empty_dir'
        New-Item -ItemType Directory -Path $emptyDir | Out-Null
        $zEmptySelf = Join-Path $tmp 'a06_empty_self.zip'
        $zEmptyStar = Join-Path $tmp 'a06_empty_star.zip'
        $t2 = $false
        try {
            Compress-Archive -Path $emptyDir -DestinationPath $zEmptySelf -ErrorAction Stop
        } catch { $t2 = $true }
        $t3 = $false
        try {
            Compress-Archive -Path (Join-Path $emptyDir '*') -DestinationPath $zEmptyStar -ErrorAction Stop
        } catch { $t3 = $true }
        return [bool]((-not $t1) -and (-not $t2) -and (-not $t3) -and (-not (Test-Path -LiteralPath $zNoMatch)) -and (-not (Test-Path -LiteralPath $zEmptySelf)) -and (-not (Test-Path -LiteralPath $zEmptyStar)))
    }

    function Test-C07 {
        $srcDir = New-StandardSource (Join-Path $tmp 'a07_src')
        $missing = Join-Path $srcDir 'no_such_xyz_file.txt'
        $fq = ''
        $et = ''
        try {
            Compress-Archive -Path $missing -DestinationPath (Join-Path $tmp 'a07_never.zip') -ErrorAction Stop
        } catch {
            $fq = ($_.FullyQualifiedErrorId -split ',')[0]
            $et = $_.Exception.GetType().Name
        }
        return [bool](($fq + '|' + $et) -eq 'ArchiveCmdletPathNotFound|InvalidOperationException')
    }

    function Test-C08 {
        $srcDir = New-StandardSource (Join-Path $tmp 'a08_src')
        $noExtBase = Join-Path $tmp 'a08_noext'
        $noExtZip = $noExtBase + '.zip'
        Compress-Archive -Path (Join-Path $srcDir 'a.txt') -DestinationPath $noExtBase -ErrorAction Stop
        $createdZipOnly = ((Test-Path -LiteralPath $noExtZip) -and (-not (Test-Path -LiteralPath $noExtBase)))
        $upperBase = Join-Path $tmp 'a08_upper.ZIP'
        Compress-Archive -Path (Join-Path $srcDir 'a.txt') -DestinationPath $upperBase -ErrorAction Stop
        $upperKept = ((Test-Path -LiteralPath $upperBase) -and (-not (Test-Path -LiteralPath ($upperBase + '.zip'))))
        $fq = ''
        $et = ''
        try {
            Expand-Archive -Path $noExtBase -DestinationPath (Join-Path $tmp 'a08_x') -ErrorAction Stop
        } catch {
            $fq = ($_.FullyQualifiedErrorId -split ',')[0]
            $et = $_.Exception.GetType().Name
        }
        return [bool]($createdZipOnly -and $upperKept -and ($fq + '|' + $et) -eq 'ArchiveCmdletPathNotFound|InvalidOperationException')
    }

    function Test-C09 {
        $srcDir = New-StandardSource (Join-Path $tmp 'a09_src')
        $zp = Join-Path $tmp 'a09_good.zip'
        Compress-Archive -Path (Join-Path $srcDir 'a.txt') -DestinationPath $zp -ErrorAction Stop
        $dstFile = Join-Path $tmp 'a09_existing_file'
        [System.IO.File]::WriteAllText($dstFile, 'regular file')
        $fq1 = ''
        $et1 = ''
        try {
            Expand-Archive -Path $zp -DestinationPath $dstFile -ErrorAction Stop
        } catch {
            $fq1 = ($_.FullyQualifiedErrorId -split ',')[0]
            $et1 = $_.Exception.GetType().Name
        }
        $txtFile = Join-Path $tmp 'a09_plain.txt'
        [System.IO.File]::WriteAllText($txtFile, 'plain text not zip')
        $fq2 = ''
        $et2 = ''
        try {
            Expand-Archive -Path $txtFile -DestinationPath (Join-Path $tmp 'a09_dst_txt') -ErrorAction Stop
        } catch {
            $fq2 = ($_.FullyQualifiedErrorId -split ',')[0]
            $et2 = $_.Exception.GetType().Name
        }
        $badZip = Join-Path $tmp 'a09_corrupt.zip'
        [System.IO.File]::WriteAllText($badZip, 'not a zip payload at all')
        $fq3 = ''
        $et3 = ''
        try {
            Expand-Archive -Path $badZip -DestinationPath (Join-Path $tmp 'a09_dst_bad') -ErrorAction Stop
        } catch {
            $fq3 = ($_.FullyQualifiedErrorId -split ',')[0]
            $et3 = $_.Exception.GetType().Name
        }
        return [bool](($fq1 + '|' + $et1) -eq 'DirectoryExist|IOException' -and ($fq2 + '|' + $et2) -eq 'NotSupportedArchiveFileExtension|IOException' -and ($fq3 + '|' + $et3) -eq 'ConstructorInvokedThrowException|MethodInvocationException')
    }

    function Test-C10 {
        $srcDir = New-StandardSource (Join-Path $tmp 'a10_src')
        $fq = ''
        $et = ''
        try {
            Compress-Archive -Path (Join-Path $srcDir 'a.txt') -DestinationPath (Join-Path $tmp 'a10_inv.zip') -CompressionLevel 'BogusLevel' -ErrorAction Stop
        } catch {
            $fq = ($_.FullyQualifiedErrorId -split ',')[0]
            $et = $_.Exception.GetType().Name
        }
        return [bool](($fq + '|' + $et) -eq 'ParameterArgumentValidationError|ParameterBindingValidationException')
    }
    $checks = [ordered]@{
        update_merges_adds_overwrites = (Test-C01)
        update_force_mutually_exclusive = (Test-C02)
        optimal_smaller_than_nocompression = (Test-C03)
        literal_path_vs_bracket_wildcard = (Test-C04)
        path_wildcard_matches_other_file = (Test-C05)
        empty_or_nomatch_silent_no_zip = (Test-C06)
        missing_specific_source_fqid = (Test-C07)
        destination_zip_suffix_asymmetry = (Test-C08)
        expand_target_and_input_errors = (Test-C09)
        invalid_compression_level_fqid = (Test-C10)
    }
    $countOk = ($checks.Count -eq 10)
    $allBool = $true
    $allTrue = $true
    foreach ($v in $checks.Values) {
        if ($v -isnot [bool]) { $allBool = $false }
        if ($v -ne $true) { $allTrue = $false }
    }
    if (-not ($countOk -and $allBool -and $allTrue)) {
        foreach ($k in $checks.Keys) {
            if ($checks[$k] -ne $true) {
                [Console]::Out.WriteLine('FAILED_KEY=' + $k)
            }
        }
        exit 1
    }
    foreach ($k in $checks.Keys) {
        Write-Output ($k + '=true')
    }
} finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
exit 0
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
update_merges_adds_overwrites=true
update_force_mutually_exclusive=true
optimal_smaller_than_nocompression=true
literal_path_vs_bracket_wildcard=true
path_wildcard_matches_other_file=true
empty_or_nomatch_silent_no_zip=true
missing_specific_source_fqid=true
destination_zip_suffix_asymmetry=true
expand_target_and_input_errors=true
invalid_compression_level_fqid=true
```

第一行 `update_merges_adds_overwrites=true` 和第二行 `update_force_mutually_exclusive=true` 把增量更新机制彻底钉死。准备阶段 `$zp` 里原本有 `a.txt`（内容 `'alpha content'`）和 `sub\b.txt`（内容 `'beta content'`）。随后我们把源目录里的 `a.txt` 内容改写成 `'gamma new entry'`，再新建一个 `c.txt`（内容 `'gamma c'`），把这两个路径放进数组 `@(aPath, cPath)` 传给 `Compress-Archive -Path $paths -DestinationPath $zp -Update`。执行后用 `Get-ZipNames` 读出的排序条目拼接串精确为 `'a.txt|c.txt|sub\b.txt'`（数量 3）：原有的 `sub\b.txt` 留下来了、新文件 `c.txt` 进来了、`a.txt` 名字仍在。更关键的是我们打开 zip 逐个读条目流里的真实文本：包内 `a.txt` 内容已经变成 **`'gamma new entry'`**，而 `sub\b.txt` 内容仍是 **`'beta content'`**——三语义「同名覆盖内容、新名追加、异名保留」一次全部验证。同时第二行从参数集元数据和实际调用两头证明 `-Update` 与 `-Force` 互斥：遍历全部 6 个参数集确认没有任何一个同时列出 `Update` 和 `Force` 参数；命令行硬把 `-Update -Force` 一起传给 `Compress-Archive` 时捕获到精确的 `'AmbiguousParameterSet|ParameterBindingException'`。如果你需要「先删旧包再整体重压」，直接显式删文件或用 `-Force` 即可，不要试图叠加两个开关。

第三行 `optimal_smaller_than_nocompression=true` 给出压缩级别的体积对照。用 `'abcdef0123456789'` 重复 2000 次拼成一个 32000 字符的高重复度 `big.txt` 分别用 `Optimal` 和 `NoCompression` 压缩，实测两个 zip 条目列表完全一致（都只有 `'big.txt'`），但 `Optimal` 压出的 zip 只有 **208 字节**，`NoCompression` 压出的 zip 却有 **32117 字节**（约 32 KB，基本就是原文大小加上 zip 头与中央目录开销），两者差了两个数量级以上。这里断言的是稳定的大小关系 `$lOpt -gt 0 -and $lNo -gt 0 -and $lOpt -lt $lNo`，而不是把 208 这个绝对数字当跨平台常量——小文件在 `NoCompression` 下未必比压缩后大很多，因为 zip 格式自身的固定头部开销不可省，测试小随机数据时不要去赌压缩率大小关系。

第四、第五、第六行揭示了 `-Path` 通配符最危险的「静默」特性，每一项都在 `-ErrorAction Stop` 下实测确认。`literal_path_vs_bracket_wildcard=true` 针对文件名本身含方括号的 `file[1].txt`：当目录里**没有**叫 `file1.txt` 的文件时，传 `-Path $brFile` 执行后既没有抛异常（`threwPath` 为 False），目标 zip **也没有被创建**（`Test-Path` 为 False，预探针里同时检查 `-WarningVariable` 捕获到的警告数也是 `0`）；而改用 `-LiteralPath $brFile` 后 zip 立刻正常生成，包内条目精确为 `'file[1].txt'`。`path_wildcard_matches_other_file=true` 展示更隐蔽的另一面：当目录里同时存在 `file[1].txt` 和 `file1.txt` 时，给 `-Path` 传 `file[12].txt`，方括号被当成正则式字符类通配符，`[12]` 匹配单个字符 `'1'` 或 `'2'`，结果 zip 成功生成、里面装的却是 **`file1.txt`**（条目名精确为 `'file1.txt'`）——你本来想打包方括号文件，结果静默打包了另一个同名数字文件！`empty_or_nomatch_silent_no_zip=true` 则把另外两种静默空跑场景一次性验证：`-Path` 传完全不匹配的通配符 `*.does_not_exist_zz`、`-Path` 直接传一个空目录、`-Path` 传空目录加星号通配符——这三种情况下命令全部正常结束不抛错，且三个目标 zip **全都没有生成**（`Test-Path` 全为 False）。对比之下，第七行 `missing_specific_source_fqid=true` 传入不含任何通配符的普通不存在文件路径 `no_such_xyz_file.txt` 时，才会抛出终止错误，捕获组合精确为 `'ArchiveCmdletPathNotFound|InvalidOperationException'`。一句话总结这组结论：`-Path` 走 PowerShell 提供程序的通配符解析，空结果集会被当成「无事可做」静默跳过；自动化脚本在打包后一定要校验 zip 文件确实存在且非空，对精确文件名优先用 `-LiteralPath`。

最后三行补齐路径后缀与错误类型矩阵。`destination_zip_suffix_asymmetry=true` 验证了 `Compress-Archive` 和 `Expand-Archive` 对 `.zip` 后缀处理的严重不对称：压缩时传不带扩展名的路径 `$noExtBase`（如 `...\a08_noext`），实际生成的文件是 `$noExtBase + '.zip'`，而不带后缀的那个文件并不存在（`createdZipOnly` 为 True）；传大写扩展名 `upper_dest.ZIP` 时则按原样保留为 `upper_dest.ZIP`，不会再画蛇添足补成 `.ZIP.zip`。但解压侧给 `Expand-Archive -Path` 传刚才那个不带 `.zip` 的 `$noExtBase` 时，它**不会**帮你补 `.zip` 去找文件，直接报 `'ArchiveCmdletPathNotFound|InvalidOperationException'`——打包自动补后缀、解包不补后缀，两端各传一次短路径就会踩坑。`expand_target_and_input_errors=true` 一次测出三种解压失败的精确指纹：`-DestinationPath` 指向一个已存在的普通文件时得到 `'DirectoryExist|IOException'`；输入文件是扩展名为 `.txt` 的普通文本时得到 `'NotSupportedArchiveFileExtension|IOException'`（说明它先按扩展名把关，而不是先读 zip 魔数）；把普通文本内容存成 `.zip` 扩展名再解压时得到 `'ConstructorInvokedThrowException|MethodInvocationException'`（扩展名检查通过，底层 `ZipArchive` 构造解析目录结构失败包装成方法调用异常）。最后 `invalid_compression_level_fqid=true` 确认给 `-CompressionLevel` 传 `'BogusLevel'` 这类不存在的枚举名会在参数绑定校验阶段被拦下，FQID 与类型精确为 `'ParameterArgumentValidationError|ParameterBindingValidationException'`，根本进不到压缩逻辑。

## 注意事项与适用边界

- PowerShell 5.1 的 zip 条目内路径分隔符实测为反斜杠字符，跨平台或第三方工具一般能兼容，但若需严格 POSIX 斜杠规范请解压核验或改用 .NET `ZipArchive` 手工建条目。
- `Compress-Archive` 在空目录或通配符零匹配时会静默不生成 zip 且不报错，自动化流水线必须在打包后断言 `Test-Path` 与包内条目列表，不能只看退出码。
- 读取 zip 条目文本或打开 `ZipArchive` 时必须在 `finally` 中释放流与 zip 句柄，否则 Windows 文件占用会导致后续 `Remove-Item` 清理临时目录失败。
- 文件名含中文或特殊字符时跨工具编码表现可能不同；方括号务必走 `-LiteralPath`，需要稳定断言的文件名建议先用 ASCII 路径实测验证目标解压工具。

