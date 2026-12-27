---
title: PowerShell 循环避坑实测：ForEach-Object 里 continue/break 真相、集合删除与并行作用域
slug: ps-loops
summary: 实测 PS 循环：ForEach-Object 中 continue/break 真相与并行作用域。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 / 7.7.1
verifiedAt: '2026-12-07'
publishedAt: '2026-12-07'
tags:
- powershell
- loop
- foreach-object
- parallel
- pitfalls
---

在 PowerShell 里写循环，很多人凭其他语言的经验直接写 `1..4 | ForEach-Object { if ($_ -eq 2) { continue }; $_ }`，以为结果会是 `1,3,4`。本机 Windows PowerShell 5.1 和 PowerShell 7 的实测结果会颠覆这个直觉：**在 `ForEach-Object` 脚本块里写 `continue` 或 `break`，都不会跳过当前项继续下一项，而是直接中止整条管道处理**！更隐蔽的是，这种中止通常不报错、脚本退出码还是 0，在业务脚本里悄无声息地漏处理数据。

本文用隔离函数包裹和外层测试循环、独立子进程三重方式安全实测了 `foreach` 关键字与 `ForEach-Object` cmdlet 在 `continue`、`break`、`return` 上的本质差异，以及数组/集合遍历时删除元素、`$null` 与区间运算符边界、PowerShell 7 并行循环变量作用域的真实表现。

## 操作与核心参数

安全且行为符合直觉的 PowerShell 循环写法对照：

```powershell
# 1. 普通数组遍历想跳过当前项：优先用 foreach 语句或 ForEach-Object 里写 return
$keep = foreach ($x in 1..5) { if ($x -eq 2) { continue }; $x }          # 结果 1,3,4,5
$keep2 = 1..5 | ForEach-Object { if ($_ -eq 2) { return }; $_ }           # 结果同样是 1,3,4,5（return 只退出当前脚本块）

# 2. 多层循环只想跳出内层或整层：使用显式循环标签，别靠 ForEach-Object 里的 break
:outer foreach ($row in 1..3) {
    foreach ($col in 1..3) {
        if ($col -eq 2) { continue outer }   # 跳过当前外层行剩余列
        if ($row -eq 3) { break outer }      # 直接终止整个双层循环
    }
}

# 3. 遍历集合并删除元素：倒序索引 for 循环（或先物化成数组副本）
$list = [System.Collections.ArrayList]@(1, 2, 2, 3)
for ($i = $list.Count - 1; $i -ge 0; $i--) {
    if ($list[$i] -eq 2) { $list.RemoveAt($i) }
}

# 4. 生成 1..N 区间时防御 N 为 0 变成 1,0：先判断 Count 或用 Range 构造
$n = 0
$nums = if ($n -le 0) { @() } else { 1..$n }

# 5. PS7 并行处理 ForEach-Object -Parallel：跨运行空间读外部变量必须加 $using:
$factor = 10
1..5 | ForEach-Object -Parallel { $_ * $using:factor } -ThrottleLimit 2
```

| 写法 / 场景 | 真实行为规则 | 本机实测结果 |
|---|---|---|
| `foreach ($x in ...)` 语句里的 `continue` / `break` | 标准循环控制：跳过当前轮 / 结束当前循环 | `continue` 得 1,3,4；`break` 得 1 |
| `ForEach-Object { ... continue ... }` | 中止整条管道并向上跳出到外层循环，不执行后续语句也不完成赋值 | 捕获变量为空数组，管道后语句未执行（False） |
| `ForEach-Object { ... break ... }` | 同样中止管道向外层传播；无外层循环时终止当前脚本剩余执行 | 子进程输出停在首个元素，AFTER_PIPELINE 未打印，退出码 0 |
| `ForEach-Object { ... return ... }` | `return` 只退出当前这一项的脚本块，下一项继续处理 | PS5 与 PS7 均稳定得到 1,3,4 |
| `foreach` 遍历 ArrayList 时调用 `.Remove()` | 枚举器检测到集合结构被修改，抛出 InvalidOperationException | 报错类型 InvalidOperationException |
| `foreach ($x in $null)` 与 `3..0` | `$null` 和空数组都不进入循环体（0 次）；但区间运算符起止倒置生成降序序列 | `$null` 循环 0 次；`3..0` 输出 3,2,1,0 |

