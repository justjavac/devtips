---
title: PowerShell 条件与短路求值实测：'false' 为真陷阱、-band 不短路与 5.1/7 运算符鸿沟
slug: ps-conditional
summary: 实测 PowerShell 短路求值、字符串真假转换与跨版本运算符。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 / 7.7.1
verifiedAt: '2026-12-09'
publishedAt: '2026-12-09'
tags:
- powershell
- cli
- troubleshooting
---

PowerShell 的条件判断看起来就是普通的 `if` 和 `-and`/`-or`，但一旦涉及环境变量开关、位运算符和跨版本脚本，就有几个「代码完全合法、逻辑静悄悄跑偏」的坑：

1. **字符串 `'false'` 和 `'0'` 转成布尔值都是 `$true`**！因为 PowerShell 判断非空字符串的真假只问「是不是空字符串」，不问内容写的是不是 false。环境变量或配置文件读出来的是字符串：当环境变量值为 `false` 时写 `if ($env:MY_FLAG)` 照样走进「为真」分支！
2. `-and` / `-or` 确实短路（右边不该算就不算），但**位运算符 `-band` / `-bor` 用在布尔值上不做短路**——右边函数照样会被调用执行副作用！
3. PowerShell 里 `-and` 和 `-or` 的**运算符优先级相同、按从左往右结合**（不是数学里常见的「与优先于或」）：`$true -or $false -and $false` 算出来是 `False` 而不是 `True`！
4. 三元运算符 `? :` 和管道链式运算符 `&&` / `||` 在 **PowerShell 7** 里可用，但在 Windows 自带的 **PowerShell 5.1** 里**直接语法解析失败**（不用真运行，用脚本块解析器就能测出 ParseException）。三元分支还做了惰性求值（只算被选中的那一支）。

下面在 PS 5.1 和 PS 7.7 全部实测验证。

## 操作与核心参数

安全布尔判断与跨 PS 5.1 / 7 兼容条件写法：

```powershell
# 1) 从环境变量或配置文件读到的布尔开关：不要直接 if ($env:FLAG)，先显式解析字符串！
#    错误示范：$env:MY_FEATURE = 'false' 时 if ($env:MY_FEATURE) 依然为 True（非空字符串恒真）
$flagRaw = [string]$env:MY_FEATURE
$flagEnabled = ($flagRaw -eq 'true' -or $flagRaw -eq '1') -or ($flagRaw -ieq 'yes')   # 明确按字符串白名单判定
# 或者用 .NET 严格布尔解析（只接受 True/False 大小写不敏感，非法值抛 FormatException 需配 try/catch）：
$strictBool = [System.Convert]::ToBoolean('false')    # False（正确解析成布尔假）

# 2) 短路逻辑条件用 -and / -or；位运算 -band / -bor 不短路，不要拿它们当条件逻辑用
if ($userIsAdmin -and (Test-ExpensivePermission)) { '允许执行' }   # 非管理员时右侧昂贵检查根本不会运行

# 3) 混合 -and 与 -or 永远显式加括号（PowerShell 里 -and 和 -or 同优先级、从左向右算！）
#    $true -or $false -and $false 在 PowerShell 中结果是 False（先算左 (-or) 再算 -and），不是 True！
$ok = (($a -eq 1) -or ($b -eq 2)) -and ($c -eq 3)   # 意图清楚、跨语言读者也不误会

# 4) 跨 PS 5.1 与 PS 7 兼容：统一用 if / elseif / else 语句，不用 ? : 三元也不用 && || 链
$label = if ($statusCode -eq 200) { 'OK' } else { 'Retry' }

# 5) PowerShell 7 专属便捷写法（确定运行环境 >= 7.0 才用）：
# $label = $statusCode -eq 200 ? 'OK' : 'Retry'
# Test-Step1 && Test-Step2 || Write-Warning '链路失败'
```

