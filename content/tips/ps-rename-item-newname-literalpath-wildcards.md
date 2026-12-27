---
title: Rename-Item 实战：NewName、Force 与方括号陷阱
slug: ps-rename-item-newname-literalpath-wildcards
summary: Rename-Item 改名用 -LiteralPath 防方括号打偏，目标撞名 -Force 也不覆盖。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-08-17'
publishedAt: '2026-08-17'
tags:
- powershell
- rename-item
- filesystem
- windows
---

用 PowerShell 的 Rename-Item 做同目录文件或目录改名，最要紧的是守住四条反直觉边界：目标名参数叫 -NewName 而不是 -Destination，同名目标冲突时 -Force 也不能覆盖，-NewName 里不能带路径分隔符，而带方括号文件名一旦交给 -Path 就可能被通配符打偏改错文件。

先把职责边界划清：Rename-Item 是「改名字」而不是「搬目录」，新名字参数 -NewName 只接收同一目录下的新叶子名称；如果要把文件移动到其他目录，应该使用 Move-Item，跨目录移动参数不属于本篇展开范围。即便如此简单的一个改名命令，它的参数细节也和很多人的直觉相反。通过 Get-Command 实测元数据可以看到，Rename-Item 根本没有 -Destination 参数（那是 Move-Item 的参数风格），它的路径参数 -Path 在 Position 0 且 Mandatory 为真，新名参数 -NewName 在 Position 1 且 Mandatory 为真，所以直接写两个位置参数 Rename-Item 路径 新名 完全合法，但也正因为第一个位置参数绑定的是 -Path，位置参数写法同样继承了 -Path 的通配符展开语义。

返回值与报错类型是做自动化脚本时最容易误判的另外两点。默认不加 -PassThru 时 Rename-Item 成功不往管道输出任何对象（返回 $null），加上 -PassThru 才返回重命名后的项信息对象——文件是 FileInfo，目录改名返回的是 DirectoryInfo。当源路径不存在时，它抛出的并不是很多从 Get-Item 经验迁移过来的开发者预想的 ItemNotFoundException，而是 PSInvalidOperationException，错误标识 FullyQualifiedErrorId 逗号前首段为 InvalidOperation；而目标位置已经存在另一个同名文件时，不管加不加 -Force 都会抛出 IOException 与错误标识首段 RenameItemIOError，并且源文件和目标文件的字节内容都保持原样、互不损坏。

最具破坏力也最隐蔽的坑在 -LiteralPath 与 -Path 的区别里。Windows 文件名可以含方括号，例如 lit[9].txt。若同目录还有 lit9.txt，用 -Path 传 lit[9].txt 时 PowerShell 会把它当通配模式：[9] 匹配单字符 9，于是匹配到 lit9.txt！实测命令不报错、-PassThru 返回 1 个对象，结果 lit9.txt 被改名消失，lit[9].txt 却原封不动留在原地。处理真实文件请务必用 -LiteralPath 配 -NewName。

## 操作与核心参数

下面这段核心代码在随机临时目录中演示改名保留字节内容与默认返回 $null、-Force 无法覆盖撞名目标、-NewName 反斜杠报参数错误以及 -Path 与 -LiteralPath 处理方括号文件的分野。预期错误全部内联捕获核对，finally 清理并验证临时目录已不存在。

```powershell
$ErrorActionPreference = 'Stop'
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('dt_core_ren_' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
    $f1 = Join-Path $tmp 'old.txt'
    [System.IO.File]::WriteAllText($f1, 'body_42', [System.Text.Encoding]::ASCII)
    $r0 = Rename-Item -LiteralPath $f1 -NewName 'new.txt' -ErrorAction Stop
    $fNew = Join-Path $tmp 'new.txt'
    if ($null -ne $r0 -or -not (Test-Path -LiteralPath $fNew)) { exit 1 }
    if ([System.IO.File]::ReadAllText($fNew) -ne 'body_42') { exit 1 }
    Write-Output 'rename_keeps_content_and_returns_null'

    $a = Join-Path $tmp 'src.txt'
    $b = Join-Path $tmp 'dst.txt'
    [System.IO.File]::WriteAllText($a, 'AAA', [System.Text.Encoding]::ASCII)
    [System.IO.File]::WriteAllText($b, 'BBB', [System.Text.Encoding]::ASCII)
    $fqid = ''
    try { $null = Rename-Item -LiteralPath $a -NewName 'dst.txt' -Force -ErrorAction Stop } catch { $fqid = (($_.FullyQualifiedErrorId -split ',')[0]) }
    if ($fqid -ne 'RenameItemIOError') { exit 1 }
    if ([System.IO.File]::ReadAllText($b) -ne 'BBB' -or [System.IO.File]::ReadAllText($a) -ne 'AAA') { exit 1 }
    Write-Output 'force_cannot_overwrite_collision'

    $subDir = Join-Path $tmp 'sub'
    New-Item -ItemType Directory -Path $subDir | Out-Null
    $sepErr = ''
    try { $null = Rename-Item -LiteralPath $a -NewName 'sub\moved.txt' -ErrorAction Stop } catch { $sepErr = $_.Exception.GetType().Name }
    if ($sepErr -ne 'PSArgumentException') { exit 1 }
    Write-Output 'newname_separator_rejected'

    [System.IO.File]::WriteAllText((Join-Path $tmp 'lit[9].txt'), 'br', [System.Text.Encoding]::ASCII)
    [System.IO.File]::WriteAllText((Join-Path $tmp 'lit9.txt'), 'plain', [System.Text.Encoding]::ASCII)
    $null = Rename-Item -Path (Join-Path $tmp 'lit[9].txt') -NewName 'wrong_hit.log' -ErrorAction Stop
    if (Test-Path -LiteralPath (Join-Path $tmp 'lit9.txt')) { exit 1 }
    $null = Rename-Item -LiteralPath (Join-Path $tmp 'lit[9].txt') -NewName 'right_hit.log' -ErrorAction Stop
    if (Test-Path -LiteralPath (Join-Path $tmp 'lit[9].txt')) { exit 1 }
    Write-Output 'path_wildcard_vs_literalpath_proven'
} catch {
    exit 1
} finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
if (Test-Path -LiteralPath $tmp) { exit 1 }
```

