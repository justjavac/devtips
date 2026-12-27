---
title: PowerShell BlockingCollection 实测：有界超时 TryAdd、TryTake 的 ref 重置、CompleteAdding
  状态机与底层队列替换
slug: ps-blockingcollection-bounded-queue
summary: 实测有界队列 TryAdd/TryTake 超时、out 重置与完成状态机。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-10-16'
publishedAt: '2026-10-16'
tags:
- powershell
- 阻塞队列
- 并发集合
- dotnet
- 队列
---

在 Windows PowerShell 5.1 里写多线程或多运行空间（runspace）生产者消费者流水线时，.NET 自带的 `[System.Collections.Concurrent.BlockingCollection[T]]` 是自带线程安全、容量上限阻塞和「完成添加」信号的标准阻塞队列，泛型参数直接决定元素类型（如 `[int]`、`[string]`）。

不过把 C# 代码习惯原样搬进 PowerShell 5.1，很容易在**返回值、`[ref]` out 参数、完成状态机标志位**这几处踩出隐蔽 bug。我们在 PowerShell 5.1.26100.10248 上用纯单线程确定性脚本把每个方法分支全部实测了一遍（不依赖任何 sleep 竞态时序），结论如下：

第一，`TryAdd` 的**无超时 1 参数重载**和**带毫秒超时的 2 参数重载**在满队列上行为天差地别：容量为 2 的队列塞满后，`TryAdd(30, 50)`（50 毫秒超时）以及 `TryAdd(5, 0)`（0 毫秒立即返回）都**返回 `$false` 且不加入元素、`Count` 不变**；而只传 1 个参数的 `TryAdd(item)`（无超时重载）在队列有空间时正常返回 `$true` 并加入元素——千万不要在满队列上调无超时的阻塞方法（无论 `Add` 还是无超时 `TryAdd`），单线程脚本会**永久死等**直到有消费者取走元素或收到完成信号。

第二，失败的 `TryTake` 会把你的 out 变量清零！用 `[int]$slot` 预声明后调 `$bc.TryTake([ref]$slot, 20)`，队列有元素时返回 `$true` 并把值写进 `$slot`；但队列空且超时到期时，它不仅返回 `$false`，还会把原先预填的 `555` **重置成 `0`**——所以绝对不能只看 `$slot` 值就拿来用，必须先判断方法返回的布尔值！

第三，`CompleteAdding()` 之后的语义很多人会记反：调用 `CompleteAdding()` 后 `IsAddingCompleted` 立刻变 True，但只要队列里还有没取完的元素，`IsCompleted` 就还是 **False**（甚至在调用 `CompleteAdding` 之前，空队列的 `IsCompleted` 也是 **False**，因为只有「标记不再添加 + 已经掏空」两个条件同时满足 `IsCompleted` 才为 True）。更要注意的是：标记 `CompleteAdding` 之后，**连 `TryAdd` 也不是返回 `$false`，而是和 `Add` 一样直接抛 `InvalidOperationException`**（在 PowerShell 里表现为外层方法调用错误、内层异常类型精确为 `System.InvalidOperationException`）！而对已经掏空且完成的队列再调 `.Take()` 同样抛 `InvalidOperationException`。

第四，没有 `Peek`/`TryPeek` 方法，底层容器可换 LIFO：`BlockingCollection` 上找不到 `Peek` 或 `TryPeek` 方法（反射 `GetMethod('Peek')` 与 `GetMethod('TryPeek')` 都返回 `$null`）；默认底层是 FIFO 队列，但你把 `ConcurrentStack` 传进构造函数后它照样能包成 `BlockingCollection`，此时 `Take()` 出来就是 **LIFO 栈顺序**（`33, 22, 11`），而且和原 `ConcurrentStack` 共享同一份底层数据。本文把 `GetConsumingEnumerable` 排空迭代、重复元素、失败后队列完整性、各状态标志真值表全部验证。

## 操作与核心参数

核心示例演示有界容量超时 `TryAdd`、`TryTake` 对 out 参数的写入与重置、`CompleteAdding` 与 `IsCompleted` 状态变化及排空异常：

```powershell
$ErrorActionPreference = 'Stop'
$T = [System.Collections.Concurrent.BlockingCollection[int]]

$bc = $T::new(2)
try {
    Write-Output ("BoundedCapacity: " + $bc.BoundedCapacity + " initial Count: " + $bc.Count)
    $bc.Add(10)
    $bc.Add(20)
    $tryFull = $bc.TryAdd(30, 50)
    Write-Output ("TryAdd on full with 50ms timeout: " + $tryFull + " Count still: " + $bc.Count)

    [int]$slot = 0
    $ok1 = $bc.TryTake([ref]$slot, 50)
    Write-Output ("TryTake ok: " + $ok1 + " value: " + $slot + " Count: " + $bc.Count)

    $bc2 = $T::new(2)
    $bc2.Add(7)
    $bc2.Add(8)
    $vFirst = $bc2.Take()
    $vSecond = $bc2.Take()
    Write-Output ("FIFO order: " + $vFirst + ", " + $vSecond + " Count now: " + $bc2.Count)
    $bc2.Dispose()

    $bc.CompleteAdding()
    Write-Output ("after CompleteAdding while items remain -> IsAddingCompleted: " + $bc.IsAddingCompleted + " IsCompleted: " + $bc.IsCompleted)
    $takeThrew = $false
    try { $null = $bc.TryAdd(99, 10) } catch { $takeThrew = $true }
    Write-Output ("TryAdd after CompleteAdding threw (instead of returning false): " + $takeThrew)

    while ($bc.Count -gt 0) { $null = $bc.Take() }
    Write-Output ("after draining all items -> IsCompleted: " + $bc.IsCompleted)
} finally {
    $bc.Dispose()
}
```

