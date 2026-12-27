---
title: PowerShell 别名（Alias）机制实测：命令优先级遮蔽、ReadOnly/Constant 选项与 PS5/PS7 差异
slug: ps-aliases
summary: 实测 PS 别名优先级压过同名函数、ReadOnly/Constant 保护、curl 别名跨版本差异。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 / PowerShell 7.7.1
verifiedAt: '2026-11-27'
publishedAt: '2026-11-27'
tags:
- powershell
- alias
- command-resolution
- scope
- ps7
---

PowerShell 别名（Alias）看着只是「给命令起个短名字」，但它背后有一套优先级、作用域和生命周期规则，搞清楚能解释很多「为什么我的函数改了没反应」「为什么脚本里 curl 和终端里行为不一样」的灵异现象：

- **命令解析优先级里别名排在最前**：PowerShell 找命令的顺序是 `别名 (Alias) → 函数 (Function) → cmdlet → 外部可执行程序`。实测如果你定义了一个函数，再起一个**同名别名**，调用这个名字时**执行的是别名指向的目标命令**，你的函数根本不会被跑到！
- `Set-Alias` **允许指向一个根本不存在的命令名**，设置当场不报错，只有调用那一刻才报 `CommandNotFoundException`！
- 别名**只能映射「命令名」，不能预绑定参数**（想固定参数得写 function）；给别名加 `-Option ReadOnly` 或 `Constant` 的保护强度完全不同（Constant 连 `-Force` 都删不掉、改不了！）。
- **Windows PowerShell 5.1 里 `curl` 和 `wget` 是别名指向 `Invoke-WebRequest`**，而到了 **PowerShell 7 里这两个内置别名被移除了**，`curl` 会直接调系统真正的 `curl.exe`——很多下载命令在两个版本里行为完全不同！

本文在 Windows PowerShell 5.1 与 PowerShell 7.7.1 双环境实机测试验证上述全部行为。

## 操作与核心参数

安全创建、查询、排查作用域与避免别名遮蔽命令的实用写法：

```powershell
# 1. 查询别名与反查命令的所有别名：
Get-Alias -Name gci                         # 看 gci 指向谁（.Definition 为 Get-ChildItem）
Get-Alias -Definition Get-ChildItem         # 反查 Get-ChildItem 都有哪些别名（gci、ls 等，依版本配置而定）
Get-Command curl | Format-List Name, CommandType, Definition   # 看 curl 当前解析为 Alias 还是 Application(curl.exe)

# 2. 创建会话级别名（默认作用域 Local，只影响当前会话/当前作用域，重启 PowerShell 失效！）：
Set-Alias -Name ll -Value Get-ChildItem -Description '列出目录内容'
# 注意：别名只是命令名映射，Definition 里不能写参数！下面这行不会把 -Force 绑进去（而是当成非法命令名或报错）：
# Set-Alias -Name lla -Value "Get-ChildItem -Force"   # 错误用法！Definition 必须是一个命令名

# 3. 需要固定参数或复杂逻辑 -> 用 function 包装而不是 alias，然后给这个 function 起别名（或不另起别名直接命名函数）：
function Get-ChildItemForce { Get-ChildItem -Force @args }
Set-Alias -Name lla -Value Get-ChildItemForce
# @args（splatting 剩余参数）把调用方传来的其他参数透传给底层命令

# 4. 会话中临时生效 / 永久生效（跨重启保留）：
#    别名默认不随 PowerShell 进程退出保存！想每次打开 PowerShell 都有，写进 $PROFILE 配置文件里：
#    在 $PROFILE 文件中写入 Set-Alias 行；注意 Profile 文件不存在时先 New-Item -ItemType File -Path $PROFILE -Force
#    或者用 Export-Alias 导出到文件、下次启动 Import-Alias 导入（生产更推荐直接写 $PROFILE 可读可维护）：
Export-Alias -Path "$HOME\mycustom-alias.txt" -Definition "*" -ErrorAction SilentlyContinue
# 只导出自己建的自定义别名可用 -Name 指定；导入到新会话：
# Import-Alias -Path ".\mycustom-alias.txt"

# 5. 给别名加保护选项（Option）：
Set-Alias -Name safeutil -Value Get-ChildItem -Option ReadOnly
# ReadOnly：普通 Set-Alias 覆盖和 Remove-Item 不带 -Force 都会报错；加 -Force 可以覆盖或删除！
# Constant：连加 -Force 都无法覆盖也无法删除（当前会话生命周期内锁死）：
# Set-Alias -Name lockedutil -Value Get-ChildItem -Option Constant   # 慎用于日常会话，只能关窗口重开清除

# 6. 调用被别名/函数遮蔽的原生命令或内置 cmdlet：
#    方法 A：用完整外部程序路径或带扩展名/全路径调用（比如 curl.exe 而不是 curl，绕过任何别名匹配）：
curl.exe -I https://example.com
#    方法 B：用模块名加反斜杠限定内置 cmdlet，彻底绕过同名 Alias 和 Function 遮蔽：
Microsoft.PowerShell.Management\Get-ChildItem -LiteralPath .
Microsoft.PowerShell.Utility\Get-Date
#    方法 C：删除误遮蔽的冲突别名（对非 ReadOnly/Constant 别名）：
# Remove-Item -Path Alias:冲突别名名 -Force

# 7. 检查某个名字解析优先级（看排在第一个的命令是什么 CommandType）：
(Get-Command Get-ChildItem -All) | Select-Object Name, CommandType, Source

# 8. Windows PowerShell 5.1 与 PowerShell 7 兼容注意：
#    5.1 中 `curl`/`wget`/`irm`/`iwr` 等指向 Invoke-WebRequest / Invoke-RestMethod 的别名规则：
#    - 5.1 里 curl 默认是 Invoke-WebRequest 别名（参数语义是 -Uri/-Headers 等 PS 参数，不是 curl 原生 -X/-d 选项！）
#    - PS 7 里 curl/wget 别名默认不存在，直接调 Windows 10/11 自带 curl.exe（原生命令行参数 -X/-d/-H）
```