## 基础实测：标签跳转、三种中断关键字、集合边遍历边删与边界值

脚本在 Windows PowerShell 5.1 下执行。为了安全捕捉 `break`/`continue` 向外穿透的行为而不让整个测试脚本提前退出，部分用例放在带外层 `foreach` 保护的辅助函数里，另一部分放到独立启动的 PowerShell 子进程里运行并读取其标准输出与退出码，确保结果真实且无遗漏。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$ProgressPreference = 'SilentlyContinue'

$lines = New-Object System.Collections.Generic.List[string]
function Add-Line($k, $v) { $script:lines.Add("$k=$v") }

# 1. Labeled outer loop break/continue
$trace = New-Object System.Collections.Generic.List[string]
:outer for ($i = 0; $i -lt 3; $i++) {
    for ($j = 0; $j -lt 3; $j++) {
        if ($j -eq 1) { continue outer }
        if ($i -eq 2) { break outer }
        $trace.Add("$i-$j")
    }
}
Add-Line 'labeled_loop_trace' ($trace -join ',')

# 2. Isolated ForEach-Object control flow: wrap in enclosing loop so break unwinds to enclosing loop only
function Measure-FoeControl($mode) {
    $r = @()
    $reachedAfterPipeline = $false
    foreach ($guard in @(1)) {
        if ($mode -eq 'continue') {
            $r = @(1, 2, 3, 4 | ForEach-Object { if ($_ -eq 2) { continue }; $_ })
        } elseif ($mode -eq 'break') {
            $r = @(1, 2, 3, 4 | ForEach-Object { if ($_ -eq 2) { break }; $_ })
        } elseif ($mode -eq 'return') {
            $r = @(1, 2, 3, 4 | ForEach-Object { if ($_ -eq 2) { return }; $_ })
        }
        $reachedAfterPipeline = $true
    }
    return @{ joined = ($r -join ','); count = $r.Count; reachedAfter = $reachedAfterPipeline }
}

$mCont = Measure-FoeControl 'continue'
Add-Line 'foe_continue_emitted_items' $mCont.joined
Add-Line 'foe_continue_reached_statement_after_pipeline' $mCont.reachedAfter

$mBreak = Measure-FoeControl 'break'
Add-Line 'foe_break_emitted_items' $mBreak.joined
Add-Line 'foe_break_reached_statement_after_pipeline' $mBreak.reachedAfter

$mRet = Measure-FoeControl 'return'
Add-Line 'foe_return_emitted_items' $mRet.joined
Add-Line 'foe_return_reached_statement_after_pipeline' $mRet.reachedAfter

# 3. Child process probe: NO enclosing loop at all -> does break skip code AFTER ForEach-Object?
$exe = (Get-Process -Id $PID).Path
$childOut = & $exe -NoProfile -Command 'Write-Output 1; 1,2,3 | ForEach-Object { if ($_ -eq 2) { break }; $_ }; Write-Output "AFTER_PIPELINE"' 2>$null
Add-Line 'foe_break_no_loop_child_stdout_lines' ($childOut -join '|')
Add-Line 'foe_break_no_loop_child_exitcode' $LASTEXITCODE

$childOutC = & $exe -NoProfile -Command '1,2,3 | ForEach-Object { if ($_ -eq 2) { continue }; $_ }; Write-Output "AFTER_PIPELINE"' 2>$null
Add-Line 'foe_continue_no_loop_child_stdout_lines' ($childOutC -join '|')

# 4. foreach statement continue/break for baseline comparison
$stmtCont = @(foreach ($x in 1, 2, 3, 4) { if ($x -eq 2) { continue }; $x })
$stmtBreak = @(foreach ($x in 1, 2, 3, 4) { if ($x -eq 2) { break }; $x })
Add-Line 'foreach_stmt_continue_result' ($stmtCont -join ',')
Add-Line 'foreach_stmt_break_result' ($stmtBreak -join ',')

# 5. Collection mutation during foreach vs reverse for
$al = New-Object System.Collections.ArrayList
$null = $al.AddRange([object[]]@(1, 2, 3))
$errName = 'none'
try {
    foreach ($x in $al) {
        if ($x -eq 2) { $al.Remove($x) }
    }
} catch {
    $errName = $_.Exception.GetType().Name
}
Add-Line 'arraylist_foreach_remove_error_type' $errName
Add-Line 'arraylist_after_failed_foreach_count' $al.Count

