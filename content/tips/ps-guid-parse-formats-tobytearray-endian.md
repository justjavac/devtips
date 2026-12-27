---
title: PowerShell 5.1 Guid 解析、五种格式与 ToByteArray 字节序及异常包装实测
slug: ps-guid-parse-formats-tobytearray-endian
summary: 实测 Guid 五种格式、ParseExact、TryParse 引用绑定与小端字节序。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-09-28'
publishedAt: '2026-09-28'
tags:
- powershell
- guid
- dotnet
- endianness
- windows
---

PowerShell 5.1 里的 `System.Guid` 是值类型结构体，但静态方法经由 PowerShell 方法绑定器调用时，异常包装、`null` 参数转换和 `[ref]` 引用绑定都会叠加一层 PowerShell 特有行为，与本机 .NET 反射调用并不相同。

五种标准格式 `'N'`、`'D'`、`'B'`、`'P'`、`'X'` 的长度分别为 32、36、38、38 和 68，默认 `ToString()` 等价于 `'D'`，而且无论格式字母写大写 `'N'` 还是小写 `'n'`，输出的十六进制字母本身都是小写，想要大写必须另调 `.ToUpper()`。`Parse` 对五种格式、首尾空白甚至制表换行都很宽容，`ParseExact` 则只认指定的格式骨架。

字节序是 `Guid` 最容易产生跨语言偏差的部分：`ToByteArray()` 返回的 16 字节里前 3 个字段（4 字节、2 字节、2 字节）按小端排列，最后 8 字节按原顺序排列；把 RFC 网络大端字节数组原样塞进 `Guid(byte[])` 构造器会得到完全不同的字符串。同时 PowerShell 5.1 只暴露无参的 `ToByteArray()`，调用带布尔参数的重载会报 `MethodException`。

## 操作与核心参数

下面这段核心示例使用固定常量 GUID `00112233-4455-6677-8899-aabbccddeeff`（避免随机生成造成的不可复现），在纯内存中依次打印五种格式化输出与长度、大小写行为、`Parse` 与 `ParseExact` 的差异、PS 绑定器与反射调用下空参数的异常类型差异、`TryParse` 配合 `[ref]` 的成败重置行为、前 8 字节小端与 RFC 大端的差异以及 PS 5.1 的重载情况。

代码为纯 ASCII 且输出纯 ASCII，保存为 `.ps1` 后用 Windows PowerShell 5.1 直接执行（所有预期异常都在 try/catch 内转成类型名字符串，不写错误流）：

```powershell
$ErrorActionPreference = 'Stop'

function Inner-Name([scriptblock]$sb) {
    try {
        $null = & $sb
        return 'NO_ERROR'
    } catch {
        if ($null -ne $_.Exception.InnerException) {
            return $_.Exception.InnerException.GetType().FullName
        }
        return $_.Exception.GetType().FullName
    }
}

function Outer-Name([scriptblock]$sb) {
    try {
        $null = & $sb
        return 'NO_ERROR'
    } catch {
        return $_.Exception.GetType().FullName
    }
}

$s = '00112233-4455-6677-8899-aabbccddeeff'
$g = [guid]::Parse($s)
foreach ($fmt in @('N', 'D', 'B', 'P', 'X')) {
    $v = $g.ToString($fmt)
    Write-Output ("ToString(" + $fmt + ") len=" + $v.Length + " value=" + $v)
}
$lowN = $g.ToString('N')
$upN = $lowN.ToUpperInvariant()
Write-Output ("default ToString is D = " + ($g.ToString() -ceq $g.ToString('D')))
Write-Output ("ToString('N') lowercase hex = " + ($lowN -ceq $lowN.ToLowerInvariant()))
Write-Output ("ToString('N').ToUpperInvariant() = " + $upN)

$gX = [guid]::Parse($g.ToString('X'))
$gB = [guid]::Parse($g.ToString('B'))
Write-Output ("Parse accepts X and B same as D = " + (($gX -eq $g) -and ($gB -eq $g)))
Write-Output ("ParseExact N on D string inner ex = " + (Inner-Name { [guid]::ParseExact($s, 'N') }))
Write-Output ("Parse bad string outer ex = " + (Outer-Name { [guid]::Parse('bad') }) + " inner ex = " + (Inner-Name { [guid]::Parse('bad') }))
Write-Output ("Parse null via PS binder inner ex = " + (Inner-Name { [guid]::Parse($null) }))
$mi = [guid].GetMethod('Parse', [type[]]@([string]))
Write-Output ("Parse null via MethodInfo Invoke inner ex = " + (Inner-Name { $null = $mi.Invoke($null, @($null)) }))

$x = [guid]::Empty
$rOk = [guid]::TryParse($s, [ref]$x)
Write-Output ("TryParse valid ref Guid -> ret=" + $rOk + " out=" + $x.ToString())
$rBad = [guid]::TryParse('bad', [ref]$x)
Write-Output ("TryParse bad after valid resets out -> ret=" + $rBad + " out=" + $x.ToString())
Write-Output ("TryParse with null ref inner ex = " + (Inner-Name { $v = $null; $null = [guid]::TryParse('00112233-4455-6677-8899-aabbccddeeff', [ref]$v) }))

$b0 = [guid]::new([byte[]](0..15))
Write-Output ("Guid(byte[] 0..15).ToString() = " + $b0.ToString())
$rtBytes = $b0.ToByteArray()
Write-Output ("ToByteArray roundtrip 0..15 = " + (($rtBytes -join ',') -eq '0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15'))
$gb = $g.ToByteArray()
Write-Output ("g.ToByteArray() hex = " + (($gb | ForEach-Object { $_.ToString('x2') }) -join ' '))
$net = [byte[]]@(0,17,34,51,68,85,102,119,136,153,170,187,204,221,238,255)
Write-Output ("RFC big-endian bytes direct into Guid ctor = " + [guid]::new($net).ToString())
$le = [byte[]]@($net[3],$net[2],$net[1],$net[0], $net[5],$net[4], $net[7],$net[6], $net[8],$net[9],$net[10],$net[11],$net[12],$net[13],$net[14],$net[15])
Write-Output ("After swapping first 8 bytes into LE fields = " + [guid]::new($le).ToString() + " equal=" + ([guid]::new($le) -eq $g))

$tbCount = @([guid].GetMethods() | Where-Object { $_.Name -eq 'ToByteArray' }).Count
Write-Output ("PS 5.1 ToByteArray overload count = " + $tbCount)
Write-Output ("ToByteArray(true) outer ex = " + (Outer-Name { $null = $g.ToByteArray($true) }))
Write-Output ("ctor byte[15] inner ex = " + (Inner-Name { $null = [guid]::new([byte[]](0..14)) }))
$eqRes = ($g -eq [guid]::Parse($s.ToUpperInvariant()))
Write-Output ("-eq on same Guid value = " + $eqRes + " type=" + $eqRes.GetType().FullName)
Write-Output ("Guid.Empty = " + [guid]::Empty.ToString())
```

