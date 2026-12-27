---
title: PowerShell 错误记录、catch 与 $LASTEXITCODE 实测
slug: ps-errorrecord-fullyqualified-errorvariable-lastexitcode
summary: 掌握 PowerShell 退出码与状态分工、ErrorRecord 字段和 catch 过滤。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-09-22'
publishedAt: '2026-09-22'
tags:
- powershell
- errorrecord
- exception
- errorvariable
- windows
---

本篇聚焦 Windows PowerShell 5.1 的错误记录、`$?` 与 `$LASTEXITCODE` 状态变量、`-ErrorVariable` 参数、`catch` 类型过滤规则和预解析行为，帮你在写自动化运维脚本时不再被「失败了 `$?` 却是 True」「写了 catch 类型却没接住」「日志里的异常消息全是空白」这类问题卡住。

先厘清两个状态变量的分工。`$LASTEXITCODE` 只追踪外部原生可执行程序的退出码，后续 PowerShell cmdlet 的成败不会改写它；而 `$?` 追踪上一条 PowerShell 语句的成败，很容易被下一条普通赋值或成功命令重置。更反直觉的是，原生命令写 stderr 时如果加了错误流重定向，PowerShell 5.1 会把 stderr 文本包装成错误记录送进错误流，即使进程退出码是 0，`$?` 也会变成 False 而 `$LASTEXITCODE` 仍是 0。本机 5.1 里也不存在 PowerShell 7.3 以后才有的原生命令错误偏好开关变量，不能照搬新版文档。

非终止错误的静默与记录同样容易误解。给 `Get-Item` 加静默参数只是不向终端和 stderr 显示错误，它依然把 `$?` 置为 False，依然往 `$Error` 列表索引 0 处插入一条 `ErrorRecord` 并把计数加一。`-ErrorVariable` 参数在本机也有两处和流行说法不符的实测行为：不管只有 1 条还是多条错误，变量里装的始终是 `ArrayList`；当命令带停止错误参数并把错误送进 catch 时，列表里装的元素是 `ActionPreferenceStopException` 对象而不是 `ErrorRecord`。

最关键的是 `catch` 类型过滤与整文件预解析。文件找不到的 `Get-Item` 错误的 `.Exception` 类型是 `ItemNotFoundException`（经 `SessionStateException` 继承自 `RuntimeException`），不是 .NET 的 IO 异常；加停止参数后管道抛出的包装异常又是 `ActionPreferenceStopException`。本机实测 `catch` 过滤器会在多个候选异常间按优先级匹配，导致单独写能接住的子句在组合写法下被其他子句抢先命中。同时 PowerShell 先解析整个 `.ps1` 文件再执行任何一行，基类 `catch` 写在派生类前面或把无类型 `catch` 写在有类型前面，会让整个文件在解析期直接失败、连第一行都不执行。

## 操作与核心参数

这段代码在 PowerShell 5.1 直接可跑：对照退出码与 `$?`、演示赋值把 `$?` 冲回 True 而 `$LASTEXITCODE` 不动、检查 `-ErrorVariable` 的 `ArrayList`、对比 `IOException` 过滤器接不住 `Get-Item` 而宽 catch 能识别，并用解析器诊断反向 catch。

```powershell
$ErrorActionPreference = 'Continue'
$missing = Join-Path $env:TEMP ('ps_core_missing_' + [Guid]::NewGuid().ToString('N') + '.txt')

cmd /c exit 3
$q3 = $?
$le3 = $LASTEXITCODE
cmd /c exit 0
$q0 = $?
$le0 = $LASTEXITCODE
Write-Output ("native: exit3 q=$q3 le=$le3 | exit0 q=$q0 le=$le0")

cmd /c exit 7
Get-Item $missing -ErrorAction SilentlyContinue | Out-Null
$qImm = $?
$leNow = $LASTEXITCODE
$x = 1 + 1
$qAfterAssign = $?
Write-Output ("q_reset: immed=$qImm afterAssign=$qAfterAssign leStays=$leNow")

$Error.Clear()
Get-Item $missing -ErrorAction SilentlyContinue -ErrorVariable ev1 | Out-Null
Get-Item ($missing + '.2') -ErrorAction SilentlyContinue -ErrorVariable +ev1 | Out-Null
$e0 = $ev1[0]
Write-Output ("errVar: type=" + $ev1.GetType().Name + " isArray=" + ($ev1 -is [Array]) + " count=" + $ev1.Count + " errListCount=" + $Error.Count)
Write-Output ("errVar[0]: fqid=" + $e0.FullyQualifiedErrorId + " cat=" + $e0.CategoryInfo.Category + " ex=" + $e0.Exception.GetType().Name)

$ioCatchResult = try { Get-Item $missing -ErrorAction Stop | Out-Null; 'NO_THROW' } catch [System.IO.IOException] { 'CAUGHT_IO' } catch { 'OTHER:' + $_.Exception.GetType().Name }
Write-Output ("catch_IO_vs_GetItem: " + $ioCatchResult)

try { Get-Item $missing -ErrorAction Stop | Out-Null } catch {
    $isInf = ($_.Exception -is [System.Management.Automation.ItemNotFoundException])
    Write-Output ("untyped catch: ex=" + $_.Exception.GetType().Name + " isItemNotFound=" + $isInf + " fqid=" + $_.FullyQualifiedErrorId)
}

$evStop = $null
try { Get-Item $missing -ErrorAction Stop -ErrorVariable evStop | Out-Null } catch { }
Write-Output ("ev with Stop: itemType=" + $evStop[0].GetType().Name + " dotExceptionIsNull=" + ($null -eq $evStop[0].Exception))

$src = 'try { 1 } catch [System.IO.IOException] { } catch [System.IO.FileNotFoundException] { }'
$tok = $null
$errs = $null
[void][System.Management.Automation.Language.Parser]::ParseInput($src, [ref]$tok, [ref]$errs)
Write-Output ("reverse catch parse: errCount=" + @($errs).Count + " firstErrorId=" + @($errs)[0].ErrorId)

exit 0
```

| 本机 5.1 实测结论与边界 | 类型与默认行为 | 本机 5.1 实测结论与边界 |
|---|---|---|
| `$?` 上一条语句执行结果布尔状态变量 | 布尔值；反映上一条 PowerShell 语句执行是否成功 | 失败的 cmdlet 后立即读为 False；隔一句赋值或成功命令就重置为 True，必须紧跟着读取 |
| `$LASTEXITCODE` 外部退出码变量 | 整型或初始为 `$null`；记录最近一个原生进程退出码 | 只被外部进程退出码改写，不被失败 cmdlet 或 `throw` 覆盖，找不到 exe 时保留旧值 |
| `-ErrorAction SilentlyContinue` | 抑制非终止错误的终端与 stderr 显示，脚本继续向下执行 | 只是不显示而非清除：`$?` 仍为 False，`$Error` 计数仍加 1，`-ErrorVariable` 照常收集 |
| `-ErrorVariable` 与 `+` 前缀参数 | 变量名按字符串传入不带 `$`；加 `+` 前缀表示在已有值上追加 | 返回类型恒为 `ArrayList`（不是 `[Array]`）；不带 `+` 每次覆盖变量，带 `+` 在列表上累加 |
| `ErrorRecord` 的常用排障字段 | `catch` 中 `$_` 和 `$Error` 元素的主要记录载体类型 | 含 `.Exception`、FQID、类别与调用信息；不同匹配分支下 FQID 后缀和调用信息详略不同 |
| `catch [类型]` 异常类型过滤子句 | 按类型匹配进入对应分支；多子句有继承关系须派生类在前 | 过滤器结合多个候选异常判断而非只看块内属性；未知类型名运行期才抛 `TypeNotFound` |
| `$Error` 自动维护的错误记录列表 | 自动追加新错误到索引 0 的列表，默认上限变量值为 256 | 最新错误在索引 0，旧记录后移；支持 `.Clear()` 清空；函数内的非终止错误也进同一列表 |
| `Parser` 脚本语言静态预解析方法 | 在不执行源码的前提下解析文本并返回解析错误对象数组 | 可提前检出重复捕获与空 catch 不在最后两类错误码；未知类型字面量解析期不报错 |

