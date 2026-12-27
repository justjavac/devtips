---
title: PowerShell 同步原语实测：SemaphoreSlim 信号量与 CountdownEvent 倒计数事件
slug: ps-semaphoreslim-countdownevent-sync-primitives
summary: 实测 SemaphoreSlim 与 CountdownEvent 计数规则与 ManualReset 句柄语义。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-10-06'
publishedAt: '2026-10-06'
tags:
- powershell
- 多线程
- 信号量
- dotnet
- 并发同步
---

在 Windows PowerShell 5.1 里写并发脚本（管理多个后台 Runspace 或并行任务的并发数上限、限制同时访问某外部接口的并发请求数、等待一批前置任务全部完成后再继续汇总），不需要自己发明 `while` 死循环加 `Start-Sleep` 轮询——.NET 基类库（BCL）自带两个轻量、可靠且已在 .NET Framework 内置无需额外加载程序集的同步原语：**`[System.Threading.SemaphoreSlim]`（轻量信号量）** 和 **`[System.Threading.CountdownEvent]`（倒计数事件）**。

我们在 Windows PowerShell 5.1.26100.10248（.NET Framework）上对这两个类做了全方法边界实测。实测发现不少跟文档关键字面或 C# 习惯直接套进 PowerShell 会踩坑的细节：比如 `SemaphoreSlim` **只有 `CurrentCount` 和 `AvailableWaitHandle` 两个公开属性——根本没有 `InitialCount` 属性**（在 PowerShell 里读 `$s.InitialCount` 不报错，而是静默返回 `$null`！），而 `CountdownEvent` 才有 `InitialCount`；无参 `$s.Release()` 会**返回一个整数（释放前的旧计数）**，在 PowerShell 里裸调不接收会把 `0`、`1` 这样的裸数字混进你的脚本输出流；`$s.AvailableWaitHandle` 是一个 **`ManualResetEvent`**，对它调 `WaitOne()` **不会消耗信号量计数**（反复查都是 True），真正扣减计数要用 `.Wait()`；还有 `CountdownEvent` 的 `Signal()` 返回值只在「把计数降到 0 的那一次」返回 `True`，计数已经为 0 后再调 `Signal()` 或 `AddCount()` 会直接抛 `InvalidOperationException`，而 `TryAddCount()` 返回 `$false` 不抛错！

下面把两个类的构造、属性、计数状态机、等待/句柄语义、异常类型（在 PowerShell `catch` 里的真实包装层级）和清理规则逐项列清楚，并给出无需跨线程也能验证的正确写法。

### 一、`SemaphoreSlim`：限制并发数与资源池门票

1. **构造器重载与初始参数边界（2 个公开构造器）。** 反射 `GetConstructors()` 实测只有 2 个公开构造器，参数签名分别为：
   - **`new(int initialCount)`**（1 参：只给初始可用许可数）
   - **`new(int initialCount, int maxCount)`**（2 参：初始可用许可数 + 最大许可数上限，超过这个上限再 `Release` 就会抛溢出异常！）
   参数边界实测：
   - `new(0, 2)`、`new(1, 2)`、`new(3, 3)`（初始许可等于上限）均合法，`CurrentCount` 等于构造传入的初始值。
   - `new(-1)`（初始许可负数）抛错，内层异常类型精确为 **`System.ArgumentOutOfRangeException`**。
   - `new(3, 2)`（初始许可 3 大于最大许可 2）也抛 **`System.ArgumentOutOfRangeException`**。
   在 PowerShell `catch` 块里看异常结构：外层 `$_.Exception` 是 `System.Management.Automation.MethodInvocationException`（PowerShell 方法调用包装器），真实的 .NET 异常类型在它下面的 `.InnerException`（或多个 `.InnerException` 链的下层）——所以脚本里断言异常类型时建议写沿 `.InnerException` 链遍历查找目标类型全名的辅助函数，不要只检查最外层名字。

2. **公开属性只有 `CurrentCount` 和 `AvailableWaitHandle`——`InitialCount` 是不存在的属性！** 用 `$semType.GetProperties()` 枚举公开实例属性，排序后精确为 **`AvailableWaitHandle, CurrentCount`** 两项。`SemaphoreSlim` **没有 `InitialCount` 公开属性**（与 `CountdownEvent` 不同）！在 PowerShell 中访问 `$s.PSObject.Properties['InitialCount']` 得到 `$null`，直接读 `$s.InitialCount` 也静默得到空值 **`$null`**（因为 PowerShell 默认对不存在的属性名返回 `$null` 而不是抛错）——如果你在代码里靠读 `InitialCount` 记录池子总容量，拿到 `$null` 后参与算术会变成 0 或引发奇怪比较结果！**池子总容量（上限 `maxCount`）必须由你自己在构造时保存在业务变量里**（例如 `$maxPermits = 4` 存模块变量，不要试图从信号量对象属性里反查上限）。另外它的公开实例方法只有 `Dispose`、`Release`、`Wait`、`WaitAsync` 以及属性 getter（`get_AvailableWaitHandle`、`get_CurrentCount`），`Release` 有两个重载、`Wait` 公开重载包含 `Int32`（毫秒超时）和 `TimeSpan` 等参数形式。

3. **`Wait` 超时/非阻塞返回值是布尔，计数精确增减。** 以 `new(0, 2)`（初始 0 个许可）实测：
   - `$s.Wait(0)`（立即非阻塞尝试获取许可）返回 **`$false`**；`$s.Wait(30)`（最多等 30 毫秒）超时后返回 **`$false`**；两次失败后 **`CurrentCount` 依然保持 `0`**（等待失败不扣减、不变成负数！）。
   - 外部释放 1 个许可后，`$s.Wait(100)` 成功拿到许可返回 **`$true`**，同时 **`CurrentCount` 从 1 减到 `0`**。
   - `new(3, 3)` 连续执行 3 次 `Wait(10)` 全部返回 `$true`，`CurrentCount` 依次减到 `0`，第 4 次 `Wait(10)` 返回 `$false`。`Wait` 返回的是普通 PowerShell 布尔值（`True`/`False`），可以直接放进 `if ($sem.Wait(5000)) { ... } else { ... }` 分支里——注意 PowerShell 里 `$false` 做 `if` 条件自然走 else，不需要额外转换。

4. **`Release` 两个重载的返回值与副作用不同（PowerShell 管道输出陷阱！）。**
   - **无参 `Release()`**：增加 1 个许可，并且**返回释放前的旧 `CurrentCount` 整数（`System.Int32`）**！实测从 `CurrentCount=0` 开始连调两次无参 `Release()`，第一次返回值 **`0`**（返回后 CurrentCount 变 1），第二次返回值 **`1`**（返回后 CurrentCount 变 2）。所以你在 PowerShell 里裸写 `$s.Release()` 而不接返回值，它会往当前管道/函数输出流里吐出一个 `0` 或 `1`——如果你的函数外层期望返回某个对象或数组，这个多出来的 `0` 会混进返回数组把长度搞错！**永远写 `$null = $s.Release()` 或 `$prev = $s.Release()` 接住返回值**。
   - **带参 `Release(int releaseCount)`**：一次增加指定数量许可（实测 fresh `new(0,5)` 后 `Release(2)` 使 `CurrentCount` 精确变为 `2`，再 `Release(2)` 从 2 变 4 线性累加）。当 `releaseCount` 传 **`0`** 或负数（如 `-1`）时，抛出内层类型为 **`System.ArgumentOutOfRangeException`** 的异常，且 `CurrentCount` 保持不变（不会减少也不会变成 0 占位）。

