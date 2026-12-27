---
title: PowerShell BigInteger 大整数实测：十六进制补码负数陷阱、ToByteArray 符号字节、PS5.1 缺失 Factorial/LCM
  与可移植替代算法
slug: ps-biginteger-hex-twos-complement
summary: 实测 BigInteger 补码 hex 解析、字节序、PS5.1 缺失方法与大数运算替代。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-10-20'
publishedAt: '2026-10-20'
tags:
- powershell
- bigint
- biginteger
- 任意精度
- 进制转换
---

Windows PowerShell 5.1 原生内置 `[System.Numerics.BigInteger]`（类型加速符 `[bigint]` 就是它），可以零依赖做任意精度整数算术、`Pow` 幂、`ModPow` 模幂和 GCD 最大公约数计算。

但把现代 .NET 教程里的 BigInteger 代码直接搬到 PS 5.1 上跑会踩到几个版本鸿沟和编码坑：第一，用 `NumberStyles.HexNumber` 解析 `'FF'` 得到的不是 255 而是 **`-1`**（首十六进制位 `8`~`F` 被视为补码符号位，要正数得写 `'0FF'`）；第二，无参 `.ToByteArray()` 返回**小端序 + 带符号位填充字节**（`255` 会变成两字节 `255,0`），而新版文档里的两参数重载 `.ToByteArray(isUnsigned, isBigEndian)` 在 .NET Framework 里根本不存在；第三，网上常见的 `BigInteger::Factorial(...)` 阶乘和 `BigInteger::LeastCommonMultiple(...)` 最小公倍数静态方法**在 PS5.1 上都还没有**（调用直接报方法不存在）！另外用 `[ref]` 调 `TryParse` 时变量不预先声明为 BigInteger 类型会报重载解析失败。本文在 PS 5.1.26100 上把这些行为与可移植替代算法全部跑通并与 Python `math` 交叉核对。

## 操作与核心参数

核心代码演示 BigInteger 基本创建、HexNumber 解析的正负号边界、补零正数写法、无参 `ToByteArray` 的真实字节布局，以及手写循环阶乘与用 GCD 求最小公倍数的可移植写法：

```powershell
$biT = [System.Numerics.BigInteger]
$nsHex = [System.Globalization.NumberStyles]::HexNumber

Write-Output ("type of [bigint]1: " + ([bigint]1).GetType().FullName)

# HexNumber parse two's-complement sign bit rule
Write-Output ("Parse('FF', HexNumber) = " + $biT::Parse('FF', $nsHex).ToString())
Write-Output ("Parse('0FF', HexNumber) = " + $biT::Parse('0FF', $nsHex).ToString())
Write-Output ("Parse('80', HexNumber) = " + $biT::Parse('80', $nsHex).ToString())
Write-Output ("Parse('080', HexNumber) = " + $biT::Parse('080', $nsHex).ToString())

# Default ToByteArray: little-endian two's complement with sign byte
$b255 = $biT::new(255).ToByteArray()
$b256 = $biT::new(256).ToByteArray()
Write-Output ("255 bytes little-endian: " + ($b255 -join ',') + " count=" + $b255.Length)
Write-Output ("256 bytes little-endian: " + ($b256 -join ',') + " count=" + $b256.Length)

# Portable factorial loop (Factorial static method missing on .NET Framework)
$fact = $biT::One
for ($i = 2; $i -le 20; $i++) { $fact = $fact * $i }
Write-Output ("20! via loop = " + $fact.ToString())

# Portable LCM via GCD (LeastCommonMultiple static method missing)
$a = [System.Numerics.BigInteger]::new(12)
$b = [System.Numerics.BigInteger]::new(18)
$g = $biT::GreatestCommonDivisor($a, $b)
$lcm = $biT::Divide($biT::Abs($a * $b), $g)
Write-Output ("gcd(12,18)=" + $g.ToString() + " lcm via gcd=" + $lcm.ToString())

# BigInteger arithmetic keeps type and leaves original unchanged
$orig = $biT::new(100)
$next = $orig * 3 + 7
Write-Output ("orig stays " + $orig.ToString() + " next=" + $next.ToString() + " type=" + $next.GetType().FullName)
```

