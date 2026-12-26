---
title: Python sys.monitoring 实测：tool_id 生命周期、回调参数差异与事件屏蔽重启
slug: python-sys-monitoring-toolid-callbacks
summary: 实测 Python sys.monitoring 位置参数约束、单事件回调与异常互补事件。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-06'
publishedAt: '2026-10-06'
tags:
- python
- sys-monitoring
- 调试
- 性能分析
- 字节码监控
---

在 Python 3.12+ 里做覆盖率统计、轻量级性能剖析、调试器断点或自定义运行时监控时，除了老牌的 `sys.settrace`，标准库解释器还内置了一套专门面向工具的低开销监控接口：**`sys.monitoring`**，它把「工具身份注册（`tool_id`）」「事件掩码开关」「回调函数注册」拆开管理，允许多个工具（或同一进程内的多个独立监控器）各自订阅不同事件而互不覆盖对方回调——这与 `sys.settrace` 全局只有一条 trace 链路的模型完全不同。

我们在 Python 3.13.10（Windows）上对 `sys.monitoring` 的全部公开函数、18 个事件常量和异常路径行为做了逐项实测，发现了一批不看源码很容易踩错的细节：**八个核心 API 全部是仅限位置参数（positional-only）函数**，传关键字参数直接抛 `TypeError`；`set_events` 接受按位或组合的事件掩码，但 **`register_callback` 每次只能注册单个事件常量**（把 `PY_START` 与 `PY_RETURN` 或在一起传给它会直接抛 `ValueError`）；不同事件的回调参数个数不一样（`PY_START` 两参、`PY_RETURN` 三参、`CALL` 四参，而且 `CALL` 的第一个参数是**调用方**代码对象而非被调函数代码对象！）；函数因异常退出时 **`PY_RETURN` 根本不会触发**，互补的是 `PY_UNWIND`；回调里返回 `mon.DISABLE` 会按代码位置关闭该事件，需要 `restart_events()` 才能恢复。下面把精确规则与可直接复用的封装方式写清楚。

### 1. 模块结构、预定义工具 ID 与事件常量表

`sys.monitoring` 在 Python 3.13 里公开的名字实测包括：四个预定义工具 ID 常量、两个哨兵对象 `DISABLE` 和 `MISSING`、事件常量命名空间 `events`，以及八个核心函数 `use_tool_id`、`free_tool_id`、`get_tool`、`register_callback`、`set_events`、`get_events`、`set_local_events`、`get_local_events`，外加全局重启函数 `restart_events`（注意 `restart_events()` 是零参数调用，不需要传 `tool_id`！）。

- **预定义工具 ID**：`DEBUGGER_ID = 0`、`COVERAGE_ID = 1`、`PROFILER_ID = 2`、`OPTIMIZER_ID = 5`。有效 `tool_id` 整数范围严格是 **`0` 到 `5`（共 6 个槽位）**——传 `-1`、`6`、`99` 都抛 `ValueError`，报错文本精确为 `invalid tool -1 (must be between 0 and 5)`（数字随入参替换）。自己写临时监控工具时不要硬编码占用 `0/1/2/5`（那是留给调试器、覆盖率、性能分析器和解释器优化器的固定编号），用循环在 `0..5` 里找 `get_tool(i) is None` 的空闲槽位最稳。
- **`events` 命名空间共 18 个公开常量，全部是整数且互不冲突**：`NO_EVENTS = 0`，其余 **17 个恰好是从 `1`（`2^0`）到 `65536`（`2^16`）的连续 17 个 2 的幂单比特掩码**：`PY_START=1`、`PY_RESUME=2`、`PY_RETURN=4`、`PY_YIELD=8`、`CALL=16`、`LINE=32`、`INSTRUCTION=64`、`JUMP=128`、`BRANCH=256`、`STOP_ITERATION=512`、`RAISE=1024`、`EXCEPTION_HANDLED=2048`、`PY_UNWIND=4096`、`PY_THROW=8192`、`RERAISE=16384`、`C_RETURN=32768`、`C_RAISE=65536`。因为每个事件都是独立二进制位，所以 `set_events` 才能用按位或自由组合成掩码（例如 `PY_START` 1 加 `PY_RETURN` 4 合成掩码整数 `5`）。
- **哨兵常量 `DISABLE` 与 `MISSING`**：两者类型都是内置 `object`（不是普通整数 0 也不是 `None`），`type(x) is object`，且 `mon.DISABLE is not mon.MISSING`、`repr` 不同。它们只能由回调函数**作为返回值**交还给解释器表达特殊控制语义（下文详述），绝不要把 `mon.DISABLE` 或 `None` 当成 `set_events` 的事件掩码传。

### 2. 八个 API 全部「仅限位置参数」，签名单次核对

用 `inspect.signature` 实测以下 8 个函数的全部参数 `kind` 都是 `inspect.Parameter.POSITIONAL_ONLY`（函数签名文本末尾带 `/` 标记）：
- `use_tool_id(tool_id, name, /)` -> 返回 `None`；`name` 字符串注册后可用 `get_tool(tool_id)` 读回。
- `free_tool_id(tool_id, /)` -> 释放槽位（返回 `None`）。
- `get_tool(tool_id, /)` -> 已注册返回注册的 `name` 字符串，未注册/已释放返回 `None`。
- `register_callback(tool_id, event, func, /)` -> 注册回调，传 `func=None` 清除该事件回调。
- `set_events(tool_id, event_set, /)` / `get_events(tool_id, /)` -> 设置/读取该工具的全局事件掩码（`get_events` 返回整数）。
- `set_local_events(tool_id, code, event_set, /)` / `get_local_events(tool_id, code, /)` -> 设置/读取**指定代码对象（`code` 对象的 `__code__`）局部**的事件掩码（返回整数掩码）。
- `restart_events()` -> 无参数，返回 `None`。

实测用关键字方式调用 `mon.set_events(tool_id=tid, event_set=ev.PY_START)` 直接抛 **`TypeError: sys.monitoring.set_events() takes no keyword arguments`**——写封装代码或抄代码时全部按位置顺序传参，不要给 `tool_id=`、`event_set=` 等起关键字名。

### 3. 生命周期与「一个回调对应一个事件」规则

- **注册与重名占用**：空闲槽位 `get_tool(i)` 初始为 `None`，`use_tool_id(i, 'my-tool')` 返回 `None` 后 `get_tool(i)` 返回 `'my-tool'`；如果该槽位已被占用（例如重复对同一个 `i` 调 `use_tool_id`），抛 **`ValueError: tool 3 is already in use`**（数字为你传入的槽位号）。
- **`set_events` 掩码组合 vs `register_callback` 单事件限制**：`set_events(tid, ev.PY_START | ev.PY_RETURN)` 合法且 `get_events(tid)` 返回整数 **`5`**；但 **`register_callback(tid, ev.PY_START | ev.PY_RETURN, cb)` 抛 `ValueError: The callback can only be set for one event at a time`**！也就是说：想让同一个 Python 函数处理多个事件，必须**对每个事件分别调用一次 `register_callback`**（可以传同一个函数对象，在函数内部根据参数个数或闭包区分；也可以用不同回调函数分别处理）。实测 `register_callback` 重复调用同一 `(tool_id, event)` 是**替换旧回调**而非叠加多个监听器：先注册 cb1 再注册 cb2 后触发一次事件，只有 cb2 计数加 1、cb1 不再增加；传 `func=None` 则清空回调（之后即使事件掩码还开着也不会进 Python 回调）。
- **掩码为 0 与清理幂等**：`set_events(tid, ev.NO_EVENTS)`（即传 `0`）后 `get_events(tid)` 返回 `0`，即使回调函数仍注册着也不会被调用。`free_tool_id(tid)` 释放时**不要求事先手动清掉事件或回调**（实测带着激活的事件与回调直接 `free_tool_id` 也能干净释放，`get_tool` 变回 `None`）；而且 **`free_tool_id` 对已释放的槽位重复调用不会抛错**（幂等安全，实测连续调两次均无异常）。不过在团队代码里显式先 `set_events(tid, 0)` 再释放仍是清晰的好习惯。