5. **溢出保护：`SemaphoreFullException`。** 当信号量带有上限（如 `new(1, 2)`，max 为 2），把许可释放到满（`CurrentCount` 已到 2）后继续调 `Release()` 再增加 1，实测抛出内层类型精确为 **`System.Threading.SemaphoreFullException`** 的异常，且**失败释放后 `CurrentCount` 仍保持在上限 `2` 不变**（超出的那次释放被原子拒绝，不会把计数撑到 3）。所以用信号量做「最多 N 个并发槽位」时，逻辑必须严格配对「一次成功 `Wait` 才对应一次 `Release`」，不要在没有先 `Wait` 成功的情况下提前 `Release` 占位，否则多调几次 Release 就会触发 `SemaphoreFullException` 把程序打断。如果你的业务确实需要动态调整池子容量上限，建议自己在上层包一层计数管理或重建新实例，而不是靠超额 Release 试探。

6. **`AvailableWaitHandle` 是 `ManualResetEvent`：`WaitOne` 只是「看灯亮不亮」不消耗许可（经典并发陷阱）。** 实测 `$s.AvailableWaitHandle.GetType().FullName` 为 **`System.Threading.ManualResetEvent`**（不是 `Semaphore` 内核句柄！）：
   - 计数为 0 时，对句柄调 `WaitOne(0)` 返回 `False`。
   - 释放 1 个许可（`CurrentCount` 变为 `1`）后，连续两次调用 `$wh.WaitOne(0)` **都返回 `True`**（因为是 ManualResetEvent——手动重置事件一旦置信号状态，不会因为在上面 `Wait` 而自动变回无信号），而且检查完之后 **`CurrentCount` 仍然是 `1`（一点没少）**！
   - 随后真正调用一次 `$s.Wait(0)` 返回 `True`，`CurrentCount` 才扣减为 `0`，再查句柄 `WaitOne(0)` 才重新变成 `False`。
   这意味着：**用 `AvailableWaitHandle.WaitOne()` 检查完就以为拿到了资源直接执行临界区代码是大错特错**——两个线程同时 `WaitOne` 都看到 `True`，但实际只有 1 个许可，结果两个都冲进去造成并发超限！句柄 `WaitOne` 只是给非阻塞「是否有许可可用」的可视化信号（例如等待多个句柄 `WaitHandle.WaitAny` 场景），要真正独占获取许可必须调用 `$s.Wait(timeoutMs)` 并检查返回 `$true`。另外同一实例重复读 `.AvailableWaitHandle` 返回**同一个句柄对象引用**（`[object]::ReferenceEquals($hA, $hB)` 为 True，缓存复用），不同 `SemaphoreSlim` 实例的句柄引用互不相同。

7. **`Dispose` 生命周期与双重释放。** 调用 `$s.Dispose()` 释放底层资源后，再调用 `$s.Wait(0)` 或 `$s.Release()` 都会抛出内层类型为 **`System.ObjectDisposedException`** 的异常（此时不要继续读写它）。而对 `SemaphoreSlim` 连续调用**两次 `Dispose()` 不会抛错**（幂等安全，实测两次均正常完成）——用 PowerShell `try { ... } finally { $s.Dispose() }` 清理时即使内层逻辑已释放过一次也不会导致 finally 再抛错。

### 二、`CountdownEvent`：多前置任务归零汇合信号

`CountdownEvent` 解决的是「我有 N 个子任务/前置步骤要并行跑，等它们**全部**汇报完成（计数减到 0）后主流程再统一往下走」——与信号量的「控制同时最多进多少个」方向相反。

1. **公开属性有 4 个：含 `InitialCount` 与 `IsSet`。** 公开属性排序精确为 **`CurrentCount, InitialCount, IsSet, WaitHandle`** 四项（注意信号量没有的 `InitialCount` 和 `IsSet` 这里都有）：
   - `new(3)`：`InitialCount` 为 `3`、`CurrentCount` 为 `3`、`IsSet` 为 **`False`**、`WaitHandle.WaitOne(0)` 为 `False`（未置信号）。
   - 构造参数 `initialCount = 0` 的特殊行为：**`new(0)` 合法且立即处于已设置完成状态**——`InitialCount=0`、`CurrentCount=0`、**`IsSet = $true`**！如果前置任务列表是空集合（0 个前置项），`CountdownEvent(0)` 立刻视为全部完成，`.Wait()` 立即返回 `$true` 不等待，这正好符合汇合语义不需要特判空数组。而传负数 `new(-1)` 抛内层 `ArgumentOutOfRangeException`。

2. **`Signal()` / `Signal(n)` 的返回值精确规则：只有「本次把计数减到 0」才返回 `True`。** 以 `new(3)` 实测：
   - 第一次 `$r1 = $ce.Signal()`（计数 `3 -> 2`）：返回 **`$false`**，`IsSet` 仍为 `False`；再 `$ce.Wait(20)` 仍返回 `False`。
   - 接着 `$r2 = $ce.Signal(2)`（计数一次减 2，`2 -> 0`）：返回 **`$true`**，`CurrentCount` 变 `0`，`IsSet` 变 `True`，`WaitHandle.WaitOne(0)` 也变 `True`，`$ce.Wait(50)` 返回 **`True`**。
   所以 `Signal` 的布尔返回值含义是「**这次 Signal 调用是否使倒计时到达了零（置位完成状态）**」——写「最后一个完成的工作者负责触发收尾动作」代码时可以写 `if ($ce.Signal()) { Invoke-FinalStep }`，利用原子计数保证只有一个调用者拿到 `$true`！
   - **参数边界**：`Signal(0)`（递减 0 个）抛内层 **`ArgumentOutOfRangeException`**（递减数必须为正数）。
   - **到 0 之后再 Signal 会抛异常**：计数已为 `0`（已完成状态）时再次调用 `Signal()`，实测抛出内层类型为 **`System.InvalidOperationException`** 的异常（不是安静地返回 True 或忽略！）。因此做生产者汇报时要么保证每个任务严格只 `Signal` 一次且初始计数准确等于任务数，要么在动态增删任务场景用 `AddCount`/`TryAddCount` 规则管理。

3. **`Reset` 与 `Reset(n)` 的差异：`Reset(n)` 会同时更新 `InitialCount`！** 实测从 `new(3)` 减少一次到 `2` 后：
   - 调无参 **`$ce.Reset()`**：`CurrentCount` 恢复到 **`3`**，`InitialCount` 也是 `3`，`IsSet` 重新变为 `False`（回到最初构造状态复用）。
   - 先 `Signal()` 再调 **`$ce.Reset(2)`**：`CurrentCount` 变为 `2`，同时 **`InitialCount` 也变成了 `2`**（不再是原来的 3！），`IsSet` 变 `False`。即带参 `Reset(n)` 把该对象的新一轮初始倒计数上限也改成了 `n`——后续再无参 `Reset()` 恢复的也是 `n`（会沿用上次 `Reset(n)` 设定的基数）。复用同一个 `CountdownEvent` 做多轮批次屏障时留意这一点。

4. **`AddCount` vs `TryAddCount` 与 `Dispose`。** 运行中途如果临时新增了一个前置任务，需要先给计数器加额度：
   - `AddCount()` / `AddCount(n)`：增加指定正整数计数（实测 `CurrentCount` 2 调 `AddCount(2)` 变 `4`）；参数为 `0` 抛 `ArgumentOutOfRangeException`；**在计数已经到 0（已置位完成）之后再调 `AddCount` 抛内层 `InvalidOperationException`**（不能在已经宣布完成后反悔加任务！）。
   - **`TryAddCount()` 是「安全尝试版」**：在已完成的计数器（`CurrentCount` 已为 0）上调 `TryAddCount()` **不抛异常，而是返回 `$false`**，并且 `CurrentCount` 保持 `0` 不变（实测精确返回 `$false` 且计数为 `0`）；未完成时调用则成功加计数返回 `$true`。因此并发场景下「生产者想动态追加任务，但消费者可能已经完成汇合」应使用 `TryAddCount()` 并检查返回值，为 `$false` 就不要启动那个追加任务！
   - `CountdownEvent` 的 `WaitHandle` 同样是 `ManualResetEvent` 行为——完成置位后连续多次 `WaitOne(0)` 都返回 `True` 且不改变 `CurrentCount`（一直为 `0`），而 `.Wait(0)` 在置位后返回 `True`。
   - `.Dispose()` 释放底层句柄，重复调用两次 `Dispose()` 同样**幂等不抛错**。

