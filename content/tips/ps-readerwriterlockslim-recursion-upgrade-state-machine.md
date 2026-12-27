---
title: ReaderWriterLockSlim 递归策略与升降级状态机实测
slug: ps-readerwriterlockslim-recursion-upgrade-state-machine
summary: NoRecursion 连递归读锁都抛异常，Try 加零超时在策略冲突时也直接抛错
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-08-04'
publishedAt: '2026-08-04'
tags:
- powershell
- dotnet
- readerwriterlockslim
- threading
- locking
---

本文在 PowerShell 5.1 进程内用纯单线程方式实测 .NET System.Threading.ReaderWriterLockSlim 的递归策略与锁状态机，覆盖 NoRecursion 和 SupportsRecursion 两种模式下读锁、写锁、升级读锁的进入、重入、升级、降级、退出以及释放规则，并重点纠正三个流传极广的错误直觉：默认模式连读锁重入都不允许、Try 方法配零超时遇到递归违规照样抛异常、CurrentReadCount 统计的不是当前线程的递归层数。

很多人从读写锁名称出发，默认读锁可以随时重入、写锁只有在跨线程争抢时才需要小心，或者以为只要给 Enter 换成 TryEnter 再传个零毫秒超时，任何拿不到锁的情况都只会乖乖返回 False。实测结果完全打破这些假设：默认构造出来的实例策略是 NoRecursion，持有普通读锁后同线程第二次 EnterReadLock 直接抛 LockRecursionException；持有普通读锁时调 TryEnterWriteLock 传零超时、TryEnterUpgradeableReadLock 传零超时，甚至调不带超时的 EnterWriteLock，四种调用全部抛 LockRecursionException，没有一个返回 False，也没有一个发生阻塞死锁。原因是同线程策略冲突在进入超时等待之前就被检查并拒绝了。

在 PowerShell 5.1 里测试 .NET 方法异常还有一个包装层陷阱：catch 到的外层异常类型通常是 MethodInvocationException，直接看外层类型名毫无区分度；必须取 Exception 链最内层基础异常的完整类型名才能看到真正的 LockRecursionException、SynchronizationLockException、ObjectDisposedException 或 ArgumentOutOfRangeException。本文所有断言都基于 GetBaseException 取得的底层类型全名，并且每个场景使用全新锁实例、只用零毫秒立即超时参数、在 finally 中带上限循环退出残余锁并捕获释放异常，全程零睡眠零多线程，因此输出逐字节稳定。

通过本篇你会拿到一份经过逐状态验证的标志位真值表：升级读锁持有期间 IsReadLockHeld 为 False 而 IsUpgradeableReadLockHeld 为 True；升级成写锁后写锁与升级读两个标志同时为 True；退出写锁会自动降回升级读锁继续独占写者；而 Dispose 在仍持有任意锁时会抛异常但对象依然可用，真正释放后重复 Dispose 幂等无害、再进锁抛 ObjectDisposedException。掌握这些细节后，缓存读多写少场景里的无窗口升级与降级代码就能写得既紧凑又不会意外死锁或误释放。

## 操作与核心参数

下面这段核心代码在 Windows PowerShell 5.1 下以纯 ASCII 源码运行，用一个小型辅助函数把每次方法调用的结果整理成字符串：正常返回时输出 NO_ERR 或 NO_ERR 加返回值，抛异常时取基础异常完整类型名并冠以 ERR 前缀。代码分四段独立实例：第一段在默认 NoRecursion 锁上演示嵌套读与读锁直接升写的真实报错；第二段走完整的升级读、升级为写、退出写降回升级读路径并逐行打印三个布尔标志。

第三段验证 Dispose 规则：持读锁时 Dispose 报 SynchronizationLockException 但不影响随后正常退出读锁，无锁后连续两次 Dispose 都得到 NO_ERR，而释放后再调 EnterReadLock 报 ObjectDisposedException。最后一段对照 SupportsRecursion 策略：连续进两次写锁、只退一次写锁后写锁仍保持 True。每段都在 finally 里调用带上限的安全清理函数退出残余锁并兜底释放，读者复制保存为带 BOM 的脚本即可看到完全一致的十行输出。

```powershell
$outLines = [System.Collections.Generic.List[string]]::new()
$ErrorActionPreference = 'Stop'
$LT = [System.Threading.ReaderWriterLockSlim]
$PT = [System.Threading.LockRecursionPolicy]
function Get-LockRes([scriptblock]$Action) {
  try { $v = & $Action; if ($null -eq $v) { return 'NO_ERR' } else { return 'NO_ERR:' + [string]$v } }
  catch { return 'ERR:' + $_.Exception.GetBaseException().GetType().FullName }
}
function Clear-Lock($Lock) {
  for ($i = 0; $i -lt 10; $i++) { if ($Lock.IsWriteLockHeld) { try { $Lock.ExitWriteLock() } catch {} } else { break } }
  for ($i = 0; $i -lt 10; $i++) { if ($Lock.IsUpgradeableReadLockHeld) { try { $Lock.ExitUpgradeableReadLock() } catch {} } else { break } }
  for ($i = 0; $i -lt 10; $i++) { if ($Lock.IsReadLockHeld) { try { $Lock.ExitReadLock() } catch {} } else { break } }
  try { $Lock.Dispose() } catch {}
}
$l1 = $LT::new()
try {
  $outLines.Add('policy: ' + $l1.RecursionPolicy.ToString())
  $l1.EnterReadLock()
  $outLines.Add('nested_read: ' + (Get-LockRes { $l1.EnterReadLock() }))
  $outLines.Add('read_to_write_try: ' + (Get-LockRes { $l1.TryEnterWriteLock(0) }))
  $l1.ExitReadLock()
} finally { Clear-Lock $l1 }
$l2 = $LT::new()
try {
  $l2.EnterUpgradeableReadLock()
  $outLines.Add('u_only r,u,w: ' + [string]$l2.IsReadLockHeld + ',' + [string]$l2.IsUpgradeableReadLockHeld + ',' + [string]$l2.IsWriteLockHeld)
  $l2.EnterWriteLock()
  $outLines.Add('u_upgraded r,u,w: ' + [string]$l2.IsReadLockHeld + ',' + [string]$l2.IsUpgradeableReadLockHeld + ',' + [string]$l2.IsWriteLockHeld)
  $l2.ExitWriteLock()
  $outLines.Add('after_downgrade r,u,w: ' + [string]$l2.IsReadLockHeld + ',' + [string]$l2.IsUpgradeableReadLockHeld + ',' + [string]$l2.IsWriteLockHeld)
  $l2.ExitUpgradeableReadLock()
} finally { Clear-Lock $l2 }
$l3 = $LT::new()
$l3.EnterReadLock()
try {
  $outLines.Add('dispose_held: ' + (Get-LockRes { $l3.Dispose() }))
  $l3.ExitReadLock()
  $outLines.Add('dispose_free: ' + (Get-LockRes { $l3.Dispose() }) + ' twice: ' + (Get-LockRes { $l3.Dispose() }))
  $outLines.Add('enter_after_dispose: ' + (Get-LockRes { $l3.EnterReadLock() }))
} finally { Clear-Lock $l3 }
$l4 = $LT::new($PT::SupportsRecursion)
try {
  $l4.EnterWriteLock(); $l4.EnterWriteLock()
  $l4.ExitWriteLock()
  $outLines.Add('supp_rec_write_after_1_exit: ' + [string]$l4.IsWriteLockHeld)
  $l4.ExitWriteLock()
} finally { Clear-Lock $l4 }

[Console]::Out.Write(($outLines -join "`n") + "`n")
```

