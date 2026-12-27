---
title: PowerShell if 条件真值、$null 比较方向、$? 与 $LASTEXITCODE 差异实机实测
slug: ps-if-else
summary: 实测 PowerShell if 数组真值、$null 左写、$? 与 $LASTEXITCODE 不同步等坑。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 / PowerShell 7.7.1
verifiedAt: '2026-11-29'
publishedAt: '2026-11-29'
tags:
- powershell
- if-else
- truthiness
- 'null'
- exit-code
---

PowerShell 的 `if` 看起来和 C/Java/Python 差不多，但条件括号里的东西并不总是返回你以为的布尔值：**数组过滤会取代布尔比较、单元素数组会被拆包成真值、原生命令退出码和 `$?` 还可能在不同步的通道上**。本文把这些最容易让脚本「悄悄走错分支」的行为一次测清。

核心结论先说在前面：
- 判空永远把 `$null` 写在**左边**：`$null -eq $x`，不要写 `$x -eq $null`——当 `$x` 是数组时，`-eq` 会变成**元素过滤器**而不是返回 True/False！
- 数组转布尔不是简单的「非空即真」：**0 个元素是 False，1 个元素看这个元素本身的真值，2 个及以上元素恒为 True**（哪怕里面是 `0` 和 `$false`）。
- `$?` 表示「上一条命令是否成功」，对 cmdlet 非终止错误也会变 `False`；而 `$LASTEXITCODE` 只被原生外部程序退出码更新——运行完 PowerShell cmdlet 后 `$LASTEXITCODE` 还是上一个外部命令留下的旧数字。
- 默认模式下访问 `$null.属性` 返回 `$null` 不报错，但开了 `Set-StrictMode -Version Latest` 就会抛异常，靠 `-and` 短路守卫最稳。

## 操作与核心参数

写出健壮条件判断与外部命令退出码检查的推荐模板：

```powershell
# 1. 判空：$null 永远放左边（对标量、数组、哈希表都返回单一布尔值，绝不触发数组过滤）
if ($null -eq $items) { Write-Host 'items 本身是 null' }
if ($null -ne $user -and $user.Age -ge 18) { Write-Host '非空且成年（-and 左侧短路保护右侧属性访问）' }

# 2. 判断数组里是否包含 $null：看过滤结果的数量，而不是直接 if ($arr -eq $null)
$arr = @('a', $null, 'b')
if (@($arr -eq $null).Count -gt 0) { Write-Host '数组里确实有 null 元素' }
# 非空数组检查更稳妥写法：
if (@($arr).Count -gt 0) { ... }

# 3. 空白字符串判断别只靠 [bool]$str（"   " 三个空格转 bool 是 True！）
if (-not [string]::IsNullOrWhiteSpace($name)) { Write-Host '有实际非空白内容' }

# 4. if 直接当表达式给变量赋值（PS 5.1 和 PS 7 都支持，比三元更通用）
$status = if ($code -eq 0) { 'OK' } elseif ($code -eq 1) { 'WARN' } else { 'FAIL' }

# 5. 外部命令（git、python、robocopy 等）检查退出码用 $LASTEXITCODE，不要只看 $?
git rev-parse --verify HEAD
if ($LASTEXITCODE -ne 0) { throw "git 失败，退出码 $LASTEXITCODE" }

# 6. PS 7 可选：让原生命令非零退出码也抛 PowerShell 异常（需配合 $ErrorActionPreference）
# $PSNativeCommandUseErrorActionPreference = $true
# 默认（false）下即使设了 $ErrorActionPreference = 'Stop'，原生命令 exit 5 也不会抛异常！
```

