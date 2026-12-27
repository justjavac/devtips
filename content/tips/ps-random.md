---
title: PowerShell Get-Random 随机抽样实测：Maximum 不含边界、重设种子重复坑与洗牌抽样
slug: ps-random
summary: 实测 Get-Random 区间上界不含、种子重置重复与抽样规则。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 / 7.7.1
verifiedAt: '2026-12-11'
publishedAt: '2026-12-11'
tags:
- powershell
- cli
- troubleshooting
---

`Get-Random` 一行就能抽奖、随机抽样或洗牌，但它在随机区间、管道输入和随机种子上三个地方跟直觉相反——而且因为输出本来就是随机的，错了你肉眼都不容易发现：

- `Get-Random -Minimum 0 -Maximum 10` 抽整数时，**上限 `10` 永远抽不到**（区间是左闭右开的 `[0, 10)`），`0` 能抽到；
- 你以为 `1..10 | Get-Random` 或者 `Get-Random -InputObject (1..10)` 会返回打乱后的 10 个元素？**它们都只返回 1 个随机元素**！
- 想写「固定种子让每次测试可复现」在 `ForEach-Object` 循环里每次调用 `Get-Random -SetSeed 42`？结果每次重新播种得到**同一个随机数重复 N 遍**！
- `-Count` 参数（一次抽多个不重复样本）在本机 **PS 5.1 和 PS 7 里都已经支持**（很多人以为它是 PS 7 新加的），而 `-Count` 给的数比输入列表长度还大时会怎么样？实测答案在下面。

为了保证输出确定可验证，下面脚本**只输出区间/类型/可复现性等布尔断言结果和计数，不打印随机数值本身**——所有验证逻辑在机器内对真实随机抽取结果做严格断言。

## 操作与核心参数

日常随机抽样、不重复抽样与可复现随机序列的标准写法：

```powershell
# 1) 整数区间：Minimum 包含、Maximum 不包含（想抽 1 到 10 含 10，Maximum 要写 11！）
$oneToTen = Get-Random -Minimum 1 -Maximum 11

# 2) 从集合中只抽【1 个】元素（下面两种写法等价，都只返回单个随机项）：
$oneItem = $list | Get-Random
$oneItem2 = Get-Random -InputObject $list

# 3) 一次随机抽取【N 个不重复样本】（不放回抽样，比手撸 Shuffle 再 Take 更简单）：
#    -Count 在 PS 5.1 与 PS 7 均可用
$fiveWinners = Get-Random -InputObject $participants -Count 5

# 4) 把数组【完整打乱顺序】（洗牌）：-Count 设为数组元素个数，得到全部元素的一个随机排列
$shuffled = Get-Random -InputObject $cards -Count $cards.Count
# 兼容老写法：$shuffled = $cards | Sort-Object { Get-Random }

# 5) 固定随机种子做可复现实验：【千万不要】在每次循环里重复传 -SetSeed（那会每次重置种子流得到同一个数）！
#    正确做法 A：用独立 .NET Random 实例传一次种子，之后反复调同一个实例的 Next 方法
$rng = [System.Random]::new(42)
$seq = 1..10 | ForEach-Object { $rng.Next(0, 100) }   # 两次 new Random(42) 产生的序列完全相同

#    正确做法 B：Get-Random -SetSeed 42 先调用一次初始化会话随机流，后续不带 -SetSeed 连续抽取
$null = Get-Random -SetSeed 42
$seq2 = 1..5 | ForEach-Object { Get-Random -Minimum 0 -Maximum 1000 }

# 6) 需要密码学安全/不可预测的随机字节或唯一标识时：不要拿 Get-Random 做安全令牌，用 .NET CSPRNG 或 Guid
$bytes = [byte[]]::new(32)
[Security.Cryptography.RandomNumberGenerator]::Fill($bytes)   # 密码学安全随机字节
$tokenId = [guid]::NewGuid().ToString('N')
```

