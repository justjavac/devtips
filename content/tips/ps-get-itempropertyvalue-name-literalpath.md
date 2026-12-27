---
title: Get-ItemPropertyValue 取值：LiteralPath 与错误边界
slug: ps-get-itempropertyvalue-name-literalpath
summary: Get-ItemPropertyValue 多值顺序、LiteralPath 与两类报错分流实测。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-08-28'
publishedAt: '2026-08-28'
tags:
- powershell
- get-itempropertyvalue
- literalpath
- windows
- automation
---

本篇聚焦 Windows PowerShell 5.1 的 Get-ItemPropertyValue cmdlet，用临时目录真实文件把取属性标量时的返回值形态、路径通配语义和报错分类一次讲清。

在自动化脚本里，我们经常只想读某个项的某一个属性原始值——比如文件的字节长度 `Length`、扩展名 `Extension`，或者注册表某个键下指定值项的 `Data` 值，然后立刻拿去做数值比较或算术判断。用 `Get-ItemProperty` 拿回来的往往是一个包装好的对象（在文件系统提供程序下实测返回类型短名为 `FileInfo`，并带有 PowerShell 附加的 `PSPath` 属性），属性名还要再点一层；`Get-ItemPropertyValue` 则是把 `-Name` 指定的属性值**直接以裸值形式返回**：传一个属性名返回单个标量（如 `System.Int64` 整数 `3`），传多个属性名返回一串按请求顺序排列的裸值。它的解析规则跨提供程序通用，不过为了安全可复现、零副作用，本篇所有实测断言都放在系统临时目录下的普通文件上完成，测试文件字节统一用 `[System.IO.File]::WriteAllText` 配合 ASCII 编码精确写入并在 `finally` 中彻底清理，不读写注册表。

这个 cmdlet 看似简单，坑却相当密集，而且大部分坑**不抛异常**或报出来的错跟直觉完全不同。第一，`-Name` 参数的类型是 `System.String[]` 且 `Mandatory=True`（必填）——习惯了 `Get-ItemProperty` 不传 `-Name` 看全部属性的人，第一次省略 `-Name` 就会撞到参数绑定错误 `MissingMandatoryParameter`。第二，`-Path` 和 `-LiteralPath` 分属两个互斥参数集（`Path,LiteralPath`），同时对一条含方括号的文件名路径使用 `-Path`，`[1]` 会被当成通配字符集合去匹配单个字符 `1`：当旁边恰好有 `a1.txt` 时它**一声不吭地返回另一个文件的属性值**（实测读到长度 7 而非 5）；当通配模式匹配不到任何文件时它甚至也不报错，直接返回**空集合**（计数为 0）。第三，属性名不存在与文件路径不存在是两类完全不同的错误：前者是终止错误（FQID 首段 `System.IO.IOException`），就算传 `-ErrorAction SilentlyContinue` 也照样抛进外层 `catch`；后者是非终止错误（FQID 首段 `PathNotFound`），配 `SilentlyContinue` 加 `-ErrorVariable` 才能安静收集。

此外本篇还会纠正几个社区里流传很广、但在 PS 5.1 本机实测站不住脚的细节：`-Name` 不做通配展开（写 `Len*` 会报找不到该字面属性名），但属性名匹配不区分大小写（写 `length` 能正常拿到 3）；`-Include` 和 `-Exclude` 既不是属性名过滤器，在本 cmdlet 的文件通配路径实测中也没有起到筛选文件项的作用；`-ErrorVariable` 指定的变量不带 `+` 前缀时每次调用是**覆盖**而非累加，只有写 `+` 前缀才追加。全部这些结论都直接来自 PowerShell 5.1.26100.10248 的实机运行输出，正文和两张对照表里的 FQID 首段与异常短类名均可直接写进你的 `try/catch` 分支判断。

## 操作与核心参数

下面这段核心代码在系统临时目录下创建唯一 GUID 子目录，用 ASCII 编码精确写入 3 字节、5 字节、7 字节的三个测试文件（`normal.txt`、`a[1].txt`、`a1.txt`），并在 `finally` 中强制清理目录。它依次演示单值 `Int64` 与 `Extension` 读取、多值顺序与元素类型拼接、`-Path` 对方括号路径读出 7 而 `-LiteralPath` 读出 5、通配 `*.txt` 数值排序后的结果、`Get-ItemProperty` 对象与裸标量 `PSPath` 属性有无的差异、两类找不到错误的 FQID 首段加异常短名配对，以及路径不存在时 `SilentlyContinue` 与 `-ErrorVariable` 的组合。

运行后打印 7 行以 `=True` 结尾的固定 ASCII 布尔结果，全部成立才以退出码 0 结束，不写 stderr、不留临时文件。