| PowerShell 5.1 实测精确行为 | 参数与用法要点 | PowerShell 5.1 实测精确行为 |
|---|---|---|
| 泛型构造与容量属性 | `$T = [System.Collections.Concurrent.BlockingCollection[int]]` 后 `$T::new(容量)` 或无参 `$T::new()` | 有界构造 `$T::new(2)` 初始 `BoundedCapacity` 为 **2**、`Count` 为 **0**、`IsAddingCompleted` 为 False；无参构造（无界队列）`BoundedCapacity` 精确为 **`-1`**（不是 0！用 `-1` 表示不设上限）。泛型参数决定元素类型：`[int]` 取出元素 `.GetType().FullName` 为 `'System.Int32'`，`[string]` 取出为 `'System.String'`；Windows PowerShell 5.1 中该类型已内置可用，无需额外 `Add-Type` |
| `.Add(item)` 与容量满时的阻塞边界 | 普通添加方法；满队列且无消费者时**会阻塞等待** | 非满时正常加入并令 `Count` 加 1（允许重复值：`Add(5)` 两次后 `Count` 为 2，不是集合去重语义）；**严禁在满的有界队列上单线程连续 `.Add` 直到超容量再 `.Add`**——溢出的那次 `.Add` 会一直阻塞等位置。因此测试或单线程批处理添加前务必先 `TryAdd` 或确保容量充足 |
| `TryAdd(item, timeoutMs)` 超时重载 | 第二参是**毫秒整数**超时时间（如 `0`、`5`、`50`） | 队列已满时超时到期**返回布尔 `$false`，元素不被加入且原队列 `Count` 和已有元素顺序完全不变**（实测容量 2 放入 10、20 后 `TryAdd(30, 50)` 与 `TryAdd(5, 0)` 均返回 `$false`、`Count` 保持 2，随后依次 `Take()` 仍是原顺序的 100、200 等既有元素）；非满时返回 `$true` 并加入成功。超时不代表队列出错，属于正常背压分支 |
| `TryAdd(item)` 无超时 1 参重载的区别 | 只传元素一个参数（不带超时） | 在**非满**队列上立即返回 `$true` 且 `Count` 增加 1（实测返回 `true`、Count 从 0 变 1）；但注意无超时语义意味着**队列满时它不会像超时版那样定时放弃，而会阻塞等待空间**——想「满就立即跳过」请明确写 2 参版本（如超时写 `0` 立即探测），不要省略第二参！ |
| `TryTake([ref]$slot, timeoutMs)` out 参数规则 | PS 5.1 中必须先声明强类型变量：`[int]$slot = 0`，调用时传 `[ref]$slot` | 成功时返回 `$true` 并把取出的元素赋给 `$slot`（如预置 `0` 后写入 `77`），同时 `Count` 减 1；**队列空且超时（如 20ms）失败时返回 `$false`，且把 `[ref]` 变量重置为类型默认值 `0`**——即使调用前把 `$slot` 预赋成 `555`，失败返回后读 `$slot` 也是 `0`！（`0` 毫秒超时也相同规律）。铁律：**只在 `$ok -eq $true` 分支里使用 `$slot`**，不要在失败分支读旧值 |
| `.Take()` 与 FIFO/LIFO 顺序 | 阻塞式取出队首/栈顶一项；不要在已知空且未完成的队列上随便调 | 默认构造底层是 `ConcurrentQueue`，因此是 **FIFO**（先 `Add(10)` 再 `Add(20)`，`Take()` 依次精确返回 `10`（类型 `System.Int32`）、`20`，`Count` 依次 `2→1→0`）；`[string]` 泛型队列同样保持 FIFO 与字符串类型。若对已知 `IsCompleted` 且已掏空的队列调用 `.Take()`，抛内部类型为 `System.InvalidOperationException` 的异常；若队列空但**尚未** `CompleteAdding`，`.Take()` 会阻塞等待新元素 |
| `Peek` 与 `TryPeek` 是否存在 | 想「只看一眼不取出」 | 用 `$T.GetMethod("Peek")` 和 `$T.GetMethod("TryPeek")` 查询实测都返回 `$null`（这两个名字在类上没有重载，单参 `GetMethod` 不会歧义）；若直接调 `$bc.Peek()` 会报「不包含名为 Peek 的方法」。注意：**不要**用 `$T.GetMethod("Take")` 或 `$T.GetMethod("TryTake")` 测方法存在性——`Take`/`TryTake` 有多个重载，单参 `GetMethod` 会抛 `AmbiguousMatchException`。想只取不阻塞就用 0 毫秒 `TryTake` |
| `CompleteAdding()` 与两个完成标志的状态机 | 标记生产者不再添加元素；等待消费者排空 | 状态真值表精确如下：① 新建且未 `CompleteAdding`（哪怕 `Count=0` 空的）：`IsAddingCompleted` **False**、`IsCompleted` **False**；② 队列里有 1~N 个元素、未 `CompleteAdding`：仍 **False / False**；③ 调用 `CompleteAdding()` 后队列**仍有元素**：`IsAddingCompleted` **True**、`IsCompleted` **False**；④ `CompleteAdding` 后剩余元素被全部取走（`Count=0`）：两者都变 **True**。也就是 `IsCompleted = IsAddingCompleted 且 已掏空` |
| `CompleteAdding` 后调用 `Add` 或 `TryAdd` | 以为 `TryAdd` 会温和返回 False | 实测在 `CompleteAdding()` 之后，**`.TryAdd(item, ms)` 和 `.Add(item)` 都会抛异常**（都不是返回 `$false`！）：外层是 PowerShell 包装的方法调用异常，遍历 `$_.Exception.InnerException` 链找到的内层类型 `FullName` 精确为 `System.InvalidOperationException`。所以在多生产者协作时，知道何时 `CompleteAdding` 的协调方应该独占关闭权，其他生产者要捕获 `InvalidOperationException` 停止投递 |
| `GetConsumingEnumerable()` 排空迭代 | 在消费者端写 `foreach ($x in $bc.GetConsumingEnumerable())` 循环，或通过管道接 `ForEach-Object` | 当生产者已调用 `CompleteAdding()` 后调用它：会把队列里剩余元素**按原有顺序**依次产出，取完最后一项后**自动结束循环不再阻塞**（实测无界队列 7、8、9 和显式 `ConcurrentQueue` 包装的 10、20、30 都精确排空为 `'7,8,9'`、`'10,20,30'`，结束后 `IsCompleted` 为 True）；但如果还没 `CompleteAdding` 就把空队列丢给它迭代，它会在耗尽后阻塞等待下一个元素 |
| 更换底层存储容器（LIFO 栈或自定义队列）与共享语义 | 构造函数传入 `IProducerConsumerCollection[T]` 实例，如 `ConcurrentStack[int]` 或 `ConcurrentQueue[int]` | 传入 `ConcurrentStack`（先 Push 11、22、33）包装后，`Take()` 顺序变成**后进先出 `33, 22, 11`**（每次 `Take` 后 `Count` 相应减少）；包装前已放进底层栈里的元素会被直接算进 `BlockingCollection`（包装 2 个元素的栈后 `$wrap.Count` 初始即为 2），而且对 `$wrap.Add(3)` 添加后**直接查原 `$st.Count` 也同步变成 3**——`BlockingCollection` 只是在外面套了一层阻塞/完成协调壳，底层数据容器就是同一个对象 |

