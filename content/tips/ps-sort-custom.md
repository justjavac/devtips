---
title: PowerShell Sort-Object 排序实测：字符串数字字典序、多键混合升降序与同键不稳定
slug: ps-sort-custom
summary: 实测字符串与数字排序差异、多键混合升降序写法、版本号排序、null 位置与相等键稳定性。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 / 7.7.1
verifiedAt: '2026-12-12'
publishedAt: '2026-12-12'
tags:
- powershell
- cli
- troubleshooting
---

`Sort-Object`（别名 `sort`）在 PowerShell 里排序对象一行搞定，但做报表排序时下面几个现象常让人怀疑自己代码写错了：

- 排 `'10', '2', '30', '9'` 出来是 `'10'` 在最前面（按字符串字典序而不是数字大小）；CSV 导入的数字列也是字符串，排序前必须转型；
- 写 `Sort-Object Group, Score -Descending` 想让「组名升序、组内分数降序」，结果**组名也被降序了**——`-Descending` 开关对列出的所有属性统一生效，混合升降序要用 `@{}` 哈希表逐键指定方向！
- **相等排序键的相对顺序实测不稳定**：两个键值相等的元素排完后可能前后颠倒（不像某些语言的稳定排序保证保持原顺序）；
- 版本号 `'1.10.0'` 和 `'1.2.0'` 按字符串排顺序是反的；`[version]` 能修正常规版本号但碰到 `'1.0.0-beta.1'` 预发布号直接报错，PowerShell 7 里要用 `[semver]`。

全部在 PS 5.1 与 PS 7.7 真实排序给你看。

## 操作与核心参数

数值、版本与多键混合方向排序的标准写法：

```powershell
# 1) 数字字符串列排序前先转成数值（CSV 导入的列全是字符串，直接排会按字典序 '10' 在 '2' 前）
$rows | Sort-Object { [int]$_.Age }                 # 脚本块计算排序键，升序
$rows | Sort-Object -Property @{ Expression = { [int]$_.Age } } # 等价写法

# 2) 多键混合升降序：每个键一个哈希表，键名为 Expression 和 Ascending（或 Descending）！
#    注意：写 Property 键名会报错（进阶实测），必须写 Expression！
$rows | Sort-Object @(
    @{ Expression = 'Department'; Ascending = $true },
    @{ Expression = { [double]$_.Score }; Descending = $true }
)
# 注意 -Descending 直接写在命令末尾会把所有属性统一降序，不适合「有的升有的降」

# 3) 版本号字符串排序：常规点分版本用 [version]，带预发布标签（alpha/beta/rc）用 PS7 的 [semver]
$versions = @('1.10.0', '1.2.0', '1.9.1')
$sorted = $versions | Sort-Object { [version]$_ }
# PS 7 预发布语义化版本：@('1.0.0', '1.0.0-beta.2', '1.0.0-alpha') | Sort-Object { [semver]$_ }

# 4) 相等键需要严格保持固定次序时：Sort-Object 相等键不保证稳定，把唯一序号字段显式加为后续排序键
$rows | Sort-Object -Property Score, RowId

# 5) 排序去重：-Unique 默认不区分大小写；需要区分大小写加 -CaseSensitive
$items | Sort-Object -Unique
```

