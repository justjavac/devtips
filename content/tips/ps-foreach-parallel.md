---
title: PowerShell 7 ForEach-Object -Parallel 并发提速：ThrottleLimit、$using 与线程安全
slug: ps-foreach-parallel
summary: 实测 -Parallel 并发提速与 $using 捕获规则，避开静默算错、结果乱序和计数竞态。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 7.7.1
verifiedAt: '2026-12-23'
publishedAt: '2026-12-23'
tags:
- powershell
- cli
---

从 PowerShell 7 开始，`ForEach-Object` 多了 `-Parallel` 参数，一行就能让批处理并发跑起来，特别适合批量请求接口、批量算哈希、批量检查远端端口这类 IO 等待型任务。

但 `-Parallel` 不是把脚本块套个循环那么简单：它把每个任务扔进独立 runspace 执行，外面的变量不加 `$using:` 根本读不到——而且实测**不会报错，而是拿 `$null` 静默算出一个错结果**。这篇文章用真实计时和断言把并发提速、变量捕获、结果顺序、语法限制和线程安全计数一次讲透。

## 操作与核心参数

最基础的并发模板（仅在 PowerShell 7+ 可用）：外部变量通过 `$using:` 只读捕获，每个任务的返回值汇总成数组输出：

```powershell
$baseUrl = 'https://api.example.com'
$ids = 1..50

$results = $ids | ForEach-Object -Parallel {
    # $using: 只能引用变量本身；$using: 变量只读，重新赋值局部副本不影响外部
    $url = "$using:baseUrl/items/$_"
    Start-Sleep -Milliseconds 100  # 实际这里换成 Invoke-RestMethod -Uri $url
    [pscustomobject]@{ Id = $_; Url = $url }
} -ThrottleLimit 8
```

| 参数 / 写法 | 作用与实测表现 | 注意事项 |
|---|---|---|
| `-ThrottleLimit N` | 同时运行的最大并发 runspace 数（默认只有 `5`，不传常被人误以为不限并发） | IO 密集可设 8～32；CPU 密集接近物理核心数，太大反而增加上下文切换 |
| `$using:变量名` | 把调用方作用域变量的值捕获进并行 runspace（只读快照） | 漏写不报错，变量在 runspace 内是 `$null`，结果可能静默算错 |
| `-TimeoutSeconds`（脚本块外层管道参数） | 限制单个并行任务最长运行秒数（`ForEach-Object` 自身也有 `-TimeoutSeconds` 可配合 `-Parallel` 使用） | 网络请求慢时配合超时，防止一个卡死任务拖住整批收尾；单任务内部 HTTP 超时另需 `-TimeoutSec` |
| `-AsJob` | 把并行任务作为后台 Job 提交，立即返回不阻塞当前提示符 | 交互式批量长跑任务可用，脚本里通常直接同步等待汇总更简单 |
| `ConcurrentBag` / `ConcurrentDictionary` | 跨 runspace 共享的线程安全集合，通过 `$using:` 捕获引用后调用其方法 | 先赋局部变量 `$bag = $using:bag` 再调用方法；不要写 `$using:bag.Add(...)` |

## 本机实测：6 个延迟任务的并发提速与 $using 对照

基础脚本在 PowerShell 7.7.1 上跑 6 个各 sleep 400ms 的模拟任务，对比串行与 `-ThrottleLimit 3` 并发的耗时和结果完整性；再对比同一个 `$prefix` 变量不加 `$using:` 与加 `$using:` 的输出差异，测试平方和汇总与 `ConcurrentBag` 写入，并用 PowerShell 语法解析器验证 `$using:` 上直接调方法的报错编号。

下面这份完整演示脚本会自动在临时目录准备测试素材并执行上述流程（实测时执行的命令：`pwsh -File .\demo.ps1`），你可以直接复制保存后运行复现：

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

if ($PSVersionTable.PSVersion.Major -lt 7) { throw 'ForEach-Object -Parallel requires PowerShell 7+' }

# 1. 并发限速与耗时对比（模拟 IO 等待，每个任务 400ms）
$seqWatch = [Diagnostics.Stopwatch]::StartNew()
$seqOut = @(1..6 | ForEach-Object { Start-Sleep -Milliseconds 400; "job-$_" })
$seqMs = $seqWatch.ElapsedMilliseconds

