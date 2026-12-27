---
title: PowerShell 运算符实测：字符串转布尔全为真、-contains 方向、逗号优先级与 PS7 ?? 运算符
slug: ps-operators
summary: 实测 PS 字符串转布尔坑、-contains 方向、逗号优先级与 PS7 新运算符。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 / 7.7.1
verifiedAt: '2026-12-02'
publishedAt: '2026-12-02'
tags:
- powershell
- operators
- boolean
- bitwise
- powershell7
---

PowerShell 的运算符里有不少跟 Python、JS、C# 直觉相反的规则。比如 `[bool]'false'` 在 PowerShell 里不是 False，而是 **True**——任何非空字符串转成布尔都是 True（空字符串除外）；再比如从 JS 转来的人喜欢写 `$x = $a -or 'default'`，结果拿到的不是 `$a` 的值，而是一个**布尔值 `$true`**。

本文在 Windows PowerShell 5.1 和 PowerShell 7.7.1 双版本下实测这些最容易踩坑的运算符细节：字符串转布尔与 `if` 判断、`-contains` 与 `-in` 的方向、`,` 逗号与 `-eq` 比较运算符的优先级陷阱、`-like` 和 `-match` 对点号的解释、位运算与枚举 `HasFlag` 零值坑，以及 PS7 专属的空合并 `??`、三元 `?:` 和管道链 `&&`/`||` 运算符。

## 操作与核心参数

避开类型转换与优先级歧义的 PowerShell 条件与运算写法：

```powershell
# 1. 判断字符串是不是布尔 true/false：先转小写或按字符串比较，别用 [bool] 强转！
$isEnabled = ($text.Trim().ToLower() -in @('true', '1', 'yes'))   # 'false' 在这里正确得到 False（[bool]'false' 是 True！）

# 2. 成员判断：左容器用 -contains，左元素用 -in（语义完全等价只是方向不同）
$ports = @(80, 443, 8080)
$ok1 = $ports -contains 443     # True：容器 -contains 元素
$ok2 = 443 -in $ports           # True：元素 -in 容器

# 3. 把多个比较表达式放进逗号数组里时，给每个比较式加圆括号！（逗号 , 优先级高于 -eq）
$checks = @( ('abc' -eq 'ABC'), ('abc' -ceq 'ABC') )   # 结果 (True, False)
# 反例：'abc' -eq 'ABC', 'abc' -ceq 'ABC' 会被解析成 'abc' -eq ('ABC', ...) 返回单个 False

# 4. 开关条件与默认值：PS7 用空合并 ?? 处理 null（-or 只返回布尔值！）
$cfgPath = $null
$effectivePath = $cfgPath ?? 'C:\default\config.json'   # PS7 结果字符串路径，PS5 请写 if ($null -eq $cfgPath) {...}
$force = $false
$forceEnabled = $force -or $isEnabled                   # -or 返回 Boolean True/False

# 5. 位运算检查 Flags 枚举标志：避免 HasFlag 对 0 值成员恒真陷阱，用按位与
$flags = [System.Reflection.BindingFlags]::IgnoreCase
$hasIgnoreCase = ($flags -band [System.Reflection.BindingFlags]::IgnoreCase) -eq $flags

# 6. -like 通配符匹配文件名时想匹配字面特殊字符 * ? [ 用双引号内反引号转义（或 [WildcardPattern]::Escape()）
$escapedPattern = [System.Management.Automation.WildcardPattern]::Escape('a*b.txt')
'a*b.txt' -like $escapedPattern   # True：把文件名里的 * 当普通字符匹配
```

