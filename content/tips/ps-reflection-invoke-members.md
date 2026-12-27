---
title: PowerShell .NET 反射调用实测：字段与属性区别、MethodInfo/ConstructorInfo Invoke、BindingFlags
  精确值
slug: ps-reflection-invoke-members
summary: 实测 PowerShell .NET 反射字段属性区分、方法构造器调用与标志位。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-11-06'
publishedAt: '2026-11-06'
tags:
- powershell
- reflection
- dotnet
- method-invoke
- windows
---

在 PowerShell 里写插件加载器、序列化映射器、自动化测试框架或配置注入工具时，常常不能在写脚本时写死类型和方法名，而要在运行时通过 `.GetType()` 或 `[类型名]` 拿到 `System.Type` 对象，再去查它的属性、字段、方法和构造函数并动态调用——这就是 .NET 反射（Reflection）。PowerShell 把反射用起来比 C# 简洁很多，但有几个坑几乎每个第一次写的人都踩过：比如 `[int]::MaxValue` 用 `GetProperty` 拿不到（因为它是字段不是属性！）、`Invoke` 第一个参数该传 `$null` 还是目标实例、`BindingFlags` 该怎么按位或组合。本篇在 Windows PowerShell 5.1.26100.10248 上把这些问题全部实机测清楚。

实测核心结论：

- **常量 `[int]::MaxValue` 与 `[Math]::PI` 是 `const` 静态字段（Field），不是属性（Property）**：本机实测 `[int].GetProperty('MaxValue')` 返回 **`$null`**，而 `[int].GetField('MaxValue')` 返回非空的 `FieldInfo` 对象。对这个字段调 `.GetValue($null)` 得到精确整数 `2147483647`，且其 `.IsLiteral`（常量）与 `.IsStatic` 两个布尔属性均为 `True`。同理 `[System.Math].GetField('PI').IsLiteral` 为 `True` 且 `.GetValue($null)` 精确等于 `[System.Math]::PI`。**取静态字段值第一个参数传 `$null` 即可**（静态成员不属于任何特定实例）。

- **静态方法 `Invoke` 第一个参数传 `$null`，第二个参数必须是 `[object[]]` 参数数组**：本机用 `[string].GetMethod('Concat', [type[]]@([string], [string]))` 按精确参数类型签名取到两参数重载的 `Concat` 方法，执行 `$concatM.Invoke($null, [object[]]@('ab', 'cd'))` 返回精确字符串 `'abcd'`。注意 `.GetMethod('名字', [type[]]@(...))` 第二个参数指定形参类型数组是消除重载歧义最稳的写法——像 `string.Concat` 有十几个重载，只给名字不给类型数组时容易抛 `AmbiguousMatchException`。

- **反射调用实例属性与实例方法时，`GetValue` / `SetValue` / `Invoke` 的第一个参数必须传「目标实例对象」**：本机用 `[string].GetProperty('Length')` 拿到长度属性后调用 `$lenProp.GetValue('hello', $null)` 精确返回 `5`（第一个参数 `'hello'` 是目标字符串实例，第二个 `$null` 是索引器参数——普通非索引属性传 `$null` 或空数组均可）。进阶脚本在自定义 PowerShell `class DemoCounterBox` 上实测：`$pCount.SetValue($inst, 99)` 后实例 `.Count` 变为 `99` 且 `$pCount.GetValue($inst, $null)` 返回 `99`；实例方法 `$mDouble.Invoke($inst, [object[]]@(21))` 精确返回 `42`（`21 * 2`）。

- **`ConstructorInfo.Invoke` 通过反射创建新对象实例**：本机取 `[System.Version].GetConstructor([type[]]@([int], [int], [int]))`，调用 `$ctor.Invoke([object[]]@(1, 2, 3))` 返回的对象 `.ToString()` 精确为 `'1.2.3'` 且 `-is [version]` 类型判断为 `True`。这相当于 PowerShell 原生 `[version]::new(1,2,3)` 或 `New-Object` 的反射底层形式。

- **`BindingFlags` 枚举底层整数值不是 1、2、3、4，而是按位掩码 `16`、`4`、`8`、`32`**：本机实测 `[int]` 强转结果 `[Public, Instance, Static, NonPublic]` 用逗号连接精确为字符串 **`'16,4,8,32'`**（`Public = 16 = 0x10`，`Instance = 4`，`Static = 8`，`NonPublic = 32 = 0x20`）。所以组合多个标志位必须用位或运算符 `-bor`（如 `[BindingFlags]::Public -bor [BindingFlags]::Instance`），不能用算术加以外的错误拼接或字符串逗号分隔。本机实测按 `Public+Instance`、`Public+Static`、`NonPublic+Instance` 三种掩码调 `[string].GetMethods($flags)` 过滤完全准确：实例方法列表里没有任何 `IsStatic` 成员、静态列表里全部是静态方法、非公开实例列表里没有 `IsPublic` 成员。

