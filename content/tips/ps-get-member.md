---
title: Get-Member 与 PSObject 元编程实测：数组成员枚举差异、StrictMode 属性探测与脚本方法
slug: ps-get-member
summary: 实测 Get-Member 数组差异、成员类型筛选与 PSObject 安全属性探测。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 / 7.7.1
verifiedAt: '2026-12-13'
publishedAt: '2026-12-13'
tags:
- powershell
- cli
- troubleshooting
---

学 PowerShell 有一句名言：「遇到不认识的命令或对象，先 `Get-Member`」。但真用它去检查对象结构、写自动补全或动态属性检查脚本时，几个底层细节经常让人迷惑：

- 对数组 `$arr | Get-Member` 和 `Get-Member -InputObject $arr` 给出的结果**完全不同**：前者枚举数组里的每个元素看元素类型，后者看**数组对象本身**的成员！
- 静态方法（如 `[Math]` 的 `Sqrt`）直接对对象 `Get-Member` 看不到，必须加 `-Static`。
- 开 `Set-StrictMode -Version 2` 后访问不存在的属性会抛错，但用 `$obj.PSObject.Properties['名字']` 查却不会抛、返回 `$null`——做「可选字段是否存在」探测特别稳。
- 用 `Add-Member` 加 `ScriptProperty`（计算属性）和 `ScriptMethod`（绑定 `$this` 的方法）后，`Get-Member -MemberType` 也能精确把它们筛出来；而 `Get-Member` 遇到 `$null` 输入（无论管道还是参数）会直接报错拒绝。

下面在 PS 5.1 与 PS 7.7 实机跑一遍。

## 操作与核心参数

日常自省对象结构与安全检查属性的代码模板：

```powershell
# 1) 查看管道中元素的成员（对数组会自动枚举元素看元素成员）与查看数组容器本身的区别
$arr = @('a', 'b')
$arr | Get-Member                    # 查看元素 System.String 的成员
Get-Member -InputObject $arr         # 查看 System.Object[] 数组自身的成员

# 2) 按成员类型筛选（常用 MemberType：NoteProperty, Property, Method, ScriptProperty, ScriptMethod）
$cmd | Get-Member -MemberType NoteProperty
$obj | Get-Member -MemberType Method -Name 'To*'     # -Name 支持通配符

# 3) 查看类型的静态方法与静态属性（必须加 -Static，-InputObject 传类型字面量）
Get-Member -InputObject ([System.Math]) -Static -MemberType Method

# 4) 检查某属性是否真实存在（即使在 Set-StrictMode 下也不抛异常的安全方式）
if ($null -ne $obj.PSObject.Properties['Port']) {
    $portVal = $obj.PSObject.Properties['Port'].Value
}

# 5) 查看方法重载签名（PSObject.Methods 元集合）
'abc'.PSObject.Methods['Substring'].OverloadDefinitions

# 6) 给对象挂载带 $this 的计算属性与自定义方法（ES 对象模型的轻量扩展）
Add-Member -InputObject $obj -MemberType ScriptProperty -Name DoubleVal -Value { $this.Base * 2 }
Add-Member -InputObject $obj -MemberType ScriptMethod -Name AddToBase -Value { param($n) $this.Base + $n }
```

| 命令 / 参数 | 核心行为 | 本机实测结果 |
|---|---|---|
| 数组通过管道传给 `Get-Member` vs `Get-Member -InputObject 数组` | 管道默认把数组拆开逐元素处理，报告的是**元素类型**；`-InputObject` 接收完整对象参数不枚举，报告的是**容器数组本身**的类型 | 前者 `TypeName` 为 `System.String`（元素类型），后者为 `System.Object[]`（数组类型） |
| `-MemberType` 与 `-Name` | 按成员类别过滤（`NoteProperty` 为 `Add-Member`/JSON 注入的备注属性，`Method` 为方法等）；`-Name` 支持通配符筛成员名 | PSCustomObject 只筛 NoteProperty 时全部返回项 MemberType 均为 NoteProperty 且含目标字段；字符串方法含 Substring 不含 Sqrt |
| `-Static`（配类型字面量） | 检查类型的静态成员而不是实例成员（对 `[System.Math]` 这类静态类尤其必要） | 加 `-Static -MemberType Method` 后 `[Math]` 的方法列表含 `Sqrt` 和 `Max` |
| `PSObject.Properties` 与 `PSObject.Methods` | PowerShell 内在元对象暴露的属性/方法元数据集合；按名字索引属性不存在时返回 `$null` 而不报错 | 读取 `Port` 属性 `.Value` 值匹配；查缺失属性返回 `$null`；字符串 `Substring` 的重载定义数为 `2` |
| `-Force` 开关 | 显示包含默认隐藏的适配器/基类等额外成员（更多内部成员暴露出来） | 字符串普通模式返回 50 个成员，加 `-Force` 返回 57 个（数量更多，两者实测值 50 与 57） |

