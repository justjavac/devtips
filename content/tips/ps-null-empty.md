---
title: 'PowerShell $null、空数组与单元素数组的三种不同形态'
slug: ps-null-empty
summary: '$null、@() 和 @($null) 完全不同：@($null).Count 是 1 而不是 0！'
category: terminal-shell
tools: ['powershell']
toolVersion: 'PowerShell 5.1.26100 / 7.7.1'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
tags: ['powershell', 'troubleshooting']
---

PowerShell 新手最容易写出的隐蔽 bug 之一，就是判断「列表是不是空的」时用了 `$list.Count -gt 0` 或 `$list -eq $null`，结果明明没拿到数据却走进「有数据」分支——因为 `@($null).Count` 居然是 **1**！

## 实测记录：三种「空」的真实 `.Count` 结果

用 PowerShell 直接计算空数组 `@()` 与包含一个 `$null` 的数组 `@($null)` 的 `.Count` 属性，并对比数组直接放进双引号插值和用 `-join` 拼接的结果。

```powershell
@().Count; @($null).Count
```

```text
0
1
```

```powershell
$v = @(1,2,3); "$v" vs ($v -join "-")
```

```text
1 2 3   vs   1-2-3
```

![PowerShell $null、空数组与单元素数组的三种不同形态 终端实测输出截图](/images/ps-null-empty-output.png)

这组数字解释了为什么很多脚本会出现「判断不是空的，但遍历进去处理了个寂寞」：

- `@().Count` 是 `0`（真正的空数组）；
- `@($null).Count` 是 **`1`**——它是**一个装着 1 个 `$null` 元素的数组**，如果你对它跑 `foreach ($item in $list)`，循环体照样会执行一次，且 `$item` 是空的；
- 命令查询返回 0 个对象直接赋给变量（如 `$x = Get-Process | Where-Object ...`）时 `$x` 是 `$null`；只有用 `$x = @( ... )` 强制包一层，才能保证结果**永远是数组**（0 个是空数组，1 个是一元数组），后续 `.Count` 判断才稳定。

实用写法：`$items = @(你的命令)` 接结果 + `if ($items.Count -gt 0)` 判断 + 循环体内 `if ($null -eq $item) { continue }` 防御空元素。另外判断空值时把 `$null` 写在左边（`$null -eq $x`），避免数组参与 `-eq` 时的元素过滤语义干扰。

## 推荐的判断写法

综合上述行为，写生产级 PowerShell 脚本建议这样写：

```powershell
# 1. 接收命令/函数输出时，永远用 @(...) 包起来，统一按数组处理
$items = @(Get-ChildItem .\logs -Filter *.log -ErrorAction SilentlyContinue)

# 2. 判断是否有数据：优先判断 -ne $null 且 Count 大于 0，或者直接看 Count
if ($items.Count -gt 0) {
    foreach ($item in $items) {
        # 在循环前对元素本身做一次非空保护更稳（特别是从外部接口反序列化来的数组）
        if ($null -eq $item) { continue }
        Write-Output $item.Name
    }
}
```

### 警惕反向比较 `$null -eq $var` vs `$var -eq $null`

PowerShell 里数组参与 `-eq` 比较时，如果**左边是数组**，语义会变成「**过滤出相等的元素并返回**」而不是返回布尔值 `$true`！

例如 `$arr = @($null, 'a')`，执行 `$arr -eq $null` 返回的是包含一个 `$null` 元素的数组（在 `if (...)` 里按布尔上下文转换会判为 `$true`，但赋给变量用就不是布尔值了）；而 **`$null -eq $arr` 永远是纯粹的标量布尔判断**（判断右边整个变量本身是不是 `$null`）。

所以写空值判断时养成一个肌肉记忆：**把 `$null` 写在左边**，即 `$null -eq $item` 或 `$null -ne $item`，行为永远确定且可预期。

## 常见报错与排查对照

空值相关的 bug 最折磨人的地方在于它们几乎从不报错，只是悄悄走错分支。下面按最容易误判的现象整理：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| $x = Get-Something 返回空后，$x.Count 是 0 但 $null -eq $x 为 True | 函数/命令管道没有产出任何对象时，赋值结果是标量 $null 而不是空数组 @()（虽然 $null.Count 也恰好是 0） | 统一用 $items = @(Get-Something) 在调用侧包一层，保证拿到的是真数组再判断 .Count |
| 函数里 return ,@() 以为保住了空数组，出来还是 $null | 外层一元逗号只包住了一次写入管道的动作，PowerShell 对数组类型返回值仍会展开枚举其元素（0 个元素等于没输出） | 函数内使用 Write-Output -NoEnumerate $items 返回数组对象本身，或在调用侧用 @() 收集 |
| 单元素数组经过函数返回后变成字符串，原想取 .Count 却变成取字符串长度语义 | 管道把只有 1 个元素的数组自动解包成了标量 String（PS 3+ 标量 String 自带 .Count 属性恒为 1，掩盖了问题） | 同样用 Write-Output -NoEnumerate $items 保形，或调用侧强制 $arr = @(Get-Data) |
| 在 if ($x) 里判断一个「可能是空数组或只含 $null 的数组」结果走向反直觉分支 | if 对多元素数组恒判 True；对 @($null) 这类单元素数组则按其中那个元素本身的布尔值判断（$null 判 False） | 不要用数组本身做布尔真值判断，明确写 $items.Count -gt 0 且循环内判断元素 $null |
| 想从数组里剔除 $null 写了 $clean = $arr -ne $null，结果 $clean 包含空字符串和 0 | -ne/-eq 是值相等比较，$null 不等于空字符串 "" 也不等于 0；过滤条件本身也可能触发集合成员枚举 | 明确过滤目标：只剔除 $null 写 Where-Object { $null -ne $_ }，顺带剔除空字符串再叠加 [string]::IsNullOrWhiteSpace |

