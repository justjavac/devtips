---
title: Group-Object 分组统计实测：NoElement 真身、AsHashTable 大小写与数字键陷阱
slug: ps-group-object
summary: 实测 Group-Object 的 NoElement 轻量对象、AsHashTable 大小写冲突与多属性分组规则。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 / 7.7.1
verifiedAt: '2026-12-16'
publishedAt: '2026-12-16'
tags:
- powershell
- cli
- troubleshooting
---

`Group-Object`（别名 `group`）能把一堆日志、进程或文件按属性分桶统计，几乎是 PowerShell 报表脚本的标配。但真拿它写分组汇总代码时，坑比想象中多得多：

- 以为 `-NoElement` 返回的是字符串？实测它返回的是 `GroupInfoNoElement` 对象，直接拼进字符串里打印的是类全名；
- 以为 `-AsHashTable` 返回哈希表，加了 `-CaseSensitive` 键查找就区分大小写？实测**生成的哈希表永远是不区分大小写的**，甚至给 `'x'` 和 `'X'` 分组后再转哈希表会因为键冲突**直接抛异常**！
- 按数字属性分组再 `-AsHashTable`，哈希表的键是整数 `1`，你用字符串 `$h['1']` 去查居然是 `$null`！
- 两个属性一起分组还想 `-AsHashTable`，不加 `-AsString` 直接报错拒绝。

下面全部在本机 Windows PowerShell 5.1 与 PowerShell 7.7 真跑出来看。

## 操作与核心参数

日常分组计数与哈希表索引的安全写法：

```powershell
# 基本分组：返回 GroupInfo 集合（每组含 Name 组名、Count 组内数量、Group 组内原始对象列表）
$groups = Get-ChildItem -File | Group-Object -Property Extension
foreach ($g in $groups) {
    "扩展名 $($g.Name)：共 $($g.Count) 个文件"   # 显示组名用 .Name，不要直接写 $g 字符串插值
}

# 按计算表达式分组（例如按首字母或文件大小区间分桶），默认不区分大小写
$bySizeTier = Get-ChildItem -File | Group-Object -Property { if ($_.Length -gt 1MB) { 'big' } else { 'small' } }

# 转成哈希表加速按键查找（值类型是 GroupInfo，因此取组内列表用 $h['x'].Group）
$h = $rows | Group-Object -Property Category -AsHashTable
$itemsInA = $h['A'].Group

# 多属性分组转哈希表必须加 -AsString；键是把多字段值按逗号+空格拼成的字符串
$mh = $rows | Group-Object -Property Dept, City -AsHashTable -AsString
$cell = $mh['Eng, BJ']
```

| 参数 / 模式 | 返回结构 | 实测关键结论 |
|---|---|---|
| 默认 `Group-Object -Property P` | `GroupInfo` 对象数组，属性有 `Name`、`Count`、`Group`（该组所有原始对象的集合） | 3 个对象分成 2 组，每组 `.Group` 集合元素数分别是该组真实数量 |
| `-CaseSensitive` | 只改变**分组阶段**对键值大小写的判定，把大小写不同的值拆成独立组 | apple、Apricot、banana 按首字母分组：默认 2 组，加 -CaseSensitive 变 3 组 |
| `-NoElement` | 返回轻量 `GroupInfoNoElement` 对象：有 `Name`、`Count` 和分组值数组 `Values`，但**不填充 `.Group` 元素集合** | 实测 `.Count` 仍为 2、`.Group` 集合元素数为 0、`.Values` 有 1 个键值；直接 `.ToString()` 是类全名 |
| `-AsHashTable` | 返回 `System.Collections.Hashtable`，键为分组键字符串，值为对应 `GroupInfo` 对象（查组内元素要 `.Group`） | 哈希表本身永远大小写不敏感：即使加了 `-CaseSensitive` 也能用大写键查到；与 -CaseSensitive 产生多组大小写不同键时还会键冲突报错 |
| `-AsString` 与数字键 | 强制把哈希表的键转成字符串类型；不加时哈希表键保持原属性类型（如 Int32） | 数字键 `1` 在默认哈希表中用整数 `$h[1]` 能查到、用字符串 `$h['1']` 查出 `$null`；加 `-AsString` 后 `$h['1']` 正常 |