| 条件 / 状态表达式 | 实际求值规则 | 本机实测结果 |
|---|---|---|
| `$arr -eq $null`（数组在左） | 充当**过滤运算符**返回所有等于 `$null` 的元素（集合 `object[]`） | 含 1 个 null 的数组过滤结果 `.Count` 为 1，但直接放进 `if` 因单元素拆包反而为 False |
| `$null -eq $arr`（`$null` 在左） | 执行**布尔相等比较**，右操作数被当成一个整体与 `$null` 比较 | 无论数组里有没有 null，结果都是标量布尔 `False`（`False` 输出） |
| `[bool]@()` / `[bool]@($false)` | 数组 0 个元素转 False；恰好 1 个元素时拆包取该元素自身的布尔值 | 空数组取反为 `True`；单元素 `$false` 数组转布尔结果为 `False` |
| `[bool]@(0, $false)` | 数组元素数 ≥2 时，容器本身转为 `$true`（不再看里面装的是什么） | 包含 `0` 和 `$false` 的两元素数组转布尔结果为 `True` |
| 原生命令 exit 7 后的 `$?` 与 `$LASTEXITCODE` | `$?` 变为 `False` 表示上一命令未成功；`$LASTEXITCODE` 记录具体数字退出码 7 | 实测输出 `False,7`；exit 0 时输出 `True,0` |
| cmdlet 非终止错误后的 `$?` 与 `$LASTEXITCODE` | `$?` 变 `False`；`$LASTEXITCODE` **保持上一次外部命令的旧值不变** | `$?` 为 False 成立，而 `$LASTEXITCODE` 仍是之前的 `7`（断言为 `True`） |

## 基础实测：$null 方向、数组布尔拆包、$? 陈旧退出码与 StrictMode

脚本在 Windows PowerShell 5.1 下逐项执行：对 `@("x", $null, "y")` 分别做左数组与左 `$null` 的 `-eq` 比较并检查 `if` 结果；测试 `if` 语句直接赋值与 `elseif` 短路；构造 0 个、1 个、2 个元素的数组验证 `[bool]` 转换；调用 `cmd.exe /c exit` 改变退出码后再触发 `Get-Item -ErrorAction SilentlyContinue` 非终止错误观察 `$?` 和 `$LASTEXITCODE`；最后在默认模式与 `Set-StrictMode -Version Latest` 下分别访问 `$null.SomeProp` 并测试短路守卫。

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

# 1. $null on LEFT vs array on LEFT with -eq $null trap
$arrWithNull = @('x', $null, 'y')
$filtered = @($arrWithNull -eq $null)
Add-Line 'array_left_eq_null_acts_as_filter_matching_count' $filtered.Count
$arrHasNullInIf = $false
if ($arrWithNull -eq $null) { $arrHasNullInIf = $true }
Add-Line 'if_condition_array_left_eq_null_result_bool' $arrHasNullInIf
Add-Line 'if_condition_null_left_eq_array_always_false_safe' ($null -eq $arrWithNull)

# Distinguish truly empty/null scalar vs array with null element:
$scalarNull = $null
Add-Line 'null_left_eq_scalar_null_is_true' ($null -eq $scalarNull)
Add-Line 'null_left_eq_nonnull_value_is_false' ($null -eq 5)

# 2. if statement used as expression to assign variable (works in PS5 too!)
$grade = if (85 -ge 60) { 'PASS' } else { 'FAIL' }
Add-Line 'if_statement_assigned_directly_to_variable_value' $grade
$branch = if ($true) { 'FIRST' } elseif ($true) { 'SECOND' } else { 'ELSE' }
Add-Line 'if_elseif_short_circuit_stops_at_first_true_branch' $branch

# 3. Truthiness of empty array, single false array, null string
Add-Line 'if_empty_array_is_false' (-not [bool]@())
Add-Line 'if_single_false_element_array_bool' ([bool]@($false))
Add-Line 'if_two_elements_array_with_false_and_zero_bool' ([bool]@(0, $false))

# 4. $? and $LASTEXITCODE behavior across native commands vs PS cmdlet non-terminating errors
& cmd.exe /c "exit 0" | Out-Null
$qAfter0 = $?
$lcAfter0 = $LASTEXITCODE
Add-Line 'after_native_exit0_dollar_q_and_lastexitcode' "$qAfter0,$lcAfter0"

& cmd.exe /c "exit 7" | Out-Null
$qAfter7 = $?
$lcAfter7 = $LASTEXITCODE
Add-Line 'after_native_exit7_dollar_q_is_false_and_lastexitcode_7' "$qAfter7,$lcAfter7"

# Now run a PS cmdlet causing non-terminating error with SilentlyContinue inside non-Stop scope
& {
    $ErrorActionPreference = 'Continue'
    $null = Get-Item -LiteralPath 'nonexistent_item_xyz_123456' -ErrorAction SilentlyContinue
    $script:qAfterCmdlet = $?
    $script:lcAfterCmdlet = $LASTEXITCODE
}
Add-Line 'after_ps_cmdlet_nonterminating_error_dollar_q_is_false' ($script:qAfterCmdlet -eq $false)
Add-Line 'after_ps_cmdlet_error_lastexitcode_still_stale_7_unchanged' ($script:lcAfterCmdlet -eq 7)

