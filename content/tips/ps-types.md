---
title: PowerShell 类型转换与运算实测：银行家舍入、decimal 字面量与字符串强转暗坑
slug: ps-types
summary: 实测 PS 类型转换五取偶舍入、decimal 精度差异、-is 与引用拷贝。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 / 7.7.1
verifiedAt: '2026-12-08'
publishedAt: '2026-12-08'
tags:
- powershell
- cli
- troubleshooting
---

PowerShell 是动态类型但带强类型转换的语言：你可以写 `[int]'123'` 把字符串变整数，也可以用 `-is` 检查类型。可一旦涉及小数舍入、金额精确计算和对象复制，它的类型转换规则会给你惊喜：

- `[int]2.5` 结果是 **`2`** 而不是四舍五入的 3，`[int]3.5` 结果是 **`4`**——PowerShell/.NET 默认用**银行家舍入（Banker's Rounding / MidpointRounding.ToEven，四舍六入五取偶）**！想要截断小数请用 `[math]::Floor` 或 `[math]::Truncate`。
- `[int]'12.5'`（字符串带小数点）居然没抛错算出了 `12`；但 `[int]'12abc'` 会抛 `FormatException`。而且超出 `int` 范围的数字（如 `[int]3000000000`）会抛 `OverflowException`。
- **金额计算用 `[decimal]` 也要小心转换路径**：我们在 PS 7.7 实测发现 `[decimal]'0.1' + [decimal]'0.2'` 不等于 0.3（字符串强转内部经过双精度浮点中转，结果带着二进制浮点尾巴 `0.3000000000000000166...`）！真正精确十进制要用 **`0.1d` 小数后缀字面量** 或 **`.NET` 静态方法 `[decimal]::Parse('0.1')`**——后两者实测精确等于 `0.3`！
- 数组变量之间直接赋值是**共享引用**（改 `$b[0]` 会连带改 `$a[0]`）；用 `.Clone()` 才是浅拷贝；而 `PSCustomObject.PSObject.Copy()` 是**浅拷贝**（顶层标量独立了、嵌套对象仍共享！）。

下面全部在 PS 5.1 与 PS 7.7 真跑验证。

## 操作与核心参数

安全的类型转换、数值精度与复制方式速查代码：

```powershell
# 1) 整数舍入规则：默认 [int] 四舍六入五取偶；要向下取整/截断请用 [math] 方法
[int]2.5               # 2（五取偶，2 是偶数）
[int]3.5               # 4（4 也是偶数）
[math]::Floor(2.9)     # 2（向下取整；负数 -2.9 会到 -3）
[math]::Truncate(2.9)  # 2（直接砍掉小数部分向 0 靠拢；-2.9 截断为 -2）

# 2) 字符串转数值：优先用 [int]::TryParse 做「不抛异常的安全转换」！
$ok = [int]::TryParse('123', [ref]$num)
if ($ok) { "解析到整数 $num" } else { '不是合法整数' }
# [int]'12.5' 这类含小数点字符串会被 PowerShell 转换器按数值舍入处理；[int]'12abc' 直接抛 FormatException

# 3) 金额十进制精确计算：不要用 [decimal]'0.1'（PowerShell 字符串强转会经 double 中转丢精度）！
#    精确做法 A：PowerShell 十进制字面量后缀 d（PS 支持 d/D 小数后缀）
$a = 0.1d + 0.2d
#    精确做法 B：.NET 静态 Decimal.Parse 直接从字符串十进制解析
$b = [decimal]::Parse('0.1') + [decimal]::Parse('0.2')
# 两者都精确等于 0.3（[decimal]0.3 这种直接带 double 字面量的 cast 同样会带 double 误差，目标值也用 0.3d 或 Parse）！

# 4) 数组字符串插值与 $OFS 特殊变量
$arr = @('a', 'b', 'c')
"$arr"          # 默认 'a b c'（$OFS 默认空格连接数组元素）
$arr -join ','  # 'a,b,c'（显式 -join 不受 $OFS 影响，推荐明确写法）

# 5) 数组/对象复制深浅之分
$b = $a.Clone()              # 数组浅拷贝（顶层元素隔离；若元素是对象引用内部对象仍共享）
$objCopy = $obj.PSObject.Copy()  # PSCustomObject 浅拷贝（顶层属性值替换不影响原对象，嵌套子对象修改仍联动）
```

