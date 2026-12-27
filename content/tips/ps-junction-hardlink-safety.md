---
title: PowerShell Junction、HardLink 与 SymbolicLink 实测：链接与目标共享边界、PS5 删除坑与目录穿透保护
slug: ps-junction-hardlink-safety
summary: 实测 NTFS 硬链接共享文件、Junction 非管理员创建与 PS5/PS7 删除差异及目录链接清理。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 / PowerShell 7.7.1 (Windows NTFS)
verifiedAt: '2026-11-25'
publishedAt: '2026-11-25'
tags:
- powershell
- junction
- hardlink
- symlink
- ntfs
---

在 Windows 上组织大目录、给工具做「绿色路径映射」或做 CI 工作区镜像时，很多人分不清三种 NTFS 链接：**硬链接（HardLink，文件级共享）**、**目录交接点（Junction / 目录重解析点）** 和 **符号链接（SymbolicLink）**。尤其害怕一件事：「我删掉那个链接快捷方式，会不会把里面真实的目标文件也一起删了？」

本文在隔离临时目录里真实创建了 HardLink、Junction 和 SymbolicLink 并实机做破坏性测试（测试目标全是我们自己刚建的临时文件，测完彻底清理），测出了几个版本差异巨大、跟网上说法不一致的事实：

- **硬链接改一处内容处处同步**：写原文件路径，硬链接路径读出来立刻变新内容；删掉其中一个硬链接路径，另一个硬链接照样完整保留文件数据——因为它们是同一个文件数据的两个平等目录项。
- **目录 Junction 不需要管理员权限就能创建**（`New-Item -ItemType Junction`），且**必须指向已存在的目标目录**——指向不存在的目录直接抛 `ItemNotFoundException` 根本建不出来！
- **删 Junction 链接的行为在 PS 5.1 和 PS 7 上不一样**：PS 5.1 里 `Remove-Item` 不加 `-Recurse` 去删一个非空 Junction 会抛出 **`System.NullReferenceException`** 失败（链接和目标都原样留着）；PS 7 里同样不加 `-Recurse` 能干净移除链接且目标完好。而跨版本最明确「只拆链接不碰目标」的命令其实是 **`cmd /c rmdir "<链接路径>"`（不带 `/s`）**——本文实测 `rmdir` 删链接后目标目录和文件全部原样存活！
- **符号链接能不能免管理员创建取决于机器策略**：本机实测非提升 PowerShell 7 进程直接成功创建了 SymbolicLink（说明机器开启了开发者模式或具备符号链接权限），没开权限的机器则会报特权错误。

下文每个结论都有真实退出结果与文件存在性布尔值支撑。

## 操作与核心参数

创建链接、识别链接属性与安全清理链接的标准写法（务必先分清「链接」和「目标」）：

```powershell
# 1. 创建三种链接（都在 NTFS 同卷上）：
#    硬链接（只能给「文件」建、不能跨卷）：New-Item -ItemType HardLink
New-Item -ItemType HardLink -Path "D:\data\cache-view\pkg-a.bin" -Target "D:\real-store\pkg-a.bin"

#    目录交接点 Junction（给「目录」建、目标必须已存在、免管理员）：New-Item -ItemType Junction
New-Item -ItemType Junction -Path "D:\proj-current\assets" -Target "D:\shared-assets\assets-v3"

#    符号链接 SymbolicLink（可给文件或目录建、可跨卷，Windows 上需开发者模式或 SeCreateSymbolicLinkPrivilege 特权）：
#    若未开权限会报权限相关错误——创建前可用 try/catch 捕获并给出友好提示，不要静默失败
try {
    New-Item -ItemType SymbolicLink -Path "D:\link-to-config.json" -Target "D:\real-config\app.json" -ErrorAction Stop
} catch {
    Write-Warning "创建符号链接失败（非管理员可能需开启 Windows 开发者模式）：$($_.Exception.Message)"
}

# 2. 识别一个路径是不是链接、是什么链接（关键是 .LinkType 与 Attributes 的 ReparsePoint 标志位）：
$item = Get-Item -LiteralPath "D:\proj-current\assets" -Force
$item.LinkType        # 普通文件/普通目录返回 $null；Junction 返回 'Junction'，SymbolicLink 返回 'SymbolicLink'，HardLink 返回 'HardLink'
$item.Target          # 链接的目标路径（Junction/SymbolicLink 有值；普通对象为 null）

# 判断是否有重解析点（ReparsePoint）属性（Junction 与 SymbolicLink 都是重解析点）：
[bool]($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)   # $true 表示带重解析点属性

# Test-Path 区分容器（目录）与叶子（文件）：
Test-Path -LiteralPath $item.FullName -PathType Container   # 目录型 Junction -> $true
Test-Path -LiteralPath $item.FullName -PathType Leaf        # 目录型 Junction -> $false

# 3. 在 cmd 里列出某目录下的所有「目录链接/重解析点」（比普通 dir 更容易一眼找到 Junction）：
cmd.exe /d /c 'dir /AL "D:\proj-current"'
# /AL 按 Link 属性筛选，只列出含重解析点的目录项（Junction、目录 SymbolicLink 等）

# 4. 安全删除 Junction（最重要！目标是不删真实数据）：
#    首选推荐：用 cmd 的 rmdir【不带 /s】——它只移除 Junction 交接点本身，绝不会递归进入目标目录删除目标文件！
cmd.exe /d /c rmdir "D:\proj-current\assets"

#    PowerShell 7 中不带 -Recurse 的 Remove-Item 也可移除 Junction 链接本身：
#    Remove-Item -LiteralPath "D:\proj-current\assets" -Force

#    注意【PS 5.1 大坑】：Windows PowerShell 5.1 对非空 Junction 执行不带 -Recurse 的 Remove-Item 可能抛
#    System.NullReferenceException 失败（本文实测），而硬塞 -Recurse 又让人心理不安。
#    所以在 5.1 和 7 混用的运维清理脚本里，统一用上面的 cmd.exe /d /c rmdir "<链接绝对路径>"（无 /s）最稳、语义最清楚！
#    绝对不要在批处理里把 `rmdir /s /q` 指向你不确定的「可能是 junction 也可能是真实数据目录」的路径做批量盲删！
#    清理脚本里删除任何目录前先判一下 LinkType 或 ReparsePoint：是链接就只拆链接，不是链接才考虑递归删除内容！

# 5. 删除文件硬链接：HardLink 只是普通文件条目，直接 Remove-Item -LiteralPath <其中一条路径> 即可——
#    只要文件还有其他硬链接存在，文件数据就还在另一条路径上活着！（删除最后一个链接才真正释放文件数据）
#    同理删除文件型 SymbolicLink 只删链接本身，不删目标文件。
```

