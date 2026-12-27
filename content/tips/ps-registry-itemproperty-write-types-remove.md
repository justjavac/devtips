---
title: PS 注册表值写入删除实战：类型保留、回退与清理
slug: ps-registry-itemproperty-write-types-remove
summary: 掌握注册表值写入更新的类型推断、静默回退与删除边界。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-08-19'
publishedAt: '2026-08-19'
tags:
- powershell
- registry
- windows
- automation
---

围绕 `New-ItemProperty`、`Set-ItemProperty` 与 `Remove-ItemProperty` 三个命令梳理注册表值的创建类型矩阵、更新时的类型规则与安全删除生命周期。

先划清边界：`Get-ItemPropertyValue` 按名字读单个值已有专文介绍，本篇不再把它当主角，所有读取核对统一使用 `Get-ItemProperty` 的对象属性访问与 `(Get-Item ...).GetValueKind(name)` 类型查询，专注“写、改、删”这一侧。很多运维脚本看起来只是改一行注册表，实际藏着好几个反直觉点：在 PowerShell 5.1 里给 `New-ItemProperty` 传 `-PassThru` 会直接报参数不存在，但不传它反而默认就输出更新后的对象；`Set-ItemProperty` 的静态参数列表里找不到 `PropertyType` 和 `Type`，在注册表路径上却能通过动态参数 `-Type` 指定类型；而不写 `-Type` 时往数值类型值里塞无法解析的字符串，不会报错，而是悄悄把存储类型改成字符串。

正因为这些行为不能靠命令名或静态参数表猜出来，本篇所有结论都逐条在 Windows PowerShell 5.1.26100.10248 上实跑验证。例如实测确认了 `Set-ItemProperty` 不加 `-PassThru` 时返回值确实是 `$null`，加了才返回带更新属性的 `PSCustomObject`；也确认了 `DWord` 传 `-1` 能成功写入并读回无符号 `UInt32` 的 `4294967295`，而传 `4294967296` 会抛 `PSInvalidCastException` 拒绝写入。像 `ExpandString` 会被 `Get-ItemProperty` 自动展开环境变量这一点，读出来再原样写回去就会把动态占位符永久固化成当前机器路径，备份配置时危害很大。

安全纪律贯穿本篇每个脚本与代码片段：只允许创建并操作一个独立随机路径的当前用户临时键，名字固定形如 `HKCU:\Software\DtTipsLab_<GUID>`（GUID 由 `[Guid]::NewGuid().ToString('N')` 生成），后续所有值操作统一显式写 `-LiteralPath $kName` 且绝不切换当前位置到注册表盘符。所有预期失败的调用都带 `-ErrorAction Stop` 放进内联 `try/catch` 只记录纯 ASCII 的异常类型名和 `FullyQualifiedErrorId` 首段；整段逻辑包在 `try/finally` 中，结束时删除临时键并在末尾断言键已不存在。读取时只输出布尔判断结果，绝不把展开后的本机路径或中文异常消息打印出来。

## 操作与核心参数

下面核心代码在独立随机临时键上演示一条完整安全闭环：先建 `String` 类型 `Port` 值，验证 `New-ItemProperty` 默认返回的对象类型与初值；再演示同名不加 `-Force` 的 `New-ItemProperty` 抛 `IOException` 且原值保持 `'8080'` 不变，加 `-Force` 覆盖后再用 `Set-ItemProperty` 更新；随后用 `DWord` 写入 `-1` 观察 `4294967295` 与 `UInt32` 读回类型，`Remove-ItemProperty` 只删目标值而保留注册表键；最后在 `finally` 中清理整个临时键并复核键已消失。

代码里每一条预期异常都用 FQID 首段和值未变化双重断言，任何一个条件不成立都会以非零退出码退出。所有命令输出都被赋值给变量或 `$null` 接住，因此运行最终只打印五行纯 ASCII 摘要，不会混入注册表对象表格，也不会泄漏任何本机真实路径。

```powershell
$ErrorActionPreference = 'Stop'
$WarningPreference = 'SilentlyContinue'
Set-StrictMode -Off
$kName = 'HKCU:\Software\DtTipsLab_' + [Guid]::NewGuid().ToString('N')
try {
    $null = New-Item -Path $kName -Force -ErrorAction Stop
    $ret = New-ItemProperty -LiteralPath $kName -Name 'Port' -PropertyType String -Value '8080' -ErrorAction Stop
    $dupFqid = ''
    try { $null = New-ItemProperty -LiteralPath $kName -Name 'Port' -PropertyType String -Value '9090' -ErrorAction Stop } catch { $dupFqid = ($_.FullyQualifiedErrorId -split ',')[0] }
    $afterDup = (Get-ItemProperty -LiteralPath $kName -Name 'Port').Port
    $null = New-ItemProperty -LiteralPath $kName -Name 'Port' -PropertyType String -Value '9090' -Force -ErrorAction Stop
    $null = Set-ItemProperty -LiteralPath $kName -Name 'Port' -Value 7070 -ErrorAction Stop
    $portKind = (Get-Item -LiteralPath $kName).GetValueKind('Port').ToString()
    $portVal = (Get-ItemProperty -LiteralPath $kName -Name 'Port').Port
    $null = New-ItemProperty -LiteralPath $kName -Name 'NegDw' -PropertyType DWord -Value (-1) -ErrorAction Stop
    $negV = (Get-ItemProperty -LiteralPath $kName -Name 'NegDw').NegDw
    Remove-ItemProperty -LiteralPath $kName -Name 'NegDw' -ErrorAction Stop
    $negGone = $null -eq (Get-ItemProperty -LiteralPath $kName -Name 'NegDw' -ErrorAction SilentlyContinue)
    $keyKept = Test-Path -LiteralPath $kName
    if ($ret.GetType().Name -ne 'PSCustomObject' -or $ret.Port -ne '8080') { exit 1 }
    if ($dupFqid -ne 'System.IO.IOException' -or $afterDup -ne '8080') { exit 1 }
    if ($portKind -ne 'String' -or $portVal -ne '7070') { exit 1 }
    if ($negV -ne 4294967295 -or $negV.GetType().Name -ne 'UInt32' -or -not $negGone -or -not $keyKept) { exit 1 }
    Write-Output ('new_ret=' + $ret.GetType().Name + ' init_val=' + $ret.Port)
    Write-Output ('dup_fqid=' + $dupFqid + ' after_dup=' + $afterDup)
    Write-Output ('after_force_and_set kind=' + $portKind + ' val=' + $portVal)
    Write-Output ('dword_neg=' + $negV + ' type=' + $negV.GetType().Name + ' removed=' + $negGone + ' key_kept=' + $keyKept)
} finally {
    if (Test-Path -LiteralPath $kName) {
        Remove-Item -LiteralPath $kName -Recurse -Force -ErrorAction SilentlyContinue
    }
}
if (Test-Path -LiteralPath $kName) { exit 1 }
Write-Output ('cleanup_gone=' + (-not (Test-Path -LiteralPath $kName)))
```

| 实测类型或边界行为 | PS 5.1 参数与返回规则 | 实测类型或边界行为 |
|---|---|---|
| `New-ItemProperty` 的 `-PropertyType` | 静态参数名是 `PropertyType`（别名 `Type`），无 `ValidateSet` 属性 | 非法类型字符串如乱写的名称抛 `ArgumentException`，建值前失败 |
| `New-ItemProperty` 返回值与 `-PassThru` | 无 `-PassThru` 参数（传了报 `NamedParameterNotFound`），但默认返回项对象 | 返回 `PSCustomObject`，含业务属性与 5 个 `PS*` 属性，循环里要 `$null =` 接住 |
| `Set-ItemProperty` 参数与 `-PassThru` | 静态含 `-PassThru`，无静态 `PropertyType`；不传 `-PassThru` 返回 `$null` | 带 `-PassThru` 返回更新后的 `PSCustomObject`；`-PropertyType` 报 `NamedParameterNotFound` |
| `Set-ItemProperty` 不带 `-Type` 更新 | 对已存在值优先按原类型转换值；对缺失值按传入值推断类型新建 | 可转换时保留原 kind；字符串无法转数值时静默回退写成 `String` 类型 |
| `Set-ItemProperty` 动态 `-Type` 参数 | 静态表查不到，但实现动态参数接口，注册表路径上可传 `-Type` | 如 `-Type QWord` 可显式改类型；`-Type` 转换失败抛错且原值不被改动 |
| `Remove-ItemProperty` 删除粒度 | 只删 `-Name` 指定值、保留注册表键及兄弟值；`-Force` 不豁免缺失报错 | 删缺失值带 `-ErrorAction Stop` 抛 `PSArgumentException`，加 `-Force` 仍抛 |
| `Get-ItemProperty` 辅助核对 | `-Name` 类型是字符串数组，多名字返回单个对象；自动附加 5 个 `PS*` 属性 | `ExpandString` 会被自动展开环境变量，原样读原始串需 `DoNotExpandEnvironmentNames` |

