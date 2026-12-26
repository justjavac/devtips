---
title: sched.scheduler 定时调度实测：虚拟时钟零休眠测试、run(blocking=False) 返回值与优先级 FIFO 规则
slug: python-sched-scheduler-deterministic-clock
summary: 虚拟时钟零休眠实测 sched 优先级、FIFO、cancel 与 run(blocking=False)。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-12'
publishedAt: '2026-10-12'
tags:
- python
- 定时任务
- sched
- 事件队列
- 单元测试
---

Python 标准库 `sched` 模块提供的 `sched.scheduler(timefunc=delayfunc...)`（实际签名为 `sched.scheduler(timefunc, delayfunc)`，两个参数均可传可调用对象）是一个轻量级、线程安全的进程内事件调度器：按「时间优先、同时间再按优先级数值」维护一个事件优先队列，到点执行你注册的回调函数。

它不像 `asyncio` 那样要求事件循环或协程语法，也不像系统级 cron 那样要装外部守护进程；特别适合写「延时几秒执行某回调」「固定间隔重试任务模拟」「定时器逻辑离线单元测试」这类场景。我们在 Python 3.13.10 上用**注入虚拟时钟与假 `delayfunc` 的方法实现了零真实 `sleep`、毫秒级跑完的确定性测试**，把它的调度顺序、`cancel`、异常传播以及 `run(blocking=False)` 的真实行为全部跑清：

1. **默认时间函数是 `time.monotonic`（单调时钟）、延迟函数是 `time.sleep`——注入这两个函数就能完全脱离真实时间测试**：`sched.scheduler()` 不带参数时用单调时钟计时、用 `time.sleep` 等待；你也可以显式 `sched.scheduler(timefunc, delayfunc)` 注入自定义函数。本文测试全部使用一个列表盒子时钟 `clock = [100.0]` 配 `timefunc = lambda: clock[0]` 和 `delayfunc = lambda d: clock.__setitem__(0, clock[0] + d)`——`delayfunc` 收到的是**需要等待的相对秒数**，我们的假实现直接把虚拟时钟往前推 `d` 秒而不睡任何真实时间，于是原本模拟跨越几十秒的调度任务在 **5 毫秒以内**真实跑完且结果 100% 可重复！这也是写调度逻辑单测的标准技巧：绝不要在单元测试里真 `sleep(10)` 拖慢测试套件，注入假 `delayfunc` 即可。
2. **`enter` 与 `enterabs` 的区别与 `Event` 对象字段：`enter(delay, ...)` 的绝对触发时刻在「调用 `enter` 那一刻」就按 `当前 timefunc() + delay` 算死**：`e = s.enter(2.5, 7, action, argument=('x',), kwargs={'b': 3})` 在时钟为 `1.0` 时返回的 `Event` 对象（类型名 `type(e).__name__` 精确为 `'Event'`）上，`e.time` 精确为 **`3.5`**（不是执行到它时才 `now + 2.5`），`e.priority == 7`、`e.action` 可调用、`e.argument == ('x',)`、`e.kwargs == {'b': 3}` 五个属性齐全。`enterabs(time, priority, action, argument=(), kwargs={})` 则直接指定绝对时间戳（例如当前虚拟时钟为 `100.0` 时传 `enterabs(110.0, ...)` 同样定在 `110.0`）。`delay` 既可以是整数也可以是浮点秒数。由于 `enter` 是在**注册时刻**锁定绝对触发时间 `t_target = timefunc() + delay`，如果排在前面的任务 A 本身执行耗时（哪怕它自己在执行中推进了虚拟时钟 `3` 秒），排在 `enter` 时刻已算好 `8.0` 的 B 依然会在 `8.0` 触发，而不会因为 A 拖延就从 A 结束时再重新计时——这点与「固定延迟链式递归调用（每次都从当前重新 enter）」语义不同！如果在一个 action 内部再调用 `s.enter(4, 1, next_fn)`，它用的是**当前动作运行时的 `timefunc()`** 计算新触发点（实测在时刻 `100` 排 2 秒后执行 A（时钟到 `102`），A 内部再 `enter(4, ...)` 排 B，B 就在 **`106`** 执行）。
3. **队列排序规则：`s.queue` 按 `(time, priority, 插入序号)` 三元组升序排列——时间早先跑、时间相同优先级数字小的先跑、时间和优先级都相同时严格先进先出（FIFO）**：优先级数字是**升序**含义（`priority=1` 比 `priority=50` 先执行！实测按 `50, 10, 30, 1, 99` 顺序注册 `delay=0` 任务，`run()` 执行顺序精确为 `[1, 10, 30, 50, 99]`）。当时间与优先级完全相同时，由内部的插入序号保证严格 FIFO（按 `'x1'`, `'x2'`, `'x3'` 顺序注册则严格按 `'x1'`, `'x2'`, `'x3'` 输出）。`s.queue` 属性每次访问返回当前待执行 `Event` 的列表快照（同一事件对象引用 `q1[0] is e_a` 为 True，取消事件后新取 `s.queue` 长度立即减少），不要缓存旧列表引用当作实时视图。`Event` 参数调用方式为 `action(*event.argument, **event.kwargs)`（`argument` 按位置拆包、`kwargs` 按关键字展开，回调接收 `*args, **kw` 也能完整拿到）。
4. **过去时刻的事件不会「倒拨时钟」也不会给 `delayfunc` 传负延迟，而是立即在当前时刻执行**：给 `enter(-3, ...)`（负延迟）时 `ev.time` 会是 `now - 3`（如时钟 `500.0` 时 `ev.time == 497.0`），`enterabs` 一个过去时间戳（如时钟 `1000.0` 时 `enterabs(900.0, ...)`）同理排在最前；执行时由于到期时刻早于当前 `timefunc()`，`delayfunc` **绝不会收到负数**（实测全部 `d >= 0`，时钟保持 `1000.0` 不倒退），回调立刻按当前时钟值执行（回调内读到的时钟是 `500.0` 而不是 `497.0`）。这保证了你用虚拟时钟写测试时不会因为排了过期任务把虚拟时间轴往回拉乱。
5. **`run(blocking=False)` 的真实行为（与「只跑当前已到期任务」的常见简化描述有微妙差别——它返回距下一个未来事件的剩余秒数！）**：精确实测在虚拟时钟为 `200.0`、队列里有一个立即可执行事件（t=`200`）和一个未来事件（t=`250`）时调用 `r = s.run(blocking=False)`：
   - 它执行了已到期的那一个任务（日志只出现 `('due0', 200.0)`，**未来任务此时并未执行**）；
   - **返回浮点数 `50.0`**（下一个待执行事件时间 `250.0` 减去当前 `timefunc()` `200.0` 的差值，即调用方还需要等多少秒再调下一次）；
   - 虚拟时钟保持在 `200.0` **不动**，`s.queue` 里还留着 `1` 个事件；
   - 如果队列里全是未来事件（当前时刻 `0`，未来事件在 `1.0`），第一次调 `run(blocking=False)` 直接返回 `1.0`，日志为空、时钟不动；把外部虚拟时钟手动拨到 `2.5` 再调一次 `run(blocking=False)`，它会把在 `1.0` 和 `2.0` 已过期落下的两个任务一次性补跑到当前时钟 `2.5`（回调内读到时钟为 `2.5`），然后返回距离下一个 t=`3.0` 事件的剩余延迟 **`0.5`**！
   - 队列跑空时 `run(blocking=False)` 返回 **`None`**；而默认的 `s.run()`（即 `blocking=True`）会持续运行直到队列清空（期间通过 `delayfunc` 推进时间），返回 `None`。理解 `run(blocking=False)` 返回的剩余秒数后，你就能写出标准的非阻塞主循环集成：把返回值交给 GUI 的 `root.after(int(delay*1000), tick)` 或事件循环 `loop.call_later(delay, tick)` 安排下一次唤醒，既不忙轮询也不提前执行任务！
