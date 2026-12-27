---
title: PowerShell 5.1 泛型 Stack 与 Queue 实测：LIFO/FIFO、ToArray 顺序差异、PS5.1 缺失的 TryPop
  与构造反转坑
slug: ps-generic-stack-queue-lifo-fifo
summary: 实测 PS 5.1 泛型 Stack/Queue 顺序、异常与 TryPop 缺失边界。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-10-11'
publishedAt: '2026-10-11'
tags:
- powershell
- 泛型集合
- stack
- queue
- 数据结构
---

在 PowerShell 5.1 脚本里做撤销栈、括号匹配、深度优先遍历（DFS）或任务队列、广度优先遍历（BFS）、消息缓冲时，很多人还在用普通 PowerShell 数组配 `+=` 追加、`$arr[0]` 取首元素，或者到处写 `$list.RemoveAt(...)`——既慢又容易把顺序搞反，其实 .NET 自带的泛型容器 `[System.Collections.Generic.Stack[T]]`（后进先出栈）和 `[System.Collections.Generic.Queue[T]]`（先进先出队列）在 Windows PowerShell 5.1 里开箱即用，方法直观（`Push`/`Pop`/`Peek` 与 `Enqueue`/`Dequeue`/`Peek`）且内部按专用结构扩容，效率比普通数组 `+=` 高得多。

我们在 Windows PowerShell 5.1.26100.10248（.NET Framework 4.x）上对这两个容器的方法返回值、遍历顺序、`ToArray()` 顺序、空集合异常、构造器行为和公开属性/方法列表做了逐项实机测试，发现了几条**专门属于 PS 5.1 老版 .NET 的重要差异**（比如网文里常写的 `TryPop`、`TryDequeue`、`Capacity` 属性在 PS 5.1 里**根本不存在**）以及一个最常见的顺序颠倒坑：

1. **`Stack[T]` 是严格后进先出（LIFO）：`Peek()` 只看不删、`Pop()` 返回并移除栈顶，空栈操作抛内层 `InvalidOperationException`**：向 `Stack[string]` 依次 `Push('a')`、`Push('b')`、`Push('c')` 后实测：`.Count` 为 `3`，`.Peek()` 返回 `'c'` 且不改变栈内容，`$popped = $st.Pop()` 返回值 `'c'` 并把 `'c'` 弹出，此时再 `.Peek()` 变为 `'b'`、`.Count` 变为 `2`。空栈上调用 `.Pop()` 或 `.Peek()` 都会抛异常——在 PowerShell 里直接 `try { $st.Pop() } catch {}` 捕获到的外层异常通常是 `System.Management.Automation.MethodInvocationException`（.NET 方法调用包装），**沿 `.InnerException` 往下看内层类型是 `System.InvalidOperationException`**（实测 `Pop` 和 `Peek` 的空栈内层 `FullName` 都是 `'System.InvalidOperationException'`，失败后栈的 `Count` 仍为 `0` 不变）。因此「先检查 `$st.Count -gt 0` 再 Pop」是安全消费的固定姿势（例如 `while ($st.Count -gt 0) { ... $st.Pop() }`——实测按 `1..10` 入栈后用该循环依次 Pop，收集序列精确为 `'10,9,8,7,6,5,4,3,2,1'` 最终栈清空）。`Stack` 也没有参数为空时安全返回默认值的方法：实测 `.PSObject.Methods['TryPop']` 为 **`$null`**（不存在！）。
2. **PS 5.1 .NET Framework 特有边界：`Stack[T]` 和 `Queue[T]` 都没有 `TryPop`/`TryDequeue`，也没有公开 `Capacity` 属性，也没有 `Item` 下标索引器！** 如果你看的是现代 .NET（.NET Core/.NET 5+）文档或博客示例，照着写下面这些在 PS 5.1 里都会失灵（全部经 `.PSObject.Properties` / `.PSObject.Methods` 实机核实）：
   - **`TryPop` 不存在**：`$st.PSObject.Methods['TryPop']` 为 `$null`（`$null -ne` 判断为 False）。
   - **`TryDequeue` 不存在**：`$emptyQ.PSObject.Methods['TryDequeue']` 同样为 `$null`——在 PS 5.1 里想「安全出队不抛错」只能先判断 `$q.Count -gt 0`（或用 `try/catch` 兜底），不要写现代 .NET 的 `TryDequeue(...)` 带 `[ref]` 参数形式，会直接报方法不存在。
   - **公开属性里看不到 `Capacity`**：两个泛型容器在 PS 5.1 中通过 `PSObject.Properties` 看到的公开实例属性精确只有 **`Count`、`IsSynchronized`、`SyncRoot`** 三个——`$st.PSObject.Properties['Capacity']` 和 `$q.PSObject.Properties['Capacity']` 都等于 `$null`（直接读 `$q.Capacity` 只会得到 `$null` 而不是容量数值）！要观察容器里有多少元素只看 `.Count`。
   - **不支持按整数下标随机访问（无 `Item` 索引器属性）**：两者 `.PSObject.Properties['Item']` 均为 `$null`，不能写 `$st[0]` 或 `$q[0]` 当数组下标取值（栈要拿元素用 `Peek`/`Pop` 或 `ToArray()` 后对数组下标，队列同理）。另外普通的 PowerShell 数组（如 `$arr = @('a', 'b')`）本身没有 `.Push()` 或 `.Pop()` 实例方法（实测 `$arr.PSObject.Methods['Push']` 和 `['Pop']` 都为 `$null`），不要指望把普通 `@()` 数组直接当栈用。