## 把软件遗留字符串端口配置安全迁移为 DWORD

很多 Windows 服务安装脚本早年图省事，把端口号、超时毫秒数都按字符串写进 `HKCU` 下的软件键里（例如 `Port` 是 `REG_SZ` 的 `'8080'`、`TimeoutMs` 是 `'1500'`），后来程序升级要求读 `REG_DWORD`。运维同事最常见的“修复”是直接跑 `Set-ItemProperty` 把 `-Value` 传整数 `8080`，执行完没有报错，肉眼在注册表编辑器里看数字也变成了 8080，但程序启动依然报类型错误——因为值前面的类型标记还是 `REG_SZ`（`String`）。本篇基础与进阶脚本都专门验证了这一点：对已存在的 `String` 值执行 `Set-ItemProperty -Value 8080` 或 `-Value 123` 后，`GetValueKind` 依然是 `String`，`Get-ItemProperty` 读回值的 `.GetType().Name` 依然是 `String`，只是文本内容变成了数字字符串。

正确迁移时先按 `-LiteralPath` 把当前原始值读出来暂存到变量，再对每个待迁移值依次执行 `Remove-ItemProperty` 和 `New-ItemProperty -PropertyType DWord -Value ([int]$portRead)`，最后用 `GetValueKind` 复核注册表存储类型确实是 `DWord`、用 `Get-ItemProperty` 复核读回值是 `Int32` 的 `8080` 和 `1500`。这个“先读后删再建”的流程在本篇进阶脚本的端口迁移用例中完整跑通，同键下未迁移的 `Note` 字符串值保持原值不受影响。如果你选择用注册表路径下可用的动态 `-Type` 一步改类型（例如 `-Type QWord`），也要在写后检查 `GetValueKind`，并且注意它与隐式 `Set` 在出错时的不同脾气。

日常批量运维里还有一条防呆底线：千万不要把 `Remove-ItemProperty -Force` 当成“不存在也不报错”的幂等清理手段。本机实测对不存在的值名执行 `Remove-ItemProperty ... -Force -ErrorAction Stop` 依然会抛 `PSArgumentException`。如果你的清理逻辑要求幂等，应当先用 `Test-Path -LiteralPath $kName` 确认键存在，再用带 `-ErrorAction SilentlyContinue` 的读取检查属性是否为 `$null`，或者用 `try/catch` 明确吞掉预期的缺值异常，而不是依赖 `-Force` 参数掩盖所有情况。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$WarningPreference = 'SilentlyContinue'
Set-StrictMode -Off

$kName = 'HKCU:\Software\DtTipsLab_' + [Guid]::NewGuid().ToString('N')

function Get-FqidFirst($errObj) {
    return (($errObj.FullyQualifiedErrorId -split ',')[0])
}

function Get-ValInfo([string]$keyPath, [string]$name) {
    $v = (Get-ItemProperty -LiteralPath $keyPath -Name $name -ErrorAction Stop).$name
    $k = (Get-Item -LiteralPath $keyPath).GetValueKind($name).ToString()
    $t = if ($null -ne $v) { $v.GetType().Name } else { 'NULL' }
    return @{ Kind = $k; Type = $t; Val = $v }
}

$b1 = $false; $b2 = $false; $b3 = $false; $b4 = $false; $b5 = $false
$b6 = $false; $b7 = $false; $b8 = $false; $b9 = $false; $b10 = $false

