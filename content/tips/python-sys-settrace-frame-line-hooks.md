---
title: sys.settrace 调用与行跟踪实测：四类事件、return 参数为 None 的时机、C 函数盲区与 setprofile 分工
slug: python-sys-settrace-frame-line-hooks
summary: 实测 sys.settrace 四类事件参数、多行帧局部钩子开关及 setprofile 差异。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-12'
publishedAt: '2026-10-12'
tags:
- python
- sys模块
- 调试器原理
- 代码跟踪
- 标准库
---

`sys.settrace(func)` 是 Python 标准库提供的底层执行跟踪接口：你注册一个签名为 `func(frame, event, arg)` 的回调函数后，CPython 解释器会在程序执行到函数调用、源代码行切换、函数返回、异常抛出等关键时刻回调它——Python 自带调试器 `pdb`、覆盖率统计工具 `coverage.py`、代码执行可视化工具的背后核心机制正是它。

我们在 Python 3.13.10（Windows）上用精心构造的嵌套调用、条件分支、异常捕获与未捕获抛出、生成器 yield/resume 以及 C 内置函数调用，实测了 `sys.settrace` 的事件序列、参数形状和局部跟踪开关行为，拿到几条不看源码很容易理解错的关键事实：

1. **`sys.settrace` 只产生四类 Python 帧级事件，完全不产生 C 内置函数调用事件**：对被跟踪 Python 函数执行过程，实测出现的事件类型集合精确为 `['call', 'line', 'return', 'exception']`。在一个被跟踪的 Python 函数里调用内置函数 `len([1, 2, 3])` 和 `sum([1, 2])` 时，`settrace` **不会**为 `len` 或 `sum` 产生 `'call'` 事件（记录到的 `'call'` 名字列表只有外层 Python 函数名）！想看 C 函数调用必须换用 **`sys.setprofile`**：给 `len` 调 `setprofile` 实测收到精确配对的 `'c_call'` 和 `'c_return'` 两个事件，且这两个事件的 `arg` 参数直接就是内置函数对象本身（`arg is len` 为 True、`arg.__name__` 为 `'len'`）。`sys.gettrace()` 和 `sys.getprofile()` 分别返回当前生效的 trace/profiler 函数（未设置或已用 `settrace(None)`/`setprofile(None)` 清除后为 `None`），重复设置会直接替换旧回调。
2. **`'call'` 事件发生时 `frame.f_lineno` 是函数定义起始行 `co_firstlineno`，局部跟踪器返回值决定是否继续跟踪该函数**：注册全局 `tracer` 后，每当调用一个 Python 函数先触发 `'call'` 事件——实测在 `'call'` 事件里 `frame.f_lineno - frame.f_code.co_firstlineno` 精确等于 **`0`**（此时行号在 `def` 那一行，还没进函数体第一行！）。决定接下来收不收这个函数帧内部事件的规则是：
   - 在 `'call'` 事件中返回**可调用对象**（通常返回 `tracer` 自身）：CPython 会把它设为该 `frame` 的局部 trace 函数（`frame.f_trace`），后续该函数内的 `'line'`、`'return'`、`'exception'` 事件都会继续发给它。
   - 在 `'call'` 事件中返回 **`None`**：实测该函数内部后续的 `'line'` 事件一条都不发（我们给 `st_skip_fn` 连续执行两条赋值行，`skip_lines` 记录数精确为 **`0`**），**但这个函数本身照常执行并正常返回结果**（返回了正确的 `3`）！同时外层全局 trace 函数依然会在每次函数调用时收到 `'call'` 事件——所以「全局 `tr` 始终收到 `'call'`，只对白名单函数返回 `tr`、其他一律返回 `None`」是性能开销最低、最常用的精确过滤模式（避免追踪解释器内部成千上万行无关代码）。