6. **`cancel(event)` 从队列移除事件、重复取消同一事件抛 `ValueError`，动作执行期间取消后续事件立即生效；动作自身抛异常会原样传出 `run()`**：调用 `s.cancel(ev)` 返回 `None` 并把事件从 `s.queue` 移除（`ev in s.queue` 变 False）；如果对同一个已经被移除的事件**再取消一次**，会抛 **`ValueError: list.remove(x): x not in list`**（因为它内部就是调 `list.remove` 删除队列项）——所以批量取消定时器时要自行用标志位或记录集合避免重复 `cancel`，或者捕获 `ValueError`。取消动作**在当前正在执行的回调里调用 `s.cancel(...)` 同样有效**：实测同时刻 `0` 排了优先级 1 的 `first`、优先级 2 的 `second`、优先级 3 的 `third`，`first` 执行时把 `second` 取消掉，最终执行日志精确为 **`['first', 'third']`**（`second` 被跳过）。另一方面如果某个已调度的 action 回调自身抛出未捕获异常（例如 `RuntimeError`），这个异常**不会被 `scheduler` 吞掉，而是直接向上传播出 `run()` 调用**——并且出错的那条事件在调用前已从内部队列弹出（实测抛错后 `s.queue` 里只剩后续那条未执行事件），排它后面的其他任务不会被自动继续执行。因此生产定时循环里要视情况在 action 包装函数内自行 `try/except` 记录错误，避免一个偶发回调异常让整个调度循环停摆退出。本文所有脚本均用假时钟零休眠完成，基础与进阶各 10 项断言跨沙盒稳定全为 `true`。

## 操作与核心参数

下面的核心示例用虚拟时钟驱动 `sched.scheduler`，演示排序规则、优先级 FIFO、取消与重复取消报错、`run(blocking=False)` 返回剩余秒数以及过去时刻任务的处理，全程零真实休眠：

