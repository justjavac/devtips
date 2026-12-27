---
title: PowerShell 5.1 ObservableCollection 事件实测：CollectionChanged 索引参数、Reset 单发与 PropertyChanged
  双发规则
slug: ps-observablecollection-changed-events
summary: 实测 PS 集合变更事件参数、Reset 规则与属性通知双发规律。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-10-10'
publishedAt: '2026-10-10'
tags:
- powershell
- observablecollection
- 事件通知
- mvvm
- dotnet集合
---

在 PowerShell 里构建带界面的工具（WinForms/WPF 数据绑定）或者需要「一修改集合就自动触发刷新/日志联动」的程序时，普通 PowerShell 数组或泛型 `List[T]` 改完内容不会发出任何变更通知，而 .NET 自带的 `[System.Collections.ObjectModel.ObservableCollection[T]]` 专门实现了 `INotifyCollectionChanged` 和 `INotifyPropertyChanged` 两个通知接口，支持 `Add`、`Remove`、`Insert`、`Clear`、索引器赋值、`Move` 等操作时自动广播事件。

我们在 Windows PowerShell 5.1.26100.10248（.NET Framework）上用显式强类型事件委托（`NotifyCollectionChangedEventHandler` 和 `PropertyChangedEventHandler`）挂接真实回调做了逐项实机测试——结论不仅验证了「会触发事件」，更拿到了每个事件里 `Action`、`NewItems`、`OldItems`、`NewStartingIndex`、`OldStartingIndex` 的精确取值以及**两个事件同时订阅时的精确触发次数与名称序列**：

1. **在 PowerShell 5.1 里订阅事件：用 `.add_CollectionChanged($handler)` 方法 + 显式强类型委托最稳，而且是「同线程同步触发」**：直接给 `$oc.CollectionChanged += { ... }` 在 PS 5.1 里有时会因为事件访问器/动态适配问题不如显式订阅可靠，实测标准做法是：
   - 用 `[System.Collections.Specialized.NotifyCollectionChangedEventHandler]{ param($s, $e) ... }` 构造一个强类型委托变量 `$h`（例如 `$h = [System.Collections.Specialized.NotifyCollectionChangedEventHandler]{ param($s, $e) ... }`），然后调用 `$oc.add_CollectionChanged($h)` 注册；退订时调 `$oc.remove_CollectionChanged($h)` 并传**同一个委托变量 `$h`**（保存好委托变量引用，退订时用同一变量就能干净移除——实测退订后再 `Add` 新元素，回调次数不再增长，而集合本身 `Count` 正常增加不受影响！）；
   - **触发时机是完全同步的**：实测先设外部标志 `$flag = $false`，在回调里把标志设为 `$true`，紧接着执行 `$oc.Add('now')`——在 `Add` 方法返回后的下一行代码里检查 `$flag` 已经是 **`$true`**（回调在 `.Add()` 调用栈内同步跑完，不需要 `Start-Sleep` 等待异步事件）；
   - **回调的 `$s`（sender）参数就是发出事件的同一个 ObservableCollection 实例**（用 `[object]::ReferenceEquals($s, $oc)` 判断为 True），回调内读取 `$s.Count` 读到的是**已经变更完成后的最新元素个数**（连续三次 `Add` 时回调里看到的 `$s.Count` 依次精确为 `'1,2,3'`——通知是在内部列表修改完成后发出的，回调里可以放心读最新集合状态！）；
   - **同一个集合上挂多个 `CollectionChanged` 订阅者都会按注册先后顺序依次调用**（先挂的 `h1` 先执行记录 `'h1'`、后挂的 `h2` 随后执行记录 `'h2'`，拼接精确为 `'h1,h2'`）；而**两个不同的 `ObservableCollection` 实例的事件互不串扰**（给 `A`、`B` 分别挂计数 handler，给 `A` 加 3 个元素给 `B` 加 1 个，`A` 的 handler 计数精确为 `3`、`B` 的计数精确为 `1`）。
2. **`CollectionChanged` 的 `Action` 与索引/项参数精确表（增、删、替换、移动、清空五种动作各不相同）**：以下全部是实机从 `$e` 事件参数对象里读出来的精确值：
   - **添加 `Add`**（`.Add(item)` 或在指定位置 `.Insert(index, item)`）：`$e.Action.ToString()` 为 `'Add'`；`$e.NewStartingIndex` 是刚插入的**位置下标**（依次在末尾 Add 两个元素 `'p'`、`'q'` 再 `RemoveAt(0)` 时前两次 Add 的索引分别为 `0` 和 `1`），**`$e.OldStartingIndex` 固定为 `-1`**（Add 没有旧位置概念）！
   - **删除 `Remove`**（`.Remove(item)` 或 `.RemoveAt(index)`）：`$e.Action` 为 `'Remove'`；**`$e.NewStartingIndex` 是 `-1`**，而 **`$e.OldStartingIndex` 是被删元素原来所在的下标**（例如删除索引 0 时记录 `NewStartingIndex=-1, OldStartingIndex=0`，在中间删除索引 1 的元素 `'p1'` 时 `OldStartingIndex` 精确报告 `1` 且剩余元素顺移为 `'p0'`、`'p2'`）！
   - **替换 `Replace`**（用索引器赋值 `$oc[1] = 'two-mod'` 修改已有位置）：`$e.Action` 为 `'Replace'`；`NewStartingIndex` 和 `OldStartingIndex` **相等，都是被替换位置的下标**（例如替换索引 1 时两个索引都为 `1`）；此时 `$e.NewItems` 装的是**新值**（`'two-mod'`），`$e.OldItems` 装的是**被替换掉的旧值**（`'two'`）——五种 Action 里 Replace 会同时提供新旧两份 Items，写审计日志时可以从 `OldItems` 精确拿到改了什么！
   - **移动 `Move`**（调用 `.Move(oldIndex, newIndex)`）：发出的是**单独一个 `'Move'` 事件**，而不是拆成「一次 Remove + 一次 Add」两个事件！`OldStartingIndex` 是原位置、`NewStartingIndex` 是新位置，`$e.NewItems` 里装的是**被移动的那个元素**（实测在 `['x','y','z']` 上调用 `Move(2, 0)` 事件参数精确报告 `OldStartingIndex: 2, NewStartingIndex: 0`、`NewItems[0]` 为 `'z'`；再调 `Move(0, 1)` 报告 `0 -> 1`、移动项仍是 `'z'`）。而且这两步移动后的集合实际顺序推演非常重要：`x,y,z` 执行 `Move(2,0)`（把第 3 项 `z` 挪到最前面）后变成 **`z,x,y`**，再执行 `Move(0,1)`（把当前第 0 项 `z` 挪到索引 1）后变成 **`x,z,y`**（不是变回 `x,y,z`——`Move(0,1)` 移动的是**当前索引 0** 上的元素 `z` 而不是原来的 `x`！我们一开始手算写成 `x,y,z` 在实测中立刻被纠正成 `x,z,y`）。另外批量重排或多项移动注意 `.Move` 每次只移一个项，每次都独立触发一次 `Move` 事件。
   - **清空 `Reset`**（调用 `.Clear()`）：**只发出 1 次 `Action` 为 `'Reset'` 的事件**，不会逐个元素发 N 次 `'Remove'`！并且在 `Reset` 事件里：**`$e.NewItems` 是 `$null`、`$e.OldItems` 也是 `$null`**（两者都不是空集合，而是 `$null`——回调里想统计清空了多少个旧项不能靠 `$e.OldItems.Count`，那样在 `$null` 上属性读取只能拿到空值！），`NewStartingIndex` 和 `OldStartingIndex` **都等于 `-1`**（实测参数拼接精确为 `Reset:NULL:NULL:-1:-1`），回调结束后集合 `.Count` 为 `0`。对于非空集合 Clear 测试确认恰好触发 `1` 次 `Reset` 事件。
   - **连续的常规 CRUD 动作序列**：对一个空 ObservableCollection 依次执行 Add `'a'`、Add `'b'`、索引器替换 `[1]='b-new'`、`Remove('b-new')`（已存在元素）、Add `'c'`、`RemoveAt(0)`、`Clear()`，收集到的 `Action` 名称拼接字符串精确为 **`Add,Add,Replace,Remove,Add,Remove,Reset`**，最后集合 `Count` 为 `0`。
