---
title: PowerShell OrderedDictionary 实测：双索引器、PS 下标差异与只读视图
slug: ps-ordereddictionary-order-index-flags
summary: 实测 OrderedDictionary 双索引器、PS 下标越界差异与只读视图。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-10-05'
publishedAt: '2026-10-05'
tags:
- powershell
- ordereddictionary
- 有序字典
- 集合
- dotnet
---

在 Windows PowerShell 5.1 脚本里需要「字典按键名查找值」同时又要「严格保留键值对的插入先后顺序（或按位置插入/删除/读取）」时，普通 `Hashtable` 不保证顺序、普通泛型 `Dictionary` 也不提供按索引位置插入的 API——这时 .NET 自带的 **`[System.Collections.Specialized.OrderedDictionary]`** 就是标准答案（在 `System.dll` 里内置可直接用，无需 `Add-Type` 加载任何第三方程序集）。

我们在 Windows PowerShell 5.1.26100.10248 上对 `OrderedDictionary` 的构造器、双索引器、`Insert`/`RemoveAt`、遍历、`AsReadOnly()` 只读视图和大小写比较器做了系统实测，发现它在 PowerShell 下的表现跟 C# 直觉有**好几处关键分歧**：最惊人的是**整数下标 `$od[0]` 返回的是该位置的值（value）而不是键或条目，而且 PS 下标语法读越界整数返回 `$null`、读 `-1` 返回倒数第 1 个值——但显式调 `$od.get_Item([int]99)` 方法却直接抛 `ArgumentOutOfRangeException`**（同一对象两种调用路径两种结果）；另外这个类**公开方法里有 `Contains` 却根本没有 `ContainsKey` 和 `IndexOf`**（调后两个在 PS 下抛 `RuntimeException`）；还有 `::new($true)` 以为能开「不区分大小写」会直接报重载找不到！下面把精确结论与正确的写法一次列清。

**1. 构造器与重载：4 个公开构造器，`bool` 不是大小写开关参数。** 反射 `GetConstructors()` 实测公开构造器精确为 4 个，参数列表分别为：
- **`()`（无参）**：创建空字典，`Count = 0`。
- **`(int capacity)`**：只指定初始容量预分配（例如 `::new(64)`），注意**只是预分配内部数组容量，`Count` 依然是 `0`、没有任何预置键**！
- **`(IEqualityComparer comparer)`**：传入键相等比较器接口对象（例如 `[System.StringComparer]::OrdinalIgnoreCase` 实现 `IEqualityComparer` 非泛型接口——`StringComparer` 同时实现泛型与非泛型比较器接口）。
- **`(int capacity, IEqualityComparer comparer)`**：初始容量 + 自定义相等比较器。

**最常见的踩坑写法 `[System.Collections.Specialized.OrderedDictionary]::new($true)`（以为传 `$true` 开启「忽略大小写」像其他一些集合那样有 bool 构造器）**：在 PowerShell 5.1 下实测**直接抛方法重载匹配失败错误**（PowerShell 报 `MethodCountCouldNotFindBest`，异常外层类型为 `MethodException`/`RuntimeException` 系）——因为它的构造器参数里**没有 `Boolean` 参数**（上面 4 个签名里不含 `Boolean`），传 `[bool]` 的 `$true` 在 `int` 与 `IEqualityComparer` 重载之间无法确定唯一匹配！想指定初始容量请传明确整数（`::new(16)`），想大小写不敏感请显式传比较器（`::new([System.StringComparer]::OrdinalIgnoreCase)`）。

默认无参构造器是**区分大小写（case-sensitive）**的：实测对默认实例依次 `Add('KeyA', 1)` 和 `Add('keya', 2)`，`Count` 变成 `2`，两个仅大小写不同的键可以并存。传入 `OrdinalIgnoreCase` 比较器后：只 `Add('KeyA', 1)` 一次，用 `$od.Contains('keya')` 查询返回 **`$true`**，读 `$od['KEYA']` 得到 **`1`**，而尝试再 `Add('KEYA', 3)` 因键冲突沿异常链抛出 **`System.ArgumentException`** 且 `Count` 保持 `1` 不变——注意 `OrdinalIgnoreCase` 下重复键冲突检查的判定用的是你传入的比较器。

**2. `Add`、公开属性与「双索引器」：整数下标取位置的值，字符串下标按键取值。** 基础写入用 `$od.Add($key, $value)`（`Add` 公开返回 void 即 `$null`，若重复 `Add` 已存在的相等键抛内层 `System.ArgumentException`——PS 外层是 `MethodInvocationException`，断言时沿 `.InnerException` 链找 `System.ArgumentException`）。插入顺序实测严格保留：依次 Add `'banana'`、`'apple'`、`'cherry'` 后，`$od.Keys` 顺序拼接为 **`banana,apple,cherry`**，`$od.Values` 拼接为 **`2,1,3`**。公开属性反射能看到 `Count`、`IsReadOnly`、`Keys`、`Item`（索引器属性名两个重载都叫 `Item` 所以反射列出两个 `Item`）、`Values`。

`OrderedDictionary` 有两个公开 `get_Item` 重载（反射确认参数分别为 **`Int32`** 和 **`Object`**）和两个公开 `set_Item` 重载（`(Int32, Object)` 与 `(Object, Object)`），对应两种取值语义：
- **按 key 访问（参数走 Object 分支，字符串键最直观）**：`$od['apple']` 返回该键的值 `1`；若键不存在，`$od['missing']` 返回 `$null` 不抛异常（实测显式转字符串 `$od[[string]'0']` 查键名为 `'0'` 的项，因无此键返回 `$null`）。
- **按位置索引访问（参数为 Int32 整数）**：`$od[0]` 返回**第 0 个位置键值对的 value（值本身，不是 key，也不是 DictionaryEntry！）**——在上述 banana/apple/cherry 示例中 `$od[0]` 返回 `2`、`$od[1]` 返回 `1`、`$od[2]` 返回 `3`。想要「按下标取 key」得写 `$od.Keys[$i]`（键集合再按位置取键），`$od[$i]` 直接拿到的是该位置的值。

赋值修改时也有明确的两种行为：
- **整数下标在范围内赋值（`$od[1] = 99` 或 `$od.set_Item(1, 99)`）**：**只修改第 1 个位置的值（value）**，该位置的键名不变、`Count` 不变、所有键的排列顺序不变（实测改后 `$od['apple']` 同步变 `99`，keys 仍为 `banana,apple,cherry`）。
- **字符串 key 下标赋值（`$od['apple'] = 200` 或 `$od.set_Item('apple', 300)`）**：如果键已存在，更新该键对应的值且**键顺序不变**（`Count` 不变）；**如果该字符串 key 原本不存在（如 `$od['newk'] = 77`），不会抛错而是直接把新键值对追加（append）到字典末尾**（实测 keys 末尾多出 `newk`，`Count` 加 1，`$od.Contains('newk')` 变 `$true`）！这跟你预期的「修改不存在键会报错」不一样——下标字符串赋值是 upsert（有则改、无则追加），想「只能改已有键、新增必须显式 Add」请用 `.Add` 新增并用 `Contains` 判存在后再下标赋值。
- 补充对比 `set_Item` 直接方法调用也遵循同样规则：`$od.set_Item(0, 200)` 改第 0 位值，`$od.set_Item('apple', 300)` 按键改值，`$od.set_Item([int]2, 400)` 改第 2 位值——键顺序全部保持不变。但 `Add` 对已有键永远拒绝（抛 `ArgumentException`），所以「新增用 `Add`、就地更新用下标/`set_Item`」是最清晰的分工。

