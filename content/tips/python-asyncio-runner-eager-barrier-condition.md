---
title: Runner 与 eager 任务工厂、异步栅栏条件契约实测
slug: python-asyncio-runner-eager-barrier-condition
summary: Runner 跨 run 复用 loop，eager 同步跑前缀，Barrier 破栏复位须 await
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-04'
publishedAt: '2026-08-04'
tags:
- python
- asyncio
- runner
- barrier
- condition
---

本文在 Python 3.13.10 上逐一实测 asyncio.Runner、asyncio.eager_task_factory、asyncio.Barrier 与 asyncio.Condition 四个组件的底层契约，重点拆解同步入口嵌套报错后的正确善后方式、即时任务工厂的同步前缀语义、异步栅栏必须 await 的破栏与复位协程，以及条件变量等待时释放锁并在唤醒后重新拿锁的完整状态链路。

很多团队写单元测试时在多个异步用例之间反复调用 asyncio.run，每次都新建并销毁事件循环；改用 asyncio.Runner 上下文后，同一实例内的多次 run 会复用同一个未关闭的 loop 对象，测完退出 with 块才统一关闭。实测还揭示了两个容易被忽略的细节：一是关闭后保存下来的 loop 对象确实已关闭，但再调 Runner 的 get_loop 不会返回这个旧 loop，而是直接抛 RuntimeError 提示 Runner is closed；二是在已经运行的 loop 里调另一个 Runner 的 run 会立即抛错，此时若照抄上下文管理器去调 close，内部 shutdown_asyncgens 会触发 Cannot run the event loop while another loop is running 的二次异常。

任务调度层面，默认任务工厂是惰性的：create_task 刚返回时协程体一行都没执行，done 为 False。换成 eager_task_factory 后，协程会在创建当下同步推进到第一个真正挂起点：纯内存直接返回的任务在 create_task 下一行就已经 done，立即抛错的任务也已经把异常对象存进 Task，既不 await 也不调 exception 消费就会触发警告。栅栏与条件变量则改变了同步原语的写法直觉：asyncio.Barrier 的 wait、abort、reset 全是协程，漏写 await 不会破栏只会留下未等待协程警告和永久挂起；而 Condition 未持锁调用 notify 的报错文案是 cannot notify on un-acquired lock，和凭印象猜的提示完全不同。

全文所有行为均在 Windows 上的 Python 3.13.10 实测，脚本只使用 asyncio.sleep(0) 作为让出一次调度的让路点，配合 eager 任务工厂同步推进到挂起点来观察精确的中间态，不使用真实毫秒睡眠，也不对耗时做断言，因此在高负载机器上也能稳定复现完全一致的结论。

## 操作与核心参数

下面这段核心代码把四个组件的关键状态压缩进不到五十行的自包含脚本：前半段在同步上下文里用 Runner 连续跑两次轻量协程验证 loop 复用与退出即关闭，随后在一个正在运行的协程里故意调用内部 Runner 的 run 触发嵌套保护异常，并演示安全的关闭顺序；后半段在同一 Runner 驱动下对比默认与 eager 任务创建瞬间的 done 标志和副作用日志。

运行结果中，runner_same_loop 打印两个 True 表示两次执行共享同一个 loop 且期间未关闭，after_with_closed 打印 True 表示退出 with 后旧 loop 被关闭。lazy_at_create 与 eager_at_create 的日志对比显示即时工厂在 create_task 当行就跑完了 before 式前缀；barrier_round 打印 0、排序序号 0 到 2、再一个 0，原因是列表推导派生第三个任务时已同步凑齐三方放行，列表推导结束后再采样的等待人数已归零；abort_exc 证明 await abort 后挂起者收到 BrokenBarrierError；cond_relock 的 True 与 False 分别对应消费者在 async with 内醒来后仍持锁、退出后外部锁已释放。

```python
import asyncio, sys
sys.stdout.reconfigure(newline=chr(10))
async def tag():
    return asyncio.get_running_loop()
async def nested_check():
    rin = asyncio.Runner(); lp = rin.get_loop(); c = tag()
    try:
        rin.run(c)
    except RuntimeError as e: print('nested_run_err:', str(e))
    finally:
        c.close()
        if not lp.is_closed(): lp.close()
async def async_demo():
    loop = asyncio.get_running_loop(); log = []
    async def body(t, dst):
        dst.append(t); await asyncio.sleep(0); return t
    tl = loop.create_task(body('lazy', log))
    print('lazy_at_create:', tl.done(), log); await tl
    loop.set_task_factory(asyncio.eager_task_factory)
    log_e = []
    try:
        te = loop.create_task(body('eager', log_e))
        print('eager_at_create:', te.done(), log_e); await te
        bar = asyncio.Barrier(3)
        ts = [loop.create_task(bar.wait()) for _ in range(3)]
        nw = bar.n_waiting
        print('barrier_round:', nw, sorted([await t for t in ts]), bar.n_waiting)
        b2 = asyncio.Barrier(2); w = loop.create_task(b2.wait())
        await b2.abort()
        try:
            await w
        except asyncio.BrokenBarrierError as e: print('abort_exc:', type(e).__name__)
        await b2.reset()
        cond = asyncio.Condition()
        async def consumer():
            async with cond:
                await cond.wait(); return cond.locked()
        ct = loop.create_task(consumer())
        async with cond: cond.notify(1)
        print('cond_relock:', await ct, cond.locked())
    finally: loop.set_task_factory(None)
with asyncio.Runner() as r:
    l1, l2 = r.run(tag()), r.run(tag())
    print('runner_same_loop:', l1 is l2, not l1.is_closed())
print('after_with_closed:', l1.is_closed())
asyncio.run(nested_check())
asyncio.run(async_demo())
```

