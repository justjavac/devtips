---
title: PowerShell Specialized 集合顺序、阈值与 null 实测
slug: ps-specialized-hybriddictionary-listdictionary-stringcollection
summary: HybridDictionary 超阈值后缩容不回切，StringCollection 内联接口会改变转换规则。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-12-31'
publishedAt: '2026-12-31'
tags:
- powershell
- dotnet
- collections
- specialized
---

在 Windows PowerShell 5.1 的非泛型集合体系里，System.Collections.Specialized 下的 ListDictionary、HybridDictionary 与 StringCollection 常被拿来替代哈希表或数组列表，本文在纯内存中实测它们的顺序、阈值、重载绑定与异常链行为。

三件套最容易被误解的地方是名字像容器、契约却各不相同。ListDictionary 保持插入顺序，删后重加移到末尾，默认区分键大小写但可用 IComparer 构造器改成不区分，值为 null 时 Contains 依然为真。HybridDictionary 的 Hybrid 指内部按数量在 ListDictionary 与 Hashtable 之间选存储实现；构造器的第二个布尔参数是是否忽略大小写，第一个整数参数是初始容量提示，两者常被误读成同一类配置。

本次用只读 NonPublic 反射读取私有实例字段 list 与 hashtable，确认了默认构造下第 1 到第 8 个元素底层是 ListDictionary，第 9 个元素起变成 Hashtable，且把元素删回 1 个也不会自动退回 ListDictionary，只有 Clear 清空后再次添加才重新建立 ListDictionary。键枚举顺序在超过阈值后也不再是插入顺序，而是哈希桶顺序，这一点对依赖遍历次序的配置脚本影响很大。

StringCollection 则是另一处反直觉集中地。直接调用 Add 传入整数时 PowerShell 重载绑定器会把整数转成字符串收下，而紧接着写内联接口转换调用接口的 Add 方法却抛出 InvalidCastException 内层链；把转换结果先存进变量再调用，又会回到具体类型方法而转换成功。null 值也有类似分裂：直接 Add 存进去的是空字符串，内联接口方式存进去的却是真正的空引用，查找时两套入口对 null 与空串的区分结果恰好相反，必须靠实测矩阵才能记准。

## 操作与核心参数

核心代码演示 ListDictionary 插入顺序与删后重加顺序，并用 NonPublic 字段反射打印 HybridDictionary 从 1 加到 10 再删回 1 个时的底层存储类型。

后半段对照 StringCollection 直接 Add 整数、内联 IList 接口 Add 整数及两种 null 写入后的元素状态，异常只输出 FullName 类型链。

```powershell
$ErrorActionPreference = 'Stop'
function Get-Chain([scriptblock]$Action) {
  try { $null = & $Action; return 'NO_ERR' } catch {
    $names = @(); $ex = $_.Exception
    while ($null -ne $ex) { $names += $ex.GetType().FullName; $ex = $ex.InnerException }
    return ($names -join '>')
  }
}
function Get-InnerName($obj) {
  $flags = [System.Reflection.BindingFlags]'Instance,NonPublic'
  $lst = $obj.GetType().GetField('list', $flags).GetValue($obj)
  $hst = $obj.GetType().GetField('hashtable', $flags).GetValue($obj)
  if ($null -ne $lst) { return 'ListDictionary' }
  if ($null -ne $hst) { return 'Hashtable' }
  return 'NONE'
}
$ld = [System.Collections.Specialized.ListDictionary]::new()
$ld.Add('b', 1); $ld.Add('a', 2); $ld.Add('c', 3)
$ord1 = @($ld.Keys) -join ','
$ld.Remove('a'); $ld.Add('a', 9)
$ord2 = @($ld.Keys) -join ','
$dupChain = Get-Chain { $ld.Add('b', 0) }
$types = @()
$hy = [System.Collections.Specialized.HybridDictionary]::new()
for ($i = 1; $i -le 10; $i++) { $hy.Add('k' + $i, $i); $types += (Get-InnerName $hy) }
for ($i = 10; $i -ge 2; $i--) { $hy.Remove('k' + $i) }
$afterShrink = Get-InnerName $hy
$sc = [System.Collections.Specialized.StringCollection]::new()
$null = $sc.Add(123)
$scIntChain = Get-Chain { $null = ([System.Collections.IList]$sc).Add(456) }
$scNull1 = [System.Collections.Specialized.StringCollection]::new()
$null = $scNull1.Add($null)
$scNull2 = [System.Collections.Specialized.StringCollection]::new()
$null = ([System.Collections.IList]$scNull2).Add($null)
$lines = @(
  ('ld_order_init: ' + $ord1 + ' readd: ' + $ord2),
  ('ld_dup_chain: ' + $dupChain),
  ('hy_1_to_10: ' + ($types -join ',')),
  ('hy_after_shrink_to_1: ' + $afterShrink),
  ('sc_add_int_item: ' + $sc.Item(0)),
  ('sc_ilist_add_int_chain: ' + $scIntChain),
  ('sc_null_add_is_empty: ' + [string]($scNull1.Item(0) -eq '')),
  ('sc_ilist_add_null_is_null: ' + [string]($null -eq $scNull2.Item(0)))
)
[Console]::Out.Write(($lines -join [char]10) + [char]10)
```

| 成员或构造方式 | 签名与分派路径 | PowerShell 5.1 实测边界 |
|---|---|---|
| ListDictionary 键索引器与 Contains | 按键读取或覆盖已有键，Contains 判断键是否存在 | 覆盖已有键不改变 Count，缺键读取返回空引用，值为空引用时 Contains 仍为真 |
| ListDictionary 的 IComparer 构造器 | 默认构造区分大小写，传入比较器构造器可改变键相等规则 | 传 CaseInsensitiveComparer 后大小写不同键冲突，查询键时忽略大小写 |
| HybridDictionary 构造器重载 | 提供空参、整数初始容量、布尔忽略大小写以及两者组合四种形式 | 整数容量达到 6 起步就用 Hashtable，布尔参数只控制大小写敏感性 |
| HybridDictionary 内部存储切换 | 默认构造前 8 项用 ListDictionary 线性存储，第 9 项起切到 Hashtable | 减少元素不会退回 ListDictionary，只有 Clear 后重新添加才重建线性表 |
| StringCollection 的 Add 与索引赋值 | 公开方法参数为 string，PowerShell 方法绑定器会把整数转成字符串 | 直接调 Add 或 PS 索引赋值都能收整数并转成字符串保存且返回索引 |
| StringCollection 的内联 IList 分派 | 把内联接口转换表达式直接调用方法或给索引赋值时走接口方法表 | Add 与非字符串查找抛带外层的 InvalidCastException，内联索引赋值抛裸类型 |
| StringCollection 的 CopyTo 与 RemoveAt | CopyTo 把字符串元素复制到目标数组指定偏移，RemoveAt 按位置删除 | 目标正偏移空间不足抛 ArgumentException，负偏移与越界删除抛越界异常 |

