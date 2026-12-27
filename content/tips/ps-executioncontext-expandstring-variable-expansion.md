---
title: PowerShell ExpandString 变量展开与子表达式执行边界
slug: ps-executioncontext-expandstring-variable-expansion
summary: ExpandString 按双引号规则展开变量并执行 $() 子表达式，未定义变量默认变空串。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-09-07'
publishedAt: '2026-09-07'
tags:
- powershell
- string
- automation
- scripting
---

本篇拆解 PowerShell 5.1 中 `$ExecutionContext.InvokeCommand.ExpandString` 方法的运行时字符串展开机制，说明它与普通双引号插值、格式化运算符 `-f` 以及字面替换的本质区别，并实测未定义变量、严格模式、成员访问与反引号转义的精确边界。

很多人第一次看到 `ExpandString` 时以为它只是「晚一点执行的双引号字符串」：把一段写在单引号里的模板文本传进去，把里面的变量名换成当前值。普通变量、花括号变量名和环境变量驱动器确实都按双引号规则展开，例如 `$env:` 路径和 `${...}` 界定写法都能识别。但一旦模板里出现 `$()` 子表达式，它就不再只是文本替换——括号里的任意 PowerShell 表达式或语句都会被真正执行，这正是它与安全的占位符替换之间最重要的分界线。

第二个反差点来自成员访问与作用域规则。在可展开字符串里，`$obj.Name` 只会展开变量 `$obj` 本身，把 `.Name` 当普通字面字符拼在后面，结果变成对象字符串化表示再接 `.Name`；想取属性值必须写成 `$($obj.Name)`。未定义变量在默认配置下静默展开为空字符串，即使 `$ErrorActionPreference` 设为 Stop 也不报错；但在 Latest 严格模式下会抛出包装在方法调用异常里的运行时异常。

第三个常见乌龙出在调用方自己写的引号上：如果用双引号写 "v=$x" 再传给 `ExpandString`，外层 PowerShell 会在方法调用之前先把 `$x` 展开掉，方法收到的是已经没有美元符号的普通文本，根本测不到运行时展开。本篇用单引号模板隔离外层插值，给出变量、环境变量、脚本作用域、转义码位、参数类型强制转换以及三种替换方式对照的全部本机实测结果，所有输出都只保留稳定的 ASCII 结论。

## 操作与核心参数

下面代码在当前脚本作用域内直接调用 `ExpandString`：依次演示普通变量、环境变量驱动器（用 `try/finally` 清理）、`$()` 算术与方法求值、反引号换行与美元转义的字符码位、未定义变量与 `$null` 输入结果，再对比 `ExpandString` 与 `-f` 对 `{0}` 占位符和 `$x` 的不同处理，最后展示裸 `.Name` 与 `$()` 成员访问的差异。

```powershell
$ErrorActionPreference = 'Stop'
$ic = $ExecutionContext.InvokeCommand
$dtCoreX = 10
$dtCoreY = 'abc'
Write-Output ("type=" + $ic.GetType().FullName)
Write-Output ("vars=" + $ic.ExpandString('v=$dtCoreX y=$dtCoreY'))
$env:DT_CORE_EXP = 'E77'
try {
    Write-Output ("env=" + $ic.ExpandString('e=$env:DT_CORE_EXP'))
} finally {
    Remove-Item Env:\DT_CORE_EXP -ErrorAction SilentlyContinue
}
Write-Output ("subexpr=" + $ic.ExpandString('a=$(1+2) b=$($dtCoreX*3) m=$("ab".ToUpper())'))
$x = 10
$p = $ic.ExpandString('p`nq`$x')
Write-Output ("escape_codes=" + ((@($p.ToCharArray() | ForEach-Object { [int][char]$_ })) -join ','))
$rNull = $ic.ExpandString($null)
Write-Output ("undef=[" + $ic.ExpandString('$dtCoreNoSuchVar999') + "] null_is_empty_str=" + ([string]::IsNullOrEmpty($rNull) -and $null -ne $rNull))
Write-Output ("expand=" + $ic.ExpandString('a={0} x=$dtCoreX'))
Write-Output ("format=" + ('a={0} x=$dtCoreX' -f 99))
$obj = New-Object PSObject -Property @{ Name = 'N1' }
Write-Output ("bare_dot=" + $ic.ExpandString('$obj.Name') + " sub_dot=" + $ic.ExpandString('$($obj.Name)'))
Remove-Variable -Name dtCoreX, dtCoreY -ErrorAction SilentlyContinue
exit 0
```

