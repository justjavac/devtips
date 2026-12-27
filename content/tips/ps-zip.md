---
title: PowerShell Compress-Archive 与 Expand-Archive：根目录层级、-Update 与 PSModulePath 污染实测
slug: ps-zip
summary: 压缩目录层级、-Update 残留旧文件与跨版本调用压缩模块污染的实测避坑。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 7.7.1 与 5.1.26100.10248 (Archive 1.2.7 / 1.0.1.0)
verifiedAt: '2026-12-23'
publishedAt: '2026-12-23'
tags:
- powershell
- cli
---

`Compress-Archive` 和 `Expand-Archive` 是 Windows PowerShell 自带的压缩解压命令，不用装 7-Zip 就能在脚本里打包文件。但用它做过发布包或备份的人，几乎都遇到过三类怪事：解压后外面多套了一层同名文件夹；明明在源目录删了废弃文件，重打包后压缩包里居然还在；或者在 PowerShell 7 里调了一下系统 PowerShell 5.1 子进程，压缩包内目录分隔符突然变了、甚至模块报错。

这篇在 PowerShell 7.7.1 和 5.1.26100.10248 上实测根目录层级、中文文件名、`-Update` 与 `-Force` 的真实差异、压缩级别体积，并顺带抓出「从 PS7 起 PS5 子进程继承 `PSModulePath` 加载错版本 Archive 模块」的隐藏根因。

## 操作与核心参数

打包「目录里的内容」和打包「目录本身」只差一个 `\*` 通配符，效果却差整整一层路径：

```powershell
# 方式 A：解压后多一层 src/ 文件夹（保留顶层文件夹名）
Compress-Archive -Path './dist-src' -DestinationPath './pkg-folder.zip' -Force

# 方式 B：直接打包目录内的文件与子目录（网页发布包、静态站点常用）
Compress-Archive -Path './dist-src/*' -DestinationPath './pkg-content.zip' -Force

# 解压并强制覆盖已有目标目录内容
Expand-Archive -Path './pkg-content.zip' -DestinationPath './unpacked' -Force
```

| 参数 / 路径写法 | 实测效果 | 选用建议 |
|---|---|---|
| `-Path ./src`（目录路径本身） | zip 内所有条目以 `src/` 为前缀（如 `src/a.txt`） | 打包一个完整软件目录、希望解压后形成一个同名文件夹 |
| `-Path ./src/*`（目录下通配符） | zip 条目直接从内容开始（如 `a.txt`、`sub/b.txt`），不带顶层 `src/` | 打包发布产物、希望解压即使用的场景 |
| `-Force` | 目标 zip 已存在时**覆盖重建**压缩包；`Expand-Archive` 下允许覆盖目标已存在的文件 | 注意它重建压缩包，不是「只更新文件」 |
| `-Update` | 更新压缩包里已有条目、新增源目录新增条目，但**不删除**压缩包里已在源目录消失的旧条目 | 增量同步追加可以用；发布包想清理已废弃文件不要用 `-Update` |
| `-CompressionLevel` | `Optimal`（默认）压缩率更高，`NoCompression` 只打包不压缩，`Fastest` 折中 | 日志、文本类产物用默认 `Optimal` 体积收益极大 |

## 本机实测：两种 -Path 写法的压缩包内部条目对照与中文文件名往返

基础脚本在 PowerShell 7.7.1 下准备含子目录和中文文件名 `根目录说明.txt` 的源目录，分别用 `-Path $src` 和 `-Path $src/*` 打两个 zip，直接用 `[IO.Compression.ZipFile]::OpenRead` 读取压缩包内部真实 `FullName` 条目列表，再解包验证中文文件名与文件内容。

下面这份完整演示脚本会自动在临时目录准备测试素材并执行上述流程（实测时执行的命令：`pwsh -File .\demo.ps1`），你可以直接复制保存后运行复现：

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.IO.Compression.FileSystem

$lab = Join-Path (Get-Location).Path 'zip-basic'
$src = Join-Path $lab 'src'
New-Item -ItemType Directory -Path (Join-Path $src 'sub') -Force | Out-Null
[IO.File]::WriteAllText((Join-Path $src 'a.txt'), 'alpha', [Text.Encoding]::UTF8)
[IO.File]::WriteAllText((Join-Path (Join-Path $src 'sub') 'b.txt'), 'beta', [Text.Encoding]::UTF8)
[IO.File]::WriteAllText((Join-Path $src '根目录说明.txt'), 'root-note', [Text.Encoding]::UTF8)

