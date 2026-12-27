---
title: Python 异步生成器 asend 与 aclosing 协议陷阱
slug: python-asyncgen-protocol-asend-aclose-aclosing
summary: 实测 asend、athrow、aclose 与 aclosing 的返回契约和收尾边界。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-13'
publishedAt: '2026-08-13'
tags:
- python
- asyncio
- asyncgen
- contextlib
---

原生异步生成器协议把 `async for` 背后隐藏的 `__aiter__`、`__anext__`、`asend`、`athrow`、`aclose` 与 `contextlib.aclosing` 直接暴露给调用方，理解这些方法的精确返回值、异常类型与帧状态，才能既拿到双向通信能力又保证资源在确定时点收尾。

很多开发者第一次写异步生成器时会把它和协程混为一谈：同样用 `async def` 声明，只要函数体里出现了 `yield`，`inspect.iscoroutinefunction` 的结果就会变成 `False`，调用函数得到的对象虽然类型名是 `async_generator`，却不满足 `inspect.isawaitable`，直接 `await` 会立刻抛出 `TypeError`。函数调用瞬间连函数体入口都不会进入，所有局部状态都留在 `ag_frame` 对应的帧里等待第一次异步迭代驱动。这种惰性既是节省开销的基础，也是未启动关闭与提前 break 清理行为差异的根源。

与同步生成器相比，异步协议在结束和异常注入上有几处极易踩坑的分叉：裸 `return` 只能抛出没有 `.value` 属性的 `StopAsyncIteration`，带值返回在 `compile` 编译阶段就被 `SyntaxError` 拒绝；已关闭实例上调用 `athrow` 会静默返回 `None`，而同步 `throw` 会把传入异常重新抛出；在 `finally` 里再 `yield` 会让 `aclose` 抛出 `RuntimeError` 并把生成器留在未关闭状态。上述每一条都不是文档含糊描述，而是本次在本机 Python 3.13.10 上逐项断言通过的具体结果。

工程上更关键的是资源释放时机：只靠 `async for` 提前 `break` 并不会同步执行生成器的 `finally`，而 `contextlib.aclosing` 也不限于包装异步生成器，任何实现了异步 `aclose` 方法的鸭子类型对象都能交给它托管。本文用两个只输出布尔行的沙盒脚本分别验证基础协议与进阶钩子，再在核心代码里浓缩四组最常用对照，全程纯内存单进程完成，所有生成器最终都关闭到 `ag_frame` 为 `None`。

## 操作与核心参数

下面这段核心代码可以在任意空目录直接运行，不依赖第三方库、不读写磁盘也不访问网络。它用 `asyncio.run(main())` 驱动四个紧凑场景：先演示 `asend` 如何把值送回上一个 `yield` 表达式并观察无 `.value` 的 `StopAsyncIteration`，再验证首次 `asend` 非 `None` 报错后实例仍能恢复启动，随后检查 `aclosing` 在块内主动抛异常时的清理顺序，最后用推荐单参数形式演示 `athrow` 注入异常并被生成器捕获后返回新产出值。

阅读终端输出时只需看四行固定英文标签依次出现，分别对应四组断言全部成立；代码内部已经断言了每个返回值、异常类型、错误消息原文以及结束后的 `ag_frame is None`。所有临时生成器在退出 `asyncio.run` 前都自然耗尽或被显式 `aclose` 关闭，因此标准错误流保持完全干净，连续多次运行的标准输出逐字节一致。

```python
import asyncio, contextlib
async def main():
    async def echo_gen():
        a = yield 'START'
        yield 'GOT:' + str(a)
        return
    g = echo_gen()
    v0, v1 = await g.__anext__(), await g.asend('X')
    try:
        await g.asend('Y')
        raise AssertionError('expected StopAsyncIteration')
    except StopAsyncIteration as e:
        assert not hasattr(e, 'value') and e.args == ()
    assert (v0, v1) == ('START', 'GOT:X') and g.ag_frame is None; print('asend_and_exhaustion_ok')
    g2 = echo_gen()
    try:
        await g2.asend('BAD')
        raise AssertionError('expected TypeError')
    except TypeError as e:
        assert str(e) == "can't send non-None value to a just-started async generator"
    assert await g2.__anext__() == 'START'
    await g2.aclose(); assert g2.ag_frame is None; print('first_send_recovers_ok')
    ev = []
    async def res_gen():
        try:
            yield 'A'
            yield 'B'
        finally:
            ev.append('FIN')
    try:
        async with contextlib.aclosing(res_gen()) as cv:
            async for item in cv:
                ev.append('GOT:' + item)
                raise ValueError('STOP')
    except ValueError:
        ev.append('OUTER_CAUGHT')
    assert ev == ['GOT:A', 'FIN', 'OUTER_CAUGHT']
    print('aclosing_cleanup_order_ok')
    async def cgen():
        try:
            yield 1
        except ValueError as e:
            yield 'CAUGHT:' + e.args[0]
    agc = cgen()
    assert await agc.__anext__() == 1
    assert await agc.athrow(ValueError('INJ')) == 'CAUGHT:INJ'
    await agc.aclose(); assert agc.ag_frame is None
    print('athrow_single_arg_ok')
asyncio.run(main())
```

| 本机实测行为与边界 | 核心作用与签名 | 本机实测行为与边界 |
|---|---|---|
| `__aiter__()` 与 `__anext__()` | `__aiter__` 同步返回自身，`__anext__` 返回可等待对象取下一个产出 | `__aiter__` 不是协程函数；耗尽或关闭后 `__anext__` 抛无值 `StopAsyncIteration` |
| `asend(value)` | 把 `value` 作为上次暂停 `yield` 表达式的返回值送回并推进 | 首次调用传非 `None` 抛 `TypeError` 且可恢复；传 `None` 等价于 `__anext__` |
| `athrow(exc)` | 向当前挂起 `yield` 点抛入异常实例，推荐单参数调用 | 捕获后若再 `yield` 则 `athrow` 返回新值；已关闭实例上静默返回 `None` |
| `aclose()` | 向挂起点抛入 `GeneratorExit` 以触发清理并关闭生成器 | 返回 `None` 且幂等；未启动就关闭不执行函数体也不执行 `finally` |
| `ag_frame`、`ag_running` | 观察生成器帧对象与内部执行推进状态的内省属性 | 挂在 `yield` 或关闭后为未运行；内部 `await` 未完成 Future 时 `ag_running` 为真 |
| `ag_await`、`ag_code` | 查看当前正在等待的内部可等待对象与代码对象 | 停在 `yield` 时 `ag_await` 为 `None`，等 Future 时类型名为 `FutureIter` |
| `contextlib.aclosing(x)` | 异步上下文管理器，进入返回原对象，退出时 `await x.aclose()` | 提前 `break` 或块内抛异常都会先关闭对象；`__aexit__` 返回 `None` 不吞异常 |
| `sys.set_asyncgen_hooks` | 设置当前线程的 `firstiter` 与 `finalizer` 两个回调 | 首迭代钩子每次迭代生命周期只触发一次；显式 `aclose` 不触发终结器钩子 |