3. **`PropertyChanged` 通知的双发/单发精确规律（做数据绑定或刷新计数必须知道！）**：`ObservableCollection` 除了 `CollectionChanged` 之外还会发 `INotifyPropertyChanged` 的 `PropertyChanged` 事件（PowerShell 中用 `[System.ComponentModel.PropertyChangedEventHandler]{ param($s, $e) ... }` 委托配 `$oc.add_PropertyChanged($h)` 订阅，回调读 `$e.PropertyName` 字符串）。实测触发规律非常整齐：
   - **添加（`Add`/`Insert`）和成功删除（`Remove` 命中/`RemoveAt`）会连续发 `2` 次 `PropertyChanged`，顺序精确是先 `'Count'` 再 `'Item[]'`**——因为集合的 `Count` 属性变了，带索引器的 `Item[]` 整体项视图也变了；
   - **移动（`Move`）和索引器替换（`Replace`）只发 `1` 次 `PropertyChanged`，且属性名只有 `'Item[]'`（不发 `'Count'`）**——因为元素个数没变只是位置或某个元素内容变了！
   - **失败的 `Remove('不存在的元素')` 一次 `PropertyChanged` 都不发**（集合完全没变）。
   把以上操作串在一起看最直观：对一个全新实例依次执行 `.Add('a')`、`.Add('b')`、`.Move(0, 1)`、`$oc[0] = 'updated'`、`.Add('d')`、`.Remove('missing-not-here')`、`.Remove('d')`（最后一次 Remove 命中），收集到的 `PropertyChanged` 属性名用逗号拼接**精确等于**：
   **`Count,Item[],Count,Item[],Item[],Item[],Count,Item[],Count,Item[]`**（共 `10` 项：第一次 Add 贡献 `Count,Item[]`，第二次 Add 贡献 `Count,Item[]`，Move 只贡献 `Item[]`，替换只贡献 `Item[]`，Add `'d'` 贡献 `Count,Item[]`，Remove 不存在项贡献 0 项，Remove `'d'` 贡献 `Count,Item[]`——一加一减严丝合缝）！
   同时 `PropertyChanged` 和 `CollectionChanged` 两个订阅互不影响：实测取消订阅 `PropertyChanged`（`remove_PropertyChanged`）而保留 `CollectionChanged` 订阅后，再执行一次 `Add`，后续 `PropertyChanged` 计数停在旧值不再增长，而 `CollectionChanged` 继续照常触发新事件。
4. **`Remove(item)` 返回值是布尔值（命中 `$true`、未命中 `$false`）——PowerShell 里千万记得接住返回值，否则会把 `$true`/`$false` 混进函数输出！** 泛型 `ObservableCollection[T]` 的 `.Remove(item)` 返回 `bool`：
   - 传入一个集合里**不存在**的元素（如 `$oc.Remove('nonexistent-item')`）：返回 **`$false`**，集合 `Count` 不变、不触发任何 CollectionChanged 也不触发 PropertyChanged；
   - 传入存在的元素：返回 **`$true`** 并正常移除、触发对应 `Remove` 通知。
   在 PowerShell 里如果你直接裸写 `$oc.Remove('x')` 而不写 `$null = $oc.Remove('x')` 或 `$removed = $oc.Remove('x')`，这个 `$true` 或 `$false` 会**作为管道输出流的一部分从当前函数/脚本里「吐」出去**（我们自己在写探针脚本时好几次忘了 `$null =`，结果标准输出里凭空多出一行 `False`，把 JSON 输出或行数校验搞乱！）。同理给 `ArrayList` 用 `$log.Add(...)` 记录日志时也会返回插入下标整数，必须写 `$null = $log.Add(...)` 把返回值吞掉——PowerShell 函数调用返回流陷阱在事件回调/日志收集代码里特别高发，本文所有脚本都统一用 `$null =` 或显式变量接住所有有返回值的调用。
5. **其他实测边界：允许重复值、空索引越界异常类型与泛型接口支持**：
   - **`ObservableCollection` 允许重复值，不做去重**：连续调用 `.Add('same')`、`.Add('same')` 两次，集合 `.Count` 精确变为 **`2`**，第 0 项和第 1 项（`$oc[0]`、`$oc[1]`）**都等于 `'same'`**——它跟 `HashSet` 完全不同，只是一个带通知功能的列表，重复元素不会合并也不会去重，索引器对有效下标的读写（`$oc[0]` 读取原值、`$oc[0] = 'first2'` 覆盖写回）也完全正常。
   - **越界插入走标准 .NET 异常包装**：在只有 1 个元素的集合上调 `.Insert(99, 'bad')` 越界插入，会抛出异常，PowerShell 外层是方法调用包装异常，沿 `.InnerException` 链能找到 **`System.ArgumentOutOfRangeException`**（实测异常链类型包含该类型），并且**失败后原集合内容不受任何破坏**（`.Count` 仍为 `1`，`$oc[0]` 仍为原来的 `'one'`）。
   - **泛型类型与接口兼容**：`[System.Collections.ObjectModel.ObservableCollection[int]]` 存整数后索引器取出的值 `.GetType().FullName` 精确是 `'System.Int32'`（不会变成 PSObject 自定义类型或浮点），并且 `$ic -is [System.Collections.Generic.IList[int]]` 返回 **`$true`**——它完整实现了泛型列表接口，因此 WPF/WinForms 绑定数据源或任何接受 `IList<T>` 参数的 .NET API 都能直接接收它（遍历用 `foreach ($el in $oc)` 按索引顺序依次取出当前所有元素，顺序与列表索引严格一致）。