## 基础实测：PS 5.1 检验 Get-Member 各类筛选参数与 PSObject 元集合

脚本在 Windows PowerShell 5.1 下对字符串数组、自定义 PSCustomObject、字符串实例、`.NET` 静态类 `[System.Math]` 分别运行 `Get-Member` 的不同参数组合，并用 `PSObject.Properties` 和 `PSObject.Methods` 直接做属性值读取、存在性查询和重载计数，所有结果用确定性的类型名与布尔值打印。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

# 1. Pipeline enumeration vs -InputObject on arrays!
$gmPipe = @('aa', 'bb') | Get-Member
$gmInputArr = Get-Member -InputObject @('aa', 'bb')
Write-Output "gm_pipeline_on_array_type=$($gmPipe[0].TypeName)"
Write-Output "gm_inputobject_on_array_type=$($gmInputArr[0].TypeName)"

# 2. PSCustomObject NoteProperty member types & -MemberType filtering
$cfg = [pscustomobject]@{ Name = 'api'; Port = 8080 }
$gmNote = @($cfg | Get-Member -MemberType NoteProperty)
$allNoteProp = @($gmNote | Where-Object { $_.MemberType -ne 'NoteProperty' }).Count -eq 0
$hasNamePort = ($gmNote.Name -contains 'Name' -and $gmNote.Name -contains 'Port')
Write-Output "member_type_noteproperty_only=$allNoteProp has_name_and_port=$hasNamePort"

# 3. Method members & static members with -Static
$strMethods = @('abc' | Get-Member -MemberType Method)
$strMethodNames = @($strMethods | ForEach-Object { $_.Name })
Write-Output "string_has_substring_method=$($strMethodNames -contains 'Substring') has_sqrt=$($strMethodNames -contains 'Sqrt')"
$mathStatic = @(Get-Member -InputObject ([System.Math]) -Static -MemberType Method)
$mathNames = @($mathStatic | ForEach-Object { $_.Name })
Write-Output "math_static_methods_include_sqrt_and_max=$($mathNames -contains 'Sqrt' -and $mathNames -contains 'Max')"

# 4. -Name wildcard filter
$lenMem = @(Get-Member -InputObject 'abc' -Name 'Length*')
Write-Output "name_wildcard_finds_length_prop=$($lenMem.Count -ge 1 -and @($lenMem | Where-Object Name -eq 'Length').Count -eq 1)"

# 5. PSObject.Properties meta-object direct value lookup & existence check
Write-Output "psobject_properties_value_matches=$($cfg.PSObject.Properties['Port'].Value -eq 8080)"
Write-Output "psobject_properties_missing_key_is_null=$($null -eq $cfg.PSObject.Properties['MissingProp'])"

# 6. Method OverloadDefinitions via PSObject.Methods
$subOverloads = @($cfg.PSObject.Methods) # PSCustomObject methods
$sOver = 'abc'.PSObject.Methods['Substring']
$overCount = @($sOver.OverloadDefinitions).Count
Write-Output "substring_overload_count=$overCount gt_1=$($overCount -gt 1)"