| PowerShell 5.1 实测展开规则 | 输入类型与返回类型 | PowerShell 5.1 实测展开规则 |
|---|---|---|
| `$ExecutionContext.InvokeCommand` 属性 | 类型为 CommandInvocationIntrinsics | 提供唯一重载 `string ExpandString(string source)`，返回值为 `System.String` 实例 |
| `ExpandString('...')` 单引号模板 | 传入单引号字面量模板以避免外层双引号提前插值 | 按双引号可展开字符串规则处理 `$x`、`${x}`、`$env:NAME` 与 `$script:` 作用域前缀 |
| 模板字符串里的 `$()` 子表达式求值结构 | 圆括号内放任意 PowerShell 表达式或语句 | 内容被真实执行并拼接其结果字符串，未输出语句会让对应位置展开为空 |
| 未定义变量与 StrictMode 组合 | 未声明变量名默认不报错，受调用作用域严格模式影响 | 默认展开为空字符串；Latest 严格模式下抛包装后的 RuntimeException（FQID 为 VariableIsUndefined） |
| `$null`、整数、布尔等多种入参类型 | 形参按 `[string]` 目标类型走参数绑定器转换 | `$null` 转为空字符串（非 `$null` 本身），整数 123 转 `'123'`，布尔转 `'True'` 或 `'False'` |
| PowerShell 反引号转义字符序列 | 在单引号模板字符串里用反引号字符充当转义符 | 反引号 n 变换行、反引号 t 变制表符、反引号美元符号输出字面 `$` 而阻止后续变量展开 |
| 与 `-f`、`.Replace()` 对比 | `-f` 按花括号数字索引替换，`.Replace` 做字面子串替换 | 后两者都不执行 `$()` 也不展开 `$变量`；`ExpandString` 则保留 `{0}` 字面文本不动 |

## 配置模板渲染与多环境变量注入的安全落地

设想运维团队要为内部服务生成部署配置片段：模板由脚本作者写死在受控配置库里，运行前填入环境配置。模板用单引号保存，部署循环里调 `$ic.ExpandString($tpl)` 得到配置文本。

落地先划两条红线。一是信任边界：因为 `$()` 会执行任意代码，混入外部用户内容的模板绝不能传给 `ExpandString`，不可信来源应改用固定键名的 `.Replace` 字面替换。二是引号选择：模板本身必须用单引号或单引号 here-string 保存，让 `$` 留到方法执行时才解析，否则外层双引号会提前吃掉变量引用。

编写时按三步走。第一，用带业务前缀的专属变量名设好局部变量或 `$script:` 变量，临时 `$env:` 变量放在 `finally` 块删除。第二，成员访问一律包进 `$($cfg.Port)` 子表达式，不要裸写 `$cfg.Port` 留下字面点号后缀；换行转义注意最终文件编码。第三，对变量拼写敏感的关键模板在严格模式下验证行为，捕获包装异常并检查内层 `RuntimeException` 与未定义变量标识，避免配置项静默变空串流入生产。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$ic = $ExecutionContext.InvokeCommand

function Test-BasicInvokeType {
    try {
        if ($ic.GetType().FullName -ne 'System.Management.Automation.CommandInvocationIntrinsics') { return $false }
        if ($null -eq $ic.PSObject.Methods['ExpandString']) { return $false }
        $ods = @($ic.PSObject.Methods['ExpandString'].OverloadDefinitions)
        if ($ods.Count -ne 1) { return $false }
        if ($ods[0] -ne 'string ExpandString(string source)') { return $false }
        $r = $ic.ExpandString('plain')
        return ($r.GetType().FullName -eq 'System.String' -and $r.GetType().Name -eq 'String')
    } catch { return $false }
}

function Test-BasicVarsAndBraces {
    $dtExpA = 10
    $dtExpB = 'abc'
    try {
        $r1 = $ic.ExpandString('value=$dtExpA next=$dtExpB')
        if ($r1 -cne 'value=10 next=abc') { return $false }
        $r2 = $ic.ExpandString('v=${dtExpA} t=${dtExpB}')
        return ($r2 -ceq 'v=10 t=abc')
    } catch { return $false }
}

function Test-BasicEnvAndScope {
    $env:DT_EXPAND_BASIC = 'ENV_OK_77'
    $script:dtScopeBasic = 'SC_OK_88'
    try {
        $r1 = $ic.ExpandString('e=$env:DT_EXPAND_BASIC b=${env:DT_EXPAND_BASIC}')
        if ($r1 -cne 'e=ENV_OK_77 b=ENV_OK_77') { return $false }
        $r2 = $ic.ExpandString('s=$script:dtScopeBasic v=${dtScopeBasic}')
        if ($r2 -cne 's=SC_OK_88 v=SC_OK_88') { return $false }
        Remove-Item Env:\DT_EXPAND_BASIC -ErrorAction SilentlyContinue
        $r3 = $ic.ExpandString('after=[$env:DT_EXPAND_BASIC]')
        return ($r3 -ceq 'after=[]')
    } catch {
        return $false
    } finally {
        Remove-Item Env:\DT_EXPAND_BASIC -ErrorAction SilentlyContinue
        Remove-Variable -Name dtScopeBasic -Scope Script -ErrorAction SilentlyContinue
    }
}

function Test-BasicUndefinedDefault {
    try {
        $r = $ic.ExpandString('u=[$dtUndefinedBasic999]')
        if ($r -cne 'u=[]') { return $false }
        $r2 = $ic.ExpandString('u=[${dtUndefinedBasic999}]')
        return ($r2 -ceq 'u=[]')
    } catch { return $false }
}

function Test-BasicSubexpression {
    $dtExpX = 10
    try {
        $r1 = $ic.ExpandString('sub=$(1+2) end')
        if ($r1 -cne 'sub=3 end') { return $false }
        $r2 = $ic.ExpandString('s=$($dtExpX * 3)')
        if ($r2 -cne 's=30') { return $false }
        $r3 = $ic.ExpandString('$("ab".ToUpper())')
        return ($r3 -ceq 'AB')
    } catch { return $false }
}