| 使用与避坑建议 | PS 5.1 实测行为与返回值 | 使用与避坑建议 |
|---|---|---|
| ToString 五种格式字母 | N 为 32 字符、D 为 36 字符、B 与 P 各 38 字符、X 为 68 字符；默认输出 D 格式小写 | 格式字母大小写不改变 hex 字母大小写；要大写需再调 ToUpper 方法 |
| Guid.Parse 静态解析 | 接受 N/D/B/P/X、全大写 hex、首尾空格与制表换行；$null 经绑定器变空串后报 FormatException | 外层异常总是 MethodInvocationException；需精确捕获时读取 InnerException 类型 |
| Guid.ParseExact 严格解析 | 按指定格式字母校验结构，hex 字母本身不区分大小写；格式字母写错报 FormatException | 只要求一种固定结构时用 ParseExact 加明确格式字母，别靠目测长度判断 |
| Guid.TryParse 与 TryParseExact | 第二或第三参数用 [ref] 传已初始化为 Guid 的变量；失败返回 False 并把变量置为 Guid.Empty | 不要传值为 $null 或整数的变量给 [ref]，否则抛 PSInvalidCastException |
| Guid(byte[]) 构造器 | 要求恰好 16 字节；前 4、2、2 字节小端解释，最后 8 字节顺序解释；长度错报 ArgumentException | 从网络大端字节建 Guid 前先交换 0..3 和 4..5 以及 6..7 对应位置的字节 |
| ToByteArray 与 Empty | PS 5.1 仅有零参数 ToByteArray() 重载；Guid.Empty 的字符串全零且 16 字节之和为 0 | 不要照搬新版 .NET 的 ToByteArray(true) 写法；比较 Guid 用 -eq 或 Equals 均可 |

## 跨语言协议对接时排查「格式差不多但 Guid 值不同」

在 Windows 运维与开发脚本里，GUID 经常以文本出现在注册表路径、COM 组件标识、数据库唯一键或跨语言协议报文中。很多脚本作者写 `[guid]$s` 或 `[guid]::Parse($s)` 觉得只要能转出来就行，直到遇到三种典型故障：一是接口要求纯 32 位无连字符大写 hex（`'N'` 格式大写版），而代码直接输出默认带连字符的小写 `'D'`；二是 C# 或 .NET 代码里 `Guid.TryParse(input, out var g)` 搬到 PowerShell 5.1 后报 `MethodInvocationException` 或 `PSInvalidCastException`；三是把网络字节序（RFC 4122 / RFC 9562 大端）的 16 字节直接交给 `[guid]::new($bytes)`，生成的 GUID 字符串与对端记录的看起来「长得很像但前 3 段数字顺序乱了」。

先看解析与格式化的精确边界。对常量 `'00112233-4455-6677-8899-aabbccddeeff'` 调 `ToString('N')` 得到 32 字符全小写串，`'B'` 包花括号长 38，`'P'` 包圆括号长 38，`'X'` 则是带 `0x` 前缀的复杂初始化器文本 `'{0x00112233,0x4455,0x6677,{0x88,0x99,0xaa,0xbb,0xcc,0xdd,0xee,0xff}}'`，长度足足 68 字符。`Parse` 对这五种文本、全大写 hex、首尾空格与制表符都能解析成同一个值；`ParseExact` 虽然对输入 hex 字母大小写同样宽容（`'n'` 配大写 hex 也通过），但严格要求文本结构符合指定格式字母，把 `'D'` 格式串交给 `'N'` 就会抛内层 `System.FormatException`。另外实测 `ParseExact` 对首尾单个空格的容忍与 `Parse` 类似，不要指望它替代所有字符级清洗。

异常包装是最容易被误判的一点。在 PowerShell 5.1 直接写 `[guid]::Parse('not-a-guid')`，外层 `$_.Exception.GetType().FullName` 是 `System.Management.Automation.MethodInvocationException`，内层 `InnerException` 才是 `System.FormatException`。更意外的是直接写 `[guid]::Parse($null)`：因为 PowerShell 的方法绑定器把 `$null` 转成了空字符串 `''` 传给 `[string]` 形参，所以内层依然抛 `FormatException`；只有用反射 `$mi.Invoke($null, @($null))` 传入真正的 `null` 对象时，内层才会变成 `System.ArgumentNullException`。做错误分类统计时只读外层类型或只看 `FormatException` 的本地化中文消息，都会踩坑（本机 .NET 异常消息是中文本地化文本，跨语言环境不可靠，断言类型全名最稳）。

字节序转换的实战规律很简单：先用 `ToByteArray()` 拿到小端字段布局的字节数组，如果要发往遵循 RFC 大端约定的网络接口，就把下标按 3、2、1、0、5、4、7、6 再原序接 8 到 15 的顺序重排，最后 8 个字节永远不动；反向接收时做同样的一次交换即可（这个交换自身是可逆对合）。最后用 `[guid]` 结构体做相等比较时，`-eq` 返回的是真正的 `[bool]` 值相等结果，对大小写不同的等价文本解析出的两个 Guid 用 `-eq` 或 `.Equals` 比较都是 True。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'

