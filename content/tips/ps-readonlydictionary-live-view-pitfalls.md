---
title: PowerShell ReadOnlyDictionary 实测：实时视图特性、`MethodException` 陷阱与遍历差异
slug: ps-readonlydictionary-live-view-pitfalls
summary: 实测 ReadOnlyDictionary 实时视图、MethodException 与遍历差异。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-10-07'
publishedAt: '2026-10-07'
tags:
- powershell
- dotnet
- 集合
- readonlydictionary
- 只读字典
---

在 Windows PowerShell 5.1 脚本里想把一个字典暴露给别人读取（例如作为模块缓存快照视图、参数配置字典或传给下游只允许查询的函数），又不希望调用方随便增删改里面的键值对时，.NET 自带的 **`[System.Collections.ObjectModel.ReadOnlyDictionary[TKey, TValue]]`** 就是专门的标准包装器，它包装一个已有的 `IDictionary<TKey, TValue>`，对外只暴露查询接口。

我们在 Windows PowerShell 5.1.26100.10248（.NET Framework）上对 `ReadOnlyDictionary[string,int]` 做了系统的反射与方法/下标/遍历实测，发现了几个跟 C# 开发直觉和文档表面描述很不一样的关键点：第一，**它不是深拷贝快照，而是底层字典的「实时视图（live view）」**——外面直接改原字典，只读包装器里的值立刻跟着变；第二，在 PowerShell 里调用 `$ro.Add(...)`、`Remove`、`Clear` 抛的根本不是 C# 代码里的 `NotSupportedException`，而是 PowerShell 方法绑定失败抛出的 **`MethodException`**（连转成非泛型 `IDictionary` 后调 `.Add`/`.Contains` 也抛 `MethodException`）；第三，**用 PowerShell 的 `foreach ($kv in $ro)`、`@($ro)` 或 `$ro | ForEach-Object` 遍历时根本不会展开键值对，而是把字典整体当成 1 个元素处理**（连普通泛型 `Dictionary` 在 PS 语句里也有这个特性）！

下面把类型结构、实时视图、三层写入行为、遍历正确姿势与空值/大小写规则逐一列清楚，所有结论均来自本机实测。

### 1. 构造器、类型身份与 `IsReadOnly` 属性

`ReadOnlyDictionary<TKey, TValue>` 是一个**泛型类（引用类型）**，不是结构体。反射其公开构造器：`GetConstructors().Count` 实测为 **`1`**——只有一个公开构造器，接收 1 个参数，类型是 **`System.Collections.Generic.IDictionary<TKey, TValue>`**（泛型字典接口）。所以只要底层集合实现了 `IDictionary<TKey, TValue>`（比如普通的 `Dictionary<K,V>` 或 `SortedDictionary<K,V>`）就能包装；想从一个普通 `Hashtable` 包装需要先转换泛型类型，不能直接传给泛型构造器。传入 `$null` 作为底层字典时，实测外层抛 `MethodInvocationException`，沿异常链内层包含精确的 **`System.ArgumentNullException`**。

类型与接口检查（`[System.Collections.ObjectModel.ReadOnlyDictionary[string,int]]` 实例 `$ro`）：
- 实例 `.GetType().FullName` 以 `'System.Collections.ObjectModel.ReadOnlyDictionary'` 开头，`IsGenericType` 为 True，泛型参数 2 个。
- 同时满足三种 `-is` 类型判断（全部返回 `True`）：`-is [System.Collections.Generic.IReadOnlyDictionary[string,int]]`、`-is [System.Collections.Generic.IDictionary[string,int]]`（**注意它也实现了可写的泛型 `IDictionary` 接口**，只是在接口后面把写方法禁用掉了！）、`-is [System.Collections.IDictionary]`（非泛型字典接口）。
- **`IsReadOnly` 属性在 PowerShell 里可以直接读**：虽然 `IsReadOnly` 在 .NET 里属于显式接口实现，但 PowerShell 属性适配器能识别它——直接写 **`$ro.IsReadOnly` 返回 `True`**（不需要先转接口）；转成非泛型 `[System.Collections.IDictionary]$id = $ro` 后，`$id.IsReadOnly` 也是 `True`，且 `$id.IsFixedSize`（是否固定大小）同样为 **`True`**。另外用反射取泛型 `ICollection<T>` 接口的 `IsReadOnly` 属性调 `.GetValue($ro)` 得到的也是 `True`（包装器在集合接口层面声明为只读）。

### 2. 核心语义：实时视图而非快照，键比较规则沿用底层字典

**这是使用 `ReadOnlyDictionary` 最需要理解的设计点：它内部只保存了一个指向原字典 `_dictionary` 的引用，不做任何数据复制。** 实测验证（包装 `$d` 得到 `$ro`）：
- 初始 `$d['a'] = 10` 时 `$ro.Count` 为 `1`、`$ro['a']` 为 `10`、`$ro.ContainsKey('a')` 为 `True`。
- 在包装之后，直接改原字典 `$d['b'] = 20; $d['a'] = 99`：**`$ro.Count` 立刻变 `2`，`$ro['a']` 立刻读到 `99`，`$ro['b']` 读到 `20`**！
- 从原字典删除 `$d.Remove('a')` 后：**`$ro.Count` 同步减少，`$ro.ContainsKey('a')` 变 `False`**。
- **连 `.Keys` 视图都是实时的**：在添加新键之前先取出 `$keysRef = $ro.Keys`，随后往原字典 `$d` 加新键 `'z'`，之前保存的 `$keysRef` 的 `Count` 也跟着变，用 `$keysRef -contains 'z'` 判断立即为 `True`（原字典删除对应键后 `$keysRef -contains` 同步变 False）。反射看 `$ro.Keys.GetType().FullName` 包含 **`+KeyCollection`**（嵌套类 `ReadOnlyDictionary<K,V>+KeyCollection`），`$ro.Values.GetType().FullName` 包含 **`+ValueCollection`**。对 `.Keys` 做成员判断：`$ro.Keys.Contains('a')` 直接调用返回 `True`（虽然反射查它公开方法列表里的 `Contains` 名字看不到同名公共方法——是显式接口方法被 PowerShell 单参数方法适配成功调用到了），且 `$ro.Keys -contains 'a'`、`'a' -in $ro.Keys`、`-notcontains 'zzz'` 都工作正常。
- **两个包装器共享同一个底层字典**：对同一个 `$d` 再 new 一个 `$r2`，之后改 `$d`，`$r1` 和 `$r2` 看到的新值和 `Count` 完全一致。

