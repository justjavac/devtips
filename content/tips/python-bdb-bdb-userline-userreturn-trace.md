---
title: bdb.Bdb 调试框架：user_line 事件序列与返回值捕获
slug: python-bdb-bdb-userline-userreturn-trace
summary: bdb.Bdb 九步事件序列、相对行号断言与 user_return 返回值捕获实测。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-28'
publishedAt: '2026-08-28'
tags:
- python
- bdb
- debugger
- sys-settrace
- stdlib
---

本篇直接继承 Python 标准库 bdb.Bdb 重写事件回调，不经过交互命令循环，用纯代码采集函数调用、源码行执行与返回值。

很多人熟悉标准库交互调试器 pdb，却不知道 `pdb.Pdb` 只是 `bdb.Bdb` 的一个子类（本机实测 `issubclass(pdb.Pdb, bdb.Bdb)` 为 `True`）：pdb 在终端里打印 `(Pdb)` 提示符、解析用户输入的 next/step/continue 命令，背后驱动单步停止、断点判定与帧追踪的状态机全部在 `bdb` 模块里。如果你想写的是一个非交互工具——比如在单元测试里旁路记录某个核心函数每次被调用时的行执行轨迹、核对嵌套调用的进出顺序、或者在不修改业务函数源码的前提下采集它的返回值做数据比对——使用 pdb 去喂字符串命令反而绕了远路。直接继承 `bdb.Bdb` 并重写 `user_call`、`user_line`、`user_return`、`user_exception` 这四个钩子，拿到的是干净的 Python 对象回调，没有任何终端交互开销，也不依赖 stdin。

不过裸 `Bdb` 基类的事件触发规则有几个地方跟直觉不一致，不亲手跑一遍极易写错断言。第一，`run` 方法接收的是**代码字符串**（内部 `compile` 后交给 `exec` 执行），且它的返回值恒为 `None`；想要函数真正的返回值要么在 `user_return(frame, return_value)` 的第二个参数里收，要么改用 `runcall` 或 `runeval`。第二，`Bdb` 上并没有名字很直觉的 `runfunc` 方法，函数对象方式调用对应的是真实存在的 `runcall`，而 `runcall` 与 `run` 产出的事件列表长度并不相同（实测分别是 8 条和 9 条，差在顶层目标函数那一次 `user_call`）。第三，`user_call` 签名里第二个形参虽然名叫 `argument_list`，在 Python 3.13.10 中传进来的值却**恒为 `None`**，真实的参数值要去 `frame.f_locals` 里读。第四，直接断言 `frame.f_lineno == 25` 这类绝对行号会让测试随着脚本增删行而失效，必须用 `co_firstlineno` 算相对偏移。

本篇用一对固定版式、间隔恰好一个空行的嵌套调用样本函数 `beta_helper` 与 `alpha_target`，在 Python 3.13.10 上锁死了 `dbg.run` 产生的 9 元素精确事件序列与全部相对行号偏移（`1, 2, 5, 6, 7`），并顺带给出了断点生命周期（`set_break` 返回 `None` 而 `get_break` 返回布尔值）、`set_continue` 与 `stop_here` 停止条件的配合、未捕获异常下 `user_exception` 与 `user_return` 的实际触发帧序列、`skip` 模块名通配过滤等进阶结论。所有断言都在真实 runner 沙盒中连续多轮跑通，且重复执行时 stdout 逐字节一致、stderr 严格为空。

## 操作与核心参数

这段核心代码在内存中定义 `beta_helper` 与 `alpha_target`（两者之间保持恰好 1 个空行），以 `beta_helper.__code__.co_firstlineno` 作为相对行号基准，继承 `bdb.Bdb` 实现一个同时记录事件序列、采集 `alpha_target` 返回值并检查 `user_call` 第二参的采集器。它用 `dbg.run` 执行代码字符串 `'alpha_target(5)'` 并在 `finally` 中 `reset()`，再用 `runcall` 按函数对象调用同一目标做对照。

运行后输出 6 行固定结果：前两行验证 9 元素精确序列与 `[1, 2, 5, 6, 7]` 偏移集合，`line_before_nested_call` 展示外层 LINE 先于内层 CALL，`user_return_captured_values` 打印 `[15]`，最后一行展示 `runcall` 直接返回 `15` 但只有 8 条事件。

