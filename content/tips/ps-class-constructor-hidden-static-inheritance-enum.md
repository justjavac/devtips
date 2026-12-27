---
title: PowerShell class 构造、hidden、继承与 enum 强转实测
slug: ps-class-constructor-hidden-static-inheritance-enum
summary: 实测 PS 5.1 class 静态成员、hidden 可见性、基类调用语法、类缓存与 Flags 枚举强转边界
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-09-17'
publishedAt: '2026-09-17'
tags:
- powershell
- class
- enum
- dotnet
---

本文在 Windows PowerShell 5.1 上实测 `class` 与 `enum` 的核心规则：属性默认值与构造函数重载、静态成员和 `hidden` 的真实可见性、基类构造与基类方法调用语法、模块导入与类缓存，以及普通枚举和 Flags 枚举的整数强转边界。

PowerShell 的 `class` 从 5.0 引入，语法像 C#，底层却跑在 PowerShell 类型系统上，不能照搬 C# 直觉。用实例读静态属性时不会映射到静态字段，而是静默返回 null，后续计算里 null 悄悄传播；用实例调静态方法又抛 `RuntimeException`。`hidden` 也常被误当成私有修饰符：外部照样能读写到原值，它只是把成员从默认视图里藏起来。

继承语法差异更隐蔽。子类构造器用 `: base(...)` 调基类构造器；但方法体里写 `base.M()` 或 `base::M()` 都是解析期语法错误。只要 `.ps1` 顶层出现一处 `base.M()`，解析器就会拒掉整个脚本，第一行普通输出都跑不到，同一文件顶层的 `try/catch` 也救不了。同名类在同一脚本写两次同样触发 `ParserError`，不会覆盖旧定义。

实测还发现几组常被写错的细节：方法参数转换失败、返回值转换失败、属性赋值失败的外层异常类型各不相同，但内层都是 `PSInvalidCastException`；`Import-Module` 导入的模块类不会让调用方直接写类型字面量成功，而 `using module` 虽能导入类型，却会在同进程内顽固缓存旧实现；枚举整数强转会严格校验已定义值或位掩码。全文结论均在 PowerShell 5.1.26100.10248 实跑验证。

## 操作与核心参数

下面这段 PowerShell 5.1 代码可直接运行，依次演示属性默认值与实例隔离、基类方法强转调用与静态继承、`hidden` 的直接读取与 `Get-Member` 视图差异、`base.M()` 经 `[scriptblock]::Create` 隔离后的解析异常类型，以及 Flags 枚举组合值格式化与超掩码拒绝。所有预期异常均在 `try/catch` 内处理，不污染错误流。

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

class DtCoreColor {
    [string]$Name
    [int]$Code = 7
    DtCoreColor([string]$n) { $this.Name = $n }
    [string] Describe() { return ($this.Name + ':' + $this.Code) }
}
class DtCoreBase {
    [int] M() { return 10 }
    static [int] S() { return 7 }
}
class DtCoreSub : DtCoreBase {
    [int] M() { return ([DtCoreBase]$this).M() + 5 }
}
class DtCoreHiddenDemo {
    hidden [int]$secret = 42
}
[Flags()] enum DtCorePerm { Read = 1; Write = 2; Exec = 4 }