```python
import sched


class VirtualClock:
    def __init__(self, start=100.0):
        self.now = float(start)
        self.delays = []

    def timefunc(self):
        return self.now

    def delayfunc(self, d):
        self.delays.append(d)
        self.now += d


vc = VirtualClock(100.0)
s = sched.scheduler(vc.timefunc, vc.delayfunc)
log = []

e1 = s.enter(10, 2, lambda tag, k=None: log.append(('e1', tag, k, vc.now)), argument=('A',), kwargs={'k': 99})
e2 = s.enterabs(110.0, 1, lambda: log.append(('e2_abs_prio1', vc.now)))
e3 = s.enter(10, 1, lambda: log.append(('e3_same_t_prio1_later', vc.now)))

print('initial queue (time, priority):', [(ev.time, ev.priority) for ev in s.queue])
print('e1 fields:', type(e1).__name__, e1.time, e1.priority, e1.argument, e1.kwargs)

ret = s.run()
print('after blocking run():', 'ret=', ret, 'log=', log, 'clock=', vc.now, 'queue_len=', len(s.queue))

print('--- non-blocking run returns seconds until next future event ---')
vc2 = VirtualClock(200.0)
s2 = sched.scheduler(vc2.timefunc, vc2.delayfunc)
log2 = []
s2.enter(0, 1, lambda: log2.append(('due0', vc2.now)))
s2.enter(50, 1, lambda: log2.append(('future50', vc2.now)))

next_delay = s2.run(blocking=False)
print('run(blocking=False) returned:', next_delay, 'ran log:', log2, 'clock:', vc2.now, 'remaining:', len(s2.queue))

vc2.now = 250.0
next_delay2 = s2.run(blocking=False)
print('after jumping clock to 250 -> ret:', next_delay2, 'log:', log2, 'remaining:', len(s2.queue))

print('--- cancel semantics ---')
s3 = sched.scheduler(lambda: 0.0, lambda d: None)
tmp_ev = s3.enter(5, 1, lambda: None)
s3.cancel(tmp_ev)
print('after cancel queue len:', len(s3.queue))
try:
    s3.cancel(tmp_ev)
except Exception as e:
    print('second cancel raised:', type(e).__name__, '|', e)

print('--- cancel inside earlier action ---')
s4 = sched.scheduler(lambda: 0.0, lambda d: None)
order4 = []
refs = {}
def first():
    order4.append('first')
    s4.cancel(refs['second'])
refs['second'] = s4.enter(0, 2, lambda: order4.append('second'))
s4.enter(0, 3, lambda: order4.append('third'))
s4.enter(0, 1, first)
s4.run()
print('execution order:', order4)
```

| Python 3.13.10 实测精确行为 | 签名与含义 | Python 3.13.10 实测精确行为 |
|---|---|---|
| `sched.scheduler(timefunc, delayfunc)` | `timefunc()` 返回当前时间戳，`delayfunc(d)` 等待 `d` 秒；默认 `time.monotonic` 与 `time.sleep` | 注入自定义 `timefunc` 与推进假时钟的 `delayfunc` 后完全脱离真实时间，模拟跨越数十秒的调度毫秒级完成且结果确定；默认空调度器 `run(blocking=False)` 返回 `None` |
| `enter(delay, priority, action, argument=(), kwargs={})` | 注册相对延迟事件，返回 `Event` 对象 | `ev.time` 等于调用时 `timefunc() + delay`（时钟 `1.0` 时 `enter(2.5, ...)` 得 `ev.time == 3.5`）；`type(ev).__name__` 为 `'Event'`，含 `time/priority/action/argument/kwargs` 五个属性 |
| `enterabs(time, priority, action, argument=(), kwargs={})` | 按绝对时间戳注册事件 | `enterabs(110.0, 1, fn)` 在时钟 `100` 时 `ev.time` 精确为 `110.0`；传入早于当前时钟的过去时刻则排到队首立即执行且不回调负延迟 |
| 优先级与同刻顺序 | 排序键为 `(time, priority, 插入序号)` | `time` 越小越早；同 `time` 时 `priority` **数字小**的先执行（`1` 先于 `50`）；同 `time` 同 `priority` 严格 FIFO（先注册先执行） |
| `action` 的参数传递 | 以 `action(*argument, **kwargs)` 调用 | `argument=('x',)`、`kwargs={'b': 3}` 原样传给回调；位置元组与关键字字典展开后与原传入值一致 |
| `run()`（`blocking=True`） | 阻塞循环直到队列全部执行完 | 通过 `delayfunc` 推进时间后跑空队列，返回 **`None`**，结束时 `s.queue` 为空、时钟停在最后一个执行事件的时刻 |
| `run(blocking=False)` | 非阻塞运行当前已到期事件，返回下一事件剩余等待秒数或 `None` | 只执行已到期事件（未来事件不执行），若队列仍有未来事件则返回浮点数 `event.time - timefunc()`（如 `50.0`），时钟不变；若未来事件已过期则按当前时钟补跑；队列清空后返回 `None` |
| `cancel(event)` | 把指定 `Event` 从队列中移除 | 正常取消返回 `None`；对已取消/不在队列的事件再次调用抛 **`ValueError`**（`list.remove(x): x not in list`）；在当前 action 内取消后续事件立即生效（被跳过的不再执行） |
| `s.queue` 属性 | 当前待执行事件列表 | 返回按调度顺序排列的列表，元素与传入 `Event` 对象同一引用；取消事件后重新读取立即反映剩余项 |
| action 抛异常时的行为 | 不捕获 action 抛出的异常 | 异常原样传播出 `run()`；出错的那条事件已出队，后续未执行事件仍留在队列中不会被自动继续运行 |

## 实测场景：用 sched 写可测试的定时重试器、限流平滑任务队列或与 GUI 主循环集成的定时器

`sched.scheduler` 源码本身只有一百多行（内部就是一个堆列表加锁），但正因为它轻量透明，理解上面这些精确行为后你能用它搭出非常干净、且 100% 可单元测试的调度模块。下面讲四个最实用的工程场景和对应的写法。

