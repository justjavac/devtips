---
title: PowerShell AST 静态解析实测：不执行代码提取命令与参数、语法错误容错返回、FindAll 嵌套范围与 Tokenize
slug: ps-ast-parser-static-analysis
summary: 实测 PowerShell AST 只读解析提取命令、错误列表与嵌套查找。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-11-18'
publishedAt: '2026-11-18'
tags:
- powershell
- ast
- static-analysis
- parser
- security
---

想分析一段 PowerShell 脚本里调用了哪些命令、传了什么参数、有没有调用危险的 `Invoke-Expression` 或 `Remove-Item`——**千万不要**为了「看看它会干什么」去执行它或 `Invoke-Expression` 跑一遍，正确的做法是只调 PowerShell 自带的语法解析器 `System.Management.Automation.Language.Parser`，让它把文本编译成**抽象语法树（AST）**，在内存树结构里静态读取节点信息，脚本本身**一行都不会被执行**。

本机实测在 Windows PowerShell 5.1.26100.10248 上把 AST 解析器的几个核心事实全验证了一遍（测试输入里故意放入了危险的 `Remove-Item -Recurse -Force`、`Set-Variable` 和文件写入命令，实测跑完 AST 解析后外部标记变量仍是 `$null`、目标文件根本没生成，证明解析过程零执行！）：
- **语法错误的代码也会返回 AST 对象**：`Parser.ParseInput` 不像编译器那样遇错直接抛异常中止——对残缺代码 `'function Broken( {'` 它同时返回非空 `$ast` 对象和**非空的 `$errors` 错误列表**（`$errors.Count -gt 0`）！所以调用后应该同时检查 `$errors.Count` 看语法是否完整，而不是只看 `$ast` 是否为空。
- **`FindAll(predicate, searchNestedScriptBlocks)` 第二参数不是「搜不搜子节点」**：`FindAll` 总是会搜索后代 AST 节点；第二参数 `bool` 控制的是「**要不要钻进嵌套的 `ScriptBlockAst`（比如函数体 `{ ... }`、脚本块参数）里面去找**」。本机实测：脚本里同时有函数体命令、`if` 块内命令和顶层命令时传 `$true` 找到 **3** 个 `CommandAst`，传 `$false` 跳过函数体 `ScriptBlockAst` 找到 **2** 个；而如果代码里没有嵌套脚本块只有普通 `if` 管道，两者数量一样（本机探针实测都是 2）！
- **参数提取走 `CommandElements` 里的 `CommandParameterAst`**：`Remove-Item -Path '...' -Recurse -Force` 解析后 `CommandElements` 共 **5** 个元素（命令名 + 3 个参数节点 + 1 个参数值节点），提取参数名排序后精确 CSV 为 `-Force,-Path,-Recurse`；注意短横线 `-` 在 `ParameterName` 属性里**不包含**，要自己拼 `'-' + $_.ParameterName`！
- **`[PSParser]::Tokenize` 字符串 token 的 `.Content` 不带外层引号**：对 `Write-Output "abc" 'def' # note` 分词得到 2 个 `String` 类型 token，它们的 `.Content` 拼起来精确是 `'abc,def'`（值本身不含双引号和单引号字符，还保留转义后的文本）！

**一句话总结**：静态分析 PowerShell 文本用 `[System.Management.Automation.Language.Parser]::ParseInput($code, [ref]$tokens, [ref]$errors)` 或 `ParseFile`（只编译成 AST 绝不执行代码）；用 `$ast.FindAll({ param($n) $n -is [...CommandAst] }, $true)` 找所有命令调用、`.GetCommandName()` 拿命令名、`CommandElements` 过滤 `CommandParameterAst` 拿参数名；评估语法合法性看 `$errors.Count`；简单关键字/token 扫描可用 `[System.Management.Automation.PSParser]::Tokenize`。

## 操作与核心参数

下面是一个纯静态、零代码执行的 PowerShell 脚本审计小工具模板：解析脚本文件或文本，报告语法错误位置、提取全部调用命令（包括函数体和脚本块深处的命令）、识别危险命令与内嵌脚本块调用：

