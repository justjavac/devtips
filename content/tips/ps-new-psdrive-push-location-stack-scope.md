---
title: New-PSDrive 与位置栈实测：挂载作用域、路径转换与弹栈规则
slug: ps-new-psdrive-push-location-stack-scope
summary: New-PSDrive 默认 Local 作用域，默认栈空弹静默而命名栈弹空即销毁。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-09-03'
publishedAt: '2026-09-03'
tags:
- powershell
- psdrive
- location
- scope
---

New-PSDrive 与 Push-Location 这组 cmdlet 一个管虚拟驱动器挂载一个管目录位置回退栈，只有弄清作用域挂载生命周期、虚拟路径与物理路径的转换以及位置栈的计数和空栈规则，自动化脚本才不会出现目录回不去或挂载残留。

先纠正两个最常见的先入为主。第一，New-PSDrive 默认不是静默命令，也不需要 PassThru 参数——本机实测它连 PassThru 参数都没有，默认就往成功管道返回 PSDriveInfo 对象；而函数内部用默认作用域挂载驱动器时，函数一返回挂载点就会自动消失，因为默认作用域就是 Local 而不是 Script。若想跨函数继续使用挂载点，得显式指定脚本级作用域，并在脚本收尾手动卸载。

位置栈也有两条极易让脚本逻辑悄悄偏掉的规则。其一，当前所在目录本身不计入栈深度，Push-Location 压进栈的是离开前的旧位置，连续推入三个目录需要弹三次才回到起点；而且读栈内深度必须读栈对象的 Count 属性，用数组子表达式包装后数元素会恒得 1。其二，PS 5.1 里对空默认栈执行 Pop-Location 是完全静默的空操作，即便加了 ErrorAction Stop 也不抛异常、错误变量里也收不到记录；但查询或弹出从未创建过的命名栈会直接抛参数异常，命名栈弹到空还会立即销毁。

本篇全部结论都在 Windows PowerShell 5.1.26100.10248 实机验证，所有路径实验都在系统临时目录下新建的随机目录内进行，并通过恢复原目录、配对弹栈、卸载测试驱动器与删除临时目录完成闭环清理。涉及空栈与异常 FQID 的测试放在隔离子进程里用 EncodedCommand 执行并抑制进度流输出，保证主脚本标准错误流完全干净、标准输出只含固定英文键名与布尔值。

## 操作与核心参数