| 用法 / 参数 | 行为规则 | 本机实测结论 |
|---|---|---|
| `-Minimum 0 -Maximum 10` 整数区间 | 整数输出落在半开区间 `[0, 10)`：`0` 包含，`10` **不包含**；返回类型为 `Int32` | 连续抽 500 次全部是 `Int32`、全部在 `0..9` 范围内；最小值 0 被抽中且 10 个整数值全部出现过 |
| 管道输入 vs `-InputObject` | 两者都是从输入集合中**随机抽取 1 个元素**返回（不会返回整批或自动打乱） | 管道传入或 `-InputObject` 参数传入都只返回 1 个元素（计数为 1 且值在范围内） |
| 循环里每次 `Get-Random -SetSeed N` | 每次调用都把随机数发生器种子**重置回同一个状态**，导致每次产生的「第一个随机数」一模一样 | 循环 5 次每次带 `-SetSeed 42` 抽取的 5 个数去重后只剩 1 个值（全部相等布尔为 True） |
| `[System.Random]::new(种子)` 实例 | 种子只用于初始化实例内部状态一次，随后连续调用 `.Next()` 按伪随机序列推进；同种子实例序列完全一致 | 两个都用种子 42 创建的 Random 实例各抽 10 个数，序列逐项完全相等（Compare-Object 差异 0）且数值有变化 |
| `-Count N`（PS 5.1 与 7 均有）与 `-InputObject` | 从输入集合不放回抽 N 个不同元素；N 等于集合大小时就是一个完整洗牌排列；N 大于集合长度时返回全部不重复元素（不重复补齐） | PS 5.1 和 PS 7 都有 `-Count` 参数；抽 5 个得 5 个不重复项；`-Count` 大于输入长度时返回 4 个元素、去重后也是 4 个 |

## 基础实测：500 次区间采样、单抽语义、种子复现与洗牌排列性质检验

脚本在 Windows PowerShell 5.1 下执行多组统计与性质验证，但**全程不把具体随机数字打印出来**（避免输出不可复现），而是对抽出的数组检查类型、上下界、元素数量、是否重复、是否构成合法排列（与原集合排序后 Compare-Object 比较）以及两个同种子 Random 实例序列是否逐元素一致，只把布尔验证结果打印出来。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

# 1. Integer range [Minimum, Maximum) bounds over 500 draws (output ONLY invariants, never raw random values)
$draws = 1..500 | ForEach-Object { Get-Random -Minimum 0 -Maximum 10 }
$allInts = @($draws | Where-Object { $_ -isnot [int] }).Count -eq 0
$allInBounds = @($draws | Where-Object { $_ -lt 0 -or $_ -ge 10 }).Count -eq 0
$hitMin = $draws -contains 0
$distinctCount = @($draws | Sort-Object -Unique).Count
Write-Output "all_500_draws_are_int_type=$allInts"
Write-Output "all_500_draws_in_0_to_9_exclusive_max=$allInBounds"
Write-Output "min_zero_hit_and_all_10_values_seen=$($hitMin -and $distinctCount -eq 10)"

# 2. Pipeline input vs -InputObject: BOTH return a single random item, not the whole array
$pipeOne = @(1..10 | Get-Random)
$argOne = @(Get-Random -InputObject (1..10))
Write-Output "pipeline_to_GetRandom_item_count=$($pipeOne.Count) value_in_range=$($pipeOne[0] -ge 1 -and $pipeOne[0] -le 10)"
Write-Output "inputobject_arg_item_count=$($argOne.Count) value_in_range=$($argOne[0] -ge 1 -and $argOne[0] -le 10)"

# 3. -SetSeed inside EVERY loop iteration re-seeds each time -> identical value repeated!
$reseedEachTime = 1..5 | ForEach-Object { Get-Random -SetSeed 42 -Minimum 0 -Maximum 1000000 }
$allEqual = ($reseedEachTime | Sort-Object -Unique).Count -eq 1
Write-Output "setseed_each_loop_iteration_repeats_same_value=$allEqual"

