---
title: ThreadPool 与 AsyncResult 状态机及 with 退出陷阱
slug: python-mp-pool-threadpool-apply-asyncresult
summary: AsyncResult 类名是 ApplyResult，with 退出默认 terminate 会丢弃未跑任务。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-08'
publishedAt: '2026-09-08'
tags:
- python
- multiprocessing
- threadpool
- asyncresult
---

本篇实测 `multiprocessing.pool.ThreadPool` 与 `AsyncResult` 结果状态机的真实行为，帮助开发者在多线程任务编排里避开提交后状态误判、超时异常漏接和上下文退出丢任务这三类常见故障。

Python 标准库里有两个名字相近的池入口：`from multiprocessing.pool import ThreadPool` 拿到的是类本身，它是 `multiprocessing.pool.Pool` 的子类；而 `multiprocessing.dummy.Pool` 是一个工厂函数，调用它返回的对象类型恰好就是 `ThreadPool`。与进程池不同，线程池中的工作线程共享父进程的内存空间，因此任务函数可以直接写普通闭包甚至 `lambda`，参数与返回值都不走 pickle 序列化，也不需要 `spawn` 重新加载整个模块，冷启动和对象传递开销都很小。

线程池最常用的两类提交接口风格截然不同：同步 `map`、`starmap` 会阻塞到整批完成并直接返回列表，子任务抛出的异常也会当场抛给调用者；而 `apply_async`、`map_async`、`starmap_async` 立即返回结果对象，异常不会立刻抛出，而是被池子捕获后暂存在结果对象内部，直到调用方执行 `.get()` 才被重新抛出。理解这条延迟异常通道是用好 `AsyncResult` 的前提，否则很容易出现以为提交即成功、后台早已失败却无人察觉的假稳定。

除了延迟异常，本机 Python 3.13.10 还实测出两个经常被教程写错的细节：其一是超时异常类型，`AsyncResult.get(timeout=...)` 抛出的并不是内置 `TimeoutError` 的子类，直接 `except TimeoutError` 会漏接；其二是上下文管理器语义，`with ThreadPool(...)` 退出块时调用的是 `terminate()` 而不是 `close()`，这恰好与 `ThreadPoolExecutor` 退出时等待任务跑完的直觉相反。下面用可重复的实跑脚本把这些边界逐一钉死。

## 操作与核心参数

下面这段代码在独立的 Python 3.13.10 进程中完整演示四条主线：先用 `threading.Event` 把 worker 卡在未完成状态，验证 `ApplyResult` 类型名、`ready()`、`successful()` 提前调用报错以及超时异常的精确类型；释放事件后观察正常取值的幂等性。

随后脚本验证 worker 异常如何被暂存并在 `get()` 重新抛出、已关闭池拒绝新提交时的 `ValueError`，最后通过一个重写 `terminate` 与 `close` 的 `SpyPool` 子类，直接打印 `with` 退出时到底调用了哪个清理方法。所有 `.get()` 都带 `timeout`，并在 `finally` 中释放事件与清理池线程。

```python
import threading
import multiprocessing as mp
from multiprocessing.pool import ThreadPool, AsyncResult
class SpyPool(ThreadPool):
    def __init__(self, log):
        self.log = log
        super().__init__(2)
    def terminate(self):
        self.log.append('terminate')
        return super().terminate()
    def close(self):
        self.log.append('close')
        return super().close()

p, ev = ThreadPool(2), threading.Event()
try:
    r = p.apply_async(lambda: ev.wait(timeout=5))
    print('apply_async type:', type(r).__name__, 'isinstance AsyncResult:', isinstance(r, AsyncResult))
    print('pending ready:', r.ready())
    try:
        r.successful()
    except ValueError as e:
        print('successful before ready raises:', type(e).__name__)
    try:
        r.get(timeout=0.05)
    except mp.TimeoutError as e:
        print('timeout is mp.TimeoutError:', type(e) is mp.TimeoutError, 'is builtin:', isinstance(e, TimeoutError))
    ev.set()
    print('after set get:', r.get(timeout=3), 'successful:', r.successful(), 'repeat:', r.get(timeout=3))
    bad = p.apply_async(lambda: (_ for _ in ()).throw(ValueError('POOL_ERR_77')))
    bad.wait(timeout=3)
    print('failed ready/successful:', bad.ready(), bad.successful())
    try:
        bad.get(timeout=1)
    except ValueError as e:
        print('get reraised:', type(e).__name__, str(e))
    p.close()
    p.join()
    try:
        p.apply_async(lambda: 1)
    except ValueError as e:
        print('submit after close ValueError, pool in msg:', 'pool' in str(e).lower())
finally:
    ev.set()
    p.terminate()
    p.join()
log = []
with SpyPool(log) as sp:
    _ = sp.map(lambda x: x * x, [1, 2, 3])
print('with __exit__ calls on SpyPool:', log)
```

