---
title: queue.SimpleQueue 接口约束与超时边界实测
slug: python-queue-simplequeue-api-constraints
summary: SimpleQueue 是独立无界 C 类型，无 join 方法，超时规则特殊。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-06'
publishedAt: '2026-09-06'
tags:
- python
- queue
- threading
---

本篇聚焦 Python 标准库 queue.SimpleQueue 这个用 C 加速的无界先进先出队列，逐条实测它与常见的 queue.Queue 在继承关系、构造参数、方法清单、超时校验和多线程停机方式上的接口约束差异。

很多人看到 queue.SimpleQueue 会以为它是 queue.Queue 的轻量子类，于是照搬 Queue 习惯：构造传 maxsize、用 isinstance 判类型、调 task_done 和 join 收尾，或用 q.mutex 加锁。实测 Python 3.13.10 下全部撞墙：它来自 C 模块 _queue，并非 Queue 子类，构造拒绝一切参数，这些属性也统统不存在。

它的 put 和 get 都带 block 与 timeout，但真实表现微妙：空队列带 timeout 的 get 会等待后抛 queue.Empty；get 传负 timeout 有货也抛 ValueError，put 传负 timeout 却因永不阻塞直接成功。block=False 与非零 timeout 同传时 timeout 会被忽略。弄清这些不对称，才能写好通用队列封装。

本篇还严格区分跨进程的 multiprocessing.queues.SimpleQueue 与线程版 queue.SimpleQueue，只比较类对象不实例化前者，并给出无 queue.join 的多线程方案：None 哨兵配 Thread.join 停机、计数器加 Event 做完成屏障，以及单哨兵投错位置为何让整批数据留队。

## 操作与核心参数

核心代码在纯内存中依次验证 SimpleQueue 的 C 模块归属、与 Queue 的非继承关系、精确签名文本以及缺失属性和构造拒绝参数抛出的异常类型。

随后演示基础 FIFO 出入队与双消费者加双哨兵线程停机流程，打印固定文本与布尔值，无外部文件依赖。

```python
import multiprocessing.queues as mpq
import queue
import threading

q = queue.SimpleQueue()
print('module_is_c_queue=' + str(queue.SimpleQueue.__module__ == '_queue'))
print('isinstance_queue=' + str(isinstance(q, queue.Queue)))
print('get_sig=' + str(queue.SimpleQueue.get.__text_signature__))
print('put_sig=' + str(queue.SimpleQueue.put.__text_signature__))
print('has_task_done_join=' + str(hasattr(q, 'task_done')) + '/' + str(hasattr(q, 'join')))
print('mp_same_class=' + str(mpq.SimpleQueue is queue.SimpleQueue))

for label, fn in [
    ('ctor_5', lambda: queue.SimpleQueue(5)),
    ('task_done', lambda: q.task_done()),
    ('empty_nowait', lambda: q.get_nowait()),
    ('empty_timeout', lambda: q.get(timeout=0.02)),
]:
    try:
        fn()
        print(label + '=NO_ERR')
    except Exception as e:
        print(label + '=' + type(e).__name__)

q.put('first')
q.put_nowait('second')
print('fifo_pop=' + str([q.get(), q.get_nowait()]))

wq = queue.SimpleQueue()
seen = []
stop = threading.Event()

def worker():
    while True:
        item = wq.get()
        if item is None:
            return
        seen.append(item)

ts = [threading.Thread(target=worker) for _ in range(2)]
for t in ts:
    t.start()
for i in range(10):
    wq.put(i)
for _ in ts:
    wq.put(None)
for t in ts:
    t.join(timeout=3.0)
print('workers_done_items=' + str(all(not t.is_alive() for t in ts) and sorted(seen) == list(range(10))))
print('queue_still_empty=' + str(wq.empty()))
```