## 配置键表与字符串名单混用时的行为核对

写 PowerShell 自动化脚本处理配置清单时，常同时用到键值映射和字符串名单：比如保存组件到版本号的映射，再维护一份允许重复但按次序处理的模块名列表。若因为 ListDictionary 省内存、HybridDictionary 会自适应就直接替换 Hashtable 或泛型列表，容易忽略遍历顺序与 null 语义。先用内存脚本核对插入顺序、删后重加位置与大小写敏感性，能避免按索引取值时错位。

把集合传给 .NET 方法时参数绑定差异会显现：形参为 IList 或 IDictionary 接口时，内联类型转换直接调方法与先存变量再调方法，决定了走接口分派还是具体类型方法。对 StringCollection 两种写法对同一整数的接收结果相反，跨边界传参前要用目标调用形态先做实测。

反射诊断 HybridDictionary 底层状态时只读非公共字段的类型与引用，不修改字段值，也不把私有布局当成跨版本永恒契约。本文断言只用异常类型 FullName 拼接链与结构性布尔条件，不依赖本地化错误消息，因此在不同区域设置的机器上结论一致。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'

function Invoke-Check([scriptblock]$hcCheckAction) {
  try {
    $hcOut = & $hcCheckAction
    return ($hcOut -is [bool] -and $hcOut)
  } catch {
    return $false
  }
}

function Get-ExcChain([scriptblock]$hcAction) {
  try { $null = & $hcAction; return 'NO_ERR' } catch {
    $hcNames = @()
    $hcEx = $_.Exception
    while ($null -ne $hcEx) { $hcNames += $hcEx.GetType().FullName; $hcEx = $hcEx.InnerException }
    return ($hcNames -join '>')
  }
}

function Get-HybridInner([object]$hyObj) {
  $flags = [System.Reflection.BindingFlags]'Instance,NonPublic'
  $lst = $hyObj.GetType().GetField('list', $flags).GetValue($hyObj)
  $hst = $hyObj.GetType().GetField('hashtable', $flags).GetValue($hyObj)
  $ls = if ($null -eq $lst) { 'null' } else { $lst.GetType().Name }
  $hs = if ($null -eq $hst) { 'null' } else { $hst.GetType().Name }
  return ($ls + '|' + $hs)
}

$LD = [System.Collections.Specialized.ListDictionary]
$HY = [System.Collections.Specialized.HybridDictionary]
$SC = [System.Collections.Specialized.StringCollection]
$E_DUP = 'System.Management.Automation.MethodInvocationException>System.ArgumentException'
$E_NULL = 'System.Management.Automation.MethodInvocationException>System.ArgumentNullException'

$checks = @()

$checks += ,@('ld_insertion_order_and_readd', {
  $ld = $LD::new()
  $ld.Add('b', 'vb'); $ld.Add('a', 'va'); $ld.Add('c', 'vc')
  $k1 = @($ld.Keys) -join ','
  $ld.Remove('a')
  $ld.Add('a', 'va2')
  $k2 = @($ld.Keys) -join ','
  return ($k1 -eq 'b,a,c' -and $k2 -eq 'b,c,a' -and $ld.Count -eq 3 -and ($null -eq $ld['zz']) -and $ld.Contains('zz') -eq $false -and $ld.IsReadOnly -eq $false -and $ld.IsFixedSize -eq $false)
})

$checks += ,@('ld_overwrite_and_exception_chains', {
  $ld = $LD::new()
  $ld.Add('b', 'vb'); $ld.Add('a', 'va'); $ld.Add('c', 'vc')
  $ov = Get-ExcChain { $ld['b'] = 'newb' }
  $dup = Get-ExcChain { $ld.Add('b', 'x') }
  $nk = Get-ExcChain { $ld.Add($null, 'x') }
  $nc = Get-ExcChain { $ld.Contains($null) }
  $rmMiss = Get-ExcChain { $ld.Remove('absent') }
  return ($ov -eq 'NO_ERR' -and $ld['b'] -eq 'newb' -and $ld.Count -eq 3 -and $dup -eq $E_DUP -and $nk -eq $E_NULL -and $nc -eq $E_NULL -and $rmMiss -eq 'NO_ERR')
})

$checks += ,@('ld_custom_comparer_and_null_value', {
  $ldc = $LD::new([System.Collections.CaseInsensitiveComparer]::new())
  $ldc.Add('Key', 'v1')
  $dupC = Get-ExcChain { $ldc.Add('KEY', 'v2') }
  $ld = $LD::new()
  $ld.Add('nk', $null)
  $ld.Add('A', 1); $ld.Add('a', 2)
  return ($dupC -eq $E_DUP -and $ldc.Count -eq 1 -and $ldc['key'] -eq 'v1' -and ($null -eq $ld['nk']) -and $ld.Contains('nk') -and $ld.Contains('A') -and $ld.Contains('a') -and $ld.Count -eq 3)
})

$checks += ,@('hy_threshold_upgrade_1_to_12', {
  $parts = @()
  $okInner = $true
  for ($i = 1; $i -le 12; $i++) {
    $h = $HY::new()
    for ($j = 1; $j -le $i; $j++) { $h.Add('k' + $j, $j) }
    $inner = Get-HybridInner $h
    $active = if ($i -le 8) { 'ListDictionary' } else { 'Hashtable' }
    $expInner = if ($i -le 8) { 'ListDictionary|null' } else { 'null|Hashtable' }
    if ($inner -ne $expInner) { $okInner = $false }
    $parts += ([string]$i + ':' + $active)
  }
  $expected = '1:ListDictionary 2:ListDictionary 3:ListDictionary 4:ListDictionary 5:ListDictionary 6:ListDictionary 7:ListDictionary 8:ListDictionary 9:Hashtable 10:Hashtable 11:Hashtable 12:Hashtable'
  return ($okInner -and ($parts -join ' ') -eq $expected)
})

$checks += ,@('hy_case_sensitivity_and_ctors', {
  $hDef = $HY::new()
  $hDef.Add('Key', 'v1')
  $cDef = Get-ExcChain { $hDef.Add('KEY', 'v2') }
  $hCi = $HY::new(4, $true)
  $hCi.Add('Key', 'v1')
  $cCi = Get-ExcChain { $hCi.Add('KEY', 'v2') }
  $hBoolCtor = $HY::new($true)
  $hBoolCtor.Add('Key', 'a')
  $cBool = Get-ExcChain { $hBoolCtor.Add('KEY', 'b') }
  $hCs2 = $HY::new(4, $false)
  $hCs2.Add('Key', 'a'); $hCs2.Add('KEY', 'b')
  $cNullKey = Get-ExcChain { $hCi.Add($null, 'n') }
  return ($cDef -eq 'NO_ERR' -and $hDef.Count -eq 2 -and $hDef.Contains('key') -eq $false -and $cCi -eq $E_DUP -and $hCi.Count -eq 1 -and $hCi['key'] -eq 'v1' -and $cBool -eq $E_DUP -and $hCs2.Count -eq 2 -and $cNullKey -eq $E_NULL)
})