3. **`ToArray()` 和 `foreach` 遍历顺序：Stack 和 Queue 方向相反，且「用数组构造 Stack 会反转顺序」是头号坑**：
   - 对 `Stack`：依次 Push `a, b, c` 后，**`.ToArray()` 和 `foreach` 遍历出来的顺序完全一样，都是栈顶到栈底——即 `'c,b,a'`**（实测两者拼接字符串都精确等于 `'c,b,a'`）！这跟很多人以为「`ToArray` 会还原成插入顺序 `a,b,c`」正好相反。
   - 对 `Queue`：依次 Enqueue `a, b, c` 后，FIFO 顺序为：`.Peek()` 得 `'a'` 且 `.Count` 仍为 `3`，`.Dequeue()` 返回 `'a'` 后 `.Count` 变 `2`，此时 `.ToArray()` 拼接为 **`'b,c'`**（队首到队尾，保持插入顺序！按 `1..8` 入队后用 `while ($q.Count -gt 0) { $q.Dequeue() }` 循环全部取出，序列精确是 `'1,2,3,4,5,6,7,8'` 升序原顺序）。
   - **构造器大坑——从已有数组/列表创建 Stack 的顺序反转**：执行 `New-Object 'System.Collections.Generic.Stack[string]' (, [string[]]@('x', 'y', 'z'))`（注意用 `,` 一元逗号防 PowerShell 把数组拆开当多个参数）创建出来的栈，`.ToArray()` 结果是 **`'z,y,x'`**，栈顶 `.Peek()` 是 `'z'`！原理是该构造器按传入可枚举对象的**顺序依次执行 Push**：先把 `'x'` 压入栈底，再压 `'y'`，最后把 `'z'` 压在最顶上——所以输入数组的第一个元素反而沉到了栈底！而反向用「`ToArray` 结果再构造一次 Stack」做两次转换后又能翻回原顺序（本文进阶测试验证：`['a','b','c']` -> 构造 `s1` 后 `s1.ToArray()` 为 `'c,b,a'`，再用 `[string[]]$s1.ToArray()` 构造 `s2`，`s2.ToArray()` 精确回到 `'a,b,c'`——两次反转还原）。
4. **`Clear()` 直接清空计数、`.Contains()` 精确反映当前剩余成员、引用类型元素保持对象引用同一性**：两者都支持 `.Clear()`（实测含两个元素的 Stack 和 Queue 调 `Clear()` 后 `.Count` 都变为 `0`，随后再 Pop/Dequeue 同样触发内层 `InvalidOperationException`）。两者都有 `.Contains(item)` 方法返回布尔值：实测 `Stack[int]` 推入 `10` 和 `42` 弹出 `42` 后，`Contains(10)` 为 True 而 `Contains(42)` 为 False；`Queue[int]` 入队 `7` 和 `8` 出队 `7` 后，`Contains(8)` 为 True、`Contains(7)` 为 False。对于引用类型元素（用 `Stack[object]` 装两个不同对象实例），`.Peek()` 重复调用和 `.Pop()` 弹出的对象与原始对象是**同一引用实例**（`[object]::ReferenceEquals` 判断全部为 True，不会复制对象副本）。泛型值类型则严格保留元素运行时类型：`Stack[int]` 弹出的值 `.GetType().FullName` 精确为 `'System.Int32'`、`Queue[int]` 出队的值也是 `'System.Int32'`。在更大规模（500 个元素 `0..499`）下测试：Queue 先出队得到 `0`、Stack 先弹出得到 `499`，剩余 `Count` 均精确为 `499`。
5. **PowerShell 调用构造器和泛型方法的小贴士**：实例化无参构造器用 `[System.Collections.Generic.Stack[string]]::new()` 或 `New-Object` 都很稳（`::new()` 简洁明确，推荐统一用 `::new()`）；唯独「从数组构造」时传参括号解析需要注意——我们实测稳定可用的写法是 `New-Object 'System.Collections.Generic.Stack[string]' (, [string[]]@('x', 'y', 'z'))`（泛型类型名用字符串加引号传给 `New-Object`，参数列表前加一元逗号 `,` 把 `string[]` 数组整体作为单个参数包进去），避免 PowerShell 参数绑定把 3 个字符串拆成 3 个构造参数去找不存在的三参构造器！另外因为 PS 对 .NET 方法返回值会经管道自动解包/枚举，**写 `$arr = $st.ToArray()` 时如果栈里只有 1 个元素，PowerShell 可能把它拆包成单个标量元素而不是单元素数组**（PowerShell 数组自动化行为）——想始终保留数组包装可写 `[string[]]$arr = $st.ToArray()` 或用 `@($st.ToArray())` 强制包成数组，遍历或拼接字符串时也要注意单元素边界。

本文基础与进阶脚本各 10 项断言均在 PS 5.1 全新子进程独立运行，全部使用纯 ASCII 源码、所有异常类型判断沿 `.InnerException` 链安全查找，跨沙盒稳定输出 `true`。

## 操作与核心参数

下面的核心示例在 PowerShell 5.1 中演示 `Stack` 与 `Queue` 的 LIFO/FIFO 差异、`ToArray` 顺序对比、数组构造反转坑、缺失方法检查与内层异常类型：