```powershell
$ErrorActionPreference = 'Stop'
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('gipvcore_' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp -Force | Out-Null
try {
    $fN = Join-Path $tmp 'normal.txt'
    $fB = Join-Path $tmp 'a[1].txt'
    $fW = Join-Path $tmp 'a1.txt'
    [System.IO.File]::WriteAllText($fN, 'abc', [System.Text.Encoding]::ASCII)
    [System.IO.File]::WriteAllText($fB, '12345', [System.Text.Encoding]::ASCII)
    [System.IO.File]::WriteAllText($fW, '1234567', [System.Text.Encoding]::ASCII)
    $vLen = Get-ItemPropertyValue -LiteralPath $fN -Name Length -ErrorAction Stop
    $vExt = Get-ItemPropertyValue -LiteralPath $fN -Name Extension -ErrorAction Stop
    $ok1 = ($vLen -eq 3) -and ($vLen.GetType().FullName -eq 'System.Int64') -and ($vExt -eq '.txt')
    Write-Output "single_int64_and_ext_ok=$ok1"
    $m = @(Get-ItemPropertyValue -LiteralPath $fN -Name Length,Extension -ErrorAction Stop)
    $mTypes = ($m | ForEach-Object { $_.GetType().Name }) -join ','
    $ok2 = ($m.Count -eq 2) -and (($m -join '|') -eq '3|.txt') -and ($mTypes -eq 'Int64,String')
    Write-Output "multi_positional_values_ok=$ok2"
    $vP = @(Get-ItemPropertyValue -Path $fB -Name Length -ErrorAction Stop)
    $vL = @(Get-ItemPropertyValue -LiteralPath $fB -Name Length -ErrorAction Stop)
    $ok3 = ($vP.Count -eq 1) -and ($vP[0] -eq 7) -and ($vL.Count -eq 1) -and ($vL[0] -eq 5)
    Write-Output "bracket_path7_literal5_ok=$ok3"
    $g = @(Get-ItemPropertyValue -Path (Join-Path $tmp '*.txt') -Name Length -ErrorAction Stop)
    $ok4 = ($g.Count -eq 3) -and (($g | Sort-Object) -join '|') -eq '3|5|7'
    Write-Output "glob_star_sorted_ok=$ok4"
    $po = Get-ItemProperty -LiteralPath $fN -ErrorAction Stop
    $ok5 = ($po.GetType().Name -eq 'FileInfo') -and ($null -ne $po.PSObject.Properties['PSPath']) -and ($null -eq $vLen.PSObject.Properties['PSPath'])
    Write-Output "object_vs_scalar_pspath_ok=$ok5"
    $fProp = ''
    try { Get-ItemPropertyValue -LiteralPath $fN -Name dt_no_prop_zz -ErrorAction Stop | Out-Null } catch { $fProp = ($_.FullyQualifiedErrorId -split ',')[0] + '|' + $_.Exception.GetType().Name }
    $fPath = ''
    try { Get-ItemPropertyValue -LiteralPath (Join-Path $tmp 'nope.txt') -Name Length -ErrorAction Stop } catch { $fPath = ($_.FullyQualifiedErrorId -split ',')[0] + '|' + $_.Exception.GetType().Name }
    $ok6 = ($fProp -eq 'System.IO.IOException|IOException') -and ($fPath -eq 'PathNotFound|ItemNotFoundException')
    Write-Output "two_fqid_classes_ok=$ok6"
    $res = @(Get-ItemPropertyValue -LiteralPath (Join-Path $tmp 'nope.txt') -Name Length -ErrorAction SilentlyContinue -ErrorVariable silErr)
    $ok7 = ($res.Count -eq 0) -and (@($silErr).Count -eq 1)
    Write-Output "silently_errorvariable_ok=$ok7"
    if (-not ($ok1 -and $ok2 -and $ok3 -and $ok4 -and $ok5 -and $ok6 -and $ok7)) { exit 1 }
} finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
```

| 本机实测行为与边界 | 作用与默认值 | 本机实测行为与边界 |
|---|---|---|
| -LiteralPath <string[]> | 按字面字符精确寻址，不做通配符展开；在 LiteralPath 参数集中 Mandatory 为 True | 处理含 `[` `]` `*` `?` 的真实文件名（如版本目录 `[1]`）应优先使用；方括号文件长度实测读回精确的 5 |
| -Path <string[]> | 支持通配解析的路径参数；在 Path 参数集中 IsMandatory 实测为 False | 与 -LiteralPath 同传触发参数集冲突 `AmbiguousParameterSet`；方括号路径可能静默读错文件或返回空集合 |
| -Name <string[]> | 要读取的属性名列表，类型 System.String[]，两个参数集中 Mandatory 均为 True | 必填不可省略；不做通配展开（`Len*` 报 IOException），但不区分大小写（`length` 可得值 3） |
| -Name 传单个属性名 | 只请求一个属性值，直接返回该属性的原始标量对象 | Length 返回 System.Int64 整数 3，Extension 返回 System.String 的 .txt，外面包 @() 计数均为 1 |
| -Name 传多个属性名 | 一次请求多个属性，返回按请求顺序排列的裸值序列 | 顺序完全跟随 -Name 列表：Length,Extension 与 Extension,Length 拼接结果互换；元素类型可异构 |
| -Include / -Exclude / -Filter | 表面上是提供程序项过滤参数，不是 -Name 属性名过滤器 | 实测对 `*.txt` 文件通配路径传 `-Include normal*` 或 `-Exclude a*` 仍返回全部 3 个长度值 |
| -ErrorAction Stop / SilentlyContinue | 控制错误响应行为；属性不存在是终止错误，路径不存在是非终止错误 | 属性缺失即使 SilentlyContinue 也会进 catch；路径缺失配 SilentlyContinue 静默返回空数组 |
| -ErrorVariable <varName> | 把错误记录保存到指定变量名；变量名前加 `+` 表示追加模式 | 不带加号时每次调用覆盖变量（连调两次计数均为 1）；带 `+` 前缀才累加（计数变为 1、2） |