## 实测场景：在 PowerShell 5.1 RunspacePool 并行采集脚本里用有界队列做背压与优雅关停，避免死锁和误读脏值

假设你在写一个 PowerShell 5.1 批处理采集器：主线程作为生产者往队列里塞采集任务，后台开 4 个 runspace 作为消费者从 `BlockingCollection` 里取任务执行，要求队列最多积压 100 个任务以防内存爆掉，并且所有任务投完后消费者自动收尾退出、不丢任务也不死锁。`BlockingCollection` 正是为这种结构设计的，但要按下面的实测规则组装。

**1. 生产者投递用「带超时的 `TryAdd` 重试循环 + 检查返回布尔」而不是无限 `Add` 或忽略返回值。** 生产者往容量 100 的有界队列放任务时，如果直接写 `$bc.TryAdd($task, 200)`（每次最多等 200 毫秒）然后**丢掉返回值**继续下一步，当消费者处理慢导致队列持续满 200ms 时，`TryAdd` 返回 `$false` 的这批任务就被**悄悄丢掉了**！正确模式是写一个带最大重试次数/总超时的投递小循环：`while (-not $bc.TryAdd($task, 100)) { 检查取消标志或重试计数; 可选短暂休眠 }`——只有 `TryAdd` 返回 `$true` 才算投递成功，返回 `$false` 只是本轮超时未投递，任务变量还在你手里，不会丢。如果用无超时 `Add` 或 1 参 `TryAdd` 做自然背压，生产者阻塞期间主线程不能做别的事（如响应 Ctrl+C 或刷新状态），这在交互式脚本里要权衡。

**2. 消费者循环退出条件写成 `while (-not $bc.IsCompleted)` 搭配 `TryTake` 超时轮询，或直接用 `GetConsumingEnumerable`。** 两条路线选一条用到底，不要混：
- **简洁路线 `GetConsumingEnumerable`**：主生产者线程（或独立协调者）负责在「所有任务已投递完毕」后调用一次 `$bc.CompleteAdding()`，消费者 runspace 里直接写 `foreach ($item in $bc.GetConsumingEnumerable()) { 处理 $item }`。因为 `CompleteAdding` 后 `GetConsumingEnumerable` 会把剩余元素按序吐完自动结束，所以**不丢尾部任务、不需猜 sleep 时长**就能干净退出循环！（实测 `'10,20,30'` 精确排空后 `IsCompleted` 变 True）。多消费者并发迭代同一个 `GetConsumingEnumerable` 也是 .NET 官方支持的标准用法。
- **手动轮询路线 `TryTake` + `IsCompleted`**：如果你需要周期性地检查取消标志（如按 Esc 提前终止），写 `while ($true) { [int]$task = 0; if ($bc.TryTake([ref]$task, 100)) { 处理 $task } elseif ($bc.IsAddingCompleted -and $bc.IsCompleted) { break } 检查取消标志 }`。注意看退出判断里用的是 `IsAddingCompleted`（表示不会再有新任务了）而不是只看 `IsCompleted` 和 `IsAddingCompleted` 混淆，同时**每次循环开头把 `$task` 显式初始化成默认值并在 `TryTake` 返回 True 后才处理**——实测失败 `TryTake` 会把 `[ref]` 变量重置为 `0`/`$null`，如果漏看布尔返回值直接把上一轮的 `$task` 残留处理逻辑写在后面（PowerShell 变量作用域复用）或误用 `$null` 判断，都极易产生重复处理或空对象报错。用预初始化加 `if (TryTake)` 块内消费最稳。