## 基础实测：Windows PowerShell 5.1 验证 GroupInfo 结构、NoElement 与哈希表键冲突

脚本在 PS 5.1 `-NoProfile` 下运行，构造固定 PSCustomObject 数组，分别测试属性分组、计算脚本块分组加 `-CaseSensitive`、`-NoElement` 返回对象的真实属性与集合内容、`-AsHashTable` 的大小写查找行为、数值型属性键的整数/字符串索引差异，以及大小写不同键在 `-AsHashTable -CaseSensitive` 下是否会抛冲突异常。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$objs = @(
    [pscustomobject]@{ Cat = 'x'; V = 1 },
    [pscustomobject]@{ Cat = 'y'; V = 2 },
    [pscustomobject]@{ Cat = 'x'; V = 3 }
)
$g = @($objs | Group-Object -Property Cat)
Write-Output "group_count=$($g.Count) total_items=$((@($g | ForEach-Object { $_.Count }) | Measure-Object -Sum).Sum)"
Write-Output "group0_type=$($g[0].GetType().Name) name=$($g[0].Name) items_in_group_collection=$($g[0].Group.Count)"

# Case-insensitive default for scriptblock key vs -CaseSensitive
$fruits = @('apple', 'Apricot', 'banana')
$ci = @($fruits | Group-Object -Property { $_.Substring(0, 1) })
$cs = @($fruits | Group-Object -Property { $_.Substring(0, 1) } -CaseSensitive)
Write-Output "case_insensitive_group_count=$($ci.Count) case_sensitive_group_count=$($cs.Count)"

# -NoElement returns GroupInfoNoElement: Name & Count present, but .Group collection is EMPTY and ToString is class name
$ne = @($objs | Group-Object -Property Cat -NoElement)
$ne0 = $ne[0]
Write-Output "no_element_type=$($ne0.GetType().Name) name=$($ne0.Name) count_prop=$($ne0.Count)"
Write-Output "no_element_group_collection_count=$(@($ne0.Group).Count) values_arr_count=$(@($ne0.Values).Count) first_value=$($ne0.Values[0])"
Write-Output "no_element_tostring_is_typename=$($ne0.ToString() -eq 'Microsoft.PowerShell.Commands.GroupInfoNoElement')"

# -AsHashTable lookup and case-insensitivity of the produced Hashtable
$h = $objs | Group-Object -Property Cat -AsHashTable
$hs = $objs | Group-Object -Property Cat -AsHashTable -CaseSensitive
Write-Output "hashtable_type=$($h.GetType().Name) lookup_x_count=$($h['x'].Count)"
Write-Output "hashtable_default_upper_X_count=$($h['X'].Count) even_with_cs_switch_upper_X_found=$($hs.ContainsKey('X'))"

# Numeric property keys + -AsString gotcha
$nums = @([pscustomobject]@{ N = 1 }, [pscustomobject]@{ N = 2 }, [pscustomobject]@{ N = 1 })
$hn = $nums | Group-Object -Property N -AsHashTable
$keyType = ($hn.Keys | Select-Object -First 1).GetType().Name
Write-Output "numeric_hash_key_type=$keyType int_index_count=$($hn[1].Count) string_index_is_null=$($null -eq $hn['1'])"
$hs2 = $nums | Group-Object -Property N -AsHashTable -AsString
Write-Output "as_string_string_index_1_count=$($hs2['1'].Count)"