这带来两个直接推论：
1. 如果你以为 `ReadOnlyDictionary` 会「冻结当时的键值快照」以便多线程或长事务稍后读取一致视图——**错了**！持有原始 `$d` 引用的其他代码继续改 `$d`，你手里的只读视图读到的东西会跟着变，甚至可能在你遍历过程中因为底层字典被并发修改而抛枚举失效异常。要不可变快照请自行拷贝 `Dictionary`（`$copy = [System.Collections.Generic.Dictionary[string,int]]::new($d)`）或先转成有序数组快照。
2. **键的大小写敏感性完全由底层字典的 `IEqualityComparer` 决定，包装器不修改比较规则**：用默认构造器 `Dictionary[string,int]`（默认序数区分大小写）存 `'Key'`，包装后 `$roc.ContainsKey('Key')` 为 `True`、`$roc.ContainsKey('key')` 为 `False`。同理 `TryGetValue` 行为与底层完全一致：实测 `$v1 = -1; $ok1 = $ro.TryGetValue('a', [ref]$v1)` 返回 `$ok1 = $true` 并把 `$v1` 改成实际值；对不存在的键 `$v2 = 777; $ok2 = $ro.TryGetValue('nope', [ref]$v2)` 返回 `$ok2 = $false` 并**把 `[ref]` 引用变量重置为 `default(int)` 即 `0`**（`777` 被覆盖为 `0`，不是保持原值不变！）。

### 3. 三层写入行为大不同：PS 下抛 `MethodException` 的根因与底层 `NotSupportedException`

这部分是本文实测最硬核的发现，分三层看：

**第 1 层：PowerShell 直接调泛型实例方法 `$ro.Add / .Remove / .Clear` -> 全部抛 `MethodException`。**
在 C# 里你写 `((IDictionary<K,V>)ro).Add(k, v)` 编译器会走接口分发，抛的是 `NotSupportedException`。但在 PowerShell 5.1 里直接执行 `$ro.Add('c', 30)`、`$ro.Remove('a')`、`$ro.Clear()`，我们捕获 `$_.Exception` 沿链读取类型全名，得到的外层异常精确是 **`System.Management.Automation.MethodException`**（并且链里没有 inner 异常，不是包着 `NotSupportedException` 的 `MethodInvocationException`！）。
**根因**（已用反射证实）：`ReadOnlyDictionary` 的写方法在 .NET 元数据里全部是**显式接口实现、非公共实例方法（`IsPublic = False`）**！我们用 `[System.Reflection.BindingFlags]'Instance,NonPublic,Public'` 枚举 `GetMethods()`，过滤出的非公共方法名长这样：
- `'System.Collections.IDictionary.Add'`、`'System.Collections.IDictionary.Remove'`、`'System.Collections.IDictionary.Clear'`、`'System.Collections.IDictionary.Contains'`、`'System.Collections.IDictionary.set_Item'`（全部 `IsPublic = False`）
- `'System.Collections.Generic.IDictionary<TKey,TValue>.Add'`、`...Remove`、`...set_Item` 以及 `ICollection<...>` 的显式实现（同样 `IsPublic = False`）。
而公共实例方法里只有 `ContainsKey`（`IsPublic = True`）、`TryGetValue`、`get_Item`（下标读取）等读取方法，公开方法列表里**没有名为 `Add` 或 `Clear` 的方法**（`$pubNames -contains 'Add'` 为 False，`$pubNames -notcontains 'Add'` 为 True）。PowerShell 的方法适配器主要按公共方法/属性绑定，找不到公共 `.Add` 方法，于是**在方法绑定阶段就报 `MethodException`（找不到方法），根本没进入 .NET 方法体**，所以也就轮不到抛 `NotSupportedException`！同理，下标写入 **`$ro['a'] = 55`** 抛的是 **`System.Management.Automation.RuntimeException`**，并且原值保持不变（`$ro['a']` 仍为 `10`、`Count` 不变）。所有失败写入尝试之后检查 `$ro`，确认没有任何键被新增或删除。

**第 2 层：转成非泛型 `[System.Collections.IDictionary]$id = $ro` 后调用也一样抛 `MethodException`！**
很多人退一步想「那我强转成非泛型 `IDictionary` 接口变量再调 `$id.Add` 总行了吧」——实测 `$id.Add('x', 1)`、`$id.Remove('a')`、`$id.Clear()`、甚至读取方法 **`$id.Contains('a')`** 在 PowerShell 里**全部抛 `MethodException`**！只有 `$id.Count`、`$id.IsReadOnly`、`$id.IsFixedSize` 这些属性读取正常工作。所以在 PowerShell 里别指望通过接口强转后调显式接口方法来读写 `ReadOnlyDictionary` 的非泛型接口方法。

**第 3 层：用反射 `.Invoke()` 绕过 PowerShell 方法绑定，才能看到 .NET 真实的 `NotSupportedException`！**
我们直接通过反射拿到显式实现方法 `$mi = $roType.GetMethods($flags) | Where-Object Name -eq 'System.Collections.IDictionary.Add'`，调用 **`$mi.Invoke($ro, @('x', 1))`**：
- 抛出的外层异常是 `MethodInvocationException`（反射调用包装异常），它的 **`.InnerException` 类型精确为 `System.NotSupportedException`**！
这证明了 .NET 底层实现确实是「调写方法就抛 `NotSupportedException`」，只是 PowerShell 5.1 的方法绑定器因为方法是 non-public 显式实现而提前拦截成了 `MethodException`。**实用结论**：在 PowerShell 脚本里写单测验证一个只读字典「不能被改」时，如果你用 `Should -Throw` 或 `try/catch` 断言异常类型，断言「任何异常抛出 + 数据未变」最稳，别写死只匹配 `NotSupportedException`——在 PS 5.1 里你实际抓到的是 `MethodException` 或 `RuntimeException`。

### 4. PowerShell 遍历大坑：`foreach ($kv in $ro)` 只跑 1 次，拿到的是字典本身！

