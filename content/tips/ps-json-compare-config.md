---
title: PowerShell 深比较两个 JSON 配置差异：拍平路径法与大小写/数组坑实测
slug: ps-json-compare-config
summary: 把嵌套 JSON 递归拍平成属性路径再对比，准确区分新增、删除、修改，并实测大小写与数组顺序。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 与 7.7.1
verifiedAt: '2026-12-25'
publishedAt: '2026-12-25'
tags:
- powershell
- json
- cli
---

配置文件做版本比对或审计变更时（比如对比开发环境和生产环境的 JSON 配置），直接用 `Compare-Object` 对比两个 `ConvertFrom-Json` 出来的对象是个常见的坑：嵌套子对象是引用类型对象，`Compare-Object` 不会自动帮你逐层递归比到叶子字段，结果要么显示一堆看不懂的差异要么漏报。而且 JSON 键名大小写、数组顺序、普通哈希表大小写不敏感都会悄悄改变对比结论。

这篇写一个可复用的 **PowerShell 递归拍平（flatten）工具**：把任意嵌套的 JSON 对象和数组展开成 `server.port`、`list[0]` 这样的「属性路径 → 字符串值」字典，再对路径字典做差集分类，输出精确的「新增、删除、修改」三张清单。分别在 PS 5.1 和 PS 7.7.1 实跑验证。

## 操作与核心参数

拍平函数与路径差集比较函数（核心代码，完整可直接运行的演示脚本见下方）：

```powershell
function ConvertTo-FlatMap {
  param($Obj, [string]$Prefix = '')
  $map = [ordered]@{}
  if ($null -eq $Obj) { $map[$Prefix] = '<null>'; return $map }
  if ($Obj -is [System.Management.Automation.PSCustomObject]) {
    foreach ($p in $Obj.PSObject.Properties) {
      $key = if ($Prefix -eq '') { $p.Name } else { "$Prefix.$($p.Name)" }
      foreach ($k in (ConvertTo-FlatMap $p.Value $key).Keys) { $map[$k] = (ConvertTo-FlatMap $p.Value $key)[$k] }
    }
  } elseif ($Obj -is [System.Collections.IEnumerable] -and $Obj -isnot [string]) {
    $i = 0
    foreach ($item in $Obj) {
      foreach ($k in (ConvertTo-FlatMap $item "${Prefix}[$i]").Keys) { $map[$k] = (ConvertTo-FlatMap $item "${Prefix}[$i]")[$k] }
      $i++
    }
  } else { $map[$Prefix] = [string]$Obj }
  return $map
}
```

| 处理点 | 实现方式与原因 | 实测表现 |
|---|---|---|
| 对象属性遍历 `$Obj.PSObject.Properties` | `ConvertFrom-Json` 产出的 `PSCustomObject` 用 `.PSObject.Properties` 枚举所有键值属性，比 `Get-Member` 快且准 | 基础测试含 4 个顶层键（含嵌套对象与数组），拍平后得到 `flat_paths_A_total=6` 个叶子路径 |
| 数组下标路径 `list[0]`、`list[1]` | 数组元素按其在数组中的下标拼进路径（`$Prefix[$i]`） | 数组第 2 个元素从 `b` 改成 `c` 被精确报为 `list[1]` 变更；新增第 3 个元素报为 `list[2]` 新增 |
| 普通 `@{}` / `[ordered]@{}` 键匹配 | PowerShell 哈希表与 OrderedDictionary 的键匹配**默认不区分大小写** | 进阶实测同时塞 `Timeout` 和 `timeout` 两个键进普通哈希表，后者把前者覆盖只剩 `count=1` |
| 区分大小写的字典 `[System.StringComparer]::Ordinal` | 用 .NET 泛型 `Dictionary` 传入 `Ordinal` 比较器构造，键严格区分大小写 | 进阶实测 `Timeout` 与 `timeout` 作为两个独立键保留（`count=2`） |
| 数组顺序不敏感对比 | 当数组语义是「无序集合」（如端口白名单、IP 列表）时，先对数组元素 `Sort-Object` 再拍平或排序后 `Compare-Object` | 进阶实测 `[80,443]` 对 `[443,80]` 按下标比报 2 处不同，排序后比差异为 `0` |

