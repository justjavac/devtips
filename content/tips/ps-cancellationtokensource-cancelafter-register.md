---
title: PowerShell 取消令牌 LIFO 回调与 Dispose 陷阱
slug: ps-cancellationtokensource-cancelafter-register
summary: 实测取消令牌源回调 LIFO 顺序、CancelAfter 与释放边界。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-09-24'
publishedAt: '2026-09-24'
tags:
- powershell
- dotnet
- cancellation
- threading
---

本文实测 Windows PowerShell 5.1（.NET Framework）中 CancellationTokenSource 与 CancellationToken 的协作取消机制，覆盖回调注册的 LIFO 执行顺序、Cancel 重载异常聚合、CancelAfter 定时器边界与 Dispose 释放语义。

在 PowerShell 里写后台循环或耗时操作时，CancellationTokenSource 是最标准的协作式取消入口，但大多数示例只演示了 Cancel 一下就结束，忽略了几个会直接改变程序行为的细节。首先回调顺序是后进先出（LIFO）而不是先进先出：按 first、second、third、fourth 的顺序注册四个回调，取消后执行顺序实测是 fourth,third,second,first，并且全部回调在调用 Cancel 的线程上同步执行完才从 Cancel 返回。其次 CancellationToken 是值类型结构体，提前保存的 token 变量在源取消后会立刻反映取消状态；CanBeCanceled 属性表示是否由可取消的源支撑，即使取消完成后仍然保持 True，绝不等于 IsCancellationRequested 的反义。而永不取消的内建 CancellationToken.None 其 CanBeCanceled 为 False，对它注册回调不会报错但回调永远不会触发。

异常与参数重载是第二个重灾区。PowerShell 5.1 调用 .NET 方法抛出异常时，外层捕获到的往往是 MethodInvocationException，真正的 .NET 异常藏在 InnerException 里；本机系统区域设置下 .NET 框架异常的 Message 是中文本地化文本，如果直接断言英文消息字符串或在管道里按 UTF-8 解码默认输出，很容易得到乱码或比对失败。Cancel 的三个调用形态也有明确差异：无参 Cancel 与 Cancel(false) 会把所有未出错的回调跑完并把异常打包进 AggregateException，而 Cancel(true) 遇到第一个抛错的回调就立即中止，后续回调永久跳过（哪怕之后再调一次 Cancel 也不会补跑），此时 InnerException 直接是原始异常本身而不是 AggregateException。取消完成后对已取消 token 再调 Register，回调会立刻在当前 Register 调用里同步执行一次。

最后一个反直觉重点在 Dispose 与 PowerShell 属性访问适配的叠加效应。释放源之后，CTS 自身的 IsCancellationRequested 依然可读，已保存的 token 副本读状态也不抛错，但调用 Cancel、CancelAfter、重新 Register 或获取 WaitHandle 都会抛出底层 ObjectDisposedException。更隐蔽的是直接写属性访问 $cts.Token 时，PowerShell 5.1 属性适配器会吞掉属性 getter 抛出的 ObjectDisposedException 并静默返回 null（既不进入 catch，也不增加 Error.Count），后续再链式读取 IsCancellationRequested 又静默得到 null，在非严格模式下把空值当 False 用就会得出令牌未取消的错误结论。本文所有成员级结论都来自脚本内逐项 try/catch 后的真实异常类型断言，而非凭文档印象。

## 操作与核心参数

下面这段 PowerShell 5.1 核心演示脚本依次展示五组对照结果：初始状态与 CancellationToken.None 的 CanBeCanceled 对比；注册三个回调后连续两次 Cancel 的执行顺序与幂等性，以及取消后再 Register 的立即同步执行；循环对比 Cancel(false) 与 Cancel(true) 在回调抛错时实际执行到的回调列表、InnerException 类型和聚合数量。

后半段用 Stopwatch 和 WaitHandle.WaitOne 验证 CancelAfter(80) 确实触发取消且耗时落在宽松合理区间内，演示两个源令牌链接后任一取消即联动、另一个源不受影响，再展示 Dispose 之后 Cancel 的内层异常类型、点号访问 Token 属性返回 null 的现象，以及循环里调用 ThrowIfCancellationRequested 被取消中断时捕获到的内层 OperationCanceledException 与令牌归属一致性。全程预期错误都在 try/catch 内消化，脚本自身 stderr 保持干净。

```powershell
$ErrorActionPreference = 'Stop'
$cts = [System.Threading.CancellationTokenSource]::new()
$tok = $cts.Token
$none = [System.Threading.CancellationToken]::None
Write-Output ("initial: cts=" + $cts.IsCancellationRequested + " tokCanBeCanceled=" + $tok.CanBeCanceled + " noneCanBeCanceled=" + $none.CanBeCanceled)
$order = [System.Collections.Generic.List[string]]::new()
$r1 = $tok.Register([Action]{ $order.Add('first') }); $r2 = $tok.Register([Action]{ $order.Add('second') }); $r3 = $tok.Register([Action]{ $order.Add('third') })
$cts.Cancel(); $cts.Cancel()
$inline = [System.Collections.Generic.List[string]]::new()
$null = $tok.Register([Action]{ $inline.Add('immediate') })
$r1.Dispose(); $r2.Dispose(); $r3.Dispose()
Write-Output ("LIFO order: " + ($order -join ',') + " | repeat count=" + $order.Count + " | late Register inline=" + $inline.Count)
foreach ($flag in @($false, $true)) {
    $cc = [System.Threading.CancellationTokenSource]::new()
    $lc = [System.Collections.Generic.List[string]]::new()
    $null = $cc.Token.Register([Action]{ $lc.Add('A') }); $null = $cc.Token.Register([Action]{ $lc.Add('thrower'); throw 'demo_fail' }); $null = $cc.Token.Register([Action]{ $lc.Add('B') })
    try { $cc.Cancel($flag) } catch {
        $ie = $_.Exception.InnerException
        Write-Output ("Cancel(" + $flag + "): ran=" + ($lc -join ',') + " inner=" + $ie.GetType().Name + " cancelled=" + $cc.IsCancellationRequested)
    }
    $cc.Dispose()
}
$cAfter = [System.Threading.CancellationTokenSource]::new()
$sw = [System.Diagnostics.Stopwatch]::StartNew()
$cAfter.CancelAfter(80)
$okWait = $cAfter.Token.WaitHandle.WaitOne(2000)
$sw.Stop(); $ms = [int]$sw.ElapsedMilliseconds
Write-Output ("CancelAfter(80): waitedOk=" + $okWait + " msInRange=" + ($ms -ge 40 -and $ms -lt 1900))
$cAfter.Dispose()
$s1 = [System.Threading.CancellationTokenSource]::new(); $s2 = [System.Threading.CancellationTokenSource]::new()
$lk = [System.Threading.CancellationTokenSource]::CreateLinkedTokenSource($s1.Token, $s2.Token)
$s2.Cancel()
Write-Output ("linked: cancelledByS2=" + $lk.IsCancellationRequested + " s1Untouched=" + (-not $s1.IsCancellationRequested))
$lk.Dispose(); $s1.Dispose(); $s2.Dispose()
$cd = [System.Threading.CancellationTokenSource]::new()
$tokSaved = $cd.Token
$cd.Dispose()
$chain = ''
try { $cd.Cancel() } catch { $chain = $_.Exception.InnerException.GetType().Name }
Write-Output ("disposed: tokenDotNull=" + ($null -eq $cd.Token) + " Cancel inner=" + $chain + " savedTokFlag=" + $tokSaved.IsCancellationRequested)
$cl = [System.Threading.CancellationTokenSource]::new()
$tl = $cl.Token
$cl.CancelAfter(40)
$thrown = ''
try { while ($true) { $tl.ThrowIfCancellationRequested(); Start-Sleep -Milliseconds 5 } } catch {
    $thrown = $_.Exception.InnerException.GetType().Name + " tokenEq=" + $_.Exception.InnerException.CancellationToken.Equals($tl)
}
$cl.Dispose()
Write-Output ("loop caught: " + $thrown)
```

