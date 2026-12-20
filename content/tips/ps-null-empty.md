---
title: 'PowerShell $null、空数组与单元素数组的三种不同形态'
slug: ps-null-empty
summary: '$null、@() 和 @($null) 完全不同：@($null).Count 是 1 而不是 0！'
category: terminal-shell
tools: ['powershell']
toolVersion: 'PowerShell 5.1.26100 / 7.7.1'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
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