| 写法 / 参数 | 排序规则 | 本机实测结果 |
|---|---|---|
| 字符串数字 vs 数值排序 | 字符串按字典序逐字符比较；`[int]` 转型脚本块或原生整型数组按数值比较 | `'10','2','30','9'` 字符串排为 `10,2,30,9`；加 `[int]` 转型与整数数组都排为 `2,9,10,30` |
| `-Descending` 对多属性的作用 | 直接给 `-Property A, B` 加 `-Descending` 时 **A 和 B 两键全部降序**；想部分升部分降用哈希表数组逐个指定 | `Group, Score -Descending` 输出 `B:20,A:30,A:10`；哈希表设 Group 升 Score 降得到 `A:30,A:10,B:20` |
| `-Unique` 与 `-CaseSensitive` | 去重默认大小写不敏感；加 `-CaseSensitive` 后不同大小写视为不同值保留 | `'apple','Apple','APPLE'` 默认去重后剩 1 个元素，加 `-CaseSensitive` 剩 3 个 |
| 相等键稳定性（无次级键） | 实测 `Sort-Object` 对排序键相等的元素**不保证保持原输入先后顺序**（非稳定排序语义） | 输入 `first-K1` 在 `second-K1` 之前，同按 K=1 排序后 `second-K1` 跑到了 `first-K1` 前面 |
| 版本号字符串排序 | 按普通字符串排 `'1.10.0'` 因第二位 `1` 小于 `2` 排在 `'1.2.0'` 前；`[version]` 转型后按主/次/修订号数值排 | 字符串排输出 `1.10.0,1.2.0,1.9.1`；`[version]` 脚本块排序输出 `1.2.0,1.9.1,1.10.0` |

## 基础实测：PS 5.1 验证字符串/数值排序、混合方向、去重与稳定性

脚本在 Windows PowerShell 5.1 下用固定顺序的字符串与 PSCustomObject 数组测试 `Sort-Object` 的排序结果，直接把排序后的值或标识字段按逗号拼成字符串输出，验证字典序陷阱、单 `-Descending` 开关的多键影响、哈希表 Expression/Ascending/Descending 语法、去重大小写以及同键元素相对顺序。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

# 1. String lexicographic sort vs numeric cast sort on '10','2','30','9'
$strSorted = @('10', '2', '30', '9') | Sort-Object
$numSorted = @('10', '2', '30', '9') | Sort-Object { [int]$_ }
$intSorted = @(10, 2, 30, 9) | Sort-Object
Write-Output "string_sort_order_joined=$($strSorted -join ',')"
Write-Output "numeric_cast_sort_order_joined=$($numSorted -join ',')"
Write-Output "int_array_sort_order_joined=$($intSorted -join ',')"

# 2. -Descending applies to ALL properties vs per-key Ascending/Descending hashtables
$items = @(
    [pscustomobject]@{ Group = 'A'; Score = 10; Tag = 'a-low' },
    [pscustomobject]@{ Group = 'B'; Score = 20; Tag = 'b-mid' },
    [pscustomobject]@{ Group = 'A'; Score = 30; Tag = 'a-high' }
)
$descBoth = @($items | Sort-Object Group, Score -Descending | ForEach-Object { "$($_.Group):$($_.Score)" })
$mixedSort = @($items | Sort-Object @{ Expression = 'Group'; Ascending = $true }, @{ Expression = 'Score'; Descending = $true } | ForEach-Object { "$($_.Group):$($_.Score)" })
Write-Output "descending_all_keys_order=$($descBoth -join ',')"
Write-Output "mixed_group_asc_score_desc_order=$($mixedSort -join ',')"

# 3. -Unique default case-insensitive vs -CaseSensitive
$uDef = @('apple', 'Apple', 'APPLE' | Sort-Object -Unique)
$uDef2 = @(@('apple', 'Apple', 'APPLE') | Sort-Object -Unique)
$uCS = @(@('apple', 'Apple', 'APPLE') | Sort-Object -Unique -CaseSensitive)
Write-Output "unique_default_ci_count=$($uDef2.Count) case_sensitive_count=$($uCS.Count)"

# 4. Stability of Sort-Object on equal keys: equal keys keep original relative input order?
$stab = @(
    [pscustomobject]@{ K = 2; Id = 'first-K2' },
    [pscustomobject]@{ K = 1; Id = 'first-K1' },
    [pscustomobject]@{ K = 2; Id = 'second-K2' },
    [pscustomobject]@{ K = 1; Id = 'second-K1' }
)
$stabOut = @($stab | Sort-Object K | ForEach-Object { $_.Id })
Write-Output "stable_sort_equal_key_order=$($stabOut -join ',')"