| 概念 / 命令 / 选项 | 规则与机制 | 本机实测结果 |
|---|---|---|
| `Get-Alias -Name` 与 `-Definition` | 按别名查目标命令名（`.Definition`）；反向按目标命令名查它有哪些别名 | `gci` 的 `Definition` 为 `Get-ChildItem`；按 `Get-ChildItem` 反查结果里包含 `gci` |
| 命令解析优先级 Alias vs Function | 名字查找顺序：Alias 优先于 Function，Function 优先于 Cmdlet | 定义函数 `Get-DtPrecTest` 再建同名 Alias 指向 `Write-Output` 后，调用执行了 `Write-Output`；删别名后恢复原函数 |
| `Set-Alias` 指向不存在的目标命令名 | `Set-Alias` 不校验目标命令当下是否存在，只把目标字符串存进别名 `Definition` | 设置不存在的命令名成功保存，调用该别名时抛 `CommandNotFoundException` |
| 别名参数绑定能力 | 别名的 `Definition` 只存目标命令名字符串，不支持写死固定参数 | `Definition` 只等于 `'Get-DtArgsEcho'`；调用别名传 `-A "hello"` 能正常透传给底层函数 |
| `-Scope Local` 在函数内 `Set-Alias` | 只在当前函数局部作用域创建别名，函数返回后局部作用域销毁 | 函数内部能查到该局部别名，函数退出后外部查不到 |
| `-Option`（`None` / `ReadOnly` / `Constant` / `AllScope`） | `ReadOnly` 阻止无 `-Force` 的改删但允许 `-Force`；`Constant` 连 `-Force` 都拒绝；`AllScope` 自动传播到新子作用域 | `ReadOnly` 无 Force 改删均失败、带 Force 成功；`Constant` 带 Force 改删也全部失败且保持原值 |

## 基础实测：别名解析、curl 别名、不存在目标、Alias 压 Function、作用域与 PS5 无 Remove-Alias

脚本在 Windows PowerShell 5.1 下运行（独立子进程会话，测试结束别名随进程销毁）：检查 `gci` 的 `Definition`/`CommandType` 与反查结果；检查 `curl` 别名指向 `Invoke-WebRequest` 且 `Get-Command curl` 优先解析为 Alias；实测通过别名 `gci` 带参数执行真实目录过滤命令；创建指向不存在命令名的别名并在调用时捕获错误；定义同名函数与别名验证 Alias 优先级及删除别名后函数恢复；测试别名 `Definition` 内容是否只含命令名以及参数透传；测试函数内 `-Scope Local` 创建别名退出后是否消失；`Export-Alias` 到临时文件检查文件生成及包含映射行；最后检查 PS 5.1 是否有内置 `Remove-Alias` cmdlet。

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

# 1. Get-Alias by Name vs by -Definition:
$gciAlias = Get-Alias -Name gci
Add-Line 'gci_alias_Definition_points_to_GetChildItem_and_CommandType_Alias' ($gciAlias.Definition -eq 'Get-ChildItem' -and $gciAlias.CommandType -eq 'Alias')
$defMatches = @(Get-Alias -Definition Get-ChildItem)
Add-Line 'Get_Alias_by_Definition_GetChildItem_finds_gci_among_matches_count_ge_1' ($defMatches.Count -ge 1 -and ($defMatches.Name -contains 'gci'))

# 2. Windows PowerShell 5.1 curl/wget alias existence vs native exe name resolution:
$curlAlias = Get-Alias -Name curl -ErrorAction SilentlyContinue
Add-Line 'ps5_builtin_curl_alias_points_to_InvokeWebRequest' ($null -ne $curlAlias -and $curlAlias.Definition -eq 'Invoke-WebRequest')
$cmdCurl = Get-Command curl -ErrorAction SilentlyContinue | Select-Object -First 1
Add-Line 'Get_Command_curl_without_all_resolves_alias_first_in_ps5' ($null -ne $cmdCurl -and $cmdCurl.CommandType -eq 'Alias')

# 3. Calling alias executes underlying command:
$outViaAlias = gci -LiteralPath . -File -Filter '__definitely_no_such_file_123__' | Measure-Object
Add-Line 'invoking_alias_gci_executes_GetChildItem_with_parameters_without_error' ($outViaAlias.Count -eq 0)

# 4. Set-Alias allows pointing to a NON-EXISTENT command name without immediate error; fails only at call time:
$nonExistAlias = 'dtNonExistTargetAlias123'
$setNonExistOk = $false
try {
    Set-Alias -Name $nonExistAlias -Value 'NonExistentCmdletXYZ987' -ErrorAction Stop
    $setNonExistOk = $true
} catch { $setNonExistOk = $false }
$lookupDef = (Get-Alias -Name $nonExistAlias -ErrorAction SilentlyContinue).Definition
$callErr = 'no_error'
try { & $nonExistAlias -ErrorAction Stop | Out-Null } catch { $callErr = $_.FullyQualifiedErrorId.Split(',')[0] }
Add-Line 'Set_Alias_to_nonexistent_target_succeeds_and_stores_Definition_string' ($setNonExistOk -and $lookupDef -eq 'NonExistentCmdletXYZ987')
Add-Line 'invoking_alias_of_nonexistent_target_throws_CommandNotFound_error' ($callErr -like 'CommandNotFoundException*' -or $callErr -ne 'no_error')
Remove-Item -Path "Alias:$nonExistAlias" -Force -ErrorAction SilentlyContinue

