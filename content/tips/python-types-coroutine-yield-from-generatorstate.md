---
title: types.coroutine 协程标记与 yield from 状态机
slug: python-types-coroutine-yield-from-generatorstate
summary: types.coroutine 只加协程标志位，最终返回值在 StopIteration.value 里
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-18'
publishedAt: '2026-08-18'
tags:
- python
- coroutine
- generator
- yield-from
- inspect
---

在维护老式 Python 异步代码或研究生成器协议时，`types.coroutine` 与 `yield from` 加 `inspect.getgeneratorstate` 能把协程标记和生成器状态迁移彻底拆开看清。

先明确现代定位：`types.coroutine` 是 Python 3.4 到 3.5 时期为了在原生 `async def` 普及前把生成器包装成可被协程协议识别的对象而设计的兼容装饰器。今天写新异步代码首选原生 `async def` 与 `await`。本篇不展开事件循环与 Task 内部实现，只聚焦三个底层机制：装饰器改了哪个代码标志位、为什么 `inspect.isawaitable` 与 `inspect.iscoroutine` 结果分裂、以及 `yield from` 与四态状态机怎样传递数据和清理资源。

所有实验全程用纯同步的 `.send()`、`.close()` 和 `yield from` 在内存里手动步进，不启动事件循环、不做网络请求，因此零竞态、结果逐字节确定。特别提醒一个容易踩坑的边界：带 `CO_ITERABLE_COROUTINE` 标志的旧式生成器协程在设计上预期 yield 的是 Future 之类的调度对象，如果把只 yield 普通字符串的示例直接丢进 `asyncio` 任务里跑，会因为 yield 出无法调度的值而被拒绝。用外层普通生成器配合 `.send()` 手动推进，反而是验证协议最干净的实验台。

读完整篇你能把三张对照关系牢牢记住：一是生成器类型、`iscoroutine` 与 `isawaitable` 各自的判断口径；二是中间 yield 值与最终 `return` 值走的是两条完全不同的通道（普通 `.send` 返回值只接前者，后者只装在 `StopIteration.value` 里）；三是关闭或异常传播时 `finally` 严格按后进先出顺序从内层往外层执行。下面每一点都有对应的布尔断言背书。

## 操作与核心参数

核心代码演示两个层次：前半段检查 `@types.coroutine` 装饰后的函数与实例特征（标志位 256、类型名仍是生成器、三个判定谓词的布尔组合），随后用外层普通生成器 `supervisor` 通过 `yield from` 委托内层 `worker` 并逐拍打印状态与 yield 值；后半段单独构造一对带清理日志的内外层生成器演示 `.close()` 的逆序清理。

注意输出顺序中 `worker_finally` 和 `supervisor_finally` 两行都出现在 `final_value` 之前，这不是代码写错，而是精确反映了执行栈展开顺序：内层 `return` 先触发内层 `finally` 并把值交给 `yield from` 表达式，`supervisor` 拿到结果后执行自己的 `return` 并展开外层 `finally`，最后外层的 `StopIteration` 才被最外面的 `except` 接住打印 `final_value`。

```python
import inspect
import types
@types.coroutine
def worker():
    try:
        x = yield "ask_x"
        y = yield "ask_y"
        return ("worker_done", x, y)
    finally:
        print("worker_finally")
def supervisor():
    try:
        got = yield from worker()
        return ("supervisor_done", got)
    finally:
        print("supervisor_finally")
g = worker()
print("flag_256", inspect.CO_ITERABLE_COROUTINE, bool(g.gi_code.co_flags & 256))
print("predicates", inspect.isawaitable(g), inspect.iscoroutine(g), hasattr(g, "__await__"))
g.close()
og = supervisor()
print("state_0", inspect.getgeneratorstate(og))
print("yield_1", og.send(None), inspect.getgeneratorstate(og))
print("yield_2", og.send("A"), inspect.getgeneratorstate(og))
try:
    og.send("B")
except StopIteration as e:
    print("final_value", e.value)
print("state_end", inspect.getgeneratorstate(og))
log = []
def inner_cleanup():
    try:
        yield "inner_start"
    finally:
        log.append("inner_finally")
def outer_cleanup():
    try:
        yield from inner_cleanup()
    finally:
        log.append("outer_finally")
cg = outer_cleanup()
cg.send(None)
cg.close()
print("close_order", log, inspect.getgeneratorstate(cg))
```