```powershell
$ErrorActionPreference = 'Stop'

Write-Output '--- Stack LIFO ---'
$st = [System.Collections.Generic.Stack[string]]::new()
foreach ($x in @('a', 'b', 'c')) { $st.Push($x) }
Write-Output ("initial Count=" + $st.Count + " Peek=" + $st.Peek())
$top = $st.Pop()
Write-Output ("after Pop returned=" + $top + " Peek=" + $st.Peek() + " Count=" + $st.Count)

$stFull = [System.Collections.Generic.Stack[string]]::new()
foreach ($x in @('a', 'b', 'c')) { $stFull.Push($x) }
Write-Output ("Stack ToArray order: " + ($stFull.ToArray() -join ','))
$sFromArr = New-Object 'System.Collections.Generic.Stack[string]' (, [string[]]@('x', 'y', 'z'))
Write-Output ("Stack from ['x','y','z'] ToArray order: " + ($sFromArr.ToArray() -join ',') + " top=" + $sFromArr.Peek())

Write-Output '--- Queue FIFO ---'
$q = [System.Collections.Generic.Queue[string]]::new()
foreach ($x in @('a', 'b', 'c')) { $q.Enqueue($x) }
$qpeek = $q.Peek()
$qAfterPeekCount = $q.Count
$qDeq = $q.Dequeue()
Write-Output ("Queue Peek=" + $qpeek + " (count after peek=" + $qAfterPeekCount + ") Dequeue=" + $qDeq + " remaining ToArray=" + ($q.ToArray() -join ','))

Write-Output '--- Empty collection exceptions (inner type) ---'
$eSt = [System.Collections.Generic.Stack[string]]::new()
try { $null = $eSt.Pop() } catch {
    Write-Output ("Empty Stack Pop inner type: " + $_.Exception.InnerException.GetType().FullName)
}
$eQ = [System.Collections.Generic.Queue[string]]::new()
try { $null = $eQ.Dequeue() } catch {
    Write-Output ("Empty Queue Dequeue inner type: " + $_.Exception.InnerException.GetType().FullName)
}

Write-Output '--- PS 5.1 (.NET Framework) method/property surface ---'
Write-Output ("Stack has TryPop? " + ($null -ne $st.PSObject.Methods['TryPop']))
Write-Output ("Queue has TryDequeue? " + ($null -ne $q.PSObject.Methods['TryDequeue']))
Write-Output ("Stack has Capacity property? " + ($null -ne $st.PSObject.Properties['Capacity']))
Write-Output ("Queue has Capacity property? " + ($null -ne $q.PSObject.Properties['Capacity']))
Write-Output ("Queue props list: " + (($q.PSObject.Properties.Name | Sort-Object) -join ', '))

Write-Output '--- Undo simulation with Stack ---'
$state = 'initial'
$undo = [System.Collections.Generic.Stack[string]]::new()
foreach ($s in @('edit-1', 'edit-2')) {
    $undo.Push($state)
    $state = $s
}
Write-Output ("state before undo = " + $state)
$state = $undo.Pop()
$state = $undo.Pop()
Write-Output ("state after 2 undos = " + $state)
```

| Queue[T]（队列）实测行为 | Stack[T]（栈）实测行为 | Queue[T]（队列）实测行为 |
|---|---|---|
| 添加元素方法 | `.Push(item)` 压入栈顶（后进先出 LIFO） | `.Enqueue(item)` 加到队尾（先进先出 FIFO） |
| 查看首/顶元素（不移除） | `.Peek()` 返回栈顶元素，`Count` 不变（多次 Peek 结果一致） | `.Peek()` 返回队首元素（先入队的 `'a'`），连续 Peek 三次 `Count` 不变 |
| 移除并返回元素 | `.Pop()` 返回并移除栈顶（a,b,c 入栈先弹 `'c'`）；循环 Pop 得到 `'10,9,...,1'` 逆序 | `.Dequeue()` 返回并移除队首（a,b,c 入队先出 `'a'`）；循环 Dequeue 得到 `'1,2,...,8'` 正序 |
| 空集合上 Pop/Dequeue/Peek | 空 `.Pop()` 与 `.Peek()` 均抛异常，内层链含 `System.InvalidOperationException`，`Count` 仍为 0 | 空 `.Dequeue()` 抛异常，内层链含 `System.InvalidOperationException`；外层常为 PowerShell 包装异常 |
| `ToArray()` 返回顺序 | 栈顶到栈底：a,b,c 入栈后 `ToArray()` 顺序为 **`'c,b,a'`**（逆插入序） | 队首到队尾：a,b,c 入队后 `ToArray()` 顺序为 **`'b,c'`**（正插入序） |
| `foreach` 直接遍历顺序 | 与 `ToArray()` 一致为 `'c,b,a'`（栈顶优先） | FIFO 顺序（与 `ToArray()` 同向） |
| 用现有数组构造容器 | 按枚举顺序依次 Push：传 `('x','y','z')` 得栈顶 `'z'`、`ToArray()` 为 `'z,y,x'`（顺序反转坑） | 按枚举顺序依次 Enqueue（Queue 构造无 LIFO 反转效应，顺序同入参） |
| PS 5.1 缺失的方法 | **无 `TryPop` 方法**（`PSObject.Methods['TryPop']` 为 `$null`） | **无 `TryDequeue` 方法**（`PSObject.Methods['TryDequeue']` 为 `$null`） |
| PS 5.1 公开属性列表 | `Count, IsSynchronized, SyncRoot`——**无 `Capacity` 公开属性**，也**无 `Item` 索引器属性** | `Count, IsSynchronized, SyncRoot`——**无 `Capacity` 公开属性**，也**无 `Item` 索引器属性** |
| 清空、成员检查与元素类型 | `.Clear()` 后 `Count` 为 0；`.Contains(x)` 随出栈精确更新；引用元素 `ReferenceEquals` 保持同一引用；`int` 元素类型为 `Int32` | `.Clear()` 后 `Count` 为 0；`.Contains(x)` 随出队精确更新；500 个元素入队先出 `'0'`、剩余 `Count` 精确 |
| 与普通 PowerShell 数组区别 | 普通 `@('a','b')` 数组**没有 `Push`/`Pop` 实例方法**，需要专用栈类型 | 普通数组用 `+=` 追加有 O(n) 重分配开销，高频队列场景用 `Queue[T]` 更合适 |

## 实测场景：在 PowerShell 自动化脚本里实现目录深度优先扫描、撤销历史栈与有界任务队列

PowerShell 日常脚本里非常需要用栈或队列的三个真实场景是：文件系统深度优先遍历（手动控制目录栈）、文本/配置变更的撤销重做栈、以及按顺序消费待处理任务列表。用泛型 `Stack[T]`/`Queue[T]` 替代手搓数组 `+=` 时，注意以下实战技巧能让脚本稳得多。