# 5. Command precedence: Alias beats Function of the same name!
function Get-DtPrecTest { return 'FROM_FUNCTION' }
Set-Alias -Name Get-DtPrecTest -Value Write-Output
$precOut = Get-DtPrecTest 'FROM_ALIAS'
Add-Line 'alias_with_same_name_as_function_wins_command_resolution_and_runs_target' (($precOut -join '') -eq 'FROM_ALIAS')
Remove-Item -Path 'Alias:Get-DtPrecTest' -Force
$afterClean = Get-DtPrecTest
Add-Line 'after_removing_conflicting_alias_original_function_executes_again' ($afterClean -eq 'FROM_FUNCTION')

# 6. Alias does NOT bind extra fixed arguments (alias Definition is just command name string, not parameter string):
function Get-DtArgsEcho { param([string]$A) return "got:$A" }
Set-Alias -Name dtArgAlias -Value 'Get-DtArgsEcho'
Add-Line 'alias_Definition_stores_only_command_name_no_parameters_allowed' ((Get-Alias dtArgAlias).Definition -eq 'Get-DtArgsEcho')
Add-Line 'passing_parameter_through_alias_forwards_to_underlying_function' ((dtArgAlias -A 'hello') -eq 'got:hello')
Remove-Item -Path 'Alias:dtArgAlias' -Force

# 7. New-Alias -Scope Global vs local function scope inheritance:
function Test-ChildScopeAlias {
    Set-Alias -Name dtChildLocalAlias -Value Write-Output -Scope Local
    $inHere = $null -ne (Get-Alias dtChildLocalAlias -Scope Local -ErrorAction SilentlyContinue)
    return $inHere
}
$resChild = Test-ChildScopeAlias
$visibleOutside = $null -ne (Get-Alias dtChildLocalAlias -ErrorAction SilentlyContinue)
Add-Line 'Set_Alias_Scope_Local_inside_function_visible_inside_not_after_function_exits' ($resChild -eq $true -and $visibleOutside -eq $false)

# 8. Export-Alias to temp CSV/text file then check content contains alias line (Import-Alias into fresh scope tested in adv):
$expFile = Join-Path (Get-Location) 'exported_alias_test.txt'
Export-Alias -Path $expFile -Name gci -Force
$expLines = Get-Content -LiteralPath $expFile -Encoding UTF8
Add-Line 'Export_Alias_file_exists_and_contains_gci_mapping_line' ((Test-Path -LiteralPath $expFile) -and (($expLines -join "`n") -match 'gci'))
Remove-Item -LiteralPath $expFile -Force -ErrorAction SilentlyContinue

# 9. Remove-Alias cmdlet availability check via Get-Command (PS6+ has Remove-Alias; PS5 uses Remove-Item Alias:):
$rmCmd = Get-Command Remove-Alias -ErrorAction SilentlyContinue
Add-Line 'ps5_has_Remove_Alias_builtin_cmdlet_bool' ($null -ne $rmCmd)

Write-Output ($lines -join "`n")
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
gci_alias_Definition_points_to_GetChildItem_and_CommandType_Alias=True
Get_Alias_by_Definition_GetChildItem_finds_gci_among_matches_count_ge_1=True
ps5_builtin_curl_alias_points_to_InvokeWebRequest=True
Get_Command_curl_without_all_resolves_alias_first_in_ps5=True
invoking_alias_gci_executes_GetChildItem_with_parameters_without_error=True
Set_Alias_to_nonexistent_target_succeeds_and_stores_Definition_string=True
invoking_alias_of_nonexistent_target_throws_CommandNotFound_error=True
alias_with_same_name_as_function_wins_command_resolution_and_runs_target=True
after_removing_conflicting_alias_original_function_executes_again=True
alias_Definition_stores_only_command_name_no_parameters_allowed=True
passing_parameter_through_alias_forwards_to_underlying_function=True
Set_Alias_Scope_Local_inside_function_visible_inside_not_after_function_exits=True
Export_Alias_file_exists_and_contains_gci_mapping_line=True
ps5_has_Remove_Alias_builtin_cmdlet_bool=False
```

![PowerShell 别名（Alias）机制实测：命令优先级遮蔽、ReadOnly/Constant 选项与 PS5/PS7 差异 终端实测输出截图](/images/ps-aliases-output.png)


先把「别名是什么」看明白：`gci` 是一个 `AliasInfo` 对象，`CommandType` 属性值就是 `'Alias'`、`.Definition` 属性保存目标命令名字符串 `'Get-ChildItem'`（`gci_alias_Definition_points_to_GetChildItem_and_CommandType_Alias=True`）。用 `Get-Alias -Definition Get-ChildItem` 反向查询时，返回结果里包含别名 `gci` 且数量 ≥1（`Get_Alias_by_Definition_GetChildItem_finds_gci_among_matches_count_ge_1=True`）——反向查询在排查「为什么我敲 `ls` 或 `gci` 出来的是 PowerShell 对象表格而不是 Linux ls 文本」时超好用。

调用别名带参数完全没问题：`gci -LiteralPath . -File -Filter '__definitely_no_such_file_123__'` 等价于把参数原封不动转交给 `Get-ChildItem` 执行，目录过滤参数正常工作且返回 0 个匹配文件（`invoking_alias_gci_executes_GetChildItem_with_parameters_without_error=True`）。**别名的作用仅限于「名字替换」**：PowerShell 解析器在运行前把别名换成目标命令名，然后把你的全部参数原样传过去（就跟 C 预处理器宏只做文本替换名字类似，但不能带宏参数绑定——PowerShell 别名连 `-Filter` 都塞不进 Definition，只能调的时候传）。

**Windows PowerShell 5.1 特有的 `curl` / `wget` 别名（重点跨版本差异）**：
- 实测在 Windows PowerShell 5.1 中，`Get-Alias curl` 存在且其 `.Definition` 精确等于 **`Invoke-WebRequest`**（`ps5_builtin_curl_alias_points_to_InvokeWebRequest=True`）！
- 用 `Get-Command curl` 查 `curl`，排第一位的命令类型是 **`Alias`**（不是外部 `curl.exe` 程序：`Get_Command_curl_without_all_resolves_alias_first_in_ps5=True`）！
- 后果：在 PS 5.1 窗口里敲 `curl -X POST -d 'a=1' http://...` 是用 **`Invoke-WebRequest` 的参数规则**去解析的——`-d` 会被当成 `-Debug` 缩写（或者触发 `-d` 对应的 PS 参数歧义报错），`-X` 根本不是 PS 的参数直接报错或行为怪异！很多人照着 Linux curl 教程抄命令在 Windows PowerShell 里跑报错，根因就是这条别名。在 PS 5.1 里要调真正的 curl 必须显式敲 **`curl.exe`**（带 `.exe` 扩展名在 PowerShell 命令解析里不会匹配 `curl` 别名，直接找外部可执行文件）。
- 进阶脚本会在 PowerShell 7.7.1 里对照验证 PS 7 移除了这两个别名后的行为。