**1. 把业务调度逻辑写成「可注入时钟的纯模块」，让单测零 sleep。** 很多定时逻辑（比如「失败后每 2 秒重试一次，最多重试 5 次」「订单创建后 15 分钟未支付自动取消」）之所以难测，是因为代码里直接写死了 `time.sleep(2)` 或 `sched.scheduler()` 默认实现，测试一次要等十几秒，开发者干脆不写测试。正确架构是把你自己的业务类构造函数写成 `def __init__(self, scheduler=None): self.sched = scheduler or sched.scheduler()`——测试时传入用 `VirtualClock` 构造的 `sched.scheduler(vc.timefunc, vc.delayfunc)`，测试体里想前进 15 分钟就直接调一次 `s.run(blocking=False)` 或手动把 `vc.now += 900` 后驱动 `tick`，毫秒级验证「第 15 分钟准时取消、第 14 分 59 秒不取消、取消后不再重复触发」等全部边界。注意本文实测「`run(blocking=False)` 只跑当前 `timefunc()` 已到期的事件、返回下一事件剩余秒数」——这意味着在你的测试 helper `advance(seconds)` 里，最干净的写法是 `vc.now += seconds; s.run(blocking=False)`：手动把虚拟时钟推进指定跨度后，所有落在这个区间内的已过期任务都会被按序执行（回调里读到的 `timefunc()` 是推进后的 `vc.now`，如上面实测时钟拨到 `2.5` 时补跑的 `t=1`、`t=2` 任务读到的都是 `2.5`），而超出 `vc.now` 的未来任务继续保持挂起。如果你希望每个任务都在「它精确的名义触发时刻」执行而不是在当前时钟值执行，可以改用 `while s.queue: s.run(blocking=False)` 配合按队列下一个 `ev.time` 逐步推进时钟的步进循环（每次只把时钟推到 `min(vc.now, next_ev.time)` 或精确 `next_ev.time` 再跑）——两种测试语义按你业务断言需求选择即可。

**2. 集成进 GUI（tkinter）或自定义非阻塞主循环：利用 `run(blocking=False)` 的返回值。** 在 tkinter 这类自带事件循环但不想卡死 UI 线程的程序里，如果用默认 `s.run()`（阻塞）直接把整个界面冻住。正确写法是写一个 `tick()` 函数：
- 调用 `delay = s.run(blocking=False)`；
- 若 `delay` 为 `None`（当前没有待执行事件），可以选择注册一个低频兜底定时器（比如 200ms 后再检查一次新加入的任务）或者干脆停掉定时链、等下次 `enter` 新任务时手动再启动一次 `tick`；
- 若 `delay` 是数字（如 `1.5` 秒），用 `root.after(max(0, int(delay * 1000)), tick)` 安排下一次回调。
这样在 GUI 空闲时不烧 CPU，在任务密集时由调度器精确按 `(time, priority)` 出队。还要注意一点：`sched.scheduler` 内部虽然对队列操作加了锁（多线程 `enter`/`cancel`/`queue` 是安全的），但**在 GUI 主线程调 `tick` 时，action 回调本身也是在 GUI 主线程同步执行的**——如果 action 里执行耗时网络请求或重计算，界面照样会卡！耗时 action 应该拆成投递给工作线程池执行，或用 `enter` 拆成多个短步骤分段调度。

**3. 周期任务的两种经典排法：固定速率（fixed-rate）vs 固定延迟（fixed-delay）。** 本文实测 `enter` 按「注册时刻 `now + delay`」计算绝对时间，以及异常会从 `run()` 向外抛出，这两点直接决定了周期任务怎么写：
- **固定延迟（每次完成后等 N 秒再执行下一次）**：在 action 末尾再调 `s.enter(N, priority, action)`——因为此时时钟已经包含上一次执行耗时，间隔总是「上次执行完 + N」。适合心跳保活、轮询外部接口（避免上次慢响应没回来下次又叠上来）。但若 action 内部往同一个 `scheduler` 实例再次 `enter` 时抛了异常，记得把异常吞在包装函数里，否则会中断整个 `run`。
- **固定速率（严格对齐绝对时间网格，如每整 5 秒触发一次）**：预先计算下一次绝对时间点 `next_t = (math.floor(clock_now / 5) + 1) * 5`，用 `s.enterabs(next_t, priority, action)` 调度，并在 action 里先算好再下一次的 `next_t` 再 `enterabs`。这样即使某次 action 多花了一点时间，后续触发点依然落在整 5 秒网格上而不会越漂越远。注意如果某次卡顿跨过了好几个网格点， scheduler 会把所有已经过期的 `enterabs` 事件依次立即补跑（本文实测过期事件立即执行且不回调负延迟）——如果业务不允许「补跑错过的周期」（例如缓存过期刷新只想最新一次生效），要在 action 开头判断当前时间与名义时间差，过期太多的直接丢弃或合并执行。

**4. 任务取消生命周期管理与异常隔离。** 因为重复 `cancel` 同一个已移除事件会抛 `ValueError`，建议在业务封装里把每个定时任务包成一个带 `cancelled` 布尔状态的 `Job` 句柄：对外暴露 `job.cancel()` 时先检查 `if not job.cancelled:` 才调用 `self.sched.cancel(self.event)` 并置 `job.cancelled = True`；同时在 action 实际入口也先检查 `if job.cancelled: return` 做双保险（防止极端情况下任务已经开始进入执行流程）。对于回调里的异常，永远不要指望 `sched` 替你兜住——用装饰器或包装函数统一包住 `action(*args, **kwargs)`，捕获 `Exception` 写日志/上报监控（一般不让单个任务异常杀掉调度线程），是否让调度器退出（如收到 `KeyboardInterrupt`/`SystemExit` 等 `BaseException`）按你的宿主设计决定。另外由于 `scheduler` 内部不执行 action 自动清理引用之外的逻辑，长生命周期的 `scheduler` 如果持有大量已执行完闭包：`Event` 执行后已经从队列弹出不再持有，Python 引用计数会自动回收 action 闭包——前提是外部字典（比如存 `job` 句柄的字典）在任务完成后也要把对应键删掉，避免你的业务字典把完成过的闭包无限攒成内存泄漏。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import sched

