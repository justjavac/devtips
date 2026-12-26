---
title: as_completed 超时与 wait 三模式、Future 取消实测
slug: python-futures-as-completed-wait-first-completed
summary: as_completed 超时是总预算且抛 TimeoutError，wait 只返回完成快照不抛超时也不取消任务。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-21'
publishedAt: '2026-09-21'
tags:
- python
- concurrent-futures
- asyncio
- stdlib
---

这篇用本地可重复实验拆解 `concurrent.futures` 中 `as_completed` 与 `wait` 的超时、取消与异常契约，并实测进程池序列化边界。

用 `map` 按提交顺序收结果会让先完成的快任务被排在前面的慢任务挡住；改用 `as_completed` 后，又常误以为 `timeout` 是相邻两项的最大间隔，或以为捕获超时离开 `with` 就能马上返回。实测在 Python 3.13.10 下：`as_completed` 的 `timeout` 是从进入迭代器起算的总预算，到期抛内置 `TimeoutError` 且不取消已提交任务，而 `with` 退出默认 `shutdown` 等待会把慢任务继续等完。

`wait` 采用非异常模型：返回 `DoneAndNotDoneFutures` 命名元组（含 `done` 与 `not_done` 两个 `set`），`timeout` 到期也只返回快照而不抛异常、不取消未完成任务。三种 `return_when` 常量本身就是字符串，其中 `FIRST_EXCEPTION` 最易踩坑：只有某任务真抛异常才提前返回，全部成功则退化成 `ALL_COMPLETED` 等满最慢任务。

Future 取消只对排队任务生效：运行中调 cancel 返回 False，排队返回 True。已取消 Future 的 result 与 exception 都会抛 futures.CancelledError，它继承 Exception，而 asyncio.CancelledError 继承 BaseException。进程池里 lambda 和局部闭包在 submit 时不报错，而是 feeder 线程序列化失败后才挂到 Future 上，直到 result 阶段才抛出异常。

## 操作与核心参数

代码用线程池演示 `as_completed` 完成顺序与 `map` 输入顺序的差别，对比 `wait` 在 `FIRST_EXCEPTION` 无异常与 `FIRST_COMPLETED` 时的返回分组，再用 `threading.Event` 闸门对比运行中取消与排队取消，并打印被取消 Future 的异常继承判断。

```python
import concurrent.futures as cf
import threading
import time


def job(delay, name):
    time.sleep(delay)
    return name

with cf.ThreadPoolExecutor(max_workers=4) as ex:
    futures = [ex.submit(job, d, n) for d, n in [(0.18, 'slow'), (0.09, 'mid'), (0.03, 'fast')]]
    print('as_completed order:', ','.join(f.result() for f in cf.as_completed(futures)))
    print('map order:', ','.join(ex.map(job, [0.10, 0.02], ['first', 'second'])))

with cf.ThreadPoolExecutor(max_workers=3) as ex:
    r = cf.wait([ex.submit(job, 0.02, 'ok'), ex.submit(job, 0.12, 'slow')], return_when=cf.FIRST_EXCEPTION)
    print('FIRST_EXCEPTION no error -> done:', len(r.done), 'not_done:', len(r.not_done))

with cf.ThreadPoolExecutor(max_workers=3) as ex:
    r_first = cf.wait([ex.submit(job, 0.01, 'a'), ex.submit(job, 0.15, 'b')], return_when=cf.FIRST_COMPLETED)
    print('FIRST_COMPLETED -> done:', len(r_first.done), 'not_done:', len(r_first.not_done))

gate, started = threading.Event(), threading.Event()

def hold():
    started.set()
    gate.wait(3)
    return 'ran'

ex = cf.ThreadPoolExecutor(max_workers=1)
try:
    f_running = ex.submit(hold)
    started.wait(2)
    f_queued = ex.submit(job, 0, 'queued')
    print('cancel running ->', f_running.cancel(), 'cancel queued ->', f_queued.cancel())
    gate.set()
    print('running future result:', f_running.result(timeout=2))
    try:
        f_queued.result()
    except cf.CancelledError as exc:
        print('queued CancelledError is Exception subclass:', isinstance(exc, Exception))
finally:
    gate.set()
    ex.shutdown(wait=True)
```

| 实测行为与边界 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| as_completed(fs, timeout=None) | 按完成顺序产出 Future 的迭代器，超时参数默认不限制等待总时长 | timeout 为进入后的总时间预算而非单项间隔；到期抛内置 TimeoutError，剩余任务不取消 |
| wait(fs, timeout, return_when) | 等待 Future 集合并返回完成与未完成集合的快照元组 | 超时到期不抛异常只返回 not_done 集合；返回值含两个 set，可按位置解包 |
| wait 的 return_when 参数 | ALL_COMPLETED 默认；另有 FIRST_COMPLETED 与 FIRST_EXCEPTION | 常量本身就是字符串，可直接传对应字符串；FIRST_EXCEPTION 在无异常时退化为等全部完成 |
| Future 的 cancel 取消方法 | 尝试取消尚未开始执行的任务并返回是否取消成功 | 运行中任务返回 False 且继续执行；排队任务返回 True 并进入已取消且已通知状态 |
| result(timeout) 与 exception(timeout) | 分别取回结果与失败异常对象，均可传等待超时秒数 | 超时都抛内置 TimeoutError 且不取消任务；已取消 Future 上两者都会抛 CancelledError |
| Executor.shutdown(wait=True) | 关闭执行器并决定是否等待已提交任务跑完再返回 | with 块退出默认调用 wait=True 的 shutdown；取消排队任务不会中止已在运行的慢任务 |
| ProcessPoolExecutor.submit | 提交函数到子进程执行并立即返回代表该任务的 Future | lambda 或局部闭包在 submit 时不抛错，序列化在后台 feeder 线程失败后由 result() 抛出异常 |

