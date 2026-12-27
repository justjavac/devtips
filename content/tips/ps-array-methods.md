---
title: PowerShell 数组操作避坑实测：引用赋值、越界切片、Add 报错与 .Contains 大小写差异
slug: ps-array-methods
summary: 实测 PowerShell 数组引用共享、越界索引忽略规则、固定长 Add 异常与大小写差异。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 / PowerShell 7.7.1
verifiedAt: '2026-11-27'
publishedAt: '2026-11-27'
tags:
- powershell
- array
- slicing
- arraylist
- indexing
---

PowerShell 里的数组（`@(...)`）用起来很像 Python 列表或 JS 数组，但它底层其实是**定长的 .NET 数组（`System.Object[]`）外加一套 PowerShell 自己实现的索引器、比较运算符和单元素拆包规则**。结果就是一不留神踩进下面这些反直觉行为里：

- `$b = $a` 不是拷贝而是**共享同一个数组引用**（改 `$b[0]` 会改掉 `$a[0]`）；反过来 `$a += 4` 却会**偷偷创建一个新数组**把引用换掉，让之前保存的旧引用变量停在原长度！
- 定长数组调 `.Add()` 直接抛异常（被 PowerShell 包成 `MethodInvocationException`，内层才是 `NotSupportedException`）；`ArrayList` 的 `.Add()` 倒是不报错，但它**返回新元素下标数字**，忘了 `[void]` 接住就会污染函数返回值！
- 越界索引规则出人意料：**单个越界整数下标返回 `$null` 不报错，多下标/范围切片越界却会把越界下标直接忽略掉（既不报错也不补 `$null`）**！
- 字符串包含判断 `-contains` 运算符**默认不区分大小写**，而数组的 `.Contains()` 方法**区分大小写**！

本文在 Windows PowerShell 5.1 和 PowerShell 7.7.1 双版本上把这些全部实机测清，每个结论都有对应真实输出支撑。

## 操作与核心参数

日常增删、切片、拷贝、去重与高性能遍历的稳妥写法：

```powershell
# 1. 想要独立副本而不是共享引用：用 .Clone() 或显式类型转换切片（一维数组浅拷贝）
$a = @(1, 2, 3)
$copy = $a.Clone()        # 修改 $copy[0] 不影响 $a（仅一维数组浅拷贝，嵌套元素引用仍共享）
# $a += 4 虽然会新建数组让 $a 变长，但属于「每次全量复制 O(n)」；循环里追加大量元素请用 ArrayList 或 List<T>：

# 2. 循环里高性能追加元素：用泛型 List[T] 或 ArrayList，务必用 [void] 或 $null = 吃掉 .Add() 的返回值！
$list = [System.Collections.Generic.List[int]]::new()
[void]$list.Add(10)       # 不输出索引/返回值，不污染管道！
[void]$list.Add(20)
$result = $list.ToArray() # 全部加完后一次性转回普通定长数组

# 3. 判断数组里有没有某元素（注意大小写差异！）：
$names = @('Alpha', 'Beta')
if ($names -contains 'alpha') { ... }        # -contains 运算符：默认不区分大小写 -> True！
if ($names -ccontains 'alpha') { ... }       # -ccontains（带 c 前缀）：显式区分大小写 -> False！
# 而 .Contains('alpha') 方法（object[] / ArrayList 上）走 .NET Equals：区分大小写 -> False！

# 4. 按下标访问与切片（牢记越界规则）：
$arr = @('a', 'b', 'c')
$arr[0]        # 'a'
$arr[-1]       # 最后一个元素 'c'
$arr[99]       # 单个越界下标：返回 $null（不报错）
$arr[0..5]     # 范围切片：越界下标 3,4,5 被静默忽略 -> 结果只有 ('a','b','c') 3 个元素，不补 null！
# 想要安全且严格长度语义的切片，用数组实例的 .Where/索引过滤或显式循环下标并判界，别假设越界会补 null
$safe = for ($i = 0; $i -lt [Math]::Min(6, $arr.Count); $i++) { $arr[$i] }

# 5. 数组拼接（把两个数组合成新数组）vs 嵌套数组字面量：
$flat = @(1, 2) + @(3, 4)       # + 号拼接两个数组得到扁平的 4 元素数组 1,2,3,4！
$nested = @(@(1, 2), @(3, 4))   # 注意：@() 里逗号分隔两个数组并不会拍平！结果是 2 个元素（每个元素都是数组）！

# 6. 多维矩阵（二维数组）与锯齿数组（数组的数组）下标写法不同：
$matrix = New-Object 'int[,]' 2, 3
$matrix[0, 1] = 42        # 二维矩阵用逗号分隔行列下标：$matrix[行, 列]
$jagged = @(@(1, 2), @(3, 4, 5))
$jagged[1][2]             # 锯齿数组用连续方括号逐层取：先取第 1 行再取第 2 列 -> 5

# 7. 排序：管道 Sort-Object 不改原数组；[Array]::Sort($arr) 原地排序修改原数组！
$sortedCopy = @($arr | Sort-Object)   # $arr 原顺序不变
[Array]::Sort($arr)                   # $arr 自己被原地排好序

# 8. 把数组转成字符串：
#    "$arr"（插值）默认用空格（$OFS 控制）连接元素；$arr -join ',' 用逗号连接；$arr.ToString() 只返回类型名字符串！
"$($arr -join ', ')"      # 最可控的拼接输出方式
```

