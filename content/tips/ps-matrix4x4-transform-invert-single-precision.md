---
title: PowerShell Matrix4x4 实测：单精度字段、行向量左先变换与 `Invert` NaN 陷阱
slug: ps-matrix4x4-transform-invert-single-precision
summary: 实测 Matrix4x4 的 Single 精度、行向量复合顺序与求逆 NaN。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-10-04'
publishedAt: '2026-10-04'
tags:
- powershell
- matrix4x4
- 矩阵
- 3d数学
- dotnet
---

在 PowerShell 脚本里做 3D 模型/点云坐标变换、图像或几何坐标系换算、游戏/仿真位置朝向计算，或者处理 Autodesk/三维软件导出的 4x4 变换矩阵时，不需要自己手写 16 个浮点数元素一个个相乘累加——.NET 自带的 **`[System.Numerics.Matrix4x4]`** 提供了完整的 4x4 矩阵类型：平移、缩放、三轴旋转、透视投影、正交投影、LookAt、矩阵求逆、行列式、转置、插值和向量变换函数一应俱全（在 Windows PowerShell 5.1 里用 `Add-Type -AssemblyName System.Numerics` 加载程序集即可直接使用，与 `System.Numerics.Complex` 同属一个程序集）。

我们在 Windows PowerShell 5.1.26100.10248 上对 `Matrix4x4` 的字段、属性、运算符重载、矩阵复合顺序、`Invert` 求逆以及数值精度做了系统实测，发现了一堆在 PowerShell 里特别容易踩的坑：比如它的 16 个公开字段元素类型全是 **`System.Single`（单精度 `float`）而不是 `Double`**——`RotZ(π/2)` 的余弦项算出来不是精确 0 也不是双精度的 6e-17，而是约 **`-4.37e-8`** 的单精度残差；**PowerShell 下标 `$m[0,0]` 根本取不到元素值（没有二维索引器，读出来是 `$null`）**，元素必须读字段 `M11` 到 `M44`；在 PS 5.1 里**同类型矩阵相乘 `$t * $r` 和相加 `$id + $id` 运算符能用，但向量乘矩阵 `$v * $t`（以及矩阵乘向量 `$t * $v`）运算符重载解析直接抛 `MethodException`**，变换向量必须显式调 `Vector4::Transform` 静态方法；以及不可逆奇异矩阵调 `Invert` **不抛异常只返回 `$false`，而且会把 `[ref]` 输出变量覆盖成 `NaN`**！下面把精确结论与数学约定一次讲透。

**1. 类型结构：值类型 `struct`、16 个 `Single` 字段、`M11`..`M44` 命名规则与无二维索引器。** 实测反射结果：
- `Matrix4x4.IsValueType` 为 `True`（值类型结构体——赋给另一个变量 `$b = $a` 是**按值拷贝整个 16 个数**，修改 `$b.M11` 不影响 `$a`，这点与引用类型数组不同很友好）。
- 公开实例**字段（Field）数量精确为 `16`**，名字就是行优先的 `M11, M12, M13, M14, M21 ... M44`（第一个数字是行号 `1..4`，第二个数字是列号 `1..4`），并且**这 16 个字段的类型全部是 `System.Single`**（32 位单精度浮点数）！字段可直接读写修改（例如 `$m.M11 = 2.5`），不需要通过方法改。
- **`Matrix4x4` 没有二维索引器**（公开属性里索引参数个数大于 0 的属性数量 `0`——唯一常用的实例属性是 `IsIdentity`（只读布尔）和 `Translation`（可读写 `Vector3`），没有 `.Item` 二维索引器）。所以在 PowerShell 里写 `$id[0,0]` 不会报错，而是被 PowerShell 当成「对该对象的数组下标访问」处理并**静默返回 `$null`**！不要写 `$m[行, 列]` 去取矩阵元素——要取第 2 行第 3 列请写字段 `$m.M23`（或者注意行/列编号从 **1** 开始不是从 0 开始，`M11` 是左上角第 1 行第 1 列，`M44` 是右下角第 4 行第 4 列）。
- 实例属性 `IsIdentity`：返回 `System.Boolean`（注意它是**属性**不是方法——`$m.IsIdentity` 不加括号，加括号写成 `$m.IsIdentity()` 会报错），单位矩阵时返回 `True`，非单位矩阵返回 `False`。

**2. 存储与变换约定：行主序平移在最后一行（`M41..M43`），行向量右乘 `v * M`。** 这是理解 `Matrix4x4` 一切变换的钥匙（和某些数学教材的列向量左乘约定方向相反，搞反了整个坐标全错）：
- **`CreateTranslation(10, 20, 30)` 平移矩阵的平移量存放在最后一行 `M41=10, M42=20, M43=30, M44=1`**（前 3 行 3 列是对角 1 的单位阵，平移值不在 `M14, M24, M34` 里——验证转置时把平移从 `M41..43` 搬到了 `M14..M34` 证实）。同时可读写的实例属性 **`Translation`** 就是包装 `Vector3(M41, M42, M43)`：读 `$t.Translation` 得到 `(10,20,30)`，赋 `$t.Translation = [Vector3]::new(5,6,7)` 后实测 `M41, M42, M43` 立刻同步变成 `5, 6, 7`（`M44` 保持 1）。
- **向量变换用行向量右乘 `Vector4.Transform(vector, matrix)`**：向量左乘矩阵（数学上写作 `v' = v * M`）。实测平移变换效果：`Vector4(1, 2, 3, 1)` 经 `CreateTranslation(10, 20, 30)` 变换后精确得到 **`(X=11, Y=22, Z=33, W=1)`**（X 加 10、Y 加 20、Z 加 30，齐次分量 W 保持 1）！
- **齐次坐标 `W` 分量区分「位置点」与「方向向量」（图形学核心铁律）**：用同一个平移矩阵 `T(10,20,30)` 变换 **`W=0`** 的向量 `(0, 0, 1, 0)`，实测结果**完全不变仍是 `(0, 0, 1, 0)`**（X=0, Y=0, Z=1, W=0）！因为行向量乘矩阵时平移行 `M41..M43` 乘的是向量的第 4 个分量 `W`：`W=1` 的位置点加上平移位移，而 `W=0` 的方向向量（表示速度/法线方向而非空间位置）不受平移影响。如果你把一个法线方向向量误设成 `W=1` 去 `Vector4.Transform` 平移，法线方向就被平移污染了（变换法线应只使用旋转/缩放部分或用专门的 Normal 变换）。而使用 **`Vector3.Transform(v3, matrix)`** 处理三维向量时，.NET 内部自动按 `W=1` 的位置点语义应用平移（实测 `Vector3(1,2,3)` 经平移矩阵得到精确的 **`(11, 22, 33)`**）——所以给三维空间点坐标用 `Vector3.Transform` 最顺手，要显式控制齐次 W 就用 `Vector4.Transform`。

**3. 矩阵复合顺序（核心结论：行向量约定下「从左到右」就是作用先后顺序）。** 两个非交换矩阵相乘不满足交换律（`A * B != B * A`），那合成矩阵 `Multiply(A, B)` 到底先做 A 还是先做 B？我们用平移 `T(10,20,30)` 和绕 Z 轴逆时针旋转 90 度 `R_z(π/2)` 在点 `p = (1, 0, 0, 1)` 上做了实测：
- **先平移再旋转（先作用 T 再作用 R）**：先用 `Vector4.Transform(p, T)` 得中间点 `s1`（把 `(1,0,0)` 平移到 `(11,20,30)`），再对 `s1` 用 `Vector4.Transform(s1, R)` 旋转 90°（`(11,20)` 转到约 `(-20, 11)`，考虑单精度 `cos(π/2) ≈ -4.37e-8` 得到约 `(-20, 10.999999)`）。
- **矩阵乘积 `Multiply(T, R)`（记作 `T * R`）直接作用在 `p` 上**：用 `Vector4.Transform(p, Multiply(T, R))` 得到的结果与上面的「先 T 后 R」**在 `1e-4` 容差内完全相等**！
- **反过来 `Multiply(R, T)`（`R * T`）** 作用在 `p` 上得到约 **`(10, 21, 30)`**（先旋转 `(1,0)` 到 `(0,1)` 再加平移 `(10,20)` 得 `(10,21)`），与 `T * R` 结果明显不同（差值远大于 1）。
- 矩阵元素公式也验证了行主序乘法规则：`C = Multiply(A, B)` 的每个元素满足 `C[i,j] = sum_k A[i,k] * B[k,j]`（如第 4 行平移乘缩放后 `M41` 结果对应 2 等值与公式手算 `Abs < 1e-5` 吻合）。