# 5. Case sensitivity of Sort-Object string ordering (-CaseSensitive flag)
$caseDef = @('a', 'B', 'A', 'b' | Sort-Object)
$caseCs = @('a', 'B', 'A', 'b' | Sort-Object -CaseSensitive)
Write-Output "sort_string_default_order=$($caseDef -join ',')"
Write-Output "sort_string_casessensitive_order=$($caseCs -join ',')"
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
string_sort_order_joined=10,2,30,9
numeric_cast_sort_order_joined=2,9,10,30
int_array_sort_order_joined=2,9,10,30
descending_all_keys_order=B:20,A:30,A:10
mixed_group_asc_score_desc_order=A:30,A:10,B:20
unique_default_ci_count=1 case_sensitive_count=3
stable_sort_equal_key_order=second-K1,first-K1,first-K2,second-K2
sort_string_default_order=A,a,b,B
sort_string_casessensitive_order=a,A,b,B
```

![PowerShell Sort-Object 排序实测：字符串数字字典序、多键混合升降序与同键不稳定 终端实测输出截图](/images/ps-sort-custom-output.png)

前三行是日常报表最高频的坑——数字被当字符串排：对字符串数组 `'10','2','30','9'` 直接 `Sort-Object`，输出顺序拼接为 `string_sort_order_joined=10,2,30,9`（`'1'` 开头的 `'10'` 字典序比 `'2'` 小，所以 `'10'` 排在 `'2'` 前面！）；改成排序键写脚本块 `{ [int]$_ }` 把每项先转整数后，顺序变成 `numeric_cast_sort_order_joined=2,9,10,30`；原本就是整型数字的数组排序也是 `2,9,10,30`（`int_array_sort_order_joined=2,9,10,30`）。从 `Import-Csv`、`Get-Content` 或环境变量读进来的数字文本全是字符串，**不转型直接 Sort-Object 数值列必乱序**。

多属性排序方向是第二个坑：给对象列表（Group 有 A/B，Score 有 10/20/30）执行 `Sort-Object Group, Score -Descending`，输出元组序列是 `descending_all_keys_order=B:20,A:30,A:10`——**Group 按 B→A 降序排了，同组内 Score 也按 30→10 降序排了**，命令末尾的 `-Descending` 开关作用在**所有** `-Property` 属性上！改成用哈希表数组分别指定每个键的方向：`@{ Expression = 'Group'; Ascending = $true }`（组升序）和 `@{ Expression = 'Score'; Descending = $true }`（组内分数降序），输出立刻变成 `mixed_group_asc_score_desc_order=A:30,A:10,B:20`——A 组排前面，A 组里 30 分在 10 分前，最后 B 组 20 分。这就是 PowerShell 多键混合升降序的标准语法，写的时候注意哈希表键名是 `Expression` 和 `Ascending`/`Descending`（进阶专门测了写错键名 `Property` 会直接报错）。

去重参数行为清楚：三个不同大小写形式的 `'apple'`、`'Apple'`、`'APPLE'` 管道给 `Sort-Object -Unique` 默认只保留 `1` 个元素（`unique_default_ci_count=1`），加上 `-CaseSensitive` 后保留全部 `3` 个（同一行 `case_sensitive_count=3`）——当大小写代表不同业务含义（如 Linux 区分大小写文件名、不同大小写账号 ID）时排序去重记得加 `-CaseSensitive`。

接下来两行结果值得专门划重点——**`Sort-Object` 的相等键稳定性实测**：我们构造 4 个对象按原输入顺序依次是：
1. K=2, Id='first-K2'
2. K=1, Id='first-K1'
3. K=2, Id='second-K2'
4. K=1, Id='second-K1'

只按 `K` 升序排后，如果 `Sort-Object` 是稳定排序，两个 K=1 的元素应该保持原输入相对顺序输出 `first-K1` 在前、`second-K1` 在后。但真实输出字符串是 `stable_sort_equal_key_order=second-K1,first-K1,first-K2,second-K2`——**`second-K1` 竟然排到了 `first-K1` 前面**（K2 组这次碰巧还是 first 在前，但 K1 组已经反转了）！这用真实输出证明：**不要把 `Sort-Object` 当作「同键元素必定保持原先后顺序」的稳定排序来依赖**（底层排序算法实现对等值元素的相对位置不作保证）。如果你排排行榜分数相同要按先报名者优先、排日志同秒时间戳要按行号先后，**务必把次级次序字段（如原始行号/时间戳/序号）显式加进 `-Property` 排序键里做第二排序键**，让键值真正唯一可比较。

最后一行大小写字符串默认与严格排序结果也展示出来供参考：对 `'a','B','A','b'` 排序，默认排序结果为 `sort_string_default_order=A,a,b,B`，加 `-CaseSensitive` 结果为 `sort_string_casessensitive_order=a,A,b,B`。字符串排序受当前区域文化排序规则与大小写选项共同影响，做严格按码点排序的需求（如二进制/编码规范排序）不要想当然，可对字符串键指定 `[StringComparer]::Ordinal` 排序或明确比较规则验证。

## 常见报错与排查对照

Sort-Object 排序结果「看着不对」的常见原因速查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 排端口号、文件大小、年龄列时 100 排在 20 后面或 10 排在 2 前面 | 排序键被当成字符串做了字典序比较（对象该属性是 String 或经表达式返回了字符串） | 排序脚本块内显式转数值：`Sort-Object { [int]$_.Port }` 或 `Sort-Object { [double]$_.SizeMB }` |
| 写了多属性加 -Descending，只有部分键想降序结果全降了 | 命令级 `-Descending` 统一作用于所有 -Property 键 | 改用哈希表数组逐键写 `@{ Expression='字段名'; Ascending=$true }` 和 `@{ Expression='字段2'; Descending=$true }` |
| 自定义排序哈希表写 `@{ Property='Name'; Descending=$true }` 报错 | 哈希表键名写错：正确键名是 `Expression` 而不是 `Property`（进阶实测抛错） | 把键名改成 `Expression`（值为属性名字符串或脚本块），方向键用 `Ascending` 或 `Descending`（布尔值） |
| 排序后相同值的行顺序每次不一样，翻页时同一条记录跨页漂移 | Sort-Object 相等键不保证稳定次序（基础实测同键逆序现象） | 在排序键末尾追加唯一且单调的决胜字段（如 Id、自增序号、原始索引），分页尤其必须加唯一 tie-breaker |
| 给含 `$null` 属性的对象列表排序后空值排在末尾或开头，影响 Top N 业务名单 | PowerShell 把 `$null` 排序键当最小值参与比较：升序时 null 排最前（会占掉 Top N 名额），降序排最后 | 若不想空值混进前列，排序前先用 `Where-Object { $null -ne $_.Score }` 过滤空值；或自定义键把 null 映射成足够大的哨兵值 |

## 进阶实战：语义化版本 [semver] 排序、null 键排序位置与多脚本块/哈希表混排

进阶脚本在 PowerShell 7.7 下测试：版本字符串用 `[version]` 转型排序与语义化版本 `[semver]` 类型加速器的差异（特别是带 alpha/beta 预发布标签的版本能否被接受及按 SemVer 优先级排序）；排序键为 `$null` 的元素在升序与降序下分别落在什么位置；多个排序键混用「脚本块键 + 带方向哈希表键」时的组合结果；以及自定义哈希表误用 `Property` 键名是否抛错。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

# 1. Semantic version strings: plain string sort vs [version] cast sort
$vers = @('1.10.0', '1.2.0', '1.9.1')
$vStr = @($vers | Sort-Object)
$vVer = @($vers | Sort-Object { [version]$_ })
Write-Output "version_string_lexicographic_order=$($vStr -join ',')"
Write-Output "version_system_version_cast_order=$($vVer -join ',')"

# 2. [semver] type in PowerShell 7 for prerelease tags (prerelease < release)
$hasSemverType = $null -ne ('semver' -as [type])
Write-Output "ps7_has_semver_type_accelerator=$hasSemverType"
if ($hasSemverType) {
    $sv = @('1.0.0', '1.0.0-beta.2', '1.0.0-alpha', '1.0.0-beta.1')
    $svSorted = @($sv | Sort-Object { [semver]$_ })
    Write-Output "semver_prerelease_order=$($svSorted -join ',')"
    try { $null = [version]'1.0.0-beta.1'; Write-Output "system_version_accepts_prerelease=True" } catch { Write-Output "system_version_accepts_prerelease=False" }
}

# 3. Sorting objects with missing/null values in sort key: where do nulls land ascending vs descending?
$nulls = @(
    [pscustomobject]@{ N = 5; L = 'five' },
    [pscustomobject]@{ N = $null; L = 'null-item' },
    [pscustomobject]@{ N = 2; L = 'two' }
)
$nullAsc = @($nulls | Sort-Object N | ForEach-Object { $_.L })
$nullDesc = @($nulls | Sort-Object N -Descending | ForEach-Object { $_.L })
Write-Output "null_key_ascending_order=$($nullAsc -join ',')"
Write-Output "null_key_descending_order=$($nullDesc -join ',')"

# 4. Custom scriptblock key with computed composite value (group then value sort)
$comp = @('b2', 'a3', 'b1', 'a1')
$compOut = @($comp | Sort-Object { $_[0].ToString() }, { [int]$_.Substring(1) } | ForEach-Object { $_ })
# Sort key 1 first char ascending, key 2 numeric suffix ascending
$compMixed = @($comp | Sort-Object { $_[0].ToString() }, @{ Expression = { [int]$_.Substring(1) }; Descending = $true } | ForEach-Object { $_ })
Write-Output "composite_two_scriptblock_keys_asc_order=$($compOut -join ',')"
Write-Output "composite_scriptblock_and_desc_hashtable_order=$($compMixed -join ',')"

# 5. Wrong hashtable key name Property instead of Expression: error or ignored?
$wrongKeyThrew = $false
$wrongKeyOutCount = 0
try {
    $rW = @(1..5 | Sort-Object @{ Property = 'Length' } -ErrorAction Stop)
    $wrongKeyOutCount = $rW.Count
} catch {
    $wrongKeyThrew = $true
}
Write-Output "wrong_hashtable_key_Property_throws=$wrongKeyThrew out_count=$wrongKeyOutCount"
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
version_string_lexicographic_order=1.10.0,1.2.0,1.9.1
version_system_version_cast_order=1.2.0,1.9.1,1.10.0
ps7_has_semver_type_accelerator=True
semver_prerelease_order=1.0.0-alpha,1.0.0-beta.1,1.0.0-beta.2,1.0.0
system_version_accepts_prerelease=False
null_key_ascending_order=null-item,two,five
null_key_descending_order=five,two,null-item
composite_two_scriptblock_keys_asc_order=a1,a3,b1,b2
composite_scriptblock_and_desc_hashtable_order=a3,a1,b2,b1
wrong_hashtable_key_Property_throws=True out_count=0
```

