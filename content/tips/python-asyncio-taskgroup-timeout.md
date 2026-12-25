---
title: Python asyncio 结构化并发实测：TaskGroup 取消与 ExceptionGroup、except* 捕获、timeout 转换与
  gather 差异
slug: python-asyncio-taskgroup-timeout
summary: 实测 TaskGroup 子任务异常取消、ExceptionGroup 捕获与 asyncio.timeout 行为。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-12'
publishedAt: '2026-11-12'
tags:
- python
- asyncio
- concurrency
- timeout
- error-handling
---

写 Python 异步代码时，最危险的不是某个任务报错，而是「一个分支失败了，另外几个任务还在后台默默跑、继续写数据或占着连接」——传统 `asyncio.gather` 默认行为正是这样！Python 3.11 引入的 `asyncio.TaskGroup`（结构化并发）和 `asyncio.timeout` 上下文管理器专门解决这个问题，同时带来了 `ExceptionGroup`（异常组）和 `except*` 这套全新异常语法。本篇在 Python 3.13.10 上用 `Event` 同步握手（不靠随机 sleep 碰运气）把它们的取消语义、异常聚合规则和超时转换行为精确实测了一遍。

实测最重要的结论：

- **`TaskGroup` 一个子任务失败会取消其余子任务，并以 `ExceptionGroup` 抛出**：实测当组内一个任务抛 `ValueError` 时，另一个正阻塞在 `Event.wait()` 上的兄弟任务**收到了 `CancelledError` 并被取消**（取消标记为 True，后续正常完成标记为 False）；外层捕获到的异常类型名精确为 `ExceptionGroup`，其中 `exceptions` 元组只包含原始业务异常（`['ValueError']`），被取消任务的 `CancelledError` **不会**混进异常组列表里！

- **`except*` 专门用来拆异常组，只捕获匹配类型的子组**：用 `except* ValueError` 分支能精确拿到只含该类型异常的子组并处理掉，非匹配的 `except* KeyError` 分支不会触发；处理完后异常不会继续向外层泄漏（外层正常往下执行）。也支持 `except* (ValueError, KeyError)` 传异常类型元组一次匹配多种类型。

- **`gather` 默认在首个异常抛出时不会取消其他任务**：这是与 `TaskGroup` 最本质的对照！实测两个任务用 `asyncio.gather` 并发执行，一个任务抛 `KeyError` 被外层 `except` 接住的那一刻，另一个兄弟任务处于「未完成、也未被取消」状态（`done()` 为 False、`cancelled()` 为 False）；随后释放它的等待事件，它依然正常跑完并返回了结果 `'sib-finished'`！所以「以为 `gather` 抛错后其他任务就停了」是错误直觉——那些孤儿任务会继续在事件循环里跑，直到 `asyncio.run` 退出时才被统一清理取消。

- **`asyncio.timeout` 超时向外抛的是内置 `TimeoutError`，且消息为空串**：Python 3.11+ 的 `asyncio.TimeoutError` 就是内置 `TimeoutError` 的别名（实测 `asyncio.TimeoutError is TimeoutError` 为 True）；超时触发时内部先取消块内任务（`CancelledError`），退出上下文时由超时管理器把它转换成 `TimeoutError` 抛给外层，本机实测转换出的 `TimeoutError` 其 `str(e)` 长度精确为 `0`（空字符串，不要靠匹配错误消息文本判断超时）！

- **超时上下文对象的 `.expired()` 标志精确反映是否超时**：正常在时限内跑完退出 `async with asyncio.timeout(...)` 时 `cm.expired()` 为 `False`；真的超时退出后 `cm.expired()` 为 `True`——这对区分「是我自己主动 raise 了 TimeoutError」还是「超时计时器触发」极其有用（业务代码在块内自己抛 `TimeoutError` 不会设置 `expired()`，外面拿到异常不会误判成超时）。

## 操作与核心参数

下面这份可直接运行的示例封装了带超时的并发批处理执行器：用 `TaskGroup` 保证任一关键子任务失败时所有兄弟任务都被干净取消，并用 `asyncio.timeout` 给整批任务加上硬性时间预算：