$checks += ,@('sc_duplicates_and_case_sensitivity', {
  $sc = $SC::new()
  $i0 = $sc.Add('alpha')
  $sc.AddRange([string[]]@('beta', 'gamma'))
  $i3 = $sc.Add('alpha')
  $cntB = $sc.Count
  $idxB = $sc.IndexOf('alpha')
  $sc.Remove('alpha')
  $cntA = $sc.Count
  return ($i0 -is [int] -and $i0 -eq 0 -and $i3 -eq 3 -and $cntB -eq 4 -and $idxB -eq 0 -and $cntA -eq 3 -and $sc.Item(2) -eq 'alpha' -and $sc.IndexOf('alpha') -eq 2 -and $sc.Contains('ALPHA') -eq $false -and $sc.IndexOf('zz') -eq -1 -and $sc.IsReadOnly -eq $false -and $sc.IsFixedSize -eq $false)
})

$checks += ,@('sc_int_param_vs_ilist_dispatch', {
  $sA = $SC::new()
  $cAddInt = Get-ExcChain { $script:retA = $sA.Add(123) }
  $sB = $SC::new()
  $cIListInt = Get-ExcChain { $null = ([System.Collections.IList]$sB).Add(456) }
  $sC = $SC::new()
  $null = $sC.Add('orig')
  $cPsIdx = Get-ExcChain { $sC[0] = 777 }
  $sD = $SC::new()
  $null = $sD.Add('orig')
  $cIListSet = Get-ExcChain { ([System.Collections.IList]$sD)[0] = 888 }
  $type0 = $sA.Item(0).GetType().FullName
  return ($cAddInt -eq 'NO_ERR' -and $script:retA -eq 0 -and $sA.Count -eq 1 -and $type0 -eq 'System.String' -and $sA.Item(0) -eq '123' -and $cIListInt -eq 'System.Management.Automation.MethodInvocationException>System.InvalidCastException' -and $sB.Count -eq 0 -and $cPsIdx -eq 'NO_ERR' -and $sC.Item(0) -eq '777' -and $cIListSet -eq 'System.InvalidCastException' -and $sD.Item(0) -eq 'orig')
})

$checks += ,@('sc_null_paths_divergence', {
  $s1 = $SC::new()
  $c1 = Get-ExcChain { $null = $s1.Add($null) }
  $s2 = $SC::new()
  $c2 = Get-ExcChain { $s2.Insert(0, $null) }
  $s3 = $SC::new()
  $c3 = Get-ExcChain { $null = ([System.Collections.IList]$s3).Add($null) }
  $s4 = $SC::new()
  $null = $s4.Add('x')
  $c4 = Get-ExcChain { ([System.Collections.IList]$s4)[0] = $null }
  $seenNullInForeach = $false
  foreach ($x in $s3) { if ($null -eq $x) { $seenNullInForeach = $true } }
  $it1 = $s1.Item(0)
  $it2 = $s2.Item(0)
  $it3 = $s3.Item(0)
  return ($c1 -eq 'NO_ERR' -and $c2 -eq 'NO_ERR' -and $c3 -eq 'NO_ERR' -and $c4 -eq 'NO_ERR' -and ($null -ne $it1) -and ($it1 -eq '') -and ($null -ne $it2) -and ($it2 -eq '') -and ($null -eq $it3) -and $seenNullInForeach -and $s3.IndexOf('') -eq -1 -and $s3.IndexOf($null) -eq -1 -and ($null -eq $s4.Item(0)))
})

$checks += ,@('sc_copyto_and_bounds_chains', {
  $sc = $SC::new()
  $null = $sc.Add('b1'); $null = $sc.Add('b2'); $null = $sc.Add('b3')
  $dest = New-Object string[] 6
  $okCopy = Get-ExcChain { $sc.CopyTo($dest, 2) }
  $badCopy = Get-ExcChain { $sc.CopyTo((New-Object string[] 4), 2) }
  $negCopy = Get-ExcChain { $sc.CopyTo((New-Object string[] 6), -1) }
  $badRm = Get-ExcChain { $sc.RemoveAt(99) }
  $objArr = New-Object object[] 5
  $okICollCopy = Get-ExcChain { ([System.Collections.ICollection]$sc).CopyTo($objArr, 1) }
  return ($okCopy -eq 'NO_ERR' -and $dest[2] -eq 'b1' -and $dest[3] -eq 'b2' -and $dest[4] -eq 'b3' -and ($null -eq $dest[0]) -and ($null -eq $dest[5]) -and $badCopy -eq 'System.Management.Automation.MethodInvocationException>System.ArgumentException' -and $negCopy -eq 'System.Management.Automation.MethodInvocationException>System.ArgumentOutOfRangeException' -and $badRm -eq 'System.Management.Automation.MethodInvocationException>System.ArgumentOutOfRangeException' -and $okICollCopy -eq 'NO_ERR' -and $objArr[1] -eq 'b1')
})

$checks += ,@('collections_sync_flags_and_unicode_keys', {
  $ld = $LD::new(); $hy = $HY::new(); $sc = $SC::new()
  $allFlags = ($ld.IsSynchronized -eq $false -and $hy.IsSynchronized -eq $false -and $sc.IsSynchronized -eq $false -and $ld.IsReadOnly -eq $false -and $hy.IsReadOnly -eq $false -and $sc.IsReadOnly -eq $false -and $ld.IsFixedSize -eq $false -and $hy.IsFixedSize -eq $false -and $sc.IsFixedSize -eq $false)
  $syncRoots = ([object]::ReferenceEquals($ld.SyncRoot, $ld) -eq $false -and [object]::ReferenceEquals($hy.SyncRoot, $hy) -eq $true -and [object]::ReferenceEquals($sc.SyncRoot, $sc) -eq $false -and [object]::ReferenceEquals($ld.SyncRoot, $ld.SyncRoot) -and [object]::ReferenceEquals($hy.SyncRoot, $hy.SyncRoot) -and [object]::ReferenceEquals($sc.SyncRoot, $sc.SyncRoot))
  $keyZh = [string][char]0x4E2D
  $ld[$keyZh] = 'map'
  $hy[$keyZh] = 'hash'
  $null = $sc.Add(([string][char]0x00E9))
  $isIdict = ($ld -is [System.Collections.IDictionary]) -and ($hy -is [System.Collections.IDictionary]) -and ($sc -is [System.Collections.IList])
  return ($allFlags -and $syncRoots -and $ld[$keyZh] -eq 'map' -and $hy[$keyZh] -eq 'hash' -and $sc.IndexOf(([string][char]0x00E9)) -eq 0 -and $isIdict)
})