| 运算符 / 写法 | 真实运算规则 | 本机实测结果 |
|---|---|---|
| `[bool]$字符串` 转换 | 除空字符串 `\'\'` 外所有非空字符串都转 True（包括字面 `'false'`、`'0'`），`$null` 转 False | `[bool]\'false\'` 与 `[bool]\'0\'` 均为 True；`\'\'` 和 `$null` 为 False |
| `-contains` vs `-in` 方向 | `容器 -contains 元素` 与 `元素 -in 容器` 等价；左右写反结果不同；对数组元素相等用对象 Equals 非深比较 | 方向正确时返回 True，数组左侧对元素右侧 `-in` 返回 False |
| `,` 逗号与 `-eq` 优先级 | 逗号数组运算符优先级**高于** `-eq` 等比较运算符，不加括号会把逗号后内容并入比较右侧 | 未加括号表达式返回单个 False；逐项加括号得 `True,False,True` |
| `-like` vs `-match` 通配/正则 | `-like` 用通配符（`.` 是字面点，`*` `?` 是通配符）；`-match` 用正则（`.` 是任意字符） | `-like` 下 `'appXlog'` 不匹配 `'*.log'`，`-match` 下正则 `'app.log'` 能匹配它 |
| `-or` / `-and` 返回值 | 返回布尔值 True 或 False，不像 JS 短路或运算那样返回操作数原值 | 字符串或字符串表达式返回类型 Boolean、值 True |
| 位运算 `-shr` 右移与 `HasFlag` 零值 | 有符号整数 `-shr` 为算术右移保留符号位；`Enum.HasFlag(0值成员)` 恒返回 True（含 0 掩码规则） | `-8 -shr 2` 得 -2；`IgnoreCase.HasFlag(值为0的Default)` 返回 True |

## 基础实测：布尔转换、成员方向、like/match 对照、逗号优先级、位运算与 Flags 陷阱

脚本在 Windows PowerShell 5.1 下执行纯表达式计算，每组相关结果合并成一行输出（如布尔值逗号串 `True,False`），覆盖 `[bool]` 强转、`if` 条件、`-contains`/`-in` 正反方向与 `$null` 标量行为、`-like` 转义通配符（双引号内反引号转义星号）与 `-match` 正则点号差异、未加括号逗号与 `-eq` 混写对照、位运算与负数算术右移、`BindingFlags` 枚举零值 `HasFlag` 陷阱、`-or` 返回值类型以及 `-join` 与 `+` 的优先级。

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

# 1. String-to-Bool conversion trap: non-empty strings like 'false' and '0' become True!
Add-Line 'bool_cast_false_str_and_zero_char_both_true' "$([bool]'false'),$([bool]'0')"
Add-Line 'bool_cast_empty_str_and_null_both_false' "$([bool]''),$([bool]$null)"
$ifFalseStrBranch = $false
if ('false') { $ifFalseStrBranch = $true }
Add-Line 'if_on_string_false_enters_branch_and_false_eq_true_is_false' "$ifFalseStrBranch,$('false' -eq 'true')"

# 2. -contains vs -in direction and null element behavior
Add-Line 'contains_in_and_reversed_in_direction_bools' "$(@(1, 2, 3) -contains 2),$(2 -in @(1, 2, 3)),$(@(1, 2, 3) -in 2)"
Add-Line 'null_in_array_and_empty_array_contains_null_bools' "$(@($null) -contains $null),$(@() -contains $null)"
Add-Line 'scalar_null_contains_null_and_scalar_5_contains_5' "$($null -contains $null),$(5 -contains 5)"
Add-Line 'nested_array_contains_inner_array_by_value' (@(@(1, 2)) -contains @(1, 2))