**1. 目录深度优先遍历（DFS）用 `Stack` 时，压栈顺序决定访问顺序。** 由于栈是 LIFO（后进先出），如果你希望子目录按字母升序优先被访问，压栈时要按**降序**压入子项（后压入的小名字排在栈顶先弹出）——这是递归改显式栈时最常见的顺序疑惑来源。另一个实用技巧是栈里存 `PSObject`（自定义属性携带路径和深度层级，如 `[pscustomobject]@{ Path = $p; Depth = $d }`），配合 `Stack[object]` 或 `Stack[psobject]`（用 `[System.Collections.Generic.Stack[object]]::new()` 最通用）就能同时保存「当前路径」和「递归深度」两个状态，不用担心 PS 函数递归深度过大或闭包变量捕获混乱。弹栈处理完一个目录后用 `$q.Contains(...)` 或 HashSet 判重集合防止目录符号链接/Junction 循环引用导致无限遍历——用 `.Contains` 或 `@{}` 哈希表判重比每次遍历栈数组快得多。

**2. 用 `Queue` 写 BFS（广度优先搜索）与多步任务流，注意 `Count` 循环终止条件。** 本文进阶脚本用 `Queue[string]` 对一个固定小图（`A -> B,C`，`B -> D`，`C -> D,E`）跑广度优先遍历，配合一个 `$seen = @{}` 哈希表做「入队即标记已发现」（而不是等出队才标记，否则同一节点会被重复入队两次！）——实测访问顺序精确为 `'A,B,C,D,E'`。这个「入队即标记」细节是所有图遍历 BFS 的标准写法，配合 `$q.Count -gt 0` 作为 `while` 条件天然在没有重复入队时准确终止。如果你的队列元素是外部工作项（文件路径、待下载 URL、待重启服务名），建议队列类型用 `Queue[string]` 或 `Queue[object]`，消费循环写成：
- 循环条件 `while ($q.Count -gt 0)`；
- 循环体内先 `$item = $q.Dequeue()` 再处理 `$item`（这样处理失败抛异常时该项已出队不会死循环重试同一个坏项——除非你**故意**要做失败重入队：处理失败时捕获异常后 `$q.Enqueue($item)` 并配合重试次数上限字典，避免坏任务无限循环把脚本挂死）。这个「重试必须有次数上限」在生产 PowerShell 脚本里非常关键：裸写「catch 里重新 Enqueue 不加计数」遇到持续失败的文件就是死循环。

**3. 撤销/回滚栈（Undo / Rollback Stack）是 Stack 最经典的脚本用途。** 执行一连串配置变更（如修改注册表键、改文件 ACL、批量重命名文件、改环境变量）时，每次变更前把「当前旧状态快照（或回滚操作脚本块）」`Push` 进 `Stack`：一旦中途某步报错进入 `catch`，只需 `while ($undoStack.Count -gt 0) { $undoAction = $undoStack.Pop(); & $undoAction }` 就能**按变更的严格逆序逐个回滚**（后改的先回滚——比如先建目录再在里面建文件，回滚时必须先删文件再删目录，顺序完全不能反！Stack 的 LIFO 特性天生就是事务补偿的正确数据结构）。脚本块（`[scriptblock]`）实例也可以放进 `Stack[scriptblock]`（或 `Stack[object]`）里通过 `& $sb` 调用——这样每个回滚闭包可以捕获当时的上下文参数，回滚代码非常紧凑。注意捕获变量时要确保闭包绑定的是当次迭代的独立变量（PowerShell 循环变量闭包捕获陷阱与 Python 类似，用辅助函数参数传入快照值生成脚本块最稳）。

**4. 批量转数组或拼接结果时的「单元素拆包」与「空集合」边界。** 在 PowerShell 中调用 `$st.ToArray()` 赋值给变量 `$x = $st.ToArray()`：空栈时 `$x` 是空数组（`Count` 0），1 个元素时 PowerShell 可能把 `string[]` 拆成单个 `string`（此时 `$x.Length` 变成字符串的字符长度而不是元素个数 1——这是 PowerShell 里最臭名昭著的标量拆包坑！例如栈里只有一个 `'abc'`，`$x.ToArray()` 赋给 `$x` 后 `$x.Count` 是 1 但 `$x.Length` 是 3！）。规避办法很简单：需要稳定按数组处理时写 `$x = @($st.ToArray())` 或预类型化 `[string[]]$x = $st.ToArray()`，这样无论 0 个、1 个还是多个元素，`$x` 的类型都固定是数组、`.Count` 永远是元素个数。同理遍历 `$st` 时直接用 `foreach ($item in $st)`（语句形式而不是管道 `$st | ForEach-Object`，管道同样会触发枚举但语句 foreach 直接迭代集合最直观）并按 `.Count` 统计数量就不会踩标量陷阱。

**5. 跨版本兼容（PS 5.1 vs PowerShell 7）时别乱用新 API。** 本文已实测 PS 5.1 没有 `TryPop`/`TryDequeue` 和公开 `Capacity`；虽然 PowerShell 7（基于现代 .NET）中 `Queue<T>`/`Stack<T>` 支持更多现代方法（如 `TryDequeue`/`TryPop`），但**只使用 `Count`、`.Push`/`.Pop`/`.Peek`、`.Enqueue`/`.Dequeue`、`.ToArray`、`.Clear`、`.Contains`** 这套交集 API 就能同时兼容 PS 5.1 和 PS 7，让你的 `.ps1` 脚本不用加版本判断 if-else 也能在两代 PowerShell 上跑得一样准。另外 PS 5.1 里用 `::new()` 构造泛型类型写法 `[System.Collections.Generic.Queue[string]]::new()` 在 PS 5.1 和 PS 7 都支持（`::new` 从 PowerShell 5.0 起引入），比老式 `New-Object` 字符串类型名更直观；只在需要「从数组构造 Stack」注意数组参数包成一元逗号列表或先把数组显式预类型化为 `[string[]]` 变量再传入 `::new($typedArray)`——预先把 `$arr = [string[]]@('x','y','z')` 定义成类型明确的 `[string[]]` 变量再写 `[System.Collections.Generic.Stack[string]]::new($arr)`，比把 `New-Object` 和逗号混写更清晰可读（实测前在交互式会话里确认构造解析符合预期即可，入参若数组元素少于 2 个时类型强制转换尤其重要）。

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

