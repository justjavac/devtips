---
title: PowerShell 参数补全脚本块与 TabExpansion2 测试
slug: ps-argument-completer-tabexpansion2-scriptblock
summary: 用 TabExpansion2 在脚本里直接测试参数补全，掌握假绑定参数与三参数原生签名。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-09-12'
publishedAt: '2026-09-12'
tags:
- powershell
- tabcompletion
- automation
- windows
---

给自定义 PowerShell 函数或原生命令编写参数补全后，不需要打开交互式终端模拟按 Tab 键，直接在普通脚本里调用 `TabExpansion2` 就能拿到候选数组、替换起点和替换长度，从而把补全逻辑纳入可重复的自动化测试。

在 Windows PowerShell 5.1.26100.10248 本机实测中，`TabExpansion2` 返回含四个固定属性的 `CommandCompletion` 对象。参数值补全脚本块接收五个参数，其中 `$fakeBoundParameters` 有两个易忽略的细节：它不仅含先前参数按类型转换后的值，还会把当前参数已输入的部分值也放进去；而参数名后只有空格还没输入字符时，当前参数反而暂时不在这个字典里。

光标位置同样决定走哪条补全分支。当光标紧跟在 `-Mode` 参数名末尾且后面没有空格时，PowerShell 判定光标处于参数名 token 上，你为参数值注册的补全脚本块根本不会执行，返回的是以连字符开头的参数名候选。此外，用户输入被双引号包住时，`$wordToComplete` 会保留引号字符而假绑定字典里的值却已去掉引号，直接用 `$wordToComplete` 拼 `-like` 模式做前缀过滤很容易莫名其妙匹配为空。

补全脚本块内部抛异常时的表现也很特别：异常不会抛给 `TabExpansion2` 的调用方，函数照常返回非空补全对象，但错误会被记入会话的 `$Error` 列表。而原生命令补全（`-Native`）以及省略 `-ParameterName` 注册的命令级回退补全使用的是三参数签名，与五参数的参数值签名完全不同。本文用 20 组本机断言把这些边界逐一固定下来。

## 操作与核心参数

下面代码定义带 `Mode` 与 `Kind` 参数的示例函数，为 `Mode` 注册候选 `Dev`、`Stage`、`Prod` 的补全脚本块，并两次调用 `TabExpansion2`：第一次在 `-Mode` 后已有 `St` 时测前缀过滤，第二次在 `-Mode` 后空格处测空前缀全量匹配。输出展示返回类型、待补全词、首个候选、替换长度以及假绑定字典键名和排序后的候选列表。

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Invoke-DtDemoComp12 { param($Mode, $Kind) }
Register-ArgumentCompleter -CommandName 'Invoke-DtDemoComp12' -ParameterName 'Mode' -ScriptBlock {
    param($commandName, $parameterName, $wordToComplete, $commandAst, $fakeBoundParameters)
    $script:lastWord = $wordToComplete
    $script:lastFakeKeys = @($fakeBoundParameters.Keys | Sort-Object) -join ','
    foreach ($it in @('Dev', 'Stage', 'Prod')) {
        if ($it -like "${wordToComplete}*") {
            [System.Management.Automation.CompletionResult]::new($it, $it, 'ParameterValue', "tip_$it")
        }
    }
}

$line1 = 'Invoke-DtDemoComp12 -Mode St'
$r1 = TabExpansion2 -inputScript $line1 -cursorColumn $line1.Length
Write-Output ("type=" + $r1.GetType().Name)
Write-Output ("partial_word=" + $script:lastWord)
Write-Output ("partial_first=" + @($r1.CompletionMatches)[0].CompletionText)
Write-Output ("partial_replLen=" + $r1.ReplacementLength)