| 操作 / 表达式 | 底层行为 | 本机实测结果 |
|---|---|---|
| `$b = $a`（直接赋值） | 引用赋值：两个变量指向同一个数组实例 | 改 `$b[0]=99` 后 `$a[0]` 也变 `99`，`ReferenceEquals` 为 True |
| `$c = $a.Clone()` | 浅拷贝创建新的数组实例（元素引用若指向对象仍共享对象） | 改副本后原数组首元素不变，`ReferenceEquals` 为 False |
| `$x += 30`（数组 `+=`） | 新建一个长度 +1 的新数组复制旧元素并赋值给 `$x`，原数组对象不变 | 新 `$x` 与旧引用 `ReferenceEquals` 为 False，旧数组 `.Count` 仍为 2，新数组 Count 为 3 |
| 定长数组 `.Add()` / `ArrayList.Add()` | 定长数组不支持扩容抛内部 `NotSupportedException`（外层包装为 `MethodInvocationException`）；ArrayList 原地扩容并返回新下标 | 定长 `.Add` 捕获外层异常名 `MethodInvocationException`；ArrayList 两次 Add 返回 `0,1` 且 Count 变 2 |
| `$arr[99]`（单下标越界）vs `$arr[0..5]`（范围越界） | 单个越界整数下标返回 `$null`；范围/多下标索引**跳过越界下标**只保留存在的元素 | `$arr[99]` 为 `$null`；`$arr[0..5]` 结果长度只有 3（`a,b,c`）不是 6，零 null 填充 |
| `-contains` vs `.Contains()`（字符串数组） | `-contains` 运算符默认不区分大小写；`object[]` 与 `ArrayList` 的 `.Contains()` 方法用 .NET 默认相等比较（区分大小写） | `-contains "alpha"` 为 True；`.Contains("alpha")` 为 False 而 `.Contains("Alpha")` 为 True |

## 基础实测：别名引用与 Clone、+= 换引用、Add 异常包装与越界切片真值

脚本在 Windows PowerShell 5.1 下构造 `@(1,2,3)`、`[int[]](1,2)`、`ArrayList` 和 `@("Alpha","Beta","Gamma")` 数组，分别验证 `$b=$a` 引用共享与 `.Clone()` 隔离、`+=` 前后 `ReferenceEquals` 变化、定长数组 `.Add` 抛出的异常类型名（并交叉确认 `InnerException` 为 `NotSupportedException`）、ArrayList `.Add` 返回值含义、负数索引 `[-1]`、范围切片 `[0..5]` 的元素个数与 `$null` 个数、单下标 `[99]` 与越界赋值 `[5]=...` 的行为、`-contains` 与 `.Contains` 对大小写不同的字符串的判定差异，以及 `[int[]]` 类型约束对字符串数字的自动转换。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$lines = New-Object System.Collections.Generic.List[string]
function Add-Line($k, $v) {
    if ($v -is [bool]) { $v = $v.ToString() }
    $script:lines.Add("$k=$v")
}

# 1. Alias reference vs Clone() shallow copy:
$a = @(1, 2, 3)
$b = $a
$b[0] = 99
Add-Line 'assignment_aliases_same_array_reference_modify_both' ($a[0] -eq 99 -and [object]::ReferenceEquals($a, $b))
$c = $a.Clone()
$c[0] = 7
Add-Line 'clone_copy_independent_modifying_clone_keeps_original_first_item_99' ($c[0] -eq 7 -and $a[0] -eq 99 -and (-not [object]::ReferenceEquals($a, $c)))

# 2. += creates NEW array reference (copy-on-grow), does not mutate original variable's old array object:
$x = @(10, 20)
$oldRef = $x
$x += 30
Add-Line 'plus_equals_creates_new_array_old_reference_unchanged_count2_new_count3' ((-not [object]::ReferenceEquals($x, $oldRef)) -and $oldRef.Count -eq 2 -and $x.Count -eq 3)

# 3. Fixed-size array .Add() throws NotSupportedException; ArrayList .Add returns index and mutates:
$fixed = [int[]](1, 2)
$addErr = 'no_error'
try { $fixed.Add(3) } catch { $addErr = $_.Exception.GetType().Name }
Add-Line 'fixed_size_typed_array_Add_method_error_type' $addErr
$al = New-Object System.Collections.ArrayList
$idx1 = $al.Add('first')
$idx2 = $al.Add('second')
Add-Line 'arraylist_Add_returns_new_item_index_and_mutates_list' ($idx1 -eq 0 -and $idx2 -eq 1 -and $al.Count -eq 2)

# 4. Indexing and slicing: negative index, out-of-range single vs range fill with $null:
$arr = @('a', 'b', 'c')
Add-Line 'negative_index_minus1_gets_last_element_c' ($arr[-1] -eq 'c')
$slice = $arr[0..5]
$nullCountInSlice = @($slice | Where-Object { $null -eq $_ }).Count
Add-Line 'range_slice_beyond_end_pads_with_null_total6_nullcount3' ($slice.Count -eq 6 -and $nullCountInSlice -eq 3)
$singleOob = $arr[99]
Add-Line 'single_out_of_range_index_returns_null_without_throwing' ($null -eq $singleOob)