| PS 5.1（.NET Framework）实测结果 | 用法形式 | PS 5.1（.NET Framework）实测结果 |
|---|---|---|
| `[bigint]` 类型加速符 | 如 `[bigint]1` 或强制转换字符串/整数 | 就是 `System.Numerics.BigInteger` 类型；该类型在 PS5.1 默认可用（实测不手动 `Add-Type` 也能访问静态成员） |
| `BigInteger::Parse(hex, NumberStyles.HexNumber)` | 十六进制字符串解析 | 首 hex 位是 `8`~`F` 时按补码解释为**负数**（`'FF'` 得 `-1`、`'80'` 得 `-128`）；首 hex 位是 `0`~`7` 为正（`'7F'` 得 127）；想无符号正数在前补 `'0'`（`'0FF'` 得 255）；允许首尾空格 |
| `.ToByteArray()`（无参） | 导出二进制补码字节数组 | **小端序**（低位字节在前）且**带补码符号字节**：正数 `255` 为 `255,0`（末位补 `0` 防误读负数），负数 `-1` 为 `255`、`-129` 为 `127,255` |
| `.ToByteArray(isUnsigned, isBigEndian)`（两参数重载） | 现代 .NET 文档里的无符号大端导出 | 在 PS 5.1 的 .NET Framework 中**不存在此重载**，调用直接抛方法调用异常；需自行 `.Clone()` 后 `[array]::Reverse` 反转 |
| `Factorial` 静态方法 | 阶乘计算 | PS 5.1 **没有** `BigInteger::Factorial`（调用抛 MethodNotFound）；用手写 `$acc = $acc * $i` 循环可得到精确阶乘 |
| `LeastCommonMultiple` 静态方法 | 最小公倍数计算 | PS 5.1 **没有**此方法（反射 `GetMethod` 为 `$null`）；用公式 `Abs(a * b) / GreatestCommonDivisor(a, b)` 经静态 `Divide` 计算 |
| `TryParse(text, [ref]$out)` | 安全解析字符串不抛异常 | PowerShell 中 `$out` 必须先赋成 BigInteger 类型（如 `$out = [BigInteger]::Zero`），若赋 `$null` 未定型会导致 `[ref]` 重载绑定失败；解析失败返回 `$false` 且 `$out` 变为 `0` |
| 算术与位移运算符 `*`、`+`、`-shl`、`-shr` 及静态 `Divide`/`Remainder` | 直接运算与整除/取余 | 结果保持 `BigInteger` 类型（大整数移位不截断成 32 位）；不可变值语义（`$orig` 不变）；`Divide` **向零截断**（`-7/2 = -3`），`Remainder` 余数符号跟随被除数 |
| `Sort-Object`、`-eq`/`-lt`、`IsEven`/`IsPowerOfTwo`/`IsZero`/`.Sign` | 排序比较与属性判断 | `Sort-Object` 按数值大小排序（如 `3,20,100` 而非字符串字典序）；比较运算符返回标量 `[bool]`（与 BitArray 不同！） |

## 实测场景：安全读取外部传来的十六进制大整数（如序列号、模数值）并做精确幂/模幂运算

在处理大证书序列号、密码学模数或长编号时，经常拿到十六进制字符串。直接写 `BigInteger::Parse($hex, HexNumber)` 对首字符是 `8` 到 `F` 的字符串会得到负数——对于本来无符号的序列号或公钥模数来说这是典型 bug。通用的「无符号 hex 解析」稳妥写法是：先 `Trim()` 去掉首尾空白、去掉可选的 `0x` 前缀，然后**统一在前面补一个 `'0'` 字符**再传给 `HexNumber` 解析（如 `'0' + $cleanHex`，奇偶位无需手工补齐，`BigInteger` 解析器按位值处理十六进制位流，补一个 `0` 即可保证最高位落在 `0` 正数区）。下面完整基础脚本 10 项断言覆盖了 `[bigint]` 类型身份、补码正负解析与前导零规则、字节序与符号字节、两参数重载缺失、手动大端反转、GCD/整除/取余、LCM 替代公式、`Pow`/`ModPow`/乘移位运算、缺失 `Factorial` 与循环阶乘同 Python 精确对拍。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

$nsHex = [System.Globalization.NumberStyles]::HexNumber
$biT = [System.Numerics.BigInteger]

$b1a = (([bigint]1).GetType().FullName -eq 'System.Numerics.BigInteger')
$b1b = ($biT::One.ToString() -eq '1') -and ($biT::Zero.ToString() -eq '0') -and ($biT::MinusOne.ToString() -eq '-1')
$c1 = $b1a -and $b1b
Emit 'bigint_accelerator_is_system_numerics_biginteger_and_static_constants_bool' $c1