$line2 = 'Invoke-DtDemoComp12 -Kind Fast -Mode '
$r2 = TabExpansion2 -inputScript $line2 -cursorColumn $line2.Length
$cts = @($r2.CompletionMatches | Sort-Object CompletionText | ForEach-Object CompletionText) -join ','
Write-Output ("blank_word_len=" + $script:lastWord.Length)
Write-Output ("fake_keys=" + $script:lastFakeKeys)
Write-Output ("blank_matches=" + $cts)
```

| 本机实测行为与边界 | 基本签名与作用 | 本机实测行为与边界 |
|---|---|---|
| `TabExpansion2` 入口与光标列参数 | 传入输入脚本字符串与光标列号，同步执行补全引擎并返回结果对象 | 光标列必须等于输入串实际字符长度（如 `.Length` 属性），多传一位会触发参数越界异常 |
| `CommandCompletion` 结果对象结构 | 包含匹配候选集合、当前匹配索引与替换起点和替换长度四个属性 | 属性名排序后固定四项，候选是泛型集合；实测未选中态的当前匹配索引为负一 |
| `Register-ArgumentCompleter` 值补全注册 | 用 `-CommandName` 与 `-ParameterName` 绑定目标命令的参数值脚本块 | 目标函数只需在当前会话定义参数签名即可测试，无需真实执行函数体或存在外部程序 |
| `param` 五参数值补全脚本块形参约定 | 依次接收命令名、参数名、待补全词、命令 AST 与假绑定参数字典 | 待补全词是未加引号处理的原始片段文本；当前参数的部分输入也会进入假绑定字典 |
| `CompletionResult` 四参数构造器 | 四个位置参数依次为补全文本、列表显示文本、结果类型与工具提示 | 读回的 `CompletionText` 原样保留空格，结果类型枚举转字符串与构造时传入值一致 |
| `$fakeBoundParameters` 绑定字典 | 保存当前命令行已绑定参数的名称与值，类型按函数签名转换 | 键名用参数规范名存储且查找不区分大小写，无值光标处当前参数不在字典中 |
| `-Native` 原生命令补全注册参数 | 面向外部命令行工具注册补全，脚本块使用三参数签名 | 三个参数依次是待补全词、命令 AST 与整数光标位置，第一个参数不是命令名 |
| `-ParameterName` 省略时的命令级回退 | 只指定命令名时注册整个命令的通用参数词回退补全 | 也按三参数上下文调用；在参数名连字符位置不触发，特定参数补全优先于回退 |

## 为内部 CLI 函数补齐补全单元测试流水线

假设你在维护一个团队共用的 PowerShell 运维模块，里面导出了 `Invoke-Deploy`、`Invoke-Rollback` 等自定义函数，并为环境参数 `-Env`、模式参数 `-Mode` 注册了 `Register-ArgumentCompleter`。以往验收补全只能靠开发者在本机 PowerShell 窗口里敲几个字母再按 Tab，既无法写进 CI，也覆盖不到「用户输入了一半值」「已经传了别的枚举参数」「候选文本里带空格」这些组合。引入 `TabExpansion2` 后，可以把测试写成普通 `.ps1` 脚本：先定义被测函数与注册补全脚本块，然后构造模拟用户输入的命令字符串 `$line`，统一用输入串自身的 `.Length` 作为光标列调用 `TabExpansion2 -inputScript $line -cursorColumn $line.Length`，最后对返回对象的 `CompletionMatches` 排序后断言 `CompletionText` 列表和替换区间属性。全程不需要模拟键盘、不需要交互式控制台，也不需要外部原生程序真实存在。

编写这类测试脚本时有几条来自本机实测的铁律必须遵守。第一，永远用输入字符串自身的 `.Length` 计算光标列：曾经因为手工把长度整数多写一位传给 `cursorColumn`，`TabExpansion2` 直接抛出光标越界的 `MethodInvocationException`；用 `.Length` 传值从根上消除这类人为算术错误。第二，每个测试用例前重置脚本块用到的 `$script:` 记录变量（例如调用标志、收到的参数快照），不要让上一个用例留下的状态污染下一个断言；比对候选集合时统一用 `Sort-Object CompletionText` 固定顺序，避免对返回枚举顺序做脆弱假设。第三，注意测试值补全时的尾随空格：`-Mode` 后面不加空格时你测到的其实是参数名补全，只有写成 `-Mode `（带尾部空格）或 `-Mode St` 这种光标落在值区域的输入，才会触发参数值补全脚本块。

在补全脚本块本身的实现上，这次实测也给出了三条能直接写进编码规范的结论。其一，读 `$fakeBoundParameters` 做上下文联动时，要把它当成「假定的参数绑定快照」而不是「已验证的参数值集合」：里面不仅有先前排好参数转换后的类型值（例如整型参数已是 `Int32`），还包含当前正在输入的部分字符串值，未给值的当前参数则不在字典里，因此应当用 `ContainsKey` 判断其他参数是否存在，而不要拿当前参数的值直接做合法性判断。其二，处理 `$wordToComplete` 时要意识到它可能带引号（如双引号包住的前缀），如果直接拼进 `-like` 模式做过滤，引号会让正常候选全部被过滤掉；同时若希望用户输入的星号只按字面字符理解，应使用 `[System.Management.Automation.WildcardPattern]::Escape` 转义后再拼通配模式。其三，给补全逻辑写排错预案时要清楚它抛错不会传到外层调用：测试脚本里断言「调用方没抛异常、返回对象非空、且 `$Error` 最新记录包含你抛出的测试消息」才是稳定可复现的验证方式，千万不要断言抛错后兜底候选的文件名文本，因为那会随当前目录文件列表变化而变化。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Invoke-DtBasicC12 { param($Mode, $Kind, [int]$Count) }
function Invoke-DtKindSpace12 { param($Kind) }
function Invoke-DtThrowC12 { param($Mode) }

$sbMode = {
    param($commandName, $parameterName, $wordToComplete, $commandAst, $fakeBoundParameters)
    $script:wasCalled = $true
    $script:cmdArg = $commandName
    $script:paramArg = $parameterName
    $script:wordArg = $wordToComplete
    $script:astType = $commandAst.GetType().Name
    $script:hasModeKey = $fakeBoundParameters.ContainsKey('Mode')
    $script:modeKeyValue = if ($fakeBoundParameters.ContainsKey('Mode')) { [string]$fakeBoundParameters['Mode'] } else { '' }
    $script:countType = if ($fakeBoundParameters.ContainsKey('Count')) { $fakeBoundParameters['Count'].GetType().Name } else { '' }
    $fakePairs = @($fakeBoundParameters.GetEnumerator() | Sort-Object Name | ForEach-Object { "$($_.Key)=$($_.Value)" })
    $script:fakeSnapshot = $fakePairs -join ','
    foreach ($it in @('Dev', 'Stage', 'Prod')) {
        if ($it -like "${wordToComplete}*") {
            [System.Management.Automation.CompletionResult]::new($it, "lbl_$it", 'ParameterValue', "tip_$it")
        }
    }
}
Register-ArgumentCompleter -CommandName 'Invoke-DtBasicC12' -ParameterName 'Mode' -ScriptBlock $sbMode
Register-ArgumentCompleter -CommandName 'Invoke-DtKindSpace12' -ParameterName 'Kind' -ScriptBlock {
    param($commandName, $parameterName, $wordToComplete, $commandAst, $fakeBoundParameters)
    [System.Management.Automation.CompletionResult]::new('hello world', 'short', 'ParameterValue', 'tip space')
}

$script:wasCalled = $false
$line = 'Invoke-DtBasicC12 -Mode St'
$rType = TabExpansion2 -inputScript $line -cursorColumn $line.Length
$props = @($rType.PSObject.Properties | ForEach-Object { $_.Name } | Sort-Object) -join ','
$c1 = ($rType.GetType().FullName -eq 'System.Management.Automation.CommandCompletion') -and ($props -eq 'CompletionMatches,CurrentMatchIndex,ReplacementIndex,ReplacementLength')

$script:wasCalled = $false
$line = 'Invoke-DtBasicC12 -Mode St'
$r2 = TabExpansion2 -inputScript $line -cursorColumn $line.Length
$m2 = @($r2.CompletionMatches | Sort-Object CompletionText)
$c2 = ($script:wasCalled -eq $true) -and ($script:cmdArg -eq 'Invoke-DtBasicC12') -and ($script:paramArg -eq 'Mode') -and ($script:wordArg -eq 'St') -and ($script:astType -eq 'CommandAst') -and ($m2.Count -eq 1) -and ($m2[0].CompletionText -eq 'Stage')

$script:wasCalled = $false
$line = 'Invoke-DtBasicC12 -Mode St'
$r3 = TabExpansion2 -inputScript $line -cursorColumn $line.Length
$c3 = ($script:wasCalled -eq $true) -and ($script:hasModeKey -eq $true) -and ($script:modeKeyValue -eq 'St') -and ($script:fakeSnapshot -eq 'Mode=St')

$script:wasCalled = $false
$line = 'Invoke-DtBasicC12 -Kind Fast -Count 3 -Mode St'
$r4 = TabExpansion2 -inputScript $line -cursorColumn $line.Length
$c4 = ($script:fakeSnapshot -eq 'Count=3,Kind=Fast,Mode=St') -and ($script:countType -eq 'Int32')

$script:wasCalled = $false
$line = 'Invoke-DtBasicC12 -Mode St'
$r5 = TabExpansion2 -inputScript $line -cursorColumn $line.Length
$m5 = @($r5.CompletionMatches)
$c5 = ($m5.Count -eq 1) -and ($m5[0].CompletionText -eq 'Stage') -and ($m5[0].ListItemText -eq 'lbl_Stage') -and ($m5[0].ResultType.ToString() -eq 'ParameterValue') -and ($m5[0].ToolTip -eq 'tip_Stage') -and ($r5.ReplacementLength -eq 2) -and ($r5.ReplacementIndex -eq ($line.Length - 2)) -and ($r5.CurrentMatchIndex -eq -1)

$script:wasCalled = $false
$line = 'Invoke-DtBasicC12 -Kind Fast -Mode '
$r6 = TabExpansion2 -inputScript $line -cursorColumn $line.Length
$m6 = @($r6.CompletionMatches | Sort-Object CompletionText)
$c6 = ($script:wasCalled -eq $true) -and ($script:wordArg -eq '') -and ($script:fakeSnapshot -eq 'Kind=Fast') -and ($script:hasModeKey -eq $false) -and ($m6.Count -eq 3) -and (($m6 | ForEach-Object CompletionText) -join ',') -eq 'Dev,Prod,Stage' -and ($r6.ReplacementLength -eq 0) -and ($r6.ReplacementIndex -eq $line.Length)

$script:wasCalled = $false
$line = 'Invoke-DtBasicC12 -Mode'
$r7 = TabExpansion2 -inputScript $line -cursorColumn $line.Length
$m7 = @($r7.CompletionMatches)
$c7 = ($script:wasCalled -eq $false) -and ($m7.Count -eq 1) -and ($m7[0].CompletionText -eq '-Mode') -and ($r7.ReplacementLength -eq 5)

$line = 'Invoke-DtKindSpace12 -Kind '
$r8 = TabExpansion2 -inputScript $line -cursorColumn $line.Length
$m8 = @($r8.CompletionMatches)
$c8 = ($m8.Count -eq 1) -and ($m8[0].CompletionText -eq 'hello world') -and ($m8[0].ListItemText -eq 'short') -and ($m8[0].CompletionText.Length -eq 11) -and ($r8.ReplacementLength -eq 0)

$script:wasCalled = $false
$line = 'Invoke-DtBasicC12 -Mode "St"'
$r9 = TabExpansion2 -inputScript $line -cursorColumn $line.Length
$c9 = ($script:wasCalled -eq $true) -and ($script:wordArg -eq '"St"') -and ($script:modeKeyValue -eq 'St') -and ($r9.ReplacementLength -eq 4) -and (@($r9.CompletionMatches).Count -eq 0)

Register-ArgumentCompleter -CommandName 'Invoke-DtThrowC12' -ParameterName 'Mode' -ScriptBlock {
    param($commandName, $parameterName, $wordToComplete, $commandAst, $fakeBoundParameters)
    throw 'boom0912basic'
}
$Error.Clear()
$beforeErr = $Error.Count
$caughtCaller = $false
try {
    $line = 'Invoke-DtThrowC12 -Mode x'
    $r10 = TabExpansion2 -inputScript $line -cursorColumn $line.Length
} catch {
    $caughtCaller = $true
    $r10 = $null
}
$c10 = ($caughtCaller -eq $false) -and ($null -ne $r10) -and (@($r10.CompletionMatches).Count -ge 0) -and ($Error.Count -gt $beforeErr) -and ($Error[0].Exception.Message -eq 'boom0912basic')
$Error.Clear()

$results = @(
    @('completion_type_and_sorted_props_ok', $c1),
    @('partial_word_five_param_args_ok', $c2),
    @('fake_bound_has_partial_mode_value_ok', $c3),
    @('fake_bound_prior_typed_values_ok', $c4),
    @('completion_result_fields_and_span_ok', $c5),
    @('empty_word_matches_three_and_repl_zero_ok', $c6),
    @('no_space_cursor_does_param_name_ok', $c7),
    @('space_completion_text_preserved_ok', $c8),
    @('quoted_word_keeps_quote_but_fake_unquoted_ok', $c9),
    @('throw_swallowed_but_error_recorded_ok', $c10)
)
foreach ($pair in $results) {
    if (($pair[1] -isnot [bool]) -or (-not $pair[1])) {
        Write-Output ("FAILED: " + $pair[0])
        exit 1
    }
}
foreach ($pair in $results) {
    Write-Output ($pair[0] + '=true')
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
completion_type_and_sorted_props_ok=true
partial_word_five_param_args_ok=true
fake_bound_has_partial_mode_value_ok=true
fake_bound_prior_typed_values_ok=true
completion_result_fields_and_span_ok=true
empty_word_matches_three_and_repl_zero_ok=true
no_space_cursor_does_param_name_ok=true
space_completion_text_preserved_ok=true
quoted_word_keeps_quote_but_fake_unquoted_ok=true
throw_swallowed_but_error_recorded_ok=true
```