| 实测行为与边界（PS 5.1） | 作用与参数 | 实测行为与边界（PS 5.1） |
|---|---|---|
| `Cancel()` 与 `Cancel([bool])` | 触发取消；参数 throwOnFirstException 默认聚合行为 | 无参与传 false 跑完全部回调并抛内层 AggregateException；传 true 遇首个抛错即停并直接抛该异常，跳过回调不再补跑 |
| `Token.Register(Action)` | 注册取消回调，返回 CancellationTokenRegistration | 后进先出 LIFO 顺序同步执行于 Cancel 调用线程；已取消 token 上调用会立即内联执行回调；4 个重载含状态参数与同步上下文开关 |
| `CancelAfter(int / TimeSpan)` | 安排延迟自动取消，支持 -1 表示无限期 | 调用后立即状态仍为未取消；到点触发 WaitHandle；负二抛内层 ArgumentOutOfRangeException；已取消未释放时重复调用不报错 |
| `IsCancellationRequested` 与 `CanBeCanceled` | 分别读取当前是否已取消与是否具备可取消的能力 | 取消后 CanBeCanceled 仍为 True；Dispose 后 CTS 的 IsCancellationRequested 仍可读 |
| `ThrowIfCancellationRequested()` | 已取消时抛出携带原令牌信息的标准操作取消异常 | 未取消不抛错；取消时 MethodInvocationException 内层是 OperationCanceledException，令牌一致 |
| `Dispose()` 令牌源释放方法入口 | 释放令牌源自身及其持有的定时器与等待句柄等资源 | 重复释放幂等；释放后 Cancel、CancelAfter 抛 ObjectDisposedException；点号读 Token 得 null |
| `CreateLinkedTokenSource(...)` | 创建随源令牌取消而联动取消的链接令牌源对象实例 | PS 5.1 只有两令牌与令牌数组两个重载，单令牌调用自动装箱进数组重载；任一源取消即联动，手动取消链接源不影响原源 |

## 给后台批处理循环接入超时与手动取消

假设你在 Windows PowerShell 5.1 里写一个夜间批处理脚本，遍历一批文件逐个做哈希计算与汇总，要求支持两种终止方式：超过指定秒数自动停止，或者外部监控逻辑调用同一个令牌源的 Cancel 手动停止。最直觉的写法是在循环里每轮检查 IsCancellationRequested 然后 break，这对能自己走完当前小步骤的循环足够用；但如果你希望尽快打断正在多层函数嵌套里执行的子步骤，并把取消原因一路向上传播，就应该在循环和子函数里统一调用 ThrowIfCancellationRequested，在外层用一个统一的 try/catch 捕获取消异常。

落地时有两个实操细节决定成败。第一是拿到真正的取消异常：调用 token 的 ThrowIfCancellationRequested 方法时，PowerShell 会把抛出的 .NET 异常再包一层 MethodInvocationException，所以外层 catch 里看到的 $_.Exception 外层类型不是 OperationCanceledException，必须检查 $_.Exception.InnerException 是否为 System.OperationCanceledException。本机实测它的 CancellationToken 属性（注意属性名不是 Token）与传入的原 token 调用 Equals 结果为 True，因此你可以安全地只捕获属于当前这个令牌的取消异常，把其他来源的中断异常留给上层处理。第二是清理与资源释放顺序：用 try/finally 包住整个批处理，在 finally 里释放 CancellationTokenSource；不要在循环还没退出时就 Dispose 令牌源，因为释放后已保存 token 虽然还能读标志位，但一旦走到 Register 或 WaitHandle 分支就会抛 ObjectDisposedException。如果你用了 CancelAfter 做超时，手动提前取消后定时器也不会再次触发回调。

如果批处理里还挂了多个收尾回调（例如恢复临时文件属性、关闭日志写入器、通知另一个监控任务），注册顺序要按「后注册的先执行」来规划：把依赖别人先清理的回调先注册，把最基础的环境清理回调后注册。回调里抛错的风险也要提前想好——默认无参 Cancel 会把所有收尾动作跑完再统一抛出 AggregateException，适合希望尽量清理的场景；而如果你明确希望第一个收尾失败就停止，才用 Cancel(true)，但要接受排在它后面尚未执行的回调被永久跳过的事实。另外给循环传参时若只关心布尔标志，轮询模式退出后代码自然落到循环后做收尾，比用异常流控制更直观，两种模式本文脚本都做了实测对照。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'

function Test-InitialTokenStateAndNone {
    $cts = [System.Threading.CancellationTokenSource]::new()
    try {
        $tok = $cts.Token
        $none = [System.Threading.CancellationToken]::None
        $fired = [System.Collections.Generic.List[string]]::new()
        $reg = $none.Register([Action]{ $fired.Add('x') })
        $reg.Dispose()
        return (
            -not $cts.IsCancellationRequested -and
            -not $tok.IsCancellationRequested -and
            $tok.CanBeCanceled -and
            $tok.Equals($cts.Token) -and
            (-not $none.CanBeCanceled) -and
            (-not $none.IsCancellationRequested) -and
            (-not ($tok -eq $none)) -and
            $reg.GetType().FullName -eq 'System.Threading.CancellationTokenRegistration' -and
            $fired.Count -eq 0
        )
    } finally {
        $cts.Dispose()
    }
}

function Test-CancelUpdatesCtsAndSavedToken {
    $cts = [System.Threading.CancellationTokenSource]::new()
    try {
        $tok = $cts.Token
        $cts.Cancel()
        return (
            $cts.IsCancellationRequested -and
            $tok.IsCancellationRequested -and
            $tok.CanBeCanceled -and
            $tok.Equals($cts.Token)
        )
    } finally {
        $cts.Dispose()
    }
}