$pFF = $biT::Parse('FF', $nsHex).ToString()
$p80 = $biT::Parse('80', $nsHex).ToString()
$p7F = $biT::Parse('7F', $nsHex).ToString()
$p100 = $biT::Parse('100', $nsHex).ToString()
$c2 = ($pFF -eq '-1') -and ($p80 -eq '-128') -and ($p7F -eq '127') -and ($p100 -eq '256')
Emit 'hex_parse_high_bit_set_treated_as_twos_complement_negative_bool' $c2

$p0FF = $biT::Parse('0FF', $nsHex).ToString()
$p080 = $biT::Parse('080', $nsHex).ToString()
$c3 = ($p0FF -eq '255') -and ($p080 -eq '128')
Emit 'hex_parse_leading_zero_nibble_forces_positive_interpretation_bool' $c3

function Bytes-Join([byte[]]$arr) { return ($arr -join ',') }
$arr1 = ([bigint]1).ToByteArray()
$arrN1 = ([bigint]-1).ToByteArray()
$arr255 = ([bigint]255).ToByteArray()
$arr256 = ([bigint]256).ToByteArray()
$c4 = ((Bytes-Join $arr1) -eq '1') -and ($arr1.Length -eq 1) -and ((Bytes-Join $arrN1) -eq '255') -and ((Bytes-Join $arr255) -eq '255,0') -and ((Bytes-Join $arr256) -eq '0,1')
Emit 'default_tobytearray_little_endian_twos_complement_with_extra_sign_byte_bool' $c4

$biObj255 = [System.Numerics.BigInteger]::new(255)
$threwOverload = $false
try {
    $null = $biObj255.ToByteArray($true, $true)
} catch {
    $threwOverload = $true
}
$c5 = $threwOverload
Emit 'two_argument_unsigned_bigendian_tobytearray_overload_absent_in_ps51_bool' $c5

$be256 = $arr256.Clone()
[array]::Reverse($be256)
$be255 = $arr255.Clone()
[array]::Reverse($be255)
$c6 = ((Bytes-Join $be256) -eq '1,0') -and ((Bytes-Join $be255) -eq '0,255')
Emit 'manual_big_endian_reverse_keeps_positive_leading_zero_sign_byte_bool' $c6

$gcd = $biT::GreatestCommonDivisor(1071, 462)
$div72 = $biT::Divide(7, 2).ToString()
$rem72 = $biT::Remainder(7, 2).ToString()
$remN72 = $biT::Remainder(-7, 2).ToString()
$rem7N2 = $biT::Remainder(7, -2).ToString()
$c7 = ($gcd.ToString() -eq '21') -and ($div72 -eq '3') -and ($rem72 -eq '1') -and ($remN72 -eq '-1') -and ($rem7N2 -eq '1')
Emit 'gcd_and_divide_remainder_integer_results_remainder_sign_follows_dividend_bool' $c7

$lcm = $biT::Divide($biT::Abs(1071 * 462), $gcd)
$hasLcmStatic = ($null -ne $biT.GetMethod('LeastCommonMultiple'))
$c8 = ($lcm.ToString() -eq '23562') -and ($lcm.GetType().FullName -eq 'System.Numerics.BigInteger') -and (-not $hasLcmStatic)
Emit 'lcm_computed_via_gcd_formula_returns_biginteger_and_lcm_static_absent_bool' $c8

$p2_100 = $biT::Pow(2, 100).ToString()
$mp = $biT::ModPow(4, 13, 497).ToString()
$mul = ([System.Numerics.BigInteger]::new(7) * 6)
$shl = ([System.Numerics.BigInteger]::new(7) -shl 2)
$shr = ([System.Numerics.BigInteger]::new(1024) -shr 3)
$c9 = ($p2_100 -eq '1267650600228229401496703205376') -and ($mp -eq '445') -and ($mul.GetType().FullName -eq 'System.Numerics.BigInteger') -and ($mul.ToString() -eq '42') -and ($shl.ToString() -eq '28') -and ($shr.ToString() -eq '128') -and ($shr.GetType().FullName -eq 'System.Numerics.BigInteger')
Emit 'pow_modpow_mul_and_shift_operators_exact_values_and_keep_biginteger_type_bool' $c9