**一句话记忆法（永远不忘）**：因为 `Matrix4x4` 用的是「行向量右乘 `v * M`」约定，`Vector4.Transform(v, A)` 等于 `v * A`——所以连续两次变换 `v * A * B` 用结合律就是 `v * (A * B)`：**写在乘积左边的矩阵 `A` 先作用在向量上，右边的矩阵 `B` 后作用**。想让一个物体「先绕原点旋转 90° 再整体平移到 (10,20)」，正确合成矩阵是 **`Multiply(R, T)`（`R * T`）**（左 R 先旋转，右 T 后平移）；写反成 `T * R` 就变成「先平移再绕新位置旋转」导致点飞到 `(-20, 11)` 去了。如果你平时习惯列向量教材「左乘先作用最左、合成为 `R * T` 也是先 T 后 R」——注意两种约定在乘法记法上恰好顺序相反，最不容易出错的办法是：**先在脑子里明确每一步对单个测试点（如 `(1,0,0)`）的物理变换结果，用本文「连续 `Vector4.Transform` 与 `Multiply` 顺序一致」的性质写出从左到右排列的 `Multiply(Step1, Step2)`，再用测试点验证一遍数值**（本文实测这个结合关系 `Transform(Transform(v, T), R) == Transform(v, Multiply(T, R))` 在容差内精确成立）！

**4. PowerShell 5.1 下运算符重载支持矩阵（实测哪些 `+ - *` 能用、哪些抛异常）。** .NET 文档写着支持一堆 `op_Addition`/`op_Multiply` 不代表 PowerShell 5.1 运算符绑定器都能解析出来——实测矩阵如下，全是真实 `try/catch` 结果：
- **矩阵 `+` 矩阵、矩阵 `-` 矩阵：支持可用！** 实测 `$id + $id` 得到每个对角元素为 `2` 的矩阵（`M11=2, M22=2`），`$t - $id` 得到 `M41 = 10` 而 `M11 = 0`（`1-1=0`）。对应的静态方法 `Matrix4x4::Add(a,b)`、`Matrix4x4::Subtract(a,b)` 结果与运算符一致（也可随时用静态方法最稳）。
- **矩阵 `*` 矩阵（两个都是 `Matrix4x4`）：支持可用！** 实测 `$t * $r` 不报错且结果与 `[Matrix4x4]::Multiply($t, $r)` 满足 `.Equals(...)`（乘积 `M41` 数值在 `1e-4` 容差内等于 `-20`）。
- **向量 `*` 矩阵（`Vector4 * Matrix4x4`）：在 PowerShell 5.1 下抛 `MethodException`！** 即使 .NET 底层定义了 `Vector4` 与 `Matrix4x4` 相乘的运算符重载，PowerShell 5.1 的多参数运算符最佳重载解析器在两种不同 `System.Numerics` 结构体之间绑定 `op_Multiply` 时失败——实测抛异常类型为 `System.Management.Automation.MethodException`（`MethodCountCouldNotFindBest` 错误码，找不到匹配重载）。同样**矩阵 `* ` 向量（`Matrix4x4 * Vector4`，这个顺序在 .NET 本身也未定义为标准向量乘法）也抛 `MethodException`**。
- **正确变换向量的通用姿势**：**永远写静态方法 `[System.Numerics.Vector4]::Transform($vector, $matrix)` 或 `[System.Numerics.Vector3]::Transform($v3, $matrix)`**，不要写 `$v * $m` 或 `$m * $v`——静态方法签名只有一个精确匹配没有重载歧义，在所有 PowerShell 版本下都稳定可靠。同理做矩阵乘法想完全避开任何运算符绑定差异也可以显式写 `[System.Numerics.Matrix4x4]::Multiply($a, $b)`。其他运算符：一元/取负静态方法 `Negate($m)` 把每个字段取反（`Negate(Scale(4))` 的 `M11` 为 `-4`），相等性判断有 `-eq` 运算符重载与 `.Equals($other)` 方法（值相等返回 True，不同矩阵 `Equals` 返回 `$false`——浮点矩阵的 `.Equals` 是精确字段相等，带浮点计算误差判断「两个旋转矩阵近似相等」请逐元素比较 `Abs(a.M11 - b.M11) -lt $tol` 而不是直接 `.Equals`！）。

**5. 单精度（`System.Single`）浮点精度与容差选择（和 `Complex` 的 `Double` 不同！）。** `Matrix4x4` 所有字段是 32 位 `System.Single`，有效十进制精度只有约 **7 位**（而 `double` 有约 15-16 位）——这直接影响你的断言阈值与角度三角函数结果：
- 实测 `CreateRotationZ([Math]::PI / 2)`（理论上绕 Z 旋转 90° 余弦 `cos(π/2)` 应为 0）：字段 `M11` 与 `M22` 的值是约 **`-4.371139E-08`**（绝对值约 4.37e-8，非零但小于 `1e-6`），而 `M12 = 1`、`M21 = -1`（注意 `M12` 和 `M21` 符号——行向量约定下旋转矩阵正弦项放在 `M12` 正、`M21` 负！旋转 90° 时把点 `(1,0)` 映射到 `x' = x*M11 + y*M21` 矩阵展开验证方向）；行列式 `GetDeterminant()` 在 `1e-5` 容差内接近 `1`（旋转矩阵行列式为 1 表示保体积保手性）。
- **判等容差应该用 `1e-4` 或 `1e-5` 级别，而不是 `1e-12` 或 `-eq` 精确判等**——如果你写 `$r.M11 -eq 0` 判断是不是 90 度会返回 `False`，用 `1e-12` 容差也会失败！本文所有三角/复合断言统一采用 `1e-4`（对典型坐标量级 1-100 足够严格又能吸收 `Single` 舍入残差），显示打印时用 `[Math]::Round($v, 6)` 四舍五入到 6 位小数消除 `-4.37e-8` 的显示噪音。构造角度参数时 `CreateRotationZ` 接收的是**弧度**（90 度写 `[Math]::PI / 2` 或乘 `[Math]::PI / 180` 转换），传 `90` 会被当成 90 弧度旋转！

**6. 行列式 `GetDeterminant()` 与 `Invert` 求逆的参数/返回值/`NaN` 陷阱。** 行列式与求逆是两个最常用的几何工具，实测细节如下：
- **行列式方法名叫 `GetDeterminant()`（带 `Get` 前缀、必须加括号调用的实例方法）**：不存在 `.Determinant` 属性（实例属性只有 `IsIdentity` 和 `Translation`——如果你在 `$m.Determinant` 读会拿到 `$null`！）。实测精确值：单位矩阵 `Identity.GetDeterminant()` 为 **`1`**，平移矩阵 `CreateTranslation(10,20,30)` 行列式也是 **`1`**（纯平移不改变空间体积缩放比例），非均匀缩放 `CreateScale(2,3,4)` 行列式为精确的 **`24`**（`2*3*4=24`）。缩放矩阵构造 `CreateScale` 有单参 `CreateScale(3)`（三轴均匀缩放 3，对角 `M11=M22=M33=3` 且齐次 **`M44` 保持 `1` 不是 3**！）和三参 `CreateScale(2,3,4)` 形式。
- **`Invert(matrix, out result)` 在 PowerShell 里必须先把输出变量预初始化再传 `[ref]`**：签名是静态方法 `Invert($m, [ref]$result)`，返回布尔值 `$true`/`$false`。实测**直接对一个从未赋值过的变量写 `[ref]$uninitVar` 传入会在 PowerShell 层抛错**（报 `InvalidOperation`/`NonExistingVariableReference`「无法将 [ref] 应用于不存在的变量」），不是由 `Invert` 方法自己抛的——正确写法**必须先写 `$inv = [System.Numerics.Matrix4x4]::Identity`（或 `$inv = $null`? 为确保按值结构体预类型化最稳写 `[Matrix4x4]::Identity` 预初始化）再调用 `$ok = [Matrix4x4]::Invert($t, [ref]$inv)`**。
- **可逆矩阵求逆返回 `$true` 且往返精确恢复**：对 `CreateTranslation(10,20,30)` 调 `Invert` 返回 `$true`，求出的逆矩阵 `M41, M42, M43` 为精确的 **`-10, -20, -30`**（反向平移），把点 `(1,2,3,1)` 先用原矩阵变换再用逆矩阵变换后恢复为 `(1,2,3,1)`（`1e-4` 容差内相等）。
- **奇异不可逆矩阵求逆：返回 `$false` 不抛异常，且 `[ref]` 输出参数被覆盖成 `NaN`（最危险的坑！）**：对一个存在 0 缩放轴的矩阵 `CreateScale(0, 1, 1)`（X 轴缩到 0 压扁成平面，不可逆，行列式 `GetDeterminant()` 为 `0`）调用 `Invert`：实测**方法正常返回布尔 `$false`**（没有抛 `ArithmeticException` 或任何异常！），同时我们事先给输出变量赋的初始 `Identity` 值**被覆盖改写了**——检查后 `$out.M11` 和 `$out.M22` 全部变成了浮点 **`NaN`**（用 `[float]::IsNaN($out.M11)` 检测为 `True`）！这意味着如果你调用 `Invert` 后不检查返回的 `$ok` 布尔值就直接拿 `$inv` 矩阵去做 `Vector4.Transform` 变换坐标，你的下游坐标会全部变成 **`NaN`** 并在物理/渲染计算里无声蔓延成一片废数据！**铁律：每次调用 `Invert` 必须把返回值接进 `$ok` 并检查 `if (-not $ok) { 走降级处理或报错，绝不使用 $inv }`**——发现返回 `$false` 时也可以顺手把 `$inv` 重新置成单位矩阵 `$inv = [Matrix4x4]::Identity` 兜底（视业务是否允许按恒等变换降级，几何不可逆场景一般应该直接报错拒绝计算）。