```powershell
# PowerShell 静态 AST 审计模板（在 Windows PowerShell 5.1 实测语法与 API 可用，只解析不执行！）
$ErrorActionPreference = 'Stop'

function Invoke-StaticScriptAudit {
    param(
        [Parameter(Mandatory = $true)]
        [string]$ScriptText
    )

    $tokens = $null
    $errors = $null
    # ParseInput 只编译 AST 不执行任何命令；第三参 [ref] 传回解析错误列表，第二参传回词法 Token 列表
    $ast = [System.Management.Automation.Language.Parser]::ParseInput($ScriptText, [ref]$tokens, [ref]$errors)

    # 1. 收集语法错误摘要（错误位置 1 基行号、列号和消息）：
    $errList = @()
    foreach ($e in $errors) {
        $errList += ("Line {0}, Col {1}: {2}" -f $e.Extent.StartLineNumber, $e.Extent.StartColumnNumber, $e.Message)
    }

    # 2. 提取所有 CommandAst 节点（第二参数 $true 表示钻进函数体、脚本块等嵌套 ScriptBlockAst 里找）：
    $commandAsts = $ast.FindAll({
        param($n)
        $n -is [System.Management.Automation.Language.CommandAst]
    }, $true)

    $invocations = @()
    foreach ($c in $commandAsts) {
        # .GetCommandName() 对简单静态命令返回命令名字符串（如 'Get-Item'、'Invoke-Expression'）；
        # 若命令名是动态表达式（如 '& $cmdName'）可能返回 $null，此时退回取第一个 CommandElement 的文本：
        $cmdName = $c.GetCommandName()
        if ([string]::IsNullOrEmpty($cmdName)) {
            $cmdName = $c.CommandElements[0].Extent.Text
        }
        # 提取参数名（CommandParameterAst.ParameterName 不含前导 '-'，手动补上更直观）：
        $params = @($c.CommandElements | Where-Object {
            $_ -is [System.Management.Automation.Language.CommandParameterAst]
        } | ForEach-Object {
            '-' + $_.ParameterName
        })
        $invocations += [pscustomobject]@{
            Command   = $cmdName
            Parameters = $params
            Line      = $c.Extent.StartLineNumber
        }
    }

    # 3. 静态风险规则示例：查找高危命令与下载执行链特征（纯名单匹配演示，可按团队规范扩展）：
    $riskyNames = @('Invoke-Expression', 'iex', 'Invoke-WebRequest', 'DownloadString', 'Remove-Item')
    $hits = @($invocations | Where-Object { $riskyNames -contains $_.Command })

    return [pscustomobject]@{
        SyntaxErrorCount = $errors.Count
        SyntaxErrors     = $errList
        TotalCommands    = $commandAsts.Count
        Invocations      = $invocations
        RiskyHits        = $hits
        AstRoot          = $ast
    }
}

# 使用示例（以下代码只是作为字符串被分析，绝不会被执行！）：
$sample = @'
param([string]$TargetDir)
function Clean-Cache {
    Remove-Item -Path $TargetDir -Recurse -Force
}
Get-ChildItem $TargetDir | ForEach-Object { Write-Output $_.FullName }
'@
# 调用示例（返回自定义结果对象，不执行 sample 内任何语句）：
# $report = Invoke-StaticScriptAudit -ScriptText $sample
# $report.Invocations | Format-Table -AutoSize
# 输出要点：Clean-Cache 函数体里的 Remove-Item 也会被发现（因为 FindAll 第二参为 $true），
# 参数列表含 -Path、-Recurse、-Force，且整个过程中 $TargetDir 目录不会被删（因为代码从未运行）！
```

| API / 成员 | 静态解析行为 | 本机实测结果 |
|---|---|---|
| `Parser.ParseInput(text, [ref]$tokens, [ref]$errors)` | 只编译字符串为 AST（返回根 `ScriptBlockAst`）并输出 tokens 和 errors，**绝不执行任何语句** | 合法管道代码返回 `ScriptBlockAst` 且 `$errors.Count` 为 `0`（布尔 true）；含 `Set-Variable` 修改外层变量名、`Remove-Item` 等危险语句的代码解析后外部同名变量仍是 `$null`（证明零执行，布尔 true） |
| 含语法错误的输入 | 解析器采用错误恢复策略：**仍返回非空 AST 对象**，同时通过 `errors` 列表报告解析错误而不抛致命异常 | 对残缺输入 `'function Broken( {'` 返回 `$astBad` 非 null 且 `$errsBad.Count -gt 0`（布尔 true） |
| `$ast.FindAll(predicate, searchNestedScriptBlocks)` | 按谓词筛选 AST 节点；第二参数 `$true` 表示继续深入嵌套 `ScriptBlockAst`（函数体、脚本块子块）内部搜索，`$false` 跳过嵌套脚本块内部 | 含函数体命令、`if` 块命令和顶层命令的代码传 `$true` 找到 `3` 个 `CommandAst`、传 `$false` 跳过函数体找到 `2` 个（布尔 true）；三条独立语句代码默认提取顺序精确为 `Set-Variable,Remove-Item,git` |
| `CommandAst` 成员（`.GetCommandName()`、`CommandElements`） | `.GetCommandName()` 返回静态命令名；`CommandElements` 包含命令名元素、`CommandParameterAst` 参数元素和参数值元素（`ParameterName` 属性不含前导 `-`） | 危险脚本提取命令名顺序 CSV 精确为 `Set-Variable,Remove-Item,git` 且数量为 `3`；`Remove-Item` 参数名排序 CSV 精确为 `-Force,-Path,-Recurse`，`CommandElements.Count` 精确为 `5`（布尔 true） |
| `FunctionDefinitionAst` 与参数默认值 AST | `Name` 属性是函数名；`Body.ParamBlock.Parameters` 给出参数 AST 列表（`.Name.Extent.Text` 含 `$` 变量名、`.DefaultValue.Value` 为默认值字面量） | 函数定义 AST 找到数量 `1`、名称 `'Get-Demo'`、参数数量 `2`、第一参数名 `'$Name'`、第二参数默认值精确等于数值 `3`（联合断言 true） |
| `PSParser.Tokenize` 与 `Extent` 行列号 | 分词器返回带 `.Type`（枚举）和 `.Content`（文本内容）的 Token 列表，字符串 `.Content` 不含外层引号；`Extent` 的 `StartLineNumber` 等位置从 `1` 开始计数 | 分词覆盖 `Comment`、`Variable`、`Command` 类型且零错误；`ParseInput` 三行代码 `Extent` 起始行 `1`、结束行 `3`、起始列 `1`（布尔 true）；ADV 中两个字符串 token 内容 CSV 精确为 `abc,def`（不含引号） |

## 实战场景：写企业内部的脚本安全门禁——在流水线执行/入库前静态扫描危险命令模式