| 实测结果与关键边界 | 作用与判断口径 | 实测结果与关键边界 |
|---|---|---|
| `types.coroutine` 装饰器 | 给普通生成器函数代码对象的标志位加上 `CO_ITERABLE_COROUTINE` | 函数仍是生成器函数，返回同一函数对象；对 `async def` 原样返回不改 |
| `CO_ITERABLE_COROUTINE` 常量 | 数值为 256（十六进制 0x100），区别于 128 的原生协程标志 | `g.gi_code.co_flags` 按位与 256 得 256；普通生成器实例该位为 0 |
| `inspect.isawaitable` 等四谓词 | 分别测可等待性、`inspect` 协程类型、`asyncio` 协程类型、`__await__` 属性 | 同一实例依次为 True、False、False、False；不能对它直接调用 `__await__` |
| `yield from` 委托表达式 | 建立外层与内层生成器的双向通道，拦截内层结束异常并取出返回值 | 把外层收到的 send 值直接注入内层 yield 点，把内层返回值赋给左侧变量 |
| `StopIteration.value` 属性 | 承载生成器 `return` 语句给出的最终返回值 | 最后一次 `.send` 抛 `StopIteration` 而不返回普通值，须从异常属性读取 |
| `inspect.getgeneratorstate` | 查询生成器状态名：创建、运行、挂起、关闭四个字符串之一 | 精确值为 `GEN_CREATED`、`GEN_RUNNING`、`GEN_SUSPENDED`、`GEN_CLOSED` |
| `.close()` 关闭清理方法 | 注入关闭信号终止生成器并触发沿途所有 `finally` 清理块 | 沿委托链先跑内层 `finally` 再跑外层 `finally`，关闭后不可再启动 |
| `.throw()` 方法与 `send` 参数 | 向当前挂起的 yield 点抛入异常或送入恢复值 | 刚创建状态传非 None 值抛 TypeError；内层捕获异常后可经 return 正常收尾 |

## 阅读遗留生成器式协程库时的断点与步进调试

维护一个七八年前引入内部框架的老项目时，你可能会在代码库里翻到这样的写法：业务流控制器用普通生成器 `run_pipeline()` 编写，里面通过普通赋值配合 `yield from fetch_step()` 或 `yield from verify_step()` 串起多个步骤；而被委托的 `fetch_step` 函数头上挂着一个陌生的 `@types.coroutine` 装饰器，函数体里却是 `yield` 普通请求描述字典或字符串。如果你习惯原生 `async def`，第一反应可能是给它套上 `asyncio.run()` 或者在外层写个 `async def main` 去 `await` 它——结果要么碰到 `inspect.iscoroutine` 检查通不过导致上层跳过协程分支，要么因为普通字符串 yield 不符合事件循环任务调度约定而运行失败。

此时正确的排障思路是先把「类型标记」和「执行协议」分开验证。第一步用 `inspect.isgeneratorfunction` 和代码对象标志位确认被装饰的函数本质上是生成器函数且 `co_flags` 带上了 256，再用 `type(g).__name__` 确认实例类型就是 `generator`。第二步用一个不带任何装饰器的外层生成器函数通过 `yield from` 委托它，手动在交互式调试器或测试里调用 `.send(None)` 启动，观察返回的第一个 yield 值；随后每次把模拟的上游响应字符串传给 `.send(响应值)`，并在每一步打印 `inspect.getgeneratorstate(g)`，看它是否始终保持在 `GEN_SUSPENDED` 以及返回值序列是否符合预期。

第三步专门验证两条容易写错的收尾路径：一条是正常跑到底，最后一次 `.send` 要用 `try/except StopIteration as e` 包住，从 `e.value` 里取出业务返回值，并确认状态变成 `GEN_CLOSED`；另一条是业务中途取消或超时，直接对生成器调用 `.close()`，检查业务写在 `finally` 里的临时句柄释放、计数器回退是否都执行了，以及内外层清理顺序是不是内层先清理。预期结果是：你不需要改动任何遗留函数签名，也不引入额外异步运行时依赖，就能用确定性的单线程测试复现每一步的数据流向和资源释放顺序，把「这个对象到底能不能 await」的争议落实到可观测的状态与异常上。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import asyncio
import inspect
import types


@types.coroutine
def inner():
    x = yield 'ask_x'
    y = yield 'ask_y'
    return ('inner_ret', x, y)


def outer():
    got = yield from inner()
    return ('outer_ret', got)


def check_decorator_marks_not_native_coro():
    return (not inspect.iscoroutinefunction(inner)
            and inspect.isgeneratorfunction(inner)
            and bool(inner.__code__.co_flags & inspect.CO_ITERABLE_COROUTINE))


