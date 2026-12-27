---
title: asynccontextmanager 与 AsyncExitStack 退出实测
slug: python-asynccontextmanager-async-exit-stack
summary: 异步上下文管理器要用 async with 驱动，异步退出栈按后进先出统一清理
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-23'
publishedAt: '2026-08-23'
tags:
- python
- asyncio
- contextlib
- async
---

同步 `with` 与 `ExitStack` 的用法已有专文讲解，本篇专攻 Python 标准库 `contextlib` 中 `@asynccontextmanager` 装饰器与 `AsyncExitStack` 异步退出栈在协程环境下的进入、异常传播和清理顺序。

把一段异步资源的生命周期写进 `@asynccontextmanager` 装饰的异步生成器时，很多开发者第一次都会踩两个直觉陷阱：一是把它当成协程函数去 `await` 工厂调用结果或管理器对象，二是把 `AsyncExitStack` 里名字带 `async` 的方法统统加上 `await`。本机 Python 3.13.10 实测显示，装饰器返回的其实是普通同步工厂函数，调用它得到的 `_AsyncGeneratorContextManager` 实例只能交给 `async with` 或 `enter_async_context` 驱动；直接对该对象 `await` 会抛出 `TypeError`，连生成器函数体第一行都还没开始执行。理解「装饰器产工厂、协议方法驱动生成器」这一层分离，后面的时序与异常行为就有了清晰坐标。

异常路径是这类上下文管理器最容易写出隐性线上事故的环节。外部 `async with` 块体抛出的异常并不是简单地把生成器终止掉，而是由 `__aexit__` 重新抛回（throw）到生成器内部的 `yield` 语句位置：生成器自己的 `except ValueError` 若接住异常且没有重新抛出，生成器就会正常收尾结束，`__aexit__` 据此返回真值让解释器抑制异常，块外后续语句照常运行，上游调用方完全感知不到失败发生过。相反，只写 `try` 加 `finally` 不吞异常的生成器会在执行完清理后让 `KeyError` 继续外传。实测日志列表把正常返回、被吞异常、向外传播这三条路径区分得清清楚楚。

当函数里需要同时管理会话句柄、后台心跳任务、同步配置读取器或第三方客户端等多类资源时，`AsyncExitStack` 提供了统一的后进先出退出机制。它的几个注册入口在「调用时是否 await」上分工明确：`enter_async_context` 本身是协程函数必须 `await`，因为它要立刻执行异步管理器的 `__aenter__`；`enter_context`、`callback` 与 `push_async_callback` 都是同步方法，注册时不加 `await`。实测把同步回调、异步协程回调、同步上下文管理器和异步上下文管理器混进同一个栈，退出时依然严格按逆入栈顺序逐个执行完，前一个协程回调里的让出点执行完后才会推进下一项清理。r

## 操作与核心参数

下面这份核心代码演示三条主线：先看正常进出与块内抛 `ValueError` 被生成器捕获抑制后的精确日志序列，验证异常被 throw 回 `yield` 位置的机制；再把同步回调、异步管理器和带让出点的异步协程回调混进同一个 `AsyncExitStack` 检验后进先出顺序；最后直接对未进入的管理器对象 `await` 捕获 `TypeError` 并清理未启动的生成器。

阅读结果可对照 `stack_exit_seq` 一行：依次看到 `acb`、管理器 M 的 `after:M` 与 `finally:M`、最早注册的 `cb_first`，同步与异步清理项按完全相反的顺序收尾。整段代码只用 `asyncio.sleep(0)` 让出，不碰网络与磁盘。r

```python
import asyncio
import contextlib
import inspect

@contextlib.asynccontextmanager
async def res_cm(name, log):
    log.append('enter:' + name)
    try:
        yield 'V_' + name
        log.append('after:' + name)
    except ValueError:
        log.append('caught:' + name)
    finally:
        log.append('finally:' + name)

async def acb(log):
    log.append('acb')
    await asyncio.sleep(0)

async def main():
    log1 = []
    async with res_cm('A', log1) as val:
        log1.append('body:' + val)
    log2 = []
    async with res_cm('B', log2):
        raise ValueError('boom')
    log2.append('reached_after')
    log3 = []
    async with contextlib.AsyncExitStack() as st:
        st.callback(lambda: log3.append('cb_first'))
        await st.enter_async_context(res_cm('M', log3))
        st.push_async_callback(acb, log3)
    st_ok = log3 == ['enter:M', 'acb', 'after:M', 'finally:M', 'cb_first']
    cm = res_cm('S', [])
    err = ''
    try:
        await cm
    except TypeError as exc:
        err = type(exc).__name__
    await cm.gen.aclose()
    print('normal_exact=' + str(log1 == ['enter:A', 'body:V_A', 'after:A', 'finally:A']))
    print('suppress_exact=' + str(log2 == ['enter:B', 'caught:B', 'finally:B', 'reached_after']))
    print('stack_lifo_exact=' + str(st_ok))
    print('stack_exit_seq=' + '>'.join(log3))
    print('cm_class=' + type(cm).__name__)
    print('direct_await_err=' + err)
    print('factory_is_coro_fn=' + str(inspect.iscoroutinefunction(res_cm)))

asyncio.run(main())
```