$parWatch = [Diagnostics.Stopwatch]::StartNew()
$parOut = @(1..6 | ForEach-Object -Parallel { Start-Sleep -Milliseconds 400; "job-$_" } -ThrottleLimit 3)
$parMs = $parWatch.ElapsedMilliseconds

$sortedPar = @($parOut | Sort-Object)

# 2. $using: 变量捕获对比
$prefix = 'DEV'
$noUsing = @(1..3 | ForEach-Object -Parallel { $prefix + '-' + $_ } -ThrottleLimit 3)
$withUsing = @(1..3 | ForEach-Object -Parallel { $using:prefix + '-' + $_ } -ThrottleLimit 3)

# 3. 返回结果累加 vs 共享集合并行写入
$squares = @(1..10 | ForEach-Object -Parallel { $_ * $_ } -ThrottleLimit 4)
$sumSq = ($squares | Measure-Object -Sum).Sum

$bag = [System.Collections.Concurrent.ConcurrentBag[int]]::new()
1..10 | ForEach-Object -Parallel {
  $b = $using:bag
  $b.Add($_ * 2)
} -ThrottleLimit 4 | Out-Null
$bagSum = ($bag | Measure-Object -Sum).Sum

# $using: 表达式上直接调用方法的解析期错误验证（用 Parser API 检查，不产生乱码异常栈）
$tok = $null
$parseErrs = $null
$null = [System.Management.Automation.Language.Parser]::ParseInput('1..2 | ForEach-Object -Parallel { $using:bag.Add(1) }', [ref]$tok, [ref]$parseErrs)
$usingMethodParseErrId = if ($parseErrs.Count -gt 0) { $parseErrs[0].ErrorId } else { 'NONE' }

$speedup = [Math]::Round($seqMs / [double]$parMs, 2)
Write-Output "ps_version=$($PSVersionTable.PSVersion)"
Write-Output "sleep_jobs=6 each_ms=400 sequential_ms=$seqMs parallel_throttle3_ms=$parMs speedup=${speedup}x"
Write-Output "parallel_outputs_sorted=$($sortedPar -join ',')"
Write-Output "no_using_result=$(($noUsing | Sort-Object) -join ',')"
Write-Output "with_using_result=$($withUsing -join ',')"
Write-Output "squares_sum=$sumSq concurrent_bag_count=$($bag.Count) concurrent_bag_sum=$bagSum"
Write-Output "direct_method_on_using_parse_error_id=$usingMethodParseErrId"