### 三、PowerShell 脚本里使用这两个类的通用防坑清单

- **在 PS 5.1 下不要把需要复杂上下文的多线程循环逻辑直接塞进裸 `Thread` 的脚本块里跑**。PowerShell 脚本块（`ScriptBlock`）委托在非 PowerShell 线程池线程上直接执行时可能遇到无默认 Runspace 异常或闭包变量读写不共享问题。如果你用 `[System.Threading.Thread]` 或 `[powershell]::Create()` 独立 Runspace 跑后台任务，让后台任务只通过**同步原语本身**（信号量的 `Wait`/`Release`、CountdownEvent 的 `Signal`）或线程安全队列（如 `System.Collections.Concurrent.ConcurrentQueue[T]`）与主线程通信，计数结果再通过并发队列或引用容器传回。本文全部测试在受控沙箱里通过带超时的 `Wait`/`WaitOne` 验证状态机，避免了测试本身卡死风险。
- **所有等待都必须给有限超时或配合取消策略，永远不要写无参裸 `Wait()` 等外部不可信任务**：本文用 `Wait(20)`/`Wait(50)` 验证超时返回 `$false` 语义——超时后得到 `$false` 你要明确决定是重试、取消任务还是降级报错，别让生产脚本无限期挂死。`Wait` 还支持 `TimeSpan` 重载（如 `[TimeSpan]::FromSeconds(2)`），参数类型重载签名已在本文反射确认。
- **清理顺序：先保证所有使用方都已退出，再在 `finally` 里 `Dispose()`**——如果在其他线程/Runspace 还阻塞在 `.Wait()` 或刚要 `.Release()` 时主线程就把信号量 `Dispose()` 掉，它们会立刻吃到 `ObjectDisposedException`。

## 操作与核心参数

下面的 PowerShell 5.1 脚本不启动额外线程、全部带超时参数安全运行，依次演示 `SemaphoreSlim` 属性与计数状态、`Release` 返回值、溢出与释放后异常、`AvailableWaitHandle` 只看不扣语义，以及 `CountdownEvent` 的 `Signal` 布尔返回值、`Reset`/`AddCount`/`TryAddCount` 与边界异常。

```powershell
$ErrorActionPreference = 'Stop'
$semType = [System.Threading.SemaphoreSlim]
$cdType = [System.Threading.CountdownEvent]

function Get-InnerSimpleName([scriptblock]$sb) {
    try {
        $null = & $sb
        return 'NO_THROW'
    } catch {
        $cur = $_.Exception
        while ($null -ne $cur) {
            $fn = $cur.GetType().FullName
            if ($fn -in @('System.Threading.SemaphoreFullException', 'System.ArgumentOutOfRangeException', 'System.InvalidOperationException', 'System.ObjectDisposedException')) {
                return $cur.GetType().Name
            }
            $cur = $cur.InnerException
        }
        return $_.Exception.GetType().Name
    }
}

Write-Output '--- SemaphoreSlim properties, ctor and Wait/Release state machine ---'
$s = [System.Threading.SemaphoreSlim]::new(0, 2)
$pubProps = @($semType.GetProperties() | ForEach-Object { $_.Name } | Sort-Object) -join ', '
Write-Output ('public props: ' + $pubProps + ' | has InitialCount prop? ' + ($null -ne $s.PSObject.Properties['InitialCount']) + ' | CurrentCount = ' + $s.CurrentCount)
$wEmpty1 = $s.Wait(0)
$wEmpty2 = $s.Wait(20)
Write-Output ('Wait on empty (0ms, 20ms) -> ' + $wEmpty1 + ', ' + $wEmpty2 + ' (both False, count stays ' + $s.CurrentCount + ')')
$prev0 = $s.Release()
$prev1 = $s.Release()
Write-Output ('parameterless Release() returns previous count ints: ' + $prev0 + ', ' + $prev1 + ' | CurrentCount now = ' + $s.CurrentCount)
$got1 = $s.Wait(100)
Write-Output ('Wait(100) now -> ' + $got1 + ' and CurrentCount -> ' + $s.CurrentCount)

$s.Dispose()
$s2 = [System.Threading.SemaphoreSlim]::new(0, 5)
$null = $s2.Release(2)
Write-Output ('fresh(0,5) + Release(2): CurrentCount = ' + $s2.CurrentCount + ' (expected 2)')
$tNeg = Get-InnerSimpleName { $null = $s2.Release(-1) }
Write-Output ('Release(-1) inner error type: ' + $tNeg + ' | count still = ' + $s2.CurrentCount)
$s2.Dispose()

Write-Output '--- Overflow and Dispose ---'
$s3 = [System.Threading.SemaphoreSlim]::new(1, 2)
$null = $s3.Release()
$ovErr = Get-InnerSimpleName { $null = $s3.Release() }
Write-Output ('release beyond max 2: inner error = ' + $ovErr + ' | CurrentCount stays = ' + $s3.CurrentCount)
$s3.Dispose()
Write-Output ('after Dispose: Wait(0) inner error = ' + (Get-InnerSimpleName { $null = $s3.Wait(0) }) + ' | Release inner error = ' + (Get-InnerSimpleName { $null = $s3.Release() }))

Write-Output '--- AvailableWaitHandle is ManualResetEvent: WaitOne peeks, Wait consumes ---'
$s4 = [System.Threading.SemaphoreSlim]::new(0, 1)
$wh = $s4.AvailableWaitHandle
Write-Output ('AvailableWaitHandle type = ' + $wh.GetType().FullName + ' | initial WaitOne(0) = ' + $wh.WaitOne(0))
$null = $s4.Release()
$peek1 = $wh.WaitOne(0)
$peek2 = $wh.WaitOne(0)
$cntAfterPeek = $s4.CurrentCount
$consumed = $s4.Wait(0)
Write-Output ('after 1 Release: two WaitOne(0) peeks = ' + $peek1 + ',' + $peek2 + ' and CurrentCount still ' + $cntAfterPeek + ' | then Wait(0) = ' + $consumed + ' and count = ' + $s4.CurrentCount)
$s4.Dispose()

Write-Output '--- CountdownEvent semantics ---'
$ce = [System.Threading.CountdownEvent]::new(3)
Write-Output ('new(3): InitialCount=' + $ce.InitialCount + ' CurrentCount=' + $ce.CurrentCount + ' IsSet=' + $ce.IsSet + ' | early Wait(20) = ' + $ce.Wait(20))
$sA = $ce.Signal()
$sB = $ce.Signal(2)
Write-Output ('Signal() at count 3->2 returned ' + $sA + ' | Signal(2) at 2->0 returned ' + $sB + ' | now IsSet=' + $ce.IsSet + ' CurrentCount=' + $ce.CurrentCount)
Write-Output ('extra Signal after 0 inner error = ' + (Get-InnerSimpleName { $null = $ce.Signal() }) + ' | AddCount after 0 inner error = ' + (Get-InnerSimpleName { $ce.AddCount() }) + ' | TryAddCount after 0 = ' + $ce.TryAddCount())
$ce.Reset()
Write-Output ('after Reset(): InitialCount=' + $ce.InitialCount + ' CurrentCount=' + $ce.CurrentCount + ' IsSet=' + $ce.IsSet)
$null = $ce.Signal()
$ce.Reset(2)
Write-Output ('after Signal then Reset(2): InitialCount=' + $ce.InitialCount + ' CurrentCount=' + $ce.CurrentCount + ' (both updated to 2)')
$ce.Dispose()

$ce0 = [System.Threading.CountdownEvent]::new(0)
$d2ok = $false
try { $ce0.Dispose(); $ce0.Dispose(); $d2ok = $true } catch { $d2ok = $false }
Write-Output ('new(0): InitialCount=' + $ce0.InitialCount + ' IsSet=' + $ce0.IsSet + ' (already set immediately) | double Dispose ok = ' + $d2ok)
```