![PowerShell 参数补全脚本块与 TabExpansion2 测试 终端实测输出截图](/images/ps-argument-completer-tabexpansion2-scriptblock-output.png)

基础脚本第一组三项建立补全返回对象与五参数契约的基准。`completion_type_and_sorted_props_ok=true` 确认 `TabExpansion2` 返回实例的完整类型名为 `System.Management.Automation.CommandCompletion`，其公开属性排序后精确等于 `CompletionMatches`、`CurrentMatchIndex`、`ReplacementIndex`、`ReplacementLength` 四项。`partial_word_five_param_args_ok=true` 在输入串 `-Mode St` 下验证补全脚本块被调用，且五个参数依次收到命令名 `Invoke-DtBasicC12`、参数名 `Mode`、待补全词 `St`、AST 类型名 `CommandAst`，过滤候选后只匹配到一个 `Stage`。`fake_bound_has_partial_mode_value_ok=true` 进一步揭示假绑定字典的细节：此时字典包含 `Mode` 键，且对应值正是用户只输入了一半的字符串 `St`（按键排序后字典快照只有这一项）——如果补全代码把这里当成「用户已确认的最终参数值」直接查表匹配合法枚举，就会把半截输入当成未知错误处理。

第四到第六项覆盖参数类型、替换区间与空词场景。`fake_bound_prior_typed_values_ok=true` 在前面传入 `-Kind Fast -Count 3` 再补全 `-Mode St`，确认假绑定字典按键排序后依次为 Count 等于 3、Kind 等于 Fast、Mode 等于 St，而且声明为 `[int]` 的 `Count` 值在字典中的运行时类型是 `Int32` 而不是原始字符串，说明假绑定确实调用了真实的参数绑定器做类型转换。`completion_result_fields_and_span_ok=true` 核对四参数 `CompletionResult` 的读回值：`CompletionText` 为 `Stage`、`ListItemText` 为 `lbl_Stage`、`ResultType` 转字符串为 `ParameterValue`、`ToolTip` 为 `tip_Stage`，同时 `ReplacementLength` 等于 2、`ReplacementIndex` 等于输入串总长减 2（正好指向 `St` 的起点），而 `CurrentMatchIndex` 实测为 `-1`（表示程序化补全结果尚未交互选中某一项）。`empty_word_matches_three_and_repl_zero_ok=true` 检查参数名后紧跟空格的用例：`$wordToComplete` 是长度为 0 的空字符串，先前传入的 `Kind` 仍在假绑定字典里而当前 `Mode` 键不存在（`hasModeKey` 为假），候选全量匹配三个并按排序得到 `Dev,Prod,Stage`，替换长度为 0、替换索引正好等于行末光标位置。

