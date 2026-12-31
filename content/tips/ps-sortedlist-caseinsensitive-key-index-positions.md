---
title: SortedList 按键取值与按位删除混淆、大小写比较器陷阱
slug: ps-sortedlist-caseinsensitive-key-index-positions
summary: SortedList 中括号按键不按下标，Contains 只查键；比较器决定排序顺序与大小写重复判定。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-12-26'
publishedAt: '2026-12-26'
tags:
- powershell
- dotnet
- sortedlist
- comparer
---

在 Windows PowerShell 5.1 里使用 .NET 非泛型 System.Collections.SortedList 管理有序键值对时，本篇用纯内存断言拆解索引器与位置方法的分工、Contains 系方法语义、删除非对称异常链、活视图与容量行为，以及 CaseInsensitiveComparer 对键相等性的决定性影响。

SortedList 名字像列表，签名又有键和值，很多脚本把它当成自动排好序的数组：中括号放数字想取第几项、调 Contains 查值、拿 Remove 传数字按位删。可它是非泛型 IDictionary 实现，中括号参数是对象键而非下标。在 PS 5.1 里这会造成一连串误判：字符串键表写中括号零静默拿到 null；改用 get_Item 或 Item 属性却抛不同外层的异常链；调 Remove 传同一整数零竟抛三层异常。缺键读值也返回 null，一旦值允许为 null，单靠判空分不清键不存在与值为 null。把这些分歧跑出精确类型链，防御写法才有依据。

排序与相等性都由比较器主导。默认无参构造按文化敏感规则排序 banana、apple、Cherry 得到 apple、banana、Cherry；显式传 StringComparer.Ordinal 后按 UTF-16 码元比较，大写 C 小于小写 a，顺序变成 Cherry、apple、banana。同一个 Cherry 在两表 IndexOfKey 分别是 2 和 0，说明位置索引只在特定比较器下成立。大小写不敏感比较器会改变重复判定：Name 与 NAME 比较相等时第二次 Add 被拒，换 Ordinal 后两键却能并存。抓住「比较器既管排序又管键相等」这条主线，后续重复键、查找命中与位置差异就能统一解释。

全文异常断言不依赖英文文案或区域设置，而是沿 InnerException 链收集各层类型 FullName 用大于号连接比对。这样有两个收益：中文与英文宿主、不同 UI 语言下输出逐字节一致，避开本地化 Message 漂移；同时能看清 PowerShell 的真实包装结构：方法调用外层统一包 MethodInvocationException，参数化属性读取包 GetValueInvocationException，比较器类型不匹配在内层依次呈现 InvalidOperationException 与 ArgumentException。据此可在脚本里区分「键不存在」「位置越界」「键类型不可比较」三类事故，避免用一个笼统的 catch 把 bug 静默吞掉。

## 操作与核心参数

下面代码在 PS 5.1 纯内存演示位置方法与按键索引器分工、中括号整数零返回 null、Contains 只查键、重复 Add 抛错而索引器赋值覆盖，以及 InvariantCulture 比较器拒绝大小写变体重复键并保留首写拼写。返回值全部先赋值或吞掉，输出为跨轮稳定的纯文本。

```powershell
$ErrorActionPreference = 'Stop'
$SL = [System.Collections.SortedList]
function Get-ExcChain([scriptblock]$Action) {
  try { $null = & $Action; return 'NO_ERR' } catch {
    $names = @()
    $ex = $_.Exception
    while ($null -ne $ex) { $names += $ex.GetType().FullName; $ex = $ex.InnerException }
    return ($names -join '>')
  }
}
$lines = @()
$s = $SL::new([System.StringComparer]::Ordinal)
$s.Add('b', 'vb'); $s.Add('a', 'va'); $s.Add('c', 'vc')
$lines += ('sorted_keys: ' + (@($s.Keys) -join ','))
$k0 = $s.GetKey(0)
$v0 = $s.GetByIndex(0)
$vb = $s['b']
$lines += ("pos0_key=$k0 pos0_val=$v0 key_b_val=$vb")
$br0 = $s[0]
$lines += ('bracket_int0_null: ' + ($null -eq $br0))
$lines += ('contains_va_as_key: ' + $s.Contains('va') + ' contains_value_va: ' + $s.ContainsValue('va'))
$dup = Get-ExcChain { $s.Add('a', 'other') }
$lines += ('dup_add_chain: ' + $dup)
$s['a'] = 'va_new'
$va = $s['a']
$lines += ("after_set_count=$($s.Count) a_val=$va")
$s.RemoveAt(1)
$lines += ('after_remove_at_1_keys: ' + (@($s.Keys) -join ','))
$cicInv = [System.Collections.CaseInsensitiveComparer]::new([System.Globalization.CultureInfo]::InvariantCulture)
$ci = $SL::new($cicInv)
$ci.Add('Name', 'first')
$ciDup = Get-ExcChain { $ci.Add('NAME', 'second') }
$ciK0 = $ci.GetKey(0)
$ciV = $ci['name']
$lines += ("ci_count=$($ci.Count) stored_key=$ciK0 lookup_name=$ciV")
$lines += ('ci_dup_chain: ' + $ciDup)
[Console]::Out.Write(($lines -join "`n") + "`n")
```