$failed = @()
foreach ($entry in $checks) {
  $name = $entry[0]
  $fn = $entry[1]
  $ok = Invoke-Check $fn
  if (-not $ok) { $failed += $name }
}
if ($failed.Count -gt 0) {
  throw ('CHECKS_FAILED: ' + ($failed -join ','))
}
if ($checks.Count -ne 10) {
  throw 'CHECK_COUNT_NOT_10'
}
foreach ($entry in $checks) {
  Write-Output ($entry[0] + '=true')
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
ld_insertion_order_and_readd=true
ld_overwrite_and_exception_chains=true
ld_custom_comparer_and_null_value=true
hy_threshold_upgrade_1_to_12=true
hy_case_sensitivity_and_ctors=true
sc_duplicates_and_case_sensitivity=true
sc_int_param_vs_ilist_dispatch=true
sc_null_paths_divergence=true
sc_copyto_and_bounds_chains=true
collections_sync_flags_and_unicode_keys=true
```

![PowerShell Specialized 集合顺序、阈值与 null 实测 终端实测输出截图](/images/ps-specialized-hybriddictionary-listdictionary-stringcollection-output.png)

basic 前三条断言聚焦 ListDictionary 的键值语义。`ld_insertion_order_and_readd=true` 确认依次加入 b、a、c 后 Keys 顺序拼接正好是 b,a,c，把 a 删除再重新 Add 后顺序变成 b,c,a 且 Count 仍为 3，说明删后重加会排到末尾而不是回到原位；缺键索引读取返回空引用、Contains 返回 False，IsReadOnly 与 IsFixedSize 都为 False。`ld_overwrite_and_exception_chains=true` 验证用索引器给已有键 b 赋新值成功且 Count 不变，而重复 Add 同名键的异常类型 FullName 链精确是 MethodInvocationException 外接 ArgumentException（脚本内用完整命名空间比较，下文同理），Add 传入空键与 Contains 传空键的内层都是 ArgumentNullException，Remove 不存在的键不抛错。`ld_custom_comparer_and_null_value=true` 补充两点：默认构造区分大小写，所以同一字典里同时放入大写 A 与小写 a 后 Count 为 3 且不冲突；而传入 CaseInsensitiveComparer 构造出的实例对 Key 与 KEY 的重复添加抛出同样的 ArgumentException 内层链，按小写 key 仍能读到原值 v1；另外把键 nk 的值设为 null 后索引读回确实是空引用，但 Contains 该键仍返回 True，说明 Contains 查的是键存在性而不是值非空。脚本内用 Exception 的 FullName 沿 InnerException 串成链比较，完全避开了随界面语言变化的本地化 Message 文本。

HybridDictionary 的两条断言 `hy_threshold_upgrade_1_to_12=true` 与 `hy_case_sensitivity_and_ctors=true` 揭示了它的内部切换与构造语义。第一条用只读 BindingFlags 的 Instance 加 NonPublic 反射取出类型上名为 list 与 hashtable 的两个私有实例字段，对每个元素数 n 从 1 到 12 新建实例逐个添加后读取字段引用：n 为 1 到 8 时 list 字段非空且类型名是 ListDictionary、hashtable 字段为空，n 为 9 到 12 时 list 字段变为空而 hashtable 字段持有 Hashtable 实例，拼出的 12 段计数类型标签与预期序列逐字相等。注意每个 n 都新建了独立实例，避免前一个实例升级后残留影响下一个测量点，这证明的是干净递增路径上的升级边界恰好卡在 8 与 9 之间。第二条测试大小写与重载：默认空参构造加入 Key 后再 Add 大写 KEY 成功且 Count 为 2，Contains 小写 key 为 False，即默认是区分大小写的；传两个参数 4 和 true 的构造器与只传单个布尔 true 的构造器都产生忽略大小写的实例，加入 Key 后重复 Add KEY 抛出 ArgumentException 内层链且 Count 保持 1、按小写 key 索引读到 v1；而传 4 和 false 则保持区分大小写，两个键都收下后 Count 为 2。最后一个布尔参数的含义是忽略大小写而不是区分大小写，方向记反会配出完全相反的字典。

StringCollection 的重复值与重载分派由 `sc_duplicates_and_case_sensitivity=true` 和 `sc_int_param_vs_ilist_dispatch=true` 验证。前者先调 Add 加 alpha 返回 System.Int32 类型的索引 0，AddRange 加入 beta、gamma 后再 Add 一个 alpha 返回索引 3、Count 为 4，IndexOf alpha 为首个匹配下标 0；Remove alpha 一次后 Count 变 3，剩下的第二个 alpha 落在下标 2，说明 Remove 只删首个匹配项而非清空同名元素，且 Contains 大写 ALPHA 为 False、IndexOf 不存在的串为 -1，整体区分大小写。后者揭示绑定差异：空实例直接写 `$sc.Add(123)` 由方法绑定器把整数转成字符串 123，返回索引 0、元素类型为 System.String、值为 123；另一个空实例写内联转换 `([System.Collections.IList]$sc).Add(456)` 直接走接口非泛型路径，抛 MethodInvocationException 外接 InvalidCastException 链且 Count 仍为 0。索引用法也不同：PS 索引语法把第 0 项设为 777 会转成字符串 777，但内联接口转换后给第 0 项赋 888 抛出的链只有单层 InvalidCastException、没有外层 MethodInvocationException，原字符串未变。可见在 PS 5.1 中方法调用异常常被包成 MethodInvocationException，而索引器赋值路径会直接暴露底层异常，写断言时不能假设外层包装一致。

最后三条断言 `sc_null_paths_divergence=true`、`sc_copyto_and_bounds_chains=true` 与 `collections_sync_flags_and_unicode_keys=true` 把空值、拷贝与通用属性补齐。空值四条路径实测为：公开 Add 传 null 存进的是空字符串而非空引用（与空引用比较为 False、与空串比较为 True）；Insert 第 0 位插 null 同样得到空串；内联接口 Add 传 null 存进真正的空引用，foreach 能遍历到空引用，此时用字符串参数的 IndexOf 查空串或 null 都返回 -1；先 Add 普通串再用内联接口索引赋值写回 null，原位置同样变为空引用。拷贝越界断言确认 3 项元素 CopyTo 到长度 6 数组偏移 2 时落在下标 2、3、4，下标 0 与 5 保持空引用；3 项往长度 4 数组偏移 2 复制（需要下标 4）抛 ArgumentException 内层链；负偏移 -1 与 RemoveAt 99 越界都抛 ArgumentOutOfRangeException 内层链，说明正偏移空间不足与负索引的内层异常类型不同；经 ICollection 接口向 object 数组偏移 1 复制也成功。最后一条确认三者的 IsReadOnly、IsFixedSize、IsSynchronized 均为 False；ListDictionary 与 StringCollection 的 SyncRoot 与自身引用比较为 False 但多次读取同一引用，而 HybridDictionary 的 SyncRoot 与自身引用相等。用 `[char]0x4E2D` 与 `[char]0x00E9` 构造的字符作键或元素均能正常存取查询，脚本源码本身保持纯 ASCII。

## 常见报错与排查对照

在 PowerShell 5.1 中把 .NET 非泛型专用集合接入函数参数、配置映射或批量列表处理时，最常见的问题并非 API 不存在，而是重载绑定、内联接口分派和空值表示差异，下面按现象、原因与处理办法给出对照。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| Add 重复键抛 MethodInvocationException 链 | ListDictionary 或 HybridDictionary 键已存在（含忽略大小写时等价键）仍调 Add | 改用索引器赋值覆盖，或先用 Contains 判断键是否存在再决定新增 |
| Add 空键或 Contains 空键内层为参数空异常 | 字典类集合不接受空引用作为键，触发 ArgumentNullException | 为键提供非空字符串或对象，并在写入前显式校验键值不为空 |
| 用空索引读字典触发 RuntimeException | 在 PowerShell 里直接写 `$ld[$null]` 被解释器的空索引检查提前拦截 | 避免以空引用作索引表达式，改用 Contains 校验非空键后再访问 |
| 内联 IList Add 整数抛 InvalidCastException | 内联接口转换走非泛型接口 Add 路径，要求元素可转为字符串 | 传字符串字面量，或改用直接方法调用让 PowerShell 完成字符串转换 |
| StringCollection 的 null 查找结果对不上 | 公开 Add 存空串而内联接口 Add 存真空引用，字符串参数又会把 null 转成空串 | 统一通过同一种入口读写，必要时用索引元素与空引用显式比较核验 |
| CopyTo 正偏移空间不足抛参数异常 | 偏移加元素个数超过目标数组长度的正整数位置导致复制范围越界 | 预先把目标数组容量放大到偏移加 Count 以上，或调整偏移位置 |
| HybridDictionary 遍历顺序与预期不一致 | 元素达到第 9 个后底层切为 Hashtable，键枚举按哈希桶顺序返回 | 不要依赖其枚举顺序，需要固定顺序时改用 ListDictionary 或显式排序 |

## 反射追踪缩容回退、接口矩阵与异常目录

进阶脚本围绕三个深层问题展开：HybridDictionary 跨越阈值后删减元素是否回切、键遍历顺序如何变化，以及 StringCollection 在内联接口与变量引用两种调用形态下的分派差异。

所有反射操作保持只读，只读取 list 与 hashtable 字段引用判断当前存储形态，并用统一的异常类型链目录核对八种典型错误路径，保证结果可跨环境复核。

```powershell
$ErrorActionPreference = 'Stop'

function Invoke-Check([scriptblock]$hcCheckAction) {
  try {
    $hcOut = & $hcCheckAction
    return ($hcOut -is [bool] -and $hcOut)
  } catch {
    return $false
  }
}

function Get-ExcChain([scriptblock]$hcAction) {
  try { $null = & $hcAction; return 'NO_ERR' } catch {
    $hcNames = @()
    $hcEx = $_.Exception
    while ($null -ne $hcEx) { $hcNames += $hcEx.GetType().FullName; $hcEx = $hcEx.InnerException }
    return ($hcNames -join '>')
  }
}

function Get-HybridInner([object]$hyObj) {
  $flags = [System.Reflection.BindingFlags]'Instance,NonPublic'
  $lst = $hyObj.GetType().GetField('list', $flags).GetValue($hyObj)
  $hst = $hyObj.GetType().GetField('hashtable', $flags).GetValue($hyObj)
  $ls = if ($null -eq $lst) { 'null' } else { $lst.GetType().Name }
  $hs = if ($null -eq $hst) { 'null' } else { $hst.GetType().Name }
  return ($ls + '|' + $hs)
}

$LD = [System.Collections.Specialized.ListDictionary]
$HY = [System.Collections.Specialized.HybridDictionary]
$SC = [System.Collections.Specialized.StringCollection]
$E_DUP = 'System.Management.Automation.MethodInvocationException>System.ArgumentException'

$checks = @()

$checks += ,@('adv_hy_shrink_only_clear_reverts', {
  foreach ($ci in @($false, $true)) {
    $hy = $HY::new(4, $ci)
    for ($i = 1; $i -le 12; $i++) { $hy.Add('k' + $i, $i) }
    if ((Get-HybridInner $hy) -ne 'null|Hashtable') { return $false }
    for ($i = 12; $i -ge 2; $i--) {
      $hy.Remove('k' + $i)
      if ((Get-HybridInner $hy) -ne 'null|Hashtable' -or $hy.Count -ne ($i - 1)) { return $false }
    }
    $hy.Remove('no_such_key')
    if ($hy.Count -ne 1 -or (Get-HybridInner $hy) -ne 'null|Hashtable') { return $false }
    $hy.Clear()
    if ($hy.Count -ne 0 -or (Get-HybridInner $hy) -ne 'null|null') { return $false }
    $hy.Add('One', 100)
    if ((Get-HybridInner $hy) -ne 'ListDictionary|null' -or $hy.Count -ne 1) { return $false }
    if ($ci -and $hy['one'] -ne 100) { return $false }
  }
  return $true
})

$checks += ,@('adv_hy_key_order_after_switch', {
  $hy = $HY::new()
  $ins = @()
  for ($i = 1; $i -le 8; $i++) { $key = 'key{0:d2}' -f $i; $hy.Add($key, $i); $ins += $key }
  $ord8 = (@($hy.Keys) -join ',')
  $hy2 = $HY::new()
  for ($i = 1; $i -le 12; $i++) { $key2 = 'key{0:d2}' -f $i; $hy2.Add($key2, $i) }
  $hy3 = $HY::new()
  for ($i = 1; $i -le 12; $i++) { $key3 = 'key{0:d2}' -f $i; $hy3.Add($key3, $i) }
  $ord12a = (@($hy2.Keys) -join ',')
  $ord12b = (@($hy3.Keys) -join ',')
  $sorted1 = ((@($hy2.Keys) | Sort-Object) -join ',')
  $sorted2 = ((1..12 | ForEach-Object { 'key{0:d2}' -f $_ }) -join ',')
  $insertedOrder = $sorted2
  return ($ord8 -eq ($ins -join ',') -and $ord12a -ne $insertedOrder -and $ord12a -eq $ord12b -and $sorted1 -eq $sorted2 -and $hy2.Count -eq 12)
})

$checks += ,@('adv_hy_boundary_churn_and_initial_capacity', {
  $h8 = $HY::new()
  $st = @((Get-HybridInner $h8))
  for ($i = 1; $i -le 8; $i++) { $h8.Add('k' + $i, $i); $st += (Get-HybridInner $h8) }
  $h8.Add('k9', 9); $st += (Get-HybridInner $h8)
  $h8.Remove('k9'); $st += (Get-HybridInner $h8)
  $allList8 = ($st[0] -eq 'null|null' -and (($st[1..8] | Where-Object { $_ -ne 'ListDictionary|null' }).Count -eq 0))
  $at9 = $st[9] -eq 'null|Hashtable' -and $st[10] -eq 'null|Hashtable'
  $h8['k1'] = 'changed'
  $dupAt8 = Get-ExcChain { $h8.Add('k1', 'dup') }
  $c6 = $HY::new(6)
  $c5 = $HY::new(5)
  $c5.Add('only', 1)
  $ctor6Init = (Get-HybridInner $c6) -eq 'null|Hashtable' -and $c6.Count -eq 0
  $ctor5Init = (Get-HybridInner $c5) -eq 'ListDictionary|null'
  return ($allList8 -and $at9 -and $h8.Count -eq 8 -and $h8['k1'] -eq 'changed' -and $dupAt8 -eq $E_DUP -and $ctor6Init -and $ctor5Init)
})

$checks += ,@('adv_unified_idictionary_views', {
  foreach ($obj in @($LD::new(), $HY::new())) {
    $id = [System.Collections.IDictionary]$obj
    $ic = [System.Collections.ICollection]$obj
    $id.Add('b', 2); $id.Add('a', 1)
    if ($id.Count -ne 2 -or $id['b'] -ne 2 -or ($null -ne $id['zz']) -or -not $id.Contains('b')) { return $false }
    $id['a'] = 99
    $dup = Get-ExcChain { $id.Add('a', 5) }
    if ($id['a'] -ne 99 -or $id.Count -ne 2 -or $dup -eq 'NO_ERR') { return $false }
    $id.Remove('b')
    if ($id.Count -ne 1 -or $id.Contains('b')) { return $false }
    $id.Add('b', 7)
    $arr = New-Object System.Collections.DictionaryEntry[] 4
    $ic.CopyTo($arr, 1)
    $keysInArr = @($arr[1].Key, $arr[2].Key) -join ','
    if ($keysInArr -ne 'a,b' -or ($null -ne $arr[0].Key)) { return $false }
    $vals = @($id.Values) -join ','
    if ($vals -ne '99,7' -or $id.Keys.Count -ne 2) { return $false }
  }
  return $true
})

$checks += ,@('adv_listdictionary_ctors_and_null_index', {
  $ctors = [System.Collections.Specialized.ListDictionary].GetConstructors()
  $sig = (@($ctors | ForEach-Object { ($_.GetParameters() | ForEach-Object { $_.ParameterType.Name }) -join ',' }) | Sort-Object) -join ';'
  $ld = $LD::new()
  $ld.Add('k', 'v')
  $nullIdxChain = Get-ExcChain { $script:ldNullIdxVal = $ld[$null] }
  $nullIdictGetChain = Get-ExcChain { $script:ldNullIdictVal = ([System.Collections.IDictionary]$ld)[$null] }
  $ldc = $LD::new([System.Collections.CaseInsensitiveComparer]::new())
  $ldc.Add('Alpha', 1)
  $ldcAddLower = Get-ExcChain { $ldc.Add('alpha', 2) }
  return ($ctors.Count -eq 2 -and $sig -eq ';IComparer' -and $nullIdxChain -eq 'System.Management.Automation.RuntimeException' -and $nullIdictGetChain -eq 'System.Management.Automation.RuntimeException' -and $ldcAddLower -eq $E_DUP -and $ldc['ALPHA'] -eq 1)
})

$checks += ,@('adv_sc_inline_cast_vs_var_dispatch', {
  $sA = $SC::new()
  $cInlineAdd = Get-ExcChain { $null = ([System.Collections.IList]$sA).Add(123) }
  $sB = $SC::new(); $null = $sB.Add('alpha')
  $ilVar = [System.Collections.IList]$sB
  $sameRef = [object]::ReferenceEquals($ilVar, $sB)
  $cVarAdd = Get-ExcChain { $script:varRetIdx = $ilVar.Add(123) }
  $varHasInt = $ilVar.Contains(123)
  $cInlineHasInt = Get-ExcChain { $script:inlineHasInt = ([System.Collections.IList]$sB).Contains(123) }
  $cInlineSet = Get-ExcChain { ([System.Collections.IList]$sB)[0] = 888 }
  $cVarSet = Get-ExcChain { $ilVar[0] = 888 }
  $ilTyped = [System.Collections.IList]$sB
  $cTypedVarAdd = Get-ExcChain { $null = $ilTyped.Add(777) }
  return ($cInlineAdd -eq 'System.Management.Automation.MethodInvocationException>System.InvalidCastException' -and $sA.Count -eq 0 -and $sameRef -and $ilVar.GetType().FullName -eq 'System.Collections.Specialized.StringCollection' -and $cVarAdd -eq 'NO_ERR' -and $script:varRetIdx -eq 1 -and $sB.Item(1) -eq '123' -and $varHasInt -eq $true -and $cInlineHasInt -eq 'System.Management.Automation.MethodInvocationException>System.InvalidCastException' -and $cInlineSet -eq 'System.InvalidCastException' -and $cVarSet -eq 'NO_ERR' -and $sB.Item(0) -eq '888' -and $cTypedVarAdd -eq 'NO_ERR' -and $sB.Count -eq 3)
})

$checks += ,@('adv_sc_enumerator_reset_and_clear', {
  $sc = $SC::new()
  $null = $sc.Add('one'); $null = $sc.Add('two'); $null = $sc.Add('one')
  $en = $sc.GetEnumerator()
  $beforeMove = $en.Current
  $null = $en.MoveNext()
  $c1 = $en.Current
  $t1 = $en.Current.GetType().FullName
  $null = $en.MoveNext()
  $null = $en.MoveNext()
  $c3 = $en.Current
  $afterEnd = $en.MoveNext()
  $null = $en.Reset()
  $null = $en.MoveNext()
  $afterReset = $en.Current
  $itemIdxEq = ($sc[1] -eq $sc.Item(1))
  $sc.Clear()
  $enAfterClear = $sc.GetEnumerator().MoveNext()
  return ($null -eq $beforeMove -and $c1 -eq 'one' -and $t1 -eq 'System.String' -and $c3 -eq 'one' -and $afterEnd -eq $false -and $afterReset -eq 'one' -and $itemIdxEq -and $sc.Count -eq 0 -and $enAfterClear -eq $false -and $sc.Contains('one') -eq $false)
})

$checks += ,@('adv_ld_manual_enumerator_and_ps_unroll', {
  $ld = $LD::new()
  $ld.Add('k1', 'v1'); $ld.Add('k2', $null)
  $en = $ld.GetEnumerator()
  $null = $en.MoveNext()
  $e1 = $en.Current
  $null = $en.MoveNext()
  $e2 = $en.Current
  $endFlag = $en.MoveNext()
  $null = $en.Reset()
  $null = $en.MoveNext()
  $afterResetKey = $en.Current.Key
  $entryOk = ($e1 -is [System.Collections.DictionaryEntry]) -and ($e1.Key -eq 'k1') -and ($e1.Value -eq 'v1') -and ($e2.Key -eq 'k2') -and ($null -eq $e2.Value) -and ($endFlag -eq $false) -and ($afterResetKey -eq 'k1')
  $feKeys = @()
  foreach ($k in $ld.Keys) { $feKeys += [string]$k }
  $vals = @()
  foreach ($v in $ld.Values) { if ($null -eq $v) { $vals += 'NULL' } else { $vals += [string]$v } }
  $arrLd = @($ld)
  $foreachCount = 0
  foreach ($item in $ld) { $foreachCount++; $itemIsSelf = [object]::ReferenceEquals($item, $ld) }
  return ($entryOk -and ($feKeys -join ',') -eq 'k1,k2' -and ($vals -join ',') -eq 'v1,NULL' -and $arrLd.Count -eq 1 -and $foreachCount -eq 1 -and $itemIsSelf)
})

$checks += ,@('adv_exception_chain_catalog', {
  $expected = @(
    'System.Management.Automation.MethodInvocationException>System.ArgumentException',
    'System.Management.Automation.MethodInvocationException>System.ArgumentNullException',
    'System.Management.Automation.MethodInvocationException>System.InvalidCastException',
    'System.InvalidCastException',
    'System.Management.Automation.MethodInvocationException>System.ArgumentOutOfRangeException',
    'System.Management.Automation.RuntimeException',
    'NO_ERR',
    'System.Management.Automation.MethodInvocationException>System.ArgumentException'
  )
  $ld = $LD::new(); $ld.Add('x', 1)
  $hyCi = $HY::new(4, $true); $hyCi.Add('K', 1)
  $sc = $SC::new(); $null = $sc.Add('s')
  $got = @(
    (Get-ExcChain { $ld.Add('x', 2) }),
    (Get-ExcChain { $ld.Add($null, 2) }),
    (Get-ExcChain { $null = ([System.Collections.IList]$sc).Add(5) }),
    (Get-ExcChain { ([System.Collections.IList]$sc)[0] = 5 }),
    (Get-ExcChain { $sc.RemoveAt(50) }),
    (Get-ExcChain { $script:ldNil = $ld[$null] }),
    (Get-ExcChain { $ld.Remove('missing_key') }),
    (Get-ExcChain { $hyCi.Add('k', 2) })
  )
  return (($got -join '|') -eq ($expected -join '|'))
})

$checks += ,@('adv_null_value_vs_missing_key_semantics', {
  $ld = $LD::new(); $ld.Add('nk', $null)
  $hy = $HY::new(); $hy.Add('nk', $null)
  $hyNullDup = Get-ExcChain { $hy.Add('nk', 'other') }
  $ldRmMiss = Get-ExcChain { $ld.Remove('nope') }
  $scViaNull = $SC::new()
  $null = ([System.Collections.IList]$scViaNull).Add($null)
  $mContainsNull = $scViaNull.Contains($null)
  $mIndexOfNull = $scViaNull.IndexOf($null)
  $iContainsNull = ([System.Collections.IList]$scViaNull).Contains($null)
  $iIndexOfNull = ([System.Collections.IList]$scViaNull).IndexOf($null)
  $iContainsEmpty = ([System.Collections.IList]$scViaNull).Contains('')
  $scEmpty = $SC::new(); $null = $scEmpty.Add($null)
  $ieContainsNull = ([System.Collections.IList]$scEmpty).Contains($null)
  $mEmptyContainsNull = $scEmpty.Contains($null)
  return ($ld.Contains('nk') -and ($null -eq $ld['nk']) -and $ld.Count -eq 1 -and $hy.Contains('nk') -and ($null -eq $hy['nk']) -and $hyNullDup -eq $E_DUP -and $ldRmMiss -eq 'NO_ERR' -and $scViaNull.Count -eq 1 -and ($null -eq $scViaNull.Item(0)) -and ($mContainsNull -eq $false) -and $mIndexOfNull -eq -1 -and ($iContainsNull -eq $true) -and $iIndexOfNull -eq 0 -and ($iContainsEmpty -eq $false) -and ($ieContainsNull -eq $false) -and ($mEmptyContainsNull -eq $true))
})

$failed = @()
foreach ($entry in $checks) {
  $name = $entry[0]
  $fn = $entry[1]
  $ok = Invoke-Check $fn
  if (-not $ok) { $failed += $name }
}
if ($failed.Count -gt 0) {
  throw ('CHECKS_FAILED: ' + ($failed -join ','))
}
if ($checks.Count -ne 10) {
  throw 'CHECK_COUNT_NOT_10'
}
foreach ($entry in $checks) {
  Write-Output ($entry[0] + '=true')
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_hy_shrink_only_clear_reverts=true
adv_hy_key_order_after_switch=true
adv_hy_boundary_churn_and_initial_capacity=true
adv_unified_idictionary_views=true
adv_listdictionary_ctors_and_null_index=true
adv_sc_inline_cast_vs_var_dispatch=true
adv_sc_enumerator_reset_and_clear=true
adv_ld_manual_enumerator_and_ps_unroll=true
adv_exception_chain_catalog=true
adv_null_value_vs_missing_key_semantics=true
```

前三条断言把 HybridDictionary 的内部生命周期讲透。`adv_hy_shrink_only_clear_reverts` 在区分大小写与不区分大小写两种实例上从 1 加到 12 个键，再逐个 Remove 删到只剩 1 个，每删一次都核对 Count 与私有字段引用：整个递减过程中 list 字段始终为空、hashtable 字段始终是 Hashtable，哪怕只剩 1 个键也不回退；中间 Remove 不存在的键 Count 与形态都不变。只有 Clear 后两字段同时变空、Count 归零，再 Add 才重建 list 为 ListDictionary，且忽略大小写的实例重建后按小写键仍能查到原值。`adv_hy_key_order_after_switch` 观察到前 8 个键按插入顺序枚举，扩到 12 个切到 Hashtable 后键集合完整（排序后与预期相等、Count 为 12），但枚举拼接结果不再等于插入顺序，而两个同顺序新建的实例枚举顺序彼此一致，说明这是确定的哈希桶顺序。`adv_hy_boundary_churn_and_initial_capacity` 验证边界抖动：加到第 9 个变 Hashtable，删掉第 9 个回到 8 个仍是 Hashtable；索引器覆盖不改 Count，重复 Add 仍抛 ArgumentException 内层链。初始容量方面，传整数 6 构造的实例在 Count 为 0 时就已经直接分配 Hashtable，传整数 5 的首个元素仍进 ListDictionary，证明初始容量达到 6 会直接跳过小表阶段，不是无行为差异的提示参数。

接口视图与键约束由 `adv_unified_idictionary_views` 和 `adv_listdictionary_ctors_and_null_index` 验证。前一条把 ListDictionary 和 HybridDictionary 都显式转成 IDictionary 接口引用并用同一套步骤驱动：通过接口 Add 两个键、读存在键值、读缺键得到空引用、Contains 为真；用接口索引器覆盖已有键值后 Count 保持 2，重复接口 Add 仍抛错；通过接口 Remove 删除键后 Count 减少且 Contains 变 False，再重新加回后按 ICollection 接口 CopyTo 到长度为 4 的 DictionaryEntry 数组偏移 1 处，下标 1 与 2 的 Entry 键顺序分别为 a 与 b，下标 0 默认条目的 Key 为空引用；Values 视图枚举顺序在 ListDictionary 下与插入键对应，Keys 视图 Count 也同步正确。后一条核对 ListDictionary 构造器与空键索引：反射公开实例构造器确认总数恰为 2，参数类型签名排序拼接为空串加分号加 IComparer；默认实例执行 `$ld[$null]` 以及接口索引 `$idict[$null]` 时，异常链都精确是单层的 System.Management.Automation.RuntimeException、没有 InnerException，而同样空键传给 Contains 或 Add 方法时内层是 ArgumentNullException，说明 PowerShell 对索引表达式的空索引在解释器层做了单独处理。配合 CaseInsensitiveComparer 的 ListDictionary 实例则对大小写不同的键 Add 报 ArgumentException 内层链且能按大写形式读回原值。

StringCollection 的调用形态与枚举器由 `adv_sc_inline_cast_vs_var_dispatch` 和 `adv_sc_enumerator_reset_and_clear` 确认。前一条对比了内联与存变量两种写法：空实例用内联转换表达式立即调 Add 整数时抛 MethodInvocationException 加 InvalidCastException 链且 Count 为 0；把同样的接口转换结果先赋给普通变量再调 Add 整数时，该变量与原实例引用相等、GetType 得到的类型名仍是 StringCollection，这次 Add 返回 NO_ERR 并把整数转成字符串追加到下标 1，随后用这个变量调 Contains 查同一整数竟返回 True（因为它也按字符串找到了刚加入的项）；可在同一实例上再写内联接口转换去调 Contains 整数又立即抛 InvalidCastException 内层链。索引赋值呈现同一规律：内联接口索引赋值抛单层 InvalidCastException，变量索引赋值成功转成字符串；连显式带接口类型约束的变量调 Add 整数也依然成功。原因是 PowerShell 对变量上的成员访问按对象运行时类型解析重载，只有紧跟在转换表达式上的那一次直接调用才进入接口分派通道。后一条检查枚举器：放入 one、two、one 后用 GetEnumerator 手动驱动，首次 MoveNext 前 Current 为空引用，依次推进取到 one、two、one 且 Current 类型为 System.String；走到末尾 MoveNext 返回 False，Reset 后再 MoveNext 又回到第一个 one；索引器读值与 Item 一致；Clear 后 Count 为 0、Contains 为 False、新枚举器立即 MoveNext 也是 False。

最后三条 `adv_ld_manual_enumerator_and_ps_unroll`、`adv_exception_chain_catalog` 与 `adv_null_value_vs_missing_key_semantics` 汇总遍历、异常目录与空值查找。前一条用 GetEnumerator 取出枚举器后手动循环推进，并把返回布尔值赋给空引用变量吞掉，Current 是 DictionaryEntry 结构体，键值依次为 k1 对 v1、k2 对空值，越界 MoveNext 为 False，Reset 后回到 k1；同时实测展开规则：把 ListDictionary 放进 `@($ld)` 时数组长度只有 1、唯一元素就是字典本身，直接 foreach 字典本体也只循环一次且循环变量就是字典对象。因此遍历条目要显式用枚举器循环或分别遍历 Keys 与 Values，本次对两视图的 foreach 结果均正确。异常目录断言把八个操作的 FullName 链数组与期望逐位比较：重复键 Add、空键 Add、内联接口 Add 整数、内联接口索引赋整数、越界 RemoveAt、空键索引器、Remove 缺失键、忽略大小写重复键依次对应参数异常内层、参数空内层、方法包装加类型转换、裸类型转换、越界参数内层、RuntimeException、NO_ERR、参数异常内层，八项完全一致。最后一条对照 null 语义：两个字典键 nk 值为 null 时 Contains 均为 True 且重复 Add 仍报参数异常；对内联接口写入真空引用的列表，公开方法 Contains 与 IndexOf 传 null 返回 False 与 -1（字符串形参把 null 转成空串去查），内联接口传 null 却返回 True 与下标 0 且查不到空串；对存了空串的列表则反过来，内联接口查 null 为 False、公开方法查 null 为 True。

## 注意事项与适用边界

- PowerShell 变量名不区分大小写，脚本里把类型别名变量与实例变量写成仅大小写不同的名字会相互遮蔽，尤其在函数与 scriptblock 动态作用域链中更容易改到外层变量。
- 断言 .NET 调用异常时优先沿 Exception 的 InnerException 收集 GetType().FullName 拼接，不要比较本地化 Message；索引器赋值的异常外层包装与 Add 方法调用并不相同。
- NonPublic 反射读取 HybridDictionary 私有字段只应用于诊断与本机版本验证，不要跨运行时版本硬编码私有字段布局，也不要写入或替换这些内部引用。
- 本文所有结论均在 Windows PowerShell 5.1（.NET Framework）实测；PowerShell 7 运行在 .NET 新运行时上，部分重载绑定与反射字段行为需重新验证，不能直接照搬。