$script:order = New-Object System.Collections.Generic.List[string]
$script:results = @{}

function Add-Check {
    param([string]$Name, [scriptblock]$Body)
    try {
        $res = @(& $Body)
        $ok = ($res.Count -eq 1 -and [bool]$res[0])
    } catch {
        $ok = $false
    }
    $script:order.Add($Name)
    $script:results[$Name] = $ok
}

function Get-InnerFullName([scriptblock]$sb) {
    try {
        $null = & $sb
        return 'NO_ERROR'
    } catch {
        if ($null -ne $_.Exception.InnerException) {
            return $_.Exception.InnerException.GetType().FullName
        }
        return $_.Exception.GetType().FullName
    }
}

function Get-OuterFullName([scriptblock]$sb) {
    try {
        $null = & $sb
        return 'NO_ERROR'
    } catch {
        return $_.Exception.GetType().FullName
    }
}

Add-Check 'five_standard_format_strings_exact_values_and_lengths' {
    $g = [guid]::Parse('00112233-4455-6677-8899-aabbccddeeff')
    $n = $g.ToString('N')
    $d = $g.ToString('D')
    $b = $g.ToString('B')
    $p = $g.ToString('P')
    $x = $g.ToString('X')
    return ($n -ceq '00112233445566778899aabbccddeeff' -and $n.Length -eq 32 -and $d -ceq '00112233-4455-6677-8899-aabbccddeeff' -and $d.Length -eq 36 -and $b -ceq '{00112233-4455-6677-8899-aabbccddeeff}' -and $b.Length -eq 38 -and $p -ceq '(00112233-4455-6677-8899-aabbccddeeff)' -and $p.Length -eq 38 -and $x -ceq '{0x00112233,0x4455,0x6677,{0x88,0x99,0xaa,0xbb,0xcc,0xdd,0xee,0xff}}' -and $x.Length -eq 68)
}

Add-Check 'tostring_default_lowercase_and_uppercase_and_format_case_insensitive' {
    $g = [guid]::Parse('00112233-4455-6677-8899-aabbccddeeff')
    $d0 = $g.ToString()
    $dn = $g.ToString($null)
    $de = $g.ToString('')
    $lowN = $g.ToString('n')
    $lowX = $g.ToString('x')
    $upN = $g.ToString('N').ToUpper()
    return ($d0 -ceq '00112233-4455-6677-8899-aabbccddeeff' -and $dn -ceq $d0 -and $de -ceq $d0 -and $lowN -ceq $g.ToString('N') -and $lowX -ceq $g.ToString('X') -and $upN -ceq '00112233445566778899AABBCCDDEEFF' -and $g.ToString('D') -ceq $g.ToString('D').ToLowerInvariant())
}

Add-Check 'parse_accepts_n_d_b_p_x_and_surrounding_whitespace_to_same_value' {
    $s = '00112233-4455-6677-8899-aabbccddeeff'
    $g = [guid]::Parse($s)
    $cand = @(
        $g.ToString('N'),
        $g.ToString('D'),
        $g.ToString('B'),
        $g.ToString('P'),
        $g.ToString('X'),
        ('  ' + $s + '  '),
        ([string][char]9 + $s + [string][char]10),
        $s.ToUpperInvariant()
    )
    $allOk = $true
    foreach ($item in $cand) {
        $parsed = [guid]::Parse($item)
        if (-not ($parsed -eq $g)) { $allOk = $false }
    }
    return ($allOk -and $g.GetType().FullName -eq 'System.Guid' -and $g.GetType().IsValueType)
}

Add-Check 'parseexact_strict_format_enforcement_n_rejects_hyphens_and_bad_fmt' {
    $s = '00112233-4455-6677-8899-aabbccddeeff'
    $okD = [guid]::ParseExact($s, 'D')
    $okUp = [guid]::ParseExact('00112233445566778899AABBCCDDEEFF', 'n')
    $eN = Get-InnerFullName { [guid]::ParseExact($s, 'N') }
    $eZ = Get-InnerFullName { [guid]::ParseExact($s, 'Z') }
    $eDD = Get-InnerFullName { [guid]::ParseExact($s, 'DD') }
    $eNull = Get-InnerFullName { [guid]::ParseExact($s, $null) }
    return ($okD.ToString() -ceq $s -and $okUp.ToString('N') -ceq '00112233445566778899aabbccddeeff' -and $eN -eq 'System.FormatException' -and $eZ -eq 'System.FormatException' -and $eDD -eq 'System.FormatException' -and $eNull -eq 'System.FormatException')
}

Add-Check 'parse_error_exception_wrapping_and_null_ps_binder_vs_reflection' {
    $s = '00112233-4455-6677-8899-aabbccddeeff'
    $outerBad = Get-OuterFullName { [guid]::Parse('not-a-guid') }
    $innerBad = Get-InnerFullName { [guid]::Parse('not-a-guid') }
    $innerNullPs = Get-InnerFullName { [guid]::Parse($null) }
    $innerEmpty = Get-InnerFullName { [guid]::Parse('') }
    $m = [guid].GetMethod('Parse', [type[]]@([string]))
    $innerNullRefl = Get-InnerFullName { $null = $m.Invoke($null, @($null)) }
    $innerToStrZ = Get-InnerFullName { $null = ([guid]::Parse($s)).ToString('Z') }
    return ($outerBad -eq 'System.Management.Automation.MethodInvocationException' -and $innerBad -eq 'System.FormatException' -and $innerNullPs -eq 'System.FormatException' -and $innerEmpty -eq 'System.FormatException' -and $innerNullRefl -eq 'System.ArgumentNullException' -and $innerToStrZ -eq 'System.FormatException')
}