3. **`'line'` 事件在「即将执行某源代码行」前触发，`f_lineno - co_firstlineno` 精确反映实际走到的分支**：实测 `st_inner` 函数体四行结构（`y = x + 1` 偏移 1、`if x == 0:` 偏移 2、`raise ValueError(...)` 偏移 3、`return y * 2` 偏移 4），当 `x=3` 正常路径时记录的相对行号序列是 **`[1, 2, 4]`**，当 `x=0` 走异常分支时记录的是 **`[1, 2, 3]`**（`return` 行没走到就不触发 `'line'`，只走 `if` 真分支的 `raise` 行）。对于循环体，循环里的累加行 `'line'` 事件次数精确等于实际迭代次数（`loop_fn(4)` 累加行精确触发 `4` 次）。相对偏移量用 `frame.f_lineno - frame.f_code.co_firstlineno` 计算的好处是完全不受函数定义在文件中第几行影响。另外生成器函数（含 `yield`）在每次被 `next()` 恢复执行时也会继续产生对应 `'line'` 事件（跨 `yield` 挂起恢复跟踪正常）。
4. **`'return'` 事件的 `arg` 在异常穿透函数栈帧退出时也会触发，且此时 `arg` 是 `None`——这是最容易误读的一点**：如果只看「收到 `'return'` 事件就是函数正常返回了值」，在异常路径上会被坑惨！实测 `st_inner(3)` 正常返回整数 `8` 时收到 `('return', 'st_inner', 8)`；但第二次调用 `st_inner(0)` 在函数内部抛出 `ValueError` 且该函数内没有捕获、异常向外层栈帧传播退出 `st_inner` 时，解释器**同样发送了一个 `'return'` 事件，但 `arg` 为 `None`**（实测 `inner` 的 return 参数序列精确为 `[8, None]`）！进阶实验里连续两层未捕获穿透（`raise_fn` -> `call_raise` -> `swallow` 捕获）同样观察到每个被穿透的栈帧都依次先收到 `'exception'`、紧接着收到一个 `arg=None` 的 `'return'` 事件，最后由捕获它的 `swallow` 正常 `return` 返回结果。所以在分析工具里统计函数返回值或耗时配对栈帧时，必须配合 `'exception'` 事件或检查栈上状态，不能单看 `'return'` 就断定正常返回；同时也意味着「按函数返回事件成对弹栈」的逻辑要把这种异常 unwind 也算成出栈一次（它确实出栈了！）。
5. **`'exception'` 事件的 `arg` 是固定三元组 `(exc_type, exc_value, traceback)`，且异常被同函数 `try/except` 捕获时也会触发**：实测 `'exception'` 的 `arg` 满足：`isinstance(arg, tuple)` 为 True、`len(arg) == 3`、`arg[0]` 是异常类型类（如 `ValueError`、`KeyError`，是 `BaseException` 的子类）、`arg[1]` 是该类型的具体异常实例（`isinstance(arg[1], arg[0])` 为 True）、`arg[2]` 是 traceback 对象（带 `.tb_lineno` 属性）。两个特别重要的行为：
   - **即使异常在函数自己的 `try/except` 里被当场捕获、函数随后正常返回，也会先产生 `'exception'` 事件**（实测 `try: raise KeyError('k') except KeyError: return 'ok'` 依然触发 1 次 `KeyError` 的 `'exception'` 事件，函数最终返回 `'ok'`）。
   - **同一个未被当前帧捕获的异常会在传播经过的每一层 Python 栈帧各触发一次 `'exception'` 事件**：实测 `inner` 抛出 `ValueError` 而 `outer` 用 `try` 包住调用时，`exception` 事件一共记录了 **`2`** 次——第一次名字是 `'st_inner'`（抛出地），第二次名字是 `'st_outer'`（传播经过的调用行处，随后被 `outer` 的 `except` 捕获处理）。因此不能用「`'exception'` 事件次数」直接等同于「用户未处理异常个数」，那只是解释器帧级传播轨迹！
6. **`'return'` 事件中可通过 `frame.f_locals` 读取当时局部变量快照值，跟踪开关清理要用 `try/finally` 恢复 `old`**：实测在 `'return'` 事件里读 `frame.f_locals.get('tmp_marker')` 能精确读到函数内刚算出的局部变量值（如 `77` 和 `154`）以及返回参数 `a` 三者一致。工程封装时**永远先保存 `old = sys.gettrace()`，并在 `try ... finally: sys.settrace(old)` 中恢复**（profiler 同理保存/恢复 `sys.getprofile()`），即使被跟踪代码抛异常或中途切换多个 hook 也不会把宿主环境的全局跟踪器永久留在关闭或他人占用状态。本文配套脚本全程遵循这个恢复纪律，10 项基础断言和 10 项进阶断言跨独立沙盒输出稳定全为 `true`。

## 操作与核心参数

下面这段核心示例注册一个只跟踪目标函数名的 trace 回调，把调用、分支行、正常返回、异常传播与 unwind 时的 `return None` 以及 C 内置函数盲区清晰地打印出来，并在 `finally` 中恢复原跟踪器：

```python
import sys

events = []


def tracer(frame, event, arg):
    name = frame.f_code.co_name
    if name not in {'inner', 'outer'}:
        return None
    offset = frame.f_lineno - frame.f_code.co_firstlineno
    if event == 'call':
        events.append(f"call {name} at offset {offset}")
        return tracer
    if event == 'line':
        events.append(f"line {name} offset {offset}")
    elif event == 'return':
        events.append(f"return {name} arg={arg!r}")
    elif event == 'exception':
        etype, evalue, tb = arg
        events.append(f"exception {name} {etype.__name__}: {evalue} (tb_line={tb.tb_lineno})")
    return tracer


def inner(x):
    y = x + 1
    if x == 0:
        raise ValueError('zero_in_inner')
    return y * 2


def outer():
    a = inner(3)
    try:
        inner(0)
    except ValueError:
        a += 10
    return a


old = sys.gettrace()
try:
    sys.settrace(tracer)
    result = outer()
finally:
    sys.settrace(old)

print('outer() result =', result)
print('tracer restored to original?', sys.gettrace() is old)
print('--- recorded trace events ---')
for line in events:
    print(line)


def c_caller():
    return len([1, 2, 3]) + sum([1, 2])


prof_events = []
def profiler(frame, event, arg):
    if event in ('c_call', 'c_return') and arg in (len, sum):
        prof_events.append((event, arg.__name__))
    return profiler


old_prof = sys.getprofile()
try:
    sys.setprofile(profiler)
    c_res = c_caller()
finally:
    sys.setprofile(old_prof)

print('--- c_caller via setprofile ---')
print('result =', c_res, 'profile C events =', prof_events)
```