function Test-BasicPropertyMemberTrap {
    $dtObjB = New-Object PSObject -Property @{ Name = 'PROP_77' }
    try {
        $plain = $ic.ExpandString('$dtObjB.Name')
        $sub = $ic.ExpandString('$($dtObjB.Name)')
        if ($plain -cne '@{Name=PROP_77}.Name') { return $false }
        return ($sub -ceq 'PROP_77')
    } catch { return $false }
}

function Test-BasicEscapeCodes {
    try {
        $p = $ic.ExpandString('p`nq`$x')
        $codes = (@($p.ToCharArray() | ForEach-Object { [int][char]$_ })) -join ','
        if ($codes -cne '112,10,113,36,120') { return $false }
        $lit = $ic.ExpandString('`$dtExpX')
        return ($lit -ceq '$dtExpX')
    } catch { return $false }
}

function Test-BasicArgCoercion {
    try {
        $rNull = $ic.ExpandString($null)
        if (-not [string]::IsNullOrEmpty($rNull)) { return $false }
        if ($null -eq $rNull) { return $false }
        if (-not ($rNull -is [string])) { return $false }
        if ($rNull.Length -ne 0) { return $false }
        $rInt = $ic.ExpandString(123)
        if (-not ($rInt -is [string]) -or $rInt -cne '123') { return $false }
        $rEmpty = $ic.ExpandString('')
        return ($null -ne $rEmpty -and $rEmpty.Length -eq 0)
    } catch { return $false }
}

function Test-BasicOuterQuoteTrap {
    $dtQuoteVar = 'FIRST_VAL'
    try {
        $tplDQ = "v=$dtQuoteVar"
        $tplSQ = 'v=$dtQuoteVar'
        $dtQuoteVar = 'SECOND_VAL'
        $outFrozen = $ic.ExpandString($tplDQ)
        $outLive = $ic.ExpandString($tplSQ)
        if ($outFrozen -cne 'v=FIRST_VAL') { return $false }
        return ($outLive -ceq 'v=SECOND_VAL')
    } finally {
        Remove-Variable -Name dtQuoteVar -Scope Local -ErrorAction SilentlyContinue
    }
}

function Test-BasicFormatAndReplaceCompare {
    $dtExpX = 10
    try {
        $rExp = $ic.ExpandString('a={0} x=$dtExpX')
        $rFmt = ('a={0} x=$dtExpX' -f 99)
        $rRep = ('a={0} x=$dtExpX'.Replace('{0}', '99')).Replace('$dtExpX', [string]$dtExpX)
        if ($rExp -cne 'a={0} x=10') { return $false }
        if ($rFmt -cne 'a=99 x=$dtExpX') { return $false }
        if ($rRep -cne 'a=99 x=10') { return $false }
        $rFmtSub = ('{0} $(1+2)' -f 'A')
        return ($rFmtSub -ceq 'A $(1+2)')
    } catch { return $false }
}

$checks = @(
    @('invokecommand_type_and_method_signature', ${function:Test-BasicInvokeType}),
    @('plain_vars_and_brace_names_expand', ${function:Test-BasicVarsAndBraces}),
    @('env_drive_and_script_scope_expand_and_cleanup', ${function:Test-BasicEnvAndScope}),
    @('undefined_var_defaults_to_empty_string', ${function:Test-BasicUndefinedDefault}),
    @('subexpression_arithmetic_and_method_evaluated', ${function:Test-BasicSubexpression}),
    @('bare_property_dot_left_literal_subexpr_needed', ${function:Test-BasicPropertyMemberTrap}),
    @('backtick_escape_newline_and_dollar_codes', ${function:Test-BasicEscapeCodes}),
    @('null_int_empty_args_convert_via_string_binding', ${function:Test-BasicArgCoercion}),
    @('outer_double_quote_freezes_template_early', ${function:Test-BasicOuterQuoteTrap}),
    @('expandstring_vs_format_operator_vs_replace', ${function:Test-BasicFormatAndReplaceCompare})
)

$results = New-Object System.Collections.Generic.List[object]
foreach ($entry in $checks) {
    $name = $entry[0]
    $block = $entry[1]
    $ok = $false
    try { $ok = (& $block) -eq $true } catch { $ok = $false }
    $results.Add(@($name, [bool]$ok))
}