## 异步流消费中途取消时的确定性收尾

设想一个批处理管道：上游协程把分页读到的记录逐条 `yield` 给下游处理函数，生成器内部为每条记录维护解析缓冲并在 `finally` 里释放临时句柄或归还未用资源。外层消费者只关心满足条件的头几条记录，拿到目标后在 `async for` 循环里直接 `break`，紧接着进入下一阶段的汇总逻辑。很多脚本作者默认循环结束就等价于迭代器关闭，结果资源迟迟不释放，直到垃圾回收或事件循环停机阶段才被兜底清理。

本次实测把这类场景压缩成最小复现：生成器在 `try` 块里先 `yield 1` 再 `yield 2`，`finally` 往共享事件列表追加 `BF_FIN`。仅写 `async for _ in gb: break` 后立刻读取事件列表，得到的是空列表 `[]`；生成器此时仍挂在第一个 `yield` 上，`ag_frame` 没有释放，清理代码一行都没跑。只有随后显式 `await gb.aclose()`，事件列表才变成 `['BF_FIN']`。这说明 `async for` 的语法糖只负责调 `__aiter__` 和反复 `await __anext__`，本身不附带 `try/finally` 式的同步关闭保证。

如果把同一段消费逻辑放进 `async with contextlib.aclosing(g) as cv:` 中，行为就完全不同。我们在块内 `break` 的补测中观察到，收到的元素只有第一项 `'B1'`，退出 `async with` 时 `aclose` 被自动调用，`finally` 立即执行一次，`ag_frame` 变为 `None`。在块内抛出 `ValueError` 的另一组测试里，共享顺序列表精确记录为 `['GOT_X1', 'GEN_FINALLY_RAN', 'OUTER_CAUGHT_BLOCK_ABORT']`：先进入生成器 `finally` 完成清理，随后块内原异常继续向外传播并被外层 `except` 捕获，清理动作与异常传播顺序完全可预期。

落地到项目代码时有三个操作要点。第一，消费方只拿到部分数据就离开时，优先用 `async with contextlib.aclosing(gen)` 包住迭代对象，而不是依赖循环自然退出。第二，若资源是在创建生成器之前由调用方预先打开的，不要指望生成器内部 `finally` 一定兜底，因为未启动过的生成器被 `aclose` 时连函数体入口都不会执行，`finally` 同样不会触发；这类外部资源应在调用方自己的 `try/finally` 或外层上下文管理器中管理。第三，自定义包装对象若也交给 `aclosing`，其 `aclose` 必须写成 `async def`，否则同步副作用执行完后还会因返回值不可 `await` 再抛一个 `TypeError`，干扰正常的清理路径。

排查线上「句柄释放慢半拍」或「取消后状态残留」问题时，可以用本文内省属性做现场取证：在取消点打印 `ag_frame is not None` 与 `ag_await is not None` 区分它是停在 `yield` 还是卡在内部 `await`，再检查是否真正调用过 `aclose`。只要确认关闭前 `ag_frame` 非空、显式 `aclose` 后变为 `None`，就能把「循环提前退出」与「协议级关闭完成」两件事彻底分开判断。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import asyncio
import contextlib
import inspect
import warnings

created = []


def track(g):
    created.append(g)
    return g


async def safe_close(g):
    if getattr(g, 'ag_frame', None) is None:
        return True
    try:
        await g.aclose()
        return g.ag_frame is None
    except BaseException:
        try:
            await g.__anext__()
        except BaseException:
            pass
        if g.ag_frame is not None:
            try:
                await g.aclose()
            except BaseException:
                pass
        return g.ag_frame is None


