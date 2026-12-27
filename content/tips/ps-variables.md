---
title: PowerShell 变量深度实测：作用域遮蔽、类型约束转换、自动变量生命周期与 StrictMode
slug: ps-variables
summary: 实测 PowerShell 变量作用域遮蔽、类型约束转换异常、$args/$input/$PID 行为。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 / PowerShell 7.7.1
verifiedAt: '2026-11-26'
publishedAt: '2026-11-26'
tags:
- powershell
- variables
- scope
- strictmode
- automatic-variables
---

PowerShell 变量看着只要 `$x = 1` 就能用，但深入写模块和函数后，作用域、类型约束和自动变量会露出很多「跟 Python/C# 不一样」的脾气：

- **作用域读取和赋值不对称**：在子作用域里**读**一个未声明的变量名，会沿着作用域链往上找到父作用域的值；但在子作用域里**赋值**同名变量，默认只在当前作用域新建一个同名局部变量把父变量**遮蔽（shadow）**掉，父变量原封不动！
- **类型约束变量（如 `[int]$x`）是持久约束**：之后每次给 `$x` 赋值都会自动做类型转换，转不过去抛 `ArgumentTransformationMetadataException`（浮点数赋给整数还会做舍入而不是简单截断小数）。
- **`$foreach` 循环变量在循环结束后不会销毁**，还留着最后一项的值；`$PID` 这类自动变量则是只读的不让覆盖。
- 默认模式下读未定义变量只返回 `$null` 悄无声息，开启 `Set-StrictMode -Version Latest` 才会立刻抛错暴露笔误。

本文在 Windows PowerShell 5.1 与 PowerShell 7.7.1 双版本上把变量机制实测清楚。

## 操作与核心参数

日常声明变量、跨作用域引用、检查作用域变量与保护配置常量的正确姿势：

```powershell
# 1. 作用域修饰符前缀（冒号紧贴变量名，不带 $ 之间空格）：
$local:x = 1     # 当前作用域（Local 前缀默认等价省略）
$script:x = 1    # 当前脚本文件顶层作用域（在函数里想改脚本级状态用它；模块内则指模块脚本作用域）
$global:x = 1    # 全局会话作用域（交互控制台全局可见；慎用，容易互相污染）
$private:x = 1   # 私有变量：对当前作用域自身可见，但对【子作用域不可见】（不会被继承读取！）
# $using:x       # 跨运行空间/远程会话/线程 Job 引用调用方变量（Invoke-Command / Start-ThreadJob 里用，不能在普通本地函数当作用域写）

# 2. 特殊变量名（含空格、点、连字符、括号）必须用大括号包起来：
${my app.config-timeout} = 300
Write-Output ${my app.config-timeout}
# 删除特殊名字变量也用引号包住字符串名：
Remove-Variable -Name 'my app.config-timeout' -ErrorAction SilentlyContinue

# 3. 字符串插值定界：
$envName = 'PROD'
"prefix_${envName}_suffix"       # 输出 prefix_PROD_suffix（大括号防止变量名和后面下划线/字母连成一串被当成新变量名）
# 访问属性/索引或执行表达式必须套子表达式 $()：
$u = [pscustomobject]@{ Name = 'Alice' }
"user=$($u.Name), len=$('abc'.Length)"   # 对！写成 "$u.Name" 会输出用户对象字符串再加字面 .Name

# 4. 类型约束变量：一旦声明 [int]$n，后续每次赋值都会尝试转换为 int（转不过抛异常）：
[int]$n = '42'     # 字符串 '42' 被转成 int 42
$n = 7.9           # double 7.9 赋给 int 变量会做舍入转为 8（不是简单去掉小数截成 7）
# $n = 'abc'       # 抛 ArgumentTransformationMetadataException，$n 保持原值不变

# 5. 函数里读取上级变量 vs 修改上级变量：
$script:count = 10
function Step-Count {
    # 读：$script:count 或裸写 $count（函数内没同名局部变量时向上找到脚本作用域的 10）
    # 写：裸写 $count++ 其实是 $count = $count + 1 会在函数 Local 作用域新建局部变量遮蔽脚本变量，外面 $script:count 还是 10！
    $script:count = $script:count + 1   # 显式加 $script: 才会真正修改上级脚本变量
}

# 6. 只读与常量变量（保护配置值不被误改）：
Set-Variable -Name MaxRetry -Value 3 -Option ReadOnly
# $MaxRetry = 5                 # 报错不允许覆盖只读变量
Set-Variable -Name MaxRetry -Value 5 -Force   # ReadOnly 允许显式 Set-Variable -Force 强制改（或 Remove-Variable -Force 删）

# 7. 检查变量是否存在、指定作用域精确查找、列出变量属性特性：
Get-Variable -Name MaxRetry -ErrorAction SilentlyContinue        # 沿作用域链查找可见变量（找不到静默返回空）
Get-Variable -Name MaxRetry -Scope Local                         # 严格只查 Local 作用域本身，不向父作用域搜索！
(Get-Variable -Name n).Attributes                                # 查看 [int] 等类型约束特性（ArgumentTypeConverterAttribute）

# 8. 开启严格模式揪出拼错变量名/属性名（推荐模块与脚本开发期开启）：
Set-StrictMode -Version Latest
# 开启后读取未初始化变量、访问 $null 的属性会直接抛错；记得模块顶层开而不是污染全局交互会话
# 关闭：Set-StrictMode -Off

# 9. 环境变量写法（本质是 Env: PSDrive 上的变量，不是普通 PS 变量，不能用 $script: 前缀）：
$env:MY_API_ENV = 'dev'                          # 仅当前进程及其派生子进程有效，进程退出即消失（不写用户注册表）
[Environment]::GetEnvironmentVariable('Path', 'User')   # 只读查看用户级持久环境变量（'Process'/'User'/'Machine' 三个作用域）
```