这一点对所有 PowerShell 字典（包括普通 `Dictionary` 和 `Hashtable` 之外的泛型字典）都非常重要。我们实测在 `$ro`（含 `'a'=10` 两个键等场景）和底层普通 `$d` 上做对比：
- **`foreach ($item in $ro) { ... }` 语句**：循环体**只执行了 1 次**！`$item.GetType().FullName` 是 `System.Collections.ObjectModel.ReadOnlyDictionary...`（**字典对象自身**），而不是 `KeyValuePair`——于是你写 `$item.Key` 和 `$item.Value` 读到的都是空 `$null`！普通泛型 `Dictionary` 做 `$d` 的 `foreach` 首项类型也同样是 `Dictionary` 本身（计数也是 1）。
- **`@($ro).Count`** 实测为 **`1`**；**`($ro | Measure-Object).Count`** 也是 **`1`**；管道 `$ro | ForEach-Object { ... }` 收到的也是整个字典对象而不是逐键值对（PowerShell 不会把 `IDictionary` 自动拆成键值对项输出到管道）。
- **正确展开键值对的三种实测有效写法**：
  1. 用 `.GetEnumerator()` 包在 `foreach` 里：`foreach ($kv in $ro.GetEnumerator()) { $kv.Key; $kv.Value }`——实测每次迭代类型为 **`KeyValuePair<K,V>`**，正确按顺序拿到 `'a'=10, 'b'=20'`。
  2. `.GetEnumerator()` 走管道：`$ro.GetEnumerator() | ForEach-Object { $_.Key + ':' + $_.Value }`——实测输出 `'a:10,b:20'` 正常逐对枚举（因为 `.GetEnumerator()` 返回的是枚举器对象而非 `IDictionary` 字典本身）。
  3. 只要键或值：`foreach ($k in $ro.Keys)` 每次拿到的是 **`System.String`** 键（实测 `'a:String, b:String'`），`$ro.Values` 同理拿到值集合元素。
- 用 `$ro['key']` 下标**读取**正常返回对应值；`.ContainsKey('k')`、`.TryGetValue`、`.Count` 都直接可用。另注意 PS 把 `$null` 赋给 `Dictionary[string,string]` 的值时，在**底层字典写入阶段**就已经被 PowerShell 类型转换转成了**空字符串 `''`（`String.Empty`）**——我们实测 `$ds['k'] = $null` 后连底层 `$ds['k']` 本身都是 `$ds['k'] -eq ''`、`$ds['k'].Length` 为 `0`、`$null -eq $ds['k']` 为 False，只读包装器只是如实反映这个 `''`（`$ros['k'] -eq ''` 且 `ContainsKey('k')` 为 True）。所以只读视图没有吞掉 null，null 是早在放进底层字典时就被 PS 泛型字符串转换变成了空串。

## 操作与核心参数

下面脚本在 Windows PowerShell 5.1 中直接运行，依次演示构造器与接口、`IsReadOnly`、底层字典改动实时同步、`TryGetValue` 引用参数行为、三层写入异常类型（PS 直接调用与反射调用对比）以及 `foreach`/`GetEnumerator` 遍历差异。

```powershell
$ErrorActionPreference = 'Stop'
$roType = [System.Collections.ObjectModel.ReadOnlyDictionary[string,int]]

function Get-OuterName([scriptblock]$sb) {
    try { $null = & $sb; return 'NO_THROW' } catch { return $_.Exception.GetType().FullName }
}

$d = [System.Collections.Generic.Dictionary[string,int]]::new()
$d['a'] = 10
$ro = $roType::new($d)
$id = [System.Collections.IDictionary]$ro

Write-Output '--- Construction, interfaces and read-only flags ---'
Write-Output ('ctor overload count = ' + $roType.GetConstructors().Count + ' | is IReadOnlyDictionary = ' + ($ro -is [System.Collections.Generic.IReadOnlyDictionary[string,int]]) + ' | is generic IDictionary = ' + ($ro -is [System.Collections.Generic.IDictionary[string,int]]) + ' | is non-generic IDictionary = ' + ($ro -is [System.Collections.IDictionary]))
Write-Output ('ro.IsReadOnly = ' + $ro.IsReadOnly + ' | non-generic IDictionary IsReadOnly = ' + $id.IsReadOnly + ' | IsFixedSize = ' + $id.IsFixedSize)

Write-Output '--- Live view over backing Dictionary ---'
Write-Output ('initial ro.Count = ' + $ro.Count + ' ro["a"] = ' + $ro['a'])
$keysRef = $ro.Keys
$d['b'] = 20
$d['a'] = 99
Write-Output ('after backing add b=20 and set a=99: ro.Count = ' + $ro.Count + ' ro["a"] = ' + $ro['a'] + ' ro["b"] = ' + $ro['b'])
$null = $d.Remove('b')
Write-Output ('after backing remove b: ro.Count = ' + $ro.Count + ' ContainsKey(b) = ' + $ro.ContainsKey('b'))
$d['z'] = 5
$null = $d.Remove('z')
$d['z'] = 7
Write-Output ('previously captured ro.Keys live view contains z? ' + ($keysRef -contains 'z') + ' keysRef.Count = ' + $keysRef.Count)
$null = $d.Remove('z')
$d['a'] = 10

Write-Output '--- TryGetValue [ref] out behavior ---'
$vHit = -1
$okHit = $ro.TryGetValue('a', [ref]$vHit)
$vMiss = 777
$okMiss = $ro.TryGetValue('missing', [ref]$vMiss)
Write-Output ('hit: ok=' + $okHit + ' val=' + $vHit + ' | miss: ok=' + $okMiss + ' val=' + $vMiss + ' (out reset to default 0)')

Write-Output '--- PowerShell direct mutation traps vs reflection ground truth ---'
Write-Output ('ro.Add(c,30) threw outer type: ' + (Get-OuterName { $ro.Add('c', 30) }))
Write-Output ('ro.Remove(a) threw outer type: ' + (Get-OuterName { $ro.Remove('a') }))
Write-Output ('ro.Clear() threw outer type: ' + (Get-OuterName { $ro.Clear() }))
Write-Output ('ro["a"] = 55 threw outer type: ' + (Get-OuterName { $ro['a'] = 55 }) + ' value still = ' + $ro['a'])
Write-Output ('non-generic $id.Add threw outer type: ' + (Get-OuterName { $id.Add('x', 1) }))

$flags = [System.Reflection.BindingFlags]'Instance,NonPublic,Public'
$miAdd = $roType.GetMethods($flags) | Where-Object { $_.Name -eq 'System.Collections.IDictionary.Add' } | Select-Object -First 1
$outer = ''; $inner = ''
try {
    $null = $miAdd.Invoke($ro, @('x', 1))
} catch {
    $outer = $_.Exception.GetType().FullName
    if ($null -ne $_.Exception.InnerException) { $inner = $_.Exception.InnerException.GetType().FullName }
}
Write-Output ('explicit Add IsPublic = ' + $miAdd.IsPublic + ' | reflection Invoke outer = ' + $outer + ' inner = ' + $inner)

Write-Output '--- Enumeration traps in PowerShell ---'
$cntDirect = 0
foreach ($item in $ro) { $cntDirect++ }
$pairs = @()
foreach ($kv in $ro.GetEnumerator()) { $pairs += ($kv.Key + '=' + $kv.Value) }
Write-Output ('foreach ($x in $ro) iterations = ' + $cntDirect + ' (single object, NOT unrolled!) | foreach over $ro.GetEnumerator() pairs = ' + ($pairs -join ', '))
Write-Output ('Keys type contains +KeyCollection? ' + $ro.Keys.GetType().FullName.Contains('+KeyCollection') + ' | Values type contains +ValueCollection? ' + $ro.Values.GetType().FullName.Contains('+ValueCollection'))
Write-Output ('ContainsKey case sensitivity on lowercase "key": ' + $ro.ContainsKey('key') + ' vs "a": ' + $ro.ContainsKey('a'))
```