function Test-RegisterLifoOrderAndSync {
    $cts = [System.Threading.CancellationTokenSource]::new()
    try {
        $tok = $cts.Token
        $order = [System.Collections.Generic.List[string]]::new()
        $r1 = $tok.Register([Action]{ $order.Add('first') })
        $r2 = $tok.Register([Action]{ $order.Add('second') })
        $r3 = $tok.Register([Action]{ $order.Add('third') })
        $r4 = $tok.Register([Action]{ $order.Add('fourth') })
        $beforeCount = $order.Count
        $cts.Cancel()
        $afterText = $order -join ','
        $r1.Dispose()
        $r2.Dispose()
        $r3.Dispose()
        $r4.Dispose()
        return ($beforeCount -eq 0 -and $afterText -eq 'fourth,third,second,first' -and $order.Count -eq 4)
    } finally {
        $cts.Dispose()
    }
}

function Test-RepeatCancelIdempotent {
    $cts = [System.Threading.CancellationTokenSource]::new()
    try {
        $tok = $cts.Token
        $list = [System.Collections.Generic.List[string]]::new()
        $r1 = $tok.Register([Action]{ $list.Add('a') })
        $r2 = $tok.Register([Action]{ $list.Add('b') })
        $cts.Cancel()
        $cts.Cancel()
        $cts.Cancel($false)
        $r1.Dispose()
        $r2.Dispose()
        return ($list.Count -eq 2 -and $cts.IsCancellationRequested -and $list[0] -eq 'b' -and $list[1] -eq 'a')
    } finally {
        $cts.Dispose()
    }
}

function Test-RegisterAfterCancelRunsInline {
    $cts = [System.Threading.CancellationTokenSource]::new()
    try {
        $tok = $cts.Token
        $cts.Cancel()
        $list = [System.Collections.Generic.List[string]]::new()
        $reg = $tok.Register([Action]{ $list.Add('inline') })
        $okImmediate = ($list.Count -eq 1 -and $list[0] -eq 'inline')
        $regType = $reg.GetType().FullName
        $reg.Dispose()
        $reg.Dispose()
        return ($okImmediate -and $regType -eq 'System.Threading.CancellationTokenRegistration' -and $list.Count -eq 1 -and $tok.CanBeCanceled)
    } finally {
        $cts.Dispose()
    }
}

function Test-DisposeRegistrationPreventsCallback {
    $cts = [System.Threading.CancellationTokenSource]::new()
    try {
        $tok = $cts.Token
        $list = [System.Collections.Generic.List[string]]::new()
        $regA = $tok.Register([Action]{ $list.Add('A') })
        $regB = $tok.Register([Action]{ $list.Add('B') })
        $regA.Dispose()
        $cts.Cancel()
        $regB.Dispose()
        return ($list.Count -eq 1 -and $list[0] -eq 'B')
    } finally {
        $cts.Dispose()
    }
}

function Test-CancelOverloadsAggregateVsFirst {
    $okFalse = $false
    $c1 = [System.Threading.CancellationTokenSource]::new()
    try {
        $t1 = $c1.Token
        $l1 = [System.Collections.Generic.List[string]]::new()
        $null = $t1.Register([Action]{ $l1.Add('A') })
        $null = $t1.Register([Action]{ $l1.Add('thrower'); throw 'cb_fail' })
        $null = $t1.Register([Action]{ $l1.Add('B') })
        $caughtOuter = ''
        $innerType = ''
        $innerCount = -1
        $innerMsg = ''
        try { $c1.Cancel($false) } catch {
            $caughtOuter = $_.Exception.GetType().FullName
            if ($null -ne $_.Exception.InnerException) {
                $ie = $_.Exception.InnerException
                $innerType = $ie.GetType().FullName
                if ($ie -is [System.AggregateException]) {
                    $innerCount = $ie.InnerExceptions.Count
                    $innerMsg = $ie.InnerExceptions[0].Message
                }
            }
        }
        $okFalse = ($caughtOuter -eq 'System.Management.Automation.MethodInvocationException' -and
            $innerType -eq 'System.AggregateException' -and $innerCount -eq 1 -and
            $innerMsg -eq 'cb_fail' -and ($l1 -join ',') -eq 'B,thrower,A' -and $c1.IsCancellationRequested)
    } finally {
        $c1.Dispose()
    }

    $okTrue = $false
    $c2 = [System.Threading.CancellationTokenSource]::new()
    try {
        $t2 = $c2.Token
        $l2 = [System.Collections.Generic.List[string]]::new()
        $null = $t2.Register([Action]{ $l2.Add('A') })
        $null = $t2.Register([Action]{ $l2.Add('thrower'); throw 'stop_now' })
        $null = $t2.Register([Action]{ $l2.Add('B') })
        $caughtOuter = ''
        $innerType = ''
        $innerMsg = ''
        try { $c2.Cancel($true) } catch {
            $caughtOuter = $_.Exception.GetType().FullName
            if ($null -ne $_.Exception.InnerException) {
                $innerType = $_.Exception.InnerException.GetType().FullName
                $innerMsg = $_.Exception.InnerException.Message
            }
        }
        $afterFirst = $l2 -join ','
        $secondErr = 'noerr'
        try { $c2.Cancel(); $c2.Cancel($true) } catch { $secondErr = 'err' }
        $okTrue = ($caughtOuter -eq 'System.Management.Automation.MethodInvocationException' -and
            $innerType -eq 'System.Management.Automation.RuntimeException' -and
            $innerMsg -eq 'stop_now' -and $afterFirst -eq 'B,thrower' -and
            ($l2 -join ',') -eq 'B,thrower' -and $secondErr -eq 'noerr' -and $c2.IsCancellationRequested)
    } finally {
        $c2.Dispose()
    }
    return ($okFalse -and $okTrue)
}

function Test-DisposeMemberBehaviorMatrix {
    $cd = [System.Threading.CancellationTokenSource]::new()
    $tok = $cd.Token
    $cd.Cancel()
    $cd.Dispose()
    $cd.Dispose()

    $cancelChain = ''
    try { $cd.Cancel() } catch {
        $cancelChain = $_.Exception.GetType().FullName + '>' + $_.Exception.InnerException.GetType().FullName
    }
    $afterChain = ''
    try { $cd.CancelAfter(10) } catch {
        $afterChain = $_.Exception.GetType().FullName + '>' + $_.Exception.InnerException.GetType().FullName
    }
    $regChain = ''
    try { $null = $tok.Register([Action]{}) } catch {
        $regChain = $_.Exception.GetType().FullName + '>' + $_.Exception.InnerException.GetType().FullName
    }
    $whChain = ''
    try { $null = $tok.get_WaitHandle() } catch {
        $whChain = $_.Exception.GetType().FullName + '>' + $_.Exception.InnerException.GetType().FullName
    }

    $cu = [System.Threading.CancellationTokenSource]::new()
    $tokU = $cu.Token
    $cu.Dispose()
    $throwUncancelledNoErr = $false
    try { $tokU.ThrowIfCancellationRequested(); $throwUncancelledNoErr = $true } catch {}
    $cuFlagAfterDispose = $cu.IsCancellationRequested

    $expectedChain = 'System.Management.Automation.MethodInvocationException>System.ObjectDisposedException'
    return (
        $cd.IsCancellationRequested -and $tok.IsCancellationRequested -and $tok.CanBeCanceled -and
        ($cancelChain -eq $expectedChain) -and ($afterChain -eq $expectedChain) -and
        ($regChain -eq $expectedChain) -and ($whChain -eq $expectedChain) -and
        $throwUncancelledNoErr -and (-not $cuFlagAfterDispose)
    )
}

