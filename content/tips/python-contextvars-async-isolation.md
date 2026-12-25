---
title: Python ContextVar 上下文实测：token 生命周期、create_task 快照时机与 to_thread 传播边界
slug: python-contextvars-async-isolation
summary: 实测 ContextVar token 规则、协程快照隔离、跨上下文 reset 与线程传播边界。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-29'
publishedAt: '2026-10-29'
tags:
- python
- contextvars
- asyncio
- 并发
- 线程
---

在异步 Web 服务里传递 trace_id、租户 ID、请求语言或用户会话这类「沿调用链隐式下传」的数据，应该用 `contextvars.ContextVar` 而不是模块级全局变量或函数参数层层硬传；但要正确使用它，必须牢记「`create_task` 在创建瞬间复制上下文快照、`to_thread` 复制但不回传、token 只能在原上下文 reset」这三条铁律。

多协程并发处理请求时，最经典的 Bug 就是把 `request_id` 存成模块里的普通全局变量 `current_request_id = ...`：任务 A 刚设成 `"req-A"`，切换到任务 B 被改成 `"req-B"`，等任务 A 再醒来打日志时打印出来的全是 `"req-B"`，排障时日志链路彻底错乱。`ContextVar` 就是为了解决这个问题而生的——它的读写值是「按当前逻辑上下文（Context）隔离」的，每个 `asyncio` Task 在创建时都会拿到一份独立的上下文副本。

可一旦涉及异步任务派生、多线程卸载（`asyncio.to_thread`）、原生线程池以及 `token.reset()`，行为细节和很多人的直觉并不完全一致：比如你以为任务是在第一次真正运行时才读取父上下文，实际上 `asyncio.create_task()` 在**调用那一刻**就固定了快照；比如你以为子任务里 reset 父上下文生成的 token 会把外层值改回去，实际会直接抛 `ValueError`；再比如把可变对象 `[]` 设为 `ContextVar` 的默认值，在某个协程里对它 `.append()` 会把所有上下文共享的默认列表一起改掉。下面用本机 Python 3.13.10 把这些行为逐条跑给你看。

## 操作与核心参数

下面这份完整脚本实现了一个贴近真实服务的「请求上下文追踪器」小模型（`RequestContext` 管理 trace_id 与局部标签），演示同步设置与 token 复位、`asyncio` 并发任务快照隔离、跨线程卸载传播以及如何避免可变默认值污染，底部 `main()` 通过 `asyncio.run` 执行全部断言。

```python
import asyncio
import contextvars
import threading

TRACE_ID = contextvars.ContextVar('trace_id', default='no-trace')
TAGS = contextvars.ContextVar('tags', default=None)


def tags_snapshot():
    current = TAGS.get()
    return list(current) if current is not None else []


def add_tag(tag):
    TAGS.set(tags_snapshot() + [tag])


async def handle_request(req_id):
    token = TRACE_ID.set(req_id)
    TAGS.set([])
    try:
        return await child_stage(req_id)
    finally:
        TRACE_ID.reset(token)


async def child_stage(req_id):
    await asyncio.sleep(0.01)
    add_tag('stage-done')
    return (TRACE_ID.get(), tags_snapshot())


async def main():
    assert TRACE_ID.get() == 'no-trace'
    results = await asyncio.gather(handle_request('req-A'), handle_request('req-B'))
    assert sorted(r[0] for r in results) == ['req-A', 'req-B']
    assert all(r[1] == ['stage-done'] for r in results)
    assert TRACE_ID.get() == 'no-trace'

    TRACE_ID.set('at-create')
    async def reader():
        await asyncio.sleep(0)
        return TRACE_ID.get()
    task = asyncio.create_task(reader())
    TRACE_ID.set('changed-after-create')
    assert await task == 'at-create'
    assert TRACE_ID.get() == 'changed-after-create'
    TRACE_ID.set('no-trace')

    def sync_work():
        return TRACE_ID.get()
    TRACE_ID.set('to-thread-value')
    assert await asyncio.to_thread(sync_work) == 'to-thread-value'
    TRACE_ID.set('no-trace')

    raw_seen = []
    th = threading.Thread(target=lambda: raw_seen.append(TRACE_ID.get()))
    TRACE_ID.set('main-only')
    th.start()
    th.join()
    assert raw_seen == ['no-trace']
    TRACE_ID.set('no-trace')
    print('ContextVar token, task snapshot and thread propagation checks passed')


asyncio.run(main())
```

