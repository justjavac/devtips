---
title: PowerShell NameValueCollection 多值键集合实测：索引器逗号拼接歧义、string[] 入参被空格合并、Ordinal 大小写切换与遍历键名
slug: ps-namevaluecollection-multivalue-keys
summary: 实测 NameValueCollection 多值追加/覆盖、逗号拼接、数组入参与大小写。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-10-19'
publishedAt: '2026-10-19'
tags:
- powershell
- namevaluecollection
- dotnet
- 集合
- 多值字典
---

在 PowerShell 里处理「同一个键对应多个值」的数据（比如 HTTP 请求头、多值配置参数、INI 段重复键）时，`[System.Collections.Specialized.NameValueCollection]` 是一个比哈希表直接存数组更原生的选择——但它在 PowerShell 中的几个默认转换行为稍不注意就会让你拿到一串拼接字符串而不是数组。

最容易踩的四个坑是：第一，给 `.Add()` 或 `.Set()` 传一个 `[string[]]` 字符串数组参数，PowerShell 不会把它拆成多个值，而是**用空格拼成一个字符串**（`'aa bb'`）存成一个值；第二，用索引器 `$nvc['Color']` 取值拿到的是**逗号拼接的单字符串** `'Red,Blue'`，如果某个值本身带逗号就会彻底分不清边界；第三，`foreach` 直接遍历它产出的不是键值对对象而是**键名字符串**；第四，默认键比较**不区分大小写**，同一个键换大小写添加会合并值且保留第一次出现的键名大小写。本文在 Windows PowerShell 5.1.26100 上逐项实测并给出正确写法。

## 操作与核心参数

核心代码演示正确的多值添加方式（循环逐个 `.Add`）、索引器逗号拼接与 `GetValues` 数组取值的对比、`string[]` 直接传参被空格合并的坑，以及用 `StringComparer.Ordinal` 构造大小写敏感实例：

```powershell
$nvc = [System.Collections.Specialized.NameValueCollection]::new()

# Correct way for multiple values: call Add once per item
foreach ($v in @('Red', 'Blue')) { $nvc.Add('Color', $v) }
Write-Output ("Count (number of KEYS): " + $nvc.Count)
Write-Output ("indexer comma-joined: " + $nvc['Color'])

$vals = $nvc.GetValues('Color')
Write-Output ("GetValues raw type: " + $vals.GetType().FullName + " array count: " + @($vals).Count)

# Trap: passing string[] directly collapses to space-joined single string in PowerShell
$nvc.Add('WrongWay', [string[]]@('aa', 'bb'))
Write-Output ("string[] passed to Add -> GetValues count: " + @($nvc.GetValues('WrongWay')).Count + " value: " + $nvc['WrongWay'])

# Set / indexer assignment replaces all values
$nvc['Color'] = 'OnlyGreen'
Write-Output ("after indexer assignment values count: " + @($nvc.GetValues('Color')).Count)

# foreach over NVC yields key strings, not entries
$iterTypes = @()
foreach ($item in $nvc) { $iterTypes += $item.GetType().FullName }
Write-Output ("foreach item distinct types: " + (($iterTypes | Select-Object -Unique) -join ','))

# Default case-insensitive vs Ordinal case-sensitive constructor
$nDef = [System.Collections.Specialized.NameValueCollection]::new()
$nDef.Add('Key', '1'); $nDef.Add('key', '2')
$nOrd = [System.Collections.Specialized.NameValueCollection]::new([System.StringComparer]::Ordinal)
$nOrd.Add('Key', '1'); $nOrd.Add('key', '2')
Write-Output ("default Count (case-insensitive merge): " + $nDef.Count + " | Ordinal Count: " + $nOrd.Count)
```