def check_gen_type_and_flag_256():
    g = inner()
    try:
        return (type(g).__name__ == 'generator' and type(g) is types.GeneratorType
                and inspect.CO_ITERABLE_COROUTINE == 256
                and (g.gi_code.co_flags & inspect.CO_ITERABLE_COROUTINE) == 256)
    finally:
        g.close()


def check_awaitable_predicate_quartet():
    g = inner()
    try:
        return (inspect.isawaitable(g) is True
                and inspect.iscoroutine(g) is False
                and asyncio.iscoroutine(g) is False
                and hasattr(g, '__await__') is False)
    finally:
        g.close()


def check_dunder_await_attribute_error():
    g2 = inner()
    try:
        try:
            g2.__await__()
            caught = False
        except AttributeError as e:
            caught = '__await__' in str(e)
        return caught and inspect.getgeneratorstate(g2) == 'GEN_CREATED' and g2.send(None) == 'ask_x'
    finally:
        g2.close()


def check_yield_from_step_values():
    og = outer()
    try:
        s0 = inspect.getgeneratorstate(og)
        first = og.send(None)
        s1 = inspect.getgeneratorstate(og)
        second = og.send('X1')
        s2 = inspect.getgeneratorstate(og)
        return (s0 == 'GEN_CREATED' and first == 'ask_x' and s1 == 'GEN_SUSPENDED'
                and second == 'ask_y' and s2 == 'GEN_SUSPENDED')
    finally:
        og.close()


def check_stopiteration_value_chain():
    og = outer()
    og.send(None)
    og.send('X1')
    val = None
    caught = False
    try:
        og.send('Y2')
    except StopIteration as e:
        caught = True
        val = e.value
    return caught and val == ('outer_ret', ('inner_ret', 'X1', 'Y2')) and inspect.getgeneratorstate(og) == 'GEN_CLOSED'


def check_send_non_none_on_created_typeerror():
    og = outer()
    try:
        try:
            og.send('too_early')
            raised = False
        except TypeError as e:
            raised = 'non-None' in str(e)
        return raised and inspect.getgeneratorstate(og) == 'GEN_CREATED' and og.send(None) == 'ask_x'
    finally:
        og.close()


def check_close_finally_lifo_order():
    log = []

    def inner_fin():
        try:
            yield 'start_inner'
        finally:
            log.append('inner_finally_ran')

    def outer_fin():
        try:
            yield from inner_fin()
        finally:
            log.append('outer_finally_ran')

    ofg = outer_fin()
    first = ofg.send(None)
    close_ok = True
    try:
        ofg.close()
    except BaseException:
        close_ok = False
    st_after = inspect.getgeneratorstate(ofg)
    stop_after_next = False
    try:
        next(ofg)
    except StopIteration:
        stop_after_next = True
    return (first == 'start_inner' and close_ok and st_after == 'GEN_CLOSED'
            and log == ['inner_finally_ran', 'outer_finally_ran'] and stop_after_next)


def check_gen_running_observed_inside():
    seen = {}

    def probe():
        seen['inside1'] = inspect.getgeneratorstate(probe.g)
        yield 'tick'
        seen['inside2'] = inspect.getgeneratorstate(probe.g)

    g = probe()
    probe.g = g
    try:
        s0 = inspect.getgeneratorstate(g)
        y = g.send(None)
        s1 = inspect.getgeneratorstate(g)
        finished = False
        try:
            g.send(None)
        except StopIteration:
            finished = True
        return (s0 == 'GEN_CREATED' and y == 'tick' and s1 == 'GEN_SUSPENDED' and finished
                and seen['inside1'] == 'GEN_RUNNING' and seen['inside2'] == 'GEN_RUNNING'
                and inspect.getgeneratorstate(g) == 'GEN_CLOSED')
    finally:
        g.close()


def check_idempotent_and_async_passthrough():
    @types.coroutine
    @types.coroutine
    def twice():
        yield 'a'

    async def native_coro():
        return 1

    wrapped_native = types.coroutine(native_coro)

    def plain_gen():
        yield 'plain'

    pg = plain_gen()
    plain_states = [inspect.getgeneratorstate(pg)]
    pg.send(None)
    plain_states.append(inspect.getgeneratorstate(pg))
    pg.close()
    plain_states.append(inspect.getgeneratorstate(pg))

    return (types.coroutine(twice) is twice
            and wrapped_native is native_coro and inspect.iscoroutinefunction(wrapped_native)
            and plain_states == ['GEN_CREATED', 'GEN_SUSPENDED', 'GEN_CLOSED'])