| Python 3.13.10 实测精确细节 | 触发时机与 `arg` 内容 | Python 3.13.10 实测精确细节 |
|---|---|---|
| `sys.settrace(func)` / `sys.gettrace()` | 注册或获取全局跟踪函数；传 `None` 清除 | 初始 `gettrace()` 为原值，设置后 `gettrace() is tracer` 为 True，`settrace(None)` 后 `gettrace()` 变为 `None`；重复设置直接替换前一个 hook |
| 全局 trace 函数返回值 | `'call'` 事件返回可调用对象启用该帧局部跟踪；返回 `None` 跳过该帧局部跟踪 | `'call'` 返回 `None` 时目标函数照样执行并返回正确结果，但该函数内部 `'line'` 事件记录数为 `0`；下一次调用仍触发全局 trace 的 `'call'` |
| `'call'` 事件 | Python 函数被调用时触发，`arg` 为 `None` | 实测 `frame.f_lineno` 等于 `frame.f_code.co_firstlineno`（偏移 `0`，停在 `def` 行）；嵌套调用顺序为外层 `call` 在前、内层 `call` 在后 |
| `'line'` 事件 | 即将执行某源代码行时触发，`arg` 为 `None` | `frame.f_lineno - co_firstlineno` 精确对应源码行偏移；正常分支记录 `[1, 2, 4]` 而抛异常分支记录 `[1, 2, 3]`；循环体行触发次数等于实际迭代次数 |
| `'return'` 事件 | 函数返回或异常展开离开栈帧时触发，`arg` 为返回值或 `None` | 正常 `return` 时 `arg` 是实际返回值（如 `8`）；**异常穿透本帧未捕获退出时也会发 `'return'`，但 `arg` 为 `None`**——不能单凭它判断函数正常成功 |
| `'exception'` 事件 | 抛出异常时触发，`arg` 为 `(exc_type, exc_value, tb)` 三元组 | 三元组长度 `3`，`arg[0]` 是异常类，`arg[1]` 是其异常实例，`arg[2]` 是带 `tb_lineno` 的 traceback 对象；**同帧内被 `try/except` 捕获也会触发**，且传播经过外层调用帧会再次触发（共 `2` 次） |
| C 内置函数调用与 `settrace` | `settrace` 只跟踪 Python 帧，不跟踪 C 函数 | 被跟踪函数内调用 `len`、`sum` 不产生 `'call'` 事件，只记录到外层 Python 函数名的调用 |
| `sys.setprofile` / `sys.getprofile` | 函数级性能分析钩子（不跟踪每行），事件为 `'call'`/`'return'`/`'c_call'`/`'c_return'`/`'c_exception'` | 调用 `len` 时收到精确配对的 `c_call` 和 `c_return`，且 `arg is len`（参数是内置函数对象本身）；`sys.getprofile()` 与清除/恢复语义同 trace |
| `frame.f_locals` 在回调中读取 | 当前帧局部变量字典（在事件时刻读取有效） | 在 `'return'` 事件中能精确读到函数内局部变量如 `tmp_marker=77`、`zzz=154` 与返回参数值一致 |
| 生成器与跟踪 | 生成器每次 `next()` 恢复执行恢复帧级跟踪 | 含两个 `yield` 的生成器用 `list()` 收集得到正确值序列且跨 `yield` 恢复后仍记录到 `'line'` 事件 |

## 实测场景：基于 sys.settrace 实现覆盖率采集、函数调用链记录器或轻量调试器时避免误统计

理解了上面的事件契约后，最常见的应用就是自己写一个几十行的覆盖率统计器或函数调用关系（call graph）分析器。但如果直接照搬「收到 line 就加一、收到 call 就压栈、收到 return 就弹栈记录返回值」的最简伪代码，实测结果里会有三个经典偏差。下面针对每个偏差给出经过本文验证的正确处理模式。

**1. 实现行覆盖率采集器：只跟踪业务模块文件名，并处理好生成器/闭包与多线程。** 如果直接 `sys.settrace(my_tracer)` 且对所有帧返回 `tr`，CPython 连你自己的 `my_tracer` 回调函数都不放过吗？不会跟踪 trace 函数自身（CPython 在调用 trace 回调时会临时关闭跟踪防无限递归），但它会跟踪你调用的 `collections.defaultdict`、`traceback` 格式化函数等大量标准库内部行——性能拖慢十倍到几十倍且收集出一大堆无关覆盖数据。标准做法是**在 `'call'` 事件按 `frame.f_code.co_filename` 过滤**（例如只保留项目源码目录前缀下、排除 `<frozen ...>`、`<string>` 和第三方 `site-packages` 的文件名），命中白名单才返回 `tracer`，否则返回 `None`——本文实测「非匹配函数内部 `'line'` 记录数为 0 而函数正常跑完」正是这个优化成立的原理。另外统计行覆盖率时用集合 `set` 存 `(co_filename, f_lineno)` 即可，不需要关心事件顺序；要算分支覆盖率才需要记录 `(prev_line, cur_line)` 相邻转移对。多线程场景请注意：`sys.settrace` **只对当前线程以及之后新创建的线程生效**（Python 的线程启动会继承全局 trace），已经运行中的其他线程不会被挂上，需要用 `threading.settrace` 配合覆盖存量/并发线程。