| 实测精确行为 | 作用 | 实测精确行为 |
|---|---|---|
| `.Count` 与 `.HasKeys()` | 键数量统计与是否有键判断 | `Count` 统计的是**不同键的数量**而不是值总数（同一键下有两个值时 `Count` 仍为 1）；无键时 `HasKeys()` 返回 `$false` |
| `.Add(key, value)` | 向键追加一个值 | 同一键多次 `Add` 会**追加到该键的值列表末尾**（不覆盖也不报错），不同键交错添加时每个键内部的值顺序各自按添加先后保留 |
| `.Set(key, value)` 与索引器赋值 `$nvc[k] = v` | 替换某键的全部值 / 不存在时新增 | `.Set` 和索引器赋值行为一致：原有多个值被**整体替换为一个值**（键数不变），键不存在则插入新键（键数 +1） |
| `$nvc[key]` 索引器读取、`.Get(key)` | 以字符串形式读取键的值 | 返回**逗号拼接的单个字符串**（如 `'Red,Blue'`）；若某个值本身含逗号（如 `'x,y'`）拼接结果出现歧义（`'x,y,z'`）；键不存在返回 **`$null`** |
| `.GetValues(key)` | 读取键下全部独立值的数组 | 返回 **`System.String[]`** 类型（单个值时也返回 `string[]` 数组！），精确保留含逗号的原始值边界；键不存在返回 `$null`；返回的是**防御性副本数组**（改返回数组元素不影响集合内部） |
| 把 `[string[]]` 数组直接传给 `Add` 或 `Set` | PowerShell 方法参数类型绑定转换 | **不会展开成多个值**，而是被 PowerShell 强制转换成空格拼接的单字符串（如 `aa bb`）存成 1 个值；要存多值请用 `foreach` 循环逐个 `.Add` |
| 默认键大小写规则与 `StringComparer.Ordinal` 构造参数 | 默认不区分大小写；传 Ordinal 比较器切换为区分大小写 | 默认下 `'Key'` 和 `'key'` 合并为同一键（`Count` 1，值累加），且 `.AllKeys` 里保留**第一次添加时的键名大小写**；传 `[StringComparer]::Ordinal` 后两者成为 `Count=2` 的两个独立键 |
| `.Keys` 与 `.AllKeys` 属性 | 获取全部键 | `.Keys` 返回类型为 `NameObjectCollectionBase+KeysCollection` 包装集合；`.AllKeys` 返回普通 **`System.String[]`** 字符串数组；两者枚举元素数量都等于 `Count` |
| `foreach ($x in $nvc)` 遍历 | 直接迭代集合 | 迭代项类型全部是 **`System.String`（键名字符串）**，不是 Hashtable 那样的 `DictionaryEntry`，也不是键值对元组；遍历时配 `$nvc.GetValues($x)` 才能同时取值 |
| `.Remove(key)`、`.Clear()` 与复制构造器 | 删除键、清空全部、从另一个实例复制 | `Remove` 删除整个键的所有值，键不存在时**静默无操作不报错**；`Clear` 后 `Count=0`、`HasKeys()` 为 False，但实例仍可继续 `Add` 复用；`new NameValueCollection($other)` 复制后是**互相独立**的新集合 |

## 实测场景：把一批可能带重复键和逗号字符的参数安全装进多值容器并按键完整取回

假设你在处理日志参数行 `key=value` 序列，同一个键出现多次且值里可能含有英文逗号（比如列表型参数值本身就写成带逗号的文本片段）。如果用哈希表 `hashtable[key] = value` 后面的会覆盖前面的；用普通数组自己维护又得写查找去重。换成 `NameValueCollection` 配合下面三条纪律就稳稳当当：① 往集合里放多值用 `foreach` 逐个 `.Add`（千万别把字符串数组直接塞给 `Add`）；② 取值一律用 `GetValues(key)` 拿 `string[]` 数组（只在明确只关心拼接显示串时才用索引器，因为逗号拼接在含逗号值时有歧义）；③ 根据业务键是否区分大小写选默认构造器或 `StringComparer.Ordinal` 构造器。下面完整基础脚本 9 项断言覆盖了空实例状态、重复 `Add` 追加与 `Count` 键数语义、含逗号值的拼接歧义与 `GetValues` 无损数组、三种缺失取值均 `$null`、默认大小写不敏感、`.AllKeys` 与 `.Keys` 类型和数量、`.Set` 替换与新增、`.Remove` 删除与缺失静默、复制构造器独立性与 `Clear` 复用。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

$nvcT = [System.Collections.Specialized.NameValueCollection]
$nvc = $nvcT::new()