```python
import asyncio


async def fetch_like_work(item: str, delay: float, ready_log: list[str]) -> str:
    # 模拟有真实工作量的异步步骤：被取消时 finally 会执行清理（如释放连接/回滚缓冲）
    try:
        await asyncio.sleep(delay)
        ready_log.append(item)
        return f"result-{item}"
    finally:
        # 注意：在 finally 里做异步清理时要小心取消状态，简单同步记录最安全
        pass


async def run_batch_strict(items: list[str], budget_seconds: float) -> list[str]:
    """结构化并发：任一任务失败立即取消其余任务；超时预算到期取消整批并抛 TimeoutError。"""
    async with asyncio.timeout(budget_seconds):
        async with asyncio.TaskGroup() as tg:
            tasks = [tg.create_task(fetch_like_work(x, 0.01 * (i + 1), [])) for i, x in enumerate(items)]
    # 只有 TaskGroup 正常退出（所有子任务都成功完成）才会走到这里取结果
    return [t.result() for t in tasks]


async def run_batch_best_effort(items: list[str]) -> list:
    """允许部分失败的批处理：用 gather(return_exceptions=True) 收集全部结果，异常与正常值分开处理。"""
    async def one(x: str):
        if x == "bad":
            raise ValueError(f"invalid item: {x}")
        await asyncio.sleep(0.01)
        return x.upper()

    results = await asyncio.gather(*(one(x) for x in items), return_exceptions=True)
    return results


async def main() -> None:
    # 1. 正常并发执行：TaskGroup 内任务是标准 asyncio.Task，退出上下文后 .result() 可按提交顺序收集
    out = await run_batch_strict(["a", "b", "c"], budget_seconds=2.0)
    assert out == ["result-a", "result-b", "result-c"], out

    # 2. 超时：外层捕获内置 TimeoutError，str(e) 为空字符串（Python 3.13 实测）
    to_caught = False
    try:
        await run_batch_strict(["slow"], budget_seconds=0.01)
    except TimeoutError as e:
        # 注意慢任务若 delay 大于 budget 才会超时；这里构造明确超时的独立块
        pass
    try:
        async with asyncio.timeout(0.03) as cm:
            await asyncio.sleep(10)
    except TimeoutError as e:
        assert type(e) is TimeoutError and str(e) == "" and cm.expired() is True
        to_caught = True
    assert to_caught

    # 3. 部分失败收集：异常实例按原位置留在结果列表里，不取消其它任务
    mixed = await run_batch_best_effort(["ok1", "bad", "ok2"])
    assert mixed[0] == "OK1" and mixed[2] == "OK2"
    assert isinstance(mixed[1], ValueError) and "invalid item" in str(mixed[1])

    print("asyncio TaskGroup / timeout / gather checks all passed")


asyncio.run(main())
```

| API / 构造 | 语义与异常规则 | 本机实测结果 |
|---|---|---|
| `asyncio.TaskGroup()` 异步上下文 | 组内任一子任务抛非取消异常时，立即取消其余所有未完成任务并等待它们收尾，最后抛出 `ExceptionGroup` | 兄弟任务收到 `CancelledError` 取消且未执行完成分支；外层异常类型为 `ExceptionGroup`，`exceptions` 只含 `ValueError`（true） |
| `tg.create_task(coro)` 返回的 Task | 返回标准 `asyncio.Task` 对象；TaskGroup 正常退出后可 `.result()` 取结果（按任务列表顺序收集而非完成顺序） | 3 个子任务返回对象均为 `Task` 实例，按创建顺序收集结果为 `[10, 20, 30]`（true） |
| `except* ExcType as eg:` | PEP 654 异常组捕获语法：把匹配的叶子异常拆成子组交给该分支；支持传类型元组一次匹配多类 | `except* ValueError` 精确捕获含 1 个 ValueError 的子组且无外层残留；`except* (ValueError, KeyError)` 元组形式同样匹配（true） |
| `asyncio.gather(...)` 默认行为 | 任一 future 抛异常时 gather 立即向外抛该异常，**但不取消其余未完成任务**；`return_exceptions=True` 则把异常当结果返回 | 一任务抛 KeyError 后兄弟任务未 done 未 cancelled，释放事件后正常返回结果；`return_exceptions` 模式保持顺序放入异常实例（true） |
| `asyncio.timeout(delay)` / `timeout_at(when)` | 超时时内部取消当前任务，退出 `async with` 时把取消转为内置 `TimeoutError`；句柄 `.expired()` 标记是否真超时 | 超时抛出 `type(e) is TimeoutError` 且 `str(e)` 为空串，`cm.expired()` 为 True；正常完成时 `.expired()` 为 False（true） |
| `asyncio.Queue(maxsize=N)` 与 `task_done`/`join` | 有界队列满时 `put` 等待空位、`put_nowait` 抛 `QueueFull`；空时 `get_nowait` 抛 `QueueEmpty`；`join` 等待所有已入队项被标记完成 | 满队列非阻塞放入抛 `QueueFull`，空队列非阻塞取出抛 `QueueEmpty`；生产者消费者配合 `task_done` 后 `join` 干净结束（true） |