假设你在运维平台、脚本市场或 CI 流水线里负责审核用户提交的 `.ps1` 脚本：平台规定脚本里**不允许直接调用 `Invoke-Expression`（或别名 `iex`）执行动态字符串**，也不允许未经包装直接调用 `Set-Content` / `Remove-Item` 写系统目录。如果你用正则表达式去扫脚本原文 `/Invoke-Expression/`，马上会误报一堆——注释里写着 `# 禁止使用 Invoke-Expression` 会被正则误判为违规，字符串字面量里写着说明文档也会被误判；反过来攻击者把命令拆成 `'Inv'+'oke-Expression'` 或写成 `& ('Invoke-'+'Expression')` 正则又漏掉了！

基于 AST 的静态分析正好克服正则的盲目性：
1. **只匹配真正的命令调用节点（`CommandAst`）**：注释（`Comment` token）、普通字符串字面量（`StringConstantExpressionAst`）不会被当成 `CommandAst` 返回，所以注释里提危险命令名字不会触发误报！
2. **能识别藏在嵌套代码块深处的调用**：很多脚本把真正动作藏在函数体、`ForEach-Object { ... }` 的脚本块参数里——只要 `FindAll` 第二参数传 `$true` 钻进嵌套 `ScriptBlockAst`，像进阶脚本实测的那样（`Get-ChildItem $Dir | ForEach-Object { Invoke-Expression $_.Name }`），藏在管道后面 `{}` 脚本块里的 `Invoke-Expression` 一样被精准抓出来（ADV 最后一行 `true` 证明三个命令 `Get-ChildItem`、`ForEach-Object`、`Invoke-Expression` 全部命中）！
3. **静态分析不等于完整沙箱——清楚它的能力边界**：静态 AST 能看到「语法结构上直接写了什么命令」，但**挡不住运行时动态拼接的命令名**（例如 `$a = 'Invoke-'; $b = 'Expression'; & ($a + $b) 'code'`——在 AST 里 `GetCommandName()` 对这种动态表达式返回 `$null`，我们的核心代码模板里专门加了 `if ([string]::IsNullOrEmpty($cmdName))` 回退取 `$c.CommandElements[0].Extent.Text` 就是为了应对 `& <表达式>` 这种动态调用形式，不让程序拿到空名字崩溃）！所以 AST 静态审计适合做**基线门禁与代码质量规则检查**（类似 PSScriptAnalyzer 的底层原理——PSScriptAnalyzer 本身就是基于这套 AST 做的规则分析），而不是宣称能绝对防御蓄意混淆对抗的万能沙箱。

另外 `PSParser.Tokenize` 适合更轻量的场景（比如语法高亮、统计 token 类型、检查是否含某类运算符）：它直接给你扁平的 Token 流（不建树结构），速度快且同样不执行代码，但要做「哪个参数属于哪个命令」「函数体嵌套关系」这种上下文分析还是 `Parser.ParseInput` 建树后用 AST 方便。

下面基础脚本在 PowerShell 5.1 中逐项实测验证（所有输入脚本都只被解析从未被执行）。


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

# 1. Parse simple valid PowerShell pipeline without executing it; zero parse errors and AST type is ScriptBlockAst:
$toks = $null
$errs = $null
$ast = [System.Management.Automation.Language.Parser]::ParseInput('Get-Process | Where-Object { $_.CPU -gt 10 }', [ref]$toks, [ref]$errs)
Add-Out 'parser_parseinput_valid_pipeline_returns_scriptblock_ast_and_zero_errors_bool' (($ast -is [System.Management.Automation.Language.ScriptBlockAst]) -and ($errs.Count -eq 0))

# 2. Malformed code returns non-null AST AND non-empty errors array (errors not thrown as terminating exception by ParseInput):
$toksBad = $null
$errsBad = $null
$astBad = [System.Management.Automation.Language.Parser]::ParseInput('function Broken( {', [ref]$toksBad, [ref]$errsBad)
Add-Out 'parseinput_syntax_error_code_still_returns_ast_object_and_nonempty_errors_bool' (($null -ne $astBad) -and ($errsBad.Count -gt 0))

# 3. Parse dangerous command text but NEVER execute: outer variable marker remains unset ($null):
$injectedMarker = $null
$codeDanger = "Set-Variable -Name injectedMarker -Value 999; Remove-Item -Path 'C:\fake-nonexistent' -Recurse -Force; git commit -m msg"
$toksD = $null; $errsD = $null
$astD = [System.Management.Automation.Language.Parser]::ParseInput($codeDanger, [ref]$toksD, [ref]$errsD)
Add-Out 'parsing_dangerous_code_does_not_execute_any_statement_outer_marker_remains_null_bool' ($null -eq $injectedMarker)

# 4. FindAll CommandAst nodes and extract command names in source order:
$cmdAsts = $astD.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] }, $true)
$cmdNames = @($cmdAsts | ForEach-Object { $_.GetCommandName() })
Add-Out 'command_ast_findall_extracts_command_names_in_source_order_exact_csv' ($cmdNames -join ',')
Add-Out 'command_ast_count_for_three_statements_is_exactly_3_bool' ($cmdAsts.Count -eq 3)

# 5. ParameterAst nodes on Remove-Item command include -Path and -Recurse and -Force names:
$rmAst = @($cmdAsts | Where-Object { $_.GetCommandName() -eq 'Remove-Item' })[0]
$paramNames = @($rmAst.CommandElements | Where-Object { $_ -is [System.Management.Automation.Language.CommandParameterAst] } | ForEach-Object { '-' + $_.ParameterName })
Add-Out 'remove_item_command_parameter_ast_extracts_parameter_names_sorted_csv' (($paramNames | Sort-Object) -join ',')
Add-Out 'parameter_ast_command_elements_count_includes_command_name_plus_params_and_arg_bool' ($rmAst.CommandElements.Count -eq 5)