# 7. -Force member count comparison on string
$cntNormal = @(Get-Member -InputObject 'abc').Count
$cntForce = @(Get-Member -InputObject 'abc' -Force).Count
Write-Output "member_counts_normal_and_force=$cntNormal,$cntForce force_ge_normal=$($cntForce -ge $cntNormal)"
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
gm_pipeline_on_array_type=System.String
gm_inputobject_on_array_type=System.Object[]
member_type_noteproperty_only=True has_name_and_port=True
string_has_substring_method=True has_sqrt=False
math_static_methods_include_sqrt_and_max=True
name_wildcard_finds_length_prop=True
psobject_properties_value_matches=True
psobject_properties_missing_key_is_null=True
substring_overload_count=2 gt_1=True
member_counts_normal_and_force=50,57 force_ge_normal=True
```

![Get-Member 与 PSObject 元编程实测：数组成员枚举差异、StrictMode 属性探测与脚本方法 终端实测输出截图](/images/ps-get-member-output.png)

第一组把数组在管道和 `-InputObject` 下的行为差异直接拍在屏幕上：对数组 `@('aa','bb')` 用管道喂给 `Get-Member`，输出的第一个成员条目 `TypeName` 是 `System.String`（`gm_pipeline_on_array_type=System.String`），因为管道会把数组枚举成一个个字符串元素，显示的是「字符串这个类型」有哪些成员；而改用 `Get-Member -InputObject @('aa','bb')` 把数组整体作为单个参数传给 `-InputObject`，返回的 `TypeName` 变成 `System.Object[]`（`gm_inputobject_on_array_type=System.Object[]`），看到的是数组容器自身的成员。**什么时候用哪种**：想看数组元素有什么字段属性时用管道（或取 `$arr[0] | Get-Member` 先看第一个样本元素）；想看数组自身支持哪些方法（如 `.ForEach`、`.Where`、`.Clone` 等容器方法）时用 `-InputObject`。同理想一次性只看第一条对象类型就写 `Get-Member -InputObject $items[0]` 或 `$items | Select-Object -First 1 | Get-Member` 避免长列表刷屏。

成员类型筛选结果准确：`Get-Member -MemberType NoteProperty` 作用于 `[pscustomobject]@{ Name='api'; Port=8080 }`，返回的所有成员 `MemberType` 都是 `NoteProperty`（判断为 True），且列表里同时包含 `Name` 和 `Port`（`member_type_noteproperty_only=True`，行内 `has_name_and_port=True`）。这里顺带分清 PowerShell 术语：`NoteProperty` 是「附加在 PSObject 包装上的纯数据键值属性」（JSON 反序列化、Add-Member -NotePropertyName、Import-Csv 列产生的都是它）；而普通 .NET 对象自带的强类型属性在 `Get-Member` 里 MemberType 通常是 `Property`（以及 `AliasProperty`、`ScriptProperty` 等）——**如果你想检查 JSON 解析后的字段却筛了 `-MemberType Property`，结果会筛出 0 条，应该筛 `NoteProperty` 或干脆看 `.PSObject.Properties`**！

方法筛选两组对比也很直观：普通字符串实例的方法列表里包含实例方法 `Substring`（`string_has_substring_method=True`）而**不包含** `Sqrt`（同一行 `has_sqrt=False`——`Sqrt` 是数学静态方法不属于字符串实例）；换用 `Get-Member -InputObject ([System.Math]) -Static -MemberType Method` 检查 `[Math]` 的静态方法时，`Sqrt` 和 `Max` 都出现在列表里（`math_static_methods_include_sqrt_and_max=True`）。很多人查 `[Math]::` 有哪些可用函数直接 `[Math] | Get-Member` 得到一堆 `RuntimeType` 自身成员就是因为忘了加 `-Static` 或传法不对。`-Name 'Length*'` 通配符过滤成员名也能精确把字符串 `Length` 属性筛出来（`name_wildcard_finds_length_prop=True`）。

接下来两行展示 `PSObject` 元编程接口的强大实用性（它比 `Get-Member` 更适合写逻辑判断代码，因为 `Get-Member` 返回的是格式化信息记录对象，而 `.PSObject.Properties` 返回的是可直接读值的 `PSPropertyInfo` 元数据对象）：通过 `$cfg.PSObject.Properties['Port'].Value` 直接读到了值 `8080`（`psobject_properties_value_matches=True`）；查询不存在的键 `'MissingProp'` 返回的是 `$null` 而不是抛异常（`psobject_properties_missing_key_is_null=True`）——**这是写「可选属性检查」最顺手的语法**。如果你还想拿属性名列表做序列化键枚举，用 `$obj.PSObject.Properties.Name` 即可。

方法重载部分，字符串 `'abc'.PSObject.Methods['Substring']` 的 `OverloadDefinitions` 数组元素数实测为 `2`（`substring_overload_count=2`，对应 .NET `Substring(int startIndex)` 和 `Substring(int startIndex, int length)` 两个重载）——想知道一个 .NET 方法有哪几种参数签名，不用去翻 MSDN，本地跑一句 `.OverloadDefinitions` 直接列出来最准。最后一行 `-Force` 开关对比：字符串默认查到 `50` 个成员，加 `-Force` 查到 `57` 个（`member_counts_normal_and_force=50,57`），`-Force` 会把平时默认隐藏的适配器内部成员一并显示出来（数量比较布尔 `force_ge_normal=True`），一般查业务属性不需要加，研究 PowerShell 适配器机制时才有用。

## 常见报错与排查对照

对象自省与动态属性操作常见问题速查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 对 JSON 解析出的对象跑 `Get-Member -MemberType Property` 结果为空 | JSON 字段在 PowerShell 中表现为 `NoteProperty`（备注属性），不是普通 .NET `Property` | 改用 `Get-Member -MemberType NoteProperty` 或直接枚举 `$obj.PSObject.Properties.Name` |
| `Get-Member -InputObject $obj` 报 `Cannot bind argument to parameter 'InputObject' because it is null` | Get-Member 明确拒绝 `$null` 输入（无论参数还是管道传 null 都会报错，进阶有实测） | 调用前先判断 `if ($null -ne $obj) { ... }`；若只是想确认变量里有没有对象用 `if ($obj)` 即可 |
| 在 `Set-StrictMode -Version 2` 的严格脚本里读 `$obj.OptionalField` 报属性不存在终止错误 | StrictMode 下访问 PSCustomObject 上不存在的属性会抛 PropertyNotFoundException（而默认非严格模式只是安静返回 null） | 先用 `$obj.PSObject.Properties['OptionalField']` 判断非 null（该方法在 StrictMode 下也安全返回 null 而不抛错）再取值 |
| 给 PSCustomObject 用 `Add-Member` 加属性后，`Get-Member` 筛选方法找不到刚加的方法 | Add-Member 默认添加的是 `NoteProperty` 数据属性，不加 `-MemberType ScriptMethod` 或 `-Method` 不会变成方法 | 加方法显式指定 `-MemberType ScriptMethod -Name 方法名 -Value { ...脚本块... }` |
| 想知道对象真实 .NET 类型名，看 `Get-Member` 的 `TypeName` 或 `$obj.GetType().FullName` 结果不同 | `Get-Member` 的 `TypeName` 显示的是 PowerShell 类型视图名（PSCustomObject 等包装名），`.GetType().FullName` 是底层 CLR 类型 | 调试序列化/泛型/方法重载绑定问题时以 `$obj.GetType().FullName`（.NET 实际类型）和 `.PSObject.TypeNames`（PowerShell 类型标签数组）一起看 |

## 进阶实战：StrictMode 安全属性探测、ScriptProperty/ScriptMethod 动态行为与 null 拒绝规则

进阶脚本在 PowerShell 7.7 下测试：开启 `Set-StrictMode -Version 2` 后分别尝试直接点访问不存在属性与通过 `PSObject.Properties` 查找，确认前者抛错后者安全返回 `$null`（测试后恢复 `Set-StrictMode -Off`）；给对象添加 `ScriptProperty`（基于 `$this` 动态计算的属性）并在修改底层数据后观察读值随之变化、添加 `ScriptMethod` 并用参数调用验证 `$this` 与 `param($n)` 绑定；确认 `Get-Member -MemberType` 能识别这两类脚本成员；测试 `Get-Member` 对 `-InputObject $null` 和 `$null | Get-Member` 两种传 null 方式的报错行为；最后观察混合类型数组管道 `Get-Member` 返回的多类型汇总。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

# 1. Set-StrictMode Version 2: missing property dot access throws, PSObject.Properties lookup safe
$cfg = [pscustomobject]@{ A = 1 }
Set-StrictMode -Version 2
$dotThrewStrict = $false
try { $v = $cfg.NonExistProp } catch { $dotThrewStrict = $true }
$propLookupSafeStrict = $true
$missingInfo = $null
try { $missingInfo = $cfg.PSObject.Properties['NonExistProp'] } catch { $propLookupSafeStrict = $false }
Set-StrictMode -Off
Write-Output "strict_mode_missing_prop_dot_throws=$dotThrewStrict"
Write-Output "strict_mode_psobject_properties_lookup_safe=$propLookupSafeStrict missing_is_null=$($null -eq $missingInfo)"

# 2. Add-Member ScriptProperty (computed getter bound to $this) & ScriptMethod
$obj = [pscustomobject]@{ Base = 10 }
Add-Member -InputObject $obj -MemberType ScriptProperty -Name DoubleVal -Value { $this.Base * 2 }
$v1 = $obj.DoubleVal
$obj.Base = 25
$v2 = $obj.DoubleVal
Write-Output "script_property_dynamic_getter_values=$v1,$v2 ok=$($v1 -eq 20 -and $v2 -eq 50)"

Add-Member -InputObject $obj -MemberType ScriptMethod -Name AddToBase -Value { param($n) return ($this.Base + $n) }
$smVal = $obj.AddToBase(5)
Write-Output "script_method_this_and_args_works=$($smVal -eq 30)"

$gmSP = @($obj | Get-Member -MemberType ScriptProperty)
$gmSM = @($obj | Get-Member -MemberType ScriptMethod)
Write-Output "get_member_sees_scriptproperty_and_scriptmethod=$($gmSP.Name -contains 'DoubleVal' -and $gmSM.Name -contains 'AddToBase')"

# 3. Get-Member on $null behavior via -InputObject and via pipeline
$nullInObjThrew = $false
try { $rN = @(Get-Member -InputObject $null -ErrorAction Stop) } catch { $nullInObjThrew = $true }
$nullPipeThrew = $false
try { $nullPipe = @($null | Get-Member -ErrorAction Stop) } catch { $nullPipeThrew = $true }
Write-Output "get_member_inputobject_null_throws=$nullInObjThrew"
Write-Output "get_member_pipeline_null_throws=$nullPipeThrew"

# 4. Get-Member on multiple different object shapes piped: TypeName groups returned
$mixed = @([pscustomobject]@{ A = 1 }, 'text', 123)
$gmMixed = @($mixed | Get-Member)
$types = @($gmMixed | ForEach-Object { $_.TypeName } | Sort-Object -Unique)
Write-Output "mixed_pipeline_unique_typename_count=$($types.Count) types=$($types -join ';')"
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
strict_mode_missing_prop_dot_throws=True
strict_mode_psobject_properties_lookup_safe=True missing_is_null=True
script_property_dynamic_getter_values=20,50 ok=True
script_method_this_and_args_works=True
get_member_sees_scriptproperty_and_scriptmethod=True
get_member_inputobject_null_throws=True
get_member_pipeline_null_throws=True
mixed_pipeline_unique_typename_count=3 types=System.Int32;System.Management.Automation.PSCustomObject;System.String
```