| 实测行为与边界 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| `ThreadPool(processes)` | 创建线程池，`processes` 指定工作线程数 | 继承自 `Pool` 基类，线程共享内存，支持闭包与 `lambda` 作为任务函数 |
| `apply_async(func, args, kwds, callback)` | 异步提交单个任务，支持位置参数与关键字参数传递 | 返回 `ApplyResult`（即 `AsyncResult` 别名），可传 `callback` 接收完成值 |
| `map` / `starmap` / `map_async` | 批量映射可迭代对象，异步版支持 `chunksize` 分批 | `map` 保序返回列表，`starmap` 把元组元素拆为位置参数，`map_async` 返回 `MapResult` |
| `imap` / `imap_unordered` | 惰性映射迭代器，`chunksize` 控制每次批量拉取大小 | 返回独立迭代器可分段消费，`imap_unordered` 不保证顺序但多重集合一致 |
| `ready()` / `wait(timeout)` | 查询是否已就绪 / 阻塞等待至多指定秒数后返回 | `wait` 超时只返回 `None` 不抛错；`ready()` 返回布尔值供状态分支判断 |
| `get(timeout)` / `successful()` | 取回结果或重抛异常 / 判断是否成功完成 | 未就绪调 `successful` 抛 `ValueError`；`get` 超时抛 `mp.TimeoutError` 非内置类 |
| `close` / `terminate` / `join` | 停止接收新任务 / 立即终止池 / 等待池退出 | `close` 后提交抛 `ValueError`，`with` 退出只调 `terminate` 不调 `close` |

## 批处理任务需要超时保护与优雅排空时的安全模板

设想一个本地数据批处理服务：主线程需要并发处理几十份报表文件，每个文件耗时从几毫秒到几百毫秒不等，部分文件格式损坏会让解析函数抛出 `ValueError`。业务要求单个文件处理失败不能拖垮整批，未卡死的任务尽量跑完，整体在限定时间内收尾并释放全部工作线程。用 `multiprocessing.pool.ThreadPool` 正合适：文件解析器多是调用本地扩展或做 I/O 等待，线程切换开销远低于开多个解释器进程。

落地的正确步骤是不要裸写 `with ThreadPool(...) as p:` 然后指望离开 `with` 自动收尾。建议在函数内部显式创建池对象，把每批提交的 `apply_async` 返回对象连同对应文件路径一起存进列表，然后用 `r.get(timeout=预算秒数)` 逐个收结果，并用 `except multiprocessing.TimeoutError` 精确捕获单任务超时。捕获到 worker 的 `ValueError` 时记录文件路径与异常信息后继续处理下一个结果对象，不要中途抛错直接跳出整个循环。

收尾阶段在 `try/finally` 中执行清理：正常情况下先调用 `pool.close()` 禁止新任务入队，再调用 `pool.join()` 等队列中已接收的任务全部跑完；如果外层监控发现整体预算已经耗尽，就在 `finally` 中改走 `pool.terminate()` 加 `pool.join()` 强制回收线程，同时确认 `threading.active_count()` 回到基线。这样既不丢正常批次，也不会因单个慢任务或解析异常造成主进程永久挂起。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import builtins
import contextlib
import threading
import multiprocessing as mp
import multiprocessing.dummy as mpd
from multiprocessing.pool import Pool as MpPool, ThreadPool, AsyncResult, ApplyResult, MapResult


@contextlib.contextmanager
def managed_pool(n=2):
    p = ThreadPool(n)
    try:
        yield p
    finally:
        p.terminate()
        p.join()


def safe(fn):
    try:
        return fn() is True
    except Exception:
        return False


def check_factory_and_pool_subclass():
    if not (issubclass(ThreadPool, MpPool) and isinstance(ThreadPool, type)):
        return False
    if not (callable(mpd.Pool) and not isinstance(mpd.Pool, type)):
        return False
    with managed_pool(2) as p:
        inner = mpd.Pool(2)
        try:
            if not (isinstance(inner, ThreadPool) and type(inner) is ThreadPool):
                return False
        finally:
            inner.terminate()
            inner.join()
        return type(p) is ThreadPool and isinstance(p, MpPool)


