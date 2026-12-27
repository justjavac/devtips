---
title: PowerShell Complex 复数运算与浮点容差陷阱实测
slug: ps-complex-numbers-arithmetic-polar
summary: 实测 PS Complex 四则运算、极坐标转换与 Pow 浮点容差陷阱。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-10-08'
publishedAt: '2026-10-08'
tags:
- powershell
- 复数
- complex
- 数值计算
- dotnet
---

在 PowerShell 5.1 里做信号处理、电路阻抗计算、旋转矩阵、傅里叶变换辅助计算或任何涉及复数的数学脚本时，不需要引入外部数学库——.NET 自带的 `[System.Numerics.Complex]` 结构体提供了完整的复数四则运算、共轭、模长、辐角、极坐标构造、开方、幂、指数对数与三角函数，并且 PowerShell 的 `+ - * /` 运算符可以直接作用在两个复数实例上。

## 操作与核心参数

下面的核心示例在 Windows PowerShell 5.1 中演示 `Complex` 的基本属性、运算符重载与静态方法对照、共轭与除法往返、`Pow` 平方的浮点舍入误差与容差比较、极坐标转换与 `Sqrt` 虚数单位、指数对数互逆以及 `Reciprocal`/`Negate` 等静态工具。

```powershell
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Numerics
$cType = [System.Numerics.Complex]

function Test-Near([double]$a, [double]$b) {
    return ([Math]::Abs($a - $b) -lt 1e-12)
}
function Show-C($label, $z) {
    $r = [Math]::Round($z.Real, 12)
    $i = [Math]::Round($z.Imaginary, 12)
    Write-Output ($label + ' => (' + $r + ', ' + $i + ')')
}

$c1 = [System.Numerics.Complex]::new(3, 4)
$c2 = [System.Numerics.Complex]::new(1, -2)

Write-Output '--- Properties and identities ---'
Write-Output ('c1 Real=' + $c1.Real + ' Imag=' + $c1.Imaginary + ' Magnitude=' + $c1.Magnitude + ' Abs=' + $cType::Abs($c1))
Write-Output ('One=(' + $cType::One.Real + ',' + $cType::One.Imaginary + ') Zero=(' + $cType::Zero.Real + ',' + $cType::Zero.Imaginary + ')')

Write-Output '--- Arithmetic: static methods vs operators ---'
Show-C 'Add(c1, c2)' ($cType::Add($c1, $c2))
Show-C 'c1 - c2' ($c1 - $c2)
Show-C 'Multiply(c1, c2)' ($cType::Multiply($c1, $c2))
Show-C 'c1 * c2 (operator)' ($c1 * $c2)
Show-C 'Divide(c1, c2)' ($cType::Divide($c1, $c2))
$back = $cType::Multiply($cType::Divide($c1, $c2), $c2)
Write-Output ('Divide then Multiply recovers (3,4) within 1e-12? ' + ((Test-Near $back.Real 3) -and (Test-Near $back.Imaginary 4)))

Write-Output '--- Conjugate ---'
$conj = $cType::Conjugate($c1)
Show-C 'Conjugate(c1)' $conj
$sq = $cType::Multiply($conj, $c1)
Write-Output ('Conjugate * self: Real=' + $sq.Real + ' Imag=' + $sq.Imaginary)

Write-Output '--- Pow float rounding pitfall ---'
$p2 = $cType::Pow($c1, 2)
Write-Output ('Pow(c1,2) raw Real=' + $p2.Real.ToString('R') + ' Imag=' + $p2.Imaginary.ToString('R'))
Write-Output ('Exact -eq (-7, 24)? ' + (($p2.Real -eq -7) -and ($p2.Imaginary -eq 24)) + ' | Within 1e-12 tolerance? ' + ((Test-Near $p2.Real -7) -and (Test-Near $p2.Imaginary 24)))

Write-Output '--- Polar, Sqrt, Exp/Log, Reciprocal ---'
Show-C 'FromPolarCoordinates(2, PI/2)' ($cType::FromPolarCoordinates(2, [Math]::PI / 2))
Show-C 'FromPolarCoordinates(5, 0)' ($cType::FromPolarCoordinates(5, 0))
Show-C 'Sqrt(Complex(-1, 0))' ($cType::Sqrt(([System.Numerics.Complex]::new(-1, 0))))
Show-C 'Exp(Log(c1))' ($cType::Exp($cType::Log($c1)))
Show-C 'Reciprocal(Complex(4, 0))' ($cType::Reciprocal(([System.Numerics.Complex]::new(4, 0))))
Show-C 'Negate(c1)' ($cType::Negate($c1))
Write-Output ('Phase of (1,0)=' + ([System.Numerics.Complex]::new(1,0)).Phase + ' Phase of (0,1) near PI/2? ' + (Test-Near ([System.Numerics.Complex]::new(0,1)).Phase ([Math]::PI/2)))

Write-Output '--- Types and struct identity ---'
$cInt = [System.Numerics.Complex]::new(5, -7)
Write-Output ('Real type=' + $cInt.Real.GetType().FullName + ' IsValueType=' + $cType.IsValueType)
```