CHECKS = [
    ('decorator_marks_not_native_coro', check_decorator_marks_not_native_coro),
    ('gen_type_and_flag_256', check_gen_type_and_flag_256),
    ('awaitable_predicate_quartet', check_awaitable_predicate_quartet),
    ('dunder_await_attribute_error', check_dunder_await_attribute_error),
    ('yield_from_step_values', check_yield_from_step_values),
    ('stopiteration_value_chain', check_stopiteration_value_chain),
    ('send_non_none_on_created_typeerror', check_send_non_none_on_created_typeerror),
    ('close_finally_lifo_order', check_close_finally_lifo_order),
    ('gen_running_observed_inside', check_gen_running_observed_inside),
    ('idempotent_and_async_passthrough', check_idempotent_and_async_passthrough),
]

results = []
for name, fn in CHECKS:
    try:
        results.append((name, bool(fn())))
    except Exception:
        results.append((name, False))

assert len(results) == 10 and len({k for k, _ in results}) == 10
assert all(v for _, v in results), [k for k, v in results if not v]
for name, _ in results:
    print(f"{name}=true")
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
decorator_marks_not_native_coro=true
gen_type_and_flag_256=true
awaitable_predicate_quartet=true
dunder_await_attribute_error=true
yield_from_step_values=true
stopiteration_value_chain=true
send_non_none_on_created_typeerror=true
close_finally_lifo_order=true
gen_running_observed_inside=true
idempotent_and_async_passthrough=true
```

![types.coroutine 协程标记与 yield from 状态机 终端实测输出截图](/images/python-types-coroutine-yield-from-generatorstate-output.png)

基础脚本十行输出全部对应可复现的内存实验。第一行 `decorator_marks_not_native_coro=true` 确认了三个并存的事实：加了装饰器的函数 `inspect.iscoroutinefunction` 返回 False（它不是 `async def` 原生协程函数），但 `inspect.isgeneratorfunction` 返回 True（它依然是普通生成器函数），同时函数代码对象 `co_flags` 按位与 `CO_ITERABLE_COROUTINE` 非零。第二行 `gen_type_and_flag_256=true` 进一步看实例：调用它得到的是 `types.GeneratorType` 实例，类型名就是 `generator`，而 `inspect.CO_ITERABLE_COROUTINE` 常量精确等于 256（十六进制 0x100），生成器代码对象标志位与 256 按位与的结果也精确等于 256。换句话说，`types.coroutine` 装饰器在普通生成器函数上并没有创造新类型，只是改写了 `__code__` 上的位标志。

第三行 `awaitable_predicate_quartet=true` 展示了全篇最反直觉的一组四元组：对同一个新生成的实例，`inspect.isawaitable(g)` 是 True，`inspect.iscoroutine(g)` 是 False，`asyncio.iscoroutine(g)` 也是 False，`hasattr(g, "__await__")` 仍是 False。为什么四个判断结果如此分裂？因为它们回答的不是同一个问题：`inspect.iscoroutine` 只承认原生协程类型实例，不认可生成器；Python 3.13 的 `asyncio.iscoroutine` 同样按协程类型集合过滤，不把带标志的生成器算作原生协程；`hasattr` 检查实例上有没有 `__await__` 方法，而普通生成器类根本没实现这个方法；只有 `inspect.isawaitable` 会把带 `CO_ITERABLE_COROUTINE` 标志的生成器识别为旧式可等待对象。第四行 `dunder_await_attribute_error=true` 证实了对它直接调用 `g.__await__()` 会抛 `AttributeError`，且这次失败调用没有消耗生成器，随后正常 `send(None)` 仍能启动。

第五到第九行把 `yield from` 步进与状态观测串成完整闭环。`yield_from_step_values=true` 验证刚创建时状态为 `GEN_CREATED`，首次 `send(None)` 返回内层第一个 yield 出的 `ask_x` 并进入 `GEN_SUSPENDED`，第二次 `send("X1")` 返回 `ask_y` 且状态仍挂起——这里 `X1` 并没有丢，而是穿过 `yield from` 被赋给了内层的 `x`。`stopiteration_value_chain=true` 验证第三次 `send("Y2")` 不再返回普通字符串，而是抛出 `StopIteration`，其 `value` 属性精确等于嵌套元组，状态随之变为 `GEN_CLOSED`。`send_non_none_on_created_typeerror=true` 补充验证在 `GEN_CREATED` 阶段传非 None 值会抛含 `non-None` 字样的 `TypeError`，失败后状态仍保持 `GEN_CREATED`，还能继续正常启动。

把四元组放进实际代码库的类型分流逻辑里，就能看出为什么很多老框架当年要自己写一层判定兼容：一个调度器如果只写 `if asyncio.iscoroutine(obj)`，会直接漏掉 `types.coroutine` 产物，因为第三项实测是 False；如果改写 `if inspect.isawaitable(obj)`，这个生成器能被放进候选分支，但紧接着框架若试图调用 `obj.__await__()` 取迭代器，又会撞上第四行验证的 `AttributeError`。反过来，如果框架用 `for x in obj` 或 `next(obj)` 把它当普通迭代器消费，它确实也能按生成器规则工作，只是那种消费方式不认识内层协程约定。这四行断言的实际价值就是告诉你：任何写着「支持协程」的通用工具函数，都必须先看它内部用的是哪一个判定谓词，不能只看文档里写了 coroutine 一词就假定它能接受所有带协程标签的对象。

第十行的清理与状态观测在另外三行中展开。`close_finally_lifo_order=true` 先启动到内层 yield 再调 `.close()`，确认关闭调用本身不抛异常、状态变为 `GEN_CLOSED`、关闭后 `next` 立即抛 `StopIteration`，并且日志列表精确为 `["inner_finally_ran", "outer_finally_ran"]`——内层 `finally` 先执行，外层 `finally` 后执行。`gen_running_observed_inside=true` 把生成器自身查询写进函数体里，实测运行过程中查询到的状态精确是字符串 `GEN_RUNNING`，挂起时外部查询为 `GEN_SUSPENDED`，跑完后变为 `GEN_CLOSED`，四个状态名至此全部集齐（注意关闭态拼写是 `CLOSED`，不是凭感觉猜的 FINISHED）。最后一行 `idempotent_and_async_passthrough=true` 说明装饰器重复装饰幂等、对原生 `async def` 原样透传，而且 `getgeneratorstate` 对不加装饰器的普通生成器同样适用。

## 常见报错与排查对照

阅读或调试带 `types.coroutine` 与 `yield from` 的老代码时，典型故障往往源于把「可等待」当成「原生协程」、把 `return` 值当成 `.send` 普通返回值，或者误用 `asyncio` 驱动只 yield 普通数据的旧生成器。下表按本机实测的异常类型与状态现象整理对照，帮助你快速定位是类型判断口径、步进参数还是收尾方式出了问题。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| AttributeError: generator object has no attribute __await__ | 对 `types.coroutine` 产物调用 `g.__await__()`，但生成器无该方法 | 改用 `yield from` 委托或手动 `.send` 步进，不要直接调 `__await__` |
| TypeError: can't send non-None value to a just-started generator | 生成器还在 `GEN_CREATED` 状态就调用 `.send` 传入非 None 值 | 首次启动统一用 `.send(None)` 或 `next()`，启动后再发业务值 |
| 普通赋值接收最后一次 send 得到异常而非返回值 | 用变量直接接最后一次 `.send` 的返回，实际生成器已抛结束异常 | 用 `try/except StopIteration as e` 捕获并读取 `e.value` 属性 |
| 把关闭状态猜成 GEN_FINISHED 导致断言失败 | 凭直觉拼写已终止状态名，与标准库枚举字符串不一致 | 关闭或耗尽后的状态字符串固定写 `GEN_CLOSED` |
| Task got bad yield 一类事件循环拒绝错误 | 把只 yield 普通字符串的旧生成器交给 `asyncio` 任务循环调度 | 验证协议用纯同步 `yield from` 步进，别直接喂给事件循环任务 |
| inspect.iscoroutine 检查为 False 被框架分支跳过 | 框架只用严格原生协程判断筛选对象，漏掉带标志的旧式生成器 | 明确区分 `isawaitable` 与 `iscoroutine` 口径，检查框架类型门槛 |
| 生成器里手动 raise StopIteration 变成 RuntimeError | 触发 PEP 479 保护：生成器内显式抛出停止异常会被转换包装 | 正常结束并传值一律写 `return 值`，不要手动抛 `StopIteration` |
| 非生成器对象调 getgeneratorstate 抛 AttributeError | 该函数内部直接读取生成器专有属性，传入普通整数或字符串不支持 | 先确认对象是生成器实例再调用，不要拿它当通用对象状态检查器 |

## 深挖 throw 异常透传、PEP 479 与装饰时机边界

进阶脚本把视角从「正常收发两步」推进到协议最底层的异常与控制流细节：`.throw()` 注入异常后内层捕获与未捕获分别怎样收场、三层嵌套 `yield from` 的清理顺序、`send(None)` 和 `next()` 的等价性、PEP 479 对手动抛停止异常的拦截，以及装饰时机对已创建生成器实例的影响。

这些点都直接决定了你在维护老框架或写底层工具库时的行为预期。尤其是 `types.coroutine` 的源码分支：对普通 Python 生成器函数它原地替换函数 `__code__` 并返回原函数；对已带原生协程或 `CO_ITERABLE_COROUTINE` 标志的函数直接返回；而对非生成器函数（普通 `def` 函数）则会落入包装器分支，语义完全不同。下面逐项对照脚本输出解释。

```python
import inspect
import types