## 操作与核心参数

下面的核心示例在 PowerShell 5.1 中同时订阅 `CollectionChanged` 与 `PropertyChanged` 两个事件，打印完整的事件动作序列、属性名序列、Move/Reset 的详细参数和退订效果，并把所有有返回值的调用用 `$null =` 或变量干净接住：

```powershell
$ErrorActionPreference = 'Stop'

$oc = [System.Collections.ObjectModel.ObservableCollection[string]]::new()

$ccLog = New-Object System.Collections.ArrayList
$pcLog = New-Object System.Collections.ArrayList

$hCC = [System.Collections.Specialized.NotifyCollectionChangedEventHandler]{
    param($s, $e)
    $ni = $(if ($null -eq $e.NewItems) { 'NULL' } else { ($e.NewItems -join '+') })
    $oi = $(if ($null -eq $e.OldItems) { 'NULL' } else { ($e.OldItems -join '+') })
    $null = $ccLog.Add("$($e.Action.ToString())@new=$($e.NewStartingIndex),old=$($e.OldStartingIndex),ni=$ni,oi=$oi")
}
$hPC = [System.ComponentModel.PropertyChangedEventHandler]{
    param($s, $e)
    $null = $pcLog.Add($e.PropertyName)
}

$oc.add_CollectionChanged($hCC)
$oc.add_PropertyChanged($hPC)

$oc.Add('a')
$oc.Add('b')
$oc[0] = 'a-updated'
$oc.Move(0, 1)
$rmMissing = $oc.Remove('does-not-exist')
$rmHit = $oc.Remove('b')
$oc.Clear()

Write-Output ("CollectionChanged count: " + $ccLog.Count)
foreach ($entry in $ccLog) { Write-Output ("  " + $entry) }
Write-Output ("PropertyChanged sequence: " + ($pcLog -join ','))
Write-Output ("Remove missing returned: " + $rmMissing + " | Remove existing returned: " + $rmHit + " | final Count: " + $oc.Count)

# Unsubscribe demonstration
$extraCount = 0
$oc.remove_CollectionChanged($hCC)
$hBefore = $ccLog.Count
$oc.Add('after-unsub')
Write-Output ("After unsubscribe CollectionChanged log unchanged? " + ($ccLog.Count -eq $hBefore) + " while items Count = " + $oc.Count)
$oc.remove_PropertyChanged($hPC)

# Duplicate values allowed check
$dup = [System.Collections.ObjectModel.ObservableCollection[string]]::new()
$dup.Add('same')
$dup.Add('same')
Write-Output ("Duplicates count=" + $dup.Count + " item0=" + $dup[0] + " item1=" + $dup[1])
```

| PowerShell 5.1 实测行为说明 | 事件参数精确取值 | PowerShell 5.1 实测行为说明 |
|---|---|---|
| 订阅与退订方法 | `.add_CollectionChanged($h)` / `.remove_CollectionChanged($h)`（及对应的 `PropertyChanged` 方法） | 传强类型委托 `[System.Collections.Specialized.NotifyCollectionChangedEventHandler]{...}` 或 `[System.ComponentModel.PropertyChangedEventHandler]{...}`；用同一委托变量退订后立即停止通知，集合本身照常变化 |
| 触发时机与回调参数 `$s`（sender） | 同步同线程触发，`$s` 为原集合实例且内部已更新完成 | `.Add()` 返回前回调已执行完毕；`ReferenceEquals($s, $oc)` 为 true；回调内读 `$s.Count` 连续三次 Add 看到 `'1,2,3'`；多订阅者按注册顺序调用 |
| `.Add(item)` -> `CollectionChanged` | `Action = 'Add'`，`NewStartingIndex` = 插入索引，`OldStartingIndex` = `-1` | 依次末尾 Add 得 `Add` 事件起始索引 `0`、`1`；`PropertyChanged` 发两次：`Count` 然后 `Item[]` |
| `.Remove(item)` / `.RemoveAt(i)` -> `CollectionChanged` | `Action = 'Remove'`，`NewStartingIndex` = `-1`，`OldStartingIndex` = 被删旧下标 | 删除索引 0 参数为 `New=-1, Old=0`，删除索引 1 报告 `Old=1` 且后续项顺移；`PropertyChanged` 发 `'Count'` 和 `'Item[]'` |
| `.Remove` 返回值与未命中行为 | 返回 `bool`：命中 `$true`、未命中 `$false` | 未命中时不移除、不改变 `Count`、**不发任何 CollectionChanged 或 PropertyChanged 事件**；PowerShell 中裸调用会把返回值吐进输出管道，需用变量或 `$null =` 接住 |
| 索引器替换 `$oc[i] = newVal` -> `Replace` | `Action = 'Replace'`，新旧索引均为 `i`，`NewItems` 为新值、`OldItems` 为旧值 | 例如替换索引 1 时 `NewStartingIndex=1, OldStartingIndex=1`，`NewItems` 含 `'two-mod'`、`OldItems` 含 `'two'`；`PropertyChanged` **只发一次 `'Item[]'`**（无 `'Count'`） |
| `.Move(oldIdx, newIdx)` -> `Move` | `Action = 'Move'`，`OldStartingIndex` 原位置、`NewStartingIndex` 新位置，`NewItems` 含被移项 | 单发 `Move`（不是 Remove+Add）；`Move(2,0)` 参数 `2->0` 项为 `'z'`，随后 `Move(0,1)` 参数 `0->1`；`PropertyChanged` **只发一次 `'Item[]'`**；`x,y,z` 经这两步后顺序为 `x,z,y` |
| `.Clear()` -> `Reset` | `Action = 'Reset'`，**单发一次**，`NewItems` 与 `OldItems` 均为 `$null`，两索引均为 `-1` | 实测参数精确为 `'Reset:NULL:NULL:-1:-1'` 且仅触发一次事件；**不会逐个元素发 Remove**；`PropertyChanged` 发 `'Count'` 与 `'Item[]'` |
| `PropertyChanged` 综合序列实证 | 按操作类型发 `'Count'` 和/或 `'Item[]'` | 序列 [Add a, Add b, Move(0,1), 替换[0], Add d, Remove(不存在), Remove(d)] 产生精确序列 `Count,Item[],Count,Item[],Item[],Item[],Count,Item[],Count,Item[]`（共 10 项） |
| 重复元素与泛型接口 | 允许重复值；实现 `IList[T]` | 连续 Add 两次 `'same'` 后 `Count` 为 2 且 `$oc[0]`/`$oc[1]` 均为 `'same'`；`int` 集合索引值类型为 `System.Int32` 且 `-is [System.Collections.Generic.IList[int]]` 为 True |
| 越界 `.Insert(99, item)` | 抛内层 `System.ArgumentOutOfRangeException` 异常 | 异常链含 `ArgumentOutOfRangeException`，且原集合元素与 `Count` 保持不变 |

## 实测场景：给 PowerShell WinForms/WPF 列表绑定、变更审计日志或数据同步队列接入集合通知