$a = [DtCoreColor]::new('red')
$b = [DtCoreColor]::new('blue')
$a.Code = 12
Write-Output ("ctor/default/desc: " + $a.Describe() + " otherCode=" + $b.Code)
$so = [DtCoreSub]::new()
Write-Output ("derived M=" + $so.M() + " base M=" + [DtCoreBase]::new().M() + " static S=" + [DtCoreSub]::S())
$h = [DtCoreHiddenDemo]::new()
$gm0 = ($null -ne ($h | Get-Member -Name secret))
$gmF = ($null -ne ($h | Get-Member -Force -Name secret))
Write-Output ("hidden direct=" + $h.secret + " defaultGM=" + $gm0 + " forceGM=" + $gmF)
try { [scriptblock]::Create('class X { [int] M() { return base.M() } }') | Out-Null } catch {
    $in = if ($null -ne $_.Exception.InnerException) { $_.Exception.InnerException.GetType().Name } else { 'NULL' }
    Write-Output ("base.M() parse: outer=" + $_.Exception.GetType().Name + " inner=" + $in + " fqid=" + $_.FullyQualifiedErrorId)
}
$p3 = [DtCorePerm]3
Write-Output ("flags 3 tostring: " + $p3.ToString())
try { $bad = [DtCorePerm]8; Write-Output ("unexpected " + $bad) } catch {
    Write-Output ("flags 8 rejected: " + $_.Exception.GetType().Name + " fqid=" + $_.FullyQualifiedErrorId)
}
```

| PS 5.1 实测行为与坑点 | 作用与规则 | PS 5.1 实测行为与坑点 |
|---|---|---|
| `[类名]::new(...)` 实例化 | PowerShell 5 起推荐的类实例化写法，按实参匹配类构造函数重载 | 匹配不到参数个数或类型时抛 `MethodException`；无参构造失败后 `InnerException` 常为 null |
| `$Code = 7` 属性默认值初始化器 | 在字段声明处写初值，例如整数属性默认赋给定的初始数字 | 未在构造函数里改写的属性保留声明默认值，每个实例持有独立副本互不影响 |
| `static` 静态属性与方法访问规则 | 用 `[类名]::成员` 或 `[类名]::方法()` 访问静态属性和静态方法 | 实例读静态属性静默返回 null；实例调静态方法抛 `RuntimeException`；派生类名共享同一静态字段 |
| `hidden` 属性可见性修饰符的作用域 | 把属性从默认格式化视图、默认 `Get-Member` 列表和常规补全中隐藏 | 外部仍能直接读写到原值，`Get-Member -Force` 也能看到；没有私有封装作用 |
| `: base(...)` 构造初始化器 | 写在派生构造函数参数列表之后、函数体之前，把实参传给基类构造函数 | 先执行基类构造体再执行派生构造体；基类缺无参构造时隐式无参派生类直接报编译错误 |
| `([基类名]$this).M()` 调用 | 把 `$this` 强转为基类类型后调用方法，绑定到基类实现 | 返回基类版本结果（如 10 加 5 得 15）；`base.M()` 与双冒号写法都是解析期语法错误 |
| `using module` 常量路径导入 | 脚本首行写常量字面路径导入 `.psm1` 中的类和枚举供类型字面量解析 | 同进程内按路径缓存已编译类定义；改磁盘文件后新 scriptblock 仍拿旧类，须开新进程 |
| `[Flags()]` 属性枚举整数强转规则 | 允许带标志位组合的整数转枚举，并限制超出已定义掩码的值 | 未组合成具名值但可由位掩码拼出的组合可转；非 Flags 枚举只收精确具名值，越界抛 `UndefinedIntegerToEnum` |

## 把脚本配置与权限标志封装成强类型类

运维团队常把配置对象与权限掩码封装成 PowerShell `class`，用类型注解减少拼写错误。落地有两条路线：模块内部用工厂函数在模块作用域实例化类再返回对象给调用方；或调用方确实要直接写类型字面量时，在脚本最顶部写死常量路径 `using module`。不要指望只用 `Import-Module -Force` 再在外面写类字面量，那会撞 `TypeNotFound`。

调试含类的 `.psm1` 时，最浪费时间的现象是「改了文件结果还是旧逻辑」。实测 `using module` 在同进程内按路径缓存类定义，新建 scriptblock 也不会重读；稳妥习惯是每次测试开新的 `powershell.exe` 子进程。验证误写 `base.M()` 这类解析错误时放进子进程字符串运行，用 `ProcessStartInfo` 重定向输出，主进程错误流始终保持干净。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$results = New-Object 'System.Collections.Generic.List[object]'

function Invoke-DtPs([string]$PsArgs) {
    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
    $psi.Arguments = $PsArgs
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $proc = [System.Diagnostics.Process]::new()
    $proc.StartInfo = $psi
    try {
        [void]$proc.Start()
        $outTask = $proc.StandardOutput.ReadToEndAsync()
        $errTask = $proc.StandardError.ReadToEndAsync()
        $exited = $proc.WaitForExit(45000)
        if (-not $exited) {
            $proc.Kill()
            $proc.WaitForExit()
        }
        $outText = [string]$outTask.Result
        $errText = [string]$errTask.Result
        $exitCode = $proc.ExitCode
        return [pscustomobject]@{ ExitCode = $exitCode; StdOut = $outText; StdErr = $errText }
    } finally {
        $proc.Dispose()
    }
}

function ConvertTo-DtEncodedArgs([string]$ChildCode) {
    $b64 = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($ChildCode))
    return "-NoProfile -ExecutionPolicy Bypass -EncodedCommand $b64"
}


class Dt17BColor {
    [string]$Name
    [int]$Code = 7
    Dt17BColor([string]$n) { $this.Name = $n }
    [string] Describe() { return ($this.Name + ':' + $this.Code) }
    static [int] DefaultCode() { return 99 }
}

class Dt17BStatic {
    static [int]$v = 9
    static [int] SM() { return 77 }
}

class Dt17BHidden {
    hidden [int]$secret = 42
}

class Dt17BOver {
    [int]$v
    Dt17BOver() { $this.v = 1 }
    Dt17BOver([int]$a) { $this.v = $a }
}

class Dt17BOnlyArg {
    [int]$v
    Dt17BOnlyArg([int]$a) { $this.v = $a }
}

class Dt17BNoCtor {
    [int]$v = 3
}

class Dt17BBaseP {
    [int]$v
    Dt17BBaseP([int]$x) { $this.v = $x * 2 }
}

class Dt17BSubP : Dt17BBaseP {
    Dt17BSubP([int]$x) : base($x) { $this.v += 1 }
}

class Dt17BB1 {
    [int] M() { return 10 }
    static [int] S() { return 7 }
}

class Dt17BD1 : Dt17BB1 {
    [int] M() { return ([Dt17BB1]$this).M() + 5 }
    static [int] T() { return [Dt17BD1]::S() }
}

class Dt17BCoerce {
    [string] P([string]$s) { return $s.GetType().Name }
    [int] I([int]$i) { return $i + 1 }
    [int] R1() { return '5' }
    [int] R2() { return 'not_num_xyz' }
    [int] M([int]$x) { return $x + 1 }
    [string] M([string]$x) { return 'str:' + $x }
}


function Test-B01 {
    $a = [Dt17BColor]::new('red')
    $b = [Dt17BColor]::new('x')
    $initOk = ($a.Code -eq 7 -and $a.Describe() -eq 'red:7')
    $a.Code = 12
    return [bool]($initOk -and $a.Describe() -eq 'red:12' -and $b.Code -eq 7 -and ($a -is [Dt17BColor]) -and $a.GetType().FullName -eq 'Dt17BColor' -and [Dt17BColor]::DefaultCode() -eq 99 -and [Dt17BColor]::new('z').Code -eq 7)
}

function Test-B02 {
    $o = [Dt17BStatic]::new()
    $typeOk = ([Dt17BStatic]::v -eq 9 -and [Dt17BStatic]::SM() -eq 77)
    $instNull = ($null -eq $o.v)
    $mErrType = ''
    $mFqid = ''
    try { $o.SM() } catch { $mErrType = $_.Exception.GetType().Name; $mFqid = $_.FullyQualifiedErrorId }
    return [bool]($typeOk -and $instNull -and $mErrType -eq 'RuntimeException' -and $mFqid -eq 'MethodNotFound')
}

function Test-B03 {
    $c = [Dt17BHidden]::new()
    $read42 = ($c.secret -eq 42)
    $c.secret = 50
    $write50 = ($c.secret -eq 50)
    $fresh42 = ([Dt17BHidden]::new().secret -eq 42)
    $gmDefaultNull = ($null -eq ($c | Get-Member -Name secret))
    $gmForceFound = ($null -ne ($c | Get-Member -Force -Name secret))
    return [bool]($read42 -and $write50 -and $fresh42 -and $gmDefaultNull -and $gmForceFound)
}

function Test-B04 {
    $implicit = ([Dt17BNoCtor]::new().v -eq 3)
    $over = ([Dt17BOver]::new().v -eq 1 -and [Dt17BOver]::new(5).v -eq 5)
    $onlyArgVal = ([Dt17BOnlyArg]::new(8).v -eq 8)
    $errType = ''
    $fqid = ''
    $innerNull = $false
    try { [Dt17BOnlyArg]::new() | Out-Null } catch {
        $errType = $_.Exception.GetType().Name
        $fqid = $_.FullyQualifiedErrorId
        $innerNull = ($null -eq $_.Exception.InnerException)
    }
    return [bool]($implicit -and $over -and $onlyArgVal -and $errType -eq 'MethodException' -and $innerNull -and $fqid -eq 'MethodCountCouldNotFindBest')
}

function Test-B05 {
    return [bool]([Dt17BSubP]::new(5).v -eq 11 -and [Dt17BSubP]::new(3).v -eq 7)
}

function Test-B06 {
    $d = [Dt17BD1]::new()
    return [bool]($d.M() -eq 15 -and [Dt17BB1]::new().M() -eq 10 -and [Dt17BD1]::S() -eq 7 -and [Dt17BD1]::T() -eq 7)
}

function Test-B07 {
    $c1 = @"
`$ProgressPreference = 'SilentlyContinue'
Write-Output 'TOP_RAN'
class Dt17ZBadDot { [int] M() { return base.M() } }
"@
    $c2 = @"