try {
    $null = New-Item -Path $kName -Force -ErrorAction Stop

    $cmdNew = Get-Command New-ItemProperty
    $cmdSet = Get-Command Set-ItemProperty
    $cmdRm = Get-Command Remove-ItemProperty
    $cmdGet = Get-Command Get-ItemProperty
    $paPath = @($cmdNew.Parameters['Path'].Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] })[0]
    $paName = @($cmdNew.Parameters['Name'].Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] })[0]
    $paVal = @($cmdNew.Parameters['Value'].Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] })[0]
    $paType = @($cmdNew.Parameters['PropertyType'].Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] })[0]
    $vsCnt = @($cmdNew.Parameters['PropertyType'].Attributes | Where-Object { $_ -is [System.Management.Automation.ValidateSetAttribute] }).Count
    $b1 = (
        $cmdNew.Parameters.ContainsKey('PropertyType') -and
        (-not $cmdNew.Parameters.ContainsKey('Type')) -and
        ($cmdNew.Parameters['PropertyType'].Aliases -contains 'Type') -and
        (-not $cmdNew.Parameters.ContainsKey('PassThru')) -and
        (-not $cmdSet.Parameters.ContainsKey('PropertyType')) -and
        (-not $cmdSet.Parameters.ContainsKey('Type')) -and
        $cmdSet.Parameters.ContainsKey('PassThru') -and
        $cmdSet.Parameters.ContainsKey('InputObject') -and
        (-not $cmdRm.Parameters.ContainsKey('PassThru')) -and
        (-not $cmdRm.Parameters.ContainsKey('PropertyType')) -and
        $cmdGet.Parameters['Name'].ParameterType.FullName -eq 'System.String[]' -and
        $vsCnt -eq 0 -and
        $paPath.Position -eq 0 -and $paPath.Mandatory -and
        $paName.Position -eq 1 -and $paName.Mandatory -and
        $paVal.Position -eq -2147483648 -and (-not $paVal.Mandatory) -and
        $paType.Position -eq -2147483648 -and (-not $paType.Mandatory)
    )

    $retNew = New-ItemProperty -LiteralPath $kName -Name 'StrVal' -PropertyType String -Value 'hello' -ErrorAction Stop
    $ptType = ''; $ptFqid = ''
    try { $null = New-ItemProperty -LiteralPath $kName -Name 'PTVal' -PropertyType String -Value 'x' -PassThru -ErrorAction Stop } catch { $ptType = $_.Exception.GetType().Name; $ptFqid = Get-FqidFirst $_ }
    $rPos = New-ItemProperty $kName 'PosName' -ErrorAction Stop
    $b2 = (
        ($null -ne $retNew) -and
        $retNew.GetType().FullName -eq 'System.Management.Automation.PSCustomObject' -and
        @($retNew).Count -eq 1 -and
        $retNew.StrVal -eq 'hello' -and
        ($retNew.PSObject.Properties.Name -contains 'StrVal') -and
        $ptType -eq 'ParameterBindingException' -and
        $ptFqid -eq 'NamedParameterNotFound' -and
        $rPos.GetType().Name -eq 'PSCustomObject' -and
        $rPos.PosName -eq '' -and
        ((Get-Item -LiteralPath $kName).GetValueKind('PosName').ToString() -eq 'String')
    )

    $dupType = ''; $dupFqid = ''
    try { $null = New-ItemProperty -LiteralPath $kName -Name 'StrVal' -PropertyType String -Value 'second' -ErrorAction Stop } catch { $dupType = $_.Exception.GetType().Name; $dupFqid = Get-FqidFirst $_ }
    $valAfterDup = (Get-ItemProperty -LiteralPath $kName -Name 'StrVal').StrVal
    $null = New-ItemProperty -LiteralPath $kName -Name 'StrVal' -PropertyType String -Value 'third' -Force -ErrorAction Stop
    $infoThird = Get-ValInfo $kName 'StrVal'
    $badTName = ''; $badTFqid = ''
    try { $null = New-ItemProperty -LiteralPath $kName -Name 'BadT' -PropertyType 'NotARealTypeXYZ' -Value '1' -ErrorAction Stop } catch { $badTName = $_.Exception.GetType().Name; $badTFqid = Get-FqidFirst $_ }
    $badTRead = Get-ItemProperty -LiteralPath $kName -Name 'BadT' -ErrorAction SilentlyContinue
    $b3 = (
        $dupType -eq 'IOException' -and
        $dupFqid -eq 'System.IO.IOException' -and
        $valAfterDup -eq 'hello' -and
        $infoThird.Kind -eq 'String' -and
        $infoThird.Val -eq 'third' -and
        $badTName -eq 'ArgumentException' -and
        $badTFqid -eq 'System.ArgumentException' -and
        ($null -eq $badTRead)
    )

    $null = New-ItemProperty -LiteralPath $kName -Name 'DwVal' -PropertyType DWord -Value 305419896 -ErrorAction Stop
    $null = New-ItemProperty -LiteralPath $kName -Name 'QVal' -PropertyType QWord -Value 5000000000 -ErrorAction Stop
    $null = New-ItemProperty -LiteralPath $kName -Name 'ExpVal' -PropertyType ExpandString -Value '%TEMP%\dt_sub' -ErrorAction Stop
    $null = New-ItemProperty -LiteralPath $kName -Name 'MsVal' -PropertyType MultiString -Value @('s1', 's2', 's3') -ErrorAction Stop
    $null = New-ItemProperty -LiteralPath $kName -Name 'BinVal' -PropertyType Binary -Value ([byte[]]@(10, 20, 30, 255)) -ErrorAction Stop
    $null = New-ItemProperty -LiteralPath $kName -Name 'KeepMe' -PropertyType String -Value 'keep_ok' -ErrorAction Stop
    $iDw = Get-ValInfo $kName 'DwVal'
    $iQ = Get-ValInfo $kName 'QVal'
    $iExp = Get-ValInfo $kName 'ExpVal'
    $iMs = Get-ValInfo $kName 'MsVal'
    $iBin = Get-ValInfo $kName 'BinVal'
    $b4 = (
        $iDw.Kind -eq 'DWord' -and $iDw.Type -eq 'Int32' -and $iDw.Val -eq 305419896 -and
        $iQ.Kind -eq 'QWord' -and $iQ.Type -eq 'Int64' -and $iQ.Val -eq 5000000000 -and
        $iExp.Kind -eq 'ExpandString' -and $iExp.Type -eq 'String' -and
        $iMs.Kind -eq 'MultiString' -and $iMs.Type -eq 'String[]' -and $iMs.Val.Length -eq 3 -and ($iMs.Val -join ',') -eq 's1,s2,s3' -and $iMs.Val[0].GetType().Name -eq 'String' -and
        $iBin.Kind -eq 'Binary' -and $iBin.Type -eq 'Byte[]' -and $iBin.Val.Length -eq 4 -and ($iBin.Val -join ',') -eq '10,20,30,255' -and $iBin.Val[0].GetType().Name -eq 'Byte'
    )

    $null = New-ItemProperty -LiteralPath $kName -Name 'PlainPct' -PropertyType String -Value '%TEMP%\dt_sub' -ErrorAction Stop
    $rawExp = (Get-Item -LiteralPath $kName).GetValue('ExpVal', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    $expandedExp = (Get-ItemProperty -LiteralPath $kName -Name 'ExpVal' -ErrorAction Stop).ExpVal
    $plainVal = (Get-ItemProperty -LiteralPath $kName -Name 'PlainPct' -ErrorAction Stop).PlainPct
    $b5 = (
        $rawExp -eq '%TEMP%\dt_sub' -and
        ($expandedExp -ne $rawExp) -and
        (-not $expandedExp.Contains('%TEMP%')) -and
        ($plainVal -eq '%TEMP%\dt_sub')
    )

    $null = New-ItemProperty -LiteralPath $kName -Name 'DwNeg' -PropertyType DWord -Value (-1) -ErrorAction Stop
    $null = New-ItemProperty -LiteralPath $kName -Name 'DwHi' -PropertyType DWord -Value 2147483648 -ErrorAction Stop
    $iNeg = Get-ValInfo $kName 'DwNeg'
    $iHi = Get-ValInfo $kName 'DwHi'
    $dv = $iNeg.Val
    $castFqid = ''
    try { $null = [int]$dv } catch { $castFqid = Get-FqidFirst $_ }
    $bigType = ''; $bigFqid = ''
    try { $null = New-ItemProperty -LiteralPath $kName -Name 'DwBig' -PropertyType DWord -Value 4294967296 -ErrorAction Stop } catch { $bigType = $_.Exception.GetType().Name; $bigFqid = Get-FqidFirst $_ }
    $bigRead = Get-ItemProperty -LiteralPath $kName -Name 'DwBig' -ErrorAction SilentlyContinue
    $b6 = (
        $dv -eq 4294967295 -and $iNeg.Type -eq 'UInt32' -and $iNeg.Kind -eq 'DWord' -and
        $iHi.Val -eq 2147483648 -and $iHi.Type -eq 'UInt32' -and
        [uint32]$dv -eq 4294967295 -and [int64]$dv -eq 4294967295 -and
        $castFqid -eq 'InvalidCastIConvertible' -and
        $bigType -eq 'PSInvalidCastException' -and
        $bigFqid -eq 'System.Management.Automation.PSInvalidCastException' -and
        ($null -eq $bigRead)
    )

    $sNoPt = Set-ItemProperty -LiteralPath $kName -Name 'StrVal' -Value 'updated_str' -ErrorAction Stop
    $valAfterNoPt = (Get-ItemProperty -LiteralPath $kName -Name 'StrVal').StrVal
    $retSet = Set-ItemProperty -LiteralPath $kName -Name 'StrVal' -Value 'updated2' -PassThru -ErrorAction Stop
    $null = Set-ItemProperty -LiteralPath $kName -Name 'BrandNewInt' -Value 77 -ErrorAction Stop
    $null = Set-ItemProperty -LiteralPath $kName -Name 'BrandNewStr' -Value 'abc' -ErrorAction Stop
    $null = Set-ItemProperty -LiteralPath $kName -Name 'BrandNewBool' -Value $true -ErrorAction Stop
    $iBNI = Get-ValInfo $kName 'BrandNewInt'
    $iBNS = Get-ValInfo $kName 'BrandNewStr'
    $iBNB = Get-ValInfo $kName 'BrandNewBool'
    $spFqid = ''
    try { $null = Set-ItemProperty -LiteralPath $kName -Name 'StrVal' -Value 'y' -PropertyType DWord -ErrorAction Stop } catch { $spFqid = Get-FqidFirst $_ }
    $b7 = (
        ($null -eq $sNoPt) -and
        $valAfterNoPt -eq 'updated_str' -and
        ($null -ne $retSet) -and
        $retSet.GetType().Name -eq 'PSCustomObject' -and
        $retSet.StrVal -eq 'updated2' -and
        ((Get-ItemProperty -LiteralPath $kName -Name 'StrVal').StrVal -eq 'updated2') -and
        $iBNI.Kind -eq 'DWord' -and $iBNI.Type -eq 'Int32' -and $iBNI.Val -eq 77 -and
        $iBNS.Kind -eq 'String' -and $iBNS.Type -eq 'String' -and $iBNS.Val -eq 'abc' -and
        $iBNB.Kind -eq 'String' -and $iBNB.Type -eq 'String' -and
        $spFqid -eq 'NamedParameterNotFound'
    )

    $null = Set-ItemProperty -LiteralPath $kName -Name 'StrVal' -Value 123 -ErrorAction Stop
    $iStr123 = Get-ValInfo $kName 'StrVal'
    $null = Set-ItemProperty -LiteralPath $kName -Name 'DwVal' -Value '777' -ErrorAction Stop
    $iDw777 = Get-ValInfo $kName 'DwVal'
    $null = New-ItemProperty -LiteralPath $kName -Name 'DwFall' -PropertyType DWord -Value 1 -ErrorAction Stop
    $null = Set-ItemProperty -LiteralPath $kName -Name 'DwFall' -Value 'notanum' -ErrorAction Stop
    $iFall = Get-ValInfo $kName 'DwFall'
    $null = New-ItemProperty -LiteralPath $kName -Name 'DwExplicit' -PropertyType DWord -Value 1 -ErrorAction Stop
    $expFqid = ''; $expType = ''
    try { $null = Set-ItemProperty -LiteralPath $kName -Name 'DwExplicit' -Value 'bad' -Type DWord -ErrorAction Stop } catch { $expType = $_.Exception.GetType().Name; $expFqid = Get-FqidFirst $_ }
    $iAfterBadExplicit = Get-ValInfo $kName 'DwExplicit'
    $null = Set-ItemProperty -LiteralPath $kName -Name 'DwExplicit' -Value '64' -Type QWord -ErrorAction Stop
    $iAfterQword = Get-ValInfo $kName 'DwExplicit'
    $b8 = (
        $iStr123.Kind -eq 'String' -and $iStr123.Type -eq 'String' -and $iStr123.Val -eq '123' -and
        $iDw777.Kind -eq 'DWord' -and $iDw777.Type -eq 'Int32' -and $iDw777.Val -eq 777 -and
        $iFall.Kind -eq 'String' -and $iFall.Type -eq 'String' -and $iFall.Val -eq 'notanum' -and
        $expType -eq 'PSInvalidCastException' -and $expFqid -eq 'System.Management.Automation.PSInvalidCastException' -and
        $iAfterBadExplicit.Kind -eq 'DWord' -and $iAfterBadExplicit.Val -eq 1 -and
        $iAfterQword.Kind -eq 'QWord' -and $iAfterQword.Type -eq 'Int64' -and $iAfterQword.Val -eq 64
    )

    Remove-ItemProperty -LiteralPath $kName -Name 'StrVal' -ErrorAction Stop
    $keyStillThere = Test-Path -LiteralPath $kName
    $gpAfterRm = Get-ItemProperty -LiteralPath $kName -Name 'StrVal' -ErrorAction SilentlyContinue
    $keepStill = (Get-ItemProperty -LiteralPath $kName -Name 'KeepMe').KeepMe
    $rmFqid = ''; $rmType = ''
    try { $null = Remove-ItemProperty -LiteralPath $kName -Name 'NoSuchPropXYZ' -ErrorAction Stop } catch { $rmType = $_.Exception.GetType().Name; $rmFqid = Get-FqidFirst $_ }
    $rmFFqid = ''
    try { $null = Remove-ItemProperty -LiteralPath $kName -Name 'NoSuchPropXYZ' -Force -ErrorAction Stop } catch { $rmFFqid = Get-FqidFirst $_ }
    $getMissFqid = ''
    try { $null = Get-ItemProperty -LiteralPath $kName -Name 'NoSuchPropXYZ' -ErrorAction Stop } catch { $getMissFqid = Get-FqidFirst $_ }
    $b9 = (
        $keyStillThere -and
        ($null -eq $gpAfterRm) -and
        $keepStill -eq 'keep_ok' -and
        $rmType -eq 'PSArgumentException' -and
        $rmFqid -eq 'System.Management.Automation.PSArgumentException' -and
        $rmFFqid -eq 'System.Management.Automation.PSArgumentException' -and
        $getMissFqid -eq 'System.Management.Automation.PSArgumentException'
    )

    $gpBefore = Get-ItemProperty -LiteralPath $kName -ErrorAction Stop
    $psBefore = @($gpBefore.PSObject.Properties.Name | Where-Object { $_.StartsWith('PS') } | Sort-Object)
    $null = New-ItemProperty -LiteralPath $kName -Name 'PSBuildFlag' -PropertyType String -Value 'ps_ok' -ErrorAction Stop
    $gpAfter = Get-ItemProperty -LiteralPath $kName -ErrorAction Stop
    $metaExact = @('PSPath', 'PSParentPath', 'PSChildName', 'PSDrive', 'PSProvider')
    $bizProps = @($gpAfter.PSObject.Properties | Where-Object { $metaExact -notcontains $_.Name })
    $wildBiz = @($gpAfter.PSObject.Properties.Name | Where-Object { $_ -notlike 'PS*' })
    $b10 = (
        $psBefore.Count -eq 5 -and
        ($psBefore -join ',') -eq 'PSChildName,PSDrive,PSParentPath,PSPath,PSProvider' -and
        ($bizProps.Name -contains 'PSBuildFlag') -and
        ($bizProps.Name -contains 'KeepMe') -and
        ($gpAfter.PSObject.Properties['PSBuildFlag'].Value -eq 'ps_ok') -and
        ($wildBiz -notcontains 'PSBuildFlag')
    )
} finally {
    if (Test-Path -LiteralPath $kName) {
        Remove-Item -LiteralPath $kName -Recurse -Force -ErrorAction SilentlyContinue
    }
}

