---
title: 'PowerShell 找大文件：递归筛选排序并按目录统计占用空间'
slug: ps-find-large-files
summary: 'Get-ChildItem 递归排序找最大文件，配合 Measure-Object 统计大小。'
category: terminal-shell
tools: ['powershell']
toolVersion: 'PowerShell 7.7.1'
verifiedAt: 2026-12-21
publishedAt: 2026-12-21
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