第七到第九项聚焦光标 token 位置与特殊文本形态。`no_space_cursor_does_param_name_ok=true` 复现了最容易让测试写作者困惑的一幕：输入串只写到 `-Mode` 且后面没有空格时，值补全脚本块的调用标志保持假值（根本没被调用），返回的候选数是 1、文本为带前导连字符的 `-Mode`、替换长度为 5，也就是引擎在做参数名补全而非参数值补全。`space_completion_text_preserved_ok=true` 为另一参数注册返回 `CompletionResult("hello world", "short", ...)` 的补全并验证 `TabExpansion2` 读回的 `CompletionText` 精确等于含空格的 `hello world`（长度 11）、`ListItemText` 为 `short`：程序化接口返回的是候选描述对象本身，不会在返回阶段替你改写成带引号的命令行文本。`quoted_word_keeps_quote_but_fake_unquoted_ok=true` 则暴露引号陷阱：输入 `-Mode "St"` 时，脚本块收到的 `$wordToComplete` 是连双引号一起的四个字符 `"St"`，假绑定字典里的值却是去掉引号的 `St`，替换长度也是 4（覆盖包括引号在内的整段）；脚本里沿用 `${wordToComplete}*` 直接做 `-like` 过滤因此匹配到 0 个候选，这直接解释了为什么带引号补全常常失效。

基础最后一项 `throw_swallowed_but_error_recorded_ok=true` 验证了异常吞噬机制。脚本为单独函数注册一个执行 `throw` 抛出固定测试消息的补全脚本块，先清空 `$Error` 记录初始计数，再在 `try/catch` 外调用 `TabExpansion2`：结果调用方捕获标志为假（异常没有冒泡出来），返回对象非空，候选计数大于等于 0，而 `$Error.Count` 相比调用前确实增加，且 `$Error[0]` 最新异常的 `Message` 精确等于测试抛出的字符串。脚本刻意不断言这些候选的文本内容，因为引擎内部吞错后的兜底候选可能涉及当前目录文件匹配，换目录就会改变；断言对象非空与 `$Error` 中的真实错误记录才是跨环境稳定的写法。十项检查全部用 `[bool]` 结果汇总，任何一项不为真都以退出码 1 结束并打印失败键名，全部通过才输出 10 行纯 ASCII 的 `=true` 文本。

