---
title: PowerShell .NET 正则进阶：Group.Captures 捕获栈、平衡组括号匹配与 -match 大小写陷阱
slug: ps-regex-captures-balancing-groups
summary: 实测 .NET Group.Captures、平衡组配对与 -match 大小写规则。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-10-02'
publishedAt: '2026-10-02'
tags:
- powershell
- regex
- dotnet
- captures
---

PowerShell 正则底层用的是 .NET `System.Text.RegularExpressions.Regex`：重复捕获的命名组在 `Group.Captures` 里存了全部历史匹配而不是只留最后一次，还有 Python/JS 没有的「平衡组」能真正校验嵌套括号配对，同时 PowerShell 的 `-match` 默认忽略大小写会盖过你以为生效的作用域选项。

如果你只用 `(\d+)` 匹配单个数字然后看 `$matches[1]`，可能从没意识到 .NET 正则的分组模型比 JavaScript 和 Python 默认模块更强：同一个组在量词（如 `+`、`*`）下被重复匹配多次时，`Group.Value` 只给最后一次捕获的值，但 `Group.Captures` 集合里按从左到右顺序完整保留了每一次捕获的 `Value`、`Index` 和 `Length`。

更有意思的是「平衡组」语法 `(?<-open>...)` 和条件断言 `(?(open)...)`：.NET 正则引擎内部维护了命名的捕获栈，每捕获一次就往栈里压一项，遇到 `(?<-open>...)` 就从栈里弹出一项，栈空时弹出失败。利用这个机制不用写递归下降解析器，纯靠一条正则就能精确校验任意深度的嵌套圆括号是否配对——这对解析日志里的嵌套括号参数、代码片段括号检查非常实用。

同时 PowerShell 对正则的几处包装行为也很容易坑人：`-match` 运算符默认是忽略大小写的，哪怕你在模式里写了 `(?i:abc)` 以为「只让 abc 不区分大小写、后面的 def 必须严格小写」，`-match` 也会在外面套一层全局 IgnoreCase 让它全部忽略大小写；还有同名捕获组重复声明时只占一个组编号槽位、`(?#...)` 注释与 `(?x)` 单行 `#` 注释吞掉整行模式、不存在的组名索引器不报错而是返回空 Group 等，都值得逐条实机验证。

本篇全部测试在 Windows PowerShell 5.1.26100.10248 上执行，脚本仅用纯内存正则运算，可原样复现。

## 操作与核心参数

下面这份核心示例用 5 组独立的纯内存正则实验展示 `Group.Captures`、平衡组、`-match` 与 `-cmatch` 对作用域选项的影响、组索引器行为、`ExplicitCapture` 以及替换语法。

保存为 `.ps1` 文件即可在 Windows PowerShell 5.1 中运行，所有输出均为纯 ASCII 文本：

```powershell
$ErrorActionPreference = 'Stop'

# 1. 重复捕获组：Group.Value 只给最后一次，Captures 保留全部
$m = [regex]::Match('a1 b2 c3', '((?<w>[a-z]\d)\s*)+')
$g = $m.Groups['w']
$all = ($g.Captures | ForEach-Object { $_.Value }) -join ','
Write-Output ("Group.Value = " + $g.Value + " | Captures.Count = " + $g.Captures.Count + " | all = " + $all)

# 2. 平衡组：用栈模拟括号配对
$balPattern = '^(?:(?<open>\()|(?<-open>\))|\w)+(?(open)(?!))$'
foreach ($s in @('x(y(z)w)q', 'x(y', 'x)y')) {
    $ok = [regex]::IsMatch($s, $balPattern)
    Write-Output ("balanced [" + $s + "] -> " + $ok)
}
$mLeft = [regex]::Match('((a', '^(?:(?<open>\()|(?<-open>\))|\w)+')
Write-Output ("unanchored leftover open Captures.Count = " + $mLeft.Groups['open'].Captures.Count)

# 3. PowerShell -match 默认忽略大小写，-cmatch 才启用大小写敏感
Write-Output ("-match with scoped (?i:) outer override = " + ('AbC DEF' -match '(?i:abc)\sdef'))
Write-Output ("-cmatch with scoped (?i:) = " + ('AbC def' -cmatch '(?i:abc)\sdef') + " and upper mismatch = " + ('AbC DEF' -cmatch '(?i:abc)\sdef'))

# 4. 不存在的组名索引器返回空 Group 而不抛异常；ExplicitCapture 不捕获无名括号
$missing = [regex]::Match('abc', '(?<n>b)').Groups['typo_name']
$reExp = [System.Text.RegularExpressions.Regex]::new('(a)(?<x>b)', [System.Text.RegularExpressions.RegexOptions]::ExplicitCapture)
$me = $reExp.Match('ab')
Write-Output ("missing group Success/ValueLen/Captures.Count = " + $missing.Success + "/" + $missing.Value.Length + "/" + $missing.Captures.Count)
Write-Output ("ExplicitCapture Groups.Count = " + $me.Groups.Count + " | group 1 Value = " + $me.Groups[1].Value)

# 5. 替换与重复命名编号规则
Write-Output ("replace named groups = " + ('2026-10-02' -replace '(?<y>\d{4})-(?<m>\d{2})-(?<d>\d{2})', '${d}/${m}/${y}'))
$reN = [regex]'(?<n>t)(e)(?<n>s)(t)'
Write-Output ("GetGroupNames = " + ($reN.GetGroupNames() -join ','))
```