async def main():
    results = []

    trace = []

    async def agf(x):
        trace.append('BODY_START')
        yield x
        trace.append('BODY_RESUME')
        yield x + 1

    g = track(agf(10))
    func_ok = inspect.isasyncgenfunction(agf) and not inspect.isasyncgen(agf) and not inspect.iscoroutinefunction(agf)
    call_ok = type(g).__name__ == 'async_generator' and inspect.isasyncgen(g) and not inspect.iscoroutine(g) and not inspect.isawaitable(g) and trace == []
    aiter_ok = g.__aiter__() is g and not inspect.iscoroutinefunction(type(g).__aiter__)
    try:
        await g
        await_info = ('NO_ERR',)
    except TypeError as e:
        await_info = (type(e).__name__, str(e))
    ok1 = func_ok and call_ok and aiter_ok and await_info == ('TypeError', "object async_generator can't be used in 'await' expression")
    results.append(('func_lazy_not_awaitable', ok1))

    fresh_ok = (not g.ag_running and g.ag_frame is not None and g.ag_frame.f_code.co_name == 'agf'
                and hasattr(g, 'ag_code') and type(g.ag_code).__name__ == 'code' and g.ag_code.co_name == 'agf' and g.ag_await is None)
    v_first = await g.__anext__()
    susp_yield_ok = (v_first == 10 and not g.ag_running and g.ag_frame is not None and g.ag_await is None
                     and g.ag_frame.f_locals.get('x') == 10)
    await safe_close(g)
    fut_box = []

    async def waits_fut():
        fut = asyncio.get_running_loop().create_future()
        fut_box.append(fut)
        val = await fut
        yield val

    gw = track(waits_fut())
    tw = asyncio.create_task(gw.__anext__())
    await asyncio.sleep(0)
    susp_fut_ok = (not tw.done() and gw.ag_running is True and gw.ag_await is not None
                   and type(gw.ag_await).__name__ == 'FutureIter')
    fut_box[0].set_result('FUT_VAL')
    r_gw = await tw
    after_fut_ok = (r_gw == 'FUT_VAL' and gw.ag_running is False and gw.ag_await is None)
    await gw.aclose()
    close_st_ok = (gw.ag_frame is None and gw.ag_running is False)
    ok2 = fresh_ok and susp_yield_ok and susp_fut_ok and after_fut_ok and close_st_ok
    results.append(('introspect_four_states', ok2))

    async def echo_gen():
        first_in = yield 'START'
        second_in = yield ('GOT1:' + str(first_in))
        return

    ge = track(echo_gen())
    e0 = await ge.__anext__()
    e1 = await ge.asend('HELLO')
    try:
        await ge.asend('WORLD')
        e_stop = None
    except StopAsyncIteration as e:
        e_stop = (hasattr(e, 'value'), e.args)
    async_ex_ok = (e0 == 'START' and e1 == 'GOT1:HELLO' and e_stop == (False, ()) and ge.ag_frame is None)

    def sgen():
        yield 1
        return 99

    sg = sgen()
    s0 = next(sg)
    try:
        next(sg)
        s_stop = None
    except StopIteration as e:
        s_stop = (hasattr(e, 'value'), e.value, e.args)
    sync_ex_ok = (s0 == 1 and s_stop == (True, 99, (99,)))
    ge3 = track(echo_gen())
    n_a = await ge3.asend(None)
    n_b = await ge3.asend(None)
    await ge3.aclose()
    ok3 = async_ex_ok and sync_ex_ok and (n_a, n_b) == ('START', 'GOT1:None')
    results.append(('asend_exhaustion_sync_diff', ok3))

    ge2 = track(echo_gen())
    try:
        await ge2.asend('NON_NONE_FIRST')
        f_err = None
    except TypeError as e:
        f_err = (type(e).__name__, str(e))
    rec_val = await ge2.__anext__()
    await ge2.aclose()
    f_err_ok = f_err == ('TypeError', "can't send non-None value to a just-started async generator") and rec_val == 'START' and ge2.ag_frame is None
    try:
        compile('async def bad_ret():\n    yield 1\n    return 99\n', '<s>', 'exec')
        ret_err = None
    except SyntaxError as e:
        ret_err = (type(e).__name__, e.msg)
    try:
        compile('async def bad_unreach():\n    yield 1\n    if 0:\n        return 7\n', '<s>', 'exec')
        unreach_err = None
    except SyntaxError as e:
        unreach_err = (type(e).__name__, e.msg)
    syn_msg = "'return' with value in async generator"
    ok4 = f_err_ok and ret_err == ('SyntaxError', syn_msg) and unreach_err == ('SyntaxError', syn_msg)
    results.append(('first_send_recovers_and_syntax', ok4))

    async def g_catch():
        try:
            yield 'BEFORE'
            yield 'NEVER'
        except ValueError as e:
            yield 'CAUGHT:' + e.args[0]

    gt = track(g_catch())
    t0 = await gt.__anext__()
    with warnings.catch_warnings(record=True) as w_single:
        warnings.simplefilter('always')
        t1 = await gt.athrow(ValueError('INJ_SINGLE'))
    t_next_stop = False
    try:
        await gt.__anext__()
    except StopAsyncIteration:
        t_next_stop = True
    single_ok = (t0 == 'BEFORE' and t1 == 'CAUGHT:INJ_SINGLE' and t_next_stop and gt.ag_frame is None and len(w_single) == 0)
    gt_dep = track(g_catch())
    await gt_dep.__anext__()
    with warnings.catch_warnings(record=True) as w_dep:
        warnings.simplefilter('always')
        dep_r = await gt_dep.athrow(ValueError, 'DEP_TWO_ARG')
    dep_msg = 'the (type, exc, tb) signature of athrow() is deprecated, use the single-arg signature instead.'
    dep_ok = (dep_r == 'CAUGHT:DEP_TWO_ARG' and len(w_dep) == 1 and w_dep[0].category is DeprecationWarning
              and str(w_dep[0].message) == dep_msg)
    await gt_dep.aclose()
    ok5 = single_ok and dep_ok and gt_dep.ag_frame is None
    results.append(('athrow_single_and_warning', ok5))

    ret_closed_athrow = await gt.athrow(ValueError('ON_CLOSED'))
    sg_closed = sgen()
    next(sg_closed)
    try:
        next(sg_closed)
    except StopIteration:
        pass
    try:
        sg_closed.throw(ValueError('CLOSED_SYNC_THROW'))
        sync_throw_closed = None
    except ValueError as e:
        sync_throw_closed = (type(e).__name__, e.args)
    closed_cmp_ok = ret_closed_athrow is None and sync_throw_closed == ('ValueError', ('CLOSED_SYNC_THROW',))

    async def g_nocatch():
        try:
            yield 'OPEN_NC'
        finally:
            pass

    gn = track(g_nocatch())
    await gn.__anext__()
    try:
        await gn.athrow(RuntimeError('UNHANDLED_X'))
        nc_res = None
    except RuntimeError as e:
        nc_res = (type(e).__name__, e.args)
    ok6 = closed_cmp_ok and nc_res == ('RuntimeError', ('UNHANDLED_X',)) and gn.ag_frame is None
    results.append(('athrow_closed_and_uncaught', ok6))

    ev_c = []

    async def g_cl():
        try:
            ev_c.append('BODY_IN')
            yield 'OPEN_C'
            yield 'UNREACH'
        finally:
            ev_c.append('FIN_C')

    gc_obj = track(g_cl())
    c_first = await gc_obj.__anext__()
    cr1 = await gc_obj.aclose()
    snap1 = list(ev_c)
    cr2 = await gc_obj.aclose()
    stop_after_close = False
    try:
        await gc_obj.__anext__()
    except StopAsyncIteration:
        stop_after_close = True
    aclose_ok = (c_first == 'OPEN_C' and cr1 is None and cr2 is None and snap1 == ['BODY_IN', 'FIN_C']
                 and ev_c == snap1 and gc_obj.ag_frame is None and stop_after_close)

    ev_n = []

    async def g_never():
        try:
            ev_n.append('BODY_N')
            yield 1
        finally:
            ev_n.append('FIN_N')

    gn_u = track(g_never())
    r_nu = await gn_u.aclose()
    unstarted_ok = r_nu is None and ev_n == [] and gn_u.ag_frame is None
    ok7 = aclose_ok and unstarted_ok
    results.append(('aclose_idempotent_unstarted', ok7))

    flag_bc = {'once': True}

    async def g_bad_close():
        try:
            yield 1
        finally:
            if flag_bc['once']:
                flag_bc['once'] = False
                yield 2

    gbc = track(g_bad_close())
    a0_bc = await gbc.__anext__()
    try:
        await gbc.aclose()
        bc_err = None
    except RuntimeError as e:
        bc_err = (type(e).__name__, str(e))
    frame_after_bc_err_none = gbc.ag_frame is None
    try:
        r_next_bc = await gbc.__anext__()
        rec_next_info = ('RETURNED', r_next_bc)
    except BaseException as e:
        rec_next_info = ('RAISED', type(e).__name__, str(e))
    frame_after_rec_none = gbc.ag_frame is None
    r_close_after = await gbc.aclose()
    expected_bc = (1, ('RuntimeError', 'async generator ignored GeneratorExit'), False,
                   ('RAISED', 'GeneratorExit', ''), True, True, True)
    actual_bc = (a0_bc, bc_err, frame_after_bc_err_none, rec_next_info, frame_after_rec_none,
                 r_close_after is None, gbc.ag_frame is None)
    ok8 = actual_bc == expected_bc and issubclass(GeneratorExit, BaseException) and not issubclass(GeneratorExit, Exception)
    results.append(('aclose_yield_finally_recover', ok8))

    bf_ev = []

    async def g_bf():
        try:
            yield 1
            yield 2
        finally:
            bf_ev.append('BF_FIN')

    gb = track(g_bf())
    async for _ in gb:
        break
    right_after_break = list(bf_ev)
    await gb.aclose()
    break_ok = right_after_break == [] and bf_ev == ['BF_FIN'] and gb.ag_frame is None

    order_shared = []

    async def g_acl():
        try:
            yield 'X1'
            yield 'X2'
        finally:
            order_shared.append('GEN_FINALLY_RAN')

    gao = track(g_acl())
    same_bind = False
    try:
        async with contextlib.aclosing(gao) as cv:
            same_bind = cv is gao
            async for item in cv:
                order_shared.append('GOT_' + item)
                raise ValueError('BLOCK_ABORT')
    except ValueError as e:
        order_shared.append('OUTER_CAUGHT_' + e.args[0])
    acl_ok = same_bind and order_shared == ['GOT_X1', 'GEN_FINALLY_RAN', 'OUTER_CAUGHT_BLOCK_ABORT'] and gao.ag_frame is None
    ok9 = break_ok and acl_ok
    results.append(('async_for_break_and_aclosing_order', ok9))

    class DuckAC:
        def __init__(self):
            self.n = 0

        async def aclose(self):
            self.n += 1
            return 'IGNORED_STR_RET'

    da = DuckAC()
    dcm = contextlib.aclosing(da)
    ent = await dcm.__aenter__()
    ex_none = await dcm.__aexit__(None, None, None)
    da2 = DuckAC()
    dcm2 = contextlib.aclosing(da2)
    await dcm2.__aenter__()
    ex_exc = await dcm2.__aexit__(ValueError, ValueError('x'), None)
    duck_ok = ent is da and da.n == 1 and ex_none is None and ex_exc is None and da2.n == 1

    cm_no = contextlib.aclosing(123)
    ent_no = await cm_no.__aenter__()
    try:
        await cm_no.__aexit__(None, None, None)
        no_ac_res = None
    except AttributeError as e:
        no_ac_res = (type(e).__name__, ent_no == 123)

    class SyncDefAClose:
        def __init__(self):
            self.called = False

        def aclose(self):
            self.called = True
            return None

    sd = SyncDefAClose()
    sdc = contextlib.aclosing(sd)
    await sdc.__aenter__()
    try:
        await sdc.__aexit__(None, None, None)
        sd_res = None
    except TypeError as e:
        sd_res = (type(e).__name__, sd.called, str(e))
    err_ok = (no_ac_res == ('AttributeError', True)
              and sd_res == ('TypeError', True, "object NoneType can't be used in 'await' expression"))
    ok10 = duck_ok and err_ok and isinstance(contextlib.aclosing, type) and type(contextlib.aclosing).__name__ == 'ABCMeta' and contextlib.aclosing.__module__ == 'contextlib'
    results.append(('aclosing_duck_contract', ok10))

    for ag in list(created):
        await safe_close(ag)
    assert len(results) == 10 and all(v is True for _, v in results), [k for k, v in results if not v]
    return [k for k, _ in results]