$failed = @($results | Where-Object { $_[1] -ne $true } | ForEach-Object { $_[0] })
if ($results.Count -ne 10 -or $failed.Count -gt 0) {
    [Console]::Error.WriteLine('FAILED: ' + ($failed -join ','))
    exit 1
}
foreach ($r in $results) {
    Write-Output ($r[0] + '=true')
}
exit 0
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
invokecommand_type_and_method_signature=true
plain_vars_and_brace_names_expand=true
env_drive_and_script_scope_expand_and_cleanup=true
undefined_var_defaults_to_empty_string=true
subexpression_arithmetic_and_method_evaluated=true
bare_property_dot_left_literal_subexpr_needed=true
backtick_escape_newline_and_dollar_codes=true
null_int_empty_args_convert_via_string_binding=true
outer_double_quote_freezes_template_early=true
expandstring_vs_format_operator_vs_replace=true
```

![PowerShell ExpandString 变量展开与子表达式执行边界 终端实测输出截图](/images/ps-executioncontext-expandstring-variable-expansion-output.png)

前三项确认 API 身份与最基础的变量展开形态。`invokecommand_type_and_method_signature=true` 验证 `$ExecutionContext.InvokeCommand` 的完整类型名是 `System.Management.Automation.CommandInvocationIntrinsics`，`PSObject.Methods['ExpandString']` 非 `$null`，方法重载恰好只有 1 个且定义字符串精确为 `string ExpandString(string source)`，返回值类型全名是 `System.String`。`plain_vars_and_brace_names_expand=true` 在当前作用域设局部变量 $dtExpA = 10 与 $dtExpB = 'abc'，传入单引号模板后 'value=$dtExpA next=$dtExpB' 精确得到 'value=10 next=abc'，花括号界定写法 `${dtExpA}`、`${dtExpB}` 也得到 'v=10 t=abc'。`env_drive_and_script_scope_expand_and_cleanup=true` 测了驱动器与显式作用域：设置 `$env:DT_EXPAND_BASIC` 后 `$env:DT_EXPAND_BASIC` 和 `${env:DT_EXPAND_BASIC}` 都展开为对应值；设置 `$script:dtScopeBasic` 后 `$script:dtScopeBasic` 与 `${dtScopeBasic}` 同样同时命中。用 `Remove-Item` 删除环境变量后再展开，after=[$env:DT_EXPAND_BASIC] 变成 after=[]，脚本末尾 `finally` 也清理了 `$script:` 变量避免污染宿主状态。

第 4、5、6 三条揭示「空值」和「表达式/属性」的真实处理规则。`undefined_var_defaults_to_empty_string=true` 在 $ErrorActionPreference = 'Stop' 下展开 'u=[$dtUndefinedBasic999]' 依然得到 'u=[]'，花括号形式 `${dtUndefinedBasic999}` 也一样变空串——默认非严格模式下未定义变量就是空字符串，外层 Stop 偏好不会把它变成异常。`subexpression_arithmetic_and_method_evaluated=true` 证明 `$()` 是真执行而非保留原文：'sub=$(1+2) end' 返回 'sub=3 end'，'s=$($dtExpX * 3)' 在变量为 10 时返回 's=30'，而 `'$("ab".ToUpper())'` 直接返回大写 `'AB'`，说明 .NET 实例方法调用也在子表达式里正常跑通。`bare_property_dot_left_literal_subexpr_needed=true` 钉死属性访问的陷阱：对带 `Name` 属性值为 `PROP_77` 的 `PSObject` 对象，模板 `$dtObjB.Name` 展开结果是 '@{Name=PROP_77}.Name'（只展开 `$dtObjB` 再拼字面 `.Name`），而 `$($dtObjB.Name)` 才得到纯粹的 `'PROP_77'`。

第 7、8 两条聚焦转义字符码位与参数类型强制转换。`backtick_escape_newline_and_dollar_codes=true` 用单引号构造一个测试模板：内容依次是字母 p、反引号字母 n、字母 q、反引号美元符号以及字母 x（源码中反引号字符原样保留）。展开后字符串的字符码位序列精确为 `'112,10,113,36,120'`：即 `p`（112）、换行符（10）、`q`（113）、美元符号（36）和 `x`（120）——反引号 n 变成了换行，而反引号美元符号把美元符号转义成了普通字符，使紧跟的字母 x 不再作为变量名解析。若模板只由反引号美元符号加变量名 dtExpX 组成，展开结果则原样返回字面字符串 `$dtExpX`。`null_int_empty_args_convert_via_string_binding=true` 验证形参虽声明为 `[string]` 却不是遇到非字符串就报错：`ExpandString($null)` 没有抛异常，返回长度为 0 的字符串对象（`IsNullOrEmpty` 为 True、`$null -eq 结果` 为 False、`$r -is [string]` 为 True）；传整数 `123` 得到字符串 `'123'`，传 `''` 也得到长度 0 的非 `$null` 空字符串——完全符合 PowerShell 参数绑定器对 `[string]` 形参的隐式类型转换规则。

最后两条用对照实验拆穿最常见的测试乌龙和三种替换方式的区别。`outer_double_quote_freezes_template_early=true` 先设变量值为 `'FIRST_VAL'`，分别用双引号 "v=$dtQuoteVar" 和单引号 'v=$dtQuoteVar' 构建两个模板字符串，随后把变量改成 `'SECOND_VAL'` 再交给 `ExpandString`：双引号模板因为在外层构造时 `$` 就已经被外层展开成了 `FIRST_VAL`，`ExpandString` 收到的是没有变量的普通文本，结果冻结在 'v=FIRST_VAL'；单引号模板保留了字面 `$dtQuoteVar`，运行时解析得到 'v=SECOND_VAL'。`expandstring_vs_format_operator_vs_replace=true` 把同一段 'a={0} x=$dtExpX' 分别交给三种机制：`ExpandString` 得到 'a={0} x=10'（保留 `{0}` 字面、展开 `$x`），`-f 99` 得到 'a=99 x=$dtExpX'（替换 `{0}` 但把 `$dtExpX` 原样保留），链式 `.Replace` 把两者都替换成 'a=99 x=10'；此外 `'{0} $(1+2)' -f 'A'` 结果是 `'A $(1+2)'`，直观证明 `-f` 不执行子表达式而 `ExpandString` 会。

## 常见报错与排查对照

下面汇总在脚本模板、配置渲染与运行时展开中使用 ExpandString 时最容易踩到的执行副作用、变量静默为空和语法误用现象，按原因给出可操作的规避方案。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 模板里的命令被真实执行并改变状态 | ExpandString 会运行 $() 子表达式里的任意语句 | 绝不传入不可信用户输入；不可信模板改用固定键名 .Replace 字面替换 |
| 写 `$ic.ExpandString("x=$x")` 展开结果不对 | 外层双引号在方法调用前已把 `$x` 替换成当前值 | 模板字面量统一用单引号 `'x=$x'` 或单引号 here-string 书写 |
| `$obj.Name` 结果带对象字符串和 .Name 尾巴 | 可展开字符串只展开变量名本身，点号后是字面文本 | 成员访问与索引一律写进子表达式如 `$($obj.Name)` |
| 严格模式下 ExpandString 抛 MethodInvocationException | Latest 严格模式禁止未定义变量展开且经 .NET 方法调用包装 | 捕获外层异常后检查 `InnerException` 类型与内部 FQID，并核对变量拼写 |
| 测试脚本运行几次后环境变量残留 | 修改了 `$env:` 驱动器变量却没有做清理 | 所有临时环境变量与 `$script:` 变量都放在 `finally` 中 Remove |
| 变量值中含 `$()` 时被二次求值 | 先拼接字符串再 ExpandString 会把变量值里的 `$()` 当模板代码执行 | 不要把已含变量值的字符串再传给 ExpandString 做第二轮展开 |
| 期望把 `{0}` 占位符替换为参数却原样保留 | ExpandString 只处理 `$` 语法，不识别 `-f` 的数字花括号 | 纯数字索引格式化用 `-f` 运算符；需要混用时先 `-f` 再检查是否含 `$` |

## 严格模式子进程、嵌套作用域与语句副作用实测

进阶脚本用独立 `powershell.exe` 子进程隔离测试 `Set-StrictMode` 开关对未定义变量展开的影响（避免污染父脚本严格模式设置，同时保证父进程 stderr 为零），并深入验证动态作用域查找、嵌套 `ExpandString`、`$OFS` 对数组展开的连接作用、语句级 `$()` 副作用以及多类型参数绑定细节。

```powershell
$ErrorActionPreference = 'Stop'
$ic = $ExecutionContext.InvokeCommand

