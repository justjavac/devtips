---
title: 并发字典栈队列的 CAS 与 PushRange 契约实测
slug: ps-concurrentdictionary-concurrentstack-queue-cas-contracts
summary: Try 失败会把 out 参数清零，PushRange 切片和异常类型都有硬边界
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-08-04'
publishedAt: '2026-08-04'
tags:
- powershell
- dotnet
- concurrentdictionary
- concurrentstack
- cas
---

本文在 Windows PowerShell 5.1 中以纯单线程、进程内方式实测 System.Collections.Concurrent 命名空间下 ConcurrentDictionary、ConcurrentStack 与 ConcurrentQueue 三个泛型并发容器的核心方法契约，重点覆盖 TryAdd 与索引器赋值的覆盖差异、GetOrAdd 与 AddOrUpdate 的委托调用次数和返回值语义、TryUpdate 的比较并交换边界、out 参数在失败时的清零行为、枚举修改与 Keys 快照的区别，以及 PushRange 切片顺序和参数异常分类。

很多人把并发集合里的 Try 系列方法理解为「失败了什么都不动、out 参数保持原样」，实测完全不是这样：无论你事先把接收 out 值的变量预填成 20、77 还是 9，只要 TryRemove、TryPop、TryDequeue、TryGetValue 甚至 TryPeek 返回 False，PowerShell 的 [ref] 变量都会被写回整型默认值 0。因此把预置在变量里的初始值当成「失败后的兜底默认值」是一种隐蔽 bug 温床，正确姿势永远是只在方法返回 True 的分支里读取该变量。另一个 PowerShell 专属坑是 [ref] 变量本身必须先初始化成匹配元素类型的 [int]，不能图省事赋值为空再传引用。

委托与返回值方面也有多处与直觉错位：GetOrAdd 的值工厂重载在单线程键已存在时根本不会被调用，避免了无谓构造副作用；AddOrUpdate 返回的是最终写进字典的新值而不是旧值，更新分支脚本块能收到当前键和当前旧值，键不存在时更新脚本块不执行；AddOrUpdate 会插入缺失键，而 TryUpdate 对缺失键直接返回 False 绝不插入。枚举行为则分三层：普通泛型字典在枚举中途新增键会让下一次 MoveNext 抛 InvalidOperationException；并发字典默认枚举器边走边读是活动视图，中途增删键不抛异常但也不是固定时刻快照；真正在读取瞬间拍下静态键集合副本的是 .Keys 属性，之后字典再怎么加键它的 Count 都不会变。

栈和队列部分用镜像对照看最清楚：依次压入 1、2、3 的 ConcurrentStack 调 ToArray 得到的是从栈顶到栈底的 3、2、1，而依次入队 10、20、30 的 ConcurrentQueue 得到的 10、20、30 与入队顺序一致。PushRange 是把数组元素按正序依次压栈，所以批量压入 10、20、30 后栈顶反而变成 30；其三参数切片重载在参数校验上还有两条极易混淆的异常类型边界：起点越界和空数组抛 ArgumentOutOfRangeException，起点合法但取数长度超出数组剩余部分却抛基类 ArgumentException。

## 操作与核心参数

下面这段核心代码是不到五十行的纯单线程演示脚本，所有源码均为 ASCII，方法返回值全部赋给变量或用空值赋值吞掉，out 参数变量在传 [ref] 前一律先初始化成整型零。代码依次演示 ConcurrentDictionary 的 TryAdd 防覆盖与索引器强制覆盖、GetOrAdd 值工厂只在未命中时执行一次、AddOrUpdate 插入与更新分支返回值、TryUpdate 匹配与不匹配结果，以及 TryRemove 第二次失败把预填的 77 清零的过程。

随后脚本展示 ConcurrentStack 两次 PushRange 后的 ToArray 栈顶顺序、负起点与超范围取数触发的两类不同异常全名，再对比 ConcurrentStack 的 TryPeek 与 ConcurrentQueue 的 TryDequeue 取值，最后打印空栈 TryPop 返回 False 且预填的 9 被重置为 0。所有行通过文本写入器统一用换行符输出，不夹带任何对象格式化和异常本地化消息，连续多次运行输出逐字节一致。

```powershell
$outLines = [System.Collections.Generic.List[string]]::new()
$ErrorActionPreference = 'Stop'
$CD = [System.Collections.Concurrent.ConcurrentDictionary[string, int]]
$CS = [System.Collections.Concurrent.ConcurrentStack[int]]
$CQ = [System.Collections.Concurrent.ConcurrentQueue[int]]
function Get-BaseErr([scriptblock]$Action) {
  try { $null = & $Action; return 'NO_ERR' } catch { return $_.Exception.GetBaseException().GetType().FullName }
}
$cd = $CD::new()
$r1 = $cd.TryAdd('a', 1)
$r2 = $cd.TryAdd('a', 99)
$cd['a'] = 50
$outLines.Add("tryadd: r1=$r1 r2=$r2 a_after_assign=" + $cd['a'])
$calls = [System.Collections.Generic.List[string]]::new()
$f = [System.Func[string, int]] { param($k) $calls.Add($k); return ($k.Length * 100) }
$g1 = $cd.GetOrAdd('xx', $f)
$g2 = $cd.GetOrAdd('xx', $f)
$outLines.Add("getoradd: g1=$g1 g2=$g2 calls=" + $calls.Count)
$au1 = $cd.AddOrUpdate('z', 10, { param($k, $old) return ($old + 5) })
$au2 = $cd.AddOrUpdate('z', 10, { param($k, $old) return ($old + 5) })
$cd['t'] = 10
$tu1 = $cd.TryUpdate('t', 20, 10)
$tu2 = $cd.TryUpdate('t', 99, 10)
$outLines.Add("addorupdate: au1=$au1 au2=$au2; tryupdate: u1=$tu1 u2=$tu2 cur_t=" + $cd['t'])
[int]$trv = 0
$tr1 = $cd.TryRemove('t', [ref]$trv)
$trv = 77
$tr2 = $cd.TryRemove('t', [ref]$trv)
$outLines.Add("tryremove: r1=$tr1 r2=$tr2 ref_after_fail=$trv")
$st = $CS::new()
$st.PushRange([int[]]@(10, 20, 30))
$st.PushRange([int[]]@(100, 200, 300), 1, 2)
$negErr = Get-BaseErr { $st.PushRange([int[]]@(1, 2), -1, 1) }
$overErr = Get-BaseErr { $st.PushRange([int[]]@(1, 2), 1, 5) }
$outLines.Add("pushrange_arr: " + ($st.ToArray() -join ','))
$outLines.Add("pushrange_errs: $negErr | $overErr")
$cq = $CQ::new()
$cq.Enqueue(10); $cq.Enqueue(20); $cq.Enqueue(30)
[int]$pv = 0
$pkOk = $st.TryPeek([ref]$pv)
[int]$qv = 0
$dqOk = $cq.TryDequeue([ref]$qv)
$outLines.Add("peek_stack=$pkOk`:$pv queue_dequeue=$dqOk`:$qv queue_arr=" + ($cq.ToArray() -join ','))
$est = $CS::new()
[int]$ef = 9
$eOk = $est.TryPop([ref]$ef)
$outLines.Add("empty_trypop=$eOk ref=$ef")

[Console]::Out.Write(($outLines -join "`n") + "`n")
```