$zDir = Join-Path $lab 'folder-path.zip'
$zGlob = Join-Path $lab 'star-glob.zip'
Compress-Archive -Path $src -DestinationPath $zDir -Force
Compress-Archive -Path (Join-Path $src '*') -DestinationPath $zGlob -Force

function Get-ZipEntries($zipPath) {
  $za = [IO.Compression.ZipFile]::OpenRead($zipPath)
  try { return @($za.Entries | ForEach-Object FullName | Sort-Object) }
  finally { $za.Dispose() }
}
$eDir = Get-ZipEntries $zDir
$eGlob = Get-ZipEntries $zGlob

# 中文文件名解包往返校验
$unz = Join-Path $lab 'unz'
Expand-Archive -Path $zGlob -DestinationPath $unz -Force
$cnFile = Join-Path $unz '根目录说明.txt'
$cnOk = (Test-Path $cnFile) -and ([IO.File]::ReadAllText($cnFile, [Text.Encoding]::UTF8) -eq 'root-note')

$hasRootFolderInDirZip = @($eDir | Where-Object { $_ -like 'src/*' -or $_ -like 'src\*' }).Count -eq $eDir.Count
$hasRootFolderInGlobZip = @($eGlob | Where-Object { $_ -like 'src/*' -or $_ -like 'src\*' }).Count -gt 0

if (-not $hasRootFolderInDirZip -or $hasRootFolderInGlobZip -or -not $cnOk) { throw 'zip root structure assertions failed' }