def check_map_starmap_and_starmap_async():
    with managed_pool(3) as p:
        m = p.map(lambda x: x + 1, [1, 2, 3])
        sm = p.starmap(lambda a, b: a * b, [(1, 3), (5, 6), (10, 30)])
        sma = p.starmap_async(lambda a, b: a + b, [(3, 4), (5, 6)]).get(timeout=3)
        return m == [2, 3, 4] and sm == [3, 30, 300] and sma == [7, 11] and isinstance(m, list)


def check_lambda_closure_and_shared_list_memory():
    factor = 10
    shared = [0, 0, 0]

    def put(idx, val):
        shared[idx] = val * factor
        return shared[idx]

    with managed_pool(3) as p:
        out = p.starmap(put, [(0, 1), (1, 2), (2, 3)])
        mapped = p.map(lambda x: x * factor, [4, 5])
    return out == [10, 20, 30] and shared == [10, 20, 30] and mapped == [40, 50]


def check_apply_async_returns_applyresult_alias():
    with managed_pool(2) as p:
        r = p.apply_async(lambda: 42)
        mr = p.map_async(lambda x: x, [1, 2])
        mr.get(timeout=3)
        r.get(timeout=3)
        return (
            AsyncResult is ApplyResult
            and type(r).__name__ == 'ApplyResult'
            and type(r) is ApplyResult
            and isinstance(r, AsyncResult)
            and type(mr).__name__ == 'MapResult'
            and isinstance(mr, AsyncResult)
        )


def check_pending_successful_raises_valueerror():
    ev = threading.Event()
    try:
        with managed_pool(1) as p:
            r = p.apply_async(lambda: ev.wait(timeout=5) or 99)
            r0 = (r.ready() is False)
            try:
                r.successful()
                s0 = False
            except ValueError:
                s0 = True
            try:
                r.get(timeout=0.05)
                g_mp = False
            except mp.TimeoutError as e:
                g_mp = (type(e) is mp.TimeoutError and not isinstance(e, builtins.TimeoutError))
            try:
                r.get(timeout=0.05)
                caught_builtin = False
            except builtins.TimeoutError:
                caught_builtin = True
            except Exception:
                caught_builtin = False
            ev.set()
            val = r.get(timeout=3)
            return r0 and s0 and g_mp and (caught_builtin is False) and val is True and r.ready() is True and r.successful() is True
    finally:
        ev.set()


def check_wait_timeout_no_raise_vs_get_timeout():
    ev = threading.Event()
    try:
        with managed_pool(1) as p:
            r = p.apply_async(lambda: ev.wait(timeout=5))
            w1 = r.wait(timeout=0.05)
            still_not_ready = (r.ready() is False)
            w2 = None
            ev.set()
            w2 = r.wait(timeout=3)
            return w1 is None and still_not_ready and w2 is None and r.ready() is True and r.successful() is True
    finally:
        ev.set()


def check_completed_result_repeatable_get_with_kwds():
    with managed_pool(2) as p:
        r = p.apply_async(lambda a, b=0: (a + b, 'ok'), args=(40,), kwds={'b': 59})
        v1 = r.get(timeout=3)
        v2 = r.get(timeout=3)
        return v1 == (99, 'ok') and v2 == (99, 'ok') and v1 is v2 and r.successful() is True


def check_worker_exception_deferred_until_get():
    def boom():
        raise ValueError('POOL_ASYNC_ERR_77')

    with managed_pool(2) as p:
        r = p.apply_async(boom)
        submitted_line_reached = True
        w = r.wait(timeout=3)
        ready_failed = (r.ready() is True and r.successful() is False and w is None)
        errs = []
        for _ in range(2):
            try:
                r.get(timeout=1)
            except ValueError as e:
                errs.append(str(e))
        map_err = None
        try:
            p.map(lambda x: (_ for _ in ()).throw(ValueError('MAP_SYNC_ERR')), [1])
        except ValueError as e:
            map_err = str(e)
        return (
            submitted_line_reached
            and ready_failed
            and errs == ['POOL_ASYNC_ERR_77', 'POOL_ASYNC_ERR_77']
            and map_err == 'MAP_SYNC_ERR'
        )


def check_close_join_and_closed_pool_rejects_submit():
    p = ThreadPool(2)
    try:
        p.close()
        p.join()
        errs = []
        for action in (
            lambda: p.apply_async(lambda: 1),
            lambda: p.map(lambda x: x, [1]),
        ):
            try:
                action()
            except ValueError as e:
                errs.append('pool' in str(e).lower())
        p.terminate()
        p.join()
        return len(errs) == 2 and all(errs)
    finally:
        p.terminate()
        p.join()