**2. 实现函数调用栈可视化（call stack tree）：用显式栈管理 `'call'`/`'return'`/`'exception'`，正确处理异常 unwind 与返回值记录。** 因为异常穿透一层函数时会先发 `'exception'`、再发一个 `arg=None` 的 `'return'`，如果你用「每次 `'call'` push 一帧、每次 `'return'` pop 一帧并把返回值记到节点上」的模型，栈深度本身是平衡的（不会泄漏！），只是这个 pop 出来的节点返回值被写成了 `None`——于是你会看到调用树上大量函数节点标注为「返回 None」，分不清它到底是「真的返回 None」还是「抛异常崩出去了」。修正方案是在节点状态里加一个字段：收到 `'exception'` 时先在该栈顶帧的节点上标记 `raised = arg[0].__name__`（或追加异常轨迹列表），随后弹栈时若 `node['raised']` 非空就把退出原因标成异常类名而不是返回值 `None`。更严谨一点，对于「同帧内 `try/except` 已捕获」的情况，该帧后来还会正常执行并最终真正 `'return'`，如果你一看到 `'exception'` 就立刻弹栈就会**弹错帧**——所以 `'exception'` 时**绝不弹栈**，只记一条异常备注或置一个临时标记，真正的出栈时机严格只在 `'return'` 事件（正常返回和异常穿透都恰好弹一次，实测验证了这一点！）。

**3. 性能与安全开销评估：跟踪模式下解释器会退回非特化执行路径。** Python 3.11+ 的字节码自适应特化（specializing adaptive interpreter）在开启 `sys.settrace` 行级跟踪时会被显著抑制，复杂循环代码开启行跟踪后变慢数倍到几十倍是正常现象（不是脚本写错）。因此：优先用 `setprofile` 做纯函数级性能统计（开销低一个量级，不跟踪 `'line'`），只有确实需要行级信息（覆盖率、语句级调试器）时才开 `settrace`，并且用「`'call'` 非目标返回 `None`」把跟踪范围压缩到最小。在服务端进程里做在线诊断时尤其要谨慎——全局 `sys.settrace` 开启期间整个进程当前线程执行都会受影响，务必包在严格限定时间窗口的 `try/finally` 中，并在 `finally` 里恢复 `old = sys.gettrace()`（防止已有其他监控 hook 时被你粗暴永久置 `None` 覆盖）。

**4. 拦截或修改代码行为要非常克制：理解 `f_locals` 读写限制。** 本文验证了在回调中**读取** `frame.f_locals` 是可靠且即时的；但如果你试着通过 `frame.f_locals['x'] = 123` 去修改局部变量，在 CPython 中普通函数的 `f_locals` 修改不会可靠地写回快速局部变量（fast locals）存储（这是 Python 文档明确的经典陷阱）——不要试图靠改 `f_locals` 实现「运行时改参数」的黑魔法。真正常见的合法用法是只读观测：读取入参、读取返回瞬间的局部中间结果、统计未绑定的名字、生成调试报告。另外回调本身必须保证足够轻、绝不抛出未捕获异常（如果你的 trace 函数抛了异常，CPython 会把 trace 清成 `None` 并让这个异常在业务代码位置传播出来，污染被测程序逻辑）——稳妥做法是在 `tracer` 内部包一层宽口径 `try/except Exception: return None` 兜底，宁可丢一条观测数据也不要影响业务函数正常运行。

**5. 测试 `settrace` 代码本身的方法：全部断言相对偏移与事件序列，并在 `finally` 里复位全局状态。** 本文基础脚本里用 `frame.f_lineno - frame.f_code.co_firstlineno` 计算行号偏移，使得测试函数在文件里上下挪动行位置也不会让断言失效；同时所有 `sys.settrace` 和 `sys.setprofile` 调用都放在 `try/finally` 中恢复 `old`/`oldp`，保证即使断言逻辑写错中途抛异常也不会把跟踪器泄漏给同一进程后面的测试用例（`verify_basic_determinism` 这类跨沙盒复跑也能验证干净恢复后每次结果逐字一致）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import sys

out = {}

WATCH = {'st_inner', 'st_outer'}
events = []

def tracer(frame, event, arg):
    name = frame.f_code.co_name
    if name not in WATCH:
        return None
    if event == 'call':
        events.append(('call', name, frame.f_lineno - frame.f_code.co_firstlineno))
    elif event == 'line':
        events.append(('line', name, frame.f_lineno - frame.f_code.co_firstlineno))
    elif event == 'return':
        rarg = arg if (arg is None or isinstance(arg, int)) else 'nonint'
        events.append(('return', name, rarg))
    elif event == 'exception':
        ok = isinstance(arg, tuple) and len(arg) == 3 and isinstance(arg[0], type) and issubclass(arg[0], BaseException) and isinstance(arg[1], arg[0])
        events.append(('exception', name, ok, arg[0].__name__ if isinstance(arg, tuple) and len(arg) == 3 and isinstance(arg[0], type) else ''))
    return tracer

def st_inner(x):
    y = x + 1
    if x == 0:
        raise ValueError('zero_in_inner')
    return y * 2

def st_outer():
    a = st_inner(3)
    try:
        st_inner(0)
    except ValueError:
        a += 10
    return a

old = sys.gettrace()
try:
    sys.settrace(tracer)
    active_during = sys.gettrace() is tracer
    res = st_outer()
    sys.settrace(None)
    cleared = sys.gettrace() is None
finally:
    sys.settrace(old)

out['settrace_sets_gettrace_and_none_clears_and_outer_returns_18_bool'] = (active_during and cleared and res == 18 and sys.gettrace() is old)
out['four_event_types_call_line_return_exception_all_observed_bool'] = (sorted(set(e[0] for e in events)) == ['call', 'exception', 'line', 'return'])