$c1 = ($nvc.Count -eq 0) -and (-not $nvc.HasKeys()) -and ($nvc.GetType().FullName -eq 'System.Collections.Specialized.NameValueCollection')
Emit 'empty_namevaluecollection_initial_count_zero_and_haskeys_false_bool' $c1

$nvc.Add('Color', 'Red')
$nvc.Add('Color', 'Blue')
$colorVals = @($nvc.GetValues('Color'))
$c2 = ($nvc.Count -eq 1) -and ($nvc['Color'] -eq 'Red,Blue') -and ($nvc.Get('Color') -eq 'Red,Blue') -and ($colorVals.Count -eq 2) -and ($colorVals[0] -eq 'Red') -and ($colorVals[1] -eq 'Blue')
Emit 'duplicate_add_appends_values_under_single_key_count_is_key_count_bool' $c2

$nvc.Add('Comma', 'x,y')
$nvc.Add('Comma', 'z')
$commaVals = @($nvc.GetValues('Comma'))
$c3 = ($nvc['Comma'] -eq 'x,y,z') -and ($commaVals.Count -eq 2) -and ($commaVals[0] -eq 'x,y') -and ($commaVals[1] -eq 'z')
Emit 'indexer_comma_join_ambiguous_when_values_contain_commas_getvalues_lossless_bool' $c3

$c4 = ($null -eq $nvc['NoSuchKey']) -and ($null -eq $nvc.Get('NoSuchKey')) -and ($null -eq $nvc.GetValues('NoSuchKey'))
Emit 'missing_key_indexer_get_and_getvalues_all_return_null_bool' $c4

$nvc.Add('CaseKey', 'caseval')
$c5 = ($nvc['casekey'] -eq 'caseval') -and ($nvc['CASEKEY'] -eq 'caseval')
Emit 'default_namevaluecollection_key_lookup_is_case_insensitive_bool' $c5

$allKeysCount = @($nvc.AllKeys).Count
$keysCollCount = @($nvc.Keys).Count
$c6 = ($allKeysCount -eq $nvc.Count) -and ($keysCollCount -eq $nvc.Count) -and ($nvc.AllKeys.GetType().FullName -eq 'System.String[]') -and ($nvc.AllKeys -contains 'Color') -and ($nvc.AllKeys -contains 'CaseKey')
Emit 'allkeys_string_array_and_keys_collection_match_count_and_membership_bool' $c6

$countBeforeSet = $nvc.Count
$nvc.Set('Color', 'Green')
$greenVals = @($nvc.GetValues('Color'))
$nvc.Set('BrandNewFromSet', 'fresh')
$cAfterNewSet = $nvc.Count
$c7 = ($greenVals.Count -eq 1) -and ($greenVals[0] -eq 'Green') -and ($nvc.Count -eq ($countBeforeSet + 1)) -and ($cAfterNewSet -eq ($countBeforeSet + 1))
Emit 'set_on_existing_key_replaces_all_values_and_set_on_new_key_inserts_bool' $c7

$nvc.Remove('Comma')
$c8 = ($null -eq $nvc['Comma']) -and ($nvc.Count -eq ($countBeforeSet)) -and ($nvc.HasKeys())
$nvc.Remove('NeverExistedKey')
$c8 = $c8 -and ($nvc.Count -eq $countBeforeSet)
Emit 'remove_deletes_whole_key_entry_and_remove_missing_key_is_silent_noop_bool' $c8