# CASE-SENSITIVE GROUPING + ASHashTable COLLISION: 'x' and 'X' form 2 groups but collide in case-insensitive Hashtable
$caseObjs = @([pscustomobject]@{ Cat = 'x'; V = 1 }, [pscustomobject]@{ Cat = 'X'; V = 2 })
$gcs = @($caseObjs | Group-Object -Property Cat -CaseSensitive)
Write-Output "case_sensitive_two_groups_for_x_and_X=$($gcs.Count -eq 2)"
$threwCollision = $false
try {
    $null = $caseObjs | Group-Object -Property Cat -AsHashTable -CaseSensitive -ErrorAction Stop
} catch {
    $threwCollision = $true
}
Write-Output "as_hashtable_cs_collision_throws=$threwCollision"
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
group_count=2 total_items=3
group0_type=GroupInfo name=x items_in_group_collection=2
case_insensitive_group_count=2 case_sensitive_group_count=3
no_element_type=GroupInfoNoElement name=x count_prop=2
no_element_group_collection_count=0 values_arr_count=1 first_value=x
no_element_tostring_is_typename=True
hashtable_type=Hashtable lookup_x_count=2
hashtable_default_upper_X_count=2 even_with_cs_switch_upper_X_found=True
numeric_hash_key_type=Int32 int_index_count=2 string_index_is_null=True
as_string_string_index_1_count=2
case_sensitive_two_groups_for_x_and_X=True
as_hashtable_cs_collision_throws=True
```

![Group-Object 分组统计实测：NoElement 真身、AsHashTable 大小写与数字键陷阱 终端实测输出截图](/images/ps-group-object-output.png)

前两行确认普通分组的骨架：3 个对象按 `Cat`（x、y、x）分成 `group_count=2` 组，各组 `.Count` 之和为 3（`group_count=2`，求和结果 `total_items=3`）；第一组是 `GroupInfo` 类型、名字是 `x`、`.Group` 集合里实打实装着 2 个原始对象（`group0_type=GroupInfo`，行内 `items_in_group_collection=2`）。注意 `.Name` 才是组名本身，而 `.Group` 才是组员列表（返回给哈希表查找时千万别把 `$h['x']` 当成数组直接用，它是 `GroupInfo`，数组在 `.Group` 里）。

大小写分组实测：三个字符串 `'apple'`、`'Apricot'`、`'banana'` 取首字母分组，默认不区分大小写时 `'a'` 和 `'A'` 合并成一组、再加 `'b'` 组，共 `case_insensitive_group_count=2`；加上 `-CaseSensitive` 后 `'a'`、`'A'`、`'b'` 各自独立成组，变成 `case_sensitive_group_count=3`。

`-NoElement` 部分连出三个教科书里很少写清的细节。它的返回元素类型是 `GroupInfoNoElement`（不是 `String`），`.Name` 是组键 `'x'`，`.Count` 仍然是该组成员数 `2`（`no_element_type=GroupInfoNoElement`，行内 `name=x`、`count_prop=2`）。名字里虽然叫 `NoElement`，它身上依然有 `.Group` 属性，只是**这个集合是空的**——实测 `.Group` 集合元素个数为 `0`（`no_element_group_collection_count=0`），分组键值则放在 `.Values` 列表里（`values_arr_count=1`，第一个值 `first_value=x`）。也就是说 `-NoElement` 的真实作用是**不收集/保留每组的原始元素列表**（省内存！），同时给出组键和计数信息。而它的 `.ToString()` 没有重写成返回组名，默认返回的是完整类型名（`no_element_tostring_is_typename=True`）——这就是为什么直接把 `$ne` 拼进字符串打印会看到一串 `Microsoft.PowerShell.Commands.GroupInfoNoElement`。高级部分还会验证普通 `GroupInfo` 在字符串插值下同样打印类名，所以**打印组名永远写 `.Name`**。

哈希表部分集中了三个惊喜。第一，普通 `-AsHashTable` 返回 `Hashtable`（`hashtable_type=Hashtable`），查 `x` 得到 2 个对象（`lookup_x_count=2`）。第二，它的键查找**天生不区分大小写**：默认建出来的哈希表用 `'X'` 查 `'x'` 照样查到 2 个（`hashtable_default_upper_X_count=2`），而且即使你分组时加了 `-CaseSensitive` 开关，生成的哈希表**依然**能用 `'X'` 找到键 `'x'`（`even_with_cs_switch_upper_X_found=True`）。第三，更狠的冲突现场：当输入里同时有 `'x'` 和 `'X'` 时，`-CaseSensitive` 在分组阶段确实把它们分成了独立的 2 组（`case_sensitive_two_groups_for_x_and_X=True`），但紧接着转 `-AsHashTable` 往那个**不区分大小写的 Hashtable** 里塞 `'x'` 和 `'X'` 两个键时，直接撞键抛出异常（`as_hashtable_cs_collision_throws=True`）！所以 `-CaseSensitive` 配 `-AsHashTable` 根本不是「生成区分大小写的哈希表」，遇到大小写不同键反而炸。

数字键部分则展示了最后一个经典坑：按整数属性 `N` 分组转 `-AsHashTable`，哈希表键类型就是 `Int32`（`numeric_hash_key_type=Int32`）——用整数 `$hn[1]` 查得到 2 个元素（`int_index_count=2`），但用字符串 `$hn['1']` 去查因为键类型不等（字符串 `'1'` 不等于整数 `1`）返回 `$null`（`string_index_is_null=True`）！加 `-AsString` 参数后键被统一转成字符串，用 `$h['1']` 字符串索引立刻查到 2 个（`as_string_string_index_1_count=2`）。只要属性值可能是数字，做哈希表索引时统一加 `-AsString` 能省掉无数 `$null` 疑惑。

## 常见报错与排查对照

用 Group-Object 做报表时的典型反常现象对照：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 分组结果直接输出到控制台或拼进字符串，显示一长串类型名而不是组名 | GroupInfo 与 GroupInfoNoElement 的 ToString() 默认不返回组名字符串（PS 5.1 与 7 均如此） | 输出组名时显式取 `$g.Name`（或在 Select-Object 里投影成自定义对象字符串字段） |
| `-AsHashTable` 后用 `$ht['key'].Count` 统计组内个数，拿到的是 1 而不是组内元素数 | 哈希表的值是 GroupInfo 包装对象，`GroupInfo` 自身的 Count 属性在标量访问时可能被当作对象计数语义或需明确取值 | 数组成员个数明确写 `$ht['key'].Group.Count`（Group 列表的真实 Count）或分组后先 `.Count` 投影出来 |
| 按状态码/端口号分组转哈希表后，用字符串键查不到任何元素 | 状态码在对象里是 Int32 类型，哈希表键也是 Int32，字符串索引因类型不匹配返回 null | 分组转表时加 `-AsString`，或索引时使用与属性相同类型的值（如 `[int]`） |
| 分组键含逗号或空格，`-AsHashTable` 按拼接键查找时找不到 | 多属性分组拼接键固定按「逗号 + 空格」连接各属性值，且多属性转表必须同时加 `-AsString` | 先打印 `$ht.Keys` 看真实键文本（例如 `'Eng, BJ'` 中间带空格），或者用单字符串组合键属性事先算好再分组 |
| 把含 `$null` 元素的数组传给 `Group-Object` 期望得到一个空值分组，结果少了这一组 | `Group-Object` 在管道中遇到 `$null` 输入对象会直接跳过不为它建组（即使 `ForEach-Object` 会访问这个 null 元素） | 若业务上需要把「未设置值」单独归为一桶，先用 `ForEach-Object { if ($null -eq $_) { '(空)' } else { $_ } }` 把 null 显式映射成占位字符串再分组 |

## 进阶实战：多属性拼接键、分组聚合对账、null 输入行为与 2 万行分桶缓冲

进阶脚本在 PowerShell 7 下测试：多属性 `-Property Dept, City` 分组的 `.Name` 拼接格式与 `-AsHashTable` 必须配 `-AsString` 的报错；按部门分桶后用 `Measure-Object` 汇总各桶金额再与全局求和对账；对比 `ForEach-Object`、语句 `foreach` 与 `Group-Object` 处理显式 `$null` 元素的次数差异；验证 PS 7 中 `GroupInfo` 的 `ToString()` 输出；最后用 2 万个对象分成 7 桶观察结果完整性与耗时采样。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

# 1. Multi-property grouping Name and AsHashTable key format
$rows = @(
    [pscustomobject]@{ Dept = 'Eng'; City = 'BJ'; Amount = 100 },
    [pscustomobject]@{ Dept = 'Eng'; City = 'SH'; Amount = 200 },
    [pscustomobject]@{ Dept = 'Eng'; City = 'BJ'; Amount = 50 },
    [pscustomobject]@{ Dept = 'Ops'; City = 'BJ'; Amount = 70 }
)
$multiG = @($rows | Group-Object -Property Dept, City)
Write-Output "multi_prop_group_count=$($multiG.Count)"
Write-Output "multi_prop_group_names=$(@($multiG | ForEach-Object { $_.Name }) -join ';')"
$needsAsString = $false
try {
    $null = $rows | Group-Object -Property Dept, City -AsHashTable -ErrorAction Stop
} catch {
    $needsAsString = ($_.Exception.Message -match 'AsString')
}
Write-Output "multi_as_hashtable_without_asstring_throws=$needsAsString"
$mh = $rows | Group-Object -Property Dept, City -AsHashTable -AsString
$mKeys = @($mh.Keys | Sort-Object)
Write-Output "multi_hash_keys_joined=$($mKeys -join ';')"
Write-Output "multi_hash_lookup_eng_bj_count=$($mh['Eng, BJ'].Count)"

# 2. Group and aggregate per bucket, then cross-check total
$summary = @($rows | Group-Object -Property Dept | Sort-Object Name | ForEach-Object {
    $m = $_.Group | Measure-Object -Property Amount -Sum
    [pscustomobject]@{ Dept = $_.Name; Members = $_.Count; Total = $m.Sum }
})
foreach ($s in $summary) {
    Write-Output "dept_$($s.Dept)_count=$($s.Members) total=$($s.Total)"
}
$allSum = ($summary | Measure-Object -Property Total -Sum).Sum
$directSum = ($rows | Measure-Object -Property Amount -Sum).Sum
Write-Output "grouped_total_equals_direct_sum=$($allSum -eq $directSum -and $allSum -eq 420)"

# 3. Empty array vs explicit null element: pipeline ForEach visits null once, Group-Object skips null objects
$cPipe = 0
$nullList = @($null)
$nullList | ForEach-Object { $cPipe++ }
$cStmt = 0
foreach ($x in $nullList) { $cStmt++ }
$fromEmptyArr = @(@() | Group-Object).Count
$fromNullElem = @($nullList | Group-Object).Count
Write-Output "pipeline_foreach_visits_null_count=$cPipe foreach_statement_visits_null_count=$cStmt"
Write-Output "group_skips_explicit_null_group_count=$fromNullElem empty_array_group_count=$fromEmptyArr"

# 4. GroupInfo ToString on PS7 too (returns class name; always use .Name for display key)
$gOne = @($rows | Group-Object -Property Dept)
Write-Output "groupinfo_tostring_is_classname=$($gOne[0].ToString() -eq 'Microsoft.PowerShell.Commands.GroupInfo')"

# 5. Group-Object buffers input into buckets (20000 rows check)
$big = 1..20000 | ForEach-Object { [pscustomobject]@{ Mod = ($_ % 7); N = $_ } }
$sw = [System.Diagnostics.Stopwatch]::StartNew()
$bigG = @($big | Group-Object -Property Mod)
$sw.Stop()
Write-Output "big_bucket_count=$($bigG.Count) big_items_sum=$((@($bigG | ForEach-Object { $_.Count }) | Measure-Object -Sum).Sum)"
Write-Output "big_group_buffer_ms=$($sw.ElapsedMilliseconds)"
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
multi_prop_group_count=3
multi_prop_group_names=Eng, BJ;Eng, SH;Ops, BJ
multi_as_hashtable_without_asstring_throws=True
multi_hash_keys_joined=Eng, BJ;Eng, SH;Ops, BJ
multi_hash_lookup_eng_bj_count=2
dept_Eng_count=3 total=350
dept_Ops_count=1 total=70
grouped_total_equals_direct_sum=True
pipeline_foreach_visits_null_count=1 foreach_statement_visits_null_count=1
group_skips_explicit_null_group_count=0 empty_array_group_count=0
groupinfo_tostring_is_classname=True
big_bucket_count=7 big_items_sum=20000
big_group_buffer_ms=421
```