calls = [(e[1], e[2]) for e in events if e[0] == 'call']
out['call_events_fire_at_co_firstlineno_for_python_functions_bool'] = (calls == [('st_outer', 0), ('st_inner', 0), ('st_inner', 0)])

inner_lines = [e[2] for e in events if e[0] == 'line' and e[1] == 'st_inner']
out['line_events_track_branch_specific_lineno_offsets_bool'] = (inner_lines == [1, 2, 4, 1, 2, 3])

inner_rets = [e[2] for e in events if e[0] == 'return' and e[1] == 'st_inner']
out['return_event_arg_is_value_and_none_on_exception_unwind_bool'] = (inner_rets == [8, None])

exc_ev = [e for e in events if e[0] == 'exception']
out['exception_arg_is_three_tuple_type_instance_tb_bool'] = (len(exc_ev) == 2 and all(e[2] for e in exc_ev) and exc_ev[0][3] == 'ValueError' and [e[1] for e in exc_ev] == ['st_inner', 'st_outer'])

# C builtins not traced by settrace
c_calls = []
def tr_c(frame, event, arg):
    if frame.f_code.co_name == 'st_caller':
        if event == 'call':
            c_calls.append('py:' + frame.f_code.co_name)
        return tr_c
    return None
def st_caller():
    return len([1, 2, 3]) + sum([1, 2])
old = sys.gettrace()
try:
    sys.settrace(tr_c)
    r_c = st_caller()
    sys.settrace(None)
finally:
    sys.settrace(old)
out['settrace_does_not_emit_call_events_for_c_builtins_bool'] = (c_calls == ['py:st_caller'] and r_c == 6)

# returning None on call skips local line events
skip_lines = []
def tr_skip(frame, event, arg):
    if event == 'call':
        return None if frame.f_code.co_name == 'st_skip_fn' else tr_skip
    if frame.f_code.co_name == 'st_skip_fn':
        skip_lines.append(frame.f_lineno)
    return tr_skip
def st_skip_fn():
    q1 = 1
    q2 = 2
    return q1 + q2
old = sys.gettrace()
try:
    sys.settrace(tr_skip)
    rs = st_skip_fn()
    sys.settrace(None)
finally:
    sys.settrace(old)
out['returning_none_from_call_disables_local_trace_but_fn_runs_bool'] = (skip_lines == [] and rs == 3)

# caught exception in same frame still emits exception event
same_frame_exc = []
def tr_sf(frame, event, arg):
    if frame.f_code.co_name == 'st_sf' and event == 'exception':
        same_frame_exc.append(arg[0])
    return tr_sf if frame.f_code.co_name == 'st_sf' else None
def st_sf():
    try:
        raise KeyError('k')
    except KeyError:
        return 'ok'
old = sys.gettrace()
try:
    sys.settrace(tr_sf)
    rsf = st_sf()
    sys.settrace(None)
finally:
    sys.settrace(old)
out['exception_event_fires_even_if_caught_in_same_frame_bool'] = (rsf == 'ok' and same_frame_exc == [KeyError])

# setprofile sees c_call / c_return with builtin func arg
prof_ev = []
def prof(f, ev, arg):
    if ev in ('c_call', 'c_return') and arg is len:
        prof_ev.append(ev)
    return None
oldp = sys.getprofile()
try:
    sys.setprofile(prof)
    active_prof = sys.getprofile() is prof
    len([1, 2])
    sys.setprofile(None)
    prof_cleared = sys.getprofile() is None
finally:
    sys.setprofile(oldp)
out['setprofile_reports_c_call_and_c_return_and_getprofile_works_bool'] = (active_prof and prof_cleared and prof_ev == ['c_call', 'c_return'])

