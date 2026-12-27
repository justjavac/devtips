---
title: asyncio 队列、信号量与 shield：计数、广播和取消边界
slug: python-asyncio-queue-semaphore-event-gather-shield
summary: 实测队列、信号量、事件与 gather、shield 的计数和取消隔离边界。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-09'
publishedAt: '2026-08-09'
tags:
- python
- asyncio
- concurrency
- queue
- synchronization
---

在单事件循环内用纯内存原语实现背压队列、限流并发、完成计数与取消隔离，关键不是把原语名字背熟，而是分清未完成计数、许可计数、事件广播与包装层 Future 各自的生命周期。

很多并发 Bug 并不是协程写得不够多，而是把同步多线程的习惯直接搬进 `asyncio`：以为 `get` 取空队列就能让 `join` 放行，以为给 `BoundedSemaphore` 多 release 一次只是“宽容一点”，或者以为 `create_task(asyncio.shield(...))` 可以直接给取消套上保护壳。本文全部实验在 Python 3.13.10 Windows 版单事件循环中通过 `asyncio.run(main())` 运行，只用内存队列、门闩事件与零秒让出 `await asyncio.sleep(0)` 编排先后顺序，不连接任何 socket、不启动子进程，因此每个断言都能逐字节稳定复现。

原语之间最容易混淆的是三套状态：队列维护容量上限与独立的未完成计数，信号量维护可借出的许可数与等待队列，`Event` 则维护一个会被 `set` 置位、`clear` 复位的布尔广播状态。`QueueFull` 与 `QueueEmpty` 都是直接继承 `Exception` 的空消息异常，而取消信号 `asyncio.CancelledError` 在 Python 3.13 继承自 `BaseException`，专门与普通业务异常分流；这一条继承差异决定了你的清理代码能不能写对 `except` 分支。

任务组合层面，`gather` 按传入参数位置而不是完成先后排列结果，`return_exceptions = True` 会把异常实例当作普通结果塞回原槽位；默认模式下首个异常向外抛出时，其余兄弟任务并不会被自动取消。`shield` 返回的是 `Future` 而不是协程，外层取消只取消那一层等待包装，内部任务仍在跑。理解这两点后，你既能写出严格按序汇总的批处理，也能避免“取消了一个保护任务、后台任务却带着未取异常悄悄退出”的隐藏告警。

## 操作与核心参数

下面这段核心代码在单个事件循环里串起常见同步动作：容量为 2 的队列触发 `QueueFull` 并演示阻塞 `put` 在 `get` 后按 FIFO 放行，独立队列演示只 `get` 不 `task_done` 时 `join` 持续等待，普通信号量展示 `acquire` 返回值与 `locked` 状态，再用 `gather` 的 `return_exceptions = True` 把异常放回指定槽位。

后半段用两个 `Event` 门闩精确控制 `shield` 的取消时序：内部任务先置位 `started` 再等 `gate`，外层包装任务进入等待后被 `cancel`，在 `except asyncio.CancelledError:` 分支确认外层已取消而内部任务仍未完成，最后放行 `gate` 让内部任务与另一层 `shield` 正常拿到结果。代码全程只打印固定英文标签与布尔值，不打印含内存地址的对象 `repr`，可直接用 `python -c` 运行验证。

```python
import asyncio
import sys
sys.stdout.reconfigure(newline='\n')
async def main():
    q = asyncio.Queue(maxsize=2)
    q.put_nowait("a"); q.put_nowait("b")
    try:
        q.put_nowait("c")
    except asyncio.QueueFull as e:
        print("queue_full_msg_empty:", str(e) == "")
    tp = asyncio.create_task(q.put("c"))
    await asyncio.sleep(0)
    blocked = not tp.done()
    first = await q.get()
    await tp
    print("queue_block_fifo:", blocked, first, q.get_nowait(), q.get_nowait())
    qj = asyncio.Queue()
    qj.put_nowait("j")
    tj = asyncio.create_task(qj.join())
    await asyncio.sleep(0)
    mid_pending = not tj.done()
    qj.get_nowait(); qj.task_done()
    await tj
    print("join_needs_task_done:", mid_pending, tj.done())
    s = asyncio.Semaphore(1)
    print("sem_acquire_locked:", await s.acquire(), s.locked())
    async def fail(): raise KeyError("k")
    g = await asyncio.gather(asyncio.sleep(0, result="ok"), fail(), return_exceptions=True)
    print("gather_exc_in_slot:", g[0], type(g[1]).__name__)
    gate = asyncio.Event()
    started = asyncio.Event()
    async def inner():
        started.set()
        await gate.wait()
        return "inner_done"
    it = asyncio.create_task(inner())
    await started.wait()
    async def outer(): return await asyncio.shield(it)
    ot = asyncio.create_task(outer())
    await asyncio.sleep(0)
    ot.cancel()
    try:
        await ot
    except asyncio.CancelledError:
        print("shield_cancel_isolates:", ot.cancelled(), not it.done())
    gate.set()
    print("shield_results:", await it, await asyncio.shield(it))
asyncio.run(main())
```

| 本机实测语义与边界 | 默认值与签名 | 本机实测语义与边界 |
|---|---|---|
| `asyncio.Queue(maxsize=0)` | 签名 `(maxsize=0)`，默认无界 | 0 和负数都不启用容量上限且保留原 `maxsize` 值，满员时 `put` 挂起、`put_nowait` 抛 `QueueFull` |
| `put_nowait` / `get_nowait` | 非阻塞立即执行并返回结果，不进入等待队列 | 成功 `put_nowait` 返回 `None`，空队 `get_nowait` 抛 `QueueEmpty`，两类异常 `str(e)` 均为空串 |
| `task_done()` / `join()` | 无参调用，内部维护未完成计数与完成事件状态 | 只有 `task_done` 减计数，`get` 不减；计数归零唤醒 `join`；多调抛 `ValueError` 固定消息 |
| `Semaphore` / `BoundedSemaphore` | 签名均为 `(value=1)`，初值须非负 | 初值 0 合法且 `locked()` 为真，负初值抛 `ValueError`；普通信号量可超量释放，有界版超量抛错 |
| `asyncio.Event()` 事件对象 | 无参数，初始 `is_set()` 为假 | `set()` 幂等并广播唤醒所有等待者，`wait()` 在已置位时立即返回 `True`，`clear()` 复位后可再阻塞新等待者 |
| `asyncio.gather(*aws)` | 默认 `return_exceptions` 关闭，遇首错向外抛 | 结果按参数顺序排列；开启 `return_exceptions` 后异常实例进原位；空参返回空列表 |
| `asyncio.shield(arg)` | 接收协程、Task 或 Future 包装对象 | 返回 `Future` 而非协程；外层取消不影响内层任务，内层真实异常仍会穿透给未被取消的等待方 |