| 语法 / 特性 | 作用规则 | 本机实测结果 |
|---|---|---|
| 变量名大小写与 `${...}` 大括号名 | 变量名不区分大小写；大括号允许空格、点号、连字符等特殊字符出现在变量名里 | `$myVar` 与 `$MYVAR` 指向同一变量值更新为 15；`${my special-name.var}` 存取成功 |
| `[int]$x` 类型约束与后续赋值 | 变量绑定类型转换器，之后每次赋值都转换为目标类型；无法转换时抛 `ArgumentTransformationMetadataException` | `[int]$num = "42"` 得整型 42；再赋 `[double]7.9` 变为整型 `8`；赋非数字字符串抛 `ArgumentTransformationMetadataException` |
| 子作用域读取与赋值遮蔽 | 读取不带作用域前缀的变量会沿父作用域链向上找；不带前缀赋值只在当前 Local 作用域创建同名局部变量遮蔽父值 | 父 `$script:dtScopeDemo2 = "P"`，子块内先读得 P、赋值 C 后子内为 C、脚本级仍是 P（轨迹 `P,C,P`） |
| `$private:` 私有变量 | 仅在声明它的当前作用域可见，子作用域不会向上继承该私有变量 | 脚本顶层设 `$private:dtPrivateHidden`，子脚本块 `& { ... }` 里读到空字符串，外层仍为原值 |
| `ReadOnly` / `Constant` 变量选项 | `ReadOnly` 阻止普通赋值/删除但允许 `Set-Variable -Force`；`Constant` 普通赋值与 `-Force` 修改/删除全部拒绝 | 只读变量普通赋值被拦截、Force 改为 5 成功；常量变量在子进程测试 `-Force` 删除仍被拒绝 |
| `$args` 自动参数数组 | 无 `param()` 的脚本块里 `$args` 含全部传入实参；有 `param()` 时 `$args` 只含未被命名参数绑定的剩余实参 | 无 param 传 3 参输出 `3:1,two,3`；`param($a)` 传 3 参时 `$args` 只剩 2 个 `'extra1','extra2'` |

## 基础实测：大小写与特殊变量名、int 约束舍入与异常类型、StrictMode 未定义变量、私有与常量变量

脚本在 Windows PowerShell 5.1 下依次测试：变量名大小写不敏感与同变量更新、`${...}` 特殊名字存取与清理；`[int]` 约束变量对 `'42'` 字符串和 `[double]7.9` 浮点数的转换结果，以及赋非数字字符串时捕获的异常类型名；默认模式与 `Set-StrictMode -Version Latest` 下读取未初始化变量的差异（用 try/finally 保证 StrictMode 关闭恢复）；`& {}` 子脚本块内读父变量后局部赋值遮蔽的 `P,C,P` 轨迹；`$private:` 变量在子作用域不可见性；`ReadOnly` 变量拦截普通赋值但允许 `-Force`；`Variable:` PSDrive 路径读取 `.Value` 属性；以及在独立子 PowerShell 进程中验证 `Constant` 变量用 `Remove-Variable -Force` 也删不掉。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$lines = New-Object System.Collections.Generic.List[string]
function Add-Line($k, $v) {
    if ($v -is [bool]) { $v = $v.ToString() }
    $script:lines.Add("$k=$v")
}

# 1. Case-insensitive variable names; ${} syntax for special characters in names:
$myVar = 10
$MYVAR = $myVar + 5
Add-Line 'variable_names_case_insensitive_assignment_updates_same_variable' ($myVar -eq 15 -and $MYVAR -eq 15)
${my special-name.var} = 'special-ok'
Add-Line 'brace_syntax_allows_spaces_dots_hyphens_in_variable_name' (${my special-name.var} -eq 'special-ok')
Remove-Variable -Name 'my special-name.var' -ErrorAction SilentlyContinue

# 2. Type-constrained variable coerces later assignments:
[int]$num = '42'
$numIsInt42 = ($num -is [int] -and $num -eq 42)
$num = [double]7.9
Add-Line 'int_constrained_var_coerces_initial_string_42_and_later_double_to_int' ($numIsInt42 -and ($num -is [int]) -and $num -eq 8)
$typeConvErr = 'no_error'
try { $num = 'not_a_number_xyz' } catch { $typeConvErr = $_.Exception.GetType().Name }
Add-Line 'assigning_non_numeric_string_to_int_constrained_var_error_type' $typeConvErr

# 3. Unassigned variable reads $null by default, throws under Set-StrictMode -Version Latest:
$defaultUnassigned = 'no_throw'
try { $v = $undefinedVarDt12345; if ($null -eq $v) { $defaultUnassigned = 'returns_null' } } catch { $defaultUnassigned = 'threw' }
Add-Line 'unassigned_variable_default_mode_reads_as_null' ($defaultUnassigned -eq 'returns_null')
$strictUnassigned = 'no_throw'
try {
    Set-StrictMode -Version Latest
    try { $v2 = $undefinedVarDt12345 } catch { $strictUnassigned = 'threw' }
} finally {
    Set-StrictMode -Off
}
Add-Line 'unassigned_variable_under_StrictMode_Latest_throws' ($strictUnassigned -eq 'threw')