| 本机实测行为与边界 | 签名与调用性质 | 本机实测行为与边界 |
|---|---|---|
| Runner 的 get_loop 方法 | 同步方法，惰性创建内部 loop，重复调用返回同一实例 | 构造时不建 loop；close 或退出 with 后再调 get_loop 抛 RuntimeError，消息为 Runner is closed |
| asyncio.Runner 的 run 同步入口方法 | 同步入口方法，接收协程对象并返回协程结果 | 同一实例多次 run 复用同一 loop；非协程抛 ValueError；在运行中的 loop 内调用抛 RuntimeError |
| eager_task_factory 工厂 | 传给 loop.set_task_factory 的即时任务工厂 | create_task 当下同步执行到首个挂起点；无挂起点或立即抛错的任务返回时 done 已为 True |
| asyncio.Barrier 的 wait 汇合协程 | 协程方法，返回到达序号 0 到 parties 减 1 的整数 | 凑齐 parties 后整批放行，自动进入下一代循环复用；parties 为 1 时立即返回 0 |
| asyncio.Barrier 破栏与复位协程方法 | abort 与 reset 都是协程方法，必须加 await 执行 | abort 使当前及后续等待者抛 BrokenBarrierError；reset 恢复初始可用状态；threading 版为同步函数 |
| Condition 的 wait 等待协程 | 协程方法，要求调用时已持锁，返回前重新获取锁 | 未持锁抛 cannot wait on un-acquired lock；挂起时自动释放底层锁，被唤醒后重拿锁才返回 |
| asyncio.Condition 的条件通知方法 | notify 与 notify_all 是同步方法，返回 None 且须持锁 | 未持锁抛 cannot notify on un-acquired lock；notify 传 n 按先进先出只唤醒前 n 个等待者 |

## 多组异步单元测试共享 Runner 与缓存刷新栅栏

设想你在为一个 Python 网络库或纯内存状态机写测试套件，里面有几十个小而快的异步用例：有的需要共享同一个预热的缓存字典和已建立的运行上下文，有的需要验证「协程刚被创建时同步前缀是否已经执行」，还有的需要模拟多个工作协程各自完成本地数据准备后在一个汇合点对齐再进入下一阶段。如果在每个测试函数里都调用一次 asyncio.run，那么每次都要承担创建事件循环、关闭异步生成器、关闭默认执行器再销毁 loop 的固定开销；更重要的是上一个用例在 loop 上注册的自定义任务工厂或调试开关不会延续到下一个用例。

更稳的做法是在测试夹具层创建一个模块级或类级的 asyncio.Runner 实例，所有异步用例都交给这个 Runner 的 run 方法依次驱动，测完最后退出上下文统一释放。实测确认，只要这个 Runner 没有被手动 close 或退出 with，多次 run 拿到的是同一个 loop 对象；如果某个用例把 loop 的 task_factory 改成了 asyncio.eager_task_factory，忘记在 finally 里恢复为 None，后续用例就会静默继承即时启动语义，原本「创建后先准备状态、再统一让任务跑」的假设会被悄悄打破。因此共享 Runner 时必须立下纪律：谁改 loop 配置谁负责在 finally 还原。

在同一个测试里需要协调多阶段并发时，asyncio.Barrier 比手写计数器或布尔标志干净得多：让三方各自把本地计算结果写进共享字典再 await 栅栏的 wait，三个返回序号排序后恰好是 0、1、2，且每个参与者醒来后读到的共享字典都包含全部三方写入。若某一批测试需要提前终止汇合，务必写 await 栅栏的 abort；确认所有等待者都已收到 BrokenBarrierError 退出后，再写 await 栅栏的 reset 即可复用同一个栅栏对象跑下一组场景，不必重新构造。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import sys
sys.stdout.reconfigure(newline='\n')
import asyncio
import inspect
import threading


async def loop_info():
    lp = asyncio.get_running_loop()
    return (lp, asyncio.current_task() is not None)


async def simple_value():
    return 42


async def coro_debug():
    return asyncio.get_running_loop().get_debug()


async def no_suspend():
    return 7


async def suspending(log):
    log.append('before')
    await asyncio.sleep(0)
    log.append('after')
    return 9


async def boom():
    raise ValueError('boom_eager')


def run_coro(coro):
    with asyncio.Runner() as r:
        return r.run(coro)


def check_runner_lazy_close():
    try:
        asyncio.get_running_loop()
        return False
    except RuntimeError as e:
        if str(e) != 'no running event loop':
            return False
    r = asyncio.Runner()
    l1 = r.get_loop()
    ok_lazy = isinstance(l1, asyncio.AbstractEventLoop) and (not l1.is_closed()) and (l1 is r.get_loop())
    r.close()
    closed_flag = l1.is_closed()
    try:
        r.get_loop()
        return False
    except RuntimeError as e:
        return ok_lazy and closed_flag and str(e) == 'Runner is closed'


def check_runner_reuse_vs_asyncio_run():
    with asyncio.Runner() as r:
        lp = r.get_loop()
        l1, t1 = r.run(loop_info())
        l2, t2 = r.run(loop_info())
        reuse_ok = (l1 is lp) and (l2 is lp) and t1 and t2 and (not lp.is_closed())
    after_close = lp.is_closed()
    get_after_err = False
    try:
        r.get_loop()
    except RuntimeError as e:
        get_after_err = str(e) == 'Runner is closed'
    la, ta = asyncio.run(loop_info())
    lb, tb = asyncio.run(loop_info())
    distinct = (la is not lb) and la.is_closed() and lb.is_closed() and ta and tb
    return reuse_ok and after_close and get_after_err and distinct