| 单线程实测结果与契约 | 参数及重载要点 | 单线程实测结果与契约 |
|---|---|---|
| ConcurrentDictionary 添加 | TryAdd 尝试添加，索引器赋值直接写入 | TryAdd 重复键返回 False 不改原值；索引器赋值无条件覆盖已有值且不改变键总数 |
| ConcurrentDictionary 的 GetOrAdd 方法 | 支持直接传值重载与键映射工厂的委托重载形式 | 键已存在时返回已有值且不调用工厂；值重载在键存在时也不覆盖为传入的新值 |
| ConcurrentDictionary 的 AddOrUpdate 更新方法 | 传入添加值工厂或固定初始值再加更新委托组合 | 返回最终写入字典的新值；缺失走添加分支不调用更新委托，存在则把旧值传给更新委托 |
| ConcurrentDictionary 的 TryUpdate 比较并交换 | 三个参数依次为字典键、新值以及期望的当前旧值 | 旧值匹配才写入并返回 True；不匹配返回 False；键不存在返回 False 且不插入新键 |
| TryRemove、TryGetValue 与 TryPeek 等方法 | TryRemove、TryGetValue、TryPeek、TryPop、TryDequeue | 成功返回 True 并填充 out 引用；失败返回 False 并把预初始化整型引用重置为 0 |
| ConcurrentStack 的 PushRange 批量压栈方法 | 一参数组重载或数组加起始下标和数量的三参重载 | 数组按正序逐个压栈使末尾元素成为栈顶；三参按下标切片选取后同样依次压到现有栈顶之上 |
| ConcurrentDictionary 的枚举器与 Keys 属性 | GetEnumerator 默认枚举器与 Keys 属性读取 | 默认枚举器是非快照活动视图、中途增删不抛错；Keys 属性在访问时刻生成静态副本 |

## 配置注册表防覆盖与批处理任务的非抛出式取件

设想你在 PowerShell 里实现一个进程内插件配置注册表加本地任务暂存器：多个配置提供方会尝试登记同名配置键，规则是「先登记者生效，后到者不能悄悄把别人已发布的配置改掉」，这正好对应 TryAdd 而不是索引器赋值；业务方读取配置时希望键不存在就顺便初始化一个默认值对象，用 GetOrAdd 的工厂重载能在命中已有键时省去构造开销；而当某个插件要基于当前配置版本递增更新计数器时，应该用 TryUpdate 做比较并交换，或者在确定单写者场景下用 AddOrUpdate 的更新分支。若使用 TryUpdate，必须写好失败重读重试循环：本次没改进去说明期间值变了，重新 TryGetValue 读出最新值再算新值重试，而不是盲目用旧期望值反复撞。

任务暂存器一侧经常同时用到 ConcurrentStack 和 ConcurrentQueue：后进先出的栈适合撤销操作、深度遍历或最近任务优先处理，先进先出的队列适合公平排队的后台消费。消费端最常见的脏 bug 有两种：一种是对空栈或空队列直接调 Pop 和 Dequeue，触发未处理的空集合异常；另一种是写了 TryPop 却没看它的布尔返回值，接着拿 out 变量里的值去处理，结果处理了一个被清零的 0 当成业务编号 0，或者把上一次循环残留的预期值当成这次取到的值。本机实测连 TryPeek 在空容器上也会把预填的 out 变量清成 0，因此所有取件逻辑都必须写成「如果 Try 方法返回 True 才使用变量，否则走明确的空队列分支」。

排查线上集合内容时还会遇到两种遍历误区。有人为了「边遍历边清理无效键」从普通 Dictionary 换成 ConcurrentDictionary，发现确实不再抛集合已修改异常，就以为每次 foreach 看到的是同一时刻的完整一致视图，拿遍历计数去做严格账务核对；实测默认枚举器是边遍历边读桶链的活动视图，你前面刚遍历过的桶后面又插入了新键、或者遍历中删掉了后面的键，统计出来的条目数并不代表某一个瞬间的真实库存。若目的是给人展示当前键列表或做一次性静态快照分析，直接取一次 .Keys 属性保存到变量，你拿到的是访问那一刻固定下来的副本，随后字典再怎么变动它都不会变；而若要实时观察，就每次重新读取属性或方法。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$CDType = [System.Collections.Concurrent.ConcurrentDictionary[string, int]]
$CSType = [System.Collections.Concurrent.ConcurrentStack[int]]
$CQType = [System.Collections.Concurrent.ConcurrentQueue[int]]