$st = [System.Collections.Generic.Stack[string]]::new()
foreach ($x in @('a', 'b', 'c')) { $st.Push($x) }
$cInit = $st.Count
$p1 = $st.Peek()
$pop1 = $st.Pop()
$p2 = $st.Peek()
$cAfter = $st.Count
$c1 = ($cInit -eq 3) -and ($p1 -eq 'c') -and ($pop1 -eq 'c') -and ($p2 -eq 'b') -and ($cAfter -eq 2)
Emit 'stack_push_peek_pop_count_lifo_exact_bool' $c1

$st2 = [System.Collections.Generic.Stack[string]]::new()
foreach ($x in @('a', 'b', 'c')) { $st2.Push($x) }
$arrOrder = $st2.ToArray() -join ','
$iterList = New-Object System.Collections.ArrayList
foreach ($item in $st2) { $null = $iterList.Add($item) }
$enumOrder = ($iterList.ToArray() -join ',')
$c2 = ($arrOrder -eq 'c,b,a') -and ($enumOrder -eq 'c,b,a')
Emit 'stack_toarray_and_foreach_both_top_to_bottom_order_bool' $c2

$stFromArr = New-Object 'System.Collections.Generic.Stack[string]' (, [string[]]@('x', 'y', 'z'))
$topFromArr = $stFromArr.Peek()
$c3 = (($stFromArr.ToArray() -join ',') -eq 'z,y,x') -and ($topFromArr -eq 'z')
Emit 'stack_ctor_from_enumerable_pushes_in_order_reversing_top_bool' $c3

$emptySt = [System.Collections.Generic.Stack[string]]::new()
$exPop = $null; $exPeek = $null
try { $null = $emptySt.Pop() } catch { $exPop = $_.Exception }
try { $null = $emptySt.Peek() } catch { $exPeek = $_.Exception }
$c4a = ($null -ne $exPop) -and (Has-InnerType $exPop 'System.InvalidOperationException')
$c4b = ($null -ne $exPeek) -and (Has-InnerType $exPeek 'System.InvalidOperationException')
$c4c = ($emptySt.Count -eq 0)
Emit 'stack_empty_pop_and_peek_inner_invalidoperation_stay_zero_bool' ($c4a -and $c4b -and $c4c)

$c5a = ($null -eq $st.PSObject.Methods['TryPop'])
$c5b = ($null -eq $st.PSObject.Properties['Capacity'])
Emit 'stack_ps51_has_no_try_pop_and_no_public_capacity_bool' ($c5a -and $c5b)

$q = [System.Collections.Generic.Queue[string]]::new()
foreach ($x in @('a', 'b', 'c')) { $q.Enqueue($x) }
$qpk = $q.Peek()
$qcAfterPeek = $q.Count
$qdq = $q.Dequeue()
$qcAfterDeq = $q.Count
$qArr = $q.ToArray() -join ','
$c6 = ($qpk -eq 'a') -and ($qcAfterPeek -eq 3) -and ($qdq -eq 'a') -and ($qcAfterDeq -eq 2) -and ($qArr -eq 'b,c')
Emit 'queue_enqueue_peek_dequeue_fifo_toarray_order_bool' $c6

$emptyQ = [System.Collections.Generic.Queue[string]]::new()
$exDeq = $null
try { $null = $emptyQ.Dequeue() } catch { $exDeq = $_.Exception }
$c7a = ($null -ne $exDeq) -and (Has-InnerType $exDeq 'System.InvalidOperationException')
$c7b = ($null -eq $emptyQ.PSObject.Methods['TryDequeue'])
Emit 'queue_empty_dequeue_inner_invalidoperation_and_no_trydequeue_bool' ($c7a -and $c7b)

$c8a = ($null -ne $q.PSObject.Properties['Count']) -and ($null -eq $q.PSObject.Properties['Capacity'])
$c8b = ($q.Count -eq 2)
Emit 'queue_exposes_count_but_no_capacity_property_bool' ($c8a -and $c8b)

$sc = [System.Collections.Generic.Stack[int]]::new()
$sc.Push(1); $sc.Push(2)
$sc.Clear()
$qc = [System.Collections.Generic.Queue[int]]::new()
$qc.Enqueue(1); $qc.Enqueue(2)
$qc.Clear()
$exSc = $null; $exQc = $null
try { $null = $sc.Pop() } catch { $exSc = $_.Exception }
try { $null = $qc.Dequeue() } catch { $exQc = $_.Exception }
$c9 = ($sc.Count -eq 0) -and ($qc.Count -eq 0) -and (Has-InnerType $exSc 'System.InvalidOperationException') -and (Has-InnerType $exQc 'System.InvalidOperationException')
Emit 'clear_on_both_empties_count_and_subsequent_removal_throws_bool' $c9