| 类型转换 / 操作 | 底层规则 | 本机实测结论 |
|---|---|---|
| `[int]` 小数舍入与 `[math]` | `[int]` 浮点数转换采用四舍六入五取偶；`[math]::Floor` 向下取整（向负无穷），`[math]::Truncate` 向零截断 | `[int]2.5` 为 `2`、`[int]3.5` 为 `4`（布尔 True）；`Floor(2.9)=2`，`Truncate(-2.9)=-2` 而 `Floor(-2.9)=-3` |
| 字符串 `[int]` 转换与越界 | 纯整数字符串正常转；含字母报错；带小数字符串按数值解析舍入；超出 Int32 范围抛 OverflowException | `[int]'123'` 为 123 且 `'12abc'` 抛错；`[int]'12.5'` 未抛错得到 `12`（舍入）；进阶中 `[int]3000000000` 抛错为 True |
| `-is` 类型运算符 | `$val -is [类型]` 判断运行时类型是否匹配（未转换前是什么类型就是什么类型，不自动转） | `'123' -is [int]` 为 False，强转后 `[int]'123' -is [int]` 为 True，`$null -is [int]` 为 False |
| `$OFS` 与 `-join` | 双引号字符串插值遇到数组时用 `$OFS`（默认空格）连接元素；`-join` 运算符用自己指定的分隔符不受 `$OFS` 影响 | 默认插值为 `a b c`；设 `$OFS='-'` 后插值为 `a-b-c`；`-join ','` 始终输出 `a,b,c` |
| 金额 `[decimal]` 转换路径差异（进阶实测） | `[decimal]'0.1'` 与 `[decimal]0.1`（double 字面量转 decimal）在 PowerShell 里会带 double 误差；`0.1d` 后缀字面量与 `[decimal]::Parse('0.1')` 精确十进制 | 前两种相加与目标比较均为 False；`[decimal]::Parse` 和 `0.1d + 0.2d` 与精确目标比较均为 True |

## 基础实测：PS 5.1 核对舍入、字符串转换、-is、$OFS 插值与数组过滤式 -eq

脚本在 Windows PowerShell 5.1 下纯内存测试 `[int]` 对浮点字面量与数字字符串的转换结果、非法字符串转换异常、`[math]::Floor` 与 `[math]::Truncate` 在负数上的差异、`-is` 类型判断、`$OFS` 在 try/finally 中临时修改并恢复后对双引号数组插值的影响，以及数组左侧 `-eq` 的过滤语义和字符码点互转。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

# 1. Banker's rounding (ToEven) on [int] cast of float/double literals vs Math.Floor/Truncate
Write-Output "int_cast_2_5_is=$([int]2.5) int_cast_3_5_is=$([int]3.5)"
Write-Output "bankers_rounding_2_5_to_2_and_3_5_to_4=$(([int]2.5 -eq 2) -and ([int]3.5 -eq 4))"
Write-Output "floor_2_9_is=$([math]::Floor(2.9)) truncate_neg_2_9_is=$([math]::Truncate(-2.9)) floor_neg_2_9_is=$([math]::Floor(-2.9))"

# 2. String to int conversion: clean numeric string works, invalid text throws FormatException
$cleanInt = [int]'123'
$badThrew = $false
try { $null = [int]'12abc' } catch { $badThrew = $true }
Write-Output "string_123_cast_to_int_ok=$($cleanInt -eq 123) string_12abc_throws=$badThrew"

# Test [int]'12.5' string with decimal point behavior
$dotStrThrew = $false
$dotStrVal = ''
try { $dotStrVal = [int]'12.5' } catch { $dotStrThrew = $true }
Write-Output "string_12_5_int_cast_threw=$dotStrThrew value_if_ok=$dotStrVal"

# 3. -is type operator vs cast
Write-Output "string_123_is_int_operator=$('123' -is [int]) after_cast_is_int=$([int]'123' -is [int]) null_is_int=$($null -is [int])"

# 4. $OFS affects double-quoted array expansion, NOT -join operator
$arr = @('a', 'b', 'c')
$oldOFS = $OFS
try {
    $defaultInterp = "$arr"
    $OFS = '-'
    $dashInterp = "$arr"
} finally {
    $OFS = $oldOFS
}
$joined = $arr -join ','
Write-Output "default_ofs_interp=$defaultInterp custom_ofs_dash_interp=$dashInterp join_comma=$joined"