| 成员 / 构造参数 | 契约与默认值 | PS 5.1 实测行为与边界 |
|---|---|---|
| SortedList 无参构造与初始标志 | 默认使用当前文化排序规则，初始 Count 为零，三个状态标志均可读写 | 三个只读固定同步标志全 False，容量非负，Comparer 属性在 PS 5.1 缺失 |
| SortedList 比较器构造重载参数 | 构造函数可传入 IComparer 实例锁定排序与相等规则，也可用初始容量整数重载 | 传 StringComparer.Ordinal 按码元排序；传整数 2 时初始 Capacity 为 2 且按默认比较器排序 |
| SortedList 中括号索引器按键读取语法 | 参数是 object 类型的键，按键查对应值，PS 对索引器查找失败做宽松处理 | 字符串键表读整数零或缺失键都返回 null；显式 get_Item 传整数零则抛三层类型包装链 |
| GetKey 与 GetByIndex 位置方法 | 按当前排序后的整数位置取键或取值，位置范围从零到 Count 减一 | GetKey 零返回排序首键；GetByIndex 与 GetKey 越界统一抛 ArgumentOutOfRangeException 包装链 |
| IndexOfKey 与 IndexOfValue | 前者二分定位键的位置，后者在排序后的值序列中找匹配位置，找不到返回负一 | IndexOfKey 缺键返回 -1；IndexOfValue 返回的是键值对排序位置，重复值命中首个位置 |
| Contains、ContainsKey、ContainsValue | 三个方法都在类型方法表上，前两个查键，最后一个专门线性查值 | Contains 是 ContainsKey 别名，查值字符串返回 False；ContainsValue 能找到对应值与 null 值 |
| Add 与索引器赋值和 Remove 系列 | Add 新增键值拒绝重复键；索引器赋值覆盖已有值；Remove 按键删，RemoveAt 按位置删 | Add 重复键抛 ArgumentException 包装链；Remove 缺字符串键静默不动，Remove 整数键对字符串表抛三层链 |

## 跨机器生成大小写混合配置键的有序映射表

设想在 PS 5.1 运维脚本里维护服务配置映射：上游键有 Name、Timeout、retryCount 等大小写拼写，配置要求输出排序固定，同一项不能因写成 name 或 NAME 变成两条。起点是显式选比较器：键区分大小写且要跨机器顺序固定就用 StringComparer.Ordinal；要求大小写不敏感且不受服务器文化影响就用带 InvariantCulture 的 CaseInsensitiveComparer。

写入阶段要么统一走 Add 并处理重复键异常，要么明确采用索引器覆盖，不要混用而不自知。大小写不敏感表里 Add 大小写变体会抛 ArgumentException 包装链，可用 Get-ExcChain 捕获转为业务告警，Count 不受影响；若希望后值覆盖先值且保留首次拼写，用索引器赋值即可，实测 Count 不变、GetKey 仍是首写键名。不要在循环里用中括号数字遍历，整数会被当成键查出 null。

读取与删除把「判存在、取值、按位遍历」分开：判存在用 ContainsKey，确认存在后再取值；按顺序处理全部条目用零到 Count 减一的循环分别调 GetKey 与 GetByIndex，值为 null 也不漏项。删除前确认目标键类型与表内一致，Remove 不存在字符串键虽静默无操作，但传整数键给字符串表会抛三层包装链。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$SL = [System.Collections.SortedList]
$MIE = 'System.Management.Automation.MethodInvocationException'

function Get-ExcChain([scriptblock]$Action) {
  try { $null = & $Action; return 'NO_ERR' } catch {
    $names = @()
    $ex = $_.Exception
    while ($null -ne $ex) { $names += $ex.GetType().FullName; $ex = $ex.InnerException }
    return ($names -join '>')
  }
}

function Test-Ok([scriptblock]$Action) {
  try {
    $v = & $Action
    return ($v -is [bool] -and $v)
  } catch {
    return $false
  }
}

$results = [ordered]@{}

$results['init_flags_and_comparer_prop_absent'] = Test-Ok {
  $s0 = $SL::new()
  $sOrd = $SL::new([System.StringComparer]::Ordinal)
  ($s0.Count -eq 0) -and (-not $s0.IsReadOnly) -and (-not $s0.IsFixedSize) -and (-not $s0.IsSynchronized) -and ($s0.Capacity -ge 0) -and ($null -eq $s0.Comparer) -and ($null -eq $sOrd.Comparer) -and ($null -eq $s0.PSObject.Properties['Comparer']) -and ($null -eq $s0.GetType().GetProperty('Comparer'))
}

$results['default_vs_ordinal_sort_order'] = Test-Ok {
  $sDef = $SL::new()
  $sOrd = $SL::new([System.StringComparer]::Ordinal)
  foreach ($k in @('banana', 'apple', 'Cherry')) { $sDef.Add($k, 'v_' + $k); $sOrd.Add($k, 'v_' + $k) }
  $dk = @()
  $ok1 = @()
  for ($i = 0; $i -lt $sDef.Count; $i++) { $dk += $sDef.GetKey($i); $ok1 += $sOrd.GetKey($i) }
  (($dk -join ',') -eq 'apple,banana,Cherry') -and (($ok1 -join ',') -eq 'Cherry,apple,banana')
}