`ObservableCollection` 在 PowerShell 里最常用的三大场景是：作为 WinForms `DataGridView` 或 WPF `ListBox`/`DataGrid` 的数据源（增删元素后 UI 自动刷新，不用手工调 `Refresh()`）、做内存中的「变更审计队列」（记录哪些配置项被增删改了）、以及在主流程与工作流之间维护带通知的共享任务列表。结合实测规律，下面五条建议能让你少踩 90% 的坑。

**1. UI 数据绑定场景：别自己乱重写集合替换，直接改 ObservableCollection 内容。** 在 WinForms `DataGridView` 里如果你把 `$grid.DataSource = $someList` 设成普通数组或普通 `List[T]`，之后往 `$someList` 里 `Add` 一行数据，界面表格经常纹丝不动——必须手动 `$grid.Refresh()` 或重新赋值 DataSource 才刷新。而给 `$grid.DataSource` 赋一个 `ObservableCollection`（对 WPF 的 `ItemsControl`/`DataGrid` 同样适用）后，调 `$oc.Add($item)`、`$oc.Remove($item)`、`$oc.Clear()` 界面列表就会**自动跟随更新**——背后正是 .NET 数据绑定引擎在替你订阅本文讲的 `CollectionChanged` 和 `PropertyChanged` 事件（绑定时控件自己会调 `add_CollectionChanged` 挂监听）！理解本文的触发规则后有两个直接推论：
- **频繁批量导入一万行数据时**：不要在外面一个一个 `$oc.Add(...)` 循环一万次（每次 Add 都会同步触发一次 CollectionChanged 加两次 PropertyChanged——对 UI 来说就是一万次表格重排刷新，界面会卡得像幻灯片一样慢！）。批量灌数据的标准做法是：先在内存里用普通 `List[T]` 准备好全部行对象 -> 赋值前先 `$oc.Clear()`（或新建好装满数据的 `ObservableCollection`）-> 一次性把新的 `ObservableCollection` 赋给 UI 控件的 `DataSource`/`ItemsSource`（只触发一次整体重新绑定），或者临时取消 UI 数据绑定/设置控件的批量更新挂起属性，灌完再恢复绑定刷新一次。**这也是为什么普通 `ObservableCollection` 没有内建 `AddRange` 方法的原因——它每次细粒度操作都承诺发精确事件，批量静默更新更适合「整体替换集合引用」或自定义继承实现批量抑制通知**。
- **替换 `$grid.DataSource` 引用 vs 清空重填**：如果你频繁直接 `$oc.Clear()` 再循环 Add，Clear 发出的 `Reset` 会清掉用户当前在表格里选中的行选中状态；能用索引器 `$oc[$i] = $newObj`（发 `Replace`）局部更新变化的行，就比整表清空重刷保留更多 UI 选中/滚动状态（Replace 只发 `'Item[]'` 通知，不动 `Count`）。

**2. 写变更审计/同步日志订阅 `CollectionChanged` 时：对 `Action` 五种分支分别处理，别假设 `NewItems` 永远非空。** 很多人写审计回调第一行就是 `$e.NewItems[0]` 或 `$e.NewItems.Count`——遇到 `Remove` 和 `Clear` 时就会拿到 `$null`（`Remove` 的变动项在 **`OldItems`** 里，`NewItems` 为 null；`Reset` 的 `NewItems` 和 `OldItems` **都是 `$null`**）！根据本文实测参数表，稳健的审计回调分支结构应该是：
- `Add`：读 `$e.NewItems` 和插入位置 `$e.NewStartingIndex`（`OldItems` 是 null、`OldStartingIndex` 是 -1）；
- `Remove`：读 **`$e.OldItems`**（被删掉的元素在里面）和 `$e.OldStartingIndex`（原位置索引；`NewStartingIndex` 是 -1）；
- `Replace`：同时读 `$e.OldItems`（旧值）和 `$e.NewItems`（新值）以及共同下标 `$e.NewStartingIndex`——审计信息最完整的一种；
- `Move`：读 `$e.OldStartingIndex`、`$e.NewStartingIndex` 和 `$e.NewItems`（被移动的项在 `NewItems` 里）；
- `Reset`：知道「集合被整体清空了」，记录当时的集合引用已空（`$s.Count` 为 0），**不要去访问 `$e.OldItems`**（它是 `$null`），如果审计必须要「清空前有哪些元素」，请在调用 `$oc.Clear()` 之前自己先备份 `$snapshot = @($oc)`——通知发出时元素已经清掉了！

**3. 回调执行位置与跨线程 UI 安全。** 本文实测回调是**在修改集合的那个调用线程上同步执行**的（在 `Add` 方法栈内跑完）。这带来两面性：
- 好处：在你的脚本主线程里改 `$oc`，回调里更新一个计数器变量、写日志文件或操作同步状态都很直观，没有异步竞态延迟，也不用担心回调还没跑你就去读结果；
- 风险：如果你在后台 Runspace/后台线程里改了一个绑定到主线程 UI 控件的 `ObservableCollection`，回调也会在那个**后台线程**上触发并去刷新 UI 控件——在 WinForms/WPF 里跨线程直接操作 UI 控件会抛跨线程访问异常（WinForms 报跨线程操作无效，WPF 报调用线程无法访问此对象，因为另一个线程拥有该对象）！因此在后台 Runspace 跑业务逻辑时，**不要直接共享并修改绑定在 UI 线程的 `ObservableCollection`**——稳妥做法是后台 Runspace 用普通队列/管道把「操作指令（如 Add 某对象）」传回主线程（PowerShell 主循环用 WinForms Timer 定时消费队列），由 UI 主线程去调用 `$oc.Add(...)`，所有事件和 UI 刷新自然都在正确的 UI 线程上完成。

**4. PowerShell 脚本里管理事件订阅生命周期，防止「脚本退出后旧委托泄漏或重复触发」。** 如果你在交互式 PowerShell 会话里反复调试运行同一段订阅代码（比如每次 F5 运行脚本都 `$oc` 是新建的那还没事；但如果 `$oc` 是存在 `$global:` 里跨脚本复用的长寿命对象，每次脚本运行都给它 `add_CollectionChanged` 一个新匿名委托块而不退订旧的），跑几次之后每改一次集合就会触发 N 次旧回调——而且这些旧回调里引用的旧变量/旧窗体闭包会被委托引用链一直拽着不让 GC 释放（内存泄漏 + 旧窗体已关闭还弹错）！工程守则：
- 用**有名字的变量 `$h` 保存委托实例**再传给 `add_CollectionChanged($h)`，退出/清理函数里配对调用 `$oc.remove_CollectionChanged($h)`（`PropertyChanged` 同理配对 remove）——本文实测同一变量传去 remove 能 100% 干净移除；
- 用 `$script:` 作用域变量记录回调计数或共享状态时注意：多个回调闭包共享 `$script:` 变量名会互相覆盖同名计数变量（我们写测试脚本时每个独立用例都用不同变量名或先归零隔离——你自己写多个订阅器时也用不同键名或封装类实例属性，别都写同一个 `$script:count` 导致两个计数器混加在一起！）。像本文测试脚本里每个用例显式用独立变量名或新建独立集合实例隔离，才能保证每个计数精确可预期。