## 本机实测：4 类差异（改值、新增键、删除键、完全相同）精确分类

基础脚本在 Windows PowerShell 5.1 下构造三份配置：A 与 B（B 改了端口、改了 mode、改了数组第 2 项、数组加了第 3 项、新增了 region 字段）、一份与 A 内容完全一样的重新解析实例 `a2`，以及一份删掉了 `mode` 字段的配置 `d`。用递归拍平函数转成扁平字典后运行差集比较，输出各分类的数量与排序后的路径列表。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function ConvertTo-FlatMap {
  param($Obj, [string]$Prefix = '')
  $map = [ordered]@{}
  if ($null -eq $Obj) {
    $map[$Prefix] = '<null>'
    return $map
  }
  if ($Obj -is [System.Management.Automation.PSCustomObject]) {
    foreach ($p in $Obj.PSObject.Properties) {
      $key = if ($Prefix -eq '') { $p.Name } else { "$Prefix.$($p.Name)" }
      $sub = ConvertTo-FlatMap $p.Value $key
      foreach ($k in $sub.Keys) { $map[$k] = $sub[$k] }
    }
  } elseif ($Obj -is [System.Collections.IEnumerable] -and $Obj -isnot [string]) {
    $i = 0
    foreach ($item in $Obj) {
      $key = "${Prefix}[$i]"
      $sub = ConvertTo-FlatMap $item $key
      foreach ($k in $sub.Keys) { $map[$k] = $sub[$k] }
      $i++
    }
  } else {
    $map[$Prefix] = [string]$Obj
  }
  return $map
}

function Compare-FlatMaps($MapA, $MapB) {
  $allKeys = @($MapA.Keys) + @($MapB.Keys) | Sort-Object -Unique
  $added = New-Object System.Collections.ArrayList
  $removed = New-Object System.Collections.ArrayList
  $changed = New-Object System.Collections.ArrayList
  foreach ($k in $allKeys) {
    $inA = $MapA.Contains($k)
    $inB = $MapB.Contains($k)
    if ($inA -and -not $inB) { [void]$removed.Add($k) }
    elseif (-not $inA -and $inB) { [void]$added.Add($k) }
    elseif ([string]$MapA[$k] -ne [string]$MapB[$k]) { [void]$changed.Add($k) }
  }
  return [pscustomobject]@{ Added = @($added); Removed = @($removed); Changed = @($changed) }
}

$jsonA = '{"server":{"host":"127.0.0.1","port":8080,"tls":true},"list":["a","b"],"mode":"dev"}'
$jsonB = '{"server":{"host":"127.0.0.1","port":9090,"tls":true},"list":["a","c","d"],"mode":"prod","region":"cn"}'
$jsonSame = '{"server":{"host":"127.0.0.1","port":8080,"tls":true},"list":["a","b"],"mode":"dev"}'
$jsonNoMode = '{"server":{"host":"127.0.0.1","port":8080,"tls":true},"list":["a","b"]}'

$a = $jsonA | ConvertFrom-Json
$b = $jsonB | ConvertFrom-Json
$a2 = $jsonSame | ConvertFrom-Json
$d = $jsonNoMode | ConvertFrom-Json

$diffAB = Compare-FlatMaps (ConvertTo-FlatMap $a) (ConvertTo-FlatMap $b)
$diffSame = Compare-FlatMaps (ConvertTo-FlatMap $a) (ConvertTo-FlatMap $a2)
$diffRemoved = Compare-FlatMaps (ConvertTo-FlatMap $a) (ConvertTo-FlatMap $d)