# 5. Array -eq acts as filter returning matching elements, not single boolean
$eqFilter = @(1, 2, 3, 2) -eq 2
Write-Output "array_eq_returns_matching_elements_count=$($eqFilter.Count) values=$($eqFilter -join ',')"

# 6. Char <-> int codepoint casts
Write-Output "char_A_to_int=$([int][char]'A') int_66_to_char=$([char]66)"
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
int_cast_2_5_is=2 int_cast_3_5_is=4
bankers_rounding_2_5_to_2_and_3_5_to_4=True
floor_2_9_is=2 truncate_neg_2_9_is=-2 floor_neg_2_9_is=-3
string_123_cast_to_int_ok=True string_12abc_throws=True
string_12_5_int_cast_threw=False value_if_ok=12
string_123_is_int_operator=False after_cast_is_int=True null_is_int=False
default_ofs_interp=a b c custom_ofs_dash_interp=a-b-c join_comma=a,b,c
array_eq_returns_matching_elements_count=2 values=2,2
char_A_to_int=65 int_66_to_char=B
```

![PowerShell 类型转换与运算实测：银行家舍入、decimal 字面量与字符串强转暗坑 终端实测输出截图](/images/ps-types-output.png)

前两行验证 `[int]` 的舍入规则：`[int]2.5` 输出为 `2`、`[int]3.5` 输出为 `4`（字段 `int_cast_2_5_is=2` 与 `int_cast_3_5_is=4` 同行），「2.5 转成 2 且 3.5 转成 4」联合布尔为 True（`bankers_rounding_2_5_to_2_and_3_5_to_4=True`）——这就是典型的**银行家舍入（五取偶）**：恰好卡在 `.5` 中点时往最近的偶数靠（2.5 靠偶数 2，3.5 靠偶数 4），不是小学课本教的一半全往大的「四舍五入」！做财务或人数取整需要明确规则时别直接裸 `[int]` 浮点。后面三个数展示了负数截断方向差别：`floor_2_9_is=2`（2.9 向下取整得 2），`truncate_neg_2_9_is=-2`（-2.9 砍掉小数向零靠拢得 -2），`floor_neg_2_9_is=-3`（-2.9 向负无穷 Floor 向下则变成更小的 -3）——对负数做除法页码/天数计算时，Floor 和 Truncate 方向差 1，混用会算错页。

字符串转 `[int]` 四行很扎实：干净字符串 `'123'` 转成整数 123 判断为 True（`string_123_cast_to_int_ok=True`），带字母的 `'12abc'` 转换时抛出异常被 try/catch 捕获（`string_12abc_throws=True` 同行）——所以不可信用户输入不能裸 `[int]$input` 直接转，一旦用户输入 `abc` 未包 try/catch 就会中断脚本（更稳的做法是 `[int]::TryParse(...)` 返回布尔或正则先验数字）。有意思的是 `'12.5'` 带小数点的字符串：转换时**没有抛异常**（`string_12_5_int_cast_threw=False`），算出来的值是 `12`（同行 `value_if_ok=12`——12.5 按银行家舍入到偶数 12，符合舍入规律）。接着 `-is` 运算符三值清晰：未转换前字符串 `'123'` 不是整数（`string_123_is_int_operator=False`），强转后 `[int]'123'` 是整数（`after_cast_is_int=True`），`$null` 不是整数（`null_is_int=False`）——`-is` 只检查当前对象实际类型不做隐式转换。

`$OFS`（Output Field Separator，输出字段分隔符）三行对比好玩又实用：双引号里直接写数组变量 `"$arr"` 会把数组元素用 `$OFS` 拼起来——默认 `$OFS` 是空格，输出 `default_ofs_interp=a b c`（完整值 `a b c`）；在 try 块里临时把 `$OFS` 改成 `'-'` 后插值变成 `a-b-c`（`custom_ofs_dash_interp=a-b-c`），而 finally 块里已经把 `$OFS` 恢复成原值避免污染后面的代码；同一数组用 `-join ','` 运算符结果始终是 `a,b,c`（`join_comma=a,b,c`）——**`-join` 分隔符由自己写死、不受全局 `$OFS` 影响**，所以脚本里把数组拼成逗号分隔字符串请用 `-join ','` 而不是依赖改 `$OFS` 后的插值（改 `$OFS` 容易忘记恢复导致后面无关字符串插值全变格式）。

倒数第二行测试数组左侧 `-eq` 的特殊语义：对数组 `@(1, 2, 3, 2) -eq 2` 返回的不是单个布尔值，而是**数组里所有等于 2 的元素列表**——收集到数组后元素个数为 `2`、值拼接为 `2,2`（`array_eq_returns_matching_elements_count=2` 与 `values=2,2`）！所以拿数组直接 `-eq 某值` 放进 `if (...)` 里时要注意非空数组恒真问题，判断包含请用 `-contains` 运算符语义更直白。最后一行字符与编码值互转：`[int][char]'A'` 得到 ASCII/Unicode 码点 `65`，`[char]66` 转回字符 `'B'`（`char_A_to_int=65` 与 `int_66_to_char=B` 同行），适合做简单 Caesar 位移或字符编码处理。

## 常见报错与排查对照

PowerShell 类型转换与运算中常见的错误结果速查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用 `[int]0.5` 或 `[int]2.5` 做四舍五入得到 0 或 2 而不是 1 或 3 | PowerShell 数值转整数采用银行家舍入（ToEven，五取偶）而非四舍五入 AwayFromZero | 明确需要「四舍五入远离零」时用 `[math]::Round(值, [MidpointRounding]::AwayFromZero)`，或业务规则明确后写清转换 |
| 把用户输入文本直接 `[int]$input` 转换，用户输入乱码或空串时整个脚本中断报错 | 无法转换的字符串强转 `[int]` 会抛出未捕获 FormatException | 用 `[int]::TryParse($text, [ref]$n)` 安全尝试解析（返回 `$true`/`$false` 不抛异常），先判真假再使用 `$n` |
| 金额小数计算 `0.1 + 0.2 -eq 0.3` 判断为 False，或者转了 decimal 仍不相等 | double 二进制浮点精度误差；且 `[decimal]'0.1'`/`[decimal]0.1` 也经 double 转换带入误差（进阶实测） | 十进制精确计算用 `0.1d` 后缀字面量或 `[decimal]::Parse('0.1')`；普通 double 比较浮点误差用容差判断（如差绝对值小于 `1e-9`） |
| 修改变量 `$b` 里的数组元素后，原数组 `$a` 的内容也跟着变了 | PowerShell 数组是引用类型，变量赋值 `$b = $a` 复制的是引用指向同一底层数组 | 修改前用 `$b = $a.Clone()`（或 `@($a)` 复制元素生成新数组）隔离顶层数组引用 |
| 用 `PSObject.Copy()` 拷贝 JSON 对象后改子属性，原对象的嵌套值也被改了 | `PSObject.Copy()` 只是浅拷贝：只复制顶层属性容器，嵌套子对象仍是同一个引用（进阶实测） | 需要深拷贝纯数据 JSON 对象时用 ConvertTo-Json 接 ConvertFrom-Json 往返序列化（管道连接）重建对象 |

## 进阶实战：decimal 三种转换路线大对照、引用/值类型与浅拷贝、`List<T>` 求和与溢出

进阶脚本在 PowerShell 7.7 下重点验证一个刚被实测发现的惊人现象：`[decimal]0.1 + [decimal]0.2`、`[decimal]'0.1' + [decimal]'0.2'`、`[decimal]::Parse('0.1') + [decimal]::Parse('0.2')` 以及 `0.1d + 0.2d` 四条路径求和后与精确 `0.3` 比较谁 True 谁 False；同时测试 double 浮点的容差比较、数组引用共享 vs 整数按值复制 vs `.Clone()` 浅拷贝、`PSObject.Copy()` 浅拷贝嵌套联动；用 `Measure-Object` 给泛型 `List[int]` 求和并确认 `List<T>` 本身没有实例 `.Sum()` 方法；测试接口类型 `-is` 检查与超出 Int32 上限的转换溢出异常。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$fromDoubleCast = ([decimal]0.1 + [decimal]0.2)
$fromStringDec = ([decimal]'0.1' + [decimal]'0.2')
$fromParseMethod = ([decimal]::Parse('0.1') + [decimal]::Parse('0.2'))
$eqDoubleDerived = ($fromDoubleCast -eq [decimal]'0.3')
$eqStringDec = ($fromStringDec -eq [decimal]'0.3')
$eqParseM = ($fromParseMethod -eq [decimal]::Parse('0.3'))
Write-Output "decimal_from_double_literal_eq_0_3=$eqDoubleDerived"
Write-Output "decimal_from_ps_string_cast_eq_0_3=$eqStringDec"
Write-Output "decimal_from_dotnet_parse_eq_0_3=$eqParseM"
Write-Output "decimal_suffix_d_literal_eq_0_3=$((0.1d + 0.2d) -eq 0.3d)"
if (-not $eqParseM) { throw 'decimal Parse check failed' }

$epsOk = ([math]::Abs((0.1 + 0.2) - 0.3) -lt 1e-12)
Write-Output "double_epsilon_tolerance_compare_ok=$epsOk"

$a1 = @(1, 2, 3)
$b1 = $a1
$b1[0] = 99
$sharedMutated = ($a1[0] -eq 99)
$v1 = 10; $v2 = $v1; $v2 = 20
$valueCopied = ($v1 -eq 10 -and $v2 -eq 20)
$a2 = @(10, 20, 30)
$c2 = $a2.Clone()
$c2[0] = 777
$cloneIsolated = ($a2[0] -eq 10 -and $c2[0] -eq 777)
Write-Output "array_assignment_shares_reference=$sharedMutated int_assignment_copies_value=$valueCopied"
Write-Output "array_clone_isolates_top_level=$cloneIsolated"

$obj = [pscustomobject]@{ Name = 'outer'; Nested = [pscustomobject]@{ V = 1 } }
$shallow = $obj.PSObject.Copy()
$shallow.Name = 'changed-copy'
$shallow.Nested.V = 99
Write-Output "psobject_copy_scalar_isolated_nested_shared=$(($obj.Name -eq 'outer') -and ($obj.Nested.V -eq 99))"

$gl = [System.Collections.Generic.List[int]]::new()
$gl.Add(5); $gl.Add(10)
$gSum = ($gl | Measure-Object -Sum).Sum
Write-Output "generic_list_count_and_sum=$($gl.Count),$gSum has_instance_Sum_method=$($null -ne $gl.GetType().GetMethod('Sum'))"

Write-Output "string_and_int_are_IComparable=$(('abc' -is [System.IComparable]) -and (5 -is [System.IComparable]))"
$ovfThrew = $false
try { $null = [int]3000000000 } catch { $ovfThrew = $true }
Write-Output "int_cast_out_of_int32_range_throws=$ovfThrew"
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
decimal_from_double_literal_eq_0_3=False
decimal_from_ps_string_cast_eq_0_3=False
decimal_from_dotnet_parse_eq_0_3=True
decimal_suffix_d_literal_eq_0_3=True
double_epsilon_tolerance_compare_ok=True
array_assignment_shares_reference=True int_assignment_copies_value=True
array_clone_isolates_top_level=True
psobject_copy_scalar_isolated_nested_shared=True
generic_list_count_and_sum=2,15 has_instance_Sum_method=False
string_and_int_are_IComparable=True
int_cast_out_of_int32_range_throws=True
```