function Get-BaseErr([scriptblock]$Action) {
  try { $null = & $Action; return 'NO_ERR' } catch { return $_.Exception.GetBaseException().GetType().FullName }
}

function Test-Throws([scriptblock]$Action) {
  try { $null = & $Action; return $false } catch { return $true }
}

$cd = $CDType::new()
$ok1 = ($cd.IsEmpty -and $cd.Count -eq 0)
$r1 = $cd.TryAdd('a', 1)
$r2 = $cd.TryAdd('a', 99)
$vBefore = $cd['a']
$cd['a'] = 50
$ok1 = $ok1 -and ($r1 -eq $true) -and ($r2 -eq $false) -and ($vBefore -eq 1) -and ($cd['a'] -eq 50) -and ($cd.Count -eq 1)

$cd2 = $CDType::new()
$calls = [System.Collections.Generic.List[string]]::new()
$funcGet = [System.Func[string, int]] { param($k) $calls.Add($k); return ($k.Length * 100) }
$g1 = $cd2.GetOrAdd('xx', $funcGet)
$cnt1 = $calls.Count
$g2 = $cd2.GetOrAdd('xx', $funcGet)
$cnt2 = $calls.Count
$gv1 = $cd2.GetOrAdd('y', 7)
$gv2 = $cd2.GetOrAdd('y', 88)
$ok2 = ($g1 -eq 200 -and $g2 -eq 200 -and $cnt1 -eq 1 -and $cnt2 -eq 1 -and $gv1 -eq 7 -and $gv2 -eq 7 -and $cd2['y'] -eq 7)

$cd3 = $CDType::new()
$addF = [System.Func[string, int]] { param($k) return 10 }
$updF = [System.Func[string, int, int]] { param($k, $old) return ($old + 5) }
$au1 = $cd3.AddOrUpdate('z', $addF, $updF)
$au2 = $cd3.AddOrUpdate('z', $addF, $updF)
$au3 = $cd3.AddOrUpdate('w', 3, $updF)
$au4 = $cd3.AddOrUpdate('w', 3, $updF)
$ok3 = ($au1 -eq 10 -and $au2 -eq 15 -and $au3 -eq 3 -and $au4 -eq 8 -and $cd3['z'] -eq 15 -and $cd3['w'] -eq 8)

$cd4 = $CDType::new()
$s1 = $cd4.AddOrUpdate('s', 1, { param($k, $v) return ($v + 2) })
$s2 = $cd4.AddOrUpdate('s', 1, { param($k, $v) return ($v + 2) })
$ok4 = ($s1 -eq 1 -and $s2 -eq 3 -and $cd4['s'] -eq 3)

$cd5 = $CDType::new()
$cd5['t'] = 10
$tu1 = $cd5.TryUpdate('t', 20, 10)
$tu2 = $cd5.TryUpdate('t', 99, 10)
$tuMiss = $cd5.TryUpdate('nokey', 1, 0)
$ok5 = ($tu1 -eq $true -and $tu1 -is [bool] -and $tu2 -eq $false -and $cd5['t'] -eq 20 -and $tuMiss -eq $false -and (-not $cd5.ContainsKey('nokey')))

$cd6 = $CDType::new()
$cd6['t'] = 20
$cd6['a'] = 50
[int]$trv = 0
$tr1 = $cd6.TryRemove('t', [ref]$trv)
$trvOk = $trv
$trv = 77
$tr2 = $cd6.TryRemove('t', [ref]$trv)
$trvFail = $trv
[int]$tgv = 0
$tg1 = $cd6.TryGetValue('a', [ref]$tgv)
$tgvOk = $tgv
$tg2 = $cd6.TryGetValue('absent_key', [ref]$tgv)
$ok6 = ($tr1 -eq $true -and $trvOk -eq 20 -and $tr2 -eq $false -and $trvFail -eq 0 -and $tg1 -eq $true -and $tgvOk -eq 50 -and $tg2 -eq $false -and $tgv -eq 0)

$d = [System.Collections.Generic.Dictionary[string, int]]::new()
$d['k1'] = 1; $d['k2'] = 2; $d['k3'] = 3
$de = $d.GetEnumerator()
$null = $de.MoveNext()
$d['k4'] = 4
$dictMoveErr = Get-BaseErr { $null = $de.MoveNext() }
$de.Dispose()

$ecd = $CDType::new()
$ecd['k1'] = 1; $ecd['k2'] = 2; $ecd['k3'] = 3
$ce = $ecd.GetEnumerator()
$ecd['k4'] = 4
$ceErr = Get-BaseErr { while ($ce.MoveNext()) { } }
$ce.Dispose()
$ecd['k5'] = 5; $ecd['k6'] = 6
$ok7 = ($dictMoveErr -eq 'System.InvalidOperationException' -and $ceErr -eq 'NO_ERR' -and $ecd.Count -eq 6 -and $ecd.ContainsKey('k1') -and $ecd.ContainsKey('k2') -and $ecd.ContainsKey('k3'))

$ecdK = $CDType::new()
foreach ($k in @('k1','k2','k3','k4','k5')) { $ecdK[$k] = 1 }
$keysSnap = $ecdK.Keys
$ecdK['k6'] = 6
$snapHasK6 = $keysSnap -contains 'k6'
$liveHasK6 = $ecdK.Keys -contains 'k6'
$ok8 = ($keysSnap.Count -eq 5 -and $ecdK.Keys.Count -eq 6 -and (-not $snapHasK6) -and $liveHasK6)

$st = $CSType::new()
$st.Push(1); $st.Push(2); $st.Push(3)
$stArr = $st.ToArray() -join ','
[int]$pv = 0
$pkOk = $st.TryPeek([ref]$pv)
$cntPeek = $st.Count
[int]$pvPop = 0
$popOk = $st.TryPop([ref]$pvPop)
$st2 = $CSType::new()
$st2.PushRange([int[]]@(10, 20, 30))
$st2Arr = $st2.ToArray() -join ','
$st2.PushRange([int[]]@(100, 200, 300), 1, 2)
$st2Arr2 = $st2.ToArray() -join ','
$ok9 = ($stArr -eq '3,2,1' -and $pkOk -eq $true -and $pv -eq 3 -and $cntPeek -eq 3 -and $popOk -eq $true -and $pvPop -eq 3 -and $st.Count -eq 2 -and $st2Arr -eq '30,20,10' -and $st2Arr2 -eq '300,200,30,20,10')