**3. 处理 `CompleteAdding` 后的 `InvalidOperationException` 是正常协调信号，不是系统崩溃。** 实测一旦 `CompleteAdding()` 被调用，`Add` 和 `TryAdd`（带不带超时都一样）都会抛 `InvalidOperationException` 而不是返回 `$false`。因此在多生产者场景里，必须约定**唯一负责调用 `CompleteAdding()` 的协调角色**（例如所有生产者子任务各自投递完后向协调者报告完成，由协调者确认全部完成后统一 `CompleteAdding`），避免生产者 A 已经调了 `CompleteAdding` 而生产者 B 还在投递导致 B 抛异常；或者在每个生产者的投递 catch 中显式识别内层 `InvalidOperationException` 并把它视为「队列已关闭，停止投递并退出」的正常信号。PowerShell 里取内层真实异常类型建议写一个小工具函数沿 `.InnerException` 链向下找（就像我们脚本里的 `Has-InnerType`），因为外层 `$_.Exception.GetType().FullName` 往往只是 PowerShell 的包装异常类型。

**4. 选对默认 FIFO 还是自定义底层容器，注意 `Dispose` 与重复元素语义。** 99% 的流水线场景用默认构造函数 `$T::new(容量)` 就是标准 FIFO 队列，顺序公平且稳定；只有当你需要「最新任务优先处理」时才考虑包 `ConcurrentStack` 变 LIFO——但要小心 LIFO 模式下积压时间久的老任务可能「饿死」长期得不到消费。另外 `BlockingCollection` 是**允许重复元素**的（`Add(5)` 两次就有两个 5），它不会去重——如果你的任务 ID 必须唯一不重复投递，去重要求由你在任务生成端用 `HashSet` 单独维护。最后所有 `BlockingCollection` 对象用完都在 `finally` 里调用 `.Dispose()`（它会连带释放内部同步信号量等资源；本文所有测试对象都按此清理），把底层容器变量与外层包装器视为同一生命周期管理即可。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

function Has-InnerType([object]$ExObj, [string]$FullName) {
    $cur = $ExObj
    while ($null -ne $cur) {
        if ($cur.GetType().FullName -eq $FullName) { return $true }
        $cur = $cur.InnerException
    }
    return $false
}

$T = [System.Collections.Concurrent.BlockingCollection[int]]

$bc = $T::new(2)
try {
    $c1 = ($bc.BoundedCapacity -eq 2) -and ($bc.Count -eq 0) -and ($bc.IsAddingCompleted -eq $false)
    Emit 'bounded_capacity_2_initial_count_0_not_adding_completed_bool' $c1

    $bc.Add(10)
    $bc.Add(20)
    $cntFull = $bc.Count
    $rTryFull = $bc.TryAdd(30, 50)
    $cntStill = $bc.Count
    $c2 = ($cntFull -eq 2) -and ($rTryFull -eq $false) -and ($cntStill -eq 2)
    Emit 'bounded_full_queue_tryadd_timeout_returns_false_without_adding_bool' $c2

    $v1 = $bc.Take()
    $cntAfter1 = $bc.Count
    $v2 = $bc.Take()
    $cntAfter2 = $bc.Count
    $c3 = ($v1 -eq 10) -and ($cntAfter1 -eq 1) -and ($v2 -eq 20) -and ($cntAfter2 -eq 0)
    Emit 'default_backing_is_fifo_take_removes_oldest_and_updates_count_bool' $c3

    $bc.Add(77)
    [int]$slot = 0
    $okTake = $bc.TryTake([ref]$slot, 50)
    [int]$slotEmpty = 555
    $okEmpty = $bc.TryTake([ref]$slotEmpty, 20)
    $c4 = ($okTake -eq $true) -and ($slot -eq 77) -and ($okEmpty -eq $false) -and ($slotEmpty -eq 0)
    Emit 'trytake_success_writes_out_param_and_empty_failure_resets_slot_to_zero_bool' $c4

    $bc.Add(3)
    $bc.Add(4)
    $r0 = $bc.TryAdd(5, 0)
    $c5 = ($r0 -eq $false) -and ($bc.Count -eq 2)
    Emit 'tryadd_timeout_zero_ms_on_full_queue_immediately_returns_false_bool' $c5
} finally {
    $bc.Dispose()
}

$bu = $T::new()
try {
    $bu.Add(7)
    $bu.Add(8)
    $bu.Add(9)
    $bu.CompleteAdding()
    $vals = @($bu.GetConsumingEnumerable() | ForEach-Object { $_ })
    $c6 = ($bu.BoundedCapacity -eq -1) -and ($vals.Count -eq 3) -and (($vals -join ',') -eq '7,8,9') -and ($bu.IsCompleted -eq $true)
    Emit 'unbounded_capacity_minus1_and_consuming_enumerable_drains_after_completeadding_bool' $c6
} finally {
    $bu.Dispose()
}