`$ProgressPreference = 'SilentlyContinue'
Write-Output 'TOP_RAN'
class Dt17ZBadColon { [int] M() { return (base::M()) + 5 } }
"@
    $r1 = Invoke-DtPs (ConvertTo-DtEncodedArgs $c1)
    $r2 = Invoke-DtPs (ConvertTo-DtEncodedArgs $c2)
    $ok1 = ($r1.ExitCode -eq 1 -and $r1.StdOut.Trim().Length -eq 0 -and $r1.StdErr.Contains('ParserError'))
    $ok2 = ($r2.ExitCode -eq 1 -and $r2.StdOut.Trim().Length -eq 0 -and $r2.StdErr.Contains('ParserError'))
    return [bool]($ok1 -and $ok2)
}

function Test-B08 {
    $cDup = @"
`$ProgressPreference = 'SilentlyContinue'
Write-Output 'TOP_RAN'
class Dt17ZDup { [int]`$x = 1 }
class Dt17ZDup { [int]`$x = 2 }
"@
    $cOk = "`$ProgressPreference = 'SilentlyContinue'`nWrite-Output 'CHILD_OK'"
    $rDup = Invoke-DtPs (ConvertTo-DtEncodedArgs $cDup)
    $rOk = Invoke-DtPs (ConvertTo-DtEncodedArgs $cOk)
    $dupBad = ($rDup.ExitCode -eq 1 -and $rDup.StdOut.Trim().Length -eq 0 -and $rDup.StdErr.Contains('ParserError'))
    $controlOk = ($rOk.ExitCode -eq 0 -and $rOk.StdOut.Trim() -eq 'CHILD_OK' -and $rOk.StdErr.Length -eq 0)
    return [bool]($dupBad -and $controlOk)
}

function Test-B09 {
    $c = [Dt17BCoerce]::new()
    $pStr = ($c.P(123) -eq 'String')
    $rVal = $c.R1()
    $rOk = ($rVal -eq 5 -and $rVal.GetType().Name -eq 'Int32')
    $pExType = ''; $pInType = ''; $pFqid = ''
    try { $c.I('abc') | Out-Null } catch {
        $pExType = $_.Exception.GetType().Name
        $pInType = if ($null -ne $_.Exception.InnerException) { $_.Exception.InnerException.GetType().Name } else { '' }
        $pFqid = $_.FullyQualifiedErrorId
    }
    $rExType = ''; $rInType = ''; $rFqid = ''
    try { $c.R2() | Out-Null } catch {
        $rExType = $_.Exception.GetType().Name
        $rInType = if ($null -ne $_.Exception.InnerException) { $_.Exception.InnerException.GetType().Name } else { '' }
        $rFqid = $_.FullyQualifiedErrorId
    }
    $pExact = ($pExType -eq 'MethodException' -and $pInType -eq 'PSInvalidCastException' -and $pFqid -eq 'MethodArgumentConversionInvalidCastArgument')
    $rExact = ($rExType -eq 'RuntimeException' -and $rInType -eq 'PSInvalidCastException' -and $rFqid -eq 'InvalidCastFromStringToInteger')
    return [bool]($pStr -and $rOk -and $pExact -and $rExact)
}

function Test-B10 {
    $c = [Dt17BCoerce]::new()
    return [bool]($c.M(10) -eq 11 -and $c.M('abc') -eq 'str:abc' -and $c.M('123') -eq 'str:123' -and $c.I('5') -eq 6)
}