$stInt = [System.Collections.Generic.Stack[int]]::new()
$stInt.Push(10); $stInt.Push(42)
$topInt = $stInt.Pop()
$qInt = [System.Collections.Generic.Queue[int]]::new()
$qInt.Enqueue(7); $qInt.Enqueue(8)
$d1Int = $qInt.Dequeue()
$c10a = ($topInt.GetType().FullName -eq 'System.Int32') -and ($topInt -eq 42) -and ($d1Int.GetType().FullName -eq 'System.Int32') -and ($d1Int -eq 7)
$c10b = ($stInt.Contains(10)) -and (-not $stInt.Contains(42)) -and ($qInt.Contains(8)) -and (-not $qInt.Contains(7))
Emit 'generic_int_element_runtime_type_and_contains_membership_bool' ($c10a -and $c10b)
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
stack_push_peek_pop_count_lifo_exact_bool=true
stack_toarray_and_foreach_both_top_to_bottom_order_bool=true
stack_ctor_from_enumerable_pushes_in_order_reversing_top_bool=true
stack_empty_pop_and_peek_inner_invalidoperation_stay_zero_bool=true
stack_ps51_has_no_try_pop_and_no_public_capacity_bool=true
queue_enqueue_peek_dequeue_fifo_toarray_order_bool=true
queue_empty_dequeue_inner_invalidoperation_and_no_trydequeue_bool=true
queue_exposes_count_but_no_capacity_property_bool=true
clear_on_both_empties_count_and_subsequent_removal_throws_bool=true
generic_int_element_runtime_type_and_contains_membership_bool=true
```

![PowerShell 5.1 泛型 Stack 与 Queue 实测：LIFO/FIFO、ToArray 顺序差异、PS5.1 缺失的 TryPop 与构造反转坑 终端实测输出截图](/images/ps-generic-stack-queue-lifo-fifo-output.png)

基础脚本在 PowerShell 5.1 独立子进程中测试 `Stack[string]`、`Queue[string]` 与对应 `int` 泛型实例，10 个检查键全部输出 `true`。

前三条固定 LIFO 顺序、遍历顺序与构造器反转现象：`stack_push_peek_pop_count_lifo_exact_bool=true` 记录 Push a/b/c 后 `Count` 为 3、`Peek` 为 `'c'`、`Pop` 返回 `'c'` 后新 `Peek` 为 `'b'`、`Count` 为 2；`stack_toarray_and_foreach_both_top_to_bottom_order_bool=true` 证明 `ToArray()` 拼接与 `foreach` 枚举拼接都精确为 `'c,b,a'`；`stack_ctor_from_enumerable_pushes_in_order_reversing_top_bool=true` 确认以 `string[]('x','y','z')` 构造 Stack 后 `ToArray()` 为 `'z,y,x'` 且栈顶为 `'z'`。

第四、五条核查空栈异常与 PS 5.1 缺失 API：`stack_empty_pop_and_peek_inner_invalidoperation_stay_zero_bool=true` 验证空栈 `Pop` 与 `Peek` 抛出的异常链中都含 `System.InvalidOperationException` 且栈 `Count` 保持 `0`；`stack_ps51_has_no_try_pop_and_no_public_capacity_bool=true` 确认 `TryPop` 方法与 `Capacity` 属性在 `PSObject` 元数据中均不存在。

第六到第八条验证队列 FIFO 与 PS 5.1 属性面：`queue_enqueue_peek_dequeue_fifo_toarray_order_bool=true` 精确记录 Queue 入队 a/b/c 后 Peek 为 `'a'` 且 `Count` 仍为 3、Dequeue 返回 `'a'` 后 `Count` 为 2、剩余 `ToArray` 拼接为 `'b,c'`；`queue_empty_dequeue_inner_invalidoperation_and_no_trydequeue_bool=true` 核对空队列 `Dequeue` 内层 `InvalidOperationException` 且无 `TryDequeue` 方法；`queue_exposes_count_but_no_capacity_property_bool=true` 确认 `Count` 属性存在、`Capacity` 属性不存在且当前 `Count` 为 `2`。

最后两条测试清空行为与泛型类型/成员查询：`clear_on_both_empties_count_and_subsequent_removal_throws_bool=true` 验证 `Clear()` 后两者 `Count` 均为 0 且再次移除抛内层 `InvalidOperationException`；`generic_int_element_runtime_type_and_contains_membership_bool=true` 确认 `int` 栈/队列取出元素的运行时类型 FullName 为 `System.Int32` 且 `.Contains` 对剩余与已移除元素分别返回 True 和 False。

## 常见报错与排查对照

在 PowerShell 里使用 `Stack` 与 `Queue` 时最常踩的六个坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 以为 `Stack.ToArray()` 返回的是入栈先后正序 | `ToArray()` 和 `foreach` 都从栈顶开始返回（`'c,b,a'`），不是入栈顺序 | 需要正插入序时先明确反转（或构建后反转数组），别把栈当队列打印 |
| 把普通数组 `$a = @()` 当栈或队列调 `$a.Pop()` / `$a.Push()` | 普通 PowerShell 数组没有 `Push`/`Pop` 实例方法，直接报方法不存在 | 显式使用 `[System.Collections.Generic.Stack[...]]::new()` 或 `Queue[...]::new()` |
| 照现代 .NET 博客写 `$q.TryDequeue([ref]$x)` 或 `$st.TryPop([ref]$x)` | PS 5.1 的 .NET Framework 泛型容器没有这两个方法（`PSObject.Methods` 中为 `$null`） | 用 `if ($q.Count -gt 0) { $item = $q.Dequeue() }` 先判 Count 再取，跨 PS 5.1/7 兼容 |
| 读取 `$q.Capacity` 查看容量 | PS 5.1 的 Stack/Queue 无公开 `Capacity` 属性，读取结果为 `$null` | 只读 `.Count` 获取当前元素个数；扩容由容器内部自动完成无需手工管理 |
| 用 `('x','y','z')` 数组构造 Stack 后期待栈顶是 `'x'` | 构造器按枚举顺序依次 Push，后入的 `'z'` 在栈顶（`ToArray()` 为 `'z,y,x'`） | 想保持原数组顺序正序弹出时先反转输入数组再构造，或按负索引/队列语义换用 Queue |
| 空栈/空队列直接 `Pop`/`Dequeue` 而不查 `Count`，或只看外层异常消息 | 空操作抛内层 `InvalidOperationException`（外层是 PowerShell 方法调用包装），中断脚本 | 循环用 `while ($c.Count -gt 0)` 先判断数量；catch 中沿 `InnerException` 链看真实异常类型 |

## 进阶验证：引用同一性 `ReferenceEquals`、多次 Peek 不改状态、双容器排空精确序列、撤销栈模拟与队列 BFS、双重反转还原与 500 元素压力规模检查

进阶脚本通过算法模拟（撤销历史栈、图广度优先遍历）、引用语义和更大规模数据量测试验证两个容器在真实脚本逻辑中的可靠表现。

```powershell
$ErrorActionPreference = 'Stop'

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