## 版本目录产物大小巡检的路径防错

设想你在维护一个发布产物巡检脚本，目录里同时存在形如 `release[1].zip`、`release1.zip` 或带 `[1]` 版本号的归档目录，脚本从上游枚举或用户配置里拿到一批**确定的字面文件路径**，需要检查每个文件的 `Length` 是否超过大小上限、扩展名是否为 `.zip`。这类场景最忌讳两件事：一是路径里的方括号被解释器悄悄当成通配符，二是批量循环里某一个坏路径或一个写错的属性名让整个巡检中途崩掉，或者把上一轮的旧错误混进本轮统计。

推荐的操作步骤是：先由 `Get-ChildItem` 或上游接口拿到明确的文件路径后，统一用 `-LiteralPath` 传给 `Get-ItemPropertyValue`，并用 `-Name Length`（需要扩展名一起判断时可传 `-Name Length,Extension` 并记住返回的是位置序列：第 0 个元素是长度 `Int64`、第 1 个是扩展名字符串）。如果你只需要大小阈值判断，单属性写法 `if ((Get-ItemPropertyValue -LiteralPath $file -Name Length -ErrorAction Stop) -gt $limit)` 最直截了当——因为它直接比较 `Int64` 数值，不用先解包 `FileInfo` 对象属性。若你希望结果按文件枚举顺序稳定汇总或与其他运行对比，多值批量读取后用 `Sort-Object` 做数值排序再格式化输出，避免依赖底层文件系统目录项返回顺序。

错误处理要按终止性分两层设计。对**路径可能不存在**的批量文件检查，采用 `-ErrorAction SilentlyContinue -ErrorVariable loopErrs`（若刻意跨多次调用累加同一个数组，变量名前缀写 `+`，例如 `-ErrorVariable +loopErrs`，并在循环开始前初始化 `$loopErrs = @()`），这样单个文件路径失效只会留下一条 `PathNotFound` 错误记录而不会终止批处理。对**属性名拼写**这类脚本自身缺陷，千万不要以为 `-ErrorAction SilentlyContinue` 能兜底——它是终止错误，会直接进入 `try/catch`；巡检脚本应当把整批读取包在 `try/catch` 里，在 `catch` 中通过 `($_.FullyQualifiedErrorId -split ',')[0]` 和 `$_.Exception.GetType().Name` 判断是 `PathNotFound` 还是 `System.IO.IOException`，分别执行「记录缺失路径并跳过」或「报错提示属性名写错」。永远不要用中文 `.Message` 文本做分支判断，因为异常消息会随 Windows 显示语言本地化而变化。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'

function Invoke-Check {
    param([scriptblock]$Action)
    try {
        return [bool](& $Action)
    } catch {
        return $false
    }
}

function Get-FqidHead {
    param($ErrRecord)
    return ($ErrRecord.FullyQualifiedErrorId -split ',')[0]
}