$results['indexer_by_key_vs_position_methods'] = Test-Ok {
  $s = $SL::new([System.StringComparer]::Ordinal)
  $s.Add('b', 'vb'); $s.Add('a', 'va'); $s.Add('c', 'vc')
  $k0 = $s.GetKey(0)
  $v0 = $s.GetByIndex(0)
  ($s['b'] -eq 'vb') -and ($v0 -eq 'va') -and ($k0 -eq 'a') -and ($s.IndexOfKey('b') -eq 1) -and ($s.IndexOfKey('zz') -eq -1) -and ($s.IndexOfValue('vc') -eq 2) -and ($s.IndexOfValue('no_val') -eq -1)
}

$results['bracket_int0_null_vs_getitem_chains'] = Test-Ok {
  $s = $SL::new([System.StringComparer]::Ordinal)
  $s.Add('b', 'vb'); $s.Add('a', 'va'); $s.Add('c', 'vc')
  $br0 = $s[0]
  $br1 = $s[1]
  $brMiss = $s['missing_key']
  $cGetItem = Get-ExcChain { $null = $s.get_Item(0) }
  $cItemProp = Get-ExcChain { $null = $s.Item(0) }
  ($null -eq $br0) -and ($null -eq $br1) -and ($null -eq $brMiss) -and ($cGetItem -eq ($MIE + '>System.InvalidOperationException>System.ArgumentException')) -and ($cItemProp -eq ('System.Management.Automation.GetValueInvocationException>System.InvalidOperationException>System.ArgumentException'))
}

$results['positional_outofrange_exception_chains'] = Test-Ok {
  $s = $SL::new([System.StringComparer]::Ordinal)
  $s.Add('a', 'va'); $s.Add('b', 'vb')
  $sEmpty = $SL::new([System.StringComparer]::Ordinal)
  $expected = $MIE + '>System.ArgumentOutOfRangeException'
  ((Get-ExcChain { $null = $s.GetByIndex(99) }) -eq $expected) -and ((Get-ExcChain { $null = $s.GetKey(-1) }) -eq $expected) -and ((Get-ExcChain { $null = $sEmpty.GetByIndex(0) }) -eq $expected) -and ((Get-ExcChain { $s.RemoveAt(-1) }) -eq $expected)
}

$results['contains_methods_lookup_keys_not_values'] = Test-Ok {
  $s = $SL::new([System.StringComparer]::Ordinal)
  $s.Add('a', 'va'); $s.Add('b', 'vb'); $s.Add('c', 'vc')
  $mNames = @($s.PSObject.Methods.Name)
  $hasAll = ($mNames -contains 'Contains') -and ($mNames -contains 'ContainsKey') -and ($mNames -contains 'ContainsValue')
  $hasAll -and $s.Contains('b') -and (-not $s.Contains('va')) -and $s.ContainsKey('b') -and $s.ContainsValue('va') -and (-not $s.ContainsValue('zz'))
}

$results['duplicate_add_rejected_indexer_overwrites'] = Test-Ok {
  $s = $SL::new([System.StringComparer]::Ordinal)
  $s.Add('a', 'va'); $s.Add('b', 'vb'); $s.Add('c', 'vc')
  $dupChain = Get-ExcChain { $s.Add('a', 'other') }
  $cntBefore = $s.Count
  $s['a'] = 'va_new'
  ($dupChain -eq ($MIE + '>System.ArgumentException')) -and ($cntBefore -eq 3) -and ($s.Count -eq 3) -and ($s['a'] -eq 'va_new')
}

$results['remove_by_key_and_remove_at_position'] = Test-Ok {
  $sR = $SL::new([System.StringComparer]::Ordinal)
  $sR.Add('a', 'va'); $sR.Add('b', 'vb'); $sR.Add('c', 'vc')
  $sR.Remove('b')
  $afterB = @($sR.Keys) -join ','
  $sR.RemoveAt(0)
  $afterAt0 = @($sR.Keys) -join ','
  $sDup = $SL::new([System.StringComparer]::Ordinal)
  $sDup.Add('a', 'dup'); $sDup.Add('b', 'dup')
  ($afterB -eq 'a,c') -and ($afterAt0 -eq 'c') -and ($sR.Count -eq 1) -and ($sDup.IndexOfValue('dup') -eq 0)
}

$results['remove_missing_silent_vs_int_zero_chain'] = Test-Ok {
  $sR = $SL::new([System.StringComparer]::Ordinal)
  $sR.Add('a', 'va'); $sR.Add('b', 'vb'); $sR.Add('c', 'vc')
  $sR.Remove('b')
  $sR.RemoveAt(0)
  $missChain = Get-ExcChain { $sR.Remove('nonexistent_key') }
  $missCnt = $sR.Count
  $intChain = Get-ExcChain { $sR.Remove(0) }
  $atChain = Get-ExcChain { $sR.RemoveAt(50) }
  ($missChain -eq 'NO_ERR') -and ($missCnt -eq 1) -and ($intChain -eq ($MIE + '>System.InvalidOperationException>System.ArgumentException')) -and ($atChain -eq ($MIE + '>System.ArgumentOutOfRangeException')) -and ($sR.Count -eq 1)
}