$cq = $CQType::new()
$cq.Enqueue(10); $cq.Enqueue(20); $cq.Enqueue(30)
$qArr = $cq.ToArray() -join ','
[int]$qv = 0
$qPk = $cq.TryPeek([ref]$qv)
$qArrAfterPeek = $cq.ToArray() -join ','
[int]$qvPop = 0
$qDq = $cq.TryDequeue([ref]$qvPop)
$eq = $CQType::new()
[int]$eqv = 9
$eqDq = $eq.TryDequeue([ref]$eqv)
$eqThrew = Test-Throws { $eq.Dequeue() }
$est = $CSType::new()
[int]$efv = 7
$ePop = $est.TryPop([ref]$efv)
$estThrew = Test-Throws { $est.Pop() }
$ok10 = ($qArr -eq '10,20,30' -and $qPk -eq $true -and $qv -eq 10 -and $qArrAfterPeek -eq '10,20,30' -and $qDq -eq $true -and $qvPop -eq 10 -and $cq.Count -eq 2 -and $eqDq -eq $false -and $eqv -eq 0 -and $eqThrew -eq $true -and $ePop -eq $false -and $efv -eq 0 -and $estThrew -eq $true)

$pairs = @(
  @('dict_init_tryadd_vs_indexer', $ok1),
  @('getoradd_factory_hit_skip_and_miss_call', $ok2),
  @('addorupdate_delegate_branches_and_return_value', $ok3),
  @('addorupdate_raw_scriptblock_delegate', $ok4),
  @('tryupdate_cas_match_mismatch_and_no_insert', $ok5),
  @('tryremove_ref_reset_and_trygetvalue', $ok6),
  @('normal_dict_enum_throws_vs_concurrent_no_throw', $ok7),
  @('keys_property_static_snapshot_vs_live', $ok8),
  @('cstack_lifo_toarray_peek_pop_range', $ok9),
  @('cqueue_fifo_and_empty_trys_reset_ref', $ok10)
)
foreach ($p in $pairs) { if (-not $p[1]) { exit 1 } }
foreach ($p in $pairs) { Write-Output ($p[0] + '=true') }
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
dict_init_tryadd_vs_indexer=true
getoradd_factory_hit_skip_and_miss_call=true
addorupdate_delegate_branches_and_return_value=true
addorupdate_raw_scriptblock_delegate=true
tryupdate_cas_match_mismatch_and_no_insert=true
tryremove_ref_reset_and_trygetvalue=true
normal_dict_enum_throws_vs_concurrent_no_throw=true
keys_property_static_snapshot_vs_live=true
cstack_lifo_toarray_peek_pop_range=true
cqueue_fifo_and_empty_trys_reset_ref=true
```

![并发字典栈队列的 CAS 与 PushRange 契约实测 终端实测输出截图](/images/ps-concurrentdictionary-concurrentstack-queue-cas-contracts-output.png)

basic 脚本的十个检查覆盖了三个容器的基础方法与对照结构。前两项聚焦 ConcurrentDictionary 的添加与获取：`dict_init_tryadd_vs_indexer=true` 显示初始实例 IsEmpty 为 True、Count 为 0，TryAdd 键 a 值 1 返回 True，再对同键 TryAdd 值 99 返回 False 且键 a 的值仍是 1，随后用索引器直接赋值 50 则成功覆盖为 50 且 Count 依然只有 1。这精确对应「首次写入者赢」与「后者强制覆盖」两种业务语义。`getoradd_factory_hit_skip_and_miss_call=true` 中，工厂委托计算键长度乘一百并记录调用日志，对不存在的键 xx 调用返回 200 且工厂只跑了 1 次，紧接着对已存在的 xx 再调一次仍返回 200 且调用计数依然是 1，说明命中时根本没有调用委托；值重载先给 y 传 7 再传 88，两次返回值都是 7，字典里的值也保持 7 不被后传的 88 覆盖。

`addorupdate_delegate_branches_and_return_value=true` 与 `addorupdate_raw_scriptblock_delegate=true` 验证更新语义：显式强转 Func 委托后，添加委托返回 10、更新委托把旧值加 5，键 z 第一次调用 AddOrUpdate 走添加分支返回 10，第二次走更新分支算出 10 加 5 等于 15 并返回 15，字典里的值同步更新为 15，返回值就是最终写入的新值。三参数重载第二参直接传固定整数 3 时，w 第一次插入返回 3、第二次把 3 交给更新委托加 5 返回 8。raw_scriptblock 检查还确认在 PowerShell 5.1 里不传显式 Func 强转、直接传一个返回旧值加 2 的内联脚本块也能自动转换为对应委托：键 s 两次调用分别返回 1 和 3，字典里值是 3。注意脚本块里只能用 return 或单一末尾表达式给出委托返回值，不能混入多余输出。

`tryupdate_cas_match_mismatch_and_no_insert=true` 与 `tryremove_ref_reset_and_trygetvalue=true` 是 CAS 与 out 参数的核心证据。把 t 设为 10 后，TryUpdate 期望旧值 10 更新到 20 返回 True；再拿过期期望值 10 去更新到 99 返回 False 且 t 保持 20；对不存在的键 nokey 调用 TryUpdate 返回 False 且 ContainsKey 检查仍为 False，确认 TryUpdate 绝不插入新键，返回值类型统一是 System.Boolean。TryRemove 检查中先删除值为 20 的 t 成功返回 True 并把 ref 变量填成 20，随后故意把该变量改成 77 再对已经不存在的 t 调 TryRemove，返回 False 的同时变量被强制改写回 0——证明失败不是「不碰引用」而是「明确写入默认值」。TryGetValue 对存在的 a 返回 True 并填出 50，对不存在的键返回 False 且引用同样归零。

中间两个枚举相关检查揭示三种视图差异。`normal_dict_enum_throws_vs_concurrent_no_throw=true` 中，普通泛型字典放了 k1、k2、k3，先 MoveNext 一次再加 k4，后续 MoveNext 经基础异常提取精确得到 System.InvalidOperationException；而含三个初始键的并发字典在拿到枚举器后、首次 MoveNext 前先插入 k4，继续 while 跑完整个枚举过程经辅助函数捕获结果为 NO_ERR，正常结束不抛任何异常，之后再补两个键后字典 Count 精确为 6 且原始三个键全在。`keys_property_static_snapshot_vs_live=true` 展示 Keys 属性的静态副本特性：五个键时取出 Keys 引用保存，随后加入第六个键 k6，旧引用的 Count 依然是 5 且 -contains 检查不包含 k6，而重新访问属性的最新 Count 是 6 且包含 k6。最后两项栈队列对照：`cstack_lifo_toarray_peek_pop_range=true` 中压入 1、2、3 后 ToArray 拼串为 3,2,1，TryPeek 得 3 且 Count 保持 3，TryPop 弹出 3 后 Count 减为 2；PushRange 依次压入 10、20、30 得到 30,20,10，再对 100、200、300 切片从下标 1 取 2 个（即 200 和 300）压栈后得到 300,200,30,20,10。`cqueue_fifo_and_empty_trys_reset_ref=true` 则显示队列 ToArray 为 10,20,30 与入队序一致，TryPeek 得 10 不改顺序，TryDequeue 取出 10 后 Count 变 2；空队列预填 9 调 TryDequeue 返回 False 且变 0，空栈预填 7 调 TryPop 同样 False 且变 0，而对空栈直接 Pop 和空队列直接 Dequeue 捕获到的抛异常布尔值都为 True。

## 常见报错与排查对照

在 PowerShell 5.1 里调用这些并发泛型容器，报错来源往往不在 .NET 算法本身，而在 PowerShell 的泛型重载绑定、委托转换、[ref] 变量类型和方法返回值进入输出流这几个环节。下表汇总八种实测或典型踩坑现象及其直接处理办法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| [ref] 参数绑定或重载匹配失败 | out 变量事先赋值为空或未初始化成元素对应的 int 类型 | 调用前先写变量等于整型 0 的显式初始化，再传入方括号 ref 引用 |
| TryPop 失败后拿到 0 去执行业务 | 失败后 out 变量被重置为默认值 0，代码未判断布尔返回值 | 只在 Try 方法返回 True 的分支内使用变量，False 分支走明确空处理 |
| AddOrUpdate 结果变成数组或类型异常 | 委托脚本块内部有未吞掉的辅助返回值混入管道输出流 | 辅助方法调用赋值给变量或加 void 强转，只保留单一 return 结果 |
| TryUpdate 总是返回 False 没生效 | 期望的旧值参数填错，或试图用 TryUpdate 插入尚不存在的键 | 先用 TryGetValue 读出当前真实值作期望值，缺键插入改用 TryAdd |
| PushRange 传参抛参数越界异常 | 起始下标为负、等于数组长度，或传入空数组走三参重载 | 保证起始下标在数组有效元素范围内且数组非空，参数先检查再调用 |
| PushRange 超长切片异常类型不是子类 | 起点下标合法但数量超出剩余长度时底层抛的是基类参数异常 | 捕获参数异常基类或同时兼容基类，别只按越界子类名过滤 |
| 边枚举普通字典边改抛集合已修改 | 普通泛型字典枚举器检查内部版本号，结构修改后版本不符 | 改用并发字典枚举器做非原子遍历，或先取静态键快照再按快照处理 |
| 取出旧 Keys 引用后看不到新键 | 误把 Keys 属性的静态快照副本当成动态实时视图 | 需要最新键集合时每次重新读取 Keys 属性，不要缓存旧引用 |

## PushRange 边界矩阵与多枚举器活视图实测

进阶脚本把基础篇里的规律推向参数边界与组合不变量：验证 PushRange 三参重载与手写循环逐个压栈是否严格等价、把五类非法参数调用并排分类测出异常全名矩阵、开启两个并发枚举器同时遍历时在枚举过程中增删键是否依然不抛异常，并验证 TryUpdate 冲突后的「重读再重试」循环步数、AddOrUpdate 委托收到的精确键与旧值、out 参数在清零前后的运行时类型，以及混合 Push 与 PushRange 后的完整出栈顺序和三容器对称的 Try 契约。

十项检查全程单线程执行，因此所有计数、顺序和返回值都能给出精确相等断言，不依赖线程调度或睡眠；对于非快照活动枚举器，断言只锁定「全程不抛异常、循环正常终止、枚举结束后字典实际键数与键存在性符合精确预期」这些硬不变量，不去断言中途动态插入恰好被枚举到几条这种依赖桶位置的瞬时值。

```powershell
$ErrorActionPreference = 'Stop'
$CDType = [System.Collections.Concurrent.ConcurrentDictionary[string, int]]
$CSType = [System.Collections.Concurrent.ConcurrentStack[int]]
$CQType = [System.Collections.Concurrent.ConcurrentQueue[int]]