$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('gipv_' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp -Force | Out-Null
try {
    $fNormal = Join-Path $tmp 'normal.txt'
    $fBracket = Join-Path $tmp 'a[1].txt'
    $fWild = Join-Path $tmp 'a1.txt'
    [System.IO.File]::WriteAllText($fNormal, 'abc', [System.Text.Encoding]::ASCII)
    [System.IO.File]::WriteAllText($fBracket, '12345', [System.Text.Encoding]::ASCII)
    [System.IO.File]::WriteAllText($fWild, '1234567', [System.Text.Encoding]::ASCII)
    $subOnly = Join-Path $tmp 'onlybracket'
    New-Item -ItemType Directory -Path $subOnly -Force | Out-Null
    $fOnlyBracket = Join-Path $subOnly 'b[2].txt'
    [System.IO.File]::WriteAllText($fOnlyBracket, 'xy', [System.Text.Encoding]::ASCII)
    $b01 = Invoke-Check {
        $cmd = Get-Command Get-ItemPropertyValue -ErrorAction Stop
        $common = [System.Management.Automation.PSCmdlet]::CommonParameters
        $optCommon = [System.Management.Automation.PSCmdlet]::OptionalCommonParameters
        $own7 = @($cmd.Parameters.Keys | Where-Object { $common -notcontains $_ -and $optCommon -notcontains $_ })
        $own8 = @($cmd.Parameters.Keys | Where-Object { $common -notcontains $_ })
        $psPathSet = $cmd.ParameterSets | Where-Object { $_.Name -eq 'Path' }
        $psLitSet = $cmd.ParameterSets | Where-Object { $_.Name -eq 'LiteralPath' }
        $pPathM = @($psPathSet.Parameters | Where-Object { $_.Name -eq 'Path' })[0].IsMandatory
        $pLitM = @($psLitSet.Parameters | Where-Object { $_.Name -eq 'LiteralPath' })[0].IsMandatory
        $pNameM1 = @($psPathSet.Parameters | Where-Object { $_.Name -eq 'Name' })[0].IsMandatory
        $pNameM2 = @($psLitSet.Parameters | Where-Object { $_.Name -eq 'Name' })[0].IsMandatory
        ($cmd.ParameterSets.Count -eq 2) -and
        (($cmd.ParameterSets.Name -join ',') -eq 'Path,LiteralPath') -and
        (($own7 -join ',') -eq 'Path,LiteralPath,Name,Filter,Include,Exclude,Credential') -and
        (($own8 -join ',') -eq 'Path,LiteralPath,Name,Filter,Include,Exclude,Credential,UseTransaction') -and
        ($cmd.Parameters['Name'].ParameterType.FullName -eq 'System.String[]') -and
        ($pPathM -eq $false) -and ($pLitM -eq $true) -and ($pNameM1 -eq $true) -and ($pNameM2 -eq $true)
    }
    $b02 = Invoke-Check {
        $v = Get-ItemPropertyValue -LiteralPath $fNormal -Name Length -ErrorAction Stop
        ($v -eq 3) -and ($v.GetType().FullName -eq 'System.Int64') -and (@($v).Count -eq 1)
    }
    $b03 = Invoke-Check {
        $ve = Get-ItemPropertyValue -LiteralPath $fNormal -Name Extension -ErrorAction Stop
        $vb = Get-ItemPropertyValue -LiteralPath $fNormal -Name BaseName -ErrorAction Stop
        $vl = Get-ItemPropertyValue -LiteralPath $fNormal -Name 'length' -ErrorAction Stop
        ($ve -eq '.txt') -and ($ve.GetType().FullName -eq 'System.String') -and ($vb -eq 'normal') -and ($vl -eq 3)
    }
    $b04 = Invoke-Check {
        $m = @(Get-ItemPropertyValue -LiteralPath $fNormal -Name Length,Extension -ErrorAction Stop)
        $types = ($m | ForEach-Object { $_.GetType().Name }) -join ','
        ($m.Count -eq 2) -and (($m -join '|') -eq '3|.txt') -and ($types -eq 'Int64,String')
    }
    $b05 = Invoke-Check {
        $m2 = @(Get-ItemPropertyValue -LiteralPath $fNormal -Name Extension,Length -ErrorAction Stop)
        $dup = @(Get-ItemPropertyValue -LiteralPath $fNormal -Name Length,Length -ErrorAction Stop)
        ($m2.Count -eq 2) -and (($m2 -join '|') -eq '.txt|3') -and ($dup.Count -eq 2) -and (($dup -join '|') -eq '3|3')
    }
    $b06 = Invoke-Check {
        $vp = @(Get-ItemPropertyValue -Path $fBracket -Name Length -ErrorAction Stop)
        ($vp.Count -eq 1) -and ($vp[0] -eq 7)
    }
    $b07 = Invoke-Check {
        $vl = @(Get-ItemPropertyValue -LiteralPath $fBracket -Name Length -ErrorAction Stop)
        ($vl.Count -eq 1) -and ($vl[0] -eq 5)
    }
    $b08 = Invoke-Check {
        $vg = @(Get-ItemPropertyValue -Path (Join-Path $tmp '*.txt') -Name Length -ErrorAction Stop)
        ($vg.Count -eq 3) -and (($vg | Sort-Object) -join '|') -eq '3|5|7'
    }
    $b09 = Invoke-Check {
        $po = Get-ItemProperty -LiteralPath $fNormal -ErrorAction Stop
        $scalar = Get-ItemPropertyValue -LiteralPath $fNormal -Name Length -ErrorAction Stop
        ($po.GetType().Name -eq 'FileInfo') -and ($null -ne $po.PSObject.Properties['PSPath']) -and ($po.Length -eq 3) -and ($null -eq $scalar.PSObject.Properties['PSPath'])
    }
    $b10 = Invoke-Check {
        $fqid = ''
        $etype = ''
        $cat = ''
        try {
            Get-ItemPropertyValue -LiteralPath $fNormal -Name dt_no_such_prop_zz999 -ErrorAction Stop | Out-Null
        } catch {
            $fqid = Get-FqidHead $_
            $etype = $_.Exception.GetType().Name
            $cat = $_.CategoryInfo.Category.ToString()
        }
        ($fqid -eq 'System.IO.IOException') -and ($etype -eq 'IOException') -and ($cat -eq 'NotSpecified')
    }

    $flags = @($b01, $b02, $b03, $b04, $b05, $b06, $b07, $b08, $b09, $b10)
    if (@($flags | Where-Object { $_ -ne $true }).Count -ne 0) { exit 1 }
    $keys = @(
        'param_sets_and_name_meta',
        'single_length_int64_scalar',
        'single_string_props_match',
        'multi_name_positional_types',
        'reversed_name_order_follows',
        'path_bracket_reads_wrong_file',
        'literalpath_bracket_exact_five',
        'glob_star_txt_sorted_three',
        'get_itemproperty_object_vs_scalar',
        'missing_prop_fqid_ioexception'
    )
    foreach ($k in $keys) { Write-Output ($k + '=true') }
} finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
param_sets_and_name_meta=true
single_length_int64_scalar=true
single_string_props_match=true
multi_name_positional_types=true
reversed_name_order_follows=true
path_bracket_reads_wrong_file=true
literalpath_bracket_exact_five=true
glob_star_txt_sorted_three=true
get_itemproperty_object_vs_scalar=true
missing_prop_fqid_ioexception=true
```

![Get-ItemPropertyValue 取值：LiteralPath 与错误边界 终端实测输出截图](/images/ps-get-itempropertyvalue-name-literalpath-output.png)

basic 第一行 `param_sets_and_name_meta=true` 核对了命令元数据的硬事实：`Get-ItemPropertyValue` 恰好有 2 个参数集，名字拼接为 `Path,LiteralPath`；同时排除通用参数 `CommonParameters` 与可选通用参数 `OptionalCommonParameters`（实测内容为 `WhatIf,Confirm,UseTransaction`）后，自有参数顺序拼接精确为 `Path,LiteralPath,Name,Filter,Include,Exclude,Credential`（若只排除通用参数还会多出一个遗留事务参数 `UseTransaction`，共 8 个——这也解释了不同资料里参数个数差一个的原因）。`Name` 的参数类型全名是 `System.String[]`；参数集内 `Path` 的 `IsMandatory` 为 `False`、`LiteralPath` 为 `True`、`Name` 在两个参数集中均为 `True`。接下来两行展示单属性裸标量：`single_length_int64_scalar=true` 确认 `Length` 返回值精确为 `3` 且 `.GetType().FullName` 是 `System.Int64`（64 位整数，不是 `Int32`）、包成 `@()` 计数为 1；`single_string_props_match=true` 确认 `Extension` 返回 `.txt`（类型 `System.String`）、`BaseName` 返回 `normal`，而传小写属性名 `'length'` 同样返回 `3`（属性查找不区分大小写）。

多属性取值完全是一个「按请求位置排列的裸值序列」模型，而不是键值字典。`multi_name_positional_types=true` 对 `-Name Length,Extension` 外包 `@()` 后断言：元素个数精确为 `2`，按请求顺序先用竖线拼接得到的字符串精确为 `3|.txt`，各元素 `.GetType().Name` 逗号拼接精确为 `Int64,String`（第 0 项是整数、第 1 项是字符串的异构数组）。`reversed_name_order_follows=true` 进一步把 `-Name` 顺序颠倒成 `Extension,Length` 后，拼接结果立刻变成 `.txt|3`；同时传 `Length,Length` 返回两个 `3`（拼接 `3|3`、计数 2），证明输出严格按 `-Name` 数组中的每一个条目依序生成，不去重也不按固定属性表顺序重排。工程上如果你按下标 `$m[0]`、`$m[1]` 取值，`-Name` 列表顺序和取值下标就必须严格绑定，调换参数顺序会静默换值。

本篇最招牌的方括号陷阱由三行连续对照坐实。测试目录同时放有字面名为 `a[1].txt` 的 5 字节文件和名为 `a1.txt` 的 7 字节文件。`path_bracket_reads_wrong_file=true` 用 `-Path` 传入 `a[1].txt` 路径字符串并设 `-ErrorAction Stop`，结果返回数量 `Count` 为 `1` 且 `Length` 是 **`7`**——没有任何报错或警告！原因是 `-Path` 把字符串当通配模式解析，`[1]` 在通配语法里表示「匹配集合中的单个字符 `1`」，于是它命中了字面文件 `a1.txt`。而 `literalpath_bracket_exact_five=true` 改用 `-LiteralPath` 指向同一个字符串路径，拿到 `Count` 为 `1`、`Length` 精确为 `5`（原文件真实字节数）。随后 `glob_star_txt_sorted_three=true` 展示真正想用的通配 `*.txt`：返回 `Count` 为 `3`，数值 `Sort-Object` 后用竖线拼接精确为 `3|5|7`（显式排序消除了文件系统枚举顺序差异）。

与 `Get-ItemProperty` 的区别和第一类错误由最后两行确认。`get_itemproperty_object_vs_scalar=true` 验证同一文件上 `Get-ItemProperty` 返回对象 `.GetType().Name` 为 `FileInfo`、其 `PSObject.Properties['PSPath']` 非空且 `.Length` 等于 3；而 `Get-ItemPropertyValue` 返回的 `Int64` 裸标量上 `PSObject.Properties['PSPath']` 为 `$null`——返回的确实是不带提供程序附加属性的纯属性值。`missing_prop_fqid_ioexception=true` 则检查文件存在但 `-Name` 写了一个不存在的属性名 `dt_no_such_prop_zz999` 时的精确错误身份：FQID 首段 `($_.FullyQualifiedErrorId -split ',')[0]` 是 **`System.IO.IOException`**（不是很多人猜的 `PropertyNotFound`），异常短类名 `$_.Exception.GetType().Name` 是 `IOException`，`CategoryInfo.Category` 字符串为 `NotSpecified`。记住这组固定标识，你就能在不碰本地化消息文本的前提下精准识别属性名错误。

## 常见报错与排查对照

Get-ItemPropertyValue 的报错既有参数绑定阶段的异常，也有提供程序执行阶段的终止或非终止错误，FQID 首段与异常类各不相同。下表汇总 7 类高频故障现象、触发机理与可落地的处理方法，方便直接放进巡检脚本的错误分支参考。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| AmbiguousParameterSet（ParameterBindingException） | 同一次调用同时显式传了 -Path 和 -LiteralPath，二者分属互斥参数集 | 二选一：确定具体文件路径用 -LiteralPath，需要通配批量匹配才用 -Path |
| MissingMandatoryParameter（ParameterBindingException） | 照搬 Get-ItemProperty 习惯省略了必填的 -Name 参数 | 显式补上 -Name 指定要读取的属性名；想看全部属性对象改用 Get-ItemProperty |
| System.IO.IOException（IOException）属性不存在 | 目标文件存在但 -Name 写错、写了通配符模式或目标项是目录没有该属性 | 核对属性名拼写且不要用通配符；目录长度统计改用子项路径或 .NET 方法 |
| PathNotFound（ItemNotFoundException）路径不存在 | -LiteralPath 指向的字面路径在文件系统中不存在（-ErrorAction Stop 下） | 检查路径来源与拼写，确认文件是否已移动或删除，批处理可降级为跳过该项 |
| 方括号路径用 -Path 读到别的值或返回空数组且不报错 | -Path 把 [1] 等方括号当通配字符集：有匹配文件时读错项，无匹配时静默返回 0 项 | 所有确定路径一律改用 -LiteralPath，或在必须通配前用转义消除方括号特殊含义 |
| -ErrorAction SilentlyContinue 依然中断语句进入 catch | 属性名不存在属于终止错误（ThrowTerminatingError），不受非终止错误抑制参数约束 | 把调用包进 try/catch 并在 catch 里按 FQID 或异常类型处理，不要指望 SilentlyContinue 拦截 |
| 错误变量计数比预期少，或跨轮读到上一次的旧错误 | -ErrorVariable 变量名不带 + 前缀时每次命令覆盖变量内容 | 单轮独立统计每次使用新变量或先初始化；确需跨轮累加用 -ErrorVariable +errs 并在循环前初始化数组 |

## 终止性差异、ErrorVariable 与静默空结果

进阶脚本针对参数绑定互斥、必填参数缺失、两类「找不到」错误的终止性差异、方括号通配零匹配静默返回空、`-Name` 通配符与多属性部分失败、`-ErrorVariable` 的覆盖与 `+` 追加语义，以及 `-Include`/`-Exclude` 和目录路径行为做了十组精确断言。

```powershell
$ErrorActionPreference = 'Stop'

function Invoke-Check {
    param([scriptblock]$Action)
    try {
        return [bool](& $Action)
    } catch {
        return $false
    }
}

function Get-FqidHead {
    param($ErrRecord)
    return ($ErrRecord.FullyQualifiedErrorId -split ',')[0]
}

$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('gipv_' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp -Force | Out-Null
try {
    $fNormal = Join-Path $tmp 'normal.txt'
    $fBracket = Join-Path $tmp 'a[1].txt'
    $fWild = Join-Path $tmp 'a1.txt'
    [System.IO.File]::WriteAllText($fNormal, 'abc', [System.Text.Encoding]::ASCII)
    [System.IO.File]::WriteAllText($fBracket, '12345', [System.Text.Encoding]::ASCII)
    [System.IO.File]::WriteAllText($fWild, '1234567', [System.Text.Encoding]::ASCII)
    $subOnly = Join-Path $tmp 'onlybracket'
    New-Item -ItemType Directory -Path $subOnly -Force | Out-Null
    $fOnlyBracket = Join-Path $subOnly 'b[2].txt'
    [System.IO.File]::WriteAllText($fOnlyBracket, 'xy', [System.Text.Encoding]::ASCII)
    $b01 = Invoke-Check {
        $fqid = ''
        $etype = ''
        try {
            Get-ItemPropertyValue -Path $fNormal -LiteralPath $fNormal -Name Length -ErrorAction Stop | Out-Null
        } catch {
            $fqid = Get-FqidHead $_
            $etype = $_.Exception.GetType().Name
        }
        ($fqid -eq 'AmbiguousParameterSet') -and ($etype -eq 'ParameterBindingException')
    }
    $b02 = Invoke-Check {
        $fqid = ''
        $etype = ''
        try {
            Get-ItemPropertyValue -LiteralPath $fNormal -ErrorAction Stop | Out-Null
        } catch {
            $fqid = Get-FqidHead $_
            $etype = $_.Exception.GetType().Name
        }
        ($fqid -eq 'MissingMandatoryParameter') -and ($etype -eq 'ParameterBindingException')
    }
    $b03 = Invoke-Check {
        $fqid = ''
        $etype = ''
        $cat = ''
        try {
            Get-ItemPropertyValue -LiteralPath (Join-Path $tmp 'nope_missing_zz.txt') -Name Length -ErrorAction Stop | Out-Null
        } catch {
            $fqid = Get-FqidHead $_
            $etype = $_.Exception.GetType().Name
            $cat = $_.CategoryInfo.Category.ToString()
        }
        ($fqid -eq 'PathNotFound') -and ($etype -eq 'ItemNotFoundException') -and ($cat -eq 'ObjectNotFound')
    }
    $b04 = Invoke-Check {
        $wildRes = @(Get-ItemPropertyValue -Path $fOnlyBracket -Name Length -ErrorAction Stop)
        $litRes = @(Get-ItemPropertyValue -LiteralPath $fOnlyBracket -Name Length -ErrorAction Stop)
        ($wildRes.Count -eq 0) -and ($litRes.Count -eq 1) -and ($litRes[0] -eq 2)
    }
    $b05 = Invoke-Check {
        $caughtFqid = ''
        $afterCatchRan = $false
        try {
            Get-ItemPropertyValue -LiteralPath $fNormal -Name dt_missing_prop_zz -ErrorAction SilentlyContinue | Out-Null
            $afterCatchRan = $true
        } catch {
            $caughtFqid = Get-FqidHead $_
        }
        ($caughtFqid -eq 'System.IO.IOException') -and ($afterCatchRan -eq $false)
    }
    $b06 = Invoke-Check {
        $fqid = ''
        $etype = ''
        try {
            Get-ItemPropertyValue -LiteralPath $fNormal -Name 'Len*' -ErrorAction Stop | Out-Null
        } catch {
            $fqid = Get-FqidHead $_
            $etype = $_.Exception.GetType().Name
        }
        ($fqid -eq 'System.IO.IOException') -and ($etype -eq 'IOException')
    }
    $b07 = Invoke-Check {
        $missing = Join-Path $tmp 'nope_for_silently.txt'
        $res = @(Get-ItemPropertyValue -LiteralPath $missing -Name Length -ErrorAction SilentlyContinue -ErrorVariable silEv)
        $evCnt = @($silEv).Count
        $evFqid = ''
        if ($evCnt -ge 1) { $evFqid = Get-FqidHead @($silEv)[0] }
        ($res.Count -eq 0) -and ($evCnt -eq 1) -and ($evFqid -eq 'PathNotFound')
    }
    $b08 = Invoke-Check {
        $m1 = Join-Path $tmp 'miss_a1.txt'
        $m2 = Join-Path $tmp 'miss_a2.txt'
        $ePlain = $null
        Get-ItemPropertyValue -LiteralPath $m1 -Name Length -ErrorAction SilentlyContinue -ErrorVariable ePlain | Out-Null
        $c1 = @($ePlain).Count
        Get-ItemPropertyValue -LiteralPath $m2 -Name Length -ErrorAction SilentlyContinue -ErrorVariable ePlain | Out-Null
        $c2 = @($ePlain).Count
        $ePlus = @()
        Get-ItemPropertyValue -LiteralPath $m1 -Name Length -ErrorAction SilentlyContinue -ErrorVariable +ePlus | Out-Null
        $c3 = @($ePlus).Count
        Get-ItemPropertyValue -LiteralPath $m2 -Name Length -ErrorAction SilentlyContinue -ErrorVariable +ePlus | Out-Null
        $c4 = @($ePlus).Count
        ($c1 -eq 1) -and ($c2 -eq 1) -and ($c3 -eq 1) -and ($c4 -eq 2)
    }
    $b09 = Invoke-Check {
        $inc = @(Get-ItemPropertyValue -Path (Join-Path $tmp '*.txt') -Name Length -Include 'normal*' -ErrorAction Stop)
        $exc = @(Get-ItemPropertyValue -Path (Join-Path $tmp '*.txt') -Name Length -Exclude 'a*' -ErrorAction Stop)
        ($inc.Count -eq 3) -and (($inc | Sort-Object) -join '|') -eq '3|5|7' -and
        ($exc.Count -eq 3) -and (($exc | Sort-Object) -join '|') -eq '3|5|7'
    }
    $b10 = Invoke-Check {
        $dirFqid = ''
        $mixFqid = ''
        try { Get-ItemPropertyValue -Path $tmp -Name Length -ErrorAction Stop | Out-Null } catch { $dirFqid = Get-FqidHead $_ }
        try { Get-ItemPropertyValue -LiteralPath $fNormal -Name Length,dt_missing_zz -ErrorAction Stop | Out-Null } catch { $mixFqid = Get-FqidHead $_ }
        ($dirFqid -eq 'System.IO.IOException') -and ($mixFqid -eq 'System.IO.IOException')
    }

    $flags = @($b01, $b02, $b03, $b04, $b05, $b06, $b07, $b08, $b09, $b10)
    if (@($flags | Where-Object { $_ -ne $true }).Count -ne 0) { exit 1 }
    $keys = @(
        'both_path_sets_ambiguous_error',
        'missing_name_mandatory_error',
        'missing_path_pathnotfound_error',
        'bracket_wildcard_zero_match_silent',
        'missing_prop_silently_still_throws',
        'name_wildcard_not_supported_throws',
        'missing_path_silently_errorvariable',
        'errorvariable_plain_overwrites_plus_appends',
        'include_exclude_not_item_filter',
        'directory_path_length_ioerror'
    )
    foreach ($k in $keys) { Write-Output ($k + '=true') }
} finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
both_path_sets_ambiguous_error=true
missing_name_mandatory_error=true
missing_path_pathnotfound_error=true
bracket_wildcard_zero_match_silent=true
missing_prop_silently_still_throws=true
name_wildcard_not_supported_throws=true
missing_path_silently_errorvariable=true
errorvariable_plain_overwrites_plus_appends=true
include_exclude_not_item_filter=true
directory_path_length_ioerror=true
```

前四项覆盖参数绑定层与「通配零匹配」这一最隐蔽的静默坑。`both_path_sets_ambiguous_error=true` 实测同时传 `-Path` 和 `-LiteralPath`（哪怕指向同一个真实文件）会在参数绑定阶段抛出 `ParameterBindingException`，其 FQID 首段精确为 **`AmbiguousParameterSet`**（注意不是参数集解析失败猜测的 `ParameterSetCannotBeResolved`）。`missing_name_mandatory_error=true` 确认省略 `-Name` 时抛出的同样是 `ParameterBindingException`，但 FQID 首段为 **`MissingMandatoryParameter`**——用 FQID 首段就能把「用户忘了传必填参数」和「参数集冲突」精确分开。`missing_path_pathnotfound_error=true` 在 `-ErrorAction Stop` 下请求不存在的文件路径，抓到 FQID 首段 **`PathNotFound`**、异常短名 **`ItemNotFoundException`**，且 `CategoryInfo.Category` 为 `ObjectNotFound`（对照属性不存在的 `NotSpecified`，又多了一层可程序化判别的维度）。`bracket_wildcard_zero_match_silent=true` 则补上 `-Path` 方括号陷阱的另一半证据：在只放有 `b[2].txt`（2 字节）而没有 `b2.txt` 的隔离子目录里，用 `-Path` 传该路径并设 `-ErrorAction Stop`，结果**不抛任何错误**，返回数组计数精确为 **`0`**；同一字面路径用 `-LiteralPath` 立即返回 `Count = 1` 且值为 `2`。也就是说 `-Path` 对方括号路径的失败方式是「静默给错答案」或「静默给空答案」，完全不按普通路径不存在的直觉报错。

接下来三项是纠正社区直觉最严重的三处实测结论。先看 `missing_prop_silently_still_throws=true`：脚本外层包 `try/catch`，内层执行 `Get-ItemPropertyValue -LiteralPath $fNormal -Name dt_missing_prop_zz -ErrorAction SilentlyContinue`，结果依然跳进了 `catch` 分支（语句正常继续标记 `$afterCatchRan` 保持 `$false`），捕获到的 FQID 首段仍是 `System.IO.IOException`。这证明属性名不存在是 cmdlet 内部通过终止错误通道抛出的 `IOException`，`-ErrorAction SilentlyContinue` 只能抑制**非终止错误**，根本拦不住它——不写 `try/catch` 裸跑甚至会让整个 `.ps1` 以非零码退出并往 stderr 写错误块。`name_wildcard_not_supported_throws=true` 验证 `-Name` 不支持通配符展开：传 `'Len*'` 不会匹配到 `Length`，而是把 `Len*` 当成字面属性名去查找，失败并抛出 `System.IO.IOException` 加 `IOException`。与之形成鲜明对比的是 `-Name` 不区分大小写（basic 中 `'length'` 正常返回 3），总结起来就是「`-Name` 字面精确匹配、通配无效、大小写不敏感」。

再看与路径错误配套的批量收集机制和 `-ErrorVariable` 的真实赋值语义。`missing_path_silently_errorvariable=true` 对不存在的路径执行 `Get-ItemPropertyValue ... -ErrorAction SilentlyContinue -ErrorVariable silEv`：调用**不抛异常**直接正常走完后续代码，返回结果 `@($res).Count` 为 `0`，变量 `$silEv` 中收集到的错误记录数 `@($silEv).Count` 精确为 `1`，且这条错误记录的 FQID 首段正是 `PathNotFound`——非终止错误被安静地存进了指定变量而没有打断脚本，也没有往 stderr 打印任何内容。而 `errorvariable_plain_overwrites_plus_appends=true` 直接在同一个作用域内连调两次不存在路径并读取同一个变量计数：用普通变量名 `ePlain` 时第一次计数为 `1`、第二次计数**仍是 `1`**（第二次调用把上一次的数组整个覆盖掉了）；改用带 `+` 前缀的 `-ErrorVariable +ePlus` 时两次计数依次为 `1` 和 `2`（正确追加）。这纠正了「`-ErrorVariable` 默认自动累加」的常见说法：在 PS 5.1 中 PowerShell 的可选变量参数（`ErrorVariable`、`WarningVariable`、`OutVariable` 等）遵循同一规则——默认按本次调用结果赋值覆盖，只有变量名前显式加 `+` 才进入追加模式。写批量循环时要么每次迭代用独立局部变量，要么初始化好数组后统一使用 `+` 前缀。

最后两项解释参数过滤和目录路径的边界行为。`include_exclude_not_item_filter=true` 对 `-Path .../*.txt` 分别加 `-Include 'normal*'` 和 `-Exclude 'a*'` 读取 `Length`，两者返回的元素个数都仍是 **`3`**、数值排序后拼接仍都是 `3|5|7`——`-Include` 和 `-Exclude` 在这类叶子文件通配路径上没有筛掉任何文件项（PowerShell 的 `Get-Item` 系提供程序方法对非容器项调用时经常忽略 Include/Exclude），它们当然也绝不是用来过滤属性名的。如果你确实需要按文件名筛选，可靠做法是先 `Get-ChildItem` 或 `Where-Object` 筛出具体路径，再逐条用 `-LiteralPath` 读取属性。`directory_path_length_ioerror=true` 验证了两件事：把 `-Path` 直接指向目录本身（如 `$tmp` 而不是 `$tmp\*`）并请求 `-Name Length` 会抛出 `System.IO.IOException`，因为 cmdlet 对解析到的目录项本身取值，而目录项对象没有 `Length` 属性；同理 `-Name Length,dt_missing_zz` 在一个多属性请求里混进一个不存在的属性名时，整个调用也以 `System.IO.IOException` 失败，而不是把有效的 `Length` 作为部分结果返回。

## 注意事项与适用边界

- 确定文件路径一律优先 -LiteralPath；-Path 会把方括号当通配符，既可能静默读出别的文件属性值，也可能零匹配静默返回空数组。
- catch 中区分错误用 FullyQualifiedErrorId 首段或 Exception.GetType().Name，不要匹配随系统语言本地化的 .Message 文本。
- 控制精确字节长度用 [System.IO.File]::WriteAllText 写 ASCII；多属性或多文件批量结果先 Sort-Object 数值排序再拼接输出。
- 属性不存在是终止错误，-ErrorAction SilentlyContinue 拦不住它；路径不存在才是非终止错误，配 -ErrorVariable 变量不带加号每次覆盖。