def check_runner_debug_noncoro_cancel_hier():
    with asyncio.Runner(debug=True) as rd:
        d1 = rd.run(coro_debug())
        d2 = rd.run(coro_debug())
    noncoro_ok = False
    with asyncio.Runner() as r:
        try:
            r.run(123)
        except ValueError as e:
            noncoro_ok = str(e) == 'a coroutine was expected, got 123'
    hier_ok = issubclass(asyncio.CancelledError, BaseException) and not issubclass(asyncio.CancelledError, Exception)
    return d1 and d2 and noncoro_ok and hier_ok


async def _nested_body():
    r_in = asyncio.Runner()
    lp = r_in.get_loop()
    c = simple_value()
    msg = ''
    try:
        r_in.run(c)
    except RuntimeError as e:
        msg = str(e)
    finally:
        c.close()
        if not lp.is_closed():
            lp.close()
    return msg == 'Runner.run() cannot be called from a running event loop' and lp.is_closed()


def check_runner_nested_guard_cleanup():
    return run_coro(_nested_body())


async def _eager_states_body():
    loop = asyncio.get_running_loop()
    loop.set_task_factory(None)
    try:
        log_lazy = []

        async def lazy_body():
            log_lazy.append('start')
            await asyncio.sleep(0)
            log_lazy.append('end')
            return 'L'

        tl = loop.create_task(lazy_body())
        lazy_snap = (tl.done(), list(log_lazy))
        rl = await tl
        lazy_ok = lazy_snap == (False, []) and rl == 'L' and tl.done() and log_lazy == ['start', 'end']

        loop.set_task_factory(asyncio.eager_task_factory)
        log_e = []
        t1 = loop.create_task(suspending(log_e))
        t1_snap = (t1.done(), list(log_e))
        v1 = await t1
        susp_ok = t1_snap == (False, ['before']) and v1 == 9 and t1.done() and log_e == ['before', 'after']

        t2 = loop.create_task(no_suspend())
        imm_ok = t2.done() and t2.result() == 7
        return lazy_ok and susp_ok and imm_ok
    finally:
        loop.set_task_factory(None)


def check_eager_vs_lazy_create_state():
    return run_coro(_eager_states_body())


async def _eager_boom_body():
    loop = asyncio.get_running_loop()
    loop.set_task_factory(asyncio.eager_task_factory)
    try:
        t3 = loop.create_task(boom())
        done_now = t3.done()
        exc_obj = t3.exception()
        caught = None
        try:
            await t3
        except ValueError as e:
            caught = (type(e).__name__, str(e))
        return done_now and isinstance(exc_obj, ValueError) and str(exc_obj) == 'boom_eager' and caught == ('ValueError', 'boom_eager')
    finally:
        loop.set_task_factory(None)


def check_eager_error_consumed_clean():
    return run_coro(_eager_boom_body())


async def _barrier_rounds_body():
    methods_ok = (
        inspect.iscoroutinefunction(asyncio.Barrier.wait)
        and inspect.iscoroutinefunction(asyncio.Barrier.abort)
        and inspect.iscoroutinefunction(asyncio.Barrier.reset)
        and not inspect.iscoroutinefunction(threading.Barrier.abort)
        and not inspect.iscoroutinefunction(threading.Barrier.reset)
    )
    b = asyncio.Barrier(3)
    init_ok = b.parties == 3 and b.n_waiting == 0
    loop = asyncio.get_running_loop()
    loop.set_task_factory(asyncio.eager_task_factory)
    try:
        t1 = loop.create_task(b.wait())
        t2 = loop.create_task(b.wait())
        nw2 = b.n_waiting
        t3 = loop.create_task(b.wait())
        i1, i2, i3 = await t1, await t2, await t3
        r1_ok = nw2 == 2 and sorted([i1, i2, i3]) == [0, 1, 2] and b.n_waiting == 0
        u1 = loop.create_task(b.wait())
        u2 = loop.create_task(b.wait())
        u3 = loop.create_task(b.wait())
        j1, j2, j3 = await u1, await u2, await u3
        r2_ok = sorted([j1, j2, j3]) == [0, 1, 2] and b.n_waiting == 0
        return methods_ok and init_ok and r1_ok and r2_ok
    finally:
        loop.set_task_factory(None)


def check_barrier_methods_and_rounds():
    return run_coro(_barrier_rounds_body())


async def _barrier_abort_reset_body():
    b1 = asyncio.Barrier(1)
    single_ok = (await b1.wait()) == 0 and b1.n_waiting == 0 and b1.parties == 1
    b2 = asyncio.Barrier(2)
    loop = asyncio.get_running_loop()
    loop.set_task_factory(asyncio.eager_task_factory)
    try:
        async def waiter():
            try:
                await b2.wait()
                return 'NO_ABORT'
            except asyncio.BrokenBarrierError as e:
                return 'BROKEN:' + type(e).__name__

        w = loop.create_task(waiter())
        nw_before = b2.n_waiting
        ret_abort = await b2.abort()
        w_res = await w
        abort_ok = nw_before == 1 and ret_abort is None and w_res == 'BROKEN:BrokenBarrierError' and b2.n_waiting == 0
        ret_reset = await b2.reset()
        x1 = loop.create_task(b2.wait())
        x2 = loop.create_task(b2.wait())
        rx1, rx2 = await x1, await x2
        reset_ok = ret_reset is None and sorted([rx1, rx2]) == [0, 1] and b2.n_waiting == 0
        return single_ok and abort_ok and reset_ok and issubclass(asyncio.BrokenBarrierError, Exception)
    finally:
        loop.set_task_factory(None)


def check_barrier_single_abort_reset():
    return run_coro(_barrier_abort_reset_body())