function Get-BaseErr([scriptblock]$Action) {
  try { $null = & $Action; return 'NO_ERR' } catch { return $_.Exception.GetBaseException().GetType().FullName }
}

function Test-Throws([scriptblock]$Action) {
  try { $null = & $Action; return $false } catch { return $true }
}

$ok1 = $false
try {
  $arr = [int[]]@(100, 200, 300, 400)
  $sA = $CSType::new()
  $sB = $CSType::new()
  $sA.PushRange($arr, 1, 2)
  for ($i = 1; $i -lt 3; $i++) { $sB.Push($arr[$i]) }
  $fullA = $CSType::new()
  $fullB = $CSType::new()
  $fullA.PushRange($arr)
  foreach ($x in $arr) { $fullB.Push($x) }
  $ok1 = (($sA.ToArray() -join ',') -eq '300,200' -and ($sA.ToArray() -join ',') -eq ($sB.ToArray() -join ',') -and ($fullA.ToArray() -join ',') -eq ($fullB.ToArray() -join ',') -and ($fullA.ToArray() -join ',') -eq '400,300,200,100')
} catch { $ok1 = $false }

$ok2 = $false
try {
  $st = $CSType::new()
  $prNeg = Get-BaseErr { $st.PushRange([int[]]@(1, 2), -1, 1) }
  $prStartEqLen = Get-BaseErr { $st.PushRange([int[]]@(1, 2), 2, 0) }
  $prEmptyArr = Get-BaseErr { $st.PushRange([int[]]@(), 0, 0) }
  $prCountNeg = Get-BaseErr { $st.PushRange([int[]]@(1, 2), 0, -2) }
  $prOver1 = Get-BaseErr { $st.PushRange([int[]]@(1, 2), 1, 5) }
  $prOver0 = Get-BaseErr { $st.PushRange([int[]]@(1, 2), 0, 3) }
  $aor = 'System.ArgumentOutOfRangeException'
  $arg = 'System.ArgumentException'
  $ok2 = ($prNeg -eq $aor -and $prStartEqLen -eq $aor -and $prEmptyArr -eq $aor -and $prCountNeg -eq $aor -and $prOver1 -eq $arg -and $prOver0 -eq $arg -and $st.Count -eq 0)
} catch { $ok2 = $false }