$fStaticMissing = $false
try { $null = $biT::Factorial(5) } catch { $fStaticMissing = $true }
$acc50 = $biT::One
for ($i = 2; $i -le 50; $i++) { $acc50 = $acc50 * $i }
$acc100 = $biT::One
for ($i = 2; $i -le 100; $i++) { $acc100 = $acc100 * $i }
$pyFact100 = ((& python -c "import math; print(math.factorial(100))") -join '').Trim()
$pyRc = $LASTEXITCODE
$c10 = $fStaticMissing -and ($acc50.ToString() -eq '30414093201713378043612608166064768844377641568960512000000000000') -and ($acc100.ToString().Length -eq 158) -and ($acc100.ToString() -eq $pyFact100) -and ($pyRc -eq 0) -and ($acc100.GetType().FullName -eq 'System.Numerics.BigInteger')
Emit 'static_factorial_absent_and_manual_loop_matches_python_math_factorial_exactly_bool' $c10
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
bigint_accelerator_is_system_numerics_biginteger_and_static_constants_bool=true
hex_parse_high_bit_set_treated_as_twos_complement_negative_bool=true
hex_parse_leading_zero_nibble_forces_positive_interpretation_bool=true
default_tobytearray_little_endian_twos_complement_with_extra_sign_byte_bool=true
two_argument_unsigned_bigendian_tobytearray_overload_absent_in_ps51_bool=true
manual_big_endian_reverse_keeps_positive_leading_zero_sign_byte_bool=true
gcd_and_divide_remainder_integer_results_remainder_sign_follows_dividend_bool=true
lcm_computed_via_gcd_formula_returns_biginteger_and_lcm_static_absent_bool=true
pow_modpow_mul_and_shift_operators_exact_values_and_keep_biginteger_type_bool=true
static_factorial_absent_and_manual_loop_matches_python_math_factorial_exactly_bool=true
```

![PowerShell BigInteger 大整数实测：十六进制补码负数陷阱、ToByteArray 符号字节、PS5.1 缺失 Factorial/LCM 与可移植替代算法 终端实测输出截图](/images/ps-biginteger-hex-twos-complement-output.png)

前三条把十六进制解析的「正负号」彻底讲清：`bigint_accelerator_is_system_numerics_biginteger_and_static_constants_bool=true` 确认 `[bigint]1` 的真实类型全名就是 `System.Numerics.BigInteger`，且静态常量 `Zero`、`One`、`MinusOne` 分别为 `0`、`1`、`-1`。`hex_parse_high_bit_set_treated_as_twos_complement_negative_bool=true` 给出关键实测对照：用 `HexNumber` 解析 `'FF'` 得 **`-1`**、解析 `'80'` 得 **`-128`**，而 `'7F'`（最高 hex 位 7 小于 8）得正数 `'127'`，`'100'`（首 hex 位 1）得正数 `'256'`——**最高有效 hex 位的数值是否 ≥ 8 决定了符号**！`hex_parse_leading_zero_nibble_forces_positive_interpretation_bool=true` 展示万能修正技巧：给 `'FF'` 和 `'80'` 前面加一个 `'0'` 变成 `'0FF'` 和 `'080'`，结果立刻变成正数 `'255'` 和 `'128'`，数值大小完全不变而符号位被强制清零。

第 4~6 行是二进制字节编码的三层细节：`default_tobytearray_little_endian_twos_complement_with_extra_sign_byte_bool=true` 列出无参 `ToByteArray()` 的真实字节：数值 `1` 是单字节 `[1]`，`-1` 是单字节补码 `[255]`，正数 `255` 却是**两字节 `255,0`**（低字节 `255` 在前，末尾多一个 `0` 字节作为正号标志，否则单字节 `255` 在补码里就是 `-1` 了），`256` 则是 `0,1`（低字节 0 在前、高字节 1 在后，典型小端序）。`two_argument_unsigned_bigendian_tobytearray_overload_absent_in_ps51_bool=true` 实测在现代 .NET 文档常见的 `.ToByteArray($true, $true)`（无符号 + 大端）重载在 PS 5.1 上**直接抛异常**——照抄 .NET 8 文档写代码到 PS 5.1 会挂。`manual_big_endian_reverse_keeps_positive_leading_zero_sign_byte_bool=true` 给出基础替代：把 `ToByteArray()` 结果反转数组（`[array]::Reverse`）得到大端字节序列——`256` 变成干净的 `'1,0'`，而 `255` 反转后是 `'0,255'`（正号零字节仍在最前面，如果协议要求无前导零的最短无符号字节，需再跳过开头的 `0` 字节，本文进阶脚本提供了现成函数）。

第 7~8 行是整数运算与 PS5.1 缺失方法替代：`gcd_and_divide_remainder_integer_results_remainder_sign_follows_dividend_bool`（对应键 `gcd_and_divide_remainder_integer_results_remainder_sign_follows_dividend_bool=true`）验证 `GreatestCommonDivisor(1071, 462)` 为 `21`；静态 `Divide(7, 2)` 返回整数 `'3'`（不是浮点 `3.5`）；`Remainder(7, 2)` 为 `1`，`Remainder(-7, 2)` 为 `-1`，而 `Remainder(7, -2)` 也是正 `1`——**余数正负号始终跟随被除数**，与除数正负无关。`lcm_computed_via_gcd_formula_returns_biginteger_and_lcm_static_absent_bool=true` 用反射确认 `LeastCommonMultiple` 方法不存在，再用公式 `Divide(Abs(a * b), gcd)` 求出的最小公倍数为 `'23562'`，且类型依然是 `BigInteger`。

第 9~10 行是幂运算和精确大数跨语言对拍：`pow_modpow_mul_and_shift_operators_exact_values_and_keep_biginteger_type_bool=true` 验证静态 `Pow(2, 100)` 精确等于 `'1267650600228229401496703205376'`，模幂 `ModPow(4, 13, 497)` 等于 `'445'`（经典数论算例 `4^13 mod 497`）；PowerShell 运算符 `*`、`-shl`、`-shr` 对 `BigInteger` 实例重载后结果也保持 `BigInteger` 类型（如 `7 * 6 = 42`、左移 `7 -shl 2 = 28`、右移 `1024 -shr 3 = 128`，不会像普通 32 位 int 那样溢出截断）。`static_factorial_absent_and_manual_loop_matches_python_math_factorial_exactly_bool=true` 实测静态 `Factorial` 调用直接抛错不存在，改用循环 `$acc = $acc * $i` 累乘后：`50!` 精确等于 65 位常数 `'30414093201713378043612608166064768844377641568960512000000000000'`，`100!` 长度 `158` 位，并且通过与 Python 子进程实时计算的 `math.factorial(100)` 字符串比较**逐字符完全一致**——跨语言任意精度算术结果零误差。

## 常见报错与排查对照

在 PowerShell 5.1 中写 BigInteger 代码时最常见的报错和算错原因如下：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 解析十六进制证书序列号 `'A1B2...'` 或大整数 `'FF'` 得到负数，去跟正序列号比对永远不等 | `NumberStyles.HexNumber` 按补码符号规则把首 hex 位 `8`~`F` 当负数 | 解析无符号 hex 字符串时在清理 `0x` 和空格后前置补一个 `'0'`（如 `Parse('0' + $hex, $nsHex)`） |
| 调用 `.ToByteArray($true, $true)` 报找不到匹配的重载/方法调用异常 | 两参数 `(isUnsigned, isBigEndian)` 是较新 .NET 的重载，PS 5.1 的 .NET Framework 只有无参版本 | 先用无参 `.ToByteArray()` 再克隆数组并 `[array]::Reverse` 反转成大端；如需无符号再去掉前导零字节 |
| 照抄新版 .NET 示例写 `[BigInteger]::Factorial(100)` 报 `MethodNotFound` 方法不存在 | `Factorial` 是后期加入 .NET 的静态方法，.NET Framework 4.x 未提供 | 用 `$acc = [BigInteger]::One` 起步从 2 到 n 循环 `$acc = $acc * $i` 精确计算（BigInteger 不会溢出） |
| 用 `$biT::TryParse($text, [ref]$out)` 且 `$out` 初始为 `$null` 时报找不到 TryParse 重载 | PowerShell 对 `[ref]` 参数做方法重载匹配时需要变量预先具有明确的 BigInteger 类型 | 先写 `$out = [System.Numerics.BigInteger]::Zero` 定型，再 `$ok = [BigInteger]::TryParse($text, [ref]$out)`；根据 `$ok` 布尔值判断是否解析成功 |
| 用 `Divide` 或 `%` 心算负数除法时把 `-7 / 2` 结果预期成 `-4`（Python 的地板除结果） | BigInteger 的 `Divide` 是向零截断除法（`-7/2` 得 `-3`），`Remainder` 余数符号跟被除数 | 业务若要求向负无穷地板除（floor division），当被除数与除数异号且余数非零时需额外把商减 1 调整 |
| 对大整数做位左移/右移时担心像 int 一样超 32 位溢出或结果变浮点数 | 实测对 `BigInteger` 实例用 `-shl`/`-shr` 返回的是 `BigInteger` 类型不丢位 | 用运算符时确保左操作数已是 `[bigint]` 或 `BigInteger` 实例（如 `[bigint]1 -shl 100` 先用 BigInteger 承载） |

## 进阶验证：正负 128 字节边界对称性、TryParse `[ref]` 定型、数值排序与静态比较、不可变值语义、Pow 大指数对拍与无符号 hex 往返函数

进阶部分把 BigInteger 在 PS5.1 中的边界字节编码和工程细节做完整闭环：实测 `-128`/`-129` 与 `127`/`128` 两组对称临界点的字节数组；展示 `TryParse` 成功与失败时 `[ref]` 变量的精确值；验证 `Sort-Object` 数值排序与标量布尔比较；`Log10` 浮点估算与 `IsPowerOfTwo`/`IsZero` 属性；负数 `Divide` 向零截断组合；证明 BigInteger 不可变值语义（实例无 `.Add` 方法、静态 `Add` 和 `+` 运算不改原值）；`Pow` 大指数与 Python 精确对拍加 `Compare`/`Max`/`Min` 静态工具；并给出一个可直接复用的正数转无前导零大端 hex 辅助函数完成编码往返闭环。

```powershell
$ErrorActionPreference = 'Stop'

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