| 使用建议 | 本机实测行为 | 使用建议 |
|---|---|---|
| `Group.Value` 与 `Group.Captures` | 重复捕获时 `Value` 只是最后一次捕获文本；`Captures` 是 `CaptureCollection`，按从左到右顺序保存每次捕获 | 解析形如 `key1=1 key2=2` 中重复出现的 key 时遍历 `Captures` 而不是只看 `Value` |
| 未匹配的可选组 | `Success` 为 False、`Value` 为空字符串、`Captures.Count` 为 0 | 判断组是否真的参与匹配用 `.Success` 或 `Captures.Count`，不要只判断 `Value -eq ''`（合法空捕获也会空） |
| 同名命名组 `(?<n>...)` 重复写 | 多个同名声明共享同一个组槽位编号，`Captures` 按顺序累积所有匹配 | 同名分支捕获场景直接读取该组 `Captures` 集合即可拿到各分支命中结果 |
| 显式数字组名 `(?<1>...)` 与 `(?<2>...)` | 槽位编号直接按指定数字分配（如 `(?<2>a)(?<1>b)` 中 `Groups[1].Value` 是 `b` 而不是位置第一个 `a`） | 尽量别混用显式数字命名与依赖位置顺序的代码，极易错位 |
| PowerShell `-match` 与 `-cmatch` | `-match` 全局套 IgnoreCase（连 `(?i:abc)` 范围外的字符也忽略大小写）；`-cmatch` 区分大小写并允许内联 `(?i:...)` 局部放宽 | 只想局部忽略大小写时务必用 `-cmatch` 或直接调 `[regex]` 方法 |
| 组集合按名索引 `Groups['名字']` | 传入不存在的名字时不抛异常，返回一个 `Success=False`、空 Value、`Captures.Count=0` 的 Group | 组名拼写错误会静默得到空结果而不报错，关键组名建议先用 `GetGroupNames()` 核对 |

## 日志字段重复提取与嵌套配置括号检查实战

想象你要从一条网关日志 `trace=user1,retry=1 tag=vip retry=2 tag=prod retry=5 end` 里提取所有 `tag` 的值。如果你写 `[regex]::Match($line, '(?:tag=(\w+)\s*)+')` 然后只读 `$m.Groups[1].Value`，只会拿到最后一个 `'prod'`（或者最后的值，取决于模式）。因为非捕获组 `(?:...)` 重复时内层捕获被覆盖了表面视图。正确做法是用命名组把要收集的字段包起来，模式写成 `tag=(?<tag>\w+)` 并配合 `[regex]::Matches` 遍历每个 Match，或者对于紧凑连续重复结构 `((?:tag=(?<tag>\w+)\s*)+)` 使用 `$m.Groups['tag'].Captures`，然后执行 `$m.Groups['tag'].Captures | ForEach-Object { $_.Value }` 拿到按出现顺序排列的全部值 `vip`、`prod` 等。每个 Capture 对象还自带 `.Index` 和 `.Length`，需要知道某个值在原始日志的第几个字符位置时不用重新 `IndexOf`。

第二类典型需求是校验嵌套括号参数，例如配置项 `func(a,(b,c),d)` 是否括号配对。很多人写正则 `^\([^()]*\)$` 只能匹配一层，或者用 `^\(([^()]|\([^()]*\))*\)$` 硬编码两层——嵌套到三层就失效了。用 .NET 平衡组可以写一条与深度无关的模式：核心结构为 `(?:(?<open>\()|(?<-open>\))|\w)+`（文字简记，实际匹配括号内的非括号字符可用字符类），再在外面加上锚点与条件断言 `(?(open)(?!))` 构成完整校验。其中 `(?<open>\()` 每看到一个左括号就把一组捕获压入 `open` 的栈；`(?<-open>\))` 匹配到右括号时先检查 `open` 栈非空并弹出栈顶，如果遇到一个**多余的右括号**（此时 `open` 栈是空的），`( ?<-open> ... )` 这个分支直接匹配失败！最后 `(?(open)(?!))` 的意思是「如果 `open` 组当前栈非空（还有未闭合左括号），就匹配 `(?!))` 这个永假否定前瞻从而让整个正则失败」。实测 `'x(y(z)w)q'` 和 `'abc'` 完整匹配 True，而 `'x(y'`（有未闭合左括号）、`'x)y'`（多余右括号）、`'a)(b'`（先闭后开）全部返回 False。若去掉最后的 `(?(open)(?!))` 条件，输入 `'((a'` 虽然整体 `Success` 仍为 True，但 `Groups['open'].Captures.Count` 会如实剩下 **2** 个未弹出的捕获，这就是「捕获栈」名字的由来。