```python
import bdb, sys
def beta_helper(x):
    y = x + 1
    return y * 2

def alpha_target(v):
    a = beta_helper(v)
    b = a + 3
    return b
base = beta_helper.__code__.co_firstlineno
TARGETS = ('alpha_target', 'beta_helper')
EXPECTED = [
    'CALL:alpha_target', 'LINE:alpha_target:5', 'CALL:beta_helper',
    'LINE:beta_helper:1', 'LINE:beta_helper:2', 'RET:beta_helper',
    'LINE:alpha_target:6', 'LINE:alpha_target:7', 'RET:alpha_target',
]
class TraceCollector(bdb.Bdb):
    def __init__(self):
        super().__init__()
        self.events, self.ret_vals, self.arg_all_none = [], [], True
    def user_call(self, frame, argument_list):
        if argument_list is not None:
            self.arg_all_none = False
        self.events.append('CALL:' + frame.f_code.co_name)
    def user_line(self, frame):
        if frame.f_code.co_name in TARGETS:
            self.events.append('LINE:' + frame.f_code.co_name + ':' + str(frame.f_lineno - base))
    def user_return(self, frame, return_value):
        if frame.f_code.co_name in TARGETS:
            self.events.append('RET:' + frame.f_code.co_name)
            if frame.f_code.co_name == 'alpha_target':
                self.ret_vals.append(return_value)
dbg = TraceCollector()
try:
    ret_run = dbg.run('alpha_target(5)')
finally:
    dbg.reset()
assert dbg.events == EXPECTED and dbg.ret_vals == [15] and ret_run is None and sys.gettrace() is None
print('run_nine_events_exact:', dbg.events == EXPECTED, len(dbg.events))
offsets = sorted({int(e.rsplit(':', 1)[1]) for e in dbg.events if e.startswith('LINE:')})
print('distinct_line_offsets:', offsets)
print('line_before_nested_call:', dbg.events.index('LINE:alpha_target:5') < dbg.events.index('CALL:beta_helper'))
print('user_call_second_arg_none:', dbg.arg_all_none)
print('user_return_captured_values:', dbg.ret_vals)
dbg3 = TraceCollector()
try:
    r_rc = dbg3.runcall(alpha_target, 5)
finally:
    dbg3.reset()
print('runcall_ret_and_events:', r_rc, len(dbg3.events), dbg3.events == EXPECTED[1:])
```

| 本机实测行为与边界 | 签名与默认行为 | 本机实测行为与边界 |
|---|---|---|
| Bdb(skip=None) | 构造只收可选 skip 列表；skip 会转为 set 存放 | 裸构造后 user_call/line/return 默认空实现需自行重写；`skip` 模式经 fnmatch 匹配模块 `__name__` |
| run(cmd, globals, locals) | cmd 为代码字符串（内部 compile 后 exec），命名空间省略时取 __main__ | 返回值恒为 None；内部先 reset 再 settrace，结束在 finally 中恢复 sys.settrace(None) |
| runcall(func, /, *args, **kwds) | 直接接收函数对象调用并返回函数计算结果 | 实测返回 15；因无 exec 外层包装帧，首帧被当作 botframe，事件比 run 少 1 条 CALL |
| runeval(expr, globals, locals) | expr 为表达式字符串，内部用 eval 求值并直接返回求值结果 | 实测 `runeval("alpha_target(5)")` 返回 15，目标函数事件序列与 run 一致为 9 条 |
| user_call(frame, argument_list) | 进入函数帧可能停止时回调，基类默认 pass | 第二参实测恒为 None；参数值在 frame.f_locals 中，此时函数体局部变量尚未赋值 |
| user_line(frame) | 满足停止条件或命中断点的源码行即将执行时回调 | 裸 run 默认 stoplineno 为 0 且 stopframe 为 None，stop_here 恒真，故每行都触发 |
| user_return(frame, return_value) | 函数返回事件触发时回调，第二参给返回值对象 | 正常返回收到真实返回值；未捕获异常退栈时该函数帧也触发一次 return，值为 None |
| user_exception(frame, exc_info) | 帧内发生异常时回调，exc_info 为三元组 | exc_info[0] 为异常类、exc_info[1] 实例、exc_info[2] 回溯；未捕获异常会沿调用栈逐帧触发 |

## 不改业务源码采集函数轨迹与返回值

假设你要给一个交接过来的核心计算链路加一层测试期审计：想知道每次调用外层入口函数时，它调用了哪些内部辅助函数、每个函数体内依次执行了哪几行代码，以及最终返回了什么结果。业务代码正在多个测试里直接引用，你不希望给每个函数包一层装饰器（装饰器会改动函数元数据、`__wrapped__` 链和测试替身 patch 路径），更不能用 `sys.settrace` 裸写一套帧栈管理逻辑去处理跨帧异常与局部变量边界。

这时继承 `bdb.Bdb` 就是标准库已经替你封装好的最小状态机。定义子类时先调 `super().__init__()`，准备好自有的 `events` 与 `ret_vals` 列表；在 `user_call` 里记录 `'CALL:' + frame.f_code.co_name`，在 `user_line` 里只对关注的函数名集合（如 `alpha_target` 与 `beta_helper`）放行，用 `frame.f_lineno - base` 记下相对行号偏移，避免把 `<string>` 外层执行帧或其他无关函数的 LINE 事件混进结果；在 `user_return` 里把 `return_value` 收集到列表中。驱动样本时调 `dbg.run("alpha_target(5)")`，外层用 `try/finally` 包住并在 `finally` 里调 `dbg.reset()`。