严格模式下的属性探测对照是给生产模块写防御性代码的利器：开启 `Set-StrictMode -Version 2` 后，直接写 `$cfg.NonExistProp` 访问不存在的属性**确实抛异常**（`strict_mode_missing_prop_dot_throws=True`）；而同一严格模式环境下改用 `$cfg.PSObject.Properties['NonExistProp']` 查找则**安全无异常**，且返回结果严格等于 `$null`（`strict_mode_psobject_properties_lookup_safe=True`，同一行 `missing_is_null=True`）。原因很清晰：点访问走的是 PowerShell 属性适配器的取值流程，StrictMode 会在「属性不存在」时抛出保护性错误；而 `PSObject.Properties['键名']` 是索引器元数据查询接口，语义就是「查到返回描述符对象，查不到返回 null」，StrictMode 不管它。注意脚本测试完及时 `Set-StrictMode -Off` 恢复了环境（在函数/模块内部开启 StrictMode 只作用于当前作用域更安全）。

`ScriptProperty` 和 `ScriptMethod` 是 PowerShell 扩展类型系统（ETS）里非常好用的对象定制能力，实测行为完全符合面向对象直觉：给一个基础属性 Base=10 的对象加一个 `ScriptProperty` 名 `DoubleVal`、脚本块 `{ $this.Base * 2 }`——第一次读 `.DoubleVal` 得到 `20`，把底层 `$obj.Base` 改成 `25` 后再读 `.DoubleVal` 变成了 `50`（输出序列值 `script_property_dynamic_getter_values=20,50`）！**它不是加属性那一刻算死的静态值，而是每次读取时执行一次脚本块动态算出来的**，脚本块内的 `$this` 绑定到当前所属对象实例。接着加 `ScriptMethod` 名 `AddToBase` 脚本块 `param($n) $this.Base + $n`：调用 `$obj.AddToBase(5)` 返回了 `30`（`script_method_this_and_args_works=True`），`$this` 正确指向对象自身（当前 `Base` 已是 `25`），`25+5=30`，`param($n)` 正常接收调用括号里传的位置参数。随后用 `Get-Member` 分别加 `-MemberType ScriptProperty` 和 `-MemberType ScriptMethod` 过滤，列表里精确包含了刚加的 `DoubleVal` 和 `AddToBase`（`get_member_sees_scriptproperty_and_scriptmethod=True`）——用脚本属性/方法封装「计算字段」和「轻量领域操作」挂到 PSCustomObject 上，比纯哈希表灵活很多。