| 本机实测状态机行为 | 参数与调用方式 | 本机实测状态机行为 |
|---|---|---|
| ReaderWriterLockSlim 构造策略参数 | 无参默认 NoRecursion，可传 SupportsRecursion 枚举 | NoRecursion 枚举整数为 0，SupportsRecursion 为 1；默认策略名 ToString 结果是 NoRecursion |
| 普通读锁 EnterReadLock 与 Exit 进出方法 | EnterReadLock 与 TryEnterReadLock 传毫秒超时 | NoRecursion 下同线程二次进读抛 LockRecursionException；空闲新实例 TryEnterReadLock 传零返回 True |
| 持有普通读锁时尝试升级写锁与升级读锁操作 | EnterWriteLock、TryEnterWriteLock 或升级读进锁方法 | 四种进锁尝试在 NoRecursion 下全部抛 LockRecursionException，不返回 False 也不改变原读锁 |
| 升级读锁 EnterUpgradeable 与退出方法 | EnterUpgradeableReadLock 与对应退出升级读方法 | 进入后按普通读、升级读、写顺序标志依次为假、真、假，CurrentReadCount 为零 |
| 升级读向写锁 EnterWrite 升级与降级路径 | 持纯升级读时 EnterWriteLock，完成后 ExitWriteLock | 升写后写标志与升级读标志同真、普通读假；退出写锁自动降回升级读，独占写者位置不丢 |
| SupportsRecursion 重入 | 构造时传 SupportsRecursion 策略后同线程重复进锁 | 写锁和升级读锁都按层数计数，进两次退一次仍保持持有，必须进出次数相等才彻底释放 |
| ReaderWriterLockSlim 的 Dispose 释放方法 | 无参数实例方法，要求当前线程不持有任何锁状态 | 带锁释放抛同步锁异常且对象仍可用；无锁重复释放幂等，释放后再进锁抛对象已释放异常 |

## 读多写少缓存的原子升级刷新与锁泄漏排查

设想一个 PowerShell 编写的进程内配置缓存或本地元数据索引服务：读操作远多于写操作，大量查询只需要短暂持有普通读锁读取当前字典快照；偶尔配置热加载或缓存过期需要重建索引时，刷新者不能简单地先退出读锁再申请写锁——因为在「先放读、再抢写」的空档里，另一个刷新线程也可能读到旧版本并同时开始重建，造成经典的检查后执行时间窗口竞态（TOCTOU），或者两边互相等待对方的写锁。另一方面，如果所有查询和刷新都直接进写锁，又白白牺牲了多读者并发的意义。

ReaderWriterLockSlim 的升级读锁正是为这条路径设计的：查询者使用 EnterReadLock 与 ExitReadLock；准备刷新的人一开始就走 EnterUpgradeableReadLock 进入升级读。此时普通读者依然可以继续读取旧缓存不受阻塞，但第二个想同时持有升级读锁的人会受到限制。刷新者在升级读里完成查找过期项、准备新对象等前置工作；真正需要替换共享引用时调用 EnterWriteLock 原子升级到写锁，替换完成后先 ExitWriteLock 降回升级读——注意此时升级读还握在手里，其它写者依然进不来，你可以安全地做后续一致性核对，最后再 ExitUpgradeableReadLock 完全退出。实测确认整条链路上三个标志位的切换依次是假真假的起始态、进普通读后的真真、升写后的假真真以及降回后的假真，没有任何时刻出现标志丢失。

在代码落地时最容易写错的有三处。第一，查询者原本只拿了普通读锁，读到一半发现缓存失效就直接调 EnterWriteLock 想就地升写——在默认 NoRecursion 下这会当场抛 LockRecursionException，正确做法是从一开始就用升级读进入，或者在放弃读锁后走重试逻辑。第二，持有升级读的同时又嵌套进入了一层普通读锁，在未退掉这层普通读锁时就去调写升级，实测同样抛 LockRecursionException，必须先把普通读退干净回到纯升级读再升写。第三，清理代码里写裸 while 循环退出递归锁，如果误配 SupportsRecursion 且层数超预算容易卡死，应该像本文脚本一样给每种锁状态写带上限次数的退出循环并各自包 try/catch，最后再用独立 try/catch 包住 Dispose。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$LType = [System.Threading.ReaderWriterLockSlim]
$PolicyType = [System.Threading.LockRecursionPolicy]
$RecErr = 'ERR:System.Threading.LockRecursionException'
$SyncErr = 'ERR:System.Threading.SynchronizationLockException'

function Get-LockRes([scriptblock]$Action) {
  try {
    $v = & $Action
    if ($null -eq $v) { return 'NO_ERR' } else { return 'NO_ERR:' + [string]$v }
  } catch {
    return 'ERR:' + $_.Exception.GetBaseException().GetType().FullName
  }
}