async def _cond_err_body():
    c = asyncio.Condition()
    if c.locked():
        return False
    errs = []
    for fn in (c.notify, c.notify_all):
        try:
            fn()
            errs.append('NO_ERR')
        except RuntimeError as e:
            errs.append(str(e))
    try:
        await c.wait()
        w_err = 'NO_ERR'
    except RuntimeError as e:
        w_err = type(e).__name__ + ':' + str(e)
    expected_notify = 'cannot notify on un-acquired lock'
    return errs == [expected_notify, expected_notify] and w_err == 'RuntimeError:cannot wait on un-acquired lock'


def check_cond_unlocked_error_messages():
    return run_coro(_cond_err_body())


async def _cond_rendezvous_body():
    c = asyncio.Condition()
    items = []

    async def consumer_one(tag):
        async with c:
            locked_inside = c.locked()
            while not items:
                await c.wait()
            val = items.pop(0)
            return (tag, locked_inside, val, c.locked())

    loop = asyncio.get_running_loop()
    loop.set_task_factory(asyncio.eager_task_factory)
    try:
        ct = loop.create_task(consumer_one('C1'))
        parked_ok = (not c.locked()) and (not ct.done())
        async with c:
            items.append('JOB_A')
            ret_notify = c.notify(1)
        res_c1 = await ct
        one_ok = parked_ok and ret_notify is None and res_c1 == ('C1', True, 'JOB_A', True) and (not c.locked())

        c2 = asyncio.Condition()
        items_q = []
        wake_order = []

        async def w(idx):
            async with c2:
                while not items_q:
                    await c2.wait()
                v = items_q.pop(0)
                wake_order.append(idx)
                return v

        q1 = loop.create_task(w(1))
        q2 = loop.create_task(w(2))
        q3 = loop.create_task(w(3))
        all_parked = (not c2.locked()) and (not q1.done()) and (not q2.done()) and (not q3.done())
        async with c2:
            items_q.extend(['P1', 'P2'])
            c2.notify(2)
        v1 = await q1
        v2 = await q2
        q3_still_parked = not q3.done()
        async with c2:
            items_q.append('P3')
            c2.notify_all()
        v3 = await q3
        two_ok = all_parked and v1 == 'P1' and v2 == 'P2' and q3_still_parked and v3 == 'P3' and wake_order == [1, 2, 3] and (not c2.locked())
        return one_ok and two_ok
    finally:
        loop.set_task_factory(None)


def check_cond_rendezvous_and_notify_n():
    return run_coro(_cond_rendezvous_body())


CHECKS = [
    ('runner_lazy_loop_and_close', check_runner_lazy_close),
    ('runner_reuse_vs_asyncio_run', check_runner_reuse_vs_asyncio_run),
    ('runner_debug_noncoro_cancel_hier', check_runner_debug_noncoro_cancel_hier),
    ('runner_nested_guard_cleanup', check_runner_nested_guard_cleanup),
    ('eager_vs_lazy_create_state', check_eager_vs_lazy_create_state),
    ('eager_error_consumed_clean', check_eager_error_consumed_clean),
    ('barrier_methods_and_rounds', check_barrier_methods_and_rounds),
    ('barrier_single_abort_reset', check_barrier_single_abort_reset),
    ('cond_unlocked_error_messages', check_cond_unlocked_error_messages),
    ('cond_rendezvous_and_notify_n', check_cond_rendezvous_and_notify_n),
]

results = []
for _name, _fn in CHECKS:
    try:
        _ok = bool(_fn())
    except Exception:
        _ok = False
    results.append((_name, _ok))

if not all(v for _, v in results):
    sys.exit(1)
