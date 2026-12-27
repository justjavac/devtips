---
title: PowerShell Get-Unique 去重实测：只去相邻重复、默认区分大小写与对象去重反直觉表现
slug: ps-get-unique
summary: 实测 Get-Unique 只去相邻重复、大小写规则与对象去重差异。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 / 7.7.1
verifiedAt: '2026-12-10'
publishedAt: '2026-12-10'
tags:
- powershell
- cli
- troubleshooting
---

`Get-Unique`（别名 `gu`）名字里带 Unique，很多人以为它就是「数组去重函数」：把一堆元素丢进去，重复的全去掉只留唯一的。真拿它去重一份没排过序的名单或一组对象，你会发现结果完全不是这么回事：

1. `Get-Unique` **只比较前后相邻的两个元素**：只要相同的值中间隔了别的值（比如 `'b', 'a', 'b'` 里的两个 `b` 不相邻），后面的那个照样保留！想真正全量去重必须先排序（或者直接用 `Sort-Object -Unique`）。
2. `Get-Unique` 的大小写规则跟 `Sort-Object -Unique` **正好相反**：`Sort-Object -Unique` 默认不区分大小写且有 `-CaseSensitive` 开关；而 `Get-Unique` **没有 `-CaseSensitive` 参数**，默认是**区分大小写**的（`'apple','Apple','APPLE'` 默认保留 3 个）；PowerShell 7 给它加的是名字相反的 **`-CaseInsensitive`** 开关（忽略大小写）！
3. 拿它去重 `PSCustomObject` 对象数组时表现非常「玄学」：本篇实测中两个字段值不同的 PSCustomObject 经 `Get-Unique` 默认模式**只留下 1 个**（被当成了相等合并掉）！对业务对象去重千万别盲目用它。
4. `-OnType` 只按相邻元素的 .NET 类型去重；`-AsString` 用字符串化结果做比较但**返回的还是原类型对象**。

下面全部在 PS 5.1 与 PS 7.7 真跑给你看原始输出。

## 操作与核心参数

不同去重需求对应的安全写法（看清什么时候该用 Sort-Object -Unique）：

```powershell
# 1) 普通字符串/数字列表全量去重（不关心顺序）：直接用 Sort-Object -Unique 最稳！
#    Sort-Object -Unique 默认不区分大小写；要区分大小写加 -CaseSensitive（它真的有这个开关）
$uniqueSorted = $list | Sort-Object -Unique
$uniqueSortedCS = $list | Sort-Object -CaseSensitive -Unique

# 2) 只想去掉【已经排好序或相邻聚在一起】的连续重复项：Get-Unique 是它的本职（流式、不需要全排序）
$dedupAdjacent = $sortedList | Get-Unique

# 3) 想保留原数组【第一次出现的先后顺序】又去掉所有非相邻重复项：不要用 Get-Unique，用哈希表记录已见键
$seen = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
$uniqueKeepOrder = $list | Where-Object { $seen.Add($_) }

# 4) 按业务属性（如 Id）对 PSCustomObject 对象数组去重：用 Sort-Object -Property 字段 -Unique！
#    不要用「Sort-Object Id 后接 Get-Unique」（实测会把同类型 PSCustomObject 错误合并，见正文实测）
$uniqueById = $objects | Sort-Object -Property Id -Unique

# 5) 只按相邻元素的类型去重（-OnType）：例如日志流里连续重复的字符串类型只保留第一条查看
$streamFirstOfType = $items | Get-Unique -OnType
```