## 有界队列背压与优雅停机时的原语编排场景

设想一个单进程内的任务编排器：上游从内存配置生成 6 个任务项，下游 worker 要调用受限的本地计算资源，我们希望队列最多缓存 2 项形成背压，用信号量把同时进入临界段的 worker 数限制住，用启动门闩保证所有 worker 进入等待后再统一放行，还要保证整批任务处理完后主协程才进入下一阶段。用真实毫秒睡眠去“赌”顺序在 Windows 负载高时极易抖动，正确做法是把同步关系全部交给原语本身：容量用 `Queue(maxsize=2)` 的阻塞 `put` 实现，先后关系用 `Event` 的 `set` 与 `wait` 建立 happens-before，队列推进用 `await asyncio.sleep(0)` 让 ready 队列里的任务先注册到内部等待队列里。

具体步骤建议按四拍落地。第一拍初始化原语与结果槽位：队列按业务需要定 `maxsize`，信号量初值按许可数设定，若用 `BoundedSemaphore` 就要保证每个成功 `acquire` 只配一次 `release`，最稳的写法是放进 `async with sem:` 里由上下文管理器自动配对，绝不在 `acquire` 可能超时被取消的外层 `finally` 里无脑 `release`。第二拍启动生产者和消费者任务后，先让生产者把全部元素入队完成（`await producer` 或对生产任务列表 `gather`），再去 `await q.join()`；这是实测换来的铁律，因为如果主协程在生产者还没完成入队时就去 `join`，一旦消费者把已入队元素的 `task_done` 做完使未完成计数短暂归零，`join` 就会提前返回，剩下一半任务还在半路。

第三拍做消费者退出信号与收尾清理。Python 3.13 除了传统的向队列放入哨兵值并逐个消费退出，还提供了队列级 `shutdown`：本机实测对非空队列调用 `shutdown()` 后，已入队的剩余元素仍能被 `get` 正常取出并 `task_done`，排空之后再 `get` 或再 `put_nowait` 都会抛出 `asyncio.QueueShutDown` 且 `str(e)` 为空串，此时 `join` 也能正常完成。若选择手动哨兵方案，消费者循环在收到哨兵返回前要在 `finally` 中同样调用 `task_done`，否则内部未完成计数会多留一笔。

第四拍处理取消与关键收尾。如果外层编排任务可能被 `cancel`，你希望关键的内存状态汇总不被打断，就把收尾协程交给内部任务并在其外 `await asyncio.shield(inner_task)`，注意外层要捕获精确的 `except asyncio.CancelledError:`。即便用了 `shield`，外层任务本身仍会立即收到取消，调用方应当保留内部任务引用，在停机出口用 `await asyncio.gather(*pending, return_exceptions=True)` 把内部任务的最终结果或异常完整取走，做到退出时零遗留运行任务、零未取异常。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import asyncio
import inspect
import sys

sys.stdout.reconfigure(newline='\n')


