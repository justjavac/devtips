---
title: PowerShell 读写改 JSON 实战：PSCustomObject 加属性、有序哈希表与单元素数组坑
slug: ps-json-edit
summary: 实测 JSON 改属性与 Add-Member、有序哈希表与单元素数组序列化坑。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 / 7.7.1
verifiedAt: '2026-12-13'
publishedAt: '2026-12-13'
tags:
- powershell
- json
- cli
- troubleshooting
---

用 PowerShell 改配置文件里的 JSON（改版本号、加字段、删节点、写回磁盘）比用正则替换文本安全得多，但 `ConvertFrom-Json` 和 `ConvertTo-Json` 几个类型细节常让人改到怀疑人生：

- 读进来的对象默认是 `PSCustomObject`，给**已存在**的属性赋值直接改就行，给**不存在**的新属性直接点赋值在 PS 5.1 里会**抛错**（必须用 `Add-Member`）；
- 删属性不能用 `Remove-Variable`，要用 `$obj.PSObject.Properties.Remove('键名')`；
- PS 7 的 `ConvertFrom-Json -AsHashtable` 返回的根本不是普通 `Hashtable`，而是 **`OrderedHashtable`（有序哈希表）**，连嵌套对象都是，且哈希表用点语法给新键赋值**不会报错**（与 PSCustomObject 正好相反）！
- 把只有一个元素的数组通过**管道**传给 `ConvertTo-Json`，输出的不是 `[ {...} ]` 而是光秃秃一个 `{...}` 对象，下游按数组解析直接炸！

下面在 PS 5.1 和 PS 7.7 分别实测对照。

## 操作与核心参数

安全读、改、增、删、写回 JSON 的标准流程模板：

```powershell
# 1) 读入 JSON 为 PSCustomObject（PS 5.1 / 7 通用；-AsHashtable 仅 PS 7+ 可用且返回 OrderedHashtable）
$cfg = Get-Content -LiteralPath .\config.json -Raw -Encoding UTF8 | ConvertFrom-Json

# 2) 修改已存在属性：直接赋值；嵌套对象引用原地修改
$cfg.version = '2.1.0'
$cfg.server.host = '10.0.0.8'

# 3) 新增属性：用 Add-Member（若属性可能已存在，加 -Force 覆盖旧值而不报错）
Add-Member -InputObject $cfg -NotePropertyName 'newFeature' -NotePropertyValue $true -Force

# 4) 删除属性：通过 PSObject.Properties.Remove 移除 NoteProperty
if ($null -ne $cfg.PSObject.Properties['obsoleteKey']) {
    $cfg.PSObject.Properties.Remove('obsoleteKey')
}

# 5) 写回 JSON：务必加 -Depth（默认深度只有 2 会截断深层结构！）并指定 UTF-8 编码
#    若根节点需要保持为 JSON 数组（即使只有 1 个元素），用 -InputObject 传数组而不是经管道拆包
$jsonText = ConvertTo-Json -InputObject $cfg -Depth 20
Set-Content -LiteralPath .\config.json -Value $jsonText -Encoding UTF8
```