function Close-LockSafe($Lock) {
  for ($i = 0; $i -lt 20; $i++) {
    if ($Lock.IsWriteLockHeld) { try { $Lock.ExitWriteLock() } catch {} } else { break }
  }
  for ($i = 0; $i -lt 20; $i++) {
    if ($Lock.IsUpgradeableReadLockHeld) { try { $Lock.ExitUpgradeableReadLock() } catch {} } else { break }
  }
  for ($i = 0; $i -lt 20; $i++) {
    if ($Lock.IsReadLockHeld) { try { $Lock.ExitReadLock() } catch {} } else { break }
  }
  try { $Lock.Dispose() } catch {}
}

function Format-Flags($Lock) {
  return ([string]$Lock.IsReadLockHeld) + ',' + ([string]$Lock.IsUpgradeableReadLockHeld) + ',' + ([string]$Lock.IsWriteLockHeld)
}

$ok1 = $false
$l = $null
try {
  $l = $LType::new()
  $tryFresh = Get-LockRes { $l.TryEnterReadLock(0) }
  if ($l.IsReadLockHeld) { $l.ExitReadLock() }
  $ok1 = (
    [int]$PolicyType::NoRecursion -eq 0 -and
    [int]$PolicyType::SupportsRecursion -eq 1 -and
    $l.RecursionPolicy.ToString() -eq 'NoRecursion' -and
    $l.CurrentReadCount -eq 0 -and
    $l.WaitingReadCount -eq 0 -and
    $l.WaitingUpgradeCount -eq 0 -and
    $l.WaitingWriteCount -eq 0 -and
    $tryFresh -eq 'NO_ERR:True' -and
    (Format-Flags $l) -eq 'False,False,False'
  )
} catch { $ok1 = $false } finally { if ($null -ne $l) { Close-LockSafe $l } }

$ok2 = $false
$l = $null
try {
  $l = $LType::new()
  $e1 = Get-LockRes { $l.EnterReadLock() }
  $e2 = Get-LockRes { $l.EnterReadLock() }
  $crc2 = $l.CurrentReadCount
  $held2 = $l.IsReadLockHeld
  $x1 = Get-LockRes { $l.ExitReadLock() }
  $heldAfterX1 = $l.IsReadLockHeld
  $x2 = Get-LockRes { $l.ExitReadLock() }
  $ok2 = ($e1 -eq 'NO_ERR' -and $e2 -eq $RecErr -and $crc2 -eq 1 -and $held2 -eq $true -and $x1 -eq 'NO_ERR' -and $heldAfterX1 -eq $false -and $x2 -eq $SyncErr -and $l.IsReadLockHeld -eq $false)
} catch { $ok2 = $false } finally { if ($null -ne $l) { Close-LockSafe $l } }

$ok3 = $false
$l = $null
try {
  $l = $LType::new()
  $null = Get-LockRes { $l.EnterReadLock() }
  $tryW = Get-LockRes { $l.TryEnterWriteLock(0) }
  $tryU = Get-LockRes { $l.TryEnterUpgradeableReadLock(0) }
  $entW = Get-LockRes { $l.EnterWriteLock() }
  $entU = Get-LockRes { $l.EnterUpgradeableReadLock() }
  $flagsMid = Format-Flags $l
  $x = Get-LockRes { $l.ExitReadLock() }
  $ok3 = ($tryW -eq $RecErr -and $tryU -eq $RecErr -and $entW -eq $RecErr -and $entU -eq $RecErr -and $flagsMid -eq 'True,False,False' -and $x -eq 'NO_ERR' -and (Format-Flags $l) -eq 'False,False,False')
} catch { $ok3 = $false } finally { if ($null -ne $l) { Close-LockSafe $l } }

$ok4 = $false
$l = $null
try {
  $l = $LType::new()
  $eu = Get-LockRes { $l.EnterUpgradeableReadLock() }
  $f1 = Format-Flags $l
  $crcU = $l.CurrentReadCount
  $er = Get-LockRes { $l.EnterReadLock() }
  $f2 = Format-Flags $l
  $crcUR = $l.CurrentReadCount
  $xr = Get-LockRes { $l.ExitReadLock() }
  $f3 = Format-Flags $l
  $ew = Get-LockRes { $l.EnterWriteLock() }
  $f4 = Format-Flags $l
  $xw = Get-LockRes { $l.ExitWriteLock() }
  $f5 = Format-Flags $l
  $xu = Get-LockRes { $l.ExitUpgradeableReadLock() }
  $f6 = Format-Flags $l
  $ok4 = ($eu -eq 'NO_ERR' -and $f1 -eq 'False,True,False' -and $crcU -eq 0 -and $er -eq 'NO_ERR' -and $f2 -eq 'True,True,False' -and $crcUR -eq 1 -and $xr -eq 'NO_ERR' -and $f3 -eq 'False,True,False' -and $ew -eq 'NO_ERR' -and $f4 -eq 'False,True,True' -and $xw -eq 'NO_ERR' -and $f5 -eq 'False,True,False' -and $xu -eq 'NO_ERR' -and $f6 -eq 'False,False,False')
} catch { $ok4 = $false } finally { if ($null -ne $l) { Close-LockSafe $l } }

$ok5 = $false
$l = $null
try {
  $l = $LType::new()
  $null = Get-LockRes { $l.EnterWriteLock() }
  $w2 = Get-LockRes { $l.EnterWriteLock() }
  $x1 = Get-LockRes { $l.ExitWriteLock() }
  $wHeldAfterOneExit = $l.IsWriteLockHeld
  $l.EnterUpgradeableReadLock()
  $u2 = Get-LockRes { $l.EnterUpgradeableReadLock() }
  $u2try = Get-LockRes { $l.TryEnterUpgradeableReadLock(0) }
  $xu = Get-LockRes { $l.ExitUpgradeableReadLock() }
  $ok5 = ($w2 -eq $RecErr -and $x1 -eq 'NO_ERR' -and $wHeldAfterOneExit -eq $false -and $u2 -eq $RecErr -and $u2try -eq $RecErr -and $xu -eq 'NO_ERR' -and $l.IsUpgradeableReadLockHeld -eq $false)
} catch { $ok5 = $false } finally { if ($null -ne $l) { Close-LockSafe $l } }