## 批处理脚本里安全汇总外部与内部命令错误

假设你维护一个夜间批处理 PowerShell 脚本：循环调用外部工具处理文件，同时用文件 cmdlet 检查路径，把每次失败写进 CSV 日志。旧写法常踩三个坑：外部命令跑完先写日志再查 `$?`（日志语句把 `$?` 冲成 True 漏报）；加静默参数就以为无错误（`$Error` 积了记录而日志为空）；在同一 `try` 里先写父类 `catch` 再写子类，整晚任务在解析期直接退出。

稳妥做法是：外部命令后用紧邻语句先存退出码变量再判断；文件 cmdlet 容错用静默参数配 `-ErrorVariable` 收集到列表并逐项取消息；统一兜底在 `try` 里加停止参数、用宽 catch 记 FQID 与消息再按类型细分。上线前先用解析器做静态检查确认零解析错误；涉及 stderr 重定向的逻辑单独验证状态变量表现。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$script:initialLeIsNull = ($null -eq $LASTEXITCODE)
$ErrorActionPreference = 'Continue'
$results = [System.Collections.Generic.List[object]]::new()
$tmpRoot = Join-Path $env:TEMP ('ps_bf0922_b_' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmpRoot | Out-Null
$missing1 = Join-Path $tmpRoot 'missing_a.txt'
$missing2 = Join-Path $tmpRoot 'missing_b.txt'
$existing = Join-Path $tmpRoot 'exists.txt'
Set-Content -Path $existing -Value 'present' -Encoding ASCII

function Invoke-Check {
    param([string]$Name, [scriptblock]$Action)
    $ok = $false
    try {
        $ErrorActionPreference = 'Stop'
        $val = & $Action
        $ok = ($val -is [bool] -and $val -eq $true)
    } catch {
        $ok = $false
    }
    if (-not $ok -and $env:SANDBOX_DEBUG -eq '1') {
        [Console]::Error.WriteLine('FAILED_KEY:' + $Name)
    }
    $script:results.Add([pscustomobject]@{ Name = $Name; Ok = $ok })
}

try {
    Invoke-Check 'ps51_version_and_initial_le_ok' {
        $v = $PSVersionTable.PSVersion
        return ($v.Major -eq 5 -and $v.Minor -eq 1 -and $v.ToString() -eq '5.1.26100.10248' -and $script:initialLeIsNull -eq $true -and -not (Test-Path variable:PSNativeCommandUseErrorActionPreference))
    }

    Invoke-Check 'native_exit_q_and_le_track_ok' {
        $ErrorActionPreference = 'Continue'
        cmd /c exit 0
        $q0 = $?
        $le0 = $LASTEXITCODE
        cmd /c exit 3
        $q3 = $?
        $le3 = $LASTEXITCODE
        cmd /c exit 0
        $q0b = $?
        $le0b = $LASTEXITCODE
        return ($q0 -eq $true -and $le0 -eq 0 -and $q3 -eq $false -and $le3 -eq 3 -and $q0b -eq $true -and $le0b -eq 0)
    }

    Invoke-Check 'q_reset_by_assign_and_cmdlet_ok' {
        $ErrorActionPreference = 'Continue'
        cmd /c exit 7
        Get-Item $missing1 -ErrorAction SilentlyContinue | Out-Null
        $qIm = $?
        $leNow = $LASTEXITCODE
        Get-Item $missing1 -ErrorAction SilentlyContinue | Out-Null
        $x = 1 + 1
        $qAfterAssign = $?
        Get-Item $missing1 -ErrorAction SilentlyContinue | Out-Null
        $leCopy = $LASTEXITCODE
        $qAfterLeAssign = $?
        Get-Item $missing1 -ErrorAction SilentlyContinue | Out-Null
        Write-Output 'ok' | Out-Null
        $qAfterOkCmd = $?
        $leEnd = $LASTEXITCODE
        return ($qIm -eq $false -and $leNow -eq 7 -and $qAfterAssign -eq $true -and $qAfterLeAssign -eq $true -and $qAfterOkCmd -eq $true -and $leEnd -eq 7)
    }

    Invoke-Check 'le_ignores_cmdlet_and_missing_exe_ok' {
        $ErrorActionPreference = 'Continue'
        cmd /c exit 7
        Get-Item $missing1 -ErrorAction SilentlyContinue | Out-Null
        $leAfterItem = $LASTEXITCODE
        try { throw 'custom boom' } catch { $null = $_.Exception.Message }
        $leAfterThrow = $LASTEXITCODE
        Get-Item $existing | Out-Null
        $leAfterOk = $LASTEXITCODE
        $cFq = ''
        $cCat = ''
        $cEx = ''
        try { & 'nonexistent_exe_0922_abc.exe' 2>$null } catch {
            $cFq = $_.FullyQualifiedErrorId
            $cCat = $_.CategoryInfo.Category.ToString()
            $cEx = $_.Exception.GetType().Name
        }
        $leAfterMissingExe = $LASTEXITCODE
        return ($leAfterItem -eq 7 -and $leAfterThrow -eq 7 -and $leAfterOk -eq 7 -and $leAfterMissingExe -eq 7 -and $cFq -eq 'CommandNotFoundException' -and $cCat -eq 'ObjectNotFound' -and $cEx -eq 'CommandNotFoundException')
    }

    Invoke-Check 'error_list_lifo_silently_and_clear_ok' {
        $ErrorActionPreference = 'Continue'
        $Error.Clear()
        $c0 = $Error.Count
        Get-Item $missing1 -ErrorAction SilentlyContinue | Out-Null
        $qSil = $?
        $c1 = $Error.Count
        Get-Item $missing2 -ErrorAction SilentlyContinue | Out-Null
        $c2 = $Error.Count
        $topT = $Error[0].CategoryInfo.TargetName
        $olderT = $Error[1].CategoryInfo.TargetName
        $maxE = $MaximumErrorCount
        $Error.Clear()
        $cAfterClear = $Error.Count
        return ($c0 -eq 0 -and $qSil -eq $false -and $c1 -eq 1 -and $c2 -eq 2 -and $topT -eq $missing2 -and $olderT -eq $missing1 -and $maxE -eq 256 -and $cAfterClear -eq 0)
    }

    Invoke-Check 'get_item_error_record_fields_ok' {
        $ErrorActionPreference = 'Continue'
        $Error.Clear()
        Get-Item $missing1 -ErrorAction SilentlyContinue | Out-Null
        $e = $Error[0]
        return (
            $e.GetType().FullName -eq 'System.Management.Automation.ErrorRecord' -and
            $e.Exception.GetType().FullName -eq 'System.Management.Automation.ItemNotFoundException' -and
            $null -eq $e.Exception.InnerException -and
            $e.CategoryInfo.Category.ToString() -eq 'ObjectNotFound' -and
            $e.FullyQualifiedErrorId -eq 'PathNotFound,Microsoft.PowerShell.Commands.GetItemCommand' -and
            $e.InvocationInfo.MyCommand.Name -eq 'Get-Item' -and
            [int]$e.InvocationInfo.ScriptLineNumber -gt 0 -and
            $null -eq $e.ErrorDetails -and
            $e.ScriptStackTrace.Length -gt 0 -and
            $e.Exception.Message.Length -gt 0 -and
            $e.CategoryInfo.TargetName -eq $missing1
        )
    }

    Invoke-Check 'function_error_shared_error_list_ok' {
        $ErrorActionPreference = 'Continue'
        $Error.Clear()
        function Invoke-BadGetItem {
            param($p)
            Get-Item $p -ErrorAction SilentlyContinue | Out-Null
        }
        Invoke-BadGetItem $missing1
        Invoke-BadGetItem $missing1
        $cnt = $Error.Count
        $t0 = $Error[0].Exception.GetType().FullName
        $f0 = $Error[0].FullyQualifiedErrorId
        $Error.Clear()
        return ($cnt -eq 2 -and $t0 -eq 'System.Management.Automation.ItemNotFoundException' -and $f0 -eq 'PathNotFound,Microsoft.PowerShell.Commands.GetItemCommand')
    }

    Invoke-Check 'errorvariable_arraylist_plus_overwrite_ok' {
        $ErrorActionPreference = 'Continue'
        $ev = 'PRE_EXISTING'
        Get-Item $missing1 -ErrorAction SilentlyContinue -ErrorVariable ev | Out-Null
        $tFirst = $ev.GetType().FullName
        $isArr = ($ev -is [Array])
        $c1 = $ev.Count
        $fq0 = $ev[0].FullyQualifiedErrorId
        $fq0At = @($ev)[0].FullyQualifiedErrorId
        Get-Item $missing2 -ErrorAction SilentlyContinue -ErrorVariable ev | Out-Null
        $cAfterOverwrite = $ev.Count
        $tAfterOverwrite = $ev[$ev.Count - 1].CategoryInfo.TargetName
        Get-Item $missing1 -ErrorAction SilentlyContinue -ErrorVariable +ev | Out-Null
        Get-Item ($missing1 + '.more') -ErrorAction SilentlyContinue -ErrorVariable +ev | Out-Null
        $cPlus = $ev.Count
        $tLast = $ev[$ev.Count - 1].CategoryInfo.TargetName
        return (
            $tFirst -eq 'System.Collections.ArrayList' -and $isArr -eq $false -and
            $c1 -eq 1 -and $fq0 -eq 'PathNotFound,Microsoft.PowerShell.Commands.GetItemCommand' -and $fq0At -eq $fq0 -and
            $cAfterOverwrite -eq 1 -and $tAfterOverwrite -eq $missing2 -and
            $cPlus -eq 3 -and ($tLast -like '*.more')
        )
    }

    Invoke-Check 'throw_and_writeerror_fields_ok' {
        $ErrorActionPreference = 'Continue'
        $sLabel = ''
        $sExFull = ''
        $sFq = ''
        $sSame = $false
        try { throw 'custom boom' } catch {
            $sLabel = $_.GetType().FullName
            $sExFull = $_.Exception.GetType().FullName
            $sFq = $_.FullyQualifiedErrorId
            $sSame = [object]::ReferenceEquals($PSItem, $_)
        }
        $fLabel = ''
        $fExFull = ''
        $fFq = ''
        $fMsg = ''
        try { throw [System.IO.FileNotFoundException]::new('fnf_boom') } catch [System.IO.FileNotFoundException] {
            $fLabel = 'FNF_MATCH'
            $fExFull = $_.Exception.GetType().FullName
            $fFq = $_.FullyQualifiedErrorId
            $fMsg = $_.Exception.Message
        }
        $baseIo = try { throw [System.IO.FileNotFoundException]::new('x') } catch [System.IO.IOException] { 'IO_BASE_OK' } catch { 'NO' }
        $weEv = $null
        Write-Error 'we_silent' -ErrorAction SilentlyContinue -ErrorVariable weEv
        return (
            $sLabel -eq 'System.Management.Automation.ErrorRecord' -and
            $sExFull -eq 'System.Management.Automation.RuntimeException' -and
            $sFq -eq 'custom boom' -and $sSame -eq $true -and
            $fLabel -eq 'FNF_MATCH' -and $fExFull -eq 'System.IO.FileNotFoundException' -and $fFq -eq 'fnf_boom' -and $fMsg -eq 'fnf_boom' -and
            $baseIo -eq 'IO_BASE_OK' -and
            $weEv.GetType().FullName -eq 'System.Collections.ArrayList' -and @($weEv).Count -eq 1 -and
            $weEv[0].GetType().FullName -eq 'System.Management.Automation.ErrorRecord' -and
            $weEv[0].Exception.GetType().FullName -eq 'Microsoft.PowerShell.Commands.WriteErrorException' -and
            $weEv[0].FullyQualifiedErrorId.StartsWith('Microsoft.PowerShell.Commands.WriteErrorException') -and
            $weEv[0].CategoryInfo.Category.ToString() -eq 'NotSpecified' -and
            $null -eq $weEv[0].ErrorDetails
        )
    }

    Invoke-Check 'parser_catch_order_errors_ok' {
        $parseOne = {
            param($src)
            $tok = $null
            $errs = $null
            [void][System.Management.Automation.Language.Parser]::ParseInput($src, [ref]$tok, [ref]$errs)
            return $errs
        }
        $srcFwd = 'try { 1 } catch [System.IO.FileNotFoundException] { } catch [System.IO.IOException] { }'
        $srcRev = 'try { 1 } catch [System.IO.IOException] { } catch [System.IO.FileNotFoundException] { }'
        $srcUntypedFirst = 'try { 1 } catch { } catch [System.Exception] { }'
        $srcSibling = 'try { 1 } catch [System.IO.IOException] { } catch [System.ArgumentException] { }'
        $eFwd = & $parseOne $srcFwd
        $eRev = & $parseOne $srcRev
        $eUnt = & $parseOne $srcUntypedFirst
        $eSib = & $parseOne $srcSibling

        $sbThrew = $false
        $sbFq = ''
        $sbEx = ''
        $sbInner = ''
        try {
            [void][scriptblock]::Create($srcRev)
        } catch {
            $sbThrew = $true
            $sbFq = $_.FullyQualifiedErrorId
            $sbEx = $_.Exception.GetType().FullName
            $sbInner = $_.Exception.InnerException.GetType().FullName
        }

        return (
            @($eFwd).Count -eq 0 -and
            @($eRev).Count -eq 1 -and @($eRev)[0].ErrorId -eq 'ExceptionTypeAlreadyCaught' -and @($eRev)[0].GetType().FullName -eq 'System.Management.Automation.Language.ParseError' -and
            @($eUnt).Count -eq 1 -and @($eUnt)[0].ErrorId -eq 'EmptyCatchNotLast' -and
            @($eSib).Count -eq 0 -and
            $sbThrew -eq $true -and $sbFq -eq 'ParseException' -and
            $sbEx -eq 'System.Management.Automation.MethodInvocationException' -and
            $sbInner -eq 'System.Management.Automation.ParseException'
        )
    }
} finally {
    Remove-Item $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
}

$allOk = ($results.Count -eq 10)
foreach ($r in $results) {
    if ($r.Ok -ne $true) { $allOk = $false }
}
if (-not $allOk) { exit 1 }
foreach ($r in $results) {
    $txt = 'false'
    if ($r.Ok) { $txt = 'true' }
    Write-Output ($r.Name + '=' + $txt)
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
ps51_version_and_initial_le_ok=true
native_exit_q_and_le_track_ok=true
q_reset_by_assign_and_cmdlet_ok=true
le_ignores_cmdlet_and_missing_exe_ok=true
error_list_lifo_silently_and_clear_ok=true
get_item_error_record_fields_ok=true
function_error_shared_error_list_ok=true
errorvariable_arraylist_plus_overwrite_ok=true
throw_and_writeerror_fields_ok=true
parser_catch_order_errors_ok=true
```

![PowerShell 错误记录、catch 与 $LASTEXITCODE 实测 终端实测输出截图](/images/ps-errorrecord-fullyqualified-errorvariable-lastexitcode-output.png)

先看 `$?` 与 `$LASTEXITCODE` 的时间线三项。`ps51_version_and_initial_le_ok=true` 确认本机版本号精确为 `5.1.26100.10248`，脚本在执行任何外部命令之前读到 `$LASTEXITCODE` 是 `$null`，变量表中不存在 `PSNativeCommandUseErrorActionPreference`。`native_exit_q_and_le_track_ok=true` 显示外部 `cmd` 分别以 0、3、0 退出时，紧挨着命令立刻读取的 `$?` 依次为 True、False、True，`$LASTEXITCODE` 同步为 0、3、0。`q_reset_by_assign_and_cmdlet_ok=true` 是反直觉重点：失败的 `Get-Item` 加静默参数后立即读 `$?` 是 False；但中间只要隔一句普通赋值（哪怕只是执行算术赋值，或把 `$LASTEXITCODE` 赋给局部变量这句赋值本身），再读 `$?` 都变成 True；失败后执行一条成功的输出命令同样把 `$?` 冲回 True。而全程 `$LASTEXITCODE` 一直保持外部命令留下的数值 7 不动——所以必须先立刻把状态读进局部变量再判断或写日志，绝不能隔着语句读 `$?`。

第四到第七项核对 `$LASTEXITCODE` 独立性、`$Error` 列表与 `ErrorRecord` 字段。`le_ignores_cmdlet_and_missing_exe_ok=true` 显示外部命令以 7 退出后，失败的 `Get-Item`、字符串 `throw`、成功的 `Get-Item` 都不改变 `$LASTEXITCODE`（保持 7）；调用不存在的 exe 触发命令找不到错误时 `$LASTEXITCODE` 依然是残留旧值 7，而捕获记录的 FQID 是 `CommandNotFoundException`、类别为 `ObjectNotFound`、异常类型名为 `CommandNotFoundException`——说明只查 `$LASTEXITCODE` 会被未启动成功的旧值骗过去。`error_list_lifo_silently_and_clear_ok=true` 验证静默不等于清除：清空 `$Error` 后跑第一条静默失败的 `Get-Item`，没有任何 stderr，但紧接读 `$?` 为 False、`$Error.Count` 为 1；第二条失败后计数变 2 且索引 0 的 `TargetName` 是第二条路径、索引 1 是第一条路径，默认 `$MaximumErrorCount` 为 256，`.Clear()` 后归零。`get_item_error_record_fields_ok=true` 列出这条 `ErrorRecord` 的精确字段：类型全名为 `System.Management.Automation.ErrorRecord`，`.Exception` 是 `ItemNotFoundException`（不是 .NET `FileNotFoundException`）且 `InnerException` 为 `$null`，`Category` 为 `ObjectNotFound`，FQID 精确为 `PathNotFound,Microsoft.PowerShell.Commands.GetItemCommand`（带逗号和 cmdlet 后缀），`MyCommand.Name` 为 `Get-Item`，脚本文件中行号大于 0，`ErrorDetails` 为 `$null`，堆栈与本地化消息非空（因此断言不要硬编码中文或英文消息原文）。`function_error_shared_error_list_ok=true` 确认函数内部两次静默失败让外部 `$Error.Count` 增加 2，异常与 FQID 相同。

第八项单讲 `-ErrorVariable` 的真实容器形态。`errorvariable_arraylist_plus_overwrite_ok=true` 显示：把预先存有字符串的变量名传给 `-ErrorVariable` 后，第一条命令就把它替换为 `System.Collections.ArrayList` 实例且 `is [Array]` 为 False。只有 1 条错误时它也是 `ArrayList`，索引 `$ev[0]` 与 `@($ev)` 计数都正常；第二条命令不加 `+` 再写同名参数会把整个列表覆盖成只剩新错误的 1 项，之后两次加 `+` 参数才把数量累加到 3。全程都带静默参数照样完整收集，证明显示抑制与变量收集互不冲突；同时参数里写变量名不带 `$` 符号，带 `$` 会变成读取变量当前值传入导致错误。

最后两项核对 `throw`、`Write-Error` 与解析错误码。`throw_and_writeerror_fields_ok=true` 显示字符串 `throw` 在 catch 中得到的 `.Exception` 是 `RuntimeException`，其 `FullyQualifiedErrorId` 就是原字符串 `custom boom` 本身，`$PSItem` 与 `$_` 引用相同；显式抛 `.NET` `FileNotFoundException` 对象时按该类型和按父类 `IOException` 单独 catch 都能命中，块内 `.Exception` 是该对象本身、FQID 和消息均为原消息。`Write-Error` 在静默参数下收集到 `ArrayList` 装的 `ErrorRecord`，异常类型是 `WriteErrorException`、类别 `NotSpecified`、`ErrorDetails` 为 `$null`、FQID 以异常全名开头（脚本顶层执行会附加脚本文件名后缀，函数内则不附加，建议前缀匹配）。`parser_catch_order_errors_ok=true` 验证解析器静态结果：派生类在父类前零错误；父类在前得 1 个 `ParseError` 且 `ErrorId` 为 `ExceptionTypeAlreadyCaught`；无类型 `catch` 在前得 `EmptyCatchNotLast`；互不继承的并列类型零错误。直接把反向顺序文本交给 `[scriptblock]::Create` 会在创建时就抛出 `MethodInvocationException`（记录 FQID 为 `ParseException`，内层是 `ParseException`），解析构建阶段就失败。

## 常见报错与排查对照

下表整理 PowerShell 5.1 脚本开发中最常见的错误误判、catch 漏接与解析期报错现象，给出对应触发条件与可以直接套用的修正方式。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 失败后 `$?` 读出来却是 True | 失败命令和读取 `$?` 之间隔了变量赋值、日志输出或其他成功命令 | 命令后第一条语句立刻把 `$?` 存进变量，外部程序直接判断退出码 |
| 原生命令退出码为 0 但 `$?` 为 False | 给原生命令加了 stderr 重定向，stderr 被包装成错误记录写入错误流 | 原生程序成败优先看 `$LASTEXITCODE`，别依赖带 stderr 重定向后的 `$?` |
| TypeNotFound 错误冒泡到外层 catch | 写了不存在的 `catch` 类型全名且 `try` 内真的抛了异常，解析期不检查存在性 | 核对类型全名与所在程序集，或写宽类型 catch 再在块内做类型判断 |
| ExceptionTypeAlreadyCaught 解析失败 | 同一 `try` 中父类 `catch` 写在派生类 `catch` 前面导致子句重复覆盖 | 派生类型子句放在父类型子句之前；交付前用静态解析器检查 |
| EmptyCatchNotLast 解析失败 | 把无类型兜底 `catch` 放在了同一 `try` 的带类型 `catch` 子句前面 | 把无类型兜底 `catch` 移到所有带类型 `catch` 的最后位置 |
| `-ErrorVariable` 遍历日志消息为空 | 命令用了停止错误参数时列表里装的是中止异常，它没有 `.Exception` 属性 | 判断元素类型或直接用元素自身的 `.Message`，不要盲取内层属性 |
| IO 类型 catch 接不住 `Get-Item` 错误 | 文件 cmdlet 路径失败抛的是 `ItemNotFoundException` 而非 .NET IO 异常 | 用宽类型 catch 在块内判断异常类型，或匹配对应的自动化异常类型 |
| 误以为静默参数彻底清除了错误记录 | 静默参数只抑制终端显示，仍把 `ErrorRecord` 放进 `$Error` 并改 `$?` | 精确收集本次错误用 `-ErrorVariable`；需干净计数时先记录基线或清空 |

## catch 匹配优先级、异常链与预解析验证

进阶脚本把 PowerShell 5.1 最难讲清的几组内部行为拆成独立可复现矩阵：停止参数下 `-ErrorVariable` 元素的真实类型、`catch [类型]` 单用与组合的命中规律、不同分支内 `$_` 字段详略差异、.NET 静态方法内外层异常链、未知 catch 类型延迟解析，以及子进程整文件预解析与 stderr 重定向。

```powershell
$ErrorActionPreference = 'Continue'
$results = [System.Collections.Generic.List[object]]::new()
$tmpRoot = Join-Path $env:TEMP ('ps_bf0922_a_' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmpRoot | Out-Null
$missing1 = Join-Path $tmpRoot 'missing_adv_a.txt'
$missing2 = Join-Path $tmpRoot 'missing_adv_b.txt'
$existing = Join-Path $tmpRoot 'exists_adv.txt'
Set-Content -Path $existing -Value 'present' -Encoding ASCII

function Invoke-Check {
    param([string]$Name, [scriptblock]$Action)
    $ok = $false
    try {
        $ErrorActionPreference = 'Stop'
        $val = & $Action
        $ok = ($val -is [bool] -and $val -eq $true)
    } catch {
        $ok = $false
    }
    if (-not $ok -and $env:SANDBOX_DEBUG -eq '1') {
        [Console]::Error.WriteLine('FAILED_KEY:' + $Name)
    }
    $script:results.Add([pscustomobject]@{ Name = $Name; Ok = $ok })
}

function New-PairCatchRunner {
    param([string[]]$Types, [string]$BodyExpr)
    $src = 'try { ' + $BodyExpr + '; "NO_THROW" } '
    $labels = @('FIRST', 'SECOND', 'THIRD', 'FOURTH')
    for ($i = 0; $i -lt $Types.Count; $i++) {
        if ($Types[$i] -eq 'UNTYPED') {
            $src += 'catch { "' + $labels[$i] + '" } '
        } else {
            $src += 'catch [' + $Types[$i] + '] { "' + $labels[$i] + '" } '
        }
    }
    return [scriptblock]::Create($src)
}

try {
    Invoke-Check 'ev_stop_stores_apse_items_ok' {
        $ErrorActionPreference = 'Continue'
        $evStop = $null
        $cFq = ''
        $cEx = ''
        try {
            Get-Item $missing1 -ErrorAction Stop -ErrorVariable evStop | Out-Null
        } catch {
            $cFq = $_.FullyQualifiedErrorId
            $cEx = $_.Exception.GetType().FullName
        }
        $evSil = $null
        Get-Item $missing1 -ErrorAction SilentlyContinue -ErrorVariable evSil | Out-Null
        return (
            $evStop.GetType().FullName -eq 'System.Collections.ArrayList' -and
            $evStop.Count -eq 1 -and
            $evStop[0].GetType().FullName -eq 'System.Management.Automation.ActionPreferenceStopException' -and
            ($evStop[0] -is [System.Exception]) -and
            ($null -eq $evStop[0].Exception) -and
            ($null -eq $evStop[0].Exception.Message) -and
            $evStop[0].Message.Length -gt 0 -and
            $cFq -eq 'PathNotFound,Microsoft.PowerShell.Commands.GetItemCommand' -and
            $cEx -eq 'System.Management.Automation.ItemNotFoundException' -and
            $evSil[0].GetType().FullName -eq 'System.Management.Automation.ErrorRecord' -and
            $evSil[0].Exception.GetType().FullName -eq 'System.Management.Automation.ItemNotFoundException'
        )
    }

    Invoke-Check 'catch_single_type_matrix_ok' {
        $ErrorActionPreference = 'Continue'
        $cases = @(
            @('System.Management.Automation.ItemNotFoundException', 'MATCH'),
            @('System.Management.Automation.SessionStateException', 'MATCH'),
            @('System.Management.Automation.ActionPreferenceStopException', 'MATCH'),
            @('System.Management.Automation.RuntimeException', 'MATCH'),
            @('System.Exception', 'MATCH'),
            @('System.Management.Automation.PSInvalidOperationException', 'FALLBACK:ItemNotFoundException'),
            @('System.IO.IOException', 'FALLBACK:ItemNotFoundException')
        )
        foreach ($pair in $cases) {
            $tn = $pair[0]
            $want = $pair[1]
            $code = 'try { Get-Item $args[0] -ErrorAction Stop | Out-Null; "NO_THROW" } catch [' + $tn + '] { "MATCH" } catch { "FALLBACK:" + $_.Exception.GetType().Name }'
            $sb = [scriptblock]::Create($code)
            $got = & $sb $missing1
            if ($got -ne $want) { return $false }
        }
        return $true
    }

    Invoke-Check 'catch_multi_branch_priority_ok' {
        $ErrorActionPreference = 'Continue'
        $IN = 'System.Management.Automation.ItemNotFoundException'
        $SE = 'System.Management.Automation.SessionStateException'
        $AP = 'System.Management.Automation.ActionPreferenceStopException'
        $RT = 'System.Management.Automation.RuntimeException'
        $PI = 'System.Management.Automation.PSInvalidOperationException'
        $EX = 'System.Exception'
        $combos = @(
            @(@($IN, $AP, 'UNTYPED'), 'SECOND'),
            @(@($AP, $IN, 'UNTYPED'), 'FIRST'),
            @(@($IN, $RT, 'UNTYPED'), 'SECOND'),
            @(@($AP, $RT, 'UNTYPED'), 'FIRST'),
            @(@($SE, $AP, 'UNTYPED'), 'SECOND'),
            @(@($IN, $SE, 'UNTYPED'), 'FIRST'),
            @(@($PI, $SE, 'UNTYPED'), 'SECOND'),
            @(@($SE, 'UNTYPED'), 'FIRST'),
            @(@($PI, $IN, 'UNTYPED'), 'SECOND'),
            @(@($IN, $SE, 'UNTYPED'), 'FIRST')
        )
        foreach ($item in $combos) {
            $types = $item[0]
            $want = $item[1]
            $sb = New-PairCatchRunner -Types $types -BodyExpr 'Get-Item $args[0] -ErrorAction Stop | Out-Null'
            $got = & $sb $missing1
            if ($got -ne $want) { return $false }
        }
        $tok = $null
        $errs = $null
        [void][System.Management.Automation.Language.Parser]::ParseInput(('try { 1 } catch [' + $RT + '] { } catch [' + $AP + '] { }'), [ref]$tok, [ref]$errs)
        return (@($errs).Count -eq 1 -and $errs[0].ErrorId -eq 'ExceptionTypeAlreadyCaught')
    }

    Invoke-Check 'catch_entry_fields_branch_diff_ok' {
        $ErrorActionPreference = 'Continue'
        $itemCap = $null
        try { Get-Item $missing1 -ErrorAction Stop | Out-Null } catch [System.Management.Automation.ItemNotFoundException] {
            $itemCap = [pscustomobject]@{
                DType = $_.GetType().FullName
                ExType = $_.Exception.GetType().FullName
                Fq = $_.FullyQualifiedErrorId
                MyCmd = $_.InvocationInfo.MyCommand
                Line = [int]$_.InvocationInfo.ScriptLineNumber
                Err0Fq = $Error[0].FullyQualifiedErrorId
                Target = $_.CategoryInfo.TargetName
            }
        }
        $apseCap = $null
        try { Get-Item $missing1 -ErrorAction Stop | Out-Null } catch [System.Management.Automation.ActionPreferenceStopException] {
            $apseCap = [pscustomobject]@{
                Fq = $_.FullyQualifiedErrorId
                Cmd = $_.InvocationInfo.MyCommand.Name
                Line = [int]$_.InvocationInfo.ScriptLineNumber
                ExType = $_.Exception.GetType().FullName
                InnerNull = ($null -eq $_.Exception.InnerException)
                IsInF = ($_.Exception -is [System.Management.Automation.ItemNotFoundException])
            }
        }
        $untypedCap = $null
        try { Get-Item $missing1 -ErrorAction Stop | Out-Null } catch {
            $untypedCap = [pscustomobject]@{
                Fq = $_.FullyQualifiedErrorId
                ExType = $_.Exception.GetType().FullName
                IsInF = ($_.Exception -is [System.Management.Automation.ItemNotFoundException])
                SameRef = [object]::ReferenceEquals($PSItem, $_)
            }
        }
        $fullFq = 'PathNotFound,Microsoft.PowerShell.Commands.GetItemCommand'
        $itemOk = (
            $itemCap.DType -eq 'System.Management.Automation.ErrorRecord' -and
            $itemCap.ExType -eq 'System.Management.Automation.ItemNotFoundException' -and
            $itemCap.Fq -eq 'PathNotFound' -and $null -eq $itemCap.MyCmd -and $itemCap.Line -eq 0 -and
            $itemCap.Err0Fq -eq $fullFq -and $itemCap.Target -eq $missing1
        )
        $apseOk = (
            $apseCap.Fq -eq $fullFq -and $apseCap.Cmd -eq 'Get-Item' -and $apseCap.Line -gt 0 -and
            $apseCap.ExType -eq 'System.Management.Automation.ItemNotFoundException' -and
            $apseCap.InnerNull -eq $true -and $apseCap.IsInF -eq $true
        )
        $unOk = ($untypedCap.Fq -eq $fullFq -and $untypedCap.ExType -eq 'System.Management.Automation.ItemNotFoundException' -and $untypedCap.IsInF -eq $true -and $untypedCap.SameRef -eq $true)
        return ($itemOk -and $apseOk -and $unOk)
    }

    Invoke-Check 'eap_stop_scope_equivalence_restore_ok' {
        $ErrorActionPreference = 'Continue'
        $beforePref = $ErrorActionPreference
        cmd /c exit 6
        $leBefore = $LASTEXITCODE
        $inner = & {
            $ErrorActionPreference = 'Stop'
            $r = try { Get-Item $args[0] | Out-Null; 'NO_THROW' } catch [System.Management.Automation.ActionPreferenceStopException] { 'APSE:' + $_.Exception.GetType().Name } catch { 'OTHER:' + $_.Exception.GetType().Name }
            $prefNow = $ErrorActionPreference
            return @($r, $prefNow)
        } $missing1
        $afterPref = $ErrorActionPreference
        $leAfter = $LASTEXITCODE
        return (
            $inner.Count -eq 2 -and
            $inner[0] -eq 'APSE:ItemNotFoundException' -and
            $inner[1] -eq 'Stop' -and
            $beforePref -eq 'Continue' -and $afterPref -eq 'Continue' -and
            $leBefore -eq 6 -and $leAfter -eq 6
        )
    }

    Invoke-Check 'static_method_exception_branches_ok' {
        $ErrorActionPreference = 'Continue'
        $fnfCap = $null
        try { [void][System.IO.File]::ReadAllText($missing1) } catch [System.IO.FileNotFoundException] {
            $fnfCap = [pscustomobject]@{
                ExType = $_.Exception.GetType().FullName
                InnerNull = ($null -eq $_.Exception.InnerException)
                Fq = $_.FullyQualifiedErrorId
                DType = $_.GetType().FullName
                MyCmd = $_.InvocationInfo.MyCommand
            }
        }
        $ioCap = try { [void][System.IO.File]::ReadAllText($missing1) } catch [System.IO.IOException] { $_.Exception.GetType().Name } catch { 'NO' }
        $miCap = $null
        try { [void][System.IO.File]::ReadAllText($missing1) } catch [System.Management.Automation.MethodInvocationException] {
            $miCap = [pscustomobject]@{
                ExType = $_.Exception.GetType().FullName
                InnerType = $_.Exception.InnerException.GetType().FullName
                Fq = $_.FullyQualifiedErrorId
            }
        }
        $unCap = $null
        try { [void][System.IO.File]::ReadAllText($missing1) } catch {
            $unCap = [pscustomobject]@{
                ExType = $_.Exception.GetType().FullName
                InnerType = $_.Exception.InnerException.GetType().FullName
                Fq = $_.FullyQualifiedErrorId
                Cat = $_.CategoryInfo.Category.ToString()
            }
        }
        $apsNo = try { [void][System.IO.File]::ReadAllText($missing1) } catch [System.Management.Automation.ActionPreferenceStopException] { 'APS' } catch { 'NO_APS' }
        return (
            $fnfCap.DType -eq 'System.Management.Automation.ErrorRecord' -and
            $fnfCap.ExType -eq 'System.IO.FileNotFoundException' -and
            $fnfCap.InnerNull -eq $true -and
            $fnfCap.Fq -eq 'FileNotFoundException' -and
            $null -eq $fnfCap.MyCmd -and
            $ioCap -eq 'FileNotFoundException' -and
            $miCap.ExType -eq 'System.Management.Automation.MethodInvocationException' -and
            $miCap.InnerType -eq 'System.IO.FileNotFoundException' -and
            $miCap.Fq -eq 'FileNotFoundException' -and
            $unCap.ExType -eq 'System.Management.Automation.MethodInvocationException' -and
            $unCap.InnerType -eq 'System.IO.FileNotFoundException' -and
            $unCap.Fq -eq 'FileNotFoundException' -and
            $unCap.Cat -eq 'NotSpecified' -and
            $apsNo -eq 'NO_APS'
        )
    }

    Invoke-Check 'unknown_catch_type_runtime_only_ok' {
        $ErrorActionPreference = 'Continue'
        $srcUnknown = 'try { 42 } catch [System.Management.Automation.DoesNotExistType0922] { "M" }'
        $tok = $null
        $errs = $null
        [void][System.Management.Automation.Language.Parser]::ParseInput($srcUnknown, [ref]$tok, [ref]$errs)
        $parseClean = (@($errs).Count -eq 0)
        $sbNoThrow = [scriptblock]::Create($srcUnknown)
        $rNoThrow = & $sbNoThrow

        $srcThrow = 'try { throw ''inner'' } catch [System.Management.Automation.DoesNotExistType0922] { "M" } catch { "INNER_UNTYPED" }'
        $sbThrow = [scriptblock]::Create($srcThrow)
        $outerFq = ''
        $outerEx = ''
        $rOuter = try { & $sbThrow; 'NO_OUTER_THROW' } catch {
            $outerFq = $_.FullyQualifiedErrorId
            $outerEx = $_.Exception.GetType().FullName
            'OUTER_CAUGHT'
        }
        return (
            $parseClean -eq $true -and
            $rNoThrow -eq 42 -and
            $rOuter -eq 'OUTER_CAUGHT' -and
            $outerFq -eq 'TypeNotFound' -and
            $outerEx -eq 'System.Management.Automation.RuntimeException'
        )
    }

    $scriptblockNativeRedir = {
        $inner = & {
            $ErrorActionPreference = 'Continue'
            $Error.Clear()
            cmd /c "echo ps0922_native_err 1>&2 & exit 0" 2>$null
            $qRed = $?
            $leRed = $LASTEXITCODE
            $fq = $Error[0].FullyQualifiedErrorId
            $exType = $Error[0].Exception.GetType().FullName
            $cat = $Error[0].CategoryInfo.Category.ToString()
            $errCount = $Error.Count
            $Error.Clear()
            return @($qRed, $leRed, $fq, $exType, $cat, $errCount)
        }
        return (
            $inner.Count -eq 6 -and
            $inner[0] -eq $false -and $inner[1] -eq 0 -and
            $inner[2] -eq 'NativeCommandError' -and
            $inner[3] -eq 'System.Management.Automation.RemoteException' -and
            $inner[4] -eq 'NotSpecified' -and $inner[5] -eq 1
        )
    }

    $scriptblockNativeChild = {
        $ErrorActionPreference = 'Continue'
        $childPs1 = Join-Path $tmpRoot 'native_stderr_child.ps1'
        $lines = @(
            '$ErrorActionPreference = "Continue"',
            'cmd /c "echo child_err_line_one 1>&2 & exit 0"',
            '$q1 = $?',
            '$le1 = $LASTEXITCODE',
            'cmd /c "echo child_err_line_two 1>&2 & exit 6"',
            '$q2 = $?',
            '$le2 = $LASTEXITCODE',
            'Write-Output ("CHILD_LINE q1=" + $q1 + " le1=" + $le1 + " q2=" + $q2 + " le2=" + $le2)'
        )
        Set-Content -Path $childPs1 -Value $lines -Encoding ASCII
        $psExe = Join-Path $PSHOME 'powershell.exe'
        $cOut = & $psExe -NoProfile -ExecutionPolicy Bypass -File $childPs1 2>&1
        $outLines = @($cOut | Where-Object { $_ -is [string] })
        $errRecords = @($cOut | Where-Object { $_ -is [System.Management.Automation.ErrorRecord] })
        $joined = $outLines -join ' | '
        return (
            $joined -like '*CHILD_LINE q1=True le1=0 q2=False le2=6*' -and
            $errRecords.Count -eq 2
        )
    }

    Invoke-Check 'native_stderr_streams_q_semantics_ok' {
        $rRedir = & $scriptblockNativeRedir
        $rChild = & $scriptblockNativeChild
        return ($rRedir -eq $true -and $rChild -eq $true)
    }

    Invoke-Check 'whole_file_preparse_abort_proof_ok' {
        $ErrorActionPreference = 'Continue'
        $badFile = Join-Path $tmpRoot 'bad_order.ps1'
        $goodFile = Join-Path $tmpRoot 'good_order.ps1'
        $markerBad = Join-Path $tmpRoot 'marker_bad.txt'
        $markerGood = Join-Path $tmpRoot 'marker_good.txt'
        $badErr = Join-Path $tmpRoot 'bad_err.txt'
        $badOut = Join-Path $tmpRoot 'bad_out.txt'
        $goodErr = Join-Path $tmpRoot 'good_err.txt'
        $goodOut = Join-Path $tmpRoot 'good_out.txt'

        $srcBad = @(
            ("Set-Content -Path '" + $markerBad + "' -Value 'reached' -Encoding ASCII"),
            'try { Get-Item x -ErrorAction Stop } catch [System.IO.IOException] { } catch [System.IO.FileNotFoundException] { }'
        )
        $srcGood = @(
            ("Set-Content -Path '" + $markerGood + "' -Value 'reached' -Encoding ASCII"),
            'try { Get-Item x -ErrorAction Stop } catch [System.Management.Automation.ItemNotFoundException] { } catch [System.Exception] { }'
        )
        Set-Content -Path $badFile -Value $srcBad -Encoding ASCII
        Set-Content -Path $goodFile -Value $srcGood -Encoding ASCII

        $psExe = Join-Path $PSHOME 'powershell.exe'
        $pBad = Start-Process -FilePath $psExe -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $badFile) -RedirectStandardError $badErr -RedirectStandardOutput $badOut -NoNewWindow -PassThru -Wait
        $pGood = Start-Process -FilePath $psExe -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $goodFile) -RedirectStandardError $goodErr -RedirectStandardOutput $goodOut -NoNewWindow -PassThru -Wait

        $badErrTxt = Get-Content $badErr -Raw
        $goodErrTxt = Get-Content $goodErr -Raw
        return (
            $pBad.ExitCode -eq 1 -and
            -not (Test-Path $markerBad) -and
            ($badErrTxt -like '*ExceptionTypeAlreadyCaught*') -and
            $pGood.ExitCode -eq 0 -and
            (Test-Path $markerGood) -and
            [string]::IsNullOrEmpty($goodErrTxt)
        )
    }

    Invoke-Check 'ev_scope_continue_and_enumeration_ok' {
        $ErrorActionPreference = 'Continue'
        function Invoke-LocalEvFn {
            param($p)
            Get-Item $p -ErrorAction SilentlyContinue -ErrorVariable evLocal | Out-Null
            return @($evLocal.Count, $evLocal.GetType().FullName)
        }
        $localRes = Invoke-LocalEvFn $missing1
        $outsideNull = ($null -eq $evLocal)

        $script:evScriptScoped = $null
        function Invoke-ScriptEvFn {
            param($p)
            Get-Item $p -ErrorAction SilentlyContinue -ErrorVariable script:evScriptScoped | Out-Null
        }
        Invoke-ScriptEvFn $missing1
        $scriptCount = @($script:evScriptScoped).Count
        $scriptType = $script:evScriptScoped.GetType().FullName
        Remove-Variable -Name evScriptScoped -Scope Script -Force -ErrorAction SilentlyContinue

        $evCont = $null
        Get-Item $missing2 -ErrorAction Continue -ErrorVariable evCont 2>$null | Out-Null
        $contCount = @($evCont).Count
        $contType = $evCont.GetType().FullName

        $evPre = 'KEEP_ME'
        Get-Item $existing -ErrorVariable evPre | Out-Null
        $preOk = ($evPre -is [System.Collections.ArrayList] -and $evPre.Count -eq 0)

        $evList = $null
        Get-Item $missing1 -ErrorAction SilentlyContinue -ErrorVariable evList | Out-Null
        Get-Item $missing2 -ErrorAction SilentlyContinue -ErrorVariable +evList | Out-Null
        $sum = 0
        foreach ($item in $evList) {
            if ($item.FullyQualifiedErrorId -eq 'PathNotFound,Microsoft.PowerShell.Commands.GetItemCommand') {
                $sum += 1
            }
        }

        return (
            $localRes[0] -eq 1 -and $localRes[1] -eq 'System.Collections.ArrayList' -and $outsideNull -eq $true -and
            $scriptCount -eq 1 -and $scriptType -eq 'System.Collections.ArrayList' -and
            $contCount -eq 1 -and $contType -eq 'System.Collections.ArrayList' -and
            $preOk -eq $true -and $sum -eq 2 -and ($evList -is [Array]) -eq $false
        )
    }
} finally {
    Remove-Item $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
}

$allOk = ($results.Count -eq 10)
foreach ($r in $results) {
    if ($r.Ok -ne $true) { $allOk = $false }
}
if (-not $allOk) { exit 1 }
foreach ($r in $results) {
    $txt = 'false'
    if ($r.Ok) { $txt = 'true' }
    Write-Output ($r.Name + '=' + $txt)
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
ev_stop_stores_apse_items_ok=true
catch_single_type_matrix_ok=true
catch_multi_branch_priority_ok=true
catch_entry_fields_branch_diff_ok=true
eap_stop_scope_equivalence_restore_ok=true
static_method_exception_branches_ok=true
unknown_catch_type_runtime_only_ok=true
native_stderr_streams_q_semantics_ok=true
whole_file_preparse_abort_proof_ok=true
ev_scope_continue_and_enumeration_ok=true
```

第一项坐实停止模式下 `-ErrorVariable` 的元素类型陷阱。`ev_stop_stores_apse_items_ok=true` 显示：`Get-Item` 带停止参数并在 `try` 内触发、被外层 `catch` 接住后，变量仍是 `ArrayList` 且只有 1 项，但这一项的类型是 `ActionPreferenceStopException`——它是异常对象本身而不是 `ErrorRecord`。因此它的 `.Exception` 属性求值为 `$null`，顺着写 `.Exception.Message` 只会静默得到空值（拼进日志就是空白），而它自己的 `.Message` 有真实文本；同一 `catch` 里 `$_` 的 FQID 则是完整带后缀路径错误码，`.Exception` 仍是 `ItemNotFoundException`。对照之下非终止模式收集的元素才是标准 `ErrorRecord`。

接下来四项把 `catch` 匹配优先级与块内字段连成完整证据链。`catch_single_type_matrix_ok=true` 用每次独立放一个带类型子句加一个无类型兜底的干净写法测单类型命中率：`ItemNotFoundException`、`SessionStateException`、`ActionPreferenceStopException`、`RuntimeException`、`System.Exception` 五种子句各自单独写都能命中；而 `PSInvalidOperationException` 和 `System.IO.IOException` 单独写都接不住，落入兜底且兜底看到的异常类型名是 `ItemNotFoundException`。`catch_multi_branch_priority_ok=true` 用经解析器确认合法的多子句组合揭示三阶段规律：第一阶段拿管道中止包装异常（类型为 `ActionPreferenceStopException`，继承自 `RuntimeException`）按源码顺序匹配带类型子句；若无命中进入第二阶段，拿原始 `ErrorRecord.Exception`（这里是 `ItemNotFoundException`）按顺序匹配带类型子句；仍无命中才在第三阶段进入无类型 `catch`。本机十组组合全部吻合：把 `ItemNotFoundException` 放在 `ActionPreferenceStopException`、`RuntimeException` 或 `SessionStateException` 配 `ActionPreferenceStopException` 前面时，都是能匹配第一阶段包装异常的那个子句胜出（分别落到第二分支）；`ItemNotFoundException` 配 `SessionStateException` 时两者都不匹配第一阶段类型，进入第二阶段后由排第一的 `ItemNotFoundException` 胜出；`PSInvalidOperationException` 在前、`SessionStateException` 居中、无类型在最后时是中间的 `SessionStateException` 在第二阶段命中而无类型兜底没机会；无类型只在两个带类型阶段都没命中时才出场。语法继承顺序检查依然独立严格：`RuntimeException` 写在 `ActionPreferenceStopException` 前会在解析期报 `ExceptionTypeAlreadyCaught`。

`catch_entry_fields_branch_diff_ok=true` 测量了经不同阶段进入 `catch` 时 `$_` 的差异。通过 `ItemNotFoundException` 子句在第二阶段命中时，`$_` 仍是 `ErrorRecord` 且 `.Exception` 为 `ItemNotFoundException`，但 `FullyQualifiedErrorId` 只有 `PathNotFound`（不带逗号和 cmdlet 后缀），`InvocationInfo.MyCommand` 为 `$null`（`.Name` 也是 `$null` 而非空字符串），行号为 0，而 `$Error[0]` 的 FQID 仍是完整带后缀文本，目标类别与路径值也保留。走 `ActionPreferenceStopException` 子句或无类型 `catch` 进入时则保留原始记录：FQID 完整、`MyCommand.Name` 为 `Get-Item`、行号大于 0、`InnerException` 为 `$null`。最重要的是所有分支里 `$_.Exception` 都是 `ItemNotFoundException`，所以在块内用类型 `is` 判断具体业务原因最稳定。`eap_stop_scope_equivalence_restore_ok=true` 验证把偏好变量在子脚本块作用域设为停止模式与命令级参数表现一致（同样命中中止异常子句、`.Exception` 为 `ItemNotFoundException`），子块退出后偏好自动恢复 `Continue` 且 `$LASTEXITCODE` 仍为之前的 6。`static_method_exception_branches_ok=true` 对照 .NET 静态文件读取方法：它不产生管道中止包装，`ActionPreferenceStopException` 子句接不住；用 `MethodInvocationException` 或无类型 catch 进入时 `.Exception` 是包装异常、真正的 `FileNotFoundException` 在 `InnerException` 里，FQID 为 `FileNotFoundException`、类别 `NotSpecified`；而单独用文件不存在或 IO 父类子句接住时块内 `.Exception` 又直接是该 `FileNotFoundException` 本体（`InnerException` 为 null、`MyCommand` 为 null）——块内属性类型取决于围绕哪层异常构建记录。

最后三项是未知类型延迟解析、原生 stderr 对照与预解析及作用域实测。`unknown_catch_type_runtime_only_ok=true` 验证写了不存在的 `catch` 类型名时解析器返回零解析错误（纯运行期行为）：若 `try` 正常完成不抛异常，该类型名根本不被解析，脚本照常返回 `try` 的结果；一旦 `try` 抛异常触发子句匹配，类型解析失败产生 `TypeNotFound` 错误（底层 `RuntimeException`），它不接进当前 `try` 自己的无类型 `catch`，而是冒泡到外层被外层 catch 以 FQID `TypeNotFound` 捕获且 stderr 为 0。`native_stderr_streams_q_semantics_ok=true` 组合两项对照：当前进程里给退出码 0 但写 stderr 的原生命令加错误流丢弃重定向后，立即读 `$?` 为 False 而 `$LASTEXITCODE` 为 0，`$Error` 新增一条 FQID `NativeCommandError`、异常为 `RemoteException`、类别 `NotSpecified` 的记录；而在独立子 PowerShell 里不重定向 stderr 时，子进程内部退出码 0 的命令 `$?` 为 True、退出码 6 的为 False，父进程把子进程流合并捕获后看到正常输出是字符串、两条 stderr 各变成 1 个 `ErrorRecord`。说明原生 stderr 一旦经 PowerShell 错误流重定向机制处理，就会改写 `$?`。`whole_file_preparse_abort_proof_ok=true` 写出反向 catch 顺序的临时 `.ps1` 子文件（第 1 行写标记文件、第 2 行反向 catch）并用子进程执行：子进程退出码精确为 1、标记文件未创建、stderr 文件含 `ExceptionTypeAlreadyCaught`，证明第 1 行都没运行整个文件就被预解析拒绝；正向对照文件正常写标记、退出码 0 且 stderr 为空。`ev_scope_continue_and_enumeration_ok=true` 补齐作用域与遍历：函数内不带前缀的 `-ErrorVariable` 只写函数局部变量（函数外为 `$null`），写 `script:` 前缀能写进脚本级列表；搭配默认继续动作加错误流重定向也收集到 `ArrayList`；命令成功无错误时预存字符串的变量会被换成空 `ArrayList`（计数 0 但非 null）；由于是列表类型，既支持索引也支持 `foreach` 逐项读取完整 FQID。

## 注意事项与适用边界

- PowerShell 5.1 没有新版原生命令错误偏好变量；外部程序成败请读 `$LASTEXITCODE`，并用 `try/catch` 防命令本身找不到导致残留旧退出码。
- `catch` 块内不要写死调用信息非空或 FQID 带后缀：部分子句分支里 `MyCommand` 为 `$null`、FQID 只有前半段，FQID 比较建议取逗号前段。
- 记录异常消息时优先读当前对象的 `.Message` 并配合类型判断；本机 .NET 报错文本为本地化语言，不要用英文消息字符串做精确相等断言。
- 无类型 `catch` 必须放在同一 `try` 最后，派生类型子句放在父类型之前；否则整个 `.ps1` 在预解析阶段报错退出，连初始化语句都不执行。