def check_imap_and_imap_unordered_chunksize():
    with managed_pool(2) as p:
        it = p.imap(lambda x: 10 * x + 1, [1, 2, 3, 4], chunksize=2)
        is_own_iter = (iter(it) is it)
        ordered = list(it)
        uit = p.imap_unordered(lambda x: x * x, [1, 2, 3, 4, 5], chunksize=2)
        u_is_own = (iter(uit) is uit)
        uvals = list(uit)
        return (
            is_own_iter
            and ordered == [11, 21, 31, 41]
            and u_is_own
            and len(uvals) == 5
            and sorted(uvals) == [1, 4, 9, 16, 25]
        )


results = [
    ('factory_and_pool_subclass', safe(check_factory_and_pool_subclass)),
    ('map_starmap_and_starmap_async', safe(check_map_starmap_and_starmap_async)),
    ('lambda_closure_and_shared_list_memory', safe(check_lambda_closure_and_shared_list_memory)),
    ('apply_async_returns_applyresult_alias', safe(check_apply_async_returns_applyresult_alias)),
    ('pending_successful_raises_valueerror', safe(check_pending_successful_raises_valueerror)),
    ('wait_timeout_no_raise_vs_get_timeout', safe(check_wait_timeout_no_raise_vs_get_timeout)),
    ('completed_result_repeatable_get_with_kwds', safe(check_completed_result_repeatable_get_with_kwds)),
    ('worker_exception_deferred_until_get', safe(check_worker_exception_deferred_until_get)),
    ('close_join_and_closed_pool_rejects_submit', safe(check_close_join_and_closed_pool_rejects_submit)),
    ('imap_and_imap_unordered_chunksize', safe(check_imap_and_imap_unordered_chunksize)),
]

if not all(v for _, v in results):
    print('FAILED CHECKS: ' + ', '.join(k for k, v in results if not v))
    raise SystemExit(1)