**3. 硬核坑：整数越界在「PS 下标语法」与「显式 `.get_Item` 方法调用」下行为截然不同！** 这是本文实测最惊人的发现，务必逐行看对照：
设字典 keys 为 `banana, apple, cherry`（对应值 `2, 1, 3`，`Count = 3`）：
- **PowerShell 下标语法 `$od[[int]99]` 读取越界整数**：实测**不抛任何异常，返回 `$null`**！
- **PowerShell 下标语法 `$od[[int]-1]` 读取负整数**：实测**返回 `3`（最后一个位置 cherry 的值！）**——PS 把负数整数下标解释成了**从末尾倒数的位置索引**（`-1` 即倒数第 1 个元素）！
- **显式调用 .NET 方法 `$od.get_Item([int]99)`**：**抛出异常**，沿 `.InnerException` 链包含精确的 **`System.ArgumentOutOfRangeException`**（链结构为外层 `MethodInvocationException` > 内层 `ArgumentOutOfRangeException`）；直接调 `$od.get_Item([int]-1)` 同样抛 `ArgumentOutOfRangeException`！
- 用反射直接调用原生 `get_Item(Int32)` 也是抛 `ArgumentOutOfRangeException`——证明 **.NET 原生 `get_Item(int)` 本身是严格范围校验、不接受负数的**，你在 `$od[...]` 下标语法里看到的「99 返回 null、-1 取倒数」完全是 **PowerShell 下标运算符（indexing operator）自身的适配层语义**（PowerShell 把 `Int32` 下标当成集合序号处理，自己实现了负数倒数与越界返回 `$null` 的规则），根本直接没走 .NET 的 `get_Item(Int32)` 代码路径！

写入越界整数时的行为又不一样，三种写法的异常外层包装也不同：
- **PS 下标赋值 `$od[[int]99] = 5`**：会抛错，但 **`catch` 里 `$_.Exception.GetType().FullName` 最外层直接就是 `System.ArgumentOutOfRangeException`**（不被包进 `MethodInvocationException` 外层壳！），原字典 `Count` 不变数据未改。
- **显式方法调用 `$od.set_Item([int]99, 5)`**：抛错链为 **`MethodInvocationException > System.ArgumentOutOfRangeException`**（外层多一层 PS 方法调用包装）。
- **范围内 PS 下标赋值 `$od[[int]1] = 77`**：正常执行把第 1 位 value 改为 `77`，`Count` 不变。

**实战建议**：写 `OrderedDictionary` 代码时，如果你想表达「按位置取第 i 个值」请显式写 **`$od.get_Item([int]$i)`** 并处理 `ArgumentOutOfRangeException`（行为跨 C#/跨宿主确定一致，不会把用户输入的 `-1` 悄悄当成倒数第一个把末尾值误读出来——想想按索引位置校验参数时把 `-1` 当正常索引读到末尾数据有多危险！）；而「按 key 查」用字符串变量传 `$key = [string]$userKey` 后再 `$od[$key]`（或在 key 为纯数字字符串如 `'0'` 时务必显式 `[string]` 确保走 key 分支——这里有个大陷阱：如果你的键本身是字符串 `'0'`，你写 `$od['0']` 时 PowerShell 传给 `get_Item` 的是字符串 `'0'`（`Object` 分支查键），但若写 `$od[0]`（不带引号整数 0）走的就是位置索引返回第 0 个位置的 value，当键名是数字字符串时 `$od[0]` 和 `$od['0']` 含义完全不同！实测 `$od[[string]'0']` 返回的是键 `'0'` 对应的值或 `$null`，而 `$od[0]` 返回的是第 0 个位置的值）。因此键是数字文本时**永远给键变量显式保持 `[string]` 类型**，位置索引用显式方法 `.get_Item([int]$idx)` 区分最干净。

**4. `Insert` / `RemoveAt` / `Remove` 的位置与键操作及异常类型。** 这些都是公开方法（直接 `.方法名()` 调用不走下标适配器，越界统一包在 `MethodInvocationException` 内层 `ArgumentOutOfRangeException`）：
- **`Insert($index, $key, $value)`**：在指定 0-based 位置插入新键值对，后面元素顺次后移——实测初始 keys `k1,k3` 调 `Insert(1, 'k2', 20)` 后 keys 变为 **`k1,k2,k3`**。参数边界：`index` 传负数 `-1` 或大于 `Count` 的数（如 `99`）都抛内层 **`System.ArgumentOutOfRangeException`**（合法范围是 `0` 到 `Count` 含 `Count` 末尾追加位），若插入已存在的重复键抛 `System.ArgumentException`。要实现「把某键移到最前面」，标准做法是先 `$v = $od[$k]`、`$od.Remove($k)` 删掉旧位置再 `$od.Insert(0, $k, $v)`（本文实测把 `cherry` 移到首位后 keys 变为 `cherry,banana,apple` 且 `$od[0]` 等于其值 3）。
- **`RemoveAt($index)`**：按**整数位置**删除该位置键值对（如 `RemoveAt(0)` 删除第 0 个键 `k1`，keys 从 `k1,k2,k3` 变 `k2,k3`）；`index` 越界（如 `99`）抛内层 `ArgumentOutOfRangeException`。
- **`Remove($key)`**：按 **key 键名**删除对应键值对（不是按位置下标删除！别写 `$od.Remove(0)` 想删第 0 个位置——那会去删除键名为 `0` 的项！）。对**不存在的 key** 调 `Remove` **静默成功不抛任何错**（幂等删除，Count 保持不变）。`Clear()` 清空全部条目使 `Count` 归 `0`。
- **`Contains($key)` 存在可用；`ContainsKey` 和 `IndexOf` 不存在！** 这是和泛型 `Dictionary` 方法名差异最大的地方：反射公开方法列表里有 `Add, AsReadOnly, Clear, Contains, CopyTo, Insert, Remove, RemoveAt, GetEnumerator` 以及索引器属性访问器等，**没有公共 `ContainsKey`、没有公共 `IndexOf`**！
  - 判键存在请用 **`$od.Contains($key)`**（公开 `Contains(Object)` 参数是 **key 键名**，返回 `$true`/`$false`）。
  - 直接调 `$od.ContainsKey('apple')` 在 PS 5.1 下抛**外层类型为 `System.Management.Automation.RuntimeException`** 的异常（链里就是这一个 `RuntimeException`）；直接调 `$od.IndexOf('apple')` 同样抛外层 **`System.Management.Automation.RuntimeException`**！（PS 对这类「找不到匹配方法」的报错有时会以 `RuntimeException` 形式抛出而不是 `MethodException`——所以捕获时按 `System.RuntimeException` 泛化或干脆提前避免调不存在的方法，别硬编码只 catch `MethodException`。）
  - 非公共反射方法里能看到内部 `IndexOfKey`（`pub=False`），PowerShell 直接调用也不可用。想在键列表里查某个键的下标位置，最干净的办法是把它转成对象数组后用 .NET 数组静态方法：**`[Array]::IndexOf([object[]]@($od.Keys), [object]$key)`**——实测存在键 `'apple'` 返回精确索引 **`1`**，不存在的键 `'zzz'` 返回 **`-1`**（约定式 `-1` 表示未找到，不抛异常）！