| PowerShell 5.1（.NET Framework）实测结果 | 签名或用法 | PowerShell 5.1（.NET Framework）实测结果 |
|---|---|---|
| `SemaphoreSlim` 公开构造器与属性 | `new(initialCount)` 或 `new(initialCount, maxCount)` | 仅 2 个构造器；公开属性**只有** `CurrentCount`、`AvailableWaitHandle`（**无 `InitialCount` 属性**，读取返回 `$null`） |
| `SemaphoreSlim` 构造参数边界 | 负数 initial 或 `initial > max` | `new(-1)` 与 `new(3, 2)` 均抛内层 `System.ArgumentOutOfRangeException`；`new(0)`、`new(3,3)` 合法 |
| `SemaphoreSlim.Wait(ms)` | 传超时毫秒整数（也支持 `TimeSpan` 重载） | 拿到许可返回 `$true` 且 `CurrentCount` 减 1；超时/许可为 0 返回 `$false` 且计数保持原值（不会变负） |
| 无参 `SemaphoreSlim.Release()` | 释放 1 个许可并返回旧计数 | **返回释放前的整数计数**（如 `0 -> 1` 时返回 `0`）——必须 `$null =` 或变量接住防污染输出；用 `$s.Wait` 成功一次对应一次 `Release` |
| 带参 `SemaphoreSlim.Release(n)` | 一次释放 `n` 个许可 | `CurrentCount` 精确加 `n`；`n` 为 `0` 或负数（如 `-1`）抛内层 `ArgumentOutOfRangeException` 且计数不变 |
| `SemaphoreSlim` 许可溢出上限 | 在 `CurrentCount == max` 时继续 `Release` | 抛内层 **`System.Threading.SemaphoreFullException`**，`CurrentCount` 保持上限值不变 |
| `SemaphoreSlim.AvailableWaitHandle` | `System.Threading.ManualResetEvent` 类型 | 同实例多次读取是同一缓存引用；计数大于 0 时 `WaitOne(0)` 为 `True` 且重复调用保持 `True` 不重置；**`WaitOne` 不扣减许可** |
| `CountdownEvent` 构造与 4 个公开属性 | `new(initialCount)`，属性含 `CurrentCount, InitialCount, IsSet, WaitHandle` | 有 `InitialCount` 和 `IsSet`；`new(0)` 合法且立即 `IsSet=True`（空前置任务直接就绪）；`new(-1)` 抛 `ArgumentOutOfRangeException` |
| `CountdownEvent.Signal()` / `Signal(n)` | 递减计数，返回是否因此到达 0 | 未到 0 返回 `$false`，本次减到 0 返回 `$true` 并置 `IsSet=True`、句柄信号；`Signal(0)` 抛 `ArgumentOutOfRangeException`；已到 0 后再 `Signal` 抛 **`InvalidOperationException`** |
| `CountdownEvent.Reset()` / `Reset(n)` | 复用重置 | 无参 `Reset()` 恢复当前 `InitialCount`；`Reset(n)` 把 **`InitialCount` 和 `CurrentCount` 一起设为 `n`**，两者 `IsSet` 均归 False |
| `CountdownEvent.AddCount` vs `TryAddCount` | 运行中动态增加待完成计数 | `AddCount(n)` 加正整数（`n<=0` 抛参数异常），已完成后再调 `AddCount` 抛 `InvalidOperationException`；已完成时 **`TryAddCount()` 返回 `$false` 不抛错且计数不变** |
| 两类的 `Dispose()` 与释放后行为 | 释放非托管/内核资源，可重复释放 | 连续两次 `Dispose()` 均幂等不抛错；但信号量释放后再调 `Wait`/`Release` 会抛内层 **`ObjectDisposedException`** |

## 实战场景：限制外部 API 并发请求数与并行 Runspace 批次汇合

在 PowerShell 自动化运维脚本里最常见的两种并发控制诉求：一是同时向内部服务或云 API 发请求时限制「最多 4 个并发」，防止把对方打挂触发限流；二是同时启动若干个子任务，等它们全部完成后再执行统一汇总报表或释放共享资源。结合本文实测结论给出可靠模板思路。

**1. 用 `SemaphoreSlim` 做并发闸门：谁 `Wait` 成功谁负责 `finally` 里 `Release`。** 主控逻辑严格按以下顺序写（所有 `Release` 都用 `$null =` 接住返回值防止污染输出）：
- 初始化：先确定好上限变量 `$maxConcurrent = 4`，再 `$gate = [System.Threading.SemaphoreSlim]::new($maxConcurrent, $maxConcurrent)`（初始可用等于最大可用，池子一开始满门票）。**另外把 `$maxConcurrent` 存业务变量**——不要事后去读 `$gate.InitialCount`（不存在，读出 `$null`）。
- 每个工作项执行前：调用 `if (-not $gate.Wait(30000)) { throw "等待并发许可超时 30s" }`——拿到 `$true` 才进入受保护逻辑，并把进入受保护区的代码包在 `try { ... } finally { $null = $gate.Release() }` 里！这样即使请求过程中抛异常，许可也一定归还，不会越用越少最后所有任务全卡死。
- 排错要点：不要写成「先调 Release 再干活」「Worker 结束时自己凭感觉 Release 但没确认自己 Wait 成功过」——超额 Release 会直接抛 `SemaphoreFullException`（内层类型）中断主流程。如果你用 Runspace Pool 跑后台 PowerShell 任务，信号量对象作为参数传进每个 Runspace（Runspace 参数传递共享同一个 .NET 对象引用），后台脚本块内调用 `$gate.Wait(...)` 和 `$gate.Release()` 操作的是同一个跨 Runspace 信号量实例——比在主线程脚本块闭包里共享普通整数计数器靠谱得多（普通 PS 变量跨 Runspace 各有一份副本会失效，而 .NET 对象引用是共享的）。
- 如需监控「当前还剩几个空闲槽位」做指标展示，读 `$gate.CurrentCount` 即可（这是真实公开属性），但注意读数与后续 `Wait` 之间有时间差，不能拿读到的 `CurrentCount` 当「我能不能直接进」的判断依据（并发下别人可能抢先 `Wait`）——永远以 `Wait()` 返回 `$true` 为准。