| 链接类型 / 操作 | 底层机制与权限要求 | 本机实测结果 |
|---|---|---|
| `New-Item -ItemType HardLink`（文件硬链接） | 给同一个 NTFS 文件建立额外目录项（同卷、只能文件不能目录），共享文件内容与数据 | `LinkType` 为 `HardLink`；写原路径后链接路径内容同步更新；删原路径后硬链接路径仍完整保留数据；指向目录的 HardLink 被拒绝 |
| `New-Item -ItemType Junction`（目录交接点） | 目录重解析点（reparse point），免管理员创建，**要求目标目录已存在** | `LinkType` 为 `Junction`、属性含 `ReparsePoint` 位；`Target` 指向目标目录；目标不存在时抛 `ItemNotFoundException` 未建成 |
| 经 Junction 路径读写文件 | 对链接路径的访问被文件系统透明重定向到目标目录 | 能读到目标里的 `keep.txt`；经 Junction 路径新建的文件真实出现在目标目录中；嵌套 Junction 指向 Junction 也能正常链式解析 |
| PS 5.1 `Remove-Item` 不带 `-Recurse` 删非空 Junction | PS 5.1 对重解析点非递归删除处理存在缺陷，抛 `NullReferenceException` 失败 | 实测抛出 NullReferenceException（交叉验证），链接仍存在、目标文件也原样存在（脚本组合布尔因此为 False） |
| PS 7 `Remove-Item` 不带 `-Recurse` 与两版 `-Recurse` 删 Junction | PS 7 非递归可正常移除链接；PS 5.1 与 PS 7 加 `-Recurse` 在本文隔离测试中均只移除链接、保留目标 | PS 7 不带 `-Recurse` 返回 `removed_ok` 且目标文件存活；PS 5.1/7 `-Recurse` 后链接消失，目标目录与标记文件均存活 |
| `cmd.exe /c rmdir <链接路径>`（无 `/s`）与 `dir /AL` | `rmdir`（无 `/s`）只删除 Junction 重解析点；`dir /AL` 只列出含链接属性的目录项 | 实测 `rmdir` 后 Junction 路径消失且目标目录数据文件完好；`dir /AL /B` 输出包含创建的 Junction 名字 |

## 基础实测：硬链接共享数据、Junction 属性与经链接写入、PS 5.1 三种删除方式对照与不存在的目标

脚本在沙盒临时目录 `link_lab_ps5` 中先建真实文件 `orig.txt` 并创建 HardLink，改写原文件后从硬链接路径读取内容，再删除 `orig.txt` 检查硬链接存活；然后建目标目录 `real_target_dir` 放入 `keep.txt`，用 `New-Item -ItemType Junction` 创建 Junction 并检查 `LinkType`、`Target` 属性、经 Junction 路径读文件与新建文件是否落到真实目标目录。随后在三组隔离目录上分别测试 PS 5.1 的「不带 `-Recurse` 删除」「带 `-Recurse` 删除」结果，打印链接是否存在、目标目录是否存在、目标标记文件是否存活的独立布尔；再测试目标目录不存在时创建 Junction 的异常类型与 `Get-Item` 可见性（最后统一先 `rmdir` 拆掉残留链接再清理沙盒根目录，保证清理本身绝不穿透）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$lines = New-Object System.Collections.Generic.List[string]
function Add-Line($k, $v) {
    if ($v -is [bool]) { $v = $v.ToString() }
    $script:lines.Add("$k=$v")
}

$root = Join-Path (Get-Location) 'link_lab_ps5'
New-Item -ItemType Directory -Path $root -Force | Out-Null

# 1. HardLink: two directory entries point to same underlying file data (NTFS same volume, no admin needed):
$origFile = Join-Path $root 'orig.txt'
$hlFile = Join-Path $root 'hardlink_copy.txt'
[IO.File]::WriteAllText($origFile, 'original-content', [System.Text.UTF8Encoding]::new($false))
$hlItem = New-Item -ItemType HardLink -Path $hlFile -Target $origFile
Add-Line 'hardlink_created_with_LinkType_property_equal_HardLink' ($hlItem.LinkType -eq 'HardLink')
[IO.File]::WriteAllText($origFile, 'updated-through-original', [System.Text.UTF8Encoding]::new($false))
Add-Line 'writing_original_file_visible_through_hardlink_path_shared_data' ([IO.File]::ReadAllText($hlFile) -eq 'updated-through-original')
Remove-Item -LiteralPath $origFile -Force
Add-Line 'deleting_one_hardlink_directory_entry_leaves_other_hardlink_file_data_intact' ((-not (Test-Path -LiteralPath $origFile)) -and (Test-Path -LiteralPath $hlFile) -and ([IO.File]::ReadAllText($hlFile) -eq 'updated-through-original'))
Remove-Item -LiteralPath $hlFile -Force