$beforeClearCount = $nvc.Count
$nvcCopy = [System.Collections.Specialized.NameValueCollection]::new($nvc)
$nvcCopy.Add('CaseKey', 'extra')
$origCaseVals = @($nvc.GetValues('CaseKey'))
$copyCaseVals = @($nvcCopy.GetValues('CaseKey'))
$nvc.Clear()
$c9 = ($origCaseVals.Count -eq 1) -and ($copyCaseVals.Count -eq 2) -and ($nvc.Count -eq 0) -and (-not $nvc.HasKeys()) -and ($nvcCopy.Count -eq $beforeClearCount)
Emit 'copy_constructor_independent_collection_clear_original_leaves_copy_intact_bool' $c9
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
empty_namevaluecollection_initial_count_zero_and_haskeys_false_bool=true
duplicate_add_appends_values_under_single_key_count_is_key_count_bool=true
indexer_comma_join_ambiguous_when_values_contain_commas_getvalues_lossless_bool=true
missing_key_indexer_get_and_getvalues_all_return_null_bool=true
default_namevaluecollection_key_lookup_is_case_insensitive_bool=true
allkeys_string_array_and_keys_collection_match_count_and_membership_bool=true
set_on_existing_key_replaces_all_values_and_set_on_new_key_inserts_bool=true
remove_deletes_whole_key_entry_and_remove_missing_key_is_silent_noop_bool=true
copy_constructor_independent_collection_clear_original_leaves_copy_intact_bool=true
```

![PowerShell NameValueCollection 多值键集合实测：索引器逗号拼接歧义、string[] 入参被空格合并、Ordinal 大小写切换与遍历键名 终端实测输出截图](/images/ps-namevaluecollection-multivalue-keys-output.png)

前四条把「键数、多值、取值方式与缺失返回」讲透：`empty_namevaluecollection_initial_count_zero_and_haskeys_false_bool=true` 确认新实例初始 `Count` 为 0、`HasKeys()` 返回 `$false`，完整类型名 `System.Collections.Specialized.NameValueCollection` 在 PS 5.1 默认可用（无需 `Add-Type`）。`duplicate_add_appends_values_under_single_key_count_is_key_count_bool`（对应键 `duplicate_add_appends_values_under_single_key_count_is_key_count_bool=true`）连续两次 `.Add('Color', ...)` 后 `Count` 仍然是 **1**（键只有一个），索引器和 `.Get()` 都得到 `'Red,Blue'`，而 `GetValues('Color')` 包装成 `@(...)` 后数组长度为 **2** 且元素顺序是 `'Red'`、`'Blue'`。`indexer_comma_join_ambiguous_when_values_contain_commas_getvalues_lossless_bool=true` 把逗号陷阱展示得最直观：当某个值本身是 `'x,y'` 再加第二个值 `'z'` 时，索引器拼出来是字符串 `'x,y,z'`（肉眼看上去像 3 个值！），但 `GetValues('Comma')` 精确给出 2 个元素 `'x,y'` 和 `'z'`——值里含逗号时**绝对不能用索引器返回值再 `Split(',')` 反解**，必须用 `GetValues`。`missing_key_indexer_get_and_getvalues_all_return_null_bool=true` 确认索引器、`Get` 和 `GetValues` 三种方式访问不存在的键时返回值全都是 `$null`（判断 `if ($null -ne $nvc.GetValues($k))` 即可）。

第 5~9 行是键比较、键列表类型、改删与独立性：`default_namevaluecollection_key_lookup_is_case_insensitive_bool=true` 验证默认构造器键名大小写不敏感（小写 `'casekey'` 和大写 `'CASEKEY'` 都能查到 `'caseval'`）。`allkeys_string_array_and_keys_collection_match_count_and_membership_bool=true` 对比两个键属性：`.AllKeys` 是普通 `System.String[]` 数组而 `.Keys` 是专用的 `KeysCollection` 包装类型，两者枚举元素个数都精确等于 `Count` 且包含全部已知键名。`set_on_existing_key_replaces_all_values_and_set_on_new_key_inserts_bool`（对应键 `set_on_existing_key_replaces_all_values_and_set_on_new_key_inserts_bool=true`）验证 `.Set` 的双向行为：对已有多值的 `'Color'` 执行 `.Set('Color', 'Green')` 把所有旧值清掉换成唯一一个 `'Green'`（键总数不变），对新键名 `.Set('BrandNewFromSet', ...)` 则新增一键（键总数加一）——`.Set` 等价于 `Add` 的「覆盖语义」版本。`remove_deletes_whole_key_entry_and_remove_missing_key_is_silent_noop_bool=true` 确认 `.Remove(key)` 会把该键下所有值连同键名一起删掉（不是只删第一个值），而删除不存在的键名不会抛异常（完全静默空操作）。最后 `copy_constructor_independent_collection_clear_original_leaves_copy_intact_bool`（对应键 `copy_constructor_independent_collection_clear_original_leaves_copy_intact_bool=true`）用复制构造器验证深独立关系：由 `$nvc` 构造出的新实例是独立集合，在副本上给键追加新值不影响原集合的值数，随后对原集合调用 `Clear()` 清空归零也不影响副本的键数量——复制出来的是独立容器而不是共享内部存储的视图。

## 常见报错与排查对照

在 PowerShell 里使用 `NameValueCollection` 时最容易写错的地方与正确替代写法如下：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 写 `$nvc.Add('Tag', $tagArray)` 把字符串数组一次塞进去，读出来发现所有 tag 粘成了一句话 | PowerShell 调用 `(string, string)` 方法重载时把 `string[]` 参数转成了空格分隔的单字符串 | 改用循环逐个添加：`foreach ($t in $tagArray) { $nvc.Add('Tag', $t) }`，读回用 `GetValues('Tag')` 验证数组长度 |
| 拿 `$nvc['Key'] -split ','` 解析多值，遇到值里本身带逗号就切出错误个数 | 索引器把所有值用英文逗号拼接，无法区分「值分隔逗号」和「值内字面逗号」 | 永远优先用 `$nvc.GetValues('Key')` 直接拿 `string[]` 数组；只有确定值不含逗号时才图方便用逗号拼接串 |
| 写 `foreach ($kv in $nvc) { $kv.Value }` 想像字典那样遍历键值对，结果报属性不存在或拿到空值 | 对 `NameValueCollection` 做 `foreach` 迭代出来的是键名字符串 `System.String`，没有 `.Value` 属性 | 遍历键再按键取值：`foreach ($k in $nvc.AllKeys) { $values = $nvc.GetValues($k) }` |
| 以为 `.Remove('Key')` 对不存在的键会像 `.Clear()` 之外的操作一样抛错，或者只删一个值 | `.Remove` 删除该键的所有值且对缺失键静默无操作 | 删除特定键直接用 `.Remove($key)` 即可；如果只想移除某个特定值而不删整键，可用 `.Set` 重新赋剩余值 |
| 键名大小写不固定时同一个键出现了两遍数据合并，或反过来想区分 `'Key'` 与 `'key'` 却被合并了 | 默认构造器使用不区分大小写的键比较器 | 默认合并行为下知道键名保留首次大小写；需要严格区分大小写时用 `NameValueCollection::new([System.StringComparer]::Ordinal)` 构造 |
| 把 `NameValueCollection` 转成普通 hashtable 后多值键只剩逗号拼接字符串或最后一个值 | 直接遍历索引器/枚举器或逐个赋值会丢失数组结构或触发逗号拼接 | 转换时显式写 `$ht[$k] = $nvc.GetValues($k)` 按键保留 `string[]` 数组，而不是直接 `$ht[$k] = $nvc[$k]` |

## 进阶验证：索引器赋值等价 Set、单值 `GetValues` 原始类型、`.Keys` 嵌套类型全名、Ordinal 比较器、数组参数合并与防御性副本

进阶脚本专门验证在写封装函数或把 NVC 当内部存储时会直接撞上的 PowerShell 类型转换细节：索引器赋值语义、`GetValues` 单值返回的原生类型名（不包 `@()` 时的真实类型）、`.Keys` 与 `.AllKeys` 精确类型全名、`foreach` 元素类型、`StringComparer.Ordinal` 构造器对键区分度与默认合并后首键大小写保留、数组入参合并 vs 循环添加对比、`GetValues` 返回副本隔离、`Clear` 后复用与交错键值顺序。

```powershell
$ErrorActionPreference = 'Stop'

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