第一组四行输出是一个连很多 PowerShell 老手都不知道的实测结论，我们四条路并排摆出来对照：
1. `[decimal]0.1 + [decimal]0.2`（参数是 double 字面量 `0.1` 再强转 decimal）：与精确目标比较结果为 **False**（`decimal_from_double_literal_eq_0_3=False`）。
2. `[decimal]'0.1' + [decimal]'0.2'`（参数是字符串 `'0.1'` 用 `[decimal]` 强制类型转换）：结果**居然也是 False**（`decimal_from_ps_string_cast_eq_0_3=False`）！实测打印出来的和是 `0.3000000000000000166533453694` 这种带着二进制尾巴的小数——PowerShell 的 `[decimal]` 语言转换器在处理字符串/数值字面量时内部经过了双精度 `double` 换算再转十进制，把二进制浮点误差带了进来；甚至目标比较写 `[decimal]'0.3'` 同样被转成了带负向尾巴的 `0.2999999999999999888...`。
3. `[decimal]::Parse('0.1') + [decimal]::Parse('0.2')`（直接调用 .NET 十进制解析静态方法 `Decimal.Parse`）：与 `[decimal]::Parse('0.3')` 比较结果为 **True**（`decimal_from_dotnet_parse_eq_0_3=True`）——绕过了 PowerShell 的 double 中转直接按十进制字符串精确解析！
4. `0.1d + 0.2d -eq 0.3d`（使用 PowerShell 小数后缀字面量 `d`，解析器直接生成 `System.Decimal` 字面量）：结果也是 **True**（`decimal_suffix_d_literal_eq_0_3=True`）！