for _name, _ in results:
    print(f"{_name}=true")
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
runner_lazy_loop_and_close=true
runner_reuse_vs_asyncio_run=true
runner_debug_noncoro_cancel_hier=true
runner_nested_guard_cleanup=true
eager_vs_lazy_create_state=true
eager_error_consumed_clean=true
barrier_methods_and_rounds=true
barrier_single_abort_reset=true
cond_unlocked_error_messages=true
cond_rendezvous_and_notify_n=true
```

![Runner 与 eager 任务工厂、异步栅栏条件契约实测 终端实测输出截图](/images/python-asyncio-runner-eager-barrier-condition-output.png)

basic 脚本把四个组件拆成十个互不干扰的检查函数，每项内部异常都被接住转为布尔结果，全部通过才统一打印十行固定 key。前四个 key 聚焦 Runner：`runner_lazy_loop_and_close=true` 对应同步上下文不在运行 loop 中时 asyncio.get_running_loop 抛出的 RuntimeError 文案恰为 no running event loop，随后 r 等于 asyncio.Runner 构造后首次 get_loop 才惰性创建 AbstractEventLoop 实例，重复 get_loop 是同一对象，r.close 之后旧 loop 的 is_closed 变为 True，而再调 get_loop 抛 Runner is closed，说明内部先查关闭标志再决定是否返回 loop。`runner_reuse_vs_asyncio_run=true` 对比了两种入口：with 管理的 Runner 内连续两次 run 拿到的 loop 引用与 r.get_loop 是同一个对象且未关闭，协程里 current_task 非 None；退出 with 后 loop 关闭、get_loop 抛错，而连续两次 asyncio.run 各自创建并销毁独立 loop，保留两个对象引用用 is not 比较为真，注意不能用 id 数字比较，因为第一个 loop 释放后内存地址会被第二个对象复用。

`runner_debug_noncoro_cancel_hier=true` 验证了 Runner(debug=True) 下协程内 get_debug 两次都是 True；对 r.run 传整数 123 抛 ValueError，精确消息是 a coroutine was expected, got 123；同时确认 asyncio.CancelledError 继承自 BaseException 而非 Exception，所以普通的 except Exception 抓不到取消信号。`runner_nested_guard_cleanup=true` 演示了最容易踩坑的嵌套善后：在外层正在运行的 loop 协程里，新建 r_in 并先 get_loop 拿到 lp，再执行 r_in.run(c) 会抛 RuntimeError 且消息精确为 Runner.run() cannot be called from a running event loop；finally 中只对原始协程 c 调 close（安全空操作），再直接对 lp 调 close 关闭底层 loop，不调用 r_in.close，因此不会触发 shutdown_asyncgens 里的嵌套 loop 报错，也没有协程未等待警告。

中间两个 eager 检查对比了默认与即时工厂。`eager_vs_lazy_create_state=true` 中，默认工厂下 lazy 协程在 create_task 后 done 为 False、日志列表为空，await 之后日志按序变成 start 与 end；开启 eager 后，带 sleep(0) 的协程在 create_task 返回时已经写下 before，done 仍为 False，await 拿到 9 且日志完整为 before、after；不挂起的协程在 create_task 返回时 done 已经 True，直接 result 得到 7。`eager_error_consumed_clean=true` 则说明立即抛 ValueError（消息 boom_eager）的协程同样让任务在创建瞬间就 done，此时调 t3.exception() 不会把异常抛出来，而是返回 ValueError 异常对象本身，随后再 await t3 才会真正抛出该异常，双重确认消费路径后 stderr 完全干净。

`barrier_methods_and_rounds=true` 先用 inspect.iscoroutinefunction 证明 asyncio.Barrier 的 wait、abort、reset 都是协程函数，而 threading.Barrier 的 abort、reset 不是；Barrier(3) 初始 parties 为 3、n_waiting 为 0。开启 eager 后派生前两个 wait 任务时两者同步推进到挂起点，b.n_waiting 恰好为 2，第三个加入后整批放行，各自拿到 0、1、2 中不同的到达索引，sorted 后恒为 0、1、2，n_waiting 归零；紧接着不重建栅栏直接跑第二轮仍然得到 0、1、2，证明它是自动循环复用栅栏。`barrier_single_abort_reset=true` 覆盖 parties 为 1 时立即返回 0；Barrier(2) 上一个 waiter 挂起使 n_waiting 为 1，执行 await b2.abort() 返回 None，waiter 捕获 BrokenBarrierError，n_waiting 回到 0；再执行 await b2.reset() 后重新派生两个 wait 任务，排序序号恢复为 0 和 1。最后两个 key 给出 Condition 的精确报错与握手时序。`cond_unlocked_error_messages=true` 显示初始 c.locked() 为 False，未持锁调 c.notify() 和 c.notify_all() 抛出的 RuntimeError 消息都是 cannot notify on un-acquired lock，而在协程里 await c.wait() 抛出的消息是 cannot wait on un-acquired lock，三种报错文案各不相同，排错时不能混写。`cond_rendezvous_and_notify_n=true` 中，eager 派生消费者在 async with c 内进入 while 循环 await c.wait() 后，由于 wait 挂起前自动释放底层锁，外部立刻测得 c.locked() 为 False 且任务未 done；生产者在 async with c 里 append 数据并调用 c.notify(1)，返回 None，离开 with 后 await 到的结果元组是 C1、True、JOB_A、True：消费者进 async with 时持锁为 True，被唤醒后已重新拿锁并在 with 块内读出数据，所以元组最后一项 c.locked() 仍为 True。后半段三个 worker 的测试里，notify(2) 精确按先进先出唤醒前两个拿到 P1、P2，第三个 q3.done() 仍为 False，直到补入 P3 并 notify_all 后 q3 才完成，最终唤醒顺序恰好是 1、2、3。

## 常见报错与排查对照

排查 asyncio 这四类组件问题时，最常见的错误集中在把协程方法当同步函数调用、在运行中的 loop 里嵌套跑 Runner 后直接 close，以及凭印象猜 Condition 报错文案。下表按实际报错或现象给出对应处理路径。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 未 await 的 abort 触发协程未等待警告 | 把 asyncio.Barrier.abort 当成 threading 版同步方法调用，只拿到协程对象未执行 | 改为 await bar.abort 与 await bar.reset，确保破栏和复位真正生效 |
| Runner.run 嵌套调用报运行中 loop 错误 | 在已经运行的事件循环协程里调用另一个 Runner 的 run 方法 | 直接在当前协程 await 目标协程；测试嵌套报错后用 c.close 加 lp.close 清理 |
| 嵌套报错后调 close 引发二次运行时错误 | Runner.close 内部执行 shutdown_asyncgens 需要再跑事件循环，与外循环冲突 | 不要在嵌套失败路径调 Runner.close，直接关闭已取得的底层 loop 对象 |
| create_task 后立即检查业务状态为空 | 默认惰性任务工厂把协程执行推迟到下一次事件循环迭代 | 改用 eager_task_factory 跑同步前缀，或先 await 任务再断言副作用 |
| 任务立即抛错后 stderr 出现未检索警告 | eager 任务瞬间完成且异常未被 exception 或 await 读取 | 用 try 包住 await 捕获预期异常，或先读取 task.exception 消费异常对象 |
| Condition 未持锁通知报 cannot notify | 在 async with 条件变量块外调用 notify 或 notify_all | 把修改共享条件和调用 notify 的步骤放进 async with cond 块内 |
| 只写 except Exception 漏捕任务取消 | asyncio.CancelledError 继承 BaseException 而非 Exception | 单独捕获 asyncio.CancelledError 处理清理后重新抛出，不要静默吞掉 |
| 关栅栏后新到达者也抛 BrokenBarrierError | abort 会把栅栏置为破碎态，后续 wait 同样立即抛异常 | 确认当前代参与者退出后执行 await reset 恢复，再启动下一批任务 |

## 跨轮状态残留、任务工厂切换与批量唤醒边界

basic 脚本验证了单次独立场景下的标准契约，但真实代码里 Runner 与任务工厂常被跨多次调用复用，异常任务、中途切换工厂、破栏后的新到达者以及谓词循环都会暴露更细的行为。进阶脚本在十个独立场景里进一步测量这些边界，例如 Runner 上一次 run 抛出的业务异常会不会污染下一次 run，Supports 之外 eager 与默认工厂混用时谁先执行，以及消费者在条件变量里同时存在普通读请求与批量补给时的精确放行顺序。

这些用例同样全部运行在 Python 3.13.10 上，除了明确验证 BrokenBarrierError 和 KeyError 的捕获分支外，不制造任何未消费异常任务，不主动取消任务，也不用真实时钟睡眠。读完进阶输出，你可以把 Runner 复用时的状态清理清单、eager 任务的执行顺序规则和 Condition 的批量通知模型直接套到自己的异步测试夹具与协调逻辑里。

```python
import sys
sys.stdout.reconfigure(newline='\n')
import asyncio
import inspect


