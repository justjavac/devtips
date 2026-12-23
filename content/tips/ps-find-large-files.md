---
title: 'PowerShell 找大文件：递归筛选排序并按目录统计占用空间'
slug: ps-find-large-files
summary: 'Get-ChildItem 递归排序找最大文件，配合 Measure-Object 统计大小。'
category: terminal-shell
tools: ['powershell']
toolVersion: 'PowerShell 7.7.1'
verifiedAt: 2026-12-21
publishedAt: 2026-12-21
updatedAt: 2026-12-23
tags: ['powershell', 'troubleshooting']
---
C 盘空间告急，想知道某个项目或下载目录里到底是哪几个大文件吃掉了空间，不想为此专门下载 WizTree / TreeSize 这类 GUI 软件——Windows 自带的 PowerShell 用 `Get-ChildItem` 加 `Sort-Object` 和 `Measure-Object` 就能快速拉一份「最大文件排行榜」和总占用统计。

## 直接可复用的脚本模板

把下面保存为 `find-large.ps1`（把 `$dir` 改成你要扫描的目录，例如 `'D:\Downloads'`）：

```powershell
param([string]$Dir = '.', [int]$Top = 10)

$files = @(Get-ChildItem -LiteralPath $Dir -Recurse -File -ErrorAction SilentlyContinue)

$files |
  Sort-Object Length -Descending |
  Select-Object -First $Top `
    FullName,
    @{ Name = 'MB'; Expression = { [math]::Round($_.Length / 1MB, 2) } } |
  Format-Table -AutoSize

$totalBytes = ($files | Measure-Object -Property Length -Sum).Sum
Write-Output ("File count: {0}, Total size: {1} MB" -f $files.Count, [math]::Round($totalBytes / 1MB, 2))
```

## 本机实测：扫描含多层子目录的测试目录

我们在临时目录下构造了 4 个文件（根目录放 300 KB 和一个小文本，子目录 `logs` 放 180 KB，嵌套子目录 `logs\sub` 放 80 KB），执行递归排序和汇总：

```powershell
Get-ChildItem $dir -Recurse -File | Sort-Object Length -Descending
```

```text

File                    KB
----                    --
\big-video.tmp      300.00
\logs\app.log       180.00
\logs\sub\debug.log  80.00
\note.txt             0.00


Total MB = 0.55
```

![PowerShell 找大文件：递归筛选排序并按目录统计占用空间 终端实测输出截图](/images/ps-find-large-files-output.png)

（上图输出列里的 `KB` 是按 `[math]::Round($_.Length/1KB,1)` 四舍五入保留一位小数显示的，最后一行 `Total MB = 0.55` 则是按总字节数除以 `1MB` 并四舍五入两位小数得到的：300+180+80 KB ≈ 560 KB ≈ 0.55 MiB。）

## 代码里的几个关键点与易错坑

### 1. `1KB` / `1MB` 是 PowerShell 内置常量

PowerShell 原生认得存储单位后缀：`1KB = 1024`、`1MB = 1048576`（1024 的平方）、`1GB = 1073741824`。所以写 `$_.Length / 1MB` 就是标准的 MiB 换算，不用再手写 `1048576` 这种容易数错零的数字。`Length` 属性对文件来说是字节数（`-File` 参数排除了目录——目录对象在 PowerShell 里没有统一的字节 `Length` 属性，直接对目录求和大小会漏算）。

### 2. 加 `-File` 和 `-ErrorAction SilentlyContinue` 很重要

- `-File`（PS 3.0+）：只返回文件、不返回目录项，排序和统计大小才不会出错；
- `-ErrorAction SilentlyContinue`：扫描系统盘或别人目录时，总会遇到一些「拒绝访问」的子文件夹，不加这个参数会刷屏一堆红字错误。注意它在 PS 里属于非终止错误（所以这里会静默跳过无权限目录继续扫描，想知道哪些目录被跳过了可以去掉它观察）。

### 3. 按类型快速过滤：`-Filter` 比 `-Include` 快得多

如果只想找最大的 `.zip`、`.log` 或视频文件，加一个参数在文件系统层先过滤掉无关文件，比在 PowerShell 管道里用 `Where-Object` 事后过滤快得多：

```powershell
# 推荐：-Filter 由底层文件系统接口筛选，速度快
Get-ChildItem -Path 'D:\' -Recurse -File -Filter '*.zip' -ErrorAction SilentlyContinue |
  Sort-Object Length -Descending | Select-Object -First 10 FullName, Length

