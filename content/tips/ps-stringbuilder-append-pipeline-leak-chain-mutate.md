---
title: PowerShell StringBuilder 避坑：Append 污染输出管线、共享引用别名、容量规则与 Equals 陷阱
slug: ps-stringbuilder-append-pipeline-leak-chain-mutate
summary: 实测 StringBuilder 管线污染、容量扩容与比较差异。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-09-30'
publishedAt: '2026-09-30'
tags:
- powershell
- stringbuilder
- dotnet
- performance
---

在 PowerShell 里用 .NET StringBuilder 拼长字符串，最经典的坑不是性能而是管线：调用 $sb.Append() 不接返回值时，这些方法返回值会混进函数输出流，而且泄进去的是同一个可变 StringBuilder 引用，最后打印出来全是末尾内容。

大家都知道循环里用 `+=` 拼大字符串在 PowerShell 里慢，于是换成 `[System.Text.StringBuilder]`。可很多从 C# 或 Python 转过来的脚本作者会顺手写出 `$sb.Append("line")` 这种一行一句的代码，再在函数末尾 `return $sb.ToString()`——结果调用方拿到的根本不是预期的一个字符串，而是一个包含三五个元素的数组！

本篇在 Windows PowerShell 5.1（5.1.26100.10248）上实测了这个现象背后的精确机制，并顺手把 StringBuilder 在 .NET Framework 下的容量扩容公式、`Length` 缩短后再拉长的 NUL 填充行为、`MaxCapacity` 超限时**先写一部分再抛错**的非原子特性、`Clear()` 是否收缩容量、以及 `.Equals` 与 PowerShell `-eq` 比较差异全部跑了一遍真机断言。

你会发现：StringBuilder 本身确实适合高频拼接，但在 PowerShell 里驾驭它有三个前提——把所有返回对象的方法调用值接住吞掉、理解引用对象在管线里的别名共享、以及做内容比较时显式转成字符串。

## 操作与核心参数

下面这份核心脚本并排展示了「错误示范 BadAppendDemo（管线收到 3 个输出对象）」与「正确示范 GoodAppendDemo（`[void]` 和 `$null =` 吞掉返回值后管线只有 1 个字符串）」，并演示了原地链式修改、`Clear` 保留容量、容量增长公式、`Length` 缩短再拉长补 NUL 字符以及内容相等性比较。全程纯内存操作，输出均为 ASCII 文本。

```powershell
$ErrorActionPreference = 'Stop'
$SBType = [System.Text.StringBuilder]

# 1. 反面演示：不接收 .Append() 返回值时，它们全部进入函数输出管线
function BadAppendDemo() {
    $sb = $SBType::new()
    $sb.Append('a')
    $sb.Append('b')
    return $sb.ToString()
}
$bad = @(BadAppendDemo)
Write-Output ("BadAppend pipeline count = " + $bad.Count + " | first item type = " + $bad[0].GetType().Name)

# 2. 正确做法：[void] 或 $null = 吞掉每次方法返回值，只返回最后的 .ToString()
function GoodAppendDemo() {
    $sb = $SBType::new()
    [void]$sb.Append('a')
    $null = $sb.Append('b')
    return $sb.ToString()
}
$good = @(GoodAppendDemo)
Write-Output ("GoodAppend pipeline count = " + $good.Count + " | value = " + $good[0])

# 3. 原地链式修改：Insert/Remove/Replace/Clear 返回同一实例；Clear 只清长度不清 Capacity
$sb = $SBType::new('abcdef')
$null = $sb.Insert(2, '-').Remove(0, 2).Replace('-', '+')
$null = $sb.Clear()
Write-Output ("after Insert/Remove/Replace then Clear: len=" + $sb.Length + " cap=" + $sb.Capacity)

# 4. 容量增长规则：不超过 2 倍旧容量则翻倍，超过则直接跳到所需长度
$g = $SBType::new() # default Capacity=16
$null = $g.Append('a' * 20)  # 20 <= 32 -> 32
$c1 = $g.Capacity
$null = $g.Append('b' * 40)  # total 60 > 64? 60 <= 64 -> 64; test jump with fresh 40:
$h = $SBType::new()
$null = $h.Append('a' * 40)  # 40 > 32 -> jumps to 40
Write-Output ("cap growth default16 +20 -> $c1, fresh16 +40 -> " + $h.Capacity)

# 5. Length 缩短再拉长会用 NUL(\0) 填充，原尾部内容不会恢复
$l = $SBType::new('abcdef')
$l.Length = 3
$l.Length = 6
$codes = ($l.ToString().ToCharArray() | ForEach-Object { [int][char]$_ }) -join ','
Write-Output ("Length 6->3->6 char codes = " + $codes)

# 6. Equals(StringBuilder) 比内容，PowerShell -eq 不做内容比较；比较文本先 .ToString()
$a = $SBType::new('same')
$b = $SBType::new('same')
Write-Output ("a.Equals(b)=" + $a.Equals($b) + " (a -eq b)=" + ($a -eq $b) + " ToString eq=" + ($a.ToString() -eq 'same'))
```