### 4. 各事件回调参数个数与含义实测（最容易写错的地方！）

因为 `register_callback` 只给事件类型不给包装签名，回调函数形参必须严格匹配对应事件的参数个数。本机实测确认的参数形态：

- **`PY_START`（值 1）**：**2 参** `(code, offset)`——`code` 是被启动函数的代码对象（`types.CodeType`），函数入口实测 `offset` 为整数 `0`。
- **`PY_RETURN`（值 4）**：**3 参** `(code, offset, retval)`——第 3 参是真实返回值对象（例如函数返回 `16` 时 `retval` 就是整数 `16`），`offset` 为返回点整数偏移。
- **`PY_UNWIND`（值 4096）**：**3 参** `(code, offset, exc)`——函数因未捕获异常退栈时触发（替代不会发生的 `PY_RETURN`），第 3 参是异常实例（如 `ValueError` 对象）。
- **`CALL`（值 16）**：**4 参** `(code, offset, callable, arg0)`——**`code` 是发起调用的调用方代码对象（caller）**，第 3 参 `callable` 才是被调用的函数或内置函数对象，第 4 参 `arg0` 是传给被调对象的第一个参数值（例如调用 `mul3(7)` 时 `arg0` 就是整数 `7`）。
- **`LINE`（值 32）**：**2 参** `(code, line_number)`——第 2 参实测是**源码行号整数**（连续三行函数体依次报告 `co_firstlineno+1, +2, +3`），不是字节码偏移。
- **`PY_RESUME`（值 2）**：**2 参** `(code, offset)`——生成器恢复执行时触发，第 2 参为整数偏移。
- **`PY_YIELD`（值 8）**：**3 参** `(code, offset, yielded_value)`——第 3 参是 `yield` 产出的值（实测产出 `10`、`20` 时两次回调第 3 参依次为 `10`、`20`）。
- **`RAISE`（值 1024）**：**3 参** `(code, offset, exc)`——异常被抛出或传播经过帧时触发：普通未捕获异常会在抛出函数和调用链传播帧分别出现（详见下文第 5 节）。
- **`EXCEPTION_HANDLED`（值 2048）**：**3 参** `(code, offset, exc)`——异常在某函数中被 `except` 捕获处理时触发，实测只在捕获方 `handler` 帧出现。

这里最值得敲黑板的是 **`CALL` 事件第一个参数 `code` 是调用方代码对象**：我们写测试时用 `args[0] is mul3.__code__` 过滤结果抓到 **0 条**，改成按 `args[2] is mul3`（被调 callable 身份）过滤后立刻抓到唯一 1 条，且打印出 `args[0].co_name` 是调用者（外层包装函数），`args[2]` 正是 `mul3` 函数本身，`args[3]` 是 `7`！写调用链拦截/调用次数统计脚本时，要统计「谁被调用了」看第 3 参 `callable`，要统计「在哪个函数里发起了调用」才看第 1 参 `code`。另外回调定义成 `def cb(*args):` 再按 `args` 长度或闭包绑定的事件类型分发，比自己手动记「这个事件到底两参还是三参」更抗错——但正式代码建议每个事件写显式签名并用闭包/functools.partial 绑定事件名（因为所有注册 API 不接受额外位置回调参数，`register_callback` 只收 3 个位置参数，不能多传 userData！）。

### 5. 异常路径互补关系：`PY_RETURN` 与 `PY_UNWIND`、`RAISE` 与 `EXCEPTION_HANDLED`

用「`r_func` 抛 `ValueError` 被外层 `h_func` 的 `try/except ValueError` 捕获返回 `'handled-ok'`」的经典双层函数实测：
- **`PY_RETURN` 在抛异常的 `boom` 函数上触发次数为 `0`**——函数不是正常 return 退出而是异常退出栈时，`PY_RETURN` 不会来救场！如果你不订阅 `PY_UNWIND`，做函数耗时统计或函数级调用配对计数（start/end 配对）就会遇到「进了函数永远没出来」的悬挂栈，长期监控会把未配对栈越积越长。**做函数进出配对监控必须同时监听 `PY_START` 与 `PY_RETURN | PY_UNWIND`（分开各注册一次回调）**。
- **`PY_UNWIND`**：只在**发生退栈且异常未被本函数接住**的那一层触发——本例中 `boom`/`raiser` 触发 1 次 `PY_UNWIND`，外层捕获了异常的 `handler` 没有退栈所以**不触发 `PY_UNWIND`**。我们联合订阅 `PY_RETURN | PY_UNWIND` 跑先 `normal()` 后 `exc()`：日志精确为正常函数只记一条 `RET`、异常函数只记一条 `UNW`，互不重复互不遗漏，验证了完美互补关系。
- **`RAISE`（1024）**：在异常被抛出的函数和异常向外传播经过的调用方帧都会出现——本例 `RAISE` 回调记录的函数名集合是 **`{'r_func', 'h_func'}`**（抛出的 `r_func` 和传播到的 `h_func` 各触发一次，回调收到 3 参且第 3 参为 `ValueError` 实例）。
- **`EXCEPTION_HANDLED`（2048）**：只在**真正用 `except` 处理掉异常的那一层**触发——本例精确只在 `h_func` 出现（记录列表 `['h_func']`），抛出层 `r_func` 不出现。因此统计「未处理异常逃逸」与「已被捕获异常」时，`EXCEPTION_HANDLED` 是精准定位处理点的钩子，而 `RAISE` 更适合追踪异常传播轨迹。

### 6. 按代码对象局部监控：`set_local_events` 降低无关开销

全局 `set_events(tid, mask)` 会对解释器执行的所有代码对象匹配该掩码；如果你只想监控项目里某几个热点函数而不想给整个进程所有函数挂 `PY_START` 回调过滤，使用 **`set_local_events(tool_id, code_obj, mask)`**（参数顺序固定为 `tool_id`、`__code__` 代码对象、事件掩码）：
- 实测在全局 `set_events(tid, 0)` 基础上执行 `set_local_events(tid, f_a.__code__, ev.PY_START)`，`get_local_events(tid, f_a.__code__)` 返回整数 `1`；随后各调用 `f_a()` 和 `f_b()` 一次，回调里**只收到 `'f_a'` 一次**，`f_b` 完全没触发（`names` 列表精确等于 `['f_local_a']`）。
- 清除局部监控用 `set_local_events(tid, f_a.__code__, 0)`，清完后 `get_local_events` 返回 `0`。
- 典型组合用法：全局 `set_events` 只开少数粗粒度事件（甚至先不开全局），对你关心的业务入口函数代码对象用 `set_local_events` 精确开启 `PY_START`/`PY_RETURN`，热路径过滤逻辑都在解释器层完成，比「全局开事件再在 Python 回调里 if 过滤」快得多。

### 7. `DISABLE` 返回值与 `restart_events()`：局部临时关闭与恢复