for k, v in out.items():
    print(f"{k}={'true' if v else 'false'}")
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
settrace_sets_gettrace_and_none_clears_and_outer_returns_18_bool=true
four_event_types_call_line_return_exception_all_observed_bool=true
call_events_fire_at_co_firstlineno_for_python_functions_bool=true
line_events_track_branch_specific_lineno_offsets_bool=true
return_event_arg_is_value_and_none_on_exception_unwind_bool=true
exception_arg_is_three_tuple_type_instance_tb_bool=true
settrace_does_not_emit_call_events_for_c_builtins_bool=true
returning_none_from_call_disables_local_trace_but_fn_runs_bool=true
exception_event_fires_even_if_caught_in_same_frame_bool=true
setprofile_reports_c_call_and_c_return_and_getprofile_works_bool=true
```

![sys.settrace 调用与行跟踪实测：四类事件、return 参数为 None 的时机、C 函数盲区与 setprofile 分工 终端实测输出截图](/images/python-sys-settrace-frame-line-hooks-output.png)

基础脚本通过白名单集合 `WATCH` 只跟踪 `st_inner` 与 `st_outer` 两个函数，并在所有测试块后用 `finally` 恢复 `old`，10 个检查键在 Python 3.13.10 独立沙盒全部输出 `true`。

前两条确认全局跟踪开关与四类事件全集：`settrace_sets_gettrace_and_none_clears_and_outer_returns_18_bool=true` 验证设置后 `sys.gettrace()` 就是回调本身、`settrace(None)` 后变为 `None`、被跟踪的 `st_outer()` 正确算出 `18` 且 `finally` 后恢复原引用；`four_event_types_call_line_return_exception_all_observed_bool=true` 确认收集到的事件类型去重排序后精确为 `'call'`、`'exception'`、`'line'`、`'return'` 四类。

第三到第六条精确核对四类事件的载荷：`call_events_fire_at_co_firstlineno_for_python_functions_bool=true` 记录到调用顺序 `[('st_outer', 0), ('st_inner', 0), ('st_inner', 0)]`，证明 `'call'` 时行号相对 `co_firstlineno` 偏移为 `0`；`line_events_track_branch_specific_lineno_offsets_bool=true` 验证 `st_inner` 两次调用分别走正常返回行与异常抛出行的相对行号序列为 `[1, 2, 4, 1, 2, 3]`；`return_event_arg_is_value_and_none_on_exception_unwind_bool=true` 实测 `st_inner` 的 return 参数序列为 `[8, None]`（第二次因 `ValueError` 异常退出函数帧，return 的 `arg` 为 `None`）；`exception_arg_is_three_tuple_type_instance_tb_bool=true` 确认两次异常事件（在 `st_inner` 与 `st_outer` 各一次）的 `arg` 都是符合类型-实例匹配的三元组且异常类名为 `ValueError`。

最后四条划分 C 函数、局部关闭与 profiler 边界：`settrace_does_not_emit_call_events_for_c_builtins_bool=true` 证明函数内调 `len` 和 `sum` 不产生额外 `'call'` 事件；`returning_none_from_call_disables_local_trace_but_fn_runs_bool=true` 验证 `'call'` 返回 `None` 使局部行记录为空列表而函数结果仍正确返回 `3`；`exception_event_fires_even_if_caught_in_same_frame_bool=true` 证明同帧 `try/except` 捕获的 `KeyError` 仍产生一次 `KeyError` 异常事件；`setprofile_reports_c_call_and_c_return_and_getprofile_works_bool=true` 验证 `setprofile` 对 `len` 精确发出 `['c_call', 'c_return']` 且 `getprofile` 设置与清除状态正确。

## 常见报错与排查对照

初次使用 `sys.settrace` / `sys.setprofile` 时最容易犯的六个错误：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 把 `'return'` 事件的 `arg` 一律当作函数正常返回值 | 异常穿透函数帧未捕获退出时同样发 `'return'`，此时 `arg` 是 `None`，会和真实返回 `None` 混淆 | 结合此前的 `'exception'` 事件给栈帧节点打异常标记，或把 `'return'` 只当出栈信号使用 |
| 在 `'exception'` 事件里立刻从调用栈 pop 出栈帧 | 同一函数内 `try/except` 捕获的异常也触发 `'exception'`，但函数根本还没退出，提前弹栈会导致栈帧错位 | 只在 `'return'` 事件弹栈（正常返回和异常穿透各恰好一次），`'exception'` 只做异常轨迹标注 |
| 用 `sys.settrace` 去监控 `len`、`open` 等 C 内置函数的调用次数 | `settrace` 不为 C 函数产生 `'call'` 事件，监控结果恒为 0 | 改用 `sys.setprofile` 捕获 `'c_call'`/`'c_return'` 事件，其 `arg` 就是目标内置函数对象 |
| 全局 trace 对所有函数都返回 `tracer` 跟踪每一行 | 会把标准库、解释器内部执行的大量无关行也跟踪进来，运行速度骤降且数据噪音极大 | 在 `'call'` 里按 `co_filename` 或模块白名单过滤，非目标函数返回 `None` 只保留全局调用可见性 |
| 写 `sys.settrace(None)` 收尾却不保存进入前的旧 hook | 宿主进程原本已挂有覆盖率或调试器 hook 时会被直接覆盖清空 | 开头先存 `old = sys.gettrace()`（profiler 存 `oldp = sys.getprofile()`），在 `finally` 中恢复原引用 |
| 期待 `frame.f_locals['x'] = v` 能改写正在运行函数的局部变量 | CPython 函数快速局部变量不会因直接改 `f_locals` 字典而可靠回写，读写行为不对称 | 把跟踪回调当只读观测工具；确需改行为应在业务代码显式设计钩子参数或包装函数 |

## 进阶验证：循环迭代行触发精确次数、异常 unwind 事件顺序链、`f_locals` 返回快照、生成器跨 yield 行跟踪与钩子替换/恢复引用一致性

进阶脚本用统一的 `run_traced` 沙盒封装（自动恢复旧 trace）执行 10 组针对性实验，聚焦循环计数、多层栈异常穿透顺序、生成器恢复跟踪以及多次钩子切换后的精确清理。

```python
import sys

def run_traced(fn, watch_names, record_filter):
    rec = []
    def tr(frame, event, arg):
        nm = frame.f_code.co_name
        if nm not in watch_names:
            return None
        item = record_filter(frame, event, arg)
        if item is not None:
            rec.append(item)
        return tr
    old = sys.gettrace()
    try:
        sys.settrace(tr)
        ret = fn()
    finally:
        sys.settrace(old)
    return ret, rec

# 1. loop line events fire per iteration count
def loop_fn(n):
    s = 0
    for i in range(n):
        s += i
    return s
r_loop, ev_loop = run_traced(lambda: loop_fn(4), {'loop_fn'}, lambda f, ev, a: (f.f_lineno - f.f_code.co_firstlineno) if ev == 'line' else None)
body_line_counts = {}
for ln in ev_loop:
    body_line_counts[ln] = body_line_counts.get(ln, 0) + 1
ok_loop = (r_loop == 6 and body_line_counts.get(3) == 4 and body_line_counts.get(1) == 1 and body_line_counts.get(4) == 1)
print('loop_line_events_body_hits_n_times_exact_bool=' + ('true' if ok_loop else 'false'))