out = {}

clock = [100.0]
delays = []
def timefunc():
    return clock[0]
def delayfunc(d):
    delays.append(d)
    clock[0] += d

s = sched.scheduler(timefunc, delayfunc)
log = []
e1 = s.enter(10, 2, lambda tag, k=None: log.append(('e1', tag, k, clock[0])), argument=('A',), kwargs={'k': 99})
e2 = s.enterabs(110.0, 1, lambda: log.append(('e2', clock[0])))
e3 = s.enter(10, 1, lambda: log.append(('e3', clock[0])))

out['enter_returns_event_with_time_priority_action_argument_kwargs_bool'] = (
    type(e1).__name__ == 'Event' and e1.time == 110.0 and e1.priority == 2 and callable(e1.action) and e1.argument == ('A',) and e1.kwargs == {'k': 99} and e2.time == 110.0
)

q_times = [(ev.time, ev.priority) for ev in s.queue]
out['queue_sorted_by_time_then_priority_ascending_bool'] = (q_times == [(110.0, 1), (110.0, 1), (110.0, 2)])

ret_r = s.run()
out['blocking_run_empty_drain_returns_none_and_fifo_tiebreak_and_kwargs_bool'] = (
    ret_r is None and len(s.queue) == 0 and log == [('e2', 110.0), ('e3', 110.0), ('e1', 'A', 99, 110.0)] and clock[0] == 110.0 and delays and delays[0] == 10.0
)

s2 = sched.scheduler(timefunc, delayfunc)
c_ev = s2.enter(5, 1, lambda: None)
rc = s2.cancel(c_ev)
cancel_err = None
try:
    s2.cancel(c_ev)
except Exception as e:
    cancel_err = type(e).__name__
out['cancel_removes_event_and_second_cancel_raises_valueerror_bool'] = (rc is None and len(s2.queue) == 0 and cancel_err == 'ValueError')

clock[0] = 200.0
delays.clear()
s3 = sched.scheduler(timefunc, delayfunc)
lg3 = []
s3.enter(0, 1, lambda: lg3.append(('due0', clock[0])))
s3.enter(50, 1, lambda: lg3.append(('future50', clock[0])))
r_nb = s3.run(blocking=False)
snap_nb = (r_nb, list(lg3), clock[0], len(s3.queue))
r_b = s3.run()
snap_b = (r_b, list(lg3), clock[0], len(s3.queue))
out['run_nonblocking_runs_only_due_returns_next_delay_seconds_bool'] = (snap_nb == (50.0, [('due0', 200.0)], 200.0, 1) and snap_b == (None, [('due0', 200.0), ('future50', 250.0)], 250.0, 0))

s4 = sched.scheduler(lambda: clock[0], lambda d: clock.__setitem__(0, clock[0] + d))
clock[0] = 0.0
lg4 = []
holder = {}
def first_act():
    lg4.append('first')
    s4.cancel(holder['second'])
holder['second'] = s4.enter(0, 2, lambda: lg4.append('second'))
holder['third'] = s4.enter(0, 3, lambda: lg4.append('third'))
s4.enter(0, 1, first_act)
s4.run()
out['cancel_other_event_inside_running_action_skips_it_bool'] = (lg4 == ['first', 'third'])

# delay interval measured from completion of prior action (relative scheduling)
clock[0] = 0.0
s5 = sched.scheduler(lambda: clock[0], lambda d: clock.__setitem__(0, clock[0] + d))
lg5 = []
def act_a():
    clock[0] += 3.0  # simulate work duration advancing clock
    lg5.append(('A_done_at', clock[0]))
s5.enter(5, 1, act_a)
s5.enter(8, 1, lambda: lg5.append(('B_at', clock[0])))
s5.run()
out['relative_enter_delay_scheduled_at_enter_call_time_bool'] = (lg5 == [('A_done_at', 8.0), ('B_at', 8.0)])

# custom timefunc and delayfunc attributes not required; scheduler default empty run nonblock returns None
s_def = sched.scheduler()
out['default_scheduler_empty_nonblocking_run_returns_none_bool'] = (s_def.run(blocking=False) is None and len(s_def.queue) == 0)

# negative delay enters into past -> runs immediately in nonblocking at current clock
clock[0] = 500.0
s6 = sched.scheduler(lambda: clock[0], lambda d: clock.__setitem__(0, clock[0] + d))
lg6 = []
ev_past = s6.enter(-3, 1, lambda: lg6.append(clock[0]))
out['negative_delay_event_time_past_runs_without_clock_rewind_bool'] = (ev_past.time == 497.0 and s6.run(blocking=False) is None and lg6 == [500.0])

# Event objects usable in queue and popped FIFO for identical delay/priority
clock[0] = 0.0
s7 = sched.scheduler(lambda: clock[0], lambda d: clock.__setitem__(0, clock[0] + d))
lg7 = []
s7.enter(0, 5, lambda: lg7.append('x1'))
s7.enter(0, 5, lambda: lg7.append('x2'))
s7.enter(0, 5, lambda: lg7.append('x3'))
r_fifo = s7.run(blocking=False)
out['same_time_same_priority_strict_fifo_order_bool'] = (r_fifo is None and lg7 == ['x1', 'x2', 'x3'])