function Invoke-ChildPowerShell {
    param([string]$ChildCode)
    $tmpFile = Join-Path ([System.IO.Path]::GetTempPath()) ('dt_exp_child_' + [guid]::NewGuid().ToString('N') + '.ps1')
    $enc = New-Object System.Text.UTF8Encoding($true)
    [System.IO.File]::WriteAllText($tmpFile, $ChildCode, $enc)
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
    $psi.Arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + $tmpFile + '"'
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $p = $null
    try {
        $p = [System.Diagnostics.Process]::Start($psi)
        $soTask = $p.StandardOutput.ReadToEndAsync()
        $seTask = $p.StandardError.ReadToEndAsync()
        $exited = $p.WaitForExit(15000)
        if (-not $exited) {
            try { $p.Kill() } catch {}
            return $null
        }
        $so = $soTask.Result
        $se = $seTask.Result
        return @($p.ExitCode, [string]$so, [string]$se)
    } finally {
        if ($null -ne $p) { $p.Dispose() }
        Remove-Item $tmpFile -Force -ErrorAction SilentlyContinue
    }
}

function Test-AdvStrictModeThrows {
    $code = @'
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$dtStrictKnown = 'K88'
$rOk = $ExecutionContext.InvokeCommand.ExpandString('v=$dtStrictKnown')
try {
    $rBad = $ExecutionContext.InvokeCommand.ExpandString('u=$dtStrictMissing999')
    Write-Output ('BAD_NO_THROW:' + $rBad)
} catch {
    $ex = $_.Exception
    $ie = $ex.InnerException
    $fqid = 'NONE'
    if ($null -ne $ie -and $null -ne $ie.PSObject.Properties['ErrorRecord'] -and $null -ne $ie.ErrorRecord) {
        $fqid = [string]$ie.ErrorRecord.FullyQualifiedErrorId
    }
    $innerName = if ($null -eq $ie) { 'NULL' } else { $ie.GetType().FullName }
    Write-Output ('CAUGHT:' + $ex.GetType().FullName + '|' + $innerName + '|' + $fqid)
}
Write-Output ('KNOWN:' + $rOk)
'@
    try {
        $res = Invoke-ChildPowerShell -ChildCode $code
        if ($null -eq $res) { return $false }
        if ($res[0] -ne 0 -or $res[2].Length -ne 0) { return $false }
        $lines = @($res[1].Trim() -split "`r?`n")
        if (-not ($lines -contains 'KNOWN:v=K88')) { return $false }
        $expected = 'CAUGHT:System.Management.Automation.MethodInvocationException|System.Management.Automation.RuntimeException|VariableIsUndefined'
        if (-not ($lines -contains $expected)) { return $false }
        foreach ($ln in $lines) {
            if ($ln.StartsWith('BAD_NO_THROW')) { return $false }
        }
        return $true
    } catch { return $false }
}

function Test-AdvStrictModeOffChildEmpty {
    $code = @'
$ErrorActionPreference = 'Stop'
Set-StrictMode -Off
$r = $ExecutionContext.InvokeCommand.ExpandString('u=[$dtAdvNoSuch777]')
Write-Output ('OFF_U:' + $r)
'@
    try {
        $res = Invoke-ChildPowerShell -ChildCode $code
        if ($null -eq $res) { return $false }
        if ($res[0] -ne 0 -or $res[2].Length -ne 0) { return $false }
        return ($res[1].Trim() -ceq 'OFF_U:u=[]')
    } catch { return $false }
}