## 接口聚合请求的部分结果收集与慢下游止损

假设后端接口要并行汇总搜索、推荐、库存和审计四类结果：审计平时几十毫秒返回、偶发拖到数秒，而推荐与库存几十毫秒就能完成。若直接按提交顺序遍历 `map` 结果或逐个调 `result()`，排在前面的慢审计会挡住后面已算完的库存数据。改用 `ThreadPoolExecutor` 加 `as_completed` 后可以先消费先完成的 Future，让已完成部分立即拼装响应。

更危险的是超时后的收尾：`as_completed` 的 `timeout` 只让迭代器在预算点抛 `TimeoutError`，并不会停止运行中的任务；若外层包着 `with` 执行器，离开时默认等待会把慢任务继续等完，表现为超时后仍「假死」。稳妥做法是让任务循环用 `stop_event.wait` 传步长秒数代替裸 sleep，捕获超时后先 `set` 停止标志再 `cancel` 排队项，最后收拢已退出线程；若只想在限定时间取一次进度快照而不希望抛超时异常，改用 `wait` 读取 `done` 与 `not_done` 两个集合即可。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import concurrent.futures as cf
import threading
import time


def delayed_label(delay, label):
    time.sleep(delay)
    return label


def coop_wait(flag, delay, label):
    if flag.wait(delay):
        return 'stopped'
    return label


def raise_key_after(delay, key):
    time.sleep(delay)
    raise KeyError(key)


def guard(fn):
    try:
        return bool(fn())
    except Exception:
        return False