for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
factory_and_pool_subclass=true
map_starmap_and_starmap_async=true
lambda_closure_and_shared_list_memory=true
apply_async_returns_applyresult_alias=true
pending_successful_raises_valueerror=true
wait_timeout_no_raise_vs_get_timeout=true
completed_result_repeatable_get_with_kwds=true
worker_exception_deferred_until_get=true
close_join_and_closed_pool_rejects_submit=true
imap_and_imap_unordered_chunksize=true
```

![ThreadPool 与 AsyncResult 状态机及 with 退出陷阱 终端实测输出截图](/images/python-mp-pool-threadpool-apply-asyncresult-output.png)

basic 脚本把类型关系、提交参数与共享内存放在最前面验证。`factory_and_pool_subclass=true` 确认 `ThreadPool` 确实是 `multiprocessing.pool.Pool` 的子类且本身是 `type`，而 `multiprocessing.dummy.Pool` 是可调用的工厂函数，调用后产出的实例 `type(inner) is ThreadPool` 成立，所以文档里的 `dummy.Pool` 和直接导入 `ThreadPool` 指向同一套实现。`map_starmap_and_starmap_async=true` 显示 `map` 对 `[1, 2, 3]` 加一返回 `[2, 3, 4]` 保序列表，`starmap` 把 `[(1, 3), (5, 6), (10, 30)]` 每对元素展开为两个位置参数得到 `[3, 30, 300]`，对应的 `starmap_async` 结果对象 `.get(timeout=3)` 返回 `[7, 11]`，三者返回值类型都是普通 `list`。

为什么线程池可以直接传 `lambda` 并把结果写进外层列表？`lambda_closure_and_shared_list_memory=true` 给出了实跑证据：脚本闭包捕获外层变量 `factor = 10`，用局部函数 `put` 往预先分配的外层列表 `[0, 0, 0]` 按不同下标写值，`starmap` 返回 `[10, 20, 30]` 且主线程立刻读到列表已变为 `[10, 20, 30]`，`map` 里的 `lambda x: x * factor` 也算出 `[40, 50]`。这与进程池必须 pickle 序列化参数形成根本区别：线程池没有跨进程拷贝，闭包自由变量与可变对象都在同一地址空间，所以只要对共享可变结构的写入位置做好划分或加锁即可安全协作。

结果对象的类型与状态机是中间三条检查的重点。`apply_async_returns_applyresult_alias=true` 实测 `type(r).__name__` 是 `ApplyResult`，并且 `AsyncResult is ApplyResult` 为 `True`：`AsyncResult` 只是导出层给同一个类起的别名，所以 `isinstance(r, AsyncResult)` 与 `type(r) is ApplyResult` 同时为真。同时 `map_async` 返回的 `type(mr).__name__` 是 `MapResult`，同样满足 `isinstance(mr, AsyncResult)`。`pending_successful_raises_valueerror=true` 用 `threading.Event` 把任务按住后确认：此时 `ready()` 为 `False`，直接调 `successful()` 抛 `ValueError`；更关键的是 `.get(timeout=0.05)` 超时抛出的异常 `type(e) is mp.TimeoutError` 为真，而 `isinstance(e, builtins.TimeoutError)` 为假，实测 `except builtins.TimeoutError` 确实接不住它！原因在于 `multiprocessing.context.TimeoutError` 继承自 `multiprocessing.context.ProcessError` 和 `Exception`，继承链里根本没有内置 `TimeoutError`，因此必须 `import multiprocessing as mp` 后写 `except mp.TimeoutError`。

后半段对比超时语义、异常重抛与关闭行为。`wait_timeout_no_raise_vs_get_timeout=true` 表明 `r.wait(timeout=0.05)` 到点不抛任何异常、只返回 `None`，随后 `ready()` 依然为 `False`；事件放行后再 `wait(timeout=3)` 返回 `None` 且 `ready()`、`successful()` 都变 `True`，这与 `get(timeout=...)` 超时抛异常截然不同。`completed_result_repeatable_get_with_kwds=true` 验证关键字参数 `kwds` 把 `b` 设为 `59` 正确传入 `lambda`，返回 `(99, 'ok')` 后连续两次 `get` 结果相等且是同一个对象引用（`v1 is v2` 为真），说明结果对象把值缓存在内部供反复读取。`worker_exception_deferred_until_get=true` 则看到提交抛 `ValueError('POOL_ASYNC_ERR_77')` 的任务时主线程照常往下走，`wait` 后 `ready()` 为 `True` 而 `successful()` 为 `False`，连续两次 `get` 都重抛相同消息的 `ValueError`，而同池同步 `map` 遇到异常直接抛给主线程。最后 `close_join_and_closed_pool_rejects_submit=true` 证明 `close()` 加 `join()` 能干净退出、之后再 `apply_async` 与 `map` 都抛含 `pool` 字样的 `ValueError`；`imap_and_imap_unordered_chunksize=true` 确认 `imap` 与 `imap_unordered` 都满足 `iter(it) is it`，前者在 `chunksize` 设为 `2` 时输出 `[11, 21, 31, 41]`，后者元素多重集合与 `[1, 4, 9, 16, 25]` 完全一致。

## 常见报错与排查对照

下表整理了使用 `ThreadPool` 与 `AsyncResult` 时最容易遇到的报错与异常现象、触发根因以及对应的安全处理方法，便于现场对照排查。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 调用 `successful()` 抛 `ValueError` | 结果还没就绪就调用 `successful()` 判断成功状态 | 先用 `ready()` 判断或 `wait(timeout=...)` 等待后再调用 `successful()` |
| `except TimeoutError` 漏接超时 | `get` 超时抛的是 `multiprocessing.context.TimeoutError` | 导入 `multiprocessing as mp` 并写 `except mp.TimeoutError` 捕获 |
| 离开 `with` 后拿不到后台结果 | `with ThreadPool` 的 `__exit__` 调用 `terminate` 而非 `close` | 在 `with` 内先收完 `.get(timeout=...)` 或手动 `close()` 加 `join()` |
| `close` 后提交报 `ValueError` | 池状态已关闭，关闭后禁止再向队列投递新任务 | 关闭池之前完成所有提交，或在提交端捕获 `ValueError` 后降级重试 |
| 同步 `map` 直接抛出子任务异常 | 同步接口会把 worker 异常立刻重抛给主线程调用处 | 改 `map_async` 后用结果对象逐个 `get` 捕获，或给任务内部包 `try/except` |
| 主线程调用 `.get()` 永久卡住 | `get()` 未传 `timeout` 且任务内部死循环或事件未放行 | 所有 `get` 都显式传 `timeout=`，`finally` 中释放事件并 `terminate()` |
| 多线程并发修改共享列表计数错乱 | 多个 worker 对同一个计数器做非原子的读改写 | 按任务预分配下标写入独立槽位，或用 `threading.Lock` 保护共享计数 |

## 上下文退出调用链、回调线程与池容错能力进阶

进阶脚本进一步解剖池的生命周期与容错机制：用继承 `ThreadPool` 的 `SpyPool` 精确记录 `terminate` 和 `close` 的调用序列，验证正常退出、异常退出以及在 `with` 内手动 `close()+join()` 三种路径的区别；同时对比 `concurrent.futures.ThreadPoolExecutor` 的退出语义。

此外还实测 `map_async` 返回类型的继承链、`apply_async` 的 `callback` 参数执行时机、`imap` 迭代器分段消费与超时异常、worker 抛错后池子是否仍能接新任务，以及工作线程的身份和池销毁后线程计数是否回落到基线，把容量规划和泄漏排查所需的关键证据补齐。

```python
import contextlib
import threading
from concurrent.futures import ThreadPoolExecutor
from multiprocessing.pool import ThreadPool, AsyncResult, MapResult