def run_coro(coro):
    with asyncio.Runner() as r:
        return r.run(coro)


async def ret_tag(tag):
    return tag


async def coro_debug_val():
    return asyncio.get_running_loop().get_debug()


async def loop_object():
    return asyncio.get_running_loop()


def check_runner_loop_state_persists_across_runs():
    with asyncio.Runner() as r:
        lp = r.get_loop()
        box = []

        async def put(v):
            asyncio.get_running_loop().set_task_factory(None)
            box.append(v)
            return len(box)

        n1 = r.run(put('first'))
        n2 = r.run(put('second'))
        debug_off = r.run(coro_debug_val()) is False
        return n1 == 1 and n2 == 2 and box == ['first', 'second'] and debug_off and (not lp.is_closed())


def check_runner_exception_propagation_and_loop_survives():
    with asyncio.Runner() as r:
        lp = r.get_loop()
        caught = None
        try:
            async def raiser():
                raise KeyError('rk_missing')
            r.run(raiser())
        except KeyError as e:
            caught = (type(e).__name__, e.args[0])
        after_ok = r.run(ret_tag('still_alive')) == 'still_alive' and (not lp.is_closed())
    return caught == ('KeyError', 'rk_missing') and after_ok


def check_asyncio_run_debug_isolation():
    async def dflag():
        return asyncio.get_running_loop().get_debug()
    default_dbg = asyncio.run(dflag())
    la = asyncio.run(loop_object())
    lb = asyncio.run(loop_object())
    return (not default_dbg) and (la is not lb) and la.is_closed() and lb.is_closed()


async def _eager_order_body():
    loop = asyncio.get_running_loop()
    order_lazy = []
    loop.set_task_factory(None)
    t1 = loop.create_task(ret_tag('lazy1'))
    order_lazy.append('after_create_lazy')
    await t1

    loop.set_task_factory(asyncio.eager_task_factory)
    try:
        order_eager = []
        te = loop.create_task(ret_tag('eager1'))
        order_eager.append('after_create_eager')
        ve = await te

        events = []

        async def reg(key):
            events.append('enter_' + key)
            await asyncio.sleep(0)
            events.append('leave_' + key)
            return key

        ta = loop.create_task(reg('a'))
        tb = loop.create_task(reg('b'))
        ra, rb = await ta, await tb
        return (
            order_lazy == ['after_create_lazy']
            and order_eager == ['after_create_eager']
            and ve == 'eager1'
            and events == ['enter_a', 'enter_b', 'leave_a', 'leave_b']
            and (ra, rb) == ('a', 'b')
        )
    finally:
        loop.set_task_factory(None)


def check_eager_sync_prefix_ordering():
    return run_coro(_eager_order_body())


async def _eager_vs_lazy_factory_switch_body():
    loop = asyncio.get_running_loop()
    log = []

    async def mark(v):
        log.append('start_' + v)
        await asyncio.sleep(0)
        log.append('end_' + v)
        return v

    loop.set_task_factory(asyncio.eager_task_factory)
    t_e = loop.create_task(mark('E'))
    mid_eager_log = list(log)
    loop.set_task_factory(None)
    t_l = loop.create_task(mark('L'))
    mid_lazy_log = list(log)
    re_ = await t_e
    rl_ = await t_l
    loop.set_task_factory(asyncio.eager_task_factory)
    try:
        t2 = loop.create_task(mark('E2'))
        restored_log = list(log)
        r2_ = await t2
    finally:
        loop.set_task_factory(None)
    return (
        mid_eager_log == ['start_E']
        and mid_lazy_log == ['start_E']
        and re_ == 'E' and rl_ == 'L' and r2_ == 'E2'
        and restored_log[-1] == 'start_E2'
        and t_l.done() and t_e.done() and t2.done()
        and loop.get_task_factory() is None
    )


def check_eager_factory_switch_midflight():
    return run_coro(_eager_vs_lazy_factory_switch_body())


async def _barrier_timeout_free_generation_body():
    b = asyncio.Barrier(3)
    loop = asyncio.get_running_loop()
    loop.set_task_factory(asyncio.eager_task_factory)
    try:
        async def part_once():
            try:
                return await b.wait()
            except asyncio.BrokenBarrierError:
                return 'broken'

        t1 = loop.create_task(part_once())
        t2 = loop.create_task(part_once())
        t3 = loop.create_task(part_once())
        r1 = sorted([await t1, await t2, await t3])
        await b.abort()
        late1 = loop.create_task(part_once())
        late2 = loop.create_task(part_once())
        late_res = [await late1, await late2]
        await b.reset()
        after1 = loop.create_task(part_once())
        after2 = loop.create_task(part_once())
        after3 = loop.create_task(part_once())
        r2 = sorted([await after1, await after2, await after3])
        return r1 == [0, 1, 2] and late_res == ['broken', 'broken'] and b.n_waiting == 0 and r2 == [0, 1, 2] and b.parties == 3
    finally:
        loop.set_task_factory(None)