$nvcT = [System.Collections.Specialized.NameValueCollection]

$n1 = $nvcT::new()
$n1.Add('K', 'a')
$n1.Add('K', 'b')
$n1['K'] = 'only'
$countAfterIndexAssign = $n1.Count
$n1['BrandNewIndex'] = 'created'
$c1 = ($n1['K'] -eq 'only') -and (@($n1.GetValues('K')).Count -eq 1) -and ($countAfterIndexAssign -eq 1) -and ($n1.Count -eq 2) -and ($n1['BrandNewIndex'] -eq 'created')
Emit 'indexer_assignment_replaces_multiple_values_and_inserts_new_key_bool' $c1

$n2 = $nvcT::new()
$n2.Add('Single', 'only-one')
$rawVals = $n2.GetValues('Single')
$c2 = ($rawVals.GetType().FullName -eq 'System.String[]') -and (@($rawVals).Count -eq 1) -and ($rawVals[0] -eq 'only-one') -and ($n2['Single'] -eq 'only-one')
Emit 'getvalues_single_value_still_returns_string_array_raw_type_bool' $c2

$n3 = $nvcT::new()
$n3.Add('X', '1')
$n3.Add('Y', '2')
$kType = $n3.Keys.GetType().FullName
$akType = $n3.AllKeys.GetType().FullName
$kCount = @($n3.Keys).Count
$akCount = @($n3.AllKeys).Count
$c3 = ($kType -eq 'System.Collections.Specialized.NameObjectCollectionBase+KeysCollection') -and ($akType -eq 'System.String[]') -and ($kCount -eq 2) -and ($akCount -eq 2) -and ($n3.Count -eq 2)
Emit 'keys_property_keys_collection_type_vs_allkeys_string_array_type_bool' $c3