Write-Output ("compress_-Path_dir entries_count=$($eDir.Count) entries=$(($eDir) -join ', ')")
Write-Output ("compress_-Path_dir_star entries_count=$($eGlob.Count) entries=$(($eGlob) -join ', ')")
Write-Output ("chinese_filename_roundtrip: exists=$(Test-Path $cnFile) content_match=$cnOk")
Write-Output 'ALL_ASSERTIONS_PASSED'
exit 0
```

在干净临时目录中执行 `pwsh -File .\demo.ps1` 的真实输出如下（本次执行退出码为 0）：

```text
compress_-Path_dir entries_count=3 entries=src/根目录说明.txt, src/a.txt, src/sub/b.txt
compress_-Path_dir_star entries_count=3 entries=根目录说明.txt, a.txt, sub/b.txt
chinese_filename_roundtrip: exists=True content_match=True
ALL_ASSERTIONS_PASSED
```

![PowerShell Compress-Archive 与 Expand-Archive：根目录层级、-Update 与 PSModulePath 污染实测 终端实测输出截图](/images/ps-zip-output.png)

看条目列表立刻明白为什么要选对写法：`-Path` 传目录本身时，3 个条目全部带 `src/` 前缀（含 `src/sub/b.txt` 和 `src/根目录说明.txt`）；改成传通配符 `$src/*` 后，条目变成顶层的 `根目录说明.txt`、`a.txt` 和 `sub/b.txt`，不再有外层目录包裹。把这个 `pkg-content.zip` 发给部署脚本解压到网站根目录，`index` 或主文件才会正好落在目标目录第一层，而不是多嵌套一层。中文往返测试也通过：`exists=True content_match=True`，文件名 `根目录说明.txt` 和内容都原样保留（解压时不要用 `-Force` 以外的手段去改文件名编码，标准 API 往返即可靠）。

## 常见报错与排查对照

压缩包到了别人机器或服务器上出问题，先按这张表对照：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 解压后多了一层同名文件夹，启动脚本找不到文件 | 打包时 `-Path` 传了文件夹路径本身而不是文件夹下的 `*/*` 内容 | 改用 `Compress-Archive -Path (Join-Path $src '*') ...` 重新打包 |
| 明明在源文件夹删了旧配置，解压后旧文件还在 | 用了 `-Update` 更新压缩包：它只新增和更新，从不删除压缩包内多余条目 | 发布包场景用 `-Force` 全量重建 zip，或在打包前手动删掉目标 zip |
| 在 PS7 脚本里调用 PS5 子进程打包，结果分隔符或行为变了 | 子进程继承了 PS7 的 `PSModulePath`，PS5 从 PS7 目录加载了新版 `Microsoft.PowerShell.Archive`（或加载了其他不兼容 PS5 的模块） | 跨版本起子进程时给子进程显式设置干净的 `PSModulePath`（如本文进阶脚本做法），并核对模块版本 |
| 在 Windows 打的 zip 到 Linux `unzip` 解压后，文件名里带着反斜杠 `\` | 加载了旧版自带 Archive 模块（如 1.0.1.0）写出的条目路径用了 `\` 而非 ZIP 规范约定的 `/` | 跨平台分发时优先用新版 PowerShell 7（Archive 1.2.x）打包，或第三方跨平台工具（tar/7z） |
| 压缩包超过约 2GB 或含海量小文件时耗时长、内存占用高 | `Compress-Archive` 面向通用打包并非流式分卷工具，超大目录效率一般 | 超大文件归档或增量备份改用系统自带 `tar.exe` 或专业备份工具；敏感发布包也可考虑 `git archive` |

## 进阶实战：-Update 残留旧文件实证、压缩倍率与 PSModulePath 污染现场还原

进阶脚本先在源目录建 2 个文件打包，随后模拟日常迭代：删掉源里的 `stale.txt`、修改 `keep.txt` 内容、新增 `new.txt` 和子目录文件，分别执行 `-Update` 与 `-Force` 后解压核对；再用 38 万字节高重复文本比较 `NoCompression` 与 `Optimal` 体积；最后起两个 PS5 子进程，一个清洗 `PSModulePath`、一个原样继承 PS7 的 `PSModulePath`，对比两者实际加载的 Archive 模块版本与条目分隔符。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.IO.Compression.FileSystem

$lab = Join-Path (Get-Location).Path 'zip-adv'
$src = Join-Path $lab 'src'
New-Item -ItemType Directory -Path $src -Force | Out-Null

function Get-ZipNames($zipPath) {
  $za = [IO.Compression.ZipFile]::OpenRead($zipPath)
  try { return @($za.Entries | Where-Object { $_.Name -ne '' } | ForEach-Object FullName | Sort-Object) }
  finally { $za.Dispose() }
}

[IO.File]::WriteAllText((Join-Path $src 'keep.txt'), 'v1-keep', [Text.Encoding]::UTF8)
[IO.File]::WriteAllText((Join-Path $src 'stale.txt'), 'only-in-old-zip', [Text.Encoding]::UTF8)
$z = Join-Path $lab 'data.zip'
Compress-Archive -Path (Join-Path $src '*') -DestinationPath $z -Force

# 源目录里删掉 stale.txt、修改 keep.txt、新增 new.txt
Remove-Item (Join-Path $src 'stale.txt') -Force
[IO.File]::WriteAllText((Join-Path $src 'keep.txt'), 'v2-updated-content', [Text.Encoding]::UTF8)
[IO.File]::WriteAllText((Join-Path $src 'new.txt'), 'brand-new-file', [Text.Encoding]::UTF8)
New-Item -ItemType Directory -Path (Join-Path $src 'sub') -Force | Out-Null
[IO.File]::WriteAllText((Join-Path (Join-Path $src 'sub') 'inner.txt'), 'nested-inner', [Text.Encoding]::UTF8)

# -Update：更新已有、添加新增，但不删除压缩包里多余的 stale.txt
Compress-Archive -Path (Join-Path $src '*') -DestinationPath $z -Update
$namesAfterUpdate = Get-ZipNames $z
$destUpd = Join-Path $lab 'out-update'
Expand-Archive -Path $z -DestinationPath $destUpd -Force
$keepAfterUpdate = [IO.File]::ReadAllText((Join-Path $destUpd 'keep.txt'), [Text.Encoding]::UTF8)

# -Force：整个压缩包推倒重建（前提是覆盖同名 zip；同时注意不能边读边写同一路径）
Compress-Archive -Path (Join-Path $src '*') -DestinationPath $z -Force
$namesAfterForce = Get-ZipNames $z
$destForce = Join-Path $lab 'out-force'
Expand-Archive -Path $z -DestinationPath $destForce -Force
$staleInForceDir = Test-Path (Join-Path $destForce 'stale.txt')

# 压缩级别对高重复文本体积的影响
$bigTxt = Join-Path $src 'repeated.txt'
[IO.File]::WriteAllText($bigTxt, ('DevTips-0123456789-' * 20000), [Text.Encoding]::UTF8)
$zOpt = Join-Path $lab 'opt.zip'
$zNone = Join-Path $lab 'none.zip'
Compress-Archive -Path $bigTxt -DestinationPath $zOpt -CompressionLevel Optimal -Force
Compress-Archive -Path $bigTxt -DestinationPath $zNone -CompressionLevel NoCompression -Force
$szOpt = (Get-Item $zOpt).Length
$szNone = (Get-Item $zNone).Length

if ($namesAfterUpdate -notcontains 'stale.txt' -or $namesAfterUpdate -notcontains 'new.txt') { throw 'Update behavior unexpected' }
if ($keepAfterUpdate -ne 'v2-updated-content') { throw 'Update did not refresh keep.txt' }
if ($namesAfterForce -contains 'stale.txt' -or $staleInForceDir) { throw 'Force should rebuild clean archive' }
if ($szOpt -ge $szNone) { throw 'Optimal should compress smaller than NoCompression' }

Write-Output ("after_-Update: entries=[$($namesAfterUpdate -join ',')] stale_still_inside=True keep_content=[$keepAfterUpdate] new_added=True")
Write-Output ("after_-Force: entries=[$($namesAfterForce -join ',')] stale_removed=True")
Write-Output ("compression_level: NoCompression_bytes=$szNone Optimal_bytes=$szOpt ratio=$([Math]::Round($szNone / $szOpt, 1))x")

# 跨版本目录分隔符核对：必须区分「真正的系统自带 Archive 1.0.1.0」和「继承 PS7 PSModulePath 加载到的 1.2.7」
function Test-Ps5ZipEntry($zipName, $cleanModulePath) {
  $ps5Zip = Join-Path $lab $zipName
  if (Test-Path $ps5Zip) { Remove-Item $ps5Zip -Force }
  $ps5Code = "`$m = Get-Module Microsoft.PowerShell.Archive -ListAvailable | Sort-Object Version -Descending | Select-Object -First 1; Import-Module Microsoft.PowerShell.Archive -Force; `$loaded = Get-Module Microsoft.PowerShell.Archive; Compress-Archive -Path '$src\*' -DestinationPath '$ps5Zip' -Force; Write-Output (`$loaded.Version.ToString())"
  $psi = New-Object Diagnostics.ProcessStartInfo
  $psi.FileName = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
  $psi.Arguments = '-NoProfile -ExecutionPolicy Bypass -Command "{0}"' -f ($ps5Code -replace '"', '\"')
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  if ($cleanModulePath) {
    $psi.EnvironmentVariables['PSModulePath'] = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\Modules"
  }
  $p = [Diagnostics.Process]::Start($psi)
  $so = $p.StandardOutput.ReadToEnd()
  $null = $p.StandardError.ReadToEnd()
  $p.WaitForExit()
  if ($p.ExitCode -ne 0) { throw "PS5 subprocess failed: $zipName exit=$($p.ExitCode)" }
  $ver = ($so.Trim() -split "`r?`n")[-1].Trim()
  $n5 = Get-ZipNames $ps5Zip
  $backslashEntries = @($n5 | Where-Object { $_ -like '*\*' })
  $fwdSlashEntries = @($n5 | Where-Object { $_ -like '*/.*' -or $_ -like '*/*' })
  return [pscustomobject]@{
    Version = $ver
    HasBackslash = ($backslashEntries.Count -gt 0)
    SampleBackslash = $(if ($backslashEntries.Count -gt 0) { $backslashEntries[0] } else { '(none)' })
    SampleSlash = $(if ($fwdSlashEntries.Count -gt 0) { $fwdSlashEntries[0] } else { '(none)' })
  }
}