**7. 其他常用静态方法与 `Matrix4x4.Transform` 名字陷阱。** 反射列出静态方法还包括 `CreateScale, CreateTranslation, CreateRotationX, CreateRotationY, CreateRotationZ, CreateFromAxisAngle, CreateFromYawPitchRoll, CreateFromQuaternion, CreateLookAt, CreatePerspective, CreatePerspectiveFieldOfView, CreateOrthographic, CreateBillboard, Transpose, Multiply, Add, Subtract, Negate, Lerp, Invert` 等。最后特别提醒一个同名方法易混点：**`[System.Numerics.Matrix4x4]::Transform(...)` 这个挂在矩阵类自己的静态 `Transform` 方法不是用来变换向量的**——反射实测它的重载参数签名是 **`(Matrix4x4, Quaternion)`**（用四元数旋转作用在矩阵上的辅助函数）！变换三维向量请调 `Vector3::Transform(vector, matrix)`，变换四维齐次向量请调 `Vector4::Transform(vector, matrix)`——不要看到 `Matrix4x4` 类里有个 `Transform` 就把向量往里塞（传错参数类型会抛 `MethodException` 或重载找不到）。插值 `Lerp(a, b, t)` 按系数 `t` 线性插值两个矩阵对应元素（实测 `Lerp(CreateScale(0), CreateScale(4), 0.5)` 得 `M11=2`、`M44=1`——因为两个输入矩阵的 `M44` 本来就是 1 不是 4，均匀缩放只改 `M11..M33` 不改 `M44`，线性插值保线性但注意 Lerp 出来的矩阵不一定是正交旋转矩阵，别拿 Lerp 当球面旋转插值 SLERP 用）。转置 `Transpose($m)` 把行列互换（平移矩阵 `M41..M43` 的 `10,20,30` 被换到 `M14,M24,M34`，原 `M41..M43` 归 0）。

## 操作与核心参数

下面脚本在 PowerShell 5.1 中纯内存数值计算（无任何文件/网络操作），演示 16 个 `Single` 字段与无二维索引器、行主序平移与 `W` 分量点/方向区分、运算符支持矩阵与 `Vector4::Transform`、从左到右矩阵复合顺序、`GetDeterminant`、`Invert` 的 `[ref]` 预初始化/奇异 `NaN` 行为与单精度残差。