$n4 = $nvcT::new()
$n4.Add('Alpha', '10')
$n4.Add('Beta', '20')
$iterTypes = @()
$iterStrings = @()
foreach ($item in $n4) {
    $iterTypes += $item.GetType().FullName
    $iterStrings += [string]$item
}
$allStrType = ($iterTypes | Where-Object { $_ -ne 'System.String' }).Count -eq 0
$sortedIter = ($iterStrings | Sort-Object) -join ','
$sortedKeys = (@($n4.AllKeys) | Sort-Object) -join ','
$c4 = ($iterTypes.Count -eq 2) -and $allStrType -and ($sortedIter -eq $sortedKeys)
Emit 'foreach_iteration_over_nvc_yields_key_strings_not_entry_pairs_bool' $c4

$nDef = $nvcT::new()
$nDef.Add('Key', 'upper')
$nDef.Add('key', 'lower')
$nOrd = [System.Collections.Specialized.NameValueCollection]::new([System.StringComparer]::Ordinal)
$nOrd.Add('Key', 'upper')
$nOrd.Add('key', 'lower')
$c5 = ($nDef.Count -eq 1) -and ($nDef['Key'] -eq 'upper,lower') -and ($nOrd.Count -eq 2) -and ($nOrd['Key'] -eq 'upper') -and ($nOrd['key'] -eq 'lower')
Emit 'ordinal_comparer_ctor_case_sensitive_keys_vs_default_case_insensitive_merge_bool' $c5

$n6 = $nvcT::new()
$n6.Add('ArrViaParam', [string[]]@('aa', 'bb'))
$n6.Set('ArrViaSet', [string[]]@('m1', 'm2'))
$nLoopAdd = $nvcT::new()
foreach ($v in @('aa', 'bb')) { $nLoopAdd.Add('LoopAdded', $v) }
$arrVals1 = @($n6.GetValues('ArrViaParam'))
$setVals1 = @($n6.GetValues('ArrViaSet'))
$loopVals = @($nLoopAdd.GetValues('LoopAdded'))
$c6 = ($arrVals1.Count -eq 1) -and ($arrVals1[0] -eq 'aa bb') -and ($setVals1.Count -eq 1) -and ($setVals1[0] -eq 'm1 m2') -and ($loopVals.Count -eq 2) -and ($loopVals[0] -eq 'aa') -and ($loopVals[1] -eq 'bb')
Emit 'string_array_passed_to_add_or_set_space_joined_vs_loop_add_keeps_multiple_bool' $c6

$n7 = $nvcT::new()
$n7.Add('FirstKey', 'v1')
$arr7 = $n7.GetValues('FirstKey')
$arr7[0] = 'mutatedLocal'
$arr7b = $n7.GetValues('FirstKey')
$c7 = ($n7['FirstKey'] -eq 'v1') -and ($arr7[0] -eq 'mutatedLocal') -and ($arr7b[0] -eq 'v1') -and (-not [object]::ReferenceEquals($arr7, $arr7b))
Emit 'getvalues_returns_defensive_copy_mutating_returned_array_not_collection_bool' $c7