$ok6 = $false
$l = $null
try {
  $l = $LType::new()
  $mR = Get-LockRes { $l.ExitReadLock() }
  $mW = Get-LockRes { $l.ExitWriteLock() }
  $mU = Get-LockRes { $l.ExitUpgradeableReadLock() }
  $tR = Get-LockRes { $l.TryEnterReadLock(-2) }
  $tW = Get-LockRes { $l.TryEnterWriteLock(-2) }
  $tU = Get-LockRes { $l.TryEnterUpgradeableReadLock(-2) }
  $tryFresh = Get-LockRes { $l.TryEnterReadLock(0) }
  $l.ExitReadLock()
  $argErr = 'ERR:System.ArgumentOutOfRangeException'
  $ok6 = ($mR -eq $SyncErr -and $mW -eq $SyncErr -and $mU -eq $SyncErr -and $tR -eq $argErr -and $tW -eq $argErr -and $tU -eq $argErr -and $tryFresh -eq 'NO_ERR:True' -and (Format-Flags $l) -eq 'False,False,False')
} catch { $ok6 = $false } finally { if ($null -ne $l) { Close-LockSafe $l } }

$ok7 = $false
$ld = $null
try {
  $ld = $LType::new()
  $ld.EnterReadLock()
  $heldDisp = Get-LockRes { $ld.Dispose() }
  $exitAfterBadDisp = Get-LockRes { $ld.ExitReadLock() }
  $freeDisp1 = Get-LockRes { $ld.Dispose() }
  $freeDisp2 = Get-LockRes { $ld.Dispose() }
  $enterAfter = Get-LockRes { $ld.EnterReadLock() }
  $tryAfter = Get-LockRes { $ld.TryEnterReadLock(0) }
  $dispErr = 'ERR:System.ObjectDisposedException'
  $ok7 = ($heldDisp -eq $SyncErr -and $exitAfterBadDisp -eq 'NO_ERR' -and $freeDisp1 -eq 'NO_ERR' -and $freeDisp2 -eq 'NO_ERR' -and $enterAfter -eq $dispErr -and $tryAfter -eq $dispErr)
} catch { $ok7 = $false } finally { if ($null -ne $ld) { Close-LockSafe $ld } }

$ok8 = $false
$l = $null
try {
  $l = $LType::new($PolicyType::SupportsRecursion)
  $l.EnterWriteLock()
  $l.EnterWriteLock()
  $wBoth = $l.IsWriteLockHeld
  $l.ExitWriteLock()
  $wAfter1 = $l.IsWriteLockHeld
  $l.ExitWriteLock()
  $wAfter2 = $l.IsWriteLockHeld
  $ok8 = ($l.RecursionPolicy.ToString() -eq 'SupportsRecursion' -and $wBoth -eq $true -and $wAfter1 -eq $true -and $wAfter2 -eq $false)
} catch { $ok8 = $false } finally { if ($null -ne $l) { Close-LockSafe $l } }

$ok9 = $false
$l = $null
try {
  $l = $LType::new($PolicyType::SupportsRecursion)
  $l.EnterUpgradeableReadLock()
  $l.EnterUpgradeableReadLock()
  $uBoth = $l.IsUpgradeableReadLockHeld
  $l.ExitUpgradeableReadLock()
  $uAfter1 = $l.IsUpgradeableReadLockHeld
  $l.ExitUpgradeableReadLock()
  $uAfter2 = $l.IsUpgradeableReadLockHeld
  $ok9 = ($uBoth -eq $true -and $uAfter1 -eq $true -and $uAfter2 -eq $false -and (Format-Flags $l) -eq 'False,False,False')
} catch { $ok9 = $false } finally { if ($null -ne $l) { Close-LockSafe $l } }

$ok10 = $false
$la = $null
$lb = $null
try {
  $la = $LType::new()
  $la.EnterReadLock()
  $plainReadToWrite = Get-LockRes { $la.EnterWriteLock() }
  $la.ExitReadLock()
  $lb = $LType::new()
  $lb.EnterUpgradeableReadLock()
  $lb.EnterWriteLock()
  $inWriteFlags = Format-Flags $lb
  $lb.ExitWriteLock()
  $downgradedFlags = Format-Flags $lb
  $lb.ExitUpgradeableReadLock()
  $ok10 = ($plainReadToWrite -eq $RecErr -and $inWriteFlags -eq 'False,True,True' -and $downgradedFlags -eq 'False,True,False' -and (Format-Flags $lb) -eq 'False,False,False' -and $la.WaitingWriteCount -eq 0)
} catch { $ok10 = $false } finally {
  if ($null -ne $la) { Close-LockSafe $la }
  if ($null -ne $lb) { Close-LockSafe $lb }
}