$ok3 = $false
$en1 = $null
$en2 = $null
try {
  $ecd2 = $CDType::new()
  foreach ($k in @('k1','k2','k3','k4')) { $ecd2[$k] = 1 }
  $en1 = $ecd2.GetEnumerator()
  $en2 = $ecd2.GetEnumerator()
  [int]$rmv = 0
  $rBoth = Get-BaseErr {
    $ecd2['k5'] = 5
    $null = $ecd2.TryRemove('k2', [ref]$rmv)
    while ($en1.MoveNext()) { $ecd2['k6'] = 6 }
    while ($en2.MoveNext()) { }
  }
  $hasOldK2 = $ecd2.ContainsKey('k2')
  $ok3 = ($rBoth -eq 'NO_ERR' -and $ecd2.Count -eq 5 -and $ecd2.ContainsKey('k1') -and (-not $hasOldK2) -and $ecd2.ContainsKey('k6'))
} catch { $ok3 = $false } finally {
  if ($null -ne $en1) { $en1.Dispose() }
  if ($null -ne $en2) { $en2.Dispose() }
}

$ok4 = $false
try {
  $cd = $CDType::new()
  $cd['cnt'] = 10
  $attempts = 0
  $staleExpect = 5
  $okAttempt = $cd.TryUpdate('cnt', 99, $staleExpect)
  $attempts++
  while (-not $okAttempt -and $attempts -lt 5) {
    $cur = 0
    $null = $cd.TryGetValue('cnt', [ref]$cur)
    $okAttempt = $cd.TryUpdate('cnt', ($cur * 3), $cur)
    $attempts++
  }
  $ok4 = ($attempts -eq 2 -and $okAttempt -eq $true -and $cd['cnt'] -eq 30)
} catch { $ok4 = $false }

$ok5 = $false
try {
  $cd = $CDType::new()
  $calls = [System.Collections.Generic.List[string]]::new()
  $f = [System.Func[string, int]] { param($k) $calls.Add($k); return ($k.Length * 100) }
  $v1 = $cd.GetOrAdd('a1', $f)
  $v2 = $cd.GetOrAdd('a1', $f)
  $v3 = $cd.GetOrAdd('bbb', $f)
  $v4 = $cd.GetOrAdd('bbb', $f)
  $joined = $calls -join ','
  $ok5 = ($v1 -eq 200 -and $v2 -eq 200 -and $v3 -eq 300 -and $v4 -eq 300 -and $joined -eq 'a1,bbb' -and $calls.Count -eq 2)
} catch { $ok5 = $false }

$ok6 = $false
try {
  $cd = $CDType::new()
  $seenKeys = [System.Collections.Generic.List[string]]::new()
  $seenOld = [System.Collections.Generic.List[int]]::new()
  $addD = [System.Func[string, int]] { param($k) $seenKeys.Add($k + ':add'); return 10 }
  $updD = [System.Func[string, int, int]] { param($k, $old) $seenKeys.Add($k + ':upd'); $seenOld.Add($old); return ($old * 2) }
  $rAdd = $cd.AddOrUpdate('k_upd', $addD, $updD)
  $rUpd = $cd.AddOrUpdate('k_upd', $addD, $updD)
  $ok6 = ($rAdd -eq 10 -and $rUpd -eq 20 -and $cd['k_upd'] -eq 20 -and ($seenKeys -join ',') -eq 'k_upd:add,k_upd:upd' -and $seenOld.Count -eq 1 -and $seenOld[0] -eq 10)
} catch { $ok6 = $false }

$ok7 = $false
try {
  $cd = $CDType::new()
  $cd['p'] = 555
  [int]$v = 0
  $g1 = $cd.TryGetValue('p', [ref]$v)
  $valOk = $v
  $type1 = $v.GetType().FullName
  $g2 = $cd.TryGetValue('p_absent', [ref]$v)
  $type2 = $v.GetType().FullName
  $r1 = $cd.TryRemove('p', [ref]$v)
  $remVal = $v
  $r2 = $cd.TryRemove('p', [ref]$v)
  $ok7 = ($g1 -and $valOk -eq 555 -and $type1 -eq 'System.Int32' -and (-not $g2) -and $v -eq 0 -and $type2 -eq 'System.Int32' -and $r1 -and $remVal -eq 555 -and (-not $r2) -and $v -eq 0)
} catch { $ok7 = $false }