**2. 用 `CountdownEvent` 做批次汇合：初始计数严格等于本轮预期汇报次数。** 假设本轮启动了 10 个并行子任务，每个成功执行完的业务步骤末尾汇报一次 `Signal`：
- 初始化 `$cd = [System.Threading.CountdownEvent]::new($taskList.Count)`——若 `$taskList` 为空（Count 为 0），`new(0)` 的 `IsSet` 立即为 True，主线程 `$cd.Wait(5000)` 立即返回 True 不阻塞，无需写 `if ($taskList.Count -gt 0)` 特判！
- 主线程等待用带超时的 `$done = $cd.Wait($timeoutMs)`：若 `$done` 为 `$false` 说明超时仍有子任务没汇报（此时检查 `IsSet` 与 `CurrentCount` 看还差几个：`$remaining = $cd.CurrentCount`——它是**还差多少个 Signal 才归零**，越大说明剩的任务越多，归零后是 `0`）。拿到 `$true` 再继续读各任务输出汇总，避免在子任务未写完时去读结果文件出现半截数据。
- 防止超额汇报：初始计数一旦设为 `$taskList.Count`，每个任务就只能汇报一次（或汇报固定的子项个数）——如果某个任务内部循环里多调了一次 `Signal()`，轻则提前把 `CountdownEvent` 减到 0 让主线程提前放行（汇总到不全的数据！），重则计数已到 0 后触发 `InvalidOperationException` 把汇报方干崩。因此固定任务数场景建议「一个任务严格汇报一次」，动态增删子任务场景改用 `TryAddCount()` 并在返回 `$false` 时放弃追加或转为直接执行完成路径。
- 批次复用：一批结束后要复用同一对象跑下一批，注意带参 `$cd.Reset($nextBatchCount)` 会把 `InitialCount` 也改成 `$nextBatchCount`（符合预期），调无参 `Reset()` 则恢复到上一轮 `InitialCount` 的值——要按新批次数重置就显式传 `Reset($nextBatchCount)` 最清晰。

**3. 清理与异常断言技巧。** 脚本结束在 `finally` 中释放 `$gate.Dispose()` 和 `$cd.Dispose()`；两个类的 `Dispose()` 连续调两次都不会抛错，因此即使内部模块已释放一次外层再调也安全，但不要在校验「对象还能不能继续用」时依赖重复 `Dispose`——释放后的信号量 `Wait`/`Release` 都会抛 `ObjectDisposedException`。在 Pester 或自写测试里断言异常类型时，写辅助函数遍历 `$_.Exception` 和它的 `.InnerException` 链查找 `'System.Threading.SemaphoreFullException'`、`'System.ArgumentOutOfRangeException'` 等精确 `FullName`，既避开最外层 PowerShell `MethodInvocationException` 包装壳，也不会漏掉深层真实异常。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$script:checks = [ordered]@{}
$script:order = [System.Collections.ArrayList]::new()
function Add-Check([string]$name, $scriptBlock) {
    $ok = $false
    try {
        $res = @(& $scriptBlock)
        $ok = ($res.Count -eq 1 -and [bool]$res[0])
    } catch { $ok = $false }
    $script:checks[$name] = $ok
    $null = $script:order.Add($name)
}
function Get-InnerTypeName([scriptblock]$sb) {
    try {
        $null = & $sb
        return 'NO_THROW'
    } catch {
        $cur = $_.Exception
        while ($null -ne $cur) {
            $fn = $cur.GetType().FullName
            if ($fn -eq 'System.Threading.SemaphoreFullException' -or
                $fn -eq 'System.ArgumentOutOfRangeException' -or
                $fn -eq 'System.InvalidOperationException' -or
                $fn -eq 'System.ObjectDisposedException' -or
                $fn -eq 'System.ArgumentNullException') {
                return $fn
            }
            $cur = $cur.InnerException
        }
        return $_.Exception.GetType().FullName
    }
}
$semType = [System.Threading.SemaphoreSlim]
$cdType = [System.Threading.CountdownEvent]

Add-Check 'semaphoreslim_two_ctors_and_only_currentcount_and_availablewaithandle_props_bool' {
    $s = [System.Threading.SemaphoreSlim]::new(0, 2)
    $ctorSigs = @($semType.GetConstructors() | ForEach-Object { ($_.GetParameters() | ForEach-Object { $_.ParameterType.Name }) -join ',' } | Sort-Object)
    $pubProps = @($semType.GetProperties() | ForEach-Object { $_.Name } | Sort-Object) -join ','
    $noInit = ($null -eq $s.PSObject.Properties['InitialCount']) -and ($null -eq $s.InitialCount)
    $s.Dispose()
    ($ctorSigs -join '|') -eq 'Int32|Int32,Int32' -and $pubProps -eq 'AvailableWaitHandle,CurrentCount' -and $noInit
}

Add-Check 'semaphoreslim_ctor_bounds_negative_or_initial_gt_max_throw_argoutofrange_bool' {
    $t1 = Get-InnerTypeName { [System.Threading.SemaphoreSlim]::new(-1) }
    $t2 = Get-InnerTypeName { [System.Threading.SemaphoreSlim]::new(3, 2) }
    $t1 -eq 'System.ArgumentOutOfRangeException' -and $t2 -eq 'System.ArgumentOutOfRangeException'
}

Add-Check 'semaphoreslim_wait_zero_and_timeout_false_and_count_unchanged_bool' {
    $s = [System.Threading.SemaphoreSlim]::new(0, 2)
    $w0 = $s.Wait(0)
    $w30 = $s.Wait(30)
    $cnt = $s.CurrentCount
    $s.Dispose()
    (-not $w0) -and (-not $w30) -and $cnt -eq 0
}

Add-Check 'semaphoreslim_parameterless_release_returns_previous_int_and_wait_consumes_bool' {
    $s = [System.Threading.SemaphoreSlim]::new(0, 2)
    $r0 = $s.Release()
    $c1 = $s.CurrentCount
    $r1 = $s.Release()
    $c2 = $s.CurrentCount
    $w = $s.Wait(100)
    $c3 = $s.CurrentCount
    $s.Dispose()
    ($r0 -is [int]) -and ($r0 -eq 0) -and ($c1 -eq 1) -and ($r1 -eq 1) -and ($c2 -eq 2) -and $w -and ($c3 -eq 1)
}

Add-Check 'semaphoreslim_release_int_adds_exact_and_nonpositive_throws_argoutofrange_bool' {
    $s = [System.Threading.SemaphoreSlim]::new(0, 5)
    $null = $s.Release(2)
    $cAfter2 = $s.CurrentCount
    $t0 = Get-InnerTypeName { $null = $s.Release(0) }
    $tm = Get-InnerTypeName { $null = $s.Release(-1) }
    $cFinal = $s.CurrentCount
    $s.Dispose()
    ($cAfter2 -eq 2) -and $cFinal -eq 2 -and
        $t0 -eq 'System.ArgumentOutOfRangeException' -and $tm -eq 'System.ArgumentOutOfRangeException'
}

Add-Check 'semaphoreslim_overflow_beyond_max_throws_semaphorefull_and_preserves_count_bool' {
    $s = [System.Threading.SemaphoreSlim]::new(1, 2)
    $null = $s.Release()
    $cFull = $s.CurrentCount
    $tOver = Get-InnerTypeName { $null = $s.Release() }
    $cAfter = $s.CurrentCount
    $s.Dispose()
    ($cFull -eq 2) -and $cAfter -eq 2 -and $tOver -eq 'System.Threading.SemaphoreFullException'
}

Add-Check 'semaphoreslim_availablewaithandle_manualreset_and_waitone_does_not_consume_bool' {
    $s = [System.Threading.SemaphoreSlim]::new(0, 1)
    $wh = $s.AvailableWaitHandle
    $isMr = $wh.GetType().FullName -eq 'System.Threading.ManualResetEvent'
    $initW = $wh.WaitOne(0)
    $null = $s.Release()
    $wAfterRel1 = $wh.WaitOne(0)
    $wAfterRel2 = $wh.WaitOne(0)
    $cntStill1 = $s.CurrentCount
    $took = $s.Wait(0)
    $cntAfterTake = $s.CurrentCount
    $handleAfterTake = $wh.WaitOne(0)
    $s.Dispose()
    $isMr -and (-not $initW) -and $wAfterRel1 -and $wAfterRel2 -and ($cntStill1 -eq 1) -and
        $took -and ($cntAfterTake -eq 0) -and (-not $handleAfterTake)
}