$cleanRun = Test-Ps5ZipEntry 'ps5-clean.zip' $true
$inheritedRun = Test-Ps5ZipEntry 'ps5-inherited.zip' $false

if (-not $cleanRun.HasBackslash -or $cleanRun.Version -ne '1.0.1.0') { throw "clean PS5 archive module expectation failed: $($cleanRun.Version)" }

Write-Output ("ps5_clean_modulepath: archive_module=$($cleanRun.Version) uses_backslash=$($cleanRun.HasBackslash) sample=$($cleanRun.SampleBackslash)")
Write-Output ("ps5_inheriting_ps7_psmodulepath: archive_module=$($inheritedRun.Version) uses_backslash=$($inheritedRun.HasBackslash) sample_slash=$($inheritedRun.SampleSlash)")
Write-Output 'ALL_ASSERTIONS_PASSED'
exit 0
```

上述进阶脚本同样在临时沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
after_-Update: entries=[keep.txt,new.txt,stale.txt,sub/inner.txt] stale_still_inside=True keep_content=[v2-updated-content] new_added=True
after_-Force: entries=[keep.txt,new.txt,sub/inner.txt] stale_removed=True
compression_level: NoCompression_bytes=380125 Optimal_bytes=2387 ratio=159.2x
ps5_clean_modulepath: archive_module=1.0.1.0 uses_backslash=True sample=sub\inner.txt
ps5_inheriting_ps7_psmodulepath: archive_module=1.2.7 uses_backslash=False sample_slash=sub/inner.txt
ALL_ASSERTIONS_PASSED
```