$ok8 = $false
try {
  $st = $CSType::new()
  $st.Push(1)
  $st.PushRange([int[]]@(2, 3))
  $st.Push(4)
  $list = [System.Collections.Generic.List[int]]::new()
  [int]$v = 0
  while ($st.TryPop([ref]$v)) { $list.Add($v) }
  [int]$ep = 55
  $emptyPeek = $st.TryPeek([ref]$ep)
  $ok8 = (($list -join ',') -eq '4,3,2,1' -and $st.IsEmpty -and $st.Count -eq 0 -and (-not $emptyPeek) -and $ep -eq 0)
} catch { $ok8 = $false }

$ok9 = $false
try {
  $cq = $CQType::new()
  $cq.Enqueue(10); $cq.Enqueue(20)
  $cq.Enqueue(30); $cq.Enqueue(40); $cq.Enqueue(50)
  $list = [System.Collections.Generic.List[int]]::new()
  [int]$v = 0
  $pkOk = $cq.TryPeek([ref]$v)
  $pkVal = $v
  while ($cq.TryDequeue([ref]$v)) { $list.Add($v) }
  [int]$ep = 88
  $emptyPeek = $cq.TryPeek([ref]$ep)
  $ok9 = (($list -join ',') -eq '10,20,30,40,50' -and $pkOk -and $pkVal -eq 10 -and $cq.IsEmpty -and $cq.Count -eq 0 -and (-not $emptyPeek) -and $ep -eq 0)
} catch { $ok9 = $false }

$ok10 = $false
try {
  $cdE = $CDType::new(); $csE = $CSType::new(); $cqE = $CQType::new()
  [int]$a1 = 41; [int]$a2 = 42; [int]$a3 = 43
  $f1 = $cdE.TryRemove('x', [ref]$a1)
  $f2 = $csE.TryPop([ref]$a2)
  $f3 = $cqE.TryDequeue([ref]$a3)

  $cdF = $CDType::new(); $csF = $CSType::new(); $cqF = $CQType::new()
  $cdF['x'] = 7; $csF.Push(7); $cqF.Enqueue(7)
  [int]$b1 = 0; [int]$b2 = 0; [int]$b3 = 0
  $p1 = $cdF.TryGetValue('x', [ref]$b1)
  $p2 = $csF.TryPeek([ref]$b2)
  $p3 = $cqF.TryPeek([ref]$b3)
  $cntAfterPeek = ($cdF.Count -eq 1) -and ($csF.Count -eq 1) -and ($cqF.Count -eq 1)

  [int]$c1 = 0; [int]$c2 = 0; [int]$c3 = 0
  $d1 = $cdF.TryRemove('x', [ref]$c1)
  $d2 = $csF.TryPop([ref]$c2)
  $d3 = $cqF.TryDequeue([ref]$c3)
  $allEmptyAfter = ($cdF.IsEmpty -and $csF.IsEmpty -and $cqF.IsEmpty)
  $ok10 = ((-not $f1) -and (-not $f2) -and (-not $f3) -and $a1 -eq 0 -and $a2 -eq 0 -and $a3 -eq 0 -and $p1 -and $p2 -and $p3 -and $b1 -eq 7 -and $b2 -eq 7 -and $b3 -eq 7 -and $cntAfterPeek -and $d1 -and $d2 -and $d3 -and $c1 -eq 7 -and $c2 -eq 7 -and $c3 -eq 7 -and $allEmptyAfter)
} catch { $ok10 = $false }