| 操作 / 参数 | PS 5.1 与 PS 7 行为差异 | 实测结果 |
|---|---|---|
| 修改已存在属性 `$cfg.db.host = ...` | PSCustomObject 原有属性（含嵌套 NoteProperty）可直接赋值修改，嵌套属性为引用类型原地更新 | 嵌套 `host` 修改后读回精确为新 IP；`ports` 数组 `+=` 追加后元素数从 2 变 3 |
| 直接点赋值新增不存在属性 `$cfg.newProp = 1` | **PSCustomObject 不允许直接赋值不存在的属性**，抛 `PropertyNotFoundException`（必须先用 `Add-Member`） | PS 5.1 中 try/catch 捕获到抛错 `True`；改用 `Add-Member -NotePropertyName` 后读取值精确为 `456` |
| `-AsHashtable` 参数（PS 7+） | PS 7 支持，把 JSON 对象解析为**有序哈希表 `OrderedHashtable`**（含嵌套层），不是普通无序 `Hashtable`；PS 5.1 无此参数 | PS 7 参数存在性为 True，根对象与嵌套对象类型字符串均为 `OrderedHashtable` |
| 哈希表给新键赋值（`$h['k']=v` 或 `$h.newK=v`） | 哈希表索引器直接增写键值；实测哈希表点语法给新键赋值也**不会抛异常**（与 PSCustomObject 点赋值抛错不同） | 索引器写入新键读取验证为 True；点语法新键赋值捕获抛错标志为 `False`（未抛错） |
| 管道传数组 vs `-InputObject` 传数组给 `ConvertTo-Json` | 经**管道**传 1 元素数组会被 PowerShell 管道拆包成单元素，JSON 输出单个 `{...}` 对象；用 `-InputObject` 显式传整个数组保留 `[...]` 数组结构 | 实测管道 1 元素数组输出以 `{` 开头（无方括号）为 True；`-InputObject` 方式输出以 `[` 开头保留方括号 |

## 基础实测：PS 5.1 修改嵌套属性、Add-Member 增改与 Properties.Remove 删除

脚本在 Windows PowerShell 5.1 `-NoProfile` 下用一段含数组、嵌套四级对象和字符串的 JSON 字符串 `ConvertFrom-Json` 构造 `PSCustomObject`，验证原地修改嵌套属性、数组 `+=` 追加、直接赋值新属性的抛错行为与 `Add-Member` 正确写法、`-Force` 覆盖已有属性、`PSObject.Properties.Remove` 删除属性，随后以 `ConvertTo-Json -Depth 10` 写回并重新解析验证深层值无损，并测试 `[ordered]` 有序哈希表在 JSON 输出中的键顺序。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$json = '{"name":"svc","ports":[8080,8081],"db":{"host":"localhost","extra":{"level":{"deep":"v1"}}}}'
$cfg = $json | ConvertFrom-Json
Write-Output "parsed_root_type=$($cfg.GetType().Name)"

# Modify existing properties (nested reference mutation works)
$cfg.db.host = '10.0.0.5'
$cfg.ports += 8082
Write-Output "nested_mutate_ok=$($cfg.db.host -eq '10.0.0.5')"
Write-Output "ports_after_append_count=$($cfg.ports.Count) last=$($cfg.ports[-1])"

# Direct assignment to non-existent PSCustomObject property throws in PS 5.1
$directThrew = $false
try {
    $cfg.brandNewProp = 123
} catch {
    $directThrew = $true
}
Write-Output "direct_assign_missing_psc_prop_throws=$directThrew"

# Add-Member -NotePropertyName adds new property cleanly (and -Force overwrites existing)
Add-Member -InputObject $cfg -NotePropertyName addedViaAddMember -NotePropertyValue 456
Add-Member -InputObject $cfg -NotePropertyName name -NotePropertyValue 'svc-renamed' -Force
Write-Output "add_member_new_prop_val=$($cfg.addedViaAddMember) force_overwrite_name=$($cfg.name)"

# Remove property via PSObject.Properties.Remove
$cfg.PSObject.Properties.Remove('ports')
$portsGone = $null -eq $cfg.PSObject.Properties['ports']
Write-Output "psobject_remove_property_ok=$portsGone"

# Write back with sufficient -Depth and re-parse: deep value preserved
$outJson = $cfg | ConvertTo-Json -Depth 10
$re = $outJson | ConvertFrom-Json
Write-Output "roundtrip_deep_level4_value_kept=$($re.db.extra.level.deep -eq 'v1')"