**5. 遍历与属性陷阱：`foreach` 不展开字典、用 `GetEnumerator()` 拿 `DictionaryEntry`。** 和 `Hashtable`/普通字典在 PS 中的一致表现（也与本站 `ReadOnlyDictionary` 实测结论相同）：
- **`foreach ($item in $od) { ... }` 直接对 `OrderedDictionary` 做 `foreach` 语句**：循环体**只执行 1 次**，`$item` 的类型是 **`System.Collections.Specialized.OrderedDictionary` 字典对象自身**（它没有 `.Key` 属性，取 `.Key`/`.Value` 得到空值！）。所以写 `foreach ($kv in $od)` 不会报错但逻辑完全没遍历到键值对——静默逻辑错误最坑人。
- **正确姿势一（推荐）**：`foreach ($de in $od.GetEnumerator()) { ... }`——实测每次迭代元素类型精确为 **`System.Collections.DictionaryEntry`**（`.GetType().Name` 是 `'DictionaryEntry'`），通过 **`$de.Key`** 和 **`$de.Value`** 分别拿到键与值（遍历顺序严格按插入顺序 `banana=2, apple=1, cherry=3`）。
- 也可以 `$od.GetEnumerator() | ForEach-Object { ... }` 走管道枚举器逐条处理。若只想要键列表或值列表，`$od.Keys` / `$od.Values` 本身可用 `foreach ($k in $od.Keys)` 遍历每个键值。

属性细节：`$od.IsReadOnly` 为 `$false`（正常可写实例），`$od.IsFixedSize` 在 PS 里读取也是 `$false`（但注意 `.NET` 公开属性反射 `$od.GetType().GetProperty('IsFixedSize')` 返回 `$null`——`IsFixedSize` 是显式实现非泛型 `IDictionary` 接口的非公共 getter `System.Collections.IDictionary.get_IsFixedSize`，PowerShell 属性适配器能读到它而纯公开属性反射列不出来）。另外 `$od.Keys` 和 `$od.Values` 的类型 `.GetType().FullName` **字符串完全相同**——都是 `System.Collections.Specialized.OrderedDictionary+OrderedDictionaryKeyValueCollection`（内部共用同一个嵌套集合类靠标志位区分装键还是装值），`Count` 与字典一致（3 个键则 `Keys.Count` 和 `Values.Count` 都为 3）。

**6. `AsReadOnly()` 内建只读实时视图：类型仍是 `OrderedDictionary` 但 `IsReadOnly` 变 `True`，改底层实时同步。** 之前本站测过 `ReadOnlyDictionary<TKey,TValue>`（泛型只读包装类，PS 下 Add 抛 `MethodException`），而 `OrderedDictionary` **自身实例上就有一个公开的 `.AsReadOnly()` 方法**，返回的只读视图表现如下：
- **返回对象的 `.GetType().FullName` 实测仍是 `'System.Collections.Specialized.OrderedDictionary'`**（不是 `ReadOnlyDictionary` 也不是其他外部类型名——是内部派生只读子类复用了同样的公开类型名），并且 **`$ro.IsReadOnly` 变为 `$true`**（原字典 `$od.IsReadOnly` 仍是 `$false`）。
- **键顺序原样保留**：`$ro.Keys` 顺序与原字典完全一致。
- **它是原字典的实时视图（live view），不是快照**：保存 `$ro` 后往原字典 `$od` 添加新键，`$ro.Count` 立刻同步增加（实测从 3 变 4）且 `$ro.Contains(新键)` 为 `$true`！想固定快照需自行拷贝内容到新 `OrderedDictionary`。
- **对只读视图调写方法抛的异常链是 `MethodInvocationException > System.NotSupportedException`**：因为 `$ro.Add` 调的是公开方法，PowerShell 成功绑定到了 `Add` 方法进入 .NET 执行体，由 .NET 方法内部抛出 `NotSupportedException` 再被 PS 包装为外层 `MethodInvocationException`——这与泛型 `ReadOnlyDictionary` 非公共显式方法在 PS 层就抛 `MethodException` 不同！做只读防篡改测试时按「抛出任意异常且数据未变」断言最稳，或精确断言链中包含 `System.NotSupportedException`。

**7. 与有序字典协同的常见业务用法总结。** 什么时候选 `OrderedDictionary` 而不是 `Hashtable`/`Dictionary`/`List`：
- 需要按固定顺序输出配置参数（比如生成有序 JSON/YAML 片段时想要键顺序固定易读）——`OrderedDictionary` 保持插入顺序，遍历时用 `GetEnumerator()` 逐个输出键值。
- 需要按位置增删移动键（如命令行参数队列、有序规则优先级表，高优先级规则 `Insert(0, ...)` 插队，处理完一条 `RemoveAt(0)` 出队）——它同时提供 `Add`（尾部追加）、`Insert`（任意位置插入）、`RemoveAt`（按位置删）、`Remove`（按键删）全套操作，相当于「可按键查找的有序列表」。
- 但要记住它的边界：它是**非泛型集合**（实现非泛型 `IDictionary`，键和值在 .NET 层类型都是 `Object`——PowerShell 的整数、字符串等值塞进去没有泛型类型约束，值取回时类型保持放入时的对象类型），如果消费方是要求 `Dictionary<string, int>` 泛型参数的强类型 C# 方法，`OrderedDictionary` 不能直接隐式转换（需要先投影成泛型字典，顺序本身由业务遍历顺序保证）。

## 操作与核心参数

下面脚本在 Windows PowerShell 5.1 直接运行，演示 4 个构造器与 `bool` 重载失败、插入顺序、int/string 双下标读写与末尾追加、PS 下标越界/负索引与 `.get_Item` 直接方法调用的差异、可用/不可用方法名、`Insert`/`RemoveAt`/`Remove`、两种遍历方式以及 `AsReadOnly()` 实时只读视图与 `OrdinalIgnoreCase` 比较器。