# 不推荐：-Include 在不带通配符的路径下行为容易让人意外（例如漏掉子目录文件），且筛选时机靠后
# Get-ChildItem -Path 'D:\Downloads' -Recurse -Include '*.zip'
```

### 4. 想统计「每个一级子文件夹各自占多少空间」怎么办

上面的脚本是找单个最大文件；如果想知道 `C:\Users\你` 下面每个子目录谁最占地方，可以按父目录分组汇总（用 `[System.IO.Path]::GetDirectoryName` 或取相对层级）：

```powershell
Get-ChildItem -Path $Dir -Recurse -File -ErrorAction SilentlyContinue |
  Group-Object { $_.DirectoryName.Replace($Dir, '') } |
  ForEach-Object {
    [pscustomobject]@{
      Folder = $_.Name
      SizeMB = [math]::Round((($_.Group | Measure-Object Length -Sum).Sum / 1MB), 1)
    }
  } | Sort-Object SizeMB -Descending | Format-Table -AutoSize
```

这个分组汇总扫描的文件数多时（比如十几万个文件）会花十几秒到几十秒，因为要对每个文件做一次字符串替换建组，大目录下耐心等它跑完即可。

## 常见报错与排查对照

扫描磁盘找大文件在语法层面没几行代码，真正耗时或出错的点在于权限拒绝、符号链接循环、路径长度和统计口径：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 递归扫描报 Access to the path ... is denied 且脚本中断 | 目录树里存在无读取权限的系统目录（如其他用户的 AppData、System Volume Information） | 加 -ErrorAction SilentlyContinue 跳过不可读目录，并把 -ErrorAction 配合 $Error 检查或日志记录确认漏扫范围可接受 |
| 扫描包含目录联接（Junction）或符号链接的目录时，同一批文件被重复统计好几遍 | PowerShell 5.1 或旧参数写法跟随 ReparsePoint 递归进入链接目标，可能跨盘重复甚至形成环 | PS 7 扫描时加 -FollowSymlink:$false 或显式过滤 Attributes 不含 ReparsePoint 的目录；确认用 -Attributes 条件排除 |
| 路径特别深的 node_modules 或工作区报路径长度超过限制（260 字符） | Windows 传统 Win32 MAX_PATH 限制在未开启长路径支持或 .NET Framework 老 API 下仍会触发 | PowerShell 7 使用 .NET 长路径支持较好；脚本路径参数改用 \?\ 前缀或先 New-PSDrive 映射到深层目录 |
| 按大小分组找重复文件，把大小相同但内容不同的视频/镜像误判成重复文件 | 文件大小相等只是重复的必要非充分条件（不同内容完全可以恰好一样大） | 先按 Length 分组筛出候选，再只对候选算 SHA256 二次确认——直接对全部文件哈希则纯属浪费磁盘 IO |
| 统计各目录占用空间之和比磁盘属性显示的已用空间小很多 | 硬链接（HardLink）同一份数据多个目录项会被重复计数；稀疏文件按逻辑长度 Length 算远大于实际占用簇数 | 明确统计口径是「逻辑文件大小总和」还是「实际磁盘占用」；清理前对重复文件优先用硬链接合并而不是直接删 |

## 进阶实战：先按大小粗筛再哈希确认的磁盘去重审计脚本

对目录里所有文件无差别算 SHA256，在海量小文件场景下 90% 的哈希计算都是浪费。专业去重工具（如 rmlint、czkawka）的标准做法是「尺寸分组 → 仅对尺寸重复的候选算哈希 → 按哈希分组确认」。下面脚本故意放了 5 个同尺寸候选（其中 1 个大小相同但内容不同）和 2 个尺寸唯一的文件，验证只哈希必要的文件并算出真实可回收空间。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$work = Join-Path ([IO.Path]::GetTempPath()) ('dedup-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $work | Out-Null
$script:hashCalls = 0

function Get-TrackedHash {
    param([string]$Path)
    $script:hashCalls++
    (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
}

try {
    foreach ($d in 'a', 'b', 'c') { New-Item -ItemType Directory -Path (Join-Path $work $d) | Out-Null }
    $contentX = New-Object byte[] 4096
    for ($i = 0; $i -lt 4096; $i++) { $contentX[$i] = [byte]($i % 251) }
    $contentY = New-Object byte[] 4096
    for ($i = 0; $i -lt 4096; $i++) { $contentY[$i] = [byte](($i * 3) % 251) }
    if (($contentX -join ',') -eq ($contentY -join ',')) { $contentY[0] = 250 }

    [IO.File]::WriteAllBytes((Join-Path $work 'a/dup1.bin'), $contentX)
    [IO.File]::WriteAllBytes((Join-Path $work 'b/copy of dup1.dat'), $contentX)
    [IO.File]::WriteAllBytes((Join-Path $work 'c/same-size-other.bin'), $contentY)
    $contentZ = New-Object byte[] 8192
    [IO.File]::WriteAllBytes((Join-Path $work 'a/big1.log'), $contentZ)
    [IO.File]::WriteAllBytes((Join-Path $work 'b/big1-copy.log'), $contentZ)
    [IO.File]::WriteAllBytes((Join-Path $work 'c/single-100B.txt'), (New-Object byte[] 100))
    [IO.File]::WriteAllBytes((Join-Path $work 'c/single-200B.txt'), (New-Object byte[] 200))

    $files = @(Get-ChildItem -LiteralPath $work -Recurse -File)
    $sizeGroups = $files | Group-Object Length | Where-Object { $_.Count -gt 1 }
    $candidates = @($sizeGroups | ForEach-Object { $_.Group })
    Write-Output ("total_files={0} size_candidates={1} skipped_by_size={2}" -f $files.Count, $candidates.Count, ($files.Count - $candidates.Count))

    $dupGroups = $candidates | Group-Object { Get-TrackedHash -Path $_.FullName } | Where-Object { $_.Count -gt 1 }
    $totalWaste = 0L
    foreach ($g in $dupGroups) {
        $len = $g.Group[0].Length
        $waste = $len * ($g.Count - 1)
        $totalWaste += $waste
        $rel = $g.Group | ForEach-Object { $_.FullName.Substring($work.Length + 1) }
        Write-Output ("dup size={0}B reclaim={1}B files=[{2}]" -f $len, $waste, ($rel -join ', '))
    }
    Write-Output ("hash_calls={0} total_reclaim_bytes={1}" -f $script:hashCalls, $totalWaste)
    if ($script:hashCalls -ne 5 -or $totalWaste -ne 12288) { throw 'dedup math mismatch' }

    $cutoff = (Get-Date).AddDays(-7)
    $null = New-Item -ItemType File -Path (Join-Path $work 'old.tmp') -Force
    (Get-Item -LiteralPath (Join-Path $work 'old.tmp')).LastWriteTime = $cutoff.AddDays(-2)
    $old = @(Get-ChildItem -LiteralPath $work -File | Where-Object { $_.LastWriteTime -lt $cutoff })
    Write-Output ("older_than_7d_count={0} file={1}" -f $old.Count, ($old.Name -join ','))
    Write-Output 'ALL_ASSERTIONS_PASSED'
} finally {
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}
```