$pairs = @(
  @('default_policy_and_initial_state', $ok1),
  @('norec_nested_read_rejected', $ok2),
  @('read_holder_all_write_upgrade_calls_throw', $ok3),
  @('upgradeable_lock_flag_truth_table', $ok4),
  @('norec_write_and_upgradeable_reentry_throw', $ok5),
  @('mismatched_exit_and_bad_timeout_errors', $ok6),
  @('dispose_rules_idempotent_and_object_disposed', $ok7),
  @('supports_recursion_write_reentry_counts', $ok8),
  @('supports_recursion_upgradeable_reentry_counts', $ok9),
  @('read_to_write_direct_blocked_upgrade_channel_works', $ok10)
)
foreach ($p in $pairs) { if (-not $p[1]) { exit 1 } }
foreach ($p in $pairs) { Write-Output ($p[0] + '=true') }
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
default_policy_and_initial_state=true
norec_nested_read_rejected=true
read_holder_all_write_upgrade_calls_throw=true
upgradeable_lock_flag_truth_table=true
norec_write_and_upgradeable_reentry_throw=true
mismatched_exit_and_bad_timeout_errors=true
dispose_rules_idempotent_and_object_disposed=true
supports_recursion_write_reentry_counts=true
supports_recursion_upgradeable_reentry_counts=true
read_to_write_direct_blocked_upgrade_channel_works=true
```

![ReaderWriterLockSlim 递归策略与升降级状态机实测 终端实测输出截图](/images/ps-readerwriterlockslim-recursion-upgrade-state-machine-output.png)

basic 脚本的十个检查分别基于全新锁实例运行，每个检查返回一个聚合布尔值，全部成立才输出十行固定后缀为真的键值行。`default_policy_and_initial_state=true` 确认了策略枚举整数值：NoRecursion 对应 0、SupportsRecursion 对应 1，无参构造的策略字符串是 NoRecursion，初始 CurrentReadCount 为 0，三个持有标志全 False，三个等待计数 WaitingReadCount、WaitingUpgradeCount、WaitingWriteCount 全为 0；在空闲实例上调用 TryEnterReadLock 传零得到 NO_ERR:True，退出后标志恢复全 False。`norec_nested_read_rejected=true` 直击「读锁总能重入」的误解：默认锁进一次读锁得到 NO_ERR，同线程第二次 EnterReadLock 返回 ERR 加 System.Threading.LockRecursionException，CurrentReadCount 保持 1 不变，IsReadLockHeld 仍为 True；调用一次 ExitReadLock 后 IsReadLockHeld 立刻变 False，证明第二次根本没进去，再画蛇添足多调一次 ExitReadLock 则得到 SynchronizationLockException。

`read_holder_all_write_upgrade_calls_throw=true` 专门拆穿 Try 前缀与零超时带来的安全感：已经持有普通读锁时，依次执行 TryEnterWriteLock 传零、TryEnterUpgradeableReadLock 传零、EnterWriteLock、EnterUpgradeableReadLock，四个结果字符串全部是 LockRecursionException 而不是 NO_ERR:False。原因是在 .NET 这把锁的状态机里，同线程递归策略检查先于超时计时发生，不是「没抢到所以超时返回 False」，而是「当前持有模式根本不允许该转换所以立即抛策略异常」。四次失败后锁状态纹丝不动仍是 True、False、False，最后一次正常 ExitReadLock 即全部释放。`upgradeable_lock_flag_truth_table=true` 给出了升级读完整真值表：进入升级读后按普通读、升级读、写锁顺序排列的标志串为 False,True,False 且 CurrentReadCount 为 0；在升级读内 EnterReadLock 得到 NO_ERR，标志变 True,True,False 且 CurrentReadCount 变 1；退出普通读后回到 False,True,False；调 EnterWriteLock 升写后标志为 False,True,True（普通读仍 False、写与升级读同 True）；ExitWriteLock 后回到 False,True,False 完成无释放降级；最后 ExitUpgradeableReadLock 后归位全 False。

`norec_write_and_upgradeable_reentry_throw=true` 把 NoRecursion 的禁止范围补全：持有写锁时第二次 EnterWriteLock 抛 LockRecursionException，只退一次写锁 IsWriteLockHeld 就是 False，说明第一次之外的重复进入没有累加计数；持有升级读时第二次 EnterUpgradeableReadLock 以及 TryEnterUpgradeableReadLock 传零同样都抛 LockRecursionException，一次退出后升级读标志即为 False。`mismatched_exit_and_bad_timeout_errors=true` 验证两类参数与配对错误：未持锁调三个 Exit 方法全部抛 SynchronizationLockException；给三个 TryEnter 方法的毫秒参数传小于合法下限的 -2，全部抛 ArgumentOutOfRangeException 而不是进入等待；随后再调 TryEnterReadLock 传零仍返回 True，锁没有被这些失败尝试搞坏。

`dispose_rules_idempotent_and_object_disposed=true` 把释放规则拆成一条清晰时间线：持有读锁时调 Dispose 返回 SynchronizationLockException，紧接着 ExitReadLock 仍然得到 NO_ERR，说明带锁 Dispose 失败并不会销毁锁对象；在无锁状态下第一次和第二次连续 Dispose 都得到 NO_ERR，确认双重释放幂等；释放之后再调 EnterReadLock 和 TryEnterReadLock 传零则都返回 ObjectDisposedException——后者即便有 Try 和零超时也不返回 False，因为已释放对象检查优先于抢锁逻辑。`supports_recursion_write_reentry_counts=true` 与 `supports_recursion_upgradeable_reentry_counts=true` 对照 SupportsRecursion 模式：策略名精确为 SupportsRecursion，连续两次进写锁后标志 True，退一次后依然 True，退第二次才变 False；连续两次进升级读锁也呈现相同的 True、True、False 序列。最后 `read_to_write_direct_blocked_upgrade_channel_works=true` 把两条路径并排对比：普通读持有者直接进写锁抛 LockRecursionException，而走升级读通道进写锁再降回再退出，全程标志切换精准且等待写计数保持 0。

## 常见报错与排查对照

在 PowerShell 5.1 里排查 ReaderWriterLockSlim 异常时，第一原则是先剥掉 MethodInvocationException 外层包装看基础异常类型，再对照当前线程已持有的锁模式。下表八种情况覆盖了最常被误判为返回 False、死锁或对象已销毁的真实报错。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 默认策略下第二次进读锁抛重入异常 | 默认 NoRecursion 策略禁止任何形式的同线程读锁重入 | 改用 SupportsRecursion 构造并保证进出次数相等，或确保每层读锁只进一次 |
| TryEnter 传零仍抛而非返回 False | 同线程递归策略冲突在超时等待检查之前直接拒绝 | 不要靠 catch 当超时处理，先确认当前线程未持有冲突锁模式 |
| catch 到的类型全是包装异常 | PowerShell 调用 .NET 方法失败时外层统一包装成方法调用异常 | 断言底层类型时读取基础异常的完整类型名而非外层类型名 |
| 升级读时判断读锁属性得 False | 升级读是独立标志位，不算普通读锁持有状态 | 需要判断升级读持有情况时读取专用的升级读持有标志 |
| 升级读升写后普通读标志仍为 False | 从升级读升写只增加写锁持有层，不进入普通读计数 | 判断当前是否持写锁看写锁标志，不要用普通读标志推断 |
| Dispose 抛异常后不敢再使用锁 | 误以为 Dispose 抛错后对象已半销毁无法继续退出锁 | 捕获 SynchronizationLockException 后正常退出所有锁再重新 Dispose |
| 无锁状态下重复释放担心二次报错 | 把 Release 类习惯的异常风险套到 Dispose 上 | 实测重复 Dispose 幂等无害，可放心在 finally 兜底调用 |
| 递归策略下退一次锁仍未完全释放 | SupportsRecursion 按进入层数记账，外层仍持有一层锁 | 成对编写进出代码，或在 finally 里用带上限循环按标志退出 |

## 递归读计数陷阱与复杂嵌套升降级边界

basic 验证了单步标准状态迁移，但真实锁代码经常把多种模式叠在同一个线程调用栈里：外层帮助方法拿了升级读，内层方法又进一层普通读，或者开启 SupportsRecursion 后跨方法递归重入。进阶脚本在十个全新实例场景里测量这些组合嵌套的真实结果，包括 CurrentReadCount 在递归读下的反直觉数字、升级读内套普通读后为什么不能直接升写、写锁内再进升级读在不同策略下的差异，以及释放后进入方法与退出方法报错类型的分叉。

所有测试依然是严格单线程、进程内即时执行，只使用零毫秒超时或合法参数，每个用例独立创建实例并在 finally 中执行有限次数的清理，没有任何跨场景状态泄漏。通过这十组结果，你可以把「谁能和谁嵌套、哪一层挡住了哪一步、退几次才真正释放」梳理成一张可以直接写进团队代码规范的判定表。

```powershell
$ErrorActionPreference = 'Stop'
$LType = [System.Threading.ReaderWriterLockSlim]
$PolicyType = [System.Threading.LockRecursionPolicy]
$RecErr = 'ERR:System.Threading.LockRecursionException'
$SyncErr = 'ERR:System.Threading.SynchronizationLockException'