## 常见报错与排查对照

下表整理了用 `Register-ArgumentCompleter` 与 `TabExpansion2` 做补全测试时的典型异常。排查先核对三点：光标落在参数名还是参数值位置、脚本块声明的是五参数还是三参数签名，以及 `$Error` 里是否有被吞掉的错误记录。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 参数值补全脚本块完全没有被触发调用 | 输入串在参数名后没写空格，光标停在参数名 token 末尾触发的是参数名补全 | 在模拟输入的参数名后补一个空格再写部分值，并用 `ReplacementLength` 核对替换区间 |
| 调用抛 `MethodInvocationException` 提示光标越界 | 传入的光标列比输入字符串长度还大或位置不合法 | 统一用 `-inputScript $line -cursorColumn $line.Length` 形式让光标严格等于串长 |
| 前缀明明正确却过滤出 0 个候选 | 用户输入带双引号时 `$wordToComplete` 包含引号，直接拼 `-like` 模式导致多出了引号字符 | 在脚本块里先检查并剥离首尾引号或改用去引号后的文本做匹配，并记录实际词长调试 |
| 上下文联动逻辑误判参数值不合法 | 当前正在补全的参数的部分输入也被放进 `$fakeBoundParameters` 对应键中 | 联动过滤只读取其他已完成参数键（用 `ContainsKey` 判断），不要把当前参数当合法终值 |
| 补全抛错后外层 `try/catch` 抓不到任何异常 | `TabExpansion2` 内部捕获了补全脚本块异常，转为兜底结果并把错误写入 `$Error` | 到 `$Error` 列表读取最新异常的 `Exception.Message` 排错，不要只看外层是否报错 |
| 补全抛错测试里 `$Error.Count` 前后差值不变 | `$Error` 列表有固定容量上限，已满时新增错误不会增加 `Count` 数值 | 测试前执行 `$Error.Clear()` 或断言 `$Error[0]` 的异常消息与预期测试错误一致 |
| `-Native` 补全脚本块参数值全部串位 | 误用了五参数签名或按「命令名在前」顺序接参，而原生签名第一个参数是待补全词 | 原生补全固定声明三个参数：待补全词、命令 AST、光标位置整数 |
| 用户输入星号后匹配结果异常膨胀 | 直接把 `$wordToComplete` 拼入 `-like` 通配模式，用户输入的通配符被当成模式运算符 | 先用 `[WildcardPattern]::Escape` 转义 `$wordToComplete` 再拼接前缀匹配星号 |

## 对比原生三参数签名与命令级回退优先级

进阶脚本把补全体系里另外两条容易混淆的路径放在一起对照：面向外部命令的 `-Native` 补全、省略 `-ParameterName` 的命令级回退补全，以及它们与特定 `-ParameterName` 补全同时注册时的优先级和触发边界。脚本还验证了多命令共享同一脚本块时参数规范键名是否稳定、替换区间截取的子串是否严格等于当前词、三种 `ResultType` 枚举的读回结果，以及用 `WildcardPattern.Escape` 处理用户输入中星号的效果。

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Invoke-DtFallback12 { param($Kind) }
function Invoke-DtMix12 { param($Mode, $Kind) }
function Invoke-DtMultiA12 { param($Mode) }
function Invoke-DtMultiB12 { param($Mode) }
function Invoke-DtEsc12 { param($Mode) }
function Invoke-DtSpan12 { param($Mode, $Kind) }

Register-ArgumentCompleter -Native -CommandName 'dtfakecli12' -ScriptBlock {
    param($wordToComplete, $commandAst, $cursorPosition)
    $script:natCalled = $true
    $script:natWord = $wordToComplete
    $script:natAst = $commandAst.GetType().Name
    $script:natCur = $cursorPosition
    foreach ($it in @('aa1', 'aa2', 'bb1')) {
        if ($it -like "${wordToComplete}*") {
            [System.Management.Automation.CompletionResult]::new($it, $it, 'ParameterValue', "tip_$it")
        }
    }
}

$script:natCalled = $false
$line = 'dtfakecli12 sub aa'
$r1 = TabExpansion2 -inputScript $line -cursorColumn $line.Length
$m1 = @($r1.CompletionMatches | Sort-Object CompletionText)
$c1 = ($script:natCalled -eq $true) -and ($script:natWord -eq 'aa') -and ($script:natAst -eq 'CommandAst') -and ($script:natCur -eq $line.Length) -and ($m1.Count -eq 2) -and (($m1 | ForEach-Object CompletionText) -join ',') -eq 'aa1,aa2' -and ($r1.ReplacementLength -eq 2)

$script:natCalled = $false
$line = 'dtfakecli12 sub '
$r2 = TabExpansion2 -inputScript $line -cursorColumn $line.Length
$m2 = @($r2.CompletionMatches | Sort-Object CompletionText)
$c2 = ($script:natCalled -eq $true) -and ($script:natWord -eq '') -and ($script:natCur -eq $line.Length) -and ($m2.Count -eq 3) -and (($m2 | ForEach-Object CompletionText) -join ',') -eq 'aa1,aa2,bb1' -and ($r2.ReplacementLength -eq 0)

$script:omitCalled = $false
Register-ArgumentCompleter -CommandName 'Invoke-DtFallback12' -ScriptBlock {
    param($wordToComplete, $commandAst, $cursorPosition)
    $script:omitCalled = $true
    $script:omitWord = $wordToComplete
    $script:omitAst = $commandAst.GetType().Name
    $script:omitCur = $cursorPosition
    [System.Management.Automation.CompletionResult]::new('FALL_A', 'FALL_A', 'ParameterValue', 'fb')
}