| 本机实测关键结论 | 语义与规则 | 本机实测关键结论 |
|---|---|---|
| `ContextVar(name, default=...)` / `get(default)` | 声明上下文变量；`default` 参数指定未设置时的兜底值，`get(default)` 指定单次查询兜底值 | 构造时不给 `default` 且未 `set` 时调用无参 `get()` 抛 `LookupError`；`set(None)` 后 `get("fallback")` 返回 `None` 而不是 fallback |
| `token = var.set(value)` / `var.reset(token)` | `set` 返回 `Token` 对象记录旧值，`reset` 把变量恢复到 token 保存的那个旧值 | 同一 token 第二次 `reset` 抛 `RuntimeError`；token 不是栈帧，乱序 reset 只是各自恢复自己保存的旧值（可回跳到中间态） |
| 跨上下文 reset token | token 绑定创建它的那个 `Context` 实例 | 在父上下文创建的 token 放到子 Task 或另一个 `Context` 里 `reset` 会抛 `ValueError` |
| `asyncio.create_task(coro)` 快照时机 | Task 在 `create_task` 被调用的瞬间复制当前上下文快照 | 任务尚未开始跑之前外层立刻 `set` 新值，任务醒来读到的仍是创建那一刻的旧快照值 |
| `asyncio.to_thread(fn)` 上下文传递 | 自动把当前上下文复制（`copy_context`）到工作线程执行 `fn` | 线程里能读到协程的当前 `ContextVar` 值；但线程内部对变量的 `set` 修改只留在副本里，不污染调用方 |
| 原生 `threading.Thread` 与 `copy_context()` | 原生新线程默认从空上下文启动，不继承父线程 `ContextVar` | 不处理时线程内 `get` 只读到默认值；把 `ctx = copy_context()` 传进线程并 `ctx.run(fn)` 即可显式携带快照执行 |
| `Context` 映射接口（`in`、`[]`、`get`） | `copy_context()` 返回 `Mapping` 快照，可用 `var in ctx` 判断是否已设置、`ctx[var]` 取值 | 未设置的变量用 `ctx[var]` 访问抛 `KeyError`；`Context.run` 内对变量的修改会保存在该 `Context` 对象里供后续调用读取 |

## 实战场景：异步网关传递 trace_id 与标签，为什么日志偶发串号、后台线程丢 trace

设想一个基于 `asyncio` 的 API 网关：每个请求进来时中间件生成 `trace_id` 并调用 `TRACE_ID.set(req_id)`，业务代码和日志格式化器在深处直接调用 `TRACE_ID.get()`，不用把 `trace_id` 参数穿过七八层函数签名。单请求串行跑时一切正常，上线高并发后却出现两类诡异现象。

第一类是「偶发串号」。排查发现团队在请求入口用了模块级全局变量，或者更隐蔽的写法——把 `ContextVar` 默认设为一个共享的可变 list `ContextVar('tags', default=[])` 当收集器用，每个协程往里 `.append(...)`。本机实测最后一项验证了这一点：协程内对默认 list 执行 `append(99)` 后，外层上下文读到的默认 list 里同样出现了 `99`！因为 `ContextVar` 隔离的是「变量指向哪个对象（绑定关系）」，而不是「深拷贝对象内容」。所有上下文在没 `set` 新列表之前，`get()` 返回的是内存里**同一个** list 对象。正确做法是每次都创建新列表绑定回去（`TAGS.set(old_tags + [new_tag])` 或先拷贝），让各上下文各自指向独立列表；或者在入口处统一 `TAGS.set([])` 再开始处理。

第二类是「子任务和后台线程丢 trace_id」。有人发现 `asyncio.create_task(bg_job())` 之后在外层把 `TRACE_ID` 改了，后台任务里打印的还是旧值——这不是 Bug，恰恰是快照语义在保护你：`create_task` 在创建时刻就 `copy_context()` 了，子任务理应带着「出生那一刻」的请求上下文独立运行，外层后续改动不该影响它。反过来，如果你希望后台任务彻底不带当前请求的 trace（例如脱离请求生命周期的后台清理任务），可以显式在一个干净上下文里创建它：`contextvars.Context().run(lambda: asyncio.create_task(cleanup()))`，不过要确认目标协程函数是在 `Context().run` 返回前还是后调用——更稳妥的写法是在干净上下文里先创建好任务对象，再由外层 `await` 它（协程体真正执行时的上下文由 Task 自身的 context 决定）。