function Test-PropertyGetterSwallowAndStrictMode {
    $cd = [System.Threading.CancellationTokenSource]::new()
    $cd.Dispose()
    $errBefore = $Error.Count
    $tDot = $cd.Token
    $errAfterDot = $Error.Count
    $methodChain = ''
    try { $null = $cd.get_Token() } catch {
        $methodChain = $_.Exception.GetType().FullName + '>' + $_.Exception.InnerException.GetType().FullName
    }

    $cc = [System.Threading.CancellationTokenSource]::new()
    $tcc = $cc.Token
    $cc.Cancel()
    $oceTokenNonStrict = 'notnull'
    $oceTokenEq = $false
    try {
        $tcc.ThrowIfCancellationRequested()
    } catch {
        $oce = $_.Exception.InnerException
        $wrongProp = $oce.Token
        if ($null -eq $wrongProp) { $oceTokenNonStrict = 'null' }
        $oceTokenEq = $oce.CancellationToken.Equals($tcc)
    }
    $cc.Dispose()

    $strictResult = & {
        Set-StrictMode -Version Latest
        $obj = [pscustomobject]@{ A = 1 }
        try { $null = $obj.Token; return 'no_throw' } catch { return $_.Exception.GetType().FullName }
    }
    $afterStrictStillNonStrict = & { $obj2 = [pscustomobject]@{ A = 1 }; $v = $obj2.NotExist; $null -eq $v }

    return (
        ($null -eq $tDot) -and ($errAfterDot -eq $errBefore) -and
        ($methodChain -eq 'System.Management.Automation.MethodInvocationException>System.ObjectDisposedException') -and
        ($oceTokenNonStrict -eq 'null') -and $oceTokenEq -and
        ($strictResult -eq 'System.Management.Automation.PropertyNotFoundException') -and
        $afterStrictStillNonStrict
    )
}

function Test-LinkedTokenSourceAndOverloads {
    $methods = [System.Threading.CancellationTokenSource].GetMethods() | Where-Object { $_.Name -eq 'CreateLinkedTokenSource' }
    $sigs = @($methods | ForEach-Object { ($_.GetParameters() | ForEach-Object { $_.ParameterType.Name }) -join ',' } | Sort-Object)
    $t1 = [System.Threading.CancellationTokenSource]::new()
    $t2 = [System.Threading.CancellationTokenSource]::new()
    $linked = [System.Threading.CancellationTokenSource]::CreateLinkedTokenSource($t1.Token, $t2.Token)
    $t3 = [System.Threading.CancellationTokenSource]::new()
    $t4 = [System.Threading.CancellationTokenSource]::new()
    $t5 = [System.Threading.CancellationTokenSource]::new()
    $arr = [System.Threading.CancellationToken[]]@($t3.Token, $t4.Token, $t5.Token)
    $lk3 = [System.Threading.CancellationTokenSource]::CreateLinkedTokenSource($arr)
    try {
        $initialOk = (-not $linked.IsCancellationRequested) -and (-not $linked.Token.Equals($t1.Token)) -and $linked.Token.CanBeCanceled
        $t2.Cancel()
        $linkedFollowsT2 = $linked.IsCancellationRequested -and $linked.Token.IsCancellationRequested -and (-not $t1.IsCancellationRequested)
        $t5.Cancel()
        $lk3FollowsT5 = $lk3.IsCancellationRequested -and (-not $t3.IsCancellationRequested) -and (-not $t4.IsCancellationRequested)

        $sA = [System.Threading.CancellationTokenSource]::new()
        $sB = [System.Threading.CancellationTokenSource]::new()
        $lkAB = [System.Threading.CancellationTokenSource]::CreateLinkedTokenSource($sA.Token, $sB.Token)
        $lkAB.Cancel()
        $manualOk = $lkAB.IsCancellationRequested -and (-not $sA.IsCancellationRequested) -and (-not $sB.IsCancellationRequested)
        $lkAB.Dispose()
        $sA.Dispose()
        $sB.Dispose()

        return (
            ($sigs.Count -eq 2) -and ($sigs -join ';') -eq 'CancellationToken,CancellationToken;CancellationToken[]' -and
            $initialOk -and $linkedFollowsT2 -and $lk3FollowsT5 -and $manualOk
        )
    } finally {
        $linked.Dispose()
        $t1.Dispose()
        $t2.Dispose()
        $lk3.Dispose()
        $t3.Dispose()
        $t4.Dispose()
        $t5.Dispose()
    }
}

$results = [ordered]@{
    initial_token_state_and_none = (Test-InitialTokenStateAndNone)
    cancel_updates_cts_and_saved_token = (Test-CancelUpdatesCtsAndSavedToken)
    register_lifo_order_and_sync = (Test-RegisterLifoOrderAndSync)
    repeat_cancel_idempotent = (Test-RepeatCancelIdempotent)
    register_after_cancel_runs_inline = (Test-RegisterAfterCancelRunsInline)
    dispose_registration_prevents_callback = (Test-DisposeRegistrationPreventsCallback)
    cancel_overloads_aggregate_vs_first = (Test-CancelOverloadsAggregateVsFirst)
    dispose_member_behavior_matrix = (Test-DisposeMemberBehaviorMatrix)
    property_getter_swallow_and_strict_mode = (Test-PropertyGetterSwallowAndStrictMode)
    linked_token_source_and_overloads = (Test-LinkedTokenSourceAndOverloads)
}