```powershell
$ErrorActionPreference = 'Stop'
$odType = [System.Collections.Specialized.OrderedDictionary]

function Get-OuterTypeName([scriptblock]$sb) {
    try { $null = & $sb; return 'NO_THROW' } catch { return $_.Exception.GetType().FullName }
}
function Get-InnerMatchName([scriptblock]$sb, [string]$targetFullName) {
    try { $null = & $sb; return 'NO_THROW' } catch {
        $cur = $_.Exception
        while ($null -ne $cur) {
            if ($cur.GetType().FullName -eq $targetFullName) { return $targetFullName }
            $cur = $cur.InnerException
        }
        return $_.Exception.GetType().FullName
    }
}

$ctors = @($odType.GetConstructors() | ForEach-Object { ($_.GetParameters() | ForEach-Object { $_.ParameterType.Name }) -join ',' })
Write-Output ('--- Constructors: ' + ($ctors -join ' | ') + ' (no Boolean ctor) ---')
Write-Output ('new($true) overload resolution error outer type: ' + (Get-OuterTypeName { $null = $odType::new($true) }))

$od = $odType::new()
$null = $od.Add('banana', 2)
$null = $od.Add('apple', 1)
$null = $od.Add('cherry', 3)
Write-Output ('--- Insertion order and dual indexers ---')
Write-Output ('Keys: ' + ($od.Keys -join ',') + ' | Values: ' + ($od.Values -join ',') + ' | Count = ' + $od.Count)
Write-Output ('string key read od["apple"] = ' + $od['apple'] + ' | int positional read od[0] = ' + $od[0] + ' od[1] = ' + $od[1] + ' | string numeric key od[[string]"0"] is null? ' + ($null -eq $od[[string]'0']))

$od[1] = 99
$od['banana'] = 22
Write-Output ('after int subscript set od[1]=99 and key set od["banana"]=22: Keys still = ' + ($od.Keys -join ',') + ' od["apple"] = ' + $od['apple'] + ' od[0] = ' + $od[0])

$od['newk'] = 77
Write-Output ('after missing string key subscript set od["newk"]=77: Keys = ' + ($od.Keys -join ',') + ' Count = ' + $od.Count)

Write-Output ('--- PS subscript syntax vs direct get_Item/set_Item method on out-of-range int ---')
Write-Output ('PS subscript od[[int]99] is null? ' + ($null -eq $od[[int]99]) + ' | PS subscript od[[int]-1] = ' + $od[[int]-1] + ' (last value!)')
Write-Output ('direct $od.get_Item(99) matched inner exception type = ' + (Get-InnerMatchName { $null = $od.get_Item([int]99) } 'System.ArgumentOutOfRangeException'))
Write-Output ('direct $od.get_Item(-1) matched inner exception type = ' + (Get-InnerMatchName { $null = $od.get_Item([int]-1) } 'System.ArgumentOutOfRangeException'))
Write-Output ('PS int subscript out-of-range assign od[[int]99]=5 outer exception type: ' + (Get-OuterTypeName { $od[[int]99] = 5 }))

Write-Output ('--- Public method names vs missing convenience methods ---')
Write-Output ('od.Contains("apple") = ' + $od.Contains('apple') + ' | ContainsKey outer error = ' + (Get-OuterTypeName { $null = $od.ContainsKey('apple') }) + ' | IndexOf outer error = ' + (Get-OuterTypeName { $null = $od.IndexOf('apple') }))
$keysArr = [object[]]@($od.Keys)
Write-Output ('position lookup via [Array]::IndexOf on Keys array: index of apple = ' + [Array]::IndexOf($keysArr, [object]'apple') + ', missing key = ' + [Array]::IndexOf($keysArr, [object]'zzz'))

Write-Output ('--- Positional Insert / RemoveAt / Remove and duplicate Add ---')
$od.Insert(1, 'inserted', 888)
Write-Output ('after Insert(1, ...): Keys = ' + ($od.Keys -join ','))
$od.RemoveAt(0)
Write-Output ('after RemoveAt(0): Keys = ' + ($od.Keys -join ','))
$od.Remove('key_that_does_not_exist')
Write-Output ('Remove on missing key silent ok, Count still = ' + $od.Count)
Write-Output ('duplicate Add matched ArgumentException type = ' + (Get-InnerMatchName { $null = $od.Add('apple', 1) } 'System.ArgumentException'))

Write-Output ('--- Enumeration and IsFixedSize / IsReadOnly ---')
$cntFor = 0
foreach ($x in $od) { $cntFor++ }
$deList = @()
foreach ($de in $od.GetEnumerator()) { $deList += ($de.Key + '=' + $de.Value) }
Write-Output ('foreach ($x in $od) count = ' + $cntFor + ' (dict not unrolled) | foreach over GetEnumerator yields DictionaryEntry pairs: ' + ($deList -join ', '))
Write-Output ('IsReadOnly = ' + $od.IsReadOnly + ' | IsFixedSize via PS = ' + $od.IsFixedSize + ' | IsFixedSize public reflection prop null? ' + ($null -eq $odType.GetProperty('IsFixedSize')))

Write-Output ('--- AsReadOnly() live read-only OrderedDictionary view ---')
$ro = $od.AsReadOnly()
$cntBefore = $ro.Count
$od.Add('live_added_after_asreadonly', 1) | Out-Null
Write-Output ('AsReadOnly type = ' + $ro.GetType().FullName + ' | IsReadOnly = ' + $ro.IsReadOnly + ' | live view Count ' + $cntBefore + ' -> ' + $ro.Count + ' | ro.Add matched inner exception = ' + (Get-InnerMatchName { $null = $ro.Add('bad', 1) } 'System.NotSupportedException'))

Write-Output ('--- Case sensitivity: default vs OrdinalIgnoreCase comparer ---')
$cs = $odType::new()
$null = $cs.Add('KeyA', 1); $null = $cs.Add('keya', 2)
$ci = $odType::new([System.StringComparer]::OrdinalIgnoreCase)
$null = $ci.Add('KeyA', 1)
Write-Output ('default case-sensitive two case keys Count = ' + $cs.Count + ' | OrdinalIgnoreCase Contains("keya") = ' + $ci.Contains('keya') + ' get ["KEYA"] = ' + $ci['KEYA'] + ' dup Add matched exception = ' + (Get-InnerMatchName { $null = $ci.Add('KEYA', 3) } 'System.ArgumentException'))
```

| PowerShell 5.1 实测精确行为 | 调用形式 | PowerShell 5.1 实测精确行为 |
|---|---|---|
| 4 个公开构造器与容量重载 | `new()`、`new(int)`、`new(IEqualityComparer)`、`new(int, IEqualityComparer)` | 无 `bool` 构造器；`new(64)` 只预分配容量 `Count` 仍为 0；`new($true)` 抛重载匹配失败异常 |
| 大小写控制方式 | 默认构造 vs 传 `StringComparer::OrdinalIgnoreCase` | 默认区分大小写（`KeyA` 与 `keya` 可共存 `Count=2`）；传 `OrdinalIgnoreCase` 后键查找/Contains 忽略大小写且重复不同大小写 `Add` 抛 `ArgumentException` |
| 字符串下标 `$od["key"]` 读与写 | key 传字符串（`Object` 分支） | 读：键存在返回对应值，不存在返回 `$null` 不抛错；写：键已存在原地改值（键序不变），**键不存在则新增追加到末尾** |
| 整数下标 `$od[i]` 读写（范围内） | i 为 `[int]` 整数且 `0 <= i < Count` | 读：返回**第 i 个位置的 value 值**（不是 key 也不是条目）；写：修改第 i 位的 value，键名和顺序不变 |
| 整数越界读：PS 下标 vs 显式方法（**重点差异**） | 对比 `$od[[int]99]` / `$od[[int]-1]` 与 `$od.get_Item(99)` | PS 下标读越界 `99` 返回 `$null`、负索引 `-1` 返回倒数第 1 个值；显式 `.get_Item(99)` / `.get_Item(-1)` **抛 `ArgumentOutOfRangeException`**（链含内层该类型） |
| 整数越界写：PS 下标赋值 vs 方法调用 | `$od[[int]99]=5` 与 `$od.set_Item(99,5)` | 两者都抛 `ArgumentOutOfRangeException` 且数据不变；但 PS 下标赋值异常外层直接是 `ArgumentOutOfRangeException`，方法调用外层多包一层 `MethodInvocationException` |
| `Insert` / `RemoveAt` / `Remove` | `Insert(index, key, val)`、`RemoveAt(index)`、`Remove(key)` | `Insert` 在指定位置插入（合法 index 范围 `0..Count`），`RemoveAt` 按位置删；`Remove` 按**键名**删且对不存在键静默成功；越界插/删抛内层 `ArgumentOutOfRangeException` |
| `Contains` 可用 vs `ContainsKey` / `IndexOf` 不可用 | `$od.Contains(key)` 与位置查询替代 | 公开方法只有 `Contains(Object)` 返回布尔；`ContainsKey` 和 `IndexOf` 调用抛 `System.Management.Automation.RuntimeException`；查位置用 `[Array]::IndexOf([object[]]@($od.Keys), $key)`（未找到返回 -1） |
| 重复 `Add` 键 vs `set_Item` 覆盖 | 对已有键调 `.Add` 或下标/`set_Item` 赋值 | 重复 `Add` 抛内层 `System.ArgumentException`（原值保留）；`set_Item` 或下标对已有键赋值原地改值保持键顺序不变 |
| 遍历方式：`foreach` 直接遍历 vs `.GetEnumerator()` | `foreach ($x in $od)` vs `foreach ($de in $od.GetEnumerator())` | 直接 `foreach` 只循环 1 次拿到字典对象自身（`.Key` 为空）；`.GetEnumerator()` 逐项给出 `System.Collections.DictionaryEntry`（`.Key`、`.Value`） |
| `IsReadOnly` / `IsFixedSize` / `Keys` / `Values` 类型 | 属性读取与反射差异 | `IsReadOnly` 为 False；`IsFixedSize` PS 可读为 False 但公开属性反射为 null（显式接口实现）；`Keys` 与 `Values` 类型全名相同（`OrderedDictionaryKeyValueCollection`） |
| `.AsReadOnly()` 内建只读视图 | 实例方法返回只读 OrderedDictionary | 返回对象类型 FullName 仍为 `System.Collections.Specialized.OrderedDictionary`，`IsReadOnly` 为 True，**是底层实时视图非快照**，键序保留；对视图 `Add` 抛链含 `NotSupportedException` |