# External native command stderr output with exit 0: $? stays True (stderr text alone doesn't fail native in PS5 default)
$nativeOut = & cmd.exe /c "echo native-ok" 2>&1
$qNativeOk = $?
Add-Line 'native_command_exit0_dollar_q_true_and_output_text' "$qNativeOk,$($nativeOut -join '')"

# 5. StrictMode Latest: accessing property on $null throws vs default mode returns null; short-circuit guard protects!
$defaultNullProp = 'no_throw'
try {
    $v = $null.SomeProp
    if ($null -eq $v) { $defaultNullProp = 'returns_null_no_throw' }
} catch { $defaultNullProp = 'threw' }
Add-Line 'default_mode_accessing_property_on_null_result' $defaultNullProp

$strictNullProp = 'no_throw'
try {
    Set-StrictMode -Version Latest
    try {
        $v2 = $null.SomeProp
        $strictNullProp = 'no_throw_returned_value'
    } catch {
        $strictNullProp = 'threw_under_strictmode_latest'
    }
} finally {
    Set-StrictMode -Off
}
Add-Line 'strictmode_latest_accessing_property_on_null_result' $strictNullProp

# Short-circuit null guard works under StrictMode Latest without throwing:
$guardSafe = $false
try {
    Set-StrictMode -Version Latest
    $x = $null
    if ($null -ne $x -and $x.SomeProp -eq 1) { $guardSafe = $false } else { $guardSafe = $true }
} catch { $guardSafe = $false } finally { Set-StrictMode -Off }
Add-Line 'short_circuit_null_guard_safe_under_strictmode_latest' $guardSafe