至于跨线程，本机实测结论非常干脆：`await asyncio.to_thread(blocking_io_func)` 会自动把当前上下文复制给线程，所以同步阻塞 SDK 里读 `TRACE_ID.get()` 完全没问题；但如果你图省事直接 `threading.Thread(target=...)` 或用了不走 `to_thread` 的自定义 `ThreadPoolExecutor`（注意：`loop.run_in_executor(None, fn)` 在 Python 3.13 默认也**不**复制上下文，只有 `asyncio.to_thread` 专门做了包装！），工作线程里读到的就是 `default` 值。通用兜底方案是在提交任务前 `ctx = contextvars.copy_context()`，再提交 `lambda: ctx.run(fn, *args, **kwargs)`，这样无论是哪种线程池都能稳定把上下文带过去。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import asyncio
import contextvars
import threading

def raises(exc_type, fn):
    try:
        fn()
        return False
    except exc_type:
        return True

async def check_task_isolation():
    v = contextvars.ContextVar('req', default='base')
    async def worker(val):
        v.set(val)
        await asyncio.sleep(0.01)
        return v.get()
    results = await asyncio.gather(asyncio.create_task(worker('A')), asyncio.create_task(worker('B')))
    return set(results) == {'A', 'B'} and v.get() == 'base'

async def check_snapshot_time():
    v = contextvars.ContextVar('snap', default='d')
    v.set('v_at_create')
    async def reader():
        await asyncio.sleep(0)
        return v.get()
    t = asyncio.create_task(reader())
    v.set('changed_later')
    got = await t
    return got == 'v_at_create' and v.get() == 'changed_later'

async def check_cross_ctx_reset():
    v = contextvars.ContextVar('tok')
    tok = v.set('outer')
    async def child_reset():
        try:
            v.reset(tok)
            return False
        except ValueError:
            return True
    ok = await asyncio.create_task(child_reset())
    v.reset(tok)
    return ok

async def check_to_thread():
    v = contextvars.ContextVar('th', default='d')
    v.set('caller-42')
    def mutate_in_thread():
        before = v.get()
        v.set('inside-thread')
        return before
    seen = await asyncio.to_thread(mutate_in_thread)
    after = v.get()
    seen_box = {}
    def raw_thread():
        seen_box['val'] = v.get('raw-fallback')
    th = threading.Thread(target=raw_thread)
    th.start()
    th.join()
    return seen == 'caller-42', after == 'caller-42', seen_box['val'] == 'raw-fallback'

def main():
    v0 = contextvars.ContextVar('nodefault')
    v1 = contextvars.ContextVar('r', default='d')
    t0 = v1.set('x')
    mid_is_x = v1.get() == 'x'
    v1.reset(t0)
    restore_ok = mid_is_x and v1.get() == 'd'

    v2 = contextvars.ContextVar('double', default='d')
    tok2 = v2.set('once')
    v2.reset(tok2)
    double_reset_err = raises(RuntimeError, lambda: v2.reset(tok2))

    va = contextvars.ContextVar('same')
    vb = contextvars.ContextVar('same')
    dmap = {va: 1, vb: 2}

    th_prop, th_noleak, raw_isolated = asyncio.run(check_to_thread())
    checks = {
        'no_default_get_raises_lookup_error_and_get_default_arg_returned_bool': raises(LookupError, v0.get) and v0.get('fb') == 'fb',
        'set_token_reset_restores_previous_default_value_bool': restore_ok,
        'reset_same_token_twice_raises_runtime_error_bool': double_reset_err,
        'two_same_name_contextvars_are_distinct_dict_keys_bool': len(dmap) == 2 and va != vb,
        'asyncio_gather_tasks_isolate_values_and_caller_unchanged_bool': asyncio.run(check_task_isolation()),
        'create_task_snapshots_context_at_creation_time_bool': asyncio.run(check_snapshot_time()),
        'reset_parent_token_inside_child_task_raises_value_error_bool': asyncio.run(check_cross_ctx_reset()),
        'to_thread_propagates_caller_context_value_bool': th_prop,
        'to_thread_internal_mutation_does_not_leak_back_to_caller_bool': th_noleak,
        'raw_threading_thread_without_copy_context_not_propagated_bool': raw_isolated,
    }
    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")