if __name__ == '__main__':
    keys = asyncio.run(main())
    assert len(set(keys)) == 10
    import sys
    sys.stdout.write(''.join(k + '=true\n' for k in keys))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
func_lazy_not_awaitable=true
introspect_four_states=true
asend_exhaustion_sync_diff=true
first_send_recovers_and_syntax=true
athrow_single_and_warning=true
athrow_closed_and_uncaught=true
aclose_idempotent_unstarted=true
aclose_yield_finally_recover=true
async_for_break_and_aclosing_order=true
aclosing_duck_contract=true
```

![Python 异步生成器 asend 与 aclosing 协议陷阱 终端实测输出截图](/images/python-asyncgen-protocol-asend-aclose-aclosing-output.png)

basic 脚本的十行输出全部是断言通过后的 `=true` 标记，第一组 `func_lazy_not_awaitable=true` 固定了函数与实例的身份边界：`inspect.isasyncgenfunction(agf)` 为真，`isasyncgen(agf)` 与 `iscoroutinefunction(agf)` 都为假；调用 `agf(10)` 立即返回类型名 `async_generator` 的对象，`isasyncgen` 为真而 `iscoroutine` 与 `isawaitable` 都为假，入口副作用列表 `trace` 仍是空的。`g.__aiter__()` 同步返回 `g` 本身，且 `type(g).__aiter__` 不是协程函数。直接 `await g` 抛出的 `TypeError` 消息逐字等于 `object async_generator can't be used in 'await' expression`。

第二行 `introspect_four_states=true` 把内省属性的四阶段状态串成了一条时间线。新建未启动时元组条件为 `ag_running` 假、`ag_frame` 非空且 `f_code.co_name` 为 `'agf'`、`ag_code` 是 `code` 类型、`ag_await` 为 `None`；第一次 `__anext__` 返回 `10` 后停在 `yield` 处，仍为未运行、帧保留、`ag_await` 为 `None`，并且能从 `g.ag_frame.f_locals` 读到形参 `'x'` 的值 `10`。当另一个生成器内部 `await` 一个未完成 `asyncio.Future` 时，任务未完成的同时 `gw.ag_running` 变成 `True`、`gw.ag_await` 非空且类型名恰为 `FutureIter`；`fut.set_result` 后拿到 `'FUT_VAL'`，`ag_running` 回到假、`ag_await` 回到 `None`，最后 `aclose` 使帧释放为 `None`。这直接纠正了「`ag_running` 为真才说明正在执行 Python 字节码、为假就是停在 `yield`」的粗浅判断——挂在内部 `await` 上时实测也是 `True`。