class SpyPool(ThreadPool):
    def __init__(self, processes, log):
        self.log = log
        super().__init__(processes=processes)

    def terminate(self):
        self.log.append('terminate')
        return super().terminate()

    def close(self):
        self.log.append('close')
        return super().close()


@contextlib.contextmanager
def managed_pool(n=2):
    p = ThreadPool(n)
    try:
        yield p
    finally:
        p.terminate()
        p.join()


def safe(fn):
    try:
        return fn() is True
    except Exception:
        return False


def check_with_normal_exit_calls_terminate_only():
    log = []
    with SpyPool(2, log) as p:
        val = p.map(lambda x: x * 2, [1, 2])
        log_at_body_end = list(log)
    return val == [2, 4] and log_at_body_end == [] and log == ['terminate']


def check_with_exception_exit_calls_terminate_only():
    log = []
    caught = False
    try:
        with SpyPool(2, log) as p:
            p.map(lambda x: x, [1])
            raise RuntimeError('WITH_BODY_ERR')
    except RuntimeError as e:
        caught = (str(e) == 'WITH_BODY_ERR')
    return caught and log == ['terminate']


def check_manual_close_join_inside_with_drains_queue():
    log = []
    with SpyPool(2, log) as p:
        r = p.map_async(lambda x: x * x, [1, 2, 3, 4], chunksize=1)
        p.close()
        p.join()
        collected = r.get(timeout=3)
        log_after_manual = list(log)
    return collected == [1, 4, 9, 16] and log_after_manual == ['close'] and log == ['close', 'terminate']


def check_map_async_returns_mapresult_subclass():
    with managed_pool(2) as p:
        mr = p.map_async(lambda x: x + 5, [1, 2], chunksize=1)
        out = mr.get(timeout=3)
        return (
            out == [6, 7]
            and type(mr).__name__ == 'MapResult'
            and issubclass(MapResult, AsyncResult)
            and MapResult is not AsyncResult
            and isinstance(mr, AsyncResult)
        )


def check_apply_async_callback_receives_return_value():
    seen = []
    ev = threading.Event()

    def on_done(v):
        seen.append(v)
        ev.set()

    with managed_pool(2) as p:
        r = p.apply_async(lambda a, b=0: a * b, args=(6,), kwds={'b': 7}, callback=on_done)
        got = r.get(timeout=3)
        cb_done = ev.wait(timeout=3)
        return got == 42 and cb_done and seen == [42]


def check_imap_partial_next_then_rest_iteration():
    import multiprocessing as mp
    ev = threading.Event()
    try:
        with managed_pool(2) as p:
            it = p.imap(lambda x: x * 10, [1, 2, 3, 4], chunksize=1)
            own_iter = (iter(it) is it)
            first_two = [it.next(timeout=3), next(it)]
            rest = list(it)
            after_end = next(it, 'END_MARK')
            slow = p.imap(lambda x: ev.wait(timeout=5), [1], chunksize=1)
            try:
                slow.next(timeout=0.05)
                to_mp = False
            except mp.TimeoutError as e:
                to_mp = (type(e) is mp.TimeoutError)
            ev.set()
            return own_iter and first_two == [10, 20] and rest == [30, 40] and after_end == 'END_MARK' and to_mp
    finally:
        ev.set()


def check_pool_survives_worker_exceptions_for_next_tasks():
    def bad(x):
        raise KeyError('K_ERR')

    with managed_pool(2) as p:
        r = p.apply_async(bad, args=(1,))
        try:
            r.get(timeout=3)
            got_async_err = False
        except KeyError as e:
            got_async_err = (e.args[0] == 'K_ERR')
        try:
            p.map(bad, [2, 3])
            got_map_err = False
        except KeyError:
            got_map_err = True
        after = p.map(lambda x: x + 10, [1, 2, 3])
        return got_async_err and got_map_err and after == [11, 12, 13] and r.successful() is False