def main():
    def c_order():
        with cf.ThreadPoolExecutor(max_workers=4) as ex:
            fs = [ex.submit(delayed_label, d, s) for d, s in [(0.20, 'slow'), (0.10, 'mid'), (0.04, 'fast')]]
            order = [f.result() for f in cf.as_completed(fs)]
        return order == ['fast', 'mid', 'slow']

    def c_map_order():
        with cf.ThreadPoolExecutor(max_workers=4) as ex:
            t0 = time.monotonic()
            it = ex.map(delayed_label, [0.12, 0.02], ['A', 'B'])
            first = next(it)
            t_first = time.monotonic() - t0
            rest = list(it)
        return first == 'A' and rest == ['B'] and t_first >= 0.09 and t_first < 1.0

    def c_ac_deadline():
        err_ok = False
        got = 0
        elapsed = -1.0
        with cf.ThreadPoolExecutor(max_workers=4) as ex:
            fs = [ex.submit(time.sleep, d) for d in (0.05, 0.20, 0.50)]
            t0 = time.monotonic()
            try:
                for f in cf.as_completed(fs, timeout=0.35):
                    f.result()
                    got += 1
            except TimeoutError as e:
                err_ok = type(e) is TimeoutError and cf.TimeoutError is TimeoutError
                elapsed = time.monotonic() - t0
        return err_ok and got == 2 and 0.30 <= elapsed <= 0.48

    def c_with_waits():
        t0 = time.monotonic()
        t_in = -1.0
        fs = []
        with cf.ThreadPoolExecutor(max_workers=3) as ex:
            fs = [ex.submit(time.sleep, d) for d in (0.03, 0.45, 0.45)]
            try:
                for _ in cf.as_completed(fs, timeout=0.1):
                    pass
            except TimeoutError:
                t_in = time.monotonic() - t0
        t_out = time.monotonic() - t0
        return 0.06 <= t_in <= 0.2 and (t_out - t_in) > 0.2 and t_out < 2.0 and all(f.done() for f in fs)

    def c_coop_cancel():
        stop = threading.Event()
        s1 = threading.Event()
        s2 = threading.Event()

        def marked(flag, s_ev, label):
            s_ev.set()
            return coop_wait(flag, 1.5, label)

        ex = cf.ThreadPoolExecutor(max_workers=2)
        try:
            f1 = ex.submit(marked, stop, s1, 'A')
            f2 = ex.submit(marked, stop, s2, 'B')
            f3 = ex.submit(delayed_label, 1.5, 'C')
            ready = s1.wait(2) and s2.wait(2)
            time.sleep(0.03)
            c3 = f3.cancel()
            c1 = f1.cancel()
            stop.set()
            r1 = f1.result(timeout=2)
            r2 = f2.result(timeout=2)
            return ready and c3 is True and c1 is False and r1 == 'stopped' and r2 == 'stopped' and f3.cancelled() and f3.done()
        finally:
            stop.set()
            ex.shutdown(wait=True)

    def c_wait_tuple_timeout():
        with cf.ThreadPoolExecutor(max_workers=4) as ex:
            fw1 = ex.submit(time.sleep, 0.02)
            fw2 = ex.submit(time.sleep, 0.3)
            rw = cf.wait([fw1, fw2], timeout=0.06)
            d, nd = rw
            ok_meta = type(rw).__name__ == 'DoneAndNotDoneFutures' and isinstance(rw, tuple) and isinstance(rw.done, set) and isinstance(rw.not_done, set)
            ok_split = (d, nd) == (rw.done, rw.not_done) and len(rw.done) == 1 and len(rw.not_done) == 1 and fw2 in rw.not_done
            later = fw2.result(timeout=2) is None and not fw2.cancelled()
            return ok_meta and ok_split and later

    def c_first_completed():
        const_ok = cf.FIRST_COMPLETED == 'FIRST_COMPLETED' and cf.ALL_COMPLETED == 'ALL_COMPLETED' and cf.FIRST_EXCEPTION == 'FIRST_EXCEPTION'
        const_str = all(isinstance(x, str) for x in (cf.FIRST_COMPLETED, cf.ALL_COMPLETED, cf.FIRST_EXCEPTION))
        bogus_msg = ''
        bogus_type = False
        with cf.ThreadPoolExecutor(max_workers=4) as ex:
            r = cf.wait([ex.submit(time.sleep, 0.03), ex.submit(time.sleep, 0.3)], return_when='FIRST_COMPLETED')
            fc_ok = len(r.done) >= 1 and len(r.not_done) == 1
            ra = cf.wait([ex.submit(time.sleep, 0.01), ex.submit(time.sleep, 0.03)], return_when='ALL_COMPLETED')
            all_ok = len(ra.done) == 2 and len(ra.not_done) == 0
            fp = ex.submit(time.sleep, 0.2)
            try:
                cf.wait([fp], return_when='BOGUS', timeout=0.05)
            except ValueError as e:
                bogus_type = True
                bogus_msg = str(e)
        return const_ok and const_str and fc_ok and all_ok and bogus_type and 'Invalid return condition' in bogus_msg

    def c_first_exc_no_error():
        with cf.ThreadPoolExecutor(max_workers=3) as ex:
            fs = [ex.submit(delayed_label, 0.03, 'ok'), ex.submit(delayed_label, 0.22, 'ok')]
            t0 = time.monotonic()
            r = cf.wait(fs, return_when=cf.FIRST_EXCEPTION)
            el = time.monotonic() - t0
        return len(r.done) == 2 and len(r.not_done) == 0 and el >= 0.18 and el < 3.0

    def c_first_exc_with_error():
        with cf.ThreadPoolExecutor(max_workers=4) as ex:
            f_fast = ex.submit(delayed_label, 0.03, 'fast_ok')
            fast_res = f_fast.result(timeout=2)
            f_fail = ex.submit(raise_key_after, 0.03, 'k1')
            f_slow = ex.submit(time.sleep, 0.5)
            t0 = time.monotonic()
            rfe = cf.wait([f_fast, f_fail, f_slow], return_when=cf.FIRST_EXCEPTION)
            el = time.monotonic() - t0
            exc_names = [type(f.exception()).__name__ for f in rfe.done if not f.cancelled() and f.exception() is not None]
            return (
                fast_res == 'fast_ok'
                and el < 0.35
                and f_slow in rfe.not_done
                and len(rfe.not_done) >= 1
                and f_fast in rfe.done
                and f_fail in rfe.done
                and exc_names == ['KeyError']
            )

    def c_empty_dedup_break():
        empty_ok = list(cf.as_completed([])) == []
        with cf.ThreadPoolExecutor(max_workers=3) as ex:
            f = ex.submit(delayed_label, 0.01, 'x')
            dedup_ok = len(list(cf.as_completed([f, f]))) == 1
            f1 = ex.submit(delayed_label, 0.02, 'first')
            f2 = ex.submit(delayed_label, 0.25, 'p2')
            f3 = ex.submit(delayed_label, 0.25, 'p3')
            got = []
            for fut in cf.as_completed([f1, f2, f3]):
                got.append(fut.result())
                break
        all_done = f1.done() and f2.done() and f3.done()
        return empty_ok and dedup_ok and got == ['first'] and all_done

    results = [
        ('ac_order_fast_first', guard(c_order)),
        ('map_preserves_input_order', guard(c_map_order)),
        ('ac_timeout_total_deadline_budget', guard(c_ac_deadline)),
        ('ac_timeout_with_block_waits_remaining', guard(c_with_waits)),
        ('timeout_manual_cancel_event_stop', guard(c_coop_cancel)),
        ('wait_namedtuple_and_timeout_snapshot', guard(c_wait_tuple_timeout)),
        ('wait_first_completed_and_constants', guard(c_first_completed)),
        ('first_exception_waits_all_no_error', guard(c_first_exc_no_error)),
        ('first_exception_early_on_error', guard(c_first_exc_with_error)),
        ('as_completed_empty_dedup_break', guard(c_empty_dedup_break)),
    ]
    assert len(results) == 10
    for k, v in results:
        print(f"{k}={'true' if v else 'false'}")
    if not all(v is True for _, v in results):
        raise SystemExit(1)


if __name__ == '__main__':
    main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