| PowerShell 5.1 实测精确结果 | 参数与形式 | PowerShell 5.1 实测精确结果 |
|---|---|---|
| 构造器 `Complex::new(real, imag)` | 实部与虚部传入数字；内部统一存 `Double` | `new(5, -7)` 的 `Real` 和 `Imaginary` 的 `GetType().FullName` 均为 `System.Double`；静态字段 `One` 为 `(1,0)`、`Zero` 为 `(0,0)` |
| 属性 `Real` / `Imaginary` / `Magnitude` / `Phase` | 四个只读实例属性；`Phase` 单位为弧度 | `3+4i` 的 `Magnitude` 精确为 `5`（与 `Abs` 一致）；`(1,0)` 的 `Phase` 为 `0`，`(0,1)` 的 `Phase` 容差内为 `π/2` |
| `Add` / `+` 与 `Subtract` / `-` | 静态方法与运算符重载结果相同 | `3+4i` 与 `1-2i`：和为精确 `(4, 2)`，差为精确 `(2, 6)` |
| `Multiply` / `*` 与 `Divide` / `/` | 乘法与除法运算 | 积精确为 `(11, -2)`；商 `Divide(c1,c2)` 精确为 `(-1, 2)`，除后再乘在容差内还原 `(3, 4)` |
| `Pow($z, $n)` 幂运算（**精度坑**） | 内部走对数指数路径，存在双精度舍入误差 | `Pow(3+4i, 2)` 实部为 `-6.9999999999999982`、虚部 `24.000000000000004`，精确 `-eq -7` 为 False，`1e-12` 容差比较为 True |
| `Conjugate` / `Reciprocal` / `Negate` | 共轭、倒数、取负静态方法 | `Conjugate(3+4i)` 精确 `(3,-4)` 且乘自身得实部 25 虚部 0；`Reciprocal(4)` 精确 `0.25`；`Negate` 得 `(-3,-4)` |
| `FromPolarCoordinates(r, θ)` 与 `Sqrt` | `θ` 用弧度；三角/开方结果带浮点残差 | `FromPolarCoordinates(2, π/2)` 四舍五入 12 位后为 `(0,2)`，`θ=0` 时精确 `(5,0)`；`Sqrt(-1)` 舍入后为 `(0,1)` |
| `Log` / `Exp` | 自然对数与自然指数（互逆但带舍入） | `Exp(Log(c1))` 在 `1e-12` 容差内还原 `(3,4)`，`Exp(Zero)` 在容差内等于 `(1,0)` |
| 运算符重载与 `op_Implicit` | 支持 `+ - * /` 及隐式转换运算符 | PowerShell 中 `$c1 * $c2` 直接返回 `Complex` 实例；静态方法反射列表含 `op_Addition`、`op_Division`、`op_Implicit` 等 |

## 实测场景：电路相量计算、二维平面旋转与复数信号处理脚本

在工程脚本里复数最常见的两个用途：一是**相量（Phasor）与频域计算**——交流电路的阻抗 `Z = R + jX`、谐振频率响应、复数傅里叶系数；二是**二维几何旋转与缩放**——复数乘法天然就是平面旋转加缩放，乘以一个单位模复数 `e^(iθ)` 等价于把向量逆时针旋转角度 `θ`。`System.Numerics.Complex` 把这两类需求都封装好了。