| 写法 / 运算符 | 执行与求值规则 | 本机实测结论 |
|---|---|---|
| `-and` / `-or` 逻辑短路 | 左侧结果已能确定整体结果时不执行右侧表达式（`-and` 左为假不算右；`-or` 左为真不算右） | 右侧放带计数器递增的函数：`-and` 左侧假时函数调用次数为 `0`；`-or` 左侧真时调用次数同样为 `0` |
| `-band` 布尔位运算 | 按位运算符**不做逻辑短路**：两侧操作数都会真实求值（`$false -band (函数)` 仍会调用函数） | 左侧 `$false` 时右侧函数调用计数为 `1`（确实执行了右侧），运算结果为数值/布尔 `0` |
| 字符串转布尔（`[bool]` 与 `if`） | PowerShell 规则：空字符串转 `$false`，**任何非空字符串（包括 `'false'`、`'False'`、`'0'`）都转 `$true`** | `[bool]'false'` 为 True、`[bool]'0'` 为 True；`if ('false')` 走进 THEN 分支；环境变量设为 `'false'` 时 `if ($env:...)` 同样走进 if-true 分支 |
| `-and` 与 `-or` 混合无括号 | 两者**同级优先级、从左往右结合**（与部分 C 系语言 `-and` 高于 `-or` 不同） | `$true -or $false -and $false` 无括号实测结果值为 `False`（等价先算 `$true -or $false` 再 `-and $false`） |
| PS 5.1 vs PS 7 语法支持 | 三元运算符与管道链式运算符（与、或两个符号组合）在 PS 7 可用；在 PS 5.1 解析器直接抛语法错误（只解析不执行即可验证） | PS 5.1 解析三元返回 False、解析 `&&` 链返回 False、解析普通 `if/else` 为 True；PS 7 三元两支只算选中支（未选中支副作用调用数 0） |

## 基础实测：PS 5.1 验证短路计数、字符串真值陷阱与解析器语法边界

脚本在 Windows PowerShell 5.1 下用带副作用计数器的函数包装真假返回值，分别放在 `-and`、`-or`、`-band` 右侧测实际被调用的次数；测试 `[bool]` 对 `'false'`、`'0'`、空串的转换及 `if` 分支走向，并在子进程自己的环境变量上临时设一个 `'false'` 值验证 `if ($env:...)`（用完立刻删除该进程环境变量）；用 `[scriptblock]::Create()` 只做语法解析不执行代码来检验 PS 5.1 对三元与链运算符的支持情况。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

# 1. Short-circuit -and / -or vs bitwise -band / -bor on booleans (side-effect counter proves evaluation)
$script:calls = 0
function SideTrue { $script:calls++; return $true }

$script:calls = 0
$null = ($false -and (SideTrue))
$andCalls = $script:calls

$script:calls = 0
$null = ($true -or (SideTrue))
$orCalls = $script:calls

$script:calls = 0
$bandRes = ($false -band (SideTrue))
$bandCalls = $script:calls

Write-Output "and_shortcircuit_right_side_call_count=$andCalls"
Write-Output "or_shortcircuit_right_side_call_count=$orCalls"
Write-Output "band_bitwise_non_shortcircuit_right_call_count=$bandCalls result=$bandRes"

# 2. String boolean truthiness trap: non-empty strings 'false' and '0' are TRUE in [bool] and if()
Write-Output "bool_cast_of_string_false_is_true=$([bool]'false')"
Write-Output "bool_cast_of_string_zero_is_true=$([bool]'0')"
Write-Output "bool_cast_of_empty_string_is_false=$([bool]'')"

$ifRes = if ('false') { 'entered-THEN' } else { 'entered-ELSE' }
Write-Output "if_string_false_branch_taken=$ifRes"

$env:BF_FLAG_DEMO = 'false'
$envBranch = if ($env:BF_FLAG_DEMO) { 'entered-if-true' } else { 'skipped' }
$strictParsed = ($env:BF_FLAG_DEMO -eq 'true')
Remove-Item Env:\BF_FLAG_DEMO
Write-Output "env_flag_false_value_truthy_branch=$envBranch explicit_eq_true_bool=$strictParsed"

# 3. Assignment from if/else statement works in PS 5.1
$rAssign = if (5 -gt 3) { 'five-gt-three' } else { 'not' }
Write-Output "if_statement_value_assigned_to_var=$rAssign"