ac_order_fast_first=true
map_preserves_input_order=true
ac_timeout_total_deadline_budget=true
ac_timeout_with_block_waits_remaining=true
timeout_manual_cancel_event_stop=true
wait_namedtuple_and_timeout_snapshot=true
wait_first_completed_and_constants=true
first_exception_waits_all_no_error=true
first_exception_early_on_error=true
as_completed_empty_dedup_break=true
```

![as_completed 超时与 wait 三模式、Future 取消实测 终端实测输出截图](/images/python-futures-as-completed-wait-first-completed-output.png)

先看完成顺序与迭代边界。`ac_order_fast_first=true` 验证了我们提交 0.20、0.10、0.04 秒三项任务后，`as_completed` 依次交出的标签正好是 `fast`、`mid`、`slow`，完全不受提交先后约束；而 `map_preserves_input_order=true` 对照了 `ex.map` 对 `[0.12, 0.02]` 秒任务返回 `A`、`B` 的顺序——`map` 内部虽然一次性把所有任务提交进池子，但它的结果生成器严格按输入下标依次等待每个 Future 的 `result()`，我们实测取第一个元素 `next(it)` 花了至少 0.09 秒，尽管第二个元素早在 0.02 秒就已算完，这就是「保序消费」在首元素慢时造成的头部阻塞。`as_completed_empty_dedup_break=true` 一次性验证了三条容易忽略的细节：空列表传给 `as_completed` 立即结束迭代且不报错；同一个 Future 对象重复放进列表 `[f, f]` 时，源码开头的 `set(fs)` 会把输入转成集合去重，最终只 yield 一次；用 `break` 提前跳出迭代只拿走了最先完成的元素，其余两个任务并没有被取消，只是在后台继续跑，`with` 退出后三个 Future 的 `done()` 才全部为真。读 CPython 源码还能看到一个更细的点：生成器启动时会把进入瞬间就已经完成的 Future 直接从 `set` 转成 `list` 先 yield，所以这批「进门前已完成」的元素彼此顺序取决于集合迭代顺序，不要对同时完成的批次顺序做强假设；另外写测试时别在列表推导里用不带默认参数的 lambda 捕获循环变量，我们第一轮探针就因此拿到三个相同标签（经典闭包晚绑定共享单元格），像脚本里那样显式调用顶层 `delayed_label` 传参才稳定。

`ac_timeout_total_deadline_budget=true` 精确区分了「总预算超时」与「逐项空闲超时」两种心智模型。我们同时提交延迟 0.05、0.20、0.50 秒的三个任务，给 `as_completed` 的 `timeout` 传 0.35 秒：迭代器先正常交出前两个结果（计数为 2），随后在总耗时落在 0.30 到 0.48 秒区间内抛出类型严格等于内置 `TimeoutError` 的异常。对照 CPython 的 `_base.py` 源码可见它一进入函数就计算 `end_time`（当前 `time.monotonic()` 加上 `timeout`），之后每轮循环用 `end_time - time.monotonic()` 作为本次 `event.wait` 的剩余等待时长；当剩余值小于 0 时直接抛出内置 `TimeoutError`，消息形如「未完成数 (of 总数) futures unfinished」。如果是按「相邻两项最大间隔 0.35 秒」理解，0.20 秒拿到第二个结果后应该允许等到约 0.55 秒，而实测在总时间约 0.35 秒就触发了超时。同时也实测了 `cf.TimeoutError is TimeoutError` 为真——自 Python 3.11 起 `concurrent.futures.TimeoutError` 就是内置 `TimeoutError` 的别名，捕获其中任意一个写法都能命中，不需要写两个重复分支。生成器自身的 `finally` 块还负责把自己注册的 waiter 从所有输入 Future 的 `_waiters` 列表里摘除，所以提前 break 或超时退出都不会在 Future 上永久残留观察者引用。

超时之后的等待与取消行为由 `ac_timeout_with_block_waits_remaining=true` 和 `timeout_manual_cancel_event_stop=true` 共同揭示。前一个实验在 `with ThreadPoolExecutor` 块内对延迟 0.03、0.45、0.45 秒的任务跑 0.1 秒预算的 `as_completed`，在 `except TimeoutError` 里记录 `t_in`，离开 `with` 后记录 `t_out`：断言通过的条件是 `t_in` 在 0.06 到 0.2 秒之间，而 `t_out - t_in` 大于 0.2 秒，证明离开 `with` 块时执行器确实留下来把剩余慢任务全部等完了，退出后所有 Future 的 `done()` 才全为 True——这正是很多接口「明明设了超时，进程还是卡到慢任务结束才返回」的根因。后一个实验给出了不靠 `with` 硬等的可执行对策：先用 `max_workers` 参数设为 2 让两个任务各自置位 `started` 事件后阻塞在 `stop.wait(1.5)` 上，第三个任务确定排在队列里；实测第三个 Future 的 `cancel()` 返回 `True`（排队任务成功取消并立即满足 `cancelled() and done()`），运行中的 `f1.cancel()` 返回 `False`，随后主线程调用 `stop.set()`，两个运行中的任务通过 `Event.wait` 立刻被唤醒并返回 `stopped` 字符串。也就是说取消队列任务和通知运行中任务停止是两件必须同时做的事，单靠 `future.cancel()` 永远停不下已经在跑的线程。如果业务任务是自己写的循环体，把循环里的 `time.sleep(步长)` 换成 `if stop_event.wait(步长): return` 就是最小改动的优雅停机改造。

最后四行输出覆盖 `wait` 的全套非异常契约。`wait_namedtuple_and_timeout_snapshot=true` 确认 `wait` 返回类型名是 `DoneAndNotDoneFutures`（本身就是 `tuple` 子类），其 `done` 属性与 `not_done` 属性都是真正的 `set` 集合，位置解包 `(d, nd)` 与属性取值完全一致；给 0.02 秒与 0.3 秒任务传 `timeout` 为 0.06 秒时返回 `(1, 1)` 分组而不抛任何异常，`not_done` 里的慢任务没有被取消，随后 `fw2.result` 传入 2 秒超时照常拿到 `None` 结果。`wait_first_completed_and_constants=true` 验证了三个常量 `ALL_COMPLETED`、`FIRST_COMPLETED`、`FIRST_EXCEPTION` 本身就是字符串，直接传字符串 `FIRST_COMPLETED` 同样有效；我们还顺手测出一个源码级冷细节：传非法字符串 `BOGUS` 且集合里还有未完成任务时会抛 `ValueError`（消息含 `Invalid return condition` 与非法值），但如果进入 `wait` 时所有 Future 已经完成，源码在调用 `_create_and_install_waiters` 之前就因 已完成集合长度与输入集合长度相等 提前返回了，根本不会校验 `return_when` 合法性。`first_exception_waits_all_no_error=true` 展示了 `FIRST_EXCEPTION` 的经典反直觉行为：两个任务只睡 0.03 和 0.22 秒且都不抛错，结果 `not_done` 长度为 0、耗时至少 0.18 秒——没有任何异常时它完全等价于 `ALL_COMPLETED`。而 `first_exception_early_on_error=true` 中，`f_fast` 先完成后才让失败任务在 0.03 秒后抛 `KeyError`，同时还有一个要跑 0.5 秒的慢任务；`wait` 在小于 0.35 秒内提前返回，慢任务留在 `not_done`，而 `done` 集合里既有 `f_fast` 又有 `f_fail`（两者都属「已结束」状态），用 `f.exception()` 筛出的非空异常类型只有 `KeyError` 一种，再次说明 `FIRST_EXCEPTION` 返回的是「当前已完成的全部任务集合」而不是「仅失败任务集合」。

## 常见报错与排查对照

下面汇总在实际并发代码里最容易把开发者绕进去的典型七类现象，重点覆盖超时后继续卡住、取消返回 False、取消异常被宽泛 except 误吞以及进程池闭包序列化失败等场景，便于对照日志与栈信息快速定位。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| as_completed 捕获超时后离开 with 块仍卡顿 | with 退出调用 shutdown 默认等待，运行中慢任务未被取消仍被等完 | 在 except 中先置位协作式 Event 标志并 cancel 排队项，缩短任务内部单次阻塞步长 |
| as_completed 在总预算点抛 TimeoutError | timeout 参数从进入迭代器起算总截止时间而非相邻两项之间的最大间隔 | 若需要逐项间隔超时请自行在每次迭代间记录时间戳并换算剩余预算 |
| FIRST_EXCEPTION 模式等了全部任务才返回 | 没有任何 Future 抛异常时 FIRST_EXCEPTION 语义等同 ALL_COMPLETED | 若想任一任务结束就返回改用 FIRST_COMPLETED；若只要结果尽快产出用 as_completed |
| future.cancel() 返回 False 但脚本没报错 | 目标任务已被 worker 线程取走处于 RUNNING 状态，Python 线程不支持强杀 | 先判断 cancel 返回值，运行中任务必须依靠业务内部轮询停止 Event 自行提前退出 |
| 对被取消 Future 调 exception() 反而抛异常 | 已取消状态下 result 与 exception 都不会正常返回而是 raise CancelledError | 先用 future.cancelled() 判断状态，并单独写 except concurrent.futures.CancelledError 分支 |
| except Exception 没拦住 asyncio 取消异常 | asyncio.CancelledError 继承 BaseException，与 futures 的 CancelledError 不同类 | 按所用库分别捕获 concurrent.futures.CancelledError 与 asyncio.CancelledError |
| ProcessPool 提交闭包在 result() 报 AttributeError | 含 locals 标记的 qualname 不能按全局属性反查，pickle 抛 AttributeError 而非 PicklingError | 把任务函数提升为模块顶层可导入的普通 def 函数，或改用 ThreadPoolExecutor 处理闭包 |

## Future 取消状态机与进程池序列化

进阶脚本用显式 `threading.Event` 闸门把「运行中」与「排队中」两个状态彻底隔开，不再靠 sleep 猜调度时机；同时实测 `CancelledError` 的继承链与 asyncio 同名类的差异、`exception` 方法超时参数触发后的 Future 状态，并在独立 Windows 子进程里追踪 lambda 与局部闭包序列化异常的真实抛出位置和异常类型。

```python
import asyncio
import concurrent.futures as cf
import os
import pickle
import time
import threading