# 1. Peek repeated preserves reference identity and count for object refs
$o1 = [object]::new()
$o2 = [object]::new()
$st = [System.Collections.Generic.Stack[object]]::new()
$st.Push($o1)
$st.Push($o2)
$pkA = $st.Peek()
$pkB = $st.Peek()
$poppedRef = $st.Pop()
$nxt = $st.Peek()
$a1 = [object]::ReferenceEquals($pkA, $o2) -and [object]::ReferenceEquals($pkB, $o2) -and [object]::ReferenceEquals($poppedRef, $o2) -and [object]::ReferenceEquals($nxt, $o1)
Emit 'stack_peek_and_pop_preserve_exact_reference_identity_bool' $a1

# 2. Queue peek repeated unchanged and dequeue returns peeked item
$q = [System.Collections.Generic.Queue[string]]::new()
$q.Enqueue('first'); $q.Enqueue('second')
$q1 = $q.Peek(); $q2 = $q.Peek(); $q3 = $q.Peek()
$qd = $q.Dequeue()
$b1 = ($q1 -eq 'first') -and ($q2 -eq 'first') -and ($q3 -eq 'first') -and ($qd -eq 'first') -and ($q.Count -eq 1) -and ($q.Peek() -eq 'second')
Emit 'queue_multiple_peeks_leave_queue_unchanged_bool' $b1

# 3. Pop until empty yields exact descending sequence for 10..1 push
$st10 = [System.Collections.Generic.Stack[int]]::new()
foreach ($i in 1..10) { $st10.Push($i) }
$poppedSeq = New-Object System.Collections.ArrayList
while ($st10.Count -gt 0) { $null = $poppedSeq.Add([int]$st10.Pop()) }
$c1 = (($poppedSeq.ToArray() -join ',') -eq '10,9,8,7,6,5,4,3,2,1') -and ($st10.Count -eq 0)
Emit 'drain_stack_by_pop_yields_reverse_of_insertion_order_bool' $c1

# 4. Dequeue until empty yields exact insertion sequence
$q8 = [System.Collections.Generic.Queue[int]]::new()
foreach ($i in 1..8) { $q8.Enqueue($i) }
$deqSeq = New-Object System.Collections.ArrayList
while ($q8.Count -gt 0) { $null = $deqSeq.Add([int]$q8.Dequeue()) }
$d1 = (($deqSeq.ToArray() -join ',') -eq '1,2,3,4,5,6,7,8') -and ($q8.Count -eq 0)
Emit 'drain_queue_by_dequeue_yields_insertion_order_bool' $d1

# 5. Undo history simulation via Stack restores prior states in LIFO order
$state = 'v0'
$undo = [System.Collections.Generic.Stack[string]]::new()
foreach ($next in @('v1', 'v2', 'v3')) {
    $undo.Push($state)
    $state = $next
}
$beforeUndo = $state
$undone1 = $undo.Pop(); $state = $undone1
$undone2 = $undo.Pop(); $state = $undone2
$undone3 = $undo.Pop(); $state = $undone3
$e1 = ($beforeUndo -eq 'v3') -and ($undone1 -eq 'v2') -and ($undone2 -eq 'v1') -and ($undone3 -eq 'v0') -and ($state -eq 'v0') -and ($undo.Count -eq 0)
Emit 'undo_history_simulation_via_stack_restores_exact_prior_states_bool' $e1

# 6. BFS shortest path order on fixed graph using Queue
$graph = @{
    A = @('B', 'C')
    B = @('D')
    C = @('D', 'E')
    D = @()
    E = @()
}
$vis = New-Object System.Collections.ArrayList
$seen = @{}
$bq = [System.Collections.Generic.Queue[string]]::new()
$bq.Enqueue('A')
$seen['A'] = $true
while ($bq.Count -gt 0) {
    $cur = $bq.Dequeue()
    $null = $vis.Add($cur)
    foreach ($nxtNode in $graph[$cur]) {
        if (-not $seen.ContainsKey($nxtNode)) {
            $seen[$nxtNode] = $true
            $bq.Enqueue($nxtNode)
        }
    }
}
$f1 = (($vis.ToArray() -join ',') -eq 'A,B,C,D,E') -and ($bq.Count -eq 0)
Emit 'queue_bfs_traversal_produces_expected_level_order_bool' $f1

# 7. Double stack construction double-reverses back to original order
$sA = [System.Collections.Generic.Stack[string]]::new()
foreach ($x in @('x', 'y', 'z')) { $sA.Push($x) }
$onceArr = $sA.ToArray() -join ','
$sOrigArr = [string[]]@('a', 'b', 'c')
$s1 = New-Object 'System.Collections.Generic.Stack[string]' (, $sOrigArr)
$s2 = New-Object 'System.Collections.Generic.Stack[string]' (, [string[]]$s1.ToArray())
$gStrict = (($s1.ToArray() -join ',') -eq 'c,b,a') -and (($s2.ToArray() -join ',') -eq 'a,b,c')
Emit 'double_stack_from_string_array_restores_original_order_bool' $gStrict

# 8. Larger N (500) operations maintain exact FIFO/LIFO counts and endpoints
$q500 = [System.Collections.Generic.Queue[int]]::new()
foreach ($i in 0..499) { $q500.Enqueue($i) }
$firstOut = $q500.Dequeue()
$st500 = [System.Collections.Generic.Stack[int]]::new()
foreach ($i in 0..499) { $st500.Push($i) }
$topOut = $st500.Pop()
$h1 = ($firstOut -eq 0) -and ($topOut -eq 499) -and ($q500.Count -eq 499) -and ($st500.Count -eq 499)
Emit 'five_hundred_items_stack_queue_counts_and_endpoints_exact_bool' $h1