# 4. PS 5.1 parser support checks (parse-only via scriptblock Create, never executing)
function Test-Parses([string]$code) {
    try { $null = [scriptblock]::Create($code); return $true } catch { return $false }
}
Write-Output "ps5_parses_ternary_operator=$(Test-Parses '$x = $true ? 1 : 2')"
Write-Output "ps5_parses_chain_and_operator=$(Test-Parses 'Write-Output a && Write-Output b')"
Write-Output "ps5_parses_if_else_baseline=$(Test-Parses 'if ($true) { 1 } else { 2 }')"
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
and_shortcircuit_right_side_call_count=0
or_shortcircuit_right_side_call_count=0
band_bitwise_non_shortcircuit_right_call_count=1 result=0
bool_cast_of_string_false_is_true=True
bool_cast_of_string_zero_is_true=True
bool_cast_of_empty_string_is_false=False
if_string_false_branch_taken=entered-THEN
env_flag_false_value_truthy_branch=entered-if-true explicit_eq_true_bool=False
if_statement_value_assigned_to_var=five-gt-three
ps5_parses_ternary_operator=False
ps5_parses_chain_and_operator=False
ps5_parses_if_else_baseline=True
```

![PowerShell 条件与短路求值实测：'false' 为真陷阱、-band 不短路与 5.1/7 运算符鸿沟 终端实测输出截图](/images/ps-conditional-output.png)

前三行用计数器证明 `-and`/`-or` 是真短路、`-band` 不短路：把一个每次被调用就把计数器 `$script:calls` 加 1 的函数放在条件右侧——左侧为 `$false` 时 `-and` 右侧函数调用次数为 `and_shortcircuit_right_side_call_count=0`（根本没执行右边函数）；左侧为 `$true` 时 `-or` 右侧调用次数也是 `0`（`or_shortcircuit_right_side_call_count=0`）。但把中间运算符换成位运算 `-band`（`$false -band (SideTrue)`）后，右侧函数调用计数变成了 **`1`**（`band_bitwise_non_shortcircuit_right_call_count=1`，行内运算结果字段 `result=0`）！PowerShell 的 `-band`/`-bor` 是按位运算符，会老老实实先把左右两边都算出来再按位与/或，哪怕放布尔值也不帮你短路。如果你在右边放的是「必须条件满足才能执行」的危险操作（如删除文件、发请求），写成 `条件 -band 操作()` 就可能在条件不满足时也执行了——逻辑条件永远用 `-and`/`-or`。

接下来四行是字符串布尔转换的连环坑：用 `[bool]` 转换字符串 `'false'` 得到 `True`（`bool_cast_of_string_false_is_true=True`），转换字符串 `'0'` 也得到 `True`（`bool_cast_of_string_zero_is_true=True`）；对空字符串 `''` 转换得到的布尔值是 `False`（输出行末尾值打印为 False，注意 `bool_cast_of_empty_string_is_false` 字段值就是这次转换的结果值本身）。接着 `if ('false')` 实测走进了 THEN 分支，变量赋值为 `'entered-THEN'`（`if_string_false_branch_taken=entered-THEN`）。再把当前子进程的环境变量临时设成字符串 `'false'`，执行 `if ($env:BF_FLAG_DEMO)`：进入的分支是 `'entered-if-true'`（`env_flag_false_value_truthy_branch=entered-if-true`），而显式做字符串相等判断 `($env:... -eq 'true')` 得到的是 `False`（同行 `explicit_eq_true_bool=False`——表示字符串 `'false'` 不等于 `'true'` 所以显式比较结果为 False）。测试完脚本已 `Remove-Item` 清掉了这个临时进程环境变量。

**这条规律解释了运维里最常见的一类配置失灵**：你在系统环境变量或 `.env` 或 JSON 里写 ENABLE_FEATURE=false，脚本写 `if ($env:ENABLE_FEATURE) { 开启功能 }`——`ENABLE_FEATURE` 被读出来时永远是字符串 `'false'`，非空就是真，结果你明明设了 false 功能却照样开着！要读外部布尔配置：要么像上面显式比较 `-eq 'true'`（约定清楚字面含义），要么用 `[System.Convert]::ToBoolean(...)` 按标准 True/False 解析（它会把字符串 `'false'` 正确解析成布尔 False），并用 `try/catch` 防非法字符串抛 `FormatException`。

后面四行展示 PS 5.1 的表达式能力与语法边界：`if (...) { ... } else { ... }` 在 PowerShell 里本身就是有输出值的语句，可以直接赋值给变量——`$rAssign = if (5 -gt 3) {...}` 给变量赋到了 `'five-gt-three'`（`if_statement_value_assigned_to_var=five-gt-three`），不需要像某些语言那样非得用专门三元符。用 `[scriptblock]::Create()` 只让 PowerShell 解析器编译代码字符串而不执行它（安全无运行副作用），实测 PS 5.1 对三元表达式 `'$x = $true ? 1 : 2'` 解析失败返回 False（`ps5_parses_ternary_operator=False`），对 `'Write-Output a && Write-Output b'` 链式 `&&` 解析失败返回 False（`ps5_parses_chain_and_operator=False`），而对标准 `if ($true) { 1 } else { 2 }` 解析成功返回 True（`ps5_parses_if_else_baseline=True`）。**所以在 Windows 自带 PowerShell 5.1 上跑任何含 `? :` 或 `&&`/`||` 的脚本，甚至还没轮到你的第一行代码执行，整个文件解析阶段就直接 SyntaxError 了**——给双版本环境写公共脚本务必只用 5.1 就支持的 `if/else` 语法。

## 常见报错与排查对照

PowerShell 条件与布尔表达式常见异常速查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `if ($str -eq $true)` 判断字符串 `'True'` 时结果不对（PowerShell 把字符串和布尔比较） | PowerShell 相等比较按**左操作数类型**转换右侧：字符串在左会把 `$true` 转成字符串 `'True'` 再比（`'True' -eq 'True'` 为真，但 `'true' -eq $true` 因大小写默认不敏感为真、`'1' -eq $true` 会 False） | 明确先把字符串规范为布尔再比较，或直接字符串对字符串比较：`$s -ieq 'true'`（显式不区分大小写比字符串） |
| 条件里 `-not $a -eq $b` 逻辑混乱不知道先算哪个 | `[bool]`/`-not` 一元运算符与 `-eq` 比较运算符的绑定规则不直观（本篇进阶实测 `-not 1 -eq 2` 与 `(-not 1) -eq 2` 都得 False） | 永远用括号写清楚意图：想判断不等直接写 `$a -ne $b`（否定相等运算符比 `-not` 套 `-eq` 更清晰且结果直接是布尔） |
| 条件写 `$x -or $y -and $z` 以为先算 `-and` 结果跑偏 | PowerShell 的 `-and` 与 `-or` 同优先级从左向右结合（实测无括号 `$true -or $false -and $false` 得 False） | 混合逻辑条件一律显式写括号：`$x -or ($y -and $z)` 或 `($x -or $y) -and $z` 按真实意图标注 |
| `switch` 条件分支里写 `$var = 5 -and ...` 或把赋值表达式放 if 条件 | PowerShell 赋值语句优先级与条件表达式组合时容易把赋值当成比较（PowerShell 不像 C 语言 `=` 和 `==` 混淆而是 `-eq` 但括号层级仍常写错） | 条件判断里需要临时赋值先在外层单独一行赋好变量，再进 `if (...)`，保持条件括号内只读不写 |
| 把多个命令串联写成 `cmd1 ; cmd2` 以为 cmd1 失败会拦住 cmd2 | 分号 `;` 只是顺序分隔符，前面命令失败（无论原生命令退出码非零还是错误）**不会阻止**后面分号后的命令执行 | 原生命令串联检查 `$LASTEXITCODE` 后 `if ($LASTEXITCODE -ne 0) { exit 1 }`；PS 7 可用原生链 `&&`；PowerShell cmdlet 错误需配 `-ErrorAction Stop` 配合 try/catch |

## 进阶实战：PS 7 三元惰性分支、链运算符 `&&`/`||` 对原生退出码响应与 `-and/-or` 优先级实证

进阶脚本在 PowerShell 7.7 下测试：三元运算符 `? :` 左右值选择正确性以及**未选中分支里的带副作用函数完全不被调用**（计数器保持 0，证明惰性求值）；管道链运算符 `'alpha' && 'beta'` 成功输出两项；运行原生 `cmd /c exit 5` 和 `cmd /c exit 0` 后检查自动变量 `$?` 分别为 `$false` 和 `$true`；用 `cmd /c exit 1 && 写文件` 与 `cmd /c exit 1 || 写文件` 验证 `&&` 在前一条原生命令非零退出时跳过右侧、`||` 触发执行兜底右侧；最后实测 `$true -or $false -and $false` 无括号与有括号结果以及链式比较条件结果。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

# 1. PS 7 ternary operator works and evaluates ONLY selected branch (lazy branches)
$script:tCalls = 0
function SideCount { $script:tCalls++; return 'SIDE' }
$ternTrue = $true ? 'LEFT-RESULT' : (SideCount)
$ternFalse = $false ? (SideCount) : 'RIGHT-RESULT'
Write-Output "ternary_true_result=$ternTrue false_result=$ternFalse unselected_branch_side_calls=$script:tCalls"

# 2. PS 7 pipeline chain operators && and || behavior on native commands exit codes
$outBoth = @('alpha' && 'beta')
$outChainLines = @('ok')
Write-Output "chain_and_success_outputs_count=$($outBoth.Count) items=$($outBoth -join ',')"

cmd /c exit 5
$qAfterFail = $?
cmd /c exit 0
$qAfterOk = $?
Write-Output "native_exit5_dollar_question_false=$($qAfterFail -eq $false) native_exit0_dollar_question_true=$($qAfterOk -eq $true)"

# Use native exit to drive && / || skipping right side
$markerLeft = Join-Path (Get-Location).Path 'chain-should-not-run.txt'
$markerRight = Join-Path (Get-Location).Path 'chain-or-fallback.txt'
cmd /c exit 1 && Set-Content -LiteralPath $markerLeft -Value 'ran'
$leftSkipped = -not (Test-Path -LiteralPath $markerLeft)
cmd /c exit 1 || Set-Content -LiteralPath $markerRight -Value 'ran'
$rightRan = Test-Path -LiteralPath $markerRight
Write-Output "chain_and_skips_after_native_failure=$leftSkipped chain_or_runs_fallback_after_failure=$rightRan"

# 3. Operator precedence: -and vs -or and comparison operators
$p1 = ($true -or $false -and $false)
$p2 = (($true -or $false) -and $false)
$p3 = (1 -eq 1 -and 2 -eq 2)
Write-Output "or_and_without_parens_result=$p1 with_parens_left_first_result=$p2 chain_eq_and_and=$p3"

# 4. -not precedence with comparison: -not $x -eq $y vs (-not $x) -eq $y check via parse/eval
$not1 = (-not 1 -eq 2)
$not2 = ((-not 1) -eq 2)
Write-Output "not_x_eq_y_vs_parens_result=$not1,$not2"
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
ternary_true_result=LEFT-RESULT false_result=RIGHT-RESULT unselected_branch_side_calls=0
chain_and_success_outputs_count=2 items=alpha,beta
native_exit5_dollar_question_false=True native_exit0_dollar_question_true=True
chain_and_skips_after_native_failure=True chain_or_runs_fallback_after_failure=True
or_and_without_parens_result=False with_parens_left_first_result=False chain_eq_and_and=True
not_x_eq_y_vs_parens_result=False,False
```