def check_worker_threads_are_nonmain_and_cleaned_up():
    base_cnt = threading.active_count()
    main_id = threading.get_ident()
    with managed_pool(2) as p:
        rs = [p.apply_async(lambda: threading.get_ident()) for _ in range(6)]
        ids = [r.get(timeout=3) for r in rs]
    after_cnt = threading.active_count()
    return all(i != main_id for i in ids) and 1 <= len(set(ids)) <= 2 and after_cnt == base_cnt


def check_map_async_stores_exception_like_apply_async():
    def bad(x):
        if x == 2:
            raise ValueError('MAP_ASYNC_BAD_2')
        return x

    with managed_pool(2) as p:
        mr = p.map_async(bad, [1, 2, 3], chunksize=1)
        mr.wait(timeout=3)
        flags = (mr.ready() is True and mr.successful() is False)
        msg = ''
        try:
            mr.get(timeout=3)
        except ValueError as e:
            msg = str(e)
        return flags and msg == 'MAP_ASYNC_BAD_2' and p.map(lambda x: x, [9]) == [9]


def check_threadpool_executor_with_waits_for_tasks():
    flag = []

    def slow_task():
        ev = threading.Event()
        ev.wait(0.1)
        flag.append('done')
        return 'TE_OK'

    with ThreadPoolExecutor(max_workers=1) as ex:
        fut = ex.submit(slow_task)
        flag_before_exit = list(flag)
    te_ok = (flag_before_exit == [] and flag == ['done'] and fut.done() is True and fut.result() == 'TE_OK')

    tp_log = []
    with SpyPool(1, tp_log) as sp:
        _ = sp
    tp_ok = (tp_log == ['terminate'])
    return te_ok and tp_ok


results = [
    ('with_normal_exit_calls_terminate_only', safe(check_with_normal_exit_calls_terminate_only)),
    ('with_exception_exit_calls_terminate_only', safe(check_with_exception_exit_calls_terminate_only)),
    ('manual_close_join_inside_with_drains_queue', safe(check_manual_close_join_inside_with_drains_queue)),
    ('map_async_returns_mapresult_subclass', safe(check_map_async_returns_mapresult_subclass)),
    ('apply_async_callback_receives_return_value', safe(check_apply_async_callback_receives_return_value)),
    ('imap_partial_next_then_rest_iteration', safe(check_imap_partial_next_then_rest_iteration)),
    ('pool_survives_worker_exceptions_for_next_tasks', safe(check_pool_survives_worker_exceptions_for_next_tasks)),
    ('worker_threads_are_nonmain_and_cleaned_up', safe(check_worker_threads_are_nonmain_and_cleaned_up)),
    ('map_async_stores_exception_like_apply_async', safe(check_map_async_stores_exception_like_apply_async)),
    ('threadpool_executor_with_waits_for_tasks', safe(check_threadpool_executor_with_waits_for_tasks)),
]

if not all(v for _, v in results):
    print('FAILED CHECKS: ' + ', '.join(k for k, v in results if not v))
    raise SystemExit(1)