$results['null_key_rejected_null_value_allowed'] = Test-Ok {
  $sN = $SL::new([System.StringComparer]::Ordinal)
  $nullKeyChain = Get-ExcChain { $sN.Add($null, 'v') }
  $nullValChain = Get-ExcChain { $sN.Add('nk', $null) }
  $val = $sN['nk']
  $idxNull = $sN.IndexOfValue($null)
  ($nullKeyChain -eq ($MIE + '>System.ArgumentNullException')) -and ($nullValChain -eq 'NO_ERR') -and ($null -eq $val) -and ($sN.Count -eq 1) -and $sN.ContainsKey('nk') -and ($idxNull -eq 0) -and $sN.ContainsValue($null)
}

$outLines = @()
foreach ($k in $results.Keys) {
  if ($results[$k] -ne $true) { throw ('check failed: ' + $k) }
  $outLines += ($k + '=true')
}
if ($outLines.Count -ne 10) { throw 'bad result count' }
Write-Output $outLines
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
init_flags_and_comparer_prop_absent=true
default_vs_ordinal_sort_order=true
indexer_by_key_vs_position_methods=true
bracket_int0_null_vs_getitem_chains=true
positional_outofrange_exception_chains=true
contains_methods_lookup_keys_not_values=true
duplicate_add_rejected_indexer_overwrites=true
remove_by_key_and_remove_at_position=true
remove_missing_silent_vs_int_zero_chain=true
null_key_rejected_null_value_allowed=true
```

![SortedList 按键取值与按位删除混淆、大小写比较器陷阱 终端实测输出截图](/images/ps-sortedlist-caseinsensitive-key-index-positions-output.png)

basic 的前三项从初始状态、排序规则和取值入口三条线把基础契约钉牢。`init_flags_and_comparer_prop_absent=true` 验证无参 SortedList 初始 Count 为 0，IsReadOnly、IsFixedSize、IsSynchronized 三个标志全部为 False，Capacity 大于等于零；更关键的是它同时检查了 .Comparer 属性：在 Windows PowerShell 5.1 运行的 .NET Framework 上，SortedList 类型通过反射 GetProperty 查不到公开的 Comparer 属性，PSObject.Properties 里也没有这一项，所以无论是无参构造还是传 Ordinal 构造的实例，点号访问 .Comparer 都静默返回 null，即便打开了 ErrorActionPreference 为 Stop 也不抛异常。这一点纠正了不少跨版本资料里「读 Comparer 属性确认比较器」的写法——在 PS 5.1 上读不到并不说明你没传比较器，只能说明这个运行时不暴露该公开属性，而且 PowerShell 对缺失属性的宽松返回 null 行为还会掩盖拼写错误，想探测属性存在性要用 PSObject.Properties 或反射。`default_vs_ordinal_sort_order=true` 对同一组插入顺序 banana、apple、Cherry 给出精确对照：默认构造输出 apple、banana、Cherry，Ordinal 构造输出 Cherry、apple、banana，原因是 Ordinal 按 UTF-16 码元比较，大写 C 码值 67 排在小写 a 码值 97 之前，而默认文化规则把大小写主次放在字母顺序框架里处理。`indexer_by_key_vs_position_methods=true` 在 Ordinal 表 b、a、c 插入后确认排序结果是 a、b、c：中括号 b 返回 vb 按键取值，GetByIndex 零返回 va 按位置取值，GetKey 零返回 a 按位置取键；IndexOfKey 查 b 得位置 1、查不存在的 zz 得整数哨兵 -1 而不抛错，IndexOfValue 查 vc 得 2 说明返回值在按键排好序后的整体序列位置，查不存在的值同样返回 -1。

第四、第五项把本篇最容易踩出生产事故的「位置与键混用」和「越界异常」分开验证。`bracket_int0_null_vs_getitem_chains=true` 并排列出了三种调用语法的实测差异：在键为字符串的表上写中括号零、中括号一甚至中括号字符串零，结果全部是 null；但显式调 get_Item 传整数零时，Get-ExcChain 捕获到 MethodInvocationException 内包 InvalidOperationException 再内包 ArgumentException 的三层链；改用点号 Item 带括号读取整数零时，外层类型又变成 GetValueInvocationException 后接同样的 InvalidOperationException 与 ArgumentException。同样的整数零、同样不存在于字符串键表里，中括号语法静默给 null，直接方法调用抛 MethodInvocationException 链，属性语法抛 GetValueInvocationException 链——这就是非泛型 IDictionary 经 PowerShell 适配后呈现的真实行为，排障时若只测了其中一种写法，很容易误判另一种也安全。`positional_outofrange_exception_chains=true` 则确认真正的位置方法越界高度一致：GetByIndex 传 99、GetKey 传负 1、空表 GetByIndex 传 0、RemoveAt 传负 1 四种情况都精确抛出 MethodInvocationException 包 ArgumentOutOfRangeException 的两层链，外层包装统一、内层根因明确，适合在调用方按类型链识别为「位置参数错误」。

第六、第七、第八项对照集合查询与增改删的日常方法名陷阱。`contains_methods_lookup_keys_not_values=true` 先确认 PSObject.Methods.Name 里同时存在 Contains、ContainsKey、ContainsValue 三个名字，再验证值行为：Contains 查键 b 为 True，查明明作为值存在的字符串 va 却为 False，因为非泛型 SortedList 的 Contains 就是 ContainsKey 的别名；只有 ContainsValue 查 va 才返回 True，查不存在的 zz 返回 False。写代码时把列表习惯的 Contains 直接套过来查值，会得到静默 False 进而误判数据缺失。`duplicate_add_rejected_indexer_overwrites=true` 对比了同键写入的两条路：对已有键 a 调 Add 抛 MethodInvocationException 包 ArgumentException 的两层链，Count 保持 3 不变；紧接着用中括号给 a 赋新值 va_new 则成功覆盖，Count 仍是 3，读回 a 已经是新值。`remove_by_key_and_remove_at_position=true` 在含 a、b、c 的表上先 Remove 键 b，剩余键拼成 a,c；再调 RemoveAt 位置零删掉当前排序第一的键 a，剩余键只剩 c、Count 为 1，清楚展示了 Remove 的参数是键而 RemoveAt 的参数是当前位置整数；同项还用两个不同键共享同一个值 dup 验证 IndexOfValue 返回 0，说明重复值查找按位置顺序命中第一个匹配项。

第九、第十项处理删除静默分支与 null 值歧义，这是写容错脚本最容易放松警惕的地方。`remove_missing_silent_vs_int_zero_chain=true` 先把含 a、b、c 的表收敛到只剩 c、Count 为 1 的状态，再连续做三次删除测试：Remove 不存在的字符串键 nonexistent_key 时 Get-ExcChain 返回 NO_ERR，不抛错也不改计数；但 Remove 传整数零时却抛出 MethodInvocationException 大于 InvalidOperationException 大于 ArgumentException 的三层链；RemoveAt 传超出范围的 50 则抛两层 ArgumentOutOfRangeException 链，最终 Count 仍保持 1。为什么同样是 Remove 方法，字符串缺键静默无事、整数零却抛错？根本原因在于定位键需要调用比较器对目标键与表内键做比较：同类型字符串之间可以正常比较出「不相等」，因此二分查找结论是未找到并安静返回；整数与字符串在默认字符串比较路径上无法互相比较大小，比较动作本身失败抛 ArgumentException，再被集合层包成 InvalidOperationException、被 PowerShell 方法调用层包成 MethodInvocationException。`null_key_rejected_null_value_allowed=true` 最后给出键与值对 null 的非对称规则：Add 传 null 键抛 MethodInvocationException 包 ArgumentNullException 链；Add 传普通键 nk 配 null 值则完全允许，Count 变 1、中括号读回 null、ContainsKey 为 True、IndexOfValue 传 null 返回位置 0、ContainsValue 传 null 返回 True。由此得出明确结论：只要表里可能出现 null 值，判断键是否存在就绝不能用取值是否为 null 代替 ContainsKey，否则会把值为 null 的真实条目当成不存在的键跳过。

## 常见报错与排查对照

下面这张排查表整理了在 PowerShell 5.1 中调用非泛型 SortedList 时最常见的七类报错或静默误判现象，覆盖键类型冲突、空值歧义、视图与容量误用，右列给出可直接落地的修正写法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 中括号取整数下标结果全为 null | 非泛型索引器参数是对象键，整数被当成键查找而非数组下标 | 按位置遍历改用 GetKey 与 GetByIndex，按键取值先确认键存在 |
| Remove 整数键抛三层包装异常链 | 比较器无法比较整数键与表内字符串键导致 Compare 失败 | 删除前核对键类型一致，只用 ContainsKey 判断字符串业务键 |
| Contains 查值返回 False 误判缺失 | 非泛型 Contains 方法是 ContainsKey 别名只查键 | 查值改用 ContainsValue，查键继续用 ContainsKey 语义清晰 |
| 键值为 null 时判空逻辑走错分支 | 缺键与已存在但值为 null 的键用索引器读取都返回 null | 用 ContainsKey 或 IndexOfKey 大于等于零来区分键存在性 |
| 读取 .Comparer 拿到 null 以为未设置 | PS 5.1 运行时无此公开属性且 PowerShell 对缺失属性返回 null | 在构造时显式传入比较器并在业务代码里自行记录该策略 |
| 混合加入整数与字符串键时插入被拒 | 默认比较器要求键之间可互相比较，跨类型比较抛异常链 | 同一张表统一键的运行时类型，或自定义实现 IComparer 接口 |
| 遍历途中修改原表导致后续位置下标错乱 | 按位置读取时键集合发生增删会改变后续元素所在下标 | 先取快照数组或遍历完成后再统一执行增删操作 |

## 活视图容量机制与大小写不敏感比较器并排实验

进阶脚本把非泛型集合的混合类型键拒绝原子性、数字键与字符串键排序差异、Keys 与 Values 活视图、容量倍增与 TrimToSize，以及 CaseInsensitiveComparer 单独比较行为和交给 SortedList 后的 A/B 对照放在一起实测。所有 CaseInsensitiveComparer 交给 SortedList 的用例都显式传入 CultureInfo.InvariantCulture 构造，避免依赖机器区域文化；同时保留默认比较器与 Ordinal 的并排位置对照，观察同一键在不同实例里的 IndexOfKey 差异。

```powershell
$ErrorActionPreference = 'Stop'
$SL = [System.Collections.SortedList]
$MIE = 'System.Management.Automation.MethodInvocationException'