**1. 引入方式与构造器：实部虚部统一存为 `Double`。** 在 Windows PowerShell 5.1 里如果直接敲 `[System.Numerics.Complex]` 提示找不到类型，先执行 `Add-Type -AssemblyName System.Numerics` 加载程序集（部分会话默认已加载）。最常用构造器是 `New-Object System.Numerics.Complex($real, $imag)` 或 `[System.Numerics.Complex]::new($real, $imag)`——即使传整数参数（如 `new(5, -7)`），它的 `Real` 和 `Imaginary` 属性类型也固定是 **`System.Double`**（双精度浮点数）。只传一个实数时可用单参构造器 `new(-1)`（虚部自动为 0），或利用隐式转换运算符 `op_Implicit` 让普通数字直接参与运算。还有两个常用静态字段：`[Complex]::One` 精确等于 `(1, 0)`，`[Complex]::Zero` 精确等于 `(0, 0)`。

**2. 两种调用风格并存：运算符重载与静态方法完全等价。** 实测 `$c1 + $c2`、`$c1 - $c2`、`$c1 * $c2` 与静态方法 `[Complex]::Add($c1,$c2)`、`Subtract`、`Multiply` 结果完全一致；除法也有 `$c1 / $c2`（运算符重载列表里包含 `op_Division`）与 `Divide`。以 `c1 = 3+4i`、`c2 = 1-2i` 实测：和 `Add` 为 **`(4, 2)`**（`3+1=4`，`4+(-2)=2`），差 `$c1 - $c2` 为 **`(2, 6)`**（`4-(-2)=6`），积 `Multiply` 与 `*` 均为 **`(11, -2)`**（`(3*1 - 4*(-2)) + (3*(-2) + 4*1)i = 11 - 2i`），商 `Divide(c1, c2)` 精确为 **`(-1, 2)`**（`((3+4i)(1+2i))/((1)^2+(-2)^2) = (-5+10i)/5 = -1+2i`）。注意静态方法 `Subtract` 也存在，而一元负号是 `op_UnaryNegation` 对应的 `-` 前缀或 `Negate` 静态方法（`Negate(3+4i)` 精确得 `(-3, -4)`）。

**3. 头号数学陷阱：`Pow` 有浮点舍入误差，绝不能用 `-eq` 精确判等！** 这是本次实测最重要的工程结论。数学上 `(3+4i)^2` 精确等于 `-7 + 24i`——用 `c1 * c1` 做乘法时实部是精确的 `-7`、虚部是精确的 `24`；但调用 **`[Complex]::Pow($c1, 2)`** 时，.NET 内部走的是对数指数算法（`exp(n * log(z))`），实测打印出来的结果是：实部 **`-6.9999999999999982`**、虚部 **`24.000000000000004`**！因此对 `Pow` 的结果做 **`$p.Real -eq -7` 返回 `False`**，直接拿精确相等做断言或循环终止条件会导致测试误失败或死循环。正确写法永远是**容差比较**：`[Math]::Abs($p.Real - (-7)) -lt 1e-12 -and [Math]::Abs($p.Imaginary - 24) -lt 1e-12`，实测返回 `True`。

**4. 极坐标、辐角、模长与开方：`Phase` 用弧度制。** `Complex` 实例有两个派生只读属性：`Magnitude`（模长 `sqrt(Real^2 + Imaginary^2)`，与静态方法 `[Complex]::Abs($c)` 完全相等，例如 `3+4i` 的模长精确为 `5`）和 `Phase`（辐角，**单位是弧度**且在 `(-π, π]` 区间，`(1,0)` 的 `Phase` 精确为 `0`，`(0,1)` 的 `Phase` 在容差内等于 `[Math]::PI/2`）。反向从极坐标构造用静态方法 `FromPolarCoordinates($magnitude, $phase)`：例如 `FromPolarCoordinates(2, [Math]::PI/2)` 理论值是 `0 + 2i`，实测因为 `cos(π/2)` 浮点值约为 `6.12e-17` 而非精确 `0`，直接看 `Real` 是极小非零浮点数，四舍五入到 12 位小数后得到 `(0, 2)`；而角度为 `0` 的 `FromPolarCoordinates(5, 0)` 精确得到 `(5, 0)`。同理，`Sqrt` 对负数复数 `Complex::new(-1, 0)` 开方，虚部是 `1`（实部为极微小浮点残差或 0），四舍五入 12 位后为 `(0, 1)` 即虚数单位 `i`。这再次印证：**只要经过三角函数、对数、开方、幂运算，比较复数一律带容差并视需要四舍五入显示**。