for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
with_normal_exit_calls_terminate_only=true
with_exception_exit_calls_terminate_only=true
manual_close_join_inside_with_drains_queue=true
map_async_returns_mapresult_subclass=true
apply_async_callback_receives_return_value=true
imap_partial_next_then_rest_iteration=true
pool_survives_worker_exceptions_for_next_tasks=true
worker_threads_are_nonmain_and_cleaned_up=true
map_async_stores_exception_like_apply_async=true
threadpool_executor_with_waits_for_tasks=true
```

`with` 块的反直觉清理顺序是进阶部分最核心的证据。`with_normal_exit_calls_terminate_only=true` 显示 `SpyPool` 在 `with` 块体正常执行期间日志为空，一旦离开 `with` 日志立刻变成 `['terminate']`，`close` 完全没有被调用。`with_exception_exit_calls_terminate_only=true` 进一步确认即使 `with` 内部抛出 `RuntimeError('WITH_BODY_ERR')`，异常正常向外汇出的同时 `__exit__` 依然只调用一次 `terminate` 得到 `['terminate']`。原因是 `multiprocessing.pool.Pool.__exit__` 的实现直接调用 `self.terminate()`。`manual_close_join_inside_with_drains_queue=true` 则给出了正确的组合姿势：在 `with` 块内先提交 `map_async` 再手动 `p.close()` 与 `p.join()`，块内结束位置日志为 `['close']`，离开块后总日志为 `['close', 'terminate']`——`terminate` 重复执行对已退出的线程池是安全的（我们对同一池连续两次 `terminate()+join()` 实测也不报错），而任务结果 `[1, 4, 9, 16]` 在 `close()` 与 `join()` 后已经完整收齐。

结果对象家族与回调机制在接下来几项得到确认。`map_async_returns_mapresult_subclass=true` 验证 `map_async` 返回的是 `MapResult`，满足 `issubclass(MapResult, AsyncResult)` 且 `MapResult is not AsyncResult`，也就是说 `MapResult` 是继承 `AsyncResult` 的子类，所以同样具备 `ready`、`wait`、`successful`、`get` 全套状态机接口。`map_async_stores_exception_like_apply_async=true` 补上了容易忽略的一点：`map_async` 的异常表现与 `apply_async` 一致而非同步 `map`——输入 `[1, 2, 3]` 中第二个元素触发 `ValueError('MAP_ASYNC_BAD_2')` 后，`wait` 后 `ready()` 为 `True`、`successful()` 为 `False`，随后 `mr.get(timeout=3)` 抛出带原消息的 `ValueError`。`apply_async_callback_receives_return_value=true` 测了 `apply_async` 的 `callback` 参数：任务 `a * b` 算出 `42`，`r.get(timeout=3)` 拿到 `42`，回调函数被池子用任务返回值调用一次并记录 `[42]`。注意这个回调是在池的结果处理线程里触发的，适合做轻量登记和设置 `Event` 通知主线程，不要在里面做重型阻塞计算或再向同一个池同步提交并死等。

惰性迭代与异常后的池子健康度也在脚本里得到直接验证。`imap_partial_next_then_rest_iteration=true` 先用 `it.next(timeout=3)` 取出第一个元素 `10`，再用内置 `next(it)` 取出 `20`，随后 `list(it)` 接着吐出剩余部分 `[30, 40]`，最后用带默认值的 `next(it, 'END_MARK')` 拿到结束标记，全程 `iter(it) is it` 成立。这说明 `imap` 返回的 `IMapIterator` 是真正的单次消费迭代器，分多次消费时游标顺序向后推进、绝不重头开始。同一检查还在未放行的事件任务上用 `.next(timeout=0.05)` 实测确认惰性迭代器超时抛出的同样是 `mp.TimeoutError`。`pool_survives_worker_exceptions_for_next_tasks=true` 证明一次任务异常不会弄坏池子：先让 `apply_async` 与 `map` 各触发一次 `KeyError('K_ERR')` 并在外层接住，随后对同一个池再执行加十映射 `[1, 2, 3]` 依然干净返回 `[11, 12, 13]`，而之前失败结果对象的 `successful()` 保持 `False`。

最后两项把线程来源、线程回收以及与 `ThreadPoolExecutor` 的对照钉死。`worker_threads_are_nonmain_and_cleaned_up=true` 先记录主线程标识与启动前的 `threading.active_count()` 基线，然后在含 2 个工作线程的池里提交 6 个读取当前线程标识的任务，6 个任务返回的标识全部不等于主线程标识，去重后的工作线程数量在 `1` 到 `2` 之间（证实工作线程在池内常驻复用，而不是每个任务新建一个），退出池清理后 `threading.active_count()` 精确回到基线，没有任何线程泄漏。`threadpool_executor_with_waits_for_tasks=true` 做了直观对照：往 `with ThreadPoolExecutor(max_workers=1)` 块里提交一个耗时约 `0.1` 秒的任务且不在块内调用 `fut.result()`，刚要离开 `with` 时任务标记列表还是空的，而离开 `with` 后任务已完成、`fut.done()` 为 `True`——因为 `ThreadPoolExecutor.__exit__` 调的是 `shutdown(wait=True)` 会阻塞等待在途任务收尾。把两套 API 的上下文管理器语义混为一谈，正是很多异步代码一换成 `ThreadPool` 就丢任务的根源。

## 注意事项与适用边界

- `with ThreadPool(...)` 退出默认调用 `terminate()` 丢弃未执行任务，要优雅排空请显式 `pool.close()` 后 `pool.join()` 或在块内收齐结果。
- `successful()` 只能在 `ready()` 为 True 后调用，未就绪直接抛 `ValueError`；请先用 `ready()` 判断或 `wait(timeout=...)` 等待。
- `get(timeout=...)` 超时抛 `multiprocessing.TimeoutError`，不是内置 `TimeoutError` 的子类，必须用 `mp.TimeoutError` 捕获才不漏接。
- 本文全部结论基于 Windows 上 Python 3.13.10 的 `ThreadPool` 线程池实测，勿与进程池 pickle 限制或 `Future` 的方法名混用。