| 正确使用姿势 | PS 5.1 本机实测行为 | 正确使用姿势 |
|---|---|---|
| '`$sb.Append(...)` 不接返回值 | 返回当前 `$sb` 的引用并写入当前 PowerShell 输出管线；函数里调 N 次就会往管线塞 N 个引用 | 用 `[void]$sb.Append(...)`、`$null = $sb.Append(...)` 或 `$sb.Append(...) > $null` 三种方式之一吞掉返回值' |
| '`Append` / `Insert` / `Remove` / `Replace` / `Clear` 链式返回 | 都返回**同一个** StringBuilder 实例引用（`[object]::ReferenceEquals` 均为 True），支持连续点号链式调用 | 链式调用只产出**一次**返回值，只需在行首写一个 `$null =` 或 `[void]` 就能吞掉整条链' |
| '默认构造与容量 Capacity | `new()` 默认 `Length=0, Capacity=16, MaxCapacity=2147483647`；`new("hello")` 容量也是 16；显式容量小于字符串长度时取字符串长度（如 `new("hello world", 4)` 容量 11） | 预先知道大概长度时可传初始容量减少扩容次数，但显式容量不会低于初始字符串长度' |
| '容量增长公式（实测） | 追加后所需长度 `need` 若 `<= 2*旧容量`，新容量变为 `2*旧容量`（翻倍）；若 `need > 2*旧容量`，直接跳到 `need` | 实测默认 16 追加到 20 变 32、追加到 40 直接变 40；容量只在不够用时扩大，清空后保持当前大容量复用' |
| '`Length` 属性缩短再拉长 | 缩短时直接截断尾部；再拉大时用 ASCII 码 **0（NUL）字符**填充新增位置，原被截掉的字符**不会**恢复 | 删除内容用 `Remove` 或缩短 Length，别指望 Length 调大能找回之前删掉的内容' |
| '内容比较 `.Equals` vs `-eq` | `$sb1.Equals($sb2)` 对另一个 StringBuilder 比较**字符内容**；PowerShell `-eq` 对两个 SB、以及 `.Equals(普通字符串)` 实测都为 False | 跟字符串字面量比较统一写 `$sb.ToString() -eq "文本"`，不要直接 `$sb -eq "文本"`' |

## 函数返回值莫名变成 Object[] 数组，以及悄悄写了一半的超限 Append

场景一：函数里每追加一次字符串，函数调用结果里就多出一个「幽灵对象」。假设你封装了一个拼 HTML 片段或拼接 SQL 条件串的函数 `Build-Text`：里面循环了 10 次 `$sb.Append($row)` 然后最后 `return $sb.ToString()`。调用方写 `$s = Build-Text`，以为 `$s` 是 `System.String`，一打印 `$s.GetType().FullName` 却是 **`System.Object[]`**！我们在本篇沙盒里跑了一个只 Append 两次的最小复现函数：外部 `@(...)` 收集到 **3** 个元素，类型依次为 **`StringBuilder, StringBuilder, String`**——前两个是每次 `.Append()` 方法返回的 StringBuilder 对象，最后一个是 `return $sb.ToString()` 产出的字符串。更迷惑人的是，如果你接着把这三项都转成字符串打印，看到的会是 `'ab|ab|ab'`（每一项打印出来居然都是最终完整文本 `ab`），而不是 `a|ab|ab`！原因是前两个管线元素**根本不是当时的字符串快照**，而是指向**同一个可变 StringBuilder 实例的引用**（`[object]::ReferenceEquals($items[0], $items[1])` 实测为 True），等到你后续遍历这个数组时，那个 StringBuilder 早已经被后续 Append 改成了最终状态 `'ab'`。这就解释了为什么新手排查时经常在控制台看到「怎么每行内容都一模一样」的怪事。解决方式有三种实测均验证有效的写法：方法前加 `[void]` 强制转空（如 `[void]$sb.Append('a')`）、赋值给自动变量 `$null`（如 `$null = $sb.Append('b')`）、或者管道重定向到 `$null`（如 `$sb.Append('c') > $null`）。三种写法得到的 `@(GoodAppendDemo)` 数组长度都精确为 **1**，且唯一元素类型就是 `[string]`、内容 `'abc'`。注意一个细节：如果函数只 `return $sb`（返回 StringBuilder 对象本身而不调 `.ToString()`），实测 PowerShell 管线会把它当单个对象传递（数组长度 1，元素类型 `System.Text.StringBuilder`），不会拆成字符数组——但下游拿到的就不是 string 类型了，所以封装的字符串拼接函数最好明确 `return $sb.ToString()`。

场景二：`MaxCapacity` 限制并不是「事务性全部成功或全部失败」。当用 `[System.Text.StringBuilder]::new(capacity, maxCapacity)` 构造限定了最大容量（例如初始容量 4、最大容量 10）的实例时，调用 `Append` 一个 15 字符的长字符串会发生什么？直觉上 StringBuilder 应该先检查总长够不够、不够就抛异常什么都不写；但本机实测结果是**先往里写进一部分字符把现有容量填满，然后扩容检查失败抛 `ArgumentOutOfRangeException`，对象已经被改了一半**！精确数据：初始 `Length=0, Capacity=4, MaxCapacity=10` 的对象追加 `'ABCDEFGHIJKLMNO'`（15 字符）抛异常被捕获后，`.Length` 变成了 **4**，`.Capacity` 仍是 **4**，`.ToString()` 内容精确是 **`'ABCD'`**（前 4 个字符已经留下了！）。如果初始容量是 6，失败后 `.Length` 就是 **6**、内容是 `'ABCDEF'`；如果初始已经有 `'xx'`（Length=2，容量 6 还剩 4 个空位），追加失败后变成 `'xxABCD'`、Length 6（保留了旧前缀 `'xx'`，并填满了剩下的 4 个空位）！底层原因是 StringBuilder 的追加实现先把字符块拷贝进当前缓冲的空闲空间，只有遇到缓冲边界需要扩容时才检查 `MaxCapacity` 并抛出。所以高并发或严格状态代码里不要把一次可能超限的 `Append` 当成「失败无副作用」来依赖——要么在 Append 前自己用 `sb.Length + str.Length -le sb.MaxCapacity` 做前置检查，要么失败时在 `catch` 里手动把 `.Length` 恢复到追加前记录的原始长度来回滚。