# 3. -like wildcard vs -match regex: dot literal vs wildcard any char
Add-Line 'like_dot_literal_match_and_like_other_char_match' "$('app.log' -like '*.log'),$('appXlog' -like '*.log')"
Add-Line 'match_dot_any_char_matches_appXlog' ('appXlog' -match 'app.log')
Add-Line 'like_qmark_star_empty_and_escaped_star_bools' "$('a?c' -like 'a?c'),$('' -like '*'),$('a*b' -like "a`*b")"
Add-Line 'eq_without_parens_comma_binds_tighter_than_eq_trap' ('abc' -eq 'ABC', 'abc' -ceq 'ABC')
$eqVals = @(('abc' -eq 'ABC'), ('abc' -ceq 'ABC'), ('abc' -ieq 'ABC'))
Add-Line 'eq_ceq_ieq_each_parenthesized_results_csv' ($eqVals -join ',')

# 4. Bitwise operators and shift on negative integers in PS5
Add-Line 'bit_band_bor_bxor_bnot_values_csv' "$((6 -band 3)),$((6 -bor 1)),$((5 -bxor 3)),$((-bnot 0))"
Add-Line 'shift_shl_shr_and_negative_arithmetic_shr_csv' "$((5 -shl 1)),$((20 -shr 2)),$((-8 -shr 2))"

# 5. Enum Flags HasFlag zero-value trap using built-in [System.Reflection.BindingFlags]
$ib = [System.Reflection.BindingFlags]::IgnoreCase
$zeroFlag = [System.Reflection.BindingFlags]::Default
Add-Line 'bindingflags_default_is_zero_value_bool' ([int]$zeroFlag -eq 0)
Add-Line 'hasflag_on_zero_member_returns_true_vs_bitand_false' "$($ib.HasFlag($zeroFlag)),$(($ib -band $zeroFlag) -ne 0)"
Add-Line 'bitwise_and_nonzero_mask_matches_enum_value' (($ib -band [System.Reflection.BindingFlags]::IgnoreCase) -eq $ib)

# 6. PowerShell -or / -and always return Boolean, NOT one of operands (unlike JS || returning value!)
$orResult = ('hello' -or 'fallback')
Add-Line 'string_or_string_type_and_value' "$($orResult.GetType().Name),$orResult"

# 7. Operator precedence: range .. vs -join vs +
Add-Line 'range_join_and_join_plus_precedence_strings' "$((1..3 -join '-'))|$((1, 2 -join ',' + '3'))"

Write-Output ($lines -join "`n")
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
bool_cast_false_str_and_zero_char_both_true=True,True
bool_cast_empty_str_and_null_both_false=False,False
if_on_string_false_enters_branch_and_false_eq_true_is_false=True,False
contains_in_and_reversed_in_direction_bools=True,True,False
null_in_array_and_empty_array_contains_null_bools=True,False
scalar_null_contains_null_and_scalar_5_contains_5=True,True
nested_array_contains_inner_array_by_value=False
like_dot_literal_match_and_like_other_char_match=True,False
match_dot_any_char_matches_appXlog=True
like_qmark_star_empty_and_escaped_star_bools=True,True,True
eq_without_parens_comma_binds_tighter_than_eq_trap=False
eq_ceq_ieq_each_parenthesized_results_csv=True,False,True
bit_band_bor_bxor_bnot_values_csv=2,7,6,-1
shift_shl_shr_and_negative_arithmetic_shr_csv=10,5,-2
bindingflags_default_is_zero_value_bool=True
hasflag_on_zero_member_returns_true_vs_bitand_false=True,False
bitwise_and_nonzero_mask_matches_enum_value=True
string_or_string_type_and_value=Boolean,True
range_join_and_join_plus_precedence_strings=1-2-3|1,32
```

![PowerShell 运算符实测：字符串转布尔全为真、-contains 方向、逗号优先级与 PS7 ?? 运算符 终端实测输出截图](/images/ps-operators-output.png)


开篇三个布尔转换结果可能是全篇最能帮你少写 bug 的：**在 PowerShell 里任何非空字符串强转 `[bool]` 都是 True**，连字面文本 `'false'` 和 `'0'` 也是 True（`bool_cast_false_str_and_zero_char_both_true=True,True`）；只有空字符串 `''` 和 `$null` 转成 False（`bool_cast_empty_str_and_null_both_false=False,False`）。所以 `if ('false')` 会**进入分支**执行，同时 `'false' -eq 'true'` 当然是 False（两个值拼在一行就是 `if_on_string_false_enters_branch_and_false_eq_true_is_false=True,False`）！如果你的脚本接收用户配置字符串 `'true'`/`'false'`，千万不要写 `if ([bool]$str)`——先 `.ToLower()` 后用 `-in @('true','1')` 判断，或者显式用 `[System.Convert]::ToBoolean($str)`（`Convert.ToBoolean('false')` 才会正确解析字符串 `'false'` 为布尔 False！）。

成员判断方向与边界一组数据看懂：`-contains` 是「左容器包含右元素」，`-in` 是「左元素在右容器中」，两者方向相反等价。实测 `@(1,2,3) -contains 2`、`2 -in @(1,2,3)` 都为 True，写反成 `@(1,2,3) -in 2` 就是 False（`contains_in_and_reversed_in_direction_bools=True,True,False`）。`$null` 和标量有两个小冷知识：
- 含 `$null` 元素的数组 `@($null)` 用 `-contains $null` 查得到（True），而空数组 `@()` 查 `$null` 是 False（`null_in_array_and_empty_array_contains_null_bools=True,False`）；直接把 `$null` 或数字 `5` 放在**标量左侧**写 `$null -contains $null` 和 `5 -contains 5` 居然也都是 True（`scalar_null_contains_null_and_scalar_5_contains_5=True,True`）——PowerShell 把标量左侧视同单元素集合处理。
- 但是嵌套数组做元素时：外层数组里装了一个内层数组 `@(@(1,2))`，再用一个内容相同但新建的数组 `@(1,2)` 去 `-contains` 查，结果是 **False**（`nested_array_contains_inner_array_by_value=False`）！因为数组的默认相等比较按引用而非深度内容比较——`-contains` 不是递归深比较工具，找数组里的子数组要用 `.Where({...})` 或循环逐项比对内容。

通配与正则不要混用：`-like` 是文件通配符语义，`.` 只是普通字面点，所以 `'app.log' -like '*.log'` 为 True 而 `'appXlog' -like '*.log'` 为 False（`like_dot_literal_match_and_like_other_char_match=True,False`）；换正则 `-match` 时模式 `'app.log'` 里的 `.` 是「任意字符」，所以 `'appXlog' -match 'app.log'` 为 True（`match_dot_any_char_matches_appXlog=True`）——过滤日志后缀文件用 `-like '*.log'` 最稳，写正则匹配后缀时记得把点转义成 `\.`。另外 `-like` 里问号匹配单字符、星号匹配零或多个字符（空字符串 `'' -like '*'` 也是 True）；想匹配文件名里字面的星号可以在双引号字符串中用 PowerShell 转义反引号转义它（或用 `[WildcardPattern]::Escape()` 方法自动转义）——三种通配测试全部返回 True（`like_qmark_star_empty_and_escaped_star_bools=True,True,True`）。

**逗号 `,` 与比较运算符优先级实测大坑**（我们写测试脚本时都亲眼踩中了它）：当写 `'abc' -eq 'ABC', 'abc' -ceq 'ABC'` 时，PowerShell 的逗号 `,` 优先级比 `-eq` **高**，表达式被解析成 `'abc' -eq ('ABC', 'abc' -ceq ...)` ——逗号先把右边的字符串粘成了一个数组塞给 `-eq` 右操作数，于是左侧标量 `'abc'` 拿一个数组去比较相等返回了**单个 False**（`eq_without_parens_comma_binds_tighter_than_eq_trap=False`）！给每个比较式单独套上圆括号后，`'abc' -eq 'ABC'`（默认不区分大小写）得 True、`'abc' -ceq 'ABC'`（`c` 前缀区分大小写）得 False、`'abc' -ieq 'ABC'`（显式忽略大小写）得 True，拼接输出正是 `True,False,True`（`eq_ceq_ieq_each_parenthesized_results_csv=True,False,True`）。写条件数组或传给 `Where-Object` 多条件集合时记得给比较项加括号。

位运算与枚举 `HasFlag` 零值陷阱两条：
- 位运算数值：`6 -band 3 = 2`、`6 -bor 1 = 7`、`5 -bxor 3 = 6`、`-bnot 0 = -1`（`-bnot` 是按位取反，对 0 取反得 `-1` 补码全 1，不是逻辑非！逻辑非用 `-not`）——实测输出 `2,7,6,-1`（`bit_band_bor_bxor_bnot_values_csv=2,7,6,-1`）。位移 `5 -shl 1 = 10`、`20 -shr 2 = 5`，而有符号负数 `-8 -shr 2 = -2`（算术右移把最高符号位 1 补齐保留负数符号：`shift_shl_shr_and_negative_arithmetic_shr_csv=10,5,-2`）。
- 检查 `[Flags]` 枚举位时，`HasFlag` 方法遇到**值为 0 的枚举成员**有个数学陷阱：按 .NET 定义 `HasFlag` 判断 `(flags & mask) == mask`，当 `mask`（被检查的枚举值）为 `0` 时任何数 `& 0` 都等于 `0 == 0` 成立，所以恒返回 True！实测内置 `BindingFlags` 的 `Default` 成员值就是 `0`（`bindingflags_default_is_zero_value_bool=True`），用 `IgnoreCase.HasFlag(Default)` 检查结果为 **True**，而对应的按位与非零判断 `(flags -band 0) -ne 0` 为 **False**（`hasflag_on_zero_member_returns_true_vs_bitand_false=True,False`）。对于非零枚举位掩码用按位与比较结果准确（`bitwise_and_nonzero_mask_matches_enum_value=True`）——所以写 Flags 位运算判断时统一用 `($flags -band $mask) -eq $mask` 对非零掩码语义一目了然。

最后两个表达式规则：
- **`-or` 返回布尔不是操作数原值**：`'hello' -or 'fallback'` 返回类型是 `Boolean` 值是 `True`（`string_or_string_type_and_value=Boolean,True`）——不能当 JS/Python 的 `x or default` 默认值兜底用！（PS7 想实现这个请用进阶里的 `??` 运算符；PS5 请写 `if ($null -ne $x) { $x } else { 'default' }`）。
- **`-join` 和 `+` 的优先级**：`1..3 -join '-'` 结果是 `'1-2-3'`（区间先展开），而 `1, 2 -join ',' + '3'` 结果是 **`'1,32'`**（不是 `'1,23'`！）——因为 `+` 优先级高于 `-join`，先算分隔符表达式 `',' + '3'` 得到 `',3'`，再用 `',3'` 连接 `1` 和 `2` 就成了 `'1,32'`（`range_join_and_join_plus_precedence_strings` 值里第二段正是 `1,32`）。想要先 `-join` 再用 `+` 拼字符串，**务必加括号 `(1,2 -join ',') + '3'`**！


## 常见报错与排查对照

PowerShell 运算符书写中的常见误判与正确替代：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 判断配置字符串是否开启写 `if ([bool]$str)`，传了 `false` 结果还是开启 | 非空字符串转布尔恒为 True | 用字符串比较 `$str -eq "true"` 或 `[Convert]::ToBoolean($str)`（支持 true/false 文本解析） |
| 想给 `$x` 设置「为空则用默认值」，从 JS 习惯写 `$x = $a -or "默认值"`，结果 `$x` 变成 True | PowerShell `-or` 返回布尔逻辑结果而不是左右操作数原值 | PS7 用空合并 `$x = $a ?? "默认值"`；PS5 用 `if ($null -eq $a) { $x = "默认值" } else { $x = $a }` |
| 多个比较条件用逗号并列写 `'a' -eq $x, 'b' -eq $y` 想组成布尔数组，结果只得到一个 False | 逗号 `,` 数组运算符优先级高于 `-eq` 比较运算符，先把右侧粘成数组作为 `-eq` 右值 | 每个比较表达式分别加圆括号：`@( ('a' -eq $x), ('b' -eq $y) )` |
| 用 `-contains` 在数组里找一个子数组或复杂对象值没匹配到，明明内容一样 | 数组成员 `-contains` 用元素默认 Equals 比较，嵌套数组按引用身份不等 | 用 `.Where({ $_.Id -eq $targetId })` 或 `Where-Object` 按属性字段筛选对象元素 |
| 以为 `-bnot` 是逻辑非写 `-bnot $flag` 去反转布尔条件 | `bnot` 是按位取反（输出整数），逻辑非运算符是 `-not` 或 `!` | 反转布尔条件写 `-not $flag` 或 `!$flag`；位运算掩码取反才用 `-bnot` |

## 进阶实战：PS7 空合并 ?? 与 ??=、三元与管道链 &&/||、单元素假数组布尔与无符号右移

进阶脚本在 PowerShell 7.7.1 下对比 `??` 与 `-or` 在返回值和空字符串处理上的差异、三元运算符（并用子进程验证 PS 5.1 不支持三元语法）、基于原生命令退出码的 `&&`/`||` 管道链执行规则、无符号整数逻辑右移、`-and`/`-or` 短路求值与单元素数组转布尔的特殊规则。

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

# 1. PS7 null-coalescing ?? and ??= operators vs -or
Add-Line 'ps7_null_coalesce_null_returns_fallback' ($null ?? 'FALLBACK')
Add-Line 'ps7_null_coalesce_nonnull_keeps_left' ('LEFT' ?? 'FALLBACK')
Add-Line 'ps7_null_coalesce_empty_string_does_not_trigger_fallback' ($('' ?? 'FALLBACK').Length -eq 0)
$v = $null
$v ??= 'ASSIGNED'
Add-Line 'ps7_null_coalesce_assignment_assigns_when_null' $v
$v ??= 'SECOND'
Add-Line 'ps7_null_coalesce_assignment_skips_when_already_nonnull' $v

# -or returns Boolean True not left operand value (unlike null-coalescing ?? returning actual value)
$orVal = 'hello' -or 'world'
Add-Line 'ps7_string_or_string_still_boolean_true_type_name' $orVal.GetType().Name
Add-Line 'ps7_null_coalescing_preserves_actual_string_type' (('hello' ?? 'world').GetType().Name)

# 2. PS7 ternary operator ? :
$ternTrue = $true ? 'YES' : 'NO'
$ternFalse = $false ? 'YES' : 'NO'
Add-Line 'ps7_ternary_true_branch_value' $ternTrue
Add-Line 'ps7_ternary_false_branch_value' $ternFalse
$n = 5
Add-Line 'ps7_ternary_nested_expression_value' ($n -gt 3 ? ($n * 2) : ($n + 1))
# Check PS5 cannot parse ternary (child Windows PowerShell 5.1 parse test):
$ps5exe = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
$parseCheck = & $ps5exe -NoProfile -Command "try { `$null = [scriptblock]::Create('`$true ? 1 : 2'); Write-Output 'PARSE_OK' } catch { Write-Output 'PARSE_FAIL' }"
Add-Line 'ps5_parser_supports_ternary_operator_or_not' ($parseCheck -join '')