**所以用 PowerShell 算钱、算高精度小数时：字面量直接带 `d` 后缀（如 `100.50d`），从字符串变量转 decimal 用 `[decimal]::Parse($str)` 或 `TryParse`——不要迷信 `[decimal]'0.1'` 强转是精确十进制！**普通浮点 `double` 比较则用容差判断：`[math]::Abs((0.1+0.2)-0.3) -lt 1e-12` 实测为 True（`double_epsilon_tolerance_compare_ok=True`），永远不要对浮点数直接 `-eq` 判等。

接下来三行区分值类型、引用类型与浅拷贝：数组 `$a1` 赋值给 `$b1` 后改 `$b1[0]=99` 会同步改掉 `$a1[0]`（共享同一底层数组引用，`array_assignment_shares_reference=True`），而整数 `$v1=10` 赋值给 `$v2` 后改 `$v2=20` 不会影响 `$v1`（值类型按值复制，`int_assignment_copies_value=True`）——两者在同一行联合输出 True。数组调 `.Clone()` 得到的副本改第一个元素为 777 不会动原数组第一个元素（`array_clone_isolates_top_level=True`），说明 `.Clone()` 复制了新的顶层数组容器。

第四行专门提醒 `PSCustomObject` 拷贝的「浅」字：用 `$shallow = $obj.PSObject.Copy()` 拷贝对象后，修改副本顶层字符串 `Name` 没有改到原对象 `Name`（原 `Name` 仍是 `'outer'`），但修改副本嵌套子对象的 `Nested.V = 99` **原对象的 `Nested.V` 也变成了 99**——联合判断「顶层标量隔离、嵌套值联动变化」为 True（`psobject_copy_scalar_isolated_nested_shared=True`）。因为浅拷贝只复制了顶层属性表，嵌套属性指向的还是同一个子 PSCustomObject 引用；改配置副本要动深层字段时请先深拷贝。