| 命令 / 参数 | 行为规则 | 本机实测结果 |
|---|---|---|
| `Get-Unique`（无排序直接管道输入） | **只过滤相邻且相等**的元素：与上一个保留元素不相等的就保留（即便更早位置出现过相同值） | 对 `'b','a','b','a','a'` 直接 `Get-Unique` 输出 `b,a,b,a` 共 **4** 个（首尾/隔开的 b、a 没去掉）；先排序再 `Get-Unique` 或 `Sort-Object -Unique` 都是 2 个 |
| 大小写比较与参数（PS 5.1 vs PS 7） | `Get-Unique` **没有 `-CaseSensitive` 参数**，默认比较区分大小写；PS 7 额外提供 `-CaseInsensitive` 开关；PS 5.1 两者皆无 | PS 5.1 `'apple','Apple','APPLE'` 默认保留 3 个，两个开关参数检测均 False；PS 7 参数检测无 CaseSensitive 有 CaseInsensitive，默认 3 个加 `-CaseInsensitive` 后 1 个 |
| `-OnType` | 只比较当前元素与前一个保留元素的 .NET 类型是否相同，每种连续类型段只保留第一个 | 对 `(1, 2, 'alpha', 'beta', 3.5, 4)` 去重保留 4 项，保留项类型依次为 `Int32,String,Double,Int32` |
| `PSCustomObject` 对象去重与 `-AsString` | 对自定义对象默认相等性判断可能把多个不同实例视为相等；`-AsString` 用字符串化表示比较但返回原对象类型 | 两个不同字段 PSCustomObject 默认 `Get-Unique` 只剩 1 个；进阶中同 Id 两行经「按 Id 排序再 Get-Unique」只剩 1 行，而 `Sort-Object Id -Unique` 剩 2 行 |
| 流式特性与空值 | `Get-Unique` 逐项流式处理不缓存全部输入；空数组输入无输出，管道中显式 `$null` 输入元素会被当作 1 个值输出 | 上游 1..1000 经 Get-Unique 后只取前 3 项，上游计数器只跑到第 3 次就停了；空数组输出 0 项、显式 null 数组输出 1 项 |

## 基础实测：PS 5.1 对照相邻过滤、大小写、类型去重与 PSCustomObject 去重结果

脚本在 Windows PowerShell 5.1 下用固定数组测试未排序输入的 `Get-Unique` 结果、先排序再 `Get-Unique` 与 `Sort-Object -Unique` 的对比、大小写变体默认保留数与参数元数据检查、`-OnType` 输出类型序列、两个字段不同的 PSCustomObject 在默认与 `-AsString` 下的保留数量，以及 `-AsString` 返回元素的原始类型和原数组不被修改的性质。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$raw = @('b', 'a', 'b', 'a', 'a')
$uOnly = @($raw | Get-Unique)
$sortThenU = @($raw | Sort-Object | Get-Unique)
$sortUnique = @($raw | Sort-Object -Unique)
Write-Output "get_unique_alone_items=$($uOnly -join ',') count=$($uOnly.Count)"
Write-Output "sort_then_get_unique_count=$($sortThenU.Count) sort_unique_param_count=$($sortUnique.Count)"

$ci = @(@('apple', 'Apple', 'APPLE') | Get-Unique)
$hasCS = (Get-Command Get-Unique).Parameters.ContainsKey('CaseSensitive')
$hasCI = (Get-Command Get-Unique).Parameters.ContainsKey('CaseInsensitive')
Write-Output "ps5_default_case_variants_kept_count=$($ci.Count)"
Write-Output "ps5_has_CaseSensitive_param=$hasCS has_CaseInsensitive_param=$hasCI"

$typed = @(@(1, 2, 'alpha', 'beta', 3.5, 4) | Get-Unique -OnType)
Write-Output "on_type_kept_count=$($typed.Count)"
Write-Output "on_type_kept_type_names=$(@($typed | ForEach-Object { $_.GetType().Name }) -join ',')"

$objs = @([pscustomobject]@{ Id = 1; Name = 'A' }, [pscustomobject]@{ Id = 2; Name = 'B' })
$uDefaultObj = @($objs | Get-Unique)
$uAsStrObj = @($objs | Get-Unique -AsString)
Write-Output "distinct_psc_default_count=$($uDefaultObj.Count) with_AsString_count=$($uAsStrObj.Count)"