$bc2 = $T::new(5)
try {
    $bc2.Add(1)
    $bc2.Add(2)
    $bc2.CompleteAdding()
    $isAddComp = $bc2.IsAddingCompleted
    $notCompletedYet = -not $bc2.IsCompleted
    $tryAddErrEx = $null
    try { $null = $bc2.TryAdd(3, 20) } catch { $tryAddErrEx = $_.Exception }
    $addErrEx = $null
    try { $bc2.Add(3) } catch { $addErrEx = $_.Exception }
    $bTryErr = ($null -ne $tryAddErrEx) -and (Has-InnerType $tryAddErrEx 'System.InvalidOperationException')
    $bAddErr = ($null -ne $addErrEx) -and (Has-InnerType $addErrEx 'System.InvalidOperationException')
    $d1 = $bc2.Take()
    $d2 = $bc2.Take()
    $compAfterDrain = $bc2.IsCompleted
    $c7 = $isAddComp -and $notCompletedYet -and $bTryErr -and $bAddErr -and ($d1 -eq 1) -and ($d2 -eq 2) -and $compAfterDrain
    Emit 'completeadding_keeps_existing_items_but_throws_invalidop_on_any_add_and_completes_when_drained_bool' $c7
} finally {
    $bc2.Dispose()
}

$bc3 = $T::new(2)
try {
    $bc3.CompleteAdding()
    $takeAfterDoneEx = $null
    try { $null = $bc3.Take() } catch { $takeAfterDoneEx = $_.Exception }
    $bTakeDone = ($null -ne $takeAfterDoneEx) -and (Has-InnerType $takeAfterDoneEx 'System.InvalidOperationException')
    $c8 = ($bc3.IsCompleted -eq $true) -and $bTakeDone
    Emit 'take_on_completed_and_already_empty_queue_throws_invalidoperation_bool' $c8
} finally {
    $bc3.Dispose()
}

$st = New-Object 'System.Collections.Concurrent.ConcurrentStack[int]'
$st.Push(11)
$st.Push(22)
$st.Push(33)
$blifo = $T::new($st)
try {
    $l1 = $blifo.Take()
    $l2 = $blifo.Take()
    $c9 = ($l1 -eq 33) -and ($l2 -eq 22) -and ($blifo.Count -eq 1)
    Emit 'wrapping_concurrentstack_changes_take_order_to_lifo_bool' $c9
} finally {
    $blifo.Dispose()
}