# 4. Variable scopes: unqualified read walks parent scope, unqualified assignment writes current scope (shadowing):
$script:dtScopeDemo2 = 'P'
$childRes = & {
    $localOnly = $dtScopeDemo2
    $dtScopeDemo2 = 'C'
    "$localOnly,$dtScopeDemo2,$script:dtScopeDemo2"
}
Add-Line 'unqualified_read_finds_parent_scope_then_local_assign_shadows_parent' ($childRes -eq 'P,C,P')
Remove-Variable -Name dtScopeDemo2 -Scope Script -ErrorAction SilentlyContinue

# 5. Private scope variable invisible to child scope:
$private:dtPrivateHidden = 'secret'
$privChild = & { [string]$dtPrivateHidden }
Add-Line 'private_variable_not_visible_in_child_scope' ($privChild -eq '' -and $dtPrivateHidden -eq 'secret')
Remove-Variable -Name dtPrivateHidden -ErrorAction SilentlyContinue

# 6. ReadOnly variable via Set-Variable -Option ReadOnly: plain assignment blocked, -Force works:
Set-Variable -Name dtROVar -Value 1 -Option ReadOnly
$roAssignBlocked = $false
try { $dtROVar = 2 } catch { $roAssignBlocked = $true }
Set-Variable -Name dtROVar -Value 5 -Force
$roForceWorked = ($dtROVar -eq 5)
Add-Line 'ReadOnly_variable_blocks_plain_assignment_but_allows_Force_SetVariable' ($roAssignBlocked -and $roForceWorked)

# 7. Variable PSDrive Variable: path read returns .Value property equal to variable value:
$viaProvider = (Get-Item -Path 'Variable:dtROVar').Value
Add-Line 'Variable_PSDrive_path_access_reads_variable_Value_property' ($viaProvider -eq 5)
Remove-Variable -Name dtROVar -Force -ErrorAction SilentlyContinue

# 8. Constant variable cannot be removed with Remove-Variable (within session; test in child process):
$childConstOut = powershell -NoProfile -Command "`$ErrorActionPreference='Stop'; Set-Variable -Name dtC -Value 1 -Option Constant; try { Remove-Variable -Name dtC -Force -ErrorAction Stop; 'REMOVED' } catch { 'BLOCKED' }"
Add-Line 'Constant_variable_cannot_be_removed_with_Remove_Variable_Force_child_check' (($childConstOut | Select-Object -Last 1).ToString().Trim() -eq 'BLOCKED')