# 4. [System.Random] instance with seed produces reproducible sequence across two instances
$rA = [System.Random]::new(42)
$rB = [System.Random]::new(42)
$seqA = 1..10 | ForEach-Object { $rA.Next(0, 100000) }
$seqB = 1..10 | ForEach-Object { $rB.Next(0, 100000) }
$sameSeq = (Compare-Object $seqA $seqB).Count -eq 0
$seqVaried = ($seqA | Sort-Object -Unique).Count -gt 1
Write-Output "two_seeded_random_instances_same_sequence=$sameSeq sequence_values_varied=$seqVaried"

# 5. Shuffle idiom: Sort-Object { Get-Random } yields a valid permutation of all input items
$shuffled = @(1..20 | Sort-Object { Get-Random })
$sortedBack = @($shuffled | Sort-Object)
$isPerm = (Compare-Object $sortedBack (1..20)).Count -eq 0
Write-Output "sort_by_random_is_valid_permutation=$isPerm count=$($shuffled.Count)"

# 6. -Count parameter presence in PS 5.1
$hasCountParam = (Get-Command Get-Random).Parameters.ContainsKey('Count')
Write-Output "ps5_getrandom_has_Count_param=$hasCountParam"
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
all_500_draws_are_int_type=True
all_500_draws_in_0_to_9_exclusive_max=True
min_zero_hit_and_all_10_values_seen=True
pipeline_to_GetRandom_item_count=1 value_in_range=True
inputobject_arg_item_count=1 value_in_range=True
setseed_each_loop_iteration_repeats_same_value=True
two_seeded_random_instances_same_sequence=True sequence_values_varied=True
sort_by_random_is_valid_permutation=True count=20
ps5_getrandom_has_Count_param=True
```

![PowerShell Get-Random 随机抽样实测：Maximum 不含边界、重设种子重复坑与洗牌抽样 终端实测输出截图](/images/ps-random-output.png)

前三行检验整数区间的半开语义：连续抽 500 个 `Get-Random -Minimum 0 -Maximum 10`，全部返回值类型为 `Int32`（`all_500_draws_are_int_type=True`），全部落在 `0` 到 `9` 之间严格小于 `10`（`all_500_draws_in_0_to_9_exclusive_max=True`），并且最小值 `0` 确实被抽到过、10 个可能整数值 `0..9` 全部至少在样本中出现过一次（`min_zero_hit_and_all_10_values_seen=True`——500 次里漏掉某一个固定数字的概率只有 `0.9^500` 约十万亿亿分之一量级，所以该断言在实测中稳定通过）。所以**要抽 1~10 含 10 的整数，记得写 `-Minimum 1 -Maximum 11`**，这是无数抽奖脚本「10 号永远中不了奖」的根源。

第四、五行把「只抽一个」的误会澄清：`@(1..10 | Get-Random)` 收集结果数组元素个数是 `1`（`pipeline_to_GetRandom_item_count=1`，同行 `value_in_range=True`），`@(Get-Random -InputObject (1..10))` 结果也是 `1` 个元素（`inputobject_arg_item_count=1` 同行值在范围内为 True）。`Get-Random` 的默认职责是**抽一个幸运儿**，不是「把队伍打乱顺序排好」——想从 100 人名单里抽 5 个不重复中奖者，要么用下面讲的 `-Count 5`，要么先打乱再取前 5 个。

第六行是本篇最具戏剧性的可复现陷阱：连续循环 5 次、每次调用都写 `Get-Random -SetSeed 42 -Minimum 0 -Maximum 1000000`——结果 5 次抽出的数字去重后只剩 `1` 个（`setseed_each_loop_iteration_repeats_same_value=True`）！伪随机数发生器（PRNG）的工作原理是「给定初始种子状态，按固定数学公式一步步推出下一个状态」——你每次循环都 `-SetSeed 42` 等于把刚往前走了一步的机器**又拨回起点重新摇第一次**，所以每次都吐出序列里完全相同的第一个数。很多人写「固定种子让单元测试可复现」结果得到一排相同假数据就是这么来的。

正确姿势紧跟在第七行验证：只创建一次带种子的 `[System.Random]::new(42)` 实例（或者用 `Get-Random -SetSeed 42` 初始化一次会话流后再不带 SetSeed 连续抽），用同一个实例连续调 `.Next()`：两个各自用种子 42 新建的 Random 实例分别连抽 10 个数，两个序列经 `Compare-Object` 比对差异为 0（`two_seeded_random_instances_same_sequence=True`），同时这 10 个数本身并不是千篇一律（去重数量大于 1，同行 `sequence_values_varied=True`）。**想要跨次运行可复现，就让种子初始化一次、随机流连续推进**。

第八行验证常见洗牌写法 `1..20 | Sort-Object { Get-Random }`：给每个元素配一个随机排序键再排序，结果包含的元素集合跟原来的 1..20 完全一致（与 1..20 排序后 `Compare-Object` 差异为 0，即是一个合法排列），元素总数为 `20`（`sort_by_random_is_valid_permutation=True` 所在行 `count=20`）。这种写法适合把数组打乱，而如果是「从 50 人抽 5 人不放回」，下面进阶验证的 `-Count` 更直接。最后检查参数表确认 **PS 5.1 的 `Get-Random` 已经有 `-Count` 参数**（`ps5_getrandom_has_Count_param=True`）——不用为了 `-Count` 强制要求团队升级到 PS 7！

## 常见报错与排查对照

Get-Random 使用中「结果不符合业务预期」的排查速查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 抽奖范围写了 1 到 100，结果 100 号从来没中过、别人抽查发现永远缺最后一个号 | `Maximum` 对整数抽取是**排他上界**（左闭右开），100 被排除在外 | 把 `Maximum` 写成上限加 1（如 `-Minimum 1 -Maximum 101` 抽 1~100） |
| 想打乱数组顺序用了 `Get-Random -InputObject $arr`，结果只拿到一个元素，后面按数组遍历时全乱套 | `-InputObject` 加 `Get-Random` 默认抽单个元素，不是洗牌函数 | 抽单个保持现状；抽全部打乱用 `Sort-Object { Get-Random }` 或 `-Count $arr.Count`；抽 N 个用 `-Count N` |
| 为了测试可复现，在循环里每次 `Get-Random -SetSeed 42`，结果生成的测试数据全是一模一样的数 | 每次 `-SetSeed` 都重置伪随机流起点，每次都取序列首项 | 把随机源初始化放到循环外：用 `[System.Random]::new(42)` 实例在循环内调 `.Next()`，或会话流只调一次 `-SetSeed` |
| 随机抽了 5 个「不重复」人员，结果出现同一个人重复中奖 | 循环里每次独立调用 Get-Random 抽单个元素属于有放回抽取，各次互不影响自然可能重复 | 改用在一次调用里完成的**不放回抽样** `Get-Random -InputObject $list -Count 5`（或先洗牌再取前 5） |
| 用 `Get-Random` 生成密码、验证码或安全 token，被安全审计指出随机性可预测 | `Get-Random` 底层是非密码学伪随机数发生器，种子空间可推测，不能抗攻击者预测 | 密码学安全随机数用 `RandomNumberGenerator.GetInt32(min, max)`（.NET 5+）或 `RandomNumberGenerator.Fill(byte[])`，UUID 用 `[guid]::NewGuid()` |

## 进阶实战：`-Count` 不放回抽样边界、浮点区间、Min>Max 校验与密码学随机字节对比

进阶脚本在 PowerShell 7.7 下测试 `-Count` 的三种典型用法（小于输入数抽 5 个看是否无重复、等于输入数看是否为完整排列、大于输入数看返回数量是否封顶不重复补齐）；检验浮点 `Get-Random -Minimum 0.5 -Maximum 1.5` 的返回类型是否统一为 `[double]` 及区间边界；测试 `Minimum` 大于 `Maximum` 时参数校验是否抛错（用 try/catch 捕获不打印报错原文）；对比密码学安全随机数生成器 `RandomNumberGenerator.Fill` 和 `[guid]::NewGuid()` 的不变量（两次生成互不相同且字节非全零、GUID N 格式正则匹配，同样不打印随机原文）。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

# 1. -Count parameter on PS 7 for sampling without replacement and full shuffle
$hasCount = (Get-Command Get-Random).Parameters.ContainsKey('Count')
Write-Output "ps7_getrandom_has_Count_param=$hasCount"
if ($hasCount) {
    $sample5 = @(Get-Random -InputObject (1..50) -Count 5)
    $distinct5 = @($sample5 | Sort-Object -Unique).Count
    $allFromRange = @($sample5 | Where-Object { $_ -lt 1 -or $_ -gt 50 }).Count -eq 0
    Write-Output "sample_Count5_returns_5_distinct_from_input=$($sample5.Count -eq 5 -and $distinct5 -eq 5 -and $allFromRange)"

    $permAll = @(Get-Random -InputObject (1..12) -Count 12)
    $permSorted = @($permAll | Sort-Object)
    Write-Output "Count_equals_input_size_is_permutation=$((Compare-Object $permSorted (1..12)).Count -eq 0 -and $permAll.Count -eq 12)"

    # -Count larger than input count returns all input elements (without repetition) — print count observation
    $overCount = @(Get-Random -InputObject (1..4) -Count 10)
    Write-Output "Count_larger_than_input_returns_count=$($overCount.Count) distinct=$(@($overCount | Sort-Object -Unique).Count)"
}

# 2. Float range [Minimum, Maximum) returns double in bounds
$fdraws = 1..200 | ForEach-Object { Get-Random -Minimum 0.5 -Maximum 1.5 }
$allDouble = @($fdraws | Where-Object { $_ -isnot [double] }).Count -eq 0
$inFRange = @($fdraws | Where-Object { $_ -lt 0.5 -or $_ -ge 1.5 }).Count -eq 0
Write-Output "float_draws_all_double_type=$allDouble in_half_open_range=$inFRange"

# 3. Min > Max parameter validation error caught without printing error record
$minGtMaxThrew = $false
try { $null = Get-Random -Minimum 10 -Maximum 5 -ErrorAction Stop } catch { $minGtMaxThrew = $true }
Write-Output "minimum_greater_than_maximum_throws=$minGtMaxThrew"

# 4. Cryptographic RNG bytes & Guid uniqueness invariants (no random bytes printed)
$bytes1 = [byte[]]::new(16)
$bytes2 = [byte[]]::new(16)
[Security.Cryptography.RandomNumberGenerator]::Fill($bytes1)
[Security.Cryptography.RandomNumberGenerator]::Fill($bytes2)
$nonZero1 = @($bytes1 | Where-Object { $_ -ne 0 }).Count -gt 0
$sameBytes = (Compare-Object $bytes1 $bytes2).Count -eq 0
Write-Output "crypto_rng_16_bytes_nonzero_and_two_calls_differ=$($nonZero1 -and -not $sameBytes)"

$g1 = [guid]::NewGuid().ToString('N')
$g2 = [guid]::NewGuid().ToString('N')
$guidFmtOk = ($g1 -match '^[0-9a-f]{32}$') -and ($g2 -match '^[0-9a-f]{32}$')
Write-Output "new_guids_format_valid_and_distinct=$($guidFmtOk -and ($g1 -ne $g2))"
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
ps7_getrandom_has_Count_param=True
sample_Count5_returns_5_distinct_from_input=True
Count_equals_input_size_is_permutation=True
Count_larger_than_input_returns_count=4 distinct=4
float_draws_all_double_type=True in_half_open_range=True
minimum_greater_than_maximum_throws=True
crypto_rng_16_bytes_nonzero_and_two_calls_differ=True
new_guids_format_valid_and_distinct=True
```