| 实测行为与安全边界 | 位置、必选性与返回对象 | 实测行为与安全边界 |
|---|---|---|
| `-LiteralPath` 与 `-NewName` 组合调用方式 | 分别指定字面源路径与新叶子名，核心必选语义 | 方括号、字符区间等全部按字面字符处理，不做通配展开，处理真实文件首选 |
| `-Path` 路径匹配参数（位置参数 0） | Position 为 0 且 Mandatory 为真，支持通配符展开 | 会把文件名里的方括号当字符组匹配；位置参数首参绑定的也是 -Path |
| `-NewName` 新名参数（位置参数 1） | Position 为 1 且 Mandatory 为真，只收叶子新名 | 含反斜杠或正斜杠分隔符抛 PSArgumentException；没有 -Destination 参数 |
| 默认不加 `-PassThru` 时的返回值行为 | 成功返回 $null，失败按错误动作抛出 | 不会在标准输出吐出对象；适合只关心副作用、追求干净输出的批处理脚本 |
| `-PassThru` 开关返回的项信息对象类型 | 文件返回 FileInfo，目录改名返回 DirectoryInfo | .Name 含扩展名完整文件名，.BaseName 为主名，.Length 反映改名后状态 |
| `-Force` 开关参数与目标同名冲突边界 | 目标已存在同名文件时仍抛 IOException | FQID 首段 RenameItemIOError，不覆盖已有目标；源与目标双方内容均保留 |
| 源路径文件不存在时抛出的具体异常类型（实测关键项） | 抛 PSInvalidOperationException 异常 | FQID 首段 InvalidOperation 而非 ItemNotFound，按类型分支重试切勿写错 |
| 新名与源文件旧叶子名完全相同时的行为（实测关键项） | 静默成功返回（默认 $null），内容不变 | 属于无操作成功，不同于两个不同文件撞名时报 RenameItemIOError |

## 下载缓存方括号日志归档改名的防误伤脚本改造

设想下载目录里同时存在普通日志 lit9.txt 和带方括号的副本 lit[9].txt，以及 rep[1].log、rep[2].log。旧脚本用 -Path 直接传文件路径字符串改名，结果显示成功、毫无报错，结果 lit9.txt 被改成了归档名，而 lit[9].txt 还原封不动留在原地——这就是方括号被当字符组通配的静默误伤。

改造分三步：第一，源路径全部改用 -LiteralPath，新名放进 -NewName 且只传纯叶子名（先检查不含反斜杠或正斜杠），改扩展名也直接写进新叶子名并用 -PassThru 核对 .Name 与 .Length。第二，目标名已存在时不指望 -Force 覆盖（实测仍报 IOException 加 RenameItemIOError，好处是双方内容都不损），要么换个新目标名，要么在受控流程确认后先处理旧目标。第三，源路径不存在的幂等跳过按 PSInvalidOperationException 或 FQID 首段 InvalidOperation 捕获，不要照搬 Get-Item 的 ItemNotFound 分支。

验收时在临时目录复刻 lit[9].txt 与 lit9.txt 并存现场，用 -LiteralPath 改名后断言新文件内容等于原方括号文件内容、lit9.txt 原样未动，并确认临时目录清理干净。预期批量改名零静默打偏。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$WarningPreference = 'SilentlyContinue'
Set-StrictMode -Off