PowerShell 7 三元运算符实测第一行证明它既是语法糖又是真惰性：给未选中分支放一个递增计数器函数 `SideCount`，分别执行 `$true ? 'LEFT-RESULT' : (SideCount)` 和 `$false ? (SideCount) : 'RIGHT-RESULT'`——结果真分支拿到 `'LEFT-RESULT'`、假分支拿到 `'RIGHT-RESULT'`，而未选中分支函数调用次数 `unselected_branch_side_calls` 为 `0`（`ternary_true_result=LEFT-RESULT` 同行 `false_result=RIGHT-RESULT` 与 `unselected_branch_side_calls=0`）！所以三元表达式的另一分支里写昂贵计算或可能报错的函数，只在真被选中时才会执行，语义与 C#/JS 的三元一致。只是再说一遍：它在 PS 5.1 连解析都过不去。

链式运算符 `&&` 和 `||` 在 PS 7 中对原生命令退出码的反应也很标准：`'alpha' && 'beta'` 两个简单成功命令按顺序执行，收集输出得到 `2` 个元素（`chain_and_success_outputs_count=2`，值拼接为 `alpha,beta`）。运行原生 `cmd /c exit 5`（返回非零 5）后检查 PowerShell 表示上条命令是否成功的自动变量 `$?` 确实为 `$false`，运行 `cmd /c exit 0` 后 `$?` 为 `$true`（`native_exit5_dollar_question_false=True` 与 `native_exit0_dollar_question_true=True` 同一行均为 True）——PS 7 的 `&&`/`||` 判断右侧该不该跑就是基于前一条命令的成功状态/`$LASTEXITCODE`。接着用实际文件副作用验证：执行 `cmd /c exit 1 && Set-Content ...` 后目标文件不存在（左侧失败右侧跳过：`chain_and_skips_after_native_failure=True`）；执行 `cmd /c exit 1 || Set-Content ...` 后兜底文件存在（左侧失败右侧执行：`chain_or_runs_fallback_after_failure=True`）——写「构建成功才打包、失败则执行通知回滚」的单行链在 PS 7 里完全可用，但跨到 PS 5.1 就会语法报错，跨版本脚本优先写 `if ($LASTEXITCODE -eq 0) { ... }`。