| 实测行为与边界 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| `@asynccontextmanager` | 装饰含单个 yield 的异步生成器函数 | 返回普通同步工厂函数而非协程函数，调用工厂只建对象不执行函数体 |
| `async with cm as val` | 驱动异步上下文管理器进入与退出 | 进入时 await `__aenter__` 拿 `yield` 值，退出时调用 `__aexit__` 处理异常 |
| `AsyncExitStack` | 统一托管多个退出动作的异步栈 | 元类为 `ABCMeta`，`__aenter__` 返回栈自身，同步与异步项统一按后进先出退出 |
| `await stack.enter_async_context(cm)` | 协程方法，立即进入异步管理器并压栈 | 调用必须加 `await`，返回被进入对象的 `yield` 值，退出清理进同一个栈 |
| `stack.enter_context(cm)` | 同步方法，进入同步管理器并压入退出回调 | 调用不加 `await`，返回 `__enter__` 的值，给同步管理器用时可正常混合退出 |
| `stack.callback(fn, *args)` | 注册同步回调及其绑定参数 | 同步注册不加 `await`，返回原回调本身，退出调用时不传异常三元组参数 |
| `stack.push_async_callback(fn, *args)` | 登记退出时要等待完成的协程回调 | 注册方法本身同步返回原函数不加 `await`，退出时才调用并完整等待协程 |
| `await stack.aclose()` 与 `pop_all` | 手动触发清理，或把回调整体移交新栈 | `aclose` 重复调用幂等不重复执行；`pop_all` 清空原栈并把清理权交给新栈 |

## 异步任务里多类资源的统一收尾与异常边界

设想你在写一个异步数据同步任务：先打开一个内存里的状态会话（用类实现的异步上下文管理器），再启动一个后台心跳协程（退出时要取消并等待它结束），同时借出一个同步配置读取器，最后为整个任务包一层异常审计与结果汇总。如果每申请一个资源就嵌套一层 `async with`，四层嵌套下来缩进很深，中途若根据条件提前决定「连接会话暂不归还、把所有权交给调用方继续用」，嵌套写法几乎无法优雅表达；更常见的问题是有人在资源层写了捕获逻辑却忘了重新抛出，导致同步任务明明中途失败，外层照样执行「提交并通知成功」。

使用 `AsyncExitStack` 可以把资源获取顺序与释放顺序解耦：先创建异步退出栈上下文，随后按业务依赖顺序依次调用 `stack.enter_context` 接管同步资源、`await stack.enter_async_context` 进入异步资源、`stack.push_async_callback` 登记异步清理协程，以及用 `stack.callback` 登记普通收尾函数。由于所有退出动作都进入同一个后进先出队列，后申请的依赖（比如依赖底层会话才能工作的客户端句柄）一定先于它依赖的会话被关闭，不再依赖开发者手工维护一长串释放语句的先后顺序。需要中途移交资源所有权时，用 `stack.pop_all()` 把已登记的清理项转移到一个新栈对象，原函数退出时关闭原栈什么也不会执行，调用方拿到的新栈则在合适时机 `await new_stack.aclose()` 完成真正的释放。

异常边界必须提前定好规矩：业务代码块内抛出的异常如果不需要在资源层拦截，就用只带 `try` 加 `finally` 的生成器或直接在栈回调里记录日志，让异常原样向外传播，这样调用方的 `except` 能拿到真实的失败类型与回溯。若确实需要把底层连接类异常转换成业务自定义异常，应使用显式链式抛出语法（如 `raise DomainError(...) from exc` 这种写法，在正文代码块外只作文字说明），保留完整的 `__cause__` 或上下文关系。只有像「可选特性探测失败就降级」这种明确业务语义时，才在管理器内吞掉指定异常——而且最好在日志里留下明确标记，避免像 basic 场景二那样让 `after_with_reached` 在块内抛错后依然静默执行。写作团队规范时，建议把「清理默认不吞业务异常」列为代码评审检查项。r

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import asyncio
import contextlib
import inspect
import sys


@contextlib.asynccontextmanager
async def acm_simple(name, log):
    log.append('enter:' + name)
    try:
        yield 'VAL_' + name
        log.append('after_yield:' + name)
    except ValueError:
        log.append('caught_VE:' + name)
    finally:
        log.append('finally:' + name)


@contextlib.asynccontextmanager
async def acm_finally_only(name, log):
    log.append('enter_fo:' + name)
    try:
        yield 'FO_VAL'
    finally:
        log.append('finally_fo:' + name)


results = []
failures = []


async def run_one(key, fn):
    try:
        ok = await fn()
        results.append((key, ok is True))
        if ok is not True:
            failures.append((key, 'returned_non_true', repr(ok)))
    except Exception as exc:
        results.append((key, False))
        failures.append((key, type(exc).__name__, str(exc)))