| 实测约束与常见误区 | 作用与默认行为 | 实测约束与常见误区 |
|---|---|---|
| put(item, block=True, timeout=None) 方法 | 将 item 放入队尾，成功返回 None，支持位置或关键字传 block 与 timeout | 队列无界故入队永不阻塞，传负数 timeout 也不报错，返回的不是当前队列长度 |
| get(block=True, timeout=None) 取数方法 | 从队头取出一个元素，默认阻塞直到有数据可用，返回取出的对象本身 | 空队列超时或立即模式抛 queue.Empty；负数 timeout 在空或非空队列都抛 ValueError |
| get 与 put 的 self 仅限位置参数 | __text_signature__ 中 self 后紧跟斜杠，表明实例参数只能位置传递 | 用 q.get(self=q) 或 q.put(x, self=q) 会抛 TypeError，item 参数却可关键字传 |
| block=False 非阻塞模式优先级 | 显式传 block=False 时按立即非阻塞语义处理，有货即取无货抛 Empty | 实测同传 timeout=5 也会被忽略，不会真的等待 5 秒，行为与 get_nowait 一致 |
| qsize 与 empty 状态查询方法 | qsize 返回 int 类型近似长度，empty 返回 bool 类型空状态标记 | 多线程并发消费时查询结果可能瞬间过期，不能拿 qsize 精确值做流程控制依据 |
| 无 maxsize 与无 mutex 属性约束 | 无容量上限参数或属性，也没有保护内部状态的条件锁公开属性 | Queue(maxsize=5) 与外部拿 q.mutex 锁的写法均不可用，构造传 5 直接 TypeError |
| 缺失 task_done 与 join 方法清单 | 不提供任务完成计数、等待全部完成、内部条件变量与未完成计数属性 | 调用 q.task_done() 或 q.join() 抛 AttributeError；等待线程退出要用 Thread.join |

## 线程池消费者无 join 时的安全停机改造

设想你在改造一段数据同步脚本的线程内任务派发部分。原代码使用 queue.Queue，收尾时依赖 put 任务后逐个 task_done、最后主线程调用队列的 join 等待所有任务做完再退出。为了降低锁开销和队列管理复杂度，有人把队列换成了 queue.SimpleQueue，结果第一次运行就在收尾阶段抛出 AttributeError 说没有 join 属性；改回普通写法后，又发现消费线程不知道什么时候该退出，脚本主线程结束了后台非守护线程还卡在那里不退。

在 SimpleQueue 接口约束下，正确的改造方案是「哨兵停机加 Thread.join」而不是寻找队列级 join。假设启动 3 个消费者线程，每个线程循环调用 q.get() 阻塞取任务，只有拿到约定的哨兵值（例如不会出现在业务数据里的 None）才 return 退出，否则处理业务并把结果在锁保护下追加到结果列表。主线程先按顺序 put 完全部 60 个业务整数，然后额外再 put 恰好 3 个 None 哨兵——每个消费者一个，一个都不能少。接着主线程对每个线程对象调用 Thread.join(timeout=3.0)，这里的 join 属于 threading.Thread 而不是队列，作用是等线程函数执行完毕。

验收结果时有两个关键纪律。第一，断言所有线程的 is_alive() 都为 False、最终 q.empty() 为 True，并用排序后的列表与预期范围比较或核对多重集合，只验证每个业务项恰好被消费一次、零丢失零重复，绝不断言多线程之间谁先抢到哪个元素的交错顺序。第二，明确哨兵只会停掉恰好取到它的那个线程，SimpleQueue 不会自动排空也不会自动通知其余线程：如果把 1 个 None 放在 20 个业务数据前面投进去，唯一的 worker 会立刻吃掉 None 退出，20 个业务项原封不动留在队列里。反过来若代码确实需要「全部任务处理完毕就继续往下走」的屏障语义，就用锁保护共享计数并在达到总数时 set 一个 threading.Event，主线程 wait 这个事件，然后再发哨兵停线程，整套流程实测干净可重复。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import inspect
import multiprocessing.queues as mpq
import queue
import time


def safe_run(fn):
    try:
        return bool(fn())
    except Exception:
        return False


def check_module_and_name():
    q = queue.SimpleQueue()
    return (
        queue.SimpleQueue.__module__ == '_queue'
        and queue.SimpleQueue.__name__ == 'SimpleQueue'
        and type(q) is queue.SimpleQueue
    )


def check_not_subclass_of_queue():
    q = queue.SimpleQueue()
    return not issubclass(queue.SimpleQueue, queue.Queue) and not isinstance(q, queue.Queue)


def check_text_signatures():
    gsig = queue.SimpleQueue.get.__text_signature__
    psig = queue.SimpleQueue.put.__text_signature__
    return (
        gsig == '($self, /, block=True, timeout=None)'
        and psig == '($self, /, item, block=True, timeout=None)'
        and str(inspect.signature(queue.SimpleQueue.get)) == '(self, /, block=True, timeout=None)'
        and str(inspect.signature(queue.SimpleQueue.put)) == '(self, /, item, block=True, timeout=None)'
    )