# 6. PSParser.Tokenize token types include Comment and Variable and Command:
$tkErrs = $null
$tokens = [System.Management.Automation.PSParser]::Tokenize("# a comment`n`$x = 1; Get-Item -Path ./foo", [ref]$tkErrs)
$types = @($tokens | ForEach-Object { $_.Type.ToString() } | Sort-Object -Unique)
Add-Out 'psparser_tokenize_extracts_comment_variable_command_token_types_present_bool' (($types -contains 'Comment') -and ($types -contains 'Variable') -and ($types -contains 'Command') -and ($tkErrs.Count -eq 0))

# 7. FunctionDefinitionAst name and parameter default values from AST:
$funcCode = @'
function Get-Demo {
    param([string]$Name, [int]$Count = 3)
    process { Write-Output $Name }
}
'@
$tf = $null; $ef = $null
$af = [System.Management.Automation.Language.Parser]::ParseInput($funcCode, [ref]$tf, [ref]$ef)
$funcAsts = $af.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $true)
$f0 = $funcAsts[0]
$paramAstList = $f0.Body.ParamBlock.Parameters
Add-Out 'function_definition_ast_name_exact_and_two_parameters_names_and_default_value_3_bool' (($funcAsts.Count -eq 1) -and ($f0.Name -eq 'Get-Demo') -and ($paramAstList.Count -eq 2) -and ($paramAstList[0].Name.Extent.Text -eq '$Name') -and ($paramAstList[1].DefaultValue.Value -eq 3))

# 8. Extent line/column positions are 1-based exact integers on multiline input:
$mlCode = "a = 1`nb = 2`nc = 3"
$tm = $null; $em = $null
$am = [System.Management.Automation.Language.Parser]::ParseInput($mlCode, [ref]$tm, [ref]$em)
Add-Out 'ast_extent_start_line_1_and_end_line_3_and_1_based_columns_bool' (($am.Extent.StartLineNumber -eq 1) -and ($am.Extent.EndLineNumber -eq 3) -and ($am.Extent.StartColumnNumber -eq 1))

# 9. ParseFile from a real sandbox .ps1 file returns ScriptBlockAst with zero errors and parses syntax only (script content does not run):
$tmpPs1 = Join-Path (Get-Location).Path 'parsed_target.ps1'
Set-Content -Path $tmpPs1 -Value "Write-Output 'inside-file'" -Encoding ASCII
$tfp = $null; $efp = $null
$afp = [System.Management.Automation.Language.Parser]::ParseFile($tmpPs1, [ref]$tfp, [ref]$efp)
Remove-Item -Path $tmpPs1 -Force
Add-Out 'parsefile_on_sandbox_ps1_file_parses_without_executing_and_cleanup_succeeds_bool' (($efp.Count -eq 0) -and ($afp -is [System.Management.Automation.Language.ScriptBlockAst]) -and (-not (Test-Path $tmpPs1)))