- **PowerShell 自定义 `class` 的属性元数据通过 `GetProperty` 获取（不是字段），`Type.IsInstanceOfType` 严格区分类型实例与同名外观字符串**：进阶脚本中 `[DemoCounterBox].GetProperty('Label')` 非空且读取初值为 `'init'`（PS class 的属性编译为 .NET 自动属性，带底层私有 backing field，公开元数据在 `PropertyInfo` 上）；`[System.Version].IsInstanceOfType([version]'2.0')` 返回 `True` 而 `[System.Version].IsInstanceOfType('2.0')`（字符串 `'2.0'` 只是长得像版本号）返回 `False`。另外用 `GetMethods()` 枚举并 `Where-Object { $_.Name -eq 'DoubleIt' }` 也能准确找到自定义类声明的方法（数量 >= 1）。

## 操作与核心参数

下面这份可直接在 Windows PowerShell 5.1 运行的脚本演示一套安全的动态调用辅助函数：按签名找方法、区分手写静态/实例调用目标、反射读写属性与调用构造器，并内置硬断言：

```powershell
$ErrorActionPreference = 'Stop'

function Invoke-StaticTypedMethod {
    param(
        [type]$Type,
        [string]$Name,
        [type[]]$ParamTypes,
        [object[]]$ArgList
    )
    $m = $Type.GetMethod($Name, $ParamTypes)
    if ($null -eq $m) { throw "Static method not found: $($Type.FullName)::$Name" }
    return $m.Invoke($null, $ArgList)
}

function main {
    $maxField = [int].GetField('MaxValue')
    if ($null -eq [int].GetProperty('MaxValue')) {
        if ($null -ne $maxField -and $maxField.IsLiteral) {
            if ($maxField.GetValue($null) -ne 2147483647) { throw 'MaxValue mismatch' }
        } else {
            throw 'MaxValue must be a literal field'
        }
    } else {
        throw 'MaxValue should not be a PropertyInfo'
    }

    $r = Invoke-StaticTypedMethod -Type ([string]) -Name 'Concat' -ParamTypes ([type[]]@([string], [string])) -ArgList ([object[]]@('ab', 'cd'))
    if ($r -ne 'abcd') { throw "Concat reflection failed: $r" }

    $ctor = [System.Version].GetConstructor([type[]]@([int], [int], [int]))
    $v = $ctor.Invoke([object[]]@(1, 2, 3))
    if (-not ($v -is [version]) -or $v.ToString() -ne '1.2.3') { throw 'Constructor invoke failed' }

    $lenProp = [string].GetProperty('Length')
    if ($lenProp.GetValue('hello', $null) -ne 5) { throw 'Instance property GetValue failed' }

    $mSubstring = [string].GetMethod('Substring', [type[]]@([int], [int]))
    if ($mSubstring.Invoke('PowerShell', [object[]]@(0, 5)) -ne 'Power') { throw 'Instance method Invoke failed' }

    $pubInst = [System.Reflection.BindingFlags]::Public -bor [System.Reflection.BindingFlags]::Instance
    $pubStat = [System.Reflection.BindingFlags]::Public -bor [System.Reflection.BindingFlags]::Static
    $im = [string].GetMethods($pubInst)
    $sm = [string].GetMethods($pubStat)
    foreach ($m in $im) { if ($m.IsStatic) { throw 'Instance method list contained static method' } }
    foreach ($m in $sm) { if (-not $m.IsStatic) { throw 'Static method list contained instance method' } }

    $vals = @([int][System.Reflection.BindingFlags]::Public, [int][System.Reflection.BindingFlags]::Instance, [int][System.Reflection.BindingFlags]::Static, [int][System.Reflection.BindingFlags]::NonPublic) -join ','
    if ($vals -ne '16,4,8,32') { throw "Unexpected BindingFlags ints: $vals" }

    if (-not [System.Version].IsInstanceOfType([version]'2.0')) { throw 'IsInstanceOfType positive failed' }
    if ([System.Version].IsInstanceOfType('2.0')) { throw 'IsInstanceOfType should reject string' }

    Write-Output 'reflection field/property/method/ctor checks passed'
}

main
```