def check_core_methods_present():
    q = queue.SimpleQueue()
    names = ('put', 'put_nowait', 'get', 'get_nowait', 'qsize', 'empty')
    return all(callable(getattr(q, m, None)) for m in names)


def check_queue_features_absent():
    q = queue.SimpleQueue()
    names = (
        'task_done', 'join', 'mutex', 'not_empty', 'not_full',
        'all_tasks_done', 'unfinished_tasks', 'maxsize',
    )
    return all(not hasattr(q, m) for m in names)


def check_missing_methods_attributeerror():
    q = queue.SimpleQueue()
    errs = []
    for name, fn in (('task_done', lambda: q.task_done()), ('join', lambda: q.join())):
        try:
            fn()
            errs.append('NO_ERR')
        except Exception as e:
            errs.append((type(e).__name__, '_queue.SimpleQueue' in str(e) and name in str(e)))
    return errs == [('AttributeError', True), ('AttributeError', True)]


def check_ctor_rejects_capacity():
    msgs = []
    for call in (lambda: queue.SimpleQueue(5), lambda: queue.SimpleQueue(maxsize=5)):
        try:
            call()
            msgs.append('NO_ERR')
        except Exception as e:
            msgs.append((type(e).__name__, str(e)))
    return msgs == [
        ('TypeError', 'SimpleQueue() takes no positional arguments'),
        ('TypeError', 'SimpleQueue() takes no keyword arguments'),
    ]


def check_empty_get_variants():
    q = queue.SimpleQueue()
    for call in (lambda: q.get_nowait(), lambda: q.get(block=False)):
        try:
            call()
            return False
        except Exception as e:
            if not (type(e) is queue.Empty and isinstance(e, queue.Empty) and str(e) == ''):
                return False
    t0 = time.monotonic()
    try:
        q.get(timeout=0.02)
        return False
    except Exception as e:
        dt = time.monotonic() - t0
        return type(e) is queue.Empty and str(e) == '' and 0.015 <= dt < 5.0


def check_fifo_and_return_values():
    q = queue.SimpleQueue()
    r1 = q.put(10)
    r2 = q.put_nowait(20)
    r3 = q.put('third', False)
    size_mid = q.qsize()
    empty_mid = q.empty()
    vals = [q.get(), q.get(False), q.get_nowait()]
    return (
        r1 is None and r2 is None and r3 is None
        and type(size_mid) is int and size_mid == 3 and empty_mid is False and type(empty_mid) is bool
        and vals == [10, 20, 'third']
        and q.qsize() == 0 and q.empty() is True
    )


def check_mp_simplequeue_distinct():
    return (
        mpq.SimpleQueue is not queue.SimpleQueue
        and mpq.SimpleQueue.__module__ == 'multiprocessing.queues'
        and mpq.SimpleQueue.__name__ == 'SimpleQueue'
    )


results = [
    ('c_module_and_class_name', safe_run(check_module_and_name)),
    ('not_queue_subclass_or_isinstance', safe_run(check_not_subclass_of_queue)),
    ('exact_get_put_text_signatures', safe_run(check_text_signatures)),
    ('six_core_methods_present', safe_run(check_core_methods_present)),
    ('queue_tracking_attrs_absent', safe_run(check_queue_features_absent)),
    ('missing_methods_attributeerror', safe_run(check_missing_methods_attributeerror)),
    ('ctor_rejects_capacity_args', safe_run(check_ctor_rejects_capacity)),
    ('empty_get_variants_queue_empty', safe_run(check_empty_get_variants)),
    ('fifo_none_return_qsize_types', safe_run(check_fifo_and_return_values)),
    ('mp_simplequeue_distinct_class', safe_run(check_mp_simplequeue_distinct)),
]