第三行 `asend_exhaustion_sync_diff=true` 对比了双向回传与结束协议。`await ge.__anext__()` 得到 `'START'`，随后 `await ge.asend('HELLO')` 让第一个 `yield` 表达式求值为 `'HELLO'` 并推进到下一个 `yield`，返回 `'GOT1:HELLO'`；第三次 `asend('WORLD')` 把值赋给第二个变量后遇到裸 `return`，抛出 `StopAsyncIteration`，实测没有 `.value` 属性且 `e.args` 是空元组 `()`，此时 `ge.ag_frame is None` 成立。对照同步生成器 `yield 1` 后 `return 99` 抛出的 `StopIteration`，它拥有 `.value` 且等于 `99`、`args` 为 `(99,)`。另外连续两次 `asend(None)` 得到 `('START', 'GOT1:None')`，证明 `asend(None)` 与 `__anext__()` 在协议推进上等价。

第四行 `first_send_recovers_and_syntax=true` 包含两组防御性结论。新建实例第一次就调 `asend('NON_NONE_FIRST')` 会抛 `TypeError`，精确消息为 `can't send non-None value to a just-started async generator`，消息里用的是 `async generator`；关键是这个拒绝发生在帧进入函数体之前，捕获异常后紧接着 `__anext__` 仍正常返回 `'START'`，随后 `aclose` 也能干净关闭。另一组用 `compile` 验证带值 `return`：无论直接写 `return 99` 还是放进 `if 0:` 不可达分支写 `return 7`，都在编译期抛 `SyntaxError`，`e.msg` 恒为 `'return' with value in async generator`，根本轮不到运行期检查。

第五、六行 `athrow_single_and_warning=true` 与 `athrow_closed_and_uncaught=true` 覆盖了异常注入的正反两面。推荐单参数写法 `await gt.athrow(ValueError('INJ_SINGLE'))` 在生成器捕获后返回 `'CAUGHT:INJ_SINGLE'`，且 `catch_warnings` 记录到的警告数为 `0`；紧接着 `__anext__` 耗尽并释放帧。改用两参数 `athrow(ValueError, 'DEP_TWO_ARG')` 虽仍返回 `'CAUGHT:DEP_TWO_ARG'`，但捕获到恰好 `1` 条 `DeprecationWarning`，消息原文是 `the (type, exc, tb) signature of athrow() is deprecated, use the single-arg signature instead.`，这也是脚本把旧签名严格包在 `warnings.catch_warnings(record=True)` 里防泄 stderr 的原因。对已耗尽实例再 `athrow(ValueError('ON_CLOSED'))` 实测返回 `None` 不抛错，而同步 `sg_closed.throw(...)` 重新抛出 `ValueError`；若注入的 `RuntimeError('UNHANDLED_X')` 未被生成器捕获，则异常原样传播回调用方且 `gn.ag_frame` 变为 `None`。

第七、八行 `aclose_idempotent_unstarted=true` 与 `aclose_yield_finally_recover=true` 把关闭边界推到极端。正常启动后第一次和第二次 `aclose` 都返回 `None`，`finally` 只执行一次，事件列表保持 `['BODY_IN', 'FIN_C']` 不变，关闭后 `__anext__` 抛 `StopAsyncIteration`。从未启动过的生成器调用 `aclose` 也返回 `None`，但函数体入口与 `finally` 都没运行，事件列表为空且帧立即释放。而在 `finally` 中首次额外 `yield 2` 的生成器上，第一次 `aclose` 抛 `RuntimeError`（消息 `async generator ignored GeneratorExit`），且 `ag_frame is None` 为假——帧还留在 `yield 2` 上；此时用 `await gbc.__anext__()` 推进一次，让它走完 `finally` 剩余部分，会以 `GeneratorExit` 抛出结束（测试用 `except BaseException` 接住得到 `('RAISED', 'GeneratorExit', '')`），此后帧才变为 `None`，再次 `aclose` 幂等返回 `None`。

第九行 `async_for_break_and_aclosing_order=true` 把裸 `async for` 的延迟清理与 `aclosing` 的确定清理放在同一标尺下：裸 `break` 后事件列表先是 `[]`，显式 `aclose` 后才变 `['BF_FIN']`；而 `async with contextlib.aclosing(gao) as cv` 中 `cv is gao` 为真，块内收到 `'X1'` 主动抛 `ValueError('BLOCK_ABORT')` 时，共享顺序精确为 `['GOT_X1', 'GEN_FINALLY_RAN', 'OUTER_CAUGHT_BLOCK_ABORT']`，退出后帧已释放。第十行 `aclosing_duck_contract=true` 证明 `aclosing` 不挑类型：自定义异步 `aclose` 返回字符串 `'IGNORED_STR_RET'` 也会被忽略、调用计数为 `1`，直接调用 `__aexit__` 在正常与传入异常三元组时都返回 `None`（falsy，绝不吞掉块内异常）；对没有 `aclose` 的整数 `123` 进入时正常返回 `123`、退出才抛 `AttributeError`；对返回 `None` 的同步 `def aclose` 则先执行副作用再抛 `TypeError`，消息为 `object NoneType can't be used in 'await' expression`。`aclosing` 本身是元类为 `ABCMeta`、模块为 `contextlib` 的类，这一点也在断言中一并固定。

## 常见报错与排查对照

下面这张对照表汇总了异步生成器在协议调用、参数签名和资源收尾中最容易遇到的异常现场。第一列给出可直接识别的报错类型或现象，第二列解释触发原因与协议层位置，第三列给出经本机实测验证的处理办法。表中所有错误消息与返回值均对应 Python 3.13.10 实测结果，排查时可先对照现象定位所属阶段，再按第三列改写驱动方式。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `TypeError` 提示 `object async_generator can't be used in 'await' expression` | 把异步生成器对象本身当成协程直接 `await`，它不具备协程可等待协议 | 改用 `async for` 迭代，或显式 `await g.__anext__()`、`await g.asend(v)` 驱动 |
| `TypeError` 提示 `can't send non-None value to a just-started async generator` | 生成器尚未开始第一次迭代就调用 `asend` 传入非 `None` 值，帧未启动没有挂起点 | 先调一次 `__anext__` 或 `asend(None)` 启动；若已捕获报错可直接重新 `__anext__` 恢复 |
| 编译期 `SyntaxError` 提示 `'return' with value in async generator` | 在含 `yield` 的 `async def` 中写了带值 `return`，编译器静态拒绝，不可达分支也不例外 | 只保留裸 `return` 结束迭代，需要传出的业务结果改由 `yield` 或外部容器传出 |
| `StopAsyncIteration` 上没有 `.value` 属性 | 误把同步 `StopIteration.value` 的经验套到异步耗尽异常上，两者属性契约不同 | 通过每次 `yield` 的值传递数据，捕获 `StopAsyncIteration` 时只判断迭代结束 |
| 旧式 `athrow(type, exc)` 出现 `DeprecationWarning` | Python 3.13 已弃用多参数签名，虽然当前仍能执行但会在警告开启环境污染日志 | 改为单参数实例形式 `await g.athrow(ValueError(msg))`，测试警告时用 `catch_warnings` 捕获 |
| `aclose` 抛 `RuntimeError: async generator ignored GeneratorExit` | 生成器 `finally` 块中又执行了 `yield`，没有立即响应关闭信号，帧仍保留未关 | 去掉 `finally` 内的 `yield`；已触发后按协议推进 `__anext__` 并用 `except BaseException` 接住 `GeneratorExit` |
| `async for` 提前 `break` 后 `finally` 没有立即运行 | 循环 `break` 只跳出语法块，不会自动调用迭代器的 `aclose` 方法 | 用 `async with contextlib.aclosing(g)` 包装消费，或在循环退出路径显式 `await g.aclose()` |
| `aclosing` 退出时抛 `TypeError` 提示 `NoneType` 不可 `await` | 被包装对象的 `aclose` 写成了普通同步 `def`，返回 `None` 不可等待，且副作用已执行 | 把自定义 `aclose` 改为 `async def`；外层捕获错误后不要盲目重复调用以免重复清理 |