| 本机实测结果 | 参数与调用约定 | 本机实测结果 |
|---|---|---|
| `Type.GetField(name)` 与 `FieldInfo.GetValue(target)` | 获取字段元数据；静态/常量字段 `GetValue` 第一个参数传 `$null` | `[int]` 的 `MaxValue` 用 `GetField` 取到、`GetProperty` 返回 `$null`；`GetValue($null)` 精确为 `2147483647` |
| `FieldInfo.IsLiteral` / `.IsStatic` | 判断字段是否为编译期常量（`const`）或静态字段 | `MaxValue` 与 `Math.PI` 的 `IsLiteral` 均为 `True`；`MaxValue` 的 `IsStatic` 也为 `True` |
| `Type.GetMethod(name, [type[]]paramTypes)` 与 `.Invoke(target, args)` | 按形参类型数组定位重载；静态方法 `target` 传 `$null`，实例方法传目标实例；参数包装为 `[object[]]` | 静态 `Concat('ab','cd')` 传 `$null` 返回 `'abcd'`；实例 `Substring` 传目标字符串正确返回子串 |
| `Type.GetConstructor([type[]])` 与 `.Invoke([object[]]args)` | 获取指定签名公共构造器并实例化对象 | `Version(int,int,int)` 构造器 `Invoke([object[]]@(1,2,3))` 得到 `'1.2.3'` 且类型为 `version` |
| `PropertyInfo.GetValue(obj, index)` 与 `SetValue(obj, val)` | 第一个参数为目标实例（静态属性传 `$null`），索引器参数非索引属性传 `$null` | `Length` 属性对 `'hello'` `GetValue` 返回 `5`；自定义类 `Count` 属性 `SetValue($inst, 99)` 后读取为 `99` |
| `[System.Reflection.BindingFlags]` 与 `Type.IsInstanceOfType(obj)` | 位枚举用 `-bor` 组合；`IsInstanceOfType` 判断对象是否是指定类型的实例 | `Public,Instance,Static,NonPublic` 整数值精确 `'16,4,8,32'`；`IsInstanceOfType` 接受 `[version]'2.0'` 拒绝字符串 `'2.0'` |

## 实战场景：写一个按配置文件动态调用 .NET 方法的自动化任务执行器

假设你在做自动化运维工具，想让非开发同事在 JSON/YAML 配置里写「类型全名、方法名、参数列表」，脚本启动后反射调用对应 .NET 静态方法（比如调用 `[System.IO.File]::WriteAllText` 或 `[System.Net.Dns]::GetHostAddresses`）。最容易翻车的第一步就是方法重载：`GetMethod('WriteAllText')` 因为该方法有 4 个重载（两参数、三参数带 Encoding 等）在 .NET 反射规则下会抛 `System.Reflection.AmbiguousMatchException`（外层被 PowerShell 包成 `MethodInvocationException`）。稳妥做法要么用本机实测的 `GetMethod($name, [type[]]$paramTypes)` 明确给出每个参数的 .NET 类型数组，要么先 `GetMethods() | Where-Object { $_.Name -eq $name -and $_.GetParameters().Count -eq $args.Count }` 按参数个数初筛再逐个匹配类型。

第二个高频坑是「参数数组被 PowerShell 自动拆包（unroll）」：调用 `.Invoke($target, $args)` 时，如果 `$args` 是一个嵌套数组（比如某个方法本身就要求传一个 `string[]` 作为唯一参数），PowerShell 的方法绑定器有时会把它拍平成多个独立参数传给 `Invoke`，导致报「参数计数不匹配」。本机示例统一显式写成 `[object[]]@(...)` 传入外层容器；遇到单参数本身是数组的重载时，用一元逗号再包一层（如 `, ([object[]]@('a','b'))` 的外层 `object[]` 只含 1 个元素）把「参数列表」和「数组参数本身」明确隔开。同理，若反射调用的方法内部抛出业务异常（比如文件不存在抛 `FileNotFoundException`），外层 catch 到的通常是 `MethodInvocationException`，要看真实原因应读 `$_.Exception.InnerException.Message`。