```powershell
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Numerics
$mt = [System.Numerics.Matrix4x4]
$v4t = [System.Numerics.Vector4]
$v3t = [System.Numerics.Vector3]

Write-Output '--- Type shape and Identity ---'
$id = [System.Numerics.Matrix4x4]::Identity
$fldCount = $mt.GetFields().Count
$singleCount = @($mt.GetFields() | Where-Object { $_.FieldType.FullName -eq 'System.Single' }).Count
$idxPropCount = @($mt.GetProperties() | Where-Object { $_.GetIndexParameters().Count -gt 0 }).Count
Write-Output ('IsValueType = ' + $mt.IsValueType + ' | field count = ' + $fldCount + ' | Single fields = ' + $singleCount + ' | indexer properties = ' + $idxPropCount)
Write-Output ('Identity diagonal M11,M22,M33,M44 = ' + $id.M11 + ',' + $id.M22 + ',' + $id.M33 + ',' + $id.M44 + ' | IsIdentity = ' + $id.IsIdentity + ' (type ' + $id.IsIdentity.GetType().Name + ')')
Write-Output ('Reading $id[0,0] returns null? ' + ($null -eq $id[0,0]) + ' (no 2D indexer; use M11..M44 fields)')

Write-Output '--- Translation matrix and row-vector transform convention ---'
$t = [System.Numerics.Matrix4x4]::CreateTranslation(10, 20, 30)
Write-Output ('CreateTranslation(10,20,30): M41,M42,M43,M44 = ' + $t.M41 + ',' + $t.M42 + ',' + $t.M43 + ',' + $t.M44)
$pt = [System.Numerics.Vector4]::Transform([System.Numerics.Vector4]::new(1, 2, 3, 1), $t)
$dir = [System.Numerics.Vector4]::Transform([System.Numerics.Vector4]::new(0, 0, 1, 0), $t)
$v3p = [System.Numerics.Vector3]::Transform([System.Numerics.Vector3]::new(1, 2, 3), $t)
Write-Output ('Vector4 point (1,2,3,1) transformed -> (' + $pt.X + ',' + $pt.Y + ',' + $pt.Z + ',' + $pt.W + ')')
Write-Output ('Vector4 direction (0,0,1,0) transformed -> (' + $dir.X + ',' + $dir.Y + ',' + $dir.Z + ',' + $dir.W + ')')
Write-Output ('Vector3 point (1,2,3) transformed -> (' + $v3p.X + ',' + $v3p.Y + ',' + $v3p.Z + ')')

Write-Output '--- PowerShell operator support matrix vs static methods ---'
$addM = $id + $id
$subM = $t - $id
$r = [System.Numerics.Matrix4x4]::CreateRotationZ([Math]::PI / 2)
$mmOp = $t * $r
$mmSt = [System.Numerics.Matrix4x4]::Multiply($t, $r)
Write-Output ('$id + $id gives M11 = ' + $addM.M11 + ' | $t - $id gives M41 = ' + $subM.M41 + ' M11 = ' + $subM.M11)
Write-Output ('Matrix * Matrix operator works and Equals static Multiply? ' + $mmOp.Equals($mmSt) + ' | product M41 approx -20 within 1e-4? ' + ([Math]::Abs($mmOp.M41 - (-20)) -lt 1e-4))
foreach ($case in @('Vector4*Matrix', 'Matrix*Vector4')) {
    $errFull = 'NO_THROW'
    try {
        $v = [System.Numerics.Vector4]::new(1, 2, 3, 1)
        if ($case -eq 'Vector4*Matrix') { $null = $v * $t } else { $null = $t * $v }
    } catch {
        $errFull = $_.Exception.GetType().FullName
    }
    Write-Output ($case + ' operator in PS 5.1 -> ' + $errFull + ' (use Vector4::Transform instead)')
}

Write-Output '--- Composition order (left matrix acts first on row vector) ---'
$p = [System.Numerics.Vector4]::new(1, 0, 0, 1)
$s1 = [System.Numerics.Vector4]::Transform($p, $t)
$stepSeq = [System.Numerics.Vector4]::Transform($s1, $r)
$prodTR = [System.Numerics.Matrix4x4]::Multiply($t, $r)
$combinedTR = [System.Numerics.Vector4]::Transform($p, $prodTR)
$combinedRT = [System.Numerics.Vector4]::Transform($p, [System.Numerics.Matrix4x4]::Multiply($r, $t))
Write-Output ('sequential T then R -> (' + [Math]::Round($stepSeq.X,4) + ',' + [Math]::Round($stepSeq.Y,4) + ') | combined T*R -> (' + [Math]::Round($combinedTR.X,4) + ',' + [Math]::Round($combinedTR.Y,4) + ') | equal within 1e-4? ' + ([Math]::Abs($stepSeq.X - $combinedTR.X) -lt 1e-4 -and [Math]::Abs($stepSeq.Y - $combinedTR.Y) -lt 1e-4))
Write-Output ('combined R*T (different order) -> (' + [Math]::Round($combinedRT.X,4) + ',' + [Math]::Round($combinedRT.Y,4) + ') | TR != RT? ' + (-not $prodTR.Equals([System.Numerics.Matrix4x4]::Multiply($r, $t))))

Write-Output '--- Determinant and Invert (with [ref] pre-init requirement) ---'
$s = [System.Numerics.Matrix4x4]::CreateScale(2, 3, 4)
Write-Output ('GetDeterminant(): Identity=' + $id.GetDeterminant() + ' Translation=' + $t.GetDeterminant() + ' Scale(2,3,4)=' + $s.GetDeterminant())
$uninitThrew = $false
try { $null = $mt::Invert($t, [ref]$neverPredeclaredVar99) } catch { $uninitThrew = $true }
Write-Output ('Invert with un-initialized [ref] variable threw? ' + $uninitThrew)
$invT = [System.Numerics.Matrix4x4]::Identity
$okInv = $mt::Invert($t, [ref]$invT)
$fwd = [System.Numerics.Vector4]::Transform([System.Numerics.Vector4]::new(1, 2, 3, 1), $t)
$back = [System.Numerics.Vector4]::Transform($fwd, $invT)
Write-Output ('Invert(Translation) ok = ' + $okInv + ' | inv M41,M42,M43 = ' + $invT.M41 + ',' + $invT.M42 + ',' + $invT.M43 + ' | forward then inverse recovers (1,2,3) within 1e-4? ' + ([Math]::Abs($back.X - 1) -lt 1e-4 -and [Math]::Abs($back.Y - 2) -lt 1e-4 -and [Math]::Abs($back.Z - 3) -lt 1e-4))

$sing = [System.Numerics.Matrix4x4]::CreateScale(0, 1, 1)
$outSing = [System.Numerics.Matrix4x4]::Identity
$okSing = $mt::Invert($sing, [ref]$outSing)
Write-Output ('Invert(singular Scale(0,1,1)): returned ok = ' + $okSing + ' (NOT an exception!) | det = ' + $sing.GetDeterminant() + ' | output M11 overwritten to NaN? ' + [float]::IsNaN($outSing.M11))

Write-Output '--- Single precision residual, properties and other static helpers ---'
Write-Output ('RotZ(PI/2) M11 (Single precision cos residual) = ' + $r.M11.ToString('R') + ' (abs < 1e-6? ' + ([Math]::Abs($r.M11) -lt 1e-6) + ') | M12 = ' + $r.M12 + ' M21 = ' + $r.M21)
$t2 = [System.Numerics.Matrix4x4]::CreateTranslation(10, 20, 30)
$t2.Translation = [System.Numerics.Vector3]::new(5, 6, 7)
Write-Output ('After setting t.Translation = (5,6,7): M41,M42,M43 = ' + $t2.M41 + ',' + $t2.M42 + ',' + $t2.M43)
$tr = [System.Numerics.Matrix4x4]::Transpose([System.Numerics.Matrix4x4]::CreateTranslation(10, 20, 30))
Write-Output ('Transpose moves translation to M14,M24,M34 = ' + $tr.M14 + ',' + $tr.M24 + ',' + $tr.M34)
$su = [System.Numerics.Matrix4x4]::CreateScale(3)
Write-Output ('CreateScale(3) uniform M11,M22,M33,M44 = ' + $su.M11 + ',' + $su.M22 + ',' + $su.M33 + ',' + $su.M44)
$sigM = ($mt.GetMethods([System.Reflection.BindingFlags]'Static,Public') | Where-Object { $_.Name -eq 'Transform' } | ForEach-Object { ($_.GetParameters() | ForEach-Object { $_.ParameterType.Name }) -join ',' }) -join ' | '
Write-Output ('Matrix4x4.Transform overload signatures = ' + $sigM + ' (quaternion helper; vectors use Vector4::Transform!)')
$aM = [System.Numerics.Matrix4x4]::CreateScale(0)
$bM = [System.Numerics.Matrix4x4]::CreateScale(4)
$lp = [System.Numerics.Matrix4x4]::Lerp($aM, $bM, 0.5)
Write-Output ('Lerp(Scale(0), Scale(4), 0.5) -> M11=' + $lp.M11 + ' M44=' + $lp.M44 + ' | Equals op ($aM -eq $aM)? ' + ($aM -eq $aM) + ' Equals method? ' + $aM.Equals($bM))
```

| PowerShell 5.1 实测精确结果 | 形式与调用方式 | PowerShell 5.1 实测精确结果 |
|---|---|---|
| 类型与 16 个公开字段 | 值类型 struct；字段 `M11`..`M44` | 16 个字段类型全部是 `System.Single`（单精度 float）；字段行列编号从 1 开始，可直接读写 `$m.M11` |
| 下标访问 `$m[0,0]` | 二维下标语法 | 无二维索引器——`$id[0,0]` 返回 `$null` 不报错，读取元素必须用字段 `M11`..`M44` |
| `IsIdentity` 与 `Translation` 属性 | `$m.IsIdentity`（只读 bool）；`$m.Translation`（Vector3 可读写） | `IsIdentity` 是属性返回 `System.Boolean`（不加括号）；修改 `Translation` 立即同步 `M41,M42,M43` 字段且 `M44` 保持 1 |
| 平移矩阵字段位置 | `CreateTranslation(x, y, z)` | 平移值存放在第 4 行 `M41=x, M42=y, M43=z, M44=1`（不在 M14..M34 列） |
| 向量变换方法（位置点 vs 方向） | `Vector4::Transform(v, m)` 与 `Vector3::Transform(v3, m)` | 行向量右乘约定：`W=1` 位置点加平移（`(1,2,3,1)` 经 T(10,20,30) 得 `(11,22,33,1)`），`W=0` 方向向量不受平移影响（保持原值）；`Vector3.Transform` 自动按位置点处理 |
| PowerShell 运算符支持矩阵 | 矩阵间 `+ - *` vs 向量与矩阵相乘 | 同类型矩阵 `+`、`-`、`*` 均支持（矩阵 `*` 等于 `Multiply` 静态方法）；但 `Vector4 * Matrix` 与 `Matrix * Vector4` 在 PS 5.1 均抛 `MethodException`——向量变换用静态 `Vector4::Transform` |
| 矩阵复合顺序（左先作用） | `Multiply(A, B)`（或 `$a * $b`） | 行向量约定下乘积左边的矩阵先作用在向量上：`Transform(Transform(v, A), B)` 在 `1e-4` 容差内等于 `Transform(v, Multiply(A,B))`；矩阵乘法非交换（`T*R` 不等于 `R*T`） |
| 行列式 `GetDeterminant()` | 实例方法（带 `Get` 且需加括号） | 无 `.Determinant` 属性；`Identity` 得 1、平移矩阵得 1、`Scale(2,3,4)` 精确得 24、零缩放奇异阵得 0 |
| `Invert($m, [ref]$out)` 求逆 | 静态方法返回布尔；`$out` 必须预初始化后传 `[ref]` | 未预声明变量传 `[ref]` 在 PS 层报错；可逆矩阵返回 `$true` 且逆矩阵精确（平移逆偏移 `-10,-20,-30`）；奇异矩阵返回 `$false` 不抛异常，并把 `$out` 字段覆盖为 `NaN` |
| 单精度残差与容差 | 旋转矩阵三角字段（如 `RotZ(PI/2)`） | 单精度 `cos(π/2)` 约为 `-4.371139e-8`（绝对值 < 1e-6 非精确 0），`M12` 约 1、`M21` 约 -1；比较用 `1e-4` 或 `1e-5` 容差，角度参数用弧度 |
| 易混同名静态 `Transform` 方法 | `Matrix4x4` 类自己的 `Transform` 方法 | 反射重载签名为 `(Matrix4x4, Quaternion)`（四元数旋转矩阵辅助）——变换向量不要调它，用 `Vector4::Transform` / `Vector3::Transform` |
| 其他静态构造与运算方法 | `CreateScale` / `Transpose` / `Lerp` / `Add` / `Subtract` / `Negate` | `CreateScale(3)` 均匀缩放三轴但 `M44` 保持 1；`Transpose` 把平移从 M41..43 移到 `M14,M24,M34`；`Lerp` 逐字段线性插值（`Lerp(Scale0, Scale4, 0.5)` 得 `M11=2, M44=1`）；`Negate` 全字段取负 |