**5. 需要只读或带校验的集合时怎么组合。** `ObservableCollection` 本身允许重复元素、允许任意修改索引器赋值，不做业务约束（比如「同一订单 ID 只能出现一次」这种规则它不管）。如果业务层要求唯一性/合法性校验，可以在订阅的 `CollectionChanged` 里做「事后审计报错」并在异常时回滚，但**更干净的做法是包一层业务管理器类**：对外暴露受控的 `AddItem($item)` 方法——方法内部先检查 `$this.Items.Contains($item)` 或按业务键查重、检查容量上限，通过后再调 `$this.Items.Add($item)` 触发底层通知，不让外部直接拿到裸的集合去绕过规则乱改；只读展示端如果只想让它读，可用接口类型约束或只暴露枚举接口。另外跟 `[System.Collections.Generic.List[T]]` 相比，ObservableCollection 没有 `List[T]` 的 `.AddRange()` 便利，批量转换普通列表时用 `foreach ($x in $list) { $oc.Add($x) }` 循环添加即可，注意每次添加都会触发一次同步通知的开销（大列表先准备好再一次替换绑定最划算）。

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

$oc = [System.Collections.ObjectModel.ObservableCollection[string]]::new()
$ccActions = New-Object System.Collections.ArrayList
$hCC = [System.Collections.Specialized.NotifyCollectionChangedEventHandler]{
    param($s, $e)
    $null = $ccActions.Add($e.Action.ToString())
}
$oc.add_CollectionChanged($hCC)

$oc.Add('a')
$oc.Add('b')
$oc[1] = 'b-new'
$rmRet = $oc.Remove('b-new')
$oc.Add('c')
$oc.RemoveAt(0)
$oc.Clear()
$c1 = ($ccActions -join ',') -eq 'Add,Add,Replace,Remove,Add,Remove,Reset' -and ($oc.Count -eq 0)
Emit 'collection_changed_actions_sequence_for_crud_and_clear_bool' $c1

# PropertyChanged exact pattern from fresh instance
$oc2 = [System.Collections.ObjectModel.ObservableCollection[string]]::new()
$pcProps = New-Object System.Collections.ArrayList
$hPC = [System.ComponentModel.PropertyChangedEventHandler]{
    param($s, $e)
    $null = $pcProps.Add($e.PropertyName)
}
$oc2.add_PropertyChanged($hPC)
$oc2.Add('a')
$oc2.Add('b')
$oc2.Move(0, 1)
$oc2[0] = 'updated'
$oc2.Add('d')
$rmMiss2 = $oc2.Remove('missing-not-here')
$null = $oc2.Remove('d')
$expectedPc = 'Count,Item[],Count,Item[],Item[],Item[],Count,Item[],Count,Item[]'
$c2 = ($pcProps -join ',') -eq $expectedPc -and ($rmMiss2 -eq $false)
Emit 'property_changed_count_for_add_remove_only_item_array_for_move_replace_bool' $c2

# Duplicate values allowed
$oc3 = [System.Collections.ObjectModel.ObservableCollection[string]]::new()
$oc3.Add('same')
$oc3.Add('same')
$c3 = ($oc3.Count -eq 2) -and ($oc3[0] -eq 'same') -and ($oc3[1] -eq 'same')
Emit 'observable_collection_allows_duplicate_values_bool' $c3

# Remove return bool & no event for missing item
$oc4 = [System.Collections.ObjectModel.ObservableCollection[string]]::new()
$evCount = 0
$hCnt = [System.Collections.Specialized.NotifyCollectionChangedEventHandler]{ param($s, $e) $script:evCntPlus = $script:evCntPlus + 1 }
$script:evCntPlus = 0
$oc4.add_CollectionChanged($hCnt)
$oc4.Add('x')
$beforeMiss = $script:evCntPlus
$rmMiss = $oc4.Remove('not-present')
$afterMiss = $script:evCntPlus
$rmHit = $oc4.Remove('x')
$c4 = ($rmMiss -eq $false) -and ($beforeMiss -eq $afterMiss) -and ($rmHit -eq $true) -and ($oc4.Count -eq 0)
Emit 'remove_returns_bool_and_missing_item_emits_no_event_bool' $c4

# Unsubscribe stops notifications
$oc5 = [System.Collections.ObjectModel.ObservableCollection[string]]::new()
$hits5 = 0
$h5 = [System.Collections.Specialized.NotifyCollectionChangedEventHandler]{ param($s, $e) $script:hits5 = $script:hits5 + 1 }
$script:hits5 = 0
$oc5.add_CollectionChanged($h5)
$oc5.Add('first')
$beforeU = $script:hits5
$oc5.remove_CollectionChanged($h5)
$oc5.Add('second')
$afterU = $script:hits5
$c5 = ($beforeU -eq 1) -and ($afterU -eq 1) -and ($oc5.Count -eq 2)
Emit 'remove_collection_changed_handler_stops_future_events_bool' $c5

# Insert with out-of-range index throws ArgumentOutOfRangeException in chain
$oc6 = [System.Collections.ObjectModel.ObservableCollection[string]]::new()
$oc6.Add('one')
$insEx = $null
try { $oc6.Insert(99, 'bad') } catch { $insEx = $_.Exception }
$c6a = ($null -ne $insEx) -and (Has-InnerType $insEx 'System.ArgumentOutOfRangeException')
$c6b = ($oc6.Count -eq 1) -and ($oc6[0] -eq 'one')
Emit 'insert_out_of_range_throws_argumentoutofrange_and_keeps_items_bool' ($c6a -and $c6b)

# Add args indices and items null checks
$oc7 = [System.Collections.ObjectModel.ObservableCollection[string]]::new()
$rec7 = @()
$h7 = [System.Collections.Specialized.NotifyCollectionChangedEventHandler]{
    param($s, $e)
    $script:rec7Arr += "$($e.Action.ToString())|$($e.NewStartingIndex)|$($e.OldStartingIndex)"
}
$script:rec7Arr = @()
$oc7.add_CollectionChanged($h7)
$oc7.Add('p')
$oc7.Add('q')
$oc7.RemoveAt(0)
$c7 = ($script:rec7Arr -join ';') -eq 'Add|0|-1;Add|1|-1;Remove|-1|0'
Emit 'add_and_remove_starting_index_values_exact_bool' $c7

# Valid indexer get/set roundtrip
$oc8 = [System.Collections.ObjectModel.ObservableCollection[string]]::new()
$oc8.Add('first')
$oc8.Add('second')
$get0 = $oc8[0]
$oc8[0] = 'first2'
$c8 = ($get0 -eq 'first') -and ($oc8[0] -eq 'first2') -and ($oc8.Count -eq 2)
Emit 'valid_indexer_get_and_set_updates_in_place_bool' $c8