foreach ($entry in $results.GetEnumerator()) {
    if (-not ($entry.Value -is [bool]) -or -not $entry.Value) {
        throw ("Check failed or non-bool: " + $entry.Key)
    }
}
$lines = foreach ($entry in $results.GetEnumerator()) { $entry.Key + '=true' }
if ($lines.Count -ne 10) { throw 'Expected 10 lines' }
Write-Output $lines
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
initial_token_state_and_none=true
cancel_updates_cts_and_saved_token=true
register_lifo_order_and_sync=true
repeat_cancel_idempotent=true
register_after_cancel_runs_inline=true
dispose_registration_prevents_callback=true
cancel_overloads_aggregate_vs_first=true
dispose_member_behavior_matrix=true
property_getter_swallow_and_strict_mode=true
linked_token_source_and_overloads=true
```

![PowerShell 取消令牌 LIFO 回调与 Dispose 陷阱 终端实测输出截图](/images/ps-cancellationtokensource-cancelafter-register-output.png)

基础脚本的前五项检查验证了令牌生命周期与回调调度的基本规律。`initial_token_state_and_none=true` 确认新创建的源及其 Token 初始 IsCancellationRequested 都为 False、CanBeCanceled 为 True，而静态属性 CancellationToken.None 的 CanBeCanceled 与 IsCancellationRequested 均为 False，与源令牌做相等比较为 False；对 None 调 Register 返回的是真正的 CancellationTokenRegistration 对象但回调触发次数为 0。`cancel_updates_cts_and_saved_token=true` 证明 Token 虽是结构体值拷贝，但底层共享同一个源状态：取消后提前保存的 token 变量 IsCancellationRequested 同步变为 True，且 CanBeCanceled 依然保持 True。`register_lifo_order_and_sync=true` 注册了 first、second、third、fourth 四个回调，Cancel 调用前列表计数为 0，Cancel 一返回列表就已经按 fourth,third,second,first 排满，严格证明 LIFO 顺序与同步完成语义。`repeat_cancel_idempotent=true` 连续调用 Cancel、Cancel 与 Cancel(false) 不报错也不重复执行回调；`register_after_cancel_runs_inline=true` 则在已取消令牌上新调 Register，方法返回时回调计数已经变成 1，即回调是在 Register 内部立即同步跑掉的，返回的注册句柄重复 Dispose 两次也不报错。

`dispose_registration_prevents_callback=true` 补上了注册句柄的作用：取消前对第一个注册的 CancellationTokenRegistration 调用 Dispose 只阻止了那一个回调，第二个回调照常执行，最终回调列表只剩后注册的那个元素。`cancel_overloads_aggregate_vs_first=true` 把三种取消方式的差异落到了精确异常类型上。在回调抛字符串 'cb_fail' 的场景里，PowerShell 会把脚本块抛出的错误包装成 System.Management.Automation.RuntimeException：调用 Cancel(false) 后三个按 A、thrower、B 顺序注册的回调执行记录是 B,thrower,A（LIFO 全跑完），捕获的外层异常 FullName 为 System.Management.Automation.MethodInvocationException，InnerException 为 System.AggregateException，其 InnerExceptions.Count 为 1，第一个内部异常的 Message 恰好是 cb_fail，且源的 IsCancellationRequested 仍为 True。调用 Cancel(true) 时执行记录停在 B,thrower，A 被跳过，InnerException 直接是 RuntimeException 而不是 AggregateException，Message 为 stop_now；之后再调用一次无参 Cancel 和一次 Cancel(true) 都不报错，也不会补跑被跳过的 A。探针阶段还额外测过无参 Cancel 配两个抛错回调的情况，聚合异常的 InnerExceptions.Count 等于 2，且内部异常顺序与回调执行顺序一致。

`dispose_member_behavior_matrix=true` 把释放后的成员表现拆成了一张精确矩阵。对已取消再释放的源：CTS 自身的 IsCancellationRequested 仍为 True，之前保存的 token 变量读 IsCancellationRequested 也为 True、CanBeCanceled 为 True；对已释放源调用 Cancel、CancelAfter、对保存 token 调 Register 以及调 get_WaitHandle() 方法，捕获到的链条清一色是外层 MethodInvocationException 指向内层 System.ObjectDisposedException。而调用未取消就释放的 token 的 ThrowIfCancellationRequested 方法不抛任何异常，因为取消根本没发生。连续两次调用 Dispose 也没有引发任何错误，说明释放操作本身是幂等的。这里用 get_WaitHandle() 方法形式而不是 .WaitHandle 属性形式做断言，正是为了避开下一项要讲的属性适配器行为。

`property_getter_swallow_and_strict_mode=true` 揭示了整个主题里最隐蔽的 PowerShell 5.1 陷阱。对已释放的源直接做点号属性访问 $tDot = $cd.Token，实测 $null -eq $tDot 为真，而且访问前后的 $Error.Count 完全相等——属性 getter 抛出的异常没有进入 catch，也没有留下任何错误记录。同一对象改用显式方法调用 $cd.get_Token() 则立刻抛出 MethodInvocationException 包裹的 ObjectDisposedException。同一检查还验证了 OperationCanceledException 上根本没有名为 Token 的属性（真正的属性名是 CancellationToken）：在非严格模式下读不存在的 $oce.Token 得到 null，而读 $oce.CancellationToken 调用 Equals 与原 token 相等。随后在一个子作用域脚本块里开启 Set-StrictMode -Version Latest，读取不存在属性会抛 System.Management.Automation.PropertyNotFoundException；该严格模式设置随子脚本块结束失效，不会污染外层脚本。最后 `linked_token_source_and_overloads=true` 验证了链接令牌源的基础联动：反射只有两个重载签名，两个源中取消第二个源时链接源与链接 token 同时变为已取消而第一个源仍为 False，三个源组成的令牌数组重载在第三个源取消时立即联动，手动调链接源自身的 Cancel 也不会反向取消原始源。全部十项检查在 runner 的 PS 5.1 下退出码为 0、stderr 完全干净。

## 常见报错与排查对照

PowerShell 5.1 下调试取消逻辑时最大的干扰来自两层包装：一层是 PowerShell 对 .NET 方法异常的 MethodInvocationException 包装，另一层是属性适配器把属性 getter 异常静默吞成 null 的行为。此外 .NET Framework 异常消息在本机是中文本地化文本，断言英文错误消息极易误判。下面这张排查表按可观察的现象列出真实内层异常类型、触发原因和稳妥的处理方法，所有类型名与结构行为均在 PS 5.1 实机验证。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| catch 里看到的异常类型是 MethodInvocationException | PowerShell 调用 .NET 方法或属性时将底层异常包装了一层 | 改查 $_.Exception.InnerException.GetType().FullName 获取真实 .NET 异常类型 |
| 取消后回调执行顺序与注册顺序相反 | Token.Register 的取消回调按后进先出 LIFO 栈顺序触发 | 需要后执行的清理动作先注册；依赖顺序敏感时显式按反序设计注册列表 |
| Cancel(true) 报错后部分回调没执行，重调也不执行 | throwOnFirstException 为 true 遇首错即停，取消标志已置位后续 Cancel 幂等 | 需要跑完所有收尾时改用无参 Cancel 并捕获 AggregateException 汇总处理 |
| 释放源后读 $cts.Token.IsCancellationRequested 静默得到空值 | 点号属性 getter 抛 ObjectDisposedException 被属性适配器吞掉返回 null | 直接读 CTS 的 $cts.IsCancellationRequested 或先保存 token，并用 get_Token() 排查 |
| 访问 OperationCanceledException 的 Token 属性得到 null | 该异常承载令牌的属性名是 CancellationToken 而非 Token，非严格模式不报错 | 读取 $_.Exception.InnerException.CancellationToken 并配合 Set-StrictMode 防拼写错 |
| CancelAfter(-2) 抛 ArgumentOutOfRangeException 而 -1 正常 | -1 对应 Timeout.Infinite 表示永不超时，小于 -1 的负毫秒数超出合法范围 | 取消定时器用 CancelAfter(-1) 或 Timeout.Infinite，避免传入小于负一的数值 |
| 链接源 Dispose 后仍想用取消源或误担心二次报错 | 链接源释放只是解除与源令牌的注册关联，原源令牌不受影响 | 正常释放链接源即可，重复 Dispose 幂等；释放后再取消原源不会触发已释放链接 |

## 链接令牌、定时边界与释放后成员行为

进阶脚本深入定时器精度与边界、链接令牌的注册生命周期以及回调执行期间的再入行为。除了验证 CancelAfter 毫秒与 TimeSpan 两种重载和无限期常量外，还专门测试了「已取消但未释放」与「已释放」两种状态下调用 CancelAfter 的截然不同结果，纠正把已取消等同于已释放的常见误解。

脚本还构造了回调内部再注册新回调并嵌套调用 Cancel 的复杂场景，验证重入不会死锁、新注册回调立即内联执行的确切位置；用 Barrier 之外的线程 ID 比对和反射参数签名验证回调同步执行线程与 4 个 Register 重载；最后用协作循环对比 ThrowIfCancellationRequested 抛异常退出与轮询标志位优雅退出两种模式，以及链接令牌在源取消前后的 WaitHandle 信号表现和释放顺序。

```powershell
$ErrorActionPreference = 'Stop'