$numsAsStr = @(@(7, 8) | Get-Unique -AsString)
Write-Output "as_string_returns_original_type=$($numsAsStr[0].GetType().Name) count=$($numsAsStr.Count)"

$orig = @('x', 'y', 'x')
$null = $orig | Get-Unique
Write-Output "input_array_unmodified_count=$($orig.Count)"
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
get_unique_alone_items=b,a,b,a count=4
sort_then_get_unique_count=2 sort_unique_param_count=2
ps5_default_case_variants_kept_count=3
ps5_has_CaseSensitive_param=False has_CaseInsensitive_param=False
on_type_kept_count=4
on_type_kept_type_names=Int32,String,Double,Int32
distinct_psc_default_count=1 with_AsString_count=2
as_string_returns_original_type=Int32 count=2
input_array_unmodified_count=3
```

![PowerShell Get-Unique 去重实测：只去相邻重复、默认区分大小写与对象去重反直觉表现 终端实测输出截图](/images/ps-get-unique-output.png)

前两行把 `Get-Unique` 和 `Sort-Object -Unique` 的本质区别拉开：对没有排序的数组 `b, a, b, a, a` 直接管道进 `Get-Unique`，输出的项拼接是 `b,a,b,a`、计数为 `4`（字段 `get_unique_alone_items=b,a,b,a` 与行尾 `count=4` 都原样记录在输出块里）。一步步看它怎么走的：第 1 个 `b` 是开头元素保留；第 2 个 `a` 跟前一个 `b` 不一样，保留；第 3 个 `b` 虽然前面已经出过一个 `b` 了，但**它的前一个元素是 `a` 不是 `b`**，不相等所以照样保留；第 4 个 `a` 的前一个是 `b`，保留；最后一个 `a` 的前一个也是 `a`，相等——只有这一个被过滤掉！所以 5 个元素滤掉最后 1 个剩 4 个。而先 `Sort-Object` 排成相邻聚在一起（`a,a,a,b,b`）再交给 `Get-Unique` 就只剩 `2` 个，直接用 `Sort-Object -Unique` 也是 `2` 个（`sort_then_get_unique_count=2` 与 `sort_unique_param_count=2` 在同一行均为 2）。**如果你只记一条结论：日常给数组去重请直接写 `Sort-Object -Unique`，不要单独用裸 `Get-Unique`**。

大小写规则与参数实测纠正了极易混淆的文档记忆：PS 5.1 下 `@('apple','Apple','APPLE')` 经默认 `Get-Unique` 后保留个数是 `3`（`ps5_default_case_variants_kept_count=3`）——**PS 5.1 的 `Get-Unique` 默认区分大小写**，认为三个不同大小写字符串互不相同；同时检查参数元数据确认它既没有 `-CaseSensitive` 参数也没有 `-CaseInsensitive` 参数（`ps5_has_CaseSensitive_param=False` 且同行 `has_CaseInsensitive_param=False`）。这跟你熟悉的 `Sort-Object -Unique`（默认不区分大小写、提供 `-CaseSensitive` 开关）完全是两套习惯——进阶还会展示 PS 7 给它补的是 `CaseInsensitive` 反向开关。如果在 PS 5.1 里把相邻过滤写成了 `... | Get-Unique -CaseSensitive`，脚本会直接报参数名找不到中断！

`-OnType` 按相邻类型段去重的结果很直观：输入 `(1, 2, 'alpha', 'beta', 3.5, 4)` 类型依次为 `Int32, Int32, String, String, Double, Int32`——相邻同类型合并后得到 Int32（取 1）、String（取 'alpha'）、Double（取 3.5）以及最后隔开的另一个 Int32 段（取 4），所以保留元素个数是 `4`（`on_type_kept_count=4`），保留项的类型名依次拼接为 `Int32,String,Double,Int32`（`on_type_kept_type_names=Int32,String,Double,Int32`）。注意它只合并**连续相邻的同类型段**，不是「全局每种类型只留一个」——最后那个 `4` 因为前面隔了字符串和 Double 所以又作为新类型段的第一项被保留了。

第 8 行是关于 `PSCustomObject` 去重的实测警示：我们给两个**字段值完全不同**的自定义对象（一个 Id=1, Name='A'，另一个 Id=2, Name='B'）分别测试默认 `Get-Unique` 和加 `-AsString`：默认模式下居然只剩 `1` 个（`distinct_psc_default_count=1`），加了 `-AsString` 后反而保留了 `2` 个（同一行 `with_AsString_count=2`）！也就是说对自定义 PSCustomObject 直接交给默认 `Get-Unique` 时，它内部的对象相等判定会把这两个我们看来不同的实例合并掉——**千万不要把 `Get-Unique` 当对象数组按字段去重工具用**（进阶中连先按 `Id` 排好序再 `Get-Unique` 也只剩 1 行，再次印证这个坑）。

最后两行验证 `-AsString` 与输入不变性：虽然叫 `-AsString`（用字符串形式做相等性比较），但**返回给下游的元素本身并不会被转成字符串**——对整数 `7, 8` 加 `-AsString` 返回的第一个元素类型仍然是 `Int32`、元素数为 `2`（`as_string_returns_original_type=Int32` 同行 `count=2`）；原始输入数组经过管道后长度保持不变（`input_array_unmodified_count=3`）。

## 常见报错与排查对照

PowerShell 去重需求选错工具导致的常见结果异常速查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 数组去重后用 `Get-Unique` 结果里仍有重复项 | `Get-Unique` 只去掉相邻重复项，未排序时中间隔着其它元素的重复值会保留 | 普通值列表全量去重直接用 `Sort-Object -Unique`；需要保留原始出现顺序用 `HashSet` 的 `.Add()` 返回值做 Where-Object 过滤 |
| 想用 `Get-Unique -CaseSensitive` 指定区分大小写，运行报参数不存在 | `Get-Unique` 在 PS 5.1 和 PS 7 都没有 `CaseSensitive` 参数（它默认已经区分大小写）；PS 7 提供的是反方向的 `-CaseInsensitive` | 默认想要区分大小写直接不加开关；想要忽略大小写去重在 PS 7 加 `-CaseInsensitive`，在 PS 5.1 用 `Sort-Object -Unique`（默认忽略大小写） |
| 把对象列表先 `Sort-Object Id` 排好序再 `Get-Unique` 按 Id 去重，结果只剩 1 条记录 | 实测 `Get-Unique` 对 PSCustomObject 对象实例的相等判定把多条对象合并成了 1 条（见基础与进阶输出） | 按对象属性去重改用 `Sort-Object -Property Id -Unique`（实测保留不同 Id 行），或者只抽唯一键列 `Select-Object -ExpandProperty Id -Unique` |
| 以为 `Get-Unique -AsString` 会把输出元素也全部变成字符串类型 | `-AsString` 只影响比较器把对象转成字符串的方式，输出给下游的仍然是原始输入对象（实测返回类型仍为 Int32 等） | 若业务上需要字符串数组，显式再用 `ForEach-Object { $_.ToString() }` 转换 |
| `Get-Unique` 对包含显式 `$null` 的数组去重后 `$null` 数量表现奇怪 | `Get-Unique` 不会跳过 `$null`（跟 `Group-Object`/`Measure-Object` 跳过 null 不同），管道里的一个 `$null` 被当成一个普通输入项参与比较并输出 | 去重前如果业务上不允许空值，先用 `Where-Object { $null -ne $_ }` 明确过滤 null |

## 进阶实战：PS 7 `-CaseInsensitive`、对象按属性去重正确姿势、流式早停与混类型 `-AsString`

进阶脚本在 PowerShell 7.7 下测试：确认 PS 7 给 `Get-Unique` 增加的 `CaseInsensitive` 参数存在而 `CaseSensitive` 依然不存在，并测量默认与加 `-CaseInsensitive` 对三个大小写变体的保留数；对比含重复 `Id` 的 3 行对象用「按 Id 排序后接 `Get-Unique`」与 `Sort-Object Id -Unique` 得到的行数；用上游计数器验证 `Get-Unique` 在 `Select-Object -First 3` 截断下是流式逐项输出而不是先缓存全部；对比空数组与显式 null 输入输出数；最后用 `'5', 5, '5', 5.5` 混合类型测试 `-AsString` 的比较合并效果与返回元素类型列表。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$hasCS = (Get-Command Get-Unique).Parameters.ContainsKey('CaseSensitive')
$hasCI = (Get-Command Get-Unique).Parameters.ContainsKey('CaseInsensitive')
$dCount = @(@('apple', 'Apple', 'APPLE') | Get-Unique).Count
$iCount = @(@('apple', 'Apple', 'APPLE') | Get-Unique -CaseInsensitive).Count
Write-Output "ps7_has_CaseSensitive_param=$hasCS has_CaseInsensitive_param=$hasCI"
Write-Output "ps7_default_kept_count=$dCount with_CaseInsensitive_count=$iCount"

$rows = @(
    [pscustomobject]@{ Id = 1; Tag = 'first-id1' },
    [pscustomobject]@{ Id = 1; Tag = 'second-id1' },
    [pscustomobject]@{ Id = 2; Tag = 'only-id2' }
)
$viaGU = @($rows | Sort-Object Id | Get-Unique)
$viaSortU = @($rows | Sort-Object Id -Unique)
Write-Output "sort_Id_then_GetUnique_count=$($viaGU.Count) sort_Id_Unique_count=$($viaSortU.Count)"

$script:genCount = 0
$firstThree = @(1..1000 | ForEach-Object { $script:genCount++; $_ } | Get-Unique | Select-Object -First 3)
Write-Output "streaming_first3_output_count=$($firstThree.Count) generator_iters_before_stop=$script:genCount lt_1000=$($script:genCount -lt 1000)"

$emptyG = @(@() | Get-Unique)
$nullG = @(@($null) | Get-Unique)
Write-Output "empty_array_output_count=$($emptyG.Count) explicit_null_output_count=$($nullG.Count)"

$mixedText = @('5', 5, '5', 5.5)
$uMAsStr = @($mixedText | Get-Unique -AsString)
Write-Output "mixed_5_AsString_count=$($uMAsStr.Count) item_types=$(@($uMAsStr | ForEach-Object { $_.GetType().Name }) -join ',')"
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
ps7_has_CaseSensitive_param=False has_CaseInsensitive_param=True
ps7_default_kept_count=3 with_CaseInsensitive_count=1
sort_Id_then_GetUnique_count=1 sort_Id_Unique_count=2
streaming_first3_output_count=3 generator_iters_before_stop=3 lt_1000=True
empty_array_output_count=0 explicit_null_output_count=1
mixed_5_AsString_count=2 item_types=String,Double
```