async def main():
    results = []

    ok = False
    try:
        q = asyncio.Queue(maxsize=2)
        sig_ok = str(inspect.signature(asyncio.Queue)) == '(maxsize=0)'
        init_ok = q.qsize() == 0 and q.empty() and not q.full() and q.maxsize == 2
        r1 = q.put_nowait('a')
        r2 = q.put_nowait('b')
        full_ok = q.qsize() == 2 and (not q.empty()) and q.full()
        qf_msg = None
        qf_mod = None
        qf_args = None
        try:
            q.put_nowait('c')
        except asyncio.QueueFull as e:
            qf_msg = str(e)
            qf_mod = type(e).__module__
            qf_args = e.args
        mro_names = [c.__name__ for c in asyncio.QueueFull.__mro__]
        ok = (sig_ok and init_ok and r1 is None and r2 is None and full_ok
              and qf_msg == '' and qf_args == () and qf_mod == 'asyncio.queues'
              and issubclass(asyncio.QueueFull, Exception)
              and mro_names == ['QueueFull', 'Exception', 'BaseException', 'object'])
    except Exception:
        ok = False
    results.append(('queue_full_nowait_meta', ok))

    ok = False
    try:
        q = asyncio.Queue(maxsize=2)
        q.put_nowait('a')
        q.put_nowait('b')

        async def late_put():
            await q.put('c')
            return 'late_put_done'

        t_put = asyncio.create_task(late_put())
        try:
            await asyncio.sleep(0)
            blocked_ok = (not t_put.done()) and q.qsize() == 2
            got1 = await q.get()
            r_put = await t_put
            order_ok = (got1 == 'a' and r_put == 'late_put_done' and q.qsize() == 2 and q.full()
                        and (await q.get()) == 'b' and q.qsize() == 1
                        and (await q.get()) == 'c' and q.empty())
        finally:
            if not t_put.done():
                t_put.cancel()
            await asyncio.gather(t_put, return_exceptions=True)
        qe_name = None
        qe_msg = None
        try:
            q.get_nowait()
        except asyncio.QueueEmpty as e:
            qe_name = type(e).__name__
            qe_msg = str(e)
        ok = blocked_ok and order_ok and qe_name == 'QueueEmpty' and qe_msg == '' and issubclass(asyncio.QueueEmpty, Exception)
    except Exception:
        ok = False
    results.append(('queue_blocking_fifo_empty', ok))

    ok = False
    try:
        q0 = asyncio.Queue(maxsize=0)
        for i in range(50):
            q0.put_nowait(i)
        qneg = asyncio.Queue(maxsize=-5)
        for i in range(3):
            qneg.put_nowait(i)
        ok = (q0.maxsize == 0 and not q0.full() and q0.qsize() == 50
              and qneg.maxsize == -5 and not qneg.full() and qneg.qsize() == 3)
    except Exception:
        ok = False
    results.append(('queue_nonpositive_unbounded', ok))

    ok = False
    try:
        qj = asyncio.Queue()
        qj.put_nowait('x')
        qj.put_nowait('y')
        tj = asyncio.create_task(qj.join())
        await asyncio.sleep(0)
        b0 = not tj.done()
        qj.get_nowait()
        await asyncio.sleep(0)
        after_get_only = not tj.done()
        qj.task_done()
        await asyncio.sleep(0)
        after_one_td = not tj.done()
        qj.get_nowait()
        qj.task_done()
        await asyncio.wait_for(tj, timeout=2.0)
        after_two_td = tj.done()
        qj.put_nowait('z')
        qj.get_nowait()
        empty_now = qj.empty() and qj.qsize() == 0
        tj2 = asyncio.create_task(qj.join())
        await asyncio.sleep(0)
        still_wait_after_drain = not tj2.done()
        qj.task_done()
        await asyncio.wait_for(tj2, timeout=2.0)
        ve_msg = None
        try:
            qj.task_done()
        except ValueError as e:
            ve_msg = str(e)
        ok = (b0 and after_get_only and after_one_td and after_two_td and empty_now
              and still_wait_after_drain and tj2.done()
              and ve_msg == 'task_done() called too many times')
    except Exception:
        ok = False
    results.append(('task_done_join_counter', ok))

    ok = False
    try:
        s = asyncio.Semaphore(2)
        sig_ok = str(inspect.signature(asyncio.Semaphore)) == '(value=1)'
        bsig_ok = str(inspect.signature(asyncio.BoundedSemaphore)) == '(value=1)'
        init_locked = s.locked()
        a1 = await s.acquire()
        mid_locked = s.locked()
        a2 = await s.acquire()
        end_locked = s.locked()
        ok = sig_ok and bsig_ok and (not init_locked) and a1 is True and a2 is True and (not mid_locked) and end_locked
    except Exception:
        ok = False
    results.append(('sem_permit_locked_state', ok))

    ok = False
    try:
        s = asyncio.Semaphore(2)
        await s.acquire()
        await s.acquire()
        order = []

        async def waiter(idx):
            await s.acquire()
            order.append(idx)
            return idx

        ws = [asyncio.create_task(waiter(i)) for i in range(4)]
        try:
            await asyncio.sleep(0)
            pend_ok = all(not w.done() for w in ws) and order == []
            s.release()
            await asyncio.sleep(0)
            o1 = list(order)
            s.release()
            await asyncio.sleep(0)
            o2 = list(order)
            s.release()
            s.release()
            g = await asyncio.gather(*ws)
            ok = pend_ok and o1 == [0] and o2 == [0, 1] and g == [0, 1, 2, 3] and order == [0, 1, 2, 3] and s.locked()
        finally:
            await asyncio.gather(*ws, return_exceptions=True)
    except Exception:
        ok = False
    results.append(('sem_fifo_waiter_order', ok))

    ok = False
    try:
        sb = asyncio.BoundedSemaphore(2)
        sub_ok = isinstance(sb, asyncio.Semaphore)
        msg_fresh = None
        sb_fresh = asyncio.BoundedSemaphore(2)
        try:
            sb_fresh.release()
        except ValueError as e:
            msg_fresh = str(e)
        await sb.acquire()
        await sb.acquire()
        sb.release()
        sb.release()
        msg_after_pair = None
        try:
            sb.release()
        except ValueError as e:
            msg_after_pair = str(e)
        ok = (sub_ok and msg_fresh == 'BoundedSemaphore released too many times'
              and msg_after_pair == 'BoundedSemaphore released too many times')
    except Exception:
        ok = False
    results.append(('bounded_sem_over_release', ok))

    ok = False
    try:
        s2 = asyncio.Semaphore(2)
        await s2.acquire()
        await s2.acquire()
        r_rel = s2.release()
        s2.release()
        s2.release()
        s2.release()
        got4 = [await asyncio.wait_for(s2.acquire(), timeout=1.0) for _ in range(4)]
        s0 = asyncio.Semaphore(0)
        neg_msg = None
        neg_type = None
        try:
            asyncio.Semaphore(-1)
        except ValueError as e:
            neg_type = type(e).__name__
            neg_msg = str(e)
        ok = (r_rel is None and all(got4) and s2.locked() and s0.locked()
              and neg_type == 'ValueError' and neg_msg == 'Semaphore initial value must be >= 0')
    except Exception:
        ok = False
    results.append(('sem_unbounded_and_init_zero', ok))

    ok = False
    try:
        alias_ok = asyncio.TimeoutError is TimeoutError
        ev_u = asyncio.Event()
        ev_init_unset = not ev_u.is_set()
        t_name = None
        t_mod = None
        try:
            await asyncio.wait_for(ev_u.wait(), timeout=0.05)
        except TimeoutError as e:
            t_name = type(e).__name__
            t_mod = type(e).__module__
        ev = asyncio.Event()
        ev_hits = []

        async def ewait(tag):
            r = await ev.wait()
            ev_hits.append((tag, r))
            return r

        es = [asyncio.create_task(ewait(i)) for i in range(3)]
        try:
            await asyncio.sleep(0)
            pend_before = all(not x.done() for x in es)
            ev.set()
            g = await asyncio.gather(*es)
            after_ok = (sorted(ev_hits) == [(0, True), (1, True), (2, True)] and ev.is_set() and g == [True, True, True])
            ev.set()
            twice_ok = ev.is_set()
            ev.clear()
            clear_ok = not ev.is_set()
            ev.set()
            imm_ok = (await ev.wait()) is True
            ok = (alias_ok and ev_init_unset and t_name == 'TimeoutError' and t_mod == 'builtins'
                  and pend_before and after_ok and twice_ok and clear_ok and imm_ok)
        finally:
            await asyncio.gather(*es, return_exceptions=True)
    except Exception:
        ok = False
    results.append(('event_broadcast_and_timeout', ok))

    ok = False
    gate = asyncio.Event()

    async def slow_first():
        await gate.wait()
        return 'first_arg'

    async def fast_second():
        return 'second_arg'

    async def boom():
        raise KeyError('boom_key')

    t_slow = asyncio.create_task(slow_first())
    t_fast = asyncio.create_task(fast_second())
    extra_tasks = []
    try:
        await asyncio.sleep(0)
        fast_done_first = t_fast.done() and not t_slow.done()
        gate.set()
        g_order = await asyncio.gather(t_slow, t_fast)
        t_boom = asyncio.create_task(boom())
        extra_tasks.append(t_boom)
        g_exc = await asyncio.gather(asyncio.sleep(0, result='ok0'), t_boom, asyncio.sleep(0, result='ok2'), return_exceptions=True)
        t_boom2 = asyncio.create_task(boom())
        extra_tasks.append(t_boom2)
        default_err = None
        try:
            await asyncio.gather(t_boom2, asyncio.sleep(0, result='unused'))
        except KeyError as e:
            default_err = e.args
        g_empty = await asyncio.gather()
        ok = (fast_done_first and g_order == ['first_arg', 'second_arg']
              and len(g_exc) == 3 and g_exc[0] == 'ok0' and isinstance(g_exc[1], KeyError)
              and g_exc[1].args == ('boom_key',) and g_exc[2] == 'ok2'
              and default_err == ('boom_key',) and g_empty == [] and type(g_empty) is list)
    except Exception:
        ok = False
    finally:
        gate.set()
        await asyncio.gather(t_slow, t_fast, *extra_tasks, return_exceptions=True)
    results.append(('gather_order_and_exceptions', ok))

    names = [n for n, _ in results]
    if len(results) != 10 or len(set(names)) != 10 or not all(v is True for _, v in results):
        for n, v in results:
            if v is not True:
                sys.stderr.write('FAILED: ' + n + '\n')
        sys.exit(1)
    for n, _ in results:
        sys.stdout.write(n + '=true\n')