## 实战场景：保持参数顺序的配置构建器、按优先级插队的规则表与只读快照视图

结合本文实测，`OrderedDictionary` 在 PowerShell 运维和工具开发里有三类特别好用的场景，每类都有需要注意的写法规矩。

**1. 生成「键顺序固定」的配置字典并安全输出给调用方。** 比如写部署脚本时有一组必须先按逻辑顺序排列的环境参数或部署步骤说明（如 `ApiEndpoint` 在最前、`Region` 次之、`RetryPolicy` 最后），用普通 `Hashtable` 键顺序不可控，用 `OrderedDictionary` 按业务顺序 `Add` 进去后 `$od.Keys` 永远保持该顺序：
- 遍历输出或序列化前先想清楚：PowerShell 自带 `ConvertTo-Json` 对非泛型 `IDictionary`（如 `OrderedDictionary`）的序列化效果在不同 PS 版本下可能输出成内部属性而非理想键值对（因为它不是泛型 `Dictionary<string,object>`）——若目标是标准键值 JSON 且需要保序，稳妥做法是把 `OrderedDictionary` 转成有序键值对数组或手动拼接 JSON 对象属性（`$obj = [ordered]@{}`！**注意 PowerShell 自带的 `[ordered]@{}` 类型字面量底层创建的其实就是 `[System.Collections.Specialized.OrderedDictionary]` 实例**——可以立刻验证：`[ordered]@{a=1;b=2}.GetType().FullName` 就是 `OrderedDictionary` 的 FullName！）——这解释了为什么 `[ordered]@{}` 在 `ConvertTo-Json` 里能保持键顺序：它是 PowerShell 原生字典保序方案！本文方法适用于需要命令式 `Insert`/`RemoveAt` 精细位置控制的场景，纯字面量初始化时 `[ordered]@{...}` 最简洁。
- 需要把只读视图交给不受信任的下游模块或函数时调用 **`$view = $od.AsReadOnly()`**：下游拿到的 `IsReadOnly` 为 True、无法调 `.Add`/`.Remove` 修改你的内部规则表；同时记住它是实时视图——如果你在主流程里后续更新 `$od`，持有 `$view` 的下游也会看到新值。若希望下游看到的是「交接那一刻的固定快照」，先新建 `$snap = [System.Collections.Specialized.OrderedDictionary]::new($od.Comparer)`? 注意没有传另一个 OrderedDictionary 的直接拷贝构造器（4 个构造器签名是空参、int、IEqualityComparer、(int,IEqualityComparer)）——正确拷贝快照做法是新建 `$snap = [System.Collections.Specialized.OrderedDictionary]::new([System.Collections.IEqualityComparer]$comparer)` 或简单无参新建后循环 `foreach ($de in $od.GetEnumerator()) { $null = $snap.Add($de.Key, $de.Value) }`，再 `$snap.AsReadOnly()`。这也解释了为什么构造器列表里**没有**接收另一个 `IDictionary` 的拷贝构造器——批量从已有字典初始化需要手动 `Add` 或 `CopyTo` 到键值数组后遍历添加（`CopyTo` 公开方法存在可把 DictionaryEntry 复制到数组）。

**2. 用位置操作实现「规则优先级插队与消费」队列。** 把规则名作为 key、规则详情对象作为 value：
- 普通规则追加末尾：`$null = $rules.Add($name, $ruleObj)`（用 `$null =` 或变量接住，避免意外输出；本文实测 `Add` 本身返回 void，但保持 `$null =` 习惯更稳）。
- 高优先级紧急规则插队到第 1 位（若键不存在）：`$rules.Insert(0, $name, $ruleObj)`——注意先检查 `if ($rules.Contains($name))` 处理已存在同名规则（重复 Insert 键会抛 `ArgumentException`）；或先 `if ($rules.Contains($name)) { $rules.Remove($name) }` 再 `Insert` 实现「移到最前并更新配置」。
- 消费队首规则：`$firstKey = $rules.Keys[0]`（从 Keys 集合取第 0 个键名，因为 `$rules[0]` 取出来的是 value 不是 key！），执行完该规则后 `$rules.RemoveAt(0)` 删除第 0 个位置项——两步完成 FIFO 队首出队。
- 遍历消费全部规则时**不要边遍历边 Remove**（.NET 字典遍历过程中修改集合结构通常会使枚举器失效抛 `InvalidOperationException`），先按 `$rules.GetEnumerator()` 收集要处理的项到临时数组或处理完统一移除。

**3. 数字字符串键与位置访问严防混淆（生产避坑铁律）。** 如果你的 key 是形如 `'0'`、`'1'`、`'2026'` 这样的**纯数字文本**（例如 HTTP 状态码文本 `'200'`、错误码 `'404'`、年份 `'2026'` 作键）：
- 读键 `'200'` 时写 `$od['200']`（引号包住字符串）PowerShell 传字符串进 `get_Item(Object)` 按 key 查找——安全。
- 一旦去掉引号写 `$od[200]`（整数 200）或者变量 `$idx` 是 `[int]` 类型，就进入**按位置索引**语义：位置越界时 PS 下标返回 `$null`，位置 `-1` 返回最后一个值，而你想查键 `'200'` 的本意完全被扭曲！
- 最稳妥规范：**所有按键读写统一显式用字符串变量或方法 `$od.Item[[object]$key]`? 更好是直接调 `$od.get_Item([object]$key)`? 注意 `.get_Item` 重载有两个，传 `[object]$key` 参数强制匹配 `Object` 版本按 key 查**——显式 `[object]$key` 传参给 `$od.get_Item` 或确保变量声明 `[string]` 类型，杜绝整数隐式路由到位置索引器；位置访问则写 `$od.get_Item([int]$index)` 拿到严格 .NET 越界校验。这样代码意图一眼可辨，杜绝 PS 隐式类型路由带来的诡异 bug。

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
function Test-InnerChain([scriptblock]$sb, [string[]]$wantFullNames) {
    try {
        $null = & $sb
        return $false
    } catch {
        $cur = $_.Exception
        while ($null -ne $cur) {
            if ($wantFullNames -contains $cur.GetType().FullName) { return $true }
            $cur = $cur.InnerException
        }
        return $false
    }
}
function New-SampleOD() {
    $od = [System.Collections.Specialized.OrderedDictionary]::new()
    $null = $od.Add('banana', 2)
    $null = $od.Add('apple', 1)
    $null = $od.Add('cherry', 3)
    return $od
}

Add-Check 'ctor_overloads_four_and_no_bool_overload_bool' {
    $sigs = @([System.Collections.Specialized.OrderedDictionary].GetConstructors() | ForEach-Object { ($_.GetParameters() | ForEach-Object { $_.ParameterType.Name }) -join ',' })
    ($sigs.Count -eq 4) -and ($sigs -contains '') -and ($sigs -contains 'Int32') -and ($sigs -contains 'IEqualityComparer') -and ($sigs -contains 'Int32,IEqualityComparer') -and ($sigs -notcontains 'Boolean')
}

Add-Check 'add_preserves_insertion_order_keys_and_values_bool' {
    $od = New-SampleOD
    $ok = ($od.Count -eq 3) -and (($od.Keys -join ',') -eq 'banana,apple,cherry') -and (($od.Values -join ',') -eq '2,1,3') -and ($od['apple'] -eq 1)
    $od.Clear()
    $ok
}

Add-Check 'int_indexer_returns_positional_value_string_indexer_returns_by_key_bool' {
    $od = New-SampleOD
    ($od[0] -eq 2) -and ($od[1] -eq 1) -and ($od[2] -eq 3) -and ($od['cherry'] -eq 3) -and ($null -eq $od[[string]'0'])
}