$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('dt_ren_' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
$flags = @()
try {
    $cmd = Get-Command Rename-Item
    $pAttrs = @($cmd.Parameters['Path'].Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] })
    $nAttrs = @($cmd.Parameters['NewName'].Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] })
    $pPosOk = @($pAttrs | Where-Object { $_.Position -eq 0 -and $_.Mandatory -eq $true }).Count -gt 0
    $nPosOk = @($nAttrs | Where-Object { $_.Position -eq 1 -and $_.Mandatory -eq $true }).Count -gt 0
    $flags += [bool]((-not $cmd.Parameters.ContainsKey('Destination')) -and $cmd.Parameters.ContainsKey('NewName') -and $pPosOk -and $nPosOk)

    $f1 = Join-Path $tmp 'old_name.txt'
    [System.IO.File]::WriteAllText($f1, 'body_payload_42', [System.Text.Encoding]::ASCII)
    $retNoPT = Rename-Item -LiteralPath $f1 -NewName 'new_name.txt' -ErrorAction Stop
    $n1 = Join-Path $tmp 'new_name.txt'
    $flags += [bool](($null -eq $retNoPT) -and (-not (Test-Path -LiteralPath $f1)) -and (Test-Path -LiteralPath $n1) -and ([System.IO.File]::ReadAllText($n1) -eq 'body_payload_42'))

    $f2 = Join-Path $tmp 'pt_old.txt'
    [System.IO.File]::WriteAllText($f2, 'pt', [System.Text.Encoding]::ASCII)
    $retPT = Rename-Item -LiteralPath $f2 -NewName 'pt_new.txt' -PassThru -ErrorAction Stop
    $flags += [bool](($retPT.GetType().Name -eq 'FileInfo') -and ($retPT.Name -eq 'pt_new.txt') -and ($retPT.BaseName -eq 'pt_new') -and ($retPT.Length -eq 2) -and ($retPT.FullName -eq (Join-Path $tmp 'pt_new.txt')))

    $p1 = Join-Path $tmp 'pos_src.txt'
    [System.IO.File]::WriteAllText($p1, 'pos', [System.Text.Encoding]::ASCII)
    $retPos = Rename-Item $p1 'pos_dst.txt' -PassThru -ErrorAction Stop
    $flags += [bool]((Test-Path -LiteralPath (Join-Path $tmp 'pos_dst.txt')) -and ($retPos.Name -eq 'pos_dst.txt'))
    Push-Location $tmp
    try {
        $null = Rename-Item -Path 'pos_dst.txt' -NewName 'rel_renamed.txt' -ErrorAction Stop
    } finally {
        Pop-Location
    }
    $flags[-1] = [bool]($flags[-1] -and (Test-Path -LiteralPath (Join-Path $tmp 'rel_renamed.txt')))

    $missP = Join-Path $tmp 'ghost_missing.txt'
    $missType = ''; $missFqid = ''
    try {
        $null = Rename-Item -LiteralPath $missP -NewName 'whatever.txt' -ErrorAction Stop
    } catch {
        $missType = $_.Exception.GetType().Name
        $missFqid = (($_.FullyQualifiedErrorId -split ',')[0])
    }
    $flags += [bool](($missType -eq 'PSInvalidOperationException') -and ($missFqid -eq 'InvalidOperation'))

    $aP = Join-Path $tmp 'src_a.txt'
    $bP = Join-Path $tmp 'dst_b.txt'
    [System.IO.File]::WriteAllText($aP, 'AAA', [System.Text.Encoding]::ASCII)
    [System.IO.File]::WriteAllText($bP, 'BBB', [System.Text.Encoding]::ASCII)
    $eNoForce = ''
    try { $null = Rename-Item -LiteralPath $aP -NewName 'dst_b.txt' -ErrorAction Stop } catch { $eNoForce = $_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0]) }
    $eForce = ''
    try { $null = Rename-Item -LiteralPath $aP -NewName 'dst_b.txt' -Force -ErrorAction Stop } catch { $eForce = $_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0]) }
    $flags += [bool](($eNoForce -eq 'IOException:RenameItemIOError') -and ($eForce -eq 'IOException:RenameItemIOError') -and ([System.IO.File]::ReadAllText($bP) -eq 'BBB') -and (Test-Path -LiteralPath $aP) -and ([System.IO.File]::ReadAllText($aP) -eq 'AAA'))

    $dirOld = Join-Path $tmp 'dir_old'
    New-Item -ItemType Directory -Path $dirOld | Out-Null
    [System.IO.File]::WriteAllText((Join-Path $dirOld 'child.txt'), 'kid_data', [System.Text.Encoding]::ASCII)
    $null = Rename-Item -LiteralPath $dirOld -NewName 'dir_new' -ErrorAction Stop
    $dirNew = Join-Path $tmp 'dir_new'
    $flags += [bool]((-not (Test-Path -LiteralPath $dirOld)) -and (Test-Path -LiteralPath $dirNew) -and (Test-Path -LiteralPath (Join-Path $dirNew 'child.txt')) -and ([System.IO.File]::ReadAllText((Join-Path $dirNew 'child.txt')) -eq 'kid_data'))

    $subDir = Join-Path $tmp 'sub_move_target'
    New-Item -ItemType Directory -Path $subDir | Out-Null
    $mvSrc = Join-Path $tmp 'move_me.txt'
    [System.IO.File]::WriteAllText($mvSrc, 'mv_body', [System.Text.Encoding]::ASCII)
    $sepB = ''
    try { $null = Rename-Item -LiteralPath $mvSrc -NewName 'sub_move_target\moved.txt' -ErrorAction Stop } catch { $sepB = $_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0]) }
    $sepF = ''
    try { $null = Rename-Item -LiteralPath $mvSrc -NewName 'sub_move_target/moved.txt' -ErrorAction Stop } catch { $sepF = $_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0]) }
    $flags += [bool](($sepB -eq 'PSArgumentException:Argument') -and ($sepF -eq 'PSArgumentException:Argument') -and (Test-Path -LiteralPath $mvSrc) -and (-not (Test-Path -LiteralPath (Join-Path $subDir 'moved.txt'))))

    [System.IO.File]::WriteAllText((Join-Path $tmp 'rep[1].log'), 'bracket1', [System.Text.Encoding]::ASCII)
    [System.IO.File]::WriteAllText((Join-Path $tmp 'rep[2].log'), 'bracket2', [System.Text.Encoding]::ASCII)
    [System.IO.File]::WriteAllText((Join-Path $tmp 'rep1.log'), 'plain1', [System.Text.Encoding]::ASCII)
    $null = Rename-Item -LiteralPath (Join-Path $tmp 'rep[1].log') -NewName 'lit_done.log' -ErrorAction Stop
    $flags += [bool]((-not (Test-Path -LiteralPath (Join-Path $tmp 'rep[1].log'))) -and (Test-Path -LiteralPath (Join-Path $tmp 'lit_done.log')) -and ([System.IO.File]::ReadAllText((Join-Path $tmp 'lit_done.log')) -eq 'bracket1') -and ([System.IO.File]::ReadAllText((Join-Path $tmp 'rep[2].log')) -eq 'bracket2') -and ([System.IO.File]::ReadAllText((Join-Path $tmp 'rep1.log')) -eq 'plain1'))

    [System.IO.File]::WriteAllText((Join-Path $tmp 'lit[9].txt'), 'bracket9', [System.Text.Encoding]::ASCII)
    [System.IO.File]::WriteAllText((Join-Path $tmp 'lit9.txt'), 'plain9', [System.Text.Encoding]::ASCII)
    $retPathBr = @(Rename-Item -Path (Join-Path $tmp 'lit[9].txt') -NewName 'via_path.log' -PassThru -ErrorAction Stop)
    $flags += [bool](($retPathBr.Count -eq 1) -and (Test-Path -LiteralPath (Join-Path $tmp 'lit[9].txt')) -and (Test-Path -LiteralPath (Join-Path $tmp 'via_path.log')) -and (-not (Test-Path -LiteralPath (Join-Path $tmp 'lit9.txt'))) -and ([System.IO.File]::ReadAllText((Join-Path $tmp 'via_path.log')) -eq 'plain9') -and ([System.IO.File]::ReadAllText((Join-Path $tmp 'lit[9].txt')) -eq 'bracket9'))
} catch {
    exit 1
} finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
if ($flags.Count -ne 10 -or ($flags -contains $false) -or (Test-Path -LiteralPath $tmp)) { exit 1 }
$keys = @(
    'param_metadata_newname_positions',
    'basic_rename_keeps_bytes_no_output',
    'passthru_returns_fileinfo_props',
    'positional_and_relative_newname',
    'missing_source_invalidoperation_fqid',
    'collision_force_cannot_overwrite',
    'directory_rename_preserves_subtree',
    'newname_path_separators_rejected',
    'literalpath_brackets_exact_match',
    'path_brackets_wildcard_misfires'
)
for ($i = 0; $i -lt 10; $i++) { Write-Output ($keys[$i] + '=true') }
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
param_metadata_newname_positions=true
basic_rename_keeps_bytes_no_output=true
passthru_returns_fileinfo_props=true
positional_and_relative_newname=true
missing_source_invalidoperation_fqid=true
collision_force_cannot_overwrite=true
directory_rename_preserves_subtree=true
newname_path_separators_rejected=true
literalpath_brackets_exact_match=true
path_brackets_wildcard_misfires=true
```

![Rename-Item 实战：NewName、Force 与方括号陷阱 终端实测输出截图](/images/ps-rename-item-newname-literalpath-wildcards-output.png)

第一行 `param_metadata_newname_positions=true` 先把命令元数据核对清楚：Get-Command Rename-Item 的参数表里包含 NewName、不包含 Destination（ContainsKey 判断 Destination 为假），并且 ParameterAttribute 元数据确认 Path 参数 Position 为 0 且 Mandatory 为 true，NewName 参数 Position 为 1 且 Mandatory 为 true。这就从 cmdlet 定义层面解释了为什么两个位置参数调用合法、为什么参数名不能凭 Move-Item 的习惯写成 -Destination。`basic_rename_keeps_bytes_no_output=true` 用内容字符串 body_payload_42 验证：执行 Rename-Item -LiteralPath 旧路径 -NewName new_name.txt 后，默认返回值严格等于 $null，旧文件路径不存在了，新路径存在，而且用 ReadAllText 读回的新文件内容逐字符仍是 body_payload_42——重命名只是修改目录项里的名字记录，不重新编码、不改写字节内容，也不会在默认情况下往 PowerShell 成功输出流里塞对象。所以如果你的脚本需要保持 stdout 干净，默认不加 -PassThru 时连 Out-Null 都不必写；如果你把返回值赋给变量（如 $retNoPT）也同样接得住。

接下来两行看返回值对象与两种位置/相对路径写法。`passthru_returns_fileinfo_props=true` 检查原内容只有两个 ASCII 字符（pt）的文件改名加 -PassThru 后的返回对象：它的 .GetType().Name 精确是 FileInfo，.Name 精确为 pt_new.txt（注意 .Name 是带扩展名的完整叶子文件名，不是去扩展名的主名），.BaseName 精确为 pt_new，.Length 精确为 2，.FullName 等于临时目录下新路径的完整拼接值。这组属性证明 -PassThru 返回的不是改名前的旧快照，而是反映改名后真实文件状态的 FileInfo，可以直接拿 .Length 校验文件长度没变。`positional_and_relative_newname=true` 验证了两件事：一是直接写两个位置参数 Rename-Item 源路径 目标叶子名 -PassThru 成功创建 pos_dst.txt 且返回对象 .Name 正确；二是先 Push-Location 进入临时目录后，用相对路径给 -Path 传 pos_dst.txt、-NewName 传纯叶子名 rel_renamed.txt 也能成功，脚本在 try/finally 里用 Pop-Location 保证位置栈恢复平衡，不会在脚本结束后污染调用方当前目录。

报错三元组是 `missing_source_invalidoperation_fqid=true` 和 `collision_force_cannot_overwrite=true`，加上目录与分隔符的边界检查。对不存在的 ghost_missing.txt 改名时，捕获到的异常短类名精确是 PSInvalidOperationException，FullyQualifiedErrorId 按英文逗号切开后的首段精确是 InvalidOperation——这和 Get-Item 找不到路径常见的 ItemNotFound 系列标识完全不同，写幂等重试脚本时如果把 catch 类型或 FQID 写错，该跳过的错误就会变成未处理异常中断任务。目标撞名测试同时跑了不加 -Force 和加 -Force 两次：两次抛出的都是 IOException，FQID 首段都是 RenameItemIOError；两次失败后现场检查，目标 dst_b.txt 内容仍是 BBB，源 src_a.txt 仍然存在且内容仍是 AAA。也就是说 -Force 在这类冲突里完全不能充当覆盖开关，它的失败不会留下半个文件或误删任一方。`directory_rename_preserves_subtree=true` 证明目录改名同样安全：dir_old 改名为 dir_new 后旧路径消失，里面的 child.txt 出现在新目录下且内容仍是 kid_data。`newname_path_separators_rejected=true` 显示 -NewName 传带反斜杠的 sub_move_target 分隔形式以及带正斜杠的形式都抛 PSArgumentException（FQID 首段 Argument），原文件留在根目录，子目录里没有生成目标文件——参数校验层就拦住了「改名顺便跨目录」的企图。

最后两行是全篇最值钱的一组对照实验。`literalpath_brackets_exact_match=true` 的目录里同时放了 rep[1].log（内容 bracket1）、rep[2].log（内容 bracket2）和 rep1.log（内容 plain1）：用 -LiteralPath 指向 rep[1].log 改名为 lit_done.log 后，原来的 rep[1].log 路径消失，lit_done.log 存在且内容是 bracket1，而 rep[2].log 和 rep1.log 两个文件都原封不动、内容逐一核对一致——-LiteralPath 把字符串里每一个字符都当成字面字符，方括号不会触发任何展开。`path_brackets_wildcard_misfires=true` 则演示了反面的静默灾难：在同时存在 lit[9].txt（内容 bracket9）和 lit9.txt（内容 plain9）的目录里，用 -Path 传 lit[9].txt 的路径字符串并指定 -NewName 为 via_path.log，加 -PassThru 后返回结果被包成数组后计数精确为 1（命令自认为成功改名了 1 个项目）；然而执行后的现场是：lit[9].txt 依然存在且内容还是 bracket9，新文件 via_path.log 确实存在但内容读出来是 plain9，而不带方括号的 lit9.txt 已经不存在了。原因是通配符模式里 [9] 不是两个方括号字符加一个数字，而是「匹配集合 {9} 中的单个字符」，于是整个模式 lit[9].txt 匹配的就是字面文件名 lit9.txt。PowerShell 不会提示你方括号文件没改到，而是静默成功改错对象，这就是必须改用 -LiteralPath 的铁证。

## 常见报错与排查对照

下表汇总了在 PowerShell 5.1 中使用 Rename-Item 时高频遇到的报错代码、静默误改现象与参数误用，每行给出根因与可直接落地的处理方案。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `IOException` 与 FQID `RenameItemIOError` | 目标目录已有同名文件（包括加 -Force 尝试覆盖时） | 改用新目标名避开冲突，或确认业务后先显式处理旧目标再改名，别指望 -Force 覆盖 |
| `PSInvalidOperationException` 与 `InvalidOperation` | 要改名的源路径不存在，但按 Get-Item 经验捕获 ItemNotFound | 按 FQID 首段 InvalidOperation 或 PSInvalidOperationException 类型捕获处理幂等跳过 |
| `PSArgumentException` 与 FQID `Argument` | -NewName 里含反斜杠、正斜杠分隔符或多目标通配展开配单一名 | 把目录移动交给 Move-Item；改名只传纯叶子名，批量任务逐个循环处理单目标 |
| 带方括号文件没改名，另一个文件被改名 | 把带 [ ] 的真实文件名传给 -Path 触发字符组通配符匹配 | 立即停用 -Path 传字面路径的习惯，改用 -LiteralPath 并核对改后文件内容 |
| 目录改名加 -PassThru 后类型断言失败 | 断言返回对象固定为 FileInfo，未区分文件与目录 | 文件返回 FileInfo 而目录返回 DirectoryInfo，按 .PSIsContainer 或具体场景判断类型 |
| 以为 -NewName 写完整目标路径可移动文件 | 把 -NewName 当成 Move-Item 的 -Destination 使用 | -NewName 只写新叶子文件名；跨目录移动请改用 Move-Item |
| `IOException` 或 `RenameItemIOError` 出现在纯点名上 | -NewName 写成单个点号 . 试图指向当前目录 | 新名要是具体非保留叶子名，不要把 . 或路径引用当新文件名传 |

## 通配边界矩阵、同名幂等与多段扩展名属性核对

进阶脚本把 Rename-Item 的边界矩阵补齐到更接近真实混战现场：方括号通配未命中普通文件时的行为、字符组 [12] 匹配单个字符、多目标星号通配配单一 NewName 的拒绝逻辑、同名叶子无操作成功、深层目录子树保留以及扩展名变更后的属性核对。

```powershell
$ErrorActionPreference = 'Stop'
$WarningPreference = 'SilentlyContinue'
Set-StrictMode -Off