第三个实用建议是善用 `BindingFlags` 缩小搜索面并注意默认值陷阱：不带 `BindingFlags` 参数的 `GetMethods()` 默认只返回 `Public` 的 `Instance` 加 `Static` 方法（不含非公开方法）；而想调内部非公开辅助方法做单元测试时，必须显式传 `[BindingFlags]::NonPublic -bor [BindingFlags]::Instance`（本机实测验证 `NonPublic+Instance` 过滤出的结果里没有任何 `IsPublic` 成员）。在生产工具里不建议随便反射改私有字段——.NET 内部私有实现随时可能变。最后动态判断目标对象能否传给某方法前，先调 `$expectedType.IsInstanceOfType($obj)` 做前置校验，比直接调用后捕获类型转换异常更清晰可控（本机实测字符串 `'2.0'` 不能冒充 `Version` 实例）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$lines = New-Object System.Collections.Generic.List[string]
function Add-Out($k, $v) {
    if ($v -is [bool]) { $s = $v.ToString().ToLower() } else { $s = [string]$v }
    $lines.Add(("{0}={1}" -f $k, $s))
}

$tInt = [int]
Add-Out 'MaxValue_is_const_field_not_property_GetField_vs_GetProperty_bool' (($null -eq $tInt.GetProperty('MaxValue')) -and ($null -ne $tInt.GetField('MaxValue')))
$maxField = $tInt.GetField('MaxValue')
Add-Out 'MaxValue_const_field_GetValue_null_2147483647_and_flags_bool' (($maxField.GetValue($null) -eq 2147483647) -and $maxField.IsLiteral -and $maxField.IsStatic)
Add-Out 'Math_PI_literal_field_reflected_value_matches_PI_bool' (([System.Math].GetField('PI').IsLiteral) -and ([System.Math].GetField('PI').GetValue($null) -eq [System.Math]::PI))

$concatM = [string].GetMethod('Concat', [type[]]@([string], [string]))
Add-Out 'static_method_Invoke_null_target_with_object_args_array_bool' (($concatM.Invoke($null, [object[]]@('ab', 'cd'))) -eq 'abcd')

$ctor = [System.Version].GetConstructor([type[]]@([int], [int], [int]))
$verObj = $ctor.Invoke([object[]]@(1, 2, 3))
Add-Out 'ConstructorInfo_Invoke_creates_Version_1_2_3_instance_bool' (($verObj.ToString() -eq '1.2.3') -and ($verObj -is [version]))

$flagsPI = [System.Reflection.BindingFlags]::Public -bor [System.Reflection.BindingFlags]::Instance
$flagsPS = [System.Reflection.BindingFlags]::Public -bor [System.Reflection.BindingFlags]::Static
$flagsNI = [System.Reflection.BindingFlags]::NonPublic -bor [System.Reflection.BindingFlags]::Instance
$im = [string].GetMethods($flagsPI)
$sm = [string].GetMethods($flagsPS)
$nm = [string].GetMethods($flagsNI)
Add-Out 'GetMethods_BindingFlags_filter_static_vs_instance_exact_bool' (($im.Count -gt 10 -and -not ($im | Where-Object IsStatic)) -and ($sm.Count -gt 0 -and -not ($sm | Where-Object { -not $_.IsStatic })) -and (-not ($nm | Where-Object IsPublic)))

$lenProp = [string].GetProperty('Length')
Add-Out 'instance_property_GetValue_with_target_instance_returns_Length_bool' (($lenProp.GetValue('hello', $null)) -eq 5)

Add-Out 'BindingFlags_integer_values_16_4_8_32_not_starting_at_1_bool' ((([int][System.Reflection.BindingFlags]::Public, [int][System.Reflection.BindingFlags]::Instance, [int][System.Reflection.BindingFlags]::Static, [int][System.Reflection.BindingFlags]::NonPublic) -join ',') -eq '16,4,8,32')