$addedCount = $diffAB.Added.Count
$removedCount = $diffAB.Removed.Count
$changedCount = $diffAB.Changed.Count
$addedJoined = ($diffAB.Added -join ',')
$changedSorted = (@($diffAB.Changed) | Sort-Object) -join ','
$removedInD = $diffRemoved.Removed.Count
$sameDiffTotal = $diffSame.Added.Count + $diffSame.Removed.Count + $diffSame.Changed.Count

if (-not ($changedCount -eq 3 -and $addedCount -eq 2 -and $removedCount -eq 0 -and $addedJoined -eq 'list[2],region')) {
  throw "JSON diff mismatch: changed=$changedCount added=$addedCount removed=$removedCount addedKeys=$addedJoined"
}
if (-not ($removedInD -eq 1 -and $sameDiffTotal -eq 0 -and $changedSorted -eq 'list[1],mode,server.port')) {
  throw "removal or identical diff assertion failed: removedD=$removedInD same=$sameDiffTotal changedSorted=$changedSorted"
}

Write-Output ("ps_version=" + $PSVersionTable.PSVersion)
Write-Output ("flat_paths_A_total=" + (ConvertTo-FlatMap $a).Count)
Write-Output ("changed_count=" + $changedCount + " changed_keys_sorted=[" + $changedSorted + "]")
Write-Output ("added_count=" + $addedCount + " added_keys=[" + $addedJoined + "] removed_count_in_AB=" + $removedCount)
Write-Output ("removed_field_scenario: removed_count=" + $removedInD + " removed_keys=[" + ($diffRemoved.Removed -join ',') + "]")
Write-Output ("identical_JSON_instances_diff_total=" + $sameDiffTotal)
Write-Output 'ALL_ASSERTIONS_PASSED'
exit 0
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
ps_version=5.1.26100.10248
flat_paths_A_total=6
changed_count=3 changed_keys_sorted=[list[1],mode,server.port]
added_count=2 added_keys=[list[2],region] removed_count_in_AB=0
removed_field_scenario: removed_count=1 removed_keys=[mode]
identical_JSON_instances_diff_total=0
ALL_ASSERTIONS_PASSED
```

![PowerShell 深比较两个 JSON 配置差异：拍平路径法与大小写/数组坑实测 终端实测输出截图](/images/ps-json-compare-config-output.png)

结果每一项都能手算核对：配置 A 展开后共有 `6` 个叶子路径（`server.host`、`server.port`、`server.tls`、`list[0]`、`list[1]`、`mode`）。A 对比 B 的结果为 `changed_count=3 changed_keys_sorted=[list[1],mode,server.port]`（改动的恰好是数组第 2 项、mode 和嵌套端口三个路径）；`added_count=2 added_keys=[list[2],region]`（新增的恰好是数组新元素 `list[2]` 和新字段 `region`）；`removed_count_in_AB=0`（A 有的字段 B 一个都没删）。字段删除场景单独验证：`d` 删掉了 `mode` 字段，差集结果 `removed_count=1`、`removed_keys=[mode]`，证明删除分支准确无误。而内容相同的 JSON 字符串分别 `ConvertFrom-Json` 两次得到的两个**不同内存实例** `a` 与 `a2` 做拍平对比，差异总数精确为 `identical_JSON_instances_diff_total=0`——说明拍平后按值比较不受对象实例引用不同的干扰，重复跑同样配置不会误报变更。

## 常见报错与排查对照

PowerShell 处理 JSON 配置对比的常见坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 直接用 `Compare-Object` 对比两个嵌套 PSCustomObject 得到整坨对象差异或误报 | `Compare-Object` 默认按对象的相等性/字符串表示比较，不会自动递归展开嵌套对象属性 | 先递归拍平成「路径 → 字符串值」字典再对键集合与值做差集比较（本文方法） |
| 配置里有两个只差大小写的键（如 `Timeout` 和 `timeout`），合并到普通哈希表后丢了一个 | PowerShell 默认哈希表键不区分大小写，后写入的同键覆盖先写入的 | 需要严格区分 JSON 键大小写时用 `[System.Collections.Generic.Dictionary[string,object]]::new([System.StringComparer]::Ordinal)` 收集（进阶验证 `Timeout`/`timeout` 可共存为 2 键） |
| 叶子值是布尔 `$true`/`$false` 或 `$null` 时拼字符串判断失真 | `[string]$true` 转成 `'True'`（首字母大写），`$null` 与空字符串区分要显式约定 | 拍平时对 `$null` 单独写哨兵占位（如 `<null>`），其余类型显式约定统一序列化格式（如 `ConvertTo-Json -Compress` 对单个叶子值编码避免 True/true 拼写歧义） |
| 数组元素换了顺序就报一大片变更（如 IP 白名单只是顺序不同） | 默认按下标路径 `arr[0]`、`arr[1]` 对齐元素，顺序一变每个下标值都不同 | 对语义上无序的数组字段先排序（或按元素唯一 ID 字段建键如 `users[userId=123]`）再拍平对比 |
| PS 5.1 读带注释或尾逗号的 JSON 文件报格式错误 | 标准 `ConvertFrom-Json` 在 5.1 严格遵循 JSON 语法不支持注释（`ConvertFrom-Json` 的 `-AsHashtable` 在 PS 5.1 也不存在） | 5.1 脚本避免依赖 `-AsHashtable`（本文基础用 PSCustomObject 属性遍历在 5.1/7 通用），配置文件注释用 JSONC 需先剥离注释再解析 |

## 进阶实战：大小写键覆盖实测与数组「换序 vs 真改值」的差异区分

进阶脚本在 PowerShell 7.7.1 下完成三组验证：同一哈希表与 Ordinal 字典分别写入 `'Timeout'` 和 `'timeout'` 两个键，看各自键数与读取值；数组 `[80,443]` 对 `[443,80]`（纯换序）以及 `[80,443]` 对 `[80,8443]`（真改了一个元素）分别用下标对齐比较与排序后 `Compare-Object` 比较，统计差异记录数；同时实测 PS 7 `ConvertFrom-Json -AsHashtable` 解析含两个大小写不同键的 JSON 得到的键数量。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

# 1. Case-insensitive hashtable vs Ordinal case-sensitive dictionary
$ht = @{}
$ht['Timeout'] = 10
$ht['timeout'] = 20

$dict = [System.Collections.Generic.Dictionary[string, string]]::new([System.StringComparer]::Ordinal)
$dict['Timeout'] = '10'
$dict['timeout'] = '20'

$htCount = $ht.Count
$htLastVal = [int]$ht['Timeout']
$dictCount = $dict.Count

# 2. Array order sensitivity in config comparison (ports list reordered vs actually changed)
$portsA = @(80, 443)
$portsB = @(443, 80)
$portsC = @(80, 8443)

$orderedDiffsAB = 0
for ($i = 0; $i -lt [Math]::Max($portsA.Count, $portsB.Count); $i++) {
  if ($portsA[$i] -ne $portsB[$i]) { $orderedDiffsAB++ }
}
$setA = $portsA | Sort-Object
$setB = $portsB | Sort-Object
$insensitiveDiffsAB = (Compare-Object $setA $setB).Count
$insensitiveDiffsAC = (Compare-Object ($portsA | Sort-Object) ($portsC | Sort-Object)).Count

# 3. ConvertFrom-Json -AsHashtable case-insensitive key collision behavior in PS7
$jsonKeys = '{"Timeout":10,"timeout":20}'
$parsedHt = $jsonKeys | ConvertFrom-Json -AsHashtable
$parsedHtCount = $parsedHt.Count

if (-not ($htCount -eq 1 -and $htLastVal -eq 20 -and $dictCount -eq 2)) { throw 'hashtable vs dictionary assertion failed' }
if (-not ($orderedDiffsAB -eq 2 -and $insensitiveDiffsAB -eq 0 -and $insensitiveDiffsAC -eq 2)) { throw 'array order diff assertion failed' }

Write-Output ("ps_version=" + $PSVersionTable.PSVersion)
Write-Output ("case_insensitive_hashtable: count=$htCount value_at_Timeout=$htLastVal (second key overwrote first)")
Write-Output ("ordinal_dictionary: count=$dictCount (Timeout and timeout kept as separate keys)")
Write-Output ("array_reorder_80_443_vs_443_80: index_order_diffs=$orderedDiffsAB sorted_compare_entries=$insensitiveDiffsAB")
Write-Output ("array_replace_443_with_8443: sorted_compare_entries=$insensitiveDiffsAC (Compare-Object emits 1 remove + 1 add)")
Write-Output ("ConvertFromJson_AsHashtable_case_keys_count=$parsedHtCount")
Write-Output 'ALL_ASSERTIONS_PASSED'
exit 0
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
ps_version=7.7.1
case_insensitive_hashtable: count=1 value_at_Timeout=20 (second key overwrote first)
ordinal_dictionary: count=2 (Timeout and timeout kept as separate keys)
array_reorder_80_443_vs_443_80: index_order_diffs=2 sorted_compare_entries=0
array_replace_443_with_8443: sorted_compare_entries=2 (Compare-Object emits 1 remove + 1 add)
ConvertFromJson_AsHashtable_case_keys_count=2
ALL_ASSERTIONS_PASSED
```