function Get-LockRes([scriptblock]$Action) {
  try {
    $v = & $Action
    if ($null -eq $v) { return 'NO_ERR' } else { return 'NO_ERR:' + [string]$v }
  } catch {
    return 'ERR:' + $_.Exception.GetBaseException().GetType().FullName
  }
}

function Close-LockSafe($Lock) {
  for ($i = 0; $i -lt 20; $i++) {
    if ($Lock.IsWriteLockHeld) { try { $Lock.ExitWriteLock() } catch {} } else { break }
  }
  for ($i = 0; $i -lt 20; $i++) {
    if ($Lock.IsUpgradeableReadLockHeld) { try { $Lock.ExitUpgradeableReadLock() } catch {} } else { break }
  }
  for ($i = 0; $i -lt 20; $i++) {
    if ($Lock.IsReadLockHeld) { try { $Lock.ExitReadLock() } catch {} } else { break }
  }
  try { $Lock.Dispose() } catch {}
}

function Format-Flags($Lock) {
  return ([string]$Lock.IsReadLockHeld) + ',' + ([string]$Lock.IsUpgradeableReadLockHeld) + ',' + ([string]$Lock.IsWriteLockHeld)
}

$ok1 = $false
$l = $null
try {
  $l = $LType::new($PolicyType::SupportsRecursion)
  $l.EnterReadLock()
  $l.EnterReadLock()
  $s1 = [string]$l.CurrentReadCount + ':' + [string]$l.IsReadLockHeld
  $l.ExitReadLock()
  $s2 = [string]$l.CurrentReadCount + ':' + [string]$l.IsReadLockHeld
  $l.ExitReadLock()
  $s3 = [string]$l.CurrentReadCount + ':' + [string]$l.IsReadLockHeld
  $ok1 = ($s1 -eq '1:True' -and $s2 -eq '1:True' -and $s3 -eq '0:False')
} catch { $ok1 = $false } finally { if ($null -ne $l) { Close-LockSafe $l } }

$ok2 = $false
$l = $null
try {
  $l = $LType::new($PolicyType::SupportsRecursion)
  $l.EnterUpgradeableReadLock()
  $l.EnterWriteLock()
  $l.EnterWriteLock()
  $midFlags = Format-Flags $l
  $l.ExitWriteLock()
  $afterOneW = Format-Flags $l
  $l.ExitWriteLock()
  $afterTwoW = Format-Flags $l
  $l.ExitUpgradeableReadLock()
  $ok2 = ($midFlags -eq 'False,True,True' -and $afterOneW -eq 'False,True,True' -and $afterTwoW -eq 'False,True,False' -and (Format-Flags $l) -eq 'False,False,False')
} catch { $ok2 = $false } finally { if ($null -ne $l) { Close-LockSafe $l } }

$ok3 = $false
$l = $null
try {
  $l = $LType::new()
  $l.EnterUpgradeableReadLock()
  $rInU = Get-LockRes { $l.EnterReadLock() }
  $tryRInU = Get-LockRes { $l.TryEnterReadLock(0) }
  $wFromUR = Get-LockRes { $l.TryEnterWriteLock(0) }
  $flagsWhileUR = Format-Flags $l
  $l.ExitReadLock()
  $wFromPureU = Get-LockRes { $l.TryEnterWriteLock(0) }
  $flagsUW = Format-Flags $l
  $l.ExitWriteLock()
  $flagsBackToU = Format-Flags $l
  $l.ExitUpgradeableReadLock()
  $ok3 = ($rInU -eq 'NO_ERR' -and $tryRInU -eq $RecErr -and $wFromUR -eq $RecErr -and $flagsWhileUR -eq 'True,True,False' -and $wFromPureU -eq 'NO_ERR:True' -and $flagsUW -eq 'False,True,True' -and $flagsBackToU -eq 'False,True,False' -and (Format-Flags $l) -eq 'False,False,False')
} catch { $ok3 = $false } finally { if ($null -ne $l) { Close-LockSafe $l } }

$ok4 = $false
$l = $null
try {
  $l = $LType::new()
  $l.EnterUpgradeableReadLock()
  $w1 = Get-LockRes { $l.EnterWriteLock() }
  $wRecInUW = Get-LockRes { $l.TryEnterWriteLock(0) }
  $flagsInUW = Format-Flags $l
  $l.ExitWriteLock()
  $tFromU = Get-LockRes { $l.TryEnterWriteLock(0) }
  $l.ExitWriteLock()
  $u2 = Get-LockRes { $l.EnterUpgradeableReadLock() }
  $l.ExitUpgradeableReadLock()
  $ok4 = ($w1 -eq 'NO_ERR' -and $wRecInUW -eq $RecErr -and $flagsInUW -eq 'False,True,True' -and $tFromU -eq 'NO_ERR:True' -and $u2 -eq $RecErr -and (Format-Flags $l) -eq 'False,False,False')
} catch { $ok4 = $false } finally { if ($null -ne $l) { Close-LockSafe $l } }

