---
title: PowerShell 脚本块与闭包实测：.Invoke() 返回 Collection 包装、GetNewClosure 捕获与动态作用域陷阱
slug: ps-scriptblock-invoke-closure
summary: 实测 ScriptBlock 调用返回值差异、GetNewClosure 捕获与动态作用域规则。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-11-12'
publishedAt: '2026-11-12'
tags:
- powershell
- scriptblock
- closure
- windows
- troubleshooting
---

在 PowerShell 里把一段代码存进变量（`$sb = { ... }`，这就是 `ScriptBlock` 脚本块）再传给定时任务、`ForEach-Object -Parallel`、后台 Runspace、`.NET` 事件订阅或插件框架执行时，有两个问题几乎人人踩过：用 `$sb.Invoke()` 调脚本块后返回值类型变了、循环里创建的脚本块最后全引用了同一个循环变量值。PowerShell 的变量查找是**动态作用域（dynamic scoping）**而不是 C#/Python 那种纯词法作用域，加上 `.GetNewClosure()` 捕获机制存在「子作用域遮蔽」细节，结果常常和直觉相反。本篇在 Windows PowerShell `5.1.26100.10248` 上把这些行为全部实测清楚。

实测核心结论（每个值都经真实断言核对）：

- **`.Invoke()` 返回的是泛型 `Collection`（元素为结果列表），不是裸标量**！执行 `$sb = { 42 }; $sb.Invoke()` 得到的对象是一个 `System.Collections.ObjectModel.Collection` 泛型实例（`Count` 为 `1`，第 0 项值才是 `42`）；空脚本块 `$sb0 = { }` 调 `.Invoke()` 返回 `Count` 为 `0` 的空 Collection（不是 `$null`）。如果你想拿回「像直接执行 `& $sb` 那样」的原始返回形态（单个值就是裸标量、多个值就是 `Object[]` 数组、无输出就是 `$null`），要用 **`.InvokeReturnAsIs()`**——实测单整数块它返回 `System.Int32` 的 `42`，3 个输出块它返回 `Object[]` 数组（`Count` 为 `3`），空块返回 `$null`！

- **普通脚本块 `$sb = { $x }` 按动态作用域查变量：在哪调就看哪的变量值！** 本机实测：在脚本顶层定义 `$x = 10; $b1 = { $x }`，之后把 `$x` 改成 `99`，执行 `& $b1` 返回 **`99`**；更夸张的是写一个函数内部声明 `$local:x = 777` 再在函数里 `& $b1` 调用——`b1` 居然返回了**调用者函数里的局部变量 `777`**！因为 PowerShell 变量解析沿「调用栈」逐级向外找变量（调用者作用域 → 调用者的调用者 → 脚本/全局作用域），不是只看你写代码时那一层。

- **`.GetNewClosure()` 把当前变量值捕获快照进闭包，不受外部后续修改影响**：与 `$b1` 同时创建的 `$b2 = $b1.GetNewClosure()`（创建时 `$x` 还是 `10`），在 `$x` 改成 `99` 后执行 `& $b2` 精确返回 **`10`**！而且闭包内部保存的变量在工厂函数执行完返回后依然存活（实测工厂函数里局部变量 `'captured-local-42'`，函数退出后调用闭包依然返回原字符串）。

- **闭包里对值类型变量 `$count++` 做自增居然永远是 `1`（`1,1,1` 序列）！** 这是本篇最反直觉的探针实测：工厂函数里 `$count = 0; return { $count++; return $count }.GetNewClosure()`，连续调用三次闭包得到的序列精确是 **`1, 1, 1`** 而不是 `1, 2, 3`！原因是每次用 `&` 调用脚本块都会开启一个**新的子作用域**：`$count++` 读取捕获作用域里的 `0` 加 1 后，把新值 `1` 写进了本次调用的**子作用域局部变量** `$count`（遮蔽了外层捕获变量），本次调用结束子作用域销毁，下次进来读到的外层 `$count` 依然是 `0`！