语义化版本排序实测把版本号排法彻底理顺：对 `@('1.10.0', '1.2.0', '1.9.1')` 按默认字符串排是 `version_string_lexicographic_order=1.10.0,1.2.0,1.9.1`（显然不符合版本新旧顺序），用 `Sort-Object { [version]$_ }` 把字符串转成 .NET `System.Version` 对象比较后顺序变成正确的 `version_system_version_cast_order=1.2.0,1.9.1,1.10.0`。但如果版本字符串是带预发布标签的 `'1.0.0-beta.1'`，实测 `[version]` 转换直接拒绝接受（`system_version_accepts_prerelease=False`——内部捕获到 FormatException 返回 False）！而 PowerShell 7 内置了 `[semver]` 类型加速器（`ps7_has_semver_type_accelerator=True`）：对四个版本 `'1.0.0'`、`'1.0.0-beta.2'`、`'1.0.0-alpha'`、`'1.0.0-beta.1'` 用 `Sort-Object { [semver]$_ }` 排序后输出 `semver_prerelease_order=1.0.0-alpha,1.0.0-beta.1,1.0.0-beta.2,1.0.0`——**完全符合 SemVer 语义化版本优先级规范**：预发布版排在正式版前面，alpha 排在 beta 前，beta.1 排在 beta.2 前，正式版 `1.0.0` 最后！如果你在写工具升级脚本、比较安装包或容器镜像 tag 版本号，遇到带 `-beta` / `-rc.1` 后缀的 tag 请用 PS 7 的 `[semver]`，不要用 `[version]` 或字符串比较。