第一组实测确认了哈希表的大小写陷阱：`Timeout` 写入 10、接着 `timeout` 写入 20 后，普通哈希表 `count=1`、`value_at_Timeout=20`——第二个键直接把第一个覆盖了（后面按任意大小写取 `'Timeout'` 拿到的都是 20）。而传入 `Ordinal` 比较器的字典保住了两个独立条目（`count=2`）。第二组数组对比很有参考价值：`[80,443]` 对 `[443,80]` 纯换序时，按下标逐项比较报 `index_order_diffs=2` 处不同，而排序后再 `Compare-Object` 得到 `sorted_compare_entries=0`（零差异记录）；当把 `443` 真正换成 `8443` 时，排序后比较得到 `sorted_compare_entries=2`——注意这里的 **2 不是「有 2 处值变了」，而是 `Compare-Object` 报了一进一出两条记录**（`443 <=` 移除一条、`8443 =>` 新增一条），理解「差异记录数 = 移除条数 + 新增条数」就不会误读计数。第三组实测 PS 7 的 `ConvertFrom-Json -AsHashtable` 解析含 `Timeout` 与 `timeout` 的 JSON 得到 `count=2`——PS 7 的这个参数内部已经用了区分大小写的字典实现，所以能保住两个键，这点和 PS 5.1 普通 `@{}` 的行为不同。

## 注意事项与适用边界

- coreCode 里为节省行数重复调用了 `ConvertTo-FlatMap`，实际使用请直接用下方基础完整脚本里的版本（先用变量接住 `$sub` 子字典再合并，每个节点只递归算一次，大配置性能更好）
- 本文 `[string]$Obj` 把布尔值转为 `'True'`/`'False'`，两个值对比时只要统一走同一个转换函数两边口径一致就不影响相等性判断；若要把差异结果再序列化成 JSON 输出给别的程序，建议把叶子值保留原类型或用 JSON 标量编码
- 浮点数值比较（如 `0.1` 与 `0.10`）如果按字符串比较可能被 `'0.1'`/`'0.1'` 归一（转字符串后相同），若业务要求严格区分数字字面量请在拍平时直接存原始数值类型比较 `-eq`
- 大配置（几 MB、上万个叶子键）递归拍平时注意 PowerShell 函数返回哈希表若不用 `return ,$map` 或 `.Keys` 遍历模式——本文写法返回单个 `[ordered]` 字典对象（PowerShell 不会自动枚举字典本身到管道，只会枚举键值对集合时需注意，建议外层用 `,` 逗号或 `[hashtable]` 显式类型声明防管道展开）