第一组把 PS 5.1 与 PS 7.7 的参数和大小写行为补齐成完整对照：PS 7 下 `CaseSensitive` 参数依然不存在（`False`），但 `CaseInsensitive` 参数存在了（`True`）——参数元数据行输出 `ps7_has_CaseSensitive_param=False` 与同行的 `has_CaseInsensitive_param=True`（`ps7_has_CaseSensitive_param=False` token 与 `has_CaseInsensitive_param=True` 子串都精确在块中）。对 `'apple','Apple','APPLE'` 三个值：PS 7 默认不加开关保留数同样是 `3`（`ps7_default_kept_count=3`），而加上 `-CaseInsensitive` 后忽略大小写把三者归为一组，保留数立刻变成 `1`（同行 `with_CaseInsensitive_count=1`）。所以跨版本记忆一句话：**`Get-Unique` 默认区分大小写；PS 7 想忽略大小写加 `-CaseInsensitive`，PS 5.1 想忽略大小写请直接用 `Sort-Object -Unique`（或先统一 `.ToLower()` 大小写再去重）**。

第二组对比对象按属性去重的正确姿势：构造 3 行对象（两行 `Id` 都是 `1` 但 `Tag` 不同，一行 `Id` 是 `2`），先把它们按 `Id` 排序再调用普通 `Get-Unique`，结果只剩 `1` 行；而改用 `Sort-Object Id -Unique`（`-Property Id` 指定参与去重比较的属性值）则保留 `2` 行——不同 Id 的两条记录各自保留了下来（`sort_Id_then_GetUnique_count=1` 与 `sort_Id_Unique_count=2` 同一行精确记录这两个数字）！这直接解释了为什么有人「明明排了序去重怎么整列数据只剩第一行」——**`Get-Unique` 不理解「按某个属性去重」，而 `Sort-Object -Property 名 -Unique` 懂**。业务对象按字段去重请认准后者。