$ok5 = $false
$l = $null
try {
  $l = $LType::new()
  $l.EnterWriteLock()
  $rFromW = Get-LockRes { $l.EnterReadLock() }
  $uFromW = Get-LockRes { $l.EnterUpgradeableReadLock() }
  $wFromWTry = Get-LockRes { $l.TryEnterWriteLock(0) }
  $flagsInW = Format-Flags $l
  $l.ExitWriteLock()
  $ok5 = ($rFromW -eq $RecErr -and $uFromW -eq $RecErr -and $wFromWTry -eq $RecErr -and $flagsInW -eq 'False,False,True' -and (Format-Flags $l) -eq 'False,False,False')
} catch { $ok5 = $false } finally { if ($null -ne $l) { Close-LockSafe $l } }

$ok6 = $false
$l = $null
try {
  $l = $LType::new($PolicyType::SupportsRecursion)
  $l.EnterWriteLock()
  $uInW = Get-LockRes { $l.TryEnterUpgradeableReadLock(0) }
  $flagsAfterUInW = Format-Flags $l
  $l.ExitUpgradeableReadLock()
  $l.ExitWriteLock()
  $ok6 = ($uInW -eq 'NO_ERR:True' -and $flagsAfterUInW -eq 'False,True,True' -and (Format-Flags $l) -eq 'False,False,False')
} catch { $ok6 = $false } finally { if ($null -ne $l) { Close-LockSafe $l } }

$ok7 = $false
$l = $null
try {
  $l = $LType::new()
  $l.EnterUpgradeableReadLock()
  $rUp = Get-LockRes { $l.EnterUpgradeableReadLock() }
  $l.ExitUpgradeableReadLock()
  $l.Dispose()
  $l2 = $LType::new()
  $l2.EnterUpgradeableReadLock()
  $l2.EnterReadLock()
  $dispWithBoth = Get-LockRes { $l2.Dispose() }
  $stillWorks = $l2.IsUpgradeableReadLockHeld -and $l2.IsReadLockHeld
  $l2.ExitReadLock()
  $l2.ExitUpgradeableReadLock()
  $dispNow = Get-LockRes { $l2.Dispose() }
  $l2.Dispose()
  $ok7 = ($rUp -eq $RecErr -and $dispWithBoth -eq $SyncErr -and $stillWorks -and $dispNow -eq 'NO_ERR')
} catch { $ok7 = $false } finally { if ($null -ne $l) { Close-LockSafe $l } }

$ok8 = $false
$l = $null
try {
  $l = $LType::new()
  $l.Dispose()
  $enterErrs = @(
    (Get-LockRes { $l.EnterWriteLock() }),
    (Get-LockRes { $l.EnterUpgradeableReadLock() }),
    (Get-LockRes { $l.TryEnterWriteLock(0) }),
    (Get-LockRes { $l.TryEnterUpgradeableReadLock(0) })
  )
  $exitErrs = @(
    (Get-LockRes { $l.ExitReadLock() }),
    (Get-LockRes { $l.ExitWriteLock() }),
    (Get-LockRes { $l.ExitUpgradeableReadLock() })
  )
  $od = 'ERR:System.ObjectDisposedException'
  $allOk = $true
  foreach ($e in $enterErrs) { if ($e -ne $od) { $allOk = $false } }
  foreach ($e in $exitErrs) { if ($e -ne $SyncErr) { $allOk = $false } }
  $ok8 = $allOk
} catch { $ok8 = $false }

$ok9 = $false
$l = $null
try {
  $l = $LType::new()
  $l.EnterUpgradeableReadLock()
  $l.EnterReadLock()
  $rc1 = $l.CurrentReadCount
  $l.ExitReadLock()
  $rc2 = $l.CurrentReadCount
  $uStill = $l.IsUpgradeableReadLockHeld
  $wFromU = Get-LockRes { $l.TryEnterWriteLock(0) }
  $wHeldNow = $l.IsWriteLockHeld
  $uStillNow = $l.IsUpgradeableReadLockHeld
  $l.ExitWriteLock()
  $l.ExitUpgradeableReadLock()
  $ok9 = ($rc1 -eq 1 -and $rc2 -eq 0 -and $uStill -eq $true -and $wFromU -eq 'NO_ERR:True' -and $wHeldNow -eq $true -and $uStillNow -eq $true -and (Format-Flags $l) -eq 'False,False,False')
} catch { $ok9 = $false } finally { if ($null -ne $l) { Close-LockSafe $l } }

$ok10 = $false
$l = $null
try {
  $l = $LType::new()
  $l.EnterUpgradeableReadLock()
  $ok10 = (
    $l.WaitingReadCount -eq 0 -and
    $l.WaitingUpgradeCount -eq 0 -and
    $l.WaitingWriteCount -eq 0 -and
    $l.CurrentReadCount -eq 0 -and
    $l.IsReadLockHeld -eq $false -and
    $l.IsUpgradeableReadLockHeld -eq $true -and
    $l.RecursionPolicy -eq [System.Threading.LockRecursionPolicy]::NoRecursion
  )
  $l.ExitUpgradeableReadLock()
} catch { $ok10 = $false } finally { if ($null -ne $l) { Close-LockSafe $l } }