很多事件回调文档提到返回 `sys.monitoring.DISABLE` 可以「禁用事件」——实测它的粒度与恢复方式是：
- 回调函数对某个 `code` 位置返回 **`mon.DISABLE`** 后，**该事件在这个具体代码位置上对本工具被关闭**：我们连续调用同一函数 `dis_target()` 两次，回调只执行了 **1 次**（第 2 次该位置回调被跳过，`count` 停在 `1`）。
- 如果在回调里**返回普通 `None`**（不写 return 默认就是 `None`）：不会关闭事件！同样连续调用两次回调计数精确为 **`2`**（每次都触发）。所以千万别把「返回 None」和「返回 DISABLE」混为一谈。
- 调 **`mon.restart_events()`**（无参数，返回 `None`）后，之前被 `DISABLE` 关闭的代码位置重新启用：我们再调一次目标函数，同一个回调的计数立刻从 `1` 变成 **`2`**（重新触发），随后下一次调用又因再次返回 `DISABLE` 而不触发（再调一次计数仍停在 `2`，实测精确吻合 `1 -> restart -> 2 -> 2` 序列）。
- 注意 `restart_events()` 是解释器级恢复操作（会重启因 DISABLE 停用的事件位置以重新评估启用状态），不要在每次回调里频繁调用它，否则就失去了 `DISABLE` 省开销的意义；适合在设置完新的全局掩码或批量重新配置监控规则后统一调用一次。

## 操作与核心参数

下面脚本用上下文管理器封装了 `tool_id` 的自动寻找空闲槽位、结束统一清理回调与释放，演示位置参数校验、单事件回调限制、`PY_START`/`PY_RETURN`/`CALL` 参数形态、正常返回与异常退栈互补、局部代码对象监控、`DISABLE`/`restart_events` 和异常三事件分工。

```python
import contextlib
import inspect
import sys

mon = sys.monitoring
ev = mon.events
print('--- Predefined tool IDs and positional-only signatures ---')
print('tool ids: DEBUGGER_ID=%d COVERAGE_ID=%d PROFILER_ID=%d OPTIMIZER_ID=%d' % (
    mon.DEBUGGER_ID, mon.COVERAGE_ID, mon.PROFILER_ID, mon.OPTIMIZER_ID))
print('set_events signature:', inspect.signature(mon.set_events), '| register_callback signature:', inspect.signature(mon.register_callback))

ALL_EVENTS = [ev.PY_START, ev.PY_RESUME, ev.PY_RETURN, ev.PY_YIELD, ev.CALL, ev.LINE,
              ev.INSTRUCTION, ev.JUMP, ev.BRANCH, ev.STOP_ITERATION, ev.RAISE,
              ev.EXCEPTION_HANDLED, ev.PY_UNWIND, ev.PY_THROW, ev.RERAISE, ev.C_RETURN, ev.C_RAISE]

@contextlib.contextmanager
def use_tool(slot_name):
    tid = next(i for i in range(6) if mon.get_tool(i) is None)
    mon.use_tool_id(tid, slot_name)
    try:
        yield tid
    finally:
        try:
            mon.set_events(tid, 0)
        except Exception:
            pass
        for e in ALL_EVENTS:
            try:
                mon.register_callback(tid, e, None)
            except Exception:
                pass
        mon.free_tool_id(tid)

def calc(a, b):
    c = a + b
    return c * 3

def boom():
    raise ValueError('demo-boom')

def wrap_boom():
    try:
        boom()
    except ValueError:
        return 'caught'

with use_tool('demo-core-tool') as tid:
    print('registered tool name via get_tool:', repr(mon.get_tool(tid)))
    try:
        mon.set_events(tool_id=tid, event_set=ev.PY_START)
    except TypeError as e:
        print('keyword call rejected:', e)
    try:
        mon.register_callback(tid, ev.PY_START | ev.PY_RETURN, lambda *a: None)
    except ValueError as e:
        print('combined mask in register_callback rejected:', e)

    starts, rets = [], []
    def on_start(code, offset):
        if code is calc.__code__:
            starts.append((code.co_name, offset))
    def on_ret(code, offset, retval):
        if code is calc.__code__:
            rets.append((offset, retval))
    mon.register_callback(tid, ev.PY_START, on_start)
    mon.register_callback(tid, ev.PY_RETURN, on_ret)
    mon.set_events(tid, ev.PY_START | ev.PY_RETURN)
    val = calc(2, 4)
    mon.set_events(tid, 0)
    print('calc(2,4) =', val, '| PY_START (name, offset):', starts, '| PY_RETURN (offset, retval):', rets)

    # CALL event: caller code in arg0, callee callable in arg2, first arg in arg3
    calls_seen = []
    def on_call(*args):
        if len(args) == 4 and args[2] is calc:
            calls_seen.append((args[0].co_name, callable(args[2]), args[3]))
    mon.register_callback(tid, ev.CALL, on_call)
    mon.set_events(tid, ev.CALL)
    calc(5, 6)
    mon.set_events(tid, 0)
    print('CALL event records (caller co_name, is calc callable, arg0 value):', calls_seen)

    # PY_RETURN vs PY_UNWIND complementarity
    path_log = []
    mon.register_callback(tid, ev.PY_RETURN, lambda c, o, rv: path_log.append('RET:' + c.co_name) if c is calc.__code__ or c is boom.__code__ else None)
    def unw_cb(*args):
        if args[0] is boom.__code__:
            path_log.append('UNW:' + args[0].co_name + ':' + type(args[2]).__name__)
    mon.register_callback(tid, ev.PY_UNWIND, unw_cb)
    mon.set_events(tid, ev.PY_RETURN | ev.PY_UNWIND)
    calc(1, 1)
    try:
        boom()
    except ValueError:
        pass
    mon.set_events(tid, 0)
    print('return vs unwind log for calc then boom:', path_log)

    # local events restricted to specific code object
    def other_fn():
        return 99
    local_names = []
    mon.register_callback(tid, ev.PY_START, lambda c, o: local_names.append(c.co_name))
    mon.set_local_events(tid, calc.__code__, ev.PY_START)
    calc(1, 2); other_fn()
    print('set_local_events for calc only -> function names captured:', local_names, '| get_local_events mask:', mon.get_local_events(tid, calc.__code__))
    mon.set_local_events(tid, calc.__code__, 0)

    # DISABLE sentinel and restart_events
    d_count = {'n': 0}
    def on_dis(code, offset):
        if code is calc.__code__:
            d_count['n'] += 1
            return mon.DISABLE
    mon.register_callback(tid, ev.PY_START, on_dis)
    mon.set_events(tid, ev.PY_START)
    calc(1, 1); calc(1, 1)
    before_restart = d_count['n']
    mon.restart_events()
    calc(1, 1)
    print('DISABLE test: hits after 2 calls =', before_restart, '| hits after restart_events + 1 more call =', d_count['n'])

    # exception event trio
    trio = {'RAISE': [], 'HANDLED': [], 'UNWIND': []}
    mon.register_callback(tid, ev.RAISE, lambda *a: trio['RAISE'].append(a[0].co_name) if a[0] in (boom.__code__, wrap_boom.__code__) else None)
    mon.register_callback(tid, ev.EXCEPTION_HANDLED, lambda *a: trio['HANDLED'].append(a[0].co_name) if a[0] in (boom.__code__, wrap_boom.__code__) else None)
    mon.set_events(tid, ev.RAISE | ev.EXCEPTION_HANDLED)
    wrap_boom()
    mon.set_events(tid, 0)
    print('RAISE fired in functions:', trio['RAISE'], '| EXCEPTION_HANDLED fired in:', trio['HANDLED'])

print('after context exit, monitoring tool cleaned up (no registered tools left from us):', all(mon.get_tool(i) != 'demo-core-tool' for i in range(6)))
```