这段输出由脚本在 PowerShell 7.7.1 环境中真实运行产生，执行退出码为 0，各段数字均可与脚本中的断言对应：

```text
total_files=7 size_candidates=5 skipped_by_size=2
dup size=8192B reclaim=8192B files=[a\big1.log, b\big1-copy.log]
dup size=4096B reclaim=4096B files=[a\dup1.bin, b\copy of dup1.dat]
hash_calls=5 total_reclaim_bytes=12288
older_than_7d_count=1 file=old.tmp
ALL_ASSERTIONS_PASSED
```

输出里 `total_files=7 size_candidates=5 skipped_by_size=2` 说明两个独有尺寸的文件连哈希都没碰过，最终 `hash_calls=5` 精确等于候选数。更有说服力的是 4096 字节那一组：`c/same-size-other.bin` 大小同样是 4096 字节但内容不同，经过 SHA256 二次分组后被正确排除，没有和 `a/dup1.bin`、`b/copy of dup1.dat` 混在一起；最终只找出两组真重复（8192B 一组、4096B 一组），可安全回收的字节数是每组保留 1 份后的总和 `8192 + 4096 = 12288`（`total_reclaim_bytes=12288`）。末尾顺带演示了按 `LastWriteTime` 筛选超过 7 天未修改的清理候选，真正删除前建议先输出完整路径人工确认或导出 CSV。

## 方案对比与使用时机

找大文件只是磁盘清理的第一步，安全清理还需要去重确认、年龄判断和权限/链接边界意识。

- 快速看某个盘/目录里最占空间的 Top N 文件：`Get-ChildItem -File -Recurse` 加 `-Filter` 按后缀预筛（比 `-Include` 快），排序后取前 N 个导出表格最直观。
- 给目录做重复文件清理候选分析：先按 `Length` 分组只留 `Count -gt 1` 的候选再算哈希确认，避免大小相同内容不同的文件被误合并误删。
- 全盘扫描系统盘或用户目录：加 `-ErrorAction SilentlyContinue` 跳过无权限系统目录，并留意 Junction/符号链接是否会导致跨盘重复统计或递归环路。
- 清理下载目录或临时日志文件：把「超过 N 天未修改（`LastWriteTime`）」和「大小阈值」一起过滤，并先把候选路径导出 CSV 人工抽查后再执行删除。