main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
no_default_get_raises_lookup_error_and_get_default_arg_returned_bool=true
set_token_reset_restores_previous_default_value_bool=true
reset_same_token_twice_raises_runtime_error_bool=true
two_same_name_contextvars_are_distinct_dict_keys_bool=true
asyncio_gather_tasks_isolate_values_and_caller_unchanged_bool=true
create_task_snapshots_context_at_creation_time_bool=true
reset_parent_token_inside_child_task_raises_value_error_bool=true
to_thread_propagates_caller_context_value_bool=true
to_thread_internal_mutation_does_not_leak_back_to_caller_bool=true
raw_threading_thread_without_copy_context_not_propagated_bool=true
```

![Python ContextVar 上下文实测：token 生命周期、create_task 快照时机与 to_thread 传播边界 终端实测输出截图](/images/python-contextvars-async-isolation-output.png)

基础脚本 10 行输出全部为 `true`，覆盖单变量同步规则、`asyncio` 任务隔离/快照以及跨线程传播三个层面。同步层面四项全部确认：`no_default_get_raises_lookup_error_and_get_default_arg_returned_bool=true` 验证无默认值变量的裸 `get()` 抛 `LookupError` 而 `get('fb')` 正常返回兜底值；`set_token_reset_restores_previous_default_value_bool=true` 确认 `set('x')` 后变量为 `'x'`，`reset(token)` 后精确回到默认 `'d'`；`reset_same_token_twice_raises_runtime_error_bool=true` 和 `two_same_name_contextvars_are_distinct_dict_keys_bool=true` 分别证明重复 reset 同一 token 抛 `RuntimeError`、同名两个 `ContextVar` 实例在字典中占据两个不同键（按对象身份而非名称区分）。

异步层面三项揭示了最容易被误解的边界：`asyncio_gather_tasks_isolate_values_and_caller_unchanged_bool=true` 显示 `asyncio.gather` 并发跑的两个任务各自设值后分别拿到 `'A'` 与 `'B'`，而外层调用方仍保持默认 `'base'`；`create_task_snapshots_context_at_creation_time_bool=true` 设计了一个「先 `set('v_at_create')` → `create_task` → 外层立刻 `set('changed_later')` → 任务让出一次事件循环后才读值」的时序，任务读到的依然是 `'v_at_create'`、外层是 `'changed_later'`，铁证了快照是在 `create_task` 调用瞬间而非任务首次执行时拍摄的；`reset_parent_token_inside_child_task_raises_value_error_bool=true` 确认在子 Task 内 reset 外层生成的 token 抛 `ValueError`。

跨线程层面三项厘清了「自动传播」的精确边界：`to_thread_propagates_caller_context_value_bool=true` 与 `to_thread_internal_mutation_does_not_leak_back_to_caller_bool=true` 组合表明 `asyncio.to_thread` 会把调用方 `'caller-42'` 传进工作线程，线程里改成 `'inside-thread'` 只影响线程自己的上下文副本，协程醒来读到的仍是 `'caller-42'`；而 `raw_threading_thread_without_copy_context_not_propagated_bool=true` 则显示裸 `threading.Thread` 不经过 `copy_context` 时读到的只是线程内 fallback 值 `'raw-fallback'`。

## 常见报错与排查对照

使用 `ContextVar` 时的常见异常与隐性行为对照排查表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 报 `LookupError` 但代码里明明声明了 ContextVar | 声明时没给 `default=`，当前上下文也还没执行过 `set`，就调了无参 `get()` | 给构造器补一个合理默认值，或调用 `var.get(default_value)`，必要时用 `try/except LookupError` |
| 报 `RuntimeError: Token has already been used once` | 同一个 token 对象被 `reset()` 了两次（例如封装器重复调用与手动调用叠加） | 把 token 复位收敛到唯一的 `finally` 块里，或 reset 后立即把 token 变量置空防重入 |
| 报 `ValueError: Token ... was created in a different Context` | 在子 Task 或其他线程/上下文里 reset 由父上下文生成的 token | 在创建 token 的同一个上下文层级里负责 reset（例如在设置它的协程自己的 `finally` 里 reset） |
| 并发请求的日志里 trace_id 互相串号 | 用模块全局普通变量存请求信息，或者把可变 list/dict 设为 default 后原地修改共享对象 | 用 `ContextVar` 存不可变值；收集列表每次 `set` 新列表或拷贝后追加，绝不改共享默认对象 |
| 子线程或线程池任务里读不到主流程的 trace_id | 原生 `threading.Thread` 或 `loop.run_in_executor` 默认不复制 `ContextVar` 上下文 | 优先改用 `asyncio.to_thread`，或在提交前 `copy_context()` 并用 `ctx.run(fn, ...)` 包装目标函数 |
| `var.set(None)` 之后 `var.get("default")` 没返回期望默认值 | 把「显式设置为 None」和「从未设置过」混为一谈，get 的 fallback 只在未设置时生效 | 判断逻辑里显式区分 `None` 与缺省（如先判 `val is None`），不要把 None 当未设置哨兵 |

## 进阶实测：Context.run 状态持久化、None 与未设置区分、乱序 token 复位与共享可变默认值

进阶脚本深入 `Context` 对象本身的映射与执行语义，验证 8 项容易踩坑的细节，全部输出 `true`。

```python
import asyncio
import contextvars
import threading