function Get-ExcChain([scriptblock]$Action) {
  try { $null = & $Action; return 'NO_ERR' } catch {
    $names = @()
    $ex = $_.Exception
    while ($null -ne $ex) { $names += $ex.GetType().FullName; $ex = $ex.InnerException }
    return ($names -join '>')
  }
}

function Test-Ok([scriptblock]$Action) {
  try {
    $v = & $Action
    return ($v -is [bool] -and $v)
  } catch {
    return $false
  }
}

$results = [ordered]@{}

$results['mixed_int_str_keys_rejected_atomic_count'] = Test-Ok {
  $sMix = $SL::new()
  $sMix.Add(1, 'int1'); $sMix.Add(5, 'int5')
  $mixChain = Get-ExcChain { $sMix.Add('str_key', 'v') }
  $sStr = $SL::new([System.StringComparer]::Ordinal)
  $sStr.Add('a', 'va'); $sStr.Add('b', 'vb')
  $ckInt = Get-ExcChain { $null = $sStr.ContainsKey(0) }
  $ikInt = Get-ExcChain { $null = $sStr.IndexOfKey(0) }
  $three = $MIE + '>System.InvalidOperationException>System.ArgumentException'
  ($mixChain -eq $three) -and ($sMix.Count -eq 2) -and $sMix.ContainsKey(1) -and $sMix.ContainsKey(5) -and ($ckInt -eq $three) -and ($ikInt -eq $three)
}