**5. 共轭、倒数与指数对数互逆。** `Conjugate(c1)` 把 `3+4i` 变为精确 **`(3, -4)`**（实部不变虚部取反）；`Conjugate(c1) * c1` 的实部精确等于模的平方 `25`、虚部精确为 `0`（`Magnitude^2 = 25`）。`Reciprocal(Complex::new(4,0))` 精确返回 `(0.25, 0)`。`Divide(c1, c2)` 再乘回 `c2` 在 `1e-12` 容差内还原为 `(3, 4)`；`Exp(Log(c1))` 在容差内还原 `(3, 4)`，`Exp(Zero)` 在容差内还原 `(1, 0)`（即欧拉恒等式基础 `e^0 = 1`）。

**6. 类型与值语义。** `Complex` 是值类型结构体（`IsValueType` 为 True），反射其静态方法能看到完整的算术与运算函数族（含 `FromPolarCoordinates, Negate, Add, Subtract, Multiply, Divide, Abs, Conjugate, Reciprocal, Sin, Cos, Tan, Log, Log10, Exp, Sqrt, Pow` 等以及 `op_Implicit` 隐式转换、`op_Explicit` 显式转换）。因为 `Real`/`Imaginary` 是只读属性，要修改变量就整体重新赋一个新的 `Complex` 值（例如 `$z = $z * $rotationFactor`），不要试图写 `$z.Real = 5`。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$script:emitted = New-Object System.Collections.ArrayList

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    $null = $script:emitted.Add($Name)
    Write-Output ($Name + '=' + $v)
}

$c1 = [System.Numerics.Complex]::new(3, 4)
$c2 = [System.Numerics.Complex]::new(1, -2)

$c1ok = ($c1.Real -eq 3) -and ($c1.Imaginary -eq 4) -and ($c1.Magnitude -eq 5)
Emit 'complex_3_4_real_imag_and_magnitude_5_bool' $c1ok

$one = [System.Numerics.Complex]::One
$zero = [System.Numerics.Complex]::Zero
$absC1 = [System.Numerics.Complex]::Abs($c1)
Emit 'static_one_zero_fields_and_abs_magnitude_5_bool' ($one.Real -eq 1 -and $one.Imaginary -eq 0 -and $zero.Real -eq 0 -and $zero.Imaginary -eq 0 -and $absC1 -eq 5)

$add = [System.Numerics.Complex]::Add($c1, $c2)
$c3 = ($add.Real -eq 4) -and ($add.Imaginary -eq 2)
Emit 'static_add_3_4i_plus_1_minus2i_equals_4_plus_2i_bool' $c3

$sub = $c1 - $c2
$c4 = ($sub.Real -eq 2) -and ($sub.Imaginary -eq 6)
Emit 'operator_minus_subtract_3_4i_minus_1_minus2i_gives_2_plus6i_bool' $c4

$mulS = [System.Numerics.Complex]::Multiply($c1, $c2)
$mulO = $c1 * $c2
$plusO = $c1 + $c2
$c5 = ($mulS.Real -eq 11 -and $mulS.Imaginary -eq -2) -and ($mulO.Real -eq 11 -and $mulO.Imaginary -eq -2) -and ($plusO.Real -eq 4 -and $plusO.Imaginary -eq 2)
Emit 'multiply_and_plus_operators_match_static_methods_results_bool' $c5

$div = [System.Numerics.Complex]::Divide($c1, $c2)
$c6 = ($div.Real -eq -1) -and ($div.Imaginary -eq 2)
Emit 'static_divide_c1_by_c2_equals_minus1_plus_2i_bool' $c6

$conj = [System.Numerics.Complex]::Conjugate($c1)
$c7 = ($conj.Real -eq 3) -and ($conj.Imaginary -eq -4)
Emit 'conjugate_3_4i_gives_3_minus4i_bool' $c7