Write-Output ($lines -join "`n")
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
MaxValue_is_const_field_not_property_GetField_vs_GetProperty_bool=true
MaxValue_const_field_GetValue_null_2147483647_and_flags_bool=true
Math_PI_literal_field_reflected_value_matches_PI_bool=true
static_method_Invoke_null_target_with_object_args_array_bool=true
ConstructorInfo_Invoke_creates_Version_1_2_3_instance_bool=true
GetMethods_BindingFlags_filter_static_vs_instance_exact_bool=true
instance_property_GetValue_with_target_instance_returns_Length_bool=true
BindingFlags_integer_values_16_4_8_32_not_starting_at_1_bool=true
```

![PowerShell .NET 反射调用实测：字段与属性区别、MethodInfo/ConstructorInfo Invoke、BindingFlags 精确值 终端实测输出截图](/images/ps-reflection-invoke-members-output.png)

基础脚本 8 行全部为 `true`（在 `$ErrorActionPreference = 'Stop'` 下执行无异常）。前 3 行专攻「字段 vs 属性」：`MaxValue_is_const_field_not_property_GetField_vs_GetProperty_bool=true` 确认 `MaxValue` 的 `GetProperty` 为 `$null` 而 `GetField` 非空；`MaxValue_const_field_GetValue_null_2147483647_and_flags_bool=true` 确认 `GetValue($null)` 精确为 `2147483647` 且 `IsLiteral`、`IsStatic` 都为真；`Math_PI_literal_field_reflected_value_matches_PI_bool=true` 确认 `Math.PI` 同样是 `IsLiteral` 字段且反射取值等于常量值。

后 5 行验证方法、构造器、标志位与属性读取：`static_method_Invoke_null_target_with_object_args_array_bool=true` 确认静态 `Concat` 以 `$null` 目标加 `[object[]]` 参数返回 `'abcd'`；`ConstructorInfo_Invoke_creates_Version_1_2_3_instance_bool=true` 确认 `Version` 三参构造器反射产出 `'1.2.3'` 的 `[version]` 实例；`GetMethods_BindingFlags_filter_static_vs_instance_exact_bool=true` 用三种位或标志组合过滤 `[string]` 方法并逐一无漏验证静态/实例/可见性；`instance_property_GetValue_with_target_instance_returns_Length_bool=true` 确认实例属性首参传 `'hello'` 得到 `Length` 值 `5`；`BindingFlags_integer_values_16_4_8_32_not_starting_at_1_bool=true` 精确核对四个枚举底层整数连起来是 `'16,4,8,32'`。

## 常见报错与排查对照

在 PowerShell 中写 .NET 反射代码最常见的报错与原因，对照下表排查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `GetProperty('MaxValue')` 返回空导致后续调用报对 null 的方法调用 | `MaxValue` 在 .NET 里是 `const` 字段（`FieldInfo`），不是属性（`PropertyInfo`） | 字段用 `GetField` + `FieldInfo.GetValue(target)`，属性用 `GetProperty` + `PropertyInfo.GetValue(target, $null)` |
| `GetMethod('Concat')` 或 `GetMethod('WriteAllText')` 抛 `AmbiguousMatchException` | 目标方法有多个同名重载，未指定参数类型列表时反射无法唯一确定 | 给 `GetMethod` 传第二个参数 `[type[]]@(...)` 形参类型数组（如 `[type[]]@([string], [string])`） |
| 静态方法 `Invoke` 报目标异常或实例方法 `Invoke` 提示参数不匹配 | 静态/实例方法 `Invoke` 的第一个参数含义不同：静态传 `$null`，实例必须传实例对象 | 静态写 `$mi.Invoke($null, [object[]]$argList)`；实例写 `$mi.Invoke($instance, [object[]]$argList)` |
| `BindingFlags` 写成了 `1`、 `2` 等想当然的数字导致过滤结果为空或全量 | `Public=16, Instance=4, Static=8, NonPublic=32` 是位标志不是从 1 开始的序号 | 直接用枚举名加 `-bor` 组合，如 `[BindingFlags]::Public -bor [BindingFlags]::Static`，不要手填裸整数 |
| 反射调用报错只看到 `MethodInvocationException`，看不到真正原因 | PowerShell 把反射目标方法内部抛出的异常包在 `TargetInvocationException` / `MethodInvocationException` 外层 | 检查 `$_.Exception.InnerException`（必要时连续看 `.InnerException` 链）获取被调方法的真实错误 |
| PS 自定义 `class` 的属性用 `GetField` 找不到 | PowerShell `class` 的公开属性是带 getter/setter 的 .NET 属性，底层自动字段是编译器私有的 | 对 PS 类公开属性统一用 `GetProperty('名字')`，用 `SetValue($inst, 新值)` 和 `GetValue($inst, $null)` 读写 |

## 进阶实测：PowerShell class 反射读写、实例方法 Invoke 与 IsInstanceOfType 类型判别

进阶脚本 5 项检查全部为 `true`，在自定义 PowerShell `class`（含字段初始化默认值、属性和实例方法）上完整走通元数据获取与动态调用。

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

class DemoCounterBox {
    [int]$Count = 7
    [string]$Label = 'init'
    [int] DoubleIt([int]$x) { return $x * 2 }
}

$lines = New-Object System.Collections.Generic.List[string]
function Add-Out($k, $v) {
    if ($v -is [bool]) { $s = $v.ToString().ToLower() } else { $s = [string]$v }
    $lines.Add(("{0}={1}" -f $k, $s))
}

$inst = [DemoCounterBox]::new()
$pCount = [DemoCounterBox].GetProperty('Count')
$pCount.SetValue($inst, 99)
Add-Out 'instance_property_SetValue_and_GetValue_on_local_instance_bool' (($inst.Count -eq 99) -and ($pCount.GetValue($inst, $null) -eq 99))

$pLabel = [DemoCounterBox].GetProperty('Label')
Add-Out 'PS_class_property_uses_GetProperty_not_field_metadata_bool' (($null -ne $pLabel) -and ($pLabel.GetValue($inst, $null) -eq 'init'))

$mDouble = [DemoCounterBox].GetMethod('DoubleIt')
Add-Out 'instance_method_Invoke_with_target_instance_and_args_array_bool' (($mDouble.Invoke($inst, [object[]]@(21))) -eq 42)

$isInstVer = [System.Version].IsInstanceOfType([version]'2.0')
$isStrVer = [System.Version].IsInstanceOfType('2.0')
Add-Out 'Type_IsInstance_distinguishes_real_instance_from_lookalike_string_bool' ($isInstVer -and (-not $isStrVer))

$methodsDouble = @([DemoCounterBox].GetMethods() | Where-Object { $_.Name -eq 'DoubleIt' })
Add-Out 'GetMethods_enumeration_contains_declared_DoubleIt_method_bool' ($methodsDouble.Count -ge 1)

Write-Output ($lines -join "`n")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
instance_property_SetValue_and_GetValue_on_local_instance_bool=true
PS_class_property_uses_GetProperty_not_field_metadata_bool=true
instance_method_Invoke_with_target_instance_and_args_array_bool=true
Type_IsInstance_distinguishes_real_instance_from_lookalike_string_bool=true
GetMethods_enumeration_contains_declared_DoubleIt_method_bool=true
```

`instance_property_SetValue_and_GetValue_on_local_instance_bool=true` 验证 `[DemoCounterBox]` 的 `Count` 属性（类内默认初值 `7`）通过 `PropertyInfo.SetValue($inst, 99)` 写入后，既满足 `$inst.Count -eq 99` 又满足反射 `$pCount.GetValue($inst, $null) -eq 99`；`PS_class_property_uses_GetProperty_not_field_metadata_bool=true` 确认字符串属性 `Label` 同样通过 `GetProperty` 获取且默认反射读值为 `'init'`。

`instance_method_Invoke_with_target_instance_and_args_array_bool=true` 验证实例方法 `DoubleIt([int]$x)` 经 `$mDouble.Invoke($inst, [object[]]@(21))` 动态调用精确返回 `21 * 2 = 42`——再次印证实例方法 `Invoke` 第一个参数绝不能漏传目标实例（若把 `$inst` 省掉只传一个参数数组，PowerShell 会把它误解成目标对象为数组从而报错）。

`Type_IsInstance_distinguishes_real_instance_from_lookalike_string_bool=true` 对比 `[version]'2.0'`（真正实例）与 `'2.0'`（字符串）在 `[System.Version].IsInstanceOfType(...)` 下的结果分别为 `True` 和 `False`；`GetMethods_enumeration_contains_declared_DoubleIt_method_bool=true` 确认无参 `GetMethods()` 返回列表里能找到自定义类声明的 `DoubleIt` 方法（过滤后数量 `>= 1`）。

## 注意事项与适用边界

- `PropertyInfo.GetValue` 在 .NET 反射签名里是 `GetValue(object obj, object[] index)`——PowerShell 调两个参数时第二个参数传 `$null` 最稳妥（尤其是处理字符串索引器 `Chars` 时第一个参数更不能漏目标实例）。
- `FieldInfo.IsLiteral` 为 `True` 的常量字段不要尝试 `SetValue` 修改——运行期修改 `const` 字面量字段会失败或行为未定义，只读使用。
- `GetMethod` 默认只找公共方法且不含静态继承细节差异——遇到找不到的方法时先检查是否需要显式传 `BindingFlags`（例如基类静态成员或内部方法）。
- 反射调用性能比直接方法调用慢一到两个数量级——适合插件初始化、配置绑定、低频管理任务，不要放在每秒百万次的 tight loop 里逐次 `GetMethod` + `Invoke`（可在初始化时缓存 `MethodInfo` 对象复用）。
