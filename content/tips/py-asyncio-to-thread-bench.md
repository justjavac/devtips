---
title: 'Python asyncio.to_thread 并发实测：4 个延迟请求从 1091ms 降到 259ms'
slug: py-asyncio-to-thread-bench
summary: '用标准库 asyncio.to_thread 包装同步阻塞请求并发执行，实测提速约 4 倍。'
category: dev-basics
tools: ['python']
toolVersion: 'Python 3.13.10 (Windows)'
verifiedAt: 2026-12-22
publishedAt: 2026-12-22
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