asyncio.run(main())
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
queue_full_nowait_meta=true
queue_blocking_fifo_empty=true
queue_nonpositive_unbounded=true
task_done_join_counter=true
sem_permit_locked_state=true
sem_fifo_waiter_order=true
bounded_sem_over_release=true
sem_unbounded_and_init_zero=true
event_broadcast_and_timeout=true
gather_order_and_exceptions=true
```

![asyncio 队列、信号量与 shield：计数、广播和取消边界 终端实测输出截图](/images/python-asyncio-queue-semaphore-event-gather-shield-output.png)

基础脚本的第 1、2 组 `queue_full_nowait_meta=true` 与 `queue_blocking_fifo_empty=true` 覆盖了 `Queue` 的非阻塞与阻塞两面。`Queue(maxsize=2)` 初始 `qsize` 为 0、`empty()` 为真、`full()` 为假；两次 `put_nowait` 都返回 `None` 后 `full()` 变真，再 `put_nowait` 立刻抛 `QueueFull`。我们断言了 `QueueFull` 的 MRO 严格是 `QueueFull`、普通 `Exception`、`BaseException`、`object` 这一链条，模块名为 `asyncio.queues`，`e.args` 是空元组、`str(e)` 是空字符串——所以不要靠异常消息文本判断队列满，直接捕获类型即可。阻塞测试中，`maxsize = 2` 装满后创建执行 `await q.put` 的任务并 `sleep(0)` 一次，该任务仍未完成且队列长度保持 2；一旦 `get` 取走队首，被挂起的 putter 被唤醒完成入队，后续两次 `get` 依次拿到先进先出的剩余元素，空队列再 `get_nowait` 抛 `QueueEmpty`。

第 3、4 组 `queue_nonpositive_unbounded=true` 和 `task_done_join_counter=true` 纠正两个高频误解。`Queue(maxsize=0)` 与 `Queue(maxsize=-5)` 的 `maxsize` 属性原样保留 `0` 和 `-5`，连续放入 50 个与 3 个元素后 `full()` 依然为假；源码里 `full()` 只在 `maxsize > 0` 时才比较 `qsize() >= _maxsize`，因此负数同样代表无界。`join` 计数部分，放入两个元素后启动 `join` 任务并 `sleep(0)`，它未完成；仅 `get_nowait` 取走元素但不调 `task_done` 时它依然不完成，队列物理上已经被 `get` 取空也不等于业务处理完。补齐两次 `task_done` 后 `join` 完成，再超量调用一次 `task_done()` 抛出消息精确为 `'task_done() called too many times'` 的 `ValueError`。

第 5 到第 8 组聚焦信号量四个层次。`sem_permit_locked_state=true` 说明 `Semaphore(2)` 初始 `locked()` 为假（信号量的 `locked` 表示“当前没有可立即获取的许可”），第 1 次 `acquire` 返回 `True` 且 `locked()` 仍假，第 2 次后许可耗尽 `locked()` 才变真。`sem_fifo_waiter_order=true` 在把信号量许可耗尽后挂入 4 个等待者，按顺序逐个 `release` 并 `sleep(0)`，唤醒记录依次是 `[0]`、`[0, 1]`，最终 `gather` 结果与到达顺序都为 `[0, 1, 2, 3]`，证明等待队列按先进先出顺序放行。

`bounded_sem_over_release=true` 与 `sem_unbounded_and_init_zero=true` 把 `BoundedSemaphore` 和普通 `Semaphore` 的边界划清：前者是后者的子类，但新建后直接 `release`（一次都没 `acquire` 过）立刻抛 `ValueError`，消息为 `'BoundedSemaphore released too many times'`，正常 acquire 两次再 release 两次回到初值后第三次释放同样抛这个错；普通 `Semaphore(2)` 在 acquire 两次后连续 release 四次，随后用 `wait_for` 包住的 4 次 `acquire` 全部成功且之后 `locked()` 为真。初值方面 `Semaphore(0)` 合法且 `locked()` 为真，`Semaphore(-1)` 抛 `'Semaphore initial value must be >= 0'` 的 `ValueError`。

最后两组 `event_broadcast_and_timeout=true` 与 `gather_order_and_exceptions=true` 验证广播和汇总。`Event` 未置位时用 `wait_for` 限时等待抛出 `builtins.TimeoutError`，本机 `asyncio.TimeoutError is TimeoutError` 为真（3.11 起已统一为内建别名）；3 个等待任务在 `set` 前全部挂起，`set` 后全部拿到 `True` 返回值，再次 `set` 幂等，`clear` 后恢复未置位，重新置位后直接 `await ev.wait()` 立即返回 `True`。`gather` 部分用门闩让第 2 个协程先完成，`gather(t_slow, t_fast)` 仍按传入顺序返回先参数后第二参数的列表；`return_exceptions = True` 把 `KeyError` 实例放进第 1 号槽位、两侧正常结果不受影响，默认模式向外抛首个 `KeyError`，无参 `gather()` 返回类型恰为 `list` 的空列表。

## 常见报错与排查对照

下面这张排查表按现象或报错、背后触发机制与可直接落地的处理方法三列，汇总使用队列计数、信号量配对、事件等待与任务组合时最容易踩中的坑，方便对照脚本输出逐项定位问题来源。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `QueueFull` 且 `str(e)` 为空 | 有界队列已满时调用非阻塞 `put_nowait` 或限时 `put` 竞争失败 | 按业务选择阻塞 `await q.put` 做背压，或捕获类型后走丢弃、降级逻辑 |
| `join()` 永远挂起不返回 | 只调了 `get` 消费元素而漏调 `task_done`，未完成计数未归零 | 在消费者处理逻辑的 `finally` 中配对调用 `task_done()` |
| `join()` 提前返回但活没干完 | 生产者尚未完成入队，中途未完成计数短暂归零触发一次性唤醒 | 先 `await` 全部生产者任务结束，再 `await q.join()` |
| `BoundedSemaphore` 释放抛 `ValueError` | 未 acquire 直接 release，或 acquire 超时后仍在 `finally` 里 release | 把信号量放进 `async with` 内，确保只在成功 acquire 后释放 |
| `ValueError` 初值须非负报错 | 给 `Semaphore` 传入负整数作为初始许可数（消息指明须大于等于 0） | 需要初始即阻塞时显式传 0，不要传负数 |
| `RuntimeError` 锁未持有报错 | 互斥锁未持有时调用 `release()`，它与有界信号量抛的异常类型不同 | 持有锁的一方负责释放，优先用 `async with lock` 自动管理 |
| `gather` 抛异常后仍有任务在跑 | 默认模式只传播首个异常，其余子任务未被取消仍在运行 | 在 `finally` 里对任务列表执行 `gather` 配合 `return_exceptions` 回收 |

## 取消穿透、异常通道与队列源码级收尾机制

进阶脚本把视角从“正常跑通”推进到异常与取消叠加的真实故障面：`gather` 首错后兄弟任务的命运、`shield` 包装层与内部任务的分离、锁与有界信号量下溢异常类型的差异，以及 Python 3.13 队列内部 `_finished` 事件和未完成计数的精确互动。

全部编排继续沿用门闩事件与 `sleep(0)` 建立确定性顺序，不使用毫秒级睡眠猜测完成先后；测试结束后每个创建的 Task 都在 `finally` 中经 `await asyncio.gather(..., return_exceptions=True)` 回收，因此子进程 stderr 保持零字节。

```python
import asyncio
import sys