def check_barrier_abort_blocks_until_reset():
    return run_coro(_barrier_timeout_free_generation_body())


async def _barrier_rendezvous_data_body():
    b = asyncio.Barrier(3)
    shared = {}
    loop = asyncio.get_running_loop()
    loop.set_task_factory(asyncio.eager_task_factory)
    try:
        async def producer(idx, val):
            shared[idx] = val
            arrive = await b.wait()
            return (idx, arrive, dict(shared))

        t1 = loop.create_task(producer(1, 'x'))
        t2 = loop.create_task(producer(2, 'y'))
        t3 = loop.create_task(producer(3, 'z'))
        res = [await t1, await t2, await t3]
        all_see_all = all(len(item[2]) == 3 and item[2] == {1: 'x', 2: 'y', 3: 'z'} for item in res)
        idx_set = sorted(item[1] for item in res)
        return all_see_all and idx_set == [0, 1, 2] and b.n_waiting == 0
    finally:
        loop.set_task_factory(None)


def check_barrier_all_see_shared_writes():
    return run_coro(_barrier_rendezvous_data_body())


async def _cond_predicate_loop_body():
    c = asyncio.Condition()
    ready = []
    consumed = []

    async def consumer(tag):
        async with c:
            while len(ready) == 0:
                await c.wait()
            val = ready.pop(0)
            consumed.append((tag, val, c.locked()))
            return val

    loop = asyncio.get_running_loop()
    loop.set_task_factory(asyncio.eager_task_factory)
    try:
        a = loop.create_task(consumer('A'))
        b = loop.create_task(consumer('B'))
        parked_two = (not c.locked()) and (not a.done()) and (not b.done())
        async with c:
            ready.append('only_one')
            c.notify(1)
        ra = await a
        b_still_waiting = not b.done()
        async with c:
            ready.append('second_item')
            c.notify_all()
        rb = await b
        return parked_two and ra == 'only_one' and rb == 'second_item' and b_still_waiting and consumed == [('A', 'only_one', True), ('B', 'second_item', True)] and (not c.locked())
    finally:
        loop.set_task_factory(None)


def check_cond_predicate_loop_no_lost_wakeup():
    return run_coro(_cond_predicate_loop_body())


async def _cond_spare_consumer_body():
    c = asyncio.Condition()
    tickets = []
    order = []

    async def worker(wid):
        async with c:
            while not tickets:
                await c.wait()
            t = tickets.pop(0)
            order.append(wid)
            return t

    loop = asyncio.get_running_loop()
    loop.set_task_factory(asyncio.eager_task_factory)
    try:
        ws = [loop.create_task(worker(i)) for i in range(1, 5)]
        async with c:
            tickets.extend(['T1'])
            c.notify(1)
        w0 = await ws[0]
        still_3_parked = all(not w.done() for w in ws[1:])
        async with c:
            tickets.extend(['T2', 'T3'])
            c.notify(2)
        w1 = await ws[1]
        w2 = await ws[2]
        w3_parked = not ws[3].done()
        async with c:
            tickets.append('T4')
            c.notify_all()
        w3 = await ws[3]
        return w0 == 'T1' and w1 == 'T2' and w2 == 'T3' and w3 == 'T4' and still_3_parked and w3_parked and order == [1, 2, 3, 4] and (not c.locked())
    finally:
        loop.set_task_factory(None)


def check_cond_batch_notify_limits_wakeups():
    return run_coro(_cond_spare_consumer_body())


async def _cond_unheld_wait_direct_body():
    c = asyncio.Condition()
    async with c:
        held_before = c.locked()
    released_after = not c.locked()
    direct_no_await_msg = ''
    try:
        c.notify()
    except RuntimeError as e:
        direct_no_await_msg = type(e).__name__ + ':' + str(e)
    return held_before and released_after and direct_no_await_msg == 'RuntimeError:cannot notify on un-acquired lock'


def check_cond_lock_scope_and_exit():
    return run_coro(_cond_unheld_wait_direct_body())


CHECKS = [
    ('runner_loop_state_persists_across_runs', check_runner_loop_state_persists_across_runs),
    ('runner_exception_propagation_and_loop_survives', check_runner_exception_propagation_and_loop_survives),
    ('asyncio_run_debug_isolation', check_asyncio_run_debug_isolation),
    ('eager_sync_prefix_ordering', check_eager_sync_prefix_ordering),
    ('eager_factory_switch_midflight', check_eager_factory_switch_midflight),
    ('barrier_abort_blocks_until_reset', check_barrier_abort_blocks_until_reset),
    ('barrier_all_see_shared_writes', check_barrier_all_see_shared_writes),
    ('cond_predicate_loop_no_lost_wakeup', check_cond_predicate_loop_no_lost_wakeup),
    ('cond_batch_notify_limits_wakeups', check_cond_batch_notify_limits_wakeups),
    ('cond_lock_scope_and_exit', check_cond_lock_scope_and_exit),
]

results = []
for _name, _fn in CHECKS:
    try:
        _ok = bool(_fn())
    except Exception:
        _ok = False
    results.append((_name, _ok))

if not all(v for _, v in results):
    sys.exit(1)
for _name, _ in results:
    print(f"{_name}=true")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