$results['numeric_vs_string_key_sort_order'] = Test-Ok {
  $sInt = $SL::new()
  foreach ($n in @(10, 2, 1)) { $sInt.Add($n, 'n' + $n) }
  $sTxt = $SL::new()
  foreach ($t in @('10', '2', '1')) { $sTxt.Add($t, 't' + $t) }
  $intKeys = @()
  for ($i = 0; $i -lt $sInt.Count; $i++) { $intKeys += $sInt.GetKey($i) }
  $txtKeys = @()
  for ($i = 0; $i -lt $sTxt.Count; $i++) { $txtKeys += $sTxt.GetKey($i) }
  (($intKeys -join ',') -eq '1,2,10') -and ($intKeys[0] -is [int]) -and (($txtKeys -join ',') -eq '1,10,2') -and ($txtKeys[0] -is [string])
}

$results['keys_values_live_readonly_views'] = Test-Ok {
  $sK = $SL::new([System.StringComparer]::Ordinal)
  $sK.Add('a', 10); $sK.Add('b', 20)
  $keysView = $sK.Keys
  $valsView = $sK.Values
  $kb = $keysView.Count
  $vb = $valsView.Count
  $sK.Add('c', 30)
  $ka = $keysView.Count
  $va = $valsView.Count
  ($kb -eq 2) -and ($vb -eq 2) -and ($ka -eq 3) -and ($va -eq 3) -and ($keysView.GetType().FullName -eq 'System.Collections.SortedList+KeyList') -and ($valsView.GetType().FullName -eq 'System.Collections.SortedList+ValueList') -and $keysView.IsReadOnly -and $valsView.IsReadOnly
}

$results['capacity_double_growth_and_trim_to_size'] = Test-Ok {
  $sCap = $SL::new(2)
  $c0 = $sCap.Capacity
  foreach ($k in @('k1', 'k2', 'k3', 'k4', 'k5')) { $sCap.Add($k, $k) }
  $c5 = $sCap.Capacity
  $n5 = $sCap.Count
  $sCap.TrimToSize()
  $ct = $sCap.Capacity
  ($c0 -eq 2) -and ($c5 -eq 8) -and ($n5 -eq 5) -and ($ct -eq 5) -and ($ct -eq $sCap.Count)
}

$results['cic_compare_signs_invariant_and_null_order'] = Test-Ok {
  $cic = [System.Collections.CaseInsensitiveComparer]::new()
  $cicInv = [System.Collections.CaseInsensitiveComparer]::new([System.Globalization.CultureInfo]::InvariantCulture)
  ($cic.GetType().FullName -eq 'System.Collections.CaseInsensitiveComparer') -and ($cic.Compare('a', 'A') -eq 0) -and ($cic.Compare('a', 'b') -lt 0) -and ($cic.Compare('b', 'a') -gt 0) -and ($cicInv.Compare('AB', 'ab') -eq 0) -and ($cicInv.GetType().Name -eq 'CaseInsensitiveComparer') -and ($cicInv.Compare($null, 'a') -eq -1) -and ($cicInv.Compare('a', $null) -eq 1) -and ($cicInv.Compare($null, $null) -eq 0)
}

$results['ci_sortedlist_dup_rejected_keeps_first_spelling'] = Test-Ok {
  $cicInv = [System.Collections.CaseInsensitiveComparer]::new([System.Globalization.CultureInfo]::InvariantCulture)
  $ciList = $SL::new($cicInv)
  $ciList.Add('Name', 'first')
  $dupChain = Get-ExcChain { $ciList.Add('NAME', 'second') }
  $lookup = $ciList['name']
  $key0 = $ciList.GetKey(0)
  ($dupChain -eq ($MIE + '>System.ArgumentException')) -and ($ciList.Count -eq 1) -and ($lookup -eq 'first') -and ($key0 -eq 'Name') -and $ciList.ContainsKey('nAmE')
}

