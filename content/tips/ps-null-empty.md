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

## 三种「空」的真实对比

我们在 PowerShell 5.1 和 7.7.1 上实测了下面几段代码的输出：

```powershell
$nullArr = @()
$oneNull = @($null)

"1) @().Count = {0}, @(`$null).Count = {1}" -f $nullArr.Count, $oneNull.Count

# 模拟查询一个没有匹配结果的命令
$pipeOut = Get-Process | Where-Object { $_.Name -eq 'definitely-not-a-process-xyz' }
"2) empty pipeline var type={0}, .Count={1}" -f $(if ($null -eq $pipeOut) { 'null' } else { $pipeOut.GetType().Name }), $pipeOut.Count

# 强制包 @(...) 的情况
$singleProc = @(Get-Process -Id $PID)
"3) wrapped @(...) count for single item = {0}" -f $singleProc.Count
```

两个版本的真实输出完全一致：

```text
1) @().Count = 0, @($null).Count = 1
2) empty pipeline var type=null, .Count=0
3) wrapped @(...) count for single item = 1
```

逐一解释这三行结果，能避开 90% 的数组判断坑：

1. **`@()` 与 `@($null)` 不是一回事**：
   - `@()` 是真正的空数组，里面什么都没有，`.Count` 是 `0`；
   - `@($null)` 是**包含了一个元素的数组，只是这个元素恰好是 `$null`**！所以它 `.Count` 为 `1`，遍历时还会循环执行一次（循环体里 `$item` 是 `$null`）。很多新手写 `@($null)` 以为是在初始化空数组，实际上给自己埋了一颗「循环多跑一次、报错对象为空」的雷。
2. **命令无结果直接赋值给变量，得到的是 `$null` 而不是数组**：
   - `$pipeOut = Get-Process | Where-Object ...` 没匹配到任何进程时，`$pipeOut` 变量类型就是 `null`（`$null`）；
   - 但在 PS 3.0 之后，对纯标量 `$null` 访问 `.Count` 属性会返回 `0`（这是 PS 的便利属性包装），所以 `if ($pipeOut.Count -gt 0)` 恰好能挡住空结果；可一旦换成访问 `.Length` 或其他属性，`$null` 就会直接给你返回 `$null` 而不是 `0`。
3. **`@(...)` 子表达式保证结果是数组**：
   - 给赋值表达式套上 `@(...)` 后，即使命令只返回 1 个进程对象，`$singleProc` 依然是数组，`.Count` 稳定为 `1`；返回 0 个对象时它就是干净的 `@()`（空数组，`.Count` 为 `0`），而不是裸 `$null`。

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