## 实战场景：批量坐标变换点云数据、按「局部->世界」顺序合成刚体变换矩阵与可逆性安全校验

在工程脚本里用 `Matrix4x4` 处理几何变换，最容易出错的不是 API 不会调，而是**变换顺序搞反、W 分量混用和奇异矩阵 NaN 污染**这三件事。结合本文实测给一套可直接落地的工程流程。

**1. 定义刚体变换链：用「局部 -> 世界」从左到右顺序组装，并用已知基准点自测。** 例如机械臂/3D 打印平台/相机标定里一个零件局部点 `p_local` 要经过「先绕自身 Z 轴旋转 `θ`（Rz），再绕 X 轴旋转 `α`（Rx），最后整体平移到安装位置 `(tx, ty, tz)`（T）」映射到世界坐标。按本文实测的「行向量约定下从左到右依次作用」规则：
- 合成矩阵用 `M = [Matrix4x4]::Multiply([Matrix4x4]::Multiply($rz, $rx), $t)`（从左到右排列就是 Rz、Rx、T 的作用先后顺序；用矩阵 `*` 运算符写 `$rz * $rx * $t` 顺序也一样，但静态 `Multiply` 更不易看错）。
- 变换一批三维点坐标：对每个三维点用 `[System.Numerics.Vector3]::Transform($p, $m)`（内部按位置点 W=1 处理，平移自动生效）；若点存在 `Vector4` 数组里，确保位置点 `W` 设为 `1`，方向向量（如零件朝向轴 `[Vector4]::new(0,0,1,0)`）`W` 设为 `0` 再用 `Vector4::Transform` 只旋转不平移方向。
- **上线前写一个自检基准点验证朝向是否符合预期**：比如局部点 `(1,0,0)` 经过你的 `M` 变换后，手工心算或打印 `X, Y, Z` 数值四舍五入 4 位小数看是不是落在你预期方向——如果点飞到了奇怪的地方（像平移和旋转顺序反了导致 `(-20, 11)` 之类结果），马上交换 `Multiply` 参数顺序修正，比翻抽象矩阵公式快得多。另外检查 `M` 的 `IsIdentity` 属性（不加括号）可以确认未变换默认矩阵是否真是单位矩阵。

**2. 处理外部软件（如三维建模工具）导出的矩阵：分清行主序/列主序与转置。** 很多 3D 软件（OpenGL 风格列主序数组 vs DirectX/Unity 风格行主序）导出 16 个浮点数组时排列顺序不同：
- `Matrix4x4` 字段命名是行主序的（第一行 `M11,M12,M13,M14`，平移在最后一行 `M41,M42,M43`）。如果外部工具给你的 16 个数字里平移量出现在**第 4、8、12 个数字**（即索引 3、7、11 位置），那它的平移放在最后一列（列向量约定），直接按 `M11..M44` 顺序填进 `Matrix4x4` 后会发现平移跑到了 `M14, M24, M34`（本文实测 `Transpose` 把这两者互换！）——这时候对组装好的矩阵调一次 `[Matrix4x4]::Transpose($m)` 就能转换到 `Matrix4x4` 的行向量约定（只要确认对方其余旋转部分的转置方向也跟手性一致——对于纯刚体旋转矩阵正交阵，转置也恰好等于逆旋转）。先用一个已知测试点（比如原点附近一个已知偏移点）验证导入后平移与旋转方向是否正确，再用 `Vector3::Transform` 批量跑数据。
- 逐元素组装矩阵时直接给公开字段赋值（例如 `$m = [System.Numerics.Matrix4x4]::Identity` 然后 `$m.M11 = 1.2; $m.M12 = 0.5` 等），不要试图用 `$m[0,1]` 下标（返回空无效）。

**3. 求逆解算（已知世界坐标反推局部坐标）的安全检查清单。** 已知一个变换矩阵 `M` 想把世界空间坐标反变换回物体局部空间（逆运动学或逆映射常见需求），用 `Invert` 时必须严格按这个顺序写：
1. 先检查行列式量级是否过接近 0（虽然 `Invert` 内部自己会判奇异返回 `$false`，但提前读 `GetDeterminant()` 做日志记录有助于诊断「哪一步缩放/矩阵退化了」——例如缩放因子设了 0 时 det 为 0）。
2. 预初始化输出变量 `$inv = [System.Numerics.Matrix4x4]::Identity`，调用 `$ok = [System.Numerics.Matrix4x4]::Invert($m, [ref]$inv)`（一定要先给 `$inv` 赋初值，否则 PowerShell 在绑定 `[ref]` 参数阶段就抛错）。
3. **强制检查 `$ok`**：`if (-not $ok) { throw "矩阵不可逆（奇异矩阵，det=$($m.GetDeterminant())），无法求逆变换" }`——绝不在 `$ok` 为 `$false` 时继续使用 `$inv`（此时 `$inv` 元素已被底层填成 `NaN`，继续算坐标会静默污染全部结果且不会报错中断）。也可以在拿到 `$inv` 后用 `[float]::IsNaN($inv.M11)` 做一次额外防御性断言（尤其在处理含多级矩阵连乘可能累积出无穷大/NaN 元素的链路时，输入矩阵本身若含 NaN 即使返回结果也可做 `[float]::IsNaN` 快速体检）。
4. 验证往返精度：取几个测试点 `p` 做 `Vector3::Transform(Vector3::Transform(p, m), inv)`（或 `Vector4` 版本）看是否与 `p` 在 `1e-4` 容差内重合——既验证了 `Invert` 本身正确也顺手验证了你输入的矩阵方向/行列约定没填反！

**4. 浮点显示与精度容差规范。** 因为字段是 `System.Single` 单精度，把结果输出到 CSV/JSON 报告前建议按业务精度格式化（例如角度或坐标保留 4-6 位小数 `[Math]::Round($v, 6)`），避免把 `-4.371139E-08` 这种单精度三角函数噪声直接写进交付数据让客户以为「90 度角算出来余弦不是 0」；做单位/坐标相等断言统一写辅助函数 `Test-Near($a, $b, $tol = 1e-4)`（内部 `return ([Math]::Abs($a - $b) -le $tol)`）逐字段比较，不要用 `-eq` 或 `.Equals` 精确相等判断两个经过多步矩阵乘法的计算结果。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Numerics
$script:checks = [ordered]@{}
$script:order = [System.Collections.ArrayList]::new()
function Add-Check([string]$name, $scriptBlock) {
    $ok = $false
    try {
        $res = @(& $scriptBlock)
        $ok = ($res.Count -eq 1 -and [bool]$res[0])
    } catch { $ok = $false }
    $script:checks[$name] = $ok
    $null = $script:order.Add($name)
}
$mt = [System.Numerics.Matrix4x4]
$v4t = [System.Numerics.Vector4]
$v3t = [System.Numerics.Vector3]

Add-Check 'matrix4x4_is_valuetype_with_16_single_fields_and_no_2d_indexer_bool' {
    $flds = $mt.GetFields()
    $names = @($flds | ForEach-Object { $_.Name })
    $typesSingle = @($flds | Where-Object { $_.FieldType.FullName -eq 'System.Single' }).Count
    $id = [System.Numerics.Matrix4x4]::Identity
    $noIndexer = ($mt.GetDefaultMembers().Count -eq 0 -or @($mt.GetProperties() | Where-Object { $_.GetIndexParameters().Count -gt 0 }).Count -eq 0)
    $id.M11 -eq 1 -and $typesSingle -eq 16 -and $flds.Count -eq 16 -and ($names -contains 'M44') -and ($null -eq $id[0,0]) -and $noIndexer
}