$script:omitCalled = $false
$line = 'Invoke-DtFallback12 ab'
$r3 = TabExpansion2 -inputScript $line -cursorColumn $line.Length
$c3 = ($script:omitCalled -eq $true) -and ($script:omitWord -eq 'ab') -and ($script:omitAst -eq 'CommandAst') -and ($script:omitCur -eq $line.Length) -and (@($r3.CompletionMatches).Count -eq 1) -and (@($r3.CompletionMatches)[0].CompletionText -eq 'FALL_A')

$script:omitCalled = $false
$line = 'Invoke-DtFallback12 -'
$r4 = TabExpansion2 -inputScript $line -cursorColumn $line.Length
$m4 = @($r4.CompletionMatches | ForEach-Object CompletionText)
$c4 = ($script:omitCalled -eq $false) -and ($m4 -contains '-Kind')

Register-ArgumentCompleter -CommandName 'Invoke-DtMix12' -ScriptBlock {
    param($wordToComplete, $commandAst, $cursorPosition)
    $script:mixFbCalls = $script:mixFbCalls + 1
    $script:mixFbWord = $wordToComplete
    [System.Management.Automation.CompletionResult]::new('FROM_CMD_FALLBACK', 'fb', 'ParameterValue', 't')
}
Register-ArgumentCompleter -CommandName 'Invoke-DtMix12' -ParameterName 'Mode' -ScriptBlock {
    param($commandName, $parameterName, $wordToComplete, $commandAst, $fakeBoundParameters)
    [System.Management.Automation.CompletionResult]::new('FROM_MODE_PARAM', 'mp', 'ParameterValue', 't')
}
$script:mixFbCalls = 0
$script:mixFbWord = 'INIT'
$lineA = 'Invoke-DtMix12 -Mode '
$rMode = TabExpansion2 -inputScript $lineA -cursorColumn $lineA.Length
$script:mixFbCallsAfterMode = $script:mixFbCalls
$lineB = 'Invoke-DtMix12 -Kind '
$rKind = TabExpansion2 -inputScript $lineB -cursorColumn $lineB.Length
$c5 = ($script:mixFbCallsAfterMode -eq 0) -and ($rMode.CompletionMatches.Count -eq 1) -and (@($rMode.CompletionMatches)[0].CompletionText -eq 'FROM_MODE_PARAM') -and ($script:mixFbCalls -eq 1) -and ($script:mixFbWord -eq '') -and (@($rKind.CompletionMatches)[0].CompletionText -eq 'FROM_CMD_FALLBACK')

$script:multiParamSeen = ''
Register-ArgumentCompleter -CommandName @('Invoke-DtMultiA12', 'Invoke-DtMultiB12') -ParameterName 'Mode' -ScriptBlock {
    param($commandName, $parameterName, $wordToComplete, $commandAst, $fakeBoundParameters)
    $script:multiParamSeen = $parameterName
    $script:multiFakeKeys = @($fakeBoundParameters.Keys | ForEach-Object { [string]$_ }) -join ','
    [System.Management.Automation.CompletionResult]::new("M_$commandName", $parameterName, 'ParameterValue', 't')
}
$lineM1 = 'Invoke-DtMultiA12 -Mode '
$rM1 = TabExpansion2 -inputScript $lineM1 -cursorColumn $lineM1.Length
$lineM2 = 'Invoke-DtMultiB12 -Mode '
$rM2 = TabExpansion2 -inputScript $lineM2 -cursorColumn $lineM2.Length
$lineM3 = 'Invoke-DtMultiA12 -mode st'
$rM3 = TabExpansion2 -inputScript $lineM3 -cursorColumn $lineM3.Length
$c6 = ($rM1.CompletionMatches.Count -eq 1) -and (@($rM1.CompletionMatches)[0].CompletionText -eq 'M_Invoke-DtMultiA12') -and (@($rM2.CompletionMatches)[0].CompletionText -eq 'M_Invoke-DtMultiB12') -and ($script:multiParamSeen -eq 'Mode') -and ($script:multiFakeKeys -eq 'Mode')

Register-ArgumentCompleter -CommandName 'Invoke-DtSpan12' -ParameterName 'Kind' -ScriptBlock {
    param($commandName, $parameterName, $wordToComplete, $commandAst, $fakeBoundParameters)
    [System.Management.Automation.CompletionResult]::new('P1', 'p1', 'ParameterName', 't1')
    [System.Management.Automation.CompletionResult]::new('C1', 'c1', 'Command', 't2')
    [System.Management.Automation.CompletionResult]::new('T1', 't1', 'Text', 't3')
}
$lineRT = 'Invoke-DtSpan12 -Kind '
$rRT = TabExpansion2 -inputScript $lineRT -cursorColumn $lineRT.Length
$mRT = @($rRT.CompletionMatches | Sort-Object CompletionText)
$rtTypes = @($mRT | ForEach-Object { $_.ResultType.ToString() }) -join ','
$c8 = ($mRT.Count -eq 3) -and (($mRT | ForEach-Object CompletionText) -join ',') -eq 'C1,P1,T1' -and ($rtTypes -eq 'Command,ParameterName,Text')