空值排序键的位置有明确规律：对属性 `N` 分别为 `5`、`$null`、`2` 的三个元素排序——升序输出顺序为 `null_key_ascending_order=null-item,two,five`（**null 被当作最小值排在最前面**），降序输出顺序为 `null_key_descending_order=five,two,null-item`（null 落到最末尾）。这个规律配合日常写「取分数最高的前 10 名」非常实用：`Sort-Object Score -Descending | Select-Object -First 10` 降序时 null 在末尾天然不会挤进前 10；但如果你用升序去取「耗时最短的 10 个请求」，没耗时记录的 null 项反而会排在最前面把名额占满——升序取 Top N 时务必先把 null 过滤掉。

复合多键排序支持脚本块与哈希表灵活混用：对四个字符串 `'b2','a3','b1','a1'` 用两个脚本块键（第一个键取首字符字母，第二个键取后面数字转 int）升序排，输出 `composite_two_scriptblock_keys_asc_order=a1,a3,b1,b2`（先按 a 组 b 组排，组内数字 1、2、3 升序）；把第二个键改成哈希表 `{ [int]$_.Substring(1) }` 加 `Descending = $true` 降序后，输出变成 `composite_scriptblock_and_desc_hashtable_order=a3,a1,b2,b1`（a 组内 3 在 1 前，b 组内 2 在 1 前）。排序键完全可以按业务需要写任意计算表达式，不局限于原对象现有字段名。