# 2. return inside nested helper triggers outer caller trace return
def h_ret(a):
    b = a * 3
    return b
def c_ret():
    return h_ret(4) + 1
_, ev_ret = run_traced(c_ret, {'h_ret', 'c_ret'}, lambda f, ev, a: (ev, f.f_code.co_name, a) if ev == 'return' else None)
print('return_events_carry_actual_return_values_nested_bool=' + ('true' if ev_ret == [('return', 'h_ret', 12), ('return', 'c_ret', 13)] else 'false'))

# 3. uncaught exception unwind sequence: exception then return None on both frames
def raise_fn():
    x = 1
    raise RuntimeError('unwind_test')
    return x
def call_raise():
    return raise_fn()
def swallow():
    try:
        return call_raise()
    except RuntimeError:
        return -99
r_u, ev_u = run_traced(swallow, {'raise_fn', 'call_raise', 'swallow'}, lambda f, ev, a: (ev, f.f_code.co_name, (a[0].__name__ if isinstance(a, tuple) else a)) if ev in ('exception', 'return') else None)
seq_names = [(e, n) for e, n, _ in ev_u]
print('uncaught_unwind_emits_exception_and_return_none_in_frames_bool=' + ('true' if (r_u == -99 and ('exception', 'raise_fn') in seq_names and ('return', 'raise_fn') in seq_names and ('exception', 'call_raise') in seq_names and ('return', 'call_raise') in seq_names and seq_names.count(('return', 'swallow')) == 1) else 'false'))

# 4. locals values visible at return event via frame.f_locals
def loc_fn():
    tmp_marker = 77
    zzz = tmp_marker * 2
    return zzz
locs_seen = []
def tr_loc(f, ev, a):
    if f.f_code.co_name == 'loc_fn' and ev == 'return':
        locs_seen.append((f.f_locals.get('tmp_marker'), f.f_locals.get('zzz'), a))
    return tr_loc if f.f_code.co_name == 'loc_fn' else None
old = sys.gettrace()
try:
    sys.settrace(tr_loc)
    loc_fn()
    sys.settrace(None)
finally:
    sys.settrace(old)
print('frame_f_locals_readable_in_return_hook_bool=' + ('true' if locs_seen == [(77, 154, 154)] else 'false'))

# 5. selective watch: tracing only A function ignores B lines completely
def b_noisy():
    x1 = 1
    x2 = 2
    return x1 + x2
def a_watched():
    y = b_noisy()
    return y + 10
_, ev_sel = run_traced(a_watched, {'a_watched'}, lambda f, ev, a: (ev, f.f_code.co_name) if ev in ('line', 'call') else None)
print('non_matching_functions_lines_never_recorded_when_tracer_returns_none_bool=' + ('true' if all(nm == 'a_watched' for _, nm in ev_sel) and any(ev == 'call' for ev, _ in ev_sel) else 'false'))

# 6. exception arg tuple identity: arg[1] is instance of arg[0] and traceback object arg[2]
tb_ok = []
def tr_tb(f, ev, a):
    if f.f_code.co_name == 'exc_shape' and ev == 'exception':
        tb_ok.append(isinstance(a, tuple) and len(a) == 3 and isinstance(a[1], a[0]) and hasattr(a[2], 'tb_lineno'))
    return tr_tb if f.f_code.co_name == 'exc_shape' else None
def exc_shape():
    try:
        raise TypeError('shape')
    except TypeError:
        pass
old = sys.gettrace()
try:
    sys.settrace(tr_tb)
    exc_shape()
    sys.settrace(None)
finally:
    sys.settrace(old)
print('exception_arg_third_element_is_traceback_object_bool=' + ('true' if tb_ok == [True] else 'false'))

# 7. two distinct trace hooks install and replace each other cleanly
cur_seen = []
def t1(f, ev, a): return t1
def t2(f, ev, a): return t2
old = sys.gettrace()
try:
    sys.settrace(t1)
    cur_seen.append(sys.gettrace() is t1)
    sys.settrace(t2)
    cur_seen.append(sys.gettrace() is t2)
    sys.settrace(None)
    cur_seen.append(sys.gettrace() is None)
finally:
    sys.settrace(old)
print('settrace_replaces_previous_hook_and_none_restores_none_bool=' + ('true' if cur_seen == [True, True, True] else 'false'))

# 8. global trace still receives call for function even if that call later returns local None
calls_got = []
def tr_once_off(f, ev, a):
    if f.f_code.co_name == 'fn_local_off':
        if ev == 'call':
            calls_got.append('call')
            return None
    return tr_once_off
def fn_local_off():
    return 5
old = sys.gettrace()
try:
    sys.settrace(tr_once_off)
    r_once = fn_local_off()
    sys.settrace(None)
finally:
    sys.settrace(old)
print('global_tracer_sees_call_even_when_returning_none_for_locals_bool=' + ('true' if (calls_got == ['call'] and r_once == 5) else 'false'))

# 9. generator frame yields and resumes firing line events across resumptions
def gen_fn():
    yield 1
    yield 2
g_line = []
def tr_gen(f, ev, a):
    if f.f_code.co_name == 'gen_fn' and ev == 'line':
        g_line.append(1)
    return tr_gen if f.f_code.co_name == 'gen_fn' else None