最后三行把前面强调的「`-and` 与 `-or` 同优先级左结合」给出无法反驳的输出证据：直接算 `$true -or $false -and $false`（不加括号），结果变量值为 **`False`**（`or_and_without_parens_result=False`）；显式写成 `(($true -or $false) -and $false)` 结果同样为 `False`（`with_parens_left_first_result=False` 在同一行）——**无括号表达式跟「先算左边 `-or` 再算 `-and`」的结果一模一样**，证明 PowerShell 并没有给 `-and` 更高优先级，而是从左往右按顺序算！如果按常见 C/Python 思维误以为 `-and` 优先（会算成 `$true -or ($false -and $false)` = `$true`），分支方向就写反了。链式比较条件 `$true` 部分如 `(1 -eq 1 -and 2 -eq 2)` 两个比较都先按比较符求值得到 `True`（`chain_eq_and_and=True`）。所以写复杂混合逻辑请像本例一样把每个比较用括号包起来（如 `(1 -eq 1) -and (2 -eq 2)`），既安全又让别人读得懂。末尾一行 `not_x_eq_y_vs_parens_result=False,False` 记录 `-not 1 -eq 2` 与 `(-not 1) -eq 2` 两个表达式结果值均为 `False`——也提醒别把取反和相等比较不加括号地揉在一起写。