function Get-RenErrId {
    param([scriptblock]$Action)
    try {
        & $Action | Out-Null
        return 'NO_ERROR'
    } catch {
        return $_.Exception.GetType().Name + ':' + (($_.FullyQualifiedErrorId -split ',')[0])
    }
}

$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('dt_ren_adv_' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
$flags = @()
try {
    # 1: brackets in filename when plain counterpart does NOT exist: -Path wildcard fails to match literal bracket file
    $bOnly = Join-Path $tmp 'only[7].cfg'
    [System.IO.File]::WriteAllText($bOnly, 'only7', [System.Text.Encoding]::ASCII)
    $errOnly = Get-RenErrId { Rename-Item -Path $bOnly -NewName 'only_ren.cfg' -ErrorAction Stop }
    $flags += [bool](($errOnly -ne 'NO_ERROR') -and (Test-Path -LiteralPath $bOnly) -and (-not (Test-Path -LiteralPath (Join-Path $tmp 'only_ren.cfg'))) -and ([System.IO.File]::ReadAllText($bOnly) -eq 'only7'))

    # 2: bracket expression [12] matches ONE character from set {1,2}: with only set1.log present it renames set1.log
    [System.IO.File]::WriteAllText((Join-Path $tmp 'set[12].log'), 'br12', [System.Text.Encoding]::ASCII)
    [System.IO.File]::WriteAllText((Join-Path $tmp 'set1.log'), 'char1', [System.Text.Encoding]::ASCII)
    $rSet = @(Rename-Item -Path (Join-Path $tmp 'set[12].log') -NewName 'set_hit.log' -PassThru -ErrorAction Stop)
    $flags += [bool](($rSet.Count -eq 1) -and (Test-Path -LiteralPath (Join-Path $tmp 'set[12].log')) -and (-not (Test-Path -LiteralPath (Join-Path $tmp 'set1.log'))) -and (Test-Path -LiteralPath (Join-Path $tmp 'set_hit.log')) -and ([System.IO.File]::ReadAllText((Join-Path $tmp 'set_hit.log')) -eq 'char1') -and ([System.IO.File]::ReadAllText((Join-Path $tmp 'set[12].log')) -eq 'br12'))

    # 3: wildcard star via -Path expanding to multiple targets for one NewName -> PSArgumentException:Argument, all files kept
    [System.IO.File]::WriteAllText((Join-Path $tmp 'multi_a.log'), 'ma', [System.Text.Encoding]::ASCII)
    [System.IO.File]::WriteAllText((Join-Path $tmp 'multi_b.log'), 'mb', [System.Text.Encoding]::ASCII)
    $errStar = Get-RenErrId { Rename-Item -Path (Join-Path $tmp 'multi_*.log') -NewName 'multi_new.log' -ErrorAction Stop }
    $flags += [bool](($errStar -eq 'PSArgumentException:Argument') -and (Test-Path -LiteralPath (Join-Path $tmp 'multi_a.log')) -and (Test-Path -LiteralPath (Join-Path $tmp 'multi_b.log')) -and (-not (Test-Path -LiteralPath (Join-Path $tmp 'multi_new.log'))) -and ([System.IO.File]::ReadAllText((Join-Path $tmp 'multi_a.log')) -eq 'ma') -and ([System.IO.File]::ReadAllText((Join-Path $tmp 'multi_b.log')) -eq 'mb'))

    # 4: LiteralPath treats multi bracket ranges literally
    $litStar = Join-Path $tmp 'raw[a-z][0-9].dat'
    [System.IO.File]::WriteAllText($litStar, 'rawstar', [System.Text.Encoding]::ASCII)
    $null = Rename-Item -LiteralPath $litStar -NewName 'raw_done.dat' -ErrorAction Stop
    $flags += [bool]((Test-Path -LiteralPath (Join-Path $tmp 'raw_done.dat')) -and ([System.IO.File]::ReadAllText((Join-Path $tmp 'raw_done.dat')) -eq 'rawstar') -and (-not (Test-Path -LiteralPath $litStar)))

    # 5: PassThru on directory rename returns DirectoryInfo (check real type!)
    $dSrc = Join-Path $tmp 'pt_dir_old'
    New-Item -ItemType Directory -Path $dSrc | Out-Null
    $rDir = Rename-Item -LiteralPath $dSrc -NewName 'pt_dir_new' -PassThru -ErrorAction Stop
    $flags += [bool](($rDir.GetType().Name -eq 'DirectoryInfo') -and ($rDir.Name -eq 'pt_dir_new') -and (Test-Path -LiteralPath (Join-Path $tmp 'pt_dir_new')))

    # 6: source and target identical leaf name in same dir -> check behavior via captured result
    $sameP = Join-Path $tmp 'same_name.txt'
    [System.IO.File]::WriteAllText($sameP, 'same_body', [System.Text.Encoding]::ASCII)
    $errSame = Get-RenErrId { Rename-Item -LiteralPath $sameP -NewName 'same_name.txt' -ErrorAction Stop }
    $flags += [bool](($errSame -eq 'NO_ERROR') -and (Test-Path -LiteralPath $sameP) -and ([System.IO.File]::ReadAllText($sameP) -eq 'same_body'))

    # 7: deep nested directory rename preserves deeper subtree files
    $deepOld = Join-Path $tmp 'deep_old'
    $deepSub = Join-Path $deepOld 'sub1\sub2'
    New-Item -ItemType Directory -Path $deepSub -Force | Out-Null
    [System.IO.File]::WriteAllText((Join-Path $deepSub 'leaf.bin.txt'), 'deep_payload_99', [System.Text.Encoding]::ASCII)
    $null = Rename-Item -LiteralPath $deepOld -NewName 'deep_new' -ErrorAction Stop
    $deepChild = Join-Path $tmp 'deep_new\sub1\sub2\leaf.bin.txt'
    $flags += [bool]((-not (Test-Path -LiteralPath $deepOld)) -and (Test-Path -LiteralPath $deepChild) -and ([System.IO.File]::ReadAllText($deepChild) -eq 'deep_payload_99'))

    # 8: NewName with dot-dot or slash backslash both Argument error, pure leaf dot also probed
    $dotSrc = Join-Path $tmp 'dot_src.txt'
    [System.IO.File]::WriteAllText($dotSrc, 'dot_body', [System.Text.Encoding]::ASCII)
    $errParent = Get-RenErrId { Rename-Item -LiteralPath $dotSrc -NewName '..\escaped.txt' -ErrorAction Stop }
    $errPureDot = Get-RenErrId { Rename-Item -LiteralPath $dotSrc -NewName '.' -ErrorAction Stop }
    $flags += [bool](($errParent -eq 'PSArgumentException:Argument') -and ($errPureDot -eq 'IOException:RenameItemIOError') -and ([System.IO.File]::ReadAllText($dotSrc) -eq 'dot_body'))

    # 9: positional literal bracket pitfall: positional first arg binds to -Path (wildcards active)
    [System.IO.File]::WriteAllText((Join-Path $tmp 'pos[3].txt'), 'posb3', [System.Text.Encoding]::ASCII)
    [System.IO.File]::WriteAllText((Join-Path $tmp 'pos3.txt'), 'posplain3', [System.Text.Encoding]::ASCII)
    $null = Rename-Item (Join-Path $tmp 'pos[3].txt') 'pos_hit.log' -ErrorAction Stop
    $flags += [bool]((Test-Path -LiteralPath (Join-Path $tmp 'pos[3].txt')) -and (-not (Test-Path -LiteralPath (Join-Path $tmp 'pos3.txt'))) -and ([System.IO.File]::ReadAllText((Join-Path $tmp 'pos_hit.log')) -eq 'posplain3'))

    # 10: extension change and multi-dot filename rename keep full leaf semantics (.Name vs .BaseName)
    $extOld = Join-Path $tmp 'archive.tar.gz'
    [System.IO.File]::WriteAllText($extOld, 'gzbytes', [System.Text.Encoding]::ASCII)
    $rExt = Rename-Item -LiteralPath $extOld -NewName 'archive_final.zip' -PassThru -ErrorAction Stop
    $flags += [bool](($rExt.Name -eq 'archive_final.zip') -and ($rExt.Extension -eq '.zip') -and ($rExt.BaseName -eq 'archive_final') -and ([System.IO.File]::ReadAllText((Join-Path $tmp 'archive_final.zip')) -eq 'gzbytes') -and (-not (Test-Path -LiteralPath $extOld)))
} catch {
    exit 1
} finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
if ($flags.Count -ne 10 -or ($flags -contains $false) -or (Test-Path -LiteralPath $tmp)) { exit 1 }
$keys = @(
    'path_wildcard_no_match_leaves_literal',
    'char_group_wildcard_single_char_match',
    'multi_target_wildcard_newname_rejected',
    'literalpath_multi_bracket_ranges_raw',
    'passthru_directory_returns_directoryinfo',
    'same_leaf_name_is_noop_success',
    'deep_nested_dir_rename_preserves_tree',
    'parent_ref_and_pure_dot_rejected',
    'positional_path_binds_wildcard_path_param',
    'extension_rename_name_vs_basename'
)
for ($i = 0; $i -lt 10; $i++) { Write-Output ($keys[$i] + '=true') }
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
path_wildcard_no_match_leaves_literal=true
char_group_wildcard_single_char_match=true
multi_target_wildcard_newname_rejected=true
literalpath_multi_bracket_ranges_raw=true
passthru_directory_returns_directoryinfo=true
same_leaf_name_is_noop_success=true
deep_nested_dir_rename_preserves_tree=true
parent_ref_and_pure_dot_rejected=true
positional_path_binds_wildcard_path_param=true
extension_rename_name_vs_basename=true
```

`path_wildcard_no_match_leaves_literal=true` 补上了 -Path 误伤分析里最容易被问到的另一半问题：目录里只放一个字面文件名 only[7].cfg，不存在 only7.cfg，此时用 -Path 传 only[7].cfg 的路径去改名会发生什么？它会抛错失败，脚本捕获到非空错误标识（该用例故意不断言未固定的具体错误类名，只验证失败事实与现场完整性），新名字 only_ren.cfg 没有生成，而原文件 only[7].cfg 仍在原地且内容保持 only7 文本不变。这说明 -Path 把模式拿去匹配目录项，匹配不到目标时不会「好心退化」成按字面文件名再试一次，而是直接报错——所以你即使没在通配模式下误改别的文件，也照样改不到自己真想改的那个方括号文件。`char_group_wildcard_single_char_match=true` 把字符组通配机制解释得更彻底：模式 set[12].log 中的 [12] 匹配的是字符集合里的一个字符（1 或 2），而不是两个数字字符。脚本只在目录里放 set[12].log 和 set1.log（刻意不放 set2.log），执行 -Path 指向 set[12].log 改名 set_hit.log 后，返回对象计数为 1，set1.log 被改走，新文件内容精确等于原 set1.log 的 char1，而 set[12].log 原封不动留着。这组实验把「字符组是单字符占位」的通配语义钉得死死的。

`multi_target_wildcard_newname_rejected=true` 与 `literalpath_multi_bracket_ranges_raw=true` 一攻一守。前者测试显式使用星号通配：multi_*.log 同时匹配了 multi_a.log 和 multi_b.log 两个真实文件，此时传单一固定 -NewName 为 multi_new.log，结果抛出 PSArgumentException 且 FQID 首段为 Argument，multi_a.log 与 multi_b.log 两个源文件都还在、内容分别保持 ma 和 mb 不变，目标 multi_new.log 也没有被创建。很多从 Linux 或其他批处理重命名工具转过来的用户会以为 Rename-Item 会把多个通配命中的文件批量改成同一个名字再自动加序号，或者把最后一个名字当成目录——实测它既不自动编号也不覆盖合并，而是在参数/项解析阶段发现多个目标无法共用一个单一 NewName 就直接拒绝，现场干净无损。要批量按规则各自改名，正确模式是先拿到确定的文件列表，在循环里对每个文件单独调用一次 -LiteralPath 加独立计算的新 -NewName。后者测试 `-LiteralPath` 面对更复杂的合法 NTFS 方括号文件名 raw[a-z][0-9].dat（里面同时有字符区间 a-z 和数字区间 0-9 两组方括号）：用 -LiteralPath 改名成 raw_done.dat 后原路径消失、新文件存在且内容精确为 rawstar，证明无论方括号里写的是字符区间还是多组嵌套形态，-LiteralPath 都一律按原样字面字符处理。

接下来三行涉及返回类型、同名幂等和深层子树保留。`passthru_directory_returns_directoryinfo=true` 验证对目录执行 -PassThru 时返回对象的短类型名精确是 DirectoryInfo（不是 FileInfo），.Name 为新的目录名 pt_dir_new，且新目录路径真实存在。所以写通用包装函数返回 -PassThru 结果并访问文件专有属性（如 .Length）前，对目录项要意识到返回的是 DirectoryInfo（它没有文件那种 .Length 含义），可以按 Test-Path 或 .PSIsContainer 分支处理。`same_leaf_name_is_noop_success=true` 给出了一个很有用的幂等事实：当源文件叫 same_name.txt，你传 -NewName 也叫 same_name.txt（叶子名完全相同）时，命令返回 NO_ERROR 不报错，文件仍然存在且内容仍是 same_body。这与「两个不同文件撞名报 RenameItemIOError」截然不同——Rename-Item 把目标名与源名指向同一项的情况当作无操作成功放行了。这条性质在做「规范化文件名大小写或格式清洗」脚本时很友好，但也要留意 Windows 默认大小写不敏感场景下改大小写的具体行为需按实际文件系统测试，本处验证的是完全相同叶子名。

最后三行聚焦路径边界、位置参数陷阱与属性细节。`deep_nested_dir_rename_preserves_tree=true` 在多层嵌套目录 deep_old 里建了 sub1\sub2 两级子目录和文件 leaf.bin.txt（内容 deep_payload_99），只改顶层目录名为 deep_new，旧顶层目录路径消失，新深层路径下文件存在且内容逐字符不变——重命名目录只换目录树入口节点的名字，内部所有层级和文件都不需要逐个搬动。`parent_ref_and_pure_dot_rejected=true` 展示两类特殊 -NewName 在不同层被拦截：带路径引用与反斜杠的父目录逃逸形式 `..` 加分隔符的字符串，在参数校验层就抛 PSArgumentException 加 FQID Argument；而单独一个英文句点 . 不含路径分隔符，通过了参数格式检查，却在文件系统执行层失败，抛出 IOException 加 FQID RenameItemIOError；两次失败后原文件 dot_src.txt 内容都完好无损。这个对比把「参数层报错 PSArgumentException/Argument」与「提供程序执行层报错 IOException/RenameItemIOError」的区分讲得清清楚楚，以后看 FQID 首段是 Argument 还是 RenameItemIOError，就能反推错误发生在哪一层。

最后两行是自动化脚本最实用的收尾提醒。`positional_path_binds_wildcard_path_param=true` 复现了一个非常隐蔽的写法陷阱：把参数元数据里 Position 0 绑定到 -Path 这件事用到位置参数写法 Rename-Item 源路径 新叶子名 时，源路径字符串 pos[3].txt 虽然没有显式写 -Path 参数名，但位置绑定让它依然走 -Path 通道——结果和显式 -Path 一样打偏：pos3.txt 被改成了 pos_hit.log 且内容 posplain3 跟过去，带方括号的 pos[3].txt 反而留在原地！所以「用位置参数更短」绝不是可以用在方括号文件上的理由，只要源名可能含通配元字符，就必须显式写 -LiteralPath。`extension_rename_name_vs_basename=true` 用文件 archive.tar.gz 改成 archive_final.zip 核对 -PassThru 返回的命名属性：改后 .Name 精确为 archive_final.zip（完整含扩展名），.Extension 为 .zip，.BaseName 为 archive_final（主名不含最后扩展名），新文件内容仍是原字节 gzbytes，旧路径已消失。做扩展名白名单校验或重命名后日志上报时，用对 .Name、.Extension、.BaseName 三个属性各自的含义，就不会再写出把主名当全名拼接出双扩展名的低级错误。另外进阶脚本里辅助函数接收 scriptblock 的参数命名为 $Action 而不是两个字母的短变量名，也是为了减少 PowerShell 动态作用域下参数名与调用方局部变量撞名的风险。

## 注意事项与适用边界

- 处理真实磁盘路径优先固定使用 -LiteralPath；位置参数首参绑定的是 -Path，同样会展开方括号通配，带方括号文件用位置参数也会打偏。
- -Force 不能覆盖已存在的同名目标文件，冲突时仍报 IOException 加 RenameItemIOError；虽然源和目标内容都不受损，脚本必须显式处理冲突分支。
- Rename-Item 源路径不存在抛 PSInvalidOperationException（FQID 首段 InvalidOperation）而非 ItemNotFound，写按异常分类的重试或幂等逻辑时务必对齐。
- 所有测试与批处理改名请在受控目录内进行并显式指定 -NewName 为纯叶子名；跨目录移动请使用 Move-Item，不要试图靠 -NewName 写分隔符路径完成。