$keyGone = -not (Test-Path -LiteralPath $kName)
if (-not ($keyGone -and $b1 -and $b2 -and $b3 -and $b4 -and $b5 -and $b6 -and $b7 -and $b8 -and $b9 -and $b10)) {
    exit 1
}
Write-Output 'param_surface_static_alias_position=true'
Write-Output 'new_default_return_and_passthru_err=true'
Write-Output 'new_force_overwrite_and_bad_type=true'
Write-Output 'property_type_matrix_five_kinds=true'
Write-Output 'expand_string_raw_vs_expanded=true'
Write-Output 'dword_numeric_boundary_and_cast=true'
Write-Output 'set_upsert_pass_thru_and_param_err=true'
Write-Output 'set_type_preserve_fallback_explicit=true'
Write-Output 'remove_keeps_key_and_missing_errors=true'
Write-Output 'ps_metadata_props_filter_exact_five=true'
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
param_surface_static_alias_position=true
new_default_return_and_passthru_err=true
new_force_overwrite_and_bad_type=true
property_type_matrix_five_kinds=true
expand_string_raw_vs_expanded=true
dword_numeric_boundary_and_cast=true
set_upsert_pass_thru_and_param_err=true
set_type_preserve_fallback_explicit=true
remove_keeps_key_and_missing_errors=true
ps_metadata_props_filter_exact_five=true
```

![PS 注册表值写入删除实战：类型保留、回退与清理 终端实测输出截图](/images/ps-registry-itemproperty-write-types-remove-output.png)

第一行 `param_surface_static_alias_position=true` 先把静态元数据层面的参数事实钉死：`New-ItemProperty` 有 `PropertyType` 静态参数且其别名集合包含 `Type`，但没有 `Type` 静态参数名、没有 `PassThru`，`PropertyType` 上没有任何 `ValidateSet` 特性（脚本断言特性数量为 0）；`Set-ItemProperty` 有 `PassThru` 和 `InputObject`，静态表里既没有 `PropertyType` 也没有 `Type`；`Remove-ItemProperty` 既没有 `PassThru` 也没有 `PropertyType`。位置属性实测 `Path` 的 `Position` 是 `0` 且必填，`Name` 是 `1` 且必填，而 `Value` 和 `PropertyType` 的 `Position` 都是 `-2147483648`（即 32 位整数最小值）、非必填，意味着后两个只能按参数名传，不能塞进位置参数槽位。第二行 `new_default_return_and_passthru_err=true` 用真实返回值证明：`New-ItemProperty` 默认返回非空 `System.Management.Automation.PSCustomObject`（数组包装计数为 1，`.StrVal` 等于 `'hello'`），给它强传 `-PassThru` 抛 `ParameterBindingException` 且 FQID 首段精确为 `'NamedParameterNotFound'`；而位置调用 `New-ItemProperty $kName 'PosName'` 不传 `-Value` 也能成功，建出值为空字符串 `''` 的 `String` 类型值。

第三、四、五行 `new_force_overwrite_and_bad_type=true`、`property_type_matrix_five_kinds=true` 和 `expand_string_raw_vs_expanded=true` 验证创建与类型矩阵。已有 `'hello'` 时再 `New` 同名值不加 `-Force` 抛 `IOException`（FQID 首段 `'System.IO.IOException'`）且读回仍是 `'hello'`，加 `-Force` 改成 `'third'` 后 kind 仍为 `'String'`；`-PropertyType 'NotARealTypeXYZ'` 抛 `ArgumentException`（FQID `'System.ArgumentException'`）且对应值根本没被创建。合法类型矩阵双重核对了注册表 kind 与 PowerShell 读回类型：`DWord` 的 `305419896`（十六进制 `0x12345678`）读回 `Int32`；`QWord` 的 `5000000000` 读回 `Int64`；`MultiString` 给三个字符串读回 `String[]` 长度 3、连接为 `'s1,s2,s3'`；`Binary` 给 `[byte[]]@(10, 20, 30, 255)` 读回 `Byte[]` 长度 4、包含 255 字节；`ExpandString` 的 kind 为 `'ExpandString'`。第五行单独揭示展开坑：原始接口 `GetValue` 配合 `DoNotExpandEnvironmentNames` 读回的字面字符串精确等于 `'%TEMP%\dt_sub'`，而 `Get-ItemProperty` 读回的 `ExpVal` 已把 `%TEMP%` 展开成真实目录（断言 `.Contains('%TEMP%')` 为假且与原始串不等）；对照组用普通 `String` 类型存同一个 `'%TEMP%\dt_sub'` 文本，`Get-ItemProperty` 读回仍是未展开的字面量——证明是否展开由存储 kind 决定，不是看字符串内容里有没有百分号。

第六到第八行 `dword_numeric_boundary_and_cast=true`、`set_upsert_pass_thru_and_param_err=true`、`set_type_preserve_fallback_explicit=true` 覆盖数值边界与 `Set` 的三副面孔。`DWord` 传 `-1` 成功存成读回值 `4294967295`、类型 `UInt32`（`2^32 - 1`），传 `2147483648` 也读回 `UInt32`；对这个无符号值直接 `[int]$dv` 强转会被拒绝（FQID 首段实测为 `'InvalidCastIConvertible'`），而 `[uint32]` 与 `[int64]` 转换都得到正确数值。传超出上限的 `4294967296` 给 `DWord` 则抛 `PSInvalidCastException`（FQID `'System.Management.Automation.PSInvalidCastException'`）且不产生新值。`Set` 方面，不加 `-PassThru` 返回 `$null`、加 `-PassThru` 返回 `.StrVal` 已更新的 `PSCustomObject`；对不存在的值名直接 `Set` 就能新建（传整数 `77` 推断为 `DWord`/`Int32`，传 `'abc'` 推断为 `String`），而传 `-PropertyType` 会报 `'NamedParameterNotFound'`。更新已存在值时，`String` 收整数 `123` 仍是 `String` `'123'`，`DWord` 收字符串 `'777'` 仍是 `DWord` `Int32` 的 `777`。最值得注意的是脚本同时硬断言的两条进阶事实：不带 `-Type` 给 `DWord` 赋 `'notanum'` 这种转不成数字的字符串时，命令不报错，而是把值悄悄改成了 `String` 类型、内容 `'notanum'`（静默回退）；显式加 `-Type DWord` 赋 `'bad'` 则抛 `PSInvalidCastException` 且原 `DWord` 值 `1` 保持不变，而合法的 `-Type QWord` 又能把类型改成 `QWord`/`Int64` 的 `64`。

最后两行 `remove_keeps_key_and_missing_errors=true` 与 `ps_metadata_props_filter_exact_five=true` 讲删除和批量导出细节。`Remove-ItemProperty` 删掉 `StrVal` 后 `Test-Path` 仍为真（键保留），`-ErrorAction SilentlyContinue` 调 `Get-ItemProperty -Name 'StrVal'` 返回 `$null`，兄弟值 `KeepMe` 仍为 `'keep_ok'`；删除不存在的 `'NoSuchPropXYZ'` 抛 `PSArgumentException`（FQID `'System.Management.Automation.PSArgumentException'`），加 `-Force` 也照样抛，而且 `Get-ItemProperty -Name` 加 `-ErrorAction Stop` 找缺失值时实测也是同一个 `PSArgumentException` 与同一 FQID——所以脚本按这两个事实断言，不能靠 FQID 区分是读缺失还是删缺失。最后一行处理 `PS*` 元数据干扰：不带 `-Name` 读整键时对象上的 `PS*` 开头属性恰好是 `PSChildName,PSDrive,PSParentPath,PSPath,PSProvider` 这 5 个（排序后精确匹配）。但脚本特意新建了一个业务值叫 `'PSBuildFlag'` 再读取：按精确 5 个元数据名排除能保住 `'PSBuildFlag'` 和 `'KeepMe'`，而偷懒用 `$_ -notlike 'PS*'` 过滤会把 `'PSBuildFlag'` 这个真业务值也一并误删。

## 常见报错与排查对照

注册表值写入与删除的报错大多是参数名混用、类型转换失败、路径或值不存在以及包装异常未解包导致。下面按本机实测的错误类型与 FQID 给出处理方案。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `NamedParameterNotFound` 出现在给 `New` 传 `-PassThru` | `New-ItemProperty` 本身无 `-PassThru` 参数且默认就输出项对象 | 删掉 `-PassThru` 参数；不想接收输出就用 `$null =` 或管道 `Out-Null` 接住 |
| `Set` 上传 `-PropertyType` 报 `NamedParameterNotFound` | `Set-ItemProperty` 没有 `PropertyType` 参数名，与 `New` 命名不同 | 需显式改类型时用注册表路径支持的 `-Type`，或先删值再用 `New -PropertyType` |
| `DWord` 写入 `4294967296` 抛 `PSInvalidCastException` | 超出 32 位无符号整数上限 `2^32 - 1`，转换器拒绝而不取模截断 | 超 32 位数值改用 `QWord` 类型，写入前先检查数值上下界 |
| `Set` 写数值字符串后类型变成 `String` | 未写 `-Type` 且值无法转成原数值类型时静默回退为字符串写入 | 写入后必须用 `GetValueKind` 复核类型；要求强约束时改用显式 `-Type` 或删后重建 |
| `Remove-ItemProperty` 带 `-Force` 仍报 `PSArgumentException` | `-Force` 覆盖的是确认与部分保护逻辑，不豁免目标值不存在错误 | 幂等删除先判属性是否存在，或用 `try/catch` 按 FQID 精确处理缺值分支 |
| 读 `ExpandString` 再写回后 `%TEMP%` 变成绝对路径 | `Get-ItemProperty` 会自动展开 `REG_EXPAND_SZ` 中的环境变量占位符 | 备份或原样比对用 `GetValue(..., DoNotExpandEnvironmentNames)` 读取未展开原文 |
| `-ErrorVariable` 里对象取不到 `FullyQualifiedErrorId` | `ErrorAction Stop` 时变量存的是 `ActionPreferenceStopException` 包装对象 | 改读其 `.ErrorRecord.FullyQualifiedErrorId`，或直接在 `catch` 里取 `$_` 的 FQID |

## 动态类型参数、类型推断矩阵与异常包装进阶

进阶脚本在同一安全框架下探索十个更深的问题：第一个值创建时返回对象上到底有哪几个属性、`Set` 新建值时各种 .NET 值类型分别被推断成什么注册表 kind、静态 `Get-Command` 查不到 `-Type` 为什么运行时又能绑定、隐式转换失败回退与显式 `-Type` 报错的对比、多字符串空元素与字节边界、字符串数字的十六进制与千分位解析、方括号值名与批量 `-Name` 读取行为、以及端口类型迁移和 `-ErrorVariable` 包装的完整闭环。

脚本依然只操作一个以 `DtTipsLab_` 开头加随机 GUID 命名的当前用户临时键，全程使用 `-LiteralPath $kName`，预期报错全部内联 `try/catch` 捕获，临时键在 `finally` 删除并在打印前再次确认不存在。下面按四组对照真实输出解读。

```powershell
$ErrorActionPreference = 'Stop'
$WarningPreference = 'SilentlyContinue'
Set-StrictMode -Off