sys.stdout.reconfigure(newline='\n')


async def main():
    results = []

    t1 = t2 = t3 = None
    ok = False
    gate = asyncio.Event()

    async def fail_first():
        raise KeyError('first_key_err')

    async def wait_then_ok():
        await gate.wait()
        return 'slow_ok_val'

    async def wait_then_fail():
        await gate.wait()
        raise RuntimeError('second_rt_err')

    try:
        t1 = asyncio.create_task(fail_first())
        t2 = asyncio.create_task(wait_then_ok())
        t3 = asyncio.create_task(wait_then_fail())
        raised_args = None
        try:
            await asyncio.gather(t1, t2, t3)
        except KeyError as e:
            raised_args = e.args
        pending_after_raise = (not t2.done()) and (not t3.done())
        gate.set()
        tail = await asyncio.gather(t2, t3, return_exceptions=True)
        ok = (raised_args == ('first_key_err',) and pending_after_raise
              and tail[0] == 'slow_ok_val' and isinstance(tail[1], RuntimeError)
              and tail[1].args == ('second_rt_err',))
    except Exception:
        ok = False
    finally:
        gate.set()
        await asyncio.gather(*[t for t in (t1, t2, t3) if t is not None], return_exceptions=True)
    results.append(('gather_first_raise_leaves_peers', ok))

    ok = False
    tasks = []

    async def fail_v():
        raise ValueError('val_bad')

    async def fail_k():
        raise KeyError('key_bad')

    try:
        t_a = asyncio.create_task(asyncio.sleep(0, result='first_ok'))
        t_b = asyncio.create_task(fail_v())
        t_c = asyncio.create_task(asyncio.sleep(0, result='third_ok'))
        t_d = asyncio.create_task(fail_k())
        tasks = [t_a, t_b, t_c, t_d]
        g = await asyncio.gather(*tasks, return_exceptions=True)
        ok = (isinstance(g, list) and len(g) == 4
              and g[0] == 'first_ok' and g[2] == 'third_ok'
              and isinstance(g[1], ValueError) and g[1].args == ('val_bad',)
              and isinstance(g[3], KeyError) and g[3].args == ('key_bad',))
    except Exception:
        ok = False
    finally:
        await asyncio.gather(*tasks, return_exceptions=True)
    results.append(('gather_return_exc_slots', ok))

    ok = False
    try:
        loop = asyncio.get_running_loop()
        f1 = loop.create_future()
        f2 = loop.create_future()
        f1.set_result('fut_a')
        f2.set_result('fut_b')
        g_fut = await asyncio.gather(f2, f1)
        g_none = await asyncio.gather()
        ok = g_fut == ['fut_b', 'fut_a'] and type(g_none) is list and len(g_none) == 0
    except Exception:
        ok = False
    results.append(('gather_accepts_future_empty', ok))

    ok = False
    inner_t = None

    async def quick_val():
        await asyncio.sleep(0)
        return 'qv'

    try:
        inner_t = asyncio.create_task(quick_val())
        sh = asyncio.shield(inner_t)
        fut_ok = isinstance(sh, asyncio.Future) and type(sh).__name__ == 'Future'
        ct_err_type = None
        ct_err_msg = None
        try:
            asyncio.create_task(asyncio.shield(inner_t))
        except TypeError as e:
            ct_err_type = type(e).__name__
            ct_err_msg = str(e)
        sh_val = await sh
        inner_val = await inner_t
        async def imm():
            return 42
        imm_val = await asyncio.shield(imm())
        ok = (fut_ok and ct_err_type == 'TypeError' and 'coroutine' in ct_err_msg
              and sh_val == 'qv' and inner_val == 'qv' and imm_val == 42)
    except Exception:
        ok = False
    finally:
        if inner_t is not None:
            await asyncio.gather(inner_t, return_exceptions=True)
    results.append(('shield_future_and_create_task', ok))

    ok = False
    inner_task = outer_task = None
    inner_gate = asyncio.Event()
    inner_started = asyncio.Event()

    async def inner_work():
        inner_started.set()
        await inner_gate.wait()
        return 'inner_finished'

    async def outer_wait():
        return await asyncio.shield(inner_task)

    try:
        inner_task = asyncio.create_task(inner_work())
        await inner_started.wait()
        shield_ref = asyncio.shield(inner_task)
        outer_task = asyncio.create_task(outer_wait())
        await asyncio.sleep(0)
        outer_task.cancel()
        caught_cancel = False
        try:
            await outer_task
        except asyncio.CancelledError:
            caught_cancel = True
        outer_cancelled = outer_task.cancelled()
        inner_alive = (not inner_task.done()) and (not inner_task.cancelled())
        shield_ref_alive = not shield_ref.done()
        inner_gate.set()
        r_inner = await inner_task
        r_ref = await shield_ref
        ok = (caught_cancel and outer_cancelled and inner_alive and shield_ref_alive
              and r_inner == 'inner_finished' and r_ref == 'inner_finished')
    except Exception:
        ok = False
    finally:
        inner_gate.set()
        pend = [t for t in (inner_task, outer_task) if t is not None]
        await asyncio.gather(*pend, return_exceptions=True)
    results.append(('shield_cancel_isolates_inner', ok))

    ok = False
    sh2 = None
    t_in = None
    t_out = None
    slow_gate = asyncio.Event()

    async def inner_fail():
        raise ValueError('inner_fail_msg')

    async def slow_fail():
        await slow_gate.wait()
        raise ValueError('late_inner_err')

    try:
        v_err = None
        try:
            await asyncio.shield(inner_fail())
        except ValueError as e:
            v_err = str(e)

        async def outer_wrap(ti):
            return await asyncio.shield(ti)

        t_in = asyncio.create_task(slow_fail())
        sh2 = asyncio.shield(t_in)
        t_out = asyncio.create_task(outer_wrap(t_in))
        await asyncio.sleep(0)
        t_out.cancel()
        outer_cancelled = False
        try:
            await t_out
        except asyncio.CancelledError:
            outer_cancelled = True
        slow_gate.set()
        sh2_err = None
        try:
            await sh2
        except ValueError as e:
            sh2_err = str(e)
        clean = await asyncio.gather(t_in, return_exceptions=True)
        ok = (v_err == 'inner_fail_msg' and outer_cancelled and t_out.cancelled()
              and sh2_err == 'late_inner_err'
              and len(clean) == 1 and isinstance(clean[0], ValueError)
              and clean[0].args == ('late_inner_err',))
    except Exception:
        ok = False
    finally:
        slow_gate.set()
        await asyncio.gather(*[t for t in (t_in, t_out, sh2) if t is not None], return_exceptions=True)
    results.append(('shield_propagates_real_exc', ok))

    ok = False
    ls = []
    try:
        lk = asyncio.Lock()
        init_unlocked = not lk.locked()
        acq_ret = await lk.acquire()
        locked_now = lk.locked()
        lorder = []

        async def lacq(i):
            async with lk:
                lorder.append(i)

        ls = [asyncio.create_task(lacq(i)) for i in range(3)]
        await asyncio.sleep(0)
        all_pend = all(not x.done() for x in ls) and lk.locked()
        rel_ret = lk.release()
        g = await asyncio.gather(*ls)
        ok = (init_unlocked and acq_ret is True and locked_now and all_pend
              and rel_ret is None and g == [None, None, None]
              and lorder == [0, 1, 2] and not lk.locked())
    except Exception:
        ok = False
    finally:
        await asyncio.gather(*ls, return_exceptions=True)
    results.append(('lock_fifo_async_with', ok))

    ok = False
    try:
        lk = asyncio.Lock()
        lk_type = None
        lk_msg = None
        try:
            lk.release()
        except RuntimeError as e:
            lk_type = type(e).__name__
            lk_msg = str(e)
        not_value_err = not isinstance(ArithmeticError(), ValueError)
        s_zero = asyncio.Semaphore(0)
        sem_zero_locked = s_zero.locked()
        sem_rel_ret = s_zero.release()
        sem_zero_unlocked = not s_zero.locked()
        await asyncio.wait_for(s_zero.acquire(), timeout=1.0)
        ok = (lk_type == 'RuntimeError' and lk_msg == 'Lock is not acquired.' and not_value_err
              and sem_zero_locked and sem_rel_ret is None and sem_zero_unlocked)
    except Exception:
        ok = False
    results.append(('lock_vs_sem_underflow_types', ok))

    ok = False
    pt = None
    base_flags = {}

    async def catch_probe(flags):
        try:
            await asyncio.sleep(60)
        except Exception:
            flags['exc'] = True
        except asyncio.CancelledError:
            flags['cancel'] = True
            raise

    try:
        ce_base = issubclass(asyncio.CancelledError, BaseException)
        ce_not_exc = not issubclass(asyncio.CancelledError, Exception)
        outer_flags = {}

        async def runner_probe(fl):
            try:
                await catch_probe(fl)
            except asyncio.CancelledError:
                fl['outer_caught_cancel'] = True

        pt = asyncio.create_task(catch_probe(base_flags))
        await asyncio.sleep(0)
        pt.cancel()
        re_raised = False
        try:
            await pt
        except asyncio.CancelledError:
            re_raised = True
        pt2 = asyncio.create_task(runner_probe(outer_flags))
        await asyncio.sleep(0)
        pt2.cancel()
        await pt2
        timeout_caught = False
        try:
            await asyncio.wait_for(asyncio.Event().wait(), timeout=0.05)
        except TimeoutError:
            timeout_caught = True
        ok = (ce_base and ce_not_exc and re_raised and pt.cancelled()
              and base_flags == {'cancel': True}
              and outer_flags == {'cancel': True, 'outer_caught_cancel': True}
              and timeout_caught)
    except Exception:
        ok = False
    finally:
        if pt is not None:
            await asyncio.gather(pt, return_exceptions=True)
    results.append(('cancelled_error_not_exception', ok))

    ok = False
    results_q = {}
    worker_tasks = []
    try:
        q_early = asyncio.Queue()
        early_none = await asyncio.wait_for(q_early.join(), timeout=0.5)

        q = asyncio.Queue(maxsize=2)

        async def producer():
            for i in range(6):
                await q.put(i)

        async def consumer():
            while True:
                item = await q.get()
                try:
                    results_q[item] = item * 2
                finally:
                    q.task_done()

        pt_prod = asyncio.create_task(producer())
        cs = [asyncio.create_task(consumer()) for _ in range(2)]
        worker_tasks = [pt_prod] + cs
        await asyncio.wait_for(pt_prod, timeout=3.0)
        await asyncio.wait_for(q.join(), timeout=3.0)
        joined_all6 = q.empty() and len(results_q) == 6
        for c in cs:
            if not c.done():
                c.cancel()
        await asyncio.gather(*cs, return_exceptions=True)

        q2 = asyncio.Queue()
        q2.put_nowait('kept_item')
        q2.shutdown()
        drained_v = await q2.get()
        q2.task_done()
        sd_empty_err = None
        put_err = None
        try:
            await q2.get()
        except asyncio.QueueShutDown as e:
            sd_empty_err = (type(e).__name__, str(e))
        try:
            q2.put_nowait('nope')
        except asyncio.QueueShutDown as e:
            put_err = (type(e).__name__, str(e))
        await asyncio.wait_for(q2.join(), timeout=1.0)
        ok = (early_none is None and joined_all6 and q.empty()
              and set(results_q.keys()) == {0, 1, 2, 3, 4, 5}
              and [results_q[k] for k in range(6)] == [0, 2, 4, 6, 8, 10]
              and drained_v == 'kept_item'
              and sd_empty_err == ('QueueShutDown', '')
              and put_err == ('QueueShutDown', ''))
    except Exception:
        ok = False
    finally:
        for t in worker_tasks:
            if not t.done():
                t.cancel()
        await asyncio.gather(*worker_tasks, return_exceptions=True)
    results.append(('queue_pipeline_join_shutdown', ok))

    names = [n for n, _ in results]
    if len(results) != 10 or len(set(names)) != 10 or not all(v is True for _, v in results):
        for n, v in results:
            if v is not True:
                sys.stderr.write('FAILED: ' + n + '\n')
        sys.exit(1)
    for n, _ in results:
        sys.stdout.write(n + '=true\n')