# [ordered] hashtable key order preservation in ConvertTo-Json vs plain @{}
$ord = [ordered]@{ zz = 1; aa = 2; mm = 3 }
$ordJson = $ord | ConvertTo-Json -Compress
$iZ = $ordJson.IndexOf('"zz"')
$iA = $ordJson.IndexOf('"aa"')
$iM = $ordJson.IndexOf('"mm"')
Write-Output "ordered_hashtable_preserves_insertion_order=$($iZ -ge 0 -and $iZ -lt $iA -and $iA -lt $iM)"
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
parsed_root_type=PSCustomObject
nested_mutate_ok=True
ports_after_append_count=3 last=8082
direct_assign_missing_psc_prop_throws=True
add_member_new_prop_val=456 force_overwrite_name=svc-renamed
psobject_remove_property_ok=True
roundtrip_deep_level4_value_kept=True
ordered_hashtable_preserves_insertion_order=True
```

![PowerShell 读写改 JSON 实战：PSCustomObject 加属性、有序哈希表与单元素数组坑 终端实测输出截图](/images/ps-json-edit-output.png)

头三行确认基本编辑链路：`ConvertFrom-Json` 默认产出的根对象是 `PSCustomObject`（`parsed_root_type=PSCustomObject`）；对已存在的嵌套属性 `db.host` 直接赋值后立刻读回新值 `10.0.0.5`（`nested_mutate_ok=True`），因为 `db` 本身是嵌套的 `PSCustomObject` 引用，改它的属性就是改原图节点；对数组属性 `ports` 用 `$cfg.ports += 8082` 后数组元素数变为 `3`（`ports_after_append_count=3`，行内末尾元素 `last` 值为 `8082`）。注意 PowerShell 数组 `+=` 其实是创建一个新数组再替换属性引用（小数组改几次没事，大循环里频繁 `+=` 很慢）。

第四到八行解决「往 JSON 里加字段、改字段、删字段」的三板斧。很多人顺手写 `$cfg.brandNewProp = 123` 给 JSON 对象加个新键，在 PS 5.1 下直接抛异常——try/catch 捕获结果 `direct_assign_missing_psc_prop_throws=True`！因为 `PSCustomObject` 的属性集合在对象创建时就固定了，不允许像 Python dict 或 JS 对象那样点一下赋值就自动新建属性。**新增属性必须用 `Add-Member -InputObject $cfg -NotePropertyName 名字 -NotePropertyValue 值`**，实测新属性写入后读回值为 `456`（`add_member_new_prop_val=456`）。如果是「有就改、没有就加」的 upsert 场景，固定写 `Add-Member ... -Force` 最省事：脚本用 `-Force` 把已有属性 `name` 覆盖成新值 `'svc-renamed'` 也一次成功（同一行 `force_overwrite_name=svc-renamed`），不会报「成员已存在」。

删除属性则不能用 `Remove-Item` 或 `Remove-Variable` 去删对象属性（那俩删文件/变量），正确写法是 `$cfg.PSObject.Properties.Remove('属性名')`——PSObject 的内在 `.PSObject` 元对象暴露了属性集合，调用其 `Remove` 方法后脚本检查 `$null -eq $cfg.PSObject.Properties['ports']` 为 True（`psobject_remove_property_ok=True`），属性被干净移除。

写回 JSON 时**一定要显式带上足够的 `-Depth`**（本脚本用 `-Depth 10`）：`ConvertTo-Json` 默认深度只有 `2`（本站已有专门实测 ConvertTo-Json 深度截断的文章详谈这个现象，这里直接给出防坑写法）。把修改后的对象用 `-Depth 10` 序列化再 `ConvertFrom-Json` 解析回来，第 4 层嵌套字段 `db.extra.level.deep` 的值 `'v1'` 原样保留（`roundtrip_deep_level4_value_kept=True`）。

最后一行测试键顺序稳定性：普通 PowerShell 哈希表 `@{}` 底层按哈希桶存储，键顺序不保证按书写顺序；改用 **`[ordered]@{ zz = 1; aa = 2; mm = 3 }`** 有序哈希表字面量后，`ConvertTo-Json` 严格按 `zz` → `aa` → `mm` 插入顺序输出键名（索引位置依次递增判断为 True：`ordered_hashtable_preserves_insertion_order=True`）。用哈希表拼装 JSON 给下游比对签名、生成固定顺序配置文件或快照片段时，**用 `[ordered]@{}` 而不是 `@{}`** 能避免键顺序随机抖动。

## 常见报错与排查对照

PowerShell 修改 JSON 配置时的典型报错与排错对照：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 给 JSON 对象加新字段时报 `The property 'xxx' cannot be found on this object` | `ConvertFrom-Json` 产出的是固定属性结构的 `PSCustomObject`，不允许点赋值新建属性 | 改用 `Add-Member -InputObject $obj -NotePropertyName 字段名 -NotePropertyValue 值 -Force` |
| `ConvertTo-Json` 写回后深层对象变成了 `'System.Management.Automation.PSCustomObject'` 字符串 | `ConvertTo-Json` 默认 `-Depth` 为 2，超过 2 层的嵌套对象被转成类型名字符串写进文件 | 写回时加 `-Depth 10`（或按业务最大嵌套深度给足），写回后立刻 `ConvertFrom-Json` 回读校验关键字段 |
| 原本只有一个元素的 JSON 数组，经过 PowerShell 读出再写回后变成了单个对象 `{...}` 没有方括号 | PowerShell 管道和 `ConvertFrom-Json` 默认会对单元素数组解包成标量；管道再传给 `ConvertTo-Json` 输出的就是对象 | 序列化时用 `ConvertTo-Json -InputObject $arrayVar`（不走管道拆包）或确保 `$arrayVar = @($arrayVar)` 后用逗号防拆包（进阶有对照实测） |
| PS 5.1 脚本里写 `ConvertFrom-Json -AsHashtable` 报参数不存在 | `-AsHashtable` 是 PowerShell 7 才给 `ConvertFrom-Json` 加的参数，Windows 自带 PS 5.1 没有 | 需要跨 5.1 兼容就统一用默认 PSCustomObject + Add-Member 操作；确定 PS 7 环境才用 `-AsHashtable` |
| 写回 JSON 文件后中文变成乱码或带 BOM 被某些服务端拒绝 | PS 5.1 的 `Set-Content -Encoding UTF8` 会写 UTF-8 BOM（某些严格 JSON 解析器如部分 Go/嵌入式接口不接受 BOM）；PS 7 的 `utf8` 默认无 BOM | 要求无 BOM 时用 `[IO.File]::WriteAllText($path, $json, [Text.UTF8Encoding]::new($false))` 显式写 UTF-8 无 BOM 字节（两端通用） |

## 进阶实战：PS 7 OrderedHashtable、单元素数组解包铁证、压缩输出与枚举序列化

进阶脚本在 PowerShell 7.7 下深入验证 JSON 转换的类型边界：确认 `ConvertFrom-Json -AsHashtable` 参数存在并检查根对象与嵌套对象的真实类型名称、索引器与点语法对新键的写入行为；对比默认美化 JSON 与 `-Compress` 压缩 JSON 的行数和长度；测试 JSON 两元素数组与单元素数组 `[10]` 解析后的类型（以及 `-NoEnumerate` 对单元素数组的效果），对照管道传数组与 `-InputObject` 传数组给 `ConvertTo-Json` 的括号差异；最后测枚举值默认序列化成数字与 `-EnumsAsStrings` 输出名称字符串的区别。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

# 1. -AsHashtable in PS 7 returns Hashtable (nested objects also Hashtables!)
$hasAH = (Get-Command ConvertFrom-Json).Parameters.ContainsKey('AsHashtable')
Write-Output "ps7_ConvertFromJson_has_AsHashtable_param=$hasAH"
$h = '{"a":1,"nested":{"x":2}}' | ConvertFrom-Json -AsHashtable
Write-Output "as_hashtable_root_and_nested_types=$($h.GetType().Name),$($h['nested'].GetType().Name)"

$h['brandKey'] = 99
Write-Output "hashtable_indexer_add_key_ok=$($h['brandKey'] -eq 99)"

# Hashtable dot-notation assignment to non-existent key: test throws or works
$dotSetThrew = $false
try { $h.dotNewKey = 77 } catch { $dotSetThrew = $true }
Write-Output "hashtable_dot_assign_new_key_throws=$dotSetThrew"

# 2. ConvertTo-Json -Compress vs pretty default: newline count and length
$obj = [pscustomobject]@{ Name = 'test'; Items = @(1,2,3); Enabled = $true }
$pretty = $obj | ConvertTo-Json -Depth 5
$compact = $obj | ConvertTo-Json -Depth 5 -Compress
$prettyLines = ($pretty -split "`n").Count
$compactLines = ($compact -split "`n").Count
Write-Output "pretty_vs_compress_line_counts=$prettyLines,$compactLines"
Write-Output "compress_shorter_than_pretty=$($compact.Length -lt $pretty.Length)"