def check_throw_handled_inner_return():
    @types.coroutine
    def inner_catch():
        try:
            yield 'it_ask'
        except ValueError as ex:
            return ('caught_inner', str(ex))
        return 'it_done'

    def outer_wrap():
        got = yield from inner_catch()
        return ('outer_got', got)

    g = outer_wrap()
    first = g.send(None)
    val = None
    try:
        g.throw(ValueError('boom'))
    except StopIteration as e:
        val = e.value
    return (first == 'it_ask' and val == ('outer_got', ('caught_inner', 'boom'))
            and inspect.getgeneratorstate(g) == 'GEN_CLOSED')


def check_throw_unhandled_closes_chain():
    refs = []

    def inner_open():
        try:
            yield 'inner_open'
        finally:
            refs.append('inner_cleaned')

    def outer_open():
        try:
            yield from inner_open()
        finally:
            refs.append('outer_cleaned')

    g = outer_open()
    g.send(None)
    err_type, err_msg = None, None
    try:
        g.throw(RuntimeError('rboom'))
    except RuntimeError as e:
        err_type, err_msg = type(e).__name__, str(e)
    return (err_type == 'RuntimeError' and err_msg == 'rboom'
            and refs == ['inner_cleaned', 'outer_cleaned']
            and inspect.getgeneratorstate(g) == 'GEN_CLOSED')