$pairs = @(
  @('supp_rec_currentreadcount_unique_threads', $ok1),
  @('supp_rec_nested_write_inside_upgradeable', $ok2),
  @('nested_plain_read_blocks_write_upgrade_until_exit', $ok3),
  @('upgrade_channel_no_rec_write_and_reupgrade_path', $ok4),
  @('write_holder_cannot_enter_read_or_upgrade', $ok5),
  @('supp_rec_write_enter_upgradeable_allowed', $ok6),
  @('dispose_with_upgrade_and_read_holds_intact', $ok7),
  @('disposed_enter_vs_exit_error_split', $ok8),
  @('upgradeable_exit_plain_read_then_write_upgrade', $ok9),
  @('upgradeable_counters_and_policy_invariants', $ok10)
)
foreach ($p in $pairs) { if (-not $p[1]) { exit 1 } }
foreach ($p in $pairs) { Write-Output ($p[0] + '=true') }
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
supp_rec_currentreadcount_unique_threads=true
supp_rec_nested_write_inside_upgradeable=true
nested_plain_read_blocks_write_upgrade_until_exit=true
upgrade_channel_no_rec_write_and_reupgrade_path=true
write_holder_cannot_enter_read_or_upgrade=true
supp_rec_write_enter_upgradeable_allowed=true
dispose_with_upgrade_and_read_holds_intact=true
disposed_enter_vs_exit_error_split=true
upgradeable_exit_plain_read_then_write_upgrade=true
upgradeable_counters_and_policy_invariants=true
```

`supp_rec_currentreadcount_unique_threads=true` 揭示了 CurrentReadCount 最容易被误读的地方。在 SupportsRecursion 实例上同一线程连续调用两次 EnterReadLock，每次记录「CurrentReadCount 冒号 IsReadLockHeld」三个快照，结果依次是 1:True、退一次后 1:True、退第二次后 0:False。也就是说 CurrentReadCount 并不是当前线程的递归层数——递归两次它还是 1，退掉一层递归后它仍然保持不变；它反映的是处于读模式的线程计数视角，真正判断当前线程是不是还握着读锁必须看 IsReadLockHeld。如果监控代码用 CurrentReadCount 去推算递归剩余层数来决定要不要继续 ExitReadLock，就会早早退出或漏退。

`supp_rec_nested_write_inside_upgradeable=true` 演示 SupportsRecursion 下升级读套递归写：先进入升级读，再连续两次进写锁，此时标志串（普通读、升级读、写）为 False,True,True；第一次 ExitWriteLock 后写锁仍持有所以仍是 False,True,True；第二次 ExitWriteLock 后写锁才释放变成 False,True,False（稳稳降回升级读）；最后退出升级读后全 False。`upgradeable_exit_plain_read_then_write_upgrade=true` 则在 NoRecursion 下验证先退普通读再升写的路径：同时持升级读和一层普通读时 CurrentReadCount 为 1，退出普通读后 CurrentReadCount 归零而升级读标志仍为 True，接着 TryEnterWriteLock 传零返回 True 并成功进入写锁（写标志为 True 且升级读仍 True），随后正常退出写锁与升级读，所有状态归零。

`nested_plain_read_blocks_write_upgrade_until_exit=true` 和 `upgrade_channel_no_rec_write_and_reupgrade_path=true` 是本篇新挖出的两个 NoRecursion 精细边界。前者从纯升级读进入一层普通读成功（NO_ERR），但紧接着在同时持有升级读与普通读时再调 TryEnterReadLock 传零，结果抛 LockRecursionException——所谓「升级读里允许进普通读」只允许再多一层普通读，绝不代表在已持有普通读的基础上还能继续递归普通读；更妙的是此时直接调 TryEnterWriteLock 传零也抛 LockRecursionException，标志保持 True,True,False，因为手里还握着普通读层；只有先 ExitReadLock 退掉普通读回到纯升级读后，TryEnterWriteLock 传零才返回 True，标志变 False,True,True，退写后回到 False,True,False，最后退升级读归零。后者进一步显示即便已经从升级读成功升到了写锁（处于升级读加写锁共存状态），在 NoRecursion 下再调 TryEnterWriteLock 传零依然抛 LockRecursionException 而不是返回 True，写锁层数不会因为走了升级通道就允许同线程递归；退掉写锁回到纯升级读后再次 TryEnterWriteLock 传零又恢复成功，接着在底层原始升级读仍未放掉的情况下再调一次 EnterUpgradeableReadLock，结果依然返回 LockRecursionException，最后退出那一层原始升级读后所有标志归零。这说明这两次升写又降级自始至终都没有释放过最初持有的升级读锁，而 NoRecursion 每一步检查的都是当前瞬间已持有的锁模式集合，而不是你最早是从哪个方法门进来的。

`write_holder_cannot_enter_read_or_upgrade=true` 与 `supp_rec_write_enter_upgradeable_allowed=true` 把写锁持有者的两条岔路对照得很清楚。默认 NoRecursion 下持有写锁时，尝试 EnterReadLock、EnterUpgradeableReadLock 以及 TryEnterWriteLock 传零全部抛 LockRecursionException，标志保持 False,False,True 不变，退出一次写锁即全部释放——也就是说写锁内不能再往里拿普通读锁或升级读锁，因为写锁本身已经是最高独占级别，反向嵌套被视为递归冲突。而在 SupportsRecursion 下持有写锁时调用 TryEnterUpgradeableReadLock 传零却实测返回 NO_ERR:True，标志变为 False,True,True，随后先退出升级读再退出写锁后全部归零。这种同一组合在两种策略下结果相反的差异说明：开启 SupportsRecursion 后必须更加小心不同锁模式混用造成的退锁顺序，切忌凭在默认模式下的报错经验推测放开递归后的行为。最后三项处理释放与计数器不变量。`dispose_with_upgrade_and_read_holds_intact=true` 显示同时持有升级读和普通读时调 Dispose 抛 SynchronizationLockException，捕获后两个锁标志仍然都是 True（对象完好未销毁），按序退出普通读和升级读之后再次 Dispose 得到 NO_ERR，连第三次调用 Dispose 也不抛错；与基本检查里只持一层读锁的情况一致，任何残余锁都会阻止释放但不破坏对象。`disposed_enter_vs_exit_error_split=true` 则给出一个非常实用的异常分类细节：锁已经彻底 Dispose 之后，四种进入类方法（两种 Enter 和两种带零超时的 TryEnter）统一抛 ObjectDisposedException，而三种 Exit 方法统一抛 SynchronizationLockException——因为进入路径先检查对象是否已释放，而退出路径先检查当前线程有没有持有对应锁，排错时看到退出方法报 SynchronizationLockException 不要误判锁一定还活着。`upgradeable_counters_and_policy_invariants=true` 最后复核纯升级读期间的计数器状态：三个等待计数都为 0，CurrentReadCount 为 0，普通读标志 False、升级读标志 True，且锁策略严格等于 NoRecursion 枚举值。

## 注意事项与适用边界

- PowerShell 5.1 中捕获 .NET 方法异常时外层常为 MethodInvocationException，判断真实错误类型必须取 GetBaseException 后的完整类型名，且不要输出含本地化的异常消息文本。
- ReaderWriterLockSlim 不可带锁释放但失败后可继续使用；清理代码应给每种退出锁循环加上最大次数上限并各自捕获异常，避免极端残留状态下无限循环或 finally 再次抛错。
- CurrentReadCount 在同线程递归读时不会按层数递增，不可用它作为递归退出次数依据；是否仍需调用 ExitReadLock 应判断 IsReadLockHeld 或自行维护进入计数。
- 本文所有结论均在单线程、零超时立即返回条件下测得；多线程高争用下升级锁排队与唤醒顺序受等待者影响，跨线程场景仍应避免普通读锁内直接请求写锁。