function Test-AdvScopeResolutionDynamic {
    $script:dtAdvScopeS = 'SCRIPT_LVL'
    try {
        $rOuter = $ic.ExpandString('v=$dtAdvLocalOnly')
        if ($rOuter -cne 'v=') { return $false }
        $rInner = & {
            $dtAdvLocalOnly = 'FUNC_LVL'
            $icLocal = $ExecutionContext.InvokeCommand
            $icLocal.ExpandString('l=$dtAdvLocalOnly s=$script:dtAdvScopeS nested=$($ExecutionContext.InvokeCommand.ExpandString(''in=$dtAdvLocalOnly''))')
        }
        if ($rInner -cne 'l=FUNC_LVL s=SCRIPT_LVL nested=in=FUNC_LVL') { return $false }
        $rAfter = $ic.ExpandString('after=[$dtAdvLocalOnly]')
        return ($rAfter -ceq 'after=[]')
    } finally {
        Remove-Variable -Name dtAdvScopeS -Scope Script -ErrorAction SilentlyContinue
    }
}

function Test-AdvOfsArrayJoinAndRestore {
    $arrV = @('aa', 'bb', 'cc')
    $oldO = $OFS
    try {
        $OFS = '-'
        $rDash = $ic.ExpandString('x=$arrV')
        if ($rDash -cne 'x=aa-bb-cc') { return $false }
        $rArgArr = $ic.ExpandString(@(1, 2, 3))
        if ($rArgArr -cne '1-2-3') { return $false }
        $OFS = ' '
        $rSpace = $ic.ExpandString('$arrV')
        if ($rSpace -cne 'aa bb cc') { return $false }
        $OFS = $oldO
        return ($OFS -ceq $oldO)
    } finally {
        $OFS = $oldO
    }
}

function Test-AdvMethodIndexAndBareDot {
    $s = 'abcdef'
    $h = @{ k1 = 'V99' }
    try {
        if ($ic.ExpandString('$($h.k1)') -cne 'V99') { return $false }
        if ($ic.ExpandString('$($s.Substring(1,3))') -cne 'bcd') { return $false }
        if ($ic.ExpandString('$($s.Length)') -cne '6') { return $false }
        if ($ic.ExpandString('$s.Length') -cne 'abcdef.Length') { return $false }
        return ($ic.ExpandString('$h.k1') -ceq 'System.Collections.Hashtable.k1')
    } catch { return $false }
}

function Test-AdvEscapeControlCharCodes {
    try {
        $r1 = $ic.ExpandString('a`tb`nc`rd')
        $c1 = (@($r1.ToCharArray() | ForEach-Object { [int][char]$_ })) -join ','
        if ($c1 -cne '97,9,98,10,99,13,100') { return $false }
        $r2 = $ic.ExpandString('b``c')
        $c2 = (@($r2.ToCharArray() | ForEach-Object { [int][char]$_ })) -join ','
        return ($c2 -ceq '98,96,99')
    } catch { return $false }
}

function Test-AdvSideEffectStatementInsideSubexpr {
    $script:dtAdvSide = 0
    try {
        $r = $ic.ExpandString('v=$( $script:dtAdvSide = 77 )')
        if ($r -cne 'v=') { return $false }
        if ($script:dtAdvSide -ne 77) { return $false }
        $rFmt = ('v=$( $script:dtAdvSide = 99 )' -f 1)
        if ($rFmt -cne 'v=$( $script:dtAdvSide = 99 )') { return $false }
        if ($script:dtAdvSide -ne 77) { return $false }
        $rRep = ('v=$( $script:dtAdvSide = 55 )'.Replace('55', '66'))
        return ($rRep -ceq 'v=$( $script:dtAdvSide = 66 )' -and $script:dtAdvSide -eq 77)
    } finally {
        Remove-Variable -Name dtAdvSide -Scope Script -Force -ErrorAction SilentlyContinue
    }
}

function Test-AdvScalarCoercionVariants {
    try {
        $rBool = $ic.ExpandString($true)
        if ($rBool -cne 'True') { return $false }
        $rBoolF = $ic.ExpandString($false)
        if ($rBoolF -cne 'False') { return $false }
        $rDbl = $ic.ExpandString(3.5)
        if ($rDbl -cne '3.5') { return $false }
        $oldO = $OFS
        try {
            $OFS = ' '
            $rArr = $ic.ExpandString(@(1, 2, 3))
            return ($rArr -ceq '1 2 3')
        } finally {
            $OFS = $oldO
        }
    } catch { return $false }
}

function Test-AdvBracesSpecialVarNamesAndCleanup {
    $dt_v2 = 'OK_2'
    $env:DT_ADV_ENV_99 = 'EV_99'
    try {
        $r1 = $ic.ExpandString('${dt_v2}|$dt_v2')
        if ($r1 -cne 'OK_2|OK_2') { return $false }
        $r2 = $ic.ExpandString('${env:DT_ADV_ENV_99}|$env:DT_ADV_ENV_99')
        if ($r2 -cne 'EV_99|EV_99') { return $false }
        $r3 = $ic.ExpandString('m=${env:DT_ADV_ENV_99}x')  # braces bound var name then literal x
        return ($r3 -ceq 'm=EV_99x')
    } finally {
        Remove-Item Env:\DT_ADV_ENV_99 -ErrorAction SilentlyContinue
    }
}