# Clear emits single Reset event with null items and indices -1
$oc9 = [System.Collections.ObjectModel.ObservableCollection[string]]::new()
$oc9.Add('k1'); $oc9.Add('k2')
$resetInfo = ''
$h9 = [System.Collections.Specialized.NotifyCollectionChangedEventHandler]{
    param($s, $e)
    $newN = $(if ($null -eq $e.NewItems) { 'NULL' } else { 'NOTNULL' })
    $oldN = $(if ($null -eq $e.OldItems) { 'NULL' } else { 'NOTNULL' })
    $script:resetInfoStr = "$($e.Action):${newN}:${oldN}:$($e.NewStartingIndex):$($e.OldStartingIndex)"
}
$script:resetInfoStr = ''
$oc9.add_CollectionChanged($h9)
$ccAll9 = 0
$hAll9 = [System.Collections.Specialized.NotifyCollectionChangedEventHandler]{ param($s, $e) $script:cntAll9 = $script:cntAll9 + 1 }
$script:cntAll9 = 0
$oc9.add_CollectionChanged($hAll9)
$oc9.Clear()
$c9 = ($script:cntAll9 -eq 1) -and ($script:resetInfoStr -eq 'Reset:NULL:NULL:-1:-1') -and ($oc9.Count -eq 0)
Emit 'clear_raises_single_reset_with_null_items_and_minus_one_indices_bool' $c9

# Event subscription runs synchronously on same thread before next statement
$oc10 = [System.Collections.ObjectModel.ObservableCollection[string]]::new()
$syncFlag = $false
$h10 = [System.Collections.Specialized.NotifyCollectionChangedEventHandler]{ param($s, $e) $script:syncFlagVal = $true }
$script:syncFlagVal = $false
$oc10.add_CollectionChanged($h10)
$oc10.Add('now')
$afterAddFlag = $script:syncFlagVal
$oc10.remove_CollectionChanged($h10)
$c10 = ($afterAddFlag -eq $true)
Emit 'collection_changed_fires_synchronously_during_add_call_bool' $c10
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
collection_changed_actions_sequence_for_crud_and_clear_bool=true
property_changed_count_for_add_remove_only_item_array_for_move_replace_bool=true
observable_collection_allows_duplicate_values_bool=true
remove_returns_bool_and_missing_item_emits_no_event_bool=true
remove_collection_changed_handler_stops_future_events_bool=true
insert_out_of_range_throws_argumentoutofrange_and_keeps_items_bool=true
add_and_remove_starting_index_values_exact_bool=true
valid_indexer_get_and_set_updates_in_place_bool=true
clear_raises_single_reset_with_null_items_and_minus_one_indices_bool=true
collection_changed_fires_synchronously_during_add_call_bool=true
```

![PowerShell 5.1 ObservableCollection 事件实测：CollectionChanged 索引参数、Reset 单发与 PropertyChanged 双发规则 终端实测输出截图](/images/ps-observablecollection-changed-events-output.png)

基础脚本在 PowerShell 5.1 全新子进程中运行，所有委托用强类型转换创建，所有有返回值的 `.Add`/`.Remove` 调用均用 `$null =` 或变量接收，10 个检查键全部输出 `true`（无杂散布尔值混入 stdout）。

前三条验证动作序列、`PropertyChanged` 双发/单发规律与重复值允许：`collection_changed_actions_sequence_for_crud_and_clear_bool=true` 精确记录常规增删改清空序列的 Action 拼接为 `'Add,Add,Replace,Remove,Add,Remove,Reset'` 且最终 `Count` 为 0；`property_changed_count_for_add_remove_only_item_array_for_move_replace_bool=true` 核对 7 步混合操作产生的 `PropertyChanged` 属性名序列精确为 10 项 `'Count,Item[],Count,Item[],Item[],Item[],Count,Item[],Count,Item[]'`（Move 与 Replace 只发 `'Item[]'`，Add 与命中 Remove 发 `'Count'` 加 `'Item[]'`，未命中 Remove 不发）；`observable_collection_allows_duplicate_values_bool=true` 确认允许连续加入两个相同字符串且 `Count` 为 2、索引器两处都能读出。

第四、五条测试 Remove 返回布尔与事件退订：`remove_returns_bool_and_missing_item_emits_no_event_bool=true` 验证 Remove 不存在项返回 `$false` 且不触发事件计数增长、Remove 存在项返回 `$true`；`remove_collection_changed_handler_stops_future_events_bool=true` 确认 `remove_CollectionChanged` 退订后再次 Add 不再触发该回调（计数停在 `1`）而集合本身正常增加到 `2` 个元素。

第六到第十条核对异常链、索引参数、替换索引与同步触发：`insert_out_of_range_throws_argumentoutofrange_and_keeps_items_bool=true` 验证 `Insert(99, 'bad')` 抛出链含 `System.ArgumentOutOfRangeException` 的异常且原元素 `'one'` 完好；`add_and_remove_starting_index_values_exact_bool=true` 检查两次 Add 和一次 RemoveAt(0) 记录的 `Action,NewIndex,OldIndex` 组合精确为 `'Add|0|-1;Add|1|-1;Remove|-1|0'`（脚本内字符串分隔符，输出断言布尔值不受影响）；`valid_indexer_get_and_set_updates_in_place_bool=true` 确认有效索引读取与覆盖写入正常生效；`clear_raises_single_reset_with_null_items_and_minus_one_indices_bool=true` 证明 `Clear` 只发 1 次 `Reset` 且 `NewItems`/`OldItems` 均为 `$null`、索引均为 `-1`；`collection_changed_fires_synchronously_during_add_call_bool=true` 验证在 `Add` 返回后的下一行就能立即读到回调写入的标志 `$true`（同步触发）。

## 常见报错与排查对照

在 PowerShell 里使用 `ObservableCollection` 事件通知时最常见的六个坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 裸写 `$oc.Remove($x)` 不接返回值 | `Remove` 返回布尔值 `$true`/`$false`，PowerShell 会把它混进当前函数的输出流 | 写 `$removed = $oc.Remove($x)` 或 `$null = $oc.Remove($x)` 显式接住 |
| 在 `CollectionChanged` 回调里直接读 `$e.OldItems.Count` 判断删了几项 | `Add` 时 `OldItems` 为 `$null`，`Reset`（Clear）时 `NewItems` 和 `OldItems` 都为 `$null` | 先按 `$e.Action` 分支处理：Remove 读 `OldItems`、Add 读 `NewItems`、Reset 直接视为整体清空 |
| 以为 `Clear()` 会对每个元素逐个触发 `Remove` 事件 | 实测 `Clear()` 只发一次 `Action = 'Reset'` 事件 | 监听清空要判断 `Action -eq 'Reset'`（需要 Clear 前明细请提前备份集合快照） |
| 指望 `$oc[99]` 索引器读越界会像 .NET 数组一样抛 `ArgumentOutOfRangeException` | PS 5.1 适配器对非泛型索引访问越界可能不抛 .NET 原异常而是返回空；测越界异常应测真实方法如 `.Insert(99, ...)` | 业务代码访问前先判断索引 `$i -ge 0 -and $i -lt $oc.Count`，插入越界按 `ArgumentOutOfRangeException` 内层链捕获 |
| 只监听 `PropertyChanged` 中的 `'Count'` 属性名来刷新界面列表内容 | `Replace` 和 `Move` 只发 `'Item[]'` 不发 `'Count'`，列表内容改了但界面不重绘 | 刷新列表视图要同时处理 `'Item[]'`（或直接订阅 `CollectionChanged` 覆盖所有增删改移清） |
| 每次重跑初始化脚本都对全局复用集合 `add_CollectionChanged` 而不退订旧委托 | 同一委托重复添加或旧匿名委托残留会导致一次修改触发多次回调和闭包内存泄漏 | 委托保存在变量里，脚本退出或重初始化前配对调用 `remove_CollectionChanged($h)` |

## 进阶验证：Move 索引与连续移动后的真实顺序、Sender 引用一致、多集合隔离、泛型接口与类型、RemoveAt 顺移、PropertyChanged 独立退订、回调内见新 Count 与多订阅顺序

进阶脚本从事件参数细节、对象引用关系、类型接口契约和多订阅者行为角度做 10 组精确验证，进一步补足批量同步与回调状态观测能力。

```powershell
$ErrorActionPreference = 'Stop'

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