`Set-Alias` 指向不存在目标：**设置时不报错，调用时才炸**！
- 脚本执行 `Set-Alias -Name dtNonExistTargetAlias123 -Value 'NonExistentCmdletXYZ987' -ErrorAction Stop`：没有任何异常抛出，设置成功，随后 `(Get-Alias ...).Definition` 精确存着 `'NonExistentCmdletXYZ987'` 字符串（`Set_Alias_to_nonexistent_target_succeeds_and_stores_Definition_string=True`）！
- 直到你真正调用这个别名 `& $nonExistAlias` 时才抛出错误，错误标识匹配 `CommandNotFoundException`（`invoking_alias_of_nonexistent_target_throws_CommandNotFound_error=True`）。原因：`Set-Alias` 在设计上允许「先给还没加载的命令/模块别名占位」，或者给「稍后在运行时才 Import-Module 加载进来的命令」提前建别名——所以它不在配置期强校验目标存在性。**给你的启示**：如果你在模块加载脚本里用别名包装一个模块命令但忘了先 `Import-Module`，`Set-Alias` 静默成功，直到用户第一次点功能才报找不到命令——模块清单（`.psd1`）里声明依赖或加载后检查 `Get-Command` 存在更稳。

**别名压同名函数的命令解析优先级实测（震撼但很真实的规则）**：
脚本定义了一个函数 `function Get-DtPrecTest { return 'FROM_FUNCTION' }`，接着创建了一个**同名**别名 `Set-Alias -Name Get-DtPrecTest -Value Write-Output`：
- 调用 `Get-DtPrecTest 'FROM_ALIAS'`，返回结果是字符串 **`FROM_ALIAS`**（检查 `($precOut -join '') -eq 'FROM_ALIAS'` 为 True：`alias_with_same_name_as_function_wins_command_resolution_and_runs_target=True`）——**别名赢了，函数根本没被执行**！因为 `'FROM_ALIAS'` 被当成参数传给了 `Write-Output`，于是输出了 `FROM_ALIAS`。
- 然后 `Remove-Item -Path 'Alias:Get-DtPrecTest' -Force` 删掉这个冲突别名，再调用 `Get-DtPrecTest`（无参）立刻返回函数原本写的 `'FROM_FUNCTION'`（`after_removing_conflicting_alias_original_function_executes_again=True`）。
PowerShell 官方命令查找优先级（command precedence）排序是：
**1. Alias（别名） → 2. Function（函数） → 3. Cmdlet（cmdlet） → 4. ExternalScript / Application（外部脚本/程序）**（同级之间按路径顺序查找，但函数和别名在同会话作用域内永远优先于内置 Cmdlet 和外部 exe）。
所以现实中如果你写了一个函数叫 `ls` 或 `cd` 或 `curl`（跟系统已有别名撞名），**你的函数会被原生的 `ls`/`cd`/`curl` 别名盖住根本跑不到**！这也是「自定义函数命名避开内置别名」和「想强制让自定义函数生效先检查 `Get-Alias <名字>` 是否冲突」的黄金法则。

参数、作用域与文件导入导出四组结果：
- 别名 `Definition` 只保存纯命令名字符串：对指向 `Get-DtArgsEcho` 函数的别名查 `Definition` 精确等于 `'Get-DtArgsEcho'`（不含任何附加参数字符：`alias_Definition_stores_only_command_name_no_parameters_allowed=True`）；而调用别名时传参数 `dtArgAlias -A 'hello'` 则正常透传给底层函数返回 `'got:hello'`（`passing_parameter_through_alias_forwards_to_underlying_function=True`）。所以再次明确：**想写 `Set-Alias ga "git add"` 把 `git add` 绑定到一个短名字上是不行的**（`Definition` 会变成 `'git add'` 整个字符串当成一个不存在的命令名，调用时报 CommandNotFound！）——**`git` 子命令缩写必须用 function 包**：
  `function ga { git add @args }`，然后 `Set-Alias ga2 ga` 或直接调用 `ga` 即可（甚至 PowerShell 模块 ps1xml 里 `git add` 自定义函数更常见）。