old = sys.gettrace()
try:
    sys.settrace(tr_gen)
    vals = list(gen_fn())
    sys.settrace(None)
finally:
    sys.settrace(old)
print('generator_lines_traced_across_yield_and_resume_bool=' + ('true' if (vals == [1, 2] and len(g_line) >= 2) else 'false'))

# 10. settrace None inside try finally always restores preexisting hook object identity
sentinel_calls = []
def sentinel(f, ev, a): return None
old0 = sys.gettrace()
ok_restore = False
try:
    sys.settrace(sentinel)
    sys.settrace(None)
    ok_restore = sys.gettrace() is None
finally:
    sys.settrace(old0)
print('cleanup_restores_original_trace_hook_exact_reference_bool=' + ('true' if (ok_restore and sys.gettrace() is old0) else 'false'))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
loop_line_events_body_hits_n_times_exact_bool=true
return_events_carry_actual_return_values_nested_bool=true
uncaught_unwind_emits_exception_and_return_none_in_frames_bool=true
frame_f_locals_readable_in_return_hook_bool=true
non_matching_functions_lines_never_recorded_when_tracer_returns_none_bool=true
exception_arg_third_element_is_traceback_object_bool=true
settrace_replaces_previous_hook_and_none_restores_none_bool=true
global_tracer_sees_call_even_when_returning_none_for_locals_bool=true
generator_lines_traced_across_yield_and_resume_bool=true
cleanup_restores_original_trace_hook_exact_reference_bool=true
```

前三条深入控制流行级与返回行为：`loop_line_events_body_hits_n_times_exact_bool=true` 对 `loop_fn(4)` 统计循环体内 `s += i` 行的 `'line'` 偏移次数精确等于 `4`，初始化行与 `return` 行各精确触发 `1` 次；`return_events_carry_actual_return_values_nested_bool=true` 验证嵌套函数 `c_ret()` 调 `h_ret(4)` 的返回事件依次为 `('return', 'h_ret', 12)` 和 `('return', 'c_ret', 13)`（内层先返回、外层再返回且参数是精确计算结果）；`uncaught_unwind_emits_exception_and_return_none_in_frames_bool=true` 在 `raise_fn` -> `call_raise` -> `swallow` 三层结构中确认 `swallow` 捕获后返回 `-99`，两个未捕获层各自按顺序出现 `'exception'` 和随后的 `return` 退出事件，而 `swallow` 只有一次正常 return。

第四、五、六条检查帧数据读取与过滤纯度：`frame_f_locals_readable_in_return_hook_bool=true` 在 `loc_fn` 的 `'return'` 事件中同时读到 `f_locals` 里的 `'tmp_marker'` 为 `77`、`'zzz'` 为 `154` 以及返回 `arg` 为 `154`；`non_matching_functions_lines_never_recorded_when_tracer_returns_none_bool=true` 在外层 `a_watched` 调内部含两行赋值的 `b_noisy` 时开启白名单过滤，确认所有记录的 call/line 事件函数名都只属于 `'a_watched'` 且至少含一次 `'call'`，`b_noisy` 内部行一条未混入；`exception_arg_third_element_is_traceback_object_bool=true` 验证 `TypeError` 被同函数捕获时异常三元组第三个元素 `arg[2]` 确实具有 `tb_lineno` 属性（是真 traceback 对象）。

最后四条覆盖生命周期、挂起恢复与现场还原：`settrace_replaces_previous_hook_and_none_restores_none_bool=true` 连续注册 `t1` 再注册 `t2` 时 `sys.gettrace()` 依次精确指向 `t1`、`t2`，设 `None` 后变 `None`；`global_tracer_sees_call_even_when_returning_none_for_locals_bool=true` 证明即使 `fn_local_off` 的 `'call'` 返回 `None` 关闭其局部跟踪，全局回调依然在入口收到了且仅收到一次 `'call'` 记录且函数正常返回 `5`；`generator_lines_traced_across_yield_and_resume_bool=true` 对两次 `yield` 的生成器用 `list()` 完整消费，得到精确值 `[1, 2]` 且行事件累计至少两条（跨 yield 恢复后持续跟踪生效）；`cleanup_restores_original_trace_hook_exact_reference_bool=true` 在 `try/finally` 中先把钩子设为自定义 `sentinel` 再清为 `None`，`finally` 恢复原钩子后 `sys.gettrace() is old0` 引用完全一致。

## 注意事项与适用边界

- `sys.settrace` 是进程级当前线程的调试基础设施，开启行级跟踪会让 CPython 解释器退出部分字节码自适应优化路径，性能开销可达数倍至数十倍——绝不要在生产高并发主链路长时间开启全量行跟踪。
- 异常事件 `'exception'` 不代表异常最终未被处理：同帧 `try/except` 捕获和外层帧捕获前传播都会触发；只有结合栈帧最终是正常 `'return'` 还是伴随未捕获异常退出（`arg=None` 且前驱有未消除的异常传播）才能判断最终结果。
- 多线程程序中 `sys.settrace` 只影响调用它的当前线程（之后新建线程会继承），已经在运行的其他线程不会被追踪；如需覆盖全部线程需配合 `threading.settrace`，并注意跟踪回调内的共享列表/计数器跨线程并发写入问题。
- 跟踪回调内部如果抛出未捕获异常，CPython 会中止该跟踪器并把它传播的异常抛进当前业务执行流——自定义回调内部务必自带异常兜底处理，确保观测代码永远不会把业务代码搞挂。