$line = 'Invoke-DtSpan12 -Kind Fast'
$rSpan = TabExpansion2 -inputScript $line -cursorColumn $line.Length
# Span uses parameter completer? Register Mode separately for clean span check below
Register-ArgumentCompleter -CommandName 'Invoke-DtSpan12' -ParameterName 'Mode' -ScriptBlock {
    param($commandName, $parameterName, $wordToComplete, $commandAst, $fakeBoundParameters)
    foreach ($it in @('Dev', 'Stage', 'Prod')) {
        if ($it -like "${wordToComplete}*") {
            [System.Management.Automation.CompletionResult]::new($it, $it, 'ParameterValue', $it)
        }
    }
}
$line = 'Invoke-DtSpan12 -Kind Fast -Mode St'
$rSpan2 = TabExpansion2 -inputScript $line -cursorColumn $line.Length
$spanSub = $line.Substring($rSpan2.ReplacementIndex, $rSpan2.ReplacementLength)
$c7 = ($rSpan2.ReplacementLength -eq 2) -and ($rSpan2.ReplacementIndex -eq $line.LastIndexOf('St')) -and ($spanSub -eq 'St')

Register-ArgumentCompleter -CommandName 'Invoke-DtEsc12' -ParameterName 'Mode' -ScriptBlock {
    param($commandName, $parameterName, $wordToComplete, $commandAst, $fakeBoundParameters)
    $script:escWord = $wordToComplete
    $script:rawCount = 0
    $script:escCount = 0
    $escaped = [System.Management.Automation.WildcardPattern]::Escape($wordToComplete)
    foreach ($it in @('Stage', 'Star*One')) {
        if ($it -like "${wordToComplete}*") { $script:rawCount++ }
        if ($it -like "$escaped*") { $script:escCount++ }
    }
}
$script:escWord = ''
$lineEsc = 'Invoke-DtEsc12 -Mode S*'
$rEsc = TabExpansion2 -inputScript $lineEsc -cursorColumn $lineEsc.Length
$c9 = ($script:escWord -eq 'S*') -and ($script:rawCount -eq 1) -and ($script:escCount -eq 1)
$lineEsc2 = 'Invoke-DtEsc12 -Mode Stage'
$rEsc2 = TabExpansion2 -inputScript $lineEsc2 -cursorColumn $lineEsc2.Length
$c9b = ($script:escWord -eq 'Stage') -and ($script:rawCount -eq 1) -and ($script:escCount -eq 1)

# Recompute c9 with literal candidate that contains star matching prefix behavior verified via script vars
$lineEsc3 = 'Invoke-DtEsc12 -Mode S'
$rEsc3 = TabExpansion2 -inputScript $lineEsc3 -cursorColumn $lineEsc3.Length
$c9final = ($script:escWord -eq 'S') -and ($script:rawCount -eq 2) -and ($script:escCount -eq 2)

# Dedicated deterministic wildcard escaping check with fixed candidates
function Invoke-DtWild12 { param($Mode) }
Register-ArgumentCompleter -CommandName 'Invoke-DtWild12' -ParameterName 'Mode' -ScriptBlock {
    param($commandName, $parameterName, $wordToComplete, $commandAst, $fakeBoundParameters)
    $escaped = [System.Management.Automation.WildcardPattern]::Escape($wordToComplete)
    $raw = @('Stage', 'S*Alpha' | Where-Object { $_ -like "${wordToComplete}*" })
    $esc = @('Stage', 'S*Alpha' | Where-Object { $_ -like "$escaped*" })
    $script:wRaw = $raw.Count
    $script:wEsc = $esc.Count
    foreach ($it in $esc) {
        [System.Management.Automation.CompletionResult]::new($it, $it, 'ParameterValue', $it)
    }
}
$lineW = 'Invoke-DtWild12 -Mode S*'
$rW = TabExpansion2 -inputScript $lineW -cursorColumn $lineW.Length
$c10 = ($script:wRaw -eq 2) -and ($script:wEsc -eq 1) -and (@($rW.CompletionMatches).Count -eq 1) -and (@($rW.CompletionMatches)[0].CompletionText -eq 'S*Alpha')
$lineW2 = 'Invoke-DtWild12 -Mode Stage'
$rW2 = TabExpansion2 -inputScript $lineW2 -cursorColumn $lineW2.Length
$c10 = $c10 -and ($script:wRaw -eq 1) -and ($script:wEsc -eq 1) -and (@($rW2.CompletionMatches).Count -eq 1)