Add-Check 'tryparse_ref_requires_guid_compatible_value_and_resets_on_failure' {
    $s = '00112233-4455-6677-8899-aabbccddeeff'
    $x = [guid]::Parse('ffffffff-ffff-ffff-ffff-ffffffffffff')
    $rFail = [guid]::TryParse('bad', [ref]$x)
    [guid]$y = [guid]::Empty
    $rOk = [guid]::TryParse($s, [ref]$y)
    $eNull = Get-InnerFullName { $v = $null; $null = [guid]::TryParse('00112233-4455-6677-8899-aabbccddeeff', [ref]$v) }
    $eInt = Get-InnerFullName { $v = 0; $null = [guid]::TryParse('00112233-4455-6677-8899-aabbccddeeff', [ref]$v) }
    $eStr = Get-InnerFullName { $v = 'hello'; $null = [guid]::TryParse('00112233-4455-6677-8899-aabbccddeeff', [ref]$v) }
    $psInv = 'System.Management.Automation.PSInvalidCastException'
    return (($rFail -eq $false) -and $x.ToString() -ceq '00000000-0000-0000-0000-000000000000' -and ($rOk -eq $true) -and $y.ToString() -ceq $s -and $eNull -eq $psInv -and $eInt -eq $psInv -and $eStr -eq $psInv)
}

Add-Check 'tryparseexact_ref_behavior_valid_mismatch_and_uppercase_hex' {
    $s = '00112233-4455-6677-8899-aabbccddeeff'
    $x = [guid]::Empty
    $r1 = [guid]::TryParseExact($s, 'D', [ref]$x)
    $s1 = $x.ToString()
    $r2 = [guid]::TryParseExact($s, 'N', [ref]$x)
    $s2 = $x.ToString()
    $r3 = [guid]::TryParseExact('00112233445566778899AABBCCDDEEFF', 'n', [ref]$x)
    $r4 = [guid]::TryParseExact($s, 'B', [ref]$x)
    return (($r1 -eq $true) -and $s1 -ceq $s -and ($r2 -eq $false) -and $s2 -ceq '00000000-0000-0000-0000-000000000000' -and ($r3 -eq $true) -and ($r4 -eq $false))
}

Add-Check 'guid_ctor_from_bytes_0_to_15_little_endian_fields_and_roundtrip' {
    $bytes = [byte[]](0..15)
    $g = [guid]::new($bytes)
    $back = $g.ToByteArray()
    return ($g.ToString() -ceq '03020100-0504-0706-0809-0a0b0c0d0e0f' -and $back.Length -eq 16 -and ($back -join ',') -eq '0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15')
}

Add-Check 'tobytearray_first_three_fields_little_endian_vs_rfc_network_big_endian' {
    $s = '00112233-4455-6677-8899-aabbccddeeff'
    $g = [guid]::Parse($s)
    $b = $g.ToByteArray()
    $hex = ($b | ForEach-Object { $_.ToString('x2') }) -join ' '
    $net = [byte[]]@(0,17,34,51,68,85,102,119,136,153,170,187,204,221,238,255)
    $wrongGuid = [guid]::new($net)
    $le = [byte[]]@($net[3],$net[2],$net[1],$net[0], $net[5],$net[4], $net[7],$net[6], $net[8],$net[9],$net[10],$net[11],$net[12],$net[13],$net[14],$net[15])
    $rightGuid = [guid]::new($le)
    return ($hex -ceq '33 22 11 00 55 44 77 66 88 99 aa bb cc dd ee ff' -and $wrongGuid.ToString() -ceq '33221100-5544-7766-8899-aabbccddeeff' -and (-not ($wrongGuid -eq $g)) -and ($rightGuid -eq $g))
}

Add-Check 'byte_array_ctor_invalid_lengths_and_tobytearray_no_bool_overload_ps51' {
    $g = [guid]::Parse('00112233-4455-6677-8899-aabbccddeeff')
    $e15 = Get-InnerFullName { $null = [guid]::new([byte[]](0..14)) }
    $e17 = Get-InnerFullName { $null = [guid]::new([byte[]](0..16)) }
    $eNullB = Get-InnerFullName { $null = [guid]::new([byte[]]$null) }
    $countOverload = @([guid].GetMethods() | Where-Object { $_.Name -eq 'ToByteArray' }).Count
    $eBoolArgOuter = Get-OuterFullName { $null = $g.ToByteArray($true) }
    return ($e15 -eq 'System.ArgumentException' -and $e17 -eq 'System.ArgumentException' -and $eNullB -eq 'System.ArgumentNullException' -and $countOverload -eq 1 -and $eBoolArgOuter -eq 'System.Management.Automation.MethodException')
}