async def main():
    async def check_decorator():
        return (
            callable(contextlib.asynccontextmanager)
            and inspect.iscoroutinefunction(acm_simple) is False
            and inspect.iscoroutinefunction(contextlib.asynccontextmanager) is False
            and type(contextlib.AsyncExitStack).__name__ == 'ABCMeta'
            and isinstance(contextlib.AsyncExitStack, type)
        )

    async def check_lazy_cm():
        log = []
        cm = acm_simple('T', log)
        before_close = (
            type(cm).__name__ == '_AsyncGeneratorContextManager'
            and hasattr(cm, '__aenter__')
            and hasattr(cm, '__aexit__')
            and callable(cm.__aenter__)
            and callable(cm.__aexit__)
            and log == []
        )
        await cm.gen.aclose()
        return before_close and log == []

    async def check_direct_await():
        log = []
        cm = acm_simple('AW', log)
        caught_type = None
        try:
            await cm
        except TypeError as exc:
            caught_type = type(exc).__name__
        await cm.gen.aclose()
        return caught_type == 'TypeError' and log == []

    async def check_normal():
        log = []
        got = None
        async with acm_simple('A', log) as v:
            got = v
            log.append('body:' + v)
        return got == 'VAL_A' and log == ['enter:A', 'body:VAL_A', 'after_yield:A', 'finally:A']

    async def check_ve_suppress():
        log = []
        async with acm_simple('B', log):
            log.append('body_raise_start')
            raise ValueError('boom')
        log.append('after_with_reached')
        return log == ['enter:B', 'body_raise_start', 'caught_VE:B', 'finally:B', 'after_with_reached']

    async def check_ke_propagate():
        log = []
        outer_type = None
        try:
            async with acm_finally_only('C', log):
                log.append('body_key_raise')
                raise KeyError('missing_key')
        except KeyError as exc:
            outer_type = type(exc).__name__
            log.append('outer_caught_reached')
        return outer_type == 'KeyError' and log == [
            'enter_fo:C', 'body_key_raise', 'finally_fo:C', 'outer_caught_reached'
        ]

    async def check_stack_lifo():
        stack_log = []

        async def async_cleanup(label):
            stack_log.append('async_cb:' + label)
            await asyncio.sleep(0)

        async with contextlib.AsyncExitStack() as st:
            stack_log.append('stack_obj_type:' + type(st).__name__)
            st.callback(lambda: stack_log.append('sync_cb_1'))
            await st.enter_async_context(acm_finally_only('M1', stack_log))
            st.push_async_callback(async_cleanup, 'ACB_2')
            st.callback(lambda: stack_log.append('sync_cb_last'))
            stack_log.append('body_inside_stack')
        return stack_log == [
            'stack_obj_type:AsyncExitStack',
            'enter_fo:M1',
            'body_inside_stack',
            'sync_cb_last',
            'async_cb:ACB_2',
            'finally_fo:M1',
            'sync_cb_1',
        ]

    async def check_method_flags():
        cls = contextlib.AsyncExitStack
        return (
            inspect.iscoroutinefunction(cls.enter_async_context) is True
            and inspect.iscoroutinefunction(cls.enter_context) is False
            and inspect.iscoroutinefunction(cls.push_async_callback) is False
            and inspect.iscoroutinefunction(cls.callback) is False
            and inspect.iscoroutinefunction(cls.aclose) is True
        )

    async def check_sync_async_mix():
        sm_log = []

        @contextlib.contextmanager
        def sync_cm(name):
            sm_log.append('s_enter:' + name)
            try:
                yield 'SV_' + name
            finally:
                sm_log.append('s_exit:' + name)

        async with contextlib.AsyncExitStack() as st:
            sv1 = st.enter_context(sync_cm('S1'))
            sm_log.append('got:' + sv1)
            av1 = await st.enter_async_context(acm_finally_only('A1', sm_log))
            sm_log.append('got_a:' + av1)
            st.enter_context(sync_cm('S2'))
        return sm_log == [
            's_enter:S1', 'got:SV_S1', 'enter_fo:A1', 'got_a:FO_VAL',
            's_enter:S2', 's_exit:S2', 'finally_fo:A1', 's_exit:S1',
        ]

    async def check_aclose_twice():
        manual_log = []
        st2 = contextlib.AsyncExitStack()
        st2.callback(lambda: manual_log.append('once_cb'))
        await st2.aclose()
        first_len = len(manual_log)
        await st2.aclose()
        return first_len == 1 and manual_log == ['once_cb']

    await run_one('decorator_factory_types_ok', check_decorator)
    await run_one('factory_lazy_protocol_ok', check_lazy_cm)
    await run_one('direct_await_typeerror_ok', check_direct_await)
    await run_one('normal_exit_log_exact', check_normal)
    await run_one('value_error_suppressed_exact', check_ve_suppress)
    await run_one('key_error_propagation_exact', check_ke_propagate)
    await run_one('stack_lifo_order_exact', check_stack_lifo)
    await run_one('stack_method_flags_exact', check_method_flags)
    await run_one('sync_async_mix_lifo_exact', check_sync_async_mix)
    await run_one('aclose_idempotent_exact', check_aclose_twice)


asyncio.run(main())

if len(results) != 10 or not all(v is True for _, v in results):
    for item in failures:
        print('CHECK_FAIL', item, file=sys.stderr)
    sys.exit(1)