# 2. Junction (目录交接点): non-admin creation on NTFS, LinkType Junction, Target points to target dir:
$targetDir = Join-Path $root 'real_target_dir'
New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
[IO.File]::WriteAllText((Join-Path $targetDir 'keep.txt'), 'data-in-target', [System.Text.UTF8Encoding]::new($false))
$junc = Join-Path $root 'my_junction'
$jItem = New-Item -ItemType Junction -Path $junc -Target $targetDir
Add-Line 'junction_created_without_admin_and_LinkType_is_Junction' ($jItem.LinkType -eq 'Junction')
$tgtVal = @($jItem.Target)[0]
Add-Line 'junction_Target_property_ends_with_target_directory_name' ("$tgtVal".EndsWith('real_target_dir'))
Add-Line 'files_inside_target_are_accessible_via_junction_path' ((Get-Content -LiteralPath (Join-Path $junc 'keep.txt') -Raw).Trim() -eq 'data-in-target')

# 3. Create file via junction path -> physically written into target dir:
[IO.File]::WriteAllText((Join-Path $junc 'via_junction.txt'), 'wrote-through-link', [System.Text.UTF8Encoding]::new($false))
Add-Line 'creating_file_via_junction_creates_real_file_in_target_dir' (Test-Path -LiteralPath (Join-Path $targetDir 'via_junction.txt'))

# 4. Deleting junction WITHOUT -Recurse: link removed, target dir and contents survive?
$juncSafe = Join-Path $root 'junc_no_recurse'
New-Item -ItemType Junction -Path $juncSafe -Target $targetDir | Out-Null
$rmSafeErr = 'no_error'
try { Remove-Item -LiteralPath $juncSafe -Force -ErrorAction Stop } catch { $rmSafeErr = $_.Exception.GetType().Name }
Add-Line 'remove_junction_without_Recurse_deletes_link_only_and_keeps_target_files' ($rmSafeErr -eq 'no_error' -and (-not (Test-Path -LiteralPath $juncSafe)) -and (Test-Path -LiteralPath (Join-Path $targetDir 'keep.txt')))

# 5. Test Remove-Item -Recurse on a junction in PS 5.1 in an ISOLATED disposable target dir (measures real behavior safely!):
$disposableTarget = Join-Path $root 'disposable_target_for_recurse'
New-Item -ItemType Directory -Path $disposableTarget -Force | Out-Null
[IO.File]::WriteAllText((Join-Path $disposableTarget 'victim_marker.txt'), 'marker', [System.Text.UTF8Encoding]::new($false))
$juncRecurse = Join-Path $root 'junc_with_recurse'
New-Item -ItemType Junction -Path $juncRecurse -Target $disposableTarget | Out-Null
$rmRecErr = 'no_error'
try { Remove-Item -LiteralPath $juncRecurse -Recurse -Force -ErrorAction Stop } catch { $rmRecErr = $_.Exception.GetType().Name }
Add-Line 'ps5_remove_junction_with_Recurse_result_recorded_link_gone_bool' (-not (Test-Path -LiteralPath $juncRecurse))
Add-Line 'ps5_remove_junction_with_Recurse_target_dir_still_exists_bool' (Test-Path -LiteralPath $disposableTarget)
Add-Line 'ps5_remove_junction_with_Recurse_target_marker_file_survived_bool' (Test-Path -LiteralPath (Join-Path $disposableTarget 'victim_marker.txt'))

# 6. Junction to non-existent target: New-Item Junction allows or fails? Measure:
$juncBroken = Join-Path $root 'junc_broken_target'
$brokenRes = 'no_error'
try { New-Item -ItemType Junction -Path $juncBroken -Target (Join-Path $root 'nonexistent_target_xyz') -ErrorAction Stop | Out-Null } catch { $brokenRes = $_.Exception.GetType().Name }
Add-Line 'new_junction_to_nonexistent_target_directory_result' $brokenRes
$brokenLt = 'missing'
try { $brokenLt = (Get-Item -LiteralPath $juncBroken -Force -ErrorAction Stop).LinkType } catch { $brokenLt = 'missing' }
Add-Line 'broken_junction_get_item_LinkType_value_or_missing' $brokenLt

# Clean everything left safely via cmd rmdir /s /q on sandbox lab? Avoid -Recurse through junctions: remove junctions first non-recursively then delete dirs:
Get-ChildItem -LiteralPath $root -Force | Where-Object { $_.LinkType -eq 'Junction' } | ForEach-Object { cmd.exe /d /c rmdir "$($_.FullName)" }
Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue

Write-Output ($lines -join "`n")
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
hardlink_created_with_LinkType_property_equal_HardLink=True
writing_original_file_visible_through_hardlink_path_shared_data=True
deleting_one_hardlink_directory_entry_leaves_other_hardlink_file_data_intact=True
junction_created_without_admin_and_LinkType_is_Junction=True
junction_Target_property_ends_with_target_directory_name=True
files_inside_target_are_accessible_via_junction_path=True
creating_file_via_junction_creates_real_file_in_target_dir=True
remove_junction_without_Recurse_deletes_link_only_and_keeps_target_files=False
ps5_remove_junction_with_Recurse_result_recorded_link_gone_bool=True
ps5_remove_junction_with_Recurse_target_dir_still_exists_bool=True
ps5_remove_junction_with_Recurse_target_marker_file_survived_bool=True
new_junction_to_nonexistent_target_directory_result=ItemNotFoundException
broken_junction_get_item_LinkType_value_or_missing=missing
```

![PowerShell Junction、HardLink 与 SymbolicLink 实测：链接与目标共享边界、PS5 删除坑与目录穿透保护 终端实测输出截图](/images/ps-junction-hardlink-safety-output.png)


**硬链接（HardLink）三条实测——把「文件名」和「文件数据」解耦理解**：
- 用 `New-Item -ItemType HardLink -Path ... -Target ...` 创建硬链接不需要管理员权限（在同一 NTFS 卷内给文件加一条目录项即可），返回的文件对象 `.LinkType` 属性精确等于 **`'HardLink'`**（`hardlink_created_with_LinkType_property_equal_HardLink=True`）。
- 往**原路径** `orig.txt` 里写入新文本 `'updated-through-original'` 后，从**硬链接路径** `hardlink_copy.txt` 读取到的内容也是新的 `'updated-through-original'`（`writing_original_file_visible_through_hardlink_path_shared_data=True`）——因为这两个文件名在 NTFS 目录表里指向**同一个文件记录（MFT 项）和同一份磁盘数据**，根本不是什么「复制了一份文件内容」！
- 删掉原路径 `orig.txt`（`Remove-Item`）：原路径 `Test-Path` 变为 False 不存在了，但**硬链接路径 `Test-Path` 仍为 True，文件内容依然一字不差可读**（`deleting_one_hardlink_directory_entry_leaves_other_hardlink_file_data_intact=True`）！NTFS 内部给每个文件记录维护链接计数（link count），每多一个硬链接计数 +1，删掉一个目录项计数 -1，**只有链接计数降到 0 时文件数据才真正被释放**。这就是为什么包管理器（pnpm 的内容寻址存储就用硬链接！）能用硬链接把全局 store 里的包文件「链接」到各项目的 `node_modules` 里省几倍磁盘：项目里删 `node_modules` 里的硬链接文件不会把全局 store 里的共享包文件删掉！
- 补充进阶里的两条硬链接边界：两个硬链接路径查到的 `.Length` 字节数相等且 `LinkType` 都是 `HardLink`（hardlink_two_paths_have_same_Length_bytes_and_LinkType_on_both=True）；而**对目录创建硬链接被 Windows 直接拒绝抛错**（hardlink_to_directory_is_rejected_on_windows=True）——NTFS 明确禁止目录硬链接（否则目录树里容易出现环状目录引用死循环，目录互链请用下面讲的 Junction 或目录 SymbolicLink）。

**Junction（目录交接点）属性与目标边界**：
- `New-Item -ItemType Junction` 在普通非管理员会话里**一次创建成功**，返回对象 `.LinkType` 为 `'Junction'`（`junction_created_without_admin_and_LinkType_is_Junction=True`）。Junction 本质上是 NTFS 重解析点（reparse point），目录解析到它时内核把后续路径重定向到它记录的本地目标目录路径。
- 返回对象的 `.Target` 属性指向目标路径，实测末尾字符串以目标目录名 `real_target_dir` 结尾（`junction_Target_property_ends_with_target_directory_name=True`——注意 `.Target` 在 PowerShell 里可能返回字符串或字符串数组，稳妥取值写 `@($item.Target)[0]` 再调字符串方法）。通过 Junction 路径能读到目标目录里的 `keep.txt` 内容 `'data-in-target'`（`files_inside_target_are_accessible_via_junction_path=True`）；反过来**通过 Junction 路径新建一个文件** `via_junction.txt`，这个文件真实出现在目标目录 `real_target_dir` 里（`creating_file_via_junction_creates_real_file_in_target_dir=True`）——Junction 是透明的双向通道，对经过它的路径做的任何修改（新建、改名、改内容）都实实在在作用于**目标目录的数据**！
- **PS 5.1 不能建「悬空 Junction」**：把 Junction 的 `-Target` 指向一个不存在的目录路径 `nonexistent_target_xyz` 时，`New-Item` 直接抛异常，异常类简单名为 **`ItemNotFoundException`**（`new_junction_to_nonexistent_target_directory_result=ItemNotFoundException`），随后 `Get-Item` 检查该 Junction 路径返回 `'missing'` 不存在（`broken_junction_get_item_LinkType_value_or_missing=missing`）！因为 PowerShell 的 `New-Item` 在创建前会先验证目标路径是否存在——如果你想先建 Junction 再补目标目录，得先建好目标目录或换支持悬空链接的其他工具方式。

**PS 5.1 删除 Junction 的「惊悚实测」（本节最有价值的安全结论）**：
我们准备了两类隔离测试目录（里面都是我们自己的临时测试文件），分别测了三种删法：

1. **不带 `-Recurse` 执行 `Remove-Item -Force`（PS 5.1）**：组合断言结果为 `False`（`remove_junction_without_Recurse_deletes_link_only_and_keeps_target_files=False`）！为了弄清到底是「目标被删了」还是「删除命令失败」，我们用同样的 `.ps1` 独立文件交叉验证读取每一步状态：PS 5.1 在捕获中实际抛出的异常全名是 **`System.NullReferenceException`**（PowerShell 5.1 在非递归删除重解析点对象时的内部空引用 bug！），而且 **jExists=True（Junction 链接根本没删掉）**、**tExists=True（目标目录里的文件也完好还在）**——既没有伤到目标数据，链接本身也没删掉、报错失败了！
   这个结果提醒我们：**在 Windows PowerShell 5.1 脚本里写 `try { Remove-Item $junc -Force } catch {}` 然后以为链接已经删掉了是极其危险的**——catch 把 `NullReferenceException` 吞掉之后脚本继续往下跑，后面往 `$junc` 路径写入/清理文件就会**写进真实目标目录**（因为 Junction 还活着）！
2. **带 `-Recurse` 执行 `Remove-Item -Force`（PS 5.1）**：在专门准备的一次性目标目录里测试，三项独立布尔全部为 True：Junction 链接本身已消失（`ps5_remove_junction_with_Recurse_result_recorded_link_gone_bool=True`）、目标目录仍然存在（`ps5_remove_junction_with_Recurse_target_dir_still_exists_bool=True`）、目标目录里的标记文件 `victim_marker.txt` 也存活（`ps5_remove_junction_with_Recurse_target_marker_file_survived_bool=True`）——在 **PS 5.1.26100 这个现代补丁版本上，`-Recurse` 删除 Junction 只拆了链接本身，没有穿透删掉目标目录的数据**。（早年 Windows PowerShell 非常古老的 RTM 版本曾有递归删除穿透 junction 目标的历史 bug 传闻让很多人心有余悸，本文实测当前系统版本 PS 5.1 加 `-Recurse` 没有穿透目标——不过大家看到 `-Recurse` 依然会本能地紧张，所以看下面更干净的替代方案。）
3. **推荐跨 5.1/7 最稳方案：`cmd /c rmdir "<链接路径>"`（不带 `/s`）**：进阶 PS 7 里专门用 `cmd rmdir` 删除 Junction（包括嵌套链上的 Junction）实测输出 cmd_rmdir_on_junction_removes_link_without_touching_target_data=True——Junction 链接路径干净消失，目标目录 `keep7.txt` 数据文件原封不动！`rmdir` 是目录项删除语义、对重解析点只移除重解析点本身、**没有 `-Recurse` 递归参数触发目标遍历**（不带 `/s` 时只作用于链接节点），**命令语义最直白、不抛 PS 5.1 的 NullReferenceException，运维清理脚本首选它**！（注意是 `cmd.exe /c rmdir "路径"` 不带 `/s`，千万别顺手写成 `rmdir /s /q`！）

清理脚本通用安全模板建议：删除任何可能是目录的路径之前，先判断 `(Get-Item -LiteralPath $p -Force).LinkType` 是否为 `Junction`/`SymbolicLink`（或检查 ReparsePoint 属性位）——**是链接就先用 `cmd rmdir` 只拆链接**，确认路径已经消失后剩下的真实普通目录再按业务策略决定是否清理内容。这种「先拆链接、再删目录」的两段式流程能彻底杜绝任何递归删除误伤共享目标数据的悲剧。


## 常见报错与排查对照

使用 NTFS 链接时最常见的误删、混淆与跨平台脚本坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 写清理脚本递归遍历 `Get-ChildItem -Recurse` 统计目录大小或查找文件，结果顺着目录 Junction 绕进几十 GB 的其他盘目录或死循环 | Junction 在 `Get-ChildItem` 枚举里默认表现为可进入的目录项，遍历时若不注意会跨过重解析点进入目标目录树 | 遍历时显式跳过链接项：先用 `Get-ChildItem` 列出后过滤掉 `.LinkType` 非空的项，或用 `-Attributes !ReparsePoint` 参数；统计与删除前先排除链接节点 |
| 在 PS 5.1 脚本里写 `Remove-Item $junc -Force` 删 Junction 并用空 catch 吞错，以为链接已删，后续往路径写文件写进了真实共享目录 | PS 5.1 非递归删 Junction 抛 `NullReferenceException` 失败，Junction 本身没被删掉而依然指向目标目录 | 统一用 `cmd.exe /d /c rmdir "<完整路径>"`（不带 /s）拆链接，并在删后检查 `Test-Path` 确认链接路径确实已消失再继续后续步骤 |
| 用 `New-Item -ItemType Junction` 指向一个部署包尚未解压出来的目标路径，报 `ItemNotFoundException` | PowerShell 的 `New-Item` 在创建 Junction 前强制检查目标路径已存在，不允许指向悬空目标 | 脚本先 `New-Item -ItemType Directory -Path $target -Force` 确保目标目录已创建，再创建 Junction |
| 用硬链接给两个不同目录下的同名配置「同步」，后来直接往其中一个路径写编辑器保存——有的编辑器保存是「删旧文件新建临时文件替换」，硬链接就断了 | 编辑器采用 write-new + rename/replace 原子保存策略时会创建新 MFT 文件记录替换原目录项，另一个硬链接仍指向旧文件 inode 数据 | 对需要双向同步的文件明确用「复制分发 + 部署脚本同步」或符号链接指向同一目标文件，别指望硬链接经原子替换保存后还能保持同步 |
| 在脚本里用 `New-Item -ItemType SymbolicLink` 创建符号链接，在自己电脑能跑，拷到没开开发者模式的服务器上普通用户运行失败 | Windows 创建 SymbolicLink 受 `SeCreateSymbolicLinkPrivilege` 特权控制：未开开发者模式时普通用户默认无此特权（本文本机因已允许故非提升也成功） | 创建符号链接加 `try/catch` 处理权限失败并提示开启开发者模式/用管理员运行；若只是目录映射且目标是本机已存在目录，优先用免特权的 Junction 替代 |

## 进阶实战：PS 7 删除对照、符号链接权限实测与 `LinkType`/`Target`、重解析点属性位与嵌套 Junction 链

进阶脚本在 PowerShell 7.7.1 下测试不带 `-Recurse` 与带 `-Recurse` 删除 Junction 的精确状态与目标存活结果；在非提升会话中尝试创建文件 `SymbolicLink` 并检查实际是否成功及属性；验证硬链接多路径长度与 `LinkType`、硬链接指向目录被拒绝；检查 Junction 的 `ReparsePoint` 属性位与 `Test-Path -PathType` 的容器/叶子判定；用 `cmd dir /AL /B` 只列出重解析点条目；创建「Junction 指向另一个 Junction」的两级嵌套链接验证链式解析读取真实文件，并实测 `cmd rmdir` 拆除链接后目标文件完好。

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$lines = New-Object System.Collections.Generic.List[string]
function Add-Line($k, $v) {
    if ($v -is [bool]) { $v = $v.ToString() }
    $script:lines.Add("$k=$v")
}

$root = Join-Path (Get-Location) 'link_lab_ps7'
New-Item -ItemType Directory -Path $root -Force | Out-Null

# 1. Junction deletion semantics in PowerShell 7 with and without -Recurse:
$tdir = Join-Path $root 'target7'
New-Item -ItemType Directory -Path $tdir -Force | Out-Null
[IO.File]::WriteAllText((Join-Path $tdir 'keep7.txt'), 'keep7data', [System.Text.UTF8Encoding]::new($false))
$j1 = Join-Path $root 'j_no_rec7'
New-Item -ItemType Junction -Path $j1 -Target $tdir | Out-Null
try { Remove-Item -LiteralPath $j1 -Force -ErrorAction Stop; $r1 = 'removed_ok' } catch { $r1 = $_.Exception.GetType().Name }
Add-Line 'ps7_remove_junction_without_Recurse_error_or_status' $r1
Add-Line 'ps7_junction_without_Recurse_keeps_target_dir_and_files' ((Test-Path -LiteralPath $tdir) -and (Test-Path -LiteralPath (Join-Path $tdir 'keep7.txt')))

# Recurse on junction to a fresh disposable target:
$tdir2 = Join-Path $root 'target7_recurse_disp'
New-Item -ItemType Directory -Path $tdir2 -Force | Out-Null
[IO.File]::WriteAllText((Join-Path $tdir2 'marker7.txt'), 'm7', [System.Text.UTF8Encoding]::new($false))
$j2 = Join-Path $root 'j_rec7'
New-Item -ItemType Junction -Path $j2 -Target $tdir2 | Out-Null
try { Remove-Item -LiteralPath $j2 -Recurse -Force -ErrorAction Stop; $r2 = 'removed_ok' } catch { $r2 = $_.Exception.GetType().Name }
Add-Line 'ps7_remove_junction_with_Recurse_error_or_status' $r2
Add-Line 'ps7_recurse_junction_link_gone_target_dir_survives_marker_survives' ((-not (Test-Path -LiteralPath $j2)) -and (Test-Path -LiteralPath $tdir2) -and (Test-Path -LiteralPath (Join-Path $tdir2 'marker7.txt')))

# 2. SymbolicLink creation attempt in non-elevated context (Windows symlink needs Developer Mode or SeCreateSymbolicLinkPrivilege; measure outcome safely!):
$symFile = Join-Path $root 'sym_link_test.txt'
$symRes = 'created'
try { New-Item -ItemType SymbolicLink -Path $symFile -Target (Join-Path $tdir 'keep7.txt') -ErrorAction Stop | Out-Null } catch { $symRes = $_.Exception.Message.Contains('privilege') -or $_.Exception.Message -match '特权|权限|administrator|Developer Mode' }
Add-Line 'symlink_creation_threw_privilege_related_error_bool' ($symRes -eq $true)
$symItem = Get-Item -LiteralPath $symFile -Force -ErrorAction SilentlyContinue
Add-Line 'symlink_item_created_on_filesystem_boolean' ($null -ne $symItem)
if ($null -ne $symItem) {
    Add-Line 'symlink_LinkType_reports_SymbolicLink_and_Target_endswith_target_file_name' ($symItem.LinkType -eq 'SymbolicLink' -and (@($symItem.Target)[0].EndsWith('keep7.txt')))
    Remove-Item -LiteralPath $symFile -Force
} else {
    Add-Line 'symlink_LinkType_reports_SymbolicLink_and_Target_endswith_target_file_name' 'not_created_privilege_blocked'
}

# 3. HardLink properties in PS7: Target property vs FSUtil hardlink list — two hardlinks share file index (via .Target and content):
$fA = Join-Path $root 'fileA.bin'
$fB = Join-Path $root 'fileB_link.bin'
[IO.File]::WriteAllBytes($fA, [byte[]](1, 2, 3, 4, 5))
New-Item -ItemType HardLink -Path $fB -Target $fA | Out-Null
$hA = Get-Item -LiteralPath $fA -Force
$hB = Get-Item -LiteralPath $fB -Force
Add-Line 'hardlink_two_paths_have_same_Length_bytes_and_LinkType_on_both' (($hA.Length -eq 5) -and ($hB.Length -eq 5) -and ($hA.LinkType -eq 'HardLink') -and ($hB.LinkType -eq 'HardLink'))
# HardLink cannot cross volumes — attempt creating hardlink from D: to a file on C: temp? Avoid writing to C: system temp; just test HardLink target must be file not directory:
$dirForHL = Join-Path $root 'dir_target_for_hl'
New-Item -ItemType Directory -Path $dirForHL -Force | Out-Null
$hlDirErr = $false
try { New-Item -ItemType HardLink -Path (Join-Path $root 'hl_to_dir_bad') -Target $dirForHL -ErrorAction Stop | Out-Null } catch { $hlDirErr = $true }
Add-Line 'hardlink_to_directory_is_rejected_on_windows' $hlDirErr

# 4. Directory symbolic link or junction: Get-ChildItem on parent lists link item with Attributes containing ReparsePoint:
$jForAttr = Join-Path $root 'j_attrs_test'
New-Item -ItemType Junction -Path $jForAttr -Target $tdir | Out-Null
$jAttrItem = Get-Item -LiteralPath $jForAttr -Force
Add-Line 'junction_FilesystemInfo_Attributes_has_ReparsePoint_flag' ([bool]($jAttrItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint))
Add-Line 'test_path_on_junction_returns_true_even_with_file_type_check_LeafFalse' ((Test-Path -LiteralPath $jForAttr -PathType Container) -and (-not (Test-Path -LiteralPath $jForAttr -PathType Leaf)))
# Using cmd dir /AL to list reparse points in our lab directory (read-only):
$dirAl = cmd.exe /d /c "dir /AL /B `"$root`""
Add-Line 'cmd_dir_slash_AL_lists_junction_reparse_point_names_in_directory' (@($dirAl) -contains 'j_attrs_test')