| 实测精确结果与类型 | PowerShell 5.1 调用形式 | 实测精确结果与类型 |
|---|---|---|
| 构造器 `ReadOnlyDictionary[TKey,TValue]::new(d)` | 传入实现泛型 `IDictionary<K,V>` 的字典；仅 1 个公开构造器 | 成功包装并返回泛型引用类型实例；传 `$null` 抛外层 `MethodInvocationException` 内含 `System.ArgumentNullException` |
| 类型接口检查 `-is` | 对 `IReadOnlyDictionary<K,V>`、`IDictionary<K,V>`、`IDictionary` | 三者均为 `True`（同时实现只读与可写接口外观，但写实现全部拒绝） |
| `.IsReadOnly` / `.IsFixedSize` 属性 | 直接读 `$ro.IsReadOnly` 或转非泛型 `$id` 读 | `$ro.IsReadOnly` 直接为 `True`；`$id.IsReadOnly` 与 `$id.IsFixedSize` 均为 `True`；泛型 `ICollection<T>.IsReadOnly` 反射也为 `True` |
| 下标读取 `$ro[k]` / `ContainsKey` / `TryGetValue` | 公开读取方法（`ContainsKey` 为公共方法） | 正常返回底层值与布尔；`TryGetValue` 未命中返回 `$false` 并把 `[ref]` 变量重置为类型默认值（int 为 `0`） |
| 直接调用 `$ro.Add` / `.Remove` / `.Clear` | PowerShell 方法语法直接调用 | 抛外层类型 **`System.Management.Automation.MethodException`**（无 InnerException，因这些显式接口方法 `IsPublic=False` 绑定失败），原数据不变 |
| 下标赋值 `$ro[k] = v` | PowerShell 索引器写语法 | 抛 **`System.Management.Automation.RuntimeException`**，原键值与 `Count` 保持不变 |
| 非泛型 `IDictionary` 接口方法调用 | 转 `[System.Collections.IDictionary]$id` 后调 `.Add`/`.Remove`/`.Clear`/`.Contains` | 在 PS 5.1 下**全部抛 `MethodException`**（包括读取判断 `.Contains`），不能用此方式绕过也不能用 `.Contains` 查键 |
| 反射调用显式接口方法（真实 .NET 行为） | 取 `'System.Collections.IDictionary.Add'` 的 MethodInfo 调 `.Invoke($ro, @(...))` | 抛 `MethodInvocationException`，其 **`InnerException` 为 `System.NotSupportedException`** |
| `.Keys` 与 `.Values` 属性 | 返回的集合类型与成员判断 | 类型全名分别含 `+KeyCollection` 和 `+ValueCollection`；同样是实时视图；`Keys` 支持 `-contains` 与 `.Contains` 判断 |
| 遍历写法：`foreach ($x in $ro)` / `@($ro)` / 管道 vs `.GetEnumerator()` | 不同枚举语法对比 | `foreach ($x in $ro)` **只迭代 1 次且拿到字典自身**（`.Key` 为空）；`@($ro).Count` 与 `Measure-Object` 计数均为 1；`foreach ($kv in $ro.GetEnumerator())` 或把 `$ro.GetEnumerator()` 经管道交给 `ForEach-Object` 才正确展开键值对 |
| 底层字典被外部修改时的表现 | 包装后改原 `$d`（增/删/改键值） | `$ro` **实时同步变化**（是实时视图而非快照）；键大小写比较规则完全继承底层字典的 Comparer |

## 实战场景：模块私有缓存的安全暴露、函数参数只读契约与防误写封装

在 PowerShell 模块（`.psm1`）开发中，模块作用域里维护一个 `$script:Cache = [System.Collections.Generic.Dictionary[string,object]]` 作为内部缓存是很常见的做法。你想给外部用户提供查询缓存内容的能力，又不想让用户直接拿到 `$script:Cache` 随便改坏内部状态——`ReadOnlyDictionary` 正好能派上用场，但要按它的真实语义正确使用。

**1. 明确「只读保护的是引用句柄，不是不可变数据快照」。** 当你从模块里写一个函数 `Get-CacheView { return [System.Collections.ObjectModel.ReadOnlyDictionary[string,object]]::new($script:Cache) }` 返回给调用者时：
- 调用者**无法**通过 `$view` 改键值（`.Add`、`.Remove`、`.Clear`、下标赋值都会被挡住抛错）——这达到了封装隔离、防止外部破坏内部缓存结构的目的。
- 但是模块内部后续往 `$script:Cache` 写新缓存项、清理过期项时，外部持有的 `$view` **内容会实时变化**。这在「共享配置热更新视图」「实时统计计数视图」场景是优点（外部总能看到最新值）；但如果调用方要拿去做一致性批处理（先读 `Count` 再按旧快照遍历，中途内部缓存变了会导致越界或数量对不上），必须在函数里先复制一份独立字典再包装或返回普通新字典：先执行 `$snapshotDict = [System.Collections.Generic.Dictionary[string,object]]::new($script:Cache)`，再执行 `$view = [System.Collections.ObjectModel.ReadOnlyDictionary[string,object]]::new($snapshotDict)`。这样 `$snapshotDict` 不再被模块内部引用修改，`$view` 才相当于一份稳定的只读快照。另外「浅拷贝字典」只复制键值引用——如果 `TValue` 本身是可变的 `ArrayList` 或 `PSCustomObject`，调用者虽然不能换键，但仍可能修改那个值对象内部的属性，只读字典管不到值对象内部字段。

**2. 在 PowerShell 里写「只读不被篡改」的 Pester / 自测断言时，按真实异常类型断言。** 本文实测证明在 PS 5.1 下：
- 调 `$view.Add(...)`、`$view.Remove(...)`、`$view.Clear()` 抛的是 **`MethodException`**（绑定不到非公共显式接口方法）；
- 写 `$view['k'] = 1` 抛的是 **`RuntimeException`**；
- 转成非泛型 `IDictionary` 再调这些方法同样抛 **`MethodException`**。
因此写测试如果用 `try { $view.Clear(); $failed = $false } catch { $failed = $true }`（断言「必须抛异常且原数据未变」）是最跨运行时版本稳妥的写法（在 PowerShell 7 / 新版 .NET 上方法绑定适配行为可能不同，有的版本会暴露显式接口调用或直接抛 `NotSupportedException`）；如果你确实要验证 .NET 底层接口契约，可以用本文演示的反射 `$mi.Invoke(...)` 方式并断言 `InnerException` 为 `System.NotSupportedException`。