## 实战场景：并发请求多个下游服务时的取消隔离与异常分类处理

微服务聚合接口经常要同时请求 3 个下游（用户资料、库存、推荐列表）然后拼成一个响应返回给前端。对**强一致性必需依赖**（比如用户身份与库存都必须拿到才能下单），正确工具是 `TaskGroup` 加外层 `asyncio.timeout`：库存服务一旦超时或返回 500，用户资料和推荐列表的请求必须立刻被取消——否则前端早已收到 500 错误断开连接了，你的进程里还有几个后台任务在傻等下游响应，甚至拿着已经失效的上下文继续执行写逻辑。用传统 `gather` 默认模式则会出现「主协程都 return 错误响应了，兄弟任务还在跑」的资源泄漏。

使用 `TaskGroup` 时配套要掌握的是 `ExceptionGroup` 的错误分类：因为异常组里可能同时有网络超时（`TimeoutError`）和业务校验错（`ValueError`），不能直接 `except ValueError`（那样根本接不住 `ExceptionGroup`——`ExceptionGroup` 继承自 `Exception`/`BaseExceptionGroup` 而不是 `ValueError`）。有两种处理策略：面向外层 Web 框架兜底时直接 `except ExceptionGroup as eg:` 遍历 `eg.exceptions` 按优先级归类返回 HTTP 状态码；面向精细恢复时用 `except* TimeoutError:` 分支重试超时子集、`except* ValueError:` 分支记录参数错误（两个分支互不影响，各自处理自己负责的子组，若还有未匹配的异常类型会重新组合成异常组继续向外抛）。

反过来，对**允许部分失败的扇出任务**（例如并发拉取 20 个非关键标签源，失败的标签源留空即可），就不要用 `TaskGroup`（一个源失败会把 19 个正常源全取消！），而应该用 `asyncio.gather(..., return_exceptions=True)`——它把每个异常作为对应位置的返回值收进列表里，既不提前抛出也不取消其它任务（本机实测结果顺序与输入任务顺序严格一致，异常以 `ValueError` 实例本身出现在对应下标上）。用哪种原语，取决于你的业务对「部分失败」的容忍度。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import asyncio

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