场景三：容量与 `Length` 的两个反直觉表现。一是扩容策略并非死板的「每次严格乘 2」：默认容量 16 的 builder 追加 20 个字符后（总长 20 没超过 32）容量精确变成 **32**（翻倍）；换一个全新的默认 16 builder 直接追加 40 个字符（需要 40 > 2*16=32），容量精确变成 **40**（直接跳到所需长度，不浪费到 64）；再在这个 40 基础上追加 100 个字符到总长 140（大于 2*40=80），容量直接变 **140**。而显式容量 11（由 `new("hello world", 4)` 因字符串长度 11 抬升得到）追加到长度 14（不超过 22）后容量变 **22**（`2*11`），再追加到长度 29（不超过 44）后变 **44**（`2*22`）——完全吻合「`newCap = max(所需长度, 2*旧容量)` 且受 `MaxCapacity` 约束」的规则。二是 `Clear()` 只把 `Length` 清成 0 而**保留当前容量**：在容量为 50 且已写入内容的 builder 上调用 `Clear()` 后，`Length=0` 而 `Capacity` 仍为 **50**（继续复用底层字符数组不重新分配，这正是 StringBuilder 高性能复用的意义）。另外对只读索引 `$sb[0]` 可以直接读出类型为 `[char]` 的字符，也可以用 `$sb[0] = [char]"X"` 按下标原地修改单个字符（实测 `'abcd'` 改成 `'Xbcd'`）；普通属性 `$sb.Capacity = 2`（设得比当前 Length 小）会抛外层包装为 `System.Management.Automation.SetValueInvocationException`、内层为 `ArgumentOutOfRangeException` 的异常——注意属性赋值失败的 PowerShell 外层异常类型是 `SetValueInvocationException`，和方法调用抛错时的 `MethodInvocationException` 不一样。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'

$t = [System.Text.StringBuilder]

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

function Get-InnerType([scriptblock]$ScriptBlock) {
    try {
        $null = & $ScriptBlock
        return 'NO_ERROR'
    } catch {
        if ($null -ne $_.Exception.InnerException) {
            return $_.Exception.InnerException.GetType().FullName
        }
        return $_.Exception.GetType().FullName
    }
}

Add-Check 'uncaptured_append_pollutes_function_output_with_shared_reference_items' {
    function BadAppendInner() {
        $sb = $t::new()
        $sb.Append('a')
        $sb.Append('b')
        return $sb.ToString()
    }
    $items = @(BadAppendInner)
    $types = ($items | ForEach-Object { $_.GetType().Name }) -join ','
    $asStrings = ($items | ForEach-Object { [string]$_ }) -join '|'
    return ($items.Count -eq 3 -and $types -eq 'StringBuilder,StringBuilder,String' -and [object]::ReferenceEquals($items[0], $items[1]) -and $asStrings -eq 'ab|ab|ab')
}

Add-Check 'assigning_bad_append_gives_object_array_three_items' {
    function BadAppendInner2() {
        $sb = $t::new()
        $sb.Append('a')
        $sb.Append('b')
        return $sb.ToString()
    }
    $assigned = BadAppendInner2
    return ($assigned.GetType().FullName -eq 'System.Object[]' -and $assigned.Count -eq 3 -and $assigned[2] -is [string])
}

Add-Check 'three_suppression_idioms_void_null_and_redirect_produce_single_clean_string' {
    function GoodAppendInner() {
        $sb = $t::new()
        [void]$sb.Append('a')
        $null = $sb.Append('b')
        $sb.Append('c') > $null
        return $sb.ToString()
    }
    $g = @(GoodAppendInner)
    return ($g.Count -eq 1 -and $g[0] -is [string] -and $g[0] -eq 'abc')
}

Add-Check 'default_and_string_capacity_ctors_exact_values' {
    $s0 = $t::new()
    $s1 = $t::new('hello')
    $s2 = $t::new('hello world')
    $s3 = $t::new('hello', 5)
    $s4 = $t::new('hello world', 4)
    return ($s0.Length -eq 0 -and $s0.Capacity -eq 16 -and $s0.MaxCapacity -eq 2147483647 -and $s1.Capacity -eq 16 -and $s2.Capacity -eq 16 -and $s3.Length -eq 5 -and $s3.Capacity -eq 5 -and $s4.Capacity -eq 11)
}

Add-Check 'capacity_growth_doubles_when_fits_else_jumps_to_needed_length' {
    $a = $t::new()
    $null = $a.Append('a' * 20)
    $b = $t::new()
    $null = $b.Append('a' * 40)
    $capB1 = $b.Capacity
    $null = $b.Append('b' * 100)
    $c = $t::new('hello world', 4)
    $null = $c.Append('abc')
    $capC1 = $c.Capacity
    $null = $c.Append('defghijklmnop')
    $capC2 = $c.Capacity
    return ($a.Capacity -eq 32 -and $capB1 -eq 40 -and $b.Capacity -eq 140 -and $capC1 -eq 22 -and $capC2 -eq 44)
}