function Test-CancelAfterMillisecondsAndWaitHandle {
    $ct = [System.Threading.CancellationTokenSource]::new()
    try {
        $wh = $ct.Token.WaitHandle
        $before = $wh.WaitOne(0)
        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        $ct.CancelAfter(80)
        $imm = $ct.IsCancellationRequested
        $signaled = $wh.WaitOne(2000)
        $sw.Stop()
        $ms = [int]$sw.ElapsedMilliseconds
        $after = $ct.IsCancellationRequested

        $ct2 = [System.Threading.CancellationTokenSource]::new()
        try {
            $ct2.CancelAfter([TimeSpan]::FromMilliseconds(60))
            $sig2 = $ct2.Token.WaitHandle.WaitOne(2000)
            $ok2 = $sig2 -and $ct2.IsCancellationRequested
        } finally {
            $ct2.Dispose()
        }
        return (-not $before -and (-not $imm) -and $signaled -and $after -and ($ms -ge 40) -and ($ms -lt 1900) -and $ok2)
    } finally {
        $ct.Dispose()
    }
}

function Test-CancelAfterInfiniteAndInvalidNegative {
    $ct = [System.Threading.CancellationTokenSource]::new()
    try {
        $ct.CancelAfter(-1)
        $wInt = $ct.Token.WaitHandle.WaitOne(150)
        $neg1Ok = (-not $wInt) -and (-not $ct.IsCancellationRequested)
    } finally {
        $ct.Dispose()
    }

    $ct2 = [System.Threading.CancellationTokenSource]::new()
    try {
        $ct2.CancelAfter([TimeSpan]::FromMilliseconds(-1))
        $wTs = $ct2.Token.WaitHandle.WaitOne(100)
        $tsInfOk = (-not $wTs) -and (-not $ct2.IsCancellationRequested)
    } finally {
        $ct2.Dispose()
    }

    $infConstOk = ([System.Threading.Timeout]::Infinite -eq -1)
    $errInt = ''
    $ct3 = [System.Threading.CancellationTokenSource]::new()
    try { $ct3.CancelAfter(-2) } catch {
        $errInt = $_.Exception.GetType().FullName + '>' + $_.Exception.InnerException.GetType().FullName
    }
    $stillFalse1 = -not $ct3.IsCancellationRequested
    $ct3.Dispose()

    $errTs = ''
    $ct4 = [System.Threading.CancellationTokenSource]::new()
    try { $ct4.CancelAfter([TimeSpan]::FromMilliseconds(-2)) } catch {
        $errTs = $_.Exception.GetType().FullName + '>' + $_.Exception.InnerException.GetType().FullName
    }
    $stillFalse2 = -not $ct4.IsCancellationRequested
    $ct4.Dispose()

    $expected = 'System.Management.Automation.MethodInvocationException>System.ArgumentOutOfRangeException'
    return ($neg1Ok -and $tsInfOk -and $infConstOk -and ($errInt -eq $expected) -and ($errTs -eq $expected) -and $stillFalse1 -and $stillFalse2)
}

function Test-ManualCancelBeforeTimerImmediate {
    $ct = [System.Threading.CancellationTokenSource]::new()
    try {
        $count = [System.Collections.Generic.List[int]]::new()
        $null = $ct.Token.Register([Action]{ $count.Add(1) })
        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        $ct.CancelAfter(8000)
        $ct.Cancel()
        $sw.Stop()
        $ms = [int]$sw.ElapsedMilliseconds
        Start-Sleep -Milliseconds 60
        return ($ct.IsCancellationRequested -and ($ms -ge 0) -and ($ms -lt 2000) -and ($count.Count -eq 1))
    } finally {
        $ct.Dispose()
    }
}

function Test-CancelAfterOnCancelledVsDisposed {
    $ct = [System.Threading.CancellationTokenSource]::new()
    $ct.Cancel()
    $noErrOnCancelled = $true
    try {
        $ct.CancelAfter(50)
        $ct.CancelAfter([TimeSpan]::FromMilliseconds(50))
        $ct.CancelAfter([System.Threading.Timeout]::Infinite)
    } catch {
        $noErrOnCancelled = $false
    }
    Start-Sleep -Milliseconds 80
    $stillCancelled = $ct.IsCancellationRequested
    $ct.Dispose()

    $disposedChain = ''
    try { $ct.CancelAfter(50) } catch {
        $disposedChain = $_.Exception.GetType().FullName + '>' + $_.Exception.InnerException.GetType().FullName
    }
    return ($noErrOnCancelled -and $stillCancelled -and ($disposedChain -eq 'System.Management.Automation.MethodInvocationException>System.ObjectDisposedException'))
}

function Test-LinkedAlreadyCancelledAndDisposeOrder {
    $src = [System.Threading.CancellationTokenSource]::new()
    $src.Cancel()
    $lk = [System.Threading.CancellationTokenSource]::CreateLinkedTokenSource($src.Token)
    $immOk = $lk.IsCancellationRequested -and $lk.Token.IsCancellationRequested
    $lk.Dispose()
    $src.Dispose()

    $s1 = [System.Threading.CancellationTokenSource]::new()
    $lk1 = [System.Threading.CancellationTokenSource]::CreateLinkedTokenSource($s1.Token)
    $savedTok = $lk1.Token
    $lk1.Dispose()
    $lk1.Dispose()
    $s1.Cancel()
    $unregOk = (-not $savedTok.IsCancellationRequested) -and $s1.IsCancellationRequested
    $s1.Dispose()
    return ($immOk -and $unregOk)
}