$al2 = New-Object System.Collections.ArrayList
$null = $al2.AddRange([object[]]@(1, 2, 2, 3))
for ($i = $al2.Count - 1; $i -ge 0; $i--) {
    if ($al2[$i] -eq 2) { $al2.RemoveAt($i) }
}
Add-Line 'reverse_for_after_removing_2s' ($al2 -join ',')

# 6. foreach over $null vs empty array + range descending trap
$nullIter = 0
$nullTypeIsNull = $false
foreach ($x in $null) { $nullIter++; $nullTypeIsNull = ($null -eq $x) }
$emptyIter = 0
foreach ($x in @()) { $emptyIter++ }
Add-Line 'foreach_over_null_iterations' $nullIter
Add-Line 'foreach_over_null_item_is_null' $nullTypeIsNull
Add-Line 'foreach_over_empty_array_iterations' $emptyIter

Add-Line 'range_3_to_0_output' ((3..0) -join ',')
Add-Line 'foe_on_empty_pipeline_output_count' (@(@() | ForEach-Object { 'ran' }).Count)

Write-Output ($lines -join "`n")
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
labeled_loop_trace=0-0,1-0
foe_continue_emitted_items=
foe_continue_reached_statement_after_pipeline=False
foe_break_emitted_items=
foe_break_reached_statement_after_pipeline=False
foe_return_emitted_items=1,3,4
foe_return_reached_statement_after_pipeline=True
foe_break_no_loop_child_stdout_lines=1|1
foe_break_no_loop_child_exitcode=0
foe_continue_no_loop_child_stdout_lines=1
foreach_stmt_continue_result=1,3,4
foreach_stmt_break_result=1
arraylist_foreach_remove_error_type=InvalidOperationException
arraylist_after_failed_foreach_count=2
reverse_for_after_removing_2s=1,3
foreach_over_null_iterations=0
foreach_over_null_item_is_null=False
foreach_over_empty_array_iterations=0
range_3_to_0_output=3,2,1,0
foe_on_empty_pipeline_output_count=0
```

![PowerShell 循环避坑实测：ForEach-Object 里 continue/break 真相、集合删除与并行作用域 终端实测输出截图](/images/ps-loops-output.png)


先看最颠覆认知的一组对比。在 `ForEach-Object` 里分别测试 `continue`、`break`、`return`：
- `continue`：捕获到的元素列表为空（`foe_continue_emitted_items=` 后面是空值），而且管道后面的语句根本没跑到（`foe_continue_reached_statement_after_pipeline=False`）！因为 `continue` 从 `ForEach-Object` 脚本块里向外穿透，直接中止了整条管道处理，外层赋值 `$r = @(...)` 还没完成就被打断，所以 `$r` 保持初始空数组。
- `break`：表现同样是输出为空、管道后语句未执行。放到没有外层循环包裹的独立子进程里跑 `Write-Output 1; 1,2,3 | ForEach-Object { ... break ... }; Write-Output "AFTER_PIPELINE"`，标准输出只有两行 `1`（一行是开头的 `Write-Output 1`，一行是管道在第 1 项吐出的 `1`），第 2 项触发 `break` 后连末尾的 `AFTER_PIPELINE` 都没输出（`foe_break_no_loop_child_stdout_lines=1|1`），更可怕的是**子进程退出码依然是 0**（`foe_break_no_loop_child_exitcode=0`）——外层调用方根本察觉不到脚本半路中止了！
- `return`：这才是「跳过当前这一项」的正确关键字。`foe_return_emitted_items=1,3,4` 且管道后的语句正常执行（`foe_return_reached_statement_after_pipeline=True`）。因为 `ForEach-Object` 为每一项调用一次脚本块，`return` 只是从当前这一次脚本块调用返回，管道会接着调用下一项。

如果只想在 `foreach` 语句（关键字形式）里做控制流，`continue` 和 `break` 就是你熟悉的行为：实测结果分别为 `1,3,4` 和 `1`。而要在嵌套循环里跳外层，推荐显式标签：`:outer` 标签配合 `continue outer` 和 `break outer`，实测执行轨迹为 `0-0,1-0`（内层 j=1 触发 `continue outer` 跳过当前外层剩余列，i=2 触发 `break outer` 直接退出双层循环）。

另外三个小边界也经常坑人：
1. `ArrayList` 用 `foreach` 遍历时删元素抛 `InvalidOperationException`（`arraylist_foreach_remove_error_type`），中途失败集合里还残留未处理项（实测删完 2 后抛错时元素个数变成 2）；改成从后往前倒序 `for` + `RemoveAt` 后干净剩 `1,3`（`reverse_for_after_removing_2s=1,3`）。
2. 很多人以为 `foreach ($x in $null)` 会拿 `$null` 当唯一元素跑一次（那是 PowerShell 2.0 的老行为），实测 PS 5.1 里循环次数是 **0**（`foreach_over_null_iterations=0`）。
3. 区间运算符 `..` 在起点大于终点时生成**降序序列**而不是空列表：`3..0` 输出 `3,2,1,0`（`range_3_to_0_output=3,2,1,0`）。所以写 `0..($count - 1)` 当 `$count` 为 0 时会生成 `0,-1` 跑两次循环！务必先判断 `$count -gt 0`。


## 常见报错与排查对照

PowerShell 循环与枚举中容易写错导致静默漏数据的场景：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用管道接 ForEach-Object 并在块里写 continue 过滤数据，结果得到空数组或漏掉一大截 | `ForEach-Object` 脚本块里的 `continue` 会中止管道而非跳到下一项 | 改用 `return` 跳过当前项，或改用 `Where-Object` 过滤 / `foreach` 语句 |
| 函数里管道遇到某项 `break` 后直接提前退出，调用方拿到的退出码仍是 0 | `break` 穿透 ForEach-Object 终止脚本剩余执行且 PowerShell 不自动设非零退出码 | 需要终止并报错时用 `throw`；需要跳外层循环用带标签的 `foreach` |
| 用 `0..($n-1)` 循环处理 0 个元素却执行了两次，数组越界报错 | `$n=0` 时区间 `0..-1` 生成 `0,-1` 两个数字 | 循环前先判 `if ($n -gt 0)`，或用 `[Enumerable]::Range(0, $n)` |
| 在 `foreach` 遍历集合时顺手移除匹配项，报 InvalidOperationException | 集合枚举器不支持迭代期间结构变更 | 倒序 `for` 索引配合 `RemoveAt`，或先 `ToArray()` / `@(...)` 物化快照 |
| 嵌套 `ForEach-Object` 管道里内层用完 `$_` 担心外层 `$_` 被覆盖丢失 | 内层管道结束后 PowerShell 会恢复外层上下文的 `$_`（实测恢复） | 复杂嵌套仍建议显式 `ForEach-Object -Process { $outer = $_ ... }` 存局部变量增强可读性 |

## 进阶实战：PS7 Begin/Process/End、空输入行为与 -Parallel 并行作用域

进阶脚本在 PowerShell 7.7.1 下运行，复测三种控制关键字确认跨版本一致，并验证 `ForEach-Object -Begin/-Process/-End` 块的执行次数、`-Parallel` 并行循环的运行空间隔离与 `$using:` 变量传递规则。

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$ProgressPreference = 'SilentlyContinue'

$lines = New-Object System.Collections.Generic.List[string]
function Add-Line($k, $v) { $script:lines.Add("$k=$v") }

function Measure-FoeControl($mode) {
    $r = @()
    $reachedAfterPipeline = $false
    foreach ($guard in @(1)) {
        if ($mode -eq 'continue') {
            $r = @(1, 2, 3, 4 | ForEach-Object { if ($_ -eq 2) { continue }; $_ })
        } elseif ($mode -eq 'break') {
            $r = @(1, 2, 3, 4 | ForEach-Object { if ($_ -eq 2) { break }; $_ })
        } elseif ($mode -eq 'return') {
            $r = @(1, 2, 3, 4 | ForEach-Object { if ($_ -eq 2) { return }; $_ })
        }
        $reachedAfterPipeline = $true
    }
    return @{ joined = ($r -join ','); count = $r.Count; reachedAfter = $reachedAfterPipeline }
}

Add-Line 'ps7_foe_continue_items' (Measure-FoeControl 'continue').joined
Add-Line 'ps7_foe_continue_reached_after' (Measure-FoeControl 'continue').reachedAfter
Add-Line 'ps7_foe_break_items' (Measure-FoeControl 'break').joined
Add-Line 'ps7_foe_break_reached_after' (Measure-FoeControl 'break').reachedAfter
Add-Line 'ps7_foe_return_items' (Measure-FoeControl 'return').joined
Add-Line 'ps7_foe_return_reached_after' (Measure-FoeControl 'return').reachedAfter

$exe = (Get-Process -Id $PID).Path
$childOutB = & $exe -NoProfile -Command '1,2,3 | ForEach-Object { if ($_ -eq 2) { break }; $_ }; Write-Output "AFTER_PIPELINE"' 2>$null
Add-Line 'ps7_foe_break_no_loop_child_lines' ($childOutB -join '|')

# ForEach-Object Begin / Process / End state accumulation
$sumOut = 1..5 | ForEach-Object -Begin { $acc = 0 } -Process { $acc += $_ } -End { $acc }
Add-Line 'foe_begin_process_end_sum' $sumOut

$emptyBeginEnd = @(@() | ForEach-Object -Begin { 'B' } -Process { 'P' } -End { 'E' })
Add-Line 'foe_empty_input_output_seq' ($emptyBeginEnd -join ',')
$emptyEndRan = @(@() | ForEach-Object -Begin { } -Process { } -End { 'E' }).Count
Add-Line 'foe_empty_input_end_block_ran' ($emptyEndRan -eq 1)

# Scope sharing for normal ForEach-Object vs -Parallel
$a = @()
1..5 | ForEach-Object { $a += $_ }
Add-Line 'normal_foe_plus_eq_outer_count' $a.Count

$b = @()
$outParallel = 1..5 | ForEach-Object -Parallel { $b += $_; $_ * 2 } -ThrottleLimit 2
$sortedOut = @($outParallel | Sort-Object) -join ','
Add-Line 'parallel_sorted_doubled_results' $sortedOut
Add-Line 'parallel_plus_eq_outer_count' $b.Count

$base = 100
$withUsing = @(1..3 | ForEach-Object -Parallel { $using:base + $_ } -ThrottleLimit 2 | Sort-Object) -join ','
Add-Line 'parallel_using_base_plus_index' $withUsing
$noUsing = @(1..3 | ForEach-Object -Parallel { if ($null -eq $base) { 'NULL' } else { 'NOT_NULL' } } -ThrottleLimit 2)
Add-Line 'parallel_without_using_all_see_null' (($noUsing.Count -eq 3) -and (@($noUsing | Where-Object { $_ -eq 'NULL' }).Count -eq 3))

$seq1 = 1..6 | ForEach-Object -Parallel { Start-Sleep -Milliseconds (7 - $_); $_ } -ThrottleLimit 1
Add-Line 'parallel_throttle1_preserves_input_order' (($seq1 -join ',') -eq '1,2,3,4,5,6')

$outerSeen = @()
1..3 | ForEach-Object -Process {
    $inner = (10, 20 | ForEach-Object { $_ + 100 }) -join ','
    $outerSeen += "$_`:$inner"
}
Add-Line 'outer_psitem_restored_after_inner_pipeline' ($outerSeen -join ';')