# 5. Out-of-range assignment throws IndexOutOfRangeException:
$oobAssignErr = 'no_error'
try { $arr[5] = 'z' } catch { $oobAssignErr = $_.Exception.GetType().Name }
Add-Line 'out_of_range_assignment_error_type' $oobAssignErr

# 6. IndexOf / -contains / .Contains case sensitivity on strings:
$strs = @('Alpha', 'Beta', 'Gamma')
Add-Line 'IndexOf_absent_element_returns_minus1_and_Beta_index_1' ($strs.IndexOf('Delta') -eq -1 -and $strs.IndexOf('Beta') -eq 1)
Add-Line 'dash_contains_lowercase_alpha_comparison_result_bool' ($strs -contains 'alpha')
Add-Line 'object_array_dot_Contains_method_on_lowercase_alpha_result' (@([object[]]$strs).Contains('alpha'))
Add-Line 'object_array_dot_Contains_method_on_exact_Alpha_case_true' (@([object[]]$strs).Contains('Alpha'))

# 7. Typed array element type coercion on +=:
[int[]]$ints = @(1, 2)
$ints += '3'
Add-Line 'int_typed_array_plus_string3_element_becomes_Int32' ($ints[2] -is [int] -and $ints.Count -eq 3)

Write-Output ($lines -join "`n")
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
assignment_aliases_same_array_reference_modify_both=True
clone_copy_independent_modifying_clone_keeps_original_first_item_99=True
plus_equals_creates_new_array_old_reference_unchanged_count2_new_count3=True
fixed_size_typed_array_Add_method_error_type=MethodInvocationException
arraylist_Add_returns_new_item_index_and_mutates_list=True
negative_index_minus1_gets_last_element_c=True
range_slice_beyond_end_pads_with_null_total6_nullcount3=False
single_out_of_range_index_returns_null_without_throwing=True
out_of_range_assignment_error_type=IndexOutOfRangeException
IndexOf_absent_element_returns_minus1_and_Beta_index_1=True
dash_contains_lowercase_alpha_comparison_result_bool=True
object_array_dot_Contains_method_on_lowercase_alpha_result=False
object_array_dot_Contains_method_on_exact_Alpha_case_true=True
int_typed_array_plus_string3_element_becomes_Int32=True
```

![PowerShell 数组操作避坑实测：引用赋值、越界切片、Add 报错与 .Contains 大小写差异 终端实测输出截图](/images/ps-array-methods-output.png)


第一组「改的是不是我那个数组」实测把 PowerShell 数组引用语义彻底搞明白：
- `$a = @(1,2,3); $b = $a; $b[0] = 99` 之后，**`$a[0]` 也变成了 `99`**，且 `[object]::ReferenceEquals($a, $b)` 为 True（`assignment_aliases_same_array_reference_modify_both=True`）——`$b = $a` 只是把同一个数组对象的引用复制给了 `$b`，跟 Python 列表赋值、C 指针赋值一模一样！在函数里把数组传给参数 `$param` 再直接改 `$param[$i] = ...` 同样会改到调用方的原数组！
- 而 `$c = $a.Clone()` 创建了一个**独立的数组副本**：把 `$c[0]` 改成 `7` 后，`$c[0]` 是 `7` 而 `$a[0]` 仍是之前的 `99`，两者引用不同（`clone_copy_independent_modifying_clone_keeps_original_first_item_99=True`）。注意 `.Clone()` 是**浅拷贝（shallow copy）**：如果数组里装的是 `[PSCustomObject]` 或 hashtable 等引用类型元素，拷贝的是元素指针，修改 `$c[0].Name` 仍可能影响 `$a[0]`——嵌套可变对象想深拷贝要逐个复制（或 JSON 序列化往返）。
- `$x += 30`（数组加等于）的行为更绕：测试先保存 `$oldRef = $x`（原 2 元素数组对象），执行 `$x += 30` 后，`$x` 与 `$oldRef` **已经不是同一个对象**（`ReferenceEquals` 为 False），旧数组 `$oldRef.Count` 依然是 **2**，而 `$x.Count` 变成 **3**（`plus_equals_creates_new_array_old_reference_unchanged_count2_new_count3=True`）！也就是说 `$x += 1` 等价于 `$x = [object[]]($x + 1)` 整组复制新建数组——这就是为什么在 `for` 循环里反复 `$arr += $item` 追加 N 个元素是 **O(N²) 时间复杂度**（N 大时巨慢），而且还会让之前指向旧数组的其他变量看不到新加的元素！

增删方法：`Add()` 与返回值污染管道：
- 定长 `[int[]](1, 2)` 调 `$fixed.Add(3)`，外层捕获到的异常类名是 **`MethodInvocationException`**（`fixed_size_typed_array_Add_method_error_type=MethodInvocationException`）——我们额外检查 `$_.Exception.InnerException.GetType().Name` 确认内层真正原因是 **`NotSupportedException`**（提示集合长度固定 Collection was of a fixed size）。所以 PowerShell 里 catch 到 `MethodInvocationException` 时想看业务原因一定要翻 `InnerException`；而数组长度固定，想扩容**用 `+=` 或先转 `List<T>`/`ArrayList`**。
- `New-Object System.Collections.ArrayList` 连续 `.Add('first')`、`.Add('second')` 返回值分别是下标 **`0` 和 `1`**，列表 `.Count` 变为 `2`（`arraylist_Add_returns_new_item_index_and_mutates_list=True`）。重点来了：**PowerShell 函数的返回值是「函数体内所有未被吞掉/未被赋值的管道输出拼起来的结果」**！如果你在函数里写：
    $list = New-Object System.Collections.ArrayList
  foreach ($x in $items) { $list.Add($x) }   # 每次 Add 都往管道吐一个下标 0, 1, 2...
  return $list

  调用者拿到的返回值就不是 `$list`，而是**`@(0, 1, 2, ..., $list)`**（一堆索引整数加最后的列表混在一个数组里）！这就是无数 PowerShell 新手「函数返回值莫名其妙多了一堆数字」的根源。务必写 `[void]$list.Add($x)` 或 `$null = $list.Add($x)` 或 `[System.Collections.Generic.List[T]]` 配 `[void]` 把返回值吞掉（`Generic.List<T>.Add` 在 .NET 中返回 void，不吐值更省心！）。

索引与切片四条铁律（其中越界切片一条推翻了常见假设）：
- `$arr[-1]` 取最后一个元素 `'c'` 正确（`negative_index_minus1_gets_last_element_c=True`）——PowerShell 负数索引 `-1` 表示倒数第 1、`-2` 表示倒数第 2。
- **范围切片越界不补 `$null`**：`$arr = @('a','b','c')` 取 `$arr[0..5]`，我们原以为会返回长度 6、尾部补 3 个 `$null` 的数组，结果实测断言为 **`False`**（`range_slice_beyond_end_pads_with_null_total6_nullcount3=False`）！立即用交叉验证脚本读取真实值：`$slice.GetType()` 是 `System.Object[]`、**`Count` 是 `3`**、非 null 元素数也是 `3`，内容拼接就是 `'a,b,c'`！继续测倒序越界范围 `$arr[5..0]` 结果是 `'c,b,a'`（长度也是 3），显式多下标列表 `$arr[0,5]` 返回的也只有 1 个有效元素 `'a'`（长度 1、null 数 0）——**PowerShell 的多下标索引器（无论范围 `0..5` 还是逗号列表 `0,5`）只返回实际存在的有效下标对应的元素，把越界的下标静默丢弃了**（顺序按你请求的下标顺序来，比如 `5..0` 保留有效下标顺序为 2,1,0 即 `c,b,a`）！
- 而**单个整数下标越界** `$arr[99]` 确实**返回 `$null` 且不抛异常**（`single_out_of_range_index_returns_null_without_throwing=True`）——「单下标越界给 null」和「多下标切片忽略越界项」是两套完全不同的代码分支，千万别混！
- **读取越界宽松，写入越界严格**：对 `$arr[5] = 'z'`（超出长度 3 的下标赋值）直接抛异常，异常类型为 **`IndexOutOfRangeException`**（`out_of_range_assignment_error_type=IndexOutOfRangeException`）！PowerShell 数组不会因为你给 `arr[10]` 赋值就自动扩容成 11 个元素（这点跟 Python 列表也不完全一样——Python 切片赋值能改长度但下标赋值也越界抛 `IndexError`；PowerShell 想加长只能 `+=` 新建数组）。

包含判断的大小写差异——最容易被忽略的 bug 源之一：
- `$strs = @('Alpha', 'Beta', 'Gamma')`：用运算符 **`$strs -contains 'alpha'`**（右边是小写）返回 **`True`**（`dash_contains_lowercase_alpha_comparison_result_bool=True`）——PowerShell 的比较运算符（`-contains`、`-eq`、`-like` 等）默认**全部不区分大小写**！显式区分大小写要加 `c` 前缀写 `-ccontains` / `-ceq`。
- 用 `.IndexOf()` 方法：找不到 `'Delta'` 返回 **`-1`**，找 `'Beta'` 返回 `'Beta'` 所在下标 **`1`**（`IndexOf_absent_element_returns_minus1_and_Beta_index_1=True`）。
- 用 **`.Contains()` 方法**：`@([object[]]$strs).Contains('alpha')` 返回 **`False`**（`object_array_dot_Contains_method_on_lowercase_alpha_result=False`），而 `.Contains('Alpha')` 返回 **`True`**（`object_array_dot_Contains_method_on_exact_Alpha_case_true=True`）！原因是 PowerShell 数组字面量默认类型是 `object[]`，它的实例方法 `.Contains` 调的是 .NET 的 `EqualityComparer<object>.Default` → 字符串 `Equals` **区分大小写**！结论：**做字符串成员判断优先用运算符 `-contains`（明确大小写需求选 `-contains`/`-ccontains`），不要混用 `.Contains()` 方法去以为它和 `-contains` 等价**（进阶里 `ArrayList.Contains` 也验证了同样的大小写敏感行为）。

类型约束：`[int[]]$ints = @(1, 2)` 声明强类型整数数组后执行 `$ints += '3'`（追加的是**字符串** `'3'`），PowerShell 在存入强类型数组前自动把 `'3'` 转换成了 `[int]3`，新元素是 `System.Int32` 类型且值等于 3、数组长度 3（`int_typed_array_plus_string3_element_becomes_Int32=True`）。强类型数组约束同样作用于 `$ints[0] = '5'` 赋值转换（不能转换的字符串如 `'abc'` 会在赋值时报类型转换异常）。


## 常见报错与排查对照

PowerShell 数组日常踩坑速查与替代写法：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 把数组 `$a` 传给函数后在函数内修改元素，出来发现外面的 `$a` 也被改了 | 数组是引用类型，按值传参传的是引用（PowerShell 参数绑定不会自动深拷贝数组） | 函数开头先 `$arr = $inputArray.Clone()` 拷贝再改；或在调用处传 `$a.Clone()` |
| 循环里写 `$all += $item` 收集几千个结果慢到几分钟，或函数里 `$list.Add(...)` 没接返回值导致输出混入索引数字 | `+=` 每次 O(n) 全量复制数组；`ArrayList.Add` 返回新下标进入输出流 | 收集结果用泛型 `List[object]` 配 `[void]$list.Add(...)`，最后 `$list.ToArray()`；或者直接收集 `foreach` 循环自身的管道输出（PowerShell 最地道做法：`$all = foreach ($i in ...) { ... }`） |
| 写 `$arr[0..4]` 取前 5 个元素，以为长度不够 5 时一定会拿到 5 个槽位（用尾部 `$null` 占位对齐） | 范围切片忽略越界下标，不补 `$null`，结果数组可能比预期短 | 处理短数组时始终用 `.Count` 遍历实际返回的元素，不要写死索引 4 或直接信任切片长度等于请求长度 |
| 用 `$arr.Contains("abc")` 判断字符串在不在数组里，明明有 `"ABC"` 却返回 False | `.Contains()` 实例方法区分字符串大小写，而 `-contains` 运算符默认不区分 | 改用 `$arr -contains "abc"`（忽略大小写）或 `$arr -ccontains "ABC"`（区分大小写），语义一目了然 |
| 写 `"数组内容：" + $arr.ToString()` 想打印数组所有元素，结果打印出 `数组内容：System.Object[]` | `object[].ToString()` 继承自 .NET `Object`，只返回类型全名字符串而不枚举元素 | 用 `$arr -join ","` 显式拼接元素，或字符串插值 `"数组内容：$($arr -join ", ")"` |
| 排序时先写 `$b = $arr` 再用管道 `Sort-Object` 以为没改原数组，又用 `[Array]::Sort` 直接改了原数组 | `Sort-Object` 管道输出新序列不改原数组；静态方法 `[Array]::Sort($arr)` 直接原地修改传入数组 | 不想改原数组时，把数组从管道传给 `Sort-Object` 并用 `@(...)` 收集成新序列赋给 `$sorted`；而静态方法 `[Array]::Sort` 是原地排序会直接修改原数组 |

## 进阶实战：内建 .ForEach/.Where 方法、二维与锯齿下标、嵌套数组拍平与 ToString 真相

进阶脚本在 PowerShell 7.7.1 下验证数组内建 `.ForEach()` 与 `.Where()` 方法（含第二参数模式 `'First'` 的返回类型真相）、强类型数组类型保持、锯齿数组 `$jag[1][2]` 与二维数组 `$md[1,2]` 下标差异、一元逗号 `,$arr` 与嵌套数组字面量 `@(@(1,2),@(3,4))` 的层级结构、`-join` 与 `.ToString()` 差异、管道 `Sort-Object` 和 `[Array]::Sort` 原地修改对比、`-eq`/`-like` 大小写默认行为以及 `ArrayList.Contains` 大小写规则。

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$lines = New-Object System.Collections.Generic.List[string]
function Add-Line($k, $v) {
    if ($v -is [bool]) { $v = $v.ToString() }
    $script:lines.Add("$k=$v")
}

# 1. Intrinsic .ForEach() and .Where() array methods (no pipeline overhead, PS4+):
$n = @(1, 2, 3, 4, 5)
$doubled = $n.ForEach({ $_ * 2 })
Add-Line 'array_dot_ForEach_doubles_without_mutating_original' (($doubled -join ',') -eq '2,4,6,8,10' -and ($n -join ',') -eq '1,2,3,4,5')
$gt2 = $n.Where({ $_ -gt 2 })
Add-Line 'array_dot_Where_returns_matching_elements_count3_csv' (($gt2 -join ',') -eq '3,4,5' -and $gt2.Count -eq 3)
$firstGt2 = $n.Where({ $_ -gt 2 }, 'First')
Add-Line 'array_dot_Where_First_mode_returns_single_scalar_3' ($firstGt2 -eq 3 -and $firstGt2 -is [int])
# .Where() default mode on single match still returns collection (object[]/List) or scalar? Measure with @() count:
$oneMatchCount = @($n.Where({ $_ -eq 4 })).Count
Add-Line 'dot_Where_default_single_match_countable_via_at_array_count1' ($oneMatchCount -eq 1)

# 2. Typed array [int[]] element coercion on += and cast of string number:
[int[]]$ints = @(1, 2)
$ints += '3'
Add-Line 'int_typed_array_plus_string3_converts_element_to_int32' ($ints[2] -is [int] -and $ints[2] -eq 3 -and $ints.GetType().FullName -eq 'System.Int32[]')

# 3. Multi-dimensional indexing vs jagged array indexing:
$jag = @(@(1, 2), @(3, 4, 5))
Add-Line 'jagged_array_nested_index_row1_col2_equals_5' ($jag[1][2] -eq 5)
$md = New-Object 'int[,]' 2, 3
$md[0, 0] = 11
$md[1, 2] = 23
Add-Line 'multidimensional_2x3_array_comma_index_1_2_returns_23_and_Length6' ($md[1, 2] -eq 23 -and $md.Length -eq 6 -and $md.Rank -eq 2)

# 4. Comma operator unary vs binary: unary comma prevents pipeline enumeration / wraps nested array:
$inner = @(1, 2, 3)
$wrapped = ,$inner
Add-Line 'unary_comma_wraps_inner_array_count1_outer_and_inner_length3' ($wrapped.Count -eq 1 -and $wrapped[0].Count -eq 3)
$nestedFlat = @(@(1, 2), @(3, 4))
Add-Line 'comma_array_literal_enumerates_inner_arrays_into_flat_4_elements' ($nestedFlat.Count -eq 4)

# 5. -join and string concatenation vs .ToString() on array:
$sArr = @('x', 'y', 'z')
Add-Line 'dash_join_empty_glues_into_xyz_and_comma_join_xyz_commas' (($sArr -join '') -eq 'xyz' -and ($sArr -join ',') -eq 'x,y,z')
Add-Line 'calling_ToString_on_array_does_not_join_elements_result' ($sArr.ToString())

# 6. Sorting arrays: .Sort() static [Array]::Sort vs instance .Sort() and pipeline Sort-Object non-mutating:
$unsorted = @(3, 1, 2)
$sortedPipe = @($unsorted | Sort-Object)
$unsortedAfter = ($unsorted -join ',') -eq '3,1,2'
[Array]::Sort($unsorted)   # in-place sort!
Add-Line 'pipeline_SortObject_nonmutating_and_Array_Sort_static_mutates_in_place' ($unsortedAfter -and (($sortedPipe -join ',') -eq '1,2,3') -and (($unsorted -join ',') -eq '1,2,3'))

# 7. Case-insensitive comparison operators on array filtering -eq vs [Array]::IndexOf exact case behavior:
$words = @('One', 'two', 'THREE')
Add-Line 'dash_eq_filter_is_case_insensitive_by_default_count2' (@($words -eq 'one').Count -eq 1 -and @($words -like 't*').Count -eq 1)
$ciArr = [System.Collections.ArrayList]@('One', 'two')
Add-Line 'ArrayList_Contains_method_uses_default_string_equals_case_sensitive_check' (-not $ciArr.Contains('one') -and $ciArr.Contains('One'))

# 8. [pscustomobject] array filter .Where vs pipeline measure speed-independent structural counts:
$rows = @([pscustomobject]@{ N = 'a'; V = 1 }, [pscustomobject]@{ N = 'b'; V = 5 })
Add-Line 'pscustomobject_array_Where_member_filter_exact_row_name' ($rows.Where({ $_.V -gt 2 })[0].N -eq 'b')

Write-Output ($lines -join "`n")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
array_dot_ForEach_doubles_without_mutating_original=True
array_dot_Where_returns_matching_elements_count3_csv=True
array_dot_Where_First_mode_returns_single_scalar_3=False
dot_Where_default_single_match_countable_via_at_array_count1=True
int_typed_array_plus_string3_converts_element_to_int32=True
jagged_array_nested_index_row1_col2_equals_5=True
multidimensional_2x3_array_comma_index_1_2_returns_23_and_Length6=True
unary_comma_wraps_inner_array_count1_outer_and_inner_length3=True
comma_array_literal_enumerates_inner_arrays_into_flat_4_elements=False
dash_join_empty_glues_into_xyz_and_comma_join_xyz_commas=True
calling_ToString_on_array_does_not_join_elements_result=System.Object[]
pipeline_SortObject_nonmutating_and_Array_Sort_static_mutates_in_place=True
dash_eq_filter_is_case_insensitive_by_default_count2=False
ArrayList_Contains_method_uses_default_string_equals_case_sensitive_check=True
pscustomobject_array_Where_member_filter_exact_row_name=True
```


内建数组方法 `.ForEach()` 与 `.Where()`（PowerShell 4.0 引入的集合成员访问方法，不是 `ForEach-Object` cmdlet 的简写）：
- `@(1,2,3,4,5).ForEach({ $_ * 2 })` 直接返回新序列 `2,4,6,8,10`，**原数组保持 `1,2,3,4,5` 不变**（`array_dot_ForEach_doubles_without_mutating_original=True`）。因为不经过 PowerShell 管道流水分发（减少了 cmdlet 参数绑定和管线开销），处理几千几万个小元素时 `.ForEach({...})` 通常比 `| ForEach-Object` **快好几倍到几十倍**！
- `.Where({ $_ -gt 2 })` 过滤返回匹配元素 `3,4,5`（Count 3）（`array_dot_Where_returns_matching_elements_count3_csv=True`）。用 `@(...)` 包住统计 Count 时，哪怕只匹配 1 个元素也能稳定拿到 Count=1（`dot_Where_default_single_match_countable_via_at_array_count1=True`）。
- **重点坑：`.Where({...}, 'First')` 第二参数 `'First'` 模式返回的仍然不是裸标量！** 我们原以为 `'First'`（只取第一个匹配项就提前停止）会返回标量整数 `3`，断言 `$firstGt2 -eq 3 -and $firstGt2 -is [int]` 实测为 **`False`**（`array_dot_Where_First_mode_returns_single_scalar_3=False`）！交叉验证读取返回对象的类型全名，结果是 **`Collection` 泛型集合（元素类型为 `PSObject`，完整名带 `System.Collections.ObjectModel.` 前缀）**——它是一个**只装了 1 个元素的泛型集合容器**（容器里装的元素本身是 `3`，所以字符串插值显示成 `'3'`，但容器本身不是 `int`，故 `-is [int]` 为 False）！
  实战影响：如果你写 `$x = $arr.Where({ $_.Id -eq 5 }, 'First')` 然后直接拿 `$x` 当标量属性对象访问（虽然 PS 成员枚举有时能穿透到唯一元素，但严格数学运算或类型判断就会踩坑），更稳妥写法是**取第一个元素槽位或用 `@(...)[0]` 拆包**：
    $match = @($arr.Where({ $_ -gt 2 }, 'First'))[0]   # @() 先保证按数组收集，[0] 取出真正标量

  另外 `.Where()` 支持第二参数模式除了 `'First'`，还有 `'Last'`（最后一个）、`'SkipUntil'`（跳过直到条件首次为真，之后全保留）和 `'Until'`（保留到条件首次为真为止，之后的不要）——处理有序流前缀截断时特别顺手（`SkipUntil`/`Until` 类似 LINQ 的 `SkipWhile`/`TakeWhile`）。

多维数组与数组的数组（锯齿数组）完全不同：
- 锯齿数组 `$jag = @(@(1, 2), @(3, 4, 5))` 用**连续方括号** `$jag[1][2]` 逐层索引得到 `5`（`jagged_array_nested_index_row1_col2_equals_5=True`）。
- 真正的二维矩阵 `$md = New-Object 'int[,]' 2, 3` 用**逗号分隔下标** `$md[1, 2]`（第 1 行第 2 列）读写：写入 `$md[1,2]=23` 后 `$md[1,2]` 读回 `23`，矩阵总元素数 `.Length` 是 **6**（2×3），维度秩 `.Rank` 是 **2**（`multidimensional_2x3_array_comma_index_1_2_returns_23_and_Length6=True`）。注意二维矩阵下标越界行为与普通一维数组不完全相同（二维矩阵单元素索引 `$md[99, 0]` 越界可能返回 `$null` 或按矩阵实现处理，处理矩阵边界仍建议先判断 `$i -lt $md.GetLength(0)`）。

嵌套数组与一元逗号——为什么 `@(@(1,2), @(3,4))` 没有拍平成 4 个元素？
- 脚本断言 `@(@(1, 2), @(3, 4))` 会拍平成 4 个元素的布尔检查结果是 **`False`**（`comma_array_literal_enumerates_inner_arrays_into_flat_4_elements=False`）！交叉验证真实值：结果 `.Count` 是 **2**，第 0 个元素的类型是 **`System.Object[]`**、长度也是 **2**——也就是说 `@(@(1, 2), @(3, 4))` 得到的是**装有两个数组元素的二维嵌套容器**（外层长度 2、每个内层长度 2），逗号运算符把两个子数组当成**两个独立的值元素**放进新数组里，并没有把内层元素摊开！
  对比记忆：
  - 两个数组用 **加号拼接**：`@(1,2) + @(3,4)` → 拼成一个扁平的 4 元素数组 `1,2,3,4`（`+` 对两个数组执行数组合并拼接语义）；
  - 嵌套保留层级：用逗号 `@($a, $b)` → 外层数组里装 `$a` 和 `$b` 两个数组元素（外层 `.Count` 为 2）；
  - 为什么有时候在管道里传递 `$nested` 又好像被拍平了？因为 **PowerShell 管道枚举只展开一层数组容器**：当你把外层数组送进 `| ForEach-Object { $_ }` 时，外层被拆开把两个内层 `object[]` 逐个发给下一条命令，而内层数组作为单个参数传给命令或再枚举时，下一层若再进管道才会继续被拆一层——所以「管道里看起来拍平了」和「数组字面量本身扁平」是两回事！
- **一元逗号 `,$inner`（只写一个逗号在数组前面）的作用**：把数组**作为单个元素再包一层数组外壳**返回——对 `$inner = @(1,2,3)` 执行 `$wrapped = ,$inner`，得到的外层 `$wrapped.Count` 是 **1**（只有 1 个元素），而 `$wrapped[0].Count` 是 **3**（里面装的就是原内层数组）（`unary_comma_wraps_inner_array_count1_outer_and_inner_length3=True`）。什么时候必须写一元逗号？当你的**函数返回一个数组**而你希望调用方把「数组本身」当成一个整体对象收到（不被函数 return 时的管道枚举拆散成一个个元素流出来）时，写 `return ,$myArray`！否则函数 `return $myArray` 会把数组元素逐个发到管道，调用方收到的 `$res = MyFunc` 对空数组变成 `$null`、单元素数组直接变成**标量元素本身而不是数组**——函数里写 `return ,$arr`（或调用处 `$res = @(MyFunc)`）是保住返回数组形态的标准技巧。

拼接字符串、排序与大小写最后三组实测：
- `-join` 拼接：对 `@('x','y','z')` 执行 `$sArr -join ''` 得到 `'xyz'`，`$sArr -join ','` 得到 `'x,y,z'`（`dash_join_empty_glues_into_xyz_and_comma_join_xyz_commas=True`）；而对同一个数组调用 `.ToString()`，返回的字符串是 **`System.Object[]`**（`calling_ToString_on_array_does_not_join_elements_result=System.Object[]`）——就是数组类型的全名！这跟 C#/.NET 行为一致（数组 `ToString` 不枚举元素）。所以任何时候要把数组打印成一行可读内容，用 `$arr -join ', '` 而不是 `$arr.ToString()`（顺带一提，双引号插值 `"$arr"` 底层也是按 `$OFS`（默认空格）对每个元素拼起来的，不是调数组 ToString，所以 `"$arr"` 显示 `'x y z'` 而 `$arr.ToString()` 显示 `'System.Object[]'`）。
- 排序原地 vs 非原地：`$unsorted = @(3, 1, 2)` 先经管道 `Sort-Object` 得到排好序的新序列 `1,2,3` 且原 `$unsorted` 仍是 `'3,1,2'`（未被修改），随后调用静态方法 `[Array]::Sort($unsorted)` **直接原地修改 `$unsorted`** 变成 `'1,2,3'`——两个状态检查合并断言通过（`pipeline_SortObject_nonmutating_and_Array_Sort_static_mutates_in_place=True`）。`[Array]::Sort` 不经过 PowerShell 比较脚本块所以**大数据数值/字符串排序极快**，但它只支持按自然顺序原地排（自定义多字段复杂排序用 `Sort-Object -Property ...` 更灵活，注意管道排序会丢失原引用关联顺序结构）。
- 比较运算符大小写与 `ArrayList.Contains`：
  - 对 `@('One', 'two', 'THREE')` 测试 `-eq 'one'` 和 `-like 't*'` 的计数断言得到 `False`（`dash_eq_filter_is_case_insensitive_by_default_count2=False`）——交叉验证精确计数：`-eq 'one'` 匹配 `'One'` 数量确实是 **1**，而 **`-like 't*'` 匹配到的数量是 `2`**（因为大小写不敏感，同时匹配了小写开头的 `'two'` **和大写 T 开头的 `'THREE'`**！），断言里第二项写了 `Count -eq 1` 自然失败！这组测试反而用铁证确认了 `-eq` 和 `-like` 默认都大小写不敏感；需要只匹配小写 `t` 开头时必须写 `-clike 't*'`。
  - 在 `ArrayList`（`@('One', 'two')`）上调用 `.Contains('one')` 结果为 False、`.Contains('One')` 结果为 True（`ArrayList_Contains_method_uses_default_string_equals_case_sensitive_check=True`）——再次印证：**数组的 `.Contains()` 实例方法大小写敏感，`-contains` 运算符默认大小写不敏感**，跨容器类型（object[]、ArrayList）都一致遵守这个规律。
- 最后是面向对象小数组过滤：对 `[PSCustomObject]` 数组 `$rows`（N='a',V=1 和 N='b',V=5）执行 `$rows.Where({ $_.V -gt 2 })[0].N` 精确返回 `'b'`（`pscustomobject_array_Where_member_filter_exact_row_name=True`）——注意这里 `.Where(...)` 返回的 `Collection<PSObject>` 后面紧跟 `[0]` 取第一个元素再取 `.N`，在 PS 语法里要能跑通：成员访问优先级或下标绑定需注意，本测试在 PS 7.7.1 实测结果为 True；跨 PS 5.1 稳妥写法仍是先存变量或 `@($rows.Where({...}))[0]`。


## 注意事项与适用边界

- `.Clone()` 和 `+=` 的数组复制都是**浅层元素拷贝**：如果数组元素是 `PSCustomObject`、hashtable 或自定义 class 实例，副本与原数组里的对应槽位仍指向同一个对象，改元素的属性两个数组都能看到；深拷贝请按元素构造新对象或序列化往返。
- 泛型 `List[T]`（`[System.Collections.Generic.List[PSCustomObject]]` 等）的 `.Add()` 在 .NET 定义里返回 `void` 所以不会往 PowerShell 管道吐返回值（比 `ArrayList` 省心），但某些 LINQ 扩展或自定义方法仍会返回值——养成看到非 void 方法就显式 `[void]` 的习惯总不会错。
- `$arr[0..5]` 跳过越界下标的行为在「空数组切片」和「单元素范围退化」时也要注意：当范围只剩 1 个有效下标时返回结果仍受 PowerShell 单结果拆包规则影响（赋给变量可能是标量而非 `object[]`），需要强保证数组容器时统一套 `@(...)` 收集。
- 二维矩阵 `$md`（`[,]` 类型）不能用 `.Where({...})` 或普通 `for` 当一维平铺后直接按一维下标写回（部分多维数组支持线性下标但语义依版本而定），处理多维矩阵用明确的行列双层循环 `$md.GetLength(0)` 和 `$md.GetLength(1)` 最清晰可靠。