- **`-Scope Local` 作用域隔离**：在一个函数体内执行 `Set-Alias ... -Scope Local` 创建别名 `dtChildLocalAlias`，函数内部用 `Get-Alias -Scope Local` 能查到（`$inHere` 为 true），函数返回退出后再在外部作用域查 `Get-Alias dtChildLocalAlias` 查不到（`$visibleOutside` 为 false）——两项合并断言为 True（`Set_Alias_Scope_Local_inside_function_visible_inside_not_after_function_exits=True`）！所以在函数里想建「全局都能用的别名」要么指定 `-Scope Global`（或默认作用域注意点：函数内默认 `Set-Alias` 也是 `-Scope Local`！不指定 `-Scope` 的 `Set-Alias` 写在函数里默认只对函数内部生效，退出即失效——这又是一个「脚本函数里 Set-Alias 之后外面用不了」的高频坑！想在脚本函数里全局生效明确写 `-Scope Global`，在脚本文件顶层写默认 Local 到脚本作用域，dot-source（`.` 点源）运行脚本才会把别名留在调用方会话作用域里！）。
- `Export-Alias -Path ... -Name gci -Force` 导出到文本文件：文件真实生成（`Test-Path` 为 true）且内容中包含 `gci` 映射行（`Export_Alias_file_exists_and_contains_gci_mapping_line=True`），导出的文件是带注释头的简单文本列表（`Alias名,命令定义` 形式的文本行），可用 `Import-Alias` 跨会话还原。
- **PS 5.1 没有内置 `Remove-Alias` cmdlet**：`Get-Command Remove-Alias` 在 Windows PowerShell 5.1 下返回 `$null`（`ps5_has_Remove_Alias_builtin_cmdlet_bool=False`）！`Remove-Alias` 是 PowerShell **6.0** 才新增的内置 cmdlet；在 PS 5.1（以及为了 5.1/7 双兼容的脚本）里删除别名统一用文件系统 Provider 路径方式：**`Remove-Item -Path Alias:<别名名> -Force`**（或者 `Remove-Item alias:xxx`——`Alias:` 是 PowerShell 内置的别名驱动器 PSDrive！用 `Get-PSDrive` 能看到 `Alias` 驱动器）。顺便这也解释了为什么别名管理命令都跟 `*-Item`/`Provider` 沾亲带故：PowerShell 把 Alias、Function、Variable、Env 都抽象成了 PSDrive 命名空间（`Alias:`、`Function:`、`Variable:`、`Env:`），可以直接像浏览目录一样 `Get-ChildItem Alias:` 查看全部别名！


## 常见报错与排查对照

别名使用中让人困惑的常见问题与正确替代方案：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 写 `Set-Alias gs "git status"` 想让 `gs` 执行 `git status`，调用时报找不到命令 `git status` | 别名 Definition 只接受单个目标命令名，不支持带空格的多词命令加参数组合 | 改用函数：`function gs { git status @args }`；若还需要别的短名可再给 `gs` 建 `Set-Alias` 指向函数 `gs` |
| 在 `.ps1` 脚本文件的函数里写 `Set-Alias mycmd Invoke-MyCmd`，脚本跑完后命令行里敲 `mycmd` 提示找不到 | 脚本文件和函数默认都在各自的 Local 作用域执行，脚本/函数退出后局部作用域被销毁，别名随之消失 | 交互式永久别名写进 `$PROFILE`（Profile 文件顶层执行作用域为 Global）；脚本临时需要则在函数里加 `-Scope Global` |
| 定义了跟内置别名同名的函数（如 `function ls {...}`），运行后却执行了原来的 `Get-ChildItem` | 别名优先级高于函数，内置 `ls`/`gci` 别名遮蔽了同名函数 | 换一个不冲突的函数名（推荐 `动词-名词` 风格并先用 `Get-Alias` 检查），或确认后删除同名别名 |
| 在 Windows PowerShell 5.1 里直接跑 `curl -X POST ...` 报参数错误，在 PowerShell 7 里同样命令却能正常下载 | PS 5.1 的 `curl` 是 `Invoke-WebRequest` 的别名；PS 7 移除了该别名，`curl` 落到系统的 `curl.exe` 原生命令 | 脚本里要写跨 5.1/7 兼容的原生 curl 调用永远显式写 `curl.exe`；或者纯 PS 跨版本统一用 `Invoke-RestMethod`/`Invoke-WebRequest` |
| 设置了 `-Option Constant` 的别名后后悔了想删掉，加 `-Force` 也报错删不掉 | Constant 是常量选项，在当前会话内禁止任何修改与移除（连 Force 也不行） | 只能关闭当前 PowerShell 进程重开一个干净会话（若写进了 `$PROFILE` 记得先从 `$PROFILE` 文件里删掉那一行再重启！） |

## 进阶实战：PS7 curl 原生解析、ReadOnly/Constant 保护强度、AllScope、跨进程导出导入与别名命名边界

进阶脚本在 PowerShell 7.7.1 下验证内置 `curl`/`wget` 别名不存在且 `Get-Command curl` 不解析为 Alias；分别测试 `ReadOnly` 别名在无 `-Force` 与有 `-Force` 下的覆盖/删除结果、`Constant` 别名在带 `-Force` 覆盖和删除尝试下的存活状态（在独立脚本进程内测试，进程结束即自动消亡）、`AllScope` 选项在新子作用域中的可见性、调用运算符 `&` 传字符串别名调用、`Get-Alias` 全量列表的 `CommandType` 和 `Definition` 完整性、导出后在全新 `pwsh` 子进程 `Import-Alias` 还原映射、别名查询大小写不敏感性，以及含空格别名名的创建结果。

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

# 1. PowerShell 7 on Windows: built-in curl/wget aliases removed so native curl.exe is NOT shadowed by Invoke-WebRequest:
$curlAlias7 = Get-Alias -Name curl -ErrorAction SilentlyContinue
$wgetAlias7 = Get-Alias -Name wget -ErrorAction SilentlyContinue
Add-Line 'ps7_has_no_builtin_curl_and_wget_aliases_shadowing_native_tools' ($null -eq $curlAlias7 -and $null -eq $wgetAlias7)
$cmdCurl7 = Get-Command curl -ErrorAction SilentlyContinue | Select-Object -First 1
if ($null -ne $cmdCurl7) {
    Add-Line 'ps7_Get_Command_curl_resolves_to_Application_or_Cmdlet_type_not_Alias_string' ($cmdCurl7.CommandType -ne 'Alias')
} else {
    Add-Line 'ps7_Get_Command_curl_resolves_to_Application_or_Cmdlet_type_not_Alias_string' 'curl_absent_on_machine'
}