$results['ci_indexer_set_overwrites_value_keeps_spelling'] = Test-Ok {
  $cicInv = [System.Collections.CaseInsensitiveComparer]::new([System.Globalization.CultureInfo]::InvariantCulture)
  $ciList = $SL::new($cicInv)
  $ciList.Add('Name', 'first')
  $setChain = Get-ExcChain { $ciList['NAME'] = 'second' }
  $ciList['nAmE'] = 'third'
  $key0 = $ciList.GetKey(0)
  $valNow = $ciList['name']
  ($setChain -eq 'NO_ERR') -and ($ciList.Count -eq 1) -and ($key0 -eq 'Name') -and ($valNow -eq 'third')
}

$results['ordinal_case_sensitive_keys_coexist'] = Test-Ok {
  $csList = $SL::new([System.StringComparer]::Ordinal)
  $csList.Add('Name', 'v1')
  $csList.Add('name', 'v2')
  $joined = @($csList.Keys) -join ','
  ($csList.Count -eq 2) -and ($joined -eq 'Name,name') -and ($csList['Name'] -eq 'v1') -and ($csList['name'] -eq 'v2') -and ($csList.IndexOfKey('Name') -eq 0) -and ($csList.IndexOfKey('name') -eq 1)
}

$results['sorted_position_iteration_pairs_aligned'] = Test-Ok {
  $s = $SL::new([System.StringComparer]::Ordinal)
  $s.Add('c', 'vc'); $s.Add('a', 'va'); $s.Add('b', 'vb')
  $s['a'] = 'va_new'
  $s.Remove('b')
  $s.Add('d', 'vd')
  $pairs = @()
  for ($i = 0; $i -lt $s.Count; $i++) {
    $kk = $s.GetKey($i)
    $vv = $s.GetByIndex($i)
    $pairs += ($kk + ':' + $vv)
  }
  (($pairs -join ',') -eq 'a:va_new,c:vc,d:vd') -and ($s.Count -eq 3)
}

$results['comparer_controls_indexofkey_positions'] = Test-Ok {
  $sDef = $SL::new()
  $sOrd = $SL::new([System.StringComparer]::Ordinal)
  foreach ($k in @('banana', 'apple', 'Cherry')) { $sDef.Add($k, 'v'); $sOrd.Add($k, 'v') }
  ($sDef.IndexOfKey('Cherry') -eq 2) -and ($sOrd.IndexOfKey('Cherry') -eq 0) -and ($sDef.IndexOfKey('banana') -eq 1) -and ($sOrd.IndexOfKey('banana') -eq 2) -and ($null -eq $sDef.Comparer) -and ($null -eq $sOrd.Comparer)
}