$pairs = @(
  @('pushrange_slice_matches_manual_loop_push', $ok1),
  @('pushrange_argument_exception_split', $ok2),
  @('concurrent_two_enumerators_mutation_no_throw', $ok3),
  @('tryupdate_cas_loop_retry_pattern', $ok4),
  @('getoradd_distinct_keys_factory_order', $ok5),
  @('addorupdate_key_and_oldvalue_args_verified', $ok6),
  @('trygetvalue_tryremove_out_int_type_preserved', $ok7),
  @('cstack_interleaved_push_drain_order', $ok8),
  @('cqueue_interleaved_enqueue_drain_fifo', $ok9),
  @('cross_container_try_contract_symmetry', $ok10)
)
foreach ($p in $pairs) { if (-not $p[1]) { exit 1 } }
foreach ($p in $pairs) { Write-Output ($p[0] + '=true') }
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
pushrange_slice_matches_manual_loop_push=true
pushrange_argument_exception_split=true
concurrent_two_enumerators_mutation_no_throw=true
tryupdate_cas_loop_retry_pattern=true
getoradd_distinct_keys_factory_order=true
addorupdate_key_and_oldvalue_args_verified=true
trygetvalue_tryremove_out_int_type_preserved=true
cstack_interleaved_push_drain_order=true
cqueue_interleaved_enqueue_drain_fifo=true
cross_container_try_contract_symmetry=true
```

`pushrange_slice_matches_manual_loop_push=true` 用两组对照实验验证了 PushRange 的顺序本质：对四元素数组 100、200、300、400，取起始下标 1、数量 2 的切片是 200 和 300，调用三参 PushRange 后栈的 ToArray 为 300,200，与手写 for 循环从下标 1 到下标 2 依次调用单元素 Push 得到的 ToArray 完全相同；对整个四元素数组调用单参 PushRange，与 foreach 逐个元素顺序 Push 的结果也逐字节相同，都是 400,300,200,100。这就把 PushRange 的黑盒一次性讲透了：它就是按原数组下标从小到大把元素挨个压栈，批处理只是减少了逐个调用的开销，并不会把数组顺序倒过来压。`pushrange_argument_exception_split=true` 随后给出了三参重载的精确参数校验矩阵，实测结果非常有区分度：负起始下标抛 System.ArgumentOutOfRangeException；起始下标等于数组长度（例如两元素数组传下标 2、数量 0）也抛 ArgumentOutOfRangeException；传空数组配下标 0 数量 0 同样抛 ArgumentOutOfRangeException；数量为负（测试用 -2）依然抛 ArgumentOutOfRangeException。也就是说三参重载拒绝「零元素空操作」，起始下标必须严格落在有效元素下标区间内。另一方面，只要起始下标本身合法（例如 1 或 0），只是数量大到超出数组末尾（传 1,5 或 0,3），抛出的基础异常精确为基类 System.ArgumentException 而不是 ArgumentOutOfRangeException。所有六次失败调用之后目标栈的 Count 仍保持 0，没有任何部分元素被压进去。

`concurrent_two_enumerators_mutation_no_throw=true` 进一步压测了并发字典默认枚举器的非原子活动视图：字典先放 k1 到 k4，同时打开两个枚举器 en1 和 en2，在遍历过程中新增 k5、删除 k2、又在 en1 的循环里新增 k6，两个 while 循环都正常跑到末尾结束，外层捕获结果为 NO_ERR 没有任何异常。遍历结束并释放两个枚举器后，字典实际键集合是 k1、k3、k4、k5、k6 共五个键（被删的 k2 确实不存在），Count 精确等于 5。对比普通字典一改就抛 InvalidOperationException，这里确实可以在遍历途中顺手清理无效项；但如果你想统计「某一精确时刻有多少个键」，活动视图给不了单点一致性，应当先落一份快照集合。

`tryupdate_cas_loop_retry_pattern=true` 演示了标准 CAS 冲突重试算法在确定性场景下的精确执行：字典 cnt 当前值为 10，调用方先用过期快照值 5 作为期望值尝试更新到 99，第一次尝试失败，尝试次数计为 1；进入 while 重试循环后用预初始化的整型变量 TryGetValue 读出当前真实值 10，再用「当前值乘三」与「当前值作期望值」调用 TryUpdate，因为这次期望值等于实际值所以一次成功，循环退出时尝试次数恰好为 2，字典最终值为 30。这展示了 TryUpdate 存在的意义：它把「发现值被别人改过」变成一个普通的 False 返回值让你重读重算，而不是像索引器赋值那样无条件覆盖别人的最新写入。`getoradd_distinct_keys_factory_order=true` 与 `addorupdate_key_and_oldvalue_args_verified=true` 则从调用轨迹层面验证了工厂与委托的参数传递纪律：不同缺失键 a1 和 bbb 依次调用 GetOrAdd 工厂各未命中一次、随后各自再命中一次，工厂收到的键顺序拼接精确为 a1,bbb 共两次（返回值分别为长度乘一百的 200 和 300）；AddOrUpdate 中添加工厂只在键缺失时调用并记入键名加后缀 add，更新委托收到精确的当前键名与旧值 10，更新后返回旧值乘二的 20 并写回字典，两个分支互不串扰。

`trygetvalue_tryremove_out_int_type_preserved=true` 确认清零不会改变引用变量的类型：int 变量先读出存在的 p 值 555 时运行时类型全名是 System.Int32，随后查询不存在的键失败清零为 0 后类型仍是 System.Int32，再对存在的 p 执行 TryRemove 成功拿回 555、紧接着第二次删除不存在的 p 再次清零为 0，全程没有因为赋值 0 而变成其它数值类型。`cstack_interleaved_push_drain_order=true` 与 `cqueue_interleaved_enqueue_drain_fifo=true` 验证了单元素方法与范围方法的交错混合：栈先 Push 1，再 PushRange 数组 2、3，再 Push 4，用 while 循环包住 TryPop 直到返回 False 排空，弹出的顺序列表精确拼成 4,3,2,1（因为 PushRange 先把 2 压到 1 上面、再把 3 压到最上面成为栈顶），排空后 IsEmpty 为 True、Count 为 0，此时对空栈预填 55 调 TryPeek 返回 False 且把 55 清成 0。队列先 Enqueue 10 和 20 再 Enqueue 30、40、50，先 TryPeek 看到队首 10 但不消费，随后用 while 循环 TryDequeue 排空得到严格先进先出的 10,20,30,40,50，排空后 IsEmpty 为 True、Count 为 0，空队列预填 88 调 TryPeek 也返回 False 并清为 0。`cross_container_try_contract_symmetry=true` 把三个容器的 Try 契约收敛成一张对称表：对三个空容器分别用预填了 41、42、43 的 int 引用去调 TryRemove、TryPop、TryDequeue，三个返回值全部 False，三个引用全部归零。给三个容器各放一个值 7 后，分别调非破坏性的 TryGetValue、TryPeek、TryPeek，三者全部返回 True 且读出的值都是 7，而三个容器的 Count 全部保持 1 没有减少；紧接着再调破坏性的 TryRemove、TryPop、TryDequeue，三者全部返回 True 且读出的值仍是 7，三个容器全部变成 IsEmpty 为 True。这张表可以直接作为团队写通用消费/读取代码时的速查准则：判断成功与否只看布尔返回值，非破坏读取与取出元素的差异用 Count 验证，任何情况下都不信任失败调用留下的 out 变量值。

## 注意事项与适用边界

- 值工厂 GetOrAdd 委托在单线程命中已有键时不会执行，但多线程并发争抢同一个缺失键时允许多个线程在锁外并发执行工厂、最终只有一份结果入选，因此工厂应保持无副作用和幂等。
- PowerShell 5.1 传 [ref] 参数前必须把变量初始化成对应值类型（例如先赋整型 0），不要传未初始化或空值引用；失败返回 False 后 out 变量已被重置为默认值，绝不能继续读取。
- ConcurrentDictionary 默认枚举器是活动非快照视图，不抛集合已修改异常但反映的是移动中的内容；需要一致视图做统计或离线处理时先取 Keys 属性副本或转成数组快照。
- PushRange 三参重载不支持用 count 等于 0 做空操作（起点等于数组长度或数组为空都会抛越界异常）；遇到参数异常时注意区分 ArgumentOutOfRangeException 与基类 ArgumentException。