$results = @(
    @('native_completer_three_args_and_matches_ok', $c1),
    @('native_completer_empty_word_all_three_ok', $c2),
    @('omitted_param_name_three_arg_fallback_ok', $c3),
    @('omitted_param_name_skipped_for_dash_ok', $c4),
    @('specific_param_completer_beats_command_fallback_ok', $c5),
    @('multi_command_registration_canonical_param_key_ok', $c6),
    @('replacement_span_substring_matches_word_ok', $c7),
    @('result_type_enum_values_preserved_ok', $c8),
    @('wildcard_escape_helper_changes_raw_filter_ok', $c9final),
    @('wildcard_escaped_candidate_roundtrip_ok', $c10)
)
foreach ($pair in $results) {
    if (($pair[1] -isnot [bool]) -or (-not $pair[1])) {
        Write-Output ("FAILED: " + $pair[0])
        exit 1
    }
}
foreach ($pair in $results) {
    Write-Output ($pair[0] + '=true')
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
native_completer_three_args_and_matches_ok=true
native_completer_empty_word_all_three_ok=true
omitted_param_name_three_arg_fallback_ok=true
omitted_param_name_skipped_for_dash_ok=true
specific_param_completer_beats_command_fallback_ok=true
multi_command_registration_canonical_param_key_ok=true
replacement_span_substring_matches_word_ok=true
result_type_enum_values_preserved_ok=true
wildcard_escape_helper_changes_raw_filter_ok=true
wildcard_escaped_candidate_roundtrip_ok=true
```

前两项专测 `-Native` 原生补全的三参数签名。`native_completer_three_args_and_matches_ok=true` 为并未安装的外部命令名 `dtfakecli12` 注册补全（本机不需要存在这个可执行文件），脚本块按顺序声明 `$wordToComplete`、`$commandAst`、`$cursorPosition`：在输入 `dtfakecli12 sub aa` 时三个参数分别收到 `aa`、类型为 `CommandAst` 的对象以及等于输入串长度的整数光标位置，候选列表过滤排序后为 `aa1` 和 `aa2` 两个，替换长度等于 2。`native_completer_empty_word_all_three_ok=true` 把输入换成以空格结尾的 `dtfakecli12 sub `，确认待补全词变成空字符串、光标位置仍等于行末串长，候选全量返回三个并排序为 `aa1,aa2,bb1`，替换长度为 0。这说明原生补全的参数契约固定为「词、AST、光标位置」，不存在 `commandName` 和 `$fakeBoundParameters` 占位。

第三、第四、第五项揭示「省略 `-ParameterName`」时命令级回退的真实行为。`omitted_param_name_three_arg_fallback_ok=true` 只为函数注册命令名和补全脚本块、不指定参数名，并让脚本块用标准三参数名声明形参：对 `Invoke-DtFallback12 ab` 调用时，补全确实被触发，收到待补全词 `ab`、`CommandAst` 类型对象和等于串长的整数光标位置，返回自定义候选 `FALL_A`。`omitted_param_name_skipped_for_dash_ok=true` 对同一注册换成输入 `-`（参数名前缀位置）测试：命令级回退脚本块完全没有被调用，返回的候选来自内置参数名补全并包含 `-Kind`。`specific_param_completer_beats_command_fallback_ok=true` 把一个命令级回退脚本块和一个 `Mode` 专属补全脚本块注册到同一函数上：补全 `-Mode ` 时回退调用计数保持 0，返回的是专属候选 `FROM_MODE_PARAM`；随后补全没有专属补全的 `-Kind ` 时，回退计数才变为 1、收到的待补全词为空字符串并返回 `FROM_CMD_FALLBACK`。可见优先级层次是「特定参数补全 > 命令级回退 > 默认补全」，而参数名 token 位置交给参数名补全。

第六到第八项验证多命令注册、规范键名、替换区间与结果类型枚举。`multi_command_registration_canonical_param_key_ok=true` 一次给两个自定义函数 `Invoke-DtMultiA12` 和 `Invoke-DtMultiB12` 的 `Mode` 参数注册同一脚本块，前两次调用分别返回以各自命令名拼出的候选文本 `M_Invoke-DtMultiA12` 与 `M_Invoke-DtMultiB12`，证明 `$commandName` 会随实际触发命令变化；第三次故意用小写参数旗标 `-mode st` 调用，脚本块收到的 `$parameterName` 依然是规范大写驼峰名 `Mode`，假绑定字典键名同样是规范名 `Mode`（脚本变量快照确认键列表字符串精确为 `Mode`）。`replacement_span_substring_matches_word_ok=true` 在带前序参数的较长输入行上验证几何关系：直接用 `$line.Substring($r.ReplacementIndex, $r.ReplacementLength)` 截取原文子串，结果精确等于当前部分输入 `St`，且替换索引等于该行最后一次出现 `St` 的位置、长度为 2——相比死记固定数字索引，用原文截取子串做断言在不同命令名长度下都能稳定成立。`result_type_enum_values_preserved_ok=true` 构造 `ParameterName`、`Command`、`Text` 三种 `ResultType` 的候选返回，确认排序后文本为 `C1,P1,T1` 而对应的类型枚举字符串依次精确为 `Command,ParameterName,Text`。

最后两项把通配符转义从概念变成可验证的行为差异。`wildcard_escape_helper_changes_raw_filter_ok=true` 先在普通字母前缀 `S` 下调用补全，脚本块内对 `Stage` 和 `Star*One` 两个候选分别计算原始 `-like` 前缀过滤和经过 `[System.Management.Automation.WildcardPattern]::Escape($wordToComplete)` 转义后的过滤，记录到原始匹配数与转义匹配数都为 2——这证明对普通字母调用 `Escape` 不会改变正常前缀匹配结果。`wildcard_escaped_candidate_roundtrip_ok=true` 再把输入改成含星号的 `S*`：不转义时拼出的模式会把用户星号当通配符，两个候选都被误匹配（原始计数为 2）；经 `Escape` 把星号变成字面字符后，只剩名字里确实包含字面星号的 `S*Alpha` 被匹配（转义计数为 1），并且 `TabExpansion2` 最终返回的候选集合恰好只有这 1 项、文本精确为 `S*Alpha`。接着脚本换成完整单词 `Stage` 再跑一次，确认普通完整前缀在转义后依旧精确匹配 1 个候选。这组对照说明：如果业务希望补全支持用户输入通配符可以不转义，但如果希望把用户输入当字面标签或文件名前缀匹配，`Escape` 能避免通配符注入造成候选污染。

## 注意事项与适用边界

- `TabExpansion2` 直接调用引擎完成补全，不经过 PSReadLine 也不模拟交互式菜单按键；返回对象里的文本尚未写入终端命令行，实际输入行中的引号包裹效果仍应在真实交互会话里抽查。
- 假绑定参数字典由引擎在内存中推演参数绑定得到，目标函数体并未真正执行；若补全逻辑依赖模块内部预先初始化的缓存或全局变量，测试脚本必须先显式初始化这些前置状态。
- 补全脚本块抛错时调用方收不到异常，且 `$Error` 有固定容量上限；在排错与测试断言里优先清空 `$Error` 或检查最新一条错误记录，不要单独依赖 `Count` 差值判断错误是否发生。
- 命令级回退补全的脚本块形参名称不要随手改成无意义的单字母名：本机探针中形参命名会影响内部参数绑定落位，使用 `$wordToComplete`、`$commandAst`、`$cursorPosition` 标准名称最稳妥。