## 异步生成器钩子、上下文管理器边界与状态组合

进阶脚本在基础协议之上验证三组更深层机制：第一组把 `contextlib.aclosing` 的鸭子类型、退出返回值与异常继承边界拆成独立断言，解释为什么 `except Exception` 拦不住 `aclose`；第二组接入解释器的 `sys.set_asyncgen_hooks`，实测 `firstiter` 与 `finalizer` 两类钩子的触发时点、structseq 元组结构以及恢复现场的方法；第三组用一条多阶段时间线复核新建、挂起、`asend` 改局部变量、关闭与关闭后再驱动的状态转换。

这组测试特意把「被遗弃对象垃圾回收」与「显式关闭」分开构造，避免把解释器默认的异步生成器终结器行为误当成显式 `aclose` 的结果。所有钩子回调只在受控窗口内启用，并在 `finally` 中恢复原钩子、等待回调里创建的关闭任务全部完成，确保实验本身不给事件循环留下未收尾生成器。

```python
import asyncio
import contextlib
import gc
import sys

created = []


def track(g):
    created.append(g)
    return g


async def safe_close(g):
    if getattr(g, 'ag_frame', None) is None:
        return True
    try:
        await g.aclose()
    except BaseException:
        try:
            await g.__anext__()
        except BaseException:
            pass
        if g.ag_frame is not None:
            try:
                await g.aclose()
            except BaseException:
                pass
    return g.ag_frame is None


async def main():
    results = []

    async def g_pair(tag, sink):
        try:
            yield tag + '1'
            yield tag + '2'
        finally:
            sink.append('FIN_' + tag)

    sink_b = []
    gb = track(g_pair('B', sink_b))
    seen_b = []
    async with contextlib.aclosing(gb) as cv_b:
        async for v in cv_b:
            seen_b.append(v)
            break
    break_ok = seen_b == ['B1'] and sink_b == ['FIN_B'] and gb.ag_frame is None

    sink_n = []
    async with contextlib.aclosing(g_pair('N', sink_n)) as cv_n:
        async for v in cv_n:
            sink_n.append('SEEN_' + v)
    norm_expected = ['SEEN_N1', 'SEEN_N2', 'FIN_N']
    norm_ok = sink_n == norm_expected
    g_extra = track(g_pair('E', []))
    await safe_close(g_extra)
    results.append(('aclosing_break_closes_cleanly', break_ok and norm_ok))

    class DuckAC:
        def __init__(self):
            self.n = 0
            self.rets = []

        async def aclose(self):
            self.n += 1
            return 'IGNORED_STR_RET'

    da = DuckAC()
    cm1 = contextlib.aclosing(da)
    ent1 = await cm1.__aenter__()
    ex_none = await cm1.__aexit__(None, None, None)
    da2 = DuckAC()
    cm2 = contextlib.aclosing(da2)
    await cm2.__aenter__()
    ex_exc = await cm2.__aexit__(ValueError, ValueError('x'), None)
    meta_ok = isinstance(contextlib.aclosing, type) and type(contextlib.aclosing).__name__ == 'ABCMeta' and contextlib.aclosing.__module__ == 'contextlib'
    results.append(('aclosing_type_and_aexit_none', ent1 is da and da.n == 1 and da2.n == 1 and ex_none is None and ex_exc is None and meta_ok))

    cm_no = contextlib.aclosing(123)
    ent_no = await cm_no.__aenter__()
    no_err = None
    try:
        await cm_no.__aexit__(None, None, None)
    except AttributeError as e:
        no_err = type(e).__name__
    results.append(('aclosing_missing_aclose_exit_err', ent_no == 123 and no_err == 'AttributeError'))

    class SyncDefAClose:
        def __init__(self):
            self.called = False
            self.times = 0

        def aclose(self):
            self.called = True
            self.times += 1
            return None

    sd = SyncDefAClose()
    sdc = contextlib.aclosing(sd)
    await sdc.__aenter__()
    sd_res = None
    try:
        await sdc.__aexit__(None, None, None)
    except TypeError as e:
        sd_res = (type(e).__name__, str(e))
    results.append(('aclosing_sync_aclose_partial_effect', sd.called and sd.times == 1 and sd_res == ('TypeError', "object NoneType can't be used in 'await' expression")))

    ev_ge = []

    async def g_except():
        try:
            try:
                yield 1
            except Exception:
                ev_ge.append('CAUGHT_EXC')
        finally:
            ev_ge.append('FIN_GE')

    gge = track(g_except())
    await gge.__anext__()
    r_ge = await gge.aclose()
    ge_hier = issubclass(GeneratorExit, BaseException) and not issubclass(GeneratorExit, Exception)
    results.append(('generator_exit_base_exception_boundary', ge_hier and r_ge is None and ev_ge == ['FIN_GE'] and gge.ag_frame is None))

    old_hooks = sys.get_asyncgen_hooks()
    ev_hooks = []
    fin_tasks = []

    def first_cb(ag):
        name = ag.ag_code.co_name if getattr(ag, 'ag_code', None) is not None else 'NONE'
        ev_hooks.append('FIRST:' + name)

    def fin_cb(ag):
        name = ag.ag_code.co_name if getattr(ag, 'ag_code', None) is not None else 'NONE'
        ev_hooks.append('FIN:' + name)
        fin_tasks.append(asyncio.get_running_loop().create_task(ag.aclose()))

    async def hk_gen():
        yield 1
        yield 2

    snap_before_drop = []
    ev_after_drop = []
    restored = False
    try:
        shape_ok = (isinstance(old_hooks, tuple) and len(old_hooks) == 2 and getattr(old_hooks, 'n_fields', None) == 2
                    and not hasattr(old_hooks, '_fields') and type(old_hooks).__name__ == 'asyncgen_hooks')
        sys.set_asyncgen_hooks(firstiter=first_cb, finalizer=fin_cb)
        ident_ok = sys.get_asyncgen_hooks().firstiter is first_cb and sys.get_asyncgen_hooks().finalizer is fin_cb
        results.append(('hooks_structseq_and_identity', shape_ok and ident_ok))

        hg = track(hk_gen())
        await hg.__anext__()
        await hg.__anext__()
        await hg.aclose()
        snap_before_drop = list(ev_hooks)
        results.append(('hooks_firstiter_only_once_on_close', snap_before_drop == ['FIRST:hk_gen'] and hg.ag_frame is None))

        async def drop_one():
            loc = hk_gen()
            await loc.__anext__()
            return 'DONE_DROP'

        await drop_one()
        gc.collect()
        for _ in range(5):
            await asyncio.sleep(0)
        for ft in list(fin_tasks):
            await ft
        ev_after_drop = list(ev_hooks)
        results.append(('hooks_finalizer_on_abandoned_gc', ev_after_drop == ['FIRST:hk_gen', 'FIRST:hk_gen', 'FIN:hk_gen']))
    finally:
        sys.set_asyncgen_hooks(*old_hooks)
        for ft in list(fin_tasks):
            if not ft.done():
                await ft
        for ag in list(created):
            await safe_close(ag)
    restored = sys.get_asyncgen_hooks() == old_hooks and sys.get_asyncgen_hooks().firstiter == old_hooks.firstiter and sys.get_asyncgen_hooks().finalizer == old_hooks.finalizer
    results.append(('hooks_restored_in_loop', restored and len(results) == 8))

    tl_ev = []

    async def tl_gen(a):
        tl_ev.append('ENTER_' + str(a))
        got1 = yield ('Y1:' + str(a))
        tl_ev.append('GOT_' + str(got1))
        got2 = yield ('Y2:' + str(got1))
        tl_ev.append('GOT2_' + str(got2))

    gt = track(tl_gen(7))
    s0 = (gt.ag_frame is not None and not gt.ag_running and gt.ag_await is None and gt.ag_code.co_name == 'tl_gen' and tl_ev == [])
    r0 = await gt.__anext__()
    s1 = (r0 == 'Y1:7' and gt.ag_frame is not None and not gt.ag_running and gt.ag_await is None and tl_ev == ['ENTER_7'])
    r1 = await gt.asend('IN_A')
    s2 = (r1 == 'Y2:IN_A' and tl_ev == ['ENTER_7', 'GOT_IN_A'] and gt.ag_frame.f_locals.get('got1') == 'IN_A')
    rc = await gt.aclose()
    s3 = (rc is None and gt.ag_frame is None and not gt.ag_running and gt.ag_await is None)
    after_stop = False
    try:
        await gt.__anext__()
    except StopAsyncIteration:
        after_stop = True
    results.append(('protocol_combined_state_timeline', s0 and s1 and s2 and s3 and after_stop and tl_ev == ['ENTER_7', 'GOT_IN_A']))

    for ag in list(created):
        await safe_close(ag)

    assert len(results) == 10 and len({k for k, _ in results}) == 10 and all(v is True for _, v in results), results
    return [k for k, _ in results]


if __name__ == '__main__':
    keys = asyncio.run(main())
    sys.stdout.write(''.join(k + '=true\n' for k in keys))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
aclosing_break_closes_cleanly=true
aclosing_type_and_aexit_none=true
aclosing_missing_aclose_exit_err=true
aclosing_sync_aclose_partial_effect=true
generator_exit_base_exception_boundary=true
hooks_structseq_and_identity=true
hooks_firstiter_only_once_on_close=true
hooks_finalizer_on_abandoned_gc=true
hooks_restored_in_loop=true
protocol_combined_state_timeline=true
```