def check_three_level_close_lifo():
    log = []

    def level3():
        try:
            yield 'l3'
        finally:
            log.append('l3_fin')

    def level2():
        try:
            yield from level3()
        finally:
            log.append('l2_fin')

    def level1():
        try:
            yield from level2()
        finally:
            log.append('l1_fin')

    g = level1()
    y = g.send(None)
    g.close()
    return y == 'l3' and log == ['l3_fin', 'l2_fin', 'l1_fin'] and inspect.getgeneratorstate(g) == 'GEN_CLOSED'


def check_send_none_injects_none_value():
    def inner():
        x = yield 'ask_x'
        return ('inner_got', x)

    def outer():
        r = yield from inner()
        return ('outer_got', r)

    g1 = outer()
    g2 = outer()
    g3 = outer()
    try:
        g1.send(None)
        g2.send(None)
        val1, val2 = None, None
        try:
            g1.send(None)
        except StopIteration as e:
            val1 = e.value
        try:
            next(g2)
        except StopIteration as e:
            val2 = e.value
        try:
            g3.send(0)
            early_zero_failed = False
        except TypeError:
            early_zero_failed = True
        still_created = inspect.getgeneratorstate(g3) == 'GEN_CREATED'
        return (val1 == ('outer_got', ('inner_got', None))
                and val2 == ('outer_got', ('inner_got', None))
                and early_zero_failed and still_created)
    finally:
        g1.close()
        g2.close()
        g3.close()


def check_pep479_explicit_stopiteration_runtimeerror():
    def bad():
        yield 'x'
        raise StopIteration('manual')

    def good_inner():
        yield 'y'
        return 'explicit_return_ok'

    def good_outer():
        got = yield from good_inner()
        return ('wrapped', got)

    b = bad()
    b.send(None)
    err = None
    try:
        b.send(None)
    except RuntimeError as e:
        err = e

    go = good_outer()
    s1 = go.send(None)
    val = None
    try:
        go.send(None)
    except StopIteration as e:
        val = e.value

    return (isinstance(err, RuntimeError) and str(err) == 'generator raised StopIteration'
            and isinstance(err.__cause__, StopIteration)
            and inspect.getgeneratorstate(b) == 'GEN_CLOSED'
            and s1 == 'y' and val == ('wrapped', 'explicit_return_ok')
            and inspect.getgeneratorstate(go) == 'GEN_CLOSED')


def check_inner_return_transitions_to_next_yield():
    def inner():
        yield 'a'
        return 'IN_RET'

    def outer():
        got = yield from inner()
        nxt = yield ('outer_own:' + got)
        return ('DONE', nxt)

    g = outer()
    try:
        s0 = inspect.getgeneratorstate(g)
        y1 = g.send(None)
        y2 = g.send('anything')
        s1 = inspect.getgeneratorstate(g)
        val = None
        try:
            g.send('bye')
        except StopIteration as e:
            val = e.value
        s2 = inspect.getgeneratorstate(g)
        return (s0 == 'GEN_CREATED' and y1 == 'a' and y2 == 'outer_own:IN_RET'
                and s1 == 'GEN_SUSPENDED' and val == ('DONE', 'bye') and s2 == 'GEN_CLOSED')
    finally:
        g.close()


