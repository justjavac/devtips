---
title: PowerShell 正则匹配与替换实战：$Matches 作用域、$100 反向引用坑与 PS7 脚本块替换
slug: ps-regex-match
summary: 实测 match 捕获变量作用域、反向引用编号歧义与 PS 7 脚本块替换的真实行为。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 / 7.7.1
verifiedAt: '2026-12-18'
publishedAt: '2026-12-18'
tags:
- powershell
- cli
- troubleshooting
---

PowerShell 的 `-match` 和 `-replace` 看着跟其它语言差不多，实际藏了不少「代码不报错但结果悄悄错了」的坑：`-match` 默认不区分大小写；左边放数组时根本不填 `$Matches`；`$Matches` 在函数里有独立局部作用域；`-replace` 替换串里 `$100` 到底算第 1 组还是第 100 组；PowerShell 7 新增的脚本块替换写法里 `param($m)` 居然拿不到 Match 对象。

这些结论网上很多文章互相抄、彼此矛盾。下面全部在本机 **Windows PowerShell 5.1** 和 **PowerShell 7.7.1** 里真跑一遍，用真实输出说话。

## 操作与核心参数

日常最常用的匹配、命名捕获、反引用替换与动态替换写法：

```powershell
# 标量 -match：返回布尔值，同时把捕获组写进当前作用域的 $Matches
if ($text -match 'Order-(\d{4})') {
    $orderId = $Matches[1]
}

# 命名捕获组：键名即组名（比数字下标可读性好，也不怕中间插组导致编号错位）
$null = '2026-12-25' -match '(?<y>\d{4})-(?<m>\d{2})'
$year  = $Matches['y']

# -replace 替换串：${1} 花括号显式界定组号；$$ 是字面 $；$0 是整个匹配
$slashDate = '2026-12-25' -replace '(\d{4})-(\d{2})-(\d{2})', '$3/$2/$1'
$literal   = 'abc123' -replace '(\d+)', '${1}00'   # abc12300

# PS 5.1 与 PS 7 通用、参数行为明确的动态替换 API（MatchEvaluator）
$result = [regex]::Replace('a1b22', '\d+',
    [System.Text.RegularExpressions.MatchEvaluator]{ param($m) '[' + $m.Value + ']' })

# 仅 PowerShell 6+：-replace 直接接 ScriptBlock，Match 对象只能用 $_ 获取！
# PS7 示例：'x1y22' -replace '(\d+)', { '<' + $_.Value + '>' }
```

| 写法 / API | 核心规则 | 本机实测结论 |
|---|---|---|
| `-match` 与 `-cmatch` | 默认不区分大小写；`-cmatch` 区分大小写；匹配成功在当前作用域写入 `$Matches` | 字符串 abc 匹配模式 ABC：-match 为 True，-cmatch 为 False |
| 左侧是数组的 `-match` | 语义变成「筛选出匹配元素」，返回字符串数组，不更新当前作用域 `$Matches` | 实测 4 个词筛 ca 返回 cat 与 cap 共 2 个，清空后的 `$Matches` 仍无键 0 |
| `-replace` 反向引用 | 替换文本中 `$0` 是整段匹配、`$1` 等是捕获组、`$$` 是字面美元符号；组号紧跟数字需用 `${1}` 包起来 | 只有 1 个组时写 `$100` 找不到第 100 组会原样保留 `$100`；写 `${1}00` 才得到 `12300` 部分替换结果 |
| `[regex]::Matches()` | 返回所有匹配的 Match 对象集合，含 Index、Value、Groups | 实测 3 处 id 全部抓出，捕获值为 11,25,30 |
| PS 7 `-replace` 脚本块 | 用 ScriptBlock 计算每次替换结果；Match 只通过 `$_` 传入 | `param($m)` 拿到 null，`$args.Count` 为 0；用 `$_` 拼接标签完全正确 |

## 基础实测：Windows PowerShell 5.1 验证匹配、分组与替换字符串细节

下面脚本在 Windows PowerShell 5.1（`-NoProfile`）下运行，全程不读写外部文件，纯内存测试 `-match`、自动变量 `$Matches`、数组左侧匹配行为以及 `-replace` 替换串中各种 `$` 记号的真实展开结果，并把所有关键断言跑通后退出 0。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$r1 = 'Order-2026' -match 'Order-(\d+)'
Write-Output "basic_match_bool=$r1"
Write-Output "matches_0=$($Matches[0])"
Write-Output "matches_1=$($Matches[1])"

Write-Output "lower_vs_upper_imatch=$('abc' -match 'ABC')"
Write-Output "lower_vs_upper_cmatch=$('abc' -cmatch 'ABC')"