def raises(exc_type, fn):
    try:
        fn()
        return False
    except exc_type:
        return True

def main():
    v = contextvars.ContextVar('ctxmap')
    ctx_before = contextvars.copy_context()
    v.set('captured')
    ctx_after = contextvars.copy_context()

    seen_in_thread = []
    def run_in_raw_thread():
        seen_in_thread.append(ctx_after.run(v.get, 'miss'))
        seen_in_thread.append(ctx_after.run(lambda: (v.set('thread-local'), v.get())[1]))
    th = threading.Thread(target=run_in_raw_thread)
    th.start()
    th.join()

    u = contextvars.ContextVar('unset_u')
    ctx_empty = contextvars.copy_context()

    nested = contextvars.ContextVar('nested', default='d0')
    outer_ctx = contextvars.copy_context()
    def inner_fn():
        nested.set('inner-val')
        return nested.get()
    inner_ret = outer_ctx.run(inner_fn)
    outer_after = nested.get('unset-after')
    ctx_inner_stored = outer_ctx.get(nested, 'no-entry')

    nv = contextvars.ContextVar('nullable')
    nv_default_fb = nv.get('fallback')
    nv.set(None)
    nv_get_with_fb = nv.get('fallback')

    ov = contextvars.ContextVar('order', default='d')
    t1 = ov.set('a')
    t2 = ov.set('b')
    ov.reset(t1)
    mid_after_t1 = ov.get()
    ov.reset(t2)
    final_after_t2 = ov.get()

    async def heavy():
        cv = contextvars.ContextVar('cv', default=0)
        async def one(k):
            cv.set(k)
            for step in range(20):
                cv.set(k * 100 + step)
                await asyncio.sleep(0)
                if cv.get() != k * 100 + step:
                    return False
            return True
        res = await asyncio.gather(*[asyncio.create_task(one(k)) for k in range(1, 9)])
        return all(res) and cv.get() == 0
    heavy_ok = asyncio.run(heavy())

    av = contextvars.ContextVar('after_run', default='outside')
    async def runner_set():
        av.set('inside-run')
        return av.get()
    inside_val = asyncio.run(runner_set())
    outside_val = av.get()

    mv = contextvars.ContextVar('mutable', default=[])
    async def mutate_default():
        mv.get().append(99)
    asyncio.run(mutate_default())
    shared_mutated = list(mv.get())

    checks = {
        'copy_context_run_inside_raw_thread_propagates_snapshot_and_isolates_mutations_bool': seen_in_thread == ['captured', 'thread-local'] and v.get() == 'captured' and v not in ctx_before and ctx_after[v] == 'thread-local',
        'context_mapping_in_operator_true_after_set_and_keyerror_on_missing_bool': (v in ctx_after) and ctx_after[v] == 'thread-local' and raises(KeyError, lambda: ctx_empty[u]) and (u not in ctx_empty),
        'context_run_synchronous_call_keeps_outer_context_value_unchanged_bool': inner_ret == 'inner-val' and outer_after == 'unset-after' and ctx_inner_stored == 'inner-val',
        'set_none_is_set_value_and_does_not_fall_back_to_get_default_bool': nv_default_fb == 'fallback' and nv_get_with_fb is None,
        'out_of_order_token_reset_restores_each_tokens_own_old_value_bool': mid_after_t1 == 'd' and final_after_t2 == 'a',
        'eight_concurrent_tasks_20_yields_each_never_cross_talk_bool': heavy_ok,
        'asyncio_run_task_context_changes_do_not_leak_to_outer_thread_bool': inside_val == 'inside-run' and outside_val == 'outside',
        'mutable_default_list_append_mutates_shared_object_across_contexts_bool': shared_mutated == [99],
    }
    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")