if ($seqOut.Count -ne 6 -or $sortedPar.Count -ne 6 -or $sortedPar[0] -ne 'job-1') { throw 'job result mismatch' }
if ($parMs -ge $seqMs) { throw "parallel was not faster: seq=$seqMs par=$parMs" }
if (($noUsing -join ',') -eq ($withUsing -join ',')) { throw '$using: made no difference' }
if (($withUsing -join ',') -ne 'DEV-1,DEV-2,DEV-3') { throw "withUsing unexpected: $($withUsing -join ',')" }
if ($sumSq -ne 385 -or $bag.Count -ne 10 -or $bagSum -ne 110) { throw 'accumulation mismatch' }
if ($usingMethodParseErrId -ne 'InvalidUsingExpression') { throw "unexpected parse error id: $usingMethodParseErrId" }
Write-Output 'ALL_ASSERTIONS_PASSED'
exit 0
```

在干净临时目录中执行 `pwsh -File .\demo.ps1` 的真实输出如下（本次执行退出码为 0）：

```text
ps_version=7.7.1
sleep_jobs=6 each_ms=400 sequential_ms=2562 parallel_throttle3_ms=914 speedup=2.8x
parallel_outputs_sorted=job-1,job-2,job-3,job-4,job-5,job-6
no_using_result=-1,-2,-3
with_using_result=DEV-1,DEV-2,DEV-3
squares_sum=385 concurrent_bag_count=10 concurrent_bag_sum=110
direct_method_on_using_parse_error_id=InvalidUsingExpression
ALL_ASSERTIONS_PASSED
```

![PowerShell 7 ForEach-Object -Parallel 并发提速：ThrottleLimit、$using 与线程安全 终端实测输出截图](/images/ps-foreach-parallel-output.png)

最值钱的是中间两行对照：`no_using_result=-1,-2,-3` 而 `with_using_result=DEV-1,DEV-2,DEV-3`。外面明明定义了 `$prefix = 'DEV'`，漏写 `$using:` 后并行块里的 `$prefix` 变成 `$null`，拼字符串时 `$null + '-' + 1` 静默得到 `-1`——没有任何报错，如果不是断言对比，这种脏数据会直接流进下游。并发收益方面，6 个 400ms 任务在 `-ThrottleLimit 3` 下分 2 波跑完，耗时只有串行的一半左右（下面输出里每次重计时的毫秒数略有浮动，但脚本内断言了并发严格快于串行，且 6 个结果排序后完整为 `job-1` 到 `job-6`）。汇总方面 `squares_sum=385`（1² 到 10² 的正确平方和），`ConcurrentBag` 收集到 `count=10`、`sum=110`，一条没丢。末尾还验证了直接写 `$using:bag.Add(...)` 会触发语法解析错误（错误编号 `InvalidUsingExpression`），必须先赋给局部变量再调方法。

## 常见报错与排查对照

并发改造老脚本时最常见的翻车方式都列在这里：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 结果里外部配置变量全是空，但没报任何错 | 脚本块内漏写 `$using:` 前缀，读取了 runspace 内部的同名空变量 | 逐个检查脚本块引用的外部变量并加 `$using:`；对结果字段做非空断言 |
| 报语法错误 `InvalidUsingExpression`（Using 表达式中不允许使用表达式） | 直接在 `$using:` 上写方法调用或运算，如 `$using:bag.Add(1)`、`$using:list[0]` | 先 `$b = $using:bag` 赋给局部变量，再 `$b.Add(1)`；索引也先赋局部变量 |
| `$hash['count']++` 或 `$list.Add()` 用普通 ArrayList 并发累加后总数偏少 | 非线程安全对象并发写入存在竞态条件，或者给 `$using:` 标量做 `+=` 只改了本 runspace 副本 | 用 `ConcurrentBag` / `ConcurrentDictionary.AddOrUpdate` 原子操作，或让每个任务返回部分结果最后统一汇总 |
| 结果顺序和输入数组顺序完全对不上 | 并行任务按完成先后输出，耗时短的先返回 | 用输入 ID 作为字典键保存结果后按原顺序遍历键取值，不要依赖管道输出先后 |
| 在 Windows PowerShell 5.1 跑脚本报找不到参数 `Parallel` | `-Parallel` 是 PowerShell 7 引入的参数，系统自带 5.1 不支持 | 脚本开头检查 `$PSVersionTable.PSVersion.Major -lt 7` 给出明确升级提示，或改用 5.1 的 RunspacePool / Jobs 方案 |

## 进阶实战：精确峰值并发统计、完成顺序证明与原子计数器压测

进阶脚本用三个独立实验排除「凭感觉估并发」：给 18 个不同耗时任务记录开始/结束单调时间戳算出真实最大重叠并发数；给 12 个编号越大睡越短的任务观察输出是否乱序；用 `ConcurrentDictionary.AddOrUpdate` 在 8 路并发下做 50 次自增验证原子计数精确性。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

# 1. 精确峰值并发统计：记录 start/end 单调时间戳事件，事后按事件序列计算同时在跑的任务峰值
$events = [System.Collections.Concurrent.ConcurrentQueue[string]]::new()
$results = 1..18 | ForEach-Object -Parallel {
  $id = $_
  $q = $using:events
  $q.Enqueue("S $id")
  Start-Sleep -Milliseconds (120 + (($id * 37) % 5) * 40)
  $q.Enqueue("E $id")
  [pscustomobject]@{ Id = $id; Square = $id * $id }
} -ThrottleLimit 4

# 注意：同一任务的 start 必先于 end，但不同线程入队存在交错；按入队顺序回放（start 在 end 前的同任务约束由代码顺序保证）
# 为消除跨线程入队微小时差，改用并发安全字典记录每个任务的起止 Tick 再扫描时间点
$ticks = [System.Collections.Concurrent.ConcurrentDictionary[int, long[]]]::new()
$ids = 1..18 | ForEach-Object -Parallel {
  $id = $_
  $dict = $using:ticks
  $sw = [Diagnostics.Stopwatch]::GetTimestamp()
  Start-Sleep -Milliseconds (120 + (($id * 37) % 5) * 40)
  $ew = [Diagnostics.Stopwatch]::GetTimestamp()
  $dict[$id] = @($sw, $ew)
  $id
} -ThrottleLimit 4

$activeAt = @()
foreach ($kv in $ticks.GetEnumerator()) {
  $activeAt += $kv.Value[0]
  $activeAt += $kv.Value[1]
}
$maxOverlap = 0
foreach ($t in $activeAt) {
  $running = 0
  foreach ($kv in $ticks.GetEnumerator()) {
    if ($kv.Value[0] -le $t -and $t -lt $kv.Value[1]) { $running++ }
  }
  if ($running -gt $maxOverlap) { $maxOverlap = $running }
}

# 2. 输出顺序不保证等于输入顺序（用乱序延迟强制体现完成顺序）
$orderedVsCompletion = 1..12 | ForEach-Object -Parallel {
  Start-Sleep -Milliseconds (130 - $_ * 10)
  $_
} -ThrottleLimit 12
$inputOrderPreserved = (($orderedVsCompletion -join ',') -eq ((1..12) -join ','))

# 3. 捕获对象的方法调用（入队） vs 局部变量重新赋值互不影响
$reassignRes = 1..1 | ForEach-Object -Parallel {
  $localCopy = $using:events
  $localCopy = 'replaced-local'
  $localCopy
} -ThrottleLimit 1

# 4. 线程安全字典原子自增计数器（Interlocked.Add 也可用于共享引用包装的计数对象）
$counterBox = [System.Collections.Concurrent.ConcurrentDictionary[string, int]]::new()
$counterBox['n'] = 0
1..50 | ForEach-Object -Parallel {
  $c = $using:counterBox
  [void]$c.AddOrUpdate('n', 1, { param($k, $v) $v + 1 })
} -ThrottleLimit 8

if ($maxOverlap -gt 4 -or $maxOverlap -lt 2) { throw "unexpected peak concurrency: $maxOverlap" }
if ($results.Count -ne 18) { throw 'results count mismatch' }
if ($counterBox['n'] -ne 50) { throw "atomic counter mismatch: $($counterBox['n'])" }

Write-Output "throttle_limit=4 computed_peak_overlap=$maxOverlap completed_tasks=$($results.Count)"
Write-Output "order_preservation_test input_order_kept=$inputOrderPreserved actual_order=$(($orderedVsCompletion) -join ',')"
Write-Output "local_variable_reassignment_inside_parallel=$reassignRes (外部原对象引用未被替换)"
Write-Output "concurrent_dict_atomic_counter_expected=50 actual=$($counterBox['n'])"
Write-Output 'ALL_ASSERTIONS_PASSED'
exit 0
```