`-Count` 抽样三组性质实测全部通过：第一，给 50 个元素的输入配 `-Count 5`，返回元素个数为 `5`、去重后仍是 `5` 个（没有重复！）且每个值都落在原集合 `1..50` 范围内，联合断言为 True（`sample_Count5_returns_5_distinct_from_input=True`）——**官方 `-Count` 做的就是「不放回抽样」**，比自己写循环随机抽再手动判重省心且正确。第二，当 `-Count` 设为 `12` 恰好等于输入集合 `(1..12)` 的元素个数时，返回 12 个元素排序后与 `1..12` 逐项相同（`Count_equals_input_size_is_permutation=True`）——直接用它洗牌一行搞定，连 `Sort-Object` 都不用写。

第三组把 `-Count` 设得比输入集合长度还大（输入只有 `1..4` 共 4 个元素，却要 `-Count 10`）：实测不会报错也不会循环重复塞满 10 个，而是**返回全部 4 个不重复元素就封顶结束**——输出行显示 `Count_larger_than_input_returns_count=4`，同行的 `distinct` 计数也是 `4`！这个边界行为对「用户传了要抽 10 人但报名只有 4 人的抽奖活动」很友好：代码不会炸也不会重复抽同一个人，拿到手的就是所有 4 个候选人（业务上若要求人数不足必须提示，自己比较 `$result.Count -lt $requestedCount` 判断即可）。