下面这段核心示例在系统临时目录建两个子目录并挂载虚拟驱动器，进入其子目录后打印返回对象、盘符前缀与 ProviderPath 物理路径断言；接着演示函数内 Local 作用域挂载退出即消失，以及默认栈压两次后 Count 属性与数组包装计数差异、两次弹栈回退。末尾 finally 恢复原目录、清理挂载并删除临时目录，全程只输出 ASCII 布尔与计数。

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$orig = (Get-Location).Path
$origStk = (Get-Location -Stack).Count
$tmp = Join-Path ([IO.Path]::GetTempPath()) ('dt_core_' + [guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($tmp)
[void][IO.Directory]::CreateDirectory((Join-Path $tmp 'subA'))
[void][IO.Directory]::CreateDirectory((Join-Path $tmp 'subB'))
$drvName = 'CoreDemoDrv'
try {
    $ret = New-PSDrive -Name $drvName -PSProvider FileSystem -Root $tmp -ErrorAction Stop
    Write-Output ("new_psdrive_returns_obj=" + ($null -ne $ret))
    Write-Output ("drive_visible_count=" + @(Get-PSDrive -Name $drvName).Count)
    Set-Location -LiteralPath "${drvName}:\subA" -ErrorAction Stop
    $loc = Get-Location
    Write-Output ("loc_keeps_drive_prefix=" + $loc.Path.StartsWith("${drvName}:"))
    Write-Output ("providerpath_is_real_dir=" + [IO.Directory]::Exists($loc.ProviderPath))
    Set-Location -LiteralPath $orig
    function Test-LocalMount([string]$RootDir) {
        New-PSDrive -Name 'CoreLocalDrv' -PSProvider FileSystem -Root $RootDir -Scope Local | Out-Null
        return @(Get-PSDrive -Name 'CoreLocalDrv').Count
    }
    $inFn = Test-LocalMount $tmp
    $outFn = @(Get-PSDrive -Name 'CoreLocalDrv' -ErrorAction SilentlyContinue).Count
    Write-Output ("scope_local_in_fn_eq1=" + ($inFn -eq 1) + " gone_after_fn=" + ($outFn -eq 0))
    Push-Location -LiteralPath $tmp
    Push-Location -LiteralPath (Join-Path $tmp 'subB')
    Write-Output ("stack_cnt_prop=" + (Get-Location -Stack).Count + " array_wrap_cnt=" + @(Get-Location -Stack).Count)
    Pop-Location
    Write-Output ("pop1_at_tmp=" + ((Get-Location).Path.TrimEnd('\') -eq $tmp.TrimEnd('\')))
    Pop-Location
    Write-Output ("pop2_back_orig=" + ((Get-Location).Path.TrimEnd('\') -eq $orig.TrimEnd('\')))
} finally {
    Set-Location -LiteralPath $orig -ErrorAction SilentlyContinue
    while ((Get-Location -Stack).Count -gt $origStk) { Pop-Location -ErrorAction SilentlyContinue }
    Remove-PSDrive -Name $drvName -Force -ErrorAction SilentlyContinue | Out-Null
    Remove-PSDrive -Name 'CoreLocalDrv' -Force -ErrorAction SilentlyContinue | Out-Null
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
Write-Output ("cleanup_tmp_removed=" + (-not (Test-Path -LiteralPath $tmp)))
```

| 边界条件与注意事项 | 实测返回与默认值行为 | 边界条件与注意事项 |
|---|---|---|
| `New-PSDrive` cmdlet：挂载虚拟驱动器 | 默认向管道输出 PSDriveInfo 对象，无 PassThru 参数 | Scope、Persist、PSProvider、Root 参数均存在，默认 Scope 为 Local |
| `PSDrive` 提供者与根目录属性说明 | Provider 是 ProviderInfo 元数据对象，Provider.Name 才是名字 | FileSystem 类型提供者的 Name 为 FileSystem，Root 末尾可能带反斜杠 |
| `ProviderPath` 与 Convert-Path | 把当前虚拟盘符位置还原成底层真实物理文件系统路径 | 外部进程和 .NET 原生类不识别 PSDrive 盘符，应传转换后的路径 |
| `Scope` 作用域参数生命周期与取值 | Local 随当前局部作用域销毁，Script 绑定到所属脚本作用域 | Scope Script 在函数退出与脚本块退出后仍保留，需手动 Remove-PSDrive |
| `Push-Location` 与 PassThru 参数 | 默认静默不输出对象，指定 PassThru 时返回压入后的路径对象 | Push-Location 会把离开前的当前目录压栈并切换到目标目录 |
| `Get-Location -Stack` 栈对象 | 返回 PathInfoStack 类型对象，其 Count 属性才是真实栈深度 | 数组子表达式包装该对象后数元素个数恒为 1，不能用来测栈深 |
| `StackName` 独立命名栈参数说明 | 指定历史位置记入独立命名的栈而不动默认位置栈 | 不存在的命名栈查询和弹栈都抛异常，弹空后该命名栈即被销毁 |

## 发布脚本多目录切换与挂载隔离回退

想象你在写一个发布与产物收集脚本：构建产物散落在深层目录里，你希望给脚本使用者提供一个短而稳定的虚拟盘符路径（例如映射到产物目录的临时驱动器）方便浏览与拷贝，同时脚本内部还要频繁在不同仓库目录、打包目录和校验目录之间跳转，并在任何一步失败时都能回到进入脚本前的原始工作目录，不能留下挂载点也不能让 PowerShell 会话的当前位置停在已删除的临时目录里。直接靠一连串 Set-Location 切换虽然简单，但一出异常就会在错误目录里继续跑后续删除命令，风险极高。

用 New-PSDrive 配合位置栈可以把「临时虚拟视图」和「目录跳转回退」分开管理。操作步骤建议这样组织：第一，临时挂载点只在函数内部使用时一律显式加 `-Scope Local`（或者直接省略 `-Scope`，实测默认就是 Local），这样函数正常返回或异常退出时局部作用域销毁，挂载点自动卸载，外部会话完全看不到残留；如果这个挂载必须暴露给调用方后续命令使用，再显式选 `-Scope Script`，但必须在脚本主流程的 finally 里调用 Remove-PSDrive 显式卸载，因为实测 Script 作用域在函数退出甚至脚本块退出后依然存在。第二，挂载前务必确认 `-Root` 目录真实存在，并使用 `-ErrorAction Stop` 把错误转成可捕获异常：实测根目录不存在时 New-PSDrive 抛出 IOException（FQID 首段 DriveRootError），且失败后驱动器列表计数为 0，没有半残留，你可以在 catch 里干净地报告「根目录无效」并终止本次操作。

第三，在虚拟驱动器内部工作时，PowerShell 的 cmdlet（如 Get-ChildItem、Test-Path -LiteralPath）都认识虚拟盘符路径，但要把路径交给外部进程或 .NET 原生 IO 类时，必须取 `(Get-Location).ProviderPath` 或用 `Convert-Path` 转换——实测 `.NET` 的 Directory.Exists 直接检查虚拟路径会返回 False，检查 ProviderPath 才返回 True。第四，目录跳转统一走「先 Push-Location 进入目标、把业务逻辑放进 try 块、在 finally 块里 Pop-Location 弹回」的配对模板；对涉及多层跳转或命名栈的逻辑，进入前先记录默认栈深度基线，退出时恢复到该基线。最后清理顺序切勿颠倒：先 Set-Location 离开临时目录回到原始位置，再弹回多余栈项和卸载 PSDrive，最后删除临时目录并断言 Test-Path 为 False，这样即使脚本中途抛错也不会卡在已被删除的目录句柄里。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$origLoc = (Get-Location).Path
$origStackCnt = (Get-Location -Stack).Count
$tmp = Join-Path ([IO.Path]::GetTempPath()) ('dt_ps_basic_' + [guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($tmp)
[void][IO.Directory]::CreateDirectory((Join-Path $tmp 'subA'))
[void][IO.Directory]::CreateDirectory((Join-Path $tmp 'subB'))
$tmpFull = (Get-Item -LiteralPath $tmp).FullName.TrimEnd('\')

function Invoke-Check([scriptblock]$Action) {
    try {
        $val = & $Action
        if ($val -is [bool] -and @($val).Count -eq 1) {
            return $val
        }
        return $false
    } catch {
        return $false
    }
}

function Mount-LocalPair([string]$RootDir) {
    New-PSDrive -Name 'DtBLoc' -PSProvider FileSystem -Root $RootDir -Scope Local -ErrorAction Stop | Out-Null
    New-PSDrive -Name 'DtBDef' -PSProvider FileSystem -Root $RootDir -ErrorAction Stop | Out-Null
    return (@(Get-PSDrive -Name 'DtBLoc' -ErrorAction SilentlyContinue).Count.ToString() + ',' + @(Get-PSDrive -Name 'DtBDef' -ErrorAction SilentlyContinue).Count.ToString())
}

function Mount-ScriptPair([string]$RootDir) {
    New-PSDrive -Name 'DtBScr' -PSProvider FileSystem -Root $RootDir -Scope Script -ErrorAction Stop | Out-Null
    return @(Get-PSDrive -Name 'DtBScr' -ErrorAction SilentlyContinue).Count
}

$results = [ordered]@{}

$results['psdrive_cmd_params_and_no_passthru'] = Invoke-Check {
    $p = (Get-Command New-PSDrive).Parameters
    ($p.ContainsKey('Scope') -and $p.ContainsKey('Persist') -and $p.ContainsKey('PSProvider') -and $p.ContainsKey('Root') -and -not $p.ContainsKey('PassThru'))
}

$results['psdrive_default_output_and_provider_meta'] = Invoke-Check {
    try {
        $ret = New-PSDrive -Name 'DtBDrv' -PSProvider FileSystem -Root $tmp -ErrorAction Stop
        $drv = Get-PSDrive -Name 'DtBDrv' -ErrorAction Stop
        $cnt = @(Get-PSDrive -Name 'DtBDrv' -ErrorAction SilentlyContinue).Count
        ($null -ne $ret -and $ret.GetType().Name -eq 'PSDriveInfo' -and $cnt -eq 1 -and $drv.Root.TrimEnd('\') -eq $tmpFull -and $drv.Provider.Name -eq 'FileSystem' -and $drv.Provider.GetType().Name -eq 'ProviderInfo')
    } finally {
        Remove-PSDrive -Name 'DtBDrv' -Force -ErrorAction SilentlyContinue | Out-Null
    }
}

$results['psdrive_virtual_path_children_and_location'] = Invoke-Check {
    try {
        New-PSDrive -Name 'DtBDrv2' -PSProvider FileSystem -Root $tmp -ErrorAction Stop | Out-Null
        $childCnt = @(Get-ChildItem -Path 'DtBDrv2:\' -ErrorAction Stop).Count
        Set-Location -LiteralPath 'DtBDrv2:\subA' -ErrorAction Stop
        $loc = Get-Location
        $cp = Convert-Path -Path 'DtBDrv2:\subA'
        ($childCnt -eq 2 -and $loc.Drive.Name -eq 'DtBDrv2' -and $loc.Path.StartsWith('DtBDrv2:') -and $loc.Provider.Name -eq 'FileSystem' -and $loc.Path -ne $loc.ProviderPath -and $loc.ProviderPath.EndsWith('subA') -and [IO.Directory]::Exists($loc.ProviderPath) -and -not [IO.Directory]::Exists($loc.Path) -and $cp -eq $loc.ProviderPath)
    } finally {
        Set-Location -LiteralPath $origLoc -ErrorAction SilentlyContinue
        Remove-PSDrive -Name 'DtBDrv2' -Force -ErrorAction SilentlyContinue | Out-Null
    }
}

$results['psdrive_scope_local_vs_default_gone_on_fn_exit'] = Invoke-Check {
    $inPair = Mount-LocalPair $tmp
    $outLoc = @(Get-PSDrive -Name 'DtBLoc' -ErrorAction SilentlyContinue).Count
    $outDef = @(Get-PSDrive -Name 'DtBDef' -ErrorAction SilentlyContinue).Count
    & { New-PSDrive -Name 'DtBBlkLoc' -PSProvider FileSystem -Root $tmp -Scope Local -ErrorAction Stop | Out-Null }
    $outBlkLoc = @(Get-PSDrive -Name 'DtBBlkLoc' -ErrorAction SilentlyContinue).Count
    ($inPair -eq '1,1' -and $outLoc -eq 0 -and $outDef -eq 0 -and $outBlkLoc -eq 0)
}

$results['psdrive_scope_script_persists_outside_fn_and_block'] = Invoke-Check {
    $inCnt = Mount-ScriptPair $tmp
    & { New-PSDrive -Name 'DtBScrBlk' -PSProvider FileSystem -Root $tmp -Scope Script -ErrorAction Stop | Out-Null }
    $outScr = @(Get-PSDrive -Name 'DtBScr' -ErrorAction SilentlyContinue).Count
    $outBlk = @(Get-PSDrive -Name 'DtBScrBlk' -ErrorAction SilentlyContinue).Count
    try {
        ($inCnt -eq 1 -and $outScr -eq 1 -and $outBlk -eq 1)
    } finally {
        Remove-PSDrive -Name 'DtBScr' -Force -ErrorAction SilentlyContinue | Out-Null
        Remove-PSDrive -Name 'DtBScrBlk' -Force -ErrorAction SilentlyContinue | Out-Null
    }
}

$results['psdrive_bad_root_ioexception_atomic_no_leftover'] = Invoke-Check {
    $exName = ''
    $fqid0 = ''
    $recType = ''
    try {
        New-PSDrive -Name 'DtBBad' -PSProvider FileSystem -Root (Join-Path $tmp 'no_such_xyz_777') -ErrorAction Stop | Out-Null
    } catch {
        $exName = $_.Exception.GetType().Name
        $fqid0 = ($_.FullyQualifiedErrorId -split ',')[0]
        $recType = $_.GetType().Name
    }
    $left = @(Get-PSDrive -Name 'DtBBad' -ErrorAction SilentlyContinue).Count
    ($exName -eq 'IOException' -and $fqid0 -eq 'DriveRootError' -and $recType -eq 'ErrorRecord' -and $left -eq 0)
}

$results['remove_psdrive_removes_mount_entry'] = Invoke-Check {
    try {
        New-PSDrive -Name 'DtBRem' -PSProvider FileSystem -Root $tmp -ErrorAction Stop | Out-Null
        $before = @(Get-PSDrive -Name 'DtBRem' -ErrorAction SilentlyContinue).Count
        Remove-PSDrive -Name 'DtBRem' -Force -ErrorAction Stop
        $after = @(Get-PSDrive -Name 'DtBRem' -ErrorAction SilentlyContinue).Count
        ($before -eq 1 -and $after -eq 0)
    } finally {
        Remove-PSDrive -Name 'DtBRem' -Force -ErrorAction SilentlyContinue | Out-Null
    }
}

$results['push_location_stack_type_count_vs_array_wrap'] = Invoke-Check {
    $st = Get-Location -Stack
    $tname = $st.GetType().FullName
    $c0 = $st.Count
    $a0 = @(Get-Location -Stack).Count
    try {
        Push-Location -LiteralPath $tmp -ErrorAction Stop
        Push-Location -LiteralPath (Join-Path $tmp 'subA') -ErrorAction Stop
        $c2 = (Get-Location -Stack).Count
        $a2 = @(Get-Location -Stack).Count
    } finally {
        Set-Location -LiteralPath $origLoc -ErrorAction SilentlyContinue
        while ((Get-Location -Stack).Count -gt $origStackCnt) { Pop-Location -ErrorAction SilentlyContinue }
    }
    $cEnd = (Get-Location -Stack).Count
    ($tname -eq 'System.Management.Automation.PathInfoStack' -and $c0 -eq $origStackCnt -and $a0 -eq 1 -and $c2 -eq ($origStackCnt + 2) -and $a2 -eq 1 -and $cEnd -eq $origStackCnt)
}

$results['push_location_lifo_three_pushes_pops_and_setlocation'] = Invoke-Check {
    $sA = Join-Path $tmp 'subA'
    $sB = Join-Path $tmp 'subB'
    try {
        $beforeSet = (Get-Location -Stack).Count
        Set-Location -LiteralPath $sA -ErrorAction Stop
        $afterSet = (Get-Location -Stack).Count
        Set-Location -LiteralPath $origLoc -ErrorAction Stop
        Push-Location -LiteralPath $tmp -ErrorAction Stop
        Push-Location -LiteralPath $sA -ErrorAction Stop
        Push-Location -LiteralPath $sB -ErrorAction Stop
        $c3 = (Get-Location -Stack).Count
        $atB = ((Get-Location).Path.TrimEnd('\') -eq $sB)
        Pop-Location -ErrorAction Stop
        $atA1 = ((Get-Location).Path.TrimEnd('\') -eq $sA)
        Pop-Location -ErrorAction Stop
        $atTmp2 = ((Get-Location).Path.TrimEnd('\') -eq $tmp)
        Pop-Location -ErrorAction Stop
        $atOrig3 = ((Get-Location).Path.TrimEnd('\') -eq $origLoc.TrimEnd('\'))
        $cEnd = (Get-Location -Stack).Count
        ($beforeSet -eq $origStackCnt -and $afterSet -eq $origStackCnt -and $c3 -eq ($origStackCnt + 3) -and $atB -and $atA1 -and $atTmp2 -and $atOrig3 -and $cEnd -eq $origStackCnt)
    } finally {
        Set-Location -LiteralPath $origLoc -ErrorAction SilentlyContinue
        while ((Get-Location -Stack).Count -gt $origStackCnt) { Pop-Location -ErrorAction SilentlyContinue }
    }
}

$results['push_location_passthru_and_default_silent'] = Invoke-Check {
    try {
        $pt = Push-Location -LiteralPath $tmp -PassThru -ErrorAction Stop
        $ptOk = ($null -ne $pt -and $pt.Path.TrimEnd('\') -eq $tmp)
        Pop-Location -ErrorAction Stop
        $silent = Push-Location -LiteralPath $tmp -ErrorAction Stop
        $silentOk = ($null -eq $silent)
        Pop-Location -ErrorAction Stop
        $hasParam = (Get-Command Push-Location).Parameters.ContainsKey('PassThru')
        ($ptOk -and $silentOk -and $hasParam -and (Get-Location -Stack).Count -eq $origStackCnt)
    } finally {
        Set-Location -LiteralPath $origLoc -ErrorAction SilentlyContinue
        while ((Get-Location -Stack).Count -gt $origStackCnt) { Pop-Location -ErrorAction SilentlyContinue }
    }
}

try {
    $bad = @($results.GetEnumerator() | Where-Object { $_.Value -ne $true })
    if ($results.Count -ne 10 -or $bad.Count -gt 0) {
        $badNames = ($bad | ForEach-Object { $_.Key }) -join ','
        throw ("basic checks failed: " + $badNames)
    }
} finally {
    Set-Location -LiteralPath $origLoc -ErrorAction SilentlyContinue
    foreach ($n in @('DtBDrv', 'DtBDrv2', 'DtBLoc', 'DtBDef', 'DtBScr', 'DtBScrBlk', 'DtBRem', 'DtBBad', 'DtBBlkLoc')) {
        Remove-PSDrive -Name $n -Force -ErrorAction SilentlyContinue | Out-Null
    }
    while ((Get-Location -Stack).Count -gt $origStackCnt) { Pop-Location -ErrorAction SilentlyContinue }
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

foreach ($k in $results.Keys) {
    Write-Output ($k + '=true')
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
psdrive_cmd_params_and_no_passthru=true
psdrive_default_output_and_provider_meta=true
psdrive_virtual_path_children_and_location=true
psdrive_scope_local_vs_default_gone_on_fn_exit=true
psdrive_scope_script_persists_outside_fn_and_block=true
psdrive_bad_root_ioexception_atomic_no_leftover=true
remove_psdrive_removes_mount_entry=true
push_location_stack_type_count_vs_array_wrap=true
push_location_lifo_three_pushes_pops_and_setlocation=true
push_location_passthru_and_default_silent=true
```

![New-PSDrive 与位置栈实测：挂载作用域、路径转换与弹栈规则 终端实测输出截图](/images/ps-new-psdrive-push-location-stack-scope-output.png)

第一组结果把挂载对象本身说透：`psdrive_cmd_params_and_no_passthru=true` 检查 `Get-Command New-PSDrive` 的参数表，确认 `Scope`、`Persist`、`PSProvider`、`Root` 四个参数全部存在，而 `PassThru` 键在参数表里不存在；原因就在第二行 `psdrive_default_output_and_provider_meta=true` 里——直接执行不带任何额外输出开关的 New-PSDrive 并接住返回值，返回值非空且运行时类型名精确为 `PSDriveInfo`，它本来就默认输出对象，所以根本不需要 PassThru 参数。同一条断言还确认按名字查 `Get-PSDrive` 计数为 1，驱动器 `Root` 去掉尾部反斜杠后与临时根目录完全相等，`Provider.Name` 为 `'FileSystem'`，而 `Provider` 属性自身的对象类型名是 `ProviderInfo`——`Provider` 装的是提供者元数据包装对象，想要提供者名字符串必须再取一层 `.Name`，直接拿 `Provider` 去字符串比较会拿到类型名而不是 FileSystem。第三行 `remove_psdrive_removes_mount_entry=true` 验证执行 Remove-PSDrive 加 Force 卸载后，再按名字查询驱动器计数精确回到 0。

第二组结果对比「虚拟路径视图」与「物理路径」以及失败挂载的原子性：`psdrive_virtual_path_children_and_location=true` 在挂载好的虚拟盘根目录下列子项，数量精确为临时根下的两个子目录 `subA`、`subB`；接着 Set-Location 进入虚拟盘的 `subA` 后，`Get-Location` 返回对象的 `Drive.Name` 是虚拟驱动器名，`.Path` 字符串以虚拟盘符加冒号开头而不是物理盘路径，并且 `.Path` 与 `.ProviderPath` 不相等。关键结论在 `.ProviderPath` 上：它的末尾是 `subA` 且用 .NET 原生 `[IO.Directory]::Exists` 检查返回 `True`，而对 `.Path` 虚拟路径做同样的 .NET 原生检查返回 `False`，同时 `Convert-Path` 转换出来的路径与 `.ProviderPath` 完全相等。这就是为什么把路径传给外部命令行程序或底层 .NET API 时不能直接丢 PowerShell 虚拟盘符路径。再看 `psdrive_bad_root_ioexception_atomic_no_leftover=true`：挂载一个不存在的子目录作为 Root 并加 `-ErrorAction Stop` 时进入 catch 块，catch 里 `$_` 的对象类型名是 `ErrorRecord`，`$_.Exception.GetType().Name` 才是异常类型 `'IOException'`，`FullyQualifiedErrorId` 按英文逗号切分后的第 0 段精确为 `'DriveRootError'`，失败后按名字查驱动器计数为 0——失败是原子的，不会留下半挂载的空壳驱动器项。

第三组结果是本文最实用的生命周期对照，在函数内部分别做三种挂载再退出来看外部计数：`psdrive_scope_local_vs_default_gone_on_fn_exit=true` 显示在测试函数里用显式 `-Scope Local` 和不传 `-Scope`（走默认作用域）各挂一个驱动器，函数内部两者计数都是 1 都可用，但函数返回后外部查询计数双双立刻变成 0；另外在 `& { ... }` 脚本块里用 `-Scope Local` 挂载，退出脚本块后外部计数同样是 0。也就是说**默认作用域就是 Local**，局部挂载随局部作用域消亡，用完即走非常干净。反过来 `psdrive_scope_script_persists_outside_fn_and_block=true` 显示：在函数内部用 `-Scope Script` 挂载的驱动器函数内计数为 1，函数返回后外部计数仍为 1；在 `& { ... }` 脚本块里用 `-Scope Script` 挂载，退出脚本块后外部计数也仍为 1。因为 `&` 只打开普通子作用域，而 Script 作用域指向的是所属脚本文件的作用域，不会因为某一层函数或普通子脚本块结束而自动回收。测试末尾两条断言都在 finally 里手动 Remove-PSDrive 把它们卸掉了——你用 `-Scope Script` 时也必须自己负责卸载。

第四组结果专治位置栈计数与回退顺序的误解：`push_location_stack_type_count_vs_array_wrap=true` 首先确认 `(Get-Location -Stack)` 的完整 .NET 类型全名是 `System.Management.Automation.PathInfoStack`；在起始栈深为基线值、随后压入 2 个位置两种状态下，读取栈对象的 `.Count` 属性分别得到基线深度和基线加 2，而用数组子表达式把栈命令包起来再取数组的 Count 属性，在两种状态下得到的数字却都恒等于 1！原因是 Get-Location 的栈输出把这个 PathInfoStack 集合对象作为**一个整体对象**送上管道，数组子表达式就把它包成了只含 1 个元素的数组，所以数出来的永远是「装了 1 个栈对象」而不是「栈里存了几个位置」。接着 `push_location_lifo_three_pushes_pops_and_setlocation=true` 验证普通 Set-Location 切换目录完全不改变栈深；从原目录依次 Push-Location 到临时根、`subA`、`subB` 后，栈深比初始多出 3、当前位于 `subB`，连续弹三次依次回到 `subA`、临时根目录、最初的原始目录，栈深恢复到初始基线。之所以推三次要弹三次才回原位，是因为每次压栈存入的是「推入前的旧位置」，当前所在位置从不入栈。最后 `push_location_passthru_and_default_silent=true` 对照了 Push-Location 的输出开关：参数表里确实有 `PassThru`，带 `-PassThru` 时返回非空路径对象且 `.Path` 等于目标目录，不带时返回 `$null` 完全静默，两次随后 Pop 回来后栈深依然回到基线。

## 常见报错与排查对照

下面这张排查表汇总了在 Windows PowerShell 5.1 里使用 New-PSDrive 和位置栈时的七类高频问题，覆盖函数返回后挂载消失、Script 作用域残留、外部命令不认识虚拟盘符、栈深度误读、空栈弹栈静默放行以及命名栈弹空后误查等场景，并给出对应的纠正写法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 函数内部挂载的盘符出了函数就不见了 | 默认作用域和 Local 都绑定函数局部作用域退出即销毁 | 若需调用方继续使用改用 Scope Script 并在脚本末尾手动卸载 |
| Scope Script 驱动器一直残留到会话结束 | Script 作用域绑定脚本级作用域不随函数或脚本块退出消失 | 在脚本主流程的 finally 块中执行 Remove-PSDrive 加 Force 卸载 |
| 外部命令或 .NET 类说虚拟盘路径不存在 | 外部进程与 .NET 原生 API 不认识 PowerShell 虚拟盘符 | 改用 Get-Location 的 ProviderPath 或 Convert-Path 转物理路径 |
| 用数组包装测栈深度永远得到 1 | Get-Location 输出的是单个 PathInfoStack 栈对象本身 | 直接读取栈对象的 Count 属性值获取栈内保存的位置个数 |
| 多弹了一次 Pop-Location 脚本毫无报错 | 默认空栈弹栈在 PS 5.1 是完全静默无操作不抛任何错误 | 用 try 加 Push 与 finally 加 Pop 严格配对并按基线深度核对 |
| 查询不存在的命名栈意外抛参数异常 | 命名栈只有推入后才创建弹空后还会自动销毁消失 | 操作前自行记录已建栈名或捕获 PSArgumentException 处理 |
| New-PSDrive 报 Root 不存在但脚本没进 catch | 非终止错误默认不会抛异常进 catch 流程 | 调用时显式加 ErrorAction Stop 把错误转成可捕获终止异常 |

## 命名栈生命周期与跨驱动器回退隔离实测

进阶脚本把默认栈和命名栈拆开放在隔离子 PowerShell 进程里做严格对照：验证空默认栈加 ErrorAction Stop 仍静默无错、不存在命名栈的异常类型与 FQID、命名栈推入弹出与弹空销毁全周期、与默认栈的深度隔离，以及跨 PSDrive 虚拟盘位置入栈后的还原和带特殊字符目录的 LiteralPath 处理。

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$origLoc = (Get-Location).Path
$origStackCnt = (Get-Location -Stack).Count
$tmp = Join-Path ([IO.Path]::GetTempPath()) ('dt_ps_adv_' + [guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($tmp)
[void][IO.Directory]::CreateDirectory((Join-Path $tmp 'subA'))
[void][IO.Directory]::CreateDirectory((Join-Path $tmp 'subB'))
[void][IO.Directory]::CreateDirectory((Join-Path $tmp 'sub[1]'))
[IO.File]::WriteAllText((Join-Path (Join-Path $tmp 'subA') 'marker_a.txt'), 'hello')
$tmpFull = (Get-Item -LiteralPath $tmp).FullName.TrimEnd('\')
$tmpEsc = $tmpFull.Replace("'", "''")

function Invoke-Check([scriptblock]$Action) {
    try {
        $val = & $Action
        if ($val -is [bool] -and @($val).Count -eq 1) {
            return $val
        }
        return $false
    } catch {
        return $false
    }
}

function Invoke-PsChild([string]$ChildBody) {
    $head = '$ProgressPreference=''SilentlyContinue''; $ErrorActionPreference=''Stop''; '
    $full = $head + $ChildBody
    $enc = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($full))
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
    $psi.Arguments = "-NoProfile -ExecutionPolicy Bypass -EncodedCommand $enc"
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = [Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [Text.Encoding]::UTF8
    $p = [System.Diagnostics.Process]::Start($psi)
    try {
        $so = $p.StandardOutput.ReadToEnd()
        $se = $p.StandardError.ReadToEnd()
        [void]$p.WaitForExit(15000)
        if (-not $p.HasExited) {
            $p.Kill()
            return $null
        }
        return [pscustomobject]@{ Rc = $p.ExitCode; Out = $so.Trim(); Err = $se }
    } finally {
        $p.Dispose()
    }
}

$results = [ordered]@{}

$results['adv_empty_default_stack_pop_silent_noop'] = Invoke-Check {
    $body = @'
$s0 = (Get-Location).Path
$c0 = (Get-Location -Stack).Count
$r = 'NO_THROW'
$ev = @()
try { Pop-Location -ErrorAction Stop -ErrorVariable ev } catch { $r = $_.Exception.GetType().Name }
$locSame = ((Get-Location).Path -eq $s0)
$stSame = ((Get-Location -Stack).Count -eq $c0)
Write-Output "res=$r errCnt=$($ev.Count) locSame=$locSame stSame=$stSame stWasZero=$($c0 -eq 0)"
'@
    $c = Invoke-PsChild $body
    ($null -ne $c -and $c.Rc -eq 0 -and $c.Err.Length -eq 0 -and $c.Out -eq 'res=NO_THROW errCnt=0 locSame=True stSame=True stWasZero=True')
}

$results['adv_named_stack_nonexistent_get_and_pop_throw'] = Invoke-Check {
    $body = @'
$s0 = (Get-Location).Path
$g = 'NO_THROW'
$p = 'NO_THROW'
try { Get-Location -Stack -StackName 'DtNeverStack0903' -ErrorAction Stop | Out-Null } catch { $g = $_.Exception.GetType().Name + '/' + ($_.FullyQualifiedErrorId -split ',')[0] }
try { Pop-Location -StackName 'DtNeverStack0903' -ErrorAction Stop } catch { $p = $_.Exception.GetType().Name + '/' + ($_.FullyQualifiedErrorId -split ',')[0] }
$locSame = ((Get-Location).Path -eq $s0)
Write-Output "getErr=$g popErr=$p locSame=$locSame"
'@
    $c = Invoke-PsChild $body
    ($null -ne $c -and $c.Rc -eq 0 -and $c.Err.Length -eq 0 -and $c.Out -eq 'getErr=PSArgumentException/Argument popErr=PSArgumentException/Argument locSame=True')
}

$results['adv_named_stack_two_push_pop_exact_lifo'] = Invoke-Check {
    $body = @'
$orig = (Get-Location).Path
$def0 = (Get-Location -Stack).Count
Push-Location -LiteralPath '__TMP__\subA' -StackName 'DtAdvTwo'
$c1 = (Get-Location -Stack -StackName 'DtAdvTwo').Count
Push-Location -LiteralPath '__TMP__\subB' -StackName 'DtAdvTwo'
$c2 = (Get-Location -Stack -StackName 'DtAdvTwo').Count
$atB = ((Get-Location).Path.TrimEnd('\') -eq '__TMP__\subB')
$defSame = ((Get-Location -Stack).Count -eq $def0)
Pop-Location -StackName 'DtAdvTwo'
$cAfter1 = (Get-Location -Stack -StackName 'DtAdvTwo').Count
$pop1A = ((Get-Location).Path.TrimEnd('\') -eq '__TMP__\subA')
Pop-Location -StackName 'DtAdvTwo'
$pop2Orig = ((Get-Location).Path.TrimEnd('\') -eq $orig.TrimEnd('\'))
$gone = 'NO'
try { Get-Location -Stack -StackName 'DtAdvTwo' -ErrorAction Stop | Out-Null } catch { $gone = ($_.Exception.GetType().Name -eq 'PSArgumentException' -and ($_.FullyQualifiedErrorId -split ',')[0] -eq 'Argument') }
Write-Output "c1=$c1 c2=$c2 atB=$atB defSame=$defSame cAfter1=$cAfter1 pop1A=$pop1A pop2Orig=$pop2Orig gonePSArg=$gone"
'@
    $body = $body.Replace('__TMP__', $tmpEsc)
    $c = Invoke-PsChild $body
    ($null -ne $c -and $c.Rc -eq 0 -and $c.Err.Length -eq 0 -and $c.Out -eq 'c1=1 c2=2 atB=True defSame=True cAfter1=1 pop1A=True pop2Orig=True gonePSArg=True')
}

$results['adv_named_stack_empty_destroyed_and_recreate'] = Invoke-Check {
    $body = @'
Push-Location -LiteralPath '__TMP__\subA' -StackName 'DtAdvOne'
$c1 = (Get-Location -Stack -StackName 'DtAdvOne').Count
Pop-Location -StackName 'DtAdvOne'
$g1 = 'NO'
$p1 = 'NO'
try { Get-Location -Stack -StackName 'DtAdvOne' -ErrorAction Stop | Out-Null } catch { $g1 = $_.Exception.GetType().Name }
try { Pop-Location -StackName 'DtAdvOne' -ErrorAction Stop } catch { $p1 = $_.Exception.GetType().Name }
Push-Location -LiteralPath '__TMP__\subB' -StackName 'DtAdvOne'
$rebuilt = ((Get-Location -Stack -StackName 'DtAdvOne').Count -eq 1 -and (Get-Location).Path.TrimEnd('\') -eq '__TMP__\subB')
Pop-Location -StackName 'DtAdvOne'
Write-Output "c1=$c1 afterEmptyGet=$g1 afterEmptyPop=$p1 rebuilt=$rebuilt"
'@
    $body = $body.Replace('__TMP__', $tmpEsc)
    $c = Invoke-PsChild $body
    ($null -ne $c -and $c.Rc -eq 0 -and $c.Err.Length -eq 0 -and $c.Out -eq 'c1=1 afterEmptyGet=PSArgumentException afterEmptyPop=PSArgumentException rebuilt=True')
}

$results['adv_named_stack_independent_from_default_stack'] = Invoke-Check {
    $body = @'
$defStart = (Get-Location -Stack).Count
Push-Location -LiteralPath '__TMP__'
Push-Location -LiteralPath '__TMP__\subA'
$def2 = (Get-Location -Stack).Count
Push-Location -StackName 'DtAdvInd' -LiteralPath '__TMP__\subB'
Push-Location -StackName 'DtAdvInd' -LiteralPath '__TMP__'
$n2 = (Get-Location -Stack -StackName 'DtAdvInd').Count
$defStill2 = ((Get-Location -Stack).Count -eq $def2)
Pop-Location -StackName 'DtAdvInd'
$n1 = (Get-Location -Stack -StackName 'DtAdvInd').Count
$defAfterNamedPop = (Get-Location -Stack).Count
Pop-Location
Pop-Location
$defBackStart = ((Get-Location -Stack).Count -eq $defStart)
Pop-Location -StackName 'DtAdvInd'
$ok = ($def2 -eq ($defStart + 2) -and $n2 -eq 2 -and $defStill2 -and $n1 -eq 1 -and $defAfterNamedPop -eq $def2 -and $defBackStart)
Write-Output "independentOk=$ok"
'@
    $body = $body.Replace('__TMP__', $tmpEsc)
    $c = Invoke-PsChild $body
    ($null -ne $c -and $c.Rc -eq 0 -and $c.Err.Length -eq 0 -and $c.Out -eq 'independentOk=True')
}

$results['adv_cross_psdrive_location_stack_restore'] = Invoke-Check {
    $body = @'
$orig = (Get-Location).Path
New-PSDrive -Name 'DtChildDrv' -PSProvider FileSystem -Root '__TMP__' -ErrorAction Stop | Out-Null
Push-Location -LiteralPath 'DtChildDrv:\subA' -ErrorAction Stop
$atVirt = ((Get-Location).Path.StartsWith('DtChildDrv:') -and (Get-Location).Drive.Name -eq 'DtChildDrv')
Push-Location -LiteralPath '__TMP__\subB' -ErrorAction Stop
$curPhysB = ((Get-Location).Path.TrimEnd('\') -eq '__TMP__\subB')
Pop-Location -ErrorAction Stop
$backVirt = ((Get-Location).Drive.Name -eq 'DtChildDrv' -and (Get-Location).Path.StartsWith('DtChildDrv:\subA'))
Pop-Location -ErrorAction Stop
$backOrig = ((Get-Location).Path.TrimEnd('\') -eq $orig.TrimEnd('\'))
Remove-PSDrive -Name 'DtChildDrv' -Force -ErrorAction Stop
$drvGone = (@(Get-PSDrive -Name 'DtChildDrv' -ErrorAction SilentlyContinue).Count -eq 0)
Write-Output "atVirt=$atVirt curPhysB=$curPhysB backVirt=$backVirt backOrig=$backOrig drvGone=$drvGone"
'@
    $body = $body.Replace('__TMP__', $tmpEsc)
    $c = Invoke-PsChild $body
    ($null -ne $c -and $c.Rc -eq 0 -and $c.Err.Length -eq 0 -and $c.Out -eq 'atVirt=True curPhysB=True backVirt=True backOrig=True drvGone=True')
}

$results['adv_psdrive_subroot_mapping_and_literal_testpath'] = Invoke-Check {
    try {
        New-PSDrive -Name 'DtSubRoot' -PSProvider FileSystem -Root (Join-Path $tmp 'subA') -ErrorAction Stop | Out-Null
        $files = @(Get-ChildItem -Path 'DtSubRoot:\' -File -ErrorAction Stop)
        $tpVirt = Test-Path -LiteralPath 'DtSubRoot:\marker_a.txt' -ErrorAction Stop
        Set-Location -LiteralPath 'DtSubRoot:\' -ErrorAction Stop
        $loc = Get-Location
        $rootOk = ($loc.Drive.Name -eq 'DtSubRoot' -and $loc.ProviderPath.TrimEnd('\') -eq (Get-Item -LiteralPath (Join-Path $tmp 'subA')).FullName.TrimEnd('\'))
        ($files.Count -eq 1 -and $files[0].Name -eq 'marker_a.txt' -and $tpVirt -and $rootOk)
    } finally {
        Set-Location -LiteralPath $origLoc -ErrorAction SilentlyContinue
        Remove-PSDrive -Name 'DtSubRoot' -Force -ErrorAction SilentlyContinue | Out-Null
    }
}

$results['adv_push_location_literalpath_bracket_dir'] = Invoke-Check {
    $brDir = Join-Path $tmp 'sub[1]'
    try {
        Push-Location -LiteralPath $brDir -ErrorAction Stop
        $inside = ((Get-Location).Path.TrimEnd('\') -eq $brDir -and (Get-Location).Path.EndsWith('sub[1]'))
        $stCnt = (Get-Location -Stack).Count
        Pop-Location -ErrorAction Stop
        $back = ((Get-Location).Path.TrimEnd('\') -eq $origLoc.TrimEnd('\'))
        ($inside -and $stCnt -eq ($origStackCnt + 1) -and $back -and (Get-Location -Stack).Count -eq $origStackCnt)
    } finally {
        Set-Location -LiteralPath $origLoc -ErrorAction SilentlyContinue
        while ((Get-Location -Stack).Count -gt $origStackCnt) { Pop-Location -ErrorAction SilentlyContinue }
    }
}

$results['adv_nested_try_finally_push_pop_pairing'] = Invoke-Check {
    function Enter-Outer([string]$DirA, [string]$DirB, [int]$BaseCnt) {
        Push-Location -LiteralPath $DirA -ErrorAction Stop
        try {
            $outerOk = ((Get-Location -Stack).Count -eq ($BaseCnt + 1))
            function Enter-Inner([string]$TargetDir, [int]$ExpectCnt) {
                Push-Location -LiteralPath $TargetDir -ErrorAction Stop
                try {
                    return ((Get-Location -Stack).Count -eq $ExpectCnt)
                } finally {
                    Pop-Location -ErrorAction SilentlyContinue
                }
            }
            $innerOk = Enter-Inner $DirB ($BaseCnt + 2)
            $afterInner = ((Get-Location -Stack).Count -eq ($BaseCnt + 1) -and (Get-Location).Path.TrimEnd('\') -eq $DirA.TrimEnd('\'))
            return ($outerOk -and $innerOk -and $afterInner)
        } finally {
            Pop-Location -ErrorAction SilentlyContinue
        }
    }
    try {
        $okPair = Enter-Outer (Join-Path $tmp 'subA') (Join-Path $tmp 'subB') $origStackCnt
        $endClean = ((Get-Location -Stack).Count -eq $origStackCnt -and (Get-Location).Path.TrimEnd('\') -eq $origLoc.TrimEnd('\'))
        ($okPair -and $endClean)
    } finally {
        Set-Location -LiteralPath $origLoc -ErrorAction SilentlyContinue
        while ((Get-Location -Stack).Count -gt $origStackCnt) { Pop-Location -ErrorAction SilentlyContinue }
    }
}

$results['adv_final_environment_no_leak_and_tmp_removed'] = Invoke-Check {
    foreach ($n in @('DtBDrv', 'DtBDrv2', 'DtBLoc', 'DtBDef', 'DtBScr', 'DtBScrBlk', 'DtBRem', 'DtSubRoot', 'DtChildDrv')) {
        Remove-PSDrive -Name $n -Force -ErrorAction SilentlyContinue | Out-Null
    }
    Set-Location -LiteralPath $origLoc -ErrorAction SilentlyContinue
    while ((Get-Location -Stack).Count -gt $origStackCnt) { Pop-Location -ErrorAction SilentlyContinue }
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction Stop
    $goneTmp = (-not (Test-Path -LiteralPath $tmp))
    $locOk = ((Get-Location).Path -eq $origLoc)
    $stkOk = ((Get-Location -Stack).Count -eq $origStackCnt)
    $noTestDrives = (@(Get-PSDrive -PSProvider FileSystem -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'Dt*' }).Count -eq 0)
    ($goneTmp -and $locOk -and $stkOk -and $noTestDrives)
}

try {
    $bad = @($results.GetEnumerator() | Where-Object { $_.Value -ne $true })
    if ($results.Count -ne 10 -or $bad.Count -gt 0) {
        $badNames = ($bad | ForEach-Object { $_.Key }) -join ','
        throw ("adv checks failed: " + $badNames)
    }
} finally {
    Set-Location -LiteralPath $origLoc -ErrorAction SilentlyContinue
    Remove-PSDrive -Name 'DtSubRoot' -Force -ErrorAction SilentlyContinue | Out-Null
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

foreach ($k in $results.Keys) {
    Write-Output ($k + '=true')
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_empty_default_stack_pop_silent_noop=true
adv_named_stack_nonexistent_get_and_pop_throw=true
adv_named_stack_two_push_pop_exact_lifo=true
adv_named_stack_empty_destroyed_and_recreate=true
adv_named_stack_independent_from_default_stack=true
adv_cross_psdrive_location_stack_restore=true
adv_psdrive_subroot_mapping_and_literal_testpath=true
adv_push_location_literalpath_bracket_dir=true
adv_nested_try_finally_push_pop_pairing=true
adv_final_environment_no_leak_and_tmp_removed=true
```

第一组结果把「默认栈」和「命名栈」在空状态下的根本差异钉死了。先看 `adv_empty_default_stack_pop_silent_noop=true`：在干净的子 PowerShell 进程里起始栈深确认为 0，执行 `Pop-Location` 并同时带上 `-ErrorAction Stop` 和 `-ErrorVariable` 收集错误，返回结果字符串精确显示不抛异常（NO_THROW）、错误变量数组里的错误数为 0、当前目录路径与弹栈前完全相等、栈深仍保持不变。也就是说空默认栈弹栈不仅不进 catch，连非终止 ErrorRecord 都不产生，`try/catch` 或检查 `$Error` 都发现不了多弹了一次。再看 `adv_named_stack_nonexistent_get_and_pop_throw=true`：对一个从未创建过的命名栈名分别调用 `Get-Location -Stack -StackName` 和 `Pop-Location -StackName`（都带 `-ErrorAction Stop`），两者抛出的异常类型名都精确为 `PSArgumentException`，`FullyQualifiedErrorId` 按逗号切分首段都精确为 `Argument`，且当前工作目录保持不变。为什么反差这么大？因为默认位置栈是会话内始终存在的内建栈，空是它的合法状态；而命名栈按需创建，名字不在栈表里时查询和弹栈都被视为无效参数引用。顺带说明测试工程细节：两个检查都在隔离子进程里用 EncodedCommand 跑，子脚本开头先设置 `ProgressPreference` 为 SilentlyContinue 与 `ErrorActionPreference` 为 Stop，避免模块自动加载的进度记录以 CLIXML 形式污染 stderr——实测子进程退出码全为 0 且 stderr 长度严格为 0。

第二组结果追踪命名栈从建立到销毁的完整生命周期与独立性：`adv_named_stack_two_push_pop_exact_lifo=true` 里从起始目录连续向命名栈推入 `subA`（压入时栈里存入的是原目录，当前切到 `subA`）和 `subB`（栈里再存入 `subA`，当前切到 `subB`）——注意这里压入的第一步子目录序列使两次压栈后命名栈 `.Count` 分别为 1 和 2，当前目录位于 `subB`，而默认栈深度与操作前完全相等。第一次 Pop-Location 弹命名栈后计数降为 1 且当前目录回到 `subA`；第二次 Pop-Location 弹命名栈后当前目录回到最初的原始目录。关键在最后一步：此时命名栈因为被弹空已经被销毁了，紧接着对它调 `Get-Location -Stack -StackName` 进入 catch，精确捕获到 `PSArgumentException` 且 FQID 首段为 `Argument`。`adv_named_stack_empty_destroyed_and_recreate=true` 单独验证了只推一次再弹一次的场景：弹空后不仅查询该命名栈抛 `PSArgumentException`，再对该命名栈执行 `Pop-Location` 也同样抛 `PSArgumentException`；随后再次用同名执行 `Push-Location -StackName` 可以立即重新建栈并正常压入 1 个位置，弹栈也恢复正常。`adv_named_stack_independent_from_default_stack=true` 验证多套栈并存：默认栈先推入 2 个位置后深度为基线加 2，再向命名栈推入 2 个位置，命名栈深度为 2 而默认栈深度纹丝不动；从命名栈弹 1 次后命名栈变 1，默认栈深度依然保持原值；再把默认栈弹回原基线完全成立。记住无论推入哪个栈，当前工作目录都会被切到新目标，命名栈隔离的只是「历史回退记录」而不是「是否切换目录」这件事本身。

第三组结果把 PSDrive 虚拟路径和位置栈结合起来做交叉场景测试，这是把两套机制真正用活的环节：`adv_cross_psdrive_location_stack_restore=true` 在隔离子进程里挂载一个指向临时目录的 FileSystem 虚拟驱动器，先 Push-Location 进入虚拟盘路径下的 `subA`（确认当前 `.Path` 以虚拟盘符开头且 `.Drive.Name` 等于虚拟盘名），再 Push-Location 切到物理磁盘上的 `subB` 目录，随后 Pop-Location 一次——神奇地回到了 `DtChildDrv` 虚拟盘上的 `subA`，返回位置的 `.Drive.Name` 重新变成该虚拟驱动器名且 `.Path` 保留虚拟盘前缀，再弹一次回到最初物理目录，最后卸载驱动器确认计数为 0。原因就在于位置栈里存的 `PathInfo` 对象保存的是完整的驱动器与提供者上下文，而不只是一个裸字符串路径，所以跨物理盘和虚拟盘的回退也能精确还原到原提供者命名空间。`adv_psdrive_subroot_mapping_and_literal_testpath=true` 展示把深层子目录直接映射成虚拟盘根：New-PSDrive 的 `-Root` 直接指向 `subA` 子目录而不是外层目录，挂载后虚拟根目录下用 `-File` 过滤只列出 1 个测试文件，对虚拟文件路径用 `Test-Path -LiteralPath` 返回 `True`，Set-Location 进入虚拟根后 `.ProviderPath` 去掉尾斜杠精确等于真实的 `subA` 完整路径。最后 `adv_push_location_literalpath_bracket_dir=true` 在临时目录里建了一个名字含英文方括号的子目录，用 `Push-Location -LiteralPath` 推入后当前路径精确以该方括号名字结尾，Pop 后回到原始目录且栈深回到基线——PowerShell 的 `-Path` 参数默认把方括号当通配符字符集解析，操作含方括号或类似特殊字符的目录时坚持用 `-LiteralPath` 能省去转义烦恼。

最后一组结果验证工程模板与收尾铁律：`adv_nested_try_finally_push_pop_pairing=true` 模拟了真实脚本里两层函数嵌套跳转的结构——外层函数 Push 进入 `subA` 后把业务逻辑包进 `try`，内部再调用一个同样用 `try/finally` 配对的内层函数 Push 进入 `subB`，在内层函数执行期间栈深为基线加 2；内层函数一结束它的 finally 立刻 Pop 回到外层所在的 `subA` 且栈深回到基线加 1，外层函数结束时它的 finally 再 Pop 一次回到最初原始目录且栈深回到基线。这条断言同时验证每一层的当前目录和栈深，证明「Push 写在 try 外第一行、Pop 写在 finally」的模板即使多层嵌套也能严丝合缝配对。最后 `adv_final_environment_no_leak_and_tmp_removed=true` 做了全局收尾审计：卸载所有测试用过的驱动器名、切回原始目录、把超出初始基线的默认栈项全部弹掉，然后执行 `Remove-Item -Recurse -Force` 删除整个临时目录，随后断言临时目录 `Test-Path` 为 `False`、当前位置等于原始目录、栈深等于初始基线、并且系统里没有任何以 Dt 开头的测试 FileSystem 驱动器残留。尤其要记住「先离开临时目录再删临时目录」这条顺序铁律：如果进程当前工作目录还停留在要删的目录里，Windows 上删除目录会因句柄占用而失败或留下删不掉的空壳，这也是所有位置类脚本 finally 清理都必须遵守的顺序。

## 注意事项与适用边界

- `New-PSDrive` 默认 `Scope` 是 `Local`，函数内挂载退出函数即消失；若改用 `Scope Script` 脱离函数存活，必须在脚本收尾手动卸载。
- 空默认栈执行 `Pop-Location` 在 PS 5.1 中静默无操作，不要用捕获异常来检测多弹了一次；请用配对 `try/finally` 和基线深度核对。
- 命名栈弹空即被销毁，之后查询或弹同名栈会抛 `PSArgumentException`；需要继续使用同名栈时必须重新执行 `Push-Location` 建栈。
- 传给外部命令或 .NET 原生 IO 的路径要用 `ProviderPath` 或 `Convert-Path` 转成物理路径，虚拟盘符路径只在 PowerShell 提供者内有效。