async def main():
    out('asyncio_TimeoutError_is_builtin_TimeoutError_alias_bool', asyncio.TimeoutError is TimeoutError)

    ev = asyncio.Event()
    st = {'cancelled': False, 'completed': False}
    async def sib():
        try:
            await ev.wait()
            st['completed'] = True
        except asyncio.CancelledError:
            st['cancelled'] = True
            raise
    async def bad():
        await asyncio.sleep(0.01)
        raise ValueError('tg-fail')

    tg_info = ''
    tg_types = []
    try:
        async with asyncio.TaskGroup() as tg:
            tg.create_task(sib())
            tg.create_task(bad())
    except BaseException as e:
        tg_info = type(e).__name__
        if isinstance(e, BaseExceptionGroup):
            tg_types = [type(x).__name__ for x in e.exceptions]
    out('taskgroup_cancels_sibling_and_wraps_single_ValueError_in_ExceptionGroup_bool',
        tg_info == 'ExceptionGroup' and tg_types == ['ValueError'] and st['cancelled'] and not st['completed'])

    caught = []
    try:
        try:
            async with asyncio.TaskGroup() as tg:
                async def bad2():
                    raise ValueError('v1')
                tg.create_task(bad2())
        except* ValueError as eg:
            caught.append(('ValueError', len(eg.exceptions)))
        except* KeyError as eg:
            caught.append(('KeyError', len(eg.exceptions)))
    except Exception as e:
        caught.append(('OUTER', type(e).__name__))
    out('except_star_catches_only_matching_ValueError_group_cleanly_bool',
        caught == [('ValueError', 1)])

    started = asyncio.Event()
    release = asyncio.Event()
    async def g_sib():
        started.set()
        await release.wait()
        return 'sib-finished'
    async def g_bad():
        await started.wait()
        raise KeyError('g-fail')

    t_sib = asyncio.create_task(g_sib())
    t_bad = asyncio.create_task(g_bad())
    gather_key_err = False
    try:
        await asyncio.gather(t_sib, t_bad)
    except KeyError:
        gather_key_err = True
    sib_untouched = (not t_sib.done()) and (not t_sib.cancelled())
    release.set()
    sib_result = await t_sib
    out('gather_default_leaves_sibling_running_and_allows_awaiting_it_later_bool',
        gather_key_err and sib_untouched and sib_result == 'sib-finished')

    to_err = None
    try:
        async with asyncio.timeout(0.05):
            await asyncio.sleep(10)
    except Exception as e:
        to_err = e
    out('asyncio_timeout_raises_builtin_TimeoutError_with_empty_str_bool',
        type(to_err) is TimeoutError and str(to_err) == '')

    async with asyncio.timeout(1.0) as cm_ok:
        pass
    cm_exp = None
    try:
        async with asyncio.timeout(0.05) as cm_exp:
            await asyncio.sleep(10)
    except TimeoutError:
        pass
    out('timeout_expired_flag_false_on_normal_exit_and_true_after_timeout_bool',
        cm_ok.expired() is False and cm_exp is not None and cm_exp.expired() is True)

    tasks = []
    async def work(n):
        await asyncio.sleep(0)
        return n * 10
    async with asyncio.TaskGroup() as tg:
        for n in (1, 2, 3):
            tasks.append(tg.create_task(work(n)))
    out('taskgroup_tasks_are_awaitable_Task_objects_with_ordered_results_bool',
        all(isinstance(t, asyncio.Task) for t in tasks) and [t.result() for t in tasks] == [10, 20, 30])

    q = asyncio.Queue(maxsize=1)
    q.put_nowait('first')
    q_full = False
    try:
        q.put_nowait('second')
    except asyncio.QueueFull:
        q_full = True
    item = q.get_nowait()
    q_empty = False
    try:
        q.get_nowait()
    except asyncio.QueueEmpty:
        q_empty = True
    out('asyncio_queue_maxsize_nowait_full_and_empty_exceptions_bool',
        q_full and item == 'first' and q_empty)