跑完后你能立刻得到两件事：一是按真实时间顺序排列的 9 个事件字符串，可以一眼核对调用栈是先进外层、报告外层第 5 相对行、再进内层函数跑完两行并返回、最后回外层继续第 6 和第 7 相对行；二是 `ret_vals` 里精确的 `[15]`，全程没有改动 `alpha_target` 的任何一行代码。如果要采集异常路径，额外重写 `user_exception` 记录 `exc_info[0].__name__` 即可，但必须在 `user_return` 采集逻辑里意识到「异常退栈的函数也会收到值为 `None` 的 return 回调」，不能把 `[None]` 当成函数正常 `return None` 来误报数据。由于逐行跟踪会带来明显的解释器执行开销，这类采集器适合放在测试断言、诊断脚本或短时采样窗口中运行，跑完确认 `sys.gettrace()` 已恢复为 `None` 再让业务继续高频执行。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import bdb
import contextlib
import inspect
import io
import os
import pdb
import sys

TARGETS = ('alpha_target', 'beta_helper')

EXPECTED_9 = [
    'CALL:alpha_target',
    'LINE:alpha_target:5',
    'CALL:beta_helper',
    'LINE:beta_helper:1',
    'LINE:beta_helper:2',
    'RET:beta_helper',
    'LINE:alpha_target:6',
    'LINE:alpha_target:7',
    'RET:alpha_target',
]


def beta_helper(x):
    y = x + 1
    return y * 2

def alpha_target(v):
    a = beta_helper(v)
    b = a + 3
    return b


BASE = beta_helper.__code__.co_firstlineno


class TraceCollector(bdb.Bdb):
    def __init__(self):
        super().__init__()
        self.events = []

    def user_call(self, frame, argument_list):
        self.events.append('CALL:' + frame.f_code.co_name)

    def user_line(self, frame):
        if frame.f_code.co_name in TARGETS:
            self.events.append('LINE:' + frame.f_code.co_name + ':' + str(frame.f_lineno - BASE))

    def user_return(self, frame, return_value):
        if frame.f_code.co_name in TARGETS:
            self.events.append('RET:' + frame.f_code.co_name)


def collect_run(src='alpha_target(5)', ns=None):
    dbg = TraceCollector()
    try:
        if ns is None:
            ret = dbg.run(src)
        else:
            ret = dbg.run(src, globals=ns, locals=ns)
    finally:
        dbg.reset()
    return ret, list(dbg.events), dbg


def safe(fn):
    try:
        return fn() is True
    except BaseException:
        return False


results = []

def c1():
    names13 = ['canonic', 'reset', 'run', 'runctx', 'runeval', 'set_break', 'set_continue', 'set_step', 'set_trace', 'user_call', 'user_exception', 'user_line', 'user_return']
    return (
        issubclass(pdb.Pdb, bdb.Bdb)
        and str(inspect.signature(bdb.Bdb.__init__)) == '(self, skip=None)'
        and str(inspect.signature(bdb.Bdb.run)) == '(self, cmd, globals=None, locals=None)'
        and all(hasattr(bdb.Bdb, n) for n in names13)
        and not hasattr(bdb.Bdb, 'runfunc')
        and 'runfunc' not in dir(bdb.Bdb)
    )


def c2():
    return BASE - beta_helper.__code__.co_firstlineno == 0 and alpha_target.__code__.co_firstlineno - BASE == 4 and isinstance(BASE, int)


def c3():
    _, events, _ = collect_run()
    return events == EXPECTED_9 and len(events) == 9


def c4():
    _, events, _ = collect_run()
    return (
        sum(1 for e in events if e.startswith('CALL:')) == 2
        and sum(1 for e in events if e.startswith('RET:')) == 2
        and sum(1 for e in events if e.startswith('LINE:alpha_target:')) == 3
        and sum(1 for e in events if e.startswith('LINE:beta_helper:')) == 2
    )


def c5():
    _, events, _ = collect_run()
    offsets = sorted({int(e.rsplit(':', 1)[1]) for e in events if e.startswith('LINE:')})
    return offsets == [1, 2, 5, 6, 7]


def c6():
    _, events, _ = collect_run()
    return (
        events[0] == 'CALL:alpha_target'
        and events[len(events) - 1] == 'RET:alpha_target'
        and events.index('LINE:alpha_target:5') < events.index('CALL:beta_helper')
        and events.index('RET:beta_helper') < events.index('LINE:alpha_target:6')
        and events.index('CALL:beta_helper') < events.index('LINE:beta_helper:1')
        and events.index('LINE:beta_helper:2') < events.index('RET:beta_helper')
    )


def c7():
    dbg = TraceCollector()
    r = dbg.run('alpha_target(5)')
    trace_after_run = sys.gettrace()
    r_reset = dbg.reset()
    return r is None and trace_after_run is None and r_reset is None and sys.gettrace() is None


def c8():
    class RetValCollector(bdb.Bdb):
        def __init__(self):
            super().__init__()
            self.ret_vals = []

        def user_return(self, frame, return_value):
            if frame.f_code.co_name == 'alpha_target':
                self.ret_vals.append(return_value)

    dbg2 = RetValCollector()
    try:
        dbg2.run('alpha_target(5)')
    finally:
        dbg2.reset()
    return dbg2.ret_vals == [15] and len(dbg2.ret_vals) == 1 and type(dbg2.ret_vals[0]) is int