Add-Check 'appendline_uses_windows_crlf_and_returns_same_builder_for_chaining' {
    $sb = $t::new()
    $r = $sb.AppendLine('x').AppendLine()
    $raw = $sb.ToString()
    $codes = ($raw.ToCharArray() | ForEach-Object { [int][char]$_ }) -join ','
    return ([object]::ReferenceEquals($r, $sb) -and $codes -eq '120,13,10,13,10' -and $raw.Contains("`r`n"))
}

Add-Check 'insert_remove_replace_clear_mutate_in_place_and_clear_keeps_capacity' {
    $sb = $t::new('abcdef')
    $r1 = $sb.Insert(2, '-')
    $r2 = $sb.Remove(0, 2)
    $r3 = $sb.Replace('-', '+')
    $midVal = $sb.ToString()
    $sbBig = $t::new(50)
    $null = $sbBig.Append('abc')
    $r4 = $sbBig.Clear()
    $sameAll = [object]::ReferenceEquals($r1, $sb) -and [object]::ReferenceEquals($r2, $sb) -and [object]::ReferenceEquals($r3, $sb) -and [object]::ReferenceEquals($r4, $sbBig)
    return ($sameAll -and $midVal -eq '+cdef' -and $sbBig.Length -eq 0 -and $sbBig.Capacity -eq 50)
}

Add-Check 'length_shrink_truncates_and_grow_pads_nul_bytes_losing_old_tail' {
    $sb = $t::new('abcdef')
    $sb.Length = 3
    $shrink = $sb.ToString()
    $sb.Length = 6
    $grow = $sb.ToString()
    $codes = ($grow.ToCharArray() | ForEach-Object { [int][char]$_ }) -join ','
    $errNeg = Get-InnerType { $sb.Length = -1 }
    return ($shrink -eq 'abc' -and $codes -eq '97,98,99,0,0,0' -and $sb.Length -eq 6 -and $errNeg -eq 'System.ArgumentOutOfRangeException')
}

Add-Check 'capacity_smaller_than_length_setvalue_exception_and_bad_ctor_cap_gt_max' {
    $outer = ''
    $inner = ''
    $sb = $t::new('abcdef')
    try { $sb.Capacity = 2 } catch {
        $outer = $_.Exception.GetType().FullName
        $inner = $_.Exception.InnerException.GetType().FullName
    }
    $ctorInner = ''
    try { $null = $t::new(10, 5) } catch { $ctorInner = $_.Exception.InnerException.GetType().FullName }
    $sb.Capacity = 20
    return ($outer -eq 'System.Management.Automation.SetValueInvocationException' -and $inner -eq 'System.ArgumentOutOfRangeException' -and $ctorInner -eq 'System.ArgumentOutOfRangeException' -and $sb.Capacity -eq 20 -and $sb.Length -eq 6)
}

Add-Check 'equals_content_only_against_stringbuilder_not_ps_eq_or_string_arg' {
    $s1 = $t::new('same')
    $s2 = $t::new('same')
    $mEq = $s1.Equals($s2)
    $psEqObj = ($s1 -eq $s2)
    $psEqStr = ($s1 -eq 'same')
    $mEqStr = $s1.Equals('same')
    $strCmp = ($s1.ToString() -eq 'same')
    $eqMethods = @($t.GetMethods() | Where-Object { $_.Name -eq 'Equals' })
    return ($mEq -and (-not $psEqObj) -and (-not $psEqStr) -and (-not $mEqStr) -and $strCmp -and $eqMethods.Count -eq 2)
}