Add-Check 'identity_fields_and_isidentity_boolean_property_bool' {
    $id = [System.Numerics.Matrix4x4]::Identity
    $id.M11 -eq 1 -and $id.M22 -eq 1 -and $id.M33 -eq 1 -and $id.M44 -eq 1 -and
        $id.M12 -eq 0 -and $id.M21 -eq 0 -and $id.M41 -eq 0 -and $id.IsIdentity -eq $true -and $id.IsIdentity.GetType().FullName -eq 'System.Boolean'
}

Add-Check 'create_translation_places_offsets_in_row4_m41_m42_m43_m44_1_bool' {
    $t = [System.Numerics.Matrix4x4]::CreateTranslation(10, 20, 30)
    $t.M41 -eq 10 -and $t.M42 -eq 20 -and $t.M43 -eq 30 -and $t.M44 -eq 1 -and $t.M11 -eq 1 -and $t.M14 -eq 0 -and (-not $t.IsIdentity)
}

Add-Check 'vector4_transform_row_vector_convention_point_w1_moves_and_dir_w0_unchanged_bool' {
    $t = [System.Numerics.Matrix4x4]::CreateTranslation(10, 20, 30)
    $pt = [System.Numerics.Vector4]::Transform([System.Numerics.Vector4]::new(1, 2, 3, 1), $t)
    $dir = [System.Numerics.Vector4]::Transform([System.Numerics.Vector4]::new(0, 0, 1, 0), $t)
    $pt.X -eq 11 -and $pt.Y -eq 22 -and $pt.Z -eq 33 -and $pt.W -eq 1 -and
        $dir.X -eq 0 -and $dir.Y -eq 0 -and $dir.Z -eq 1 -and $dir.W -eq 0
}

Add-Check 'vector3_transform_applies_translation_as_point_bool' {
    $t = [System.Numerics.Matrix4x4]::CreateTranslation(10, 20, 30)
    $v = [System.Numerics.Vector3]::Transform([System.Numerics.Vector3]::new(1, 2, 3), $t)
    $v.X -eq 11 -and $v.Y -eq 22 -and $v.Z -eq 33
}

Add-Check 'ps_operator_add_sub_matrix_works_but_vector_times_matrix_operator_throws_bool' {
    $id = [System.Numerics.Matrix4x4]::Identity
    $addM = $id + $id
    $t = [System.Numerics.Matrix4x4]::CreateTranslation(10, 20, 30)
    $subM = $t - $id
    $vOpThrewMethodEx = $false
    try {
        $v = [System.Numerics.Vector4]::new(1, 2, 3, 1)
        $null = $v * $t
    } catch {
        if ($_.Exception.GetType().FullName -eq 'System.Management.Automation.MethodException') { $vOpThrewMethodEx = $true }
    }
    ($addM.M11 -eq 2 -and $addM.M22 -eq 2) -and ($subM.M41 -eq 10 -and $subM.M11 -eq 0) -and $vOpThrewMethodEx
}

Add-Check 'matrix_times_matrix_operator_works_and_equals_static_multiply_bool' {
    $t = [System.Numerics.Matrix4x4]::CreateTranslation(10, 20, 30)
    $r = [System.Numerics.Matrix4x4]::CreateRotationZ([Math]::PI / 2)
    $opM = $t * $r
    $stM = [System.Numerics.Matrix4x4]::Multiply($t, $r)
    $opM.Equals($stM) -and ([Math]::Abs($opM.M41 - (-20)) -lt 1e-4)
}

Add-Check 'composition_order_left_matrix_acts_first_on_row_vector_bool' {
    $t = [System.Numerics.Matrix4x4]::CreateTranslation(10, 20, 30)
    $r = [System.Numerics.Matrix4x4]::CreateRotationZ([Math]::PI / 2)
    $p = [System.Numerics.Vector4]::new(1, 0, 0, 1)
    $s1 = [System.Numerics.Vector4]::Transform($p, $t)
    $s2 = [System.Numerics.Vector4]::Transform($s1, $r)
    $combined = [System.Numerics.Vector4]::Transform($p, [System.Numerics.Matrix4x4]::Multiply($t, $r))
    # Also different from R then T
    $otherOrder = [System.Numerics.Vector4]::Transform($p, [System.Numerics.Matrix4x4]::Multiply($r, $t))
    ([Math]::Abs($s2.X - $combined.X) -lt 1e-4) -and ([Math]::Abs($s2.Y - $combined.Y) -lt 1e-4) -and
        ([Math]::Abs($s2.X - $otherOrder.X) -gt 1)
}

Add-Check 'getdeterminant_method_values_exact_identity_translation_scale_bool' {
    $id = [System.Numerics.Matrix4x4]::Identity
    $t = [System.Numerics.Matrix4x4]::CreateTranslation(10, 20, 30)
    $s = [System.Numerics.Matrix4x4]::CreateScale(2, 3, 4)
    $id.GetDeterminant() -eq 1 -and $t.GetDeterminant() -eq 1 -and $s.GetDeterminant() -eq 24
}

Add-Check 'invert_ref_out_param_requires_preinit_and_roundtrip_recovers_point_bool' {
    $t = [System.Numerics.Matrix4x4]::CreateTranslation(10, 20, 30)
    $uninitThrew = $false
    try { $null = $mt::Invert($t, [ref]$uninitVarXYZ) } catch { $uninitThrew = $true }
    $invOut = [System.Numerics.Matrix4x4]::Identity
    $ok = $mt::Invert($t, [ref]$invOut)
    $orig = [System.Numerics.Vector4]::new(1, 2, 3, 1)
    $fwd = [System.Numerics.Vector4]::Transform($orig, $t)
    $back = [System.Numerics.Vector4]::Transform($fwd, $invOut)
    $uninitThrew -and $ok -and $invOut.M41 -eq -10 -and $invOut.M42 -eq -20 -and $invOut.M43 -eq -30 -and
        ([Math]::Abs($back.X - 1) -lt 1e-4) -and ([Math]::Abs($back.Y - 2) -lt 1e-4) -and ([Math]::Abs($back.Z - 3) -lt 1e-4)
}