浮点区间检验同样严格：抽 `200` 次 `Get-Random -Minimum 0.5 -Maximum 1.5`，返回类型**全部**是 `[double]` 没有混入整数类型（`float_draws_all_double_type=True`），且每个值都满足 `>= 0.5` 且 `< 1.5` 的半开区间（`in_half_open_range=True` 在同一输出行内）——浮点区间同样遵循上限排他的约定。反过来把 `Minimum` 设为 `10`、`Maximum` 设为 `5`（下界大于上界）调用 `Get-Random`，被 try/catch 捕获到参数验证错误（`minimum_greater_than_maximum_throws=True`），在脚本顶层 `$ErrorActionPreference='Stop'` 下也能通过显式 `-ErrorAction Stop` 干净捕获不中断。

最后两行是「非密码学随机 vs 安全随机」的分界线示范：用 .NET 的密码学安全随机数生成器 `System.Security.Cryptography.RandomNumberGenerator.Fill()` 分别填充两个 16 字节数组，第一个数组不是全零（16 字节全零概率仅 `2^-128`），且两次生成的字节数组经 `Compare-Object` 比较**互不相同**（联合布尔 `crypto_rng_16_bytes_nonzero_and_two_calls_differ=True`）；用 `[guid]::NewGuid().ToString('N')` 生成两个 32 位无连字符十六进制 GUID 字符串，正则 `'^[0-9a-f]{32}$'` 格式校验双双通过且两串互不相同（`new_guids_format_valid_and_distinct=True`）。做密码重置 token、临时密钥、不可猜测文件名时请用 `RandomNumberGenerator` 或 `Guid`，把 `Get-Random` 留给抽奖、抽样、洗牌和游戏逻辑。