function Test-AdvPiInterpolationAndLiteralBracePreservation {
    try {
        $tpl = '{user}={0} literal=$dtNotSet braces={name}'
        $r1 = $ic.ExpandString($tpl)
        if ($r1 -cne '{user}={0} literal= braces={name}') { return $false }
        $r2 = ('{0}: {1}' -f 'key', '$(1+1)')
        return ($r2 -ceq 'key: $(1+1)')
    } catch { return $false }
}

$checks = @(
    @('strict_mode_undefined_var_throws_wrapped_variable_is_undefined', ${function:Test-AdvStrictModeThrows}),
    @('strict_mode_off_child_expands_missing_var_empty', ${function:Test-AdvStrictModeOffChildEmpty}),
    @('dynamic_scope_local_script_and_nested_expandstring', ${function:Test-AdvScopeResolutionDynamic}),
    @('ofs_controls_array_expansion_and_array_arg_binding', ${function:Test-AdvOfsArrayJoinAndRestore}),
    @('method_index_and_subexpression_vs_bare_dot_member', ${function:Test-AdvMethodIndexAndBareDot}),
    @('backtick_tab_cr_escape_and_double_backtick_codes', ${function:Test-AdvEscapeControlCharCodes}),
    @('subexpression_statement_side_effect_executes_flag_mutates', ${function:Test-AdvSideEffectStatementInsideSubexpr}),
    @('bool_double_array_arguments_string_binding_coercion', ${function:Test-AdvScalarCoercionVariants}),
    @('braced_names_and_env_drive_variable_boundary_rules', ${function:Test-AdvBracesSpecialVarNamesAndCleanup}),
    @('template_brace_tokens_left_untouched_unset_var_empty', ${function:Test-AdvPiInterpolationAndLiteralBracePreservation})
)

$results = New-Object System.Collections.Generic.List[object]
foreach ($entry in $checks) {
    $name = $entry[0]
    $block = $entry[1]
    $ok = $false
    try { $ok = (& $block) -eq $true } catch { $ok = $false }
    $results.Add(@($name, [bool]$ok))
}

$failed = @($results | Where-Object { $_[1] -ne $true } | ForEach-Object { $_[0] })
if ($results.Count -ne 10 -or $failed.Count -gt 0) {
    [Console]::Error.WriteLine('FAILED: ' + ($failed -join ','))
    exit 1
}
foreach ($r in $results) {
    Write-Output ($r[0] + '=true')
}
exit 0
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
strict_mode_undefined_var_throws_wrapped_variable_is_undefined=true
strict_mode_off_child_expands_missing_var_empty=true
dynamic_scope_local_script_and_nested_expandstring=true
ofs_controls_array_expansion_and_array_arg_binding=true
method_index_and_subexpression_vs_bare_dot_member=true
backtick_tab_cr_escape_and_double_backtick_codes=true
subexpression_statement_side_effect_executes_flag_mutates=true
bool_double_array_arguments_string_binding_coercion=true
braced_names_and_env_drive_variable_boundary_rules=true
template_brace_tokens_left_untouched_unset_var_empty=true
```

前两条在隔离子进程里把严格模式开关的正反两面钉死。`strict_mode_undefined_var_throws_wrapped_variable_is_undefined=true` 启动新的 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File` 子进程（通过 `ProcessStartInfo` 重定向标准输出和标准错误、设置 UTF-8 编码、15 秒超时保护并在 `finally` 释放进程对象与临时脚本文件），子进程里执行 `Set-StrictMode -Version Latest` 后：已定义变量 `$dtStrictKnown` 值为 `K88` 时经 `ExpandString` 正常得到 'v=K88'；而未定义变量 `$dtStrictMissing999` 的展开抛出了异常——外层异常类型全名是 `System.Management.Automation.MethodInvocationException`（因为是 .NET 方法调用包装），其 `InnerException` 类型全名是 `System.Management.Automation.RuntimeException`，内层 `ErrorRecord.FullyQualifiedErrorId` 精确为纯 ASCII 的 `VariableIsUndefined`。子进程自己捕获后输出固定标识行，退出码为 0 且标准错误长度严格为 0，父脚本 stderr 保持干净。`strict_mode_off_child_expands_missing_var_empty=true` 对照另一个子进程执行 `Set-StrictMode -Off`（注意 `Off` 是独立开关参数，不是 `-Version Off`：实测 `-Version Off` 会因字符串无法转成 `System.Version` 而报参数转换错误），未定义变量在模板 u=[$dtAdvNoSuch777] 里照样展开为空串，整体输出精确为 OFF_U:u=[]，子进程退出码 0、标准错误为空。