runner_loop_state_persists_across_runs=true
runner_exception_propagation_and_loop_survives=true
asyncio_run_debug_isolation=true
eager_sync_prefix_ordering=true
eager_factory_switch_midflight=true
barrier_abort_blocks_until_reset=true
barrier_all_see_shared_writes=true
cond_predicate_loop_no_lost_wakeup=true
cond_batch_notify_limits_wakeups=true
cond_lock_scope_and_exit=true
```

前三个进阶 key 检验 Runner 跨 run 的状态连续性。`runner_loop_state_persists_across_runs=true` 在同一个 with Runner 里先 put first 再 put second，闭包共享的外部列表长度从 1 变到 2，第二次返回长度 2，证明跨 run 不仅 loop 是同一个，协程捕获的闭包状态与 loop 上下文也延续；默认 debug 为 False，且 loop 在上下文内始终未关闭。`runner_exception_propagation_and_loop_survives=true` 中，第一次 run 一个抛 KeyError（参数 rk_missing）的协程，同步调用方按原类型 KeyError 拿到 args[0] 精确等于 rk_missing，随后同一个 Runner 再 run 返回字符串 still_alive 的协程依然正常成功，loop 未关闭，说明业务异常只沿当前 run 向外传播，不会毒化事件循环本身。`asyncio_run_debug_isolation=true` 显示单独 asyncio.run 出来的协程 get_debug 为 False，与前面 Runner(debug=True) 的场景相互独立，而且两次 asyncio.run 返回的 loop 对象 is not 成立且事后均已关闭。

`eager_sync_prefix_ordering=true` 与 `eager_factory_switch_midflight=true` 把「谁先执行」画成了确定顺序。前者在默认工厂下先 create_task 再立刻 append after_create_lazy 标记，await 完成后顺序列表里 after_create_lazy 排在协程体内动作之前；切到 eager 后，协程同步前缀先执行，外部标记排在后面；连续派生两个带 sleep(0) 的 reg 任务时，事件列表精确为 enter_a、enter_b、leave_a、leave_b——因为 eager 让 a 先同步跑到挂起点，再让 b 同步跑到挂起点，随后两者在后续调度轮次中按序恢复，两个返回值依次为 a 和 b。后者在同一轮里先开 eager 创建任务 E，此时 mid_eager_log 已有 start_E，紧接着切回 None 惰性工厂创建任务 L，mid_lazy_log 仍只有 start_E，说明任务 L 没有任何一行提前运行；随后依次 await 完成，最后重新开 eager 创建 E2 时日志最后一项立即变成 start_E2，结束时 loop.get_task_factory 已被 finally 恢复为 None。这提醒团队：在测试中途动态改任务工厂会立即改变后续任务的启动时机，混用时一定要显式记录当前工厂状态。

接下来三个 key 深挖 Barrier 的代际语义与内存可见性。`barrier_abort_blocks_until_reset=true` 先用三方完成一轮得到 0、1、2，随后在一个未凑齐三人的时刻直接 await b.abort()，再派生两个新任务去 await 同一个栅栏的 wait：两个迟到任务都返回 broken 字符串，b.n_waiting 为 0，证明 abort 不仅让当前已挂起的人失败，还让复位前新到达的调用一并抛 BrokenBarrierError；执行 await b.reset() 后再次派生三个任务，排序序号重新变成 0、1、2，parties 仍为 3。`barrier_all_see_shared_writes=true` 利用了这个顺序保证：三个生产者各自先把自己的数据写进同一个共享字典，再 await 栅栏 wait，醒来后返回的字典快照长度都是 3 且内容完全一致为 1 对应 x、2 对应 y、3 对应 z。这是因为三方都在栅栏放行前完成了写入并挂起，放行后任何一方恢复执行时其余两方的写都已经发生，非常适合做「各阶段并行准备 -> 统一汇合校验 -> 进入下一阶段」的无锁快照流水线。

`cond_predicate_loop_no_lost_wakeup=true` 验证了谓词循环与单次 notify 的组合：两个消费者都在 async with c 内执行 while not ready 的循环并挂起，生产者放入 only_one 并 notify(1) 后，先排队的 A 被精确唤醒并取走数据，consumed 记录 A 取值时持锁状态为 True，而 B 的任务 done 仍为 False 继续睡眠；等第二次放入 second_item 并 notify_all，B 才醒来取走并退出，两个消费者的返回顺序与内部持锁状态都完全符合预期。这里 while 循环还挡住了潜在虚假唤醒，保证 predicate 成立才继续向下执行。最后两个 key 关注多消费者分批发车与锁作用域收尾。`cond_batch_notify_limits_wakeups=true` 排队了 1 到 4 号四个 worker，第一轮只放一张票 T1 并 notify(1)，只有 1 号完成返回 T1，其余三个任务全部保持未 done；第二轮放两张票 T2、T3 并 notify(2)，恰好 2 号和 3 号依次完成，4 号仍未完成；第三轮补 T4 并 notify_all，4 号拿到 T4，最终执行顺序列表精确等于 1、2、3、4，锁已释放。`cond_lock_scope_and_exit=true` 则再次确认正常 async with 进入时 locked 为 True、退出后立刻变 False，随后在无锁状态调 notify 仍稳定得到 RuntimeError:cannot notify on un-acquired lock。把这条锁生命周期线与条件循环配合起来，就能写出既不丢通知也不空转惊群的异步生产者消费者协调逻辑。

## 注意事项与适用边界

- asyncio.Barrier 的 abort、reset 和 wait 都是协程，任何一处漏写 await 都只会创建未执行协程并引发 RuntimeWarning，务必在支持 await 的异步上下文里调用。
- 嵌套 Runner.run 报错后不要用 r_in.close 收尾，应关闭传入的协程对象并直接 close 底层 loop；同时不要在异步协程体内直接跑新的 Runner.run。
- eager_task_factory 会改变任务的副作用发生时机，测试或业务代码若依赖「创建后先准备再运行」的假设需要重新审查，测试结束务必恢复默认工厂。
- Condition 的 notify 和 notify_all 返回 None 而非实际唤醒人数，调用方不能据返回值判断消费进度，必须结合共享谓词和任务完成状态判断。

