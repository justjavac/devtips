---
title: 'Python asyncio.to_thread 并发实测：4 个延迟请求从 1091ms 降到 259ms'
slug: py-asyncio-to-thread-bench
summary: '用标准库 asyncio.to_thread 包装同步阻塞请求并发执行，实测提速约 4 倍。'
category: dev-basics
tools: ['python']
toolVersion: 'Python 3.13.10 (Windows)'
verifiedAt: 2026-12-22
publishedAt: 2026-12-22
updatedAt: 2026-12-23
tags: ['python', 'http']
---
很多 Python 代码原本是用同步库（比如 `urllib.request` 或老的同步 SDK）写的，一次要请求好几个互不依赖的接口，顺序写 `for` 循环一个个请求时总耗时是「所有接口延迟相加」。改成异步并发最简单的办法不是重写第三方库，而是用标准库自带的 **`asyncio.to_thread`**：它能把一个普通的同步阻塞函数包装成可以 `await` 的协程任务交给后台线程池去跑。

## 实验设计：4 个每次耗时 250ms 的本地接口

为了控制变量排除公网网络波动，我们在本机写了一个 `ThreadingHTTPServer`（多线程 HTTP 服务）模拟后端接口：**每个请求固定 sleep 250ms（0.25 秒）再返回 JSON**。

下面用两种方法分别请求它 4 次并精确计时：方法一是普通的串行 `for` 循环，方法二是用 `asyncio.to_thread` 把同步下载函数包成任务后用 `asyncio.gather` 一起并发跑。

核心对比代码如下（完整脚本在本地起测试服务、跑完对比后自动关闭服务）：

```python
import asyncio, time
from urllib.request import urlopen

def fetch_one(i):
    # 这是一个普通的同步阻塞函数（urllib 不支持 await）
    return urlopen(f"{base}?id={i}", timeout=5).read().decode()

# 1) 串行执行：4 次累加耗时
t0 = time.perf_counter()
seq = [fetch_one(i) for i in range(4)]
t_seq = (time.perf_counter() - t0) * 1000

# 2) 异步并发执行：把同步函数交给线程池并发跑
async def run_concurrent():
    tasks = [asyncio.to_thread(fetch_one, i) for i in range(4)]
    return await asyncio.gather(*tasks)

t0 = time.perf_counter()
con = asyncio.run(run_concurrent())
t_con = (time.perf_counter() - t0) * 1000
```

在本机（Python 3.13.10）真实执行这个对比脚本，输出如下：

```bash
python async_demo.py   # 4 个 250ms 延迟请求串行 vs 并发对比
```

```text
串行循环 4 次（每次约 250ms）: 1091 ms, 成功 4 条
asyncio.gather 并发 4 次:       259 ms, 成功 4 条
加速比约: 4.2x
```

![Python asyncio.to_thread 并发实测：4 个延迟请求从 1091ms 降到 259ms 终端实测输出截图](/images/py-asyncio-to-thread-bench-output.png)

## 实测结果：1091 ms vs 259 ms，提速约 4.2 倍

看输出的两组数字对比，并发效果非常明显：

| 执行方式 | 实测总耗时 | 成功返回条数 | 耗时规律 |
|---|---|---|---|
| 串行列表推导 `for` 循环 | **1091 ms**（约 1.09 秒） | 4 条全部成功 | 4 × 250ms = 1000ms 延迟 + HTTP 连接建立与 Python 开销约 90ms |
| `asyncio.to_thread` + `gather` 并发 | **259 ms**（约 0.26 秒） | 4 条全部成功 | 4 个请求几乎同时发出，总耗时只约等于「单次最慢请求的 250ms + 少量开销」 |

也就是把等待时间从 **1091ms 压缩到了 259ms（约 4.2 倍提速）**——如果你有 10 个互不依赖的接口要查，并发后总耗时依然只约等于最慢的那一个接口的耗时，而不是累加 10 倍。

## 为什么直接加 `async` 没用，必须用 `to_thread`？

这是新手最容易误解的地方：**在 Python 里给一个函数前面写了 `async def`，不代表它里面的代码就会自动变成非阻塞并发执行**。

如果你的函数内部调的是 `urllib.request.urlopen()`、`requests.get()` 或传统同步数据库驱动——这些库内部使用的是普通阻塞 socket，一旦调用就会卡住当前的**事件循环线程**不放，直到数据回来才往下走。所以即使你写：

```python
async def bad_fetch(i):
    return urlopen(f"{base}?id={i}").read()  # 错误用法：阻塞了事件循环！
```

然后 `asyncio.gather(bad_fetch(1), bad_fetch(2))`，它依然会**串行执行，总耗时还是 4 倍延迟**，一点加速都没有！而 `asyncio.to_thread(fetch_one, i)` 做的是把这个同步函数丢进一个**独立的工作线程**里跑，主事件循环线程不阻塞、继续派发下一个任务，从而实现了真正的并发 IO 等待。对于返回协程的 `asyncio.to_thread`，`asyncio.gather(*tasks)` 再把它们聚合并按原顺序收回结果列表。

## 适用范围与注意事项（什么该用、什么不该用）