function Bytes-Join([byte[]]$arr) { return ($arr -join ',') }

function ConvertTo-UnsignedHex([System.Numerics.BigInteger]$Value) {
    if ($Value.Sign -lt 0) { throw 'negative not supported in this helper' }
    $raw = $Value.ToByteArray()
    [array]::Reverse($raw)
    $start = 0
    while ($start -lt ($raw.Length - 1) -and $raw[$start] -eq 0) { $start++ }
    $sb = New-Object System.Text.StringBuilder
    for ($i = $start; $i -lt $raw.Length; $i++) { [void]$sb.Append($raw[$i].ToString('x2')) }
    return $sb.ToString()
}

$biT = [System.Numerics.BigInteger]

$m128 = $biT::new(-128).ToByteArray()
$m129 = $biT::new(-129).ToByteArray()
$m255 = $biT::new(-255).ToByteArray()
$m256 = $biT::new(-256).ToByteArray()
$c1 = ((Bytes-Join $m128) -eq '128') -and ($m128.Length -eq 1) -and ((Bytes-Join $m129) -eq '127,255') -and ($m129.Length -eq 2) -and ((Bytes-Join $m255) -eq '1,255') -and ((Bytes-Join $m256) -eq '0,255')
Emit 'negative_boundary_byte_arrays_mirror_twos_complement_little_endian_sign_rules_bool' $c1