- **想让闭包计数器真正累加且多实例互不干扰？改引用类型（如哈希表）的属性值**：把闭包内捕获的改为 `$box = @{ n = 0 }`，块里写 `{ $box.n++; return $box.n }.GetNewClosure()`——因为 `$box` 指向的是同一个哈希表对象引用，对 `.n` 属性的修改直接改在共享对象上（不需要新建局部变量遮蔽），实测两个独立工厂实例的连续调用序列精确为 **`1, 2, 1, 3`**（`c1` 从 1 递增到 2 再到 3，`c2` 独立从 1 开始互不干扰）！

- **循环里直接收集 `{ $i }` 脚本块全部得到 `3`；加 `GetNewClosure()` 才得到 `1,2,3`**：`foreach ($i in 1,2,3)` 循环中把 `{ $i }` 加进列表，循环结束后调用全部返回 `'3,3,3'`（因为循环变量 `$i` 在同一个作用域槽位里被反复复用，循环结束后值停在最后的 `3`）；而循环里每次加 `{ $i }.GetNewClosure()` 则捕获每轮 `$i` 的快照，调用结果为 `'1,2,3'`。

- **`.Invoke()` 与调用运算符 `&` 的异常外层类型不同**：脚本块 `{ throw 'boom-sb' }` 用 `.Invoke()` 调用时抛错被外层 catch 到的异常类型全名是 `System.Management.Automation.MethodInvocationException`（.NET 反射/方法调用包装）；而用 `& $sb` 调用时 catch 到的是直接的 `System.Management.Automation.RuntimeException`！另外 `[scriptblock]::Create('...')` 从字符串编译语法错误的代码（如 `'1 + $a *'`）时，抛出的外层异常是 `MethodInvocationException`，内层 `.InnerException` 才是包含具体行列信息的 `ParseException`！

## 操作与核心参数

下面这份 PowerShell 5.1 示例展示了脚本块安全调用的工程封装：统一用 `InvokeReturnAsIs()` 拿到原始返回类型、用引用对象属性实现真正可累加的闭包状态、在循环中正确生成独立捕获闭包，以及解析动态代码时的安全异常信息提取：

```powershell
$ErrorActionPreference = 'Stop'

# 1. 统一的脚本块调用包装：直接透传参数并返回 PowerShell 原生结果形态（标量/数组/空），避免 .Invoke() 的 Collection 包装
function Invoke-CodeBlock {
    param(
        [Parameter(Mandatory = $true)][scriptblock]$Block,
        [Parameter(ValueFromRemainingArguments = $true)][object[]]$ArgsList
    )
    # 用调用运算符 & 直接执行最符合 PowerShell 习惯（throw 抛出的也是 RuntimeException 而非 MethodInvocationException 包装）；
    # 注意不要把结果用管道传给 Write-Host，原样返回即可
    & $Block @ArgsList
}

# 2. 真正可持久累加且实例隔离的闭包工厂：状态存放在引用类型 Hashtable 的属性里（避免子作用域变量遮蔽）
function New-CounterClosure {
    param([int]$Start = 0)
    $state = @{ count = $Start }
    $cb = {
        $state.count += 1
        return $state.count
    }.GetNewClosure()
    return $cb
}

# 3. 在循环中批量生成「各记各的」脚本块处理器：每轮迭代变量值通过局部副本快照捕获
function New-MultiplierHandlers {
    param([int[]]$Factors)
    $handlers = New-Object System.Collections.Generic.List[scriptblock]
    foreach ($f in $Factors) {
        # GetNewClosure 捕获当前迭代的 $f 值快照，循环后续修改 $f 不影响已生成的闭包
        $handlers.Add(({ param($x) $x * $f }.GetNewClosure()))
    }
    return $handlers
}

# 4. 从字符串构造脚本块并安全提取语法错误信息（区分外层 MethodInvocationException 与内层 ParseException）
function Compile-ExpressionSafe {
    param([Parameter(Mandatory = $true)][string]$CodeText)
    try {
        $sb = [scriptblock]::Create($CodeText)
        return [pscustomobject]@{ Ok = $true; Block = $sb; ErrorSummary = $null }
    } catch {
        $ex = $_.Exception
        $inner = $ex.InnerException
        $detail = if ($null -ne $inner) { $inner.GetType().Name } else { $ex.GetType().Name }
        return [pscustomobject]@{ Ok = $false; Block = $null; ErrorSummary = $detail }
    }
}

# ---- 自检 ----
$r = Invoke-CodeBlock -Block { param($a, $b) $a + $b } -ArgsList @(3, 4)
if ($r -ne 7 -or -not ($r -is [int])) { throw "Invoke-CodeBlock result mismatch" }

$cA = New-CounterClosure -Start 10
$cB = New-CounterClosure -Start 100
$seq = @(& $cA; & $cA; & $cB; & $cA)
if (($seq -join ',') -ne '11,12,101,13') { throw "counter closure sequence mismatch: $($seq -join ',')" }

$mults = @(New-MultiplierHandlers -Factors @(2, 3, 4))
$vals = @($mults | ForEach-Object { & $_ 10 })
if (($vals -join ',') -ne '20,30,40') { throw "multiplier handlers mismatch: $($vals -join ',')" }

$good = Compile-ExpressionSafe -CodeText 'param($n) $n * 2'
if (-not $good.Ok -or ((& $good.Block 6) -ne 12)) { throw 'Compile-ExpressionSafe good code failed' }

$bad = Compile-ExpressionSafe -CodeText '1 + $a *'
if ($bad.Ok -or $bad.ErrorSummary -ne 'ParseException') { throw "expected ParseException summary, got $($bad.ErrorSummary)" }

Write-Output "scriptblock and closure checks all passed"
```