| Python 3.13.10 实测行为 | 调用签名或常量值 | Python 3.13.10 实测行为 |
|---|---|---|
| 工具槽位与预定义 ID | 范围 `0..5`；预定义 `DEBUGGER_ID=0`、`COVERAGE_ID=1`、`PROFILER_ID=2`、`OPTIMIZER_ID=5` | 越界（`-1`、`6`、`99`）抛 `ValueError` 消息 `invalid tool N (must be between 0 and 5)`；空闲槽位用 `get_tool(i) is None` 判断 |
| `use_tool_id` / `get_tool` / `free_tool_id` | 均仅限位置参数（带 `/`） | `use_tool_id` 返回 `None`，重复占同槽抛 `ValueError: tool N is already in use`；`get_tool` 返回注册名或 `None`；`free_tool_id` 幂等可重复释放 |
| `register_callback(tool_id, event, func)` | 单次 `event` 只能是单个事件常量，不可按位或 | 传 `PY_START` 与 `PY_RETURN` 的位或组合值（5）抛 `ValueError: The callback can only be set for one event at a time`；重复注册替换旧回调；`func=None` 清除回调 |
| `set_events` / `get_events` | 设置事件掩码位或组合 | `set_events` 返回 `None`，`get_events` 返回整数掩码（如同时开启 `PY_START` 与 `PY_RETURN` 得 `5`、开启 `PY_START` 与 `LINE` 得 `33`）；传 `NO_EVENTS`(0) 清空 |
| `set_local_events` / `get_local_events` | 参数 `(tool_id, code_obj, event_set)` / `(tool_id, code_obj)` | 只让指定 `__code__` 对象按局部掩码触发对应事件（其他函数不触发）；传掩码 `0` 清除该代码对象局部设置，`get_local_events` 返回整数 |
| `PY_START`（1）与 `PY_RETURN`（4） | `PY_START`: 2 参 `(code, offset)`；`PY_RETURN`: 3 参 `(code, offset, retval)` | 函数正常入口触发 `PY_START`（首偏移 `0`）；正常 return 触发 `PY_RETURN` 携带返回值；抛异常退出不触发 `PY_RETURN` |
| `PY_UNWIND`（4096） | 3 参 `(code, offset, exc)` | 函数因未处理异常退栈时触发（第 3 参为异常实例）；捕获异常的外层调用方未退栈不触发，与 `PY_RETURN` 互补 |
| `CALL`（16） | 4 参 `(code, offset, callable, arg0)` | **第 1 参 `code` 是调用方代码对象**；第 3 参才是被调 callable 对象；第 4 参是传给它的第一个位置参数值 |
| `LINE`（32） | 2 参 `(code, line_number)` | 第 2 参为源码行号整数（连续执行行依次报告对应源码行号） |
| `PY_YIELD`（8）与 `PY_RESUME`（2） | `PY_YIELD`: 3 参 `(code, offset, value)`；`PY_RESUME`: 2 参 `(code, offset)` | 生成器每次 `yield` 触发 `PY_YIELD` 携带产出值；恢复执行触发 `PY_RESUME`（两参） |
| `RAISE`（1024）与 `EXCEPTION_HANDLED`（2048） | 均为 3 参 `(code, offset, exc)` | `RAISE` 在抛出函数与传播途经帧触发；`EXCEPTION_HANDLED` 只在执行 `except` 捕获处理异常的函数触发 |
| `DISABLE` / `MISSING` 与 `restart_events()` | `DISABLE`/`MISSING` 为不同 `object` 哨兵；`restart_events()` 无参 | 回调返回 `DISABLE` 关闭该位置本事件回调（返回 `None` 不关闭）；`restart_events()` 返回 `None` 并恢复被关闭位置使其可再次触发 |

## 实战场景：写一个低开销的函数耗时与未配对调用统计器

假设你要给一个 Python 服务加一个「按需打开 30 秒、统计指定业务函数调用次数与耗时」的内置诊断开关，用 `sys.monitoring` 比 `sys.settrace` 合适得多，但要避开本文实测的坑。下面给出经过本机验证的正确设计。

**1. 工具槽位与清理：写上下文管理器兜底释放。** 6 个工具槽位是进程级稀缺资源，被占用时 `use_tool_id` 会抛 `ValueError`。务必在循环 `0..5` 找到 `get_tool(i) is None` 后再 `use_tool_id`（注意并发线程同时抢同一槽位仍可能有一方失败，捕获 `ValueError` 换下一个候选槽位重试），并用 `try/finally` 保证退出时执行 `set_events(tid, 0)`、清除注册过的回调（`register_callback(tid, eid, None)`）和 `free_tool_id(tid)`。特别是脚本退出或模块热重载时忘调 `free_tool_id`，槽位会被一直占着直到进程结束。

**2. 函数进出配对必须订阅 `PY_RETURN` 和 `PY_UNWIND` 两个事件，且分别调用 `register_callback`。** 常见错误示范：只给 `PY_RETURN` 注册结束回调——一旦业务函数抛异常退出，结束回调不来，你存在字典里的「开始时间栈」只进不出，内存缓慢泄漏且后续耗时统计全部错位。正确做法：
- 分别注册 `register_callback(tid, ev.PY_START, on_start)`、`register_callback(tid, ev.PY_RETURN, on_end)`、`register_callback(tid, ev.PY_UNWIND, on_end_unwind)`（因为 `register_callback` 不接受 `PY_RETURN | PY_UNWIND` 组合值，传组合值直接抛 `ValueError`）。
- 用 `on_start(code, offset)` 与 `on_end(code, offset, retval)` / `on_end_unwind(code, offset, exc)` 的**显式签名差异**天然区分事件来源（两参的是 start，三参的是 end），不需要额外传事件类型参数（API 本身也不支持你多传位置参数！）。
- 用 `set_local_events(tid, fn.__code__, ev.PY_START)` 或全局掩码加 `code is target_code` 过滤，只统计白名单业务函数，避免统计你自己的监控辅助函数引发「监控代码自身被监控」的递归噪音（回调函数内部少调用会再触发被监控事件的复杂 Python 函数）。

**3. 统计调用次数但别把 `CALL` 当 `PY_START` 用错参数。** 如果你只想统计「某函数被调用了几次」，订阅 `PY_START`（每次函数真正进入帧时触发，参数 `(code, offset)`）比订阅 `CALL` 更直观；而 `CALL` 适合审计「在哪个调用点调用了什么可调用对象」（例如拦截高危函数调用方、统计某模块发起的所有外部调用）：此时记住第 1 参 `code` 是调用方帧代码、第 3 参 `callable` 才是被调函数（可以判断 `getattr(callable, '__module__', None)` 或 `callable is target_fn`），第 4 参只是第一个实参（仅反映第一个位置实参，不要假设拿到完整参数元组！）。如果函数抛异常或中途 `return`，统计「调用发起次数」用 `CALL` 或 `PY_START`，统计「完成次数」用 `PY_RETURN`——两者的差值就是异常退出或未完成的次数。

**4. 临时抑制热路径噪音用 `return mon.DISABLE`，需要重新生效再调 `restart_events()`。** 例如只想记录某函数前 10 次调用样本，之后不再关心：在回调里计数满 10 后返回 `mon.DISABLE`，该代码位置的对应事件立刻不再回调（零 Python 回调开销），比每进回调都 if 一次计数上限省资源。后续用户点了「重新采集」按钮时再调 `sys.monitoring.restart_events()` 统一恢复位置启用状态（注意它是无参函数、没有按工具过滤的参数，会作用于解释器内被 DISABLE 的位置，因此自己的工具里恢复后建议重新 `set_events` 明确所需掩码并确认回调仍在）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import contextlib
import inspect
import sys

mon = sys.monitoring
ev = mon.events
ALL_EVENT_IDS = [
    ev.PY_START, ev.PY_RESUME, ev.PY_RETURN, ev.PY_YIELD, ev.CALL, ev.LINE,
    ev.INSTRUCTION, ev.JUMP, ev.BRANCH, ev.STOP_ITERATION, ev.RAISE,
    ev.EXCEPTION_HANDLED, ev.PY_UNWIND, ev.PY_THROW, ev.RERAISE,
    ev.C_RETURN, ev.C_RAISE,
]