$p127 = $biT::new(127).ToByteArray()
$p128 = $biT::new(128).ToByteArray()
$c2 = ((Bytes-Join $p127) -eq '127') -and ($p127.Length -eq 1) -and ((Bytes-Join $p128) -eq '128,0') -and ($p128.Length -eq 2)
Emit 'positive_127_one_byte_128_needs_extra_zero_sign_byte_bool' $c2

$outG = $biT::Zero
$okG = $biT::TryParse('123456789012345678901234567890', [ref]$outG)
$outB = $biT::Zero
$okB = $biT::TryParse('not-a-bigint', [ref]$outB)
$c3 = ($okG -eq $true) -and ($outG.ToString() -eq '123456789012345678901234567890') -and ($outG.GetType().FullName -eq 'System.Numerics.BigInteger') -and ($okB -eq $false) -and ($outB.ToString() -eq '0')
Emit 'tryparse_success_exact_bigint_and_invalid_input_false_zero_no_throw_bool' $c3

$sorted = @($biT::new(100), $biT::new(20), $biT::new(3)) | Sort-Object
$eqObj = ($biT::new(5) -eq $biT::new(5))
$ltObj = ($biT::new(3) -lt $biT::new(5))
$c4 = (($sorted -join ',') -eq '3,20,100') -and ($eqObj -is [bool]) -and ($eqObj -eq $true) -and ($ltObj -is [bool]) -and ($ltObj -eq $true)
Emit 'sort_object_orders_bigint_numerically_and_comparisons_return_scalar_bool_bool' $c4

$log10v = $biT::Log10($biT::Pow(10, 50))
$bi2pow64 = $biT::Pow(2, 64)
$zVal = $biT::Zero
$c5 = ([math]::Abs($log10v - 50.0) -lt 0.000001) -and ($bi2pow64.IsPowerOfTwo -eq $true) -and ($bi2pow64.IsZero -eq $false) -and ($zVal.IsZero -eq $true) -and ($zVal.IsPowerOfTwo -eq $false)
Emit 'log10_approx_is_power_of_two_and_is_zero_properties_bool' $c5

$dN72 = $biT::Divide(-7, 2).ToString()
$d7N2 = $biT::Divide(7, -2).ToString()
$dNN2 = $biT::Divide(-7, -2).ToString()
$c6 = ($dN72 -eq '-3') -and ($d7N2 -eq '-3') -and ($dNN2 -eq '3')
Emit 'divide_truncates_toward_zero_not_floor_for_negative_operands_bool' $c6