**3. 遍历只读字典请始终显式写 `.GetEnumerator()`。** 不要为了省事写 `foreach ($kv in $view) { ... }`——本文实测它只迭代一次且 `$kv` 是整个字典对象，`.Key`/`.Value` 取出来全是空值，这种 bug 不会报错只会静默处理错数据，最危险！团队统一规范写成：
`foreach ($kv in $view.GetEnumerator()) { ... }`，或者在只要键列表时用 `$view.Keys`（例如 `foreach ($k in $view.Keys)`，实测正确逐个返回 `String`）。做键判断时用 `$view.ContainsKey($key)`（它是公开公共方法，`IsPublic=True`，直接调用可靠），不要写 `$id.Contains($key)`（非泛型 `IDictionary.Contains` 是显式非公共实现，在 PS 5.1 下会抛 `MethodException`）。

**4. 跨模块传参给期望 `IReadOnlyDictionary` 的 C# / .NET 库方法。** 在 PowerShell 里调用第三方 .NET 库的方法且参数类型是 `IReadOnlyDictionary<TKey, TValue>` 时，普通 PowerShell 哈希表 `[hashtable]` 并不能直接隐式转泛型 `IReadOnlyDictionary`（哈希表是非泛型 `IDictionary`）。这时先用 LINQ 或循环把 Hashtable 转成 `Dictionary[string, T]` 再包一层 `ReadOnlyDictionary` 就正好满足 `IReadOnlyDictionary` 参数类型——而且传入只读视图还能防止被调用的 .NET 库方法内部试图往你的字典里塞东西。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$script:checks = [ordered]@{}
$script:order = [System.Collections.ArrayList]::new()
function Add-Check([string]$name, $scriptBlock) {
    $ok = $false
    try { $ok = [bool](& $scriptBlock) } catch { $ok = $false }
    $script:checks[$name] = $ok
    $null = $script:order.Add($name)
}
function Get-ExTypeChain($ex) {
    $names = @()
    $cur = $ex
    while ($null -ne $cur) { $names += $cur.GetType().FullName; $cur = $cur.InnerException }
    return $names
}
function Invoke-CatchTypeNames([scriptblock]$sb) {
    try { $null = & $sb; return @('NO_THROW') } catch { return @(Get-ExTypeChain $_.Exception) }
}
$roType = [System.Collections.ObjectModel.ReadOnlyDictionary[string,int]]
function New-TestDict() {
    $d = [System.Collections.Generic.Dictionary[string,int]]::new()
    $d['a'] = 10
    return $d
}

Add-Check 'ctor_single_overload_taking_generic_idictionary_and_type_fullname_bool' {
    $ctors = $roType.GetConstructors()
    $ro = $roType::new((New-TestDict))
    $ctors.Count -eq 1 -and $ctors[0].GetParameters().Count -eq 1 -and
        $ctors[0].GetParameters()[0].ParameterType.FullName.StartsWith('System.Collections.Generic.IDictionary') -and
        $ro.GetType().FullName.StartsWith('System.Collections.ObjectModel.ReadOnlyDictionary') -and
        $ro.GetType().IsGenericType -and $ro.GetType().GetGenericArguments().Count -eq 2
}

Add-Check 'implements_ireadonly_generic_idictionary_and_nongeneric_idictionary_bool' {
    $ro = $roType::new((New-TestDict))
    ($ro -is [System.Collections.Generic.IReadOnlyDictionary[string,int]]) -and
        ($ro -is [System.Collections.Generic.IDictionary[string,int]]) -and
        ($ro -is [System.Collections.IDictionary])
}

Add-Check 'isreadonly_direct_and_non_generic_isreadonly_isfixedsize_all_true_bool' {
    $ro = $roType::new((New-TestDict))
    $id = [System.Collections.IDictionary]$ro
    $ro.IsReadOnly -eq $true -and $id.IsReadOnly -eq $true -and $id.IsFixedSize -eq $true -and $id.Count -eq 1
}

Add-Check 'indexer_read_count_and_containskey_match_backing_initially_bool' {
    $ro = $roType::new((New-TestDict))
    $ro.Count -eq 1 -and $ro['a'] -eq 10 -and $ro.ContainsKey('a') -and -not $ro.ContainsKey('missing')
}

Add-Check 'live_view_backing_add_and_modify_immediately_reflected_bool' {
    $d = New-TestDict
    $ro = $roType::new($d)
    $d['b'] = 20
    $d['a'] = 99
    $ro.Count -eq 2 -and $ro['a'] -eq 99 -and $ro['b'] -eq 20 -and $ro.ContainsKey('b')
}

Add-Check 'live_view_backing_remove_and_captured_keys_collection_also_live_bool' {
    $d = New-TestDict
    $ro = $roType::new($d)
    $keysRef = $ro.Keys
    $d['z'] = 5
    $d.Remove('a') | Out-Null
    $keysRef.Count -eq 1 -and ($keysRef -contains 'z') -and -not ($keysRef -contains 'a') -and
        $ro.Count -eq 1 -and -not $ro.ContainsKey('a')
}

Add-Check 'trygetvalue_existing_and_missing_update_ref_out_values_bool' {
    $ro = $roType::new((New-TestDict))
    $v1 = -1
    $ok1 = $ro.TryGetValue('a', [ref]$v1)
    $v2 = 777
    $ok2 = $ro.TryGetValue('nope', [ref]$v2)
    ($ok1 -eq $true) -and ($v1 -eq 10) -and ($ok2 -eq $false) -and ($v2 -eq 0)
}

Add-Check 'generic_add_remove_clear_throw_methodexception_and_leave_dict_unchanged_bool' {
    $ro = $roType::new((New-TestDict))
    $t1 = @(Invoke-CatchTypeNames { $ro.Add('c', 30) })
    $t2 = @(Invoke-CatchTypeNames { $ro.Remove('a') })
    $t3 = @(Invoke-CatchTypeNames { $ro.Clear() })
    ($t1[0] -eq 'System.Management.Automation.MethodException') -and
        ($t2[0] -eq 'System.Management.Automation.MethodException') -and
        ($t3[0] -eq 'System.Management.Automation.MethodException') -and
        $ro.Count -eq 1 -and $ro['a'] -eq 10 -and -not $ro.ContainsKey('c')
}

Add-Check 'indexer_set_throws_runtimeexception_and_preserves_value_bool' {
    $ro = $roType::new((New-TestDict))
    $tn = @(Invoke-CatchTypeNames { $ro['a'] = 55 })
    ($tn[0] -eq 'System.Management.Automation.RuntimeException') -and ($ro['a'] -eq 10) -and ($ro.Count -eq 1)
}