assert len(results) == 10 and all(v is True for _, v in results), results
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
c_module_and_class_name=true
not_queue_subclass_or_isinstance=true
exact_get_put_text_signatures=true
six_core_methods_present=true
queue_tracking_attrs_absent=true
missing_methods_attributeerror=true
ctor_rejects_capacity_args=true
empty_get_variants_queue_empty=true
fifo_none_return_qsize_types=true
mp_simplequeue_distinct_class=true
```

![queue.SimpleQueue 接口约束与超时边界实测 终端实测输出截图](/images/python-queue-simplequeue-api-constraints-output.png)

basic 前三行先钉死了 SimpleQueue 的类型血统，这也是一切接口差异的根源。`c_module_and_class_name=true` 确认 queue.SimpleQueue.__module__ 精确等于字符串 _queue（带下划线前缀的底层 C 扩展模块），而 __name__ 是 SimpleQueue，实例的精确类型就是 queue.SimpleQueue 本身。它并不是用纯 Python 在 queue.py 里写出来的类，只是对外暴露到了 queue 模块命名空间下。`not_queue_subclass_or_isinstance=true` 紧接着验证了继承与实例判断：issubclass(queue.SimpleQueue, queue.Queue) 为 False，用 SimpleQueue 实例做 isinstance(q, queue.Queue) 同样为 False。这就打破了很多人的直觉——它的方法名有一半和 Queue 重叠，但面向对象继承关系上它与 Queue 平起平坐、互不继承。因此任何用 isinstance(q, queue.Queue) 做分支分发的通用函数，都会把 SimpleQueue 误判成非队列对象而拒收。`mp_simplequeue_distinct_class=true` 则把另一个容易混淆的同名类划清了界限：multiprocessing.queues.SimpleQueue 与 queue.SimpleQueue 是两个完全不同的类（is not 为真），前者的 __module__ 精确为 multiprocessing.queues。遵守边界要求，脚本里只比较了两个类对象的关系，完全没有实例化 multiprocessing 版本队列——后者基于跨进程管道和锁，用于多进程通信；而我们讨论的 queue.SimpleQueue 只面向同一进程内的线程同步。

第 2 到第 5 项从方法签名到属性清单给出了完整的接口地图。`exact_get_put_text_signatures=true` 逐字核对了 C 函数暴露的 __text_signature__：get 是 ($self, /, block=True, timeout=None)，put 是 ($self, /, item, block=True, timeout=None)，并且用 inspect.signature 渲染出的文本与预期完全一致。斜杠 / 表示斜杠前面的 self 只能位置传参，而斜杠后面的 block=True 与 timeout=None 都既有默认值又支持位置或关键字传参。`six_core_methods_present=true` 确认对外可用的核心方法就是 put、put_nowait、get、get_nowait、qsize、empty 这六个，且都是可调用方法。`queue_tracking_attrs_absent=true` 把缺失面查得很彻底：task_done、join、mutex、not_empty、not_full、all_tasks_done、unfinished_tasks 这七个 Queue 上常见的协作或内部同步属性全部不存在，连很多人以为只读的 maxsize 属性在 SimpleQueue 实例上也同样 hasattr 为 False。这解释了为什么你不能写 with q.mutex 来做「先判断 empty 再取数」的外部原子化组合——锁对象根本不外露，SimpleQueue 把内部互斥完全封装在 C 实现里，只向外提供单次调用的线程安全操作。

第 6、7 两项验证了对缺失接口和构造参数的报错行为，错误信息非常具体。`missing_methods_attributeerror=true` 里分别尝试调用 q.task_done() 和 q.join()，两者抛出的异常类型精确为 AttributeError，错误消息里同时包含类型名 _queue.SimpleQueue 以及缺失属性名本身（task_done 或 join）。注意这类 AttributeError 在 Python 求值属性那一刻就抛出了，根本还没进入函数调用阶段，所以从用 Queue 迁移代码时一旦发现任务收尾阶段炸 AttributeError，第一反应就该检查是不是把 SimpleQueue 当成了带任务计数的 Queue。`ctor_rejects_capacity_args=true` 实测了两种给构造函数传容量的常见写法：queue.SimpleQueue(5) 抛出 TypeError，消息精确为 SimpleQueue() takes no positional arguments；queue.SimpleQueue(maxsize=5) 同样抛出 TypeError，消息精确为 SimpleQueue() takes no keyword arguments。因为 C 类型构造器本身不接受任何容量参数，所以连 maxsize=0 表示无界这种 Queue 的惯例也不能传——想要无界就直接写 queue.SimpleQueue() 空括号。真有背压需求（生产者太快时需要限制队列长度让生产者阻塞等待），应该去用 queue.Queue(maxsize=N)，而不是选 SimpleQueue 后试图变相加容量上限。

最后两项回到日常最频繁的基本操作：空队列取数与先进先出语义。`empty_get_variants_queue_empty=true` 在空队列上依次测试了三种取数姿势：get_nowait()、get(block=False) 以及带超时等待的 get(timeout=0.02)，结果三者抛出的都是精确的 queue.Empty 类型（type(e) 就是 queue.Empty，isinstance(e, queue.Empty) 也为 True），而且异常字符串 str(e) 是空字符串。带 timeout 的那一次用单调时钟计时确认确实发生了真实等待（耗时落在合理区间内而非立刻跳过），证明 SimpleQueue 并非不支持 timeout 参数，而是超时后仍然遵循空队列抛 Empty 的统一契约，不会因为传了 timeout 就改抛 TimeoutError 或 socket 超时异常。`fifo_none_return_qsize_types=true` 验证了写入返回值与顺序：连续执行 put(10)、put_nowait(20) 以及位置传 block 为 False 的 put('third', False)，三次返回值全部是 None，没有任何一次返回 True 或新长度；此时 qsize() 精确为整数 3（type 是 int）且 empty() 精确为布尔 False（type 是 bool）；随后用无参 get()、位置参数 get(False) 和 get_nowait() 依次取出 10、20 与字符串 third，严格先进先出且位置参数 block 生效；全部取完后 qsize() 回到 0、empty() 回到 True。队列里存的是任意 Python 对象引用，整数和字符串混放没有任何类型限制。

## 常见报错与排查对照

下表对照 SimpleQueue 在使用与迁移过程中最常见的七类报错和反常现象，逐条给出真实触发原因与可直接落地的处理办法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| AttributeError: 没有 task_done 或 join | SimpleQueue 不维护未完成任务计数，也不提供等待完成的条件变量 | 改用哨兵通知消费线程退出并用 Thread.join 等线程结束，或用计数器加 Event 做完成屏障 |
| TypeError: takes no positional arguments | 构造 SimpleQueue 时传入了数字容量参数或 maxsize 关键字 | 无界队列直接无参构造；需要容量背压请改用 queue.Queue(maxsize=N) |
| isinstance 检查队列类型漏掉 SimpleQueue | SimpleQueue 是 _queue 模块独立 C 类型，不继承 queue.Queue | 鸭子类型判断改为检查是否有可调用的 get 与 put 方法，不要绑死继承关系 |
| 空队列 get 带 timeout 后抛 queue.Empty | SimpleQueue 超时取数遵循统一空队列语义抛 Empty 而非专用 TimeoutError | 捕获 queue.Empty 处理空轮询；不要写成只捕获 TimeoutError |
| get 传负数 timeout 报 ValueError 而 put 不报 | get 校验 timeout 非负，无界 put 因永不阻塞直接跳过 timeout 校验 | 不要给 SimpleQueue 传负 timeout 来模拟非阻塞；非阻塞统一传 block=False 或 get_nowait |
| 只投一个 None 哨兵后任务大批剩余 | 哨兵只终止恰好消费到它的单个线程，SimpleQueue 不会自动排空队列 | N 个消费线程配 N 个哨兵，并在所有业务数据入队完毕后再投哨兵 |
| TypeError: cannot pickle SimpleQueue 对象 | _queue.SimpleQueue 的 C 级内部锁与状态不支持 pickle 序列化 | 不要直接 pickle 队列本身；跨进程传递请用 multiprocessing 队列或只传纯数据项 |

## 超时校验不对称、哨兵边界与手动完成屏障

进阶脚本深入多线程协作与超时边界：验证三线程六十项零丢失消费、阻塞唤醒、负 timeout 在 get 与 put 上的不对称校验，以及空值参数和序列化约束。

随后对比哨兵位置对消费完整性的影响，并演示用计数器加 Event 手动替代 task_done 与队列 join 的完整收尾模式。

```python
import pickle
import queue
import threading
import time