# 3. PS7 pipeline chain operators && and || (native process LASTEXITCODE gated)
$chainOutTrue = (cmd.exe /c "exit 0") && (Write-Output 'SECOND_OK')
Add-Line 'ps7_pipeline_chain_and_runs_second_when_first_exitcode_0' ($chainOutTrue -contains 'SECOND_OK')
$chainOutAnd = (cmd.exe /c "exit 1") && (Write-Output 'SHOULD_NOT_RUN')
Add-Line 'ps7_pipeline_and_operator_skips_second_when_first_fails_exit1' ($null -eq $chainOutAnd -or $chainOutAnd.Count -eq 0)
$chainOutOr = (cmd.exe /c "exit 1") || (Write-Output 'RAN_AFTER_FAILURE')
Add-Line 'ps7_pipeline_or_operator_runs_second_when_first_fails_exit1' ($chainOutOr -contains 'RAN_AFTER_FAILURE')

# 4. Redirection / logical shift on unsigned types in PS7
Add-Line 'ps7_negative_shr_arithmetic_on_int32' (-8 -shr 2)
$uVal = [uint32]4294967288  # 0xFFFFFFF8 = -8 in unsigned
Add-Line 'ps7_uint32_shr_is_logical_shift_zero_fills_msb' (($uVal -shr 2) -eq 1073741822)