checks = {}
def test(name, fn):
    try:
        checks[name] = bool(fn())
    except Exception:
        checks[name] = False

@contextlib.contextmanager
def managed_tool(label):
    tid = None
    for cand in range(6):
        if mon.get_tool(cand) is None:
            try:
                mon.use_tool_id(cand, label)
                tid = cand
                break
            except ValueError:
                continue
    if tid is None:
        raise RuntimeError('no free monitoring tool id')
    try:
        yield tid
    finally:
        try:
            mon.set_events(tid, 0)
        except Exception:
            pass
        for eid in ALL_EVENT_IDS:
            try:
                mon.register_callback(tid, eid, None)
            except Exception:
                pass
        try:
            mon.free_tool_id(tid)
        except Exception:
            pass

def capture_exc(fn):
    try:
        fn()
        return None
    except Exception as e:
        return e

def c1():
    return (mon.DEBUGGER_ID == 0 and mon.COVERAGE_ID == 1 and mon.PROFILER_ID == 2 and mon.OPTIMIZER_ID == 5
            and ev.NO_EVENTS == 0 and ev.PY_START == 1 and ev.PY_RESUME == 2 and ev.PY_RETURN == 4
            and ev.CALL == 16 and ev.LINE == 32 and ev.PY_YIELD == 8)
test('predefined_tool_ids_and_core_event_bit_values_exact_bool', c1)

def c2():
    expected = {-1: 'invalid tool -1 (must be between 0 and 5)', 6: 'invalid tool 6 (must be between 0 and 5)', 99: 'invalid tool 99 (must be between 0 and 5)'}
    for bad, msg in expected.items():
        e = capture_exc(lambda b=bad: mon.use_tool_id(b, 'bad-tool'))
        if not (isinstance(e, ValueError) and str(e) == msg):
            return False
    return True
test('tool_id_valid_range_0_to_5_out_of_range_valueerror_exact_messages_bool', c2)

def c3():
    cand = next(i for i in range(6) if mon.get_tool(i) is None)
    before = mon.get_tool(cand)
    r_use = mon.use_tool_id(cand, 'probe-lifecycle-name')
    mid_name = mon.get_tool(cand)
    dup_err = capture_exc(lambda: mon.use_tool_id(cand, 'second-name'))
    r_free = mon.free_tool_id(cand)
    after = mon.get_tool(cand)
    return (before is None and r_use is None and mid_name == 'probe-lifecycle-name'
            and isinstance(dup_err, ValueError) and str(dup_err) == f'tool {cand} is already in use'
            and r_free is None and after is None)
test('use_get_free_tool_id_lifecycle_and_duplicate_valueerror_message_bool', c3)

def c4():
    fns = [mon.use_tool_id, mon.free_tool_id, mon.get_tool, mon.register_callback,
           mon.set_events, mon.get_events, mon.set_local_events, mon.get_local_events]
    pos_only_ok = True
    for fn in fns:
        params = list(inspect.signature(fn).parameters.values())
        if not params or any(p.kind is not inspect.Parameter.POSITIONAL_ONLY for p in params):
            pos_only_ok = False
    with managed_tool('pos-only-test') as tid:
        kw_err = capture_exc(lambda: mon.set_events(tool_id=tid, event_set=ev.PY_START))
    return pos_only_ok and isinstance(kw_err, TypeError) and 'takes no keyword arguments' in str(kw_err)
test('all_eight_core_apis_are_positional_only_and_kw_call_typeerror_bool', c4)

def c5():
    with managed_tool('bitmask-single-cb') as tid:
        r_set = mon.set_events(tid, ev.PY_START | ev.PY_RETURN)
        got_mask = mon.get_events(tid)
        e_comb = capture_exc(lambda: mon.register_callback(tid, ev.PY_START | ev.PY_RETURN, lambda a, b: None))
        r_reg = mon.register_callback(tid, ev.PY_START, lambda a, b: None)
        mon.set_events(tid, ev.NO_EVENTS)
        got_zero = mon.get_events(tid)
    return (r_set is None and got_mask == 5 and isinstance(got_mask, int)
            and isinstance(e_comb, ValueError) and str(e_comb) == 'The callback can only be set for one event at a time'
            and r_reg is None and got_zero == 0)
test('set_events_bitmask_5_vs_register_callback_single_event_valueerror_bool', c5)

def sample_add(a, b):
    total = a + b
    return total * 2

def c6():
    starts = []
    rets = []
    def cb_s(code, offset):
        if code is sample_add.__code__:
            starts.append((code.co_name, offset))
    def cb_r(code, offset, retval):
        if code is sample_add.__code__:
            rets.append((offset, retval))
    with managed_tool('start-ret-test') as tid:
        mon.register_callback(tid, ev.PY_START, cb_s)
        mon.register_callback(tid, ev.PY_RETURN, cb_r)
        mon.set_events(tid, ev.PY_START | ev.PY_RETURN)
        val = sample_add(3, 5)
        mon.set_events(tid, 0)
    return (val == 16 and len(starts) == 1 and starts[0] == ('sample_add', 0)
            and len(rets) == 1 and isinstance(rets[0][0], int) and rets[0][1] == 16)
test('py_start_args_code_offset0_and_py_return_3args_code_offset_retval_bool', c6)

def boom_fn():
    raise ValueError('exc-test-123')

def c7():
    ret_cnt = {'n': 0}
    unw = []
    def cb_ret(code, offset, retval):
        if code is boom_fn.__code__:
            ret_cnt['n'] += 1
    def cb_unw(*args):
        if args[0] is boom_fn.__code__:
            unw.append((len(args), args[2]))
    with managed_tool('unwind-test') as tid:
        mon.register_callback(tid, ev.PY_RETURN, cb_ret)
        mon.register_callback(tid, ev.PY_UNWIND, cb_unw)
        mon.set_events(tid, ev.PY_RETURN | ev.PY_UNWIND)
        try:
            boom_fn()
        except ValueError:
            pass
        mon.set_events(tid, 0)
    return (ret_cnt['n'] == 0 and len(unw) == 1 and unw[0][0] == 3
            and isinstance(unw[0][1], ValueError) and str(unw[0][1]) == 'exc-test-123')
test('py_return_zero_on_raise_and_py_unwind_fires_3args_with_exception_bool', c7)

def r_func():
    raise ValueError('boom-in-r')

def h_func():
    try:
        r_func()
    except ValueError:
        return 'handled-ok'

def c8():
    raise_names = []
    raise_arglens = set()
    handled_names = []
    def cb_r(*args):
        if args[0] in (r_func.__code__, h_func.__code__):
            raise_names.append(args[0].co_name)
            raise_arglens.add(len(args))
    def cb_h(*args):
        if args[0] in (r_func.__code__, h_func.__code__):
            handled_names.append(args[0].co_name)
    with managed_tool('raise-handled-test') as tid:
        mon.register_callback(tid, ev.RAISE, cb_r)
        mon.register_callback(tid, ev.EXCEPTION_HANDLED, cb_h)
        mon.set_events(tid, ev.RAISE)
        res1 = h_func()
        r_names_snapshot = list(raise_names)
        mon.set_events(tid, 0)
        mon.set_events(tid, ev.EXCEPTION_HANDLED)
        res2 = h_func()
        mon.set_events(tid, 0)
    return (res1 == 'handled-ok' and res2 == 'handled-ok'
            and set(r_names_snapshot) == {'r_func', 'h_func'} and raise_arglens == {3}
            and handled_names == ['h_func'])