def safe_run(fn):
    try:
        return bool(fn())
    except Exception:
        return False


def check_sentinel_three_workers():
    q = queue.SimpleQueue()
    out = []
    lock = threading.Lock()

    def worker():
        while True:
            item = q.get()
            if item is None:
                return
            with lock:
                out.append(item)

    threads = [threading.Thread(target=worker) for _ in range(3)]
    for t in threads:
        t.start()
    for i in range(60):
        q.put(i)
    for _ in range(3):
        q.put(None)
    for t in threads:
        t.join(timeout=3.0)
    return (
        all(not t.is_alive() for t in threads)
        and sorted(out) == list(range(60))
        and len(out) == 60
        and q.empty() is True
    )


def check_blocking_get_waits_for_put():
    q = queue.SimpleQueue()
    started = threading.Event()
    got = []

    def worker():
        started.set()
        got.append(q.get())

    t = threading.Thread(target=worker)
    t.start()
    started.wait(2.0)
    time.sleep(0.05)
    still_waiting = t.is_alive()
    q.put('wake')
    t.join(timeout=3.0)
    return still_waiting and not t.is_alive() and got == ['wake']


def check_timeout_get_and_negative_timeout():
    q = queue.SimpleQueue()
    t0 = time.monotonic()
    empty_err = False
    try:
        q.get(block=True, timeout=0.08)
    except queue.Empty as e:
        dt = time.monotonic() - t0
        empty_err = type(e) is queue.Empty and 0.05 <= dt < 5.0
    neg_errs = []
    for fill in (False, True):
        if fill:
            q.put('item')
        try:
            q.get(timeout=-1)
            neg_errs.append('NO_ERR')
        except Exception as e:
            neg_errs.append((type(e).__name__, str(e) == "'timeout' must be a non-negative number"))
        if fill:
            q.get_nowait()
    return empty_err and neg_errs == [
        ('ValueError', True), ('ValueError', True),
    ]