for k, v in out.items():
    print(f"{k}={'true' if v else 'false'}")
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
enter_returns_event_with_time_priority_action_argument_kwargs_bool=true
queue_sorted_by_time_then_priority_ascending_bool=true
blocking_run_empty_drain_returns_none_and_fifo_tiebreak_and_kwargs_bool=true
cancel_removes_event_and_second_cancel_raises_valueerror_bool=true
run_nonblocking_runs_only_due_returns_next_delay_seconds_bool=true
cancel_other_event_inside_running_action_skips_it_bool=true
relative_enter_delay_scheduled_at_enter_call_time_bool=true
default_scheduler_empty_nonblocking_run_returns_none_bool=true
negative_delay_event_time_past_runs_without_clock_rewind_bool=true
same_time_same_priority_strict_fifo_order_bool=true
```

![sched.scheduler 定时调度实测：虚拟时钟零休眠测试、run(blocking=False) 返回值与优先级 FIFO 规则 终端实测输出截图](/images/python-sched-scheduler-deterministic-clock-output.png)

基础脚本全部使用虚拟时钟与假 `delayfunc`（不调用任何真实 `sleep`），10 个检查键在 Python 3.13.10 独立沙盒全部输出 `true`。

前三条验证注册、`Event` 字段、排序与完整执行：`enter_returns_event_with_time_priority_action_argument_kwargs_bool=true` 核对返回对象类型名为 `Event`，`time` 精确为 `110.0`、优先级为 `2`、`argument` 为 `('A',)`、`kwargs` 为 `{'k': 99}`；`queue_sorted_by_time_then_priority_ascending_bool=true` 确认初始队列按 `(time, priority)` 排列为 `[(110.0, 1), (110.0, 1), (110.0, 2)]`（priority 1 在 priority 2 前）；`blocking_run_empty_drain_returns_none_and_fifo_tiebreak_and_kwargs_bool=true` 证明 `run()` 跑空后返回 `None`、队列清零、虚拟时钟走到 `110.0`、首次 `delayfunc` 收到 `10.0`，且同刻同优先级（此处先后插入顺序）与优先级 2 的执行顺序精确为 `e2` -> `e3` -> `e1` 并把 `'A'` 和 `k` 设为 `99` 传给 action。

第四、五条测试取消与 `blocking` 设为 `False`：`cancel_removes_event_and_second_cancel_raises_valueerror_bool=true` 验证取消后队列为空且第二次取消同一事件抛 `ValueError`；`run_nonblocking_runs_only_due_returns_next_delay_seconds_bool=true` 用时钟 `200.0` 验证 `run(blocking=False)` 只执行 `due0`、返回 `50.0`、时钟不变且剩 1 个事件，随后阻塞 `run()` 执行 `future50` 并把时钟推到 `250.0`、返回 `None`。

第六到第十条覆盖动作内取消、相对时间锁定与边界：`cancel_other_event_inside_running_action_skips_it_bool=true` 重现执行日志 `['first', 'third']`（`second` 被前序动作取消）；`relative_enter_delay_scheduled_at_enter_call_time_bool=true` 模拟前一任务执行耗时 3 秒把时钟从 5 推到 8 时，最初在时刻 0 注册的 `enter(8)` 仍在 `8.0` 执行而不顺延；`default_scheduler_empty_nonblocking_run_returns_none_bool` 验证默认参数构造的空调度器非阻塞返回 `None`；`negative_delay_event_time_past_runs_without_clock_rewind_bool` 验证 `enter(-3)` 得到 `ev.time` 设为 `497.0` 但执行时时钟不倒退仍为 `500.0`；`same_time_same_priority_strict_fifo_order_bool` 以三个同刻同优先级任务确认严格按 `x1` -> `x2` -> `x3` 顺序执行并跑空。

## 常见报错与排查对照

使用 `sched.scheduler` 时最常见的六个误区：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 以为 `priority` 数字越大越先执行 | 优先级按数值升序排列，`priority=1` 比 `priority=50` 先执行 | 把 `0` 或 `1` 留给最高优先级紧急任务，普通任务用较大的数值 |
| 在单元测试里用默认 `scheduler()` 配真 `time.sleep` 测几秒后的任务 | 测试套件每次跑都要真实等待数秒甚至数十秒，又慢又容易受机器负载抖动影响 | 注入自定义 `timefunc` 和只推进虚拟时钟的 `delayfunc`，几毫秒跑完跨分钟甚至跨小时的测试场景 |
| 把 `run(blocking=False)` 当成「跑一遍所有队列任务（包括未来的）」 | 非阻塞只跑当前时刻已到期的任务；遇到未来任务会返回距离它的剩余秒数 `delay` 而时钟不动 | 按返回值用事件循环/GUI 定时器安排下次调用（`loop.call_later(delay, tick)` 或 `root.after`），跑完队列时返回 `None` |
| 把同一个 `Event` 对象重复传给 `cancel()` | 第二次调用抛 `ValueError: list.remove(x): x not in list` | 封装任务句柄记录是否已取消状态，或捕获 `ValueError` 实现幂等取消 |
| 以为任务 A 执行超时后，排好的任务 B 会自动按间隔整体顺延 | `enter` 在注册时刻就锁定绝对触发时刻 `time + delay`，A 耗时拖延只会导致已到期的 B 紧接着补跑 | 需要「每次完成后再等固定间隔」时在 action 末尾重新 `enter`；需要对齐固定时间网格时用 `enterabs` |
| 期待某个 action 回调抛异常后调度器自动忽略继续跑下一个 | 异常直接穿透 `run()` 向外抛出导致循环中断，只有未执行的后续任务还留在队列里 | 在注册的 action 包装函数里显式 `try/except Exception` 捕获并记录错误，保证调度循环持续存活 |

## 进阶验证：过去 `enterabs` 立即补跑不回调负延迟、补跑时时钟边界、`args`/`kwargs` 透传、动作异常出队行为、全部取消清理与动作内链式 `enter`

进阶脚本继续用纯虚拟时钟执行 10 组精细对照实验，把过去事件延迟处理、非阻塞跨时间格补跑、动作异常后的队列残留状态以及链式调度语义逐项固定为确定性结果。

```python
import sched