$keys = @(
    'class_default_prop_and_instance_isolation',
    'static_member_instance_vs_type_access',
    'hidden_property_default_view_only',
    'ctor_overload_and_default_loss',
    'ctor_base_colon_initializer',
    'base_method_cast_this_and_static_inherit',
    'base_method_syntax_parse_error_subprocess',
    'duplicate_class_parse_error_subprocess',
    'method_param_and_return_coercion_types',
    'overload_runtime_type_preference'
)
for ($i = 0; $i -lt 10; $i++) {
    $fn = 'Test-B' + ('{0:d2}' -f ($i + 1))
    $ok = $false
    try {
        $r = & $fn
        $ok = ($r -is [bool] -and $r)
    } catch {
        $ok = $false
    }
    [void]$results.Add([pscustomobject]@{ Key = $keys[$i]; Ok = $ok })
}
$badCount = @($results | Where-Object { -not $_.Ok }).Count
if ($results.Count -ne 10 -or $badCount -ne 0) {
    [Console]::Out.WriteLine('FAILED:' + (($results | Where-Object { -not $_.Ok } | ForEach-Object { $_.Key }) -join ','))
    exit 1
}
foreach ($item in $results) {
    [Console]::Out.WriteLine($item.Key + '=true')
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
class_default_prop_and_instance_isolation=true
static_member_instance_vs_type_access=true
hidden_property_default_view_only=true
ctor_overload_and_default_loss=true
ctor_base_colon_initializer=true
base_method_cast_this_and_static_inherit=true
base_method_syntax_parse_error_subprocess=true
duplicate_class_parse_error_subprocess=true
method_param_and_return_coercion_types=true
overload_runtime_type_preference=true
```

![PowerShell class 构造、hidden、继承与 enum 强转实测 终端实测输出截图](/images/ps-class-constructor-hidden-static-inheritance-enum-output.png)

前四行聚焦类实例、静态与 `hidden`。`class_default_prop_and_instance_isolation=true` 显示：`Dt17BColor` 声明了 `[int]$Code = 7` 默认值，构造函数只给 `Name` 赋值，所以 `[Dt17BColor]::new('red')` 后 `Code` 是 7，`Describe()` 返回 `red:7`；把该实例的 `Code` 改为 12 后它变成 `red:12`，而另一个新实例的 `Code` 仍是 7（再新建实例也仍是 7），证明属性默认值在每个实例上独立初始化。实例 `GetType().FullName` 为类名本身，`-is` 类型判断为真；用 `[Dt17BColor]::DefaultCode()` 静态调用返回 99。`static_member_instance_vs_type_access=true` 则揭示反直觉差异：类上 `static [int]$v = 9` 用 `[Dt17BStatic]::v` 读到 9，用实例 `$o.v` 读时因为实例属性查找不映射静态字段而静默得到 `$null`（断言 `$null -eq $o.v` 为真）；用类名调 `SM()` 返回 77，用实例 `$o.SM()` 调用则抛 `RuntimeException`，`FullyQualifiedErrorId` 为 `MethodNotFound`。结论很简单：静态成员一律用类型名双冒号访问。`hidden_property_default_view_only=true` 纠正「`hidden` 等于私有」的误解。`hidden [int]$secret = 42` 声明后，外部直接 `$c.secret` 依然读到 42，外部给它赋 50 也生效，再新建一个实例仍回到声明默认值 42；变化只发生在检视接口上：默认 `Get-Member` 按名字查 `secret` 得到 `$null`，加上 `-Force` 参数就能查到该成员。因此 `hidden` 的定位是「面向内部实现细节、减少默认格式化和补全噪音」的可见性提示，不能用来保护敏感信息，也不能阻止调用方改写状态。`ctor_overload_and_default_loss=true` 验证构造规则：没写任何构造函数的类自动具备隐式无参构造，`[Dt17BNoCtor]::new().v` 为 3；同时写了无参和 `[int]` 两个同名构造函数时支持重载，`.new()` 得 1、`.new(5)` 得 5；而只写 `[int]` 构造函数的 `Dt17BOnlyArg` 失去隐式无参构造，传 8 正常，调无参 `.new()` 抛 `MethodException`，`InnerException` 为 null（访问前先判空），`FullyQualifiedErrorId` 为 `MethodCountCouldNotFindBest`。

继承三行结果把构造链与基类调用分开看。`ctor_base_colon_initializer=true` 中基类构造函数把字段设为参数的 2 倍，派生类构造函数写作 `Dt17BSubP([int]$x) : base($x) { $this.v += 1 }`：先执行 `: base($x)` 把值设为 10（传 5 时），再执行派生构造体加 1，最终 `.new(5).v` 为 11、`.new(3).v` 为 7。注意类头继承写一个冒号加基类名，构造初始化器在参数列表后再写一个 `: base(...)`，两处冒号位置不同。`base_method_cast_this_and_static_inherit=true` 验证了基类同名方法的正确调法：`Dt17BB1` 的 `M()` 返回 10，派生类 `M()` 写 `return ([Dt17BB1]$this).M() + 5`，结果返回 15；基类的 `M()` 直接调用仍是 10。静态方法继承也可用：`[Dt17BD1]::S()` 通过派生类名调到基类静态方法返回 7，派生类里定义 `static T()` 调 `[Dt17BD1]::S()` 也返回 7。这种把 `$this` 强转为基类类型的写法之所以能工作，是因为 PowerShell 方法解析按显式类型转换后的静态视图绑定了基类成员；局限在于强转目标类型写死了类名，多级继承时需明确指定想调哪一层的基类。

最后四行全部是解析期与类型强转的硬边界。`base_method_syntax_parse_error_subprocess=true` 把两段含 `base.M()` 和 `(base::M())` 的代码放进独立子进程跑：两段代码开头都写了输出标记，结果子进程退出码全为 1，`stderr` 都含 `ParserError`，而标准输出里没有任何标记文本（长度 0），铁证说明解析失败发生在执行之前，脚本第一行业务代码都没运行。`duplicate_class_parse_error_subprocess=true` 同样证明同一脚本里连续写两次同名 `class` 会让整个脚本以退出码 1 失败在解析阶段、标准输出为空；同一组里正常子进程对照组返回退出码 0、标准输出为 `CHILD_OK` 且 `stderr` 长度严格为 0，排除了子进程调用器本身出错的嫌疑。沙盒用 `ProcessStartInfo` 捕获子进程输出而不使用外层原生命令符调用，所以子进程 `stderr` 不会在外层包装成 `NativeCommandError` 混入主脚本错误流。

类型强转最后两行结果精度很高。`method_param_and_return_coercion_types=true` 显示：类方法参数按 PowerShell 类型绑定规则转换，把整数 123 传给 `[string]` 参数后 `$s.GetType().Name` 是 `String`；声明 `[int]` 返回值的方法 `return '5'` 会自动转回整数 5 且类型为 `Int32`。但转换失败时的异常组合有明确分工：参数传 `'abc'` 给 `[int]` 方法时外层是 `MethodException`、内层是 `PSInvalidCastException`、FQID 为 `MethodArgumentConversionInvalidCastArgument`；返回值写 `'not_num_xyz'` 时外层是 `RuntimeException`、内层同样是 `PSInvalidCastException`、FQID 变成 `InvalidCastFromStringToInteger`。`overload_runtime_type_preference=true` 则证明重载先看实参运行时类型：同时存在 `M([int])` 和 `M([string])` 时，传 `10` 走整数重载得 11，传 `'abc'` 得 `str:abc`，传数字内容的字符串 `'123'` 仍走字符串重载返回 `str:123`；只有当某个方法没有字符串重载时（如 `I([int])`），字符串 `'5'` 才会被隐式转换为整数 5 并得到 6。

## 常见报错与排查对照

下表整理了在 PowerShell 5.1 编写和调试 `class`、`enum` 时最常见的报错与静默异常行为，按异常类型和 `FullyQualifiedErrorId` 对应到解决办法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 方法体写 `base.M()` 整个脚本一行不跑 | `base` 关键字在方法体表达式中不受语法支持，解析阶段直接报 `ParserError` | 改用 `([基类类型]$this).M()`；测试错误语法时放字符串用子进程或 `[scriptblock]::Create` |
| 无参 `.new()` 抛 `MethodException` | 类只声明了有参构造函数，编译器不再提供隐式无参构造 | 显式补一个无参构造函数重载，或实例化时传入匹配类型的实参 |
| 子类实例化时抛基类构造函数错误 | 基类无无参构造而子类未用 `: base(...)` 显式传递参数 | 在子类构造函数参数列表后紧跟 `: base(参数)` 初始化器，不要省略 |
| 实例读取静态属性得到 null 导致计算异常 | PowerShell 实例属性查找不把静态属性映射到实例上且不报错 | 静态属性统一用 `[类型名]::属性` 读写，审查代码中的实例点访问 |
| 外部依赖 `hidden` 保护内部字段失败 | `hidden` 只隐藏默认视图，`Get-Member -Force` 和直接属性访问都可见 | 需要约束外部修改时在类内部方法封装逻辑，不要把 `hidden` 当安全边界 |
| `Import-Module` 后写 `[类名]` 报 `TypeNotFound` | 普通模块导入不会把 `.psm1` 里的类注册到调用方类型字面量解析表 | 改用模块导出的工厂函数获取实例，或在脚本首行用常量路径 `using module` |
| 修改 `.psm1` 类代码后输出仍是旧值 | `using module` 在同一进程内按模块路径缓存已编译的类定义 | 每次修改类定义后启动新的 `powershell.exe` 子进程运行测试脚本 |
| 整数强转枚举报 `UndefinedIntegerToEnum` | 非 Flags 枚举强转了未具名组合值，或 Flags 枚举值超出已定义位掩码 | 先用 `[enum]::GetValues` 核对有效值，或检查位组合是否落在枚举定义的位掩码范围内 |

## 枚举强转矩阵、异常层级与模块类缓存实证

进阶脚本把重点放在三组工程上最迷惑的组合行为：PowerShell 普通枚举与 Flags 枚举的数值合法性校验（含具名组合 `AB` 与纯位组合 `3` 的对照）、属性赋值与参数及返回值转换失败的精确异常层级、模块导入和 `using module` 缓存的文件级实证，并附带 `[scriptblock]::Create` 与基类构造缺失的两阶段错误分类。

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

enum Dt17AEnumDay {
    Mon = 1
    Tue = 2
    Wed = 4
}
enum Dt17AEnumPlain {
    A = 1
    B = 2
}
[Flags()] enum Dt17AEnumFlags {
    Read = 1
    Write = 2
    Exec = 4
}
enum Dt17AEnumAuto {
    A
    B
}
enum Dt17AEnumCombo {
    None = 0
    A = 1
    B = 2
    AB = 3
}

class Dt17APropBox {
    [int]$prop = 1
}

class Dt17AStBase {
    static [int]$v = 5
}

class Dt17AStSub : Dt17AStBase {
}

$results = New-Object 'System.Collections.Generic.List[object]'

function Invoke-DtPs([string]$PsArgs) {
    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
    $psi.Arguments = $PsArgs
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $proc = [System.Diagnostics.Process]::new()
    $proc.StartInfo = $psi
    try {
        [void]$proc.Start()
        $outTask = $proc.StandardOutput.ReadToEndAsync()
        $errTask = $proc.StandardError.ReadToEndAsync()
        $exited = $proc.WaitForExit(45000)
        if (-not $exited) {
            $proc.Kill()
            $proc.WaitForExit()
        }
        $outText = [string]$outTask.Result
        $errText = [string]$errTask.Result
        $exitCode = $proc.ExitCode
        return [pscustomobject]@{ ExitCode = $exitCode; StdOut = $outText; StdErr = $errText }
    } finally {
        $proc.Dispose()
    }
}

function ConvertTo-DtEncodedArgs([string]$ChildCode) {
    $b64 = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($ChildCode))
    return "-NoProfile -ExecutionPolicy Bypass -EncodedCommand $b64"
}

function New-DtTempDir {
    $dir = Join-Path ([System.IO.Path]::GetTempPath()) ('dt17_' + [guid]::NewGuid().ToString('N'))
    [void][System.IO.Directory]::CreateDirectory($dir)
    return $dir
}


function Test-A01 {
    $tName = [Dt17AEnumDay].FullName
    $cnt = [enum]::GetValues([Dt17AEnumDay]).Count
    $isEnum = ([Dt17AEnumDay]::Mon -is [enum])
    $namesOk = ([Dt17AEnumDay]::Mon.ToString() -eq 'Mon' -and [enum]::GetName([Dt17AEnumDay], 4) -eq 'Wed')
    return [bool]($tName -eq 'Dt17AEnumDay' -and $cnt -eq 3 -and $isEnum -and $namesOk -and [int][Dt17AEnumDay]::Mon -eq 1 -and [int][Dt17AEnumAuto]::A -eq 0 -and [int][Dt17AEnumAuto]::B -eq 1)
}

function Test-A02 {
    $attrs = [Dt17AEnumFlags].GetCustomAttributes([System.FlagsAttribute], $false)
    $p3 = [Dt17AEnumFlags]3
    $bandRead = (($p3 -band [Dt17AEnumFlags]::Read) -eq [Dt17AEnumFlags]::Read)
    $bandWrite = (($p3 -band [Dt17AEnumFlags]::Write) -eq [Dt17AEnumFlags]::Write)
    $bandExec = (($p3 -band [Dt17AEnumFlags]::Exec) -eq [Dt17AEnumFlags]::Exec)
    return [bool]($attrs.Count -eq 1 -and $p3.ToString() -eq 'Read, Write' -and $bandRead -and $bandWrite -and (-not $bandExec) -and ([Dt17AEnumCombo]3).ToString() -eq 'AB' -and ([Dt17AEnumCombo]0).ToString() -eq 'None')
}

function Test-A03 {
    $errs = @()
    foreach ($code in @('[Dt17AEnumFlags]8', '[Dt17AEnumPlain]5', '[Dt17AEnumPlain]3')) {
        try {
            & ([scriptblock]::Create($code)) | Out-Null
            $errs += 'NO_THROW'
        } catch {
            $inType = if ($null -ne $_.Exception.InnerException) { $_.Exception.InnerException.GetType().Name } else { '' }
            $errs += ($_.Exception.GetType().Name + '/' + $inType + '/' + $_.FullyQualifiedErrorId)
        }
    }
    $expected = 'RuntimeException/PSInvalidCastException/UndefinedIntegerToEnum'
    return [bool]($errs.Count -eq 3 -and ($errs | Where-Object { $_ -ne $expected }).Count -eq 0 -and [Dt17AEnumPlain]1 -eq [Dt17AEnumPlain]::A)
}

function Test-A04 {
    $p = [Dt17APropBox]::new()
    $p.prop = '42'
    $coerced = ($p.prop -eq 42 -and $p.prop.GetType().Name -eq 'Int32')
    $exType = ''; $inType = ''; $fqid = ''
    try { $p.prop = 'abc' } catch {
        $exType = $_.Exception.GetType().Name
        $inType = if ($null -ne $_.Exception.InnerException) { $_.Exception.InnerException.GetType().Name } else { '' }
        $fqid = $_.FullyQualifiedErrorId
    }
    $unchanged = ($p.prop -eq 42)
    return [bool]($coerced -and $exType -eq 'SetValueInvocationException' -and $inType -eq 'PSInvalidCastException' -and $fqid -eq 'ExceptionWhenSetting' -and $unchanged)
}

function Test-A05 {
    $tmp = New-DtTempDir
    try {
        $psmPath = Join-Path $tmp 'Dt17AdvModLib.psm1'
        $modCode = @'
class Dt17AdvModBox {
    [int] GetVal() { return 42 }
}
function New-Dt17AdvModBox { return [Dt17AdvModBox]::new() }
Export-ModuleMember -Function New-Dt17AdvModBox
'@
        [System.IO.File]::WriteAllText($psmPath, $modCode, [System.Text.UTF8Encoding]::new($false))
        Import-Module -Name $psmPath -Force
        $directFound = $false
        $typeEx = ''; $typeFqid = ''
        try { $t = [Dt17AdvModBox]; if ($null -ne $t) { $directFound = $true } } catch {
            $typeEx = $_.Exception.GetType().Name
            $typeFqid = $_.FullyQualifiedErrorId
        }
        $inst = New-Dt17AdvModBox
        $factoryOk = ($inst.GetType().FullName -eq 'Dt17AdvModBox' -and $inst.GetVal() -eq 42)
        return [bool](-not $directFound -and $typeEx -eq 'RuntimeException' -and $typeFqid -eq 'TypeNotFound' -and $factoryOk)
    } finally {
        Remove-Module -Name 'Dt17AdvModLib' -Force -ErrorAction SilentlyContinue
        Remove-Item -Path $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Test-A06 {
    $tmp = New-DtTempDir
    try {
        $psmPath = (Join-Path $tmp 'UMLit.psm1').Replace('\', '/')
        [System.IO.File]::WriteAllText($psmPath, "class Dt17UMLit { static [int] V() { return 11 } }`n", [System.Text.UTF8Encoding]::new($false))
        $lines = @(
            ("using module '" + $psmPath + "'")
            '$ProgressPreference = ''SilentlyContinue'''
            '$ErrorActionPreference = ''Stop'''
            "Write-Output ('UM_VAL=' + [Dt17UMLit]::V())"
        )
        $childCode = $lines -join "`n"
        $r = Invoke-DtPs (ConvertTo-DtEncodedArgs $childCode)
        $childOk = ($r.ExitCode -eq 0 -and $r.StdOut.Trim() -eq 'UM_VAL=11' -and $r.StdErr.Length -eq 0)
        $varParseEx = ''; $varInnerEx = ''
        try { [scriptblock]::Create('using module $p') | Out-Null } catch {
            $varParseEx = $_.Exception.GetType().Name
            $varInnerEx = if ($null -ne $_.Exception.InnerException) { $_.Exception.InnerException.GetType().Name } else { '' }
        }
        $varRejected = ($varParseEx -eq 'MethodInvocationException' -and $varInnerEx -eq 'ParseException')
        return [bool]($childOk -and $varRejected)
    } finally {
        Remove-Item -Path $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Test-A07 {
    $tmp = New-DtTempDir
    try {
        $psmPath = (Join-Path $tmp 'UMCache.psm1').Replace('\', '/')
        $src11 = 'class Dt17UMCache { static [int] V() { return 11 } }'
        $src99 = 'class Dt17UMCache { static [int] V() { return 99 } }'
        [System.IO.File]::WriteAllText($psmPath, $src11, [System.Text.UTF8Encoding]::new($false))
        $sbText = "using module '$psmPath'`n" + '[Dt17UMCache]::V()'
        $sbB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($sbText))
        $c1Lines = @(
            '$ProgressPreference = ''SilentlyContinue'''
            '$ErrorActionPreference = ''Stop'''
            ('$p = ''{0}''' -f $psmPath)
            ('$sbText = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(''{0}''))' -f $sbB64)
            '$s1 = [scriptblock]::Create($sbText)'
            '$v1 = & $s1'
            ('[System.IO.File]::WriteAllText($p, ''{0}'', [System.Text.UTF8Encoding]::new($false))' -f $src99)
            '$s2 = [scriptblock]::Create($sbText)'
            '$v2 = & $s2'
            'Write-Output ($v1.ToString() + "," + $v2.ToString())'
        )
        $c1 = $c1Lines -join "`n"
        $c2Lines = @(
            '$ProgressPreference = ''SilentlyContinue'''
            '$ErrorActionPreference = ''Stop'''
            ('$sb = [scriptblock]::Create([System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(''{0}'')))' -f $sbB64)
            'Write-Output (& $sb)'
        )
        $c2 = $c2Lines -join "`n"
        $r1 = Invoke-DtPs (ConvertTo-DtEncodedArgs $c1)
        $r2 = Invoke-DtPs (ConvertTo-DtEncodedArgs $c2)
        return [bool]($r1.ExitCode -eq 0 -and $r1.StdOut.Trim() -eq '11,11' -and $r2.ExitCode -eq 0 -and $r2.StdOut.Trim() -eq '99')
    } finally {
        Remove-Item -Path $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Test-A08 {
    $codes = @(
        'class Dt17ZSbDot { [int] M() { return base.M() } }',
        'class Dt17ZSbColon { [int] M() { return (base::M()) + 1 } }',
        'class Dt17ZSbDup { [int]$x = 1 }; class Dt17ZSbDup { [int]$x = 2 }'
    )
    $okCount = 0
    foreach ($codeStr in $codes) {
        try {
            [scriptblock]::Create($codeStr) | Out-Null
        } catch {
            $inType = if ($null -ne $_.Exception.InnerException) { $_.Exception.InnerException.GetType().Name } else { '' }
            if ($_.Exception.GetType().Name -eq 'MethodInvocationException' -and $inType -eq 'ParseException' -and $_.FullyQualifiedErrorId -eq 'ParseException') {
                $okCount++
            }
        }
    }
    $validSb = [scriptblock]::Create('1 + 2')
    $validOk = ((& $validSb) -eq 3)
    return [bool]($okCount -eq 3 -and $validOk)
}

function Test-A09 {
    $codeA = "class Dt17ZBBA { [int]`$v; Dt17ZBBA([int]`$x) { `$this.v = `$x } }`nclass Dt17ZSBA : Dt17ZBBA { }"
    $aEx = ''; $aFqid = ''
    try {
        $sbA = [scriptblock]::Create($codeA)
        & $sbA
    } catch {
        $aEx = $_.Exception.GetType().Name
        $aFqid = $_.FullyQualifiedErrorId
    }
    $codeB = "class Dt17ZBBB { [int]`$v; Dt17ZBBB([int]`$x) { `$this.v = `$x } }`nclass Dt17ZSBB : Dt17ZBBB { Dt17ZSBB([int]`$x) { `$this.v = `$x } }`n`$o = [Dt17ZSBB]::new(5)"
    $bEx = ''; $bFqid = ''
    try {
        $sbB = [scriptblock]::Create($codeB)
        & $sbB | Out-Null
    } catch {
        $bEx = $_.Exception.GetType().Name
        $bFqid = $_.FullyQualifiedErrorId
    }
    $cTop = "Write-Output 'TOP_RAN'`nclass Dt17ZBTop { Dt17ZBTop([int]`$x) { } }`nclass Dt17ZSubTop : Dt17ZBTop { }"
    $rTop = Invoke-DtPs (ConvertTo-DtEncodedArgs $cTop)
    $topOk = ($rTop.ExitCode -eq 1 -and $rTop.StdOut.Trim().Length -eq 0 -and $rTop.StdErr.Contains('BaseClassNoDefaultCtor'))
    return [bool]($aEx -eq 'ParseException' -and $aFqid -eq 'BaseClassNoDefaultCtor' -and $bEx -eq 'MethodException' -and $bFqid -eq 'MethodCountCouldNotFindBest' -and $topOk)
}

function Test-A10 {
    $before = [Dt17AStSub]::v
    [Dt17AStSub]::v = 12
    $sharedBase = [Dt17AStBase]::v
    [Dt17AStBase]::v = 20
    $backOnSub = [Dt17AStSub]::v
    return [bool]($before -eq 5 -and $sharedBase -eq 12 -and $backOnSub -eq 20)
}


$keys = @(
    'enum_default_values_names_and_count',
    'flags_enum_attribute_cast_and_band',
    'enum_out_of_mask_cast_rejection_types',
    'property_assignment_coercion_exception_types',
    'import_module_type_not_global_factory_ok',
    'using_module_literal_vs_variable_path',
    'using_module_same_session_cache_stale',
    'scriptblock_create_parse_error_types',
    'base_ctor_missing_two_stage_errors',
    'derived_class_static_prop_shared_storage'
)
for ($i = 0; $i -lt 10; $i++) {
    $fn = 'Test-A' + ('{0:d2}' -f ($i + 1))
    $ok = $false
    try {
        $r = & $fn
        $ok = ($r -is [bool] -and $r)
    } catch {
        $ok = $false
    }
    [void]$results.Add([pscustomobject]@{ Key = $keys[$i]; Ok = $ok })
}
$badCount = @($results | Where-Object { -not $_.Ok }).Count
if ($results.Count -ne 10 -or $badCount -ne 0) {
    [Console]::Out.WriteLine('FAILED:' + (($results | Where-Object { -not $_.Ok } | ForEach-Object { $_.Key }) -join ','))
    exit 1
}
foreach ($item in $results) {
    [Console]::Out.WriteLine($item.Key + '=true')
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
enum_default_values_names_and_count=true
flags_enum_attribute_cast_and_band=true
enum_out_of_mask_cast_rejection_types=true
property_assignment_coercion_exception_types=true
import_module_type_not_global_factory_ok=true
using_module_literal_vs_variable_path=true
using_module_same_session_cache_stale=true
scriptblock_create_parse_error_types=true
base_ctor_missing_two_stage_errors=true
derived_class_static_prop_shared_storage=true
```

前三行把 `enum` 强转规则整理成可直接查的矩阵。`enum_default_values_names_and_count=true` 验证基本事实：不写数值的枚举成员从 0 开始递增（测试枚举里 `A` 为 0、`B` 为 1）；显式赋值枚举的实例 `GetType().FullName` 就是枚举类型名，`ToString()` 返回成员名，`-is [enum]` 为真，`[enum]::GetValues` 计数为成员数（3），`[enum]::GetName` 能按值反查名字（值 4 查到 `Wed`）。`flags_enum_attribute_cast_and_band=true` 显示在 `enum` 前写 `[Flags()]` 后，反射 `GetCustomAttributes` 能取到 1 个 `FlagsAttribute` 实例；强转 `[Dt17AEnumFlags]3` 成功，因 3 没有具名成员而是 `Read`（1）和 `Write`（2）的位组合，`ToString()` 输出带逗号空格的 `'Read, Write'`。同时 `-band` 位运算配合枚举类型可直接判断标志包含关系（包含 Read 和 Write 为真，不包含 Exec 为假）。脚本还定义了另一个普通枚举 `Dt17AEnumCombo` 显式写了 `AB = 3`，它的 `[Dt17AEnumCombo]3` 也成功且 `ToString()` 输出 `'AB'`，而值 0 对应 `None` 输出 `'None'`——这恰好证明「值 3 能否转」取决于规则而非数值本身。

`enum_out_of_mask_cast_rejection_types=true` 把反面边界钉死：给 Flags 枚举强转超出所有已定义位掩码的值 8（定义位只有 1、2、4，掩码并集是 7），会被拒绝；给普通非 Flags 枚举 `A = 1; B = 2` 强转 5 甚至强转 1 和 2 按位或后的组合值 3，也全部被拒绝。三者的异常签名完全一致：外层 `RuntimeException`、内层 `PSInvalidCastException`、`FullyQualifiedErrorId` 为 `UndefinedIntegerToEnum`。而强转已定义值 1 正常得到成员 `A`。这与 C# 里 `(MyEnum)int` 对任意整数都不校验直接强转的行为差异巨大——把 C# 枚举解析代码迁到 PowerShell 时，不能假设 `try/catch` 之外的整数强转一定放行。`property_assignment_coercion_exception_types=true` 补齐三种转换失败的异常对照：给 `[int]$prop` 赋 `'42'` 能自动转为 `Int32` 42；赋 `'abc'` 失败时外层异常不是 `MethodException` 也不是 `RuntimeException`，而是 `SetValueInvocationException`，内层为 `PSInvalidCastException`，FQID 为 `ExceptionWhenSetting`，且失败后原属性值仍是之前的 42 未被污染。汇总起来，属性赋值、方法参数、方法返回值三处失败的**外层类型各不相同**，内层却统一是 `PSInvalidCastException`，写日志时应同时记录内外两层类型。

中间四行是模块、路径与解析器的实证结果。`import_module_type_not_global_factory_ok=true` 在系统临时目录动态生成只含测试类的 `.psm1` 文件并导出工厂函数，用 `Import-Module -Force` 导入后做对照：调用方直接写类类型字面量抛 `RuntimeException`，FQID 为 `TypeNotFound`；但调用模块导出的工厂函数能正常返回实例，`GetType().FullName` 为模块内类名，调用实例方法返回 42。根本原因是模块函数体在模块内部作用域执行，能找到模块自己的类；而 `Import-Module` 只导出函数和命令，不把类的类型字面量放进调用方的编译解析表。`using_module_literal_vs_variable_path=true` 验证另一条导入路线：在子进程代码**首行**写 `using module '<字面路径>'`（常量字符串）后，后面的 `[Dt17UMLit]::V()` 类型字面量能直接解析，子进程退出码 0、标准输出包含标记 UM_VAL=11、`stderr` 长度严格为 0（紧接其后的 `$ProgressPreference` 设为静默抑制了进度条 CLIXML 记录）；反过来把路径写成变量 `'using module $p'` 传给解析器时，抛外层 `MethodInvocationException` 包裹内层 `ParseException`——`using module` 是解析期指令，参数必须是编译期已知的常量字面路径。`using_module_same_session_cache_stale=true` 是调试类模块时最值得记住的实证。脚本在同一个子进程里先执行 `using module` 脚本块读到值 11，然后立刻把磁盘上同一个 `.psm1` 文件内容改写为返回 99，再用完全相同的脚本文本新建一个新的 `[scriptblock]` 执行 `using module` 并调用静态方法，两次拼接输出的结果是 `'11,11'` 而不是 `'11,99'`；随后主脚本另起一个**全新的** `powershell.exe` 子进程去读已经被改成 99 的同一个文件，这次干净地返回 `'99'`。说明 `using module` 在同一 PowerShell 会话里按文件路径缓存已编译的模块与类定义，文件内容变化不会让这个缓存失效，新建 scriptblock 也绕不过去。因此调试含类的模块时，反复在当前控制台窗口执行或依赖 `Import-Module -Force` 热更新类定义都不可靠，必须把测试放进新进程。所有临时模块文件都在 `finally` 里清理，不会留下磁盘垃圾。

最后两行解释 `[scriptblock]::Create` 与继承构造错误的精确阶段。`scriptblock_create_parse_error_types=true` 对三段非法类字符串（含 `base.M()`、含 `base::M()`、同名类写两次）调用 `[scriptblock]::Create`：每次捕获到的外层异常都是 `MethodInvocationException`（调用 .NET 静态方法时目标异常被反射调用层包装），`InnerException` 才是 `ParseException`，而 `FullyQualifiedErrorId` 恰好是 `ParseException`；作为对照，合法字符串 `'1 + 2'` 生成的脚本块执行结果为 3。如果你在不同封装层之间只判断异常类型名字符串，容易漏掉 `MethodInvocationException` 这一层包装，稳妥做法是同时检查外层类型和内层 `ParseException`。`base_ctor_missing_two_stage_errors=true` 进一步区分了「派生类不写构造」与「派生类写了构造但忘写 `: base`」两种相似失误：前者（基类只有有参构造、派生类空类体）在编译/调用脚本块阶段就抛 `ParseException`，FQID 为 `BaseClassNoDefaultCtor`；放到子进程顶层脚本里也证实退出码 1、首行标记未输出、错误流含该 FQID。而后者（派生类显式写了带参构造函数但省略 `: base(...)`）能通过编译并定义出类型，直到真正调用无参基类构造去实例化时才在运行时抛 `MethodException`，`InnerException` 为 null，FQID 为 `MethodCountCouldNotFindBest`。两者根因都是「基类缺少可调用的无参构造函数」，但一个死在编译期、一个死在运行期方法绑定。最后的 `derived_class_static_prop_shared_storage=true` 收尾静态继承事实：基类静态属性初始值 5 能通过派生类名读到，用派生类名赋 12 后基类同名静态属性变成 12，再用基类名赋 20 派生类名读也变成 20——派生类名访问的只是同一个静态字段的别名视图，并没有给子类复制一份独立静态存储。

## 注意事项与适用边界

- PS 5.1 的类语法在解析整个文件后才执行，任何含 `base.M()`、重复类名或非法继承的顶层代码都会让全文件失效；自动化测试这类用例必须放进独立子进程或字符串隔离。
- `using module` 要求路径是常量字面字符串且位于脚本首部；同进程改模块文件后类缓存不刷新，长驻终端里调试类变更务必每次开新进程验证。
- 不要在同一个脚本里重复定义同名类或用 `Invoke-Expression` 重复拼接执行类定义；把可复用类放进 `.psm1` 模块文件，用工厂函数或新进程隔离生命周期。
- PowerShell 枚举整数强转会检查已定义值或位掩码范围，比 C# 更严格；解析外部传入的配置数字前先验证值域，或用 `try/catch` 捕获 `UndefinedIntegerToEnum` 后给出明确错误提示。