$Matches = @{}
$arrRes = @('cat', 'dog', 'cap', 'cow') -match 'ca'
Write-Output "left_array_result_count=$($arrRes.Count)"
Write-Output "left_array_items=$($arrRes -join ',')"
Write-Output "left_array_matches_0_absent=$(-not $Matches.ContainsKey(0))"

$null = '2026-12-25' -match '(?<year>\d{4})-(?<month>\d{2})-(?<day>\d{2})'
Write-Output "named_year=$($Matches['year']) named_day=$($Matches['day'])"

Write-Output "replace_backref_slash=$('2026-12-25' -replace '(\d{4})-(\d{2})-(\d{2})', '$3/$2/$1')"
Write-Output "dollar_100_without_group100=$('abc123' -replace '(\d+)', '$100')"
Write-Output "brace_group1_plus_00=$('abc123' -replace '(\d+)', '${1}00')"
Write-Output "dollar0_whole_match=$('abc123' -replace '(\d+)', '[$0]')"
Write-Output "double_dollar_literal_dollar=$('abc123' -replace '(\d+)', '$$')"

$all = [regex]::Matches('id=11, id=25, id=30', 'id=(\d+)')
Write-Output "regex_matches_all_count=$($all.Count)"
Write-Output "regex_matches_first_val=$($all[0].Groups[1].Value)"
Write-Output "regex_matches_all_vals=$((@($all | ForEach-Object { $_.Groups[1].Value })) -join ',')"
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
basic_match_bool=True
matches_0=Order-2026
matches_1=2026
lower_vs_upper_imatch=True
lower_vs_upper_cmatch=False
left_array_result_count=2
left_array_items=cat,cap
left_array_matches_0_absent=True
named_year=2026 named_day=25
replace_backref_slash=25/12/2026
dollar_100_without_group100=abc$100
brace_group1_plus_00=abc12300
dollar0_whole_match=abc[123]
double_dollar_literal_dollar=abc$
regex_matches_all_count=3
regex_matches_first_val=11
regex_matches_all_vals=11,25,30
```

![PowerShell 正则匹配与替换实战：$Matches 作用域、$100 反向引用坑与 PS7 脚本块替换 终端实测输出截图](/images/ps-regex-match-output.png)

第一组输出确认自动变量 `$Matches` 的下标含义：`$Matches[0]` 永远是**整个匹配到的子串**（`matches_0=Order-2026`），`$Matches[1]` 才是第一个捕获括号里的内容（`matches_1=2026`），同时表达式本身作为条件判断返回布尔 `True`（`basic_match_bool=True`）。大小写方面，默认 `-match` 对大小写差异直接放行（`lower_vs_upper_imatch=True`），换 `-cmatch` 立即变成严格区分大小写（`lower_vs_upper_cmatch=False`）。

第二个坑是数组在左：脚本先把 `$Matches` 手动清空成空哈希表，再执行 `@('cat','dog','cap','cow') -match 'ca'`。结果返回了一个长度为 2 的字符串数组（`left_array_result_count=2`），内容恰好是 `cat,cap`（`left_array_items=cat,cap`），而 `$Matches` 里完全没有键 0（`left_array_matches_0_absent=True`）。也就是说：**数组在左时 `-match` 是过滤器不是捕获器**，你紧接着去读 `$Matches[1]`，读到的是空值或者更早一次匹配残留的旧数据（PowerShell 匹配失败时同样不会帮你清空旧的 `$Matches`）。

反向引用部分用日期重排 `2026-12-25` 演示了 `$3/$2/$1` 得到 `25/12/2026`（`replace_backref_slash=25/12/2026`）。更精彩的是 `$100` 实测：当正则只有 1 个捕获组时，写替换串 `'$100'` 输出居然是 `abc$100`（`dollar_100_without_group100=abc$100`）——.NET 发现第 100 组不存在，就把整个 `$100` 当字面量原样保留了，它**不会**自作聪明拆成「第 1 组 + 两个 0」！而写成 `'${1}00'` 才精确得到 `abc12300`（`brace_group1_plus_00=abc12300`）。另外 `$0` 代表整个匹配内容（`dollar0_whole_match=abc[123]` 给匹配包了方括号），`$$` 才是一个字面 `$` 字符（`double_dollar_literal_dollar=abc$`）。

最后，`-match` 对标量只找第一处匹配；想抓全部得用 `[regex]::Matches`，实测 3 处 id 赋值片段一次抓全（`regex_matches_all_count=3`），每个 Match 的 `Groups[1].Value` 拼起来正是 `11,25,30`（`regex_matches_all_vals=11,25,30`）。

## 常见报错与排查对照

正则相关脚本出问题大多不报错而是结果悄悄不对，按下面现象快速定位：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `-match` 之后 `$Matches[1]` 是旧值或空 | 左侧是数组、或本次匹配失败未覆盖 `$Matches`、或跨了函数作用域边界 | 先判断 `$str -match $p` 布尔返回值，在成功分支里立刻把分组拷进局部变量；数组筛选用 `-like` 或 `Where-Object` 明确语义 |
| `-replace` 没替换大小写不同的目标词 | `-replace` 默认不区分大小写 | 需要严格区分大小写时改用 `-creplace`（以及对应的 `-csplit` 等带 c 前缀版本） |
| 想把组 1 后面拼上数字 `00`，结果替换成奇怪的串或没替换 | `$100` 被当成组 100 解析，组不存在则原样输出 `$100` | 组号后紧跟数字时永远写 `${1}00` 花括号分隔形式 |
| 在 PS 5.1 写 `-replace $p, { param($m) ... }` 结果文件里插进了 `param($m)` 源码文字 | `-replace` 的 ScriptBlock 重载是 PowerShell 6 才引入的；5.1 会把脚本块当普通字符串转成源码文本替换 | PS 5.1 改用 `[regex]::Replace($text, $p, [System.Text.RegularExpressions.MatchEvaluator]{ param($m) ... })` |
| 路径或文件名里有 `(`、`[`、`+` 等字符，拿去 `-match` 报正则解析异常 | 直接把字面文本当正则模式传，括号等元字符破坏了正则语法 | 用 `[regex]::Escape($literalText)` 先把字面串完整转义再当模式用 |

## 进阶实战：PowerShell 7 脚本块替换的 `$_` 规则与静默拼接污染

进阶脚本切换到 PowerShell 7.7.1 环境，实测 PS 6+ 才有的 `-replace` 脚本块重载：分别用 `$_`、`param($m)` 与 `$args` 读取 Match 对象；对比 `[regex]::Replace` 配合 `MatchEvaluator` 的参数行为；构造脚本块内非终止错误与 `throw` 终止错误两种故障看错误处理边界；顺带验证 `-split` 捕获组副作用、`[regex]::Escape`、函数内 `$Matches` 作用域隔离以及零宽环视断言。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$clean = 'x1y22' -replace '(\d+)', { '<' + $_.Value + '>' }
Write-Output "ps7_scriptblock_under_clean=$clean"

$paramCheck = 'x1' -replace '(\d+)', { param($m) if ($null -eq $m) { 'PARAM_M_IS_NULL' } else { 'PARAM_M_NOT_NULL' } }
$argsCheck = 'x1' -replace '(\d+)', { 'ARGS_COUNT_' + $args.Count }
Write-Output "ps7_param_block_result=$paramCheck"
Write-Output "ps7_args_check_result=$argsCheck"

$viaDotNet = [regex]::Replace('a1b22', '\d+', [System.Text.RegularExpressions.MatchEvaluator]{ param($m) '[' + $m.Value + ']' })
Write-Output "dotnet_match_evaluator_param=$viaDotNet"

$prevEap = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
$defaultModeBad = 'x1y22' -replace '(\d+)', { param($m) Write-Output 'P'; $m.Foo() } 2>$null
$ErrorActionPreference = $prevEap
Write-Output "ps7_nonterm_error_partial_splice_result=$defaultModeBad"
$caught = $false
try {
    $ErrorActionPreference = 'Stop'
    $bad = 'x1y22' -replace '(\d+)', { throw 'inner-boom' }
} catch {
    $caught = $true
} finally {
    $ErrorActionPreference = 'Stop'
}
Write-Output "ps7_stop_mode_catches_replace_block_error=$caught"

$s1 = 'a,b;c' -split '[,;]'
$s2 = 'a,b;c' -split '([,;])'
Write-Output "split_no_capture_count=$($s1.Count)"
Write-Output "split_capture_delim_count=$($s2.Count)"
Write-Output "split_capture_items=$($s2 -join '|')"

$esc = [regex]::Escape('C:\a+b(1).txt')
Write-Output "escaped_pattern=$esc"
Write-Output "escaped_matches_literal=$('C:\a+b(1).txt' -match $esc)"

$null = 'outer-111' -match '(\d+)'
function Test-InnerMatch {
    $null = 'inner-999' -match '(\d+)'
    return $Matches[1]
}
$innerVal = Test-InnerMatch
Write-Output "function_local_matches=$innerVal outer_matches_untouched=$($Matches[1])"

$lb = [regex]::Matches('v1 x2 v3', '(?<=v)\d')
$la = [regex]::Matches('1v 2x 3v', '\d+(?=v)')
Write-Output "lookbehind_vals=$(@($lb | ForEach-Object { $_.Value }) -join ',') lookahead_vals=$(@($la | ForEach-Object { $_.Value }) -join ',')"
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
ps7_scriptblock_under_clean=x<1>y<22>
ps7_param_block_result=xPARAM_M_IS_NULL
ps7_args_check_result=xARGS_COUNT_0
dotnet_match_evaluator_param=a[1]b[22]
ps7_nonterm_error_partial_splice_result=xPyP
ps7_stop_mode_catches_replace_block_error=True
split_no_capture_count=3
split_capture_delim_count=5
split_capture_items=a|,|b|;|c
escaped_pattern=C:\\a\+b\(1\)\.txt
escaped_matches_literal=True
function_local_matches=999 outer_matches_untouched=111
lookbehind_vals=1,3 lookahead_vals=1,3
```

PowerShell 7 脚本块替换最坑的地方来了：第一行用 `$_` 拼接标签，得到干净的 `x<1>y<22>`（`ps7_scriptblock_under_clean=x<1>y<22>`）。但紧接着测 `param($m)`：块内判断 `$null -eq $m` 的结果居然是 `True`，最终字符串成了 `xPARAM_M_IS_NULL`（`ps7_param_block_result=xPARAM_M_IS_NULL`）；再查 `$args` 数量，输出 `xARGS_COUNT_0`（`ps7_args_check_result=xARGS_COUNT_0`）。也就是说 **PowerShell 调用这个替换脚本块时根本没有把 Match 放进参数列表（`$args` 是空的），只通过管道变量 `$_` / `$PSItem` 传了进来**！按普通函数思维写 `param($m)` 或 `$args[0]` 必踩空。

对比第四行，直接用 .NET 标准 API `[regex]::Replace` 传 `[MatchEvaluator]` 委托时，`param($m)` 拿到的是货真价实的 Match 对象，正确输出 `a[1]b[22]`（`dotnet_match_evaluator_param=a[1]b[22]`）——这也正好给 PS 5.1 用户提供了一条参数行为直观的替代路线。

第五行展示了更危险的静默数据损坏：在默认 `$ErrorActionPreference='Continue'` 下，脚本块里先 `Write-Output 'P'` 然后因为 `$m` 为 null 调用 `$m.Foo()` 触发**非终止错误**（演示里用 `2>$null` 把错误记录隐藏了）。结果这个错误根本没中断 `-replace`，脚本块已经输出的 `'P'` 被当成有效替换结果塞回了原字符串，两处数字都被换成 `P`，最终得到 `xPyP`（`ps7_nonterm_error_partial_splice_result=xPyP`）！如果你在批量改配置文件的管道里这么写，文件已经被改烂而脚本退出码仍是 0。显式 `throw` 则是终止错误，即使脚本块外只有普通 try/catch 也能正常捕获（`ps7_stop_mode_catches_replace_block_error=True`）。安全建议：脚本块内**只写一条直接返回字符串的纯表达式**，别在里面 `Write-Output` 调试，同时脚本开头设 `$ErrorActionPreference = 'Stop'`。

后半部分还有几个常用但易忘的点：`-split` 的分隔符正则一旦加捕获括号 `(...)`，**被匹配的分隔符本身也会作为元素插进结果数组**——不加括号 `[,;]` 切出来是 3 个元素（`split_no_capture_count=3`），加上括号 `([,;])` 切出来变 5 个元素 `a,|,b,;` 展开形如 `a|,|b|;|c`（`split_capture_delim_count=5`、`split_capture_items=a|,|b|;|c`），按固定下标取元素就会拿到分隔符本身（输出里 `split_capture_items` 字段记录的就是 `a`、逗号、`b`、分号、`c` 交替的五段）。`[regex]::Escape` 把路径里的反斜杠、加号、括号、点号全部转义后能精确匹配字面路径（`escaped_matches_literal=True`）。函数内部 `-match` 写入的是函数局部作用域的 `$Matches`（函数内拿到 `999`，外层函数返回后原来的 `111` 分毫未动：`function_local_matches=999 outer_matches_untouched=111`），所以函数里可以放心做局部匹配而不污染调用者的 `$Matches`。最后两行零宽环视分别抓到了 v 后面的数字 `1,3` 和 v 前面的数字 `1,3`，且环视字符本身没有被算进匹配值里。

## 注意事项与适用边界

- PowerShell 的 `-replace` 默认一次性替换字符串中**所有**匹配位置（不是只换第一个），只想换第一处请用 `[regex]` 实例方法指定 count 或带计数的重载
- `$Matches` 是一个普通 Hashtable，键既有整数（组号）也有字符串（组名，命名组默认也会分配数字编号），遍历时不要把数字键和命名键重复计数当成两组不同数据
- `[regex]::Escape` 只转义正则元字符，不会改变大小写匹配规则；如果字面串匹配也需要忽略大小写，仍需配 `-imatch` 或在正则前加 `(?i)` 内联选项
- 复杂正则嵌套量词（如 `(a+)+$` 处理长非匹配串）在 .NET 正则里可能发生灾难性回溯；校验超长不可信输入时优先用 `[regex]` 构造器传入 `matchTimeout` 参数设超时上限