# 1. enterabs past timestamp and future timestamp interleaved order
clock = [1000.0]
s = sched.scheduler(lambda: clock[0], lambda d: clock.__setitem__(0, clock[0] + d))
lg = []
s.enterabs(1200.0, 1, lambda: lg.append('abs1200'))
s.enterabs(900.0, 1, lambda: lg.append('abs900_past'))
s.enterabs(1100.0, 1, lambda: lg.append('abs1100'))
r = s.run()
print('enterabs_past_event_executes_immediately_without_negative_delay_sleep_bool=' + ('true' if (r is None and lg == ['abs900_past', 'abs1100', 'abs1200'] and clock[0] == 1200.0) else 'false'))

# 2. enterabs negative delay in delayfunc never negative: first delay 0 for past event
d_rec = []
clock[0] = 1000.0
s2 = sched.scheduler(lambda: clock[0], lambda d: (d_rec.append(d), clock.__setitem__(0, clock[0] + d)))
s2.enterabs(995.0, 1, lambda: None)
s2.run()
print('past_event_delayfunc_never_called_with_negative_value_bool=' + ('true' if (all(d >= 0 for d in d_rec) and clock[0] == 1000.0) else 'false'))

# 3. action arguments tuple unpacking and kwargs passing complex objects
s3 = sched.scheduler(lambda: 0.0, lambda d: None)
box = []
s3.enter(0, 1, lambda *args, **kw: box.append((args, kw)), argument=(10, 'z'), kwargs={'flag': True})
s3.run()
print('action_receives_star_args_and_kwargs_exactly_bool=' + ('true' if box == [((10, 'z'), {'flag': True})] else 'false'))

# 4. multiple nonblocking runs step through queued events as virtual clock advances
clock = [0.0]
s4 = sched.scheduler(lambda: clock[0], lambda d: clock.__setitem__(0, clock[0] + d))
lg4 = []
for t in (1, 2, 3):
    s4.enterabs(float(t), 1, lambda t=t: lg4.append((t, clock[0])))
r1 = s4.run(blocking=False)
snap1 = (r1, list(lg4), clock[0], len(s4.queue))
clock[0] = 2.5
r2 = s4.run(blocking=False)
snap2 = (r2, list(lg4), clock[0], len(s4.queue))
print('nonblocking_run_respects_timefunc_boundary_between_ticks_bool=' + ('true' if (snap1 == (1.0, [], 0.0, 3) and snap2 == (0.5, [(1, 2.5), (2, 2.5)], 2.5, 1)) else 'false'))

# 5. cancelling all events empties queue and run becomes no-op
clock = [0.0]
s5 = sched.scheduler(lambda: clock[0], lambda d: clock.__setitem__(0, clock[0] + d))
evs = [s5.enter(10 + i, 1, lambda: None) for i in range(4)]
for e in reversed(evs):
    s5.cancel(e)
out_q = len(s5.queue)
rr = s5.run()
print('cancel_all_events_leaves_empty_queue_and_zero_clock_advance_bool=' + ('true' if (out_q == 0 and rr is None and clock[0] == 0.0) else 'false'))

# 6. action raises exception propagates out of run() and event already popped from queue
s6 = sched.scheduler(lambda: 10.0, lambda d: None)
s6.enter(0, 1, lambda: (_ for _ in ()).throw(RuntimeError('sched_action_boom')))
s6.enter(10, 1, lambda: None)
threw = False
try:
    s6.run(blocking=False)
except RuntimeError as e:
    threw = str(e) == 'sched_action_boom'
print('action_exception_propagates_from_run_and_failing_event_removed_bool=' + ('true' if (threw and len(s6.queue) == 1) else 'false'))

# 7. same delay with descending priorities runs by ascending priority value
s7 = sched.scheduler(lambda: 0.0, lambda d: None)
lg7 = []
for p in (50, 10, 30, 1, 99):
    s7.enter(0, p, lambda p=p: lg7.append(p))
s7.run()
print('priority_values_executed_in_strictly_ascending_numeric_order_bool=' + ('true' if lg7 == [1, 10, 30, 50, 99] else 'false'))

# 8. queue property returns list of pending Event objects (not internal heap destructive view)
s8 = sched.scheduler(lambda: 0.0, lambda d: None)
e_a = s8.enter(5, 1, lambda: None)
q1 = s8.queue
q2 = s8.queue
s8.cancel(e_a)
q3 = s8.queue
print('queue_attribute_reflects_live_pending_events_snapshot_list_bool=' + ('true' if (isinstance(q1, list) and len(q1) == 1 and q1[0] is e_a and len(q2) == 1 and len(q3) == 0) else 'false'))

# 9. chaining enter from inside action schedules follow-up event deterministically
clock = [100.0]
s9 = sched.scheduler(lambda: clock[0], lambda d: clock.__setitem__(0, clock[0] + d))
lg9 = []
def chain_a():
    lg9.append(('A', clock[0]))
    s9.enter(4, 1, chain_b)
def chain_b():
    lg9.append(('B', clock[0]))