test('raise_event_fires_at_raise_and_caller_frames_while_exception_handled_only_at_catcher_bool', c8)

def mul3(n):
    return n * 3

def caller_of_mul3():
    return mul3(7)

def c9():
    captured = []
    def cb_call(*args):
        if len(args) == 4 and args[2] is mul3:
            captured.append(args)
    with managed_tool('call-event-test') as tid:
        mon.register_callback(tid, ev.CALL, cb_call)
        mon.set_events(tid, ev.CALL)
        v = caller_of_mul3()
        mon.set_events(tid, 0)
    return (v == 21 and len(captured) == 1 and len(captured[0]) == 4
            and captured[0][0] is caller_of_mul3.__code__ and isinstance(captured[0][1], int)
            and captured[0][2] is mul3 and captured[0][3] == 7)
test('call_event_4args_caller_code_offset_callee_callable_and_first_arg_bool', c9)

def dis_target():
    return 123

def c10():
    cnt = {'n': 0}
    def cb(code, offset):
        if code is dis_target.__code__:
            cnt['n'] += 1
            return mon.DISABLE
    with managed_tool('disable-test') as tid:
        mon.register_callback(tid, ev.PY_START, cb)
        mon.set_events(tid, ev.PY_START)
        dis_target()
        dis_target()
        after_two = cnt['n']
        r_re = mon.restart_events()
        dis_target()
        after_restart = cnt['n']
        dis_target()
        after_fourth = cnt['n']
        mon.set_events(tid, 0)
    return after_two == 1 and r_re is None and after_restart == 2 and after_fourth == 2
test('callback_return_disable_stops_location_until_restart_events_reenables_bool', c10)

if len(checks) != 10:
    raise RuntimeError('Expected 10 keys, got ' + str(len(checks)))
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
predefined_tool_ids_and_core_event_bit_values_exact_bool=true
tool_id_valid_range_0_to_5_out_of_range_valueerror_exact_messages_bool=true
use_get_free_tool_id_lifecycle_and_duplicate_valueerror_message_bool=true
all_eight_core_apis_are_positional_only_and_kw_call_typeerror_bool=true
set_events_bitmask_5_vs_register_callback_single_event_valueerror_bool=true
py_start_args_code_offset0_and_py_return_3args_code_offset_retval_bool=true
py_return_zero_on_raise_and_py_unwind_fires_3args_with_exception_bool=true
raise_event_fires_at_raise_and_caller_frames_while_exception_handled_only_at_catcher_bool=true
call_event_4args_caller_code_offset_callee_callable_and_first_arg_bool=true
callback_return_disable_stops_location_until_restart_events_reenables_bool=true
```

![Python sys.monitoring 实测：tool_id 生命周期、回调参数差异与事件屏蔽重启 终端实测输出截图](/images/python-sys-monitoring-toolid-callbacks-output.png)

基础脚本在 Python 3.13.10 全新子进程内运行，每个用 `sys.monitoring` 的检查都通过上下文管理器寻找空闲 `tool_id` 并在退出时清除回调、置零事件掩码和释放槽位，不向 stdout/stderr 泄漏额外输出，10 个检查键全部输出 `true`。
- `predefined_tool_ids_and_core_event_bit_values_exact_bool=true` 核对四个预定义工具 ID（0、1、2、5）和 「NO_EVENTS=0」、「PY_START=1」 到 「LINE=32」 等基础事件位值精确无误。
- `tool_id_valid_range_0_to_5_out_of_range_valueerror_exact_messages_bool=true` 验证 `-1`、`6`、`99` 三个越界 `tool_id` 均抛 `ValueError` 且消息精确为「invalid tool N (must be between 0 and 5)」格式。
- `use_get_free_tool_id_lifecycle_and_duplicate_valueerror_message_bool=true` 验证 `get_tool` 注册前后从 `None` 变为注册名字、再释放回 `None`，重复注册同一槽位抛精确消息「tool N is already in use」的 `ValueError`，函数返回值均为 `None`。
- `all_eight_core_apis_are_positional_only_and_kw_call_typeerror_bool=true` 用 `inspect.signature` 确认 8 个核心 API 所有参数都是 `POSITIONAL_ONLY`，并实测关键字调用 `set_events` 抛含 `takes no keyword arguments` 的 `TypeError`。
- `set_events_bitmask_5_vs_register_callback_single_event_valueerror_bool=true` 证明 `set_events` 接受 `PY_START | PY_RETURN`（`get_events` 返回 `5`），而 `register_callback` 传组合掩码抛 `ValueError`（消息为只能一次设一个事件的回调）。
- `py_start_args_code_offset0_and_py_return_3args_code_offset_retval_bool=true` 验证 `PY_START` 回调两参 `(code, 0)` 恰好触发 1 次，`PY_RETURN` 三参回调收到正确返回点偏移与实际返回值 `16`。
- `py_return_zero_on_raise_and_py_unwind_fires_3args_with_exception_bool=true` 确认 `boom_fn` 抛 `ValueError` 时 `PY_RETURN` 零次触发、`PY_UNWIND` 恰好 1 次且收满 3 个参数携带异常实例。
- `raise_event_fires_at_raise_and_caller_frames_while_exception_handled_only_at_catcher_bool=true` 证明 `RAISE` 在抛出函数与捕获调用方函数中都出现（集合含两函数名、回调均 3 参），而 `EXCEPTION_HANDLED` 只在捕获方出现（列表精确为 `['h_func']`）。
- `call_event_4args_caller_code_offset_callee_callable_and_first_arg_bool=true` 精确验证 `CALL` 四参语义：`args[0]` 是发起调用的 `caller_of_mul3` 代码对象、`args[1]` 整数偏移、`args[2]` 是被调函数 `mul3` 本身、`args[3]` 是第一个实参 `7`。
- `callback_return_disable_stops_location_until_restart_events_reenables_bool=true` 复现精确计数序列：返回 `mon.DISABLE` 后连调两次计数为 1，`restart_events()` 返回 `None` 并恢复位置后再调计数变 2、随后再调仍停在 2。

## 常见报错与排查对照

`sys.monitoring` 核心 API、回调签名与边界行为实测速查（Python 3.13.10）：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 把 `sys.monitoring.set_events` 等函数用 `tool_id=..., event_set=...` 关键字调用 | 所有核心函数都是 positional-only，直接抛 `TypeError: takes no keyword arguments` | 全部按位置顺序传参：`set_events(tid, mask)`、`register_callback(tid, ev, fn)` |
| 给 `register_callback` 的 `event` 参数传 `PY_START` 与 `PY_RETURN` 的位或组合值，想一次注册两个事件 | 抛 `ValueError: The callback can only be set for one event at a time` | 对每个事件分别调一次 `register_callback(tid, ev.PY_START, ...)` 等 |
| 给 `PY_RETURN` 注册回调做函数耗时统计却漏掉 `PY_UNWIND` | 抛异常退出的函数不触发 `PY_RETURN`，开始时间栈只进不出导致悬挂和泄漏 | 同时监听 `PY_RETURN` 与 `PY_UNWIND`（分别注册回调）做双结束兜底 |
| 在 `CALL` 回调里用第 1 个参数 `code.co_name` 判断被调函数名 | `CALL` 第 1 参是调用方代码对象（`code` 名是调用者而非被调函数），过滤结果全空或错位 | 判断被调对象用第 3 参 `args[2]`（callable），第 4 参是首实参；想按函数名粗筛被调入口可改用 `PY_START` |
| 在回调里返回 `None` 以为和返回 `DISABLE` 一样能关闭热路径事件 | `None` 不关闭事件，下一次调用照样进入 Python 回调，白付开销 | 明确写 `return mon.DISABLE` 关闭特定代码位置的本事件，需要恢复时调 `restart_events()` |
| 写完监控测试不调 `free_tool_id` 或只 `set_events(0)` 后把槽位占着 | 工具槽位全进程只有 6 个（0..5），泄漏后后续测试 `use_tool_id` 报已占用或找不到空闲槽 | 用上下文管理器 `try/finally` 清理回调、`set_events(tid, 0)` 并 `free_tool_id(tid)` |

## 进阶验证：`LINE` 行号、`set_local_events` 隔离、`PY_YIELD`/`PY_RESUME` 生成器事件、回调替换与清除、多工具并存、`None` 与 `DISABLE` 差异、事件常量位图

进阶脚本进一步覆盖行级与生成器事件回调签名、局部代码事件掩码、双工具独立运行、清理边界和哨兵对象语义，所有工具均在测试后完整释放。

```python
import contextlib
import inspect
import sys