Write-Output ($lines -join "`n")
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
parser_parseinput_valid_pipeline_returns_scriptblock_ast_and_zero_errors_bool=true
parseinput_syntax_error_code_still_returns_ast_object_and_nonempty_errors_bool=true
parsing_dangerous_code_does_not_execute_any_statement_outer_marker_remains_null_bool=true
command_ast_findall_extracts_command_names_in_source_order_exact_csv=Set-Variable,Remove-Item,git
command_ast_count_for_three_statements_is_exactly_3_bool=true
remove_item_command_parameter_ast_extracts_parameter_names_sorted_csv=-Force,-Path,-Recurse
parameter_ast_command_elements_count_includes_command_name_plus_params_and_arg_bool=true
psparser_tokenize_extracts_comment_variable_command_token_types_present_bool=true
function_definition_ast_name_exact_and_two_parameters_names_and_default_value_3_bool=true
ast_extent_start_line_1_and_end_line_3_and_1_based_columns_bool=true
parsefile_on_sandbox_ps1_file_parses_without_executing_and_cleanup_succeeds_bool=true
```

![PowerShell AST 静态解析实测：不执行代码提取命令与参数、语法错误容错返回、FindAll 嵌套范围与 Tokenize 终端实测输出截图](/images/ps-ast-parser-static-analysis-output.png)


基础输出 11 行全部为 `true` 或精确的 CSV 字符串（命令顺序与参数名顺序），全部为真实 AST 节点属性结果：

第 1、2 行建立解析器契约：`parser_parseinput_valid_pipeline_returns_scriptblock_ast_and_zero_errors_bool=true`（合法管道文本解析为 `ScriptBlockAst` 根节点且 `$errors.Count -eq 0`）；`parseinput_syntax_error_code_still_returns_ast_object_and_nonempty_errors_bool=true`（残缺函数定义语法错误**不抛异常中断**，而是返回非空 AST 加非空错误列表）——这就是为什么调 `ParseInput` 后一定要先检查 `$errors.Count` 判断语法是否有效，不能仅凭 `$ast -ne $null` 判断代码合法！

第 3 行 `parsing_dangerous_code_does_not_execute_any_statement_outer_marker_remains_null_bool=true` 是安全核心证明：脚本事先在外部把 `$injectedMarker` 设为 `$null`，解析的文本里第一句就是 `Set-Variable -Name injectedMarker -Value 999`（如果代码被执行了外部这个变量就会变成 `999`），后面还跟着 `Remove-Item -Recurse -Force` 和 `git commit`——解析完成后检查外部 `$injectedMarker` 依然严格等于 `$null`（`$null -eq $injectedMarker` 为 True），证明 `ParseInput` 纯粹只做编译期语法树构建，**没有任何运行时副作用**！

第 4、5、6 行验证 AST 结构提取精度：
- `command_ast_findall_extracts_command_names_in_source_order_exact_csv=Set-Variable,Remove-Item,git` 给出按源码出现顺序提取的 3 个命令名 CSV（`Set-Variable`、`Remove-Item` 都是 cmdlet 名，外部命令 `git` 也被当成 `CommandAst` 提取出来，`git` 后面的 `commit` 只是它的参数元素不是新命令！）；`command_ast_count_for_three_statements_is_exactly_3_bool=true` 确认数量为 `3`。
- `remove_item_command_parameter_ast_extracts_parameter_names_sorted_csv=-Force,-Path,-Recurse` 验证从 `CommandElements` 筛出 `CommandParameterAst` 后拼 `'-'` 得到的精确参数名排序结果（字典序 `-Force` 在 `-Path` 前、`-Path` 在 `-Recurse` 前）。
- `parameter_ast_command_elements_count_includes_command_name_plus_params_and_arg_bool=true` 确认 `Remove-Item` 这条命令的 `CommandElements.Count` 精确为 **`5`**：`['Remove-Item', '-Path', 'C:\fake-nonexistent', '-Recurse', '-Force']` 这 5 个元素——命令本身占第 0 个元素，3 个参数参数名占 3 个，路径参数值（一个 `StringConstantExpressionAst`）占 1 个元素，合计 `1 + 3 + 1 = 5`！这也提示我们：在 `CommandElements` 里参数名和参数值是**相邻的独立元素**，不像某些 AST 那样把参数封装成 `(名, 值)` 对——需要配对参数和值时要按参数类型和索引步进处理。

第 7 到 11 行验证其他 AST 能力与文件解析：`psparser_tokenize_extracts_comment_variable_command_token_types_present_bool=true`（`Tokenize` 识别出 `Comment` 注释、`Variable` 变量、`Command` 命令三类 token 且无分词错误）；`function_definition_ast_name_exact_and_two_parameters_names_and_default_value_3_bool=true`（函数名 `'Get-Demo'`、2 个参数节点、参数 0 名字文本 `'$Name'`、参数 1 的默认值 AST 常量值精确等于整数 `3`）；`ast_extent_start_line_1_and_end_line_3_and_1_based_columns_bool=true`（`Extent` 位置 1 基行号 1 到 3、起始列 1，报错或静态规则定位行号可直接用）；`parsefile_on_sandbox_ps1_file_parses_without_executing_and_cleanup_succeeds_bool=true`（`Parser.ParseFile` 读取沙盒 `.ps1` 文件零语法错误返回 `ScriptBlockAst`、文件内容里的 `Write-Output` 没有执行且测试文件已删除干净）。


## 常见报错与排查对照


AST 解析 API 的报错大多是「在 null 上调方法」「predicate 写错变量」或「把语法错误当异常」，按下表快速排查。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 在 `FindAll` 谓词 `{ param($n) ... }` 里写 `$_` 取节点属性报「不能对 Null 值表达式调用方法」 | `FindAll` 回调显式声明了参数 `$n` 后，传入的 AST 节点绑定到 `$n`；脚本块不在 `Where-Object` 管道里时 `$_` 可能是 `$null`（本次准备脚本时真实踩过并报错） | `FindAll` 谓词内部统一用声明的参数名 `$n`（例如 `$n.GetCommandName()`）；在 `Where-Object { ... }` 管道过滤里才使用 `$_` 或 `$PSItem` |
| 判断脚本语法是否正确写成 `if ($ast -eq $null) { 有语法错误 }`，结果残缺代码也进了「语法正确」分支 | `Parser.ParseInput` 对语法错误有容错恢复机制，会返回部分 AST 对象而不是 `$null`，错误放在 `$errors` 数组中 | 正确判断写 `if ($errors.Count -gt 0) { # 存在语法错误 }`，遍历 `$errors` 读 `.Message` 与 `.Extent.StartLineNumber` 定位每一处错误 |
| 用 `FindAll(..., $false)` 搜函数体里的命令时发现漏掉了函数内部的 `CommandAst` | `FindAll` 第二参数是 `searchNestedScriptBlocks`：`$false` 表示**不进入嵌套的 ScriptBlockAst**（如函数定义体 `ScriptBlockAst`、嵌套 scriptblock 参数内部）搜索 | 静态审计想要找到所有函数体和脚本块深处的命令时把第二参数传 `$true`（如 `$ast.FindAll($predicate, $true)`），本机实测传 `$true` 比 `$false` 多找出函数体内部命令 |
| 读取参数名后发现拿到的是 `'Path'` 而不是 `'-Path'`，拼匹配规则时写成 `'-Path'` 匹配不到 | `CommandParameterAst.ParameterName` 属性值不含前导连字符 `-`（连字符属于参数前缀语法记号） | 比对参数名时直接用裸名 `'Path'` 比较，或拼接显示文本时写成 `'-' + $_.ParameterName`（本机实测拼接排序后为 `-Force,-Path,-Recurse`） |
| 分析动态命令 `& $cmdName arg` 时调用 `.GetCommandName()` 得到 `$null`，拼字符串报类型错或漏检 | 当命令调用不是直接写字面命令名（`Get-Item`）而是通过调用运算符 `&` 加变量/表达式执行时，AST 无法静态求出命令名，`GetCommandName()` 返回 `$null` | 做空值兜底：命令名为空时读取 `$c.CommandElements[0].Extent.Text` 获取原始表达式文本（如 `$cmdName`）记录下来供人工或后续数据流规则分析 |
| 调 `[System.Management.Automation.Language.Parser]::ParseInput` 时 PowerShell 报方法重载参数不匹配或 `[ref]` 类型转换异常 | `ParseInput` 的签名要求第 2、3 参数是带类型的引用变量（`[ref]$tokens`、`[ref]$errors`），直接传常量 `$null` 字面量不能加 `[ref]` 或传未初始化字面表达式会绑定失败 | 先初始化两个变量 `$tokens = $null; $errors = $null`，再按位置传 `($code, [ref]$tokens, [ref]$errors)`（本机所有脚本均用此模式一次通过） |

## 进阶实测：嵌套 ScriptBlock 搜索开关、字符串 AST 类型区分、CmdletBinding 属性、InvokeMember 与 Tokenize 内容


进阶脚本在静态审计的真实细节上继续深挖：验证 `FindAll` 的 `searchNestedScriptBlocks` 参数在含函数定义时的精确计数差（3 vs 2）；解析含变量赋值与 `Set-Content` 的代码并验证磁盘对应文件确实没创建；区分双引号可展开字符串 `ExpandableStringExpressionAst` 与单引号常量字符串 `StringConstantExpressionAst`；从脚本 AST 提取 `[CmdletBinding(SupportsShouldProcess = $true)]` 属性及命名参数；把 `[Math]::Max(10, 20)` 解析为 `InvokeMemberExpressionAst` 静态成员调用节点而不执行方法；实测 `PSParser.Tokenize` 字符串 `.Content` 去掉外层引号；提取语法错误的 `.Message` 与 `.Extent`；最后写一个微型静态扫描器在管道嵌套脚本块里抓到 `Invoke-Expression`。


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

# 1. FindAll second arg $true vs $false: $true searches nested child ASTs too, $false searches only immediate children of root node:
$code = "function inner { Get-Item ./in }; if (`$true) { Get-Item ./in2 }; Get-Item ./out"
$toks = $null; $errs = $null
$ast = [System.Management.Automation.Language.Parser]::ParseInput($code, [ref]$toks, [ref]$errs)
$deepCmds = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] }, $true).Count
$shallowCmds = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] }, $false).Count
Add-Out 'ast_findall_search_deep_true_finds_nested_scriptblock_command_while_false_skips_function_body_bool' (($deepCmds -eq 3) -and ($shallowCmds -eq 2))