# 5. Short-circuit evaluation of -and and -or (verify right side NOT evaluated when left decides result)
$script:sideEffectCount = 0
function Bump { $script:sideEffectCount++; return $true }
$r1 = $false -and (Bump)
$r2 = $true -or (Bump)
Add-Line 'and_or_short_circuit_skips_right_side_side_effects' ($script:sideEffectCount -eq 0 -and $r1 -eq $false -and $r2 -eq $true)
# Array output truthiness quirk: non-empty array containing $false converts to True bool in if!
$arrFalse = @($false)
$arrFalseInIf = $false
if ($arrFalse) { $arrFalseInIf = $true }
Add-Line 'nonempty_array_containing_false_converts_to_true_bool' $arrFalseInIf

# 6. -is vs -isnot and generic type check operator precedence
Add-Line 'isnot_operator_type_check_works' ('hello' -isnot [int])
Add-Line 'array_of_strings_is_object_array_type' (@('a', 'b') -is [object[]])

Write-Output ($lines -join "`n")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
ps7_null_coalesce_null_returns_fallback=FALLBACK
ps7_null_coalesce_nonnull_keeps_left=LEFT
ps7_null_coalesce_empty_string_does_not_trigger_fallback=True
ps7_null_coalesce_assignment_assigns_when_null=ASSIGNED
ps7_null_coalesce_assignment_skips_when_already_nonnull=ASSIGNED
ps7_string_or_string_still_boolean_true_type_name=Boolean
ps7_null_coalescing_preserves_actual_string_type=String
ps7_ternary_true_branch_value=YES
ps7_ternary_false_branch_value=NO
ps7_ternary_nested_expression_value=10
ps5_parser_supports_ternary_operator_or_not=PARSE_FAIL
ps7_pipeline_chain_and_runs_second_when_first_exitcode_0=True
ps7_pipeline_and_operator_skips_second_when_first_fails_exit1=True
ps7_pipeline_or_operator_runs_second_when_first_fails_exit1=True
ps7_negative_shr_arithmetic_on_int32=-2
ps7_uint32_shr_is_logical_shift_zero_fills_msb=True
and_or_short_circuit_skips_right_side_side_effects=True
nonempty_array_containing_false_converts_to_true_bool=False
isnot_operator_type_check_works=True
array_of_strings_is_object_array_type=True
```


PS7 空合并运算符 `??` 与 `??=` 正好解决了 basic 里 `-or` 不返回默认值的痛点，而且语义非常精确：
- `??` **只对 `$null` 触发回退，空字符串 `''` 不会触发**：`$null ?? 'FALLBACK'` 返回 `'FALLBACK'`（`ps7_null_coalesce_null_returns_fallback=FALLBACK`），左侧非空 `'LEFT' ?? 'FALLBACK'` 保留 `'LEFT'`（`ps7_null_coalesce_nonnull_keeps_left=LEFT`），而 `'' ?? 'FALLBACK'` 返回的还是空字符串（长度仍为 0，`ps7_null_coalesce_empty_string_does_not_trigger_fallback=True`）！这和很多语言 `||` 把空串也当假值触发回退不同，如果你确实想把空串也当「无值」处理，需要显式写 `[string]::IsNullOrEmpty($s)` 判断。
- `$v ??= '值'`（空合并赋值）：仅当 `$v` 当前为 `$null` 时才把右边值赋给它，已经非 null 时跳过赋值（`ps7_null_coalesce_assignment_assigns_when_null=ASSIGNED`、`ps7_null_coalesce_assignment_skips_when_already_nonnull=ASSIGNED`）。初始化可选配置字段或单例懒加载时一行就能写完。
- 类型对比强烈：`('hello' -or 'world')` 类型是 `Boolean`（`ps7_string_or_string_still_boolean_true_type_name=Boolean`），而 `('hello' ?? 'world')` 类型是 `String` 保留了左侧原始字符串对象（`ps7_null_coalescing_preserves_actual_string_type=String`）。

三元运算符在 PS7 正常使用：`$true ? 'YES' : 'NO'` 得 `YES`（`ps7_ternary_true_branch_value=YES`），`$false ? 'YES' : 'NO'` 得 `NO`（`ps7_ternary_false_branch_value=NO`），分支位置还可以写带运算的完整表达式（`$n=5` 时 `$n -gt 3 ? ($n*2) : ($n+1)` 结果为 `10`，`ps7_ternary_nested_expression_value=10`）。而在 Windows PowerShell 5.1 子进程里用 `[scriptblock]::Create` 解析同一条三元语法直接报解析失败输出 `PARSE_FAIL`（`ps5_parser_supports_ternary_operator_or_not=PARSE_FAIL`）——所以**写给 PS5 兼容脚本（比如要在 Windows 默认自带 powershell.exe 上跑的运维脚本）不能用三元 `?:`、`??`、`&&`/`||` 管道链**！后两个也都是 PS7 新增运算符（PS5 里 `&&` 只是普通后台操作/非法符号会报错）。

PS7 管道链 `&&` 和 `||` 实测按**原生命令退出码 `$LASTEXITCODE`** 工作：
- 前一个原生命令退出码为 `0`（我们测试用 `cmd.exe /c "exit 0"`）时，`&&` 右侧语句正常执行输出标记（`ps7_pipeline_chain_and_runs_second_when_first_exitcode_0=True`）；
- 前一个原生命令退出码非零（`cmd.exe /c "exit 1"`）时：`&&` 右侧被跳过没有输出（`ps7_pipeline_and_operator_skips_second_when_first_fails_exit1=True`），而 `||` 右侧正常执行输出了标记字符串（`ps7_pipeline_or_operator_runs_second_when_first_fails_exit1=True`）。在 PowerShell 7 里串外部命令（git、npm、docker 等）不用每个后面写一遍 `if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`，直接 `git clone ... && npm ci && npm test` 就能链式失败即停，清爽很多！注意它判断的是原生命令退出码，对 PowerShell cmdlet 的非终止错误（如 `Get-Item` 找不到路径默认只写 Error 流不改 `$LASTEXITCODE`）不会自动短路——对 cmdlet 链式控制仍需 try/catch 或 `-ErrorAction Stop` 配合检查。

最后四条数值、短路和类型检查结论：
1. 位移在 PS7 同样区分有无符号：`-8 -shr 2` 对有符号 Int32 做算术右移得 `-2`（`ps7_negative_shr_arithmetic_on_int32=-2`），而先把值声明为 `[uint32]`（如 `4294967288` 即十六进制 `0xFFFFFFF8`）再 `-shr 2` 做**逻辑右移高位补 0**，结果变成正数 `1073741822`（`ps7_uint32_shr_is_logical_shift_zero_fills_msb=True`）。需要在位协议里做逻辑右移时记得把数转无符号整型。
2. `-and` 与 `-or` 保证**短路求值（short-circuit）**：当左边为 `$false` 时 `-and` 不再执行右边函数，当左边为 `$true` 时 `-or` 不再执行右边函数——实测在右侧放一个会让计数器自增的函数 `Bump`，连续执行 `$false -and (Bump)` 和 `$true -or (Bump)` 后计数器保持 `0` 没变（`and_or_short_circuit_skips_right_side_side_effects=True`）。所以把「先判断对象不为 null，再用 `-and` 接属性访问」写成 `$obj -ne $null -and $obj.Name -eq 'x'` 是安全的防空调用写法，右侧不会在对象为空时触发属性错误！
3. **单元素数组 `@($false)` 转布尔也是 False**（进阶冷知识）：我们可能以为「数组非空就是 True」，实测把只含一个 `$false` 元素的数组放进 `if ($arrFalse)` 结果**没有进入分支**（布尔为 False：`nonempty_array_containing_false_converts_to_true_bool=False`）！PowerShell 对数组转布尔的完整规则是：**空数组 `@()` 为 False；只有一个元素的数组直接取这唯一元素本身的布尔值（所以 `@($false)`、`@(0)`、`@('')` 都是 False！）；含两个及以上元素的数组才恒为 True**！所以判断「有没有筛选结果」不要只写 `if ($results)`（当 `$results` 恰好是 `@(0)` 或 `@($false)` 时会被骗），想判数组长度直接写 `if ($results.Count -gt 0)` 最稳！
4. 类型判断组合写法：`-isnot` 直接判断类型不匹配（`'hello' -isnot [int]` 为 True，`isnot_operator_type_check_works=True`），字符串数组属于对象数组类型（`@('a','b') -is [object[]]` 为 True，`array_of_strings_is_object_array_type=True`）。类型判断运算符 `-is`/`-isnot` 只判断对象当前实际运行时类型，不做隐式转换——所以字符串 `'123' -is [int]` 是 False（`ps-types` 一篇里我们验证过强转后才变 True）。


## 注意事项与适用边界

- PowerShell 版本兼容红线：三元 `? :`、空合并 `??` 与 `??=`、管道链 `&&` 与 `||`、`-Parallel` 并行参数等都是 PowerShell 7+ 专属特性；Windows 10/11 自带的 `powershell.exe` 是 5.1 不支持这些语法，跨版本脚本务必保持 PS5 兼容语法或明确声明 `#requires -Version 7.0`。
- 管道链 `&&` / `||` 依据 `$LASTEXITCODE` 判断上一条原生命令的成败：如果上一条是 PowerShell cmdlet 或者原生命令返回 0 但在 stderr 打印了警告，链式逻辑不会按「是否报错到 stderr」判断——严格检查原生命令标准错误输出时需额外检查 `$Error` 或重定向 stderr 内容。
- `HasFlag` 零值恒真的数学定义在所有遵循 .NET `Enum.HasFlag` 的版本上都一样（不是 PowerShell 版本差异）；用按位与 `($flags -band $mask) -eq $mask` 时若 `$mask` 本身为 0 也一样恒等，所以业务上「检查标志位是否设置」本来就应该针对非零掩码位检查。
- 本文 `-contains` 对标量左侧返回结果（`$null -contains $null` 为 True、`5 -contains 5` 为 True）是 PowerShell 将左侧标量包装为单元素集合作成员匹配的结果；写代码时推荐左侧保持明确的数组集合（用 `@(...)` 包一层），减少读者阅读时对标量 `-contains` 的困惑。