| 调用 / 方法 | 返回类型与作用域行为 | 本机实测结果 |
|---|---|---|
| `$sb.Invoke()` | .NET 方法调用：返回 `System.Collections.ObjectModel.Collection` 泛型集合（每项为一个输出结果）；执行异常时外层抛 `MethodInvocationException` | 单输出块返回 Collection（`Count` 为 1，首项值 42）；空块 `Count` 为 0；`throw` 块被 catch 到 `MethodInvocationException` |
| `$sb.InvokeReturnAsIs()` | 返回未经 Collection 包装的原生 PowerShell 输出形态：无输出为 `$null`、单输出为原标量类型、多输出为 `Object[]` | 单整数块返回 `System.Int32` 值 `42`；三输出块返回 `Object[]`（Count 3）；空块与纯注释块返回 `$null`（true） |
| `& $sb`（调用运算符）与参数传递 | PowerShell 原生命令调用方式：可传位置参数或哈希表 `@hashtable` 参数展开（splatting），异常直接抛 `RuntimeException` 类型 | `& $sbParam 5 6` 返回精确 `11`；哈希表 `@{x=10;y=3}` 展开传入得精确 `7`；`throw` 被捕获为 `RuntimeException` |
| 普通脚本块的变量解析（无闭包） | 沿**动态调用作用域链**向上查找变量：优先找到当前调用者函数局部作用域同名变量，找不到再找脚本/全局作用域 | 外部 `$x` 改为 `99` 后 `& $b1` 得 `99`；在含 `$local:x = 777` 的函数内调用该块返回精确 `777`（true） |
| `$sb.GetNewClosure()` | 创建绑定独立动态模块的闭包副本，将当前可见变量的值捕获进闭包作用域；闭包内局部 `$count++` 会写入本次调用的子作用域而非改捕获值 | 捕获 `$x=10` 后外部改 `99`，闭包仍返回 `10`；闭包内 `$count++` 连调 3 次得 `1,1,1`；改哈希表属性 `.n++` 后两实例序列精确为 `1,2,1,3` |
| `[scriptblock]::Create($text)` | 静态方法把字符串解析编译为新 ScriptBlock；语法错误抛 `MethodInvocationException`，`.InnerException` 为 `ParseException`（含行列与错误详情） | `2 + 3` 编译执行结果为 `5`；语法错误块捕获外层 `MethodInvocationException`、内层类型全名 `System.Management.Automation.ParseException` |

## 实战场景：插件回调、延迟执行队列与批量任务配置器中的脚本块封装