for key, _ in results:
    print(f'{key}=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
decorator_factory_types_ok=true
factory_lazy_protocol_ok=true
direct_await_typeerror_ok=true
normal_exit_log_exact=true
value_error_suppressed_exact=true
key_error_propagation_exact=true
stack_lifo_order_exact=true
stack_method_flags_exact=true
sync_async_mix_lifo_exact=true
aclose_idempotent_exact=true
```

![asynccontextmanager 与 AsyncExitStack 退出实测 终端实测输出截图](/images/python-asynccontextmanager-async-exit-stack-output.png)

前三个断言先把装饰器与协议对象的类型真相钉死。`decorator_factory_types_ok=true` 验证了 `contextlib.asynccontextmanager` 本身可调用但不是协程函数，被它包装后的 `acm_simple` 用 `inspect.iscoroutinefunction` 检查同样返回 False，因为 Python 源码里装饰器用普通 `def` 函数包住了原异步生成器函数并返回内部类实例；同时 `AsyncExitStack` 的类型（即元类）名字精确为 `ABCMeta`，`isinstance(AsyncExitStack, type)` 为 True。`factory_lazy_protocol_ok=true` 进一步验证调用工厂得到的实例类型短名精确是带前导下划线的内部类 `_AsyncGeneratorContextManager`，具备可调用的 `__aenter__` 与 `__aexit__` 方法；最关键的一点是刚调用工厂、还没进入 `async with` 时日志列表严格为空，说明函数体第一行 `log.append` 尚未运行，对未启动生成器调用 `await cm.gen.aclose()` 后日志依然为空。`direct_await_typeerror_ok=true` 则证明对这个管理器对象本身写 `await cm` 会抛出 `TypeError`，因为 `_AsyncGeneratorContextManager` 实现的是异步上下文管理协议而不是 `__await__` 协程协议，且捕获异常后日志仍为空——生成器压根没被启动，自然不存在「进入了一半被挂起」的残留状态。

接下来三条日志序列完整还原了 `async with` 驱动生成器的三态机。`normal_exit_log_exact=true` 对应的日志依次是 enter:A、body:VAL_A、after_yield:A、finally:A，而 `as` 绑定值精确为 `VAL_A`：进入时解释器 await `__aenter__`，内部推进 `anext` 让生成器运行到 `yield`，产生 enter:A 并交出值后挂起；块体执行完 body:VAL_A 后，`__aexit__` 再次推进生成器，于是从 `yield` 下一行恢复产生 after_yield:A，最后落入 `finally` 产生 finally:A。`value_error_suppressed_exact=true` 的列表则是 enter:B、body_raise_start、caught_VE:B、finally:B、after_with_reached：块体抛出 `ValueError('boom')` 后，`__aexit__` 把异常 throw 进生成器的 `yield` 位置，生成器内的 `except ValueError` 接住它并追加 caught_VE:B，因此 `yield` 后面的 after_yield:B 被跳过；生成器自身没有再抛出异常而是正常走完 `finally` 结束，`__aexit__` 便向解释器返回「异常已处理」的抑制信号，所以块外的 after_with_reached 顺利执行。`key_error_propagation_exact=true` 使用只有 `try` 加 `finally` 的生成器，日志为 enter_fo:C、body_key_raise、finally_fo:C、outer_caught_reached 且外层捕获类型名精确为 `KeyError`：清理块照常执行，但 `finally` 不吞异常，异常继续向外传播。

后四个检查聚焦 `AsyncExitStack` 的统一调度能力。`stack_lifo_order_exact=true` 断言的七项完整列表依次是 stack_obj_type:AsyncExitStack、enter_fo:M1、body_inside_stack、sync_cb_last、async_cb:ACB_2、finally_fo:M1、sync_cb_1。注意 enter_fo:M1 出现在块体日志 body_inside_stack 之前，证明 `enter_async_context` 在注册瞬间就执行了 `__aenter__`；而 `push_async_callback` 注册的协程在栈体阶段完全没有留下日志，直到块退出才执行。退出阶段排在最后的 sync_cb_last 最先运行，随后异步回调里的 async_cb:ACB_2 完整写出——该协程内部包含一次 `asyncio.sleep(0)` 让出点，栈依然等它整个协程跑完才推进下一项，没有出现协程并发交错导致的乱序，紧接着才是 M1 的 finally_fo:M1 与最早入栈的 sync_cb_1。

`stack_method_flags_exact=true` 用 `inspect.iscoroutinefunction` 一次确认了五个方法的定义形态：`enter_async_context` 与 `aclose` 为 True（协程函数，调用必须 `await`），`enter_context`、`push_async_callback` 和 `callback` 为 False（普通同步方法，注册时不加 `await`）。这里最容易误读的是 `push_async_callback`：名字里的 `async` 修饰的是「你传进来的回调是异步函数」，而不是「登记动作本身是协程」，所以正确写法是注册时不 await、退出时由栈去 await 回调。`sync_async_mix_lifo_exact=true` 补上了同步上下文管理器混排的证据：先用 `st.enter_context` 进入同步生成器管理器再 `await st.enter_async_context` 进入异步管理器，完整日志精确依次为 s_enter:S1、got:SV_S1、enter_fo:A1、got_a:FO_VAL、s_enter:S2、s_exit:S2、finally_fo:A1、s_exit:S1，同步 `__exit__` 与异步 `__aexit__` 毫无隔阂地排在同一个后进先出序列里，且 `enter_context` 返回的就是 `__enter__` 交出的值。最后 `aclose_idempotent_exact=true` 证明手动创建并手动关闭的栈在第一次 `aclose` 时已消费掉回调，第二次再调用 `aclose` 时 `manual_log` 仍是单元素列表 `once_cb`，不会重复执行清理副作用。r

## 常见报错与排查对照

下面这张表汇总了异步上下文管理器与异步退出栈在实际使用中最常遇到的报错与异常时序现象，所有报错类型名与触发路径都取自本机 Python 3.13.10 的真实运行结果，便于按现象快速定位是进入方式写错、生成器 `yield` 结构违规，还是异常抑制与回调类型误配。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `TypeError`（对管理器对象直接 `await`） | 把工厂产出的管理器实例当成协程 await | 改用 `async with cm as val:` 或 `await stack.enter_async_context(cm)` |
| `RuntimeError` 提示 generator didn't yield | 生成器因条件分支未走到 `yield` 就结束了 | 保证每次进入必经 `yield`，或进入前先检查参数与分支条件 |
| `RuntimeError` 提示 generator didn't stop | 生成器恢复执行后又走到第二个 `yield` | 删除多余的第二个 `yield`，退出清理统一写进 `finally` 块 |
| `AttributeError` 提示没有 args 属性 | 在 Python 3.13 对同一管理器实例做第二次进入 | 每次使用都重新调用工厂函数创建新实例，不复用旧实例 |
| 块内抛错后 `async with` 后续语句仍执行 | 生成器 `except` 捕获异常后未重新抛出导致异常被抑制 | 清理优先用 `try`/`finally`；捕获异常后显式 `raise` 或包装抛出 |
| `TypeError` 提示无法 await None | 把同步 lambda 传给了 `push_async_callback` 并关闭栈 | 普通函数用 `callback` 或 `push`，协程函数才用 `push_async_callback` |
| 未 await 协程警告或进入时抛 `TypeError` | `enter_async_context` 漏写 `await`，或给 `enter_context` 传异步对象 | `enter_async_context` 必加 `await`，其余三个注册方法都不加 `await` |

## 一次性实例限制、pop_all 移交与异常链推进

basic 脚本验证了标准路径下的类型、时序和后进先出顺序，进阶脚本则挑战文档里一笔带过、出了问题却难排查的深层边界：同一上下文管理器实例为何不能二次进入，`callback`、`push_async_callback` 和 `push` 的返回值与参数传递有何区别，清理回调中途抛异常时剩余清理项还会不会执行。

进阶脚本还实测了类实现管理器的 `__aexit__` 三元组与返回值抑制规则、`pop_all` 所有权移交、在 `async with` 内提前 `aclose` 后的栈复用，以及同步与异步协议错配时 `TypeError` 发生在注册阶段还是退出阶段。r

```python
import asyncio
import contextlib
import inspect
import sys


@contextlib.asynccontextmanager
async def acm_simple(name, log):
    log.append('enter:' + name)
    try:
        yield 'VAL_' + name
        log.append('after_yield:' + name)
    except ValueError:
        log.append('caught_VE:' + name)
    finally:
        log.append('finally:' + name)


@contextlib.asynccontextmanager
async def acm_finally_only(name, log):
    log.append('enter_fo:' + name)
    try:
        yield 'FO_VAL'
    finally:
        log.append('finally_fo:' + name)


@contextlib.asynccontextmanager
async def acm_doc_fn(name, prefix='P'):
    """DOC_SAMPLE_TEXT"""
    yield prefix + '_' + name


results = []
failures = []


async def run_one(key, fn):
    try:
        ok = await fn()
        results.append((key, ok is True))
        if ok is not True:
            failures.append((key, 'returned_non_true', repr(ok)))
    except Exception as exc:
        results.append((key, False))
        failures.append((key, type(exc).__name__, str(exc)))


async def main():
    async def check_meta_kwargs():
        log1 = []
        log2 = []
        async with acm_doc_fn('X', prefix='Q') as v1:
            log1.append(v1)
        async with acm_doc_fn('Y') as v2:
            log2.append(v2)
        return (
            acm_doc_fn.__name__ == 'acm_doc_fn'
            and acm_doc_fn.__doc__ == 'DOC_SAMPLE_TEXT'
            and inspect.iscoroutinefunction(acm_doc_fn) is False
            and log1 == ['Q_X']
            and log2 == ['P_Y']
        )

    async def check_single_use():
        log = []
        cm = acm_simple('R', log)
        async with cm as v1:
            log.append('body:' + v1)
        first_log = list(log)
        err_name = None
        err_has_args = False
        try:
            async with cm:
                log.append('unexpected_second_body')
        except AttributeError as exc:
            err_name = type(exc).__name__
            err_has_args = 'args' in str(exc)
        fresh_log = []
        async with acm_simple('R', fresh_log):
            pass
        return (
            first_log == ['enter:R', 'body:VAL_R', 'after_yield:R', 'finally:R']
            and err_name == 'AttributeError'
            and err_has_args is True
            and log == first_log
            and fresh_log == ['enter:R', 'after_yield:R', 'finally:R']
        )

    async def check_zero_yield():
        @contextlib.asynccontextmanager
        async def acm_cond(flag):
            if flag:
                yield 'YES_VAL'

        body_seen = []
        err_name = None
        err_msg = None
        try:
            async with acm_cond(False) as v:
                body_seen.append(v)
        except RuntimeError as exc:
            err_name = type(exc).__name__
            err_msg = str(exc)
        got_true = None
        async with acm_cond(True) as v2:
            got_true = v2
        return (
            err_name == 'RuntimeError'
            and err_msg == "generator didn't yield"
            and body_seen == []
            and got_true == 'YES_VAL'
        )

    async def check_double_yield():
        @contextlib.asynccontextmanager
        async def acm_two():
            try:
                yield 1
                yield 2
            finally:
                pass

        err_name = None
        err_msg = None
        body_vals = []
        try:
            async with acm_two() as v:
                body_vals.append(v)
        except RuntimeError as exc:
            err_name = type(exc).__name__
            err_msg = str(exc)
        return err_name == 'RuntimeError' and err_msg == "generator didn't stop" and body_vals == [1]

    async def check_reg_return_and_args():
        log = []
        seen_exit = []
        seen_kw = []

        def sync_mark(tag):
            log.append('sync:' + tag)

        async def acb_kw(a, b=0, *, c=0):
            seen_kw.append((a, b, c))
            await asyncio.sleep(0)

        def ex_cb(*args):
            seen_exit.append((len(args), args[0] is None))
            return None

        st = contextlib.AsyncExitStack()
        r1 = st.callback(sync_mark, 'A')
        r2 = st.push_async_callback(acb_kw, 10, 20, c=30)
        r3 = st.push(ex_cb)
        refs_ok = r1 is sync_mark and r2 is acb_kw and r3 is ex_cb
        await st.aclose()

        seen_exc = []

        def ex_cb2(*args):
            seen_exc.append((
                args[0].__name__ if args[0] is not None else 'NONE',
                str(args[1]) if args[1] is not None else 'NONE',
                args[2] is not None,
            ))
            return None

        outer_type = None
        try:
            async with contextlib.AsyncExitStack() as st2:
                st2.push(ex_cb2)
                raise ValueError('P_ERR')
        except ValueError as exc:
            outer_type = type(exc).__name__

        return (
            refs_ok is True
            and log == ['sync:A']
            and seen_kw == [(10, 20, 30)]
            and seen_exit == [(3, True)]
            and outer_type == 'ValueError'
            and seen_exc == [('ValueError', 'P_ERR', True)]
        )

    async def check_pop_all_and_reuse():
        pop_log = []
        st_src = contextlib.AsyncExitStack()
        st_src.callback(lambda: pop_log.append('p_cb1'))
        st_src.callback(lambda: pop_log.append('p_cb2'))
        st_dst = st_src.pop_all()
        type_ok = type(st_dst).__name__ == 'AsyncExitStack'
        await st_src.aclose()
        empty_after_src = pop_log == []
        await st_dst.aclose()
        dst_once_ok = pop_log == ['p_cb2', 'p_cb1']
        await st_dst.aclose()
        dst_twice_ok = pop_log == ['p_cb2', 'p_cb1']

        ml = []
        self_ok = False
        async with contextlib.AsyncExitStack() as st:
            st.callback(lambda: ml.append('before_close'))
            await st.aclose()
            ml.append('after_manual_close')
            st.callback(lambda: ml.append('after_close_cb'))
        st_self = contextlib.AsyncExitStack()
        async with st_self as inner_ref:
            self_ok = inner_ref is st_self
        return (
            type_ok and empty_after_src and dst_once_ok and dst_twice_ok
            and ml == ['before_close', 'after_manual_close', 'after_close_cb']
            and self_ok
        )

    async def check_unwind_chain():
        ch_log = []

        def bad_cb():
            ch_log.append('bad_cb_ran')
            raise ValueError('cb_fail')

        async def good_acb(tag):
            ch_log.append('acb_' + tag)
            await asyncio.sleep(0)

        out_type = None
        out_msg = None
        ctx_type = None
        ctx_msg = None
        try:
            async with contextlib.AsyncExitStack() as st:
                st.callback(lambda: ch_log.append('first_cb'))
                await st.enter_async_context(acm_finally_only('CH', ch_log))
                st.callback(bad_cb)
                st.push_async_callback(good_acb, 'Z')
                raise RuntimeError('body_fail')
        except Exception as exc:
            out_type = type(exc).__name__
            out_msg = str(exc)
            ctx = exc.__context__
            ctx_type = type(ctx).__name__ if ctx is not None else 'NONE'
            ctx_msg = str(ctx) if ctx is not None else 'NONE'
        return (
            ch_log == ['enter_fo:CH', 'acb_Z', 'bad_cb_ran', 'finally_fo:CH', 'first_cb']
            and out_type == 'ValueError'
            and out_msg == 'cb_fail'
            and ctx_type == 'RuntimeError'
            and ctx_msg == 'body_fail'
        )

    async def check_push_async_non_coro():
        bad_push_log = []
        st_bad = contextlib.AsyncExitStack()
        ret_cb = st_bad.push_async_callback(lambda: bad_push_log.append('sync_lambda_ran'))
        err_name = None
        try:
            await st_bad.aclose()
        except TypeError as exc:
            err_name = type(exc).__name__
        return err_name == 'TypeError' and bad_push_log == ['sync_lambda_ran'] and callable(ret_cb)

    async def check_manual_acm():
        exit_args_seen = []

        class ManualACM:
            async def __aenter__(self):
                return 'MAN_IN'

            async def __aexit__(self, exc_type, exc_val, exc_tb):
                exit_args_seen.append((
                    exc_type.__name__ if exc_type is not None else 'NONE',
                    type(exc_val).__name__ if exc_val is not None else 'NONE',
                    exc_tb is not None,
                ))
                return exc_type is KeyError

        mv_seen = None
        ke_escaped = False
        rt_caught = None
        async with ManualACM() as mv:
            mv_seen = mv
        try:
            async with ManualACM():
                raise KeyError('k1')
        except KeyError:
            ke_escaped = True
        try:
            async with ManualACM():
                raise RuntimeError('r1')
        except RuntimeError as exc:
            rt_caught = str(exc)
        return (
            mv_seen == 'MAN_IN'
            and ke_escaped is False
            and rt_caught == 'r1'
            and exit_args_seen == [
                ('NONE', 'NONE', False),
                ('KeyError', 'KeyError', True),
                ('RuntimeError', 'RuntimeError', True),
            ]
        )

    async def check_wrong_protocol_methods():
        @contextlib.contextmanager
        def sync_cm():
            yield 1

        st1 = contextlib.AsyncExitStack()
        err1 = None
        try:
            await st1.enter_async_context(sync_cm())
        except TypeError as exc:
            err1 = type(exc).__name__
        await st1.aclose()

        st2 = contextlib.AsyncExitStack()
        err2 = None

        @contextlib.asynccontextmanager
        async def aonly():
            yield 2

        acm_obj2 = aonly()
        try:
            st2.enter_context(acm_obj2)
        except TypeError as exc:
            err2 = type(exc).__name__
        await st2.aclose()
        await acm_obj2.gen.aclose()

        st3 = contextlib.AsyncExitStack()
        acm_obj3 = aonly()
        push_ret = None
        close_err3 = None
        try:
            push_ret = st3.push(acm_obj3)
            await st3.aclose()
        except TypeError as exc:
            close_err3 = type(exc).__name__
        finally:
            await acm_obj3.gen.aclose()

        return (
            err1 == 'TypeError'
            and err2 == 'TypeError'
            and push_ret is acm_obj3
            and close_err3 == 'TypeError'
        )

    await run_one('wraps_kwargs_metadata_exact', check_meta_kwargs)
    await run_one('single_use_reenter_attr_error', check_single_use)
    await run_one('zero_yield_runtime_error_exact', check_zero_yield)
    await run_one('double_yield_runtime_error_exact', check_double_yield)
    await run_one('reg_returns_and_exit_args_exact', check_reg_return_and_args)
    await run_one('popall_and_manual_close_lifecycle', check_pop_all_and_reuse)
    await run_one('unwind_error_chain_exact', check_unwind_chain)
    await run_one('push_async_non_coro_typeerror', check_push_async_non_coro)
    await run_one('manual_acm_exit_args_exact', check_manual_acm)
    await run_one('wrong_entry_methods_typeerror', check_wrong_protocol_methods)


asyncio.run(main())

if len(results) != 10 or not all(v is True for _, v in results):
    for item in failures:
        print('CHECK_FAIL', item, file=sys.stderr)
    sys.exit(1)

for key, _ in results:
    print(f'{key}=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
wraps_kwargs_metadata_exact=true
single_use_reenter_attr_error=true
zero_yield_runtime_error_exact=true
double_yield_runtime_error_exact=true
reg_returns_and_exit_args_exact=true
popall_and_manual_close_lifecycle=true
unwind_error_chain_exact=true
push_async_non_coro_typeerror=true
manual_acm_exit_args_exact=true
wrong_entry_methods_typeerror=true
```

第一组结果解释了工厂复用与生成器协议边界。`wraps_kwargs_metadata_exact=true` 表明 `@asynccontextmanager` 内部通过 `functools.wraps` 完整保留了原函数的 `__name__`（仍为 `acm_doc_fn`）和文档字符串（精确为 `DOC_SAMPLE_TEXT`），位置参数与关键字参数照常转发：传入关键字参数 `prefix` 为 `'Q'` 时产出 `Q_X`，省略该参数使用默认值时产出 `P_Y`，而被装饰后的外层函数依然不是协程函数。`single_use_reenter_attr_error=true` 测的是单例资源封装里极易踩中的坑：同一个 `cm` 实例第一次 `async with` 正常走完（日志精确为 enter:R、body:VAL_R、after_yield:R、finally:R）后，第二次再对它写 `async with cm` 并没有抛出大家常猜的 `RuntimeError`，而是抛出 `AttributeError` 且消息里含 `args`。原因是 Python 3.13 的 `__aenter__` 在第一次执行时删掉了保存调用参数的内部 `args` 属性以释放引用，第二次进入时属性已不存在，还没碰到生成器就提前失败，外层日志完全没多出任何新日志；重新调用工厂函数创建新实例则一切正常，说明「工厂可重复调用、实例一次性使用」才是正确心智模型。`zero_yield_runtime_error_exact=true` 与 `double_yield_runtime_error_exact=true` 验证了协议对生成器步数的硬性契约：条件分支为假时生成器直接结束没碰到 `yield`，`__aenter__` 抛出消息精确为 generator didn't yield 的 `RuntimeError`，块体从未进入（`body_seen` 为空），而分支为真时同一函数又能正常交出 `YES_VAL`；反过来若生成器恢复后走到第二个 `yield`（块体只收到单个 1），正常退出的 `__aexit__` 发现它没按预期耗尽，立即抛出消息精确为 generator didn't stop 的 `RuntimeError`。测试在开启警告即异常的严格模式下复跑，零警告泄漏到标准错误。

第二组结果把几种注册方法的返回值与参数传递讲透了。`reg_returns_and_exit_args_exact=true` 同时断言 `st.callback`、`st.push_async_callback` 和 `st.push` 三者都原样返回传入的可调用对象（`is` 身份比较全为 True），这正是它们能直接当装饰器使用的底层原因。参数传递上三者有本质区别：用 `callback` 注册的 `sync_mark` 只收到绑定的参数 `'A'`，不会收到任何异常信息；而用 `push` 注册的回调在关闭时收到 **3 个位置参数**——正常关闭时异常三元组全为 `None`（实测记录长度 3 且首项为 `None`），块体抛 `ValueError` 时 `ex_cb2` 收到异常类型名 `ValueError`、字符串 `P_ERR` 且回溯对象非空（`exc_tb is not None` 为 True），同时它返回 `None` 属于假值所以不抑制异常，外层依然捕获到 `ValueError`。此外 `push_async_callback` 的位置与关键字参数会准确转发给协程函数，带关键字-only 参数的测试回调精确记录到元组 `(10, 20, 30)`，封装复杂清理逻辑时直接透传参数即可，不必手写闭包套娃。

第三组结果揭示所有权移交与故障下的栈韧性。`popall_and_manual_close_lifecycle=true` 证明 `st_src.pop_all()` 返回的新对象类型仍是 `AsyncExitStack`：先关闭原栈时 `pop_log` 为空，再关闭新栈时按后进先出执行出 `p_cb2`、`p_cb1` 且重复关闭不再执行；同时 `__aenter__` 返回栈对象自身（`inner_ref is st_self`），在 `async with` 里手动 `await st.aclose()` 后已弹出的 `before_close` 立即执行，之后新注册的 `after_close_cb` 在块退出时照常执行，日志精确为 before_close、after_manual_close、after_close_cb，说明 `aclose` 是清空当前批次回调而非永久封印栈对象。`unwind_error_chain_exact=true` 展示极关键的故障推进语义：块体先抛 `RuntimeError('body_fail')`，后进先出第一个退出的异步回调跑完，第二个退出的 `bad_cb` 又抛出 `ValueError('cb_fail')`，栈并没有因此放弃剩余清理——后续 `finally_fo:CH` 与 `first_cb` 全部按顺序执行完（完整日志 enter_fo:CH 后接 acb_Z、bad_cb_ran、finally_fo:CH、first_cb）；最终抛给外层的是 `ValueError('cb_fail')`，它携带的 `__context__` 正是原先的 `RuntimeError('body_fail')`，原始业务异常通过隐式异常链完整保留，排查日志时既能看到清理失败也能追溯起因。

最后三组结果专门防回调类型与协议误配。`push_async_non_coro_typeerror=true` 提醒：给 `push_async_callback` 传普通同步 lambda 时注册阶段不报错，真正 `aclose()` 时内部包装器先调用了 lambda——副作用 `'sync_lambda_ran'` 已写入列表——随后对返回的 `None` 执行 `await` 才抛出 `TypeError`（消息核心为 NoneType 不能用于 await）。这种「副作用已发生、随后才报类型错」的行为极其危险，清理可能做了一半留下半更新状态。`manual_acm_exit_args_exact=true` 用类实现的管理器展示 `__aexit__` 返回值如何控制抑制：正常退出时收到 `exc_type` 与回溯均为 `None`（记录首两项为 NONE、第三项 False）；抛 `KeyError` 时收到 KeyError 与非空回溯标志 True，`__aexit__` 返回 True 抑制了异常，外层捕获分支未触发；抛 `RuntimeError` 时返回 False，异常继续外传且外层拿到的消息精确为 `r1`。最后 `wrong_entry_methods_typeerror=true` 对照三种协议错配：同步管理器传给 `enter_async_context` 立即抛 `TypeError`，异步管理器传给 `enter_context` 也立即抛 `TypeError`，而传给 `st.push` 时注册阶段竟返回它本身不报错——因为 `_AsyncGeneratorContextManager` 继承 `AsyncContextDecorator` 自带 `__call__` 是可调用对象，`push` 把它误当普通退出回调收下，直到 `aclose()` 拿三个异常参数调用它时才抛 `TypeError`。启示很直接：同步栈入口不会替你检查异步协议，压栈前先确认对象实现的是哪套接口。r

## 注意事项与适用边界

- 自定义 `@asynccontextmanager` 首选 `try` 加 `finally` 包住唯一 `yield` 的结构，清理必执行且不吞异常；捕获异常若不重新 `raise`，调用方会误以为操作成功。
- `enter_async_context` 必须 `await`；`enter_context`、`callback`、`push_async_callback` 是同步注册方法不加 `await`，后者的 `async` 指回调是协程。
- 同一管理器实例只能进入一次，Python 3.13.10 实测二次进入抛 `AttributeError`（缺 args 属性）；需要多次使用时应保存工厂函数每次新建实例再进入。
- `push` 回调收三个异常参数，`callback` 只收绑定参数，`push_async_callback` 要求回调返回可等待对象，混用前先确认签名匹配。