GLOBAL_LAM = lambda x: x + 1


def child_pid_sleep(ms):
    time.sleep(ms / 1000.0)
    return os.getpid()


def sq(x):
    return x * x


def boom_value(code):
    raise ValueError('boom_' + str(code))


def make_local_fn():
    def inner(y):
        return y + 1
    return inner


def hold_gate(started_ev, gate_ev):
    started_ev.set()
    gate_ev.wait(5)
    return 'finished'


def wait_flag(ev):
    ev.wait(5)
    return 'after_ev'


def guard(fn):
    try:
        return bool(fn())
    except Exception:
        return False


def make_queued_cancelled():
    gate = threading.Event()
    started = threading.Event()
    ex = cf.ThreadPoolExecutor(max_workers=1)
    fr = ex.submit(hold_gate, started, gate)
    started.wait(2)
    fq = ex.submit(delayed_one)
    fq_cancelled = fq.cancel()
    gate.set()
    fr.result(timeout=2)
    ex.shutdown(wait=True)
    return fq, fq_cancelled


def delayed_one():
    return 'queued_val'


def main():
    def c_running_cancel():
        gate = threading.Event()
        started = threading.Event()
        ex = cf.ThreadPoolExecutor(max_workers=1)
        try:
            fr = ex.submit(hold_gate, started, gate)
            ready = started.wait(2)
            c = fr.cancel()
            still_running = fr.running() and not fr.done()
            gate.set()
            r = fr.result(timeout=2)
            return ready and c is False and still_running and r == 'finished' and not fr.cancelled() and fr.done()
        finally:
            gate.set()
            ex.shutdown(wait=True)

    def c_queued_cancel_states():
        gate = threading.Event()
        started = threading.Event()
        ex = cf.ThreadPoolExecutor(max_workers=1)
        try:
            fr = ex.submit(hold_gate, started, gate)
            started.wait(2)
            fq = ex.submit(delayed_one)
            c = fq.cancel()
            states = (fq.cancelled(), fq.done(), fq.running())
            gate.set()
            fr_res = fr.result(timeout=2)
            return c is True and states == (True, True, False) and fr_res == 'finished'
        finally:
            gate.set()
            ex.shutdown(wait=True)

    def c_cancelled_both_raise():
        fq, c = make_queued_cancelled()
        res_raised = False
        exc_raised = False
        try:
            fq.result()
        except cf.CancelledError:
            res_raised = True
        try:
            fq.exception()
        except cf.CancelledError:
            exc_raised = True
        return c and res_raised and exc_raised

    def c_cancelled_hierarchy():
        mro_names = [c.__name__ for c in cf.CancelledError.__mro__]
        fq, _ = make_queued_cancelled()
        caught_by_exception = False
        try:
            fq.result()
        except Exception as e:
            caught_by_exception = isinstance(e, cf.CancelledError)
        return issubclass(cf.CancelledError, Exception) and mro_names == ['CancelledError', 'Error', 'Exception', 'BaseException', 'object'] and caught_by_exception

    def c_asyncio_cancelled_diff():
        is_diff = cf.CancelledError is not asyncio.CancelledError
        caught_exc = False
        caught_base = False
        try:
            raise asyncio.CancelledError()
        except Exception:
            caught_exc = True
        except asyncio.CancelledError:
            pass
        try:
            raise asyncio.CancelledError()
        except BaseException:
            caught_base = True
        return is_diff and not issubclass(asyncio.CancelledError, Exception) and issubclass(asyncio.CancelledError, BaseException) and not caught_exc and caught_base

    def c_exception_timeout():
        ev = threading.Event()
        ex = cf.ThreadPoolExecutor(max_workers=1)
        try:
            fut = ex.submit(wait_flag, ev)
            t_err_ok = False
            try:
                fut.exception(timeout=0.05)
            except TimeoutError as e:
                t_err_ok = type(e) is TimeoutError
            not_cancelled = not fut.cancelled() and not fut.done()
            ev.set()
            later = fut.result(timeout=2)
            return t_err_ok and not_cancelled and later == 'after_ev'
        finally:
            ev.set()
            ex.shutdown(wait=True)

    def c_exception_returns_instance():
        with cf.ThreadPoolExecutor(max_workers=1) as ex:
            fb = ex.submit(boom_value, 7)
            try:
                fb.result(timeout=2)
            except ValueError:
                pass
            exc_obj = fb.exception()
            res_raised_value = False
            try:
                fb.result()
            except ValueError as e:
                res_raised_value = str(e) == 'boom_7'
            return isinstance(exc_obj, ValueError) and str(exc_obj) == 'boom_7' and fb.done() and not fb.cancelled() and res_raised_value

    def c_process_pool_pids_squares():
        parent_pid = os.getpid()
        with cf.ProcessPoolExecutor(max_workers=2) as pex:
            squares = list(pex.map(sq, [2, 3, 4]))
            pids = [f.result(timeout=20) for f in [pex.submit(child_pid_sleep, 150) for _ in range(4)]]
        return squares == [4, 9, 16] and len(pids) == 4 and all(isinstance(p, int) and p != parent_pid for p in pids)

    def c_process_pool_pickle_errors():
        glob_qname = GLOBAL_LAM.__qualname__ == '<lambda>'
        local_fn = make_local_fn()
        local_qname = '<locals>' in local_fn.__qualname__
        sub1_ok = False
        r1_pickle_err = False
        r1_cause_set = False
        sub2_ok = False
        r2_attr_err = False
        try:
            pickle.dumps(GLOBAL_LAM)
        except Exception as e:
            direct_pickle_type = type(e).__name__
        else:
            direct_pickle_type = ''
        with cf.ProcessPoolExecutor(max_workers=2) as pex:
            try:
                f1 = pex.submit(GLOBAL_LAM, 1)
                sub1_ok = isinstance(f1, cf.Future)
            except Exception:
                f1 = None
            if f1 is not None:
                try:
                    f1.result(timeout=15)
                except Exception as e:
                    r1_pickle_err = type(e).__name__ == 'PicklingError'
                    r1_cause_set = e.__cause__ is not None
            try:
                f2 = pex.submit(local_fn, 5)
                sub2_ok = isinstance(f2, cf.Future)
            except Exception:
                f2 = None
            if f2 is not None:
                try:
                    f2.result(timeout=15)
                except Exception as e:
                    r2_attr_err = type(e) is AttributeError and 'local object' in str(e)
        return glob_qname and local_qname and direct_pickle_type == 'PicklingError' and sub1_ok and r1_pickle_err and r1_cause_set and sub2_ok and r2_attr_err

    def c_thread_pool_lambda_closure():
        local_fn = make_local_fn()
        with cf.ThreadPoolExecutor(max_workers=2) as tex:
            r_lam = tex.submit(GLOBAL_LAM, 1).result(timeout=2)
            r_loc = tex.submit(local_fn, 5).result(timeout=2)
        mf = cf.Future()
        mf.set_result(123)
        mf_cancel = mf.cancel()
        return r_lam == 2 and r_loc == 6 and mf.result() == 123 and mf_cancel is False

    results = [
        ('running_future_cancel_returns_false', guard(c_running_cancel)),
        ('queued_future_cancel_state_flags', guard(c_queued_cancel_states)),
        ('cancelled_result_and_exception_raise', guard(c_cancelled_both_raise)),
        ('cancelled_error_inherits_exception', guard(c_cancelled_hierarchy)),
        ('asyncio_cancelled_error_baseexception', guard(c_asyncio_cancelled_diff)),
        ('exception_timeout_raises_timeout_error', guard(c_exception_timeout)),
        ('exception_returns_result_raises', guard(c_exception_returns_instance)),
        ('process_pool_child_pids_squares', guard(c_process_pool_pids_squares)),
        ('process_pool_pickle_error_timing_types', guard(c_process_pool_pickle_errors)),
        ('thread_pool_lambda_closure_manual_future', guard(c_thread_pool_lambda_closure)),
    ]
    assert len(results) == 10
    for k, v in results:
        print(f"{k}={'true' if v else 'false'}")
    if not all(v is True for _, v in results):
        raise SystemExit(1)