$kName = 'HKCU:\Software\DtTipsLab_' + [Guid]::NewGuid().ToString('N')

function Get-FqidFirst($errObj) {
    return (($errObj.FullyQualifiedErrorId -split ',')[0])
}

function Get-ValInfo([string]$keyPath, [string]$name) {
    $v = (Get-ItemProperty -LiteralPath $keyPath -Name $name -ErrorAction Stop).$name
    $k = (Get-Item -LiteralPath $keyPath).GetValueKind($name).ToString()
    $t = if ($null -ne $v) { $v.GetType().Name } else { 'NULL' }
    return @{ Kind = $k; Type = $t; Val = $v }
}

$b1 = $false; $b2 = $false; $b3 = $false; $b4 = $false; $b5 = $false
$b6 = $false; $b7 = $false; $b8 = $false; $b9 = $false; $b10 = $false

try {
    $null = New-Item -Path $kName -Force -ErrorAction Stop

    $ret = New-ItemProperty -LiteralPath $kName -Name 'OnlyOne' -PropertyType String -Value 'first_val' -ErrorAction Stop
    $names = @($ret.PSObject.Properties.Name)
    $gpOneFirst = Get-ItemProperty -LiteralPath $kName -Name 'OnlyOne' -ErrorAction Stop
    $b1 = (
        ($null -ne $ret) -and
        $names.Count -eq 6 -and
        ($names -contains 'OnlyOne') -and
        ($names -contains 'PSChildName') -and
        ($names -contains 'PSDrive') -and
        ($names -contains 'PSParentPath') -and
        ($names -contains 'PSPath') -and
        ($names -contains 'PSProvider') -and
        $ret.OnlyOne -eq 'first_val' -and
        $ret.PSChildName -eq (Split-Path -Leaf $kName) -and
        (($gpOneFirst.PSObject.Properties.Name | Sort-Object) -join ',') -eq 'OnlyOne,PSChildName,PSDrive,PSParentPath,PSPath,PSProvider'
    )

    $null = Set-ItemProperty -LiteralPath $kName -Name 'NegInt' -Value (-5) -ErrorAction Stop
    $null = Set-ItemProperty -LiteralPath $kName -Name 'BigI64' -Value 5000000000 -ErrorAction Stop
    $null = Set-ItemProperty -LiteralPath $kName -Name 'ByteV' -Value ([byte]5) -ErrorAction Stop
    $null = Set-ItemProperty -LiteralPath $kName -Name 'BytesV' -Value ([byte[]]@(1, 2, 3)) -ErrorAction Stop
    $null = Set-ItemProperty -LiteralPath $kName -Name 'DecV' -Value ([double]1.5) -ErrorAction Stop
    $iNeg = Get-ValInfo $kName 'NegInt'
    $iBig = Get-ValInfo $kName 'BigI64'
    $iByte = Get-ValInfo $kName 'ByteV'
    $iBytes = Get-ValInfo $kName 'BytesV'
    $iDec = Get-ValInfo $kName 'DecV'
    $b2 = (
        $iNeg.Kind -eq 'DWord' -and $iNeg.Type -eq 'UInt32' -and $iNeg.Val -eq 4294967291 -and
        $iBig.Kind -eq 'QWord' -and $iBig.Type -eq 'Int64' -and $iBig.Val -eq 5000000000 -and
        $iByte.Kind -eq 'String' -and $iByte.Type -eq 'String' -and $iByte.Val -eq '5' -and
        $iBytes.Kind -eq 'Binary' -and $iBytes.Type -eq 'Byte[]' -and $iBytes.Val.Length -eq 3 -and ($iBytes.Val -join ',') -eq '1,2,3' -and
        $iDec.Kind -eq 'String' -and $iDec.Type -eq 'String' -and $iDec.Val -eq '1.5'
    )

    $cmdSet = Get-Command Set-ItemProperty
    $null = New-ItemProperty -LiteralPath $kName -Name 'S10' -Type String -Value 'x' -ErrorAction Stop
    $iS10 = Get-ValInfo $kName 'S10'
    $null = Set-ItemProperty -LiteralPath $kName -Name 'S10' -Value '321' -Type QWord -ErrorAction Stop
    $iS10After = Get-ValInfo $kName 'S10'
    $null = New-ItemProperty -LiteralPath $kName -Name 'D9' -PropertyType DWord -Value 100 -ErrorAction Stop
    $null = Set-ItemProperty -LiteralPath $kName -Name 'D9' -Value '200' -Type String -ErrorAction Stop
    $iD9After = Get-ValInfo $kName 'D9'
    $bogusType = ''; $bogusFqid = ''
    try { $null = Set-ItemProperty -LiteralPath $kName -Name 'S10' -Value '5' -Type 'BogusKind123' -ErrorAction Stop } catch { $bogusType = $_.Exception.GetType().Name; $bogusFqid = Get-FqidFirst $_ }
    $b3 = (
        (-not $cmdSet.Parameters.ContainsKey('Type')) -and
        (-not $cmdSet.Parameters.ContainsKey('PropertyType')) -and
        [System.Management.Automation.IDynamicParameters].IsAssignableFrom($cmdSet.ImplementingType) -and
        $iS10.Kind -eq 'String' -and $iS10.Val -eq 'x' -and
        $iS10After.Kind -eq 'QWord' -and $iS10After.Type -eq 'Int64' -and $iS10After.Val -eq 321 -and
        $iD9After.Kind -eq 'String' -and $iD9After.Type -eq 'String' -and $iD9After.Val -eq '200' -and
        $bogusType -eq 'ParameterBindingException' -and $bogusFqid -eq 'CannotConvertArgumentNoMessage'
    )

    $null = New-ItemProperty -LiteralPath $kName -Name 'Q2' -PropertyType QWord -Value 5000000000 -ErrorAction Stop
    $null = Set-ItemProperty -LiteralPath $kName -Name 'Q2' -Value '6000000000' -ErrorAction Stop
    $iQGood = Get-ValInfo $kName 'Q2'
    $null = Set-ItemProperty -LiteralPath $kName -Name 'Q2' -Value 'abc' -ErrorAction Stop
    $iQBad = Get-ValInfo $kName 'Q2'
    $null = New-ItemProperty -LiteralPath $kName -Name 'D2' -PropertyType DWord -Value 10 -ErrorAction Stop
    $null = Set-ItemProperty -LiteralPath $kName -Name 'D2' -Value $true -ErrorAction Stop
    $iDBool = Get-ValInfo $kName 'D2'
    $null = New-ItemProperty -LiteralPath $kName -Name 'M1' -PropertyType MultiString -Value @('s1', 's2') -ErrorAction Stop
    $null = Set-ItemProperty -LiteralPath $kName -Name 'M1' -Value 'single' -ErrorAction Stop
    $iM1 = Get-ValInfo $kName 'M1'
    $null = New-ItemProperty -LiteralPath $kName -Name 'E1' -PropertyType ExpandString -Value '%TEMP%\a' -ErrorAction Stop
    $null = Set-ItemProperty -LiteralPath $kName -Name 'E1' -Value '%TEMP%\b' -ErrorAction Stop
    $rawE1 = (Get-Item -LiteralPath $kName).GetValue('E1', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    $expE1 = (Get-ItemProperty -LiteralPath $kName -Name 'E1').E1
    $b4 = (
        $iQGood.Kind -eq 'QWord' -and $iQGood.Type -eq 'Int64' -and $iQGood.Val -eq 6000000000 -and
        $iQBad.Kind -eq 'String' -and $iQBad.Type -eq 'String' -and $iQBad.Val -eq 'abc' -and
        $iDBool.Kind -eq 'DWord' -and $iDBool.Type -eq 'Int32' -and $iDBool.Val -eq 1 -and
        $iM1.Kind -eq 'MultiString' -and $iM1.Type -eq 'String[]' -and $iM1.Val.Length -eq 1 -and $iM1.Val[0] -eq 'single' -and
        (Get-Item -LiteralPath $kName).GetValueKind('E1').ToString() -eq 'ExpandString' -and
        $rawE1 -eq '%TEMP%\b' -and (-not $expE1.Contains('%TEMP%'))
    )

    $null = New-ItemProperty -LiteralPath $kName -Name 'MsEmpty' -PropertyType MultiString -Value @('a', '', 'b') -ErrorAction Stop
    $iMsE = Get-ValInfo $kName 'MsEmpty'
    $null = New-ItemProperty -LiteralPath $kName -Name 'BinEdges' -PropertyType Binary -Value ([byte[]]@(0, 1, 127, 128, 254, 255)) -ErrorAction Stop
    $iBinE = Get-ValInfo $kName 'BinEdges'
    $b5 = (
        $iMsE.Kind -eq 'MultiString' -and $iMsE.Type -eq 'String[]' -and
        $iMsE.Val.Length -eq 3 -and $iMsE.Val[0] -eq 'a' -and $iMsE.Val[1] -eq '' -and $iMsE.Val[2] -eq 'b' -and
        $iBinE.Kind -eq 'Binary' -and $iBinE.Type -eq 'Byte[]' -and $iBinE.Val.Length -eq 6 -and
        $iBinE.Val[0] -eq 0 -and $iBinE.Val[1] -eq 1 -and $iBinE.Val[2] -eq 127 -and
        $iBinE.Val[3] -eq 128 -and $iBinE.Val[4] -eq 254 -and $iBinE.Val[5] -eq 255 -and
        $iBinE.Val[0].GetType().Name -eq 'Byte'
    )

    $null = New-ItemProperty -LiteralPath $kName -Name 'HexS' -PropertyType DWord -Value '0x10' -ErrorAction Stop
    $null = New-ItemProperty -LiteralPath $kName -Name 'SpaceS' -PropertyType DWord -Value ' 42 ' -ErrorAction Stop
    $null = New-ItemProperty -LiteralPath $kName -Name 'CommaS' -PropertyType DWord -Value '1,000' -ErrorAction Stop
    $iHex = Get-ValInfo $kName 'HexS'
    $iSpace = Get-ValInfo $kName 'SpaceS'
    $iComma = Get-ValInfo $kName 'CommaS'
    $b6 = (
        $iHex.Kind -eq 'DWord' -and $iHex.Type -eq 'Int32' -and $iHex.Val -eq 16 -and
        $iSpace.Kind -eq 'DWord' -and $iSpace.Type -eq 'Int32' -and $iSpace.Val -eq 42 -and
        $iComma.Kind -eq 'DWord' -and $iComma.Type -eq 'Int32' -and $iComma.Val -eq 1000
    )

    $cmdRm = Get-Command Remove-ItemProperty
    $null = New-ItemProperty -LiteralPath $kName -Name 'V[1]' -PropertyType String -Value 'bracket_ok' -ErrorAction Stop
    $gpB = Get-ItemProperty -LiteralPath $kName -Name 'V[1]' -ErrorAction Stop
    $null = Set-ItemProperty -LiteralPath $kName -Name 'V[1]' -Value 'bracket_new' -ErrorAction Stop
    $bAfterSet = (Get-ItemProperty -LiteralPath $kName -Name 'V[1]').'V[1]'
    Remove-ItemProperty -LiteralPath $kName -Name 'V[1]' -Force -Confirm:$false -ErrorAction Stop
    $bAfterRm = Get-ItemProperty -LiteralPath $kName -Name 'V[1]' -ErrorAction SilentlyContinue
    $b7 = (
        $cmdRm.Parameters.ContainsKey('Force') -and
        $gpB.'V[1]' -eq 'bracket_ok' -and
        ($null -ne $gpB.PSObject.Properties['V[1]']) -and
        $bAfterSet -eq 'bracket_new' -and
        ($null -eq $bAfterRm) -and
        (Test-Path -LiteralPath $kName)
    )

    $null = New-ItemProperty -LiteralPath $kName -Name 'A' -PropertyType String -Value '1' -ErrorAction Stop
    $null = New-ItemProperty -LiteralPath $kName -Name 'B' -PropertyType DWord -Value 2 -ErrorAction Stop
    $null = New-ItemProperty -LiteralPath $kName -Name 'C' -PropertyType String -Value '3' -ErrorAction Stop
    $gpA = Get-ItemProperty -LiteralPath $kName -Name 'A' -ErrorAction Stop
    $gpAB = Get-ItemProperty -LiteralPath $kName -Name @('A', 'B') -ErrorAction Stop
    $b8 = (
        @($gpA.PSObject.Properties.Name).Count -eq 6 -and
        (($gpA.PSObject.Properties.Name | Sort-Object) -join ',') -eq 'A,PSChildName,PSDrive,PSParentPath,PSPath,PSProvider' -and
        @($gpAB).Count -eq 1 -and
        $gpAB.A -eq '1' -and $gpAB.B -eq 2 -and
        (-not ($gpAB.PSObject.Properties.Name -contains 'C')) -and
        ($gpAB.PSObject.Properties.Name -contains 'PSPath')
    )

    $null = New-ItemProperty -LiteralPath $kName -Name 'Port' -PropertyType String -Value '8080' -ErrorAction Stop
    $null = New-ItemProperty -LiteralPath $kName -Name 'TimeoutMs' -PropertyType String -Value '1500' -ErrorAction Stop
    $null = New-ItemProperty -LiteralPath $kName -Name 'Note' -PropertyType String -Value 'keep_str' -ErrorAction Stop
    $null = Set-ItemProperty -LiteralPath $kName -Name 'Port' -Value 8080 -ErrorAction Stop
    $iNaivePort = Get-ValInfo $kName 'Port'
    $portRead = (Get-ItemProperty -LiteralPath $kName -Name 'Port').Port
    $toRead = (Get-ItemProperty -LiteralPath $kName -Name 'TimeoutMs').TimeoutMs
    Remove-ItemProperty -LiteralPath $kName -Name 'Port' -ErrorAction Stop
    Remove-ItemProperty -LiteralPath $kName -Name 'TimeoutMs' -ErrorAction Stop
    $null = New-ItemProperty -LiteralPath $kName -Name 'Port' -PropertyType DWord -Value ([int]$portRead) -ErrorAction Stop
    $null = New-ItemProperty -LiteralPath $kName -Name 'TimeoutMs' -PropertyType DWord -Value ([int]$toRead) -ErrorAction Stop
    $iPortNew = Get-ValInfo $kName 'Port'
    $iToNew = Get-ValInfo $kName 'TimeoutMs'
    $iNote = Get-ValInfo $kName 'Note'
    $b9 = (
        $iNaivePort.Kind -eq 'String' -and $iNaivePort.Type -eq 'String' -and $iNaivePort.Val -eq '8080' -and
        $iPortNew.Kind -eq 'DWord' -and $iPortNew.Type -eq 'Int32' -and $iPortNew.Val -eq 8080 -and
        $iToNew.Kind -eq 'DWord' -and $iToNew.Type -eq 'Int32' -and $iToNew.Val -eq 1500 -and
        $iNote.Kind -eq 'String' -and $iNote.Val -eq 'keep_str'
    )

    $rPosNamed = New-ItemProperty $kName 'PosOnlyA' -PropertyType String -Value 'pv1' -ErrorAction Stop
    $null = New-ItemProperty -LiteralPath $kName -Name 'NoValB' -ErrorAction Stop
    $iNoValB = Get-ValInfo $kName 'NoValB'
    $myErr = @()
    $capFqid = ''
    try { $null = Remove-ItemProperty -LiteralPath $kName -Name 'MissingEV' -ErrorAction Stop -ErrorVariable myErr } catch { $capFqid = Get-FqidFirst $_ }
    $rec = @($myErr)[0]
    $recFqid = if ($null -ne $rec.PSObject.Properties['ErrorRecord']) { ($rec.ErrorRecord.FullyQualifiedErrorId -split ',')[0] } else { Get-FqidFirst $rec }
    $errVarOk = (@($myErr).Count -eq 1) -and ($capFqid -eq 'System.Management.Automation.PSArgumentException') -and ($recFqid -eq 'System.Management.Automation.PSArgumentException') -and ($rec.GetType().FullName -eq 'System.Management.Automation.ActionPreferenceStopException')
    $b10 = (
        $rPosNamed.GetType().Name -eq 'PSCustomObject' -and
        $rPosNamed.PosOnlyA -eq 'pv1' -and
        $iNoValB.Kind -eq 'String' -and $iNoValB.Val -eq '' -and
        $errVarOk
    )
} finally {
    if (Test-Path -LiteralPath $kName) {
        Remove-Item -LiteralPath $kName -Recurse -Force -ErrorAction SilentlyContinue
    }
}

$keyGone = -not (Test-Path -LiteralPath $kName)
if (-not ($keyGone -and $b1 -and $b2 -and $b3 -and $b4 -and $b5 -and $b6 -and $b7 -and $b8 -and $b9 -and $b10)) {
    exit 1
}
Write-Output 'new_first_return_props_exact_six=true'
Write-Output 'set_new_value_type_inference_matrix=true'
Write-Output 'set_dynamic_type_vs_static_metadata=true'
Write-Output 'implicit_set_fallback_and_kind_keep=true'
Write-Output 'multi_string_empty_and_binary_edges=true'
Write-Output 'dword_string_numeric_forms=true'
Write-Output 'force_remove_and_bracket_names=true'
Write-Output 'get_name_array_single_object_filter=true'
Write-Output 'port_string_migration_remove_new=true'
Write-Output 'positional_and_error_variable_flow=true'
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
new_first_return_props_exact_six=true
set_new_value_type_inference_matrix=true
set_dynamic_type_vs_static_metadata=true
implicit_set_fallback_and_kind_keep=true
multi_string_empty_and_binary_edges=true
dword_string_numeric_forms=true
force_remove_and_bracket_names=true
get_name_array_single_object_filter=true
port_string_migration_remove_new=true
positional_and_error_variable_flow=true
```

前两行 `new_first_return_props_exact_six=true` 与 `set_new_value_type_inference_matrix=true` 分别给出“返回对象结构”和“新建值类型推断”的精确快照。在全新空键上创建第一个值 `OnlyOne` 时，`New-ItemProperty` 返回对象的 `.PSObject.Properties.Name` 恰好有 6 个：业务属性 `OnlyOne` 加 5 个元数据属性（`PSChildName,PSDrive,PSParentPath,PSPath,PSProvider`），`$ret.OnlyOne` 为 `'first_val'`，并且 `$ret.PSChildName` 精确等于 `(Split-Path -Leaf $kName)` 得到的键名末段。随后用 `Set-ItemProperty` 对不存在的名字新建八种输入值的推断结果非常值得抄进团队备忘：传整数 `-5` 新建 `DWord`，读回类型为 `UInt32`、数值 `4294967291`（负数在无符号 32 位下的回绕值）；传超过 32 位的长整数 `5000000000` 推断为 `QWord`、读回 `Int64`；传字节数组 `[byte[]]@(1,2,3)` 推断为 `Binary`、读回 `Byte[]` 长度 3；但是传单字节 `[byte]5` 并没有推断成 `DWord`，而是建成 `String` 类型 `'5'`，传浮点数 `[double]1.5` 同样建成 `String` 类型 `'1.5'`。所以 `Set` 新建推断并不是“只要和数字沾边就给整数类型”，整数位宽、数组与普通标量的待遇完全不同；对数值字段最稳妥的做法仍然是显式 `New-ItemProperty -PropertyType` 指定。

第 3、4 行 `set_dynamic_type_vs_static_metadata=true` 与 `implicit_set_fallback_and_kind_keep=true` 正面解释为什么 `Get-Command` 静态参数表会“骗人”。脚本先断言 `Get-Command Set-ItemProperty` 的 `.Parameters.ContainsKey('Type')` 和 `.ContainsKey('PropertyType')` 都是 `False`，同时断言 `$cmdSet.ImplementingType` 实现了 `System.Management.Automation.IDynamicParameters` 接口。真正执行时：给 `New-ItemProperty` 传 `-Type String` 可行（因为它是 `-PropertyType` 的别名）；给 `Set-ItemProperty` 在 `HKCU:\...` 路径上传 `-Type QWord` 能把原 `String` 值变成 `QWord`/`Int64` 的 `321`，传 `-Type String` 能把原 `DWord` 值变成 `String` 的 `'200'`。传不存在的类型名 `-Type 'BogusKind123'` 抛 `ParameterBindingException`、FQID 首段为 `'CannotConvertArgumentNoMessage'`（与参数名不存在的 `NamedParameterNotFound` 不同，说明 `-Type` 参数绑定成功了、失败发生在把值 `'BogusKind123'` 转成枚举类型的阶段）。第 4 行把隐式 `Set`（不写 `-Type`）的保留与回退规律列全：`QWord` 收可解析的 `'6000000000'` 保持 `QWord`/`Int64`；收 `'abc'` 转不了整数就回退成 `String`/`String` 的 `'abc'`；`DWord` 收布尔 `$true` 保持 `DWord` 并存为 `1`；`MultiString` 收单个标量字符串 `'single'` 仍保持 `MultiString` 并包装成长度为 1 的 `String[]`；`ExpandString` 收 `'%TEMP%\b'` 保持 `ExpandString` 且原始存储字符串仍是 `'%TEMP%\b'`。可见“保持原类型”只适用于值能成功按原类型转换的情形，不能把它当成无条件保证。

第 5 到第 7 行 `multi_string_empty_and_binary_edges=true`、`dword_string_numeric_forms=true`、`force_remove_and_bracket_names=true` 测试数据边界与字面名称。多字符串数组 `@('a', '', 'b')` 写入后读回 `String[]` 长度仍为 3，第 1、2、3 个元素依次是 `'a'`、空字符串 `''` 和 `'b'`，中间的空元素完整保留；二进制数组写入边界字节 `0, 1, 127, 128, 254, 255` 后逐个元素核对完全相等且元素类型为无符号 `Byte`。`DWord` 的字符串输入解析走的是 PowerShell 数值转换规则，比很多人想象得宽松：传字符串 `'0x10'` 存成十进制 `16`，传前后带空格的 `' 42 '` 存成 `42`，传带英文千分位逗号的 `'1,000'` 居然存成了整数 `1000`——如果配置来源是用户手填字符串，脚本里要先想清楚是否允许这种宽松解析，必要时自己先校验格式。第 7 行确认 `Remove-ItemProperty` 静态参数里有 `Force`，配合 `-Confirm:$false` 可顺畅执行免确认删除；对值名本身含方括号的 `'V[1]'`，因为路径统一用 `-LiteralPath`、值名传给 `-Name`，创建、按 `.'V[1]'` 与 `PSObject.Properties['V[1]']` 读取、`Set` 更新为 `'bracket_new'` 以及 `Remove` 删除全部按字面名字精确工作，没有被当成通配符。

最后三行 `get_name_array_single_object_filter=true`、`port_string_migration_remove_new=true` 与 `positional_and_error_variable_flow=true` 收尾读取过滤、迁移实战和错误捕获细节。`Get-ItemProperty` 的 `-Name` 参数类型实测是 `System.String[]`：只传 `'A'` 时返回对象上有 6 个属性，排序后精确为 `'A,PSChildName,PSDrive,PSParentPath,PSPath,PSProvider'`；一次传数组 `@('A','B')` 时返回值对象个数是 **1**（不是 2 个对象的数组），这个对象上同时有 `A`（值 `'1'`）和 `B`（值 `2`）、包含 `PSPath` 元数据，但没有未请求的 `C` 属性——写代码时要按“单个包装对象上多几个同名属性”来理解 `-Name` 数组，而不是以为会返回对象列表。第 9 行复现并修复遗留端口类型：初始 `Port` 为 `String` `'8080'`、`TimeoutMs` 为 `String` `'1500'`，直接 `Set-ItemProperty -Name 'Port' -Value 8080` 后实测 kind 仍是 `String`；随后通过 `Get-ItemProperty` 读出文本值、`Remove-ItemProperty` 删除旧值、`New-ItemProperty -PropertyType DWord -Value ([int]...)` 重建，最终 `Port` 与 `TimeoutMs` 都变成 `DWord`/`Int32` 且数值正确，旁边的 `Note` 值保持 `String` 原样未动。最后一行验证位置参数与 `-ErrorVariable`：位置调用 `New-ItemProperty $kName 'PosOnlyA' -PropertyType String -Value 'pv1'` 正常返回 `PSCustomObject`，`-Name 'NoValB'` 省略 `-Value` 同样建出 `String` 空值 `''`；而在 `-ErrorAction Stop` 配合 `-ErrorVariable myErr` 捕获 `Remove` 缺值错误时，变量里只有 1 个对象，它的运行时完整类型名是 `System.Management.Automation.ActionPreferenceStopException` 而不是普通 `ErrorRecord`，它自己的 `FullyQualifiedErrorId` 是空的，真实错误在 `.ErrorRecord` 属性里（`.ErrorRecord.FullyQualifiedErrorId` 首段为 `'System.Management.Automation.PSArgumentException'`），同时外层 `catch` 的 `$_` 上直接读 `FullyQualifiedErrorId` 也拿到同一字符串——这就是为什么很多脚本用 `-ErrorVariable` 读 FQID 时拿到空字符串。

## 注意事项与适用边界

- 测试或脚本务必只写自建随机临时键，统一显式 `-LiteralPath` 而不 `cd` 进注册表；生产批量修改前先导出备份并用 `try/finally` 兜底清理临时资源。
- 在循环或函数里调用 `New-ItemProperty` 会默认向管道吐出项 `PSCustomObject`，若函数约定返回自定义结果，一定要用 `$null =` 或 `Out-Null` 接住返回值。
- 用 `Set-ItemProperty` 写数值配置后必须复查 `GetValueKind`：隐式更新遇到无法转换的字符串会静默回退成 `String` 类型而不报错，可能让原生程序读取失败。
- 脚本断言异常一律比较异常类型名与 `FullyQualifiedErrorId` 首段或消息包含关系，不要比较带中文、路径或行号的整行消息文本，避免跨语言系统与重跑时不一致。