if ($script:order.Count -ne 10) { throw ('Expected 10 checks, got ' + $script:order.Count) }
foreach ($k in $script:order) {
    $v = if ($script:checks[$k]) { 'true' } else { 'false' }
    Write-Output ($k + '=' + $v)
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
matrix4x4_is_valuetype_with_16_single_fields_and_no_2d_indexer_bool=true
identity_fields_and_isidentity_boolean_property_bool=true
create_translation_places_offsets_in_row4_m41_m42_m43_m44_1_bool=true
vector4_transform_row_vector_convention_point_w1_moves_and_dir_w0_unchanged_bool=true
vector3_transform_applies_translation_as_point_bool=true
ps_operator_add_sub_matrix_works_but_vector_times_matrix_operator_throws_bool=true
matrix_times_matrix_operator_works_and_equals_static_multiply_bool=true
composition_order_left_matrix_acts_first_on_row_vector_bool=true
getdeterminant_method_values_exact_identity_translation_scale_bool=true
invert_ref_out_param_requires_preinit_and_roundtrip_recovers_point_bool=true
```

![PowerShell Matrix4x4 实测：单精度字段、行向量左先变换与 `Invert` NaN 陷阱 终端实测输出截图](/images/ps-matrix4x4-transform-invert-single-precision-output.png)

基础脚本在 Windows PowerShell 5.1 独立沙盒子进程运行（`Add-Type -AssemblyName System.Numerics`），全部纯内存数值计算，所有预期抛错用 `try/catch` 捕获不外泄 stderr，10 个检查键全部输出 `true`。
- `matrix4x4_is_valuetype_with_16_single_fields_and_no_2d_indexer_bool=true` 确认 `Matrix4x4` 是值类型，有 16 个公开字段且全部类型为 `System.Single`，无二维索引器属性（`$id[0,0]` 返回 `$null`）。
- `identity_fields_and_isidentity_boolean_property_bool=true` 验证单位矩阵对角 `M11..M44` 均为 1、非对角为 0，`IsIdentity` 属性（不加括号）返回 `System.Boolean` 的 `$true`。
- `create_translation_places_offsets_in_row4_m41_m42_m43_m44_1_bool=true` 证明平移值存放在最后一行 「M41=10, M42=20, M43=30, M44=1」（非 `M14` 列），且 `IsIdentity` 为 False。
- `vector4_transform_row_vector_convention_point_w1_moves_and_dir_w0_unchanged_bool=true` 验证 `Vector4.Transform` 对 「W=1」 位置点加上平移得 `(11,22,33,1)`，对 「W=0」 方向向量保持不变得 `(0,0,1,0)`。
- `vector3_transform_applies_translation_as_point_bool=true` 确认 `Vector3.Transform` 自动按位置点语义应用平移（`(1,2,3)` 变为 `(11,22,33)`）。
- `ps_operator_add_sub_matrix_works_but_vector_times_matrix_operator_throws_bool=true` 实测运算符矩阵：矩阵 `+`、`-` 运算符正常计算字段值，而向量 `$v * $t` 在 PS 5.1 下抛 `System.Management.Automation.MethodException`。
- `matrix_times_matrix_operator_works_and_equals_static_multiply_bool=true` 确认矩阵乘矩阵运算符 `$t * $r` 可用且与静态 `Multiply($t, $r)` 相等，乘积 `M41` 在 `1e-4` 容差内为 -20。
- `composition_order_left_matrix_acts_first_on_row_vector_bool=true` 验证行向量左先作用规则：先 `Transform(p, T)` 再 `Transform` R 与直接 `Transform(p, Multiply(T, R))` 结果在 `1e-4` 容差内一致，而与 `Multiply(R, T)` 顺序结果显著不同。
- `getdeterminant_method_values_exact_identity_translation_scale_bool=true` 核对方法名 `GetDeterminant()` 返回值：单位阵 1、平移阵 1、`Scale(2,3,4)` 精确为 24。
- `invert_ref_out_param_requires_preinit_and_roundtrip_recovers_point_bool=true` 验证未初始化 `[ref]` 变量传入 `Invert` 抛错；预初始化后求逆返回 `$true`，平移逆矩阵偏移为 `-10,-20,-30` 且往返变换恢复原点。

## 常见报错与排查对照

`Matrix4x4` 字段、方法、运算符与变换行为实测速查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 写 `$m[0, 0]` 读取矩阵左上元素 | 无二维索引器导致 `$m[0,0]` 返回 `$null`，参与数值计算时当 0 静默算错 | 用字段 `$m.M11`..`$m.M44` 读写元素（注意行列编号从 1 开始） |
| 写 `$v * $t` 或 `$t * $v` 做向量与矩阵相乘 | PowerShell 5.1 跨类型运算符重载解析失败抛 `MethodException` | 改用静态方法 `[System.Numerics.Vector4]::Transform($v, $t)` 或 `[Vector3]::Transform` |
| 按列向量约定把「先旋转后平移」写成 `T * R` | `Matrix4x4` 是行向量右乘，乘积左边矩阵先作用，写反导致点轨迹完全不同 | 按「从左到右即作用顺序」写 `Multiply(R, T)`（左 R 先转右 T 后移）并用测试点自测验证 |
| 用属性 `$m.Determinant` 读行列式 | 不存在该属性（行列式是方法 `GetDeterminant()`），PS 读不存在属性静默返回 `$null` | 调用 `$m.GetDeterminant()` 实例方法 |
| 调 `Invert` 不检查返回布尔直接拿 `$out` 继续算，或未初始化 `[ref]` 变量 | 奇异矩阵返回 false 并把 `$out` 写成 NaN 静默污染下游全部坐标；未初始化变量传 `[ref]` 直接报错 | 先 `$out = [Matrix4x4]::Identity` 预初始化，接收 `$ok` 并在 `if ($ok)` 为真时才使用 `$out` |
| 用 `-eq` 或 `.Equals` 判断两个多步运算后的矩阵是否相等 | `Single` 单精度存在浮点舍入残差，精确相等判断容易误判 | 逐元素用 `Math.Abs(a.Mij - b.Mij) -lt 1e-4` 容差判断相等性 |

## 进阶验证：奇异矩阵 `Invert` 输出 NaN、`Single` 精度残差、`Translation` 属性、`CreateScale` M44、转置与静态加减乘、非交换性、行主序乘法公式、`Transform` 重载签名、Lerp/Equals

进阶脚本覆盖数值安全边界（NaN 传播、单精度残差）、属性封装与易混 API 签名辨别。

```powershell
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Numerics
$script:checks = [ordered]@{}
$script:order = [System.Collections.ArrayList]::new()
function Add-Check([string]$name, $scriptBlock) {
    $ok = $false
    try {
        $res = @(& $scriptBlock)
        $ok = ($res.Count -eq 1 -and [bool]$res[0])
    } catch { $ok = $false }
    $script:checks[$name] = $ok
    $null = $script:order.Add($name)
}
$mt = [System.Numerics.Matrix4x4]
$v4t = [System.Numerics.Vector4]
$v3t = [System.Numerics.Vector3]

Add-Check 'invert_singular_matrix_returns_false_and_overwrites_output_with_nan_bool' {
    $sing = [System.Numerics.Matrix4x4]::CreateScale(0, 1, 1)
    $out = [System.Numerics.Matrix4x4]::Identity
    $ok = $mt::Invert($sing, [ref]$out)
    ($ok -eq $false) -and ($sing.GetDeterminant() -eq 0) -and ([float]::IsNaN($out.M11)) -and ([float]::IsNaN($out.M22))
}

Add-Check 'rotationz_fields_and_single_precision_float_residual_bool' {
    $r = [System.Numerics.Matrix4x4]::CreateRotationZ([Math]::PI / 2)
    # cos(pi/2) in single precision is ~ -4.371139e-8 not exact zero, sin is 1 and -1
    $isSingle = $r.M11.GetType().FullName -eq 'System.Single'
    $m11Small = [Math]::Abs($r.M11) -lt 1e-6
    $m12One = [Math]::Abs($r.M12 - 1) -lt 1e-6
    $m21NegOne = [Math]::Abs($r.M21 + 1) -lt 1e-6
    $m22Small = [Math]::Abs($r.M22) -lt 1e-6
    $detNearOne = [Math]::Abs($r.GetDeterminant() - 1) -lt 1e-5
    $isSingle -and $m11Small -and $m12One -and $m21NegOne -and $m22Small -and $detNearOne
}

Add-Check 'translation_property_get_set_updates_m41_m42_m43_bool' {
    $t = [System.Numerics.Matrix4x4]::CreateTranslation(10, 20, 30)
    $before = $t.Translation
    $t.Translation = [System.Numerics.Vector3]::new(5, 6, 7)
    $after = $t.Translation
    $before.X -eq 10 -and $before.Z -eq 30 -and $after.X -eq 5 -and $after.Y -eq 6 -and $after.Z -eq 7 -and
        $t.M41 -eq 5 -and $t.M42 -eq 6 -and $t.M43 -eq 7 -and $t.M44 -eq 1
}

Add-Check 'create_scale_uniform_3_keeps_m44_1_and_3arg_scale_anisotropic_bool' {
    $su = [System.Numerics.Matrix4x4]::CreateScale(3)
    $sa = [System.Numerics.Matrix4x4]::CreateScale(2, 3, 4)
    ($su.M11 -eq 3 -and $su.M22 -eq 3 -and $su.M33 -eq 3 -and $su.M44 -eq 1 -and $su.M12 -eq 0) -and
        ($sa.M11 -eq 2 -and $sa.M22 -eq 3 -and $sa.M33 -eq 4 -and $sa.M44 -eq 1 -and $sa.GetDeterminant() -eq 24)
}

Add-Check 'transpose_moves_translation_row_to_column_m14_m24_m34_bool' {
    $t = [System.Numerics.Matrix4x4]::CreateTranslation(10, 20, 30)
    $tr = [System.Numerics.Matrix4x4]::Transpose($t)
    $tr.M14 -eq 10 -and $tr.M24 -eq 20 -and $tr.M34 -eq 30 -and $tr.M41 -eq 0 -and $tr.M42 -eq 0 -and $tr.M43 -eq 0
}

Add-Check 'matrix_add_sub_multiply_static_methods_match_expected_fields_bool' {
    $id = [System.Numerics.Matrix4x4]::Identity
    $a = [System.Numerics.Matrix4x4]::Add($id, $id)
    $b = [System.Numerics.Matrix4x4]::Subtract($a, $id)
    $m = [System.Numerics.Matrix4x4]::Multiply($id, [System.Numerics.Matrix4x4]::CreateScale(5))
    ($a.M11 -eq 2 -and $b.M11 -eq 1 -and $b.M44 -eq 1) -and ($m.M11 -eq 5 -and $m.M44 -eq 1)
}

Add-Check 'matrix_multiply_noncommutative_tr_not_equal_rt_bool' {
    $t = [System.Numerics.Matrix4x4]::CreateTranslation(10, 20, 30)
    $r = [System.Numerics.Matrix4x4]::CreateRotationZ([Math]::PI / 2)
    $m1 = [System.Numerics.Matrix4x4]::Multiply($t, $r)
    $m2 = [System.Numerics.Matrix4x4]::Multiply($r, $t)
    (-not $m1.Equals($m2)) -and (-not $m1.M41 -eq $m2.M41 -or -not ($m1.M42 -eq $m2.M42))
}

Add-Check 'row_major_matrix_element_formula_m11_equals_sum_a1k_bk1_bool' {
    $t = [System.Numerics.Matrix4x4]::CreateTranslation(1, 2, 3)
    $s = [System.Numerics.Matrix4x4]::CreateScale(2, 4, 5)
    $p = [System.Numerics.Matrix4x4]::Multiply($t, $s)
    # Row-major product: C[i,j] = sum_k A[i,k]*B[k,j]; check M41 (translation row * scale cols) and M11
    $expM41 = $t.M41 * $s.M11 + $t.M42 * $s.M21 + $t.M43 * $s.M31 + $t.M44 * $s.M41
    $expM11 = $t.M11 * $s.M11
    ([Math]::Abs($p.M41 - $expM41) -lt 1e-5) -and ([Math]::Abs($p.M11 - $expM11) -lt 1e-5) -and $p.M41 -eq 2
}

Add-Check 'matrix4x4_transform_static_method_is_quaternion_rotation_not_vector_transform_bool' {
    # Matrix4x4.Transform overload parameter types are (Matrix4x4, Quaternion) - NOT vector
    $tMethods = $mt.GetMethods([System.Reflection.BindingFlags]'Static,Public') | Where-Object { $_.Name -eq 'Transform' }
    $sigs = @($tMethods | ForEach-Object { ($_.GetParameters() | ForEach-Object { $_.ParameterType.Name }) -join ',' })
    ($sigs.Count -ge 1) -and ($sigs -contains 'Matrix4x4,Quaternion') -and ($sigs -notcontains 'Vector4,Matrix4x4')
}

Add-Check 'lerp_and_negate_and_equality_operators_basic_behavior_bool' {
    $a = [System.Numerics.Matrix4x4]::CreateScale(0)
    $b = [System.Numerics.Matrix4x4]::CreateScale(4)
    $lp = [System.Numerics.Matrix4x4]::Lerp($a, $b, 0.5)
    $ng = [System.Numerics.Matrix4x4]::Negate($b)
    $eqTrue = ($a -eq $a)
    ($lp.M11 -eq 2 -and $lp.M44 -eq 1) -and ($ng.M11 -eq -4) -and $eqTrue -and ($a.Equals($b) -eq $false)
}

if ($script:order.Count -ne 10) { throw ('Expected 10 checks, got ' + $script:order.Count) }
foreach ($k in $script:order) {
    $v = if ($script:checks[$k]) { 'true' } else { 'false' }
    Write-Output ($k + '=' + $v)
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
invert_singular_matrix_returns_false_and_overwrites_output_with_nan_bool=true
rotationz_fields_and_single_precision_float_residual_bool=true
translation_property_get_set_updates_m41_m42_m43_bool=true
create_scale_uniform_3_keeps_m44_1_and_3arg_scale_anisotropic_bool=true
transpose_moves_translation_row_to_column_m14_m24_m34_bool=true
matrix_add_sub_multiply_static_methods_match_expected_fields_bool=true
matrix_multiply_noncommutative_tr_not_equal_rt_bool=true
row_major_matrix_element_formula_m11_equals_sum_a1k_bk1_bool=true
matrix4x4_transform_static_method_is_quaternion_rotation_not_vector_transform_bool=true
lerp_and_negate_and_equality_operators_basic_behavior_bool=true
```

前三条聚焦求逆安全与单精度特征：`invert_singular_matrix_returns_false_and_overwrites_output_with_nan_bool=true` 对 `CreateScale(0,1,1)` 调用 `Invert` 确认返回布尔 `$false`（不抛异常）、行列式为 0，且输出参数里的 `M11`、`M22` 被覆盖为 `NaN`（`[float]::IsNaN` 为 True）；`rotationz_fields_and_single_precision_float_residual_bool=true` 验证 `M11` 字段类型为 `System.Single`，90 度旋转 `M11`/`M22` 绝对值小于 `1e-6`（存在约 `-4.37e-8` 单精度残差）而 `M12` 约 1、`M21` 约 -1、行列式在 `1e-5` 内接近 1；`translation_property_get_set_updates_m41_m42_m43_bool=true` 验证 `.Translation` 属性可读写且修改它立即同步 `M41,M42,M43` 字段而 `M44` 保持 1。
第四到第七条验证构造、转置、运算与交换律：`create_scale_uniform_3_keeps_m44_1_and_3arg_scale_anisotropic_bool=true` 确认 `CreateScale(3)` 三轴均匀缩放但 `M44` 为 1，三参 `CreateScale(2,3,4)` 各轴独立且行列式为 24；`transpose_moves_translation_row_to_column_m14_m24_m34_bool=true` 验证 `Transpose` 把第 4 行的 10,20,30 移到 `M14,M24,M34` 并把 `M41..M43` 归零；`matrix_add_sub_multiply_static_methods_match_expected_fields_bool=true` 验证静态 `Add`、`Subtract`、`Multiply` 方法的元素结果与预期一致；`matrix_multiply_noncommutative_tr_not_equal_rt_bool=true` 确认 `T*R` 与 `R*T` 两个乘积矩阵 `.Equals` 为 false 不相等。
最后三条验证乘法公式与同名 API 区分：`row_major_matrix_element_formula_m11_equals_sum_a1k_bk1_bool=true` 按行主序公式 `C[i,j]=Σ A[i,k]B[k,j]` 手算乘积 `M41` 与 `M11` 并与 `Multiply` 结果对拍一致；`matrix4x4_transform_static_method_is_quaternion_rotation_not_vector_transform_bool=true` 反射证明 `Matrix4x4.Transform` 的签名是 `(Matrix4x4, Quaternion)`（不是变换向量的方法），向量变换应调 `Vector4.Transform`/`Vector3.Transform`；`lerp_and_negate_and_equality_operators_basic_behavior_bool=true` 验证 `Lerp` 按系数 0.5 插值线性缩放项、`Negate` 取负元素，以及 `-eq` 对同值矩阵为真、`.Equals` 对不同缩放矩阵为 false。

## 注意事项与适用边界

- `Invert` 返回 `$false` 时输出参数里的矩阵元素已被底层写成 `NaN`——即使调用前你把它初始化成了单位矩阵也一样被覆盖；必须先判断返回布尔 `$ok` 再使用输出矩阵，并可在关键节点用 `[float]::IsNaN` 做数值体检。
- `Matrix4x4` 字段是 `System.Single` 单精度（约 7 位十进制有效位）：处理百万级大地坐标再做旋转平移时绝对舍入误差会放大，不适合要求 `1e-10` 级精度的测绘或精密科学计算——需要双精度请用自写 double 矩阵或专门数值库。
- 方向向量/法线与位置点不能混用带平移的位置变换：三维向量想只旋转不平移请显式用 `Vector4` 且设第 4 分量 `W=0` 再调 `Vector4::Transform`；非均匀缩放下的法线方向严格变换还需使用线性部分的逆转置矩阵而非直接乘原矩阵。
- 使用透视投影矩阵（如 `CreatePerspectiveFieldOfView`）变换后 `W` 分量不再是 1：计算视口坐标需手动用变换后的 `X/W`、`Y/W` 做透视除法，`Vector3::Transform` 不会替你按透视除法归一化（`Vector3::Transform` 适用于仿射变换）。