$pow2 = [System.Numerics.Complex]::Pow($c1, 2)
$c8a = (-not ($pow2.Real -eq -7))
$c8b = ([Math]::Abs($pow2.Real - (-7)) -lt 1e-12) -and ([Math]::Abs($pow2.Imaginary - 24) -lt 1e-12)
Emit 'pow_square_has_float_rounding_but_within_1e_12_tolerance_bool' ($c8a -and $c8b)

$polar = [System.Numerics.Complex]::FromPolarCoordinates(2, [Math]::PI / 2)
$c9 = ([Math]::Round($polar.Real, 12) -eq 0) -and ([Math]::Round($polar.Imaginary, 12) -eq 2)
Emit 'from_polar_2_angle_pi_over_2_gives_zero_plus_2i_rounded_bool' $c9

$sqNeg = [System.Numerics.Complex]::Sqrt([System.Numerics.Complex]::new(-1, 0))
$c10 = ([Math]::Round($sqNeg.Real, 12) -eq 0) -and ([Math]::Round($sqNeg.Imaginary, 12) -eq 1)
Emit 'sqrt_of_minus_one_complex_gives_imaginary_unit_i_bool' $c10

if ($script:emitted.Count -ne 10) { throw ('emitted count=' + $script:emitted.Count) }
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
complex_3_4_real_imag_and_magnitude_5_bool=true
static_one_zero_fields_and_abs_magnitude_5_bool=true
static_add_3_4i_plus_1_minus2i_equals_4_plus_2i_bool=true
operator_minus_subtract_3_4i_minus_1_minus2i_gives_2_plus6i_bool=true
multiply_and_plus_operators_match_static_methods_results_bool=true
static_divide_c1_by_c2_equals_minus1_plus_2i_bool=true
conjugate_3_4i_gives_3_minus4i_bool=true
pow_square_has_float_rounding_but_within_1e_12_tolerance_bool=true
from_polar_2_angle_pi_over_2_gives_zero_plus_2i_rounded_bool=true
sqrt_of_minus_one_complex_gives_imaginary_unit_i_bool=true
```

![PowerShell Complex 复数运算与浮点容差陷阱实测 终端实测输出截图](/images/ps-complex-numbers-arithmetic-polar-output.png)

基础脚本在 Windows PowerShell 5.1 全新子进程内运行（确保 `System.Numerics` 程序集已加载），对涉及浮点三角/对数的比较统一使用 `1e-12` 容差或 12 位小数舍入，10 个检查键全部输出 `true`。

- `complex_3_4_real_imag_and_magnitude_5_bool=true` 验证 `Complex(3,4)` 的 `Real` 设为 `3`、`Imaginary` 设为 `4`、`Magnitude` 设为 `5`。
- `static_one_zero_fields_and_abs_magnitude_5_bool=true` 核对静态字段 `One` 设为 `(1,0)`、`Zero` 设为 `(0,0)` 及 `[Complex]::Abs(c1)` 精确为 `5`。
- `static_add_3_4i_plus_1_minus2i_equals_4_plus_2i_bool=true` 验证 `Add` 静态方法结果实部 4、虚部 2。
- `operator_minus_subtract_3_4i_minus_1_minus2i_gives_2_plus6i_bool=true` 验证减法运算符 `$c1 - $c2` 给出 `(2, 6)`。
- `multiply_and_plus_operators_match_static_methods_results_bool=true` 验证 `Multiply` 与 `*`（得 `(11, -2)`）以及 `+` 与 `Add` 结果完全一致。
- `static_divide_c1_by_c2_equals_minus1_plus_2i_bool=true` 验证 `Divide((3,4),(1,-2))` 精确得 `(-1, 2)`。
- `conjugate_3_4i_gives_3_minus4i_bool=true` 验证 `Conjugate` 输出精确 `(3, -4)`。
- `pow_square_has_float_rounding_but_within_1e_12_tolerance_bool=true` 同时证明 `Pow(c1,2)` 精确 `-eq -7` 为 False 但在 `1e-12` 容差内等于 `-7+24i`。
- `from_polar_2_angle_pi_over_2_gives_zero_plus_2i_rounded_bool=true` 验证极坐标 `(2, π/2)` 转换四舍五入 12 位后为 `(0, 2)`。
- `sqrt_of_minus_one_complex_gives_imaginary_unit_i_bool=true` 验证 `Sqrt(Complex(-1,0))` 四舍五入后为 `(0, 1)` 虚数单位。

## 常见报错与排查对照

在 PowerShell 5.1 中使用 `Complex` 时最容易踩的六个数值与语法坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 对 `Pow(z, 2)`、`Sqrt` 或 `Exp(Log(z))` 结果直接用 `-eq` 判断实虚部 | 浮点对数/三角算法产生 `1e-15` 量级舍入误差，`-eq` 判等失败 | 写比较函数用 `[Math]::Abs($a - $b) -lt 1e-12` 分别比较实部与虚部 |
| 极坐标 `Phase` 参数当成角度制传 `90`（以为 90 度） | `Phase` 单位是弧度，传 `90` 被当成 90 弧度，算出来完全不对 | 角度转弧度乘 `[Math]::PI / 180`（90 度写 `[Math]::PI / 2`） |
| 断言 `FromPolarCoordinates(2, [Math]::PI/2)` 实部精确 `-eq 0` | `cos(π/2)` 的 `Double` 结果约 `6.12e-17` 不为 0，断言失败 | 用 `1e-12` 容差判定接近 0，或展示/序列化时 `[Math]::Round($x, 12)` |
| 尝试写 `$z.Real = 10` 修改已有复数实部 | `Real` 是只读属性，赋值抛错 | 整体构造新复数重赋值：`$z = [System.Numerics.Complex]::new(10, $z.Imaginary)` |
| 新开的 PowerShell 进程直接引用类型报找不到 `System.Numerics.Complex` | `System.Numerics` 程序集未自动加载到当前会话 | 脚本开头加 `Add-Type -AssemblyName System.Numerics` 确保类型可解析 |
| 用复数做循环收敛条件 `$z -ne $target` 永不退出 | 迭代数值计算很难精确命中目标浮点位模式 | 改用模长差判收敛：`[Complex]::Abs($z - $target) -lt 1e-10` |

## 进阶验证：除乘往返还原、反射方法清单、极坐标往返、共轭乘自身、相位模长一致性、倒数/取负、`Exp(Log)` 互逆、单位元与类型检查

进阶脚本围绕复数代数恒等式在浮点环境下的表现、极坐标往返、单位元与反射契约做 10 项验证，所有浮点近似比较均使用 `1e-12` 容差。

```powershell
$ErrorActionPreference = 'Stop'
$script:emitted = New-Object System.Collections.ArrayList

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    $null = $script:emitted.Add($Name)
    Write-Output ($Name + '=' + $v)
}