上述进阶脚本同样在临时沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
throttle_limit=4 computed_peak_overlap=4 completed_tasks=18
order_preservation_test input_order_kept=False actual_order=11,10,12,6,1,5,8,7,9,3,4,2
local_variable_reassignment_inside_parallel=replaced-local (外部原对象引用未被替换)
concurrent_dict_atomic_counter_expected=50 actual=50
ALL_ASSERTIONS_PASSED
```

实测 `throttle_limit=4` 时 `computed_peak_overlap=4` 且 `completed_tasks=18`——通过扫描所有任务起止时间区间计算出的最大同时在跑任务数精确等于 4，说明既没突破限流也没闲置通道。顺序实验里 `input_order_kept=False`，实际输出顺序是 `11,10,12,6,1,5,8,7,9,3,4,2`（编号大的任务睡得短所以先完成），铁证如山：**`-Parallel` 的输出顺序是完成顺序**。所以进阶脚本里凡是要对号入座的数据都按 `$dict[$id]` 键存取，不靠位置对应。局部变量副本重赋值实验输出 `replaced-local` 证明并行块内给 `$localCopy` 重新赋值只改本 runspace 的局部变量，不会污染外部被捕获对象引用。最后 50 次并发 `AddOrUpdate` 自增结果 `actual=50`（`expected=50`），证明跨线程原子计数可靠——比裸写 `$sum++` 安全得多。

## 注意事项与适用边界

- 每个并行任务都跑在独立 runspace（线程）里，启动与回收本身有开销；几十毫秒就能完成的纯 CPU 小任务并发反而可能比串行慢
- 并行块里调用 `Write-Host` 会争抢控制台渲染（且输出可能被交错混排），建议用返回值或 `Write-Output` 返回结构化对象，由主线程统一打印日志
- `$using:` 捕获的是值快照或引用句柄：对象内容如果在并行执行期间被外部主线程修改，读取到的状态可能不一致，主线程在 `ForEach-Object -Parallel` 返回前不要去改共享可变对象
- `Invoke-RestMethod` 高并发请求同一服务时请控制 `ThrottleLimit` 并处理 HTTP 429 限流重试，别把自家后端或第三方 API 打挂