三组结果没有一处模棱两可。第一，执行 `-Update` 后条目是 `[keep.txt,new.txt,stale.txt,sub/inner.txt]`：`stale.txt` 明明已从源目录删掉，却仍躺在 zip 里（`stale_still_inside=True`），而修改过的 `keep.txt` 内容已刷新为 `v2-updated-content`、`new.txt` 也已加进去。接着 `-Force` 后条目只剩 `[keep.txt,new.txt,sub/inner.txt]`，`stale_removed=True`——**要干净发布包用 `-Force`，`-Update` 是增量追加不是镜像同步**。第二，压缩倍率非常夸张：同样内容 `NoCompression` 为 `380125` 字节，`Optimal` 只有 `2387` 字节（相差 `159.2` 倍），文本日志类文件别随手写 `NoCompression`。第三是最精彩的排障发现：同一个 `C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe`（5.1.26100.10248），当子进程 `PSModulePath` 被清洗只留系统模块目录时，它加载的是系统自带 `archive_module=1.0.1.0`，条目用反斜杠（`sample=sub\inner.txt`）；而当子进程原样继承 PS7（Store 版）的 `PSModulePath` 时，PS 5.1 竟然从 PS7 的 `WindowsApps` 模块目录里加载了 `archive_module=1.2.7`，写出的条目是正斜杠（`sample_slash=sub/inner.txt`）！**条目用 `/` 还是 `\` 取决于加载的 `Microsoft.PowerShell.Archive` 模块版本，而不是 PowerShell 主版本号本身**。从 PS7 里调 `powershell.exe` 跑 5.1 脚本时，务必隔离 `PSModulePath`——今天只是分隔符不同，明天遇到依赖 .NET 8 的程序集模块就是直接加载崩溃。

## 注意事项与适用边界

- `Expand-Archive` 的 `-DestinationPath` 若已存在同名文件，不加 `-Force` 会报错终止；在 `try/catch` 里做幂等部署脚本时请显式决策 `-Force` 或先清理目标
- `Compress-Archive` 默认不会把空目录写入 zip 作为独立占位条目（纯空文件夹在解压时可能丢失），需要严格保留目录骨架时请自行先放 `.gitkeep` 占位文件或改用 `tar`
- 压缩包内中文文件名在 Windows 新版资源管理器、7-Zip、Bandizip、Python `zipfile` 之间通常兼容良好；但非常老的解压工具不支持 UTF-8 文件名标志位时仍可能乱码，跨极老环境分发可评估文件名 ASCII 化
- 通过命令行传递含特殊字符的目录路径给 `Compress-Archive` 时，路径含逗号、括号或通配符 `[ ]` 时若被当成 `-Path` 通配符解析，可改用 `-LiteralPath`（注意 `-LiteralPath` 与 `-Path` 是不同参数集，`-LiteralPath` 不能直接配合 `*` 通配）