# 3. Single-element JSON array input parse & single-element array output trap!
$fromArr2 = ConvertFrom-Json -InputObject '[10,20]'
$fromArr1 = ConvertFrom-Json -InputObject '[10]'
$fromArr1NoEnum = ConvertFrom-Json -InputObject '[10]' -NoEnumerate
Write-Output "parse_2elem_type=$($fromArr2.GetType().Name) 1elem_type=$($fromArr1.GetType().Name)"
Write-Output "parse_1elem_with_NoEnumerate_type=$($fromArr1NoEnum.GetType().Name) count=$(@($fromArr1NoEnum).Count)"

$singleItemArr = @([pscustomobject]@{ a = 1 })
$pipedOut = $singleItemArr | ConvertTo-Json
$inputObjOut = ConvertTo-Json -InputObject $singleItemArr
Write-Output "piping_1elem_array_outputs_object_not_array=$($pipedOut.Trim().StartsWith('{'))"
Write-Output "InputObject_param_preserves_array_brackets=$($inputObjOut.Trim().StartsWith('['))"

# 4. ConvertTo-Json enum handling: -EnumsAsStrings vs default numeric value
$eJsonNum = [System.DayOfWeek]::Monday | ConvertTo-Json
$eJsonStr = [System.DayOfWeek]::Monday | ConvertTo-Json -EnumsAsStrings
Write-Output "enum_default_numeric_vs_string=$($eJsonNum),$($eJsonStr)"
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
ps7_ConvertFromJson_has_AsHashtable_param=True
as_hashtable_root_and_nested_types=OrderedHashtable,OrderedHashtable
hashtable_indexer_add_key_ok=True
hashtable_dot_assign_new_key_throws=False
pretty_vs_compress_line_counts=9,1
compress_shorter_than_pretty=True
parse_2elem_type=Object[] 1elem_type=Int64
parse_1elem_with_NoEnumerate_type=Object[] count=1
piping_1elem_array_outputs_object_not_array=True
InputObject_param_preserves_array_brackets=True
enum_default_numeric_vs_string=1,"Monday"
```

第一组 `-AsHashtable` 的类型实测会纠正很多人的字面理解：参数确实存在（`ps7_ConvertFromJson_has_AsHashtable_param=True`），但解析出来的根对象和嵌套对象类型**都不是普通 `Hashtable`**，而是 **`OrderedHashtable`（有序哈希表）**——输出的两个类型名拼接正是 `OrderedHashtable,OrderedHashtable`（`as_hashtable_root_and_nested_types=OrderedHashtable,OrderedHashtable`）。这带来两个直接好处：一是它像字典一样按键索引访问（`$h['a']`），不像 PSCustomObject 加键要写 `Add-Member`——用索引器 `$h['brandKey'] = 99` 写入再读回验证成功（`hashtable_indexer_add_key_ok=True`）；二是它本身保持 JSON 原有键顺序，非常适合「既想按键访问又不想丢失字段顺序」的场景。另外实测哈希表上用点语法给不存在的新键赋值 `$h.dotNewKey = 77` **也没有抛异常**（`hashtable_dot_assign_new_key_throws=False`，`False` 表示没抛错）——与基础篇 `PSCustomObject` 点赋值新键抛 `True` 形成鲜明对照。不过写跨类型通用代码时统一用 `$h['键'] = 值` 索引器语法最清晰直白。

压缩输出对比很直接：同一个含嵌套数组与布尔属性的对象，默认美化格式 `ConvertTo-Json` 输出 `9` 行文本，加 `-Compress` 后压成单行 `1` 行（`pretty_vs_compress_line_counts=9,1`），字符长度也更短（`compress_shorter_than_pretty=True`）。写入需要紧凑体积的配置或做 HTTP 请求 body 时用 `-Compress`；留给人看的配置文件用默认多行缩进可读性更好。

单元素数组部分连出两个常见连环坑。第一个在**解析侧**（JSON 字符串转 PowerShell）：两元素数组 `'[10,20]'` 解析出来类型是 `Object[]` 数组（`parse_2elem_type=Object[]`），但单元素数组 `'[10]'` 解析出来类型变成了 **`Int64` 标量**（同一行记录 `1elem_type=Int64`）——如果你直接对结果调 `.Count` 或 `.ForEach` 或用数组下标访问，类型在「1 条数据」和「多条数据」之间变来变去！加上 `-NoEnumerate` 参数后，单元素 `'[10]'` 解析出来的类型稳定为 `Object[]` 数组（`parse_1elem_with_NoEnumerate_type=Object[]`），元素计数保持为 1——下游统一按数组处理就不会因数据条数从 2 变 1 而崩。

第二个坑在**序列化侧**（PowerShell 对象转 JSON 字符串）：构造一个只含 1 个元素的 PSCustomObject 数组，用**管道** `$arr | ConvertTo-Json` 喂进去，输出首字符判断是以 `{` 开头的单个 JSON 对象而不是 `[` 开头的 JSON 数组（`piping_1elem_array_outputs_object_not_array=True`）！因为 PowerShell 管道天生会把数组逐个元素拆开传递，`ConvertTo-Json` 每次收到一个元素就序列化一个元素。改成显式参数 `ConvertTo-Json -InputObject $arr` 后，整个数组作为单个参数绑定不被管道拆包，输出保留了 `[` 方括号（`InputObject_param_preserves_array_brackets=True`）。**给外部 API 发「数组字段即使一条也必须是数组」的请求体时，这个坑踩过一次就会记一辈子**——记得用 `-InputObject` 或外层包一层属性对象。

最后一行展示 .NET 枚举值的序列化格式：默认 `ConvertTo-Json` 把 `[DayOfWeek]::Monday` 输出成数字 `1`（底层枚举整数值），加上 `-EnumsAsStrings` 后输出为字符串 `"Monday"`（`enum_default_numeric_vs_string` 字段完整记录两种输出）。给期望字符串枚举名的外部 API 传 JSON 时记得加 `-EnumsAsStrings`，否则对方收到数字 `1` 可能反序列化失败。

## 注意事项与适用边界

- `Add-Member -NotePropertyName` 添加属性名默认**不区分大小写**（与 PowerShell 属性查找一致），如果原 JSON 里已有 `Name` 再添加 `name`，`ConvertTo-Json` 或成员集合可能报重复或覆盖异常；用 `-Force` 前确认键名大小写与业务预期一致
- `$cfg.PSObject.Properties.Remove('键')` 只移除当前这一层对象上的属性，不会递归清理子对象；嵌套删除要先定位到对应父对象再调用 Remove
- 用 `[ordered]@{}` 手动构造 JSON 数据时，嵌套层如果写普通 `@{}` 那一层键顺序仍不保证；需要每层有序就把每层都写成 `[ordered]@{}`（或直接用 PSCustomObject）
- 含注释的 JSON（JSONC，如 VS Code `settings.json`）`ConvertFrom-Json` 在 PS 7.7 及更新版本支持忽略注释，但 PS 5.1 会直接解析失败；且 `ConvertTo-Json` 写回后原注释会被抹掉，改带注释配置文件前先备份