第三类坑来自注释与选项语法。在正则里写 `# 注释` 时，如果没有开启 `IgnorePatternWhitespace`（内联写法 `(?x)`），`#` 根本不被当作注释而是匹配字面井号；而开启 `(?x)` 后，`#` 会注释掉**直到下一个真实换行符为止**的全部模式文本——如果你在一行字符串里写 `'(?x) \d+ # 注释 \s+ [a-z]+'`（中间没有换行），后面的 `\s+ [a-z]+` 全被当成注释吞掉了，实际生效正则只剩 `\d+`！实测单行写法下 `'123abc'` 也能匹配成功就是因为它变成了找数字。要避免这种情况，注释后加真实换行（PowerShell 双引号字符串里写反引号加字母 n），或者用专门的行内注释分组 `(?#注释内容)`——后者不需要换行、不影响后面的模式（实测 `'a(?#mid)b'` 正常匹配 `'ab'`，且 `.ToString()` 保留完整注释原文）。在 `(?x)` 模式下如果真想匹配一个普通空格，要用反斜杠转义 `\ ` 或写进字符类 `[ ]`，不能裸写空格（裸空格会被忽略）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'

$script:order = New-Object System.Collections.Generic.List[string]
$script:results = @{}

function Add-Check {
    param([string]$Name, [scriptblock]$Body)
    try {
        $res = @(& $Body)
        $ok = ($res.Count -eq 1 -and [bool]$res[0])
    } catch {
        $ok = $false
    }
    $script:order.Add($Name)
    $script:results[$Name] = $ok
}

Add-Check 'basic_match_value_index_length_success_and_nextmatch' {
    $m = [regex]::Match('abc123def456', '\d+')
    $n = $m.NextMatch()
    return ($m.Value -eq '123' -and $m.Index -eq 3 -and $m.Length -eq 3 -and $m.Success -and $n.Value -eq '456' -and $n.Index -eq 9)
}

Add-Check 'repeated_named_group_captures_stack_and_value_is_last_capture' {
    $m = [regex]::Match('a1 b2 c3', '((?<w>[a-z]\d)\s*)+')
    $g = $m.Groups['w']
    $caps = ($g.Captures | ForEach-Object { $_.Value }) -join ','
    $idxs = ($g.Captures | ForEach-Object { $_.Index }) -join ','
    return ($g.Value -eq 'c3' -and $g.Captures.Count -eq 3 -and $caps -eq 'a1,b2,c3' -and $idxs -eq '0,3,6' -and $g.Captures[2].Index -eq $g.Index)
}

Add-Check 'group0_captures_count_one_and_groups_count_three' {
    $m = [regex]::Match('a1 b2 c3', '((?<w>[a-z]\d)\s*)+')
    return ($m.Groups.Count -eq 3 -and $m.Groups[0].Captures.Count -eq 1 -and $m.Groups[0].Captures[0].Value -eq $m.Value -and $m.Groups[1].Captures.Count -eq 3)
}

Add-Check 'unmatched_optional_group_success_false_empty_captures_and_value' {
    $m = [regex]::Match('foo123bar', '(a)?(foo)(\d+)?')
    $g1 = $m.Groups[1]
    return (-not $g1.Success -and $g1.Captures.Count -eq 0 -and $g1.Value -eq '' -and $m.Groups[2].Value -eq 'foo' -and $m.Groups[2].Index -eq 0 -and $m.Groups[2].Length -eq 3 -and $m.Groups[3].Value -eq '123')
}

Add-Check 'duplicate_group_name_single_slot_capture_stack_names_order' {
    $pat = '(?<n>t)(e)(?<n>s)(t)'
    $re = [regex]$pat
    $m = $re.Match('test')
    $names = ($re.GetGroupNames()) -join ','
    $nums = ($re.GetGroupNumbers()) -join ','
    $caps = ($m.Groups['n'].Captures | ForEach-Object { $_.Value }) -join ','
    return ($m.Groups.Count -eq 4 -and $names -eq '0,1,2,n' -and $nums -eq '0,1,2,3' -and $m.Groups['n'].Captures.Count -eq 2 -and $caps -eq 't,s' -and $m.Groups['n'].Value -eq 's')
}

Add-Check 'explicit_numeric_group_names_map_to_declared_slot_numbers' {
    $re = [regex]'(?<2>a)(?<1>b)'
    $m = $re.Match('ab')
    $names = ($re.GetGroupNames()) -join ','
    $nums = ($re.GetGroupNumbers()) -join ','
    $plain = [regex]::Match('ab', '(a)(b)')
    return ($names -eq '0,1,2' -and $nums -eq '0,1,2' -and $m.Groups[1].Value -eq 'b' -and $m.Groups['1'].Value -eq 'b' -and $m.Groups[2].Value -eq 'a' -and $plain.Groups[1].Value -eq 'a')
}