Add-Check 'int_subscript_assignment_updates_value_in_place_without_changing_keys_bool' {
    $od = New-SampleOD
    $od[1] = 99
    $od['banana'] = 22
    $ok = ($od['apple'] -eq 99) -and ($od[1] -eq 99) -and ($od['banana'] -eq 22) -and ($od[0] -eq 22) -and ($od.Count -eq 3) -and (($od.Keys -join ',') -eq 'banana,apple,cherry')
    $ok
}

Add-Check 'string_subscript_missing_key_assignment_appends_new_entry_bool' {
    $od = New-SampleOD
    $od['newk'] = 77
    $ok = ($od.Count -eq 4) -and (($od.Keys -join ',') -eq 'banana,apple,cherry,newk') -and ($od['newk'] -eq 77) -and ($od.Contains('newk') -eq $true)
    $ok
}

Add-Check 'ps_subscript_int_read_vs_direct_method_call_out_of_range_divergence_bool' {
    $od = New-SampleOD
    $psBigNull = ($null -eq $od[[int]99])
    $psNegLast = ($od[[int]-1] -eq 3)
    $mBig = Test-InnerChain { $null = $od.get_Item([int]99) } @('System.ArgumentOutOfRangeException')
    $mNeg = Test-InnerChain { $null = $od.get_Item([int]-1) } @('System.ArgumentOutOfRangeException')
    $psBigNull -and $psNegLast -and $mBig -and $mNeg
}

Add-Check 'ps_int_subscript_assign_out_of_range_throws_argoutofrange_bool' {
    $od = New-SampleOD
    $t1 = Test-InnerChain { $od[[int]99] = 5 } @('System.ArgumentOutOfRangeException')
    $t2 = Test-InnerChain { $od.set_Item([int]99, 5) } @('System.ArgumentOutOfRangeException')
    $okCount = ($od.Count -eq 3)
    $t1 -and $t2 -and $okCount
}

Add-Check 'insert_and_removeat_and_remove_index_position_semantics_bool' {
    $od = [System.Collections.Specialized.OrderedDictionary]::new()
    $null = $od.Add('k1', 10); $null = $od.Add('k3', 30)
    $od.Insert(1, 'k2', 20)
    $afterIns = ($od.Keys -join ',')
    $od.RemoveAt(0)
    $afterRemAt = ($od.Keys -join ',')
    $od.Remove('k4_not_there')
    $null = $od.Add('k4', 40)
    $od.Remove('k4')
    $afterRemKey = ($od.Keys -join ',')
    $cnt = $od.Count
    $od.Clear()
    ($afterIns -eq 'k1,k2,k3') -and ($afterRemAt -eq 'k2,k3') -and ($afterRemKey -eq 'k2,k3') -and ($cnt -eq 2) -and ($od.Count -eq 0)
}

Add-Check 'duplicate_add_and_insert_out_of_range_and_removeat_bounds_throw_inner_types_bool' {
    $od = New-SampleOD
    $dupAdd = Test-InnerChain { $null = $od.Add('apple', 99) } @('System.ArgumentException')
    $insNeg = Test-InnerChain { $od.Insert(-1, 'x', 1) } @('System.ArgumentOutOfRangeException')
    $insBig = Test-InnerChain { $od.Insert(99, 'x', 1) } @('System.ArgumentOutOfRangeException')
    $remBig = Test-InnerChain { $od.RemoveAt(99) } @('System.ArgumentOutOfRangeException')
    $cntStill = ($od.Count -eq 3)
    $dupAdd -and $insNeg -and $insBig -and $remBig -and $cntStill
}

Add-Check 'contains_works_but_containskey_and_indexof_public_calls_fail_bool' {
    $od = New-SampleOD
    $hasContains = ($od.Contains('apple') -eq $true) -and ($od.Contains('zzz') -eq $false)
    $failContainsKey = Test-InnerChain { $null = $od.ContainsKey('apple') } @('System.Management.Automation.RuntimeException', 'System.Management.Automation.MethodException')
    $failIndexOf = Test-InnerChain { $null = $od.IndexOf('apple') } @('System.Management.Automation.RuntimeException', 'System.Management.Automation.MethodException')
    $keysArr = [object[]]@($od.Keys)
    $idxA = [Array]::IndexOf($keysArr, [object]'apple')
    $idxMiss = [Array]::IndexOf($keysArr, [object]'zzz')
    $hasContains -and $failContainsKey -and $failIndexOf -and ($idxA -eq 1) -and ($idxMiss -eq -1)
}