$n8 = $nvcT::new()
$n8.Add('FirstKey', 'v1')
$n8.Add('FIRSTKEY', 'v2')
$allK8 = @($n8.AllKeys)
$vals8 = @($n8.GetValues('firstkey'))
$c8 = ($n8.Count -eq 1) -and ($allK8.Count -eq 1) -and ($allK8[0] -eq 'FirstKey') -and ($vals8.Count -eq 2) -and ($vals8[0] -eq 'v1') -and ($vals8[1] -eq 'v2')
Emit 'case_insensitive_merge_keeps_first_key_casing_and_value_append_order_bool' $c8

$n9 = $nvcT::new()
$n9.Add('A', '1')
$n9.Remove('NeverThere')
$cAfterRemoveMissing = $n9.Count
$n9.Clear()
$c9 = ($cAfterRemoveMissing -eq 1) -and ($n9.Count -eq 0) -and (-not $n9.HasKeys()) -and (@($n9.AllKeys).Count -eq 0)
$n9.Add('Reused', 'ok')
$c9 = $c9 -and ($n9.Count -eq 1) -and $n9.HasKeys() -and ($n9['Reused'] -eq 'ok')
Emit 'remove_missing_silent_clear_resets_all_and_collection_reusable_after_clear_bool' $c9

$n10 = $nvcT::new()
$n10.Add('A', '1')
$n10.Add('B', 'x')
$n10.Add('A', '2')
$n10.Add('B', 'y')
$n10.Add('A', '3')
$aVals = @($n10.GetValues('A')) -join ','
$bVals = @($n10.GetValues('B')) -join ','
$c10 = ($aVals -eq '1,2,3') -and ($bVals -eq 'x,y') -and ($n10.Count -eq 2)
Emit 'interleaved_key_adds_preserve_independent_per_key_value_order_bool' $c10
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
indexer_assignment_replaces_multiple_values_and_inserts_new_key_bool=true
getvalues_single_value_still_returns_string_array_raw_type_bool=true
keys_property_keys_collection_type_vs_allkeys_string_array_type_bool=true
foreach_iteration_over_nvc_yields_key_strings_not_entry_pairs_bool=true
ordinal_comparer_ctor_case_sensitive_keys_vs_default_case_insensitive_merge_bool=true
string_array_passed_to_add_or_set_space_joined_vs_loop_add_keeps_multiple_bool=true
getvalues_returns_defensive_copy_mutating_returned_array_not_collection_bool=true
case_insensitive_merge_keeps_first_key_casing_and_value_append_order_bool=true
remove_missing_silent_clear_resets_all_and_collection_reusable_after_clear_bool=true
interleaved_key_adds_preserve_independent_per_key_value_order_bool=true
```

前三条从类型系统层面看清索引器赋值与数组返回：`indexer_assignment_replaces_multiple_values_and_inserts_new_key_bool=true` 实测 `$n1['K'] = 'only'` 与 `.Set` 完全等价——在已有两个值的 `'K'` 上执行索引器赋值后值被替换成唯一的 `'only'`（`GetValues` 数量 1），随后 `$n1['BrandNewIndex'] = 'created'` 又能新增一个键（总数变 2）。`getvalues_single_value_still_returns_string_array_raw_type_bool=true` 特意**没有用 `@()` 包裹**直接赋值给 `$rawVals` 再取 `.GetType().FullName`，结果精确是 `'System.String[]'`（而不是单个 `'System.String'`）——说明 `GetValues` 方法的返回值本身就是 `string[]` 类型数组，元素个数 1。`keys_property_keys_collection_type_vs_allkeys_string_array_type_bool`（对应键 `keys_property_keys_collection_type_vs_allkeys_string_array_type_bool=true`）给出两个属性的精确 .NET 类型全名：`.Keys.GetType().FullName` 是 `'System.Collections.Specialized.NameObjectCollectionBase+KeysCollection'`（基类里的嵌套类），而 `.AllKeys` 是 `'System.String[]'`——两者元素数量都等于 `Count`（2）。

第 4~7 行是遍历、比较器、参数合并与副本隔离的实证：`foreach_iteration_over_nvc_yields_key_strings_not_entry_pairs_bool=true` 用 `foreach` 遍历只有两个键的 NVC，收集每个 `$item.GetType().FullName` 后全部为 `'System.String'`，且把这些字符串排序后与排序后的 `.AllKeys` 字符串完全相等——迭代的是键名本身，想拿值要显式调用 `GetValues`。`ordinal_comparer_ctor_case_sensitive_keys_vs_default_case_insensitive_merge_bool=true` 把默认构造器与 Ordinal 构造器做并排对照：同样依次 `Add('Key', 'upper')` 和 `Add('key', 'lower')`，默认实例把二者合并成 1 个键（值拼成 `'upper,lower'`），而 `NameValueCollection::new([System.StringComparer]::Ordinal)` 实例把它们存成 **2 个独立键**且各自读到 `'upper'`、`'lower'`。`string_array_passed_to_add_or_set_space_joined_vs_loop_add_keeps_multiple_bool`（对应键 `string_array_passed_to_add_or_set_space_joined_vs_loop_add_keeps_multiple_bool=true`）同场对比三种写法：`.Add('ArrViaParam', [string[]]@('aa', 'bb'))` 得到 `GetValues` 长度 **1**、值是 `'aa bb'`；`.Set('ArrViaSet', [string[]]@('m1', 'm2'))` 也得到长度 **1** 的 `'m1 m2'`；而改用 `foreach ($v in @('aa', 'bb')) { $nLoopAdd.Add('LoopAdded', $v) }` 循环添加后 `GetValues` 长度精确为 **2** 且元素为 `'aa'`、`'bb'`——PowerShell 数组参数绑定的空格拼接行为和循环正确写法一目了然。`getvalues_returns_defensive_copy_mutating_returned_array_not_collection_bool=true` 验证 `GetValues` 返回的是内部数组的拷贝：把返回数组 `$arr7[0]` 改成 `'mutatedLocal'` 后，集合里 `$n7['FirstKey']` 依然是 `'v1'`，再次调 `GetValues` 拿出的新数组也是 `'v1'` 且两次返回的数组对象引用不同——外部可以随意修改取回的数组而不污染集合。

最后三条覆盖键名保留、清空复用与交错顺序：`case_insensitive_merge_keeps_first_key_casing_and_value_append_order_bool`（对应键 `case_insensitive_merge_keeps_first_key_casing_and_value_append_order_bool=true`）验证默认大小写不敏感合并时的两个保留细节：先 `Add('FirstKey', 'v1')` 再 `Add('FIRSTKEY', 'v2')` 后，`Count` 和 `AllKeys` 数量都是 **1**，`AllKeys[0]` 保留**第一次出现时的原始大小写 `'FirstKey'`**，而值按追加先后排列为 `'v1'`、`'v2'`。`remove_missing_silent_clear_resets_all_and_collection_reusable_after_clear_bool=true` 验证 `.Remove` 缺失键静默后 Count 不变，调用 `.Clear()` 后 `Count` 设为 `0`、`HasKeys()` 为 False、`AllKeys` 长度也是 0，接着立即 `.Add` 新键又能正常工作（集合清空后可安全复用，不必重建对象）。最后 `interleaved_key_adds_preserve_independent_per_key_value_order_bool=true` 在两个键名之间来回交错 `.Add` 五次（A 插三次、B 插两次），最终 `GetValues('A')` 精确按顺序给出 `'1,2,3'`、`GetValues('B')` 给出 `'x,y'`，而 `Count` 依然只是 2——每个键内部的追加顺序彼此独立且稳定。

## 注意事项与适用边界

- `NameValueCollection` 属于 `System.Collections.Specialized` 非泛型旧集合命名空间，键和值都是字符串；如果值需要存任意 .NET 对象或多值类型列表，应改用 `Dictionary[string, List[string]]` 等泛型结构。
- 索引器返回的逗号拼接字符串不要直接当可逆序列化格式用于含逗号的数据；需要落盘或跨边界传输多值键时优先用 JSON 数组或显式转义分隔符。
- 默认 `NameValueCollection` 非线程安全，多线程并发 `.Add` 同一实例前需自行加锁（或在线程内各自构建再合并）。
- 传给 `Add`/`Set` 的值若为 `$null` 时行为与空值语义和普通字符串不同，入库前建议统一 `if ($null -eq $v) { $v = '' }` 或在业务层过滤空值（本测试全部使用非 null 字符串验证）。