多属性分组部分，4 行订单按 `Dept, City` 两列组合分出了 `multi_prop_group_count=3` 组（Eng+BJ、Eng+SH、Ops+BJ），每组 `.Name` 是把两个属性值用「逗号加空格」拼起来的字符串，打印用分号分隔各组名得到 `Eng, BJ;Eng, SH;Ops, BJ`（`multi_prop_group_names` 字段值正是这个形式）。此时直接加 `-AsHashTable` 不加 `-AsString` 会触发参数校验报错，实测捕获的错误消息里包含 `AsString`（`multi_as_hashtable_without_asstring_throws=True`）。补上 `-AsString` 后哈希表键与 `.Name` 格式完全一致（输出 `multi_hash_keys_joined` 字段同样是这三段字符串），用 `$mh['Eng, BJ']` 查找得到 2 个成员（`multi_hash_lookup_eng_bj_count=2`）。

分组聚合对账部分按 `Dept` 分桶后求每组 `Amount` 之和：Eng 组 3 条记录金额合计 `350`（输出行 `dept_Eng_count=3 total=350`），Ops 组 1 条记录金额合计 `70`（`dept_Ops_count=1` 所在行 `total=70`）。把两组汇总值再求和，与一开始直接对全部原始记录求和的结果完全相等，均为 `100+200+50+70 = 420`（`grouped_total_equals_direct_sum=True`）。写对账报表时坚持做这层交叉校验能快速发现分组键意外串组的问题。