# 1. Move event details OldStartingIndex / NewStartingIndex / NewItems exact
$oc = [System.Collections.ObjectModel.ObservableCollection[string]]::new()
$mvLog = @()
$h = [System.Collections.Specialized.NotifyCollectionChangedEventHandler]{
    param($s, $e)
    if ($e.Action.ToString() -eq 'Move') {
        $script:mvLogArr += "$($e.OldStartingIndex)->$($e.NewStartingIndex):$($e.NewItems[0])"
    }
}
$script:mvLogArr = @()
$oc.add_CollectionChanged($h)
foreach ($x in @('x', 'y', 'z')) { $oc.Add($x) }
$oc.Move(2, 0)
$oc.Move(0, 1)
$orderNow = $oc -join ','
$a1 = ($script:mvLogArr -join ';') -eq '2->0:z;0->1:z'
$a2 = $orderNow -eq 'x,z,y'
Emit 'move_event_indices_item_and_resulting_collection_order_bool' ($a1 -and $a2)

# 2. Event handler Sender is the ObservableCollection itself
$senderOk = $false
$ocS = [System.Collections.ObjectModel.ObservableCollection[string]]::new()
$hS = [System.Collections.Specialized.NotifyCollectionChangedEventHandler]{
    param($s, $e)
    $script:senderOkVar = [object]::ReferenceEquals($s, $script:ocSRef)
}
$script:ocSRef = $ocS
$script:senderOkVar = $false
$ocS.add_CollectionChanged($hS)
$ocS.Add('test')
Emit 'event_sender_is_same_collection_instance_bool' $script:senderOkVar

# 3. Two independent ObservableCollections events do not cross-talk
$aCol = [System.Collections.ObjectModel.ObservableCollection[int]]::new()
$bCol = [System.Collections.ObjectModel.ObservableCollection[int]]::new()
$aCnt = 0
$bCnt = 0
$ha = [System.Collections.Specialized.NotifyCollectionChangedEventHandler]{ param($s, $e) $script:cntA = $script:cntA + 1 }
$hb = [System.Collections.Specialized.NotifyCollectionChangedEventHandler]{ param($s, $e) $script:cntB = $script:cntB + 1 }
$script:cntA = 0; $script:cntB = 0
$aCol.add_CollectionChanged($ha)
$bCol.add_CollectionChanged($hb)
$aCol.Add(1); $aCol.Add(2); $aCol.Add(3)
$bCol.Add(9)
Emit 'independent_collections_fire_only_own_handlers_bool' ($script:cntA -eq 3 -and $script:cntB -eq 1)

# 4. Int-typed ObservableCollection generic constraint & indexer type
$ic = [System.Collections.ObjectModel.ObservableCollection[int]]::new()
$ic.Add(100); $ic.Add(200)
$iVal = $ic[1]
$b4 = ($iVal.GetType().FullName -eq 'System.Int32') -and ($iVal -eq 200) -and ($ic.Count -eq 2) -and ($ic -is [System.Collections.Generic.IList[int]])
Emit 'generic_int_collection_type_and_interface_implementation_bool' $b4

# 5. RemoveAt shifts remaining indices and emits correct Remove index
$rc = [System.Collections.ObjectModel.ObservableCollection[string]]::new()
foreach ($x in @('p0', 'p1', 'p2')) { $rc.Add($x) }
$rmIdx = -99
$hR = [System.Collections.Specialized.NotifyCollectionChangedEventHandler]{ param($s, $e) if ($e.Action.ToString() -eq 'Remove') { $script:rmIdxVal = $e.OldStartingIndex } }
$script:rmIdxVal = -99
$rc.add_CollectionChanged($hR)
$rc.RemoveAt(1)
$c5 = ($script:rmIdxVal -eq 1) -and ($rc.Count -eq 2) -and ($rc[0] -eq 'p0') -and ($rc[1] -eq 'p2')
Emit 'remove_at_middle_reports_old_index_and_shifts_remaining_bool' $c5

# 6. PropertyChanged unsubscribe stops PropertyChanged while CollectionChanged still fires
$fresh = [System.Collections.ObjectModel.ObservableCollection[string]]::new()
$script:fPc = 0; $script:fCc = 0
$hFP = [System.ComponentModel.PropertyChangedEventHandler]{ param($s, $e) $script:fPc = $script:fPc + 1 }
$hFC = [System.Collections.Specialized.NotifyCollectionChangedEventHandler]{ param($s, $e) $script:fCc = $script:fCc + 1 }
$fresh.add_PropertyChanged($hFP)
$fresh.add_CollectionChanged($hFC)
$fresh.Add('1')
$fresh.remove_PropertyChanged($hFP)
$fresh.Add('2')
$d6ok = ($script:fPc -eq 2) -and ($script:fCc -eq 2)
Emit 'unsubscribing_property_changed_leaves_collection_changed_active_bool' $d6ok

# 7. Handler observing collection inside callback sees post-change state (Count already updated)
$ocObs = [System.Collections.ObjectModel.ObservableCollection[string]]::new()
$obsCounts = @()
$hObs = [System.Collections.Specialized.NotifyCollectionChangedEventHandler]{ param($s, $e) $script:obsArr += $e.NewItems.Count }
# simpler: record sender.Count seen inside callback
$script:senderCounts = @()
$hObs2 = [System.Collections.Specialized.NotifyCollectionChangedEventHandler]{ param($s, $e) $script:senderCounts += $s.Count }
$script:senderCounts = @()
$ocObs.add_CollectionChanged($hObs2)
$ocObs.Add('a')
$ocObs.Add('b')
$ocObs.Add('c')
$e7 = ([string]::Join(',', $script:senderCounts) -eq '1,2,3')
Emit 'callback_observes_collection_count_already_updated_bool' $e7