很多框架扩展点（比如 `Register-ObjectEvent` 事件回调、自定义测试框架的断言回调、后台 Runspace 池的任务队列）都要求你传入一个 `ScriptBlock`。如果你为了「统一接口」在 C# 或底层 PowerShell 封装里直接调 `$callback.Invoke($args)` 并期望拿到用户的返回值，很容易撞上 `Collection` 包装问题：用户回调返回了单个 `int`，`.Invoke()` 却给你包了一层集合——后续如果写 `if ($res -eq 5)` 单元素集合在 PowerShell 管道展开比较下有时碰巧相等，但写 `$res.GetType()` 或序列化成 JSON 时类型就变了（JSON 里变成数组 `[42]` 而不是 `42`）！在纯 PowerShell 层做中间封装时，优先直接用调用运算符 `& $callback @args`（参数展开传递干净、返回原生形态、异常也是原生 `RuntimeException` 不用剥 `MethodInvocationException` 包装）。

延迟任务队列或定时重试场景则是「动态作用域污染」重灾区：你在循环里给 10 台服务器各生成一个部署脚本块 `{ Invoke-Deploy -Server $server }`，存进队列准备 10 分钟后统一执行——如果直接 `& $sb` 在当前调用栈里跑，而调用队列的执行函数里恰好自己也有一个局部变量叫 `$server`（比如它正在处理某个 `$server` 变量，或者循环变量 `$server` 已经是最后一台机器名），那么这 10 个脚本块里的 `$server` 全都会解析成执行现场的那个值！这不是玄学，本机实测在 `$local:x = 777` 函数里调用顶层定义的 `{ $x }` 返回的就是 `777`。解决办法就是**生成闭包时显式调用 `.GetNewClosure()`** 把 `$server` 当轮快照捕获进去（循环闭包对比行已实测普通块全 `'3,3,3'`、闭包块精确 `'1,2,3'`），或者干脆把参数显式写进脚本块的 `param(...)` 形参并在调用时传实参——**显式参数传递永远比依赖变量捕获更不容易出隐蔽 bug**，闭包只用来封装少量配置常量。

关于闭包里维护可变状态（例如限流计数器、缓存计数、连接池游标），本篇实测给出了铁律：**不要在闭包里直接 `$count++` 变量本身**，因为自增赋值会在每次调用的子作用域里新建局部变量遮蔽捕获值，导致计数器永远卡在初始值加 1（`1,1,1`）。正确做法是把可变状态放进一个哈希表或自定义对象属性里（`$state = @{ n = 0 }`，闭包里 `$state.n++`），通过修改引用对象内部属性达到跨调用持久变更的效果（实测两实例序列 `1,2,1,3` 完美隔离且持久）。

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

$sb = { 42 }
$r = $sb.Invoke()
$isColl = ($r.GetType().IsGenericType -and $r.GetType().GetGenericTypeDefinition().FullName -eq 'System.Collections.ObjectModel.Collection`1')
Add-Out 'invoke_returns_generic_Collection_of_results_not_bare_scalar_bool' ($isColl -and ($r.Count -eq 1) -and ($r[0] -eq 42))
Add-Out 'InvokeReturnAsIs_unwraps_single_int_to_Int32_bool' (($sb.InvokeReturnAsIs()) -eq 42 -and ($sb.InvokeReturnAsIs() -is [int]))

$sb3 = { 1; 2; 3 }
$a3 = $sb3.InvokeReturnAsIs()
Add-Out 'InvokeReturnAsIs_multiple_outputs_returns_Object_array_count_3_bool' (($a3 -is [object[]]) -and ($a3.Count -eq 3) -and ($a3[0] -eq 1) -and ($a3[2] -eq 3))

$sb0 = { }
Add-Out 'empty_scriptblock_Invoke_count_0_but_InvokeReturnAsIs_null_bool' (($sb0.Invoke().Count -eq 0) -and ($null -eq $sb0.InvokeReturnAsIs()))

$x = 10
$b1 = { $x }
$b2 = $b1.GetNewClosure()
$x = 99
Add-Out 'GetNewClosure_captures_snapshot_while_plain_block_reads_current_dynamic_value_bool' ((& $b1) -eq 99 -and (& $b2) -eq 10)

function Test-CallerLocalX {
    $local:x = 777
    return (& $b1)
}
Add-Out 'plain_scriptblock_resolves_variable_in_callers_local_scope_777_bool' ((Test-CallerLocalX) -eq 777)

$createOk = (& ([scriptblock]::Create('2 + 3'))) -eq 5
Add-Out 'scriptblock_Create_from_string_compiles_and_runs_bool' $createOk