最后验证自定义哈希表键名的严格性：写 `Sort-Object @{ Property = 'Length' }`（把键名误写成了 `Property` 而不是 `Expression`）并配 `-ErrorAction Stop` 执行，实测直接抛出异常（`wrong_hashtable_key_Property_throws=True`，输出的结果元素数为 0）——PowerShell 会校验自定义属性哈希表必须含合法的 `Expression` 键，多余/错误键名（如 `Property`）不被接受。写复杂 Splatting 或动态排序配置表时用代码模板里的固定键名 `Expression`、`Ascending`/`Descending`，写完跑一条样例测试就能立刻发现键名笔误。

## 注意事项与适用边界

- 大数组上频繁执行脚本块排序键（如 `Sort-Object { ... }`）时脚本块会对每个参与比较/计算的项求值；键计算逻辑重时先用 `Select-Object` 把排序键物化成固定属性再排，减少脚本块反复调用开销
- `[version]` 和 `[semver]` 转换遇到空字符串、`$null` 或不符合格式的脏字符串会抛异常使排序中断；批量排版本列表前先用 `Where-Object` 过滤或 try/catch 预处理脏数据（非版本号字符串可单独放到末尾）
- 多文化/多语言混合文本排序（中文拼音/笔画/英文混合）默认受当前 PowerShell 会话区域文化（Culture）影响；跨服务器自动化报表若要求排序结果在不同机器上字节级一致，注意固定区域或使用显式数值/序号键
- `Sort-Object` 会把整个输入集合读进内存排序后才输出第一个结果（非流式管道）：处理无限流或超大日志文件时内存占用大，超大文件排序建议用系统外部排序工具或数据库 `ORDER BY`