Add-Check 'non_generic_idictionary_add_remove_clear_and_contains_throw_methodexception_bool' {
    $ro = $roType::new((New-TestDict))
    $id = [System.Collections.IDictionary]$ro
    $t1 = @(Invoke-CatchTypeNames { $id.Add('x', 1) })
    $t2 = @(Invoke-CatchTypeNames { $id.Remove('a') })
    $t3 = @(Invoke-CatchTypeNames { $id.Clear() })
    $t4 = @(Invoke-CatchTypeNames { $id.Contains('a') })
    ($t1[0] -eq 'System.Management.Automation.MethodException') -and
        ($t2[0] -eq 'System.Management.Automation.MethodException') -and
        ($t3[0] -eq 'System.Management.Automation.MethodException') -and
        ($t4[0] -eq 'System.Management.Automation.MethodException') -and
        ($id.Count -eq 1) -and ($id.IsReadOnly -eq $true) -and (-not $ro.ContainsKey('x'))
}

if ($script:order.Count -ne 10) { throw ('Expected 10 checks, got ' + $script:order.Count) }
foreach ($k in $script:order) {
    $v = if ($script:checks[$k]) { 'true' } else { 'false' }
    Write-Output ($k + '=' + $v)
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
ctor_single_overload_taking_generic_idictionary_and_type_fullname_bool=true
implements_ireadonly_generic_idictionary_and_nongeneric_idictionary_bool=true
isreadonly_direct_and_non_generic_isreadonly_isfixedsize_all_true_bool=true
indexer_read_count_and_containskey_match_backing_initially_bool=true
live_view_backing_add_and_modify_immediately_reflected_bool=true
live_view_backing_remove_and_captured_keys_collection_also_live_bool=true
trygetvalue_existing_and_missing_update_ref_out_values_bool=true
generic_add_remove_clear_throw_methodexception_and_leave_dict_unchanged_bool=true
indexer_set_throws_runtimeexception_and_preserves_value_bool=true
non_generic_idictionary_add_remove_clear_and_contains_throw_methodexception_bool=true
```

![PowerShell ReadOnlyDictionary 实测：实时视图特性、`MethodException` 陷阱与遍历差异 终端实测输出截图](/images/ps-readonlydictionary-live-view-pitfalls-output.png)

基础脚本在 Windows PowerShell 5.1 全新子进程运行，所有预期抛错的调用均封装在带 `$ErrorActionPreference = 'Stop'` 的 `try/catch` 辅助函数中执行并读取异常链类型名，不向 stderr 泄漏任何报错文本，10 个检查键全部输出 `true`。
- `ctor_single_overload_taking_generic_idictionary_and_type_fullname_bool=true` 确认公开构造器仅 1 个、参数类型为泛型 `IDictionary`2，类型全名前缀与 2 个泛型参数符合预期。
- `implements_ireadonly_generic_idictionary_and_nongeneric_idictionary_bool=true` 验证实例同时满足 `IReadOnlyDictionary`、`IDictionary<K,V>` 与非泛型 `IDictionary` 三种 `-is` 判断。
- `isreadonly_direct_and_non_generic_isreadonly_isfixedsize_all_true_bool=true` 确认 `$ro.IsReadOnly` 直接可读为 `True`，转非泛型 `$id` 后 `IsReadOnly` 与 `IsFixedSize` 也均为 `True`。
- `indexer_read_count_and_containskey_match_backing_initially_bool=true` 核对初始 `Count`、下标读与 `ContainsKey` 结果与底层字典一致。
- `live_view_backing_add_and_modify_immediately_reflected_bool=true` 证明底层新增键 `b` 和修改 `a` 的值后无需重建包装器，`$ro` 立即反映最新值。
- `live_view_backing_remove_and_captured_keys_collection_also_live_bool=true` 证明底层删键实时反映到 `$ro`，且**事先保存的 `$keysRef = $ro.Keys`** 也随底层增删实时更新成员与计数。
- `trygetvalue_existing_and_missing_update_ref_out_values_bool=true` 验证 `TryGetValue` 命中时写回正确值到 `[ref]` 变量、未命中时返回 `$false` 并把 `[ref]` 变量重置为默认值 `0`（覆盖原值 777）。
- `generic_add_remove_clear_throw_methodexception_and_leave_dict_unchanged_bool=true` 验证 `$ro.Add`、`$ro.Remove`、`$ro.Clear` 在 PS 5.1 下全部抛外层类型为 `System.Management.Automation.MethodException` 的异常，数据保持不变。
- `indexer_set_throws_runtimeexception_and_preserves_value_bool=true` 验证 `$ro['a'] = 55` 抛 `System.Management.Automation.RuntimeException` 且原值仍为 `10`。
- `non_generic_idictionary_add_remove_clear_and_contains_throw_methodexception_bool=true` 确认转成非泛型 `IDictionary` 后调 `Add`、`Remove`、`Clear` 甚至 `Contains` 全部抛 `MethodException`，而 `Count` 与 `IsReadOnly` 属性读取正常。

## 常见报错与排查对照

PowerShell 5.1 下 `ReadOnlyDictionary` 读写与遍历方式行为对照：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 以为 `ReadOnlyDictionary` 是当时的只读快照，长事务/遍历期间内容不会变 | 底层字典被模块其他函数增删后，`$ro` 的键值和 `Count` 实时改变 | 需要固定快照时先 new 一个独立 `Dictionary` 拷贝底层数据，再包装这个新副本 |
| 写 `foreach ($kv in $ro) { $kv.Key ... }` 遍历只读字典 | 循环只跑 1 次且 `$kv` 是字典本身，`.Key`/`.Value` 静默全为 `$null` 不报错 | 显式写 `foreach ($kv in $ro.GetEnumerator())`，或把 `$ro.GetEnumerator()` 经管道传给 `ForEach-Object` 逐对处理 |
| 单测里断言 `$view.Add` 必须抛 `NotSupportedException` | PS 5.1 下方法绑定阶段就抛 `MethodException`，断言 `NotSupportedException` 失败 | 断言「抛出任意异常且字典内容未变」，或捕获后按实际运行时的异常类型断言 |
| 强转成 `[System.Collections.IDictionary]$id` 后用 `$id.Contains("k")` 查键是否存在 | 非泛型 `IDictionary.Contains` 也是显式非公共方法，PS 5.1 下抛 `MethodException` | 查键直接用泛型公开方法 `$ro.ContainsKey("k")` |
| 往 `Dictionary[string,string]` 里塞 `$null` 后从只读视图读到 `""` 以为是包装器丢值 | 底层字典写入时 PowerShell 泛型 string 转换已把 `$null` 转成空字符串（长度为 0 的非 null 字符串） | 需要区分「键不存在」和「值为 null」时用引用类型包装值（如 `object` 字典而非 `string`）或检查 `ContainsKey` |
| 以为 `$r1` 和 `$r2` 两个只读包装器互不影响修改时机 | 只要它们包的是同一个 `$d`，任何一个视角都随 `$d` 改变而改变 | 明白共享 backing 语义；不想让其他代码影响视图就别泄露或继续改原 `$d` 引用 |

## 进阶验证：显式非公共接口方法反射、`NotSupportedException` 内层真相、泛型 `ICollection` 反射、`null` 构造参数、四种遍历方式与键值集合类型

进阶脚本借助 .NET 反射绕过 PowerShell 方法绑定层查看底层真实契约，并系统验证 PowerShell 语句/管道对不同集合类型的枚举差异。

```powershell
$ErrorActionPreference = 'Stop'
$script:checks = [ordered]@{}
$script:order = [System.Collections.ArrayList]::new()
function Add-Check([string]$name, $scriptBlock) {
    $ok = $false
    try { $ok = [bool](& $scriptBlock) } catch { $ok = $false }
    $script:checks[$name] = $ok
    $null = $script:order.Add($name)
}
function Get-ExTypeChain($ex) {
    $names = @()
    $cur = $ex
    while ($null -ne $cur) { $names += $cur.GetType().FullName; $cur = $cur.InnerException }
    return $names
}
function Invoke-CatchTypeNames([scriptblock]$sb) {
    try { $null = & $sb; return @('NO_THROW') } catch { return @(Get-ExTypeChain $_.Exception) }
}
$roType = [System.Collections.ObjectModel.ReadOnlyDictionary[string,int]]
function New-TestDict() {
    $d = [System.Collections.Generic.Dictionary[string,int]]::new()
    $d['a'] = 10
    return $d
}

$flags = [System.Reflection.BindingFlags]'Instance,NonPublic,Public'

Add-Check 'reflection_mutating_methods_nonpublic_while_containskey_public_bool' {
    $pubNames = @($roType.GetMethods([System.Reflection.BindingFlags]'Instance,Public') | ForEach-Object { $_.Name })
    $allMethods = $roType.GetMethods($flags)
    $addM = @($allMethods | Where-Object { $_.Name -eq 'System.Collections.IDictionary.Add' })
    $clrM = @($allMethods | Where-Object { $_.Name -eq 'System.Collections.IDictionary.Clear' })
    ($pubNames -contains 'ContainsKey') -and ($pubNames -notcontains 'Add') -and ($pubNames -notcontains 'Clear') -and
        $addM.Count -eq 1 -and -not $addM[0].IsPublic -and $clrM.Count -eq 1 -and -not $clrM[0].IsPublic
}

Add-Check 'reflection_invoke_explicit_add_unwraps_inner_notsupportedexception_bool' {
    $ro = $roType::new((New-TestDict))
    $mi = $roType.GetMethods($flags) | Where-Object { $_.Name -eq 'System.Collections.IDictionary.Add' } | Select-Object -First 1
    $outer = ''
    $inner = ''
    try {
        $null = $mi.Invoke($ro, @('x', 1))
    } catch {
        $outer = $_.Exception.GetType().FullName
        if ($null -ne $_.Exception.InnerException) { $inner = $_.Exception.InnerException.GetType().FullName }
    }
    ($outer -eq 'System.Management.Automation.MethodInvocationException') -and
        ($inner -eq 'System.NotSupportedException') -and (-not $ro.ContainsKey('x')) -and ($ro.Count -eq 1)
}

Add-Check 'generic_icollection_isreadonly_via_reflection_true_bool' {
    $ro = $roType::new((New-TestDict))
    $ic = $ro.GetType().GetInterface('System.Collections.Generic.ICollection`1')
    $val = $ic.GetProperty('IsReadOnly').GetValue($ro)
    $val -eq $true
}

Add-Check 'ctor_null_backing_throws_argumentnullexception_inner_chain_bool' {
    $tn = Invoke-CatchTypeNames { $roType::new($null) }
    ($tn -contains 'System.Management.Automation.MethodInvocationException') -and ($tn -contains 'System.ArgumentNullException')
}

Add-Check 'foreach_at_array_and_pipeline_treat_dictionary_wrappers_as_single_scalar_bool' {
    $d = New-TestDict
    $d['b'] = 20
    $ro = $roType::new($d)
    $cnt = 0
    $firstType = ''
    foreach ($item in $ro) {
        $cnt++
        if ($cnt -eq 1) { $firstType = $item.GetType().FullName }
    }
    $dCnt = 0
    foreach ($item in $d) { $dCnt++ }
    ($cnt -eq 1) -and ($dCnt -eq 1) -and $firstType.StartsWith('System.Collections.ObjectModel.ReadOnlyDictionary') -and
        (@($ro).Count -eq 1) -and (($ro | Measure-Object).Count -eq 1)
}

Add-Check 'getenumerator_in_foreach_yields_keyvaluepair_entries_bool' {
    $d = New-TestDict
    $d['b'] = 20
    $ro = $roType::new($d)
    $pairs = @()
    $typesOk = $true
    foreach ($kv in $ro.GetEnumerator()) {
        if ($kv.GetType().Name -ne 'KeyValuePair`2') { $typesOk = $false }
        $pairs += ($kv.Key + '=' + $kv.Value)
    }
    $typesOk -and ($pairs -join ',') -eq 'a=10,b=20'
}

Add-Check 'getenumerator_piped_and_keys_foreach_enumerate_elements_bool' {
    $d = New-TestDict
    $d['b'] = 20
    $ro = $roType::new($d)
    $piped = ($ro.GetEnumerator() | ForEach-Object { $_.Key + ':' + $_.Value }) -join ','
    $ks = @()
    foreach ($k in $ro.Keys) { $ks += ($k + ':' + $k.GetType().Name) }
    ($piped -eq 'a:10,b:20') -and (($ks -join ',') -eq 'a:String,b:String')
}

Add-Check 'keys_values_collection_types_and_membership_methods_bool' {
    $d = New-TestDict
    $ro = $roType::new($d)
    $kt = $ro.Keys.GetType().FullName
    $vt = $ro.Values.GetType().FullName
    ($kt.Contains('+KeyCollection')) -and ($vt.Contains('+ValueCollection')) -and
        ($ro.Keys.Contains('a') -eq $true) -and ($ro.Keys -contains 'a') -and ($ro.Keys -notcontains 'zzz') -and
        ($ro.Values.Count -eq 1)
}

Add-Check 'case_sensitivity_preserved_and_null_string_converted_to_empty_in_backing_bool' {
    $dc = [System.Collections.Generic.Dictionary[string,int]]::new()
    $dc['Key'] = 1
    $roc = [System.Collections.ObjectModel.ReadOnlyDictionary[string,int]]::new($dc)
    $ds = [System.Collections.Generic.Dictionary[string,string]]::new()
    $ds['k'] = $null
    $ros = [System.Collections.ObjectModel.ReadOnlyDictionary[string,string]]::new($ds)
    ($roc.ContainsKey('Key') -eq $true) -and ($roc.ContainsKey('key') -eq $false) -and
        ($null -ne $ds['k']) -and ($ds['k'] -eq '') -and ($ds['k'].Length -eq 0) -and
        ($ros['k'] -eq '') -and ($ros.ContainsKey('k') -eq $true)
}

Add-Check 'multiple_wrappers_over_same_backing_all_reflect_live_updates_bool' {
    $d = New-TestDict
    $r1 = $roType::new($d)
    $r2 = $roType::new($d)
    $d['a'] = 42
    $d['extra'] = 7
    ($r1['a'] -eq 42) -and ($r2['a'] -eq 42) -and ($r1.Count -eq 2) -and ($r2.Count -eq 2) -and
        ($r1['extra'] -eq 7) -and ($r2.ContainsKey('extra'))
}

if ($script:order.Count -ne 10) { throw ('Expected 10 checks, got ' + $script:order.Count) }
foreach ($k in $script:order) {
    $v = if ($script:checks[$k]) { 'true' } else { 'false' }
    Write-Output ($k + '=' + $v)
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
reflection_mutating_methods_nonpublic_while_containskey_public_bool=true
reflection_invoke_explicit_add_unwraps_inner_notsupportedexception_bool=true
generic_icollection_isreadonly_via_reflection_true_bool=true
ctor_null_backing_throws_argumentnullexception_inner_chain_bool=true
foreach_at_array_and_pipeline_treat_dictionary_wrappers_as_single_scalar_bool=true
getenumerator_in_foreach_yields_keyvaluepair_entries_bool=true
getenumerator_piped_and_keys_foreach_enumerate_elements_bool=true
keys_values_collection_types_and_membership_methods_bool=true
case_sensitivity_preserved_and_null_string_converted_to_empty_in_backing_bool=true
multiple_wrappers_over_same_backing_all_reflect_live_updates_bool=true
```

前三条揭示 `MethodException` 背后的真实 .NET 实现：
- `reflection_mutating_methods_nonpublic_while_containskey_public_bool=true` 反射枚举证明公开方法里有 `ContainsKey` 但没有 `Add`/`Clear`，而 `'System.Collections.IDictionary.Add'` 与 `'...Clear'` 是恰好各 1 个的 「IsPublic=False」 非公共显式实现方法——这正是 PowerShell 方法绑定器报 `MethodException` 的根因。
- `reflection_invoke_explicit_add_unwraps_inner_notsupportedexception_bool=true` 直接调用反射 `MethodInfo.Invoke` 绕过 PS 绑定器，捕获外层 `MethodInvocationException` 且 `InnerException` 精确为 **`System.NotSupportedException`**，同时数据未被修改。
- `generic_icollection_isreadonly_via_reflection_true_bool=true` 通过泛型 `ICollection<T>` 接口反射读取 `IsReadOnly` 属性值确认返回 `True`。

第四到第七条验证构造边界与 PowerShell 枚举语义：`ctor_null_backing_throws_argumentnullexception_inner_chain_bool=true` 验证传 `$null` 构造器沿内部异常链同时包含 `MethodInvocationException` 与 `ArgumentNullException`；`foreach_at_array_and_pipeline_treat_dictionary_wrappers_as_single_scalar_bool=true` 实测 `foreach ($x in $ro)`、普通字典 `$d` 的 `foreach`、`@($ro).Count` 和 `$ro | Measure-Object` 都把字典当成 **1 个**元素处理；`getenumerator_in_foreach_yields_keyvaluepair_entries_bool=true` 确认 `foreach ($kv in $ro.GetEnumerator())` 每次迭代拿到 `KeyValuePair<K,V>` 并按顺序得到 `'a=10,b=20'`；`getenumerator_piped_and_keys_foreach_enumerate_elements_bool=true` 确认 `$ro.GetEnumerator() | ForEach-Object` 管道正确逐对展开，而 `foreach ($k in $ro.Keys)` 逐项给出类型为 `String` 的键。

最后三条覆盖嵌套键值集合、大小写与 null 转换归属、多包装器共享：`keys_values_collection_types_and_membership_methods_bool=true` 确认 `Keys`/`Values` 类型分别含 `+KeyCollection`、`+ValueCollection` 且 `Contains` 与 `-contains` 成员判断正常；`case_sensitivity_preserved_and_null_string_converted_to_empty_in_backing_bool=true` 证明键大小写比较跟随底层字典（区分大小写），而 `$null` 写入 `Dictionary[string,string]` 在**底层字典里**就已变成空字符串 `''`，包装器如实反映；`multiple_wrappers_over_same_backing_all_reflect_live_updates_bool=true` 验证两个独立只读包装器包同一底层字典时能看到完全一致的实时更新。

## 注意事项与适用边界

- `ReadOnlyDictionary` 只保证「不能通过这个包装器修改键集合或替换值引用」，它**既不是并发安全集合**（底层 `Dictionary` 本身非线程安全），**也不是不可变快照**——底层字典被其他线程或代码并发写入时，遍历包装器仍可能抛集合已修改异常或读到不一致状态；多线程共享场景应改用 `ConcurrentDictionary` 并在读取时先做快照。
- 在 Windows PowerShell 5.1 中该包装器的写方法抛 `MethodException` 是因为 PowerShell 方法适配器不绑定非公共显式接口实现；不同 PowerShell 大版本（如 PowerShell 7 基于新版 .NET）的方法适配行为可能不同，跨版本脚本做「写应失败」断言时不要写死单一异常类型名。
- 泛型类型参数里的值类型如果是可变引用类型（例如 `Dictionary[string, ArrayList]` 或值是 `PSCustomObject`），只读包装器不会深拷贝也不会把值本身变只读——调用方依然可以通过 `$ro["k"].Add(...)` 修改值对象内部的内容。
- 在 PowerShell 5.1 的 `try/catch` 中通过 `MethodInfo.Invoke` 调用抛错方法时，实测 `$_` 异常记录里的 `$_.Exception` 类型为 `MethodInvocationException`，真正的 `System.NotSupportedException` 位于它的 `.InnerException` 上（沿 `.InnerException` 链逐层读取类型最稳妥）；业务代码里一般没必要用反射去调写方法自找异常，本节仅用于理解 PS 报错与 .NET 契约的差异。