接下来三条讲作用域解析、数组连接和成员或索引取值。`dynamic_scope_local_script_and_nested_expandstring=true` 先在脚本外层展开未定义的 `$dtAdvLocalOnly` 得到空值模板 v=，再在 `& { ... }` 脚本块里设局部 `$dtAdvLocalOnly` 为 `FUNC_LVL` 并设脚本级 `$script:dtAdvScopeS` 为 `SCRIPT_LVL`：模板展开后局部变量取到 `FUNC_LVL`、显式 `$script:` 前缀取到 `SCRIPT_LVL`，且模板内嵌套的一层内层 `ExpandString` 调用在同一个动态作用域里也把局部变量展开成了 `FUNC_LVL`，最终整串精确为 l=FUNC_LVL s=SCRIPT_LVL nested=in=FUNC_LVL（三段依次用空格连接、键值以等号相连）；脚本块结束后外层再展开 `$dtAdvLocalOnly` 又变回空，局部变量没有外泄，`finally` 也清理了脚本作用域变量。`ofs_controls_array_expansion_and_array_arg_binding=true` 在 `$OFS` 设为短横线时验证三元素数组 `$arrV` 展开为 `aa-bb-cc`（前缀 x= 后为连接值），直接把 `@(1, 2, 3)` 数组作为参数传给 `ExpandString` 也经绑定连接成了 `'1-2-3'`；把 `$OFS` 设回空格后 `$arrV` 又变回 `'aa bb cc'`，`finally` 恢复原 `$OFS` 并确认恢复生效。`method_index_and_subexpression_vs_bare_dot_member=true` 对照字符串与哈希表：子表达式 `$($h.k1)` 得到 `'V99'`，`'$($s.Substring(1,3))'` 得到 `'bcd'`，`'$($s.Length)'` 得到 `'6'`，而裸写变量加点号时 `$s.Length` 得到 `'abcdef.Length'`、哈希表 `$h.k1` 得到 `'System.Collections.Hashtable.k1'`——哈希表字符串化就是它的类型全名，再次证明点号成员访问必须放进 `$()`。

第 6、7 两条深入字符转义边界与子表达式内部语句副作用。`backtick_tab_cr_escape_and_double_backtick_codes=true` 用码位避免直接输出控制字符：第一个测试模板依次由字母 a、反引号字母 t、字母 b、反引号字母 n、字母 c、反引号字母 r、字母 d 组成，展开后的字符码位序列精确为 `'97,9,98,10,99,13,100'`，依次对应字母 a、制表符 9、字母 b、换行 10、字母 c、回车 13、字母 d；第二个测试模板由字母 b、两个连续反引号字符、字母 c 组成，展开后的码位序列为 `'98,96,99'`，说明两个连续反引号转义成一个码位 96 的字面反引号字符。`subexpression_statement_side_effect_executes_flag_mutates=true` 做了最直接的安全实证：先把脚本级 `$script:dtAdvSide` 设为 `0`，执行模板内容 v=$( $script:dtAdvSide = 77 )（子表达式内是一条不加括号包住的赋值语句），返回字符串是 'v='（未加括号包裹的赋值语句不产生输出值，所以子表达式拼接结果为空），但 `$script:dtAdvSide` 的值已经被改成了 `77`！同一形态字符串交给 `-f` 或 `.Replace` 时该标志变量始终保持 `77` 不变，`.Replace` 只把文本里的数字 55 改成 66 而绝不执行赋值——铁证如山：用户可控字符串进 `ExpandString` 等同于让对方在你的会话里注入并执行语句。

最后三条补齐标量转换、花括号变量边界与占位符混排行为。`bool_double_array_arguments_string_binding_coercion=true` 实测传布尔 `$true` 得到 `'True'`、`$false` 得到 `'False'`、浮点数 `3.5` 得到 `'3.5'`；在 `$OFS` 为单空格时传数组 `@(1, 2, 3)` 得到 `'1 2 3'`，且 `finally` 恢复了 `$OFS`。`braced_names_and_env_drive_variable_boundary_rules=true` 设局部变量 `$dt_v2` 为 `'OK_2'` 和环境变量 `$env:DT_ADV_ENV_99` 为 `'EV_99'`：模板同时引用 `${dt_v2}` 与 `$dt_v2`（两段之间以竖线字符分隔）展开后两段都是 `OK_2`；花括号环境变量 `${env:DT_ADV_ENV_99}` 与不带花括号写法展开值都是 `EV_99`；而在 `${env:DT_ADV_ENV_99}x` 这种写法里右花括号先结束变量名、后面紧跟字面字母 x，展开结果精确为 'm=EV_99x'——花括号正是用来把变量名边界从紧跟的字母里切出来的手段，`finally` 块清理了该环境变量。`template_brace_tokens_left_untouched_unset_var_empty=true` 用混排模板（含 `{user}`、`{0}`、未定义变量引用与 `{name}`）验证：三处花括号文本全部原样保留，未定义变量变为空串，结果精确为 '{user}={0} literal= braces={name}'；对照把 `'key'` 和子表达式字面文本交给 `-f` 格式化时结果精确为 `'key: $(1+1)'`——`-f` 代入参数后依然不执行子表达式。

## 注意事项与适用边界

- 严禁把外部用户可控字符串直接传给 `ExpandString`：其中 `$()` 会执行任意语句并修改会话变量，不可信模板请改用固定键名 `.Replace` 或参数化替换。
- 测试或存储模板字面量时必须用单引号 `'...'`，双引号 `"..."` 会让外层 PowerShell 在调用方法前先展开变量，导致 `ExpandString` 收不到美元符号。
- 点号属性、索引和嵌套调用要写成 `$($obj.Name)` 子表达式形式；裸写 `$obj.Name` 只会展开变量对象本身并在末尾留下字面 `.Name`。
- `Set-StrictMode -Version Latest` 下未定义变量会抛外层 `MethodInvocationException`、内层 `RuntimeException`，跨脚本启用前先用子进程或局部作用域验证行为。