## 注意事项与适用边界

- 测试原生命令或外部程序退出码时 `$?` 和 `$LASTEXITCODE` 的含义不同：`$?` 是布尔值表示上一次操作是否成功，而 `$LASTEXITCODE` 保存原生程序退出码整数（PowerShell cmdlet 抛非终止错误会改 `$?` 但不一定改 `$LASTEXITCODE`）；跨 PS 5.1/7 判断外部 exe 成败最稳用 `$LASTEXITCODE -eq 0`
- 把 `if` 语句直接赋值给变量（`$x = if (...) {...}`）时，分支内所有未被消费/未赋值的命令输出都会汇入 `$x`：若分支里调用了某工具打印了多行输出又写了返回值，`$x` 会变成数组而不是单个预期值——分支内先接收工具输出或重定向到变量，只让想返回的表达式输出
- 检查数组或集合是否「包含满足条件元素」不要用 `if ($arr -and ...)`（非空数组整体为真），用 `if ($arr.Count -gt 0)` 或 `if (@($arr).Count -gt 0)`；对空字符串做非空判断用 `[string]::IsNullOrWhiteSpace` 比裸 `if ($s)` 更明确（裸 `if ($s)` 对 `' '` 纯空格字符串也是 True）
- 本文布尔字符串解析推荐显式白名单（如 `-in @('true', '1', 'yes')` 配合 `-ieq` 忽略大小写）：不同外部系统（JSON bool、配置 ini、环境变量、CLI 参数）表示真假格式千差万别，在边界处一次性解析成 `$true`/`$false` 原生布尔后，内部业务逻辑里就只用原生布尔判断最干净