mon = sys.monitoring
ev = mon.events
ALL_EVENT_IDS = [
    ev.PY_START, ev.PY_RESUME, ev.PY_RETURN, ev.PY_YIELD, ev.CALL, ev.LINE,
    ev.INSTRUCTION, ev.JUMP, ev.BRANCH, ev.STOP_ITERATION, ev.RAISE,
    ev.EXCEPTION_HANDLED, ev.PY_UNWIND, ev.PY_THROW, ev.RERAISE,
    ev.C_RETURN, ev.C_RAISE,
]

checks = {}
def test(name, fn):
    try:
        checks[name] = bool(fn())
    except Exception:
        checks[name] = False

@contextlib.contextmanager
def managed_tool(label):
    tid = None
    for cand in range(6):
        if mon.get_tool(cand) is None:
            try:
                mon.use_tool_id(cand, label)
                tid = cand
                break
            except ValueError:
                continue
    if tid is None:
        raise RuntimeError('no free monitoring tool id')
    try:
        yield tid
    finally:
        try:
            mon.set_events(tid, 0)
        except Exception:
            pass
        for eid in ALL_EVENT_IDS:
            try:
                mon.register_callback(tid, eid, None)
            except Exception:
                pass
        try:
            mon.free_tool_id(tid)
        except Exception:
            pass

def capture_exc(fn):
    try:
        fn()
        return None
    except Exception as e:
        return e

def line_target():
    a = 1
    b = a + 2
    return b

def c1():
    line_nums = []
    def cb(*args):
        if args[0] is line_target.__code__:
            if len(args) == 2 and isinstance(args[1], int):
                line_nums.append(args[1])
    with managed_tool('line-test') as tid:
        mon.register_callback(tid, ev.LINE, cb)
        mon.set_events(tid, ev.LINE)
        val = line_target()
        mon.set_events(tid, 0)
    base = line_target.__code__.co_firstlineno
    return val == 3 and line_nums == [base + 1, base + 2, base + 3]
test('line_event_callback_2args_reports_executed_source_line_numbers_bool', c1)

def f_local_a():
    return 'A'

def f_local_b():
    return 'B'

def c2():
    names = []
    def cb(code, offset):
        names.append(code.co_name)
    with managed_tool('local-ev-test') as tid:
        mon.set_events(tid, 0)
        mon.set_local_events(tid, f_local_a.__code__, ev.PY_START)
        m_a = mon.get_local_events(tid, f_local_a.__code__)
        mon.register_callback(tid, ev.PY_START, cb)
        ra = f_local_a()
        rb = f_local_b()
        mon.set_local_events(tid, f_local_a.__code__, 0)
        m_after_clear = mon.get_local_events(tid, f_local_a.__code__)
    return m_a == 1 and ra == 'A' and rb == 'B' and names == ['f_local_a'] and m_after_clear == 0
test('set_local_events_restricts_events_to_specific_code_object_only_bool', c2)

def dummy_f():
    return 1

def c3():
    with managed_tool('no-events-test') as tid:
        mon.set_events(tid, ev.PY_START | ev.LINE)
        m1 = mon.get_events(tid)
        mon.set_events(tid, ev.NO_EVENTS)
        m2 = mon.get_events(tid)
        cnt = {'n': 0}
        def cb(c, o):
            cnt['n'] += 1
        mon.register_callback(tid, ev.PY_START, cb)
        dummy_f()
        return m1 == 33 and m2 == 0 and cnt['n'] == 0
test('no_events_zero_mask_clears_global_events_even_with_callback_registered_bool', c3)

def gen_fn():
    yield 10
    yield 20

def c4():
    y_vals = []
    res_arglens = []
    def cb_y(*args):
        if args[0] is gen_fn.__code__:
            y_vals.append(args[2])
    def cb_res(*args):
        if args[0] is gen_fn.__code__:
            res_arglens.append(len(args))
    with managed_tool('gen-ev-test') as tid:
        mon.register_callback(tid, ev.PY_YIELD, cb_y)
        mon.register_callback(tid, ev.PY_RESUME, cb_res)
        mon.set_events(tid, ev.PY_YIELD | ev.PY_RESUME)
        g = gen_fn()
        a = next(g)
        b = next(g)
        try:
            next(g)
        except StopIteration:
            pass
        mon.set_events(tid, 0)
    return a == 10 and b == 20 and y_vals == [10, 20] and len(res_arglens) == 2 and all(n == 2 for n in res_arglens)
test('generator_py_yield_3args_yields_values_10_20_and_py_resume_2args_bool', c4)

def repl_target():
    return 5

def c5():
    c1n = {'n': 0}
    c2n = {'n': 0}
    def cb1(code, offset):
        if code is repl_target.__code__:
            c1n['n'] += 1
    def cb2(code, offset):
        if code is repl_target.__code__:
            c2n['n'] += 1
    with managed_tool('replace-cb-test') as tid:
        mon.register_callback(tid, ev.PY_START, cb1)
        mon.set_events(tid, ev.PY_START)
        repl_target()
        mon.register_callback(tid, ev.PY_START, cb2)
        repl_target()
        mon.register_callback(tid, ev.PY_START, None)
        repl_target()
        mon.set_events(tid, 0)
    return c1n['n'] == 1 and c2n['n'] == 1
test('register_callback_replaces_previous_callback_and_none_clears_it_bool', c5)

def c6():
    cand = next(i for i in range(6) if mon.get_tool(i) is None)
    mon.use_tool_id(cand, 'temp-free-with-events')
    mon.register_callback(cand, ev.PY_START, lambda c, o: None)
    mon.set_events(cand, ev.PY_START)
    mon.free_tool_id(cand)
    after1 = mon.get_tool(cand)
    e2 = None
    try:
        mon.free_tool_id(cand)
    except Exception as ex:
        e2 = ex
    return after1 is None and e2 is None
test('free_tool_id_with_active_events_cleans_up_and_double_free_safe_bool', c6)

def multi_target(x):
    return x + 1

def c7():
    with managed_tool('tool-A') as ta, managed_tool('tool-B') as tb:
        if ta == tb:
            return False
        a_hits = {'n': 0}
        b_hits = {'n': 0}
        def cb_a(code, offset):
            if code is multi_target.__code__:
                a_hits['n'] += 1
        def cb_b(code, offset, retval):
            if code is multi_target.__code__:
                b_hits['n'] += 1
        mon.register_callback(ta, ev.PY_START, cb_a)
        mon.register_callback(tb, ev.PY_RETURN, cb_b)
        mon.set_events(ta, ev.PY_START)
        mon.set_events(tb, ev.PY_RETURN)
        v = multi_target(4)
        m_a = mon.get_events(ta)
        m_b = mon.get_events(tb)
        mon.set_events(tb, 0)
        m_a_still = mon.get_events(ta)
    return (ta != tb and v == 5 and a_hits['n'] == 1 and b_hits['n'] == 1
            and m_a == 1 and m_b == 4 and m_a_still == 1 and mon.get_tool(ta) is None)