$parseOuter = ''
$parseInner = ''
try {
    [scriptblock]::Create('1 + $a *') | Out-Null
} catch {
    $parseOuter = $_.Exception.GetType().FullName
    if ($null -ne $_.Exception.InnerException) { $parseInner = $_.Exception.InnerException.GetType().FullName }
}
Add-Out 'Create_syntax_error_outer_MethodInvocationException_inner_ParseException_bool' (($parseOuter -eq 'System.Management.Automation.MethodInvocationException') -and ($parseInner -eq 'System.Management.Automation.ParseException'))

$sbParam = { param($a, $b) $a + $b }
Add-Out 'call_operator_passes_positional_args_directly_bool' ((& $sbParam 5 6) -eq 11 -and ($sbParam.Invoke(3, 4)).Count -eq 1)

$throwSb = { throw 'boom-sb' }
$t1 = ''
try { $throwSb.Invoke() | Out-Null } catch { $t1 = $_.Exception.GetType().FullName }
$t2 = ''
try { & $throwSb | Out-Null } catch { $t2 = $_.Exception.GetType().FullName }
Add-Out 'invoke_wraps_user_throw_in_MethodInvocationException_while_call_operator_throws_RuntimeException_bool' (($t1 -eq 'System.Management.Automation.MethodInvocationException') -and ($t2 -eq 'System.Management.Automation.RuntimeException'))