# 9. Plain PowerShell arrays have neither Push nor Pop methods
$arrPlain = @('a', 'b')
$i1 = ($null -eq $arrPlain.PSObject.Methods['Push']) -and ($null -eq $arrPlain.PSObject.Methods['Pop'])
Emit 'plain_ps_array_lacks_push_and_pop_instance_methods_bool' $i1

# 10. Stack and Queue expose no Item indexer property and Contains reflects current members
$sNoIdx = [System.Collections.Generic.Stack[string]]::new()
$qNoIdx = [System.Collections.Generic.Queue[string]]::new()
$sNoIdx.Push('member1')
$qNoIdx.Enqueue('member2')
$j1 = ($null -eq $sNoIdx.PSObject.Properties['Item']) -and ($null -eq $qNoIdx.PSObject.Properties['Item'])
$j2 = $sNoIdx.Contains('member1') -and (-not $sNoIdx.Contains('other')) -and $qNoIdx.Contains('member2') -and (-not $qNoIdx.Contains('member1'))
Emit 'no_indexer_property_and_contains_reflects_membership_bool' ($j1 -and $j2)
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
stack_peek_and_pop_preserve_exact_reference_identity_bool=true
queue_multiple_peeks_leave_queue_unchanged_bool=true
drain_stack_by_pop_yields_reverse_of_insertion_order_bool=true
drain_queue_by_dequeue_yields_insertion_order_bool=true
undo_history_simulation_via_stack_restores_exact_prior_states_bool=true
queue_bfs_traversal_produces_expected_level_order_bool=true
double_stack_from_string_array_restores_original_order_bool=true
five_hundred_items_stack_queue_counts_and_endpoints_exact_bool=true
plain_ps_array_lacks_push_and_pop_instance_methods_bool=true
no_indexer_property_and_contains_reflects_membership_bool=true
```

前两条验证非破坏查看与引用语义：`stack_peek_and_pop_preserve_exact_reference_identity_bool=true` 在 `Stack[object]` 中压入两个独立对象引用后，连续 `Peek` 两次、一次 `Pop` 及下次 `Peek` 返回的对象用 `[object]::ReferenceEquals` 逐一比对均为同一原始实例；`queue_multiple_peeks_leave_queue_unchanged_bool=true` 连续对队列 `Peek` 三次都得到队首 `'first'`，随后 `Dequeue` 取出 `'first'` 且剩余 `Count` 为 1、新队首变为 `'second'`。

第三、四条把整栈/整队按 `Count` 循环排空验证精确输出序列：`drain_stack_by_pop_yields_reverse_of_insertion_order_bool=true` 按 `1..10` 入栈后 `while (Count -gt 0)` 依次 Pop 收集到的序列精确为 `'10,9,8,7,6,5,4,3,2,1'` 且最终栈 `Count` 为 0；`drain_queue_by_dequeue_yields_insertion_order_bool=true` 按 `1..8` 入队后依次 Dequeue 收集到的序列精确为 `'1,2,3,4,5,6,7,8'` 且队列为空。

第五、六条做两个真实数据结构应用模型测试：`undo_history_simulation_via_stack_restores_exact_prior_states_bool=true` 模拟状态从 `'v0'` 连续变更到 `'v3'` 时每次把旧状态 Push 进撤销栈，随后连续三次 `Pop` 恢复依次得到 `'v2'`、`'v1'`、`'v0'` 且撤销栈清空；`queue_bfs_traversal_produces_expected_level_order_bool=true` 用 `Queue[string]` 配合 `@{}` 已发现标记表在固定图上执行广度优先遍历，按入队即标记策略访问节点顺序精确为 `'A,B,C,D,E'` 且队列最终清空。

最后四条覆盖顺序还原、规模、原生数组对照与索引器缺失：`double_stack_from_string_array_restores_original_order_bool=true` 从 `('a','b','c')` 构造第一个栈得到 `'c,b,a'`，再用 `[string[]]$s1.ToArray()` 构造第二个栈，确认 `s2.ToArray()` 精确翻回 `'a,b,c'`（两次顺序反转互逆）；`five_hundred_items_stack_queue_counts_and_endpoints_exact_bool=true` 推入/入队 `0..499` 后确认队列先出 `0`、栈先弹 `499` 且两者剩余 `Count` 都为 `499`；`plain_ps_array_lacks_push_and_pop_instance_methods_bool=true` 验证普通 PowerShell 数组 `@('a','b')` 的 `Push` 与 `Pop` 方法均不存在；`no_indexer_property_and_contains_reflects_membership_bool=true` 确认两者都没有 `Item` 索引器属性，且 `.Contains` 对已入成员返回 True、未入成员返回 False。

## 注意事项与适用边界

- 泛型容器在 PowerShell 里通过方法返回值返回集合或数组时，PS 管道会自动解包单元素数组——拿 `ToArray()` 结果后若要当数组用建议写 `@($st.ToArray())` 或 `[string[]]$a = $st.ToArray()` 保持数组类型稳定。
- 栈/队列的 `Peek`/`Pop`/`Dequeue` 在元素为空引用 `$null`（例如 `Stack[object]` 压入了 `$null`）和空集合抛异常是两种不同情况：不要靠返回值是否为 `$null` 判断容器是否空了，判断空容器永远用 `.Count`。
- 普通 `@()` 数组与 `[System.Collections.ArrayList]` 是可变/定长索引列表结构，不支持 `Push`/`Pop` 语义方法（ArrayList 有 `Add`/`RemoveAt` 但没有栈语义 `Peek`/`Pop` 配对），需要 LIFO/FIFO 语义时请显式选用泛型 `Stack`/`Queue`。
- 泛型 `Stack[T]`/`Queue[T]` 不是并发安全集合（不支持多线程无锁同时 Push/Pop）；如果多个 PowerShell Runspace 或并行后台任务要共享队列，应使用 `[System.Collections.Concurrent.ConcurrentQueue[T]]` 或 `BlockingCollection[T]` 而非普通泛型容器。