main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
copy_context_run_inside_raw_thread_propagates_snapshot_and_isolates_mutations_bool=true
context_mapping_in_operator_true_after_set_and_keyerror_on_missing_bool=true
context_run_synchronous_call_keeps_outer_context_value_unchanged_bool=true
set_none_is_set_value_and_does_not_fall_back_to_get_default_bool=true
out_of_order_token_reset_restores_each_tokens_own_old_value_bool=true
eight_concurrent_tasks_20_yields_each_never_cross_talk_bool=true
asyncio_run_task_context_changes_do_not_leak_to_outer_thread_bool=true
mutable_default_list_append_mutates_shared_object_across_contexts_bool=true
```

第一项 `copy_context_run_inside_raw_thread_propagates_snapshot_and_isolates_mutations_bool=true` 包含了一个很实用的进阶发现：把 `ctx = copy_context()` 传进原生线程，第一次 `ctx.run(v.get, ...)` 读到主线程快照 `'captured'`，紧接着在同一个 `ctx` 上第二次 `ctx.run` 里把 `v` 改成 `'thread-local'`，结果**该 `Context` 对象内部记住了这次修改**（后续 `ctx[v]` 读出来就是 `'thread-local'`），而外层主线程的 `v.get()` 依然保持 `'captured'` 不受污染！这说明 `Context.run` 不是每次运行都自动重置回初始快照，它就像一个独立的、可重复进入的「平行宇宙状态沙盒」，多次进入会延续上次留下的状态。如果每次调用都想要干净快照，就每次重新 `copy_context()`。

第二、三、四项把映射与空值语义讲透：`context_mapping_in_operator_true_after_set_and_keyerror_on_missing_bool=true` 验证已设置的变量满足 `v in ctx` 且可用 `ctx[v]` 取出当前值（含上面改过的 `'thread-local'`），未设置的变量满足 `u not in ctx` 且 `ctx[u]` 抛 `KeyError`；`context_run_synchronous_call_keeps_outer_context_value_unchanged_bool=true` 确认 `ctx.run` 内部 `set` 只在 `ctx` 内可见（`outer_ctx` 内已存 `'inner-val'`），外层原本未设置的变量 `get('unset-after')` 仍返回 `'unset-after'`；`set_none_is_set_value_and_does_not_fall_back_to_get_default_bool=true` 证明 `v.set(None)` 之后 `v.get('fallback')` 返回的是 `None`（`is None` 为真），因为 `None` 是一个已设置的合法值。

第五项是本机实测最能颠覆「栈式 token」直觉的结果——`out_of_order_token_reset_restores_each_tokens_own_old_value_bool=true`：初始默认值 `'d'`，依次 `t1 = set('a')`（t1 记的旧值是 `'d'`）、`t2 = set('b')`（t2 记的旧值是 `'a'`）。先 `reset(t1)` 变量变成 `'d'`，再 `reset(t2)` 变量竟然变回了 **`'a'`**！Python 既不报错也不按后进先出顺序处理，每个 token 只负责恢复它自己记录的那个 `old_value`。所以 token 必须严格配对使用（先进后出），跨层级交叉 reset 会造成诡异的值回跳。最后三项 `eight_concurrent_tasks_20_yields_each_never_cross_talk_bool=true`（8 个任务各自循环 20 次 `set` 后立即 `await asyncio.sleep(0)` 让出再读，160 次交错读写全部无串号）、`asyncio_run_task_context_changes_do_not_leak_to_outer_thread_bool=true` 和 `mutable_default_list_append_mutates_shared_object_across_contexts_bool=true`（默认 list 被子上下文原地 append 后外层共享列表确实多出 `99`）把并发隔离边界与可变默认值陷阱完整闭环验证。

## 注意事项与适用边界

- `ContextVar` 隔离的是变量绑定关系而非对象深拷贝，默认值若为 list、dict 等可变对象，跨上下文原地修改会互相污染，务必每次创建新对象绑定。
- token 不是严格的栈帧结构，交叉乱序 `reset` 不会报错而是直接恢复各 token 记录的 `old_value`，务必在创建它的同一层级 `try/finally` 中配对复位。
- `asyncio.to_thread` 会自动复制上下文，但原生 `threading.Thread` 与 `loop.run_in_executor` 不会自动复制，跨线程提交任务前请显式 `copy_context().run` 包装。
- 同步阻塞代码如果长时间在单个线程里连续处理多个不相关任务且复用同一个 `Context` 对象反复 `run`，上一次留在该 `Context` 里的值会带进来，建议每次任务使用新的 `copy_context()`。