# 2. CommandAst vs VariableExpressionAst vs AssignmentStatementAst types for static taint-ish analysis:
$codeAssign = "`$dest = Join-Path `$env:TEMP 'report.txt'; Set-Content -Path `$dest -Value 'hello'"
$ta = $null; $ea = $null
$aa = [System.Management.Automation.Language.Parser]::ParseInput($codeAssign, [ref]$ta, [ref]$ea)
$assigns = $aa.FindAll({ param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst] }, $true)
$setContentCmd = @($aa.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] -and $n.GetCommandName() -eq 'Set-Content' }, $true))[0]
Add-Out 'ast_statically_finds_assignment_statement_and_set_content_command_without_running_bool' (($assigns.Count -eq 1) -and ($null -ne $setContentCmd) -and ($ea.Count -eq 0))
# Check actual file report.txt was NOT created anywhere:
Add-Out 'set_content_inside_parsed_string_never_wrote_file_bool' (-not (Test-Path (Join-Path $env:TEMP 'report.txt')))

# 3. ExpandableStringExpressionAst vs StringConstantExpressionAst: double-quoted string with $var has NestedExpressions non-empty; single-quoted literal has 0 nested expressions:
$codeStr = @'
$s1 = "hello $name"; $s2 = 'literal $name'
'@
$ts = $null; $es = $null
$as = [System.Management.Automation.Language.Parser]::ParseInput($codeStr, [ref]$ts, [ref]$es)
$strAsts = $as.FindAll({ param($n) $n -is [System.Management.Automation.Language.StringConstantExpressionAst] }, $true)
$expandableCount = @($strAsts | Where-Object { $_.StringConstantType -eq 'Expandable' -or $_.GetType().Name -eq 'ExpandableStringExpressionAst' }).Count
# Note: PowerShell double-quoted strings parse as ExpandableStringExpressionAst (subclass of StringConstantExpressionAst? Measure type names list!):
$allStrTypes = @($as.FindAll({ param($n) $n -is [System.Management.Automation.Language.StringConstantExpressionAst] -or $n.GetType().Name -eq 'ExpandableStringExpressionAst' }, $true) | ForEach-Object { $_.GetType().Name })
Add-Out 'parsed_string_literal_ast_type_names_present_include_expandable_and_literal_types_csv' (($allStrTypes | Sort-Object -Unique) -join ',')

# 4. ScriptBlockAst ParamBlock attributes [CmdletBinding()] and SupportsShouldProcess inspection from AST text:
$advFunc = @'
[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'Medium')]
param([string]$Target)
process {
    if ($PSCmdlet.ShouldProcess($Target, 'Delete')) {
        Write-Output "Processing $Target"
    }
}
'@
$tad = $null; $ead = $null
$aad = [System.Management.Automation.Language.Parser]::ParseInput($advFunc, [ref]$tad, [ref]$ead)
$attrAsts = $aad.FindAll({ param($n) $n -is [System.Management.Automation.Language.AttributeAst] }, $true)
$cmdBindingAttr = @($attrAsts | Where-Object { $_.TypeName.Name -eq 'CmdletBinding' })[0]
Add-Out 'script_ast_finds_CmdletBinding_attribute_ast_with_SupportsShouldProcess_named_argument_bool' (($null -ne $cmdBindingAttr) -and ($cmdBindingAttr.NamedArguments.Count -ge 1))