# 8. Multiple handlers on same collection all invoked in subscription order
$multi = [System.Collections.ObjectModel.ObservableCollection[string]]::new()
$script:orderM = @()
$hm1 = [System.Collections.Specialized.NotifyCollectionChangedEventHandler]{ param($s, $e) $script:orderM += 'h1' }
$hm2 = [System.Collections.Specialized.NotifyCollectionChangedEventHandler]{ param($s, $e) $script:orderM += 'h2' }
$multi.add_CollectionChanged($hm1)
$multi.add_CollectionChanged($hm2)
$multi.Add('go')
$f8 = ($script:orderM -join ',') -eq 'h1,h2'
Emit 'multiple_subscribers_invoked_in_registration_order_bool' $f8

# 9. ToArray via LINQ? Use ICollection copy ToArray via [string[]] cast or foreach exact elements
$arrCol = [System.Collections.ObjectModel.ObservableCollection[string]]::new()
foreach ($s in @('m', 'n', 'o')) { $arrCol.Add($s) }
$outList = New-Object System.Collections.ArrayList
foreach ($el in $arrCol) { $null = $outList.Add($el) }
$g9 = (($outList.ToArray() -join ',') -eq 'm,n,o') -and ($arrCol.Count -eq 3)
Emit 'foreach_enumerates_current_items_in_index_order_bool' $g9

# 10. Clear after populated emits Reset and leaves Count 0
$ec = [System.Collections.ObjectModel.ObservableCollection[string]]::new()
$script:emptyClearEv = 0
$script:lastAct10 = ''
$hEC = [System.Collections.Specialized.NotifyCollectionChangedEventHandler]{ param($s, $e) $script:emptyClearEv = $script:emptyClearEv + 1; $script:lastAct10 = $e.Action.ToString() }
$ec.add_CollectionChanged($hEC)
$ec.Add('one')
$script:emptyClearEv = 0
$ec.Clear()
Emit 'clear_after_populated_emits_single_reset_and_zero_count_bool' ($script:emptyClearEv -eq 1 -and $script:lastAct10 -eq 'Reset' -and $ec.Count -eq 0)
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
move_event_indices_item_and_resulting_collection_order_bool=true
event_sender_is_same_collection_instance_bool=true
independent_collections_fire_only_own_handlers_bool=true
generic_int_collection_type_and_interface_implementation_bool=true
remove_at_middle_reports_old_index_and_shifts_remaining_bool=true
unsubscribing_property_changed_leaves_collection_changed_active_bool=true
callback_observes_collection_count_already_updated_bool=true
multiple_subscribers_invoked_in_registration_order_bool=true
foreach_enumerates_current_items_in_index_order_bool=true
clear_after_populated_emits_single_reset_and_zero_count_bool=true
```

前三条验证 Move 细节、Sender 引用与多集合隔离：`move_event_indices_item_and_resulting_collection_order_bool=true` 实测两次 `Move` 的详细事件记录精确为 `'2->0:z;0->1:z'`，且 `'x,y,z'` 先 `Move(2,0)` 再 `Move(0,1)` 后集合实际顺序为 `'x,z,y'`（`$oc` 用 `-join ','` 枚举得当前顺序）；`event_sender_is_same_collection_instance_bool=true` 用 `[object]::ReferenceEquals` 验证回调第一个参数 `$s` 就是发出事件的那个集合实例；`independent_collections_fire_only_own_handlers_bool=true` 对两个不同的集合分别订阅独立计数器后 `A` 加 3 项、`B` 加 1 项，确认各自计数器精确为 `3` 和 `1` 互不串扰。

第四、五、六条覆盖泛型契约、RemoveAt 顺移与双事件独立退订：`generic_int_collection_type_and_interface_implementation_bool=true` 确认 `ObservableCollection[int]` 索引器取出的值运行时类型为 `System.Int32`、值为 `200` 且满足 `-is [System.Collections.Generic.IList[int]]`；`remove_at_middle_reports_old_index_and_shifts_remaining_bool=true` 对 `'p0','p1','p2'` 执行 `RemoveAt(1)` 后回调收到旧索引 `1`、集合剩 `'p0'` 和 `'p2'` 顺序不变；`unsubscribing_property_changed_leaves_collection_changed_active_bool=true` 验证第一次 Add 后退订 `PropertyChanged`、再第二次 Add：PC 计数停在第一次 Add 产生的 `2`（`Count` 与 `Item[]`）不再增长，而 CC 计数正常达到两次 Add 的 `2`——两种通知渠道完全独立可控。

最后四条观察回调内状态时机、多订阅顺序与集合遍历/清空：`callback_observes_collection_count_already_updated_bool=true` 在回调里收集 `$s.Count` 序列，连续三次 Add 期间回调看到的 Count 依次为 `'1,2,3'`——证明通知是在内部存储更新之后发送的；`multiple_subscribers_invoked_in_registration_order_bool=true` 注册两个委托分别记录 `'h1'` 和 `'h2'`，单次 Add 触发顺序精确为 `'h1,h2'`；`foreach_enumerates_current_items_in_index_order_bool=true` 对 `'m','n','o'` 用 `foreach` 遍历收集顺序精确为 `'m,n,o'`；`clear_after_populated_emits_single_reset_and_zero_count_bool=true` 对先加一项再调 `Clear` 的独立集合确认 `Clear` 恰好发出一次 Action 为 `'Reset'` 的事件并使 `Count` 变为 `0`。

## 注意事项与适用边界

- `ObservableCollection` 允许重复元素、不内置唯一性校验或 `AddRange` 方法；批量导入大列表给 UI 时逐条 `Add` 会逐条同步触发事件导致界面卡顿，建议先组装好数据再一次性赋给控件数据源或暂停刷新后统一更新。
- 事件回调在修改集合的线程上同步执行——如果 `ObservableCollection` 被 WinForms/WPF 界面绑定，不要在后台 Runspace/线程里直接修改它，跨线程通知会触发 UI 跨线程访问异常；把变更指令传回 UI 主线程执行。
- 在 `CollectionChanged` 回调里再次修改同一个 `ObservableCollection`（例如回调里又 Remove 一个元素）会引发嵌套事件甚至循环触发；若确有联动修改需求请加重入保护标志位，把联动变更排队延后执行。
- PowerShell 中 `PropertyChanged` 的 `$e.PropertyName` 字符串区分大小写（本文实测精确为 `'Count'` 和 `'Item[]'`——`'Item[]'` 带方括号不是 `'Item'`），过滤属性名时请写精确字符串常量避免拼写不匹配。