asyncio.run(main())
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
gather_first_raise_leaves_peers=true
gather_return_exc_slots=true
gather_accepts_future_empty=true
shield_future_and_create_task=true
shield_cancel_isolates_inner=true
shield_propagates_real_exc=true
lock_fifo_async_with=true
lock_vs_sem_underflow_types=true
cancelled_error_not_exception=true
queue_pipeline_join_shutdown=true
```

前两组 `gather_first_raise_leaves_peers=true` 与 `gather_return_exc_slots=true` 把 `gather` 两种异常策略的区别做实。第一组创建三个任务：第一个立刻抛 `KeyError('first_key_err')`，另外两个阻塞在门闩 `gate` 上（第二个门闩放行后正常返回字符串，第三个放行后抛 `RuntimeError('second_rt_err')`）。外层 `await gather` 很快抛出首个 `KeyError`，此时两个兄弟任务都还 `not done()`——这直接证明 `return_exceptions = False` 只是把第一个完成的异常向外传播，不会取消其他子任务。随后我们打开 `gate` 并用 `gather(t2, t3, return_exceptions=True)` 回收，拿到正常字符串和第二枚 `RuntimeError` 实例。如果生产代码在 `try` 里只接住首个异常就离开函数作用域，剩余后台任务就成了没人管的孤儿，完成或失败时可能在垃圾回收阶段往 stderr 打印未取异常告警。第二组混合放入两个正常协程与分别抛 `ValueError`、抛 `KeyError` 的两个协程，`return_exceptions = True` 返回长度恰为 4 的列表，索引 0 和 2 是原返回值，索引 1 和 3 是对应类型的异常实例且 `.args` 完整保留。第三组 `gather_accepts_future_empty=true` 说明 `gather` 不只收协程，也可以直接收事件循环创建并已 `set_result` 的 `Future` 对象，且仍然按参数位置而非 `set_result` 顺序返回结果，空参数时返回普通空列表。

第 4、5、6 组是 `shield` 的三层真相。`shield_future_and_create_task=true` 验证 `asyncio.shield` 接收任务后返回的对象类型名恰是 `Future` 且是 `asyncio.Future` 实例，因此把它直接传给只接收协程的 `asyncio.create_task` 会抛 `TypeError`，消息里含 `coroutine`；正确姿势是包一层 `async def outer(): return await asyncio.shield(t)` 再 `create_task`。`shield_cancel_isolates_inner=true` 用双门闩完成取消隔离铁证：内部任务已启动并在门闩上等待时，外层任务被 `cancel()`，我们特意用 `except asyncio.CancelledError:` 捕获到取消（用 `except Exception:` 根本接不住它），此时 `outer_task.cancelled()` 为真，而内部任务 `done()` 和 `cancelled()` 都为假；更细的一点是在取消外层之前预先建立的另一个 `shield` 包装 Future 也没受影响，放行门闩后内部任务和这枚存活的 `shield` Future 都返回 `'inner_finished'`。

`shield_propagates_real_exc=true` 进一步说明 `shield` 只隔离“外往内”的取消，不隔离“内往外”的异常：内部直接抛 `ValueError('inner_fail_msg')` 时 `await shield` 原样抛出它；若外层先被取消而内部随后才抛 `ValueError('late_inner_err')`，另一层未被取消的 `shield` 包装依然能收到这枚延迟异常——所以保留内部任务或存活包装引用并显式 `await` 是避免未取异常警告的关键。这也解释了为什么把 `shield` 简单理解成“吞掉异常的防火墙”是错的：它不吞业务错误，只是在外层取消信号与内部任务之间加了一道单向隔板。

第 7 到第 9 组把锁、下溢异常与取消继承放在一起对照。`lock_fifo_async_with=true` 中主协程持有 `Lock` 后挂入 3 个用 `async with lk:` 排队的任务，主协程只调一次 `release()`，3 个任务通过 `async with` 的退出释放接力按 `[0, 1, 2]` 顺序进入临界区，全部结束后锁回到未锁定状态，`release` 本身返回 `None`。`lock_vs_sem_underflow_types=true` 验证未持锁调用 `lk.release()` 抛的是 `RuntimeError` 且消息精确为 `'Lock is not acquired.'`，不是有界信号量那种 `ValueError`；而 `Semaphore(0)` 初始 `locked()` 为真，调用一次 `release` 不抛错并立即使 `locked()` 变假，许可随即能被 `acquire` 取走。

`cancelled_error_not_exception=true` 从继承层解释为什么上面的捕获必须精确：`asyncio.CancelledError` 是 `BaseException` 的直接子类、不是 `Exception` 子类。协程里先写 `except Exception:` 再写 `except asyncio.CancelledError:`，取消信号只会命中第二个分支并把标记写进闭包字典后重新抛出，任务最终以 `.cancelled()` 为真收场；同理用 `wait_for` 等待未置位 `Event` 超时抛出的也是内建 `TimeoutError`。顺带一提，Python 3.13 的 `asyncio` 还提供 `Condition` 与 `Barrier`（本机 `hasattr` 检查均为真），当需要多阶段集合点而不是单次广播门闩时可以在它们之上做更复杂的同步，但它们的等待者同样遵循任务取消规则。

最后一组 `queue_pipeline_join_shutdown=true` 把我们调试过程中真实踩到并复现的 `join` 竞态固化成了断言。直接查看 Python 3.13 的 `asyncio/queues.py` 源码可以看到：`__init__` 里 `_unfinished_tasks` 初始化为 0，`_finished` 是一个初始已 `set` 的 `Event`；`put_nowait` 每次都会让未完成计数加一并执行 `self._finished.clear()`；`task_done` 在计数减到 0 时执行 `self._finished.set()`；而 `join` 的函数体是单次的 `if self._unfinished_tasks > 0: await self._finished.wait()`，而不是循环检查。这意味着如果生产者还在持续 `put`，消费者把已入队项迅速 `task_done` 使计数中途归零，`join` 完全可能在整个生产批次结束前就被放行（实测中生产者只入队前半段、`join` 就返回，队列看似空了但剩余数据还没入队）。因此标准模式必须先 `await producer` 再 `await q.join()`。这组断言还验证了 Python 3.13 的 `Queue.shutdown()`：非空队列在 `shutdown()` 后先正常吐出已有项并完成 `task_done`，排空后 `get` 与 `put_nowait` 都抛 `QueueShutDown`（消息为空串），`join` 正常返回。用 `shutdown` 配合队列排空做停机，比手动管理哨兵数量更不容易漏 `task_done`。

## 注意事项与适用边界

- `task_done()` 必须与成功取出的任务严格一一配对，只 `get` 不 `task_done` 会让 `join` 永久挂起；同时不要把空队列上 `join` 立即返回当成生产者已经结束的信号。
- 所有需要编排先后顺序的测试和清理逻辑用 `Event` 门闩或 `await asyncio.sleep(0)` 推进，不要用固定毫秒 `sleep` 赌先后；`wait_for` 仅用于确实要验证超时分支的路径。
- 取消外层 `shield` 等待包装后内部任务仍在独立运行，若内部稍后抛异常而没有任何引用去取结果，收尾可能报告未取异常，务必保存任务引用并在停机时统一回收。
- 不要把 `except Exception:` 当取消兜底：`CancelledError` 继承 `BaseException`，捕获后要继续 `raise` 让任务如实标记取消。