def check_getgeneratorstate_boundaries():
    def plain():
        yield 1

    g = plain()
    s0 = inspect.getgeneratorstate(g)
    g.send(None)
    s1 = inspect.getgeneratorstate(g)
    g.close()
    s2 = inspect.getgeneratorstate(g)

    non_gen_attr_err = False
    try:
        inspect.getgeneratorstate(123)
    except AttributeError:
        non_gen_attr_err = True

    return (s0 == 'GEN_CREATED' and s1 == 'GEN_SUSPENDED' and s2 == 'GEN_CLOSED'
            and non_gen_attr_err)


def check_non_callable_coroutine_typeerror():
    msgs = []
    for bad in (123, None, 'str'):
        try:
            types.coroutine(bad)
        except TypeError as e:
            msgs.append(str(e))
        else:
            return False
    return msgs == ['types.coroutine() expects a callable'] * 3


def check_non_generator_function_wrapper_passthrough():
    def plain_no_yield():
        return 42

    deco = types.coroutine(plain_no_yield)
    res = deco()
    return (deco is not plain_no_yield and callable(deco) and res == 42
            and type(res) is int and not hasattr(res, 'send'))


def check_pre_decoration_generator_keeps_old_code_flag():
    def fn():
        yield 'a'

    g_old = fn()
    ret = types.coroutine(fn)
    g_new = fn()
    try:
        return (ret is fn
                and (g_old.gi_code.co_flags & 256) == 0 and inspect.isawaitable(g_old) is False
                and (g_new.gi_code.co_flags & 256) == 256 and inspect.isawaitable(g_new) is True
                and g_old.gi_code is not g_new.gi_code)
    finally:
        g_old.close()
        g_new.close()


CHECKS = [
    ('throw_handled_inner_return', check_throw_handled_inner_return),
    ('throw_unhandled_closes_chain', check_throw_unhandled_closes_chain),
    ('three_level_close_lifo', check_three_level_close_lifo),
    ('send_none_injects_none_value', check_send_none_injects_none_value),
    ('pep479_explicit_stopiteration_runtimeerror', check_pep479_explicit_stopiteration_runtimeerror),
    ('inner_return_transitions_to_next_yield', check_inner_return_transitions_to_next_yield),
    ('getgeneratorstate_boundaries', check_getgeneratorstate_boundaries),
    ('non_callable_coroutine_typeerror', check_non_callable_coroutine_typeerror),
    ('non_generator_function_wrapper_passthrough', check_non_generator_function_wrapper_passthrough),
    ('pre_decoration_generator_keeps_old_code_flag', check_pre_decoration_generator_keeps_old_code_flag),
]

results = []
for name, fn in CHECKS:
    try:
        results.append((name, bool(fn())))
    except Exception:
        results.append((name, False))

assert len(results) == 10 and len({k for k, _ in results}) == 10
assert all(v for _, v in results), [k for k, v in results if not v]
for name, _ in results:
    print(f"{name}=true")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