Add-Check 'semaphoreslim_disposed_wait_and_release_throw_objectdisposed_bool' {
    $s = [System.Threading.SemaphoreSlim]::new(1, 2)
    $s.Dispose()
    $tW = Get-InnerTypeName { $null = $s.Wait(0) }
    $tR = Get-InnerTypeName { $null = $s.Release() }
    ($tW -eq 'System.ObjectDisposedException') -and ($tR -eq 'System.ObjectDisposedException')
}

Add-Check 'countdownevent_four_props_new3_state_and_new0_already_set_bool' {
    $pubProps = @($cdType.GetProperties() | ForEach-Object { $_.Name } | Sort-Object) -join ','
    $ce = [System.Threading.CountdownEvent]::new(3)
    $c0 = [System.Threading.CountdownEvent]::new(0)
    $ok3 = $ce.InitialCount -eq 3 -and $ce.CurrentCount -eq 3 -and (-not $ce.IsSet) -and (-not $ce.WaitHandle.WaitOne(0))
    $ok0 = $c0.InitialCount -eq 0 -and $c0.CurrentCount -eq 0 -and $c0.IsSet
    $ce.Dispose(); $c0.Dispose()
    $pubProps -eq 'CurrentCount,InitialCount,IsSet,WaitHandle' -and $ok3 -and $ok0
}

Add-Check 'countdownevent_signal_true_only_at_zero_and_signal_after_zero_throws_invalidop_bool' {
    $ce = [System.Threading.CountdownEvent]::new(2)
    $r1 = $ce.Signal()
    $mid = ($ce.CurrentCount -eq 1 -and -not $ce.IsSet)
    $r2 = $ce.Signal()
    $end = ($ce.CurrentCount -eq 0 -and $ce.IsSet -and $ce.WaitHandle.WaitOne(0))
    $tExtra = Get-InnerTypeName { $null = $ce.Signal() }
    $ce.Dispose()
    (-not $r1) -and $mid -and $r2 -and $end -and ($tExtra -eq 'System.InvalidOperationException')
}