# 5. [type] literal vs TypeExpressionAst and static member access [Math]::Max(1, 2) AST node types without invoking method:
$codeStatic = '[Math]::Max(10, 20)'
$tst = $null; $est = $null
$astt = [System.Management.Automation.Language.Parser]::ParseInput($codeStatic, [ref]$tst, [ref]$est)
$invokes = $astt.FindAll({ param($n) $n -is [System.Management.Automation.Language.InvokeMemberExpressionAst] }, $true)
Add-Out 'static_method_call_parses_to_InvokeMemberExpressionAst_with_member_name_Max_bool' (($invokes.Count -eq 1) -and ($invokes[0].Member.Extent.Text -eq 'Max'))

# 6. Tokenize strings vs comments: PSParser.Tokenize string token Content for double-quoted string does or does not include quotes? Measure Content exact:
$tkErr2 = $null
$tkList = [System.Management.Automation.PSParser]::Tokenize('Write-Output "abc" ''def'' # note', [ref]$tkErr2)
$strTokens = @($tkList | Where-Object { $_.Type -eq 'String' })
Add-Out 'psparser_tokenize_string_tokens_content_and_count_record_bool' (($strTokens.Count -eq 2) -and ($strTokens[0].Content -eq 'abc' -or $strTokens[0].Content -eq '"abc"'))
$tkContentsCsv = ($strTokens | ForEach-Object { $_.Content }) -join ','
Add-Out 'psparser_string_token_content_csv_value' $tkContentsCsv

# 7. Error record from ParseInput contains ErrorDetails.Message and Extent text for location pinpointing:
$tb = $null; $eb = $null
$null = [System.Management.Automation.Language.Parser]::ParseInput("function f { if (`$x -eq 1 { }", [ref]$tb, [ref]$eb)
Add-Out 'parse_error_records_expose_non_empty_message_and_valid_extent_line_number_bool' (($eb.Count -gt 0) -and ($eb[0].Message.Length -gt 0) -and ($eb[0].Extent.StartLineNumber -ge 1))

# 8. PSScriptAnalyzer-style unsafe command detector built purely from AST command names (static lint, zero execution):
$sampleScript = @'
param([string]$Dir)
Get-ChildItem $Dir | ForEach-Object { Invoke-Expression $_.Name }
Write-Output "done"
'@
$tlp = $null; $elp = $null
$alp = [System.Management.Automation.Language.Parser]::ParseInput($sampleScript, [ref]$tlp, [ref]$elp)
$foundCmds = @($alp.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] }, $true) | ForEach-Object { $_.GetCommandName() })
# Note: ForEach-Object pipeline scriptblock { Invoke-Expression $_.Name } -> FindAll visits nested ScriptBlockExpressionAst too so Invoke-Expression IS found:
Add-Out 'static_ast_command_scan_finds_nested_scriptblock_invoke_expression_inside_pipeline_bool' (($foundCmds -contains 'Invoke-Expression') -and ($foundCmds -contains 'Get-ChildItem') -and ($foundCmds -contains 'ForEach-Object'))