throw_handled_inner_return=true
throw_unhandled_closes_chain=true
three_level_close_lifo=true
send_none_injects_none_value=true
pep479_explicit_stopiteration_runtimeerror=true
inner_return_transitions_to_next_yield=true
getgeneratorstate_boundaries=true
non_callable_coroutine_typeerror=true
non_generator_function_wrapper_passthrough=true
pre_decoration_generator_keeps_old_code_flag=true
```

前两行讲 `.throw()` 的双向去向。`throw_handled_inner_return=true` 中内层在 `try` 里 `yield` 后用 `except ValueError` 接住外层 `.throw` 投来的异常并 `return` 一个元组：内层 `return` 转成携带该元组的 `StopIteration`，被 `yield from` 拦截并求值为该元组，外层拿到结果后继续执行 `return` 把值再包一层——所以外层调用 `.throw` 最终抛出的不是 `ValueError`，而是 `StopIteration` 且 `value` 精确为外层打包后的二元组，生成器状态变成 `GEN_CLOSED`。相反，`throw_unhandled_closes_chain=true` 里 `RuntimeError` 内外层都没捕获：它直接穿过 `.throw()` 抛给调用者，消息精确为 `rboom`，同时内外层 `finally` 按内先外后顺序各记录一次清理日志，生成器同样因未捕获异常而进入 `GEN_CLOSED`。这两行给出清晰对照：被捕获的业务异常可以继续走 return 收尾流程，未捕获异常则直接终止整个生成器栈。

第三、四、五行深入步进与关闭细节。`three_level_close_lifo=true` 用三层嵌套 `yield from` 验证 `.close()` 从最内层 `level3` 的 `finally` 一路向外执行到 `level1`，日志精确为内中外顺序——这套机制和嵌套 `with` 语句退出时先内后外释放资源完全一致，说明内层占用的临时子资源总会先于外层主资源释放。`send_none_injects_none_value=true` 验证恢复值送入规则：第二次 `.send(None)` 与 `next()` 等价，会把 Python 的 `None` 赋给内层 yield 左侧的变量，因此内层收到的值就是 `None` 而非上一个字符串；同时对一个刚创建还没启动的生成器执行 `.send(0)` 也抛 `TypeError`，尽管数字 0 在布尔上下文里是假值——这证明底层判断条件严格是「值是否为 None」，而不是「值是否为假」。`inner_return_transitions_to_next_yield=true` 则展示当内层 `return` 之后外层还有自己的 `yield` 时会发生什么：一次 `.send` 调用可以连续跨越「恢复内层、内层返回、`yield from` 求值完成、外层继续执行到下一个 yield」多个步骤，直接把外层自己的 yield 字符串交出来，状态仍是 `GEN_SUSPENDED`。

第六行 `pep479_explicit_stopiteration_runtimeerror=true` 是写生成器代码必须知道的 PEP 479 保护机制。脚本里内层生成器显式执行 `raise StopIteration("manual")` 想提前结束，结果 `.send` 抛出的却是 `RuntimeError`，消息精确为 `generator raised StopIteration`，且异常的 `__cause__` 链原始异常仍是 `StopIteration`，生成器状态变为 `GEN_CLOSED`。原因是从 Python 3.7 起，生成器帧内部显式抛出 `StopIteration` 会被解释器自动改写为 `RuntimeError` 以防停止信号被意外吞掉；而正常写 `return "explicit_return_ok"` 走编译器的正常返回通道，经 `yield from` 委托时返回字符串值能完整无误地交到外层变量里。排错时一旦看到 `generator raised StopIteration`，就去全局搜索代码里手写的 `raise StopIteration`。

最后四行补齐 `types.coroutine` 函数本身与 `getgeneratorstate` 的边界。`getgeneratorstate_boundaries=true` 证明普通不加装饰器的生成器三态转换完全相同，而给 `inspect.getgeneratorstate` 传整数 `123` 抛的是 `AttributeError`（内部访问 `gi_running` 等属性失败）而非 `TypeError`。`non_callable_coroutine_typeerror=true` 验证给 `types.coroutine` 传 `123`、`None` 或字符串等非可调用对象时，统一抛 `TypeError` 且消息精确为 `types.coroutine() expects a callable`。`non_generator_function_wrapper_passthrough=true` 揭示一个源码冷知识：对一个不含 yield 的普通 `def` 函数（返回整数 42）使用装饰器，函数体没有生成器标志位，装饰器会走末尾的 `wrapped` 包装分支，返回的是新包装函数（`deco is not` 原函数），调用它时原样执行并直接返回整数 42——不会变成生成器，也没有 `.send` 方法。最后一行 `pre_decoration_generator_keeps_old_code_flag=true` 则利用「原地替换函数 `__code__` 为新代码对象」这一事实，验证装饰前已经创建好的生成器实例仍持有旧代码对象（无 256 位、`isawaitable` 为 False），装饰后新调用的实例才带 256 位且 `isawaitable` 为 True：同一个函数名下，新旧实例的标志位状态可以不一样。

## 注意事项与适用边界

- 现代新业务异步代码优先用 `async def` 与 `await`；`types.coroutine` 主要用于阅读维护旧式生成器式协程、理解协议演进，不要在新代码里拿它替代原生协程写法。
- `isawaitable` 为 True 不代表有 `__await__` 方法：产物仍是生成器，两个 `iscoroutine` 判定都返回 False。
- 生成器 `return` 的值只出现在外层 `StopIteration.value` 属性里；最后一次 `.send` 用普通变量赋值接收会抛异常，必须捕获 `StopIteration` 读取属性。
- `types.coroutine` 原地修改函数的代码对象 `__code__`：装饰之前已创建的生成器实例保留旧代码对象，不具 256 标志位，只有装饰后新创建的实例才被标记。