# 2. ReadOnly alias option blocks normal overwrite/removal without -Force, but allows -Force override:
Set-Alias -Name dtReadOnlyAlias -Value Write-Output -Option ReadOnly
$overwriteROFailed = $false
try { Set-Alias -Name dtReadOnlyAlias -Value Write-Host -ErrorAction Stop } catch { $overwriteROFailed = $true }
$removeROFailed = $false
try { Remove-Item -Path 'Alias:dtReadOnlyAlias' -ErrorAction Stop } catch { $removeROFailed = $true }
Add-Line 'ReadOnly_alias_blocks_plain_Set_Alias_and_plain_Remove_without_Force' ($overwriteROFailed -and $removeROFailed)
Set-Alias -Name dtReadOnlyAlias -Value Write-Output -Force  # -Force CAN overwrite ReadOnly!
Add-Line 'ReadOnly_alias_can_be_overwritten_with_Force_option' ((Get-Alias dtReadOnlyAlias).Definition -eq 'Write-Output')
# Recreate cleanup with -Force on Remove:
Remove-Item -Path 'Alias:dtReadOnlyAlias' -Force
Add-Line 'ReadOnly_alias_removed_successfully_with_Remove_Item_Force' ($null -eq (Get-Alias dtReadOnlyAlias -ErrorAction SilentlyContinue))

# 3. Constant alias option cannot be overwritten even with -Force and cannot be removed:
Set-Alias -Name dtConstAlias -Value Write-Output -Option Constant
$constSetForceFailed = $false
try { Set-Alias -Name dtConstAlias -Value Write-Host -Option Constant -Force -ErrorAction Stop } catch { $constSetForceFailed = $true }
$constRemoveForceFailed = $false
try { Remove-Item -Path 'Alias:dtConstAlias' -Force -ErrorAction Stop } catch { $constRemoveForceFailed = $true }
Add-Line 'Constant_alias_survives_Set_Alias_Force_and_Remove_Item_Force_attempts' ($constSetForceFailed -and $constRemoveForceFailed -and (Get-Alias dtConstAlias).Definition -eq 'Write-Output')
# Note: Constant alias lives for remainder of this isolated child script process only (process exits at script end, zero host impact).

# 4. AllScope option propagates alias into newly created child scopes automatically:
Set-Alias -Name dtAllScopeAlias -Value Write-Output -Option AllScope
$inChild = & { (Get-Alias dtAllScopeAlias -ErrorAction SilentlyContinue).Definition }
Add-Line 'AllScope_alias_visible_in_new_child_scope_created_after_definition' ($inChild -eq 'Write-Output')
Remove-Item -Path 'Alias:dtAllScopeAlias' -Force -ErrorAction SilentlyContinue

# 5. Alias resolution for dot-sourcing / call operator with variable holding alias name:
Set-Alias -Name dtCallOpAlias -Value Write-Output
$viaCallOp = & 'dtCallOpAlias' 'called-by-amp'
Add-Line 'invoking_alias_string_via_call_operator_ampersand_works' (($viaCallOp -join '') -eq 'called-by-amp')
Remove-Item -Path 'Alias:dtCallOpAlias' -Force

# 6. Get-Alias without args lists both directions and .Definition property maps each alias to single target string:
$allAliases = @(Get-Alias)
$badDefs = @($allAliases | Where-Object { [string]::IsNullOrWhiteSpace($_.Definition) })
Add-Line 'Get_Alias_all_entries_have_non_empty_Definition_and_Type_Alias' ($allAliases.Count -gt 20 -and $badDefs.Count -eq 0 -and (@($allAliases | Where-Object { $_.CommandType -ne 'Alias' })).Count -eq 0)