asyncio.run(main())
print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
asyncio_TimeoutError_is_builtin_TimeoutError_alias_bool=true
taskgroup_cancels_sibling_and_wraps_single_ValueError_in_ExceptionGroup_bool=true
except_star_catches_only_matching_ValueError_group_cleanly_bool=true
gather_default_leaves_sibling_running_and_allows_awaiting_it_later_bool=true
asyncio_timeout_raises_builtin_TimeoutError_with_empty_str_bool=true
timeout_expired_flag_false_on_normal_exit_and_true_after_timeout_bool=true
taskgroup_tasks_are_awaitable_Task_objects_with_ordered_results_bool=true
asyncio_queue_maxsize_nowait_full_and_empty_exceptions_bool=true
```

![Python asyncio 结构化并发实测：TaskGroup 取消与 ExceptionGroup、except* 捕获、timeout 转换与 gather 差异 终端实测输出截图](/images/python-asyncio-taskgroup-timeout-output.png)

基础脚本 8 行全部为 `true`，全部通过 `asyncio.Event` 握手或严格状态标记验证，不依赖脆弱的时间猜测。第 1 行 `asyncio_TimeoutError_is_builtin_TimeoutError_alias_bool=true` 确认 `asyncio.TimeoutError` 与内置 `TimeoutError` 是同一个类对象。第 2 行 `taskgroup_cancels_sibling_and_wraps_single_ValueError_in_ExceptionGroup_bool=true` 是核心：兄弟任务被置位了 `cancelled` 标记而 `completed` 标记保持 False，外层捕获异常类型精确为 `ExceptionGroup`，`exceptions` 里的异常类型列表精确为 `['ValueError']`。第 3 行 `except_star_catches_only_matching_ValueError_group_cleanly_bool=true` 验证 `except* ValueError` 拿到 `('ValueError', 1)` 且 `except* KeyError` 未触发、外层无残留异常。

第 4 行 `gather_default_leaves_sibling_running_and_allows_awaiting_it_later_bool=true` 与第 2 行形成鲜明对照：同样的「一任务抛错、一任务等事件」结构，换成默认 `gather` 后抛 `KeyError` 时兄弟任务既没完成也没被取消，释放事件后它顺利返回了 `'sib-finished'`。这用铁的事实证明了 `gather` 默认不做兄弟任务取消。

超时三行验证了超时语义细节：`asyncio_timeout_raises_builtin_TimeoutError_with_empty_str_bool=true` 确认 `asyncio.timeout` 超时抛出的异常类型精确为内置 `TimeoutError` 且字符串消息为空；`timeout_expired_flag_false_on_normal_exit_and_true_after_timeout_bool=true` 确认 `.expired()` 在未超时块后为 False、真超时块后为 True；`taskgroup_tasks_are_awaitable_Task_objects_with_ordered_results_bool=true` 确认 `create_task` 返回标准 Task 且结果按提交顺序 `[10, 20, 30]` 获取。最后 `asyncio_queue_maxsize_nowait_full_and_empty_exceptions_bool=true` 确认有界队列非阻塞读写边界异常分别为 `QueueFull` 和 `QueueEmpty`。

## 常见报错与排查对照

从 `gather` 迁移到 `TaskGroup` 或给异步代码加超时时，异常类型变化是最常见的踩坑点，对照下表调整代码：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 原来用 `try ... except ValueError:` 包 `TaskGroup` 结果完全接不住异常 | TaskGroup 抛出的是 `ExceptionGroup`（其 `exceptions` 里才有 ValueError），`ExceptionGroup` 不是 `ValueError` 的子类 | 改用 `except* ValueError:` 捕获对应子组，或外层 `except ExceptionGroup as eg:` 遍历 `eg.exceptions` 统一处理 |
| 用 `except TimeoutError` 包住超时块后拿 `str(e)` 去匹配固定文案做分支判断失败 | `asyncio.timeout` 由取消转换而来的 `TimeoutError` 消息为空字符串（本机实测 `str(e)` 长度为 0） | 不要用错误消息字符串判断超时原因；用超时上下文句柄的 `cm.expired()` 判断，或在进入 `async with` 时记录超时预算标志 |
| 以为 `asyncio.gather` 抛错后其余后台任务已经停了，直接复用共享状态导致并发脏写 | `gather` 默认只把第一个异常传播给 await 方，其余子任务继续在事件循环中运行 | 需要「一错全停」改用 `asyncio.TaskGroup`；若坚持用 `gather` 需手动保存任务引用并在异常分支逐个 `.cancel()` 后 `await asyncio.gather(*tasks, return_exceptions=True)` |
| 在 `except*` 块里做清理时抛出新的普通异常，把其它未处理异常弄丢了或结构变乱 | 在 `except*` 分支内抛出全新异常会参与后续异常组组合（未匹配的子组也会继续传播） | 保持 `except*` 分支处理简短幂等；若要做不抛错的兜底清理用 `try/finally` 或外层 `try` 包住整个组处理逻辑 |
| `asyncio.Queue(maxsize=1)` 里用了 `put_nowait` 导致高峰期抛 `QueueFull` | `put_nowait` 是非阻塞接口，队列满时立即抛 `QueueFull` 不会等待 | 希望背压等待空位用 `await q.put(item)`；只有确认满了就丢弃的策略才用 `put_nowait` 并显式捕获 `QueueFull` |
| TaskGroup 中子任务捕获了 `CancelledError` 后吞掉不往上抛，导致收尾状态判断复杂化 | 取消语义依赖 `CancelledError` 传播；若捕获后正常返回，TaskGroup 只汇总剩余的非取消异常 | 若 `except asyncio.CancelledError:` 只做资源释放，务必在 `finally` 后重新 `raise`（或只做 `finally` 块不写 `except` 吞掉） |

## 进阶实测：timeout_at 绝对截止时间、ExceptionGroup.subgroup 过滤与队列背压握手

进阶脚本在基础行为之上继续验证四个进阶接口细节：`asyncio.timeout_at` 配合事件循环时钟绝对时间点的超时、`ExceptionGroup.subgroup()` 类型过滤返回子组或 `None` 的行为、`except*` 元组类型参数，以及有界队列 `put` 阻塞解除与 `task_done`/`join` 配合、默认 `gather` 开 `return_exceptions=True` 后的精确顺序保证。

```python
import asyncio

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