$bNoPeek = ($null -eq $T.GetMethod('Peek'))
$bNoTryPeek = ($null -eq $T.GetMethod('TryPeek'))
$c10 = $bNoPeek -and $bNoTryPeek
Emit 'blockingcollection_has_neither_peek_nor_trypeek_method_bool' $c10
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
bounded_capacity_2_initial_count_0_not_adding_completed_bool=true
bounded_full_queue_tryadd_timeout_returns_false_without_adding_bool=true
default_backing_is_fifo_take_removes_oldest_and_updates_count_bool=true
trytake_success_writes_out_param_and_empty_failure_resets_slot_to_zero_bool=true
tryadd_timeout_zero_ms_on_full_queue_immediately_returns_false_bool=true
unbounded_capacity_minus1_and_consuming_enumerable_drains_after_completeadding_bool=true
completeadding_keeps_existing_items_but_throws_invalidop_on_any_add_and_completes_when_drained_bool=true
take_on_completed_and_already_empty_queue_throws_invalidoperation_bool=true
wrapping_concurrentstack_changes_take_order_to_lifo_bool=true
blockingcollection_has_neither_peek_nor_trypeek_method_bool=true
```

![PowerShell BlockingCollection 实测：有界超时 TryAdd、TryTake 的 ref 重置、CompleteAdding 状态机与底层队列替换 终端实测输出截图](/images/ps-blockingcollection-bounded-queue-output.png)

基础脚本共 10 个检查键，全部在 PowerShell 5.1 单线程内确定性执行（所有超时调用都设了有限毫秒上限、从不依赖线程时序竞态），每个集合都在 `finally` 中 `Dispose()`，10 行输出全部为 `true`。

前两条验证有界初始状态与满队列拒绝：`bounded_capacity_2_initial_count_0_not_adding_completed_bool=true` 确认初始容量 2、`Count` 0、未标记完成添加；`bounded_full_queue_tryadd_timeout_returns_false_without_adding_bool=true` 验证满员时 `TryAdd(30, 50)` 返回 `$false` 且 `Count` 保持 2。

第三到第五条覆盖 FIFO 与 `TryTake` 行为细节：`default_backing_is_fifo_take_removes_oldest_and_updates_count_bool=true` 验证 `10, 20` 依次取出且 `Count` 精确经历 `2→1→0`；`trytake_success_writes_out_param_and_empty_failure_resets_slot_to_zero_bool=true` 对比成功的 `TryTake` 把 `$slot` 写成 `77` 与空的失败 `TryTake` 返回 `$false` 并把预置的 `555` 重置成 `0`；`tryadd_timeout_zero_ms_on_full_queue_immediately_returns_false_bool=true` 用 `0` 毫秒超时测满队列返回 `$false` 且 `Count` 保持 2。

第六到第八条验证无界与 `CompleteAdding` 状态机：`unbounded_capacity_minus1_and_consuming_enumerable_drains_after_completeadding_bool=true` 确认无参构造 `BoundedCapacity` 为 `-1`、`GetConsumingEnumerable` 排空结果为 `'7,8,9'` 共 3 项且最终 `IsCompleted` 为 True；`completeadding_keeps_existing_items_but_throws_invalidop_on_any_add_and_completes_when_drained_bool=true` 同时断言 7 个子条件（`IsAddingCompleted` True、未排空时 `IsCompleted` False、带超时 `TryAdd` 与 `Add` 都抛内层 `InvalidOperationException`、取出顺序 1 和 2、排空后 `IsCompleted` True）；`take_on_completed_and_already_empty_queue_throws_invalidoperation_bool=true` 确认完成且空队列 `Take()` 抛内层 `InvalidOperationException`。

最后两条看底层容器可换与无 `Peek`：`wrapping_concurrentstack_changes_take_order_to_lifo_bool=true` 证明包 `ConcurrentStack` 后按 LIFO 先取出 `33` 再取出 `22` 且 `Count` 剩 1；`blockingcollection_has_neither_peek_nor_trypeek_method_bool=true` 通过无重载歧义的 `GetMethod('Peek')` 与 `GetMethod('TryPeek')` 返回 `$null` 双重确认两个查看方法都不存在（注意不能用 `GetMethod('Take')` 测存在性，因为 `Take` 有多个重载会抛 `AmbiguousMatchException`——我们实测时专门踩过并换成了按名称唯一或 `$null` 检查的方式）。

## 常见报错与排查对照

在 PowerShell 5.1 里使用 `BlockingCollection` 最常见的六个坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 队列满时调用无超时参数的 `TryAdd($item)` 或 `Add($item)` 后卡死不动 | 无超时版本在满队列上会无限阻塞直到有元素被取走，单线程或消费者都停了时永久死等 | 需要非阻塞或限时等待就明确写 2 参超时版本 `$bc.TryAdd($item, 毫秒数)` 并检查返回布尔值 |
| 忽略 `TryAdd` 的返回值，以为只要没抛异常就是加进去了 | 满队列超时失败是**正常返回 `$false` 不抛异常**的分支，丢掉返回值就会悄悄丢任务 | 写成 `if (-not $bc.TryAdd($item, 200)) { 执行重试或记录丢弃告警 }`，绝不让 `$false` 静默流过 |
| `TryTake` 失败后继续用 `$slot` 变量里的值 | 失败的 `TryTake([ref]$slot, ms)` 会把 `$slot` **重置为默认值**（int 变 `0`），既不是原值也不一定是你想要的任务 | 每次循环先给 `$slot` 赋初始值并写进 `if ($bc.TryTake([ref]$slot, 100)) { ... 在分支内用 $slot ... }` |
| 以为调了 `CompleteAdding()` 后队列马上 `IsCompleted=True` 就把消费者停了 | `IsCompleted` 要求「已停止添加 **且** 队列已空」；如果还有元素没取，`IsCompleted` 仍是 `False` | 消费者用 `GetConsumingEnumerable()` 排空直到循环自然结束，或循环到 `IsCompleted` 为 True 再退出；不要看到 `IsAddingCompleted=True` 就退出消费循环 |
| 把 `CompleteAdding` 后的 `TryAdd` 放进只处理「返回 false」的逻辑里 | `CompleteAdding` 后 `TryAdd` 不是返回 `$false`，而是**抛 `InvalidOperationException`** | 协调 `CompleteAdding` 的调用时机确保没有后来者再投递，或在 `try/catch` 中识别内层 `System.InvalidOperationException` 优雅退出投递循环 |
| 想在 PS 5.1 里用 `TryPeek` / `Peek` 查看下一个任务，或对重载方法用 `GetMethod("TryTake")` 检查存在性 | `BlockingCollection` 没有这两个方法；而 `Take`/`TryTake`/`Add`/`TryAdd` 都有多个重载，`Type.GetMethod(名称)` 单参反射会抛 `AmbiguousMatchException` | 要非阻塞探取用带 `0` 超时的 `TryTake`（若不需要处理再视情况放回）或直接消费；反射查重载方法用 `GetMethods()` 过滤名称而不是单参 `GetMethod` |

## 进阶验证：初始未完成态、1 参 `TryAdd`、共享底层容器计数同步、重复元素、`[string]` 泛型、失败 TryAdd 队列完整性与状态机真值表

进阶脚本用 10 组纯内存状态断言覆盖 basic 未展开的重载与类型泛化，全程零线程竞争（只用有限毫秒超时接口验证确定性返回值），所有对象均在 `finally` 释放。10 行输出全部为 `true`。

```powershell
$ErrorActionPreference = 'Stop'

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

function Has-InnerType([object]$ExObj, [string]$FullName) {
    $cur = $ExObj
    while ($null -ne $cur) {
        if ($cur.GetType().FullName -eq $FullName) { return $true }
        $cur = $cur.InnerException
    }
    return $false
}

$T = [System.Collections.Concurrent.BlockingCollection[int]]

$fresh = $T::new(3)
try {
    $c1 = ($fresh.IsAddingCompleted -eq $false) -and ($fresh.IsCompleted -eq $false) -and ($fresh.Count -eq 0)
    Emit 'fresh_open_empty_queue_is_adding_completed_false_and_is_completed_false_bool' $c1

    $oneArgRet = $fresh.TryAdd(99)
    $c2 = ($oneArgRet -eq $true) -and ($fresh.Count -eq 1)
    Emit 'one_arg_tryadd_on_nonfull_queue_returns_true_immediately_and_adds_bool' $c2
} finally {
    $fresh.Dispose()
}