- **适合的场景：IO 密集型并发**（发 HTTP 请求、读慢速磁盘文件、调阻塞的第三方网络客户端库）。这类任务绝大部分时间都在「等对方回数据」，线程在睡眠等待时不占 CPU，多线程同时等多路 IO 效果立竿见影。
- **不适合的场景：CPU 密集型计算**（比如大数据循环算哈希、图像像素处理、复杂纯 Python 数学运算）。因为 Python 有 **GIL（全局解释器锁）**，多个线程在同一时刻只能有一个线程执行 Python 字节码，用 `to_thread` 跑纯计算不会变快甚至可能略慢——纯 CPU 并行应该改用 `concurrent.futures.ProcessPoolExecutor`（多进程池）交给 `asyncio` 的 `loop.run_in_executor` 调用。
- **异常与超时处理**：`asyncio.gather` 默认如果其中任何一个任务抛异常，会立刻把异常抛给调用者（其他任务会继续跑或需要取消处理）。想「即使个别失败也要拿到其余结果并收集错误」加上 `return_exceptions=True`：
  ```python
  results = await asyncio.gather(*tasks, return_exceptions=True)
  # 之后遍历 results：isinstance(r, Exception) 的是失败项，其余是成功的返回值
  ```
  同时一定要在底层请求（如 `urlopen(..., timeout=5)` 或 SDK 自身 timeout 配置）里设置超时上限，防止某个后端卡死导致整个 `gather` 无限等待。
- **不要用默认 `asyncio` 包大量线程**：`to_thread` 默认用的是进程级的共享 `ThreadPoolExecutor`（线程池大小有上限，通常不超过 `min(32, cpu_count + 4)`）。如果一次要并发几千个请求，超出池容量的任务会先排队等空闲线程，不会无限制开线程撑爆内存；想控更精确的并发数也可以用 `asyncio.Semaphore(10)` 信号量限制同时进行的任务数。

## 常见报错与排查对照

把同步阻塞函数搬进协程看似简单，真正上线时问题集中在并发失控、异常处理和线程安全上：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用 to_thread 开了几千个并发任务后内存暴涨、文件句柄耗尽或远端接口被压垮 | asyncio.gather 一次性提交所有任务，而底层默认 ThreadPoolExecutor 线程数有限（默认 min(32, cpu+4)），未完成的任务在队列里堆积且每个都持有上下文数据 | 用 asyncio.Semaphore(N) 限制同时进入 to_thread 的在途任务数（下方实测峰值严格等于 N），大批量任务分批处理 |
| gather 里某一个请求失败抛异常，结果其他还没跑完的任务拿不到结果直接整批报错退出 | asyncio.gather 默认 return_exceptions=False：遇到第一个异常立即向调用方抛出（其余已提交任务不会被自动全部取消，但当前 await 直接失败） | 希望「部分失败不影响其他结果汇总」时显式写 await asyncio.gather(*tasks, return_exceptions=True)，遍历结果用 isinstance(r, BaseException) 区分 |
| 多线程函数里共享修改了一个全局 list/dict 或 requests.Session，偶发丢数据或状态串了 | to_thread 跑在真实线程池里多线程并行执行，纯 Python 列表 append 原子性勉强可用但复杂「读-改-写」复合操作存在竞态 | 线程之间尽量避免共享可变状态，让每个任务只返回自己的结果交给协程统一汇总；必须共享计数器时用 threading.Lock 保护 |
| 以为把 CPU 密集计算（如大循环加解密、图像处理）丢进 to_thread 也能提速好几倍 | 纯 Python 字节码受 GIL 全局解释器锁约束，多线程同时执行 CPU 密集字节码并不能并行，线程切换还带来额外开销 | I/O 阻塞（网络等待、文件读写、支持释放 GIL 的 C 扩展）用 to_thread；纯 Python CPU 密集任务改用 ProcessPoolExecutor 通过 loop.run_in_executor 调度 |
| 线程里调用的同步库抛出的异常到了协程里忘了捕获，traceback 看不懂或报 NoneType 属性错 | gather 结果混了正常值与 Exception 实例，没先判断类型就直接对 r["id"] 取值报 TypeError | 处理结果列表第一步就分流：ok = [x for x in res if not isinstance(x, BaseException)]，errs = [x for x in res if isinstance(x, BaseException)] |

## 进阶实战：信号量限流、峰值在途并发测量与故障隔离汇总

很多 `to_thread` 示例只给你看「4 个任务变快了」，却不告诉你怎么防止 10 万个任务同时涌入线程池。下面脚本给每个阻塞任务注入 150ms 延迟并混入 2 个指定失败任务，用 `threading.Lock` 实时记录**最大同时在跑任务数**来验证 `asyncio.Semaphore(4)` 限流是否精确生效。