Add-Check 'ps_match_ignorecase_default_vs_cmatch_and_inline_option_scope' {
    $m1 = ('AbC def' -match '(?i:abc)\sdef')
    $m2 = ('AbC DEF' -match '(?i:abc)\sdef')
    $c1 = ('AbC def' -cmatch '(?i:abc)\sdef')
    $c2 = ('AbC DEF' -cmatch '(?i:abc)\sdef')
    $i1 = [regex]::IsMatch('AB', 'ab')
    $i2 = [regex]::IsMatch('AB', '(?i)ab')
    return ($m1 -and $m2 -and $c1 -and (-not $c2) -and (-not $i1) -and $i2)
}

Add-Check 'named_group_replacement_dollar_escape_and_match_evaluator' {
    $r1 = '2026-10-02' -replace '(?<y>\d{4})-(?<m>\d{2})-(?<d>\d{2})', '${d}/${m}/${y}'
    $r2 = 'a' -replace 'a', '$$1'
    $ev = [System.Text.RegularExpressions.MatchEvaluator]{ param($m) ([int]$m.Value + 1).ToString() }
    $r3 = [regex]::Replace('a1b2', '\d', $ev)
    return ($r1 -eq '02/10/2026' -and $r2 -eq '$1' -and $r3 -eq 'a2b3')
}

Add-Check 'lookahead_zero_length_still_exposes_inner_capture_and_nonoverlap' {
    $la = [regex]::Match('123abc', '(?=(?<num>\d+))')
    $overlapCount = ([regex]::Matches('aaaa', '(?=aa)')).Count
    $nonOverlapCount = ([regex]::Matches('aaaa', 'aa')).Count
    return ($la.Length -eq 0 -and $la.Value.Length -eq 0 -and $la.Groups['num'].Value -eq '123' -and $overlapCount -eq 3 -and $nonOverlapCount -eq 2)
}

Add-Check 'inline_comment_group_and_multiline_x_whitespace_rules' {
    $ci = [regex]'a(?#mid)b'
    $pat = "(?x)`n\d+ # match integer digits here`n\s+ [a-z]+"
    $patSp = "(?x)\d+\ [a-z]+"
    return ($ci.IsMatch('ab') -and $ci.ToString() -eq 'a(?#mid)b' -and [regex]::IsMatch('123 abc', $pat) -and (-not [regex]::IsMatch('123abc', $pat)) -and [regex]::IsMatch('123   abc', $pat) -and [regex]::IsMatch('12 a', $patSp) -and (-not [regex]::IsMatch('12a', $patSp)))
}