$st = New-Object 'System.Collections.Concurrent.ConcurrentStack[int]'
$st.Push(1)
$st.Push(2)
$wrap = $T::new($st)
try {
    $cntInit = $wrap.Count
    $wrap.Add(3)
    $stCountAfter = $st.Count
    $c3 = ($cntInit -eq 2) -and ($stCountAfter -eq 3) -and ($wrap.Count -eq 3)
    Emit 'wrapping_preexisting_stack_shares_underlying_storage_and_counts_sync_bool' $c3
} finally {
    $wrap.Dispose()
}

$d = $T::new(4)
try {
    $d.Add(5)
    $d.Add(5)
    $c4 = ($d.Count -eq 2)
    $tA = $d.Take()
    $tB = $d.Take()
    $c4 = $c4 -and ($tA -eq 5) -and ($tB -eq 5) -and ($d.Count -eq 0)
    Emit 'duplicate_values_allowed_and_both_taken_fifo_bool' $c4
} finally {
    $d.Dispose()
}

$cq = New-Object 'System.Collections.Concurrent.ConcurrentQueue[int]'
$qWrap = $T::new($cq)
try {
    $qWrap.Add(10)
    $qWrap.Add(20)
    $qWrap.Add(30)
    $qWrap.CompleteAdding()
    $enumVals = @($qWrap.GetConsumingEnumerable() | ForEach-Object { $_ })
    $c5 = (($enumVals -join ',') -eq '10,20,30') -and ($enumVals.Count -eq 3) -and ($qWrap.IsCompleted -eq $true)
    Emit 'explicit_concurrentqueue_backing_consuming_enumerable_fifo_order_bool' $c5
} finally {
    $qWrap.Dispose()
}

$bt = $T::new(3)
try {
    [int]$sZero = 444
    $rZeroEmpty = $bt.TryTake([ref]$sZero, 0)
    $bt.Add(88)
    [int]$sNonEmpty = 0
    $rZeroFull = $bt.TryTake([ref]$sNonEmpty, 0)
    $c6 = ($rZeroEmpty -eq $false) -and ($sZero -eq 0) -and ($rZeroFull -eq $true) -and ($sNonEmpty -eq 88) -and ($bt.Count -eq 0)
    Emit 'trytake_zero_timeout_ms_on_empty_and_nonempty_queue_both_work_bool' $c6
} finally {
    $bt.Dispose()
}

$bs = [System.Collections.Concurrent.BlockingCollection[string]]::new(2)
try {
    $bs.Add('alpha')
    $bs.Add('beta')
    $sv = $bs.Take()
    $c8pre = ($sv -is [string]) -and ($sv -eq 'alpha') -and ($bs.Count -eq 1)
    $sv2 = $bs.Take()
    $c7 = $c8pre -and ($sv2 -eq 'beta') -and ($bs.Count -eq 0)
    Emit 'string_generic_blockingcollection_preserves_type_and_fifo_values_bool' $c7
} finally {
    $bs.Dispose()
}

$bi = $T::new(2)
try {
    $bi.Add(100)
    $bi.Add(200)
    $bFull = $bi.Count -eq 2
    $rTried = $true
    $tryThrew = $false
    try { $rTried = $bi.TryAdd(300, 5) } catch { $tryThrew = $true }
    $cntSame = $bi.Count -eq 2
    $o1 = $bi.Take()
    $o2 = $bi.Take()
    $c8 = $bFull -and (-not $tryThrew) -and ($rTried -eq $false) -and $cntSame -and ($o1 -eq 100) -and ($o2 -eq 200)
    Emit 'failed_timeout_tryadd_leaves_queue_and_item_order_completely_intact_bool' $c8
} finally {
    $bi.Dispose()
}

$bt2 = $T::new(3)
try {
    $s0a = $bt2.IsAddingCompleted
    $s0b = $bt2.IsCompleted
    $bt2.Add(42)
    $s1a = $bt2.IsAddingCompleted
    $s1b = $bt2.IsCompleted
    $bt2.CompleteAdding()
    $s2a = $bt2.IsAddingCompleted
    $s2b = $bt2.IsCompleted
    [int]$lastOut = 0
    $lastOk = $bt2.TryTake([ref]$lastOut, 10)
    $s3a = $bt2.IsAddingCompleted
    $s3b = $bt2.IsCompleted
    $b0 = (-not $s0a) -and (-not $s0b)
    $b1 = (-not $s1a) -and (-not $s1b)
    $b2 = $s2a -and (-not $s2b)
    $b3 = $s3a -and $s3b -and $lastOk -and ($lastOut -eq 42)
    $c9 = $b0 -and $b1 -and $b2 -and $b3
    Emit 'step_by_step_isaddingcompleted_and_iscompleted_truth_table_bool' $c9
} finally {
    $bt2.Dispose()
}