## 注意事项与适用边界

- `Get-Random -SetSeed` 初始化的是 PowerShell **当前运行空间（runspace）**的随机数发生器种子流：如果你在 `ForEach-Object -Parallel`（PS 7 多线程并发）里用同一种子播种，多个线程各自 runspace 的行为与顺序交错不可控；并行测试要可复现请给每个并行任务用独立种子派生独立的 `[System.Random]` 实例
- 字符串长度较长的密码/随机口令需求不要拿 `Get-Random` 从字符集逐字符挑——`Get-Random` 不可预测性不足；可用密码学安全 `RandomNumberGenerator.GetInt32(0, 字符集长度)` 逐个抽取索引（仅在确需自定义字符集密码策略时使用，普通场景系统密码生成器更佳）
- `Sort-Object { Get-Random }` 洗牌每次生成随机排序键依赖排序稳定性，对超大列表（百万级）性能不如专用 Fisher-Yates 洗牌循环；日常几千几百个元素洗牌用 `Sort-Object` 或 `-Count` 已经足够
- 测试代码里写「固定种子随机」断言时只断言「序列确定性、区间边界、不重复性」等不变量，不要写死「种子 42 的第 3 个数等于某某具体值」这种与 PowerShell/.NET 内部 PRNG 实现版本绑定的硬编码期望——跨 .NET 版本（PS 5.1 .NET Framework 与 PS 7 .NET 的 Random 算法实现不同）同一个种子的具体数值序列可能不一样！