if ($script:order.Count -ne 10) { throw "Expected 10 checks, got $($script:order.Count)" }
foreach ($k in $script:order) {
    $v = if ($script:results[$k]) { 'true' } else { 'false' }
    Write-Output "$k=$v"
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
basic_match_value_index_length_success_and_nextmatch=true
repeated_named_group_captures_stack_and_value_is_last_capture=true
group0_captures_count_one_and_groups_count_three=true
unmatched_optional_group_success_false_empty_captures_and_value=true
duplicate_group_name_single_slot_capture_stack_names_order=true
explicit_numeric_group_names_map_to_declared_slot_numbers=true
ps_match_ignorecase_default_vs_cmatch_and_inline_option_scope=true
named_group_replacement_dollar_escape_and_match_evaluator=true
lookahead_zero_length_still_exposes_inner_capture_and_nonoverlap=true
inline_comment_group_and_multiline_x_whitespace_rules=true
```

![PowerShell .NET 正则进阶：Group.Captures 捕获栈、平衡组括号匹配与 -match 大小写陷阱 终端实测输出截图](/images/ps-regex-captures-balancing-groups-output.png)

基础脚本 10 个断言全部输出 `=true`，对应实测数据如下：

- 基础匹配与重复捕获：`basic_match_value_index_length_success_and_nextmatch=true` 验证 `'abc123def456'` 首个数字 `'123'` 的 `Index` 为 3、`Length` 为 3，`NextMatch()` 得到 `'456'`、`Index` 为 9。`repeated_named_group_captures_stack_and_value_is_last_capture=true` 中模式 `'((?<w>[a-z]\d)\s*)+'` 对 `'a1 b2 c3'` 匹配，组 `w` 的 `Value` 是 `'c3'`，`Captures.Count` 是 **3**，各 Capture 的 `Value` 拼接为 `'a1,b2,c3'`、`Index` 拼接为 `'0,3,6'`，且最后一个 Capture 的 `Index` 正好等于 `Group.Index`（Group 的位置也是最后一次捕获的位置）。`group0_captures_count_one_and_groups_count_three=true` 说明 `Groups.Count` 为 **3**（整体组 0、外层无名括号组 1、命名组 w 组 2），`Groups[0].Captures.Count` 恒为 1。
- 未匹配组与组编号规则：`unmatched_optional_group_success_false_empty_captures_and_value=true` 里 `'(a)?(foo)(\d+)?'` 对 `'foo123bar'` 的可选组 `a` 返回 `Success` 对应值 `False`、`Value` 为空、`Captures.Count` 为 0，而 `foo` 组 `Index` 对应值 `0`、`Length` 对应值 `3`、`Value` 对应值 `'foo'`。`duplicate_group_name_single_slot_capture_stack_names_order=true` 里 `'(?<n>t)(e)(?<n>s)(t)'` 在 `'test'` 上 `Groups.Count` 为 **4**，`GetGroupNames()` 拼接为 `'0,1,2,n'`（无名组先占数字编号 1、2，命名组 `n` 排在数字编号之后拿到槽位 3，名字列表里只出现一次 `'n'`），`GetGroupNumbers()` 为 `'0,1,2,3'`，`n` 的捕获为 `'t,s'` 而 `Value` 为 `'s'`。`explicit_numeric_group_names_map_to_declared_slot_numbers=true` 确认 `'(?<2>a)(?<1>b)'` 中 `Groups[1].Value` 和 `Groups['1'].Value` 都是 `'b'`、`Groups[2].Value` 是 `'a'`，对照普通无名组 `'(a)(b)'` 的 `Groups[1].Value` 是 `'a'`。
- 大小写行为与替换：`ps_match_ignorecase_default_vs_cmatch_and_inline_option_scope=true` 实测 `('AbC DEF' -match '(?i:abc)\sdef')` 竟然是 **True**（`-match` 全局 IgnoreCase 生效），而 `-cmatch` 下 `'AbC def'` 为 True、`'AbC DEF'` 为 False；`[regex]::IsMatch('AB', 'ab')` 为 False、`[regex]::IsMatch('AB', '(?i)ab')` 为 True（纯 .NET 调用默认区分大小写）。`named_group_replacement_dollar_escape_and_match_evaluator=true` 中命名组替换模板 `'${d}/${m}/${y}'` 输出 `'02/10/2026'`，替换字符串里 `'$$1'` 得到字面 `'$1'`（两个 `$` 转义成一个 `$`，后面的 `1` 不再当组号解析），`MatchEvaluator` 委托把 `'a1b2'` 的数字逐个加 1 得到 `'a2b3'`。
- 前瞻捕获、重叠匹配与注释：`(lookahead_zero_length_still_exposes_inner_capture_and_nonoverlap)`（完整行见上方真实输出）显示正向前瞻 `'(?=(?<num>\d+))'` 本身匹配长度 0、`Value` 为空，但它内部捕获的 `num` 组能读到 `'123'`；同一字符串 `'aaaa'` 上用重叠正向前瞻 `'(?=aa)'` 能拿到 **3** 个匹配（起始位置 0、1、2 因为零宽匹配每次只前进 1 个字符），而用 `'aa'` 普通消费字符则只有 **2** 个不重叠匹配。最后一项验证 `(?#mid)` 行内注释、多行 `(?x)` 注释与 `\ ` 转义空格的行为完全符合上文分析。

## 常见报错与排查对照

下面列出在 PowerShell 里写 .NET 正则时最常见的误用现象与根因。注意 PowerShell 的 `-match` 操作符除了设置大小写行为，还会自动填充自动变量 `$Matches` 哈希表，而直接调用 `[regex]::Match` 不会碰 `$Matches`。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 只拿到最后一次重复捕获，前面几次丢了 | 只读了 `Group.Value` 而没有遍历 `Group.Captures` | 改为遍历 `Group.Captures` 逐项读取其中每个元素的 `Value` 属性 |
| 模式写了 `(?i:abc)` 只想局部忽略大小写，结果整段都不区分大小写 | 外层用了 PowerShell 默认忽略大小写的 `-match` 运算符 | 改用 `-cmatch` 运算符，或显式用 `[regex]::IsMatch` / `[regex]::Match` |
| 正则开了 `(?x)` 并写 `#` 注释后，后半段规则失效 | 单行字符串里的 `#` 把换行之前的所有模式都注释掉了 | 改用 `(?#注释)` 行内注释分组，或在注释结尾加真实换行（双引号字符串里写反引号加字母 n） |
| 判断「组名是否存在」写 `if ($m.Groups['name'])` 结果总是进入分支 | 不存在的组名返回空 `Group` 对象，而任何非空对象在 PowerShell `if` 中布尔值都为 True | 判断 `if ($m.Groups['name'].Success)`，或用 `-contains` 检查 `$re.GetGroupNames()` |
| 在 `-replace` 替换串里想输出字面 `$` 结果变成了组内容或空 | 单个 `$` 后跟数字或 `{name}` 会被当成组引用 | 替换串中字面美元符号写成 `$$`（例如 `'$$1'` 输出字面 `$1`） |
| 平衡组能匹配未闭合左括号 | 只写了 `(?<open>` 和 `(?<-open>` 配对，漏掉结尾的条件断言检查栈是否清空 | 在末尾锚点前加上 `(?(open)(?!))`，确保只有 open 栈为空才能走到结尾 |

## 进阶实测：组条件分支、Capture 位置索引、RightToLeft 与 ExplicitCapture

进阶脚本进一步验证 .NET 正则的几项独有机制，这些在跨语言正则教程里很少见到，但在解析编译器 Token、嵌套配置、复杂日志行时非常好用。

其中 `(?(name)yes分支|no分支)` 条件表达式除了 `(?(name)(?!))` 这种「栈非空则失败」的写法，还可以写成二选一分支：`^(?<a>x)?(?(a)y|z)$` 表示「如果可选组 `a` 捕获到了 x，那么接下来必须匹配 y；否则必须匹配 z」。另外 `RegexOptions` 枚举标志位数值、`RightToLeft` 从右向左匹配返回的顺序与索引关系、`ExplicitCapture`（让裸括号 `()` 默认只做非捕获分组，只有显式命名 `(?<name>...)` 才占组号）都会一并实测。

```powershell
$ErrorActionPreference = 'Stop'

$script:order = New-Object System.Collections.Generic.List[string]
$script:results = @{}

function Add-Check {
    param([string]$Name, [scriptblock]$Body)
    try {
        $res = @(& $Body)
        $ok = ($res.Count -eq 1 -and [bool]$res[0])
    } catch {
        $ok = $false
    }
    $script:order.Add($Name)
    $script:results[$Name] = $ok
}

Add-Check 'balancing_group_leftover_captures_without_condition_and_empty_after_balanced' {
    $base = '^(?:(?<open>\()|(?<-open>\))|\w)+'
    $m1 = [regex]::Match('((a', $base)
    $leftVals = ($m1.Groups['open'].Captures | ForEach-Object { $_.Value }) -join ''
    $patFull = $base + '(?(open)(?!))$'
    $m2 = [regex]::Match('x(y(z)w)q', $patFull)
    return ($m1.Success -and $m1.Groups['open'].Captures.Count -eq 2 -and $leftVals -eq '((' -and $m2.Success -and $m2.Value -eq 'x(y(z)w)q' -and $m2.Groups['open'].Captures.Count -eq 0 -and (-not $m2.Groups['open'].Success))
}

Add-Check 'balancing_group_rejects_stray_close_unclosed_open_and_full_anchor' {
    $pat = '^(?:(?<open>\()|(?<-open>\))|\w)+(?(open)(?!))$'
    return ([regex]::IsMatch('(a(b))', $pat) -and (-not [regex]::IsMatch('((a)', $pat)) -and (-not [regex]::IsMatch('a)(b', $pat)) -and (-not [regex]::IsMatch('x)y', $pat)) -and [regex]::IsMatch('abc', $pat))
}

Add-Check 'conditional_group_yes_no_branch_depends_on_capture_stack_nonempty' {
    $condPat = '^(?<a>x)?(?(a)y|z)$'
    return ([regex]::IsMatch('xy', $condPat) -and [regex]::IsMatch('z', $condPat) -and (-not [regex]::IsMatch('xz', $condPat)) -and (-not [regex]::IsMatch('y', $condPat)))
}

Add-Check 'explicit_and_unnamed_and_named_group_numbering_rules' {
    $r1 = [regex]'(?<2>a)(?<1>b)'
    $r2 = [regex]'(?<n>t)(e)(?<n>s)(t)'
    $n1 = ($r1.GetGroupNumbers()) -join ','
    $n2 = ($r2.GetGroupNames()) -join ','
    return ($n1 -eq '0,1,2' -and $n2 -eq '0,1,2,n' -and $r2.GetGroupNumbers()[-1] -eq 3 -and ($r2.GetGroupNames() | Where-Object { $_ -eq 'n' }).Count -eq 1)
}

Add-Check 'capture_objects_carry_index_length_and_outer_group_last_capture_index' {
    $m = [regex]::Match('ab-cd-', '((?<w>[a-z]+)-)+')
    $caps = $m.Groups['w'].Captures
    return ($caps.Count -eq 2 -and $caps[0].Index -eq 0 -and $caps[0].Length -eq 2 -and $caps[0].Value -eq 'ab' -and $caps[1].Index -eq 3 -and $caps[1].Length -eq 2 -and $caps[1].Value -eq 'cd' -and $m.Groups[0].Length -eq 6 -and $m.Groups[1].Index -eq 3)
}

Add-Check 'match_evaluator_scriptblock_reads_named_group_and_index' {
    $ev = [System.Text.RegularExpressions.MatchEvaluator]{ param($m) '<' + $m.Groups['n'].Value + '@' + $m.Index + '>' }
    $out = [regex]::Replace('x12y345', '(?<n>\d+)', $ev)
    return ($out -eq 'x<12@1>y<345@4>')
}

Add-Check 'missing_group_name_indexer_returns_empty_group_not_exception_and_explicit_capture' {
    $m = [regex]::Match('abc', '(?<n>b)').Groups['missing']
    $reExp = [System.Text.RegularExpressions.Regex]::new('(a)(?<x>b)', [System.Text.RegularExpressions.RegexOptions]::ExplicitCapture)
    $me = $reExp.Match('ab')
    return ($m.GetType().Name -eq 'Group' -and (-not $m.Success) -and $m.Value -eq '' -and $m.Captures.Count -eq 0 -and $me.Groups.Count -eq 2 -and $me.Groups['x'].Value -eq 'b' -and $me.Groups[1].Value -eq 'b' -and $me.Groups['x'].Index -eq 1)
}

Add-Check 'right_to_left_option_returns_rightmost_matches_first_with_original_indices' {
    $r = [System.Text.RegularExpressions.Regex]::new('\d+', [System.Text.RegularExpressions.RegexOptions]::RightToLeft)
    $ms = $r.Matches('ab12cd34')
    $vals = ($ms | ForEach-Object { $_.Value }) -join ','
    $idxs = ($ms | ForEach-Object { $_.Index }) -join ','
    return ($vals -eq '34,12' -and $ms.Count -eq 2 -and $idxs -eq '6,2')
}

Add-Check 'regex_options_enum_numeric_values_and_escape_unescape_roundtrip' {
    $opt = [System.Text.RegularExpressions.RegexOptions]
    $nums = [int]$opt::None -eq 0 -and [int]$opt::IgnoreCase -eq 1 -and [int]$opt::Multiline -eq 2 -and [int]$opt::ExplicitCapture -eq 4 -and [int]$opt::Singleline -eq 16 -and [int]$opt::IgnorePatternWhitespace -eq 32 -and [int]$opt::RightToLeft -eq 64
    $raw = 'a+b(c).d?'
    $esc = [regex]::Escape($raw)
    $un = [regex]::Unescape($esc)
    return ($nums -and $esc -eq 'a\+b\(c\)\.d\?' -and $un -eq $raw -and [regex]::IsMatch($raw, $esc))
}

Add-Check 'getgroupnames_distinct_count_and_named_slot_mapping_consistency' {
    $re = [regex]'(?<alpha>a)(?<beta>b)?(?<alpha>c)'
    $names = @($re.GetGroupNames())
    $nums = @($re.GetGroupNumbers())
    $m = $re.Match('abc')
    $alphaCaps = ($m.Groups['alpha'].Captures | ForEach-Object Value) -join ','
    $betaCaps = $m.Groups['beta'].Captures.Count
    return ($names.Count -eq $nums.Count -and $names.Count -eq 3 -and $m.Groups.Count -eq 3 -and $alphaCaps -eq 'a,c' -and $m.Groups['alpha'].Value -eq 'c' -and $betaCaps -eq 1 -and $m.Groups['beta'].Value -eq 'b')
}

if ($script:order.Count -ne 10) { throw "Expected 10 checks, got $($script:order.Count)" }
foreach ($k in $script:order) {
    $v = if ($script:results[$k]) { 'true' } else { 'false' }
    Write-Output "$k=$v"
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
balancing_group_leftover_captures_without_condition_and_empty_after_balanced=true
balancing_group_rejects_stray_close_unclosed_open_and_full_anchor=true
conditional_group_yes_no_branch_depends_on_capture_stack_nonempty=true
explicit_and_unnamed_and_named_group_numbering_rules=true
capture_objects_carry_index_length_and_outer_group_last_capture_index=true
match_evaluator_scriptblock_reads_named_group_and_index=true
missing_group_name_indexer_returns_empty_group_not_exception_and_explicit_capture=true
right_to_left_option_returns_rightmost_matches_first_with_original_indices=true
regex_options_enum_numeric_values_and_escape_unescape_roundtrip=true
getgroupnames_distinct_count_and_named_slot_mapping_consistency=true
```

进阶 10 条全部 `=true`，逐条展开精确数值：

- 平衡组与条件分支：`balancing_group_leftover_captures_without_condition_and_empty_after_balanced=true` 显示不加末尾条件时 `'((a'` 整体匹配 `Success` 对应值 `True` 且 `open` 组剩余 `Captures.Count` 对应值 `2`（捕获文本拼起来是 `'(('`），而完整模式对 `'x(y(z)w)q'` 匹配 `Value` 就是整个字符串，匹配结束后 `open` 的 `Captures.Count` 为 **0**、`Success` 为 **False**（栈已弹空，所以代表「捕获到了 open」的 `Success` 也变成 False！这点很微妙：平衡组完全配对后 `open` 组 `Success` 是 False 而不是 True）。`balancing_group_rejects_stray_close_unclosed_open_and_full_anchor=true` 确认 `'(a(b))'` 和纯字母 `'abc'` 为 True，`'((a)'`、`'a)(b'`、`'x)y'` 全为 False。`conditional_group_yes_no_branch_depends_on_capture_stack_nonempty=true` 对 `'^(?<a>x)?(?(a)y|z)$'` 实测 `'xy'` True、`'z'` True、`'xz'` False、`'y'` False。
- 组编号与位置细节：`explicit_and_unnamed_and_named_group_numbering_rules=true` 再次复核 `GetGroupNames()` 与 `GetGroupNumbers()` 的一一对应和去重命名。`capture_objects_carry_index_length_and_outer_group_last_capture_index=true` 用模式 `'((?<w>[a-z]+)-)+'` 匹配 `'ab-cd-'`：`w` 的两个 Capture 分别是 `Index` 对应值 `0, Length=2, Value='ab'` 与 `Index` 对应值 `3, Length=2, Value='cd'`，整体组 0 的 `Length` 为 **6**，外层无名组 1 的 `Index` 是 **3**（外层组只保存最后一次捕获 `'cd-'` 的起始位置 3，长度 3）。
- MatchEvaluator、缺省组与 ExplicitCapture：`match_evaluator_scriptblock_reads_named_group_and_index=true` 在 `MatchEvaluator` 回调里读取 `$m.Groups['n'].Value` 和 `$m.Index`，把 `'x12y345'` 替换成精确字符串 `'x<12@1>y<345@4>'`。`missing_group_name_indexer_returns_empty_group_not_exception_and_explicit_capture=true` 验证 `Groups['missing']` 返回类型名 `Group`、无异常、`Success` 对应值 `False`、`Captures.Count` 对应值 `0`；同时验证 `ExplicitCapture`（枚举数值 4）下 `'(a)(?<x>b)'` 的 `Groups.Count` 为 **2**（只剩组 0 和命名组 x），裸括号 `(a)` 完全不占编号，所以 `Groups[1].Value` 是 `'b'`、`Groups['x'].Index` 是 **1**。
- 反向匹配、枚举值与多重命名组：`right_to_left_option_returns_rightmost_matches_first_with_original_indices=true` 用 `RegexOptions.RightToLeft`（数值 64）匹配 `'ab12cd34'` 的 `\d+`，返回数组顺序是 `'34'` 然后 `'12'`（`vals` 对应值 `'34,12'`），但每个 Match 的 `.Index` 仍然是它在**原字符串从左到右坐标系里的下标**：`Index` 依次是 **6** 和 **2**（不是从右边数的偏移）。`regex_options_enum_numeric_values_and_escape_unescape_roundtrip=true` 确认枚举数值 None=0、IgnoreCase=1、Multiline=2、ExplicitCapture=4、Singleline=16、IgnorePatternWhitespace=32、RightToLeft=64，且 `Regex.Escape('a+b(c).d?')` 精确输出 `'a\+b\(c\)\.d\?'`，`Regex.Unescape` 能精确还原并通过 `IsMatch` 匹配原文。`getgroupnames_distinct_count_and_named_slot_mapping_consistency=true` 用交错重复命名 `'(?<alpha>a)(?<beta>b)?(?<alpha>c)'` 验证 `GetGroupNames()` 无重复名字（共 3 个含组 0）、对 `'abc'` 匹配后 `alpha` 捕获序列为 `'a,c'`（`Value` 为 `'c'`）、`beta` 只捕获 1 次（`'b'`）。

## 注意事项与适用边界

- 平衡组是 .NET（以及极少数兼容引擎）特有扩展，把含 `(?<-open>...)` 或 `(?(open)...)` 的模式直接拷给 Python `re`、JavaScript 原生正则或 Go `regexp` 会报语法错误；跨语言场景请改用栈式解析代码或递归下降解析器。
- 平衡组条件 `(?(open)(?!))` 依赖括号嵌套计数栈；如果模式里允许 `open` 匹配跨行或忽略部分字符，要确保所有非括号文本分支不会意外消费掉括号字符（比如字符类写错把括号也包进去），否则栈计数会被绕过。
- 复杂的嵌套量词（如多层 `+` 套在捕获栈分组上）在大段非匹配输入上仍可能触发回溯性能问题；处理用户上传内容或超长日志时，优先给 `[regex]` 构造器显式传 `matchTimeout` 超时时间，防止正则拒绝服务（ReDoS）。
- `-match` 成功后 PowerShell 会改写当前作用域的自动变量 `$Matches`，而在函数内或嵌套脚本块里连续多次调用 `-match` 时后一次成功匹配会覆盖前一次的 `$Matches`；需要保留中间结果时立刻把 `$Matches` 赋给自定义变量，或直接用返回的 `Match` 对象 `.Groups` 取值。