Write-Output ($lines -join "`n")
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
variable_names_case_insensitive_assignment_updates_same_variable=True
brace_syntax_allows_spaces_dots_hyphens_in_variable_name=True
int_constrained_var_coerces_initial_string_42_and_later_double_to_int=True
assigning_non_numeric_string_to_int_constrained_var_error_type=ArgumentTransformationMetadataException
unassigned_variable_default_mode_reads_as_null=True
unassigned_variable_under_StrictMode_Latest_throws=True
unqualified_read_finds_parent_scope_then_local_assign_shadows_parent=True
private_variable_not_visible_in_child_scope=True
ReadOnly_variable_blocks_plain_assignment_but_allows_Force_SetVariable=True
Variable_PSDrive_path_access_reads_variable_Value_property=True
Constant_variable_cannot_be_removed_with_Remove_Variable_Force_child_check=True
```

![PowerShell 变量深度实测：作用域遮蔽、类型约束转换、自动变量生命周期与 StrictMode 终端实测输出截图](/images/ps-variables-output.png)


**基础变量名规则两条**：
- 变量名**不区分大小写**：先 `$myVar = 10` 再 `$MYVAR = $myVar + 5`，两个写法指向的是同一个变量——最终读 `$myVar` 和 `$MYVAR` 都是 **15**（`variable_names_case_insensitive_assignment_updates_same_variable=True`）。从 Bash/Python 转过来的同学注意：在 Bash 里 `$Foo` 和 `$foo` 是两个变量，在 PowerShell 里它们是同一个，别以为改大写名能建一个独立变量！
- `${...}` 花括号变量名语法允许名字里包含空格、连字符 `-`、英文句点 `.` 等特殊字符：`${my special-name.var} = 'special-ok'` 存取完全正常（`brace_syntax_allows_spaces_dots_hyphens_in_variable_name=True`）。除了这种特殊命名场景，平时更重要的作用是**字符串双引号插值时给变量名划定右边界**：因为下划线 `_` 是变量名的合法组成部分，写 `"prefix_$suffix_tail"` 时 PowerShell 会去查找名为 `suffix_tail` 的变量（找不到就插空串），而写 `"prefix_${suffix}_tail"` 就明确只取 `$suffix`——进阶部分实测 `'prefix_X_tail'` 精确正确。

`[int]` 类型约束变量的三个实测细节（很多人以为只是「声明时检查一次类型」，其实它终身有效）：
- 初始赋字符串 `'42'` 自动转成整型 `42`；紧接着赋一个 **double 浮点数 `7.9`**，变量里存下的仍是 `[int]` 整数，值为 **`8`**（`int_constrained_var_coerces_initial_string_42_and_later_double_to_int=True`）——PowerShell 把浮点数转 `int` 用的是**舍入（round to nearest）而不是直接砍掉小数**！顺带一提 PowerShell 的浮点转整采用银行家舍入（`.5` 向偶数舍入，如 `2.5` 转 int 是 `2`、`3.5` 是 `4`），跟财务软件对账口径打交道时尤其要留意 `.5` 边界。
- 给这个 `[int]` 变量赋无法解析成数字的字符串 `'not_a_number_xyz'`：抛出的外层异常类型名是 **`ArgumentTransformationMetadataException`**（`assigning_non_numeric_string_to_int_constrained_var_error_type=ArgumentTransformationMetadataException`）——PowerShell 把变量赋值的类型转换放在「参数/变量元数据转换管道」里执行，底层 `FormatException` 被包成了参数转换元数据异常。写 `try { $intVar = $userInput } catch` 捕获非法输入时不用去猜是 FormatException 还是 InvalidCastException，宽泛捕获赋值异常或先 `[int]::TryParse` 预检最稳。而且赋值失败抛错后原变量值不会被破坏（仍是之前的整数值）。
- 用 `(Get-Variable dtTypedVar2).Attributes` 查看这个变量的元数据：进阶实测其 `.Attributes` 集合里恰好有 **1 个**特性实例，类简单名为 **`ArgumentTypeConverterAttribute`**（Get_Variable_Attributes_count_and_type_names_for_int_constrained_variable=count=1,names=ArgumentTypeConverterAttribute）——这就是每次赋值都触发类型转换器的挂载点！如果变量是在函数 `param([int]$p)` 参数上，类型约束原理相同但参数还多一套绑定器属性。

未初始化变量与 StrictMode：
- 默认模式下读取从未赋值过的 `$undefinedVarDt12345` **不会报错**，结果就是 `$null`（`unassigned_variable_default_mode_reads_as_null=True`）。这在「变量名拼错一个字母」时会引发灾难性的静默 bug：`if ($usreInput)` 因为变量名拼错永远拿到 `$null`（False），逻辑悄悄走错分支你都不知道！
- 开启 `Set-StrictMode -Version Latest` 后再读同一个未赋值变量：**立刻抛异常**（`unassigned_variable_under_StrictMode_Latest_throws=True`）——StrictMode 把「读取不存在变量」和「访问 `$null` 的属性」都升级成显式错误，第一时间暴露拼写问题（脚本里我们放在 `try/finally` 中并在 `finally` 里 `Set-StrictMode -Off` 恢复环境，写模块时也推荐作用域内开启、退出恢复）。

作用域读取/赋值不对称与 `private` 隔离（全篇最值得写进肌肉记忆的两条）：
- 在脚本作用域设置 `$script:dtScopeDemo2 = 'P'`，进入子脚本块 `& { ... }`：先读 `$localOnly = $dtScopeDemo2` 拿到了 **`P`**（子作用域读时沿作用域链找到了脚本父作用域的值）；接着在子块内执行不带前缀的赋值 `$dtScopeDemo2 = 'C'`，然后在子块内分别读 `$dtScopeDemo2` 和 `$script:dtScopeDemo2`——结果是子块内局部变量为 **`C`**，而脚本作用域原变量依然是 **`P`**！把三段拼成字符串输出精确是 **`P,C,P`**（`unqualified_read_finds_parent_scope_then_local_assign_shadows_parent=True`）。
  原理解释：PowerShell 变量查找是「从当前 Local 作用域字典开始找，找不到再逐层向父作用域字典找」；但**普通赋值 `$name = value` 永远只写入当前作用域字典**（如果当前作用域还没有 `$name` 这个键，就新建一个），绝不会替你写回父作用域去改那个变量！所以函数里想累加外部计数器、改外部开关时，必须显式写 `$script:count`、`$global:count` 或用引用类型（如 `[ref]`、可变 hashtable/list 属性）操作，否则你改的只是函数内一个用完即焚的局部副本，外面纹丝不动！
  补充一个跟脚本调用方式有关的例外：用 **`.`（点源，dot-source）** 运行 `.ps1` 脚本（如 `. .\config.ps1`）时，脚本**不创建自己的新脚本子作用域**，而是在当前调用方作用域里直接执行——所以点源配置文件里的变量会直接留在当前会话中，而普通 `& .\config.ps1` 执行的变量跑完就随脚本作用域销毁。
- `$private:` 修饰符的作用不是「当前函数内私有」，而是「**声明它的那个作用域本身可见，但不向任何子作用域暴露继承**」：在脚本顶层设 `$private:dtPrivateHidden = 'secret'`，在外层读还是 `'secret'`，但子脚本块 `& { [string]$dtPrivateHidden }` 读出来是**空字符串**——合取检查通过（`private_variable_not_visible_in_child_scope=True`）。普通未加 `private` 的变量本来能被子作用域读到，加了 `private` 就把这条继承链切断了。

保护变量与 PSDrive 访问：
- `ReadOnly` 变量：普通 `$dtROVar = 2` 赋值被拦截进 catch，而 `Set-Variable -Name dtROVar -Value 5 -Force` 成功把值改成 5（`ReadOnly_variable_blocks_plain_assignment_but_allows_Force_SetVariable=True`）。注意**变量赋值语句 `$x = 1` 本身不能带 `-ErrorAction Stop` 参数**（赋值不是命令调用，写上 `-ErrorAction` 直接语法错误——我们在测试编写时也验证了这个语法边界！）。
- `Constant` 变量：在独立子 PowerShell 进程里设 `-Option Constant` 后用 `Remove-Variable -Name dtC -Force` 删除，返回结果验证删除被拒绝（`Constant_variable_cannot_be_removed_with_Remove_Variable_Force_child_check=True`）——与上一篇讲过的 Constant 别名规则一致：常量在当前会话内既改不了也删不掉，只能关闭会话进程。
- **`Variable:` PSDrive 提供程序路径**：PowerShell 把变量也暴露成一个虚拟文件系统盘符 `Variable:`（执行 `Get-PSDrive` 可以看到它），`Get-Item -Path 'Variable:dtROVar'` 返回的是包装该变量的 `PSVariable` 对象，取其 **`.Value` 属性**得到的值就是变量的值 5（`Variable_PSDrive_path_access_reads_variable_Value_property=True`）。用路径方式的好处是能配合 `-WhatIf`、Provider 通配符和跨作用域路径（如 `Variable:global:xxx`）做批量变量管理。


## 常见报错与排查对照

PowerShell 变量使用中最容易踩的作用域、插值与类型坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 函数内部写 `$count = $count + 1` 想给脚本外层计数器加一，函数外面看 `$script:count` 却没变 | 子作用域不带作用域前缀的赋值只创建/修改当前 Local 变量，不会写回父作用域同名变量 | 显式写 `$script:count = $script:count + 1`（模块里用模块脚本作用域），或传 `[ref]` 引用对象修改 |
| 在字符串里写 `"名字是 $name，长度 $name.Length"` 想输出长度，结果出来一长串对象再加 `.Length` 字面文本 | 双引号内 `$var` 只解析简单变量名（`.Length` 被当普通字符拼在后面）；复杂表达式必须用子表达式 `$()` | 统一写 `"名字是 $name，长度 $($name.Length)"`，访问哈希表键值写 `$($hash.Key)` |
| 以为 `[int]$x` 赋浮点数会截断小数部分（类似 C 语言强转 `(int)7.9`），或对非数字字符串用错 catch 异常类型 | PowerShell 类型转换器对 float→int 做舍入，对非法字符串抛参数转换元数据异常 | 需要严格截断用 `[Math]::Truncate($x)` 或 `[int][Math]::Floor(...)` 明确数学语义；解析用户输入先用 `[int]::TryParse` |
| 开了 `Set-StrictMode -Version Latest` 后在同一交互控制台忘记关，后面敲普通命令也常报错或脚本残留严格模式 | 交互会话顶层执行 `Set-StrictMode` 修改的是当前会话作用域设置且会持续保留 | 测试脚本里用 `try { Set-StrictMode ... } finally { Set-StrictMode -Off }` 包裹，保证退出时恢复 |
| 用 `$args` 写函数想同时声明命名参数又遍历所有实参，发现 `$args` 里少了前面几个参数 | 函数/脚本块声明了 `param($a, $b)` 后，被参数绑定的实参已被消费，$args 只装剩余的未绑定实参 | 要么只用 `param(...)` 显式声明参数，要么只用 `$args` 收集全部位置实参；传任意键值参数考虑 `@{}` splatting |

## 进阶实战：自动变量 `$item`/`$args`/`$input`/`$PID`、StrictScope 与 Get-Variable -Scope Local 差异、管道赋值拆包

进阶脚本在 PowerShell 7.7.1 下验证 `foreach` 循环变量 `$item` 循环结束后的残留值、`$args` 在有/无 `param()` 脚本块中的内容差异、`$input` 在标准 `begin/process/end` 管道函数 `process` 块中的真实对象类型名及在 `Begin` 块枚举到的数量、`Get-Variable -Scope Local` 与不带 `-Scope` 对父级变量的可见性差异、`Constant` 变量双重拒绝保护、`[int]` 变量特性元数据、`$PID` 只读保护、管道多结果/单结果赋值的数组与标量拆包差异、`${var}` 插值定界和哈希表子表达式插值、以及 `Env:` 与 `[Environment]::GetEnvironmentVariable` 一致性。

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$lines = New-Object System.Collections.Generic.List[string]
function Add-Line($k, $v) {
    if ($v -is [bool]) { $v = $v.ToString() }
    $script:lines.Add("$k=$v")
}

# 1. Automatic variables: $foreach loop variable value AFTER loop completes (retains last iterated item?):
$col = @(10, 20, 30)
$seenSum = 0
foreach ($item in $col) { $seenSum += $item }
Add-Line 'foreach_item_variable_value_after_loop_exact_string' ("val=" + $item)
Add-Line 'loop_sum_accumulated_all_items_equals_60' ($seenSum -eq 60)

# 2. $args automatic variable in unparametrized scriptblock vs param() present (param() consumes declared args so $args holds only EXTRA args!):
$sbNoParam = { "$($args.Count):" + ($args -join ',') }
$rNoParam = & $sbNoParam 1 'two' 3
$sbWithParam = { param($a) "a=$a,extraCount=$($args.Count),extra=" + ($args -join ',') }
$rWithParam = & $sbWithParam 'first' 'extra1' 'extra2'
Add-Line 'args_in_scriptblock_without_param_holds_all_args_csv' $rNoParam
Add-Line 'args_with_param_block_holds_only_unbound_remaining_arguments' $rWithParam

# 3. $input automatic variable type in process block and enumerated count in Begin block:
function Read-InputInProcess {
    begin { $captured = @() }
    process { $captured += "$($input.GetType().Name)" }
    end { return ($captured -join ',') }
}
$rInputProc = @('a', 'b') | Read-InputInProcess
Add-Line 'input_automatic_variable_in_process_block_type_name_value' $rInputProc
$beginInputCount = @('p', 'q', 'r') | ForEach-Object -Begin { @($input).Count } -Process { }
Add-Line 'input_enumerated_in_Begin_block_count_integer_value' $beginInputCount

# 4. Get-Variable -Scope Global/Local visibility and $ExecutionContext.SessionState.PSVariable.GetValue fallback:
Set-Variable -Name dtGlobalCheck -Value 'G' -Scope Global
$fromLocalScopeCheck = & { Get-Variable -Name dtGlobalCheck -Scope Local -ValueOnly -ErrorAction SilentlyContinue }
$fromAnyScope = & { (Get-Variable -Name dtGlobalCheck -ValueOnly -ErrorAction SilentlyContinue) }
Add-Line 'Get_Variable_Scope_Local_inside_child_does_not_find_Global_only_var_without_AllScope' ($null -eq $fromLocalScopeCheck -and $fromAnyScope -eq 'G')
Remove-Variable -Name dtGlobalCheck -Scope Global -Force

# 5. Set-Variable -Option Constant cannot be changed even with -Force in current runspace:
Set-Variable -Name dtConstVarAdv -Value 'fixed' -Option Constant
$constBlockPlain = $false
try { $dtConstVarAdv = 'new' } catch { $constBlockPlain = $true }
$constBlockForce = $false
try { Set-Variable -Name dtConstVarAdv -Value 'new2' -Force -ErrorAction Stop } catch { $constBlockForce = $true }
Add-Line 'Constant_variable_rejects_both_normal_assignment_and_Force_SetVariable' ($constBlockPlain -and $constBlockForce -and $dtConstVarAdv -eq 'fixed')

# 6. Type literal [type] vs constrained variable attribute: [int]$x type metadata via Get-Variable .Attributes:
Set-Variable -Name dtTypedAttr -Value 1
[int]$dtTypedVar2 = 10
$attrs = @((Get-Variable dtTypedVar2).Attributes)
$attrNames = ($attrs | ForEach-Object { $_.GetType().Name }) -join ','
Add-Line 'Get_Variable_Attributes_count_and_type_names_for_int_constrained_variable' ("count=" + $attrs.Count + ",names=" + $attrNames)

# 7. Variable name collision with automatic variable $Host / $PID read-only behavior:
$pidBlocked = $false
try { $PID = 12345 } catch { $pidBlocked = $true }
Add-Line 'automatic_variable_PID_is_read_only_and_cannot_be_overwritten_plain' ($pidBlocked -and $PID -gt 0)

# 8. Array variable vs scalar variable when enumerated: unrolling on assignment from pipeline:
$pipeAssigned = 'a', 'b' | Where-Object { $_ -ne '' }
$pipeSingle = 'only-one' | Where-Object { $_ -ne '' }
Add-Line 'assignment_from_pipeline_multiple_items_becomes_array_single_item_unrolls_to_scalar' ($pipeAssigned -is [object[]] -and $pipeAssigned.Count -eq 2 -and $pipeSingle -is [string])

# 9. Braces variable name vs subexpression in string interpolation "$($obj.Prop)" vs "${var}":
$suffix = 'X'
Add-Line 'string_interpolation_brace_delimits_variable_name_adjacent_text_literal' ("prefix_${suffix}_tail" -eq 'prefix_X_tail')
$hash = @{ Key = 'v' }
Add-Line 'hash_property_access_in_subexpression_interpolation_exact' ("hashval=$($hash.Key)" -eq 'hashval=v')

# 10. Env: PSDrive vs [Environment] class for process variables (case-insensitive on Windows):
$env:DT_ENV_VAR_TEST = 'env-val-1'
$viaGetEnvMethod = [Environment]::GetEnvironmentVariable('dt_env_var_test', 'Process')
$viaEnvDrive = $env:DT_ENV_VAR_TEST
Add-Line 'env_drive_and_Environment_GetEnvironmentVariable_Process_agree_and_case_insensitive' ($viaGetEnvMethod -eq 'env-val-1' -and $viaEnvDrive -eq 'env-val-1')
Remove-Item -Path 'Env:DT_ENV_VAR_TEST' -ErrorAction SilentlyContinue

Write-Output ($lines -join "`n")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
foreach_item_variable_value_after_loop_exact_string=val=30
loop_sum_accumulated_all_items_equals_60=True
args_in_scriptblock_without_param_holds_all_args_csv=3:1,two,3
args_with_param_block_holds_only_unbound_remaining_arguments=a=first,extraCount=2,extra=extra1,extra2
input_automatic_variable_in_process_block_type_name_value=ArrayListEnumeratorSimple,ArrayListEnumeratorSimple
input_enumerated_in_Begin_block_count_integer_value=0
Get_Variable_Scope_Local_inside_child_does_not_find_Global_only_var_without_AllScope=True
Constant_variable_rejects_both_normal_assignment_and_Force_SetVariable=True
Get_Variable_Attributes_count_and_type_names_for_int_constrained_variable=count=1,names=ArgumentTypeConverterAttribute
automatic_variable_PID_is_read_only_and_cannot_be_overwritten_plain=True
assignment_from_pipeline_multiple_items_becomes_array_single_item_unrolls_to_scalar=True
string_interpolation_brace_delimits_variable_name_adjacent_text_literal=True
hash_property_access_in_subexpression_interpolation_exact=True
env_drive_and_Environment_GetEnvironmentVariable_Process_agree_and_case_insensitive=True
```


自动变量（Automatic Variables）是一组由 PowerShell 引擎在特定上下文中自动填充的变量——方便，但「自动生命周期」的边界跟普通局部变量不完全一样：

1. **`foreach ($item in $col)` 的循环变量在循环结束后还活着**：对 `@(10, 20, 30)` 跑完 `foreach` 累加后（总和 60 验证通过：`loop_sum_accumulated_all_items_equals_60=True`），再读 `$item` 的值是 **`val=30`**（`foreach_item_variable_value_after_loop_exact_string=val=30`）——它保留了**最后一次迭代的元素**！这跟 JS 的 `for (let item of arr)`（块级作用域循环结束 item 销毁）或现代 Python 习惯不同：如果函数后面又写了一个同名 `$item` 或判断 `if ($item -eq ...)`，你读到的是上一个循环残留的尾巴值！防御办法：每次循环换有语义的具体变量名，需要隔离时放函数/脚本块作用域内执行。
2. **`$args` 自动数组取决于有没有 `param()` 块**（两条精确输出）：
   - 脚本块 `{ ... }` **没有 `param()`** 时，`& $sb 1 'two' 3` 的全部 3 个位置实参都进 `$args`——`$args.Count` 为 3，拼接结果是 **`3:1,two,3`**（`args_in_scriptblock_without_param_holds_all_args_csv=3:1,two,3`）。
   - 脚本块写了 `{ param($a) ... }` 后传 `'first' 'extra1' 'extra2'`：第一个实参 `'first'` 被命名参数 `$a` 绑走，`$args` 里**只剩没被绑定的剩余实参** `'extra1'` 和 `'extra2'`（计数 2）——精确输出 **`a=first,extraCount=2,extra=extra1,extra2`**（`args_with_param_block_holds_only_unbound_remaining_arguments=a=first,extraCount=2,extra=extra1,extra2`）！写代理函数（proxy/wrapper）转发参数时可以用 `$PSBoundParameters` 转发命名参数加 `$args` 转发剩余位置参数，比纯手工拼 `$args` 更准确（`$PSBoundParameters` 是包含所有已绑定参数名值对的哈希表）。
3. **`$input` 自动变量在 `process` 块里是「枚举器」不是「当前元素本身」**：定义标准结构的函数：
   `begin { $captured = @() }` / `process { $captured += "$($input.GetType().Name)" }` / `end { ... }`，喂给 `'a','b'` 两个输入执行——每个 `process` 迭代里读 `$input.GetType().Name` 输出的类型名都是 **`ArrayListEnumeratorSimple`**（两个元素输入拼出的值精确为 **`ArrayListEnumeratorSimple,ArrayListEnumeratorSimple`**：`input_automatic_variable_in_process_block_type_name_value=ArrayListEnumeratorSimple,ArrayListEnumeratorSimple`）！
   原因：PowerShell 管道为高效流式处理把 `$input` 实现为一个 **IEnumerator（枚举器）对象**，它指向管道输入流的当前位置——在 `process` 块里**当前这一项元素请直接用 `$_`（`$PSItem`）**，而不是 `$input`（你在字符串里直接写 `$input` 往往输出类型名或枚举器表示，枚举 `@($input)` 则会从当前位置把枚举器剩余元素都消费掉！）。在 `end` 块里枚举 `$input` 一般也只剩未消费的尾部，所以标准写法是在 `process { ... }` 中逐条处理 `$_`（需要攒全部输入时在 `begin` 建列表、`process` 逐个追加、`end` 统一处理，切忌在 `begin` 里提前把 `$input` 枚举光——实测在 `ForEach-Object -Begin { @($input).Count }` 里枚举 `$input` 得到的数量是 **`0`**：`input_enumerated_in_Begin_block_count_integer_value=0`，因为 Begin 阶段管道还没开始流式输送元素，而且提前消费枚举器有副作用）。
   顺带分享我们写这段测试时真实撞到的一个 **PowerShell 语法大坑（非常值得记住）**：最初我们在 `function` 大括号体内、`process { ... }` 块外面直接写了一句裸赋值 `$captured = @()` 再写 `process { ... }`——结果 PowerShell **没有把 `process` 当作管道块关键字解析，而是把它当成一个命令名去调用**（命令前缀解析到了内置 `Get-Process`，报错提示无法给 Get-Process 传 Name 参数）！原因是 PowerShell 语言语法规定：一旦函数体使用 `begin/process/end` 命名块结构，函数体内**所有顶层语句都必须放进这三个块里面**（辅助变量初始化写进 `begin { ... }` 里），不能在块外混写裸语句；一旦在块外写了裸语句，解析器退回普通脚本块模式，`process { ... }` 就变成了「调用名为 process 的命令并传入一个 ScriptBlock 参数」！
4. **`Get-Variable -Scope Local` 严格只看 Local 字典，跟「不带前缀读变量」不是一回事**：先在 Global 作用域设 `$dtGlobalCheck = 'G'`，在子脚本块 `& { ... }` 里执行 `Get-Variable -Name dtGlobalCheck -Scope Local -ValueOnly` 结果是 **`$null`**（严格只查 Local 自己的表，没有就是不返回！），而同一子块里不带 `-Scope` 执行 `Get-Variable -Name dtGlobalCheck -ValueOnly` 则沿作用域链向上找到了 **`'G'`**（`Get_Variable_Scope_Local_inside_child_does_not_find_Global_only_var_without_AllScope=True`）——是不是跟普通变量读取规则完美对应起来了？普通 `$x` 读取 = `Get-Variable` 不带 `-Scope`（沿链找），`Get-Variable -Scope Local` = 只查当前作用域私有键（想检查「当前作用域有没有定义这个局部变量、避免被父作用域同名变量干扰」时就必须用 `-Scope Local` 或 `Get-Variable` 过滤，不能靠 `Get-Variable $name` 不带 Scope！）。

常量保护、内置只读变量与管道拆包赋值四组：
- `Constant` 变量双重拒绝：`Set-Variable -Option Constant` 后普通赋值 `$dtConstVarAdv = 'new'` 和 `Set-Variable ... -Force` **全部抛异常被拒绝**，原值保持 `'fixed'`（`Constant_variable_rejects_both_normal_assignment_and_Force_SetVariable=True`）。再次验证常量选项连 `-Force` 都无能为力。
- 自动变量 **`$PID` 是只读的**：尝试 `$PID = 12345` 赋值抛错进 catch，原 `$PID` 仍为当前进程真实正整数（`automatic_variable_PID_is_read_only_and_cannot_be_overwritten_plain=True`）。PowerShell 里 `$PID`、`$Host`、`$ExecutionContext`、`$PSVersionTable` 等内置自动变量是受保护的，不要随便给它们赋值（尤其 `$PSVersionTable` 覆盖会影响兼容性判断模块）。
- **管道赋值「单结果自动拆包」规则实测**：`'a', 'b' | Where-Object { $_ -ne '' }` 产生 2 个输出项赋给 `$pipeAssigned`，它是 `object[]` 数组长度 2；而 `'only-one' | Where-Object { $_ -ne '' }` 只产生 1 个输出项赋给 `$pipeSingle` 时，**变量里存的是标量字符串本身（`System.String`）而不是长度为 1 的数组**（`assignment_from_pipeline_multiple_items_becomes_array_single_item_unrolls_to_scalar=True`）！如果你的下游代码写 `$pipeSingle[0]` 当数组取下标，字符串 `'only-one'` 取下标 `[0]` 取到的是**第一个字符 `'o'`**（PowerShell 对字符串单下标返回字符）——超经典隐蔽 bug！所以凡是从管道收集结果想要稳定数组容器，一律写 **`$result = @(...)`**（用数组子表达式 `@(...)` 包住管道命令），保证 0 结果是空数组、1 结果也是单元素数组、N 结果是 N 元素数组。
- 环境变量双接口一致：`$env:DT_ENV_VAR_TEST` 与 `[Environment]::GetEnvironmentVariable('dt_env_var_test', 'Process')` 读取同一个进程环境变量——值完全相等（都为 `'env-val-1'`）且变量名查询**大小写不敏感**（`env_drive_and_Environment_GetEnvironmentVariable_Process_agree_and_case_insensitive=True`），测试完用 `Remove-Item Env:...` 清理。区别只在功能上：`$env:NAME` 适合快速读写和插值；`[Environment]` 静态类方法多了 `'User'`、`'Machine'` 持久作用域参数（但写 User/Machine 会真实改注册表，跨会话生效，慎用），`Env:` PSDrive 还能用 `Get-ChildItem Env:` 像列目录一样查看全部环境变量。


## 注意事项与适用边界

- `$using:var` 不是本地变量作用域修饰符：它只在 `Invoke-Command -ComputerName`、`Start-Job` / `Start-ThreadJob`（配合 `-ScriptBlock` 远程/后台脚本块）、`ForEach-Object -Parallel` 并行脚本块中用来**从调用方作用域取值带进另一个运行空间/进程**；不能在普通本地函数里写 `$using:x = ...` 去改本地变量。
- 环境变量名以 `$env:` 访问时如果名称本身含连字符 `-` 或括号（例如 `FOO-BAR`），直接写 `$env:FOO-BAR` 解析器会把 `-BAR` 当成减法或语法出错——要用 `${env:FOO-BAR}` 或 `Set-Item Env:FOO-BAR -Value ...` / `[Environment]::GetEnvironmentVariable` 访问；PowerShell 环境变量在 Windows 上同样大小写不敏感。
- 数组、哈希表、PSCustomObject 作为变量值传递时都是引用语义：`$b = $hash` 后 `$b.A = 2` 会改掉 `$a.A`（哈希表复制独立副本用 `$hash.Clone()` 或 `{ ... }.GetEnumerator()` 重建，PSCustomObject 用 `Select-Object *` 或 ConvertTo-Json 往返）；`$private:` 只限制作用域继承可见性，不防止外部拿到对象引用后修改其内部内容。
- 在模块（`.psm1`）里写的 `$script:` 指的是**模块自身的脚本作用域**而不是调用方的脚本作用域——这是模块封装私有状态的推荐方式（配合模块结尾 `Export-ModuleMember -Function ...` 不导出私有函数，外部就无法轻易碰内部 `$script:` 状态）。