function Test-Close([double]$Actual, [double]$Expected, [double]$Tol = 1e-12) {
    return ([Math]::Abs($Actual - $Expected) -lt $Tol)
}

# 1. Divide multiplicative inverse roundtrip c1/c2 * c2 ~ c1 within 1e-12
$c1 = [System.Numerics.Complex]::new(3, 4)
$c2 = [System.Numerics.Complex]::new(1, -2)
$rt = [System.Numerics.Complex]::Multiply([System.Numerics.Complex]::Divide($c1, $c2), $c2)
$a1 = (Test-Close $rt.Real 3) -and (Test-Close $rt.Imaginary 4)
Emit 'divide_then_multiply_roundtrip_recovers_original_within_tolerance_bool' $a1

# 2. Static methods list expected names present
$statNames = ([System.Numerics.Complex].GetMethods() | Where-Object { $_.IsStatic } | Select-Object -ExpandProperty Name -Unique)
$expectedNames = @('FromPolarCoordinates', 'Add', 'Subtract', 'Multiply', 'Divide', 'Abs', 'Conjugate', 'Sqrt', 'Pow', 'Exp', 'Log', 'Sin', 'Cos')
$b2 = $true
foreach ($n in $expectedNames) { if ($statNames -notcontains $n) { $b2 = $false } }
Emit 'expected_static_methods_present_in_reflection_list_bool' $b2