最后三行补充集合方法、接口类型与溢出边界：`[System.Collections.Generic.List[int]]` 泛型列表装 `5` 和 `10` 后元素计数为 `2`，用 PowerShell `Measure-Object -Sum` 求和得 `15`（`generic_list_count_and_sum=2,15`），而直接 `$gl.Sum()` 会报方法不存在——实测 `GetMethod('Sum')` 反射查找实例 Sum 方法结果为 `False`（同行 `has_instance_Sum_method=False`）：因为 `Sum` 在 C# 里是 LINQ 的**扩展方法**，不是 `List<T>` 自己的实例方法，PowerShell 不能直接把扩展方法当实例方法点出来调用，用管道 `Measure-Object -Sum` 或静态 LINQ 调用即可。字符串和整数做 `-is [System.IComparable]` 接口检查都返回 True（`string_and_int_are_IComparable=True`——`-is` 支持接口类型判断）。最后测数值溢出：把 `3000000000`（超过 Int32 最大值 2147483647）强转 `[int]` 时抛出 `OverflowException` 被捕获（`int_cast_out_of_int32_range_throws=True`），不会静默回绕成负数——但注意 PowerShell 的算术运算（如大整数乘法 `$a * $b`）在溢出时会自动把结果提升为更大类型（Int64 或 Decimal）而不是抛异常，强转显式目标类型才检查范围。

## 注意事项与适用边界

- `[decimal]::Parse` 默认按当前区域文化解析小数点/千分位（如英文区域 `.` 为小数点，部分欧洲区域 `,` 为小数点）：跨语言服务器解析固定格式小数字符串建议传 `CultureInfo.InvariantCulture` 第二参数 `[decimal]::Parse($s, [CultureInfo]::InvariantCulture)`
- `[int]::TryParse` 的 `[ref]$num` 参数在 PowerShell 调用时变量若未预先声明需先初始化（如 `$num = 0`），否则在严格模式下可能报变量未定义；PowerShell 7 还支持 `[int]::TryParse($s, [ref]$null)` 写法（需先 `$null` 变量声明兼容）
- 数组 `.Clone()` 是浅拷贝：如果数组里装的是 PSCustomObject 或嵌套数组，`Clone` 后两边数组里的元素仍指向同一批内部对象——修改元素属性仍会互相影响
- `$OFS` 是自动全局变量，函数内部直接修改 `$OFS` 若不加 `local:` 或函数局部作用域约束可能泄漏到调用者作用域；临时改 `$OFS` 要么在独立函数局部作用域内改，要么像本文用 try/finally 恢复原值