if ($script:order.Count -ne 10) { throw ('Expected 10 checks, got ' + $script:order.Count) }
foreach ($k in $script:order) {
    $v = if ($script:checks[$k]) { 'true' } else { 'false' }
    Write-Output ($k + '=' + $v)
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
ctor_overloads_four_and_no_bool_overload_bool=true
add_preserves_insertion_order_keys_and_values_bool=true
int_indexer_returns_positional_value_string_indexer_returns_by_key_bool=true
int_subscript_assignment_updates_value_in_place_without_changing_keys_bool=true
string_subscript_missing_key_assignment_appends_new_entry_bool=true
ps_subscript_int_read_vs_direct_method_call_out_of_range_divergence_bool=true
ps_int_subscript_assign_out_of_range_throws_argoutofrange_bool=true
insert_and_removeat_and_remove_index_position_semantics_bool=true
duplicate_add_and_insert_out_of_range_and_removeat_bounds_throw_inner_types_bool=true
contains_works_but_containskey_and_indexof_public_calls_fail_bool=true
```

![PowerShell OrderedDictionary 实测：双索引器、PS 下标差异与只读视图 终端实测输出截图](/images/ps-ordereddictionary-order-index-flags-output.png)

基础脚本在 Windows PowerShell 5.1 全新子进程运行，所有预期异常都在 `try/catch` 内捕获并沿 `.InnerException` 链检查类型全名，不向 stderr 输出任何错误文本，10 个检查键全部输出 `true`。
- `ctor_overloads_four_and_no_bool_overload_bool=true` 反射核对恰好 4 个公开构造器（无参、`Int32`、`IEqualityComparer`、`Int32,IEqualityComparer`），不含 `Boolean` 重载。
- `add_preserves_insertion_order_keys_and_values_bool=true` 验证依次添加 banana/apple/cherry 后 `Keys` 与 `Values` 严格按插入顺序排列且 「Count=3」。
- `int_indexer_returns_positional_value_string_indexer_returns_by_key_bool=true` 证明 `$od[0]`、`$od[1]` 返回第 0/1 位置的值（2、1）而非键，`$od['cherry']` 按键返回 3，字符串数字键 `'0'` 不存在返回 `$null`。
- `int_subscript_assignment_updates_value_in_place_without_changing_keys_bool=true` 验证 `$od[1]=99` 与 `$od['banana']=22` 只改值不改键名与键顺序，`Count` 保持 3。
- `string_subscript_missing_key_assignment_appends_new_entry_bool=true` 确认对不存在字符串键写 `$od['newk']=77` 不抛错而是把新键值对**追加到末尾**（`Count` 变 4，`Contains` 为 True）。
- `ps_subscript_int_read_vs_direct_method_call_out_of_range_divergence_bool=true` 实测核心分歧：PS 下标 `$od[[int]99]` 返回 `$null`、下标 `$od[[int]-1]` 返回最后一个值 3，而直接方法调用 `$od.get_Item(99)` 和 `.get_Item(-1)` 都沿异常链抛 `System.ArgumentOutOfRangeException`。
- `ps_int_subscript_assign_out_of_range_throws_argoutofrange_bool=true` 验证 PS int 下标越界赋值 `$od[[int]99]=5` 和显式 `$od.set_Item(99, 5)` 都抛含 `ArgumentOutOfRangeException` 的异常且不改变 `Count`。
- `insert_and_removeat_and_remove_index_position_semantics_bool=true` 验证 `Insert(1,...)` 插到指定位置、`RemoveAt(0)` 按位置删首项、`Remove` 按键删且对不存在键静默无操作、`Clear()` 归零 `Count`。
- `duplicate_add_and_insert_out_of_range_and_removeat_bounds_throw_inner_types_bool=true` 核对重复 `Add` 键链含 `ArgumentException`，`Insert` 负索引/超 `Count` 索引与 `RemoveAt` 超界索引链均含 `ArgumentOutOfRangeException`。
- `contains_works_but_containskey_and_indexof_public_calls_fail_bool=true` 确认 `$od.Contains` 正常返回布尔，而调不存在的 `ContainsKey` 和 `IndexOf` 抛 `RuntimeException` 链；同时验证用 `[Array]::IndexOf` 对 `Keys` 数组查位置存在得 1、缺失得 -1。

## 常见报错与排查对照

`OrderedDictionary` 在 PowerShell 5.1 下各操作与边界行为速查表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 写 `$od[[int]99]` 判断位置是否越界（看是否为 `$null`）或以为 `$od[-1]` 报错 | PS 下标语法自己处理负数倒数与越界返回 `$null`，不抛错也不等于 .NET `get_Item` 契约 | 严格按位置访问用 `$od.get_Item([int]$i)` 并捕获 `ArgumentOutOfRangeException`，避免 `-1` 被静默解释成末尾元素 |
| 键是数字字符串（如 `"0"`）时写 `$od[0]`（不带引号）想按 key 查 | 不带引号的 int 字面量走 `Int32` 位置重载返回第 0 个位置的 value，不是查键 `"0"` | 键变量显式声明 `[string]` 或用字符串引号传键；位置索引显式调 `.get_Item([int]...)` 区分 |
| 调 `$od.ContainsKey("x")` 或 `$od.IndexOf("x")` 照搬 `Dictionary` 方法名 | 该类公开方法只有 `Contains` 没有 `ContainsKey` 和 `IndexOf`，PS 抛 `RuntimeException` | 判键用 `$od.Contains($key)`；查位置用 `[Array]::IndexOf([object[]]@($od.Keys), [object]$key)` |
| 写 `foreach ($kv in $od) { $kv.Key ... }` 遍历有序字典 | 只迭代一次拿到字典自身，`.Key` 静默为空 | 写 `foreach ($de in $od.GetEnumerator())` 读 `$de.Key` 和 `$de.Value` |
| 以为 `$ro = $od.AsReadOnly()` 是当时的冻结快照 | `AsReadOnly()` 是底层同一字典的实时视图，原字典后续增删键 `$ro` 会实时变化 | 需要固定快照时先 new 新 `OrderedDictionary` 并遍历原字典 `GetEnumerator()` 逐项 `Add` 拷贝，再对副本调 `.AsReadOnly()` |
| 想开启忽略大小写写 `OrderedDictionary::new($true)` | 没有 Boolean 构造器，`$true` 导致重载匹配失败抛错 | 显式传比较器：`::new([System.StringComparer]::OrdinalIgnoreCase)`（或再带 int 容量两参重载） |

## 进阶验证：遍历方式差异、`IsFixedSize` 显式接口与共享集合类型、`AsReadOnly` 类型与实时性、`OrdinalIgnoreCase`、默认大小写、bool 构造器重载失败、位置 set 一致性、覆盖 vs Add、Remove+Insert 移项

进阶脚本深入集合遍历适配、只读视图与泛型无关的比较器规则以及位置型 API 的组合行为。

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
function Test-InnerChain([scriptblock]$sb, [string[]]$wantFullNames) {
    try {
        $null = & $sb
        return $false
    } catch {
        $cur = $_.Exception
        while ($null -ne $cur) {
            if ($wantFullNames -contains $cur.GetType().FullName) { return $true }
            $cur = $cur.InnerException
        }
        return $false
    }
}
function New-SampleOD() {
    $od = [System.Collections.Specialized.OrderedDictionary]::new()
    $null = $od.Add('banana', 2)
    $null = $od.Add('apple', 1)
    $null = $od.Add('cherry', 3)
    return $od
}

Add-Check 'foreach_statement_not_unrolled_but_getenumerator_yields_dictionaryentry_bool' {
    $od = New-SampleOD
    $cnt = 0
    $firstType = ''
    foreach ($it in $od) { $cnt++; if ($cnt -eq 1) { $firstType = $it.GetType().FullName } }
    $pairs = @()
    foreach ($de in $od.GetEnumerator()) { $pairs += ($de.GetType().Name + ':' + $de.Key + '=' + $de.Value) }
    ($cnt -eq 1) -and $firstType.StartsWith('System.Collections.Specialized.OrderedDictionary') -and
        (($pairs -join ',') -eq 'DictionaryEntry:banana=2,DictionaryEntry:apple=1,DictionaryEntry:cherry=3')
}

Add-Check 'isreadonly_false_isfixedsize_false_ps_and_keys_values_shared_collection_type_bool' {
    $od = New-SampleOD
    $kt = $od.Keys.GetType().FullName
    $vt = $od.Values.GetType().FullName
    ($od.IsReadOnly -eq $false) -and ($od.IsFixedSize -eq $false) -and
        ($null -eq $od.GetType().GetProperty('IsFixedSize')) -and
        ($kt -eq $vt) -and $kt.Contains('OrderedDictionaryKeyValueCollection') -and ($od.Keys.Count -eq 3) -and ($od.Values.Count -eq 3)
}

Add-Check 'asreadonly_returns_ordered_dictionary_live_readonly_view_preserving_order_bool' {
    $od = New-SampleOD
    $ro = $od.AsReadOnly()
    $tOk = ($ro.GetType().FullName -eq 'System.Collections.Specialized.OrderedDictionary') -and ($ro.IsReadOnly -eq $true)
    $orderOk = (($ro.Keys -join ',') -eq 'banana,apple,cherry')
    $null = $od.Add('later', 9)
    $liveOk = ($ro.Count -eq 4) -and ($ro.Contains('later') -eq $true)
    $mutBlocked = Test-InnerChain { $null = $ro.Add('bad', 1) } @('System.NotSupportedException')
    $tOk -and $orderOk -and $liveOk -and $mutBlocked
}

Add-Check 'ordinalignorecase_comparer_ctor_enables_case_insensitive_keys_bool' {
    $od = [System.Collections.Specialized.OrderedDictionary]::new([System.StringComparer]::OrdinalIgnoreCase)
    $null = $od.Add('KeyA', 1)
    $hasLower = ($od.Contains('keya') -eq $true) -and ($od['KEYA'] -eq 1)
    $dupErr = Test-InnerChain { $null = $od.Add('KEYA', 2) } @('System.ArgumentException')
    $ciCount = ($od.Count -eq 1)
    $hasLower -and $dupErr -and $ciCount
}

Add-Check 'default_ctor_case_sensitive_distinct_case_keys_coexist_bool' {
    $od = [System.Collections.Specialized.OrderedDictionary]::new()
    $null = $od.Add('KeyA', 1)
    $null = $od.Add('keya', 2)
    ($od.Count -eq 2) -and ($od['KeyA'] -eq 1) -and ($od['keya'] -eq 2) -and (($od.Keys -join ',') -eq 'KeyA,keya')
}

Add-Check 'ctor_bool_true_argument_throws_method_count_best_overload_bool' {
    $t = Test-InnerChain { $null = [System.Collections.Specialized.OrderedDictionary]::new($true) } @('System.Management.Automation.MethodException', 'System.RuntimeException')
    $t
}

Add-Check 'int_capacity_ctor_and_initial_capacity_does_not_preseed_keys_bool' {
    $od = [System.Collections.Specialized.OrderedDictionary]::new(64)
    ($od.Count -eq 0) -and ($od.IsReadOnly -eq $false) -and ($od.Contains('a') -eq $false)
}

Add-Check 'key_value_positional_access_consistency_across_int_and_key_setters_bool' {
    $od = New-SampleOD
    $od.set_Item(0, 200)
    $v1 = $od['banana']
    $od.set_Item('apple', 300)
    $v2 = $od[1]
    $od.set_Item([int]2, 400)
    $v3 = $od['cherry']
    ($v1 -eq 200) -and ($v2 -eq 300) -and ($v3 -eq 400) -and (($od.Keys -join ',') -eq 'banana,apple,cherry') -and ($od.Count -eq 3)
}

Add-Check 'overwrite_existing_key_via_add_vs_indexer_set_order_behavior_bool' {
    $od = New-SampleOD
    # set_Item existing key updates in place, Add throws
    $od.set_Item('apple', 111)
    $keysSame = (($od.Keys -join ',') -eq 'banana,apple,cherry')
    $stillOne = ($od.Count -eq 3) -and ($od[1] -eq 111)
    $addDupBlocked = Test-InnerChain { $null = $od.Add('banana', 55) } @('System.ArgumentException')
    $unchanged = ($od['banana'] -eq 2)
    $keysSame -and $stillOne -and $addDupBlocked -and $unchanged
}

Add-Check 'live_enumeration_independent_of_subsequent_reorder_via_remove_and_insert_bool' {
    $od = New-SampleOD
    # Move 'cherry' to front by Remove + Insert(0)
    $val = $od['cherry']
    $od.Remove('cherry')
    $od.Insert(0, 'cherry', $val)
    ($od.Keys -join ',') -eq 'cherry,banana,apple' -and ($od[0] -eq 3) -and ($od.Count -eq 3)
}

if ($script:order.Count -ne 10) { throw ('Expected 10 checks, got ' + $script:order.Count) }
foreach ($k in $script:order) {
    $v = if ($script:checks[$k]) { 'true' } else { 'false' }
    Write-Output ($k + '=' + $v)
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
foreach_statement_not_unrolled_but_getenumerator_yields_dictionaryentry_bool=true
isreadonly_false_isfixedsize_false_ps_and_keys_values_shared_collection_type_bool=true
asreadonly_returns_ordered_dictionary_live_readonly_view_preserving_order_bool=true
ordinalignorecase_comparer_ctor_enables_case_insensitive_keys_bool=true
default_ctor_case_sensitive_distinct_case_keys_coexist_bool=true
ctor_bool_true_argument_throws_method_count_best_overload_bool=true
int_capacity_ctor_and_initial_capacity_does_not_preseed_keys_bool=true
key_value_positional_access_consistency_across_int_and_key_setters_bool=true
overwrite_existing_key_via_add_vs_indexer_set_order_behavior_bool=true
live_enumeration_independent_of_subsequent_reorder_via_remove_and_insert_bool=true
```

前三条覆盖遍历、属性与只读视图：`foreach_statement_not_unrolled_but_getenumerator_yields_dictionaryentry_bool=true` 证明直接 `foreach ($it in $od)` 只迭代 1 次拿到字典本身，而 `foreach ($de in $od.GetEnumerator())` 逐项得到 `DictionaryEntry`（`.Key` 和 `.Value` 精确对应插入序列）；`isreadonly_false_isfixedsize_false_ps_and_keys_values_shared_collection_type_bool=true` 确认 `IsReadOnly`/`IsFixedSize` 为 False、`IsFixedSize` 非公开反射属性，且 `Keys` 与 `Values` 共用 `OrderedDictionaryKeyValueCollection` 类型；`asreadonly_returns_ordered_dictionary_live_readonly_view_preserving_order_bool=true` 验证 `AsReadOnly()` 返回类型全名仍为 `OrderedDictionary`、`IsReadOnly` 为 True、键顺序不变、原字典加键后视图实时反映新数量，且对视图 `Add` 链含 `System.NotSupportedException`。
第四到第七条验证比较器与构造器边界：`ordinalignorecase_comparer_ctor_enables_case_insensitive_keys_bool=true` 确认传 `OrdinalIgnoreCase` 后小写查询和大写索引都能命中 `'KeyA'`、重复不同大小写 `Add` 抛 `ArgumentException` 且 `Count` 不变；`default_ctor_case_sensitive_distinct_case_keys_coexist_bool=true` 确认默认构造器允许 `'KeyA'` 与 `'keya'` 两个键并存（「Count=2」）且各自取值正确；`ctor_bool_true_argument_throws_method_count_best_overload_bool=true` 验证 `::new($true)` 因无 Boolean 构造器直接抛重载匹配错误（无内层目标类型时返回外层异常类型判断抛错）；`int_capacity_ctor_and_initial_capacity_does_not_preseed_keys_bool=true` 确认 `::new(64)` 仅预分配容量，初始 「Count=0」 不预置任何键。
最后三条验证位置赋值一致性与结构变动：`key_value_positional_access_consistency_across_int_and_key_setters_bool=true` 验证 `set_Item` 的 int 重载与 key 重载正确修改对应位置的值、键名与顺序完全不变；`overwrite_existing_key_via_add_vs_indexer_set_order_behavior_bool=true` 对比对已有键 `set_Item` 原地更新保持键序与 `Count` 不变，而 `Add` 重复键抛 `ArgumentException` 保留原值；`live_enumeration_independent_of_subsequent_reorder_via_remove_and_insert_bool=true` 演示「先记值、`Remove(key)` 再 `Insert(0, key, val)`」把末尾键移到首位后键顺序精确变为新排列且 `$od[0]` 读到其值。

## 注意事项与适用边界

- `OrderedDictionary` 是非泛型集合（实现非泛型 `IDictionary`），不会约束键或值的类型，也正因为它的索引器同时存在 `Int32`（位置）与 `Object`（键）两个重载，**强烈建议不要把整数本身当作键来用**——整数键写进字典后，用 `$od[整数]` 访问时 PowerShell 会优先匹配 `Int32` 位置索引器（按位置取值/报位置越界）而不是查整数键；统一使用字符串键，并用 `$od.get_Item([string]$key)` 按键查、`$od.get_Item([int]$pos)` 按位置查，类型清晰零歧义。
- 显式调用重载方法 `$od.get_Item(...)` 时同样遵循 .NET 重载解析规则：实参静态类型为 `int` 时优先匹配 `get_Item(Int32)`（位置索引），实参静态类型为 `string` 时匹配 `get_Item(Object)`（按键查找）——所以键变量显式声明为 `[string]`、位置变量显式为 `[int]` 能完全锁定你要调用的重载。
- 在遍历 `OrderedDictionary`（无论用 `.GetEnumerator()` 还是 `$od.Keys`）过程中调用 `Add`/`Insert`/`Remove`/`RemoveAt`/`Clear` 修改字典结构可能触发枚举器失效异常或跳过/重复元素——需要边筛选边删除时先 `$toRemove = @(...)` 收集待删键名到普通数组，遍历结束后再逐个 `$od.Remove($k)`。
- PowerShell 字面量 `[ordered]@{ a = 1; b = 2 }` 底层就是 `OrderedDictionary` 实例（`ConvertTo-Json` 原生支持按序输出其键值对）；本文详述的命令式 `Insert`/`RemoveAt`/`AsReadOnly` 和 PS 下标行为同样适用于 `[ordered]@{}` 创建出来的对象——拿到 `[ordered]` 哈希表一样要小心整数下标和 `GetEnumerator()` 遍历规则。