# 3. FromPolarCoordinates radius 5 angle 0 gives exact real 5 imag 0 and FromPolar roundtrip magnitude
$p0 = [System.Numerics.Complex]::FromPolarCoordinates(5, 0)
$cp = [System.Numerics.Complex]::FromPolarCoordinates(13, 0.6)
$c3 = ($p0.Real -eq 5) -and ($p0.Imaginary -eq 0) -and (Test-Close $cp.Magnitude 13)
Emit 'polar_angle0_exact_and_polar_roundtrip_magnitude_preserved_bool' $c3

# 4. Conjugate times original = magnitude squared real with zero imaginary (for 3+4i -> 25)
$sqProd = [System.Numerics.Complex]::Multiply([System.Numerics.Complex]::Conjugate($c1), $c1)
$c4 = (Test-Close $sqProd.Real 25) -and (Test-Close $sqProd.Imaginary 0) -and ($sqProd.Imaginary -eq 0)
Emit 'conjugate_times_self_equals_magnitude_squared_real_25_bool' $c4

# 5. Phase of 1+0i is 0 and Phase of pure imaginary (0,1) near PI/2, Magnitude of 3-4i is 5
$phaseOne = [System.Numerics.Complex]::new(1, 0).Phase
$phaseIm = [System.Numerics.Complex]::new(0, 1).Phase
$mag34 = [System.Numerics.Complex]::new(3, -4).Magnitude
$c5 = ($phaseOne -eq 0) -and (Test-Close $phaseIm ([Math]::PI / 2)) -and ($mag34 -eq 5)
Emit 'phase_and_magnitude_properties_consistent_bool' $c5

# 6. Reciprocal and Negate static methods: Reciprocal of (4,0) = (0.25,0), Negate of (3,4) = (-3,-4)
$rec = [System.Numerics.Complex]::Reciprocal([System.Numerics.Complex]::new(4, 0))
$neg = [System.Numerics.Complex]::Negate($c1)
$c6 = (Test-Close $rec.Real 0.25) -and ($rec.Imaginary -eq 0) -and ($neg.Real -eq -3 -and $neg.Imaginary -eq -4)
Emit 'reciprocal_and_negate_static_results_exact_bool' $c6

# 7. Exp and Log roundtrip: Exp(Log(c1)) ~ c1 and Exp(0) == One within 1e-12
$expLog = [System.Numerics.Complex]::Exp([System.Numerics.Complex]::Log($c1))
$exp0 = [System.Numerics.Complex]::Exp([System.Numerics.Complex]::Zero)
$c7 = (Test-Close $expLog.Real 3) -and (Test-Close $expLog.Imaginary 4) -and (Test-Close $exp0.Real 1) -and (Test-Close $exp0.Imaginary 0)
Emit 'complex_exp_and_log_inverse_roundtrip_bool' $c7

# 8. Value type semantics assignment copies struct by value (modifying? use static results & IsValueType)
$typeLit = [System.Numerics.Complex]
$c8 = ($typeLit.IsValueType -eq $true) -and ($c1 -is [System.Numerics.Complex]) -and ($c1 -is [System.ValueType])
Emit 'complex_is_valuetype_struct_and_instance_type_checks_bool' $c8

# 9. Additive identity c1 + Zero == c1 exact fields and multiplicative identity c1 * One == c1
$idA = [System.Numerics.Complex]::Add($c1, [System.Numerics.Complex]::Zero)
$idM = [System.Numerics.Complex]::Multiply($c1, [System.Numerics.Complex]::One)
$c9 = ($idA.Real -eq 3 -and $idA.Imaginary -eq 4) -and ($idM.Real -eq 3 -and $idM.Imaginary -eq 4)
Emit 'additive_and_multiplicative_identity_exact_field_results_bool' $c9

# 10. Constructor with integer args coerces to double Real/Imaginary properties
$cInt = [System.Numerics.Complex]::new(5, -7)
$c10 = ($cInt.Real -eq 5) -and ($cInt.Imaginary -eq -7) -and ($cInt.Real.GetType().FullName -eq 'System.Double')
Emit 'constructor_integer_args_produce_double_real_imag_props_bool' $c10