test('two_tools_coexist_with_independent_masks_and_independent_state_bool', c7)

def none_ret_target():
    return 9

def c8():
    ncnt = {'n': 0}
    def cb_none(code, offset):
        if code is none_ret_target.__code__:
            ncnt['n'] += 1
            return None
    with managed_tool('sentinel-test') as tid:
        mon.register_callback(tid, ev.PY_START, cb_none)
        mon.set_events(tid, ev.PY_START)
        none_ret_target()
        none_ret_target()
        mon.set_events(tid, 0)
    return (ncnt['n'] == 2 and type(mon.DISABLE) is object and type(mon.MISSING) is object
            and mon.DISABLE is not mon.MISSING and repr(mon.DISABLE) != repr(mon.MISSING))
test('returning_none_keeps_events_enabled_and_disable_missing_distinct_sentinels_bool', c8)

def c9():
    vals = [getattr(ev, k) for k in dir(ev) if not k.startswith('_')]
    nonzero = sorted(v for v in vals if v != 0)
    expected_powers = [1 << i for i in range(17)]
    return len(vals) == 18 and ev.NO_EVENTS == 0 and nonzero == expected_powers and all(isinstance(v, int) for v in vals)
test('events_namespace_18_members_17_single_bit_powers_1_to_65536_plus_no_events_bool', c9)

def normal_p():
    return 'N'

def exc_p():
    raise RuntimeError('path-x')

def c10():
    log = []
    def cb_ret(code, offset, retval):
        if code is normal_p.__code__:
            log.append(('RET', code.co_name, retval))
        elif code is exc_p.__code__:
            log.append(('RET', code.co_name, 'unexpected'))
    def cb_unw(code, offset, exc):
        if code is exc_p.__code__:
            log.append(('UNW', code.co_name, type(exc).__name__))
    with managed_tool('complementary-test') as tid:
        mon.register_callback(tid, ev.PY_RETURN, cb_ret)
        mon.register_callback(tid, ev.PY_UNWIND, cb_unw)
        mon.set_events(tid, ev.PY_RETURN | ev.PY_UNWIND)
        v = normal_p()
        try:
            exc_p()
        except RuntimeError:
            pass
        mon.set_events(tid, 0)
    return (v == 'N' and log == [('RET', 'normal_p', 'N'), ('UNW', 'exc_p', 'RuntimeError')])
test('py_return_and_py_unwind_are_complementary_across_return_vs_raise_paths_bool', c10)

if len(checks) != 10:
    raise RuntimeError('Expected 10 keys, got ' + str(len(checks)))
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
line_event_callback_2args_reports_executed_source_line_numbers_bool=true
set_local_events_restricts_events_to_specific_code_object_only_bool=true
no_events_zero_mask_clears_global_events_even_with_callback_registered_bool=true
generator_py_yield_3args_yields_values_10_20_and_py_resume_2args_bool=true
register_callback_replaces_previous_callback_and_none_clears_it_bool=true
free_tool_id_with_active_events_cleans_up_and_double_free_safe_bool=true
two_tools_coexist_with_independent_masks_and_independent_state_bool=true
returning_none_keeps_events_enabled_and_disable_missing_distinct_sentinels_bool=true
events_namespace_18_members_17_single_bit_powers_1_to_65536_plus_no_events_bool=true
py_return_and_py_unwind_are_complementary_across_return_vs_raise_paths_bool=true
```

前三组验证行事件与局部作用域：`line_event_callback_2args_reports_executed_source_line_numbers_bool=true` 确认 `LINE` 回调接收 2 个参数且第 2 个参数是整数源码行号（函数体连续三行精确等于 `co_firstlineno + 1, +2, +3`）；`set_local_events_restricts_events_to_specific_code_object_only_bool=true` 证明在全局事件掩码为 0 时通过 `set_local_events` 对单个代码对象开启 `PY_START`（`get_local_events` 返回 1）只捕获目标函数名、兄弟函数完全不触发，传 0 清除后局部掩码归 0；`no_events_zero_mask_clears_global_events_even_with_callback_registered_bool=true` 确认组合掩码 `PY_START | PY_LINE` 为整数 33，置 `NO_EVENTS`（0）后即使回调已注册也不会触发。
第四到第七条验证生成器事件、回调替换与多工具并存：`generator_py_yield_3args_yields_values_10_20_and_py_resume_2args_bool=true` 实测 `PY_YIELD` 为 3 参回调且第 3 参依次为产出值 `10` 和 `20`，生成器两次恢复执行对应 `PY_RESUME` 为 2 参回调且记录数为 2；`register_callback_replaces_previous_callback_and_none_clears_it_bool=true` 确认同工具同事件后注册的 cb2 替换 cb1（各自计数精确为 1 互不叠加），随后传 `None` 清空回调后第三次调用两边都不再计数；`free_tool_id_with_active_events_cleans_up_and_double_free_safe_bool=true` 验证带着活动事件与回调直接 `free_tool_id` 也能释放（`get_tool` 变回 `None`）且重复释放不抛异常；`two_tools_coexist_with_independent_masks_and_independent_state_bool=true` 证明两个不同 `tool_id` 可分别持有不同事件掩码（`get_events` 分别为 1 与 4）和独立回调，一次目标调用两边各自精确触发 1 次，关闭其中一个不影响另一个的全局掩码。
最后三条验证哨兵语义、事件位图完备性与路径互补：`returning_none_keeps_events_enabled_and_disable_missing_distinct_sentinels_bool=true` 对比回调返回 `None` 时两次调用都触发（计数为 2，不会像 `DISABLE` 那样关闭），且 `DISABLE` 与 `MISSING` 是两个不同的不透明 `object` 哨兵；`events_namespace_18_members_17_single_bit_powers_1_to_65536_plus_no_events_bool=true` 核对 `events` 命名空间恰好 18 个公开整数常量，除 「NO_EVENTS=0」 外其余 17 个严格为 `1` 到 `65536` 的连续 2 的幂；`py_return_and_py_unwind_are_complementary_across_return_vs_raise_paths_bool=true` 实测同开两个事件跑正常函数加异常函数，日志精确为一条正常 `RET` 与一条异常 `UNW`，顺序与类型均吻合。

## 注意事项与适用边界

- `sys.monitoring` 的事件回调在解释器字节码执行热路径上同步执行——回调内部务必轻量（避免打印日志到控制台、分配大量对象或调用会触发更多被监控事件的复杂逻辑），否则即使设计上比 `sys.settrace` 开销低也会被 Python 回调本身拖慢目标程序。
- 本文测得的行号、偏移量（`offset`）与事件顺序对应 Python 3.13.10 解释器实现；`offset` 是字节码指令偏移量而非字符下标，反汇编定位对应指令请配合标准库 `dis` 模块，不要拿 `offset` 去切源码字符串。
- 同一事件在不同工具（`tool_id`）下可以注册各自独立的回调互不影响，但在**同一个 `tool_id` 内**对同一事件重复 `register_callback` 会覆盖前一个回调；如果你的库会被多个调用方同时使用，每个调用方应申请自己的 `tool_id` 或在外层封装回调分发器，避免互相顶掉回调。
- 脚本或测试结束务必在 `finally` 中释放工具槽位并清除回调（尤其开了 `PY_START`/`LINE`/`INSTRUCTION` 等高频事件时）；若带着高频回调残留不清理，后续所有 Python 代码执行都会不断进入残留回调，既拖慢进程又可能访问已失效的统计状态。