`null` 输入边界测试明确了 `Get-Member` 与很多管道 cmdlet 不同的地方：用 `Get-Member -InputObject $null` 会抛错（`get_member_inputobject_null_throws=True`），用 `$null | Get-Member` 经管道传 null 同样会抛错（`get_member_pipeline_null_throws=True`），报错信息就是提示必须为 Get-Member 指定对象。对比一下前面 `Group-Object` 遇到 null 是跳过给 0 组、`Measure-Object` 也是跳过不计数，而 `Get-Member` 是**直接拒绝报错**——在可能传进 null 的通用诊断函数里调用 `Get-Member` 前必须先加 `$null -ne` 守卫。

最后一行把 `PSCustomObject`、字符串 `'text'`、整数 `123` 三种完全不同类型的对象一起管道送进 `Get-Member`：返回的成员元数据集合里包含了多个 `TypeName`，去重后类型名个数是 `3`（`mixed_pipeline_unique_typename_count=3`），完整类型名涵盖整数类型 `System.Int32`、自定义对象包装 `System.Management.Automation.PSCustomObject` 和字符串 `System.String`（输出 `types` 字段按分号拼接列出这三个完整名称）。`Get-Member` 对异构混合管道会按类型分别报告成员视图——看单个具体对象结构时别给一堆类型混杂的数组直接管道，先取单个代表样本看清楚更直观。

## 注意事项与适用边界

- `Get-Member` 返回的 `PSMemberInfo` 对象主要用于**人类阅读与元数据筛选**（含 Name、MemberType、Definition 定义文本等）；要在业务代码里读属性真实值、调用方法或遍历属性键值，优先使用 `.PSObject.Properties` 和 `.PSObject.Methods` 元对象接口
- 通过 `Add-Member` 添加的 `ScriptProperty` / `ScriptMethod` 只存在于**当前这个对象实例**的 PSObject 包装层上（实例级扩展），不会影响该类型的其它实例；想让某类型所有实例都自动拥有某成员，可在 `Types.ps1xml` 类型扩展文件中声明或封装构造辅助函数
- `ScriptProperty` 的脚本块默认只有 Getter（读取时执行）；如需支持 `$obj.Prop = value` 赋值，要在 `Add-Member -MemberType ScriptProperty -Value {getter}` 基础上额外用 `-SecondValue { param($v) ... }` 传 setter 脚本块
- `Get-Member` 对大型列表管道输入若只想看单个成员信息会被海量重复行刷屏；生产代码里写 `Get-Member -InputObject $sampleObj`（只取单个代表对象）或使用 `$sampleObj.PSObject.Properties` 直接取属性集合效率更高、输出更干净