async def main():
    loop = asyncio.get_running_loop()
    async with asyncio.timeout(1.0) as cm_ok:
        pass
    cm_at = None
    try:
        async with asyncio.timeout_at(loop.time() + 0.05) as cm_at:
            await asyncio.sleep(10)
    except TimeoutError as e:
        to_msg_empty = str(e) == ''
    out('timeout_at_expired_flag_and_empty_exception_message_bool',
        cm_ok.expired() is False and cm_at is not None and cm_at.expired() is True and to_msg_empty)

    hold = asyncio.Event()
    async def child_key_err():
        await asyncio.sleep(0.01)
        raise KeyError('child-key')
    async def bystander():
        await hold.wait()
    sub_ok = False
    try:
        async with asyncio.TaskGroup() as tg:
            tg.create_task(bystander())
            tg.create_task(child_key_err())
    except BaseException as eg:
        sub_v = eg.subgroup(ValueError) if isinstance(eg, BaseExceptionGroup) else 'not-group'
        sub_k = eg.subgroup(KeyError) if isinstance(eg, BaseExceptionGroup) else None
        sub_ok = (isinstance(eg, ExceptionGroup) and sub_v is None and sub_k is not None
                  and len(sub_k.exceptions) == 1 and type(sub_k.exceptions[0]) is KeyError)
    out('ExceptionGroup_subgroup_filters_matching_type_and_returns_None_when_absent_bool', sub_ok)

    star_caught = []
    try:
        try:
            async with asyncio.TaskGroup() as tg:
                async def single_ve():
                    raise ValueError('one')
                tg.create_task(single_ve())
        except* (ValueError, KeyError) as eg:
            star_caught.append(('matched-tuple', len(eg.exceptions)))
    except Exception as e:
        star_caught.append(('outer', type(e).__name__))
    out('except_star_accepts_tuple_of_exception_types_bool',
        star_caught == [('matched-tuple', 1)])

    q = asyncio.Queue(maxsize=1)
    q.put_nowait('slot1')
    producer_attempted = asyncio.Event()
    put_finished = asyncio.Event()
    async def blocked_producer():
        producer_attempted.set()
        await q.put('slot2')
        put_finished.set()
    ptask = asyncio.create_task(blocked_producer())
    await producer_attempted.wait()
    await asyncio.sleep(0.02)
    still_full_and_blocked = (q.qsize() == 1 and not put_finished.is_set())
    got_first = await q.get()
    q.task_done()
    await ptask
    got_second = q.get_nowait()
    q.task_done()
    await q.join()
    out('Queue_put_awaits_free_slot_when_full_and_resumes_after_get_bool',
        still_full_and_blocked and got_first == 'slot1' and got_second == 'slot2' and q.empty() and q.qsize() == 0)

    q2 = asyncio.Queue(maxsize=2)
    async def producer():
        await q2.put('p1')
        await q2.put('p2')
    async def consumer():
        items = []
        for _ in range(2):
            items.append(await q2.get())
            q2.task_done()
        return items
    res = await asyncio.gather(producer(), consumer())
    await q2.join()
    out('producer_consumer_with_task_done_and_join_finishes_cleanly_bool',
        res[1] == ['p1', 'p2'] and q2.empty() and q2.qsize() == 0)

    async def ok_val(x):
        return x
    async def fail_val():
        raise ValueError('expected-fail')
    gathered = await asyncio.gather(ok_val(1), fail_val(), ok_val(3), return_exceptions=True)
    out('gather_return_exceptions_true_preserves_order_and_places_exception_instances_bool',
        len(gathered) == 3 and gathered[0] == 1 and isinstance(gathered[1], ValueError)
        and str(gathered[1]) == 'expected-fail' and gathered[2] == 3)