Write-Output ($lines -join "`n")
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
invoke_returns_generic_Collection_of_results_not_bare_scalar_bool=true
InvokeReturnAsIs_unwraps_single_int_to_Int32_bool=true
InvokeReturnAsIs_multiple_outputs_returns_Object_array_count_3_bool=true
empty_scriptblock_Invoke_count_0_but_InvokeReturnAsIs_null_bool=true
GetNewClosure_captures_snapshot_while_plain_block_reads_current_dynamic_value_bool=true
plain_scriptblock_resolves_variable_in_callers_local_scope_777_bool=true
scriptblock_Create_from_string_compiles_and_runs_bool=true
Create_syntax_error_outer_MethodInvocationException_inner_ParseException_bool=true
call_operator_passes_positional_args_directly_bool=true
invoke_wraps_user_throw_in_MethodInvocationException_while_call_operator_throws_RuntimeException_bool=true
```

![PowerShell 脚本块与闭包实测：.Invoke() 返回 Collection 包装、GetNewClosure 捕获与动态作用域陷阱 终端实测输出截图](/images/ps-scriptblock-invoke-closure-output.png)

基础脚本 10 行全部为 `true`，逐项固定了返回值包装、闭包捕获和异常类型的精确行为。前三行把返回值形态彻底讲清：`invoke_returns_generic_Collection_of_results_not_bare_scalar_bool=true` 检查 `.Invoke()` 返回类型的泛型定义精确为 `System.Collections.ObjectModel.Collection`1（用 `GetGenericTypeDefinition().FullName` 精确比对）且 `Count` 为 1、首项为 42；`InvokeReturnAsIs_unwraps_single_int_to_Int32_bool=true` 确认 `.InvokeReturnAsIs()` 对单整数直接返回 `[int]`（`System.Int32`）且值等于 42；`InvokeReturnAsIs_multiple_outputs_returns_Object_array_count_3_bool=true` 验证多输出返回 `Object[]` 数组且首项 1、末项 3、`Count` 为 3；`empty_scriptblock_Invoke_count_0_but_InvokeReturnAsIs_null_bool=true` 把无输出块的两种返回对比补齐（`.Invoke()` 得计数为 `0` 的空集合，`.InvokeReturnAsIs()` 得 `$null`）。

闭包与作用域三行是核心亮点：`GetNewClosure_captures_snapshot_while_plain_block_reads_current_dynamic_value_bool=true` 验证了同一起点 `$x=10` 下，普通块在 `$x` 变 `99` 后输出 `99` 而 `GetNewClosure()` 闭包仍输出快照 `10`；`plain_scriptblock_resolves_variable_in_callers_local_scope_777_bool=true` 通过在含 `$local:x = 777` 的函数内调用普通块，拿到精确 `777` 证实了 PowerShell 沿调用链向上查找变量的动态作用域规则。

动态构造与异常包装最后四行：`scriptblock_Create_from_string_compiles_and_runs_bool=true` 验证字符串 `'2 + 3'` 经 `Create` 编译执行结果精确为 `5`；`Create_syntax_error_outer_MethodInvocationException_inner_ParseException_bool=true` 精确检查语法错误的外层异常全名是 `MethodInvocationException`、`.InnerException` 类型全名是 `System.Management.Automation.ParseException`；`call_operator_passes_positional_args_directly_bool=true` 验证 `&` 传位置参数 `5 6` 精确得 `11` 且 `.Invoke(3, 4)` 返回 Collection 计数为 1；`invoke_wraps_user_throw_in_MethodInvocationException_while_call_operator_throws_RuntimeException_bool=true` 对比了用户 `throw` 经两种调用方式抛出的外层异常类型（`.Invoke()` 为 `MethodInvocationException`，`&` 为 `RuntimeException`）。

## 常见报错与排查对照

脚本块与闭包相关问题大多表现为「返回值类型不对」或「变量值不是预期的那个」，下表按症状给出精确诊断：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 调用 `$sb.Invoke()` 后 `$res.GetType()` 显示是泛型 Collection 而不是预期的 int/string | `.Invoke()` 设计就是返回结果列表的 `Collection<PSObject>` 包装（即使只有 1 个结果也不拆包） | 改用 `$sb.InvokeReturnAsIs()` 获取原始标量/数组形态，或者直接用 `& $sb` 调用运算符执行 |
| catch `$sb.Invoke()` 的报错时想读 `$_.Exception.InnerException` 细节发现结构多包了一层，或 `catch [RuntimeException]` 匹配不到 | `.Invoke()` 把脚本块内部的 `RuntimeException` 包装在 `MethodInvocationException` 里作为外层异常抛出 | 在纯 PowerShell 代码里优先用 `& $sb` 调用（直接抛 `RuntimeException`）；必须用 `.Invoke()` 时 catch 后检查 `$_.Exception.InnerException` 取出真实内部异常 |
| 从字符串 `[scriptblock]::Create($userCode)` 编译用户脚本语法错误时，拿 `$_.Exception.Message` 解析行号困难 | 外层是方法调用包装异常，真正的语法错误详情（含扩展错误位置 `Extent` 对象）在内层 `ParseException` 上 | 捕获 `$_.Exception.InnerException`，确认其类型为 `System.Management.Automation.ParseException` 后读它的 `.ErrorRecord` 获取精确出错位置 |
| 循环 `foreach ($x in ...)` 里定义 `$jobs += { Do-Something $x }`，稍后统一执行发现全处理了最后一项 | `$x` 是同一作用域内被反复复用的变量槽位；脚本块延迟执行时按当时环境查到的是循环结束后的最终值 | 循环体内改为 `$jobs += { Do-Something $x }.GetNewClosure()` 捕获当轮快照；或干脆存参数列表到任务执行时再传给带 `param` 的脚本块 |
| 闭包工厂里写 `$count++` 期望每次调用计数递增，结果每次调用都返回 `1` | 脚本块调用创建子作用域，`$count++` 赋值新建子作用域局部变量遮蔽捕获变量，捕获作用域里的 `$count` 从未被改 | 把状态放进引用对象属性：`$state = @{ n = 0 }` 闭包里写 `$state.n++`（实测序列正常递增且多实例互不干扰） |
| 明明只想用脚本块里的局部变量 `$temp`，外部调用后却发现外部同名 `$temp` 被改了（或反过来读到外部同名变量） | PowerShell 动态作用域下子作用域默认可以**读取**外层变量、赋值默认在本地创建，但 `$script:`/引用对象修改会穿透到外层 | 函数/脚本块内尽量用 `param()` 显式传参和 `return` 显式返回值；跨作用域修改变量时显式写清作用域前缀（如 `$local:` / `$script:`）避免误读调用方同名变量 |

## 进阶实测：闭包可变状态 1,1,1 vs 1,2,1,3、foreach 晚绑定对比与参数展开调用

进阶脚本集中深挖了闭包状态管理的对比实验和调用方式组合：普通值变量闭包计数器的 `1,1,1` 序列与引用哈希表计数器的 `1,2,1,3` 序列对照、闭包跨工厂函数生命周期存活、`foreach` 循环中普通块与闭包块捕获差异（`'3,3,3'` 对比 `'1,2,3'`），以及 `.Invoke` 传位置参数、哈希表参数展开（splatting）和字符串返回类型保持。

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

function New-ValueCounter {
    $count = 0
    return { $count++; return $count }.GetNewClosure()
}
$vc = New-ValueCounter
$v1 = & $vc
$v2 = & $vc
$v3 = & $vc
Add-Out 'value_var_increment_in_closure_stays_1_1_1_due_to_child_scope_shadowing_bool' (($v1 -eq 1) -and ($v2 -eq 1) -and ($v3 -eq 1))

function New-BoxCounter {
    $box = @{ n = 0 }
    return { $box.n++; return $box.n }.GetNewClosure()
}
$c1 = New-BoxCounter
$c2 = New-BoxCounter
$r1 = & $c1
$r2 = & $c1
$r3 = & $c2
$r4 = & $c1
Add-Out 'reference_hashtable_counter_persists_mutation_and_isolates_instances_1_2_1_3_bool' (($r1 -eq 1) -and ($r2 -eq 2) -and ($r3 -eq 1) -and ($r4 -eq 3))

function Get-ClosedSb {
    $localVal = 'captured-local-42'
    return { $localVal }.GetNewClosure()
}
$closedOut = Get-ClosedSb
Add-Out 'closure_keeps_captured_local_alive_after_factory_returns_bool' ((& $closedOut) -eq 'captured-local-42')

$plainList = New-Object System.Collections.Generic.List[scriptblock]
$closedList = New-Object System.Collections.Generic.List[scriptblock]
foreach ($i in 1, 2, 3) {
    $plainList.Add({ $i })
    $closedList.Add({ $i }.GetNewClosure())
}
$plainOut = @($plainList | ForEach-Object { & $_ }) -join ','
$closedOutSeq = @($closedList | ForEach-Object { & $_ }) -join ','
Add-Out 'foreach_late_binding_plain_blocks_all_3_vs_closures_1_2_3_bool' (($plainOut -eq '3,3,3') -and ($closedOutSeq -eq '1,2,3'))

$sbp = { param($a, $b) $a + $b }
$inv = $sbp.Invoke(3, 4)
Add-Out 'invoke_with_positional_args_returns_collection_first_item_7_bool' (($inv.Count -eq 1) -and ($inv[0] -eq 7))

$sps = @{ x = 10; y = 3 }
$sbSub = { param([int]$x, [int]$y) $x - $y }
Add-Out 'hashtable_splatting_named_parameters_into_scriptblock_bool' ((& $sbSub @sps) -eq 7)

$sbStr = { 'hello-closure' }
$rs = $sbStr.InvokeReturnAsIs()
Add-Out 'InvokeReturnAsIs_single_string_returns_plain_string_type_bool' (($rs -is [string]) -and ($rs -eq 'hello-closure'))

$sbCommentOnly = { # comment only block
}
Add-Out 'comment_only_scriptblock_invoke_count_0_and_ReturnAsIs_null_bool' (($sbCommentOnly.Invoke().Count -eq 0) -and ($null -eq $sbCommentOnly.InvokeReturnAsIs()))

$cbMath = { param($n) $n * $n }.GetNewClosure()
Add-Out 'closure_with_param_block_computes_independent_args_bool' ((& $cbMath 7) -eq 49 -and (& $cbMath 3) -eq 9)

Write-Output ($lines -join "`n")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
value_var_increment_in_closure_stays_1_1_1_due_to_child_scope_shadowing_bool=true
reference_hashtable_counter_persists_mutation_and_isolates_instances_1_2_1_3_bool=true
closure_keeps_captured_local_alive_after_factory_returns_bool=true
foreach_late_binding_plain_blocks_all_3_vs_closures_1_2_3_bool=true
invoke_with_positional_args_returns_collection_first_item_7_bool=true
hashtable_splatting_named_parameters_into_scriptblock_bool=true
InvokeReturnAsIs_single_string_returns_plain_string_type_bool=true
comment_only_scriptblock_invoke_count_0_and_ReturnAsIs_null_bool=true
closure_with_param_block_computes_independent_args_bool=true
```

前两组计数器对照是理解 PowerShell 闭包最重要的一组实验：`value_var_increment_in_closure_stays_1_1_1_due_to_child_scope_shadowing_bool=true` 验证了值变量 `$count` 连调 3 次精确返回 `1, 1, 1`——每次自增都只在临时子作用域里留下了一个局部 `$count`，函数退出即销毁；而 `reference_hashtable_counter_persists_mutation_and_isolates_instances_1_2_1_3_bool=true` 用 `$box = @{ n = 0 }` 改 `.n` 属性后，两个独立工厂实例的调用序列精确为 `1, 2, 1, 3`（`c1` 第一次 1、第二次 2、`c2` 第一次 1、`c1` 第三次 3）——既持久累加又实例隔离，证明引用类型属性修改才是真正穿透闭包捕获作用域的方式。

`closure_keeps_captured_local_alive_after_factory_returns_bool=true` 验证了闭包对变量生命周期的延长作用：工厂函数 `Get-ClosedSb` 里的局部变量 `$localVal` 本应在函数返回时随作用域销毁，但因为闭包把它捕获进了独立的作用域环境，函数退出后从外部调用闭包依然精确返回 `'captured-local-42'`。

`foreach_late_binding_plain_blocks_all_3_vs_closures_1_2_3_bool=true` 复现了最经典的循环闭包晚绑定坑：同一 `foreach ($i in 1,2,3)` 循环里，`$plainList` 收集的裸脚本块调用结果逗号拼接精确为 `'3,3,3'`，而 `$closedList` 收集的 `.GetNewClosure()` 脚本块结果拼接精确为 `'1,2,3'`——一行对比就把「为什么要给循环里的脚本块加 `GetNewClosure`」讲透了（注意这里闭包内只是**读** `$i` 没有赋值，所以读捕获值不受子作用域赋值遮蔽影响）。

调用参数与类型收尾四行：`invoke_with_positional_args_returns_collection_first_item_7_bool=true` 确认 `$sbp.Invoke(3, 4)` 正确接收位置参数并返回含 1 项（值为 `7`）的 Collection；`hashtable_splatting_named_parameters_into_scriptblock_bool=true` 验证通过哈希表 `@{ x = 10; y = 3 }` 用 `@sps` 语法把命名参数展开传给脚本块的 `param([int]$x, [int]$y)` 形参，计算 `10 - 3` 精确得 `7`（用参数名绑定而非位置顺序绑定，可读性更好）；`InvokeReturnAsIs_single_string_returns_plain_string_type_bool=true` 确认单字符串输出的 `.InvokeReturnAsIs()` 结果类型就是普通 `[string]` 且值精确相等；`comment_only_scriptblock_invoke_count_0_and_ReturnAsIs_null_bool=true` 补充验证只有注释、没有任何输出语句的脚本块与空块行为一致（Collection 的 `Count` 为 `0`，`InvokeReturnAsIs()` 返回 `$null`）；`closure_with_param_block_computes_independent_args_bool=true` 最后确认带 `param` 的闭包每次传入不同参数独立计算正确（`7→49`、`3→9`），参数传递不受闭包状态干扰。

## 注意事项与适用边界

- `.Invoke()` 返回泛型 `Collection` 且把用户异常包成 `MethodInvocationException`；纯 PowerShell 代码里优先用 `& $sb @args`（原生返回形态 + 原生 `RuntimeException`），需要按标量/数组取值或对接 .NET API 时用 `.InvokeReturnAsIs()`。
- 普通脚本块按**动态调用链**解析变量（调用者函数里的同名局部变量会被读到，本机实测读到调用者的 `777`）；把脚本块存起来延迟执行时，外部同名变量很容易污染闭包逻辑——对自由变量用 `.GetNewClosure()` 捕获快照，或显式通过 `param()` 传参。
- 闭包里直接 `$count++` 变量本身每次调用都返回 `1`（子作用域赋值遮蔽捕获变量）；要持久累加状态请把状态放进哈希表/对象属性里改属性值（`$state.n++`）。
- 循环中生成延迟执行脚本块时，`{ $i }` 全部捕获同一个循环变量槽位导致都返回末轮值 `'3'`；写成 `{ $i }.GetNewClosure()` 才能每轮各捕获各的快照值。