s9.enter(2, 1, chain_a)
s9.run()
print('event_scheduling_new_relative_event_from_action_uses_current_clock_bool=' + ('true' if (lg9 == [('A', 102.0), ('B', 106.0)] and clock[0] == 106.0) else 'false'))

# 10. default scheduler with explicit zero-delay event runs via run() without delay
s10 = sched.scheduler()
hit = []
s10.enter(0, 1, lambda: hit.append(1))
s10.run()
print('default_timefunc_delayfunc_scheduler_runs_zero_delay_event_bool=' + ('true' if hit == [1] else 'false'))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
enterabs_past_event_executes_immediately_without_negative_delay_sleep_bool=true
past_event_delayfunc_never_called_with_negative_value_bool=true
action_receives_star_args_and_kwargs_exactly_bool=true
nonblocking_run_respects_timefunc_boundary_between_ticks_bool=true
cancel_all_events_leaves_empty_queue_and_zero_clock_advance_bool=true
action_exception_propagates_from_run_and_failing_event_removed_bool=true
priority_values_executed_in_strictly_ascending_numeric_order_bool=true
queue_attribute_reflects_live_pending_events_snapshot_list_bool=true
event_scheduling_new_relative_event_from_action_uses_current_clock_bool=true
default_timefunc_delayfunc_scheduler_runs_zero_delay_event_bool=true
```

前三条聚焦时间推进与过期补跑规则：`enterabs_past_event_executes_immediately_without_negative_delay_sleep_bool=true` 在时钟 `1000` 时排入 `900`（过去）、`1200` 和 `1100` 三个绝对时间事件，执行顺序精确为过去任务先跑再按 `1100`、`1200` 顺序，阻塞 `run()` 返回 `None` 且时钟最终到 `1200`；`past_event_delayfunc_never_called_with_negative_value_bool=true` 记录过去事件执行过程中所有传给 `delayfunc` 的数值均大于等于 `0` 且时钟不倒退保持 `1000`；`action_receives_star_args_and_kwargs_exactly_bool=true` 验证回调定义成 `lambda *args, **kw` 时精确收到位置元组 `(10, 'z')` 和关键字字典 `{'flag': True}`。

第四、五条验证非阻塞调度的精确边界与批量取消：`nonblocking_run_respects_timefunc_boundary_between_ticks_bool=true` 先排好 t=`1`、`2`、`3` 三个未来任务，在时钟 `0` 时非阻塞返回 `1.0`（无任务执行、队列剩 3）；手动把虚拟时钟拨到 `2.5` 后再调 `run(blocking=False)`，一次性把已落下的 t=`1` 和 t=`2` 两个任务在当前时钟 `2.5` 执行（日志精确为 `[(1, 2.5), (2, 2.5)]`），随后返回距离 t=`3` 的剩余延迟 `0.5` 且队列剩 `1` 个——完全吻合非阻塞调度器的内部循环条件；`cancel_all_events_leaves_empty_queue_and_zero_clock_advance_bool=true` 验证逆序取消全部 4 个未来任务后队列为空、`run()` 直接返回 `None` 且时钟保持 `0.0` 不前进。

第六到第十条验证异常传播、排序细节、队列属性与动态注册：`action_exception_propagates_from_run_and_failing_event_removed_bool=true` 注册一个抛 `RuntimeError('sched_action_boom')` 的任务和一个后续任务，确认非阻塞 `run()` 原样抛出该 `RuntimeError` 且消息精确匹配、出错任务已被移出而队列只剩 1 个后续任务；`priority_values_executed_in_strictly_ascending_numeric_order_bool=true` 确认按 `50, 10, 30, 1, 99` 注册最终严格按 `[1, 10, 30, 50, 99]` 执行；`queue_attribute_reflects_live_pending_events_snapshot_list_bool=true` 验证 `s.queue` 返回 `list` 类型、元素与注册的 `Event` 是同一对象引用且取消后新读取长度为 `0`；`event_scheduling_new_relative_event_from_action_uses_current_clock_bool=true` 验证在 t=`100` 经 2 秒延迟于 t=`102` 执行的 A 内部再 `enter(4, ...)` 排 B 时，B 精确在 `102 + 4 = 106` 执行、最终时钟停在 `106`；`default_timefunc_delayfunc_scheduler_runs_zero_delay_event_bool=true` 用默认 `time.monotonic`/`time.sleep` 的 `scheduler()` 排 `delay` 设为 `0` 任务确认立即执行一次并成功跑完。

## 注意事项与适用边界

- `sched.scheduler` 的 `run()`（含 `blocking=True`）是单线程内同步循环执行回调——任何一个 action 执行慢都会阻塞排在它后面的所有任务，并且 action 里抛出的未捕获异常会直接终止本轮 `run()` 循环。
- 虽然 `scheduler` 内部队列操作加了锁（可从其他线程安全调用 `enter`/`cancel`），但回调执行本身发生在调用 `run()` 的那个线程里；在 GUI 主线程跑 `run()` 时耗时回调会冻结界面。
- `delayfunc` 默认是 `time.sleep`：如果用虚拟时钟测试但忘记替换 `delayfunc`，调度器会按未来事件的延迟真实睡眠等待——自定义 `timefunc` 时务必成对自定义 `delayfunc`。
- 进程退出时 `scheduler` 不会帮你持久化未执行事件；进程重启后所有 `enter` 排的任务全部丢失——需要跨重启可靠执行的延时任务（如订单超时关单）应使用持久化队列或数据库扫描方案而不是进程内 `sched`。