if ($script:order.Count -ne 10) { throw "Expected 10 checks, got $($script:order.Count)" }
foreach ($k in $script:order) {
    $v = if ($script:results[$k]) { 'true' } else { 'false' }
    Write-Output "$k=$v"
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
five_standard_format_strings_exact_values_and_lengths=true
tostring_default_lowercase_and_uppercase_and_format_case_insensitive=true
parse_accepts_n_d_b_p_x_and_surrounding_whitespace_to_same_value=true
parseexact_strict_format_enforcement_n_rejects_hyphens_and_bad_fmt=true
parse_error_exception_wrapping_and_null_ps_binder_vs_reflection=true
tryparse_ref_requires_guid_compatible_value_and_resets_on_failure=true
tryparseexact_ref_behavior_valid_mismatch_and_uppercase_hex=true
guid_ctor_from_bytes_0_to_15_little_endian_fields_and_roundtrip=true
tobytearray_first_three_fields_little_endian_vs_rfc_network_big_endian=true
byte_array_ctor_invalid_lengths_and_tobytearray_no_bool_overload_ps51=true
```

![PowerShell 5.1 Guid 解析、五种格式与 ToByteArray 字节序及异常包装实测 终端实测输出截图](/images/ps-guid-parse-formats-tobytearray-endian-output.png)

基础脚本使用 $ErrorActionPreference = 'Stop' 和 `Add-Check` 模式，每个检查块只返回一个布尔值，10 项输出全部 true。下面解释每项验证到的实测细节：

- 五种格式与大小写规则：`five_standard_format_strings_exact_values_and_lengths` 精确核对常量 GUID 的 `'N'`（32 字符无分隔小写）、`'D'`（36 字符带 4 个连字符）、`'B'`（38 字符花括号）、`'P'`（38 字符圆括号）、`'X'`（68 字符带 `0x` 与嵌套花括号）五个字符串及其长度。`tostring_default_lowercase_and_uppercase_and_format_case_insensitive` 确认无参 `ToString()`、传空字符串和传 `$null` 格式都回落到 `'D'` 格式，`'n'` 与 `'N'`、`'x'` 与 `'X'` 输出完全一样（都是小写 hex），只有 `.ToUpper()` 才产出全大写十六进制串。
- `Parse` 的宽容范围与 `ParseExact` 的严格格式：`parse_accepts_n_d_b_p_x_and_surrounding_whitespace_to_same_value` 把 `'N'`、`'D'`、`'B'`、`'P'`、`'X'` 五种文本、首尾各两个空格的文本、首尾带 tab 与换行的文本以及全大写文本共 8 种输入传给 `Parse`，全部解析成 `-eq` 相等且类型精确为 `System.Guid`（`IsValueType` 为 True）的值。`parseexact_strict_format_enforcement_n_rejects_hyphens_and_bad_fmt` 则验证 `ParseExact` 用 `'N'` 拒绝带连字符文本（内层 `FormatException`），而 `'n'` 格式配大写 hex 可以通过；非法格式字母 `'Z'`、双字符 `'DD'` 以及经 PS 绑定器传 `$null` 格式串也全部抛内层 `FormatException`。
- 异常包装层级：`parse_error_exception_wrapping_and_null_ps_binder_vs_reflection` 区分了同一异常在不同调用方式下的外层与内层类型——直接 `Parse` 报错外层一律为 `System.Management.Automation.MethodInvocationException`、内层为 `System.FormatException`；`Parse($null)` 因绑定器把 `$null` 变空串也是内层 `FormatException`，而用 `GetMethod('Parse')` 反射 `Invoke` 传 `@($null)` 时内层变为 `System.ArgumentNullException`；给 `ToString('Z')` 传未知格式字符同样内层抛 `FormatException`。
- `TryParse` 的 `[ref]` 前置条件：`tryparse_ref_requires_guid_compatible_value_and_resets_on_failure` 验证 `[ref]` 变量初始值若已是 Guid（如 `[guid]::Empty`）或类型化 `[guid]` 变量则调用成功；若变量是 `$null`、整数 `0` 或不可转字符串 `'hello'`，PS 无法把现有值作为 Guid 输出参数绑定，统一抛内层 `System.Management.Automation.PSInvalidCastException`（外层仍是 `MethodInvocationException`）。一旦传入合法格式错误的字符串（如 `'bad'`），`TryParse` 返回 `$false` 并把原本非空的输出变量重置为 `Guid.Empty`。
- `TryParseExact` 与字节序核心结论：`tryparseexact_ref_behavior_valid_mismatch_and_uppercase_hex` 验证 `TryParseExact` 在格式不匹配（D 串传 N、D 串传 B）时返回 `$false` 且把输出变量写成全零 GUID，格式匹配时返回 `$true` 并写入正确值。`guid_ctor_from_bytes_0_to_15_little_endian_fields_and_roundtrip` 用 `0..15` 十六个字节直接证明字节序——构造出的字符串是 `03020100-0504-0706-0809-0a0b0c0d0e0f`（前 3 组逆序、后两组顺序），而 `ToByteArray()` 又精确还原 `0` 到 `15`。`tobytearray_first_three_fields_little_endian_vs_rfc_network_big_endian` 打印常量 GUID 的字节 hex 为 `33 22 11 00 55 44 77 66 ...`，把 RFC 大端字节 `00 11 22 33 ...` 直接入构造器得到错误的 `33221100-5544-7766-...`，交换前 8 字节后才与原 GUID 相等。
- 字节数组长度与重载缺失：`byte_array_ctor_invalid_lengths_and_tobytearray_no_bool_overload_ps51` 验证构造器对 15 字节和 17 字节数组抛内层 `ArgumentException`、对 `$null` 字节数组抛内层 `ArgumentNullException`；同时反射枚举确认 PS 5.1 只有一个 `ToByteArray()` 方法（0 个参数），传 `$true` 调重载时抛出外层 `System.Management.Automation.MethodException`。

## 常见报错与排查对照

PowerShell 5.1 调 .NET 静态方法抛错时，绝大多数都会在外面包一层 `MethodInvocationException`，因此只看 `$_.Exception.Message` 可能看到的是英文或中文通用包装提示；下表统一给出外层类型、内层真实异常类型以及对应的可靠处理姿势。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `Parse` 抛 `FormatException`（内层） | 输入长度非 32/36/38/68 结构、连字符位置错、含非 hex 字母、双层花括号，或经 PS 绑定器传了 `$null` | 先用 `TryParse` 预检避免异常；需要区分空引用时改用反射或在传入前显式判断空值 |
| `TryParse` 的 `[ref]` 报 `PSInvalidCastException` | 传给 `[ref]$var` 的变量当前是 `$null`、整数或无法转成 Guid 的字符串，绑定器无法写出 Guid 类型结果 | 调用前先写 $g = [guid]::Empty 或类型化声明，再执行 TryParse 并传入 `[ref]` 变量 |
| `ParseExact` 拒绝合法的 `'D'` 格式串 | 给 `ParseExact` 的第二个参数传成了 `'N'` 或 `'B'` 等与输入结构不一致的格式字母 | 核对来源字符串实际格式（有无花括号、圆括号、连字符）再传对应字母；不确定格式就用 Parse |
| `ToByteArray($true)` 报 `MethodException` | PowerShell 5.1 的 .NET Framework 4.x 没有带 bigEndian 布尔参数的 `ToByteArray` 重载 | 只调无参 `ToByteArray()` 拿到小端字节，需要大端时手动交换前 4、次 2、次 2 字节内部顺序 |
| 字节数组构造出的 Guid 字符串前段乱序 | 直接把 RFC 网络大端字节喂给 `Guid(byte[])`，而构造器按小端读取前 3 个字段 | 构造前将字节下标重排为 3,2,1,0,5,4,7,6,8,9,10,11,12,13,14,15；反向导出时做同样的重排 |
| `ToString` 输出小写 hex 但下游要大写 | 误以为 `'N'` 大写格式字母会输出大写十六进制字母，实测 `'N'` 与 `'n'` 都只输出小写 hex | 格式化后链式调用 `.ToUpperInvariant()`（或 `.ToUpper()`）显式转换大小写 |

## 进阶实测：Guid 值相等语义、拷贝隔离与 X 格式结构剖析

进阶脚本在纯内存中深入结构体语义：`-eq`、`.Equals`、`-lt`、`.CompareTo` 与 `.GetHashCode` 的表现，`[guid]` 字符串类型转换与五种 `ParseExact` 的往返交叉拒绝，`Guid(byte[])` 与 `ToByteArray()` 的数组拷贝隔离（不共享可变缓冲区），`TryParse` 对五种格式的接受面，以及 X 格式内部标点数量统计。

还有一个很实用的 PowerShell 语言层细节会在 X 格式上暴露：`.Split('0x')` 在 PS 5.1 中走的不是字符串分隔符重载，而是把参数转成 `char[]` 按 `'0'` 和 `'x'` 两个单字符分别切分，结果段数完全不同于直觉，下面用真实计数钉死它。

```powershell
$ErrorActionPreference = 'Stop'

$script:order = New-Object System.Collections.Generic.List[string]
$script:results = @{}

function Add-Check {
    param([string]$Name, [scriptblock]$Body)
    try {
        $res = @(& $Body)
        $ok = ($res.Count -eq 1 -and [bool]$res[0])
    } catch {
        $ok = $false
    }
    $script:order.Add($Name)
    $script:results[$Name] = $ok
}

function Get-InnerFullName([scriptblock]$sb) {
    try {
        $null = & $sb
        return 'NO_ERROR'
    } catch {
        if ($null -ne $_.Exception.InnerException) {
            return $_.Exception.InnerException.GetType().FullName
        }
        return $_.Exception.GetType().FullName
    }
}

Add-Check 'guid_value_equality_eq_ne_equals_compareto_gethashcode_and_string_coercion' {
    $s = '00112233-4455-6677-8899-aabbccddeeff'
    $g = [guid]::Parse($s)
    $g2 = [guid]::Parse($s.ToUpperInvariant())
    $eq1 = ($g -eq $g2)
    $eqType = ($eq1 -is [bool])
    $eqStr1 = ($g -eq $s)
    $eqStr2 = ($s -eq $g)
    return ($eq1 -and $eqType -and (-not ($g -eq [guid]::Empty)) -and ($g -ne [guid]::Empty) -and $g.Equals($g2) -and (-not $g.Equals($null)) -and ($g.CompareTo($g2) -eq 0) -and ($g.GetHashCode() -eq $g2.GetHashCode()) -and $eqStr1 -and $eqStr2)
}

Add-Check 'guid_comparison_lt_gt_sort_order_deterministic_on_fixed_vectors' {
    $a = [guid]'00000000-0000-0000-0000-000000000001'
    $b = [guid]'00000000-0000-0000-0000-000000000002'
    $c = [guid]'ffffffff-ffff-ffff-ffff-ffffffffffff'
    $sorted = @($c, $b, $a | Sort-Object | ForEach-Object { $_.ToString('N') }) -join ';'
    return (($a -lt $b) -and ($b -gt $a) -and ($b -lt $c) -and ($c -gt $b) -and $sorted -ceq '00000000000000000000000000000001;00000000000000000000000000000002;ffffffffffffffffffffffffffffffff')
}

Add-Check 'guid_empty_constant_zero_fields_bytes_and_all_formats' {
    $e = [guid]::Empty
    $n = $e.ToString('N')
    $x = $e.ToString('X')
    $sum = ($e.ToByteArray() | Measure-Object -Sum).Sum
    return ($e.ToString() -ceq '00000000-0000-0000-0000-000000000000' -and $e.ToString().Length -eq 36 -and $sum -eq 0 -and $e.ToByteArray().Length -eq 16 -and $n -ceq '00000000000000000000000000000000' -and $n.Length -eq 32 -and $x -ceq '{0x00000000,0x0000,0x0000,{0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00}}' -and ($e -eq [guid]::Parse('00000000-0000-0000-0000-000000000000')))
}

Add-Check 'guid_string_cast_and_parseexact_all_five_formats_roundtrip_and_cross_reject' {
    $s = '00112233-4455-6677-8899-aabbccddeeff'
    $g = [guid]$s
    $g2 = [System.Guid]'00112233-4455-6677-8899-aabbccddeeff'
    $fmts = @('N', 'D', 'B', 'P', 'X')
    $rt = $true
    foreach ($f in $fmts) {
        $p = [guid]::ParseExact($g.ToString($f), $f)
        if (-not ($p -eq $g)) { $rt = $false }
    }
    $e1 = Get-InnerFullName { [guid]::ParseExact($g.ToString('N'), 'D') }
    $e2 = Get-InnerFullName { [guid]::ParseExact($g.ToString('B'), 'N') }
    $e3 = Get-InnerFullName { [guid]::ParseExact($g.ToString('X'), 'B') }
    return (($g -eq $g2) -and ($g.GetType() -eq [guid]) -and $rt -and $e1 -eq 'System.FormatException' -and $e2 -eq 'System.FormatException' -and $e3 -eq 'System.FormatException')
}

Add-Check 'manual_byte_reorder_maps_guid_bytes_to_rfc_network_order_exactly' {
    $g = [guid]'00112233-4455-6677-8899-aabbccddeeff'
    $b = $g.ToByteArray()
    $net = [byte[]]@($b[3],$b[2],$b[1],$b[0], $b[5],$b[4], $b[7],$b[6], $b[8],$b[9],$b[10],$b[11],$b[12],$b[13],$b[14],$b[15])
    $expectedNet = [byte[]]@(0,17,34,51,68,85,102,119,136,153,170,187,204,221,238,255)
    $back = [byte[]]@($net[3],$net[2],$net[1],$net[0], $net[5],$net[4], $net[7],$net[6], $net[8],$net[9],$net[10],$net[11],$net[12],$net[13],$net[14],$net[15])
    return (($net -join ',') -eq ($expectedNet -join ',') -and ([guid]::new($back) -eq $g) -and (($b | ForEach-Object { $_.ToString('x2') }) -join '') -ceq '33221100554477668899aabbccddeeff')
}

Add-Check 'guid_bytes_ctor_and_tobytearray_copy_isolation_not_shared_buffer' {
    $src = [byte[]](0..15)
    $g = [guid]::new($src)
    $before = $g.ToString()
    $src[0] = 255
    $src[3] = 255
    $afterMutateSrc = $g.ToString()
    $outArr = $g.ToByteArray()
    $outArr[1] = 99
    $afterMutateOut = $g.ToString()
    return ($before -ceq '03020100-0504-0706-0809-0a0b0c0d0e0f' -and $afterMutateSrc -ceq $before -and $afterMutateOut -ceq $before)
}

Add-Check 'tryparse_accepts_all_parse_formats_while_tryparseexact_enforces_one' {
    $g = [guid]'00112233-4455-6677-8899-aabbccddeeff'
    $okCount = 0
    foreach ($fmt in @('N', 'D', 'B', 'P', 'X')) {
        [guid]$dst = [guid]::Empty
        $r = [guid]::TryParse($g.ToString($fmt), [ref]$dst)
        if ($r -and ($dst -eq $g)) { $okCount++ }
    }
    [guid]$dst2 = [guid]::Empty
    $exactB = [guid]::TryParseExact($g.ToString('B'), 'B', [ref]$dst2)
    $exactPOnB = [guid]::TryParseExact($g.ToString('B'), 'P', [ref]$dst2)
    return ($okCount -eq 5 -and $exactB -and (-not $exactPOnB))
}

Add-Check 'guid_static_method_overload_counts_and_type_metadata_ps51' {
    $cParse = @([guid].GetMethods() | Where-Object { $_.Name -eq 'Parse' }).Count
    $cParseExact = @([guid].GetMethods() | Where-Object { $_.Name -eq 'ParseExact' }).Count
    $cTryParse = @([guid].GetMethods() | Where-Object { $_.Name -eq 'TryParse' }).Count
    $cTryParseExact = @([guid].GetMethods() | Where-Object { $_.Name -eq 'TryParseExact' }).Count
    return ($cParse -eq 1 -and $cParseExact -eq 1 -and $cTryParse -eq 1 -and $cTryParseExact -eq 1 -and [guid].FullName -eq 'System.Guid' -and [guid].IsValueType -and [guid].IsPublic)
}

Add-Check 'parse_and_tryparse_reject_corrupted_hyphens_hex_and_double_braces' {
    $s = '00112233-4455-6677-8899-aabbccddeeff'
    $bad = @(
        '001122334-455-6677-8899-aabbccddeeff',
        '00112233-4455-6677-8899-aabbccddee',
        ($s + '0'),
        '00112233-4455-6677-8899-aabbccddegf',
        ('{' + $s),
        ('{' + '{' + $s + '}' + '}')
    )
    $ok = $true
    foreach ($item in $bad) {
        $inner = Get-InnerFullName { [guid]::Parse($item) }
        $t = [guid]::Empty
        $tr = [guid]::TryParse($item, [ref]$t)
        if (-not ($inner -eq 'System.FormatException' -and (-not $tr) -and ($t -eq [guid]::Empty))) { $ok = $false }
    }
    return ($ok -and ($bad.Count -eq 6))
}

Add-Check 'x_format_group_structure_counts_commas_hex_prefixes_and_braces' {
    $x = ([guid]'00112233-4455-6677-8899-aabbccddeeff').ToString('X')
    $commaParts = $x.Split(',')
    $charSplitParts = $x.Split('0x')
    $hexParts = $x.Split([string[]]@('0x'), [StringSplitOptions]::None)
    $innerOpen = $x.IndexOf('{0x88')
    return ($x.Length -eq 68 -and $commaParts.Count -eq 11 -and $charSplitParts.Count -eq 25 -and $hexParts.Count -eq 12 -and $x.StartsWith('{0x00112233,') -and $x.EndsWith(',0xee,0xff}}') -and $innerOpen -eq 26)
}

if ($script:order.Count -ne 10) { throw "Expected 10 checks, got $($script:order.Count)" }
foreach ($k in $script:order) {
    $v = if ($script:results[$k]) { 'true' } else { 'false' }
    Write-Output "$k=$v"
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
guid_value_equality_eq_ne_equals_compareto_gethashcode_and_string_coercion=true
guid_comparison_lt_gt_sort_order_deterministic_on_fixed_vectors=true
guid_empty_constant_zero_fields_bytes_and_all_formats=true
guid_string_cast_and_parseexact_all_five_formats_roundtrip_and_cross_reject=true
manual_byte_reorder_maps_guid_bytes_to_rfc_network_order_exactly=true
guid_bytes_ctor_and_tobytearray_copy_isolation_not_shared_buffer=true
tryparse_accepts_all_parse_formats_while_tryparseexact_enforces_one=true
guid_static_method_overload_counts_and_type_metadata_ps51=true
parse_and_tryparse_reject_corrupted_hyphens_hex_and_double_braces=true
x_format_group_structure_counts_commas_hex_prefixes_and_braces=true
```

进阶脚本 10 项检查全部返回 true，以下按输出键解释实测依据：

- 值相等与比较运算：`guid_value_equality_eq_ne_equals_compareto_gethashcode_and_string_coercion` 证明两个由大小写不同字符串解析出的 Guid 用 `-eq` 比较结果为 `$true` 且类型为 `System.Boolean`，`-ne`、`.Equals` 结果一致；`.Equals($null)` 直接返回 `$false` 不抛异常，`.CompareTo` 相等时返回整数 0，相等实例的 `GetHashCode()` 相同。另外 PowerShell 比较运算符会自动做类型转换，所以 `$g -eq $s`（Guid 对字符串）和 `$s -eq $g`（字符串对 Guid）在本机都返回 `$true`。`guid_comparison_lt_gt_sort_order_deterministic_on_fixed_vectors` 验证 `-lt`、`-gt` 在 `Guid` 上可用且 `Sort-Object` 对固定向量排序得到按数值字段排列的预期顺序。
- 空值常量与五种格式往返：`guid_empty_constant_zero_fields_bytes_and_all_formats` 验证 `Guid.Empty` 的默认字符串是 36 个字符的标准全零格式（36 长度）、`'N'` 为 32 个零字符、字节数组长度 16 且元素求和为 0，`'X'` 展开后各组全为 `0x00` 系列。`guid_string_cast_and_parseexact_all_five_formats_roundtrip_and_cross_reject` 确认 `[guid]$s`、`[System.Guid]'...'` 类型转换与 `[guid]::Parse` 结果等价，五种格式各自经 `ToString(fmt)` 再 `ParseExact(text, fmt)` 都能无损往返，而跨格式（N 文本配 D、B 文本配 N、X 文本配 B）调用 `ParseExact` 全部抛内层 `System.FormatException`。
- 字节重排可逆与拷贝隔离：`manual_byte_reorder_maps_guid_bytes_to_rfc_network_order_exactly` 把 `ToByteArray()` 的下标按 3,2,1,0、5,4、7,6 及 8..15 重排后得到字节序列 `0,17,34,51,68,85,102,119,136,153,170,187,204,221,238,255`（即 `00 11 22 33 ...` 的 RFC 大端顺序），再反向重排构造出的 Guid 与原值完全相等，原字节 hex 紧凑串也核对为 `33221100554477668899aabbccddeeff`。`guid_bytes_ctor_and_tobytearray_copy_isolation_not_shared_buffer` 做了真实的内存改写实验：构造 Guid 后把源字节数组第 0 和第 3 个元素改成 255，`Guid` 的字符串完全不变；把 `ToByteArray()` 返回数组的第 1 个元素改掉，`Guid` 本身也不变——说明构造器和导出方法都是按值拷贝字节，不共享外部可变缓冲区。
- `TryParse` 全格式接受与重载面：`tryparse_accepts_all_parse_formats_while_tryparseexact_enforces_one` 用 `TryParse` 依次解析同一 Guid 的 N、D、B、P、X 五种文本，5 次全部返回 True 且输出变量等于原 Guid；而 `TryParseExact` 对 `'B'` 格式串传 `'B'` 成功、传 `'P'` 失败。`guid_static_method_overload_counts_and_type_metadata_ps51` 用反射统计确认 PS 5.1（.NET Framework）中 `Parse`、`ParseExact`、`TryParse`、`TryParseExact` 四个静态方法各有且仅有 1 个公开重载（不存在 .NET 新版里的 `ReadOnlySpan` 重载），并验证 `Guid` 是公开值类型。
- 损坏输入批量拒绝与 X 格式计数：`parse_and_tryparse_reject_corrupted_hyphens_hex_and_double_braces` 对 6 个坏样本（连字符错位到第 10 位、少 1 位、多 1 位、末段混入字母 g、缺右花括号、双层花括号）逐一验证 `Parse` 全部抛内层 `FormatException`、`TryParse` 全部返回 False 且不向外抛异常，输出参数保持 `Guid.Empty`（非空初值被重置的语义已在基础脚本独立验证）。最后的 `x_format_group_structure_counts_commas_hex_prefixes_and_braces` 显示 X 字符串总长 68、按 `,` 切分为 11 段、`0x` 前缀共出现 11 次（用字符串数组分隔符重载切出 12 段），内层 `{0x88` 起始下标恰为 26；而直接写 `$x.Split('0x')` 因 PowerShell 把字符串参数转成字符数组走按单字符切分的重载，会切出 25 段——写脚本拆分这类字符串时务必显式使用 `[string[]]` 分隔符重载。

## 注意事项与适用边界

- 本文重载计数、`ToByteArray` 无参限制及 `Parse($null)` 经绑定器转空串报 `FormatException` 的结论特指 Windows PowerShell 5.1（.NET Framework 4.x）；PowerShell 7 新增了 Span 与 bigEndian 重载，迁移到新版前需重新探测重载列表。
- 捕获 `Guid` 解析异常时不要比对 `.Exception.Message` 全文——本机中文系统下是本地化消息，换英文环境就会变化；可靠做法是检查外层与内层 `GetType().FullName`（如 `MethodInvocationException` 与 `System.FormatException`）。
- `Guid.ToByteArray()` 的小端布局是 .NET `Guid` 结构体的历史约定而非通用网络字节序标准；只有前 16 字节按 4/2/2/8 切分并交换前 8 字节内部的顺序后才符合 RFC 大端序列化。如果直接拿 `Guid(byte[])` 接收网络字节流，末 8 字节不变而前 3 段 hex 会被颠倒，肉眼粗看很容易漏检。
- 本文聚焦固定 GUID 的解析、格式化、比较与字节转换，刻意不涉及批量随机生成；若只需要生成新 GUID 或大批量性能压测，应使用专门的随机生成方案而非循环调用 `Parse` 制造已有常量，同时注意把长期持有的大数组及时释放以免脚本内存膨胀。