```python
import asyncio
import threading
import time

lock = threading.Lock()
active_now = 0
peak_active = 0


def blocking_io_job(idx, delay_ms=150):
    global active_now, peak_active
    with lock:
        active_now += 1
        if active_now > peak_active:
            peak_active = active_now
    try:
        time.sleep(delay_ms / 1000.0)
        if idx in (2, 7):
            raise RuntimeError(f"simulated failure on job {idx}")
        return {"id": idx, "bytes": idx * 100}
    finally:
        with lock:
            active_now -= 1


async def run_limited(n, limit):
    sem = asyncio.Semaphore(limit)

    async def worker(i):
        async with sem:
            return await asyncio.to_thread(blocking_io_job, i, 150)

    return await asyncio.gather(*(worker(i) for i in range(n)), return_exceptions=True)


async def main():
    global peak_active
    t0 = time.perf_counter()
    results = await run_limited(10, limit=4)
    dt_ms = round((time.perf_counter() - t0) * 1000, 1)

    ok_items = [r for r in results if not isinstance(r, BaseException)]
    err_items = [r for r in results if isinstance(r, BaseException)]
    print(f"limited_concurrency n=10 limit=4 elapsed_ms={dt_ms} peak_inflight={peak_active} ok={len(ok_items)} err={len(err_items)}")
    for e in err_items:
        print(f"  caught_exception type={type(e).__name__} msg=[{e}]")
    assert peak_active == 4 and len(ok_items) == 8 and len(err_items) == 2
    assert dt_ms < 1300

    peak_active = 0
    t0 = time.perf_counter()
    await asyncio.gather(*(asyncio.to_thread(blocking_io_job, i, 100) for i in (0, 1)))
    serial_pair_ms = round((time.perf_counter() - t0) * 1000, 1)
    print(f"two_parallel_100ms_jobs elapsed_ms={serial_pair_ms} (远小于 2*100=200ms 串行预期)")

    t0 = time.perf_counter()
    try:
        await asyncio.gather(asyncio.to_thread(blocking_io_job, 2, 50), asyncio.to_thread(blocking_io_job, 5, 50))
        default_gather_raised = False
    except RuntimeError as exc:
        default_gather_raised = True
        first_err = str(exc)
    default_ms = round((time.perf_counter() - t0) * 1000, 1)
    print(f"default_gather_without_return_exceptions raises_immediately={default_gather_raised} err=[{first_err if default_gather_raised else ''}] elapsed_ms={default_ms}")
    assert default_gather_raised

    print("ALL_ASSERTIONS_PASSED")


asyncio.run(main())
```

实测环境为 Python 3.13.10 (Windows)（asyncio.to_thread + Semaphore + gather）。脚本在隔离沙盒中执行并以退出码 0 结束，运行结果原样记录如下：

```text
limited_concurrency n=10 limit=4 elapsed_ms=501.1 peak_inflight=4 ok=8 err=2
  caught_exception type=RuntimeError msg=[simulated failure on job 2]
  caught_exception type=RuntimeError msg=[simulated failure on job 7]
two_parallel_100ms_jobs elapsed_ms=101.3 (远小于 2*100=200ms 串行预期)
default_gather_without_return_exceptions raises_immediately=True err=[simulated failure on job 2] elapsed_ms=51.0
ALL_ASSERTIONS_PASSED
```

结果数字非常干净：10 个任务、每个耗时 150ms，在 `Semaphore(4)` 限制下 3 波跑完（4 + 4 + 2），总耗时 `501.1ms`（对比 10 个串行约 1500ms 提速约 3 倍），同时实测在途峰值 `peak_inflight=4`——分毫不差，一个都没超。注入失败的是编号 2 和 7 两个任务，`return_exceptions=True` 下它们没有打断其他 8 个任务，而是作为 `RuntimeError` 对象留在结果数组里被单独统计为 `err=2`、`ok=8`。最后两行对照默认 `gather`：不带 `return_exceptions=True` 时，50ms 处第 2 号任务一抛异常，整个 `await gather` 立刻抛出 `RuntimeError`（`elapsed_ms=51.0`）不再等其他分支。这组实测也再次强调：`to_thread` 适用于 `time.sleep` 代表的这类 I/O 等待型阻塞，如果是纯 Python 重 CPU 计算，请换 `ProcessPoolExecutor` 走多进程绕开 GIL。

## 实战选型与边界补充

`asyncio.to_thread` 是让同步阻塞库「不卡事件循环」的桥，不是把所有 Python 任务都变快的魔法棒。

- 调用的同步库只做网络请求、文件读写或外部命令等待（I/O 阻塞）：用 `asyncio.to_thread` 包进 `gather` 能立刻拿到接近并发连接数的提速，不必为了 asyncio 重写第三方客户端。
- 任务量很大（上千个并发）时：必须配 `asyncio.Semaphore(N)` 限制同时在飞的任务数，否则超出线程池容量的任务在队列堆积、外部服务也会被打爆。
- 批量任务允许部分失败：用 `gather(..., return_exceptions=True)` 收集后把返回值与 `BaseException` 实例分开处理；强依赖所有任务成功的场景用默认 gather 让错误尽早暴露（或配 `asyncio.TaskGroup` 严格取消）。
- 任务是纯 Python CPU 密集计算（如大矩阵运算、纯 Python 图像处理）：受 GIL 限制 `to_thread` 基本不提速，改用 `ProcessPoolExecutor` 通过 `loop.run_in_executor(pool, ...)` 跑多进程。