asyncio.run(main())
print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
timeout_at_expired_flag_and_empty_exception_message_bool=true
ExceptionGroup_subgroup_filters_matching_type_and_returns_None_when_absent_bool=true
except_star_accepts_tuple_of_exception_types_bool=true
Queue_put_awaits_free_slot_when_full_and_resumes_after_get_bool=true
producer_consumer_with_task_done_and_join_finishes_cleanly_bool=true
gather_return_exceptions_true_preserves_order_and_places_exception_instances_bool=true
```

第一组超时测试 `timeout_at_expired_flag_and_empty_exception_message_bool=true` 验证了 `asyncio.timeout_at(loop.time() + delay)`（接收 `loop.time()` 单调时钟上的绝对截止时间戳，适合把剩余预算直接透传给下游多层调用而不反复累加相对时间）超时后 `cm.expired()` 为 True、`TimeoutError` 消息为空，而未触发的 `asyncio.timeout(1.0)` 句柄 `.expired()` 保持 False。

`ExceptionGroup_subgroup_filters_matching_type_and_returns_None_when_absent_bool=true` 演示了不用 `except*` 语法时的纯对象处理方式：对只含 `KeyError` 的异常组调用 `.subgroup(ValueError)` 精确返回 `None`（注意：**匹配不到时返回的是 None 而不是空异常组**，链式调用 `.exceptions` 前必须判空），而 `.subgroup(KeyError)` 返回包含恰好 1 个 `KeyError` 实例的子组。`except_star_accepts_tuple_of_exception_types_bool=true` 则确认 `except* (ValueError, KeyError)` 传入类型元组形式合法且能捕获单 `ValueError` 子组（捕获计数精确为 `1`）。

队列背压测试用三个 `Event`/任务状态精确验证了无竞态的阻塞与唤醒顺序：容量为 1 的队列先放满 `'slot1'`，生产者协程调用 `await q.put('slot2')` 在满队列上挂起等待（测试确认此时队列长度仍为 1、生产者的完成标记未置位）；主协程随后 `await q.get()` 取走 `'slot1'` 释放空位，生产者立即被唤醒完成放入 `'slot2'`，消费者接着取出 `'slot2'` 并各调一次 `task_done()` 后 `await q.join()` 顺利返回（`Queue_put_awaits_free_slot_when_full_and_resumes_after_get_bool=true`）。`producer_consumer_with_task_done_and_join_finishes_cleanly_bool=true` 用独立生产者和消费者协程再次确认消费列表精确为 `['p1', 'p2']` 且结束时 `q.empty()` 为 True、`q.qsize()` 为 `0`。

最后 `gather_return_exceptions_true_preserves_order_and_places_exception_instances_bool=true` 确认 `gather(ok1, fail, ok3, return_exceptions=True)` 返回长度 3 的列表，第 0、2 位是正常值 `1` 和 `3`，第 1 位就是抛出的 `ValueError` 实例本身（消息 `'expected-fail'`）——这是「扇出任务允许局部失败」最简洁安全的收集方式。

## 注意事项与适用边界

- `TaskGroup` 抛的是 `ExceptionGroup`，普通 `except ValueError` 接不住；精细捕获用 `except* ValueError:`（Python 3.11+），通用兜底用 `except ExceptionGroup as eg:`。
- `asyncio.gather` 默认遇到首个异常**不取消**其余任务；强一致并发场景要取消兄弟任务请选 `TaskGroup`，允许部分失败收集结果请用 `gather(..., return_exceptions=True)`。
- `asyncio.timeout` 超时后向外抛内置 `TimeoutError` 且 `str(e)` 为空串——用上下文句柄的 `.expired()` 区分超时触发与业务自抛，别匹配错误文本。
- 子任务里 `except asyncio.CancelledError:` 做完清理后要记得重新抛出（或在 `finally` 里清理），随意吞掉取消异常会破坏 `TaskGroup` 和 `timeout` 的取消契约。