if ($script:order.Count -ne 10) { throw ('Expected 10 checks, got ' + $script:order.Count) }
foreach ($k in $script:order) {
    $v = if ($script:checks[$k]) { 'true' } else { 'false' }
    Write-Output ($k + '=' + $v)
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
semaphoreslim_two_ctors_and_only_currentcount_and_availablewaithandle_props_bool=true
semaphoreslim_ctor_bounds_negative_or_initial_gt_max_throw_argoutofrange_bool=true
semaphoreslim_wait_zero_and_timeout_false_and_count_unchanged_bool=true
semaphoreslim_parameterless_release_returns_previous_int_and_wait_consumes_bool=true
semaphoreslim_release_int_adds_exact_and_nonpositive_throws_argoutofrange_bool=true
semaphoreslim_overflow_beyond_max_throws_semaphorefull_and_preserves_count_bool=true
semaphoreslim_availablewaithandle_manualreset_and_waitone_does_not_consume_bool=true
semaphoreslim_disposed_wait_and_release_throw_objectdisposed_bool=true
countdownevent_four_props_new3_state_and_new0_already_set_bool=true
countdownevent_signal_true_only_at_zero_and_signal_after_zero_throws_invalidop_bool=true
```

![PowerShell 同步原语实测：SemaphoreSlim 信号量与 CountdownEvent 倒计数事件 终端实测输出截图](/images/ps-semaphoreslim-countdownevent-sync-primitives-output.png)

基础脚本在 Windows PowerShell 5.1 全新子进程运行，所有同步原语实例用完显式 `Dispose()`，所有预期抛错包在 `try/catch` 内并沿 `.InnerException` 链精确匹配 .NET 异常 `FullName`，不向 stderr 泄漏错误文本，10 个检查键全部输出 `true`。
- `semaphoreslim_two_ctors_and_only_currentcount_and_availablewaithandle_props_bool=true` 反射验证 2 个构造器（`Int32` 与 `Int32,Int32`）、公开属性仅 `AvailableWaitHandle` 和 `CurrentCount` 两项，且不存在 `InitialCount` 属性（读取为 `$null`）。
- `semaphoreslim_ctor_bounds_negative_or_initial_gt_max_throw_argoutofrange_bool=true` 确认 `new(-1)` 和 `new(3, 2)` 都沿异常链包含 `System.ArgumentOutOfRangeException`。
- `semaphoreslim_wait_zero_and_timeout_false_and_count_unchanged_bool=true` 验证 `new(0,2)` 上 `Wait(0)` 与 `Wait(30)` 均返回 `$false` 且 `CurrentCount` 保持 `0`。
- `semaphoreslim_parameterless_release_returns_previous_int_and_wait_consumes_bool=true` 确认无参 `Release()` 依次返回旧计数整数 `0`、`1`（对应计数变 1、2），随后 `Wait(100)` 返回 `$true` 并把计数扣到 `1`。
- `semaphoreslim_release_int_adds_exact_and_nonpositive_throws_argoutofrange_bool=true` 验证 `Release(2)` 精确加 2，而 `Release(0)` 和 `Release(-1)` 均抛 `ArgumentOutOfRangeException` 且不改计数。
- `semaphoreslim_overflow_beyond_max_throws_semaphorefull_and_preserves_count_bool=true` 验证达到上限后再 `Release` 抛 `SemaphoreFullException`，且 `CurrentCount` 保持在上限不变。
- `semaphoreslim_availablewaithandle_manualreset_and_waitone_does_not_consume_bool=true` 证明 `AvailableWaitHandle` 类型为 `System.Threading.ManualResetEvent`，两次 `WaitOne(0)` 都为 `True` 但 `CurrentCount` 不变，显式 `Wait(0)` 才扣减许可并让句柄重新变无信号。
- `semaphoreslim_disposed_wait_and_release_throw_objectdisposed_bool=true` 验证 `Dispose()` 后再调 `Wait(0)` 与 `Release()` 内层异常均为 `ObjectDisposedException`。
- `countdownevent_four_props_new3_state_and_new0_already_set_bool=true` 核对四个公开属性名，及 `new(3)` 未置位状态与 `new(0)` 立即 「IsSet=True」 完成状态。
- `countdownevent_signal_true_only_at_zero_and_signal_after_zero_throws_invalidop_bool=true` 验证计数 2 时第一次 `Signal()` 返回 `$false`、第二次减到 0 返回 `$true` 且 `IsSet`/`WaitHandle` 置位，之后再 `Signal` 抛 `InvalidOperationException`。

## 常见报错与排查对照

`SemaphoreSlim` 与 `CountdownEvent` 成员和行为实测对比：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 读取 `$s.InitialCount` 获取 `SemaphoreSlim` 的最大容量 | 该类没有 `InitialCount` 属性，PowerShell 静默返回 `$null` 导致后续算式出错 | 构造时自己把 `maxCount` 存在业务变量中；只有 `CountdownEvent` 才有 `InitialCount` 属性 |
| 在 PowerShell 函数里裸写 `$sem.Release()` 不接返回值 | 无参 `Release()` 返回旧计数整数（0、1…），混进函数输出流污染返回值数组或类型 | 一律写 `$null = $sem.Release()` 或显式 `$prev = $sem.Release()` 接收 |
| 对 `AvailableWaitHandle` 调 `WaitOne()` 返回 True 就直接干活 | `ManualResetEvent` 句柄只反映「有许可」信号且不消耗许可，多线程会同时看到 True 超额并发 | 真正获取许可必须调用 `$sem.Wait(timeoutMs)` 并检查返回 `$true`；句柄只用于事件通知等待 |
| 拿 `CountdownEvent.Signal()` 返回值当「这次信号是否成功」 | 它返回的是「本次是否把计数减到了 0」，中途非最后一次 Signal 返回 `$false` 是正常成功递减！ | 需要判断「是否最后一个完成者」才用 `if ($ce.Signal())`；递减本身看 `CurrentCount` 变化 |
| 计数已为 0 的 `CountdownEvent` 里直接调 `Signal()` 或 `AddCount()` 追加动态任务 | 两者在完成后都会抛 `InvalidOperationException`（到 0 后 Signal 也不允许） | 动态追加前置任务前先调 `if ($ce.TryAddCount()) { 启动新任务 }`，为 `$false` 则不追加 |
| 以为 `$ce.Reset(2)` 只改当前计数不改 `InitialCount` | 实测 `Reset(2)` 把 `InitialCount` 也改成了 2，后续无参 `Reset()` 会按新基数恢复 | 每批重置直接显式传新批次任务数 `Reset($batchCount)`，语义最明确 |

## 进阶验证：`Signal(n)` 与边界、`Reset`/`Reset(n)` 基数更新、`AddCount`/`TryAddCount` 完成态差异、信号量计数模型序列、句柄缓存与双 `Dispose` 幂等、重载签名

进阶脚本进一步验证倒计数事件在动态调整与重置下的精细行为，并用预演状态机逐操作对拍信号量的计数与返回值。

```powershell
$ErrorActionPreference = 'Stop'
$script:checks = [ordered]@{}
$script:order = [System.Collections.ArrayList]::new()
function Add-Check([string]$name, $scriptBlock) {
    $ok = $false
    try {
        $res = @(& $scriptBlock)
        $ok = ($res.Count -eq 1 -and [bool]$res[0])
    } catch { $ok = $false }
    $script:checks[$name] = $ok
    $null = $script:order.Add($name)
}
function Get-InnerTypeName([scriptblock]$sb) {
    try {
        $null = & $sb
        return 'NO_THROW'
    } catch {
        $cur = $_.Exception
        while ($null -ne $cur) {
            $fn = $cur.GetType().FullName
            if ($fn -eq 'System.Threading.SemaphoreFullException' -or
                $fn -eq 'System.ArgumentOutOfRangeException' -or
                $fn -eq 'System.InvalidOperationException' -or
                $fn -eq 'System.ObjectDisposedException' -or
                $fn -eq 'System.ArgumentNullException') {
                return $fn
            }
            $cur = $cur.InnerException
        }
        return $_.Exception.GetType().FullName
    }
}
$semType = [System.Threading.SemaphoreSlim]
$cdType = [System.Threading.CountdownEvent]

Add-Check 'countdownevent_signal_int_and_new_zero_and_signal_zero_bounds_bool' {
    $ce = [System.Threading.CountdownEvent]::new(3)
    $rSig2 = $ce.Signal(2)
    $cAfter2 = $ce.CurrentCount
    $rNext = $ce.Signal()
    $ce2 = [System.Threading.CountdownEvent]::new(1)
    $tSig0 = Get-InnerTypeName { $null = $ce2.Signal(0) }
    $tNewNeg = Get-InnerTypeName { [System.Threading.CountdownEvent]::new(-1) }
    $ce.Dispose(); $ce2.Dispose()
    ($rSig2 -eq $false) -and ($cAfter2 -eq 1) -and ($rNext -eq $true) -and ($tSig0 -eq 'System.ArgumentOutOfRangeException') -and ($tNewNeg -eq 'System.ArgumentOutOfRangeException')
}

Add-Check 'countdownevent_wait_timeout_false_until_final_signal_then_true_bool' {
    $ce = [System.Threading.CountdownEvent]::new(2)
    $wEarly = $ce.Wait(20)
    $null = $ce.Signal()
    $wMid = $ce.Wait(20)
    $cntMid = $ce.CurrentCount
    $null = $ce.Signal()
    $wDone = $ce.Wait(50)
    $ce.Dispose()
    (-not $wEarly) -and (-not $wMid) -and ($cntMid -eq 1) -and $wDone
}

Add-Check 'countdownevent_reset_and_reset_int_restore_counts_and_clear_issignal_bool' {
    $ce = [System.Threading.CountdownEvent]::new(3)
    $null = $ce.Signal()
    $ce.Reset()
    $okReset0 = ($ce.InitialCount -eq 3 -and $ce.CurrentCount -eq 3 -and -not $ce.IsSet)
    $null = $ce.Signal()
    $ce.Reset(2)
    $okReset2 = ($ce.InitialCount -eq 2 -and $ce.CurrentCount -eq 2 -and -not $ce.IsSet)
    $ce.Dispose()
    $okReset0 -and $okReset2
}

Add-Check 'countdownevent_addcount_tryaddcount_and_completed_invalidop_or_false_bool' {
    $ce = [System.Threading.CountdownEvent]::new(2)
    $ce.AddCount(2)
    $cAfterAdd = $ce.CurrentCount
    $tAdd0 = Get-InnerTypeName { $ce.AddCount(0) }
    $ce2 = [System.Threading.CountdownEvent]::new(1)
    $null = $ce2.Signal()
    $tryR = $ce2.TryAddCount()
    $cAfterTry = $ce2.CurrentCount
    $ce3 = [System.Threading.CountdownEvent]::new(1)
    $null = $ce3.Signal()
    $tAddDone2 = Get-InnerTypeName { $ce3.AddCount() }
    $ce.Dispose(); $ce2.Dispose(); $ce3.Dispose()
    ($cAfterAdd -eq 4) -and ($tAdd0 -eq 'System.ArgumentOutOfRangeException') -and
        ($tryR -eq $false) -and ($cAfterTry -eq 0) -and ($tAddDone2 -eq 'System.InvalidOperationException')
}

Add-Check 'semaphoreslim_initial_equals_max_sequential_waits_exhaust_bool' {
    $s = [System.Threading.SemaphoreSlim]::new(3, 3)
    $w1 = $s.Wait(10); $w2 = $s.Wait(10); $w3 = $s.Wait(10)
    $c0 = $s.CurrentCount
    $w4 = $s.Wait(10)
    $s.Dispose()
    $w1 -and $w2 -and $w3 -and ($c0 -eq 0) -and (-not $w4)
}

Add-Check 'semaphoreslim_mixed_acquire_release_sequence_matches_counter_model_bool' {
    $s = [System.Threading.SemaphoreSlim]::new(1, 3)
    $model = 1
    $ops = @('w', 'r', 'w', 'w', 'w', 'r2', 'w', 't', 'w', 'r')
    $okAll = $true
    foreach ($op in $ops) {
        switch ($op) {
            'w' {
                $actual = $s.Wait(5)
                $expected = ($model -gt 0)
                if ($expected) { $model-- }
                if ($actual -ne $expected) { $okAll = $false }
            }
            't' {
                $actual = $s.Wait(0)
                $expected = ($model -gt 0)
                if ($expected) { $model-- }
                if ($actual -ne $expected) { $okAll = $false }
            }
            'r' { $null = $s.Release(); $model++ }
            'r2' {
                $null = $s.Release(2)
                $model += 2
            }
        }
        if ($s.CurrentCount -ne $model) { $okAll = $false }
    }
    $s.Dispose()
    $okAll -and ($s.CurrentCount -eq $model)
}

Add-Check 'waithandles_manualreset_cached_per_instance_and_distinct_between_instances_bool' {
    $s1 = [System.Threading.SemaphoreSlim]::new(0, 1)
    $s2 = [System.Threading.SemaphoreSlim]::new(0, 1)
    $hA = $s1.AvailableWaitHandle
    $hB = $s1.AvailableWaitHandle
    $hOther = $s2.AvailableWaitHandle
    $sameRefCached = [object]::ReferenceEquals($hA, $hB)
    $diffInstances = -not [object]::ReferenceEquals($hA, $hOther)
    $typesOk = ($hA.GetType().FullName -eq 'System.Threading.ManualResetEvent') -and ($hOther.GetType().FullName -eq 'System.Threading.ManualResetEvent')
    $s1.Dispose(); $s2.Dispose()
    $sameRefCached -and $diffInstances -and $typesOk
}

Add-Check 'double_dispose_both_primitives_is_idempotent_without_throw_bool' {
    $s = [System.Threading.SemaphoreSlim]::new(1)
    $s.Dispose()
    $d1 = $true
    try { $s.Dispose() } catch { $d1 = $false }
    $ce = [System.Threading.CountdownEvent]::new(1)
    $ce.Dispose()
    $d2 = $true
    try { $ce.Dispose() } catch { $d2 = $false }
    $d1 -and $d2
}

Add-Check 'semaphoreslim_wait_overload_signatures_and_countdownevent_signal_overloads_bool' {
    $semWaitSigs = @($semType.GetMethods() | Where-Object { $_.Name -eq 'Wait' } | ForEach-Object { ($_.GetParameters() | ForEach-Object { $_.ParameterType.Name }) -join ',' })
    $cdSignalSigs = @($cdType.GetMethods() | Where-Object { $_.Name -eq 'Signal' } | ForEach-Object { ($_.GetParameters() | ForEach-Object { $_.ParameterType.Name }) -join ',' })
    ($semWaitSigs -contains 'Int32') -and ($semWaitSigs -contains 'TimeSpan') -and ($cdSignalSigs.Count -eq 2) -and (($cdSignalSigs -join ';') -match 'Int32')
}

Add-Check 'countdownevent_waithandle_stays_signaled_on_repeated_waitone_without_count_change_bool' {
    $ce = [System.Threading.CountdownEvent]::new(1)
    $wh = $ce.WaitHandle
    $pre = $wh.WaitOne(0)
    $null = $ce.Signal()
    $w1 = $wh.WaitOne(0)
    $w2 = $wh.WaitOne(0)
    $cAfter = $ce.CurrentCount
    $w3 = $ce.Wait(0)
    $ce.Dispose()
    (-not $pre) -and $w1 -and $w2 -and ($cAfter -eq 0) -and $w3
}

if ($script:order.Count -ne 10) { throw ('Expected 10 checks, got ' + $script:order.Count) }
foreach ($k in $script:order) {
    $v = if ($script:checks[$k]) { 'true' } else { 'false' }
    Write-Output ($k + '=' + $v)
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
countdownevent_signal_int_and_new_zero_and_signal_zero_bounds_bool=true
countdownevent_wait_timeout_false_until_final_signal_then_true_bool=true
countdownevent_reset_and_reset_int_restore_counts_and_clear_issignal_bool=true
countdownevent_addcount_tryaddcount_and_completed_invalidop_or_false_bool=true
semaphoreslim_initial_equals_max_sequential_waits_exhaust_bool=true
semaphoreslim_mixed_acquire_release_sequence_matches_counter_model_bool=true
waithandles_manualreset_cached_per_instance_and_distinct_between_instances_bool=true
double_dispose_both_primitives_is_idempotent_without_throw_bool=true
semaphoreslim_wait_overload_signatures_and_countdownevent_signal_overloads_bool=true
countdownevent_waithandle_stays_signaled_on_repeated_waitone_without_count_change_bool=true
```

前三条验证 `CountdownEvent` 信号递减与重置：`countdownevent_signal_int_and_new_zero_and_signal_zero_bounds_bool=true` 实测 `new(3)` 上 `Signal(2)` 只减到 1 返回 `$false`，再 `Signal()` 减到 0 返回 `$true`；`Signal(0)` 与 `new(-1)` 均抛 `ArgumentOutOfRangeException`。`countdownevent_wait_timeout_false_until_final_signal_then_true_bool=true` 验证 `new(2)` 依次在初始、减到 1 时 `Wait` 返回 `$false`，减到 0 后 `Wait(50)` 返回 `$true`。`countdownevent_reset_and_reset_int_restore_counts_and_clear_issignal_bool=true` 确认无参 `Reset()` 恢复 「InitialCount=CurrentCount=3」 且 「IsSet=False」，而 `Reset(2)` 把 `InitialCount` 和 `CurrentCount` **同时**设为 2。
第四到第七条覆盖动态计数与句柄细节：`countdownevent_addcount_tryaddcount_and_completed_invalidop_or_false_bool=true` 确认 `AddCount(2)` 正常累加、`AddCount(0)` 抛 `ArgumentOutOfRangeException`，完成到 0 后 `TryAddCount()` 返回 `$false` 不改计数、而 `AddCount()` 抛 `InvalidOperationException`。`semaphoreslim_initial_equals_max_sequential_waits_exhaust_bool=true` 验证 `new(3,3)` 连续 3 次 `Wait(10)` 成功耗尽、第 4 次失败。`semaphoreslim_mixed_acquire_release_sequence_matches_counter_model_bool=true` 用 10 步混合获取/超时/释放操作与本地整数模型逐步对拍，每次操作后真实 `CurrentCount` 与模型值完全一致。`waithandles_manualreset_cached_per_instance_and_distinct_between_instances_bool=true` 证明同一信号量重复取 `AvailableWaitHandle` 是同一缓存引用、不同实例句柄引用不同且均为 `ManualResetEvent`。
最后三条验证幂等与重载契约：`double_dispose_both_primitives_is_idempotent_without_throw_bool=true` 确认两个类各自连续调用两次 `Dispose()` 均不抛异常；`semaphoreslim_wait_overload_signatures_and_countdownevent_signal_overloads_bool=true` 反射核对 `SemaphoreSlim.Wait` 含 `Int32` 与 `TimeSpan` 重载，`CountdownEvent.Signal` 共 2 个重载（无参与 `Int32`）；`countdownevent_waithandle_stays_signaled_on_repeated_waitone_without_count_change_bool=true` 确认完成态下句柄重复 `WaitOne(0)` 恒为 True 且 `CurrentCount` 不变。

## 注意事项与适用边界

- PowerShell 的 `try/catch` 捕获 .NET 方法调用异常时，最外层 `$_.Exception.GetType().FullName` 通常是 `System.Management.Automation.MethodInvocationException`（包装类型），真正的 `SemaphoreFullException` / `ArgumentOutOfRangeException` / `InvalidOperationException` / `ObjectDisposedException` 在 `.InnerException` 链里——写日志或断言请遍历 InnerException 链，不要只看最外层。
- 两个同步原语本身都是线程安全的计数器，但「先读 `.CurrentCount` 再决定下一步动作」的组合操作**不是**原子的（检查与执行之间别的线程可能改变计数）；并发互斥请以 `Wait` 返回值或锁内操作为准，不要拿属性快照做并发准入判断。
- 如果你把 `SemaphoreSlim` 或 `CountdownEvent` 跨 Runspace 共享使用，务必在对象传给后台任务**之后**不要提前在主线程 `Dispose()`，并保证每个后台分支退出前要么完成 Signal 要么由主控在超时分支明确降级处理——主控只凭 `Wait(timeout)` 超时就直接 Dispose 并退出进程，可能让尚未退出的后台 Runspace 访问已释放对象。
- 本文测试固定使用 Windows PowerShell 5.1（.NET Framework）的异常包装类型与重载签名；在 PowerShell 7（现代 .NET）下 .NET 内部行为一致（计数与异常类型相同），但 PowerShell 对方法异常的包装方式、以及某些重载可空参数绑定细节可能略有差异，跨版本部署时建议对关键分支重跑本文沙箱脚本实测。