进阶第一行 `aclosing_break_closes_cleanly=true` 补充了简报正文中常规路径之外的两种 `async with` 出口。块内迭代只拿到 `'B1'` 就 `break` 时，生成器内部 `finally` 立即追加 `'FIN_B'` 且帧变为 `None`，说明提前退出循环但仍在 `async with` 内并不会阻止退出时的 `aclose`；正常把 `'N1'`、`'N2'` 迭代完后自然耗尽再退出 `async with`，共享记录精确为 `['SEEN_N1', 'SEEN_N2', 'FIN_N']`——耗尽阶段 `finally` 跑一次，`__aexit__` 再调一次幂等 `aclose` 不会重复执行清理。

第二、三、四行 `aclosing_type_and_aexit_none=true`、`aclosing_missing_aclose_exit_err=true`、`aclosing_sync_aclose_partial_effect=true` 把鸭子类型契约拆得更细。`aclosing` 是 `type` 的实例、元类名 `ABCMeta`、模块名 `contextlib`；`__aenter__` 直接返回被包装对象本身，两次手动驱动中 `da.n` 与 `da2.n` 都只增加到 `1`，而 `__aexit__(None, None, None)` 和 `__aexit__(ValueError, ValueError('x'), None)` 返回值都精确是 `None`。传整数 `123` 时 `ent_no == 123` 为真，直到 `__aexit__` 才捕获到 `AttributeError`。同步 `def aclose` 的反例里 `sd.called` 为真、`sd.times == 1` 且 `__aexit__` 抛 `TypeError`，证明顺序是「先同步调用 `self.thing.aclose()` 产生副作用，再 `await` 它的返回值」。

第五行 `generator_exit_base_exception_boundary=true` 解释了为什么业务代码里常见的 `except Exception:` 不会破坏 `aclose`：`GeneratorExit` 继承自 `BaseException` 而不是 `Exception`，继承关系断言同时验证了两个方向。我们在生成器内层专门写了 `except Exception:` 并在其中记录 `CAUGHT_EXC`，随后执行 `aclose`，结果返回值是 `None`，事件列表只有 `['FIN_GE']` 而没有 `CAUGHT_EXC`，`ag_frame` 也变为 `None`。同理，`aclose` 忽略 `GeneratorExit` 后触发的 `GeneratorExit` 传播和 `finally` 未收尾路径都必须用 `except BaseException` 才能接住，普通 `except Exception` 会漏过它导致进程非零退出。