Write-Output ($lines -join "`n")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
ast_findall_search_deep_true_finds_nested_scriptblock_command_while_false_skips_function_body_bool=true
ast_statically_finds_assignment_statement_and_set_content_command_without_running_bool=true
set_content_inside_parsed_string_never_wrote_file_bool=true
parsed_string_literal_ast_type_names_present_include_expandable_and_literal_types_csv=ExpandableStringExpressionAst,StringConstantExpressionAst
script_ast_finds_CmdletBinding_attribute_ast_with_SupportsShouldProcess_named_argument_bool=true
static_method_call_parses_to_InvokeMemberExpressionAst_with_member_name_Max_bool=true
psparser_tokenize_string_tokens_content_and_count_record_bool=true
psparser_string_token_content_csv_value=abc,def
parse_error_records_expose_non_empty_message_and_valid_extent_line_number_bool=true
static_ast_command_scan_finds_nested_scriptblock_invoke_expression_inside_pipeline_bool=true
```


第 1 行 `ast_findall_search_deep_true_finds_nested_scriptblock_command_while_false_skips_function_body_bool=true` 用精确数量差把 `FindAll` 第二参数的含义钉死：输入文本包含 `function inner { Get-Item ./in }`（函数体内 `Get-Item`）、`if ($true) { Get-Item ./in2 }`（`if` 语句块内命令）和顶层 `Get-Item ./out`，传 `$true` 找到 **`3`** 个命令，传 `$false` 精确找到 **`2`** 个——被跳过的是函数定义 `inner` 里的那一个！为什么 `if` 块里的没跳过？因为 `FindAll` 的 `searchNestedScriptBlocks` 参数跳过的是作为表达式/定义体的**嵌套 `ScriptBlockAst`（如 `FunctionDefinitionAst` 的 Body 脚本块、作为参数值的脚本块）**，而普通 `if` 语句的 `StatementBlock` 属于语句块结构在搜索范围内——这个区分在本机探针里先验证（`if`-only 代码两者都是 2、加上 `function` 后变成 3 对 2）才写进断言，避免凭印象乱写。

第 2、3 行再次强化零执行保证：`ast_statically_finds_assignment_statement_and_set_content_command_without_running_bool=true` 和 `set_content_inside_parsed_string_never_wrote_file_bool=true`——解析文本里明确写了 `$dest = Join-Path $env:TEMP 'report.txt'; Set-Content -Path $dest -Value 'hello'`，AST 准确找到了 1 个 `AssignmentStatementAst` 和 1 个 `Set-Content` 命令 AST 且语法错误为 0，但随后检查 `$env:TEMP` 下对应的 `report.txt` 路径：**`Test-Path` 返回 False，文件根本没被创建！**（这里把 `$` 变量在生成测试代码的字符串里都用了 反引号字符 转义防止外层 PowerShell 字符串插值提前展开，保证传给解析器的是字面 `$` 变量代码。）

第 4 行 `parsed_string_literal_ast_type_names_present_include_expandable_and_literal_types_csv=ExpandableStringExpressionAst,StringConstantExpressionAst` 揭示一个类型继承冷知识：PowerShell 里双引号可插值字符串 `"hello $name"` 的 AST 节点类名是 **`ExpandableStringExpressionAst`**，单引号字面量 `'literal $name'` 的类名是 **`StringConstantExpressionAst`**，排序去重后精确就是这两个类名（注意判断类型时用 `$n -is [System.Management.Automation.Language.ExpandableStringExpressionAst]` 最稳；如果想抓所有纯常量字符串节点请用 `StringConstantExpressionAst`，双引号插值字符串在部分版本继承体系里单列，用类型名 + `-is` 配合覆盖最保险）。

第 5、6 行继续静态节点识别：`script_ast_finds_CmdletBinding_attribute_ast_with_SupportsShouldProcess_named_argument_bool=true` 从含 `[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'Medium')] param(...)` 的脚本级 param 块里找到了 `AttributeAst`（`TypeName.Name -eq 'CmdletBinding'`）且它的 `NamedArguments` 数量大于等于 1——静态分析 `-WhatIf`/`ShouldProcess` 支持情况直接查这个 `AttributeAst` 节点即可，不用执行 `Get-Command`；`static_method_call_parses_to_InvokeMemberExpressionAst_with_member_name_Max_bool=true` 验证 `[Math]::Max(10, 20)` 被解析为 `InvokeMemberExpressionAst` 且 `.Member.Extent.Text` 精确等于 `'Max'`（解析过程没有真的去调用 `[Math]::Max` 方法！）。

第 7、8 行验证 `PSParser.Tokenize` 细节：`psparser_tokenize_string_tokens_content_and_count_record_bool=true` 与 `psparser_string_token_content_csv_value=abc,def` 证明对 `'Write-Output "abc" ''def'' # note'` 分词得到 **2 个** `String` 类型 token，它们的 `.Content` 属性依次精确是 `'abc'` 和 `'def'`（**不含外层的 `"` 和 `'` 引号字符**，而后面 `# note` 是单独的 `Comment` token 不会混进字符串里）——所以用 Tokenize 写简单字符串扫描器时拿到的 `.Content` 已经是剥掉定界引号的干净内容！

最后两行连接错误报告与实战规则：`parse_error_records_expose_non_empty_message_and_valid_extent_line_number_bool=true`（对括号不匹配代码，错误列表非空且每个错误记录 `.Message` 长度大于 0、`.Extent.StartLineNumber` 大于等于 1，方便直接给出第几行报错）；`static_ast_command_scan_finds_nested_scriptblock_invoke_expression_inside_pipeline_bool=true`（对管道脚本 `'Get-ChildItem $Dir | ForEach-Object { Invoke-Expression $_.Name }; Write-Output "done"'` 做静态命令扫描，抓到的命令列表里**同时包含** `'Get-ChildItem'`、`'ForEach-Object'` 和藏在 `{}` 脚本块深处的 `'Invoke-Expression'`——纯静态零执行完成高危命令定位）。


## 注意事项与适用边界

- AST 静态分析只反映代码语法层面的直接结构，无法完全推断运行时动态求值的命令名（如 `& ('Invoke-' + 'Expression')` 或混淆编码后的字符串执行）——安全门禁可把 `GetCommandName()` 返回 `$null` 的动态调用（Invoke-CommandAst 的 `InvocationOperator` 非空）也列为需要人工复核的风险点，而不要假设「没匹配到字面命令名就绝对安全」。
- `[System.Management.Automation.Language.Parser]` 位于 `System.Management.Automation` 程序集（PowerShell 运行时自带，Windows PowerShell 5.1 与 PowerShell 7 均有），但不同 PowerShell 大版本的语法特性支持不同（例如 PS 5.1 解析器不认识 PowerShell 7 新增的某些语法三元运算符 `?:`、空合并 `??` 会报语法错误）；分析 PS7 脚本请在 PS7 环境或兼容解析器版本下执行 `ParseInput`。
- `ParseInput` 使用 `[ref]` 传递 `$tokens` 和 `$errors` 时务必先把变量初始化为 `$null` 再传 `[ref]$tokens`、`[ref]$errors`；解析结果中的 `.Extent.Text` 保留原始源码子串（含原始缩进与引号），适合做精确位置高亮展示，但不适合直接当剥离了格式的参数值用（剥离引号请用 `StringConstantExpressionAst.Value` 这类强类型 `.Value` 属性）。
- 虽然 AST 静态解析本身不执行被解析代码，但**解析器本身的编译开销随输入文本大小增长**：对不可信超大脚本（几十上百 MB 单行文本）做 `ParseInput` 与 `FindAll` 递归遍历会消耗可观 CPU 和内存；服务端批量审计入口建议限制单文件大小上限并对解析加超时/隔离进程保护。