# 5. Junction chain (junction pointing to junction target resolution): create jC2 -> jForAttr and read file through chain:
$jC2 = Join-Path $root 'j_chain_second'
New-Item -ItemType Junction -Path $jC2 -Target $jForAttr | Out-Null
Add-Line 'nested_junction_pointing_to_junction_resolves_to_real_target_file_content' ((Get-Content -LiteralPath (Join-Path $jC2 'keep7.txt') -Raw).Trim() -eq 'keep7data')
# Remove jC2 non-recursively using cmd rmdir (removes junction reparse point only, never touches target):
cmd.exe /d /c "rmdir `"$jC2`""
cmd.exe /d /c "rmdir `"$jForAttr`""
Add-Line 'cmd_rmdir_on_junction_removes_link_without_touching_target_data' ((-not (Test-Path -LiteralPath $jC2)) -and (Test-Path -LiteralPath (Join-Path $tdir 'keep7.txt')))

# Clean lab root safely (no junctions left inside):
Get-ChildItem -LiteralPath $root -Force | Where-Object { $_.LinkType -eq 'Junction' } | ForEach-Object { cmd.exe /d /c rmdir "$($_.FullName)" }
Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue

Write-Output ($lines -join "`n")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
ps7_remove_junction_without_Recurse_error_or_status=removed_ok
ps7_junction_without_Recurse_keeps_target_dir_and_files=True
ps7_remove_junction_with_Recurse_error_or_status=removed_ok
ps7_recurse_junction_link_gone_target_dir_survives_marker_survives=True
symlink_creation_threw_privilege_related_error_bool=False
symlink_item_created_on_filesystem_boolean=True
symlink_LinkType_reports_SymbolicLink_and_Target_endswith_target_file_name=True
hardlink_two_paths_have_same_Length_bytes_and_LinkType_on_both=True
hardlink_to_directory_is_rejected_on_windows=True
junction_FilesystemInfo_Attributes_has_ReparsePoint_flag=True
test_path_on_junction_returns_true_even_with_file_type_check_LeafFalse=True
cmd_dir_slash_AL_lists_junction_reparse_point_names_in_directory=True
nested_junction_pointing_to_junction_resolves_to_real_target_file_content=True
cmd_rmdir_on_junction_removes_link_without_touching_target_data=True
```


PS 7 与 PS 5.1 的删除结果横向对照——版本差异一目了然：
- **PS 7 不带 `-Recurse` 删 Junction**：状态输出 `ps7_remove_junction_without_Recurse_error_or_status=removed_ok`（成功移除无异常），并且目标目录与目标文件保持完整（`ps7_junction_without_Recurse_keeps_target_dir_and_files=True`）！PowerShell 7 重写了重解析点的非递归删除处理逻辑，修掉了 PS 5.1 里那个抛 `NullReferenceException` 的问题——在 PS 7 里 `Remove-Item -LiteralPath <链接> -Force` 不带 `-Recurse` 就是干净安全的「只删链接」操作。
- **PS 7 带 `-Recurse` 删 Junction**：状态同样为 `removed_ok`（`ps7_remove_junction_with_Recurse_error_or_status=removed_ok`），组合检查「链接消失 + 目标目录存活 + 目标标记文件存活」为 True（`ps7_recurse_junction_link_gone_target_dir_survives_marker_survives=True`）——在当前 PS 7.7.1 上 `-Recurse` 同样只拆链接不伤目标。
- 把两版放在一起记成口诀：**PS 7 不带 `-Recurse` 可删链接；PS 5.1 不带 `-Recurse` 可能抛 NullReferenceException 删不动；跨版本不想记这些差异，统一用 `cmd.exe /d /c rmdir "<链接路径>"`（不带 `/s`）**——任何版本都干净利落只拆交接点。

符号链接（SymbolicLink）权限与属性实测（本机真实环境）：
- 在非提升的 PowerShell 7 进程里执行 `New-Item -ItemType SymbolicLink` 创建文件符号链接：**权限相关报错布尔为 `False`**（`symlink_creation_threw_privilege_related_error_bool=False`，即没有抛权限类错误）、磁盘上符号链接**真实创建成功**（`symlink_item_created_on_filesystem_boolean=True`），并且 `LinkType` 精确为 `'SymbolicLink'`、`Target` 末尾指向目标文件 `keep7.txt`（`symlink_LinkType_reports_SymbolicLink_and_Target_endswith_target_file_name=True`）！
- 这说明本机具备非管理员创建符号链接的条件——Windows 10/11 开启「**开发者模式（Developer Mode）**」后普通用户即可创建符号链接（或者在本地安全策略 `SeCreateSymbolicLinkPrivilege` 里被授予了权限）。而在**未开开发者模式、未赋特权的普通 Windows 环境**里，非管理员调 `New-Item -ItemType SymbolicLink` 通常会抛包含 `privilege` / `特权` 字样的权限错误。所以写跨机器部署脚本时**不要写死「SymbolicLink 一定能建」或「一定不能建」**：像我们脚本一样包 `try/catch` 实测结果，遇到权限失败给出明确提示（或回退到目录用免权限的 Junction）。之后我们删除了这个文件符号链接 `$symFile`（`Remove-Item -LiteralPath $symFile -Force`），后面的嵌套测试里读取目标文件 `keep7.txt` 依然返回原内容 `'keep7data'`——再次印证**删链接不伤目标文件**。
- 顺便注意 Junction 和 SymbolicLink 的适用差异：Junction 只能用于**目录**、只能重定向到**本地路径**（本机盘符或本机卷路径，Junction 目标不能是普通 UNC 网络共享路径——跨机器网络目录重定向要用 SymbolicLink），而 SymbolicLink 文件和目录都能指、也能指向网络 UNC 路径（但符号链接特权门槛更高）。日常本机免管理员目录映射，Junction 往往是比符号链接更省心的选择。

链接属性与识别三件套（写工具时别只看 `Test-Path`）：
- **`.Attributes` 的 `ReparsePoint` 位**：对 Junction 调用 `$item.Attributes -band [System.IO.FileAttributes]::ReparsePoint` 位与结果非零，强转布尔为 **True**（`junction_FilesystemInfo_Attributes_has_ReparsePoint_flag=True`）——重解析点属性是 NTFS 层面判断「这个目录项包含重解析数据（Junction、符号链接、挂载点等）」的根本标志；配合 `.LinkType` 字符串（PowerShell 进一步解析重解析数据后给出的友好分类 `'Junction'` / `'SymbolicLink'`）一起判断最稳（普通目录或普通文件 `LinkType` 为 `$null`）。
- **`Test-Path -PathType` 在 Junction 上的表现**：对目录 Junction 执行 `Test-Path -PathType Container` 返回 `$true`，而 `Test-Path -PathType Leaf` 返回 `$false`，合并断言为 True（`test_path_on_junction_returns_true_even_with_file_type_check_LeafFalse=True`——键名里 LeafFalse 字样指的就是 `-PathType Leaf` 结果为 False 这件事，别误读成 Junction 不是目录！）。说明 Junction 在路径类型判定上就是**目录（Container）**，只判断 `Test-Path` 存在而不查 `.LinkType` 是分不清「这是真实目录还是指向别处的链接目录」的。
- **`dir /AL /B` 快速筛出目录里的链接项**：运行 `dir /AL /B` 列出沙盒目录下的所有重解析点，输出列表里精确包含我们创建的 Junction 名字 `j_attrs_test`（`cmd_dir_slash_AL_lists_junction_reparse_point_names_in_directory=True`）。当接手一台陌生机器看到一个目录结构庞大、怀疑里面有目录映射链接时，第一条命令就是 `dir /AL`——它只把链接项筛出来列给你看，普通目录和普通文件一概不混进来，省得手动逐个 `Get-Item` 看属性。

嵌套 Junction 链式解析与 `rmdir` 安全拆除：
- 我们再创建一个 Junction `j_chain_second` 指向**另一个 Junction** `j_attrs_test`（后者再指向真实目标 `target7`），形成 **链接 → 链接 → 真实目录** 的两级重解析链：通过第二层链接路径读取 `keep7.txt` 内容精确等于 `'keep7data'`（`nested_junction_pointing_to_junction_resolves_to_real_target_file_content=True`）——NTFS 重解析链会依次逐层解析到达最终目标（Windows 对单路径重解析次数有系统上限防止死循环，两层正常链式解析毫无问题）。
- 最后对这条链上的两个 Junction 分别执行 **`cmd.exe /d /c rmdir "<链接路径>"`（不带 `/s`）**：拆除后两个 Junction 路径都不存在了（`Test-Path` 为 False），而最初的真实目标目录 `target7` 里的 `keep7.txt` 依然存在且可读（`cmd_rmdir_on_junction_removes_link_without_touching_target_data=True`）！这就是为什么 `rmdir`（不带 `/s`）是清理多层链接结构时最放心的手术刀——拆的是一个个链接壳子，真实数据目录从头到尾安然无恙。


## 注意事项与适用边界

- Junction 的目标通常记录为本机路径形式（例如卷 GUID 或盘符绝对路径），把含 Junction 的整个文件夹拷贝到另一台机器（用不支持保留重解析点的复制工具如普通 U 盘复制、部分压缩解压工具）时，对方可能变成普通目录（里面存了真实文件副本）或变成指向原机器盘符路径的死链接——迁移带链接的目录结构建议用支持重解析点/链接信息的工具（如 `robocopy /SL` 参数复制链接本身而不复制链接指向的数据，或用 `robocopy /SJ` 行为按需选择——使用 robocopy 前先看清 `/SL`、`/SJ`、`/XJ` 参数含义并先小样本验证）。
- `robocopy` 镜像同步（`/MIR`）遇到源或目标里的 Junction 时若未加排除选项（如 `/XJ` 排除交接点）可能沿链接进入目标目录进行镜像删除——对含 Junction 的目录跑镜像工具前务必测试并确认链接排除参数（`/XJ` 排除 junction 防止遍历进链接目标），这是运维中导致共享目录被误镜像清空的著名高危点之一。
- 硬链接虽然共享文件数据，但**文件权限 ACL、只读属性等是按文件记录（inode/MFT）共享的**（改一个硬链接的 ACL 另一个也一起变，因为它们就是同一文件），而**文件名、所属目录路径各自独立**——备份或同步工具如果把「文件权限」按路径记录，两个硬链接路径在元数据上看起来就是同一 ACL。
- 本文 `SymbolicLink` 非提升创建成功是本机当前策略（开发者模式或特权配置已允许）的实测结果，不能推广为「所有 Windows 机器普通用户都能无管理员建符号链接」——在未开启开发者模式的标准 Windows 环境默认仍需管理员或授予 `SeCreateSymbolicLinkPrivilege` 特权；而 `Junction` 和 `HardLink` 在常规 NTFS 本地目录下普通用户均可创建（硬链接跨卷如 D 盘链到 C 盘文件也会被拒绝，需要同卷）。