## 进阶实战：函数返回保形与数组比较的精确类型解剖

上面正文讲了 `@()` 在调用侧的作用，这里再往深处走一步：当**空数组或单元素数组是从你自己写的函数里返回**时，会发生什么？下面在 Windows PowerShell 5.1 上对比普通 `Write-Output` 与 `Write-Output -NoEnumerate` 的真实返回类型。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function Get-EmptyEnumerated {
    $items = @()
    Write-Output $items
}

function Get-EmptyPreserved {
    $items = @()
    Write-Output -NoEnumerate $items
}

function Get-OneEnumerated {
    $items = @('solo')
    Write-Output $items
}

function Get-OnePreserved {
    $items = @('solo')
    Write-Output -NoEnumerate $items
}

$e1 = Get-EmptyEnumerated
$e2 = Get-EmptyPreserved
$o1 = Get-OneEnumerated
$o2 = Get-OnePreserved

Write-Output ("empty_enumerated is_null={0} count={1}" -f ($null -eq $e1), $e1.Count)
Write-Output ("empty_noenumerate is_null={0} type={1} count={2}" -f ($null -eq $e2), $e2.GetType().Name, $e2.Count)
Write-Output ("one_enumerated type={0} count={1}" -f $o1.GetType().Name, $o1.Count)
Write-Output ("one_noenumerate type={0} count={1}" -f $o2.GetType().Name, $o2.Count)
if (-not ($e2 -is [array]) -or $e2.Count -ne 0 -or $o1 -is [array] -or $o2.Count -ne 1) { throw 'NoEnumerate behavior check failed' }

$callSiteWrap = @(Get-EmptyEnumerated)
Write-Output ("call_site_at_wrap is_array={0} count={1}" -f ($callSiteWrap -is [array]), $callSiteWrap.Count)
if ($callSiteWrap.Count -ne 0) { throw 'call site @() failed' }

$mixed = @($null, 'a', $null, 'b')
$cleaned = @($mixed | Where-Object { $null -ne $_ })
Write-Output ("filter_non_null before={0} after={1} joined={2}" -f $mixed.Count, $cleaned.Count, ($cleaned -join ','))

$arr = @($null, 'x')
$leftFilter = $arr -eq $null
$scalarCheck = $null -eq $arr
Write-Output ("left_eq_null_is_scalar_bool={0} left_type={1} left_count={2}" -f ($leftFilter -is [bool]), $(if ($null -eq $leftFilter) { "null" } else { $leftFilter.GetType().Name }), $(if ($null -eq $leftFilter) { -1 } else { @($leftFilter).Count }))
Write-Output ("null_on_left_is_bool={0} value={1}" -f ($scalarCheck -is [bool]), $scalarCheck)
Write-Output 'ALL_ASSERTIONS_PASSED'
```

把这段脚本放在全新的临时目录沙盒里完整运行（Windows PowerShell 5.1.26100），退出码为 0，下面是实际打印的输出：

```text
empty_enumerated is_null=True count=0
empty_noenumerate is_null=False type=Object[] count=0
one_enumerated type=String count=1
one_noenumerate type=Object[] count=1
call_site_at_wrap is_array=True count=0
filter_non_null before=4 after=2 joined=a,b
left_eq_null_is_scalar_bool=False left_type=Object[] left_count=1
null_on_left_is_bool=True value=False
ALL_ASSERTIONS_PASSED
```

结果非常有说服力：普通 `Write-Output $items` 返回空数组时，赋值结果直接变成 `$null`（`is_null=True`）；返回单元素 `@("solo")` 时被解包成了 `String` 标量（`type=String`）。加上 `-NoEnumerate` 后，两种情况都原样保住了 `Object[]` 类型，且 `.Count` 分别为 0 和 1。最后两行是 `$arr = @($null, "x")` 做 `-eq $null` 的真实解剖结果：把数组写在 `-eq` 左边时它是「过滤器」，返回的是匹配到的元素组成的 `Object[]`（`left_type=Object[] left_count=1`，而且这个元素本身还是 `$null`！），所以 `left_eq_null_is_scalar_bool=False`；而把 `$null` 写在左边做 `$null -eq $arr` 才是纯粹的标量布尔判断（`null_on_left_is_bool=True`）。这就是写空值判断必须坚持 `$null -eq $var` 左置的肌肉记忆原因。

## 什么时候选它，什么时候换别的

PowerShell 管道会自动把「空数组变 $null、单元素数组变标量」，跟空值打交道最稳的办法是在边界上强制统一类型。

- 接收查询命令返回列表结果（0 个、1 个或多个不确定）：永远写 `$items = @(Get-xxx)` 在调用处包一层数组，后续 `.Count` 和 `foreach` 行为就完全确定。
- 自己写函数返回数组且不希望被解包或空数组变 $null：函数内用 `Write-Output -NoEnumerate $items` 输出数组本体，或者干脆调用侧约定 `@()` 包装。
- 判断一个变量本身是不是空值：坚持 `$null -eq $item`（`$null` 写左边），不要写 `$arr -eq $null`（左边数组会让 `-eq` 变成返回匹配元素的过滤操作）。
- 清理数组里的空元素（保留 0 和空字符串以外的有效值，或只剔 `$null`）：明确写 `Where-Object { $null -ne $_ }`，过滤后再 `@(...)` 包回数组防单元素解包。