$outLines = @()
foreach ($k in $results.Keys) {
  if ($results[$k] -ne $true) { throw ('check failed: ' + $k) }
  $outLines += ($k + '=true')
}
if ($outLines.Count -ne 10) { throw 'bad result count' }
Write-Output $outLines
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
mixed_int_str_keys_rejected_atomic_count=true
numeric_vs_string_key_sort_order=true
keys_values_live_readonly_views=true
capacity_double_growth_and_trim_to_size=true
cic_compare_signs_invariant_and_null_order=true
ci_sortedlist_dup_rejected_keeps_first_spelling=true
ci_indexer_set_overwrites_value_keeps_spelling=true
ordinal_case_sensitive_keys_coexist=true
sorted_position_iteration_pairs_aligned=true
comparer_controls_indexofkey_positions=true
```

进阶前两项聚焦「比较器如何决定一个键能不能进来、进来后站在哪里」。`mixed_int_str_keys_rejected_atomic_count=true` 在默认构造的表里先成功加入整数键 1 和 5、Count 为 2，再插入字符串键 str_key 时捕获到 MethodInvocationException、InvalidOperationException、ArgumentException 组成的三层链；失败后 Count 仍精确等于 2，ContainsKey 查整数 1 和 5 仍然为 True，说明被拒绝的插入没有污染原有有序数组、原子性保持完整。同一项还在只含字符串键 a、b 的 Ordinal 表上测试 ContainsKey 与 IndexOfKey 传整数零，两者同样抛出这三层链，与 basic 里中括号读整数零返回 null 形成尖锐对比：PS 中括号适配层把问题吞成了 null，直接调集合方法则如实暴露比较失败。`numeric_vs_string_key_sort_order=true` 进一步展示同为默认构造、只改键的运行时类型排序就不同：先按 10、2、1 顺序插入整数键后，位置零到二的键拼成 1,2,10 且位置零的值类型为 int，这是数值大小排序；按同样插入顺序加入字符串键 10、2、1 后拼成 1,10,2 且首键为 string，这是字典序逐字符比较。把数字字符串当数字排序是常见业务 bug，根因往往就是往集合里放键时混用了字符串与数值两种类型。

第三、第四项验证视图与底层存储容量的动态关系。`keys_values_live_readonly_views=true` 在含 a、b 两键的表上先取出 keysView 与 valsView 两个引用，此时两者 Count 都是 2；随后不重新获取属性、直接往原表 Add 键 c 和值 30，再读原来那两个旧引用变量的 Count，两者都变成了 3。类型上 keysView 的 FullName 是 `System.Collections.SortedList+KeyList`，valsView 是 `System.Collections.SortedList+ValueList`，两者 IsReadOnly 都为 True。也就是说 .Keys 与 .Values 不是取出那一刻的快照拷贝，而是挂在原集合上的实时只读视图：「只读」指你不能通过视图自身增删元素，并不妨碍底层字典变化实时反映到视图上。如果你把视图引用存下来跨函数长期持有，默认它内容不变会踩坑；想要稳定快照应在取出时立即用数组枚举固化。`capacity_double_growth_and_trim_to_size=true` 用初始容量 2 构造对象，记录初始 Capacity 为 2，依次加入五个键后 Capacity 自动按倍增路径扩到 8、Count 为 5；调用无返回值的 TrimToSize 后 Capacity 收缩到精确等于 Count 即 5。这给出明确的后台批量构建优化姿势：一次性灌入大量静态键值后可以调一次 TrimToSize 回收多余底层数组容量，但若后续还会频繁追加新键，容量又会重新增长，不必对每次小写入都调用收缩。

第五、第六、第七、第八项组成 CaseInsensitiveComparer 与 Ordinal 的完整对照矩阵。`cic_compare_signs_invariant_and_null_order=true` 先验证独立比较器本身：无参构造类型 FullName 精确为 CaseInsensitiveComparer 全名，Compare 对 a 和 A 返回 0、对 a 和 b 返回小于零、对 b 和 a 返回大于零；带 InvariantCulture 的重载比较 AB 与 ab 也为 0，类型短名为 CaseInsensitiveComparer。更有意思的是比较器对 null 的态度：InvariantCulture 版本比较 null 与字符串 a 得 -1、字符串 a 与 null 得 1、null 与 null 得 0，说明比较器自身定义了 null 排在非 null 之前的全序规则——但前面的 Add 测试已证明 SortedList 在键入口就拒绝 null，根本轮不到比较器去排序 null 键，集合的键约束与比较器函数约定是两个独立层次。`ci_sortedlist_dup_rejected_keeps_first_spelling=true` 把这个大小写不敏感比较器交给 SortedList：先 Add 键 Name 值 first，再 Add 键 NAME 值 second 时因比较结果相等被判重复键，抛 MethodInvocationException 包 ArgumentException 链，Count 保持 1；此时用全小写键 name 去索引器读取命中返回 first，按位置零 GetKey 取出的键名却仍是首次存入时的原始拼写 Name，ContainsKey 传任意混合大小写 nAmE 也返回 True。对需要把键名再写回外部文件的程序来说，「查询键可忽略大小写、存储键保留首写拼写」这条特性非常关键。

第七到第十项把覆盖赋值、Ordinal 对照、位置遍历配对和 IndexOfKey 相对性收尾。`ci_indexer_set_overwrites_value_keeps_spelling=true` 在大小写不敏感表已有键 Name 的基础上，先后通过 NAME 和 nAmE 两个大小写变体做中括号赋值：第一次赋值用 Get-ExcChain 验证完全不抛错，随后连续覆盖后 Count 始终为 1，GetKey 零读出的存储键依旧是 Name，而用全小写 name 读出的值已经变成最后一次赋的 third。也就是说索引器覆盖只替换值槽，不会把存储键改写成后传入的大小写变体。`ordinal_case_sensitive_keys_coexist=true` 换用 StringComparer.Ordinal 表插入 Name 和 name 两个键：两者都能共存，Count 精确为 2，键序列拼接为 Name,name（大写 N 码值 78 排在小写 n 码值 110 之前），两个键各自索引器读回各自的值 v1 与 v2，IndexOfKey 分别为 0 与 1，证明在 Ordinal 下它们是身份完全不同的两个键。`sorted_position_iteration_pairs_aligned=true` 模拟真实增删改混合操作：先乱序插入 c、a、b，再用索引器更新 a 的值为 va_new、Remove 删掉键 b、Add 加入 d，随后用从零到 Count 减一的循环同步调 GetKey 与 GetByIndex 组装冒号分隔对，最终拼出 a:va_new,c:vc,d:vd，键位置与值位置严格对齐。最后 `comparer_controls_indexofkey_positions=true` 回到 basic 的两张排序表再次确认 IndexOfKey 的实例相对性：Cherry 在默认文化表里位置为 2、在 Ordinal 表里位置为 0，banana 则分别为 1 和 2，同时两表 .Comparer 读取都为 null 也不影响各自排序索引的正确性。结论很直接：位置索引和 IndexOfKey 的返回值只在当前实例、当前比较器和当前内容状态下成立，跨表传递位置下标或跨实例硬编码位置都不可靠。

## 注意事项与适用边界

- PS 5.1 的非泛型 SortedList 没有公开 Comparer 属性可读回，点号访问静默返回 null；比较器只能在构造时传入，脚本里应自行记录所选比较策略以便后续审计。
- 中括号索引器对整数零与缺失字符串键都静默返回 null，显式 get_Item 与 Remove 遇到类型不匹配整数键却抛三层包装链；不要混用中括号与直接方法调用验证同一假设。
- 默认比较器按当前文化规则排序字符串，跨机器或跨语言交换键顺序与 IndexOfKey 位置时可能漂移；需要固定契约时显式使用 StringComparer.Ordinal 或 InvariantCulture 比较器。
- .Keys 与 .Values 是实时联动的只读视图而非快照，取出引用后再向原表增删键会改变视图 Count；需要稳定遍历时先枚举固化到数组，或对遍历期间的原表修改做隔离。