def c9():
    class ArgProbe(bdb.Bdb):
        def __init__(self):
            super().__init__()
            self.seen = []
            self.all_arg_none = True

        def user_call(self, frame, argument_list):
            if argument_list is not None:
                self.all_arg_none = False
            if frame.f_code.co_name in TARGETS:
                self.seen.append((frame.f_code.co_name, dict(frame.f_locals)))

    dbg = ArgProbe()
    try:
        dbg.run('alpha_target(5)')
    finally:
        dbg.reset()
    return (
        dbg.all_arg_none
        and len(dbg.seen) == 2
        and dbg.seen[0] == ('alpha_target', {'v': 5})
        and dbg.seen[1] == ('beta_helper', {'x': 5})
    )


def c10():
    dbg = TraceCollector()
    try:
        dbg.run('alpha_target(5)')
        first_len = len(dbg.events)
        dbg.run('alpha_target(5)')
    finally:
        dbg.reset()
    return first_len == 9 and len(dbg.events) == 18 and dbg.events == EXPECTED_9 + EXPECTED_9 and sys.gettrace() is None


results = [
    ('bdb_api_methods_verified', safe(c1)),
    ('relative_lineno_base_offset', safe(c2)),
    ('run_nine_events_exact', safe(c3)),
    ('event_kind_counts_exact', safe(c4)),
    ('line_offsets_sorted_exact', safe(c5)),
    ('timeline_causality_order', safe(c6)),
    ('run_method_returns_none', safe(c7)),
    ('user_return_captures_15', safe(c8)),
    ('user_call_arg_none_locals_bound', safe(c9)),
    ('second_run_after_reset_repeats', safe(c10)),
]
assert len(results) == 10 and all(v is True for _, v in results), [k for k, v in results if not v]
for k, _ in results:
    print(f'{k}=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
bdb_api_methods_verified=true
relative_lineno_base_offset=true
run_nine_events_exact=true
event_kind_counts_exact=true
line_offsets_sorted_exact=true
timeline_causality_order=true
run_method_returns_none=true
user_return_captures_15=true
user_call_arg_none_locals_bound=true
second_run_after_reset_repeats=true
```

![bdb.Bdb 调试框架：user_line 事件序列与返回值捕获 终端实测输出截图](/images/python-bdb-bdb-userline-userreturn-trace-output.png)

basic 第一行输出 `bdb_api_methods_verified=true`，确认了两组最容易凭记忆写错的事实：一是继承与方法清单，`pdb.Pdb` 确实是 `bdb.Bdb` 的子类，`Bdb.__init__` 签名精确为 `(self, skip=None)`，`Bdb.run` 签名精确为 `(self, cmd, globals=None, locals=None)`，候选的 13 个方法名（`canonic`、`reset`、`run`、`runctx`、`runeval`、各 `set_*` 控制方法与 4 个 `user_*` 钩子）在类上全部存在；而直觉上很顺口的方法名 `runfunc` **不存在**（`hasattr` 为 False，`dir` 中也没有），想按函数对象调用要用进阶部分实测的 `runcall`。`relative_lineno_base_offset=true` 验证样本版式：`beta_helper` 的 `co_firstlineno` 减去基准 `base` 为 0，下一个函数 `alpha_target` 因两函数间恰好隔 1 个空行，相对偏移恒为 `4`。

核心断言集中在 `run_nine_events_exact=true`：`dbg.run("alpha_target(5)")` 产出的 `events` 列表长度精确为 `9`，且顺序逐一等于 `CALL:alpha_target` → `LINE:alpha_target:5` → `CALL:beta_helper` → `LINE:beta_helper:1` → `LINE:beta_helper:2` → `RET:beta_helper` → `LINE:alpha_target:6` → `LINE:alpha_target:7` → `RET:alpha_target`（脚本中以完整字符串列表做精确相等断言，含行号偏移后缀）。`event_kind_counts_exact=true` 给出聚合计数：`CALL:` 前缀 2 次、`RET:` 前缀 2 次、`LINE:alpha_target:` 前缀 3 次、`LINE:beta_helper:` 前缀 2 次；`line_offsets_sorted_exact=true` 把所有 LINE 事件冒号后的偏移解析为整数去重排序，精确等于 `[1, 2, 5, 6, 7]`。注意这五个偏移对应 `beta_helper` 的 1、2 行和 `alpha_target` 的 5、6、7 行（`alpha_target` 的 def 行在偏移 4，`def` 行本身不作为函数体语句行触发 LINE），相对偏移法让断言跟脚本文件里的绝对行号彻底解耦。

`timeline_causality_order=true` 进一步断言了这 9 步背后的调试器事件时序因果：`events` 第 0 项是 `CALL:alpha_target`、最后一项是 `RET:alpha_target`；`LINE:alpha_target:5` 的位置索引严格小于 `CALL:beta_helper`——也就是说外层第 5 行是 `a = beta_helper(v)`，解释器在**执行这一行表达式之前**先向调试器报告「当前要执行第 5 行」（触发 `user_line`），随后执行函数调用指令时才进入被调函数触发 `CALL:beta_helper`；同理内层 `return y * 2` 所在行（偏移 2）先触发 `LINE:beta_helper:2` 再触发 `RET:beta_helper`，而 `RET:beta_helper` 又发生在调用者恢复执行下一行 `LINE:alpha_target:6` 之前。看懂这条「外层 LINE → 内层 CALL → 内层 LINE/RET → 外层 LINE/RET」的时间线，就理解了几乎所有 `sys.settrace` 类工具的调用栈重建原理。

最后四行回答「返回值怎么拿、参数从哪读、实例能不能复用」。`run_method_returns_none=true` 断言 `dbg.run` 的返回值为 `None`（`run` 内部用 `exec` 执行语句，不返回表达式结果），且运行结束后和 `dbg.reset()` 之后 `sys.gettrace()` 均为 `None`（`run` 的 `finally` 块会调用 `sys.settrace(None)`）。`user_return_captures_15=true` 用独立子类只重写 `user_return` 把 `alpha_target` 的 `return_value` 放进列表，得到精确 `ret_vals == [15]`（`(5+1)*2+3 = 15`）。`user_call_arg_none_locals_bound=true` 揭示了一个极易踩坑的细节：`user_call` 第二参 `argument_list` 在每次回调中都是 `None`，但此时 `frame.f_locals` 已经绑定了传入参数——`alpha_target` 帧为 `{"v": 5}`，`beta_helper` 帧为 `{"x": 5}`（此时函数体第一行还没执行，所以 `beta_helper` 的局部变量 `y` 还没出现在 `f_locals` 里）。`second_run_after_reset_repeats=true` 复用同一个 `dbg` 连续调两次 `run`，`events` 变成 `EXPECTED_9 + EXPECTED_9`（长度 18）：既证明 `run` 内部每次都会自动 `reset()` 重置 `botframe` 从而跳过 `<string>` 包装帧的 `user_call`，也提醒你 `Bdb.reset()` **不会清空你在子类里自建的 `self.events` 列表**，复用实例前需要自行清理业务缓冲。

## 常见报错与排查对照

把 bdb.Bdb 用于自定义追踪器或断点插件时，报错或漏报大多来自对方法存在性、回调参数含义和停止条件的误猜。下表整理 7 个本机实测确认的坑位及其触发条件与修正方法，覆盖 run、runcall、user_call、断点设置与异常路径。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 调用 dbg.runfunc 报 AttributeError | Bdb 基类没有 runfunc 方法，只有 run、runcall、runeval、runctx | 传代码字符串用 run 或 runeval，传函数对象与参数用 runcall(func, *args, **kwds) |
| 断言 dbg.run("f()") 返回值等于函数结果失败 | run 内部用 exec 执行代码字符串且函数末尾无 return，返回 None | 在子类 user_return 回调中读取 return_value，或改用能直接返回值的 runcall / runeval |
| 在 user_call 第二参 argument_list 里取不到参数 | sys.settrace 的 call 事件 arg 为 None，dispatch_call 原样透传给第二参 | 忽略第二参，改从 frame.f_locals 按参数名读取已绑定的入参 |
| 把 f_lineno 硬编码成绝对数字导致增删行后断言挂 | 源码插入新行后函数绝对行号整体平移，绝对断言依赖文件位置 | 用目标函数 __code__.co_firstlineno 作基准，断言 f_lineno 减去基准后的相对偏移 |
| set_break 后直接断言返回值是真值导致判断失败 | set_break 成功时返回 None，仅当行不存在时才返回错误说明字符串 | 检查返回值 is None，再用 get_break(filename, lineno) 断言布尔 True 验证断点已生效 |
| 复用同一 dbg 实例第二次 run 事件累积翻倍 | run 内部 reset 只重置框架停止状态，不清空子类自定义的 events 列表 | 每次采集前手动 self.events.clear()，或每次实例化新的采集器并在 finally 中 reset |
| 未捕获异常时 user_return 记录到 None 误判函数返回空 | Python 异常退栈也会产生 return 跟踪事件，Bdb 以返回值 None 回调 | 结合 user_exception 记录异常帧，或在 return 回调里区分是否正处于异常传播路径 |

## runcall 少一帧根因、断点与异常退栈实测

进阶脚本在样本主序列之外，进一步实测 `runcall` 与 `runeval` 的真实签名和事件差异、`Bdb` 源码中 `botframe` 与 `stop_here` 如何决定 `user_call`/`user_line` 触发、异常抛出与内部捕获两种场景下 `exc_info` 三元组和 `user_return` 的表现，以及 `set_break` 配合 `set_continue()` 实现只停断点与 `skip` 通配规则。

```python
import bdb
import contextlib
import inspect
import io
import os
import pdb
import sys

TARGETS = ('alpha_target', 'beta_helper')

EXPECTED_9 = [
    'CALL:alpha_target',
    'LINE:alpha_target:5',
    'CALL:beta_helper',
    'LINE:beta_helper:1',
    'LINE:beta_helper:2',
    'RET:beta_helper',
    'LINE:alpha_target:6',
    'LINE:alpha_target:7',
    'RET:alpha_target',
]


def beta_helper(x):
    y = x + 1
    return y * 2

def alpha_target(v):
    a = beta_helper(v)
    b = a + 3
    return b


BASE = beta_helper.__code__.co_firstlineno


class TraceCollector(bdb.Bdb):
    def __init__(self):
        super().__init__()
        self.events = []

    def user_call(self, frame, argument_list):
        self.events.append('CALL:' + frame.f_code.co_name)

    def user_line(self, frame):
        if frame.f_code.co_name in TARGETS:
            self.events.append('LINE:' + frame.f_code.co_name + ':' + str(frame.f_lineno - BASE))

    def user_return(self, frame, return_value):
        if frame.f_code.co_name in TARGETS:
            self.events.append('RET:' + frame.f_code.co_name)


def collect_run(src='alpha_target(5)', ns=None):
    dbg = TraceCollector()
    try:
        if ns is None:
            ret = dbg.run(src)
        else:
            ret = dbg.run(src, globals=ns, locals=ns)
    finally:
        dbg.reset()
    return ret, list(dbg.events), dbg


def safe(fn):
    try:
        return fn() is True
    except BaseException:
        return False


results = []

def c1():
    return hasattr(bdb.Bdb, 'runcall') and str(inspect.signature(bdb.Bdb.runcall)) == '(self, func, /, *args, **kwds)'


def c2():
    dbg = TraceCollector()
    try:
        r = dbg.runcall(alpha_target, 5)
    finally:
        dbg.reset()
    return r == 15 and type(r) is int and sys.gettrace() is None


def c3():
    dbg = TraceCollector()
    try:
        dbg.runcall(alpha_target, 5)
    finally:
        dbg.reset()
    expected8 = EXPECTED_9[1:]
    return dbg.events == expected8 and len(dbg.events) == 8 and 'CALL:alpha_target' not in dbg.events


def c4():
    dbg = TraceCollector()
    try:
        r = dbg.runeval('alpha_target(5)')
    finally:
        dbg.reset()
    return r == 15 and dbg.events == EXPECTED_9 and str(inspect.signature(bdb.Bdb.runeval)) == '(self, expr, globals=None, locals=None)'


def boom_target(n):
    z = n + 1
    raise ValueError('boom')
    return z


def handled_target(n):
    try:
        raise ValueError('inner')
    except ValueError:
        pass
    return n * 10


class ExcProbe(bdb.Bdb):
    def __init__(self):
        super().__init__()
        self.exc_frames = []
        self.exc_ok = True
        self.ret_map = {}

    def user_exception(self, frame, exc_info):
        self.exc_frames.append(frame.f_code.co_name)
        ok_shape = isinstance(exc_info, tuple) and len(exc_info) == 3
        if not ok_shape:
            self.exc_ok = False
            return
        if not (exc_info[0] is ValueError and exc_info[2] is not None and hasattr(exc_info[2], 'tb_frame')):
            self.exc_ok = False
        msg = str(exc_info[1])
        self.ret_map.setdefault('exc_msgs', []).append(msg)

    def user_return(self, frame, return_value):
        if frame.f_code.co_name in TARGETS or frame.f_code.co_name in ('boom_target', 'handled_target'):
            self.ret_map.setdefault(frame.f_code.co_name, []).append(return_value)


def c5():
    ep = ExcProbe()
    raised = False
    try:
        ep.run('boom_target(1)')
    except ValueError as e:
        raised = str(e) == 'boom'
    finally:
        ep.reset()
    return (
        raised
        and ep.exc_ok
        and ep.exc_frames == ['boom_target', '<module>']
        and ep.ret_map.get('exc_msgs') == ['boom', 'boom']
    )


def c6():
    ep = ExcProbe()
    caught = False
    try:
        ep.run('boom_target(1)', globals=globals())
    except ValueError as e:
        caught = (type(e) is ValueError and str(e) == 'boom')
    finally:
        ep.reset()
    return caught and sys.gettrace() is None and ep.ret_map.get('boom_target') == [None]


def c7():
    ep = ExcProbe()
    r = None
    threw = False
    try:
        r = ep.run('handled_target(3)', globals=globals())
    except BaseException:
        threw = True
    finally:
        ep.reset()
    return (
        not threw
        and r is None
        and ep.exc_frames == ['handled_target']
        and ep.exc_ok
        and ep.ret_map.get('exc_msgs') == ['inner']
        and ep.ret_map.get('handled_target') == [30]
    )


def c8():
    fname = os.path.abspath(__file__)
    bp_line = BASE + 1
    dbg = TraceCollector()
    try:
        err_ok = dbg.set_break(fname, bp_line)
        has_bp = dbg.get_break(fname, bp_line)
        no_bp_neighbor = not dbg.get_break(fname, BASE + 2)
        bp_obj_line = dbg.get_bpbynumber(1).line == bp_line
        err_clear = dbg.clear_break(fname, bp_line)
        after_clear = not dbg.get_break(fname, bp_line)
        bad_ret = dbg.set_break(fname, 999999)
        dbg.reset()
        state_reset = (getattr(dbg, 'botframe', 'X') is None and dbg.stopframe is None and dbg.stoplineno == 0)
    finally:
        dbg.reset()
    return (
        err_ok is None
        and has_bp is True
        and no_bp_neighbor
        and bp_obj_line
        and err_clear is None
        and after_clear
        and isinstance(bad_ret, str)
        and 'does not exist' in bad_ret
        and state_reset
    )


def c9():
    fname = os.path.abspath(__file__)

    class BpCollector(bdb.Bdb):
        def __init__(self):
            super().__init__()
            self.lines = []
            self.calls = []

        def user_call(self, frame, argument_list):
            if frame.f_code.co_name in TARGETS:
                self.calls.append(frame.f_code.co_name)
                self.set_continue()

        def user_line(self, frame):
            if frame.f_code.co_name in TARGETS:
                self.lines.append(frame.f_code.co_name + ':' + str(frame.f_lineno - BASE))

    dbg = BpCollector()
    try:
        err = dbg.set_break(fname, BASE + 1)
        dbg.run('alpha_target(5)')
    finally:
        dbg.reset()
    return err is None and dbg.lines == ['beta_helper:1'] and dbg.calls == ['alpha_target', 'beta_helper'] and sys.gettrace() is None


def c10():
    sk = bdb.Bdb(skip=['random*', 'json.*'])
    try:
        ok = (
            isinstance(sk.skip, set)
            and sk.is_skipped_module('random') is True
            and sk.is_skipped_module('json.decoder') is True
            and sk.is_skipped_module('os') is False
            and sk.is_skipped_module(None) is False
            and str(inspect.signature(bdb.Bdb.is_skipped_module)) == '(self, module_name)'
        )
    finally:
        sk.reset()
    return ok


results = [
    ('runcall_signature_verified', safe(c1)),
    ('runcall_returns_func_value', safe(c2)),
    ('runcall_eight_events_list', safe(c3)),
    ('runeval_returns_expr_value', safe(c4)),
    ('exception_hook_exc_info_shape', safe(c5)),
    ('uncaught_error_reraised_trace_cleared', safe(c6)),
    ('handled_exception_returns_real_value', safe(c7)),
    ('breakpoint_api_lifecycle', safe(c8)),
    ('set_continue_stops_only_breakpoint', safe(c9)),
    ('skip_fnmatch_module_names', safe(c10)),
]
assert len(results) == 10 and all(v is True for _, v in results), [k for k, v in results if not v]
for k, _ in results:
    print(f'{k}=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
runcall_signature_verified=true
runcall_returns_func_value=true
runcall_eight_events_list=true
runeval_returns_expr_value=true
exception_hook_exc_info_shape=true
uncaught_error_reraised_trace_cleared=true
handled_exception_returns_real_value=true
breakpoint_api_lifecycle=true
set_continue_stops_only_breakpoint=true
skip_fnmatch_module_names=true
```

前四项把「按字符串执行」与「按对象调用」的差别彻底摊开。`runcall_signature_verified=true` 确认 `Bdb.runcall` 存在且 `inspect.signature` 精确为 `(self, func, /, *args, **kwds)`——注意斜杠 `/` 表示第一个形参 `func` 是仅限位置参数（positional-only），调用时不能写 `runcall(func=alpha_target)`。`runcall_returns_func_value=true` 显示 `dbg.runcall(alpha_target, 5)` 直接返回整数 `15`（内部 `return res` 来自 `func(*args, **kwds)`），不像 `run` 只返回 `None`。但 `runcall_eight_events_list=true` 揭示关键差异：在同样保留目标函数事件的采集器下，`runcall` 只产生 **8** 个事件，精确等于 9 元素主序列去掉第 0 项 `CALL:alpha_target` 后的结果（以 `LINE:alpha_target:5` 开头，`RET:alpha_target` 结尾）。根因藏在 `bdb.py` 的 `dispatch_call` 源码里：`if self.botframe is None: self.botframe = frame.f_back; return self.trace_dispatch`——重置后遇到的**第一个** call 事件只被用来记录栈底帧 `botframe` 并直接返回，不会调用 `user_call`；`run` 因为外面包了一层 `exec(cmd)` 产生的 `<string>` 模块帧，`botframe` 记在了包装帧上，轮到 `alpha_target` 时是第二个 call 事件所以触发 `user_call`；而 `runcall` 直接在自身帧里调 `func`，第一个 call 事件就是 `alpha_target` 自己，因此被记作栈底而没有 `user_call`。`runeval_returns_expr_value=true` 则验证 `runeval` 签名 `(self, expr, globals=None, locals=None)`，对表达式 `'alpha_target(5)'` 直接返回 `15`，且其目标函数事件序列与 `run` 一致等于完整 9 项。

接下来三项聚焦异常路径（这是参考探针没展开、但线上诊断必遇的分支）。`exception_hook_exc_info_shape=true` 对执行体里 `raise ValueError("boom")` 的 `boom_target` 调用 `dbg.run("boom_target(1)")`：外层确实在 `except ValueError` 中接到了异常（`Bdb.run` 只吞 `BdbQuit`，业务异常不会被调试器吞掉），`user_exception` 收到的 `exc_info` 都是长度为 3 的元组且 `exc_info[0] is ValueError`、回溯对象 `exc_info[2]` 非空；同时 `frame.f_code.co_name` 序列精确为 `["boom_target", "<module>"]`——异常先在抛出点 `boom_target` 帧触发一次，向上传播到 `<string>` 模块帧时再触发一次，`exc_info[1]` 转字符串两次都是 `boom`。`uncaught_error_reraised_trace_cleared=true` 验证了无论目标帧名如何，外抛 `ValueError` 的 `str(e)` 都是 `boom`，且 `run` 的 `finally` 块保证 `sys.gettrace()` 恢复为 `None`；而采集 `user_return` 时 `boom_target` 对应的值是 `[None]`，说明函数因异常退栈也会进入一次 return 分发并传入 `None`。`handled_exception_returns_real_value=true` 做了绝佳对照：在 `handled_target` 内部用 `try/except ValueError` 自己接住异常并返回 `n * 10`（传 3 得 30），外层 `run` 不抛任何业务异常、返回值依然是 `None`，但 `user_exception` 只记录到一次 `handled_target` 帧的 `ValueError`（`exc_msgs` 为 `["inner"]`），`user_return` 则收到了真实的 `[30]`——证明函数内消化的异常不会造成函数退栈 `None` 返回。

断点与停止条件两项直接对应源码实现。`breakpoint_api_lifecycle=true` 在真实落盘的脚本文件（`os.path.abspath(__file__)`）上测试：对有效行 `base + 1` 调 `set_break` 返回 `None`，随后 `get_break(fname, base + 1)` 返回布尔 `True`（注意 Python 3.13 的 `get_break` 源码直接返回 `filename in self.breaks and lineno in self.breaks[filename]`，是布尔值而不是 `Breakpoint` 对象），未设断点的 `base + 2` 返回 False，`get_bpbynumber(1).line` 等于断点行号，`clear_break` 同样返回 `None` 并清除成功；对超出文件行数 `999999` 调 `set_break` 返回含 `does not exist` 的字符串错误信息且不会写入断点表。`set_continue_stops_only_breakpoint=true` 解释了为什么裸 `run` 会逐行回调：因为 `reset()` 调 `_set_stopinfo(None, None, stoplineno=0)` 把 `stopframe` 设为 `None`、`stoplineno` 设为 `0`，`stop_here` 遇到 `not self.stopframe` 恒返回 True。当在 `user_call` 里对目标函数调用 `self.set_continue()`（`stoplineno` 变为 `-1`、`stopframe` 设为 `botframe`）并预先用 `set_break` 设好断点后，过滤目标函数后的 LINE 事件只剩 `["beta_helper:1"]` 一个断点行，而 CALL 回调收到 `["alpha_target", "beta_helper"]`（因为 `dispatch_call` 里 `break_anywhere` 对存在断点的文件为真，进入含断点文件的函数会调用 `user_call`）。

最后一项 `skip_fnmatch_module_names=true` 验证了构造函数 `skip` 参数的真实规则：`Bdb(skip=["random*", "json.*"])` 内部把 `skip` 转成 `set` 存放，而 `is_skipped_module(module_name)` 用 `fnmatch.fnmatch` 把传入的模块名与每个 pattern 匹配（不是正则，也不是文件路径匹配）。实测 `is_skipped_module("random")` 与 `is_skipped_module("json.decoder")` 均为 `True`，`"os"` 为 `False`，传 `None`（某些没有名字的模块）安全返回 `False`，方法签名精确为 `(self, module_name)`。结合 `stop_here` 源码可见，`skip` 判断是在 `self.skip` 非空时先对 `frame.f_globals.get("__name__")` 做匹配，命中后直接跳过停止逻辑——所以 `skip` 里的通配符应当按**模块导入名**（如 `site-packages` 里的包名点路径）书写，而不是按磁盘目录或文件名书写。

## 注意事项与适用边界

- user_call 第二参 argument_list 实测恒为 None（透传自跟踪事件参数）；读入参请用 frame.f_locals，不要对第二参做索引或解包。
- dbg.run 用 exec 执行并返回 None，未捕获的业务异常会抛给外层；请用 try/except 接住并在 finally 中调用 dbg.reset() 复位状态。
- 异常退栈时帧会触发一次 return_value 为 None 的 user_return 与多次 user_exception；统计返回值和异常数须按 co_name 过滤。
- Bdb 逐行分发回调开销明显，适合测试或短时诊断窗口开启；复用采集器实例时注意 reset 不会清空你自建的 events 列表。