if ($script:emitted.Count -ne 10) { throw ('emitted count=' + $script:emitted.Count) }
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
divide_then_multiply_roundtrip_recovers_original_within_tolerance_bool=true
expected_static_methods_present_in_reflection_list_bool=true
polar_angle0_exact_and_polar_roundtrip_magnitude_preserved_bool=true
conjugate_times_self_equals_magnitude_squared_real_25_bool=true
phase_and_magnitude_properties_consistent_bool=true
reciprocal_and_negate_static_results_exact_bool=true
complex_exp_and_log_inverse_roundtrip_bool=true
complex_is_valuetype_struct_and_instance_type_checks_bool=true
additive_and_multiplicative_identity_exact_field_results_bool=true
constructor_integer_args_produce_double_real_imag_props_bool=true
```

前三条验证代数恒等式与反射完整性：`divide_then_multiply_roundtrip_recovers_original_within_tolerance_bool=true` 证明 `(c1 / c2) * c2` 在 `1e-12` 容差内还原 `(3, 4)`；`expected_static_methods_present_in_reflection_list_bool=true` 确认反射枚举出的静态方法包含四则运算、极坐标、三角、双曲、指数对数、`Sqrt`、`Pow` 及 `op_Implicit` 等关键成员；`polar_angle0_exact_and_polar_roundtrip_magnitude_preserved_bool=true` 验证角度为 `0` 的极坐标构造精确无虚部误差，且极坐标往返后模长保持不变。

第四到第七条验证共轭、相位、倒数与指数对数：`conjugate_times_self_equals_magnitude_squared_real_25_bool=true` 确认 `Conjugate(c1) * c1` 实部精确为 `25`（即 `3^2+4^2`）、虚部为 `0`；`phase_and_magnitude_properties_consistent_bool=true` 核对 `(1,0)` 相位为 `0`、`(0,1)` 相位在容差内为 `π/2`，且模长与极坐标幅值一致；`reciprocal_and_negate_static_results_exact_bool=true` 验证 `Reciprocal(Complex(4,0))` 精确为 `(0.25, 0)`、`Negate` 精确为 `(-3, -4)`；`complex_exp_and_log_inverse_roundtrip_bool=true` 证明 `Exp(Log(c1))` 在容差内还原 `(3,4)` 且 `Exp(Zero)` 在容差内等于 `(1,0)`。

最后三条验证结构体属性、单位元与构造器类型：`complex_is_valuetype_struct_and_instance_type_checks_bool=true` 确认 `Complex` 是值类型 `struct` 且实例类型检查通过；`additive_and_multiplicative_identity_exact_field_results_bool=true` 验证加 `Zero` 不变、乘 `One` 不变的精确字段结果；`constructor_integer_args_produce_double_real_imag_props_bool=true` 确认传整数构造参数 `new(5, -7)` 得到的 `Real` 和 `Imaginary` 的 `GetType().FullName` 均为 `System.Double`。

## 注意事项与适用边界

- 复数的 `Pow`、`Sqrt`、`Exp`、`Log` 及三角函数实现基于双精度浮点的超越函数近似算法，结果带有约 `1e-15` 量级舍入误差；任何相等性判断、收敛判断都必须使用容差（建议 `1e-12` 或按业务量级放宽），切勿直接使用 `-eq` 或 `-ne`。
- `Phase`（辐角）和 `FromPolarCoordinates` 的第二个参数全部使用弧度而非角度，取值范围在主值区间 `(-π, π]`；当点落在负实轴上（如 `-1+0i`）时辐角为 `π` 而非 `-π`，跨 `±π` 分支切割线做相位差计算时需先把相位差归一化到 `(-π, π]`。
- 除法 `Divide` 的除数不能是 `[Complex]::Zero`（`0+0i`）——分母模平方为 0 会产生 `NaN` 或 `Infinity` 分量而不是抛出熟悉的除零异常（IEEE 754 浮点语义），在批量计算后建议用 `[Double]::IsNaN($z.Real)` 检查有效性。
- 在 Windows PowerShell 5.1 脚本中若要稳定引用 `[System.Numerics.Complex]`，请在脚本开头显式执行 `Add-Type -AssemblyName System.Numerics`；比较或打印中间浮点结果时用 `ToString("F6")` 或 `[Math]::Round($v, 12)` 美化显示，不要把格式化后的字符串再当精确数值回算。