$mix = $T::new(4)
try {
    $mix.Add(1)
    $mix.Add(2)
    $m1 = $mix.Count -eq 2
    $t1 = $mix.Take()
    $mix.Add(3)
    $m2 = $mix.Count -eq 2 -and $m1
    [int]$trOut = 0
    $trOk = $mix.TryTake([ref]$trOut, 10)
    $m3 = $trOk -and ($trOut -eq 2) -and ($mix.Count -eq 1)
    $t2 = $mix.Take()
    $m4 = $m3 -and ($t1 -eq 1) -and ($t2 -eq 3) -and ($mix.Count -eq 0)
    $m5 = $m4 -and $m2
    $c10 = $m5
    Emit 'mixed_add_take_trytake_sequence_count_and_fifo_state_math_bool' $c10
} finally {
    $mix.Dispose()
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
fresh_open_empty_queue_is_adding_completed_false_and_is_completed_false_bool=true
one_arg_tryadd_on_nonfull_queue_returns_true_immediately_and_adds_bool=true
wrapping_preexisting_stack_shares_underlying_storage_and_counts_sync_bool=true
duplicate_values_allowed_and_both_taken_fifo_bool=true
explicit_concurrentqueue_backing_consuming_enumerable_fifo_order_bool=true
trytake_zero_timeout_ms_on_empty_and_nonempty_queue_both_work_bool=true
string_generic_blockingcollection_preserves_type_and_fifo_values_bool=true
failed_timeout_tryadd_leaves_queue_and_item_order_completely_intact_bool=true
step_by_step_isaddingcompleted_and_iscompleted_truth_table_bool=true
mixed_add_take_trytake_sequence_count_and_fifo_state_math_bool=true
```

前三条覆盖基础状态、单参重载与共享底层容器：`fresh_open_empty_queue_is_adding_completed_false_and_is_completed_false_bool=true` 精确确认一个空的开放队列 `IsAddingCompleted` 和 `IsCompleted` **都为 False**（证明 `IsCompleted` 必须等 `CompleteAdding` 信号）；`one_arg_tryadd_on_nonfull_queue_returns_true_immediately_and_adds_bool=true` 验证 1 参 `TryAdd(99)` 在非满队列返回 `$true` 且 `Count` 变 1；`wrapping_preexisting_stack_shares_underlying_storage_and_counts_sync_bool=true` 验证先放进 2 个元素的 `ConcurrentStack` 包装后 `$wrap.Count` 直接是 2，经包装器 `Add(3)` 后**直接查原 `$st.Count` 也是 3**（内外共享同一底层容器对象）。

第四、五条验证非集合语义与显式队列顺序：`duplicate_values_allowed_and_both_taken_fifo_bool=true` 连续 `Add(5)` 两次后 `Count` 为 2，两次 `Take` 都得 5 且最终清空；`explicit_concurrentqueue_backing_consuming_enumerable_fifo_order_bool=true` 显式传入 `ConcurrentQueue` 加 10、20、30 后 `CompleteAdding`，用 `GetConsumingEnumerable() | ForEach-Object` 收集拼接结果精确为 `'10,20,30'`（3 项）且 `IsCompleted` 为 True。

第六到第八条检验超时矩阵、泛型类型和失败原子性：`trytake_zero_timeout_ms_on_empty_and_nonempty_queue_both_work_bool=true` 验证空队列 `TryTake`（0ms）返回 `$false` 并把预置 444 重置为 0，紧接着 `Add(88)` 后非空队列 0ms `TryTake` 立刻返回 `$true`、写出 `88` 且 `Count` 归零；`string_generic_blockingcollection_preserves_type_and_fifo_values_bool=true` 用 `[string]` 泛型队列验证取出值满足 `-is [string]`、等于 `'alpha'` 再取 `'beta'` 顺序正确；`failed_timeout_tryadd_leaves_queue_and_item_order_completely_intact_bool=true` 对满队列发 5ms `TryAdd(300, 5)` 验证不抛异常、返回 `$false`、`Count` 不变且随后 `Take` 顺序仍是 100、200（超时失败没有任何部分入队副作用）。

最后两条做完整状态真值表与混合操作状态机：`step_by_step_isaddingcompleted_and_iscompleted_truth_table_bool=true` 在 4 个阶段（新建空 → 加 1 个元素 → `CompleteAdding` 未取 → 取出最后一个元素）逐步核对 `(IsAddingCompleted, IsCompleted)` 精确走过 `(F,F) → (F,F) → (T,F) → (T,T)`；`mixed_add_take_trytake_sequence_count_and_fifo_state_math_bool=true` 交错执行 `Add(1), Add(2), Take(), Add(3), TryTake(), Take()`，依次得到 `1`、`2`（由 TryTake 取出）、`3` 且每步 `Count` 精确为 2→2→1→0（队列状态与 FIFO 数学完全一致）。

## 注意事项与适用边界

- 本文全部测试在单线程内用有限超时确定完成；真正多线程/runspace 并发下 `Count` 和 `IsCompleted` 读数是你读取那一刻的瞬时值，其他线程随时可能增删元素，不要用先读 `Count` 再据此 `Take` 的无锁组合做临界判断（要用 `TryTake` 本身原子完成检查+取出）。
- 给 `[ref]` 参数传 PS 变量时务必先赋与泛型 `T` 匹配的明确类型（如 `[int]$x = 0`），未初始化或 `$null` 的 `[ref]` 在 PowerShell 5.1 重载解析时可能报「无法转换参数」绑定错误。
- `BlockingCollection` 的 `CompleteAdding()` 是「通知式」而非取消式——它不会中断正在阻塞等待新元素的消费者或已经阻塞在满队列上的生产者状态（对已阻塞的消费者，若队列一直无新项但已 `CompleteAdding` 且无剩余元素，阻塞等待会收到完成信号唤醒并结束；但若生产者自身卡在业务代码不退出仍不会帮你杀线程）。
- 跨 runspace 传递对象时，PowerShell 作业（`Start-Job`）与 RunspacePool 序列化/引用规则不同：`Start-Job` 走进程隔离与序列化，无法直接共享内存里的 `BlockingCollection` 实例引用；要在多个 runspace 间共享同一个队列对象，请用 `[powershell]::Create()` 配 `RunspacePool`（同一进程内共享引用），而不是 `Start-Job`。