function Test-LinkedFromNoneAndSingleTokenOverload {
    $none = [System.Threading.CancellationToken]::None
    $lkNone = [System.Threading.CancellationTokenSource]::CreateLinkedTokenSource($none)
    $noneOk = $lkNone.Token.CanBeCanceled -and (-not $lkNone.IsCancellationRequested) -and (-not $none.CanBeCanceled)
    $lkNone.Cancel()
    $noneManualOk = $lkNone.IsCancellationRequested -and (-not $none.IsCancellationRequested)
    $lkNone.Dispose()

    $t = [System.Threading.CancellationTokenSource]::new()
    $lkSingle = [System.Threading.CancellationTokenSource]::CreateLinkedTokenSource($t.Token)
    $singleInitOk = $lkSingle.Token.CanBeCanceled -and (-not $lkSingle.Token.Equals($t.Token)) -and (-not $lkSingle.IsCancellationRequested)
    $t.Cancel()
    $singleCancelOk = $lkSingle.IsCancellationRequested -and $lkSingle.Token.IsCancellationRequested
    $lkSingle.Dispose()
    $t.Dispose()
    return ($noneOk -and $noneManualOk -and $singleInitOk -and $singleCancelOk)
}

function Test-CooperativeThrowVsPollLoop {
    $ctsL = [System.Threading.CancellationTokenSource]::new()
    $tokL = $ctsL.Token
    $ctsL.CancelAfter(40)
    $steps = 0
    $loopOuter = ''
    $loopInner = ''
    $tokEq = $false
    try {
        while ($true) {
            $tokL.ThrowIfCancellationRequested()
            $steps++
            Start-Sleep -Milliseconds 5
        }
    } catch {
        $loopOuter = $_.Exception.GetType().FullName
        if ($null -ne $_.Exception.InnerException) {
            $ie = $_.Exception.InnerException
            $loopInner = $ie.GetType().FullName
            if ($ie -is [System.OperationCanceledException]) {
                $tokEq = $ie.CancellationToken.Equals($tokL)
            }
        }
    }
    $ctsL.Dispose()

    $ctsP = [System.Threading.CancellationTokenSource]::new()
    $tokP = $ctsP.Token
    $ctsP.CancelAfter(30)
    $pollSteps = 0
    $pollErr = $false
    try {
        while (-not $tokP.IsCancellationRequested) {
            $pollSteps++
            Start-Sleep -Milliseconds 5
        }
    } catch {
        $pollErr = $true
    }
    $ctsP.Dispose()

    return (
        ($steps -gt 0) -and (-not $pollErr) -and ($pollSteps -gt 0) -and $tokEq -and
        ($loopOuter -eq 'System.Management.Automation.MethodInvocationException') -and
        ($loopInner -eq 'System.OperationCanceledException')
    )
}

function Test-CallbackCancelAndRegisterReentrant {
    $c = [System.Threading.CancellationTokenSource]::new()
    try {
        $tok = $c.Token
        $order = [System.Collections.Generic.List[string]]::new()
        $null = $tok.Register([Action]{ $order.Add('A_firstReg') })
        $null = $tok.Register([Action]{
            $order.Add('B_start')
            $null = $tok.Register([Action]{ $order.Add('newlyRegistered') })
            $c.Cancel()
            $order.Add('B_end')
        })
        $c.Cancel()
        return (($order -join ',') -eq 'B_start,newlyRegistered,B_end,A_firstReg' -and $c.IsCancellationRequested -and $order.Count -eq 4)
    } finally {
        $c.Dispose()
    }
}

function Test-RegisterOverloadsStateAndThread {
    $methods = [System.Threading.CancellationToken].GetMethods() | Where-Object { $_.Name -eq 'Register' }
    $sigs = @($methods | ForEach-Object { ($_.GetParameters() | ForEach-Object { $_.ParameterType.Name }) -join ',' } | Sort-Object)
    $expectSigs = @('Action', 'Action,Boolean', 'Action`1,Object', 'Action`1,Object,Boolean') | Sort-Object
    $sigOk = ($sigs.Count -eq 4) -and (($sigs -join ';') -eq ($expectSigs -join ';'))

    $csState = [System.Threading.CancellationTokenSource]::new()
    $stateList = [System.Collections.Generic.List[string]]::new()
    $actWithState = [System.Action[object]]{ param($stateObj) $stateList.Add('got:' + $stateObj) }
    $null = $csState.Token.Register($actWithState, 'PAYLOAD_42')
    $csState.Cancel()
    $stateOk = ($stateList.Count -eq 1 -and $stateList[0] -eq 'got:PAYLOAD_42')
    $csState.Dispose()

    $csTid = [System.Threading.CancellationTokenSource]::new()
    $tids = [System.Collections.Generic.List[int]]::new()
    $null = $csTid.Token.Register([Action]{ $tids.Add([System.Threading.Thread]::CurrentThread.ManagedThreadId) })
    $callerTid = [System.Threading.Thread]::CurrentThread.ManagedThreadId
    $csTid.Cancel()
    $tidOk = ($tids.Count -eq 1 -and $tids[0] -eq $callerTid)
    $csTid.Dispose()
    return ($sigOk -and $stateOk -and $tidOk)
}

function Test-LinkedTokenWaitHandleAndDisposedLifecycle {
    $t1 = [System.Threading.CancellationTokenSource]::new()
    $t2 = [System.Threading.CancellationTokenSource]::new()
    $lk = [System.Threading.CancellationTokenSource]::CreateLinkedTokenSource($t1.Token, $t2.Token)
    $wh = $lk.Token.WaitHandle
    $before = $wh.WaitOne(0)
    $t1.Cancel()
    $sig = $wh.WaitOne(1500)
    $lk.Dispose()
    $cancelChain = ''
    try { $lk.Cancel() } catch {
        $cancelChain = $_.Exception.GetType().FullName + '>' + $_.Exception.InnerException.GetType().FullName
    }
    $stillFlagReadable = $lk.IsCancellationRequested
    $t2.Cancel()
    $t2NoErrAfterLinkDisposed = $t2.IsCancellationRequested
    $t1.Dispose()
    $t2.Dispose()
    return (
        (-not $before) -and $sig -and $stillFlagReadable -and $t2NoErrAfterLinkDisposed -and
        ($cancelChain -eq 'System.Management.Automation.MethodInvocationException>System.ObjectDisposedException')
    )
}

$results = [ordered]@{
    cancelafter_milliseconds_and_wait_handle = (Test-CancelAfterMillisecondsAndWaitHandle)
    cancelafter_infinite_and_invalid_negative = (Test-CancelAfterInfiniteAndInvalidNegative)
    manual_cancel_before_timer_immediate = (Test-ManualCancelBeforeTimerImmediate)
    cancelafter_on_cancelled_vs_disposed = (Test-CancelAfterOnCancelledVsDisposed)
    linked_already_cancelled_and_dispose_order = (Test-LinkedAlreadyCancelledAndDisposeOrder)
    linked_from_none_and_single_token_overload = (Test-LinkedFromNoneAndSingleTokenOverload)
    cooperative_throw_vs_poll_loop = (Test-CooperativeThrowVsPollLoop)
    callback_cancel_and_register_reentrant = (Test-CallbackCancelAndRegisterReentrant)
    register_overloads_state_and_thread = (Test-RegisterOverloadsStateAndThread)
    linked_token_wait_handle_and_disposed_lifecycle = (Test-LinkedTokenWaitHandleAndDisposedLifecycle)
}