def check_put_timeout_never_validated():
    q = queue.SimpleQueue()
    r1 = q.put('a', timeout=-1)
    r2 = q.put('b', block=False, timeout=-1)
    r3 = q.put('c', block=True, timeout=0.05)
    return (
        r1 is None and r2 is None and r3 is None and q.qsize() == 3
        and [q.get_nowait() for _ in range(3)] == ['a', 'b', 'c']
    )


def check_self_positional_only():
    q = queue.SimpleQueue()
    errs = []
    for call in (lambda: q.get(self=q), lambda: q.put('x', self=q)):
        try:
            call()
            errs.append('NO_ERR')
        except Exception as e:
            errs.append((type(e).__name__, "unexpected keyword argument 'self'" in str(e)))
    rp = q.put(item='kw_ok')
    got = q.get()
    return errs == [('TypeError', True), ('TypeError', True)] and rp is None and got == 'kw_ok'


def check_no_mutex_and_unpicklable():
    q = queue.SimpleQueue()
    attr_missing = False
    try:
        _ = q.mutex
    except AttributeError:
        attr_missing = True
    try:
        pickle.dumps(q)
        pickle_ok = False
    except Exception as e:
        pickle_ok = type(e) is TypeError and 'cannot pickle' in str(e) and '_queue.SimpleQueue' in str(e)
    return attr_missing and not hasattr(q, 'mutex') and pickle_ok


def check_duck_typing_vs_isinstance():
    def consume_one(q):
        if not (hasattr(q, 'get') and hasattr(q, 'put')):
            return 'NO_API'
        q.put('payload')
        return q.get_nowait()

    sq = queue.SimpleQueue()
    bq = queue.Queue(maxsize=2)
    return (
        consume_one(sq) == 'payload' and consume_one(bq) == 'payload'
        and (isinstance(sq, queue.Queue) is False)
        and (isinstance(bq, queue.Queue) is True)
        and (hasattr(sq, 'maxsize') is False) and bq.maxsize == 2
    )


def check_single_sentinel_no_auto_drain():
    q = queue.SimpleQueue()

    def worker():
        while True:
            item = q.get()
            if item is None:
                return
            raise RuntimeError('unexpected item consumed')

    q.put(None)
    for i in range(20):
        q.put(i)
    t = threading.Thread(target=worker)
    t.start()
    t.join(timeout=3.0)
    drained = [q.get_nowait() for _ in range(20)]
    return (
        not t.is_alive() and q.qsize() == 0 and drained == list(range(20))
    )


def check_block_false_ignores_timeout():
    q = queue.SimpleQueue()
    t0 = time.monotonic()
    r1 = False
    try:
        q.get(block=False, timeout=5)
    except queue.Empty:
        r1 = (time.monotonic() - t0) < 1.0
    t1 = time.monotonic()
    r2 = False
    try:
        q.get(timeout=0)
    except queue.Empty:
        r2 = (time.monotonic() - t1) < 1.0
    q.put('x')
    r3 = q.get(block=False, timeout=5) == 'x'
    return r1 and r2 and r3 and q.empty()


def check_manual_completion_counter():
    q = queue.SimpleQueue()
    out = []
    lock = threading.Lock()
    all_done = threading.Event()

    def worker():
        while True:
            item = q.get()
            if item is None:
                return
            with lock:
                out.append(item)
                if len(out) == 30:
                    all_done.set()

    threads = [threading.Thread(target=worker) for _ in range(2)]
    for t in threads:
        t.start()
    for i in range(30):
        q.put(i)
    fired = all_done.wait(timeout=3.0)
    snapshot_ok = sorted(out) == list(range(30))
    for _ in range(2):
        q.put(None)
    for t in threads:
        t.join(timeout=3.0)
    return fired and snapshot_ok and all(not t.is_alive() for t in threads) and q.empty()