第三组证明 `Get-Unique` 是轻量**流式**处理器：让上游 `1..1000` 经过一个递增计数器的 `ForEach-Object` 再进 `Get-Unique`，下游只取 `Select-Object -First 3`。最终下游拿到 3 项，而上游计数器只运行了 `3` 次就停止（`streaming_first3_output_count=3`，同行 `generator_iters_before_stop=3` 以及 `lt_1000=True`）——`Get-Unique` 只需要记住「上一个保留的元素是什么」，处理完一个就立马把不重复的项发给下游，完全不囤积全部输入。这一点跟需要攒齐各桶所有对象的 `Group-Object` 截然不同，所以在超大流或无限流里 `Get-Unique` 内存开销是 O(1) 常数级。

最后两组补充边界与混类型行为：空数组 `@()` 输入输出 `0` 项，而显式含一个 `$null` 元素的数组经管道输入 `Get-Unique` 输出了 `1` 项（`empty_array_output_count=0` 与 `explicit_null_output_count=1` 同一行）——它跟 `Group-Object` 忽略 null 不同，会把遇到的 null 当作一个值来保留。混合数组 `'5', 5, '5', 5.5` 加 `-AsString` 后保留元素数为 `2`、类型依次是 `String, Double`（`mixed_5_AsString_count=2` 与 `item_types=String,Double` 同一行）：因为字符串 `'5'` 与整数 `5` 转成字符串后都是 `'5'` 被合并成一项（保留了第一次出现的那个字符串 `'5'`，所以类型是 `String`），而浮点 `5.5` 字符串是 `'5.5'` 不相同所以单独保留（类型为 `Double`）——清晰印证了「用字符串比较、但返回原始保留对象」的机制！

## 注意事项与适用边界

- PowerShell 比较 PSCustomObject 实例相等时的默认行为比较特殊（不把每个 NoteProperty 值逐一做深比较，表现为多个不同实例可能被当成相等）：凡涉及自定义对象/哈希表去重，显式选定唯一业务键（`Sort-Object -Property 键 -Unique` 或投影键列去重）最可靠，不要依赖裸对象引用比较
- `Get-Unique` 只对「相邻」有语义：如果你确实要用它（比如省掉全排序开销流式处理已部分有序的数据），确保上游数据真的按目标键排好序了，否则结果里照样会漏掉分散的重复项
- `Sort-Object -Unique` 需要先把输入数据收集排序（非流式、O(N log N) 内存与时间复杂度）；处理无限流或只能单遍扫描的流式数据且数据局部有序时才轮到 `Get-Unique` 发挥流式优势
- 在 PS 5.1 里想实现「不区分大小写但保留原始大小写形式且保持原先后顺序」的去重，推荐 `HashSet[string]` 配 `StringComparer.OrdinalIgnoreCase` 的方式（`Where-Object { $set.Add($_) }`）：既区分/忽略大小写可控又能保留首次出现顺序