$orig = $biT::new(10)
$staticAdd = $biT::Add($orig, 5).ToString()
$opPlus = ($orig + 5).ToString()
$instAddWorked = $true
try { $null = $orig.Add(5) } catch { $instAddWorked = $false }
$c7 = ($staticAdd -eq '15') -and ($opPlus -eq '15') -and ($orig.ToString() -eq '10') -and ($orig.GetType().FullName -eq 'System.Numerics.BigInteger') -and (-not $instAddWorked)
Emit 'biginteger_immutable_value_semantics_static_add_and_operator_work_instance_add_absent_bool' $c7

$p2_200 = $biT::Pow(2, 200).ToString()
$p3_100 = $biT::Pow(3, 100).ToString()
$pyOut = @(& python -c "print(2**200); print(3**100)" | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
$pyRc = $LASTEXITCODE
$c8 = ($pyRc -eq 0) -and ($pyOut.Count -eq 2) -and ($p2_200 -eq $pyOut[0]) -and ($p3_100 -eq $pyOut[1]) -and ($p2_200.Length -eq 61) -and ($p3_100.Length -eq 48) -and ($biT::Compare(5, 7) -eq -1) -and ($biT::Max(3, 9).ToString() -eq '9') -and ($biT::Min(3, 9).ToString() -eq '3')
Emit 'pow_large_exponents_match_python_exactly_and_compare_max_min_static_helpers_bool' $c8

$hexIn = '1234ABCD'
$biHex = $biT::Parse('0' + $hexIn, [System.Globalization.NumberStyles]::HexNumber)
$rtHex = ConvertTo-UnsignedHex $biHex
$biFF = $biT::Parse('0FF', [System.Globalization.NumberStyles]::HexNumber)
$rtFF = ConvertTo-UnsignedHex $biFF
$c9 = ($rtHex -eq '1234abcd') -and ($rtFF -eq 'ff')
Emit 'positive_bigint_to_bytes_and_hex_unsigned_roundtrip_helper_exact_bool' $c9

$hexWs = $biT::Parse('  1a  ', [System.Globalization.NumberStyles]::HexNumber).ToString()
$c10 = ($hexWs -eq '26') -and ($biT::Pow(2, 100).IsEven -eq $true) -and ($biT::Pow(3, 99).IsEven -eq $false)
Emit 'hexnumber_style_allows_leading_trailing_whitespace_and_iseven_parity_bool' $c10
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
negative_boundary_byte_arrays_mirror_twos_complement_little_endian_sign_rules_bool=true
positive_127_one_byte_128_needs_extra_zero_sign_byte_bool=true
tryparse_success_exact_bigint_and_invalid_input_false_zero_no_throw_bool=true
sort_object_orders_bigint_numerically_and_comparisons_return_scalar_bool_bool=true
log10_approx_is_power_of_two_and_is_zero_properties_bool=true
divide_truncates_toward_zero_not_floor_for_negative_operands_bool=true
biginteger_immutable_value_semantics_static_add_and_operator_work_instance_add_absent_bool=true
pow_large_exponents_match_python_exactly_and_compare_max_min_static_helpers_bool=true
positive_bigint_to_bytes_and_hex_unsigned_roundtrip_helper_exact_bool=true
hexnumber_style_allows_leading_trailing_whitespace_and_iseven_parity_bool=true
```

前两条把正负补码字节边界的对称美摆在一起对比：`negative_boundary_byte_arrays_mirror_twos_complement_little_endian_sign_rules_bool=true` 列出负数侧临界点——`-128` 刚好放进单字节 `0x80`（十进制字节值 `128`，长度 1）；一旦到 `-129` 单字节 `0x7F` 不够表达负数了，就变成两字节 `'127,255'`（小端排布即 `0x7F` 在前 `0xFF` 符号扩展字节在后）；`-255` 是 `'1,255'`（`0xFF01` 小端），`-256` 是 `'0,255'`（`0xFF00` 小端）。`positive_127_one_byte_128_needs_extra_zero_sign_byte_bool=true` 对照正数侧——`127` 是单字节 `'127'`，到 `128` 单字节 `0x80` 最高位为 1 会被当负数，所以扩展成 `'128,0'` 两字节。**正数 128 和负数 -129 在单字节装不下这一点上恰好对称翻转**，这就是 `ToByteArray` 长度变化的根本原因。

第 3~5 条验证解析与比较、位属性：`tryparse_success_exact_bigint_and_invalid_input_false_zero_no_throw_bool=true` 用预类型化 `$outG = [BigInteger]::Zero` 成功通过 `TryParse` 解析了 30 位大整数（字符串精确匹配且返回对象类型 BigInteger）；对 `'not-a-bigint'` 调用返回布尔 `$false` 不抛异常，并把 `$outB` 重置成 `'0'`。`sort_object_orders_bigint_numerically_and_comparisons_return_scalar_bool_bool=true` 确认把 `100, 20, 3` 三个 BigInteger 放进 `Sort-Object` 得到 `'3,20,100'` 数值升序（不是字符串字典序 `'100,20,3'`），且 `-eq`、`-lt` 返回的都是标量 `[bool]` 实例而非数组。`log10_approx_is_power_of_two_and_is_zero_properties_bool=true` 验证 `Log10(10^50)` 与精确数学值 `50.0` 的浮点误差小于 `1e-6`，同时 `2^64` 的 `IsPowerOfTwo` 为 True 且 `IsZero` 为 False，`Zero` 的 `IsZero` 为 True 且 `IsPowerOfTwo` 为 False（0 不是 2 的幂——位属性逻辑完备）。

第 6~8 条是数值语义与精确幂对拍：`divide_truncates_toward_zero_not_floor_for_negative_operands_bool`（对应键 `divide_truncates_toward_zero_not_floor_for_negative_operands_bool=true`）确认 `Divide(-7, 2)`、`Divide(7, -2)` 都得 `'-3'`（向零靠拢截断，而不是向下取整成 `-4`），同号相除 `Divide(-7, -2)` 得 `'3'`。`biginteger_immutable_value_semantics_static_add_and_operator_work_instance_add_absent_bool=true` 展示 BigInteger 的值不可变本质：对 `$orig = 10` 调用静态 `Add` 或 `$orig + 5` 都得到新结果 `'15'`，而 `$orig` 自身仍是 `'10'`（保持 BigInteger 类型）；同时实例方法 `.Add` 调用抛错不存在（`Add` 在 BigInteger 上是静态方法，实例操作走 `+` 等运算符）。`pow_large_exponents_match_python_exactly_and_compare_max_min_static_helpers_bool`（对应键 `pow_large_exponents_match_python_exactly_and_compare_max_min_static_helpers_bool=true`）把 `2^200`（61 位十进制）和 `3^100`（48 位十进制）通过 `Pow` 算出后与 Python 实时输出的两个精确十进制字符串比对**逐字符一致**，并顺带验证静态 `Compare(5, 7)` 为 `-1`、`Max(3, 9)` 为 `9`、`Min(3, 9)` 为 `3`。

最后两条提供可直接复用的编码函数与空格规则收尾：`positive_bigint_to_bytes_and_hex_unsigned_roundtrip_helper_exact_bool=true` 用脚本里附带的 `ConvertTo-UnsignedHex` 函数（先 `ToByteArray` 再反转成大端，然后用起始下标跳过开头多余的 `0` 字节再循环拼两位小写 hex——避免 PowerShell 数组切片单元素自动拆包成标量的坑！）把 `'01234ABCD'` 解析的大整数重新编码精确得到 `'1234abcd'`，把 `'0FF'` 重新编码得到 `'ff'`——**解析（前置 `0` 防负数）与导出（去前导符号零）正好互为逆过程**！最后 `hexnumber_style_allows_leading_trailing_whitespace_and_iseven_parity_bool=true` 确认 `HexNumber` 样式自带允许首尾空白（`Parse('  1a  ', HexNumber)` 得到 `'26'`），以及 `IsEven` 奇偶属性对 `2^100` 返回 True、对 `3^99` 返回 False。

## 注意事项与适用边界

- PowerShell 5.1 的 `New-Object` 或 `::new()` 传单个整数参数给 `BigInteger` 时注意字节数组重载歧义：大数值构造优先用字符串 `BigInteger::Parse($s)` 或显式 `[int]`/`[long]` 数值，确保类型明确。
- `ConvertTo-UnsignedHex` 这类辅助函数只接受非负整数（负数没有「无前导零无符号大端」唯一编码），处理有符号大数请单独传输符号标志。
- 虽然 `BigInteger` 任意精度不溢出，但极大指数的 `Pow` 或阶乘位数呈爆炸式增长（位数约正比于指数乘对数），计算超大幂或超大阶乘前先评估内存与时间开销。
- 跨语言对接十六进制无符号大整数（如 Java `BigInteger(signum, bytes)`、Python `int.from_bytes(b, 'big')`）时，统一约定「无符号大端字节」编码能彻底避开两端补码符号解释不一致的问题。