if __name__ == '__main__':
    main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
running_future_cancel_returns_false=true
queued_future_cancel_state_flags=true
cancelled_result_and_exception_raise=true
cancelled_error_inherits_exception=true
asyncio_cancelled_error_baseexception=true
exception_timeout_raises_timeout_error=true
exception_returns_result_raises=true
process_pool_child_pids_squares=true
process_pool_pickle_error_timing_types=true
thread_pool_lambda_closure_manual_future=true
```

前三行把 `Future` 状态迁移用最确定的实验钉死。测试用 `max_workers` 参数设为 1 让第一个任务 `hold_gate` 先执行 `started.set()` 再阻塞在 `gate.wait` 上，保证它百分之百占住唯一的 worker 线程并处于 RUNNING 状态，第二个任务只能留在内部队列里处于 PENDING，避免了用 sleep 猜调度先后导致的偶发误判。`running_future_cancel_returns_false=true` 表明对 RUNNING 的 `fr` 调 `cancel()` 返回 `False`，且调用当下 `fr.running()` 为真、`fr.done()` 为假，放开闸门后它正常执行完返回 `finished` 字符串，`cancelled()` 始终为 False。`queued_future_cancel_state_flags=true` 则确认排队任务调用 `cancel()` 返回 `True` 后三元组 `(cancelled, done, running)` 恰好是 `(True, True, False)`——已取消的 Future 会立刻进入 done 状态（源码状态从 PENDING 改为 CANCELLED 并随即通知所有等待者转为 CANCELLED_AND_NOTIFIED），所以它同样会让 `wait` 或 `as_completed` 视为「已完成」而提前产出。`cancelled_result_and_exception_raise=true` 纠正了一个极常见的错误直觉：很多人知道 `result()` 在取消时会抛 `CancelledError`，就以为 `exception()` 会把这个异常对象「返回」出来（因为普通失败任务的 `exception()` 确实是返回异常对象）；实测对已取消 Future 调 `.exception()` 同样直接 `raise CancelledError`，两者行为完全对称，都必须在 `try` 加 `except cf.CancelledError` 或前置 `cancelled()` 判断下使用。从 `_base.py` 的 `Future._state` 状态机看，合法迁移路径是 PENDING 到 RUNNING 再到 FINISHED，或 PENDING 直接到 CANCELLED 再到 CANCELLED_AND_NOTIFIED，一旦进入 RUNNING 就没有任何内置路径退回 CANCELLED。

接下来两行处理两个同名不同身的 `CancelledError`，这是混合使用线程池与 asyncio 时最阴的坑之一。`cancelled_error_inherits_exception=true` 检查到 `concurrent.futures.CancelledError` 的 MRO 精确为 `CancelledError -> Error -> Exception -> BaseException -> object`，`issubclass(cf.CancelledError, Exception)` 为 True；更重要的是我们实际在 `fq.result()` 外层套了一个宽泛的 `except Exception as e:`，结果真的接住了满足 `isinstance(e, cf.CancelledError)` 的异常。也就是说，在线程池代码里写「捕获所有 Exception 记日志后忽略」会把任务被取消这件事当成普通业务错误吞掉。`asyncio_cancelled_error_baseexception=true` 则验证 `cf.CancelledError is asyncio.CancelledError` 为 False（根本不是同一个类），而且 `asyncio.CancelledError` 不继承 `Exception` 而是直接继承 `BaseException`：`issubclass(asyncio.CancelledError, Exception)` 为 False，主动 `raise asyncio.CancelledError()` 时外层 `except Exception` 分支完全进不去（捕获标志位保持 False），只有 `except BaseException` 才捕获得到。原因要从设计语义理解：asyncio 协程在运行中响应取消时，取消异常必须在协程栈里传播出去终止协程，不能被协程内部普通的业务 `except Exception:` 意外拦截后继续跑，否则任务取消就失效了；而 `concurrent.futures` 只取消尚未开跑的排队任务，本身不往运行中的线程里注入异常，所以保留普通 `Exception` 分支血统。工程结论是：写跨库适配层时显式区分 `cf.CancelledError` 与 `asyncio.CancelledError`，不要用 `except Exception` 粗暴兜底后又不把取消类异常重新抛出。

第六、七行对比 `exception` 方法的 `timeout` 参数在三种 Future 结局下的返回值与副作用。`exception_timeout_raises_timeout_error=true` 用一个阻塞在 `Event.wait` 上的未完成任务测试：调 `fut.exception` 传 0.05 秒 `timeout` 后约 50 毫秒抛出类型严格为内置 `TimeoutError` 的异常（不是返回超时异常对象，也不是抛 `CancelledError`），并且超时之后立刻检查 `not fut.cancelled() and not fut.done()` 仍为真——`exception` 的超时参数只是限制调用者最多等多久，跟 `result` 一样绝不取消底层任务；随后主线程 `ev.set()` 放行任务，`fut.result` 顺利拿到 `after_ev` 字符串。`exception_returns_result_raises=true` 则用提交即抛 `ValueError`（消息为 `boom_7`）的任务验证已完成失败分支：先用 `result()` 触发并接住第一次 `ValueError` 确认完成，随后调用 `fb.exception()` 正常返回而不抛错，返回值 `isinstance(exc_obj, ValueError)` 为真且字符串消息正好是 `boom_7`，同时 `fb.done()` 为 True、`fb.cancelled()` 为 False；而对同一个 Future 再调 `fb.result()` 则会重新抛出这个 `ValueError`。从 CPython 源码看，`Future` 内部把成功结果存在 `_result`、失败异常存在 `_exception`，`result()` 在完成分支里检查 `self._exception` 非空就执行 raise 所以每次都重新抛出，而 `exception()` 只是直接返回 `self._exception`；取消分支则在读取这两个字段之前就先 raise `CancelledError`。特别提醒：对可能永远挂起的外部任务调 `exception()` 时务必显式传 `timeout` 参数，无参调用在未完成 Future 上会无限期阻塞当前线程，我们测试中也刻意只走带小超时的分支以免挂死。

最后三行把视线转向 `ProcessPoolExecutor` 与 `ThreadPoolExecutor` 的根本分界线——是否需要 pickle 跨进程搬运可调用对象。`process_pool_child_pids_squares=true` 在 `__name__` 为主模块名的保护块下创建双 worker 进程池：顶层函数 `sq` 经 `map` 对 2、3、4 返回 4、9、16，4 个并发休眠 0.15 秒的 `child_pid_sleep` 任务全部返回了整数 PID 且每一个都不等于父进程 `os.getpid()`，证明任务确实跑在新拉起的子进程里。Windows 默认使用 spawn 启动方式，子进程会重新以模块名 import 主脚本文件（子进程内主模块 `__name__` 是 `__mp_main__`），只有放在 `if __name__` 主入口保护块内的提交语句才不会在子进程 import 时重复执行，我们全部进程池逻辑都包在 `main()` 并由该保护块调用。`process_pool_pickle_error_timing_types=true` 揭示了两个和教科书简化说法不同的实测事实：第一，模块顶层 lambda `GLOBAL_LAM` 的 `__qualname__` 恰好是 `<lambda>`，对它 `pickle.dumps` 直接抛 `PicklingError`，但 `pex.submit(GLOBAL_LAM, 1)` 本身**同步执行成功并返回 Future**（submit 阶段没有抛任何异常），直到调 `f1.result` 才抛出 `PicklingError`，且异常对象上挂有非空的 `__cause__`——因为 Python 3.13 的 `ProcessPoolExecutor` 使用 `_SafeQueue`（`multiprocessing.Queue` 子类）在 feeder 线程里序列化 `_CallItem`，其 `_on_queue_feeder_error` 钩子捕获序列化异常后把格式化远端栈的 `_RemoteTraceback` 设为 `__cause__`，再调用 `work_item.future.set_exception(e)` 把原异常对象挂到 Future 上；第二，定义在函数内部的局部闭包 `local_fn` 因为 `__qualname__` 含 `<locals>` 片段，pickle 在解析全局属性路径时走的是另一条报错分支，连 `pickle.dumps` 直接序列化都抛 `AttributeError`（消息含 `local object` 字样）而**不是** `PicklingError`，进程池里同样表现为 submit 正常返回 Future、`result()` 抛出严格类型为 `AttributeError` 的异常。`thread_pool_lambda_closure_manual_future=true` 最后做了正面对照：把完全相同的 `GLOBAL_LAM` 和局部闭包提交给 `ThreadPoolExecutor` 分别得到 `2` 和 `6`，线程共享解释器内存根本不需要 pickle，因此闭包、lambda 随意用；手动实例化的 `cf.Future()` 调用 `set_result` 传入 123 后 `result()` 返回 123，而对已完成 Future 再调 `cancel()` 返回 `False`，再次印证取消只对未完成且未运行的 Future 开放。

## 注意事项与适用边界

- as_completed 会把输入集合转成 set 去重，若传入了包含重复 Future 的列表，产出的次数会少于列表长度；若业务靠重复占位表示批次任务，应自己包装不同的 Future 或在外层维护计数器区分。
- 计时与并发阈值断言在 CI 高负载机器上应使用宽松区间，不要写死精确毫秒值；本机所有耗时断言均采用单调时钟测量并留出上下缓冲，业务里做预算判断同样推荐 time.monotonic 单调时钟。
- Windows spawn 子进程要求任务函数可按模块全局名导入，交互式 REPL 或 python -c 中定义的 __main__ 函数无法正常传给进程池，调试跨进程序列化时请把测试代码写成真实 .py 文件运行。
- 协作式 Event 停止标志只对主动检查它的任务有效，纯第三方阻塞调用若不支持超时参数或取消句柄，即使主线程置位了标志也可能继续挂起，选用底层网络库时需确认其自身超时机制。