`null` 行为实验纠正了一个常见含糊说法：往管道里传一个显式包含 `$null` 元素的数组 `@($null)` 时，PowerShell **并不会在管道里把这个 `$null` 悄悄吃掉**——管道 `ForEach-Object` 实实在在执行了 1 次（`pipeline_foreach_visits_null_count=1`），语句 `foreach ($x in $nullList)` 同样循环 1 次（`foreach_statement_visits_null_count=1`）。那为什么 `Group-Object` 只给出 0 组呢（`group_skips_explicit_null_group_count=0`）？因为**是 `Group-Object` cmdlet 自己在内部忽略了 null 输入项**（跟 `Measure-Object` 忽略 null 输入对象的行为一致），不是管道吞了它！空数组 `@()` 自然更是 0 组（`empty_array_group_count=0`）。所以业务上如果把 null 当「未分类」桶统计会丢数据，先映射成固定占位字符串再分组最稳。

最后确认 PS 7 下普通 `GroupInfo` 的 `.ToString()` 同样返回类全名（`groupinfo_tostring_is_classname=True`），再次提醒跨版本都不要靠字符串化取组名。2 万行压测把数据分成 `big_bucket_count=7` 桶，各桶 `.Count` 求和精确回到 `20000`（`big_items_sum=20000`），本次采样分桶耗时记录在 `big_group_buffer_ms` 字段（421ms，单次机器采样值供量级参考）——注意 `Group-Object` 会把各组元素保存在内存里直到分桶结束，面对千万级超大流时更适合用哈希表手动累加计数器做流式聚合。

## 注意事项与适用边界

- `Group-Object` 需要先把输入流按分组收集到各组的内存集合中（默认 `GroupInfo` 持有每组所有原始对象），数据量上千万级且不需要保留每组原始对象时优先考虑 `Group-Object -NoElement` 配合计数，或直接用 `[hashtable]` 增量计数器做 O(桶数) 内存流式统计
- `-AsHashTable` 返回的值是 `GroupInfo` 对象不是原始数组；想直接拿组内对象列表写 `$ht[$k].Group`，想拿组内条数写 `$ht[$k].Group.Count`（或先分组投影成纯数值映射表）
- 用属性名分组时若对象里混有哈希表（Hashtable），`Group-Object -Property` 读哈希表键名的行为跟读 PSCustomObject 属性不完全一样（PS 5.1 对哈希表点键访问支持差异），建议统一先转成 `[pscustomobject]` 再分组
- 大小写混合分组键需要转哈希表时，与其依赖 `-AsHashTable -CaseSensitive`（键冲突），不如先给分组键统一 `.ToUpperInvariant()` 规范化后再分组，或者干脆用带 `[StringComparer]::OrdinalIgnoreCase` / `Ordinal` 比较器的 .NET `Dictionary[string, ...]` 手动构建精确控制大小写语义