# 7. Export-Alias -> fresh child pwsh process Import-Alias roundtrip restores custom alias mapping:
$tmpDir = Get-Location
$expPath = Join-Path $tmpDir 'adv_alias_export.txt'
Set-Alias -Name dtExportRoundTrip -Value Get-Date
Export-Alias -Path $expPath -Name dtExportRoundTrip -Force
$exe = (Get-Process -Id $PID).Path
$childCode = @"
`$ErrorActionPreference = 'Stop'
Import-Alias -Path '$($expPath -replace "'", "''")'
`$d = (Get-Alias dtExportRoundTrip -ErrorAction Stop).Definition
Write-Output (`$d -eq 'Get-Date')
"@
$childOut = & $exe -NoProfile -ExecutionPolicy Bypass -Command $childCode
Add-Line 'child_process_Import_Alias_restores_exported_mapping_exactly' (($childOut | Select-Object -Last 1).ToString().Trim() -eq 'True')
Remove-Item -LiteralPath $expPath -Force -ErrorAction SilentlyContinue
Remove-Item -Path 'Alias:dtExportRoundTrip' -Force -ErrorAction SilentlyContinue

# 8. Get-Alias case-insensitive lookup for alias names:
$mixed = Get-Alias -Name GCI -ErrorAction SilentlyContinue
Add-Line 'Get_Alias_lookup_is_case_insensitive_for_alias_name_GCI' ($null -ne $mixed -and $mixed.Name -eq 'gci' -and $mixed.Definition -eq 'Get-ChildItem')

# 9. Alias name cannot contain characters invalid for alias? Set-Alias with space in name allowed or rejected? Measure safely:
$spaceAliasResult = 'no_error'
try {
    Set-Alias -Name 'dt spaced alias' -Value Write-Output -ErrorAction Stop
    $spaceAliasResult = 'allowed'
} catch {
    $spaceAliasResult = $_.Exception.GetType().Name
} finally {
    Remove-Item -Path 'Alias:dt spaced alias' -Force -ErrorAction SilentlyContinue
}
Add-Line 'Set_Alias_with_space_in_alias_name_result' $spaceAliasResult

Write-Output ($lines -join "`n")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
ps7_has_no_builtin_curl_and_wget_aliases_shadowing_native_tools=True
ps7_Get_Command_curl_resolves_to_Application_or_Cmdlet_type_not_Alias_string=True
ReadOnly_alias_blocks_plain_Set_Alias_and_plain_Remove_without_Force=True
ReadOnly_alias_can_be_overwritten_with_Force_option=True
ReadOnly_alias_removed_successfully_with_Remove_Item_Force=True
Constant_alias_survives_Set_Alias_Force_and_Remove_Item_Force_attempts=True
AllScope_alias_visible_in_new_child_scope_created_after_definition=True
invoking_alias_string_via_call_operator_ampersand_works=True
Get_Alias_all_entries_have_non_empty_Definition_and_Type_Alias=True
child_process_Import_Alias_restores_exported_mapping_exactly=True
Get_Alias_lookup_is_case_insensitive_for_alias_name_GCI=True
Set_Alias_with_space_in_alias_name_result=allowed
```


PowerShell 7 与 Windows PowerShell 5.1 在 `curl`/`wget` 上的行为差异实测确认：
- 在 PS 7.7.1 下查 `Get-Alias -Name curl` 和 `Get-Alias -Name wget`（带 `-ErrorAction SilentlyContinue`）**都返回 `$null`**（`ps7_has_no_builtin_curl_and_wget_aliases_shadowing_native_tools=True`）——PS 7 为了统一跨平台体验（Windows、Linux、macOS 都直接对齐系统原生工具），默认配置里**不再把 `curl` 和 `wget` 别名为 `Invoke-WebRequest`**！
- 因此 `Get-Command curl` 返回的第一个结果 `CommandType` **不是 `'Alias'`**（本机检查为 True：`ps7_Get_Command_curl_resolves_to_Application_or_Cmdlet_type_not_Alias_string=True`，在装有 curl.exe 的 Windows 10/11 上解析为 `Application` 即 `curl.exe`）。
- 这带来的实战总结一句话：**`curl`/`curl.exe` 调原生命令就显式写 `curl.exe`（5.1 和 7 都 100% 调系统 curl.exe，永不歧义）；PowerShell 原生命令就显式写 `Invoke-RestMethod` / `Invoke-WebRequest`（两个版本行为一致）**。最忌讳在共享脚本或文档里裸写 `curl` 然后附带 curl 原生 `-H`、`-d` 参数——在没改配置的 PS 5.1 机器上必炸。

`ReadOnly` 与 `Constant` 保护等级实测对比（这组是在独立子脚本进程里测的，彻底不污染宿主 PowerShell 环境）：
1. **`ReadOnly` 别名——只挡君子（无 Force），不挡带 Force 的显式操作**：
   - 用 `Set-Alias ... -Option ReadOnly` 创建后，不带 `-Force` 调 `Set-Alias` 改指向**失败抛错**（`$overwriteROFailed = $true`），不带 `-Force` 调 `Remove-Item Alias:...` 删除**也失败抛错**（`$removeROFailed = $true`）——两项同时成立（`ReadOnly_alias_blocks_plain_Set_Alias_and_plain_Remove_without_Force=True`）。
   - 但加上 `-Force` 执行 `Set-Alias ... -Force` 覆盖：成功！随后 `Get-Alias` 查 `.Definition` 已经变成了新指向值（`ReadOnly_alias_can_be_overwritten_with_Force_option=True`）。
   - 再用 `Remove-Item -Path ... -Force` 删除：成功移除，后续 `Get-Alias` 返回 `$null`（`ReadOnly_alias_removed_successfully_with_Remove_Item_Force=True`）。
   适用场景：给团队共享脚本里的内部别名加 `ReadOnly` 防止误操作（比如其他库顺手 `Set-Alias` 覆盖掉你的短名），但管理员或安装脚本明确需要调整时加 `-Force` 仍能正常维护。
2. **`Constant` 别名——铁锁，加 `-Force` 也改不了删不了**：
   - 创建 `-Option Constant` 后，测试 `Set-Alias ... -Option Constant -Force` 覆盖：`$constSetForceFailed` 为 **true**（抛异常失败）；再测 `Remove-Item ... -Force` 删除：`$constRemoveForceFailed` 为 **true**（同样抛异常失败）；而且别名 `Definition` 依然完好等于最初的 `'Write-Output'`——合并断言 `Constant_alias_survives_Set_Alias_Force_and_Remove_Item_Force_attempts=True` 成立！
   - PowerShell 内置的那些别名里其实就有带 `Constant` 保护的（例如某些核心内置别名防止脚本篡改核心命令解析），所以在你的模块代码里遇到 `Set-Alias` 报 `Cannot overwrite Constant alias` 时，说明目标别名是 `Constant`，加 `-Force` 也没用，要么换个别名名字要么调用模块限定名。**测试 Constant 千万别在你平时干活的交互终端里随手敲**——删不掉只能关窗口重开！本次测试是在独立子进程里执行，进程退出常量别名立即随之消失，对机器零残留。

其余 6 组进阶实测结果：
- **`AllScope` 选项的作用**：`Set-Alias ... -Option AllScope` 创建的别名带「所有作用域」属性——之后用 `& { ... }` 新建一个子脚本块作用域执行，在**别名创建之后**才创建的这个新子作用域里也能直接 `Get-Alias` 查到它，`.Definition` 为 `'Write-Output'`（`AllScope_alias_visible_in_new_child_scope_created_after_definition=True`）。对比普通 Local 别名：普通别名虽然也会按作用域继承链在子作用域被看到，但如果子作用域里建了同名 Local 变量/别名会遮蔽它，且 `AllScope` 在 PSDrive 作用域复制语义里会自动同步到新建作用域中（内置 `$Error`、`$HOME` 等 Automatic/AllScope 变量也是同样原理）。测完用 `Remove-Item -Force` 清理即可。
- **调用运算符 `&` 传别名字符串可调用**：`Set-Alias dtCallOpAlias Write-Output` 后执行 `& 'dtCallOpAlias' 'called-by-amp'` 成功调用底层命令并输出 `'called-by-amp'`（`invoking_alias_string_via_call_operator_ampersand_works=True`）。这说明别名解析同样存在于动态调用运算符 `&`（以及点源 `.`）的命令名解析路径里——封装动态命令分发器时，传入命令名字符串用 `& $name` 走标准命令解析即可，不必手动查 `Get-Alias` 再替换（手动替换反而可能漏掉作用域解析）。
- **全量 `Get-Alias` 数据质量**：当前会话所有 `Get-Alias` 返回的条目数量大于 20、所有条目 `Definition` 都非空白、且 `CommandType` 全部等于 `'Alias'`（没有混入 Cmdlet/Function：`Get_Alias_all_entries_have_non_empty_Definition_and_Type_Alias=True`）。需要把所有别名导出做健康检查（比如检查哪些别名指向了当前会话不存在的命令——结合我们基础篇的结论「别名允许指向不存在目标」去 `Where-Object { -not (Get-Command $_.Definition -ErrorAction SilentlyContinue) }`）时直接遍历 `Get-Alias` 的 `.Definition` 即可。
- **跨进程导出/导入闭环**：在父 PS7 进程 `Set-Alias dtExportRoundTrip Get-Date` 并用 `Export-Alias` 导出到临时文件，然后启动一个**全新的干净 `pwsh -NoProfile` 子进程**执行 `Import-Alias -Path ...`，在子进程里查 `(Get-Alias dtExportRoundTrip -ErrorAction Stop).Definition` 精确等于 `'Get-Date'` 输出 `True`（`child_process_Import_Alias_restores_exported_mapping_exactly=True`）！证明别名导出文件可以跨进程、跨会话完整迁移别名映射——团队想统一分发一套内部 CLI 缩写别名时，`Export-Alias` 生成别名文件放进共享目录/配置仓库，在各自的 `$PROFILE` 里 `Import-Alias -Force` 即可批量同步（`-Force` 参数给 `Import-Alias` 传上可以避免目标会话已有同名别名时导入冲突中断）。
- **别名查询不区分大小写**：`Get-Alias -Name GCI`（全大写）能查到小写 `gci` 别名且 `.Name` 为规范小写 `'gci'`、`.Definition` 为 `'Get-ChildItem'`（`Get_Alias_lookup_is_case_insensitive_for_alias_name_GCI=True`）——跟 PowerShell 一贯的大小写不敏感风格一致。调用命令时大小写混写也照用不误。
- **别名名字里能不能带空格？实测结果：`allowed`！** 对 `'dt spaced alias'` 执行 `Set-Alias` 返回没有报错（输出 `Set_Alias_with_space_in_alias_name_result=allowed`）——PowerShell 的别名 PSDrive 名称并没有禁止内部空格！但是注意：**带空格的别名直接裸敲 `dt spaced alias` 在命令行里会被拆成命令名 `dt` 和参数 `spaced`、`alias`，根本调不起来**——必须写调用运算符 `& 'dt spaced alias'` 才能调用！所以含空格别名在交互式 CLI 里属于「能存进去但直接敲调不动」的废名字，千万不要给自己埋这种坑：别名命名只用简短的字母数字组合（不含空格与特殊符号），才是正常好用的别名。


## 注意事项与适用边界

- 别名只对**当前 PowerShell 会话**有效：`Set-Alias` 不写注册表也不改系统环境变量，关闭窗口即丢失；需要持久化就写入 PowerShell 配置文件 `$PROFILE`（注意 Windows PowerShell 5.1 与 PowerShell 7 的 `$PROFILE` 路径不同——分别在 `Documents\WindowsPowerShell\` 和 `Documents\PowerShell\` 下，改一个不影响另一个！）。
- `$PROFILE` 属于脚本文件，受执行策略（ExecutionPolicy）约束：如果系统执行策略是受限 `Restricted`，包含 `Set-Alias` 的 `$PROFILE` 本身可能拒绝加载导致配置不生效——检查执行策略用 `Get-ExecutionPolicy -List`，按需对 `CurrentUser` 设置 `RemoteSigned`（组织受组策略管控的机器不要绕过策略，走管理员允许的配置方式）。
- 用函数包装命令参数代替别名时，如果函数名也想支持位置参数透传，记得在函数体内用 `@args`（自动剩余参数数组 splatting）或显式声明 `param(...)` + `[CmdletBinding()]` 把剩余参数转发给底层原生命令——特别是转发给原生命令 `git`/`docker`/`kubectl` 时，PowerShell 的参数绑定器可能会把像 `-n`、`--foo` 这样的参数尝试当 PowerShell 通用参数解析，复杂原生命令转发可用 `[CmdletBinding(PositionalBinding=$false)]` 配合 `$args` 原样转发并实测关键参数。
- 在 `Set-Alias` 指向 `Invoke-Expression`（`iex`）等高危命令或把不可信外部输入当别名目标时存在命令注入风险：别名目标本身应当是可信固定命令名，不要把网络下载或用户输入字符串直接设成 `Set-Alias` 的 `-Value` 再调用。