第六行 `hooks_structseq_and_identity=true` 固定了 `sys.get_asyncgen_hooks()` 返回值的冷门容器形态。它的类型名是 `'asyncgen_hooks'`，`isinstance(old_hooks, tuple)` 为真、长度 `len(old_hooks)` 为 `2`、`n_fields` 属性为 `2`，但 `hasattr(old_hooks, '_fields')` 为假——它是 CPython 的 structseq 结构序列而不是 `collections.namedtuple`，所以不能套用 `._fields` 或 `_asdict()` 的命名元组写法，应该读 `.firstiter`、`.finalizer` 属性或用索引访问。用关键字 `sys.set_asyncgen_hooks(firstiter=first_cb, finalizer=fin_cb)` 设置后，`sys.get_asyncgen_hooks().firstiter is first_cb` 和 `.finalizer is fin_cb` 都为真，参数名拼写错会直接报类型错误。

第七、八行 `hooks_firstiter_only_once_on_close=true` 与 `hooks_finalizer_on_abandoned_gc=true` 用事件序列清楚划分了两个钩子的职责。对 `hg` 连续迭代两次再显式 `await hg.aclose()`，`ev_hooks` 快照精确为 `['FIRST:hk_gen']`：`firstiter` 只在该生成器第一次开始迭代时调用一次，第二次 `__anext__` 不重复触发，而正常显式 `aclose` 不会走 `finalizer` 回调。随后在一个独立子协程 `drop_one()` 里新建局部 `hk_gen()`、迭代一次拿到首个值后让协程返回、使局部引用离开作用域，接着执行 `gc.collect()` 并做几轮 `await asyncio.sleep(0)` 让出调度，事件列表精确变成 `['FIRST:hk_gen', 'FIRST:hk_gen', 'FIN:hk_gen']`。这里的关键工程写法是 `finalizer` 回调本身保持同步，只记录标记并用 `asyncio.get_running_loop().create_task(ag.aclose())` 调度关闭任务，然后在测试末尾逐个 `await` 这些任务，既触发了终结器钩子又把被遗弃生成器关到了 `ag_frame is None`。

第九行 `hooks_restored_in_loop=true` 验证了现场恢复：`sys.set_asyncgen_hooks` 改的是当前解释器线程级状态，测试代码必须在 `try ... finally` 的 `finally` 里执行 `sys.set_asyncgen_hooks(*old_hooks)`。恢复后脚本同时断言了 `sys.get_asyncgen_hooks() == old_hooks` 以及两个回调字段逐一等于旧值，且断言发生时仍处在同一个运行中的 `asyncio.run` 事件循环内部，说明不需要退出循环就能安全恢复原配置。若不恢复，后续测试或同进程业务里被丢弃的异步生成器会被错误地送进测试回调。

最后一行 `protocol_combined_state_timeline=true` 把协议推进看成一个状态机做了端到端复核：未启动时 `tl_ev` 仍为空（`ENTER_7` 尚未执行），`ag_frame` 已分配且 `ag_code.co_name` 为 `'tl_gen'`；第一次 `__anext__` 返回 `'Y1:7'` 后 `tl_ev` 为 `['ENTER_7']`，仍停在外层 `yield` 处且 `ag_await` 为 `None`；随后 `asend('IN_A')` 把 `'IN_A'` 赋给局部变量 `got1` 并推进到第二个 `yield`，返回 `'Y2:IN_A'`，事件列表变为 `['ENTER_7', 'GOT_IN_A']`，此时 `ag_frame.f_locals` 里的 `got1` 正是 `'IN_A'`；最后 `aclose()` 返回 `None`、帧释放为 `None`，再调 `__anext__` 抛 `StopAsyncIteration`，而函数体里后续追加事件的语句不会再执行。

综合两篇脚本还能看到几条跨主题的设计一致性。异步生成器的内省属性名字（`ag_frame`、`ag_code`、`ag_await`、`ag_running`）与同步生成器的 `gi_*` 一一对应，但驱动方法从同步改成返回 awaitable 的协议方法；`aclose`、`athrow`、`asend` 都必须 `await`，因为它们可能在内部挂起等待清理完成或后续输入。写通用异步工具函数时，判断一个对象能否交给 `aclosing` 的可靠依据不是它是不是异步生成器，而是它是否实现了可调用的 `aclose` 属性且调用结果可 `await`。

与同步世界的边界也值得再强调一次。同步 `contextlib.closing` 与同步 `ExitStack` 面向 `close()` 与 `__exit__`，而 `@asynccontextmanager` 装饰器会把带 `yield` 的异步函数包装成异步上下文管理器对象，那是另一层封装工具，有自己的进入退出语义，不属于原生异步生成器协议本身；`AsyncExitStack` 也有自己的栈式回调退出机制，不与本文讨论的生成器 `aclose` 混作一物。本文聚焦的是不经装饰器包装的原生异步生成器协议方法和直接面向 `.aclose()` 对象的 `aclosing`，把这一层用扎实，再往上组合高层封装时就不会误判清理时机。

最后给出一条实战检查清单：写完基于 `asend` 的状态机后，确认首次输入用 `__anext__` 或 `asend(None)` 启动；写 `finally` 清理时不在其中 `yield`，也不用 `except Exception` 去吞关闭信号；调用方提前离开时显式用 `aclosing` 或 `aclose`；自定义 `aclose` 一律声明为 `async def` 并设计成幂等；如果动用了全局 `set_asyncgen_hooks` 或修改线程级状态，必须像第九行测试那样在 `finally` 中完整恢复并验证相等。

## 注意事项与适用边界

- `ag_running` 为假不代表卡在 `yield`：内部 `await` 未完成 `Future` 时它实测也是 `True`，要结合 `ag_await` 和 `ag_frame` 一起判断所处阶段。
- `finally` 里再 `yield` 会让 `aclose` 抛 `RuntimeError` 且帧未关闭；后续恢复推进要用 `except BaseException` 接住抛出的 `GeneratorExit`。
- `aclosing` 进入时不检查 `.aclose` 是否存在；自定义鸭子类的 `aclose` 必须是 `async def` 并保持幂等，写同步 `def` 会副作用已跑再抛 `TypeError`。
- `sys.set_asyncgen_hooks` 会改当前线程的全局钩子，必须在 `finally` 里用 `sys.set_asyncgen_hooks(*old_hooks)` 恢复并等待回调任务跑完。