if ($script:order.Count -ne 10) { throw "Expected 10 checks, got $($script:order.Count)" }
foreach ($k in $script:order) {
    $v = if ($script:results[$k]) { 'true' } else { 'false' }
    Write-Output "$k=$v"
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
uncaptured_append_pollutes_function_output_with_shared_reference_items=true
assigning_bad_append_gives_object_array_three_items=true
three_suppression_idioms_void_null_and_redirect_produce_single_clean_string=true
default_and_string_capacity_ctors_exact_values=true
capacity_growth_doubles_when_fits_else_jumps_to_needed_length=true
appendline_uses_windows_crlf_and_returns_same_builder_for_chaining=true
insert_remove_replace_clear_mutate_in_place_and_clear_keeps_capacity=true
length_shrink_truncates_and_grow_pads_nul_bytes_losing_old_tail=true
capacity_smaller_than_length_setvalue_exception_and_bad_ctor_cap_gt_max=true
equals_content_only_against_stringbuilder_not_ps_eq_or_string_arg=true
```

![PowerShell StringBuilder 避坑：Append 污染输出管线、共享引用别名、容量规则与 Equals 陷阱 终端实测输出截图](/images/ps-stringbuilder-append-pipeline-leak-chain-mutate-output.png)

基础脚本 10 条全部 `true`，每条键名对应的具体断言如下：

- 管线污染与引用别名：`uncaptured_append_pollutes_function_output_with_shared_reference_items` 在独立内部函数里连续调用两次 `.Append` 后 `return $sb.ToString()`，外层用 `@(...)` 收集得到 Count **3**、类型拼接为 `StringBuilder,StringBuilder,String`、前两项引用相等，且把三项转成字符串拼接结果是 `ab|ab|ab`（前两项同一引用都呈现最终状态 `ab`）。`assigning_bad_append_gives_object_array_three_items` 验证普通赋值 `$assigned = BadAppendInner2` 后变量类型精确是 `System.Object[]`、元素数 3、第 3 项为 string。
- 三种吞返回值写法与基础构造器：`three_suppression_idioms_void_null_and_redirect_produce_single_clean_string` 在同一个函数里分别用 `[void]`、`$null =` 和 `> $null` 接住三次 `.Append` 返回值，函数输出数组长度精确为 **1**、唯一元素是 string 且值为 `'abc'`。`default_and_string_capacity_ctors_exact_values` 记录了 `new()` 三属性（Length 0、Capacity 16、MaxCapacity 2147483647 即 int32 最大值），`new("hello")` 和 `new("hello world")` 容量均为默认 16（字符串比 16 短时不会缩到字符串长度），`new("hello", 5)` 容量为显式指定的 5，`new("hello world", 4)` 因显式容量小于字符串长度而自动抬到 11。
- 容量增长与换行规则：`capacity_growth_doubles_when_fits_else_jumps_to_needed_length` 把四组实测容量序列固定为：默认 16 追加 20 字符得 **32**；默认 16 一次追加 40 字符得 **40**、再追加 100 到总长 140 得 **140**；初始容量 11 追加到长度 14 得 **22**、再追加到长度 29 得 **44**。`appendline_uses_windows_crlf_and_returns_same_builder_for_chaining` 在 Windows PS 5.1 验证 `AppendLine("x").AppendLine()` 产出的字符码依次为 **`120,13,10,13,10`**（字符 x 后跟两组 CR LF 回车换行符 `\r\n`，不是 Unix 的单独 `\n`），链式返回引用与自身相等。
- 原地修改与 Length/Capacity 边界：`insert_remove_replace_clear_mutate_in_place_and_clear_keeps_capacity` 对 `'abcdef'` 依次 `Insert(2, "-")`、`Remove(0, 2)`、`Replace("-", "+")` 得到中间结果 `'+cdef'`（先插入得 `ab-cdef`，再删前两个得 `-cdef`，再替换得 `+cdef`），三个返回值与 `Clear()` 返回值都跟各自原对象引用相同；容量 50 的 builder `Clear()` 后 Length 0、Capacity 仍为 **50**。`length_shrink_truncates_and_grow_pads_nul_bytes_losing_old_tail` 确认 `'abcdef'` 设 `Length` 对应值 `3` 变成 `'abc'`，再设回 `Length` 对应值 `6` 后字符码是 `97,98,99,0,0,0`（后三位全是 NUL 字符码 0），且把 `Length` 赋成 `-1` 失败并捕获到 `ArgumentOutOfRangeException`，`.Length` 保持 6 不变。
- 属性赋值包装异常与比较陷阱：`capacity_smaller_than_length_setvalue_exception_and_bad_ctor_cap_gt_max` 验证把 `Capacity` 设为小于当前 Length 的值时外层异常 FullName 精确是 `System.Management.Automation.SetValueInvocationException`、内层是 `System.ArgumentOutOfRangeException`，而构造器 `new(10, 5)`（初始容量大于 maxCapacity）抛内层 `ArgumentOutOfRangeException`；设置合法 `Capacity` 对应值 `20` 后容量变为 20 且 Length 保持 6。`equals_content_only_against_stringbuilder_not_ps_eq_or_string_arg` 一次断言了四个容易混淆的结果：两个内容都是 `same` 的不同 StringBuilder 实例之间 `.Equals()` 为 **True**，但 PowerShell 的 `$s1 -eq $s2` 为 **False**，`$s1 -eq "same"` 为 **False**，`$s1.Equals("same")`（把普通字符串传给 Equals）也为 **False**，只有 `$s1.ToString() -eq "same"` 为 True；同时反射确认 `StringBuilder` 上名为 `Equals` 的方法有 2 个（参数分别为 `StringBuilder` 和 `Object`）——传字符串进 `.Equals` 命中的是 `Equals(Object)` 走默认对象相等而非字符序列比较。

## 常见报错与排查对照

下表整理了 PowerShell 里使用 StringBuilder 时最常见的输出异常、比较结果不符和状态不一致现象，并给出对应的处理办法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| '函数本该返回字符串却返回了 Object[] 数组，元素内容还都重复相同 | 函数内多次调用 `.Append` 等返回 StringBuilder 的方法却没吞返回值，同一实例引用多次进入输出管线 | 所有链式或单次 Append 调用前加 `[void]` 或用 `$null =` 接收返回值；函数末尾 `return $sb.ToString()`' |
| '用 `$sb -eq "目标字符串"` 或 `$sb.Equals("文本")` 判断内容总得到 False | StringBuilder 不是 string，PowerShell `-eq` 和 `Equals(Object)` 对字符串不做内容比较 | 改成 `$sb.ToString() -eq "目标字符串"`（或直接对 `.ToString()` 结果做后续判断）' |
| '两个 StringBuilder 对象用 `-eq` 比较返回 False，但 `.Equals()` 却是 True | PS `-eq` 对这两个对象引用走引用比较，而 `.Equals(StringBuilder)` 是 StringBuilder 专门的字符序列内容相等重载 | 统一明确用 `.Equals($otherSb)` 比较两个 SB 内容，或两边都 `.ToString()` 后比较文本' |
| '限制 `MaxCapacity` 后 Append 抛异常，以为 builder 状态没变，结果里面多了半截字符串 | Append 先往当前容量空闲区写字符，撞到容量边界扩容时才检查 MaxCapacity 抛错，已写前缀不回滚 | 追加前用 `if ($sb.Length + $text.Length -gt $sb.MaxCapacity) { throw ... }` 预检；或在 catch 中把 Length 截回旧值' |
| '把 `Length` 改小再改大想恢复原内容，结果末尾变成不可见 NUL 字符 | StringBuilder 截断时真实丢弃尾部字符；Length 增大时只能用默认 `\0`（char 0）填充新位置 | 用 `Remove(index, count)` 删除明确区间；不要用 Length 反复伸缩来撤销修改' |
| '给 Capacity 赋值小于 Length 报错或捕获类型跟预想不同 | 属性 setter 抛的 .NET 异常被 PowerShell 包成 `SetValueInvocationException`（内层 ArgumentOutOfRangeException） | 捕获时优先看 `.Exception.InnerException` 或判断消息中的范围参数错误；先确保 `Capacity >= Length`' |
| '在 Windows 上用 AppendLine 拼好文本交给只认 LF 的工具或哈希计算出现差异 | PS 5.1 / .NET Framework 的 `AppendLine` 默认追加系统换行 `Environment.NewLine`（Windows 为 `\r\n`） | 跨平台文本协议若需固定 LF，显式用 `$sb.Append("line").Append("\n")`（`\n` 用反引号 n 写在 PS 双引号字符串里）统一换行' |

## 进阶实测：超限部分写入回滚、索引器原地改字符、AppendFormat 与快照独立

进阶脚本把 StringBuilder 较少被测试但生产脚本很实用的细节逐一验证：非原子超限写入的精确残留前缀与缓冲空位关系、下标索引 `[i]` 读写 Char、`Append(char[], start, count)` 切片重载与 `AppendFormat` 对齐格式串、`EnsureCapacity` 返回值类型、`ToString` 快照独立性、`Remove`/`Insert` 越界异常保护以及空字符串和 null 追加行为。

```powershell
$ErrorActionPreference = 'Stop'

$t = [System.Text.StringBuilder]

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

function Get-InnerType([scriptblock]$ScriptBlock) {
    try {
        $null = & $ScriptBlock
        return 'NO_ERROR'
    } catch {
        if ($null -ne $_.Exception.InnerException) {
            return $_.Exception.InnerException.GetType().FullName
        }
        return $_.Exception.GetType().FullName
    }
}

Add-Check 'maxcapacity_exceed_append_partially_writes_up_to_capacity_before_throwing' {
    $s4 = $t::new(4, 10)
    $s6 = $t::new(6, 10)
    $err4 = Get-InnerType { $null = $s4.Append('ABCDEFGHIJKLMNO') }
    $err6 = Get-InnerType { $null = $s6.Append('ABCDEFGHIJKLMNO') }
    return ($err4 -eq 'System.ArgumentOutOfRangeException' -and $err6 -eq 'System.ArgumentOutOfRangeException' -and $s4.MaxCapacity -eq 10 -and $s4.Length -eq 4 -and $s4.Capacity -eq 4 -and $s4.ToString() -eq 'ABCD' -and $s6.Length -eq 6 -and $s6.ToString() -eq 'ABCDEF')
}

Add-Check 'maxcapacity_partial_write_preserves_existing_prefix_and_fills_slack' {
    $sb = $t::new(6, 10)
    $null = $sb.Append('xx')
    $null2 = Get-InnerType { $null = $sb.Append('ABCDEFGHIJKLMNO') }
    $sb2 = $t::new(4, 10)
    $err2 = Get-InnerType { $null = $sb2.Append('0123456789ABCDEF', 0, 14) }
    return ($null2 -eq 'System.ArgumentOutOfRangeException' -and $sb.Length -eq 6 -and $sb.ToString() -eq 'xxABCD' -and $err2 -eq 'System.ArgumentOutOfRangeException' -and $sb2.ToString() -eq '0123' -and $sb2.Length -eq 4)
}

Add-Check 'indexer_get_char_and_set_char_in_place' {
    $sb = $t::new('abcd')
    $c0 = $sb[0]
    $sb[0] = [char]'X'
    $after = $sb.ToString()
    return ($c0 -is [char] -and $c0 -eq [char]'a' -and $after -eq 'Xbcd' -and $sb[3] -eq [char]'d')
}

Add-Check 'append_char_array_slice_and_appendformat_alignment_and_zero_pad' {
    $sbA = $t::new()
    $chars = [char[]]@('x', 'y', 'z')
    $null = $sbA.Append($chars, 1, 2)
    $sbF = $t::new()
    $null = $sbF.AppendFormat('{0:D4}-{1,-5}-', 7, 'ab')
    $null = $sbF.AppendFormat('{0}', 'end')
    return ($sbA.ToString() -eq 'yz' -and $sbF.ToString() -eq '0007-ab   -end')
}

Add-Check 'ensurecapacity_returns_int32_capacity_and_keeps_length_unchanged' {
    $sb = $t::new('hi')
    $r = $sb.EnsureCapacity(50)
    return ($r -is [int] -and $r -eq 50 -and $sb.Capacity -eq 50 -and $sb.Length -eq 2 -and $sb.ToString() -eq 'hi')
}

Add-Check 'tostring_snapshot_independent_of_later_mutations_and_substring_overload' {
    $sb = $t::new('0123456789')
    $sub = $sb.ToString(2, 4)
    $snap = $sb.ToString()
    $null = $sb.Append('EXTRA')
    $sameRef = [object]::ReferenceEquals($snap, $sb.ToString())
    return ($sub -eq '2345' -and $snap -eq '0123456789' -and (-not $sameRef) -and $sb.ToString() -eq '0123456789EXTRA')
}

Add-Check 'remove_beyond_length_and_out_of_range_insert_throw_inner_argumentoutofrange' {
    $sb = $t::new('yz')
    $e1 = Get-InnerType { $null = $sb.Remove(0, 99) }
    $e2 = Get-InnerType { $null = $sb.Insert(10, 'q') }
    return ($e1 -eq 'System.ArgumentOutOfRangeException' -and $e2 -eq 'System.ArgumentOutOfRangeException' -and $sb.ToString() -eq 'yz')
}

Add-Check 'replace_range_four_arg_overload_and_no_side_effect_outside_range' {
    $sb = $t::new('aaaa')
    $r = $sb.Replace('a', 'b', 1, 2)
    $v = $sb.ToString()
    return ([object]::ReferenceEquals($r, $sb) -and $v -eq 'abba' -and $sb.Length -eq 4)
}

Add-Check 'function_returning_sb_directly_returns_single_stringbuilder_object_not_unrolled' {
    function RetSbInner() {
        $sb = $t::new('xyz')
        $null = $sb.Append('!')
        return $sb
    }
    $arr = @(RetSbInner)
    return ($arr.Count -eq 1 -and $arr[0].GetType().FullName -eq 'System.Text.StringBuilder' -and $arr[0].ToString() -eq 'xyz!')
}

Add-Check 'append_empty_string_does_not_grow_length_and_append_null_is_noop' {
    $sb = $t::new('ab')
    $c0 = $sb.Capacity
    $null = $sb.Append('')
    $eNull = Get-InnerType { $null = $sb.Append([string]$null) }
    return ($sb.Length -eq 2 -and $sb.Capacity -eq $c0 -and $sb.ToString() -eq 'ab' -and $eNull -eq 'NO_ERROR')
}

if ($script:order.Count -ne 10) { throw "Expected 10 checks, got $($script:order.Count)" }
foreach ($k in $script:order) {
    $v = if ($script:results[$k]) { 'true' } else { 'false' }
    Write-Output "$k=$v"
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
maxcapacity_exceed_append_partially_writes_up_to_capacity_before_throwing=true
maxcapacity_partial_write_preserves_existing_prefix_and_fills_slack=true
indexer_get_char_and_set_char_in_place=true
append_char_array_slice_and_appendformat_alignment_and_zero_pad=true
ensurecapacity_returns_int32_capacity_and_keeps_length_unchanged=true
tostring_snapshot_independent_of_later_mutations_and_substring_overload=true
remove_beyond_length_and_out_of_range_insert_throw_inner_argumentoutofrange=true
replace_range_four_arg_overload_and_no_side_effect_outside_range=true
function_returning_sb_directly_returns_single_stringbuilder_object_not_unrolled=true
append_empty_string_does_not_grow_length_and_append_null_is_noop=true
```

进阶 10 条全部 `true`，按实验逐项给出精确数值结论：

- 超限部分写入的精确边界：`maxcapacity_exceed_append_partially_writes_up_to_capacity_before_throwing` 在 `MaxCapacity` 对应值 `10` 固定下对比初始容量 4 与初始容量 6 两个新 builder，追加同一个 15 字符串 `'ABCDEFGHIJKLMNO'` 都抛内层 `ArgumentOutOfRangeException`，失败后容量没变（仍是 4 和 6）、Length 分别变成 **4** 和 **6**、内容精确为 `'ABCD'` 和 `'ABCDEF'`——可见留在对象里的是「恰好填满原缓冲剩余容量」的那一段字符。`maxcapacity_partial_write_preserves_existing_prefix_and_fills_slack` 进一步构造初始长度 2（内容是 `'xx'`）、容量 6（空位 4）的场景，追加失败后 Length 变成 **6**、完整内容是 **`'xxABCD'`**（原有 2 字符保留 + 新追加的前 4 字符填入空位）；另一个用四参数重载 `Append(str, startIndex, count)` 传 `'0123456789ABCDEF', 0, 14` 在初始容量 4 下失败后内容也是前 4 字符 `'0123'`。这清楚展示了「失败时已拷入当前可用缓冲空位的前缀字符」这一非原子边界——做事务式字符串构建一定要预先记好旧 `Length` 并在异常时 `Length = 旧Length` 截断回滚。
- 下标索引与字符数组切片：`indexer_get_char_and_set_char_in_place` 验证 `$sb[0]` 返回 `[char]` 类型（如 `'abcd'` 读出字符 `'a'`），执行 `$sb[0] = [char]"X"` 后字符串变为 `'Xbcd'`，且 `$sb[3]` 仍是字符 `'d'`（PowerShell 的 `Chars` 索引器属性支持直接 get/set）。`append_char_array_slice_and_appendformat_alignment_and_zero_pad` 确认 `[char[]]@("x","y","z")` 调 `Append($chars, 1, 2)` 只追加下标 1 开始的 2 个字符得到 `'yz'`；`AppendFormat("{0:D4}-{1,-5}-", 7, "ab")` 把整数 7 格式化为 4 位补零 `0007`、字符串 `ab` 左对齐宽度 5 补 3 个空格成 `ab   ` 再拼 `-` 得 `'0007-ab   -'`，链式继续 `AppendFormat("{0}", "end")` 后最终结果为 `'0007-ab   -end'`。注意 `AppendFormat` 同样返回 StringBuilder 引用，不接返回值也会污染管线。
- `EnsureCapacity` 返回值与 `ToString` 快照：`ensurecapacity_returns_int32_capacity_and_keeps_length_unchanged` 调用 `EnsureCapacity(50)` 返回 `System.Int32` 值 **50** 且把 `.Capacity` 提到 50，而 `.Length` 和现有文本 `'hi'` 完全不变——因此调用 `EnsureCapacity` 也要写 `$null = $sb.EnsureCapacity(...)` 或 `[void]` 吞掉返回值，否则这个 int 也会跑进函数输出管线！`tostring_snapshot_independent_of_later_mutations_and_substring_overload` 验证 `ToString(2, 4)` 第二个参数是**截取长度 count 而不是结束下标**（对 `'0123456789'` 从下标 2 取 4 个字符得到 `'2345'`），并且 `.ToString()` 产出的普通 .NET 字符串是独立快照：保存快照后再对 StringBuilder `Append("EXTRA")`，之前保存的快照字符串内容仍是 `'0123456789'` 且与当前 `.ToString()` 不是同一引用（新串变为 `'0123456789EXTRA'`）——这正是「管线里 StringBuilder 对象随时间变，而 `.ToString()` 字符串不变」的根本区别。
- 越界保护、`Replace` 区间重载与单对象返回：`remove_beyond_length_and_out_of_range_insert_throw_inner_argumentoutofrange` 确认对长度 2 的 `'yz'` 执行 `Remove(0, 99)` 或 `Insert(10, "q")`（下标超出合法范围）都抛内层 `ArgumentOutOfRangeException` 且原内容 `'yz'` 保持不变（参数检查在修改前完成，与 MaxCapacity 部分写入不同）。`replace_range_four_arg_overload_and_no_side_effect_outside_range` 用四参重载 `Replace("a", "b", 1, 2)` 在 `'aaaa'` 上只把下标 1 和 2 的两个 `'a'` 换成 `'b'` 得到精确 `'abba'`（首 `'a'` 和尾 `'a'` 不动），返回同一实例引用。`function_returning_sb_directly_returns_single_stringbuilder_object_not_unrolled` 验证函数直接 `return $sb` 时输出管线只有 1 个元素且类型为 `System.Text.StringBuilder`（内容 `'xyz!'`）——再次说明 StringBuilder 不会被管线拆成单个字符，污染管线的元凶是 `.Append()` 等方法本身的返回值而不是 PowerShell 拆箱了 SB。
- 空参数容错：`append_empty_string_does_not_grow_length_and_append_null_is_noop` 确认对 `'ab'` 调 `Append("")` 长度与容量完全不变；而在 PowerShell 里显式传 `$null` 强转为 `[string]`（即 `[string]$null`）给 `Append` 时也没有抛错（返回 `NO_ERROR`），内容仍是 `'ab'`——这是因为 .NET `StringBuilder.Append(string)` 对 `null` 或空字符串本身就是无操作空实现（而 PowerShell 绑定器又把 `$null` 转成了空字符串），所以给 Append 拼可空字段时通常不用担心 null 直接把 builder 搞坏，但拼接结果里该字段位置自然就是空串。

## 注意事项与适用边界

- 在 PowerShell 函数或脚本块里使用 StringBuilder 时，必须排查每一行以 `$sb.` 开头的调用：不仅 `.Append`、`.AppendLine`、`.AppendFormat`、`.Insert`、`.Remove`、`.Replace`、`.Clear` 返回对象本身会污染输出管线，连 `.EnsureCapacity()` 都会返回一个整数进管线——统一在行首加 `[void]` 或 `$null =` 是最稳妥的团队编码规范。
- 如果你拿到别人写的拼接函数返回了 `Object[]`，不要只用 `-join ""` 简单拼接当字符串用（里面可能混有可变引用对象导致内容重复或与预期不符）：应当先修复被调函数内部未捕获的方法返回值；临时排查时可逐个检查数组元素的类型名称是否为 String，把泄漏的 StringBuilder 引用项与真正的字符串结果区分开。
- 跨平台输出换行不要依赖 `AppendLine()` 默认换行符：Windows PowerShell 5.1 与 .NET Framework 下它是 CRLF（字符码 13 加 10），而在 Linux 的 PowerShell 7 下是 LF（字符码 10）；需要固定换行协议（如 HTTP/SSE 用 CRLF、生成给 Unix 的脚本用 LF）时，在 `Append()` 里显式拼接对应字符码的单字符文本最可控。
- `StringBuilder.Equals($otherSb)` 虽然能比较字符序列内容，但千万不要把 StringBuilder 实例直接当哈希表的「按内容去重 key」来用：它的默认 `GetHashCode()` 遵循引用哈希（两个内容相同的不同 SB 实例哈希码不同，且 SB 可变内容一变哈希也失效），做去重 key 请先调用 `.ToString()` 转成不可变字符串再放进字典或 HashSet。