results = [
    ('sentinel_3_workers_exact_60_items', safe_run(check_sentinel_three_workers)),
    ('blocking_get_waits_until_put', safe_run(check_blocking_get_waits_for_put)),
    ('get_timeout_waits_and_neg_valueerror', safe_run(check_timeout_get_and_negative_timeout)),
    ('put_negative_timeout_accepted', safe_run(check_put_timeout_never_validated)),
    ('self_pos_only_item_keyword_ok', safe_run(check_self_positional_only)),
    ('no_mutex_and_unpicklable_typeerror', safe_run(check_no_mutex_and_unpicklable)),
    ('duck_typing_vs_queue_isinstance', safe_run(check_duck_typing_vs_isinstance)),
    ('one_sentinel_leaves_20_queued', safe_run(check_single_sentinel_no_auto_drain)),
    ('block_false_ignores_timeout_value', safe_run(check_block_false_ignores_timeout)),
    ('manual_counter_replaces_join', safe_run(check_manual_completion_counter)),
]

assert len(results) == 10 and all(v is True for _, v in results), results
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
sentinel_3_workers_exact_60_items=true
blocking_get_waits_until_put=true
get_timeout_waits_and_neg_valueerror=true
put_negative_timeout_accepted=true
self_pos_only_item_keyword_ok=true
no_mutex_and_unpicklable_typeerror=true
duck_typing_vs_queue_isinstance=true
one_sentinel_leaves_20_queued=true
block_false_ignores_timeout_value=true
manual_counter_replaces_join=true
```

进阶前两组检查展示了多线程安全消费的骨架与阻塞 get 的真实等待行为。`sentinel_3_workers_exact_60_items=true` 启动了 3 个 worker 线程从同一个 SimpleQueue 执行无 timeout 参数的 q.get()，主线程投入 range(60) 共 60 个整数后再投入 3 个 None 哨兵，随后对每个线程调用 Thread.join(timeout=3.0)。验证条件同时满足：所有线程的 is_alive() 都是 False（没有线程卡死未退出）、共享结果列表在锁保护下收集后排序与 list(range(60)) 完全相等、元素总数精确为 60（每个元素恰好被消费一次，零丢失零重复）、队列最终 empty() 为 True。这里特意只比较排序后的多重集合而不比较完成先后次序，因为 3 个线程并发抢占时谁拿到 0 号、谁拿到 59 号完全取决于操作系统调度，不可作为稳定断言。`blocking_get_waits_until_put=true` 则从正面证明了无参 get() 确实会阻塞：worker 在调用 q.get() 前先 set 一个 started 事件，主线程等到 started 后再等 0.05 秒确认 worker 仍然处于存活等待状态（没有因为空队列直接报错退出），随后主线程 q.put('wake') 立刻把 worker 唤醒并让它取到精确字符串 wake 后正常结束。这也反衬出为什么要用哨兵停机：既然默认 get() 会无限期等待空队列，就必须主动给每个阻塞中的消费者投递退出信号。

中间三项把 timeout 参数最容易写错的三种组合彻底测透，结论每个都有真实异常文本支撑。`get_timeout_waits_and_neg_valueerror=true` 包含两部分：空队列调用 q.get(block=True, timeout=0.08) 确实阻塞等待了一段合理时间后抛 queue.Empty；而给 q.get(timeout=-1) 传负 timeout 时，无论在空队列还是预先放入一个元素的非空队列上，都抛出 ValueError 且消息精确为单引号包裹的 'timeout' must be a non-negative number。也就是说 get 的负数超时校验是无条件的参数合法性检查，跟队列里有没有货无关，绝不能拿负 timeout 去赌非空立即返回。`put_negative_timeout_accepted=true` 却展示了完全相反的另一面：q.put('a', timeout=-1)、q.put('b', block=False, timeout=-1) 以及 q.put('c', block=True, timeout=0.05) 三次调用全部正常返回 None，随后按 FIFO 顺序取出的依次是 a、b、c。原因在于 SimpleQueue 无界，put 永远不会因为队满进入阻塞等待分支，负 timeout 校验代码只在阻塞等待路径上才有意义，于是 put 侧直接放行了。`block_false_ignores_timeout_value=true` 补全了最后一块拼图：空队列调用 q.get(block=False, timeout=5) 在极短时间内（远小于 1 秒）直接抛 queue.Empty，完全忽略你给的 5 秒超时；q.get(timeout=0) 同样立即按非阻塞语义抛 Empty；队列里放了字符串 x 后 q.get(block=False, timeout=5) 立即取出 x。牢记优先级：block=False 一票否决任何 timeout。

第 5 到第 7 项聚焦 Python 方法绑定细节与通用容器兼容写法。`self_pos_only_item_keyword_ok=true` 直接验证了 __text_signature__ 里斜杠的含义：q.get(self=q) 与 q.put('x', self=q) 都抛出 TypeError，消息里明确包含 unexpected keyword argument 和 self，因为 self 在斜杠左边仅限位置传递；而斜杠右边的参数名可以放关键字，q.put(item='kw_ok') 正常返回 None，随后 q.get() 精确取出 kw_ok。把形参关键字调用写错在 C 加速内建函数上比在纯 Python 函数上更常见，因为 C 函数的参数解析器严格按 text signature 执行。`no_mutex_and_unpicklable_typeerror=true` 确认直接访问 q.mutex 就抛 AttributeError，没有锁对象可供外部原子复合操作；同时 pickle.dumps(q) 抛出 TypeError，消息同时包含 cannot pickle 与 _queue.SimpleQueue，说明队列实例本身不能被 pickle 序列化，想把队列塞进文件或跨进程序列化传输都行不通。`duck_typing_vs_queue_isinstance=true` 给出了代码封装建议：一个消费辅助函数只用 hasattr(q, 'get') and hasattr(q, 'put') 检查鸭子类型接口，就能同时处理 SimpleQueue 和 queue.Queue(maxsize=2)，put 进 payload 再 get_nowait 取出都得到预期字符串；而 isinstance 对 SimpleQueue 是 False、对 Queue 实例是 True，且 sq 没有 maxsize 属性而 bq.maxsize 精确为 2。通用组件优先面向方法协议编程，别在类型判断里把 SimpleQueue 卡死。

最后两项把「怎么停」和「怎么知道活干完了」拆开讲清楚，这也是 SimpleQueue 工程落地最重要的两段代码。`one_sentinel_leaves_20_queued=true` 故意把 1 个 None 放在最前面、随后放入 0 到 19 共 20 个整数，只启动 1 个循环消费到 None 就退出的 worker：由于严格 FIFO，worker 第一次 get 就拿走了 None 并立刻 return，线程在 join 后已停止，而主线程随后用 get_nowait 依次取出了整整 20 个元素并精确等于 0 到 19 的完整序列，证明那 20 个任务根本没被 worker 碰过，原样留在队列里。由此得出两条铁律：哨兵个数必须等于你想停掉的消费者个数（3 个 worker 就要 3 个哨兵），否则多余的 worker 永远阻塞在 get 上；哨兵必须排在所有业务数据之后投入，否则排在哨兵后面的数据不会被这个消费者处理，而其它已经拿到哨兵提前退出的消费者同样看不到它们。`manual_counter_replaces_join=true` 演示了如何在没有 task_done 和队列 join 的前提下安全等待「全部任务处理完」：启动 2 个 worker 消费 30 个整数，每次处理完一项就在互斥锁保护下追加到结果列表并检查列表长度，一旦长度达到预期总数 30 就立刻 set 一个 threading.Event。主线程用 all_done.wait(timeout=3.0) 等待这个完成屏障，返回值精确为 True（在超时前触发了屏障），此刻结果排序后与 0 到 29 完全一致；然后主线程再补投 2 个 None 哨兵并对两个线程分别 Thread.join(timeout=3.0)，所有线程干净退出且队列最终为空。注意这套模式里 Event 等的是业务处理完成计数，而线程退出靠的是后面补投的哨兵，两件事职责分开才不会出现「任务做完了线程却退不掉」的尴尬。

## 注意事项与适用边界

- SimpleQueue 无界且不接受任何构造参数，上游生产速度长期高于消费速度时内存会持续增长；需要背压请用 queue.Queue(maxsize=N) 而非 SimpleQueue。
- get 的负 timeout 在空队列和非空队列都会抛 ValueError，put 负 timeout 却因不阻塞而入队成功，写通用封装时统一参数前先自行做范围校验。
- 多线程下 qsize() 与 empty() 只是瞬时快照，不能据此判断另一个线程是否已取走任务或做跨多次调用的原子判断；队列本身也不支持 pickle 序列化。
- 停机哨兵必须放在全部业务数据之后且数量与消费线程数一致，主线程等待线程结束用的是 Thread.join 而不是不存在的队列 join。