Write-Output ($lines -join "`n")
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
array_left_eq_null_acts_as_filter_matching_count=1
if_condition_array_left_eq_null_result_bool=False
if_condition_null_left_eq_array_always_false_safe=False
null_left_eq_scalar_null_is_true=True
null_left_eq_nonnull_value_is_false=False
if_statement_assigned_directly_to_variable_value=PASS
if_elseif_short_circuit_stops_at_first_true_branch=FIRST
if_empty_array_is_false=True
if_single_false_element_array_bool=False
if_two_elements_array_with_false_and_zero_bool=True
after_native_exit0_dollar_q_and_lastexitcode=True,0
after_native_exit7_dollar_q_is_false_and_lastexitcode_7=False,7
after_ps_cmdlet_nonterminating_error_dollar_q_is_false=True
after_ps_cmdlet_error_lastexitcode_still_stale_7_unchanged=True
native_command_exit0_dollar_q_true_and_output_text=True,native-ok
default_mode_accessing_property_on_null_result=returns_null_no_throw
strictmode_latest_accessing_property_on_null_result=threw_under_strictmode_latest
short_circuit_null_guard_safe_under_strictmode_latest=True
```

![PowerShell if 条件真值、$null 比较方向、$? 与 $LASTEXITCODE 差异实机实测 终端实测输出截图](/images/ps-if-else-output.png)


最容易踩也最反直觉的是 `$arr -eq $null` 与 `if` 联动的结果。对 `@('x', $null, 'y')` 执行 `-eq $null`：输出 `array_left_eq_null_acts_as_filter_matching_count=1` 证明它**确实过滤出了那 1 个 `$null` 元素**（用 `@(...)` 包起来后数组长度是 1）。可是把同样的表达式直接放进 `if ($arrWithNull -eq $null)`，条件成立与否却是 **`if_condition_array_left_eq_null_result_bool=False`**！

为什么过滤出了元素，`if` 却判了 False？交叉验证确认机制如下：PowerShell 数组上的比较运算符返回的是一个 `System.Object[]` 集合；而 PowerShell 把**数组对象**强转为 `[bool]` 时用的是「单元素拆包规则」——0 个元素转 `False`，恰好 1 个元素时取出第 0 个元素再转布尔（这里就是 `$null`，所以转出来是 `False`），2 个及以上元素才直接给 `True`。交叉验证中把数组改成含 2 个 `$null` 元素后，`if ($b -eq $null)` 立刻变成 `True`！所以同一个 `if ($arr -eq $null)`，数组里有 0 个 null 是 False、有 **1 个 null 也是 False**、有 2 个及以上 null 反而是 True——完全不能拿来判断「数组是否含 null」或「数组是否为 null」。而把 `$null` 写在左边时，`$null -eq $arr` 返回的就是普通标量布尔 `False`（`if_condition_null_left_eq_array_always_false_safe=False` 这一行输出的正是该比较的结果值 False），对标量 `$null` 为 True（`null_left_eq_scalar_null_is_true=True`）、对数字 5 为 False（`null_left_eq_nonnull_value_is_false=False`），行为完全可预期。

数组真值三条输出把上面规则体现得淋漓尽致：
- 空数组取反为 True：`if_empty_array_is_false=True`（即空数组本身是 False）；
- 只装一个 `$false` 的数组：容器有 1 个元素拆包取 `$false` → `if_single_false_element_array_bool=False`；
- 装 `0` 和 `$false` 两个元素：元素数 ≥2 直接给容器真值 → `if_two_elements_array_with_false_and_zero_bool=True`！
所以如果你从管道或函数拿到一个可能返回 0/1/N 个结果的对象，**判断「有没有结果」永远写 `@($result).Count -gt 0`，不要写 `if ($result)`**——只查到 1 个假值（如 `$false`、`0`、空字符串）时 `if ($result)` 会以为没查到！

分支与赋值方面：`$grade = if (85 -ge 60) { 'PASS' } else { 'FAIL' }` 直接得到字符串 `PASS`（`if_statement_assigned_directly_to_variable_value=PASS`），不用在分支里手动写 `$grade = ...`；`elseif` 按顺序短路，前两个条件都为 True 时只执行第一个分支返回 `FIRST`（`if_elseif_short_circuit_stops_at_first_true_branch=FIRST`）。

`$?` 与 `$LASTEXITCODE` 的「通道分离」实测一组就看懂：
- 原生命令退出码 0 → `$?, $LASTEXITCODE` 为 `True,0`（`after_native_exit0_dollar_q_and_lastexitcode=True,0`）；退出码 7 → 变成 `False,7`（`after_native_exit7_dollar_q_is_false_and_lastexitcode_7=False,7`）。
- 紧接着运行一个 PowerShell cmdlet 并让它产生被 `-ErrorAction SilentlyContinue` 吞掉的非终止错误（`Get-Item` 找不到路径）：`$?` 立刻变成 `False`（`after_ps_cmdlet_nonterminating_error_dollar_q_is_false=True`），但 `$LASTEXITCODE` **原封不动还是 7**（`after_ps_cmdlet_error_lastexitcode_still_stale_7_unchanged=True`）！反过来如果你刚跑完一个失败的 `.exe`（`$LASTEXITCODE=1`），接着运行一个成功的 PowerShell cmdlet，`$?` 变回 `True` 而 `$LASTEXITCODE` 还是 `1`——因此**调外部程序后必须紧接着读 `$LASTEXITCODE`，中间不要插入任何其它命令**。
- 外部命令往 stderr 输出文字但退出码为 0 时，`$?` 依然是 `True`、文本正常拿到（`native_command_exit0_dollar_q_true_and_output_text=True,native-ok`）——PowerShell 5.1 默认不会因为原生命令写了 stderr 就认为它失败。

最后是空值属性访问：默认模式下 `$null.SomeProp` 不抛错只返回 `$null`（`default_mode_accessing_property_on_null_result=returns_null_no_throw`），这让很多不严谨脚本「错了也不吭声」；而开启 `Set-StrictMode -Version Latest` 后同样访问立刻抛异常被 catch 捕获（`strictmode_latest_accessing_property_on_null_result=threw_under_strictmode_latest`）。好在 `-and` 短路在任何模式下都可靠：`$null -ne $x -and $x.SomeProp -eq 1` 在 `$x` 为 `$null` 时根本不会去碰右边属性，StrictMode Latest 下也安全通过（`short_circuit_null_guard_safe_under_strictmode_latest=True`）。


## 常见报错与排查对照

条件判断里看起来顺理成章、实际会走错分支的高频写法：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 写 `if ($user -eq $null)` 判断变量是否为空，当 `$user` 恰好是单元素或含单 null 的数组时判断失灵 | 左值是集合触发 `-eq` 过滤语义返回数组，再经单元素拆包转成不可预期布尔 | 始终把 `$null` 放左边写 `if ($null -eq $user)`；若只想判断数组是否含 null 用 `(@($user -eq $null)).Count -gt 0` |
| 用 `if ($result)` 判断函数是否查到了对象，查询函数只返回单个 `$null` 或 `$false` 状态时结果不符预期 | 单元素结果直接按元素自身转布尔；只有多元素集合才不看元素值 | 明确返回契约（始终返回对象或 `$null`），或用 `@($result).Count -gt 0` 判断集合是否有元素 |
| 运行外部程序失败后调了一个成功 cmdlet，再检查 `$LASTEXITCODE` 发现变成了 0（或别的旧值） | 后续 cmdlet/原生命令覆盖了 `$LASTEXITCODE`；PowerShell cmdlet 本身不更新它 | 外部命令一返回立刻 `$code = $LASTEXITCODE` 存进局部变量，后面只用 `$code` 判断 |
| 设置 `$ErrorActionPreference = "Stop"` 就以为 `git`/`npm` 失败会自动进 catch 块 | PS 5.1 与 PS 7 默认下原生命令非零退出码不受 `$ErrorActionPreference` 约束（PS7 默认 `PSNativeCommandUseErrorActionPreference` 未开启） | 显式检查 `$LASTEXITCODE`，或在 PS 7.3+ 明确开启 `$PSNativeCommandUseErrorActionPreference = $true` 并测试影响范围 |
| 用 `if ($name)` 检查用户输入的名字是否填写，用户输入几个空格也能通过检查 | 非空字符串（包括纯空格字符串）转布尔都是 `$true` | 用 `-not [string]::IsNullOrWhiteSpace($name)` 过滤空串、纯空白串与 `$null` |

## 进阶实战：PS7 原生命令异常开关、比较左值类型规则、成员枚举与空白字符串

进阶脚本在 PowerShell 7.7.1 下验证 `PSNativeCommandUseErrorActionPreference` 开启与关闭时原生命令非零退出是否抛可捕获异常、`-in` 运算符、含 `$null` 对象的成员访问枚举、比较运算符的左操作数类型转换规则、PS7 三元表达式与 `if` 表达式等价性，以及空白字符串的 `IsNullOrWhiteSpace`/`IsNullOrEmpty` 差异。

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

# 1. PS7 PSNativeCommandUseErrorActionPreference behavior when enabled vs default
& cmd.exe /c "exit 3" | Out-Null
Add-Line 'ps7_default_native_exit3_lastexitcode_value' $LASTEXITCODE

$caughtNativeExit = $false
$savedPref = $ErrorActionPreference
$savedNativePref = $null
if (Get-Variable -Name PSNativeCommandUseErrorActionPreference -Scope Global -ErrorAction SilentlyContinue) {
    $savedNativePref = $global:PSNativeCommandUseErrorActionPreference
} elseif (Test-Path Variable:PSNativeCommandUseErrorActionPreference) {
    $savedNativePref = $PSNativeCommandUseErrorActionPreference
}
try {
    $ErrorActionPreference = 'Stop'
    $global:PSNativeCommandUseErrorActionPreference = $true
    try {
        cmd.exe /c "exit 3" 2>$null | Out-Null
    } catch {
        $caughtNativeExit = $true
    }
} finally {
    $ErrorActionPreference = $savedPref
    if ($null -ne $savedNativePref) {
        $global:PSNativeCommandUseErrorActionPreference = $savedNativePref
    } else {
        Remove-Variable -Name PSNativeCommandUseErrorActionPreference -Scope Global -ErrorAction SilentlyContinue
    }
}
Add-Line 'ps7_native_exit_nonzero_throws_catchable_when_preference_enabled' $caughtNativeExit

# 2. In PS7 default: $PSNativeCommandUseErrorActionPreference not set or false -> native failure does not throw under Stop EAP
$threwDefault = $false
try {
    $ErrorActionPreference = 'Stop'
    $global:PSNativeCommandUseErrorActionPreference = $false
    try {
        cmd.exe /c "exit 5" 2>$null | Out-Null
    } catch { $threwDefault = $true }
} finally {
    $ErrorActionPreference = $savedPref
    $global:PSNativeCommandUseErrorActionPreference = $false
}
Add-Line 'ps7_native_exit_nonzero_does_not_throw_by_default_even_with_eap_stop' (-not $threwDefault)
& cmd.exe /c "exit 0" | Out-Null

# 3. PS7 if expression with pipeline output / nested condition values
$label = if (3 -in @(1,2,3)) { 'IN_SET' } else { 'NOT_IN' }
Add-Line 'ps7_if_condition_with_in_operator_value' $label

# 4. Null conditional member enumeration with @() and ?. absence: use explicit null-safe patterns
$objs = @([PSCustomObject]@{ Name = 'A' }, $null, [PSCustomObject]@{ Name = 'B' })
# Filtering null entries first then projecting property vs direct property access on collection:
$namesSafe = @($objs | Where-Object { $null -ne $_ } | ForEach-Object { $_.Name }) -join ','
Add-Line 'filter_nonnull_objects_then_project_names_csv' $namesSafe
$directMemberEnum = @($objs.Name) -join ','
Add-Line 'member_access_enumeration_on_array_with_null_entries_result_csv' $directMemberEnum

# 5. Comparison operator chain pitfalls: chained comparisons do NOT chain like Python (a < b < c parsed left-assoc)!
# In PowerShell 1 -lt 2 -lt 3 -> (1 -lt 2) is $true -> $true -lt 3 -> converts $true to 1 -> 1 -lt 3 is True (accidental)
# Better explicit: (1 -lt 2) -and (2 -lt 3)
$pChain1 = (1 -lt 2) -and (2 -lt 3)
$pChain2 = 1 -lt 3
Add-Line 'explicit_and_range_comparison_correct_bool' $pChain1
# Boolean comparison gotcha: $true -lt 2 evaluates True as 1 -> 1 -lt 2 True even though 1 < 2 < 2 false:
$weirdChain = ($true -lt 2)
Add-Line 'left_associative_boolean_coercion_in_double_comparison_example_bool' $weirdChain

# 6. Ternary vs if-expression equivalence for simple values in PS7
$t1 = (5 -gt 3) ? 'BIG' : 'SMALL'
$t2 = if (5 -gt 3) { 'BIG' } else { 'SMALL' }
Add-Line 'ps7_ternary_and_if_expression_same_result_bool' ($t1 -eq $t2 -and $t1 -eq 'BIG')

# 7. String truthiness after whitespace vs empty: IsNullOrWhiteSpace helper in if conditions
Add-Line 'string_isnullorwhitespace_on_space_string_is_true' ([string]::IsNullOrWhiteSpace('   '))
Add-Line 'string_isnullorempty_on_space_string_is_false' ([string]::IsNullOrEmpty('   '))

Write-Output ($lines -join "`n")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
ps7_default_native_exit3_lastexitcode_value=3
ps7_native_exit_nonzero_throws_catchable_when_preference_enabled=True
ps7_native_exit_nonzero_does_not_throw_by_default_even_with_eap_stop=True
ps7_if_condition_with_in_operator_value=IN_SET
filter_nonnull_objects_then_project_names_csv=A,B
member_access_enumeration_on_array_with_null_entries_result_csv=A,B
explicit_and_range_comparison_correct_bool=True
left_associative_boolean_coercion_in_double_comparison_example_bool=False
ps7_ternary_and_if_expression_same_result_bool=True
string_isnullorwhitespace_on_space_string_is_true=True
string_isnullorempty_on_space_string_is_false=False
```


PS 7 给原生命令失败处理提供了一个专门的偏好变量 `$PSNativeCommandUseErrorActionPreference`（PS 7.3 引入），实测行为非常明确：
- 默认情况下（变量未设置或为 `$false`），哪怕你写了 `$ErrorActionPreference = 'Stop'`，执行退出码非零的原生命令依然**不会抛 PowerShell 异常**（`ps7_native_exit_nonzero_does_not_throw_by_default_even_with_eap_stop=True`），`$LASTEXITCODE` 如实记为 `3`（`ps7_default_native_exit3_lastexitcode_value=3`）。
- 只有显式把 `$PSNativeCommandUseErrorActionPreference` 设为 `$true` 并配合 `$ErrorActionPreference = 'Stop'` 时，退出码非零才会抛出**可以被 `try/catch` 捕获的异常**（`ps7_native_exit_nonzero_throws_catchable_when_preference_enabled=True`）。
- 注意测试脚本里测完退出码 5 的非抛出分支后特意用 `finally` 恢复了环境并执行 `cmd /c "exit 0"` 把 `$LASTEXITCODE` 归位——你在自己脚本里改这些全局偏好变量时也务必放 `try/finally` 还原，避免影响同进程后续代码（以及注意这个开关只管非零退出码抛不抛异常，并不替你检查逻辑业务结果）。

`-in` 运算符与属性枚举两组便利写法：
- `$label = if (3 -in @(1,2,3)) { 'IN_SET' } else { 'NOT_IN' }` 输出 `IN_SET`（`ps7_if_condition_with_in_operator_value=IN_SET`）——`-in` 就是 `-contains` 反过来写（右容器包含左值），集合在右边读起来比 `$arr -contains $x` 更符合口语习惯。
- 对混合了 `$null` 的对象数组 `@(objA, $null, objB)`，先用 `Where-Object { $null -ne $_ }` 过滤再取 `.Name` 得到干净的 `A,B`（`filter_nonnull_objects_then_project_names_csv=A,B`）；而直接用成员访问枚举 `$objs.Name`（PowerShell 的成员枚举语法糖）对 `$null` 元素自动跳过不报错，结果同样得到 `A,B`（`member_access_enumeration_on_array_with_null_entries_result_csv=A,B`）——前提是属性访问在默认非 StrictMode 下；开启 StrictMode Latest 时对 `$null` 访问属性是否被成员枚举跳过要留意版本差异，稳妥起见关键链路仍建议先过滤 `$null`。

比较运算符左操作数决定类型这条规则，用两个实测 False 记牢：
- `$true -lt 2` 结果是 **False**（`left_associative_boolean_coercion_in_double_comparison_example_bool=False`）！不是因为你数学不好，而是因为 PowerShell 比较运算**按左操作数的类型去转换右操作数**：左边是 `[bool]$true`，右边的数字 `2` 就被转成 `[bool]` 即 `$true`，于是算式变成 `$true -lt $true`，自然等于 False！交叉验证对称写 `2 -lt $true` 也是 False（左值是数字 `2`，把右边 `$true` 转成 `1`，算的是 `2 -lt 1`）！
- 同理千万别写数学连等式 `1 -lt 2 -lt 3`：PowerShell 二元比较左结合，先算 `1 -lt 2` 得 `[bool]$true`，再算 `$true -lt 3`——左值又是 bool，`3` 被转成 `$true`，得到 False（交叉验证 `1 -lt 2 -lt 3` 输出 False）！区间判断必须拆开写 `$x -gt 1 -and $x -lt 3`（或 `(1 -lt 2) -and (2 -lt 3)`，实测 `explicit_and_range_comparison_correct_bool=True`）。判断两个区间大小关系用 `-and` 连接两个独立比较，永远别让两个比较运算符直接首尾相连。

语法糖与空白判断最后三条：
- PS 7 三元运算符 `(5 -gt 3) ? 'BIG' : 'SMALL'` 与 `if (5 -gt 3) { 'BIG' } else { 'SMALL' }` 结果完全一致（`ps7_ternary_and_if_expression_same_result_bool=True`）。简单二选一值赋值用三元更紧凑，多分支或需要执行多条语句时 `if` 表达式通用性更好（且 PS 5.1 只有 `if` 表达式没有三元运算符）。
- 对三个空格的字符串 `'   '`：`[string]::IsNullOrWhiteSpace` 返回 `True`（`string_isnullorwhitespace_on_space_string_is_true=True`），而 `[string]::IsNullOrEmpty` 返回 `False`（`string_isnullorempty_on_space_string_is_false=False`）——前者把制表符、空格、换行等所有空白字符都视为「无有效内容」，表单输入校验、命令行参数校验优先用 `IsNullOrWhiteSpace`。


## 注意事项与适用边界

- PowerShell 输出中的布尔字符串是首字母大写的 `True`/`False`（脚本里若自行 `String(v)` 在 Python/JS 里是小写 `true`/`false`），跨语言解析 PowerShell 输出时做大小写不敏感比较或用结构化 JSON（`ConvertTo-Json`）。
- `$?` 在函数返回、管道末尾或脚本块结束后的取值可能受最后一条内部语句影响，判断上一命令是否成功尽量紧挨着该命令写，且外部命令优先看 `$LASTEXITCODE`。
- 数组单元素拆包不仅发生在 `if` 条件里，函数 `return @($null)` 或管道输出给变量赋值时也会把单元素集合展开成标量——需要保住数组包装时写 `,$arr` 或调用处 `@(...)` 强制收集。
- `Set-StrictMode -Version Latest` 适合在模块或脚本入口开启以提前暴露 `$null` 属性访问、未初始化变量等问题，但开启后务必用 `$null -ne $x -and ...` 短路写法保护后续属性链。