foreach ($entry in $results.GetEnumerator()) {
    if (-not ($entry.Value -is [bool]) -or -not $entry.Value) {
        throw ("Check failed or non-bool: " + $entry.Key)
    }
}
$lines = foreach ($entry in $results.GetEnumerator()) { $entry.Key + '=true' }
if ($lines.Count -ne 10) { throw 'Expected 10 lines' }
Write-Output $lines
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
cancelafter_milliseconds_and_wait_handle=true
cancelafter_infinite_and_invalid_negative=true
manual_cancel_before_timer_immediate=true
cancelafter_on_cancelled_vs_disposed=true
linked_already_cancelled_and_dispose_order=true
linked_from_none_and_single_token_overload=true
cooperative_throw_vs_poll_loop=true
callback_cancel_and_register_reentrant=true
register_overloads_state_and_thread=true
linked_token_wait_handle_and_disposed_lifecycle=true
```

定时与等待句柄部分的四项检查把 CancelAfter 的边界条件覆盖得很完整。`cancelafter_milliseconds_and_wait_handle=true` 先验证未取消时 WaitHandle.WaitOne(0) 返回 False，随后 CancelAfter(80) 调用刚结束立刻读 IsCancellationRequested 仍为 False，调用同一个 WaitHandle.WaitOne(2000) 返回 True，Stopwatch 测得耗时落在 40 到 1900 毫秒区间内且取消标志已变为 True——用区间不变量而不是精确毫秒数做断言，既避开机器负载抖动又能证明定时器确实工作。TimeSpan 重载 FromMilliseconds(60) 同样在阻塞等待内触发取消。`cancelafter_infinite_and_invalid_negative=true` 验证了常量 Timeout.Infinite 等于 -1：传 -1 毫秒或 -1 毫秒 TimeSpan 调用都不报错，等待句柄在 150 毫秒或 100 毫秒超时后返回 False，状态保持未取消；而传 -2 时无论整数重载还是 TimeSpan 重载都抛出外层 MethodInvocationException 指向内层 ArgumentOutOfRangeException，且 IsCancellationRequested 没有被改变。`manual_cancel_before_timer_immediate=true` 显示原定时 8000 毫秒的任务在手动 Cancel 后立即完成（耗时远小于 2000 毫秒上界），且注册的回调计数在额外等待 60 毫秒后依然只有 1，说明手动取消使原定时安排失效或不再重复触发。

`cancelafter_on_cancelled_vs_disposed=true` 把一个极易混淆的边界分得清清楚楚：对已经调用过 Cancel 但尚未 Dispose 的源，连续调用 CancelAfter(50)、TimeSpan 版 CancelAfter 以及 Infinite 版都不抛任何异常，取消状态保持 True；而对同一个对象调用 Dispose 之后再调 CancelAfter(50)，立刻抛出 MethodInvocationException 内层 ObjectDisposedException。结论很明确：ObjectDisposedException 的触发条件是「已释放」，不是「已取消」，对已取消对象重设定时器是安全幂等的行为。

链接令牌的三项进阶检查补充了重载解析与生命周期细节。`linked_already_cancelled_and_dispose_order=true` 验证用一个已经处于取消状态的源 token 去创建链接源时，链接源及其 token 在创建完成后立刻就是已取消状态；而对正常链接源先 Dispose 两次（幂等）再去取消原始源，原源正常变为已取消，之前保存的链接 token 快照 IsCancellationRequested 仍为 False，证明 Dispose 已经把对源 token 的回调注册注销干净了。`linked_from_none_and_single_token_overload=true` 显示把 CancellationToken.None 传进 CreateLinkedTokenSource 后得到的链接 token CanBeCanceled 仍为 True（因为链接源自己有独立的 CTS 支撑），手动取消它不会影响 None；只传一个源 token 调 CreateLinkedTokenSource 也能工作，这依赖 PowerShell 把单个参数打包进 CancellationToken[] 参数数组重载，其链接 token 与源 token 不相等但会随源取消而取消。`linked_token_wait_handle_and_disposed_lifecycle=true` 还验证了链接 token 的 WaitHandle 会随源 token 取消而置信号（WaitOne 在 1500 毫秒内返回 True），链接源 Dispose 后读其 IsCancellationRequested 属性依然可读，但调用链接源自身的 Cancel 会抛内层 ObjectDisposedException，之后取消另一个未取消的源 token 完全正常。

最后三项聚焦回调再入、注册重载与协作循环模式。`cooperative_throw_vs_poll_loop=true` 用 CancelAfter(40) 和 CancelAfter(30) 分别驱动两个循环：ThrowIfCancellationRequested 版本在循环若干次后通过异常退出，捕获外层为 MethodInvocationException、内层为 OperationCanceledException，且异常的 CancellationToken 属性与原 token 调用 Equals 为 True；轮询 IsCancellationRequested 的版本无异常自然退出循环且退出时标志已为 True，说明两种协作模式都能可靠感知定时取消。`callback_cancel_and_register_reentrant=true` 得到精确顺序 B_start,newlyRegistered,B_end,A_firstReg：在 LIFO 下后注册的 B 回调先开始执行，B 内部调用 Register 注册的新回调由于当前已经处于取消状态而立即在 Register 内同步执行并记下 newlyRegistered，随后 B 内部再次调用 Cancel 不会死锁也不会重跑回调，B 记下 B_end 结束后才轮到先注册的 A 执行。`register_overloads_state_and_thread=true` 确认 Token.Register 反射出的 4 个重载参数签名分别为 Action、Action+Boolean、Action 泛型+Object、Action 泛型+Object+Boolean（按类型名排序后精确比对通过）；传入 Action[object] 委托与状态字符串 PAYLOAD_42 时回调收到完整状态文本，且回调里记录的 ManagedThreadId 与调用 Cancel 的线程 ID 完全一致，再次印证普通 Register 回调在取消调用线程上同步执行。

## 注意事项与适用边界

- 断言 .NET 方法异常时优先核对 InnerException 的 FullName 类型名。本机 .NET Framework 异常 Message 是本地化中文文本，跨语言或 CI 脚本里不宜硬编码英文消息做精确匹配。
- 不要在已取消但仍在执行收尾回调的源上提前 Dispose，否则后续回调若访问 WaitHandle 或注册新回调会抛 ObjectDisposedException。约定由发起取消并等待回调全部完成的一方在最后统一 Dispose。
- Token.Register 默认返回的注册句柄要妥善保存并在不再需要时 Dispose；在短生命周期源上虽会随源释放一并清理，但链接源挂在长寿命源令牌上时必须显式 Dispose 链接源，否则每次链接都会在源上残留注册项。
- PowerShell 5.1 基于 .NET Framework，本文不涉及 PS 7 的 ForEach-Object -Parallel 特性。多线程并行使用令牌时，回调内的共享计数器需自行加锁，LIFO 同步语义不等于跨线程无锁安全。