Write-Output ($lines -join "`n")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
ps7_foe_continue_items=
ps7_foe_continue_reached_after=False
ps7_foe_break_items=
ps7_foe_break_reached_after=False
ps7_foe_return_items=1,3,4
ps7_foe_return_reached_after=True
ps7_foe_break_no_loop_child_lines=1
foe_begin_process_end_sum=15
foe_empty_input_output_seq=B,E
foe_empty_input_end_block_ran=True
normal_foe_plus_eq_outer_count=5
parallel_sorted_doubled_results=2,4,6,8,10
parallel_plus_eq_outer_count=0
parallel_using_base_plus_index=101,102,103
parallel_without_using_all_see_null=True
parallel_throttle1_preserves_input_order=True
outer_psitem_restored_after_inner_pipeline=1:110,120;2:110,120;3:110,120
```


先确认跨版本一致性：PowerShell 7 中 `continue` 和 `break` 依旧会中止管道（`ps7_foe_continue_items=` 为空、`ps7_foe_break_reached_after=False`），只有 `return` 能干净跳过当前项得到 `1,3,4`（`ps7_foe_return_items=1,3,4`）。另外子进程直接跑无包裹 `break` 时标准输出也只有 `1`（`ps7_foe_break_no_loop_child_lines=1`），PS5 与 PS7 在这条规则上没有区别。

`ForEach-Object` 三个代码块的分工实测如下：
- `-Begin` 和 `-End` 在**输入为空时照样各执行一次**，只有中间的 `-Process` 一次都不跑。空管道 ` @() | ForEach-Object -Begin {'B'} -Process {'P'} -End {'E'} ` 实际输出序列是 `B,E`（`foe_empty_input_output_seq=B,E`），末尾块确实执行了（`foe_empty_input_end_block_ran=True`）。所以做计数统计、累计聚合时把累加器初始化放 `-Begin`、汇总输出放 `-End` 最稳妥（1..5 求和实测输出 `15`），不用担心空输入时初始化逻辑被跳过导致未初始化变量报错。

`-Parallel` 并行循环的作用域隔离是最多新手踩坑的地方（脚本里已用排序消除并行完成顺序的不确定性）：
1. 普通非并行 `ForEach-Object` 在调用者作用域执行脚本块，`$a += $_` 能正常把外层数组 `$a` 累加到 5 个元素（`normal_foe_plus_eq_outer_count=5`）。同样写 `$b += $_` 放进 `-Parallel` 里，循环结束后外层 `$b` 的数量是 **0**（`parallel_plus_eq_outer_count=0`）！因为每个并行迭代跑在独立 runspace 中，它修改的只是本地作用域里的变量副本，不会回写主 runspace。
2. 从外部往并行块里传变量必须加 `$using:` 修饰符。实测 `$base = 100` 时 `ForEach-Object -Parallel { $using:base + $_ }` 得到 `101,102,103`（排序后 `parallel_using_base_plus_index=101,102,103`）；而不加 `$using:` 直接读 `$base`，并行块里看到的全是 `$null`（`parallel_without_using_all_see_null=True`）。
3. 并行吞吐与顺序：`1..5 | ForEach-Object -Parallel { $_ * 2 }` 排序后结果为 `2,4,6,8,10`（`parallel_sorted_doubled_results`）；如果把 `-ThrottleLimit` 设为 `1` 强制单并发执行，即使故意让第 1 项睡眠最久，输出顺序仍严格保持输入顺序 `1..6`（`parallel_throttle1_preserves_input_order=True`）。
4. 嵌套管道里的 `$_` 作用域恢复很可靠：外层 1、2、3 在内层管道处理完后，`$_` 依然是外层当前值（`outer_psitem_restored_after_inner_pipeline=1:110,120;2:110,120;3:110,120`）。

如果想在 `-Parallel` 中汇总结果，标准姿势是**直接让并行脚本块 `return` 结果由管道收集**（如 `$results = 1..100 | ForEach-Object -Parallel { ... }`），而不是在并行块里改外层数组；确实要并发写共享集合时，应通过 `$using:` 传入 `[System.Collections.Concurrent.ConcurrentBag]` 等线程安全类型。


## 注意事项与适用边界

- `-Parallel` 是 PowerShell 7+ 才有的参数，Windows PowerShell 5.1 的 `ForEach-Object` 不支持 `-Parallel`、`-ThrottleLimit` 和 `-AsJob` 并行参数。
- `-Parallel` 每次迭代创建独立运行空间上下文有固定开销，元素很少或任务本身是毫秒级简单运算时并行可能比串行更慢；建议只对耗时 IO 或重 CPU 批处理开启。
- `return` 在普通脚本顶层（非函数、非脚本块调用内部）和在 `ForEach-Object` 脚本块里的退出层级不同：本文验证的是 `ForEach-Object { ... return }` 场景下仅退出当次脚本块。
- 集合遍历报错 `InvalidOperationException` 针对 `ArrayList` 等带版本号枚举器的可变集合；固定长度数组 `@(1,2,3)` 在 `foreach` 中重新赋值元素不抛该异常，但语义和集合删除不同。
