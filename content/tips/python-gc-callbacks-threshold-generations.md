---
title: Python gc 回调与分代阈值实测：开关语义、代数参数与恢复纪律
slug: python-gc-callbacks-threshold-generations
summary: gc 回调要按相位集合与键子集断言；阈值置零不等于关闭开关，现场恢复必须放进 finally。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-09'
publishedAt: '2026-09-09'
tags:
- python
- gc
- memory
- stdlib
- debugging
---

Python 的 `gc` 模块把引用计数清不掉的循环垃圾交给分代回收器处理，而 `gc.callbacks`、`gc.get_threshold` 与 `gc.get_stats` 提供了一条能在生产诊断或测试观察里直接看到「什么时候收、收的是哪一代、回调拿到了什么字段」的内建通道，本机已在 Python 3.13.10 上逐项实测核对。

先把三代结构与计数、阈值的区别理清。`gc.get_count()` 返回长度为 3 的元组，表示当前各代已跟踪但尚未经对应阈值回收的分配计数净值；`gc.get_threshold()` 返回长度同样为 3 的整数阈值元组，本机实测默认值是 `(2000, 10, 10)`，第 0 代阈值大于零，而不是很多旧资料里写的 700。因此写代码时应该把它当「会随版本调整的配置」处理：测试里断言长度为三、元素为非负整数以及首位大于零这类结构性质即可，不要硬编码某个固定默认数字。`gc.get_stats()` 则返回长度为 3 的列表，每项是包含回收计数、回收轮次等键的字典，适合看累计统计，不适合拿单次数值做精确断言。

最容易被混为一谈的是三套「开关」状态：`gc.disable()` 与 `gc.enable()` 控制的自动回收开关（由 `gc.isenabled()` 报告）、阈值首位设为零时对阈值驱动自动收集的暂停效果、以及手动调用 `gc.collect` 的独立通道。本机实测发现，临时把阈值设成首位为零时，`gc.isenabled()` 依然返回 True，可新构造的循环对象并不会被自动回收，`get_count()` 首位持续往上涨；与此同时手动调用 `gc.collect` 不仅能正常回收循环对象，还会照常触发 `gc.callbacks` 里的回调，并且不会把自动开关重新打开。`gc.disable()` 本身也不会清空或篡改阈值元组，禁用前设置的自定义阈值在禁用与重新启用后原样保留。

另一个必须靠实机复核的参数细节是 `gc.collect` 的代数入参：无参 `gc.collect()` 执行默认全代收集，回调里看到的 `generation` 为 2；显式传 `0`、`1`、`2` 合法且回调 `generation` 等于所传值；但显式传 `-1` 在本机 Python 3.13.10 会直接抛 `ValueError`（`invalid generation`），传 `-2`、`3`、`5` 同样抛 `ValueError`，浮点数和字符串则抛 `TypeError`。这就意味着不能凭「很多 API 用 -1 表示默认值」的习惯去写 `gc.collect(-1)`。由于 `gc.callbacks`、阈值与自动开关都是进程级全局状态，任何挂载回调和改阈值的实验都必须保存原值、在 `finally` 中恢复并移除回调，回调函数体内只做最轻量的元组追加且绝不抛异常。

## 操作与核心参数

下面代码保存并恢复原始 GC 开关与阈值，在临时禁用自动收集后手动调用第 0 代收集，观察回调的 `start` 与 `stop` 相位、`generation` 字段与 info 键集合，再用带循环引用的实例验证禁用自动 GC 期间手动收集仍能清理循环，并确认 `gc.collect(-1)` 抛 `ValueError`，最后打印七行全为 True 的恢复后状态检查。

```python
import gc
orig_en, orig_th = gc.isenabled(), gc.get_threshold()
events, marks, flags = [], [], {}
def cb(phase, info):
    try:
        ok = 'collected' in info and 'uncollectable' in info and 'generation' in info
        events.append((phase, info.get('generation'), ok))
    except Exception:
        flags['cb_error'] = True
class Pair:
    def __init__(self):
        self.peer = None
    def __del__(self):
        marks.append(1)
def build_cycle():
    a, b = Pair(), Pair()
    a.peer, b.peer = b, a
try:
    gc.callbacks.append(cb)
    gc.disable()
    ret0 = gc.collect(0)
    ph = [ev[0] for ev in events]
    flags['collect0_returns_nonneg_int'] = type(ret0) is int and ret0 >= 0
    flags['callback_phases_start_stop'] = len(events) >= 2 and 'start' in ph and 'stop' in ph and all(p in ('start', 'stop') for p in ph)
    flags['callback_generation_zero'] = all(ev[1] == 0 for ev in events)
    flags['callback_info_keys_present'] = all(ev[2] for ev in events) and not flags.get('cb_error', False)
    build_cycle()
    before = len(marks)
    gc.collect(0)
    flags['manual_collect_frees_cycle_when_disabled'] = before == 0 and len(marks) > 0 and gc.isenabled() is False
    try:
        gc.collect(-1)
        flags['collect_minus_1_valueerror'] = False
    except ValueError:
        flags['collect_minus_1_valueerror'] = True
finally:
    if cb in gc.callbacks:
        gc.callbacks.remove(cb)
    gc.set_threshold(*orig_th)
    gc.enable() if orig_en else gc.disable()
    gc.collect(2)
flags['global_state_restored'] = cb not in gc.callbacks and gc.get_threshold() == orig_th and gc.isenabled() == orig_en
for k in sorted(flags):
    assert flags[k] is True, k
    print(f'{k}={flags[k]}')
```

| Python 3.13.10 实测边界 | 作用与返回值结构 | Python 3.13.10 实测边界 |
|---|---|---|
| `gc.get_count` 与 `gc.get_threshold` | 分别返回三代当前计数元组与三代阈值元组，元素为非负整数 | 本机阈值实测 `(2000, 10, 10)` 但断言只查结构与首位大于零；两者返回独立元组快照不随后续修改原地变化 |
| `gc.isenabled` 与 `enable` `disable` | 查询和切换自动垃圾收集开关状态，返回或影响布尔标志 | 禁用或重新启用不会改动已设置的阈值元组；禁用状态下手动 `collect` 仍有效且不会自动重开开关 |
| `gc.set_threshold` 阈值设置 | 接收一到三个整数参数设置对应代阈值，未给的后位保持不变 | 只传一个参数只改第 0 代阈值；传四个参数抛 `TypeError` 并提示需要一到三个参数 |
| `gc.collect` 代数参数与返回值 | 无参默认收集到第 2 代；显式可传 `0`、`1`、`2`，返回非负整数 | 本机显式传 `-1` 也抛 `ValueError`；布尔值 `True` 和 `False` 按整数索引协议分别对应第 1 代和第 0 代 |
| `gc.callbacks` 列表与回调签名 | 可变的内建列表，元素为接收 `phase` 和 `info` 两参数的回调对象 | 用 `append` 添加、`remove` 移除；回调内部只追加轻量元组，不打印不抛错不再调 `collect` |
| `phase` 相位字段与回调触发时机说明 | 取值属于 `start` 或 `stop` 集合，在手动收集调用栈内同步执行 | 一次手动收集至少产生覆盖两种相位的记录；脚本断言集合子集与数量下限，不硬编码恰好两次 |
| `info` 字典必需键与字段数值类型检查 | 包含代数 `generation`、回收数 `collected`、不可回收数 `uncollectable` 等 | 用三个必需键做子集判断而非精确等于；数值字段断言为 `int`，停止相位值非负 |
| `gc.get_stats` 分代累计统计 | 返回长度为 3 的列表，每项字典含收集与轮次统计键 | 实测含 `collected`、`uncollectable`、`collections` 键；手动收集后 `collections` 计数单调不减 |

## 为缓存组件编写不污染全局的 GC 观测测试

设想你在给一个带对象池或自建缓存的 Python 库写诊断测试，怀疑某些缓存项与回调闭包形成了循环引用，想确认两件事：第一，在测试环境里手动触发一次分代收集时，回收器确实处理了预期的那一代；第二，如果业务进程为了降低尾延迟临时调用过 `gc.disable()`，运维或测试脚本手动执行 `gc.collect` 是否依然能清理循环垃圾。最直接的工具就是往 `gc.callbacks` 追加一个临时观察回调，同时配合 `gc.set_threshold` 做阈值扰动实验。问题在于 `gc.callbacks`、阈值元组和自动开关全是整个解释器进程共享的全局状态：一旦测试中途断言失败抛异常，忘了移除回调或忘了把阈值调回去，后面所有测试用例的 GC 行为都会变形，甚至把大量回收信息刷到后续用例的 stderr 上。

稳妥的落地结构分四步。第一步在模块或夹具入口先保存三份原始快照：`orig_en = gc.isenabled()`、`orig_th = gc.get_threshold()` 以及 `list(gc.callbacks)` 的副本。第二步把全部改动包进 `try`，并在 `finally` 里无条件执行清理：遍历本次追加过的回调对象逐个从 `gc.callbacks` 移除，调用 `gc.set_threshold(*orig_th)` 恢复三元组阈值，再按 `orig_en` 的真假决定调用 `gc.enable()` 还是 `gc.disable()`。这里顺序上先恢复阈值再恢复开关在本机实测能精确还原初始元组（本机也验证了 `disable` 本身不改阈值元组），恢复完成后再加一句保险性的阈值比对并触发一次干净的手动收集清理测试残留引用环。第三步保证回调函数自身绝对安全：函数签名固定收两个位置参数，内部用 `try/except` 兜住一切意外，只做字典键存在性判断并把 `(phase, info.get(...))` 这样的小元组 `append` 到测试前预建好的空列表里——绝不 `print`、绝不抛异常、绝不在回调里再调 `gc.collect`，否则 CPython 会把回调异常当作不可抛出异常写到 stderr，破坏所有干净输出断言。

第四步写断言时坚持「结构与相位集合优先，动态数值只做类型和符号判断」。不要断言 `gc.collect(0)` 的返回整数等于某个固定数字——进程里可能有其他不可达对象一并被回收；也不要断言回调总次数严格等于二——虽然本机干净手动收集稳定给出 start 和 stop 两条记录，按契约断言「次数不少于二、相位都属于 start 与 stop 且两者都出现、首 start 在最后 stop 之前」更稳。同理 `info` 字典只断言它是字典且包含 `collected`、`uncollectable`、`generation` 三个必需键（超集判断），以及数值字段是 `int`、停止相位的计数非负。需要证明「自动禁用但手动有效」时，用一个局部类构造两个互相挂在属性上的实例并让 `__del__` 往局部列表追加标记：离开构造函数作用域后没有任何外部强引用指向环，引用计数本身清不掉它，若标记数仍为零而一次 `gc.collect(0)` 后标记数增加，就构成了干净利落、无需统计精确回收个数的证据。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import gc
import sys

orig_en = gc.isenabled()
orig_th = gc.get_threshold()
orig_cbs = list(gc.callbacks)
tracked_cbs = []
gc_cb_errors = []


def run_check(fn):
    try:
        return fn() is True
    except Exception:
        return False


def attach(cb):
    gc.callbacks.append(cb)
    tracked_cbs.append(cb)


def detach(cb):
    while cb in gc.callbacks:
        gc.callbacks.remove(cb)


def make_recorder(events):
    def cb(phase, info):
        try:
            keys_ok = (
                isinstance(info, dict)
                and 'collected' in info
                and 'uncollectable' in info
                and 'generation' in info
            )
            events.append((
                phase,
                info.get('generation'),
                info.get('collected'),
                info.get('uncollectable'),
                keys_ok,
            ))
        except Exception:
            gc_cb_errors.append(1)
    return cb


def phases_ok(events):
    names = [ev[0] for ev in events]
    return (
        len(events) >= 2
        and all(nm == 'start' or nm == 'stop' for nm in names)
        and 'start' in names
        and 'stop' in names
    )


def check_initial_api_and_types():
    funcs = (
        gc.collect, gc.get_count, gc.get_threshold, gc.set_threshold,
        gc.get_stats, gc.isenabled, gc.enable, gc.disable,
    )
    c = gc.get_count()
    t = gc.get_threshold()
    return (
        all(callable(f) for f in funcs)
        and orig_en is True
        and isinstance(gc.isenabled(), bool)
        and isinstance(c, tuple)
        and len(c) == 3
        and all(type(x) is int and x >= 0 for x in c)
        and isinstance(t, tuple)
        and len(t) == 3
        and all(type(x) is int and x >= 0 for x in t)
        and t == orig_th
        and t[0] > 0
    )


def check_enable_disable_switch_and_threshold_independence():
    target_th = (321, orig_th[1], orig_th[2])
    gc.set_threshold(*target_th)
    gc.disable()
    disabled_ok = gc.isenabled() is False and gc.get_threshold() == target_th
    gc.enable()
    enabled_ok = gc.isenabled() is True and gc.get_threshold() == target_th
    gc.set_threshold(*orig_th)
    return disabled_ok and enabled_ok and gc.get_threshold() == orig_th


def check_threshold_zero_pauses_auto_cycles_only():
    marks = []

    class Box:
        def __init__(self):
            self.peer = None

        def __del__(self):
            marks.append(1)

    def spawn_pairs(n):
        for _ in range(n):
            a = Box()
            b = Box()
            a.peer = b
            b.peer = a

    gc.enable()
    gc.set_threshold(0, 0, 0)
    spawn_pairs(300)
    mid_th = gc.get_threshold()
    mid_en = gc.isenabled()
    mid_count = gc.get_count()[0]
    mid_marks = len(marks)
    gc.set_threshold(*orig_th)
    gc.collect(2)
    after_marks = len(marks)
    return (
        mid_th == (0, 0, 0)
        and mid_en is True
        and mid_count > 0
        and mid_marks == 0
        and after_marks > mid_marks
    )


def check_collect_returns_nonnegative_int():
    gc.disable()
    vals = (gc.collect(0), gc.collect(1), gc.collect(2), gc.collect())
    return all(type(v) is int and v >= 0 for v in vals) and gc.isenabled() is False


def check_invalid_generation_arguments():
    value_err_ok = True
    for bad in (-1, -2, 3, 5):
        try:
            gc.collect(bad)
            value_err_ok = False
        except ValueError as exc:
            if 'invalid generation' not in str(exc):
                value_err_ok = False
    type_err_ok = True
    for bad in ('0', 2.0):
        try:
            gc.collect(bad)
            type_err_ok = False
        except TypeError:
            pass
    return value_err_ok and type_err_ok


def check_callbacks_mutable_list_and_collect0_phases():
    events = []
    cb = make_recorder(events)
    before_len = len(gc.callbacks)
    try:
        attach(cb)
        added_ok = cb in gc.callbacks and len(gc.callbacks) == before_len + 1
        gc.disable()
        gc.collect(0)
    finally:
        detach(cb)
    gens_zero = all(ev[1] == 0 for ev in events)
    removed_ok = cb not in gc.callbacks and len(gc.callbacks) == before_len
    return added_ok and removed_ok and not gc_cb_errors and phases_ok(events) and gens_zero


def check_callback_info_dict_keys_and_value_types():
    events = []
    cb = make_recorder(events)
    try:
        attach(cb)
        gc.disable()
        gc.collect(0)
    finally:
        detach(cb)
    stop_events = [ev for ev in events if ev[0] == 'stop']
    names = [ev[0] for ev in events]
    order_ok = len(names) >= 2 and names.index('start') < len(names) - 1 - names[::-1].index('stop')
    return (
        not gc_cb_errors
        and len(stop_events) >= 1
        and all(ev[4] is True for ev in events)
        and all(type(ev[2]) is int and type(ev[3]) is int for ev in events)
        and all(ev[2] >= 0 and ev[3] >= 0 for ev in stop_events)
        and order_ok
    )


def check_manual_collect_works_while_disabled_on_cycles():
    marks = []

    class Node:
        def __init__(self, tag):
            self.tag = tag
            self.other = None

        def __del__(self):
            marks.append(self.tag)

    def make_cycle():
        a = Node('a')
        b = Node('b')
        a.other = b
        b.other = a

    gc.disable()
    make_cycle()
    before_del = len(marks)
    n = gc.collect(0)
    return (
        before_del == 0
        and len(marks) > before_del
        and type(n) is int
        and n >= 0
        and gc.isenabled() is False
    )


def check_get_stats_structure_and_nonnegative_counters():
    s0 = gc.get_stats()
    shape0 = (
        isinstance(s0, list)
        and len(s0) == 3
        and all(
            isinstance(d, dict)
            and 'collected' in d
            and 'uncollectable' in d
            and 'collections' in d
            and all(type(d[k]) is int for k in ('collected', 'uncollectable', 'collections'))
            and d['collected'] >= 0
            and d['uncollectable'] >= 0
            for d in s0
        )
    )
    gc.collect(2)
    s1 = gc.get_stats()
    nondec = all(s1[i]['collections'] >= s0[i]['collections'] for i in range(3))
    return shape0 and isinstance(s1, list) and len(s1) == 3 and nondec


def check_cleanup_after_finally():
    cbs_clean = all(cb not in gc.callbacks for cb in tracked_cbs)
    return (
        cbs_clean
        and gc.callbacks == orig_cbs
        and gc.get_threshold() == orig_th
        and gc.isenabled() == orig_en
        and not gc_cb_errors
    )


checks_one_to_nine = [
    ('gc_api_initial_state_and_tuple_types', check_initial_api_and_types),
    ('enable_disable_switch_preserves_threshold_tuple', check_enable_disable_switch_and_threshold_independence),
    ('threshold_zero_pauses_auto_cycles_not_isenabled', check_threshold_zero_pauses_auto_cycles_only),
    ('collect_return_values_are_nonnegative_ints', check_collect_returns_nonnegative_int),
    ('invalid_generation_args_raise_expected_errors', check_invalid_generation_arguments),
    ('callbacks_list_mutable_and_collect0_phases', check_callbacks_mutable_list_and_collect0_phases),
    ('callback_info_keys_superset_and_int_values', check_callback_info_dict_keys_and_value_types),
    ('manual_collect_frees_cycles_while_auto_disabled', check_manual_collect_works_while_disabled_on_cycles),
    ('get_stats_three_generation_dict_structure', check_get_stats_structure_and_nonnegative_counters),
]

values_one_to_nine = []
try:
    for _, fn in checks_one_to_nine:
        values_one_to_nine.append(run_check(fn))
finally:
    for cb in tracked_cbs:
        detach(cb)
    gc.set_threshold(*orig_th)
    if orig_en:
        gc.enable()
    else:
        gc.disable()
    if gc.get_threshold() != orig_th:
        gc.set_threshold(*orig_th)
    try:
        gc.collect(2)
    except Exception:
        pass

names = [name for name, _ in checks_one_to_nine] + ['gc_state_fully_restored_after_finally']
values = values_one_to_nine + [run_check(check_cleanup_after_finally)]
if len(values) != 10 or not all(v is True for v in values):
    for n, v in zip(names, values):
        print(f'{n}={v}')
    sys.exit(1)
for n in names:
    print(f'{n}=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
gc_api_initial_state_and_tuple_types=true
enable_disable_switch_preserves_threshold_tuple=true
threshold_zero_pauses_auto_cycles_not_isenabled=true
collect_return_values_are_nonnegative_ints=true
invalid_generation_args_raise_expected_errors=true
callbacks_list_mutable_and_collect0_phases=true
callback_info_keys_superset_and_int_values=true
manual_collect_frees_cycles_while_auto_disabled=true
get_stats_three_generation_dict_structure=true
gc_state_fully_restored_after_finally=true
```

![Python gc 回调与分代阈值实测：开关语义、代数参数与恢复纪律 终端实测输出截图](/images/python-gc-callbacks-threshold-generations-output.png)

前两行先确认基础接口、初始快照与开关/阈值相互独立。`gc_api_initial_state_and_tuple_types=true` 验证 `collect`、`get_count`、`get_threshold`、`set_threshold`、`get_stats`、`isenabled`、`enable`、`disable` 均可调用，初始 `isenabled()` 为布尔 True，且 `get_count()` 与 `get_threshold()` 都是长度为 3 的元组、元素全是 `type(x) is int` 的非负整数、初始阈值首位大于零并与进入脚本时保存的快照一致——注意脚本刻意没写死 2000 这个值，而是用 `orig_th` 做比较，因此即使运行环境调整过默认阈值也照样稳。`enable_disable_switch_preserves_threshold_tuple=true` 先把第 0 代阈值改成一个自定义整数再调 `disable`：实测 `isenabled()` 变为 False 而 `get_threshold()` 三元组原样保留该自定义值，随后 `enable` 把开关恢复 True 且阈值仍未被重置。这纠正了「`gc.disable` 会把第 0 代阈值清零、所以它和阈值零是一回事」的想当然——标志位与阈值元组是分开存储的两份状态。

第三行揭示阈值置零与开关标志分离的现象。`threshold_zero_pauses_auto_cycles_not_isenabled=true` 在启用状态下把阈值设为 `(0, 0, 0)`，随后局部构造函数生成 300 对互相引用对方属性的实例（每对实例带一个只往局部列表追加标记的 `__del__`），结果 `gc.get_threshold()` 确实等于 `(0, 0, 0)`、`gc.isenabled()` 仍为 True、`get_count()` 首位大于零，但 `__del__` 标记数在自动阶段一直是零——说明第 0 代阈值为零时阈值驱动的自动收集被暂停，引用计数又因环的存在无法释放对象；紧接着把阈值恢复为 `orig_th` 并执行一次全代 `gc.collect(2)`，标记数立刻从零变为正数。理解这一点对读文档里「threshold 设为 0 会关闭收集」的描述很有用：它指的是按阈值自动触发收集的机制停摆，不代表 `isenabled()` 变 False，更不代表手动 `collect` 失效。

第四、第五行核对 `collect` 返回值与参数合法性边界。`collect_return_values_are_nonnegative_ints=true` 在禁用自动开关的状态下依次调用 `gc.collect(0)`、`gc.collect(1)`、`gc.collect(2)` 以及无参 `gc.collect()`，确认四个返回值全都是严格 `int` 类型且非负，同时手动收集结束后 `isenabled()` 依然是 False——手动收集不会顺手替你把自动收集器重新打开。`invalid_generation_args_raise_expected_errors=true` 则给出本机最容易和旧经验冲突的实测结果：显式传入 `-1`、`-2`、`3`、`5` 全部抛 `ValueError` 且异常消息含 `invalid generation`！也就是说 `-1` 并不是 Python 3.13.10 里 `gc.collect` 的合法「全代默认值」参数，要全代收集必须写无参 `gc.collect()`（默认收到第 2 代，进阶脚本会用回调字段专门证实）或直接传 `2`；另外传字符串 `'0'` 和浮点 `2.0` 都抛 `TypeError`。把这些错误放在脚本内部 `except` 里捕获并判断类型与消息子串，主进程 stderr 依然保持零字节。

第六到第九行展开 `gc.callbacks` 协议与 `get_stats` 结构，最后一行验证现场恢复。`callbacks_list_mutable_and_collect0_phases=true` 确认 `gc.callbacks` 支持 `append` 后长度恰好加一且成员判断能找到回调，在禁用自动 GC 下执行 `gc.collect(0)` 时预建列表收到不少于两条记录，相位全部属于 `start`/`stop` 且两者都出现，所有记录的 `generation` 字段都等于零，移除回调后列表长度回到添加前。`callback_info_keys_superset_and_int_values=true` 进一步检查回调收到的 `info` 是字典、同时含有 `collected`、`uncollectable`、`generation` 三个键（用布尔标记记录超集关系，不断言字典恰好只有三键），数值项全是 `int`，停止相位记录的值非负，并且第一个 `start` 出现在最后一个 `stop` 之前。`manual_collect_frees_cycles_while_auto_disabled=true` 用互相引用且带 `__del__` 的局部对象对证明：手动收集前标记数为零（纯引用计数清不掉环），在 `gc.disable()` 状态下调用一次 `gc.collect(0)` 后标记数增加且 `isenabled()` 仍为 False，且全过程没有触发任何回调异常。`get_stats_three_generation_dict_structure=true` 确认 `get_stats()` 返回长度 3 的 `list`、每项 `dict` 都含 `collected`、`uncollectable` 以及本机实测同在的 `collections` 键且值为非负或整型计数，手动 `collect(2)` 前后三代的 `collections` 计数均单调不减。最后 `gc_state_fully_restored_after_finally=true` 在外层 `finally` 执行完毕后检查：所有本次挂载过的回调都不在 `gc.callbacks` 中、`gc.callbacks` 与初始快照列表完全相等、`get_threshold()` 等于原阈值元组、`isenabled()` 等于初始布尔状态，并且回调异常记录列表为空。

## 常见报错与排查对照

`gc` 相关脚本出问题时常表现为三类现象：状态没恢复导致后续测试诡异变慢或变多、参数用错代数直接抛错、以及把回调当普通业务函数写导致 stderr 出现无法捕获的异常输出。下面按实测结论给出对照排查方法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 调用 gc.collect(-1) 抛 ValueError | Python 3.13.10 不接受显式负一代数参数，无参才是默认全代收集 | 改成无参 `gc.collect()` 或显式 `gc.collect(2)`，不要用 -1 表示默认 |
| 循环对象在阈值设 0 后未被自动清理 | 首位阈值为零暂停了阈值驱动的自动收集，但引用计数无法拆环 | 恢复原始阈值后手动 `gc.collect()`，并确认现场在 `finally` 中还原 |
| isenabled 为 True 就以为自动阈值收集在跑 | 阈值首位设为零时 `isenabled()` 仍返回 True，两者状态不同步 | 同时检查 `get_threshold()` 首位数值，不要只看开关布尔值 |
| gc.set_threshold 传四个值抛 TypeError | 该函数只接受一到三个位置参数，没有第四个代数的槽位 | 最多传三个整数；需要改单代时其余位从 `get_threshold()` 取值传入 |
| 回调里抛异常后 stderr 出现 Exception ignored | GC 回调由回收器内部调用，异常无法向普通业务调用方抛出 | 回调体用 try/except 包裹，只做轻量元组 append，禁止 print 与 collect |
| 断言回调恰好触发两次导致偶发失败 | 收集过程中其他活动或内联分配可能带来额外收集轮次 | 改断言次数不少于二、相位属于 start 与 stop 且 generation 符合预期 |
| 断言 info 字典恰好只有三个键失败 | 解释器版本可能在 info 中附带额外统计字段，协议应按超集读取 | 用必需三键子集判断与 int 类型判断，不断言键集合严格相等 |
| 测试跑完后续用例 GC 行为异常 | 自定义回调未移除、阈值或 disable 状态留在全局解释器里 | 开头快照原状态并在 finally 恢复；结束断言 callbacks 等于初始列表 |

## 回调代数映射、同步重入边界与参数协议进阶

进阶脚本在严格恢复现场的前提下进一步验证：手动指定代数 0、1、2 与无参默认收集在回调 `generation` 字段上的映射；回调的同步调用位置与多回调独立移除语义；`get_count` 在禁用自动 GC 时的增长和手动第 0 代收集后的回落；`set_threshold` 的单参数与四参数边界；阈值全零时手动收集回调依然触发；以及布尔代数参数与独立元组快照行为。

```python
import gc
import sys

orig_en = gc.isenabled()
orig_th = gc.get_threshold()
orig_cbs = list(gc.callbacks)
tracked_cbs = []
gc_cb_errors = []


def run_check(fn):
    try:
        return fn() is True
    except Exception:
        return False


def attach(cb):
    gc.callbacks.append(cb)
    tracked_cbs.append(cb)


def detach(cb):
    while cb in gc.callbacks:
        gc.callbacks.remove(cb)


def make_recorder(events):
    def cb(phase, info):
        try:
            keys_ok = (
                isinstance(info, dict)
                and 'collected' in info
                and 'uncollectable' in info
                and 'generation' in info
            )
            events.append((
                phase,
                info.get('generation'),
                info.get('collected'),
                info.get('uncollectable'),
                keys_ok,
            ))
        except Exception:
            gc_cb_errors.append(1)
    return cb


def phases_subset(events):
    return all(ev[0] == 'start' or ev[0] == 'stop' for ev in events)


def check_callback_generation_matches_requested_gen():
    results = []
    cb = make_recorder([])
    try:
        gc.disable()
        for gen in (0, 1, 2):
            events = []
            cb_local = make_recorder(events)
            attach(cb_local)
            try:
                gc.collect(gen)
            finally:
                detach(cb_local)
            results.append(
                len(events) >= 2
                and phases_subset(events)
                and all(ev[1] == gen and ev[4] is True for ev in events)
            )
        cb_ok = cb is not None
        return all(results) and cb_ok and not gc_cb_errors
    finally:
        detach(cb)


def check_default_collect_without_arg_reports_generation_2():
    events = []
    cb = make_recorder(events)
    try:
        attach(cb)
        gc.disable()
        ret = gc.collect()
    finally:
        detach(cb)
    return (
        type(ret) is int
        and ret >= 0
        and len(events) >= 2
        and phases_subset(events)
        and all(ev[1] == 2 for ev in events)
        and not gc_cb_errors
    )


def check_removing_one_callback_leaves_others_active():
    events_a = []
    events_b = []
    cb_a = make_recorder(events_a)
    cb_b = make_recorder(events_b)
    try:
        attach(cb_a)
        attach(cb_b)
        gc.disable()
        gc.collect(0)
        both_called = len(events_a) >= 2 and len(events_b) >= 2
        detach(cb_a)
        count_a_after_detach = len(events_a)
        events_b.clear()
        gc.collect(0)
        a_stopped = len(events_a) == count_a_after_detach and cb_a not in gc.callbacks
        b_active = len(events_b) >= 2 and cb_b in gc.callbacks
        return both_called and a_stopped and b_active and not gc_cb_errors
    finally:
        detach(cb_a)
        detach(cb_b)


def check_callbacks_run_synchronously_inside_collect():
    order = []

    def sync_cb(phase, info):
        try:
            order.append(('cb', phase, info.get('generation')))
        except Exception:
            gc_cb_errors.append(1)

    try:
        attach(sync_cb)
        gc.disable()
        order.append(('main', 'before'))
        gc.collect(0)
        order.append(('main', 'after'))
    finally:
        detach(sync_cb)
    middle = order[1:-1]
    return (
        len(order) >= 4
        and order[0] == ('main', 'before')
        and order[-1] == ('main', 'after')
        and all(len(ev) == 3 and ev[0] == 'cb' and (ev[1] == 'start' or ev[1] == 'stop') for ev in middle)
        and not gc_cb_errors
    )


def check_get_count_growth_and_collect0_drop_while_disabled():
    def measure():
        gc.disable()
        c0 = gc.get_count()
        holder = [[i] for i in range(100)]
        c1 = gc.get_count()
        gc.collect(0)
        c2 = gc.get_count()
        holder.clear()
        del holder
        gc.collect(0)
        shape = all(isinstance(c, tuple) and len(c) == 3 and all(type(x) is int and x >= 0 for x in c) for c in (c0, c1, c2))
        return shape and c1[0] > c0[0] and c2[0] <= c1[0]

    return measure()


def check_set_threshold_variants_and_type_error_on_four_args():
    gc.enable()
    cur = gc.get_threshold()
    gc.set_threshold(cur[0] + 11, cur[1], cur[2])
    step1 = gc.get_threshold() == (cur[0] + 11, cur[1], cur[2])
    gc.set_threshold(0, cur[1], cur[2])
    step2 = gc.get_threshold() == (0, cur[1], cur[2]) and gc.isenabled() is True
    gc.set_threshold(432)
    step3 = gc.get_threshold() == (432, cur[1], cur[2])
    four_args_type_error = False
    try:
        gc.set_threshold(1, 2, 3, 4)
    except TypeError as exc:
        four_args_type_error = '1 to 3 arguments' in str(exc)
    gc.set_threshold(*orig_th)
    return step1 and step2 and step3 and four_args_type_error


def check_threshold_zero_still_allows_manual_collect_callbacks():
    events = []
    cb = make_recorder(events)
    try:
        attach(cb)
        gc.enable()
        gc.set_threshold(0, 0, 0)
        before_en = gc.isenabled()
        gc.collect(0)
        th_during = gc.get_threshold()
    finally:
        detach(cb)
        gc.set_threshold(*orig_th)
        if orig_en:
            gc.enable()
        else:
            gc.disable()
    return (
        before_en is True
        and th_during == (0, 0, 0)
        and len(events) >= 2
        and phases_subset(events)
        and all(ev[1] == 0 for ev in events)
        and not gc_cb_errors
    )


def check_bool_generation_args_follow_int_index_protocol():
    ev_true = []
    ev_false = []
    cb_true = make_recorder(ev_true)
    cb_false = make_recorder(ev_false)
    try:
        gc.disable()
        attach(cb_true)
        r1 = gc.collect(True)
        detach(cb_true)
        attach(cb_false)
        r0 = gc.collect(False)
    finally:
        detach(cb_true)
        detach(cb_false)
    float_err = False
    try:
        gc.collect(2.0)
    except TypeError:
        float_err = True
    gen_true_ok = len(ev_true) >= 2 and all(ev[1] == 1 for ev in ev_true)
    gen_false_ok = len(ev_false) >= 2 and all(ev[1] == 0 for ev in ev_false)
    return (
        type(r1) is int
        and type(r0) is int
        and float_err
        and gen_true_ok
        and gen_false_ok
        and not gc_cb_errors
    )


def check_get_threshold_returns_independent_tuple_snapshot():
    t1 = gc.get_threshold()
    new0 = t1[0] + 37
    gc.set_threshold(new0, t1[1], t1[2])
    t2 = gc.get_threshold()
    c1 = gc.get_count()
    c1_copy = tuple(c1)
    gc.collect(0)
    c1_after = c1 == c1_copy
    ok = (
        isinstance(t1, tuple)
        and isinstance(t2, tuple)
        and t2 == (new0, t1[1], t1[2])
        and t1 != t2
        and isinstance(c1, tuple)
        and c1_after
        and gc.get_threshold() == t2
    )
    gc.set_threshold(*orig_th)
    return ok


def check_final_state_matches_initial_snapshot():
    return (
        not gc_cb_errors
        and all(cb not in gc.callbacks for cb in tracked_cbs)
        and gc.callbacks == orig_cbs
        and gc.get_threshold() == orig_th
        and gc.isenabled() == orig_en
    )


checks_one_to_nine = [
    ('callback_generation_matches_requested_gen_0_1_2', check_callback_generation_matches_requested_gen),
    ('default_collect_reports_generation_2_in_callbacks', check_default_collect_without_arg_reports_generation_2),
    ('callback_removal_stops_only_target_callback', check_removing_one_callback_leaves_others_active),
    ('callbacks_execute_synchronously_inside_collect', check_callbacks_run_synchronously_inside_collect),
    ('get_count_tracks_allocation_and_collect0_drop', check_get_count_growth_and_collect0_drop_while_disabled),
    ('set_threshold_args_and_four_arg_type_error', check_set_threshold_variants_and_type_error_on_four_args),
    ('threshold_zero_manual_collect_still_fires_callbacks', check_threshold_zero_still_allows_manual_collect_callbacks),
    ('bool_generation_accepted_via_index_protocol', check_bool_generation_args_follow_int_index_protocol),
    ('get_threshold_returns_independent_tuple_snapshot', check_get_threshold_returns_independent_tuple_snapshot),
]

values_one_to_nine = []
try:
    for _, fn in checks_one_to_nine:
        values_one_to_nine.append(run_check(fn))
finally:
    for cb in tracked_cbs:
        detach(cb)
    gc.set_threshold(*orig_th)
    if orig_en:
        gc.enable()
    else:
        gc.disable()
    if gc.get_threshold() != orig_th:
        gc.set_threshold(*orig_th)
    try:
        gc.collect(2)
    except Exception:
        pass

names = [name for name, _ in checks_one_to_nine] + ['final_gc_callbacks_threshold_enabled_restored']
values = values_one_to_nine + [run_check(check_final_state_matches_initial_snapshot)]
if len(values) != 10 or not all(v is True for v in values):
    for n, v in zip(names, values):
        print(f'{n}={v}')
    sys.exit(1)
for n in names:
    print(f'{n}=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
callback_generation_matches_requested_gen_0_1_2=true
default_collect_reports_generation_2_in_callbacks=true
callback_removal_stops_only_target_callback=true
callbacks_execute_synchronously_inside_collect=true
get_count_tracks_allocation_and_collect0_drop=true
set_threshold_args_and_four_arg_type_error=true
threshold_zero_manual_collect_still_fires_callbacks=true
bool_generation_accepted_via_index_protocol=true
get_threshold_returns_independent_tuple_snapshot=true
final_gc_callbacks_threshold_enabled_restored=true
```

前两行把「收集哪一代」与「回调里报的哪一代」对应关系钉死。`callback_generation_matches_requested_gen_0_1_2=true` 在禁用自动收集的环境下分别对 `gen` 取 `0`、`1`、`2` 调用 `gc.collect(gen)`，每次都挂载一个独立记录器并在结束后移除：三次都收到不少于两条相位合法的记录，且每条记录的 `info[generation]` 都精确等于本次传入的 `gen`，三个必需键也都齐全。`default_collect_reports_generation_2_in_callbacks=true` 检查不传参数调用 `gc.collect()` 的情况：返回值是非负 `int`，回调事件不少于两条，而且所有事件的 `generation` 字段全部是 `2`。这两条放在一起就给出一条可直接写进代码规范的结论：虽然收集第 2 代在实现上涵盖更低分代的候选对象，回调的 `generation` 字段报告的是本次请求的目标代——无参默认对应第 2 代，显式传几代就报几代；结合基础脚本里 `-1` 抛 `ValueError` 的实测，想触发默认全代收集就写 `gc.collect()`，不要画蛇添足传 `-1`。

第三、第四行验证回调列表的独立管理与调用时机。`callback_removal_stops_only_target_callback=true` 同时挂载记录器 A 和记录器 B，第一次手动 `collect(0)` 确认两者都被调用；随后只移除 A 并再次手动收集，A 的事件计数严格停在移除前的数值不再增长，B 的事件列表清空后又收到不少于两条新记录且 B 仍在 `gc.callbacks` 里。这说明 `gc.callbacks` 的行为就是普通的 Python 可变列表迭代通知，移除一个元素不会影响其他元素，也不会触发全局重置。`callbacks_execute_synchronously_inside_collect=true` 用一个轻量回调把 `phase` 与代数元组推进和主流程共享的顺序列表，主流程在调用前后分别压入 `main before` 与 `main after` 标记：结果列表首尾正是这两个主流程标记，中间夹着不少于两条来自回调的三元组记录。这证明回调是在 `gc.collect()` 调用栈内部同步执行的，不是丢到后台线程或稍后事件循环里异步触发——因此主线程在 `collect` 返回时，回调记录已经全部落盘到列表里了。

第五、第六行核对计数变化与阈值函数签名边界。`get_count_tracks_allocation_and_collect0_drop=true` 在禁用自动 GC 的局部函数里先读 `c0`，再创建 100 个内层套列表的容器结构让回收器跟踪，再读 `c1` 并立即执行 `gc.collect(0)` 读 `c2`：三次读取都是长度为 3 的非负整数元组，且 `c1` 首位严格大于 `c0` 首位、`c2` 首位小于等于 `c1` 首位；随后函数清空列表引用并再收一次第 0 代把测试对象清干净。整个过程因为自动 GC 被禁用，中间不会被意外的自动收集插入而干扰计数对比，所以增长与回落关系非常稳定。`set_threshold_args_and_four_arg_type_error=true` 先确保自动开关启用，再逐步验证：传三个参数能精确改掉首位且保留后两位；把首位设为 `0` 后 `get_threshold()` 变成首位 0 的对应元组且此时 `isenabled()` 仍为 True；接着只传一个参数 `432` 时，第 1、2 代阈值保持传入前的数值不变，只有首位变成 432；最后传四个参数 `1, 2, 3, 4` 会抛 `TypeError` 且消息包含需要一到三个参数的说明。这补全了单参数局部调阈值与完整恢复三元组两种常见写法。

最后四行覆盖阈值全零下的手动通道、布尔入参协议与快照不可变性，并以恢复检查收尾。`threshold_zero_manual_collect_still_fires_callbacks=true` 在自动开关启用的状态下把阈值设为 `(0, 0, 0)`，挂载回调后手动调用 `gc.collect(0)`：实测 `isenabled()` 事先为 True，手动收集期间阈值读回 `(0, 0, 0)`，回调照样收到不少于两条事件且 `generation` 全为 0；清理阶段移除回调并恢复阈值与初始开关。它和基础脚本阈值置零暂停自动循环回收的检查互为正反两面：阈值置零挡住的是自动调度，完全挡不住显式手动调用。`bool_generation_accepted_via_index_protocol=true` 测了一个 Python C API 细节：`bool` 是 `int` 的子类，按 `__index__` 整数协议被参数解析接受——`gc.collect(True)` 正常返回 `int` 且回调代数全为 `1`，`gc.collect(False)` 返回 `int` 且回调代数全为 `0`，而传浮点 `2.0` 抛 `TypeError`。业务代码里别故意传布尔当代数，但写参数校验包装层时要意识到 Python 的整数协议会把布尔放行。`get_threshold_returns_independent_tuple_snapshot=true` 先取元组 `t1` 再把首位加固定偏移写入阈值，旧变量 `t1` 的值保持不变而新的 `get_threshold()` 与 `t1` 不相等；`get_count()` 同理返回元组快照，后续 `collect` 不会改变已拿到的元组内容。最后 `final_gc_callbacks_threshold_enabled_restored=true` 在外层 `finally` 后确认回调异常列表为空、所有跟踪过的回调都已不在列表里、`gc.callbacks` 等于初始列表快照、阈值与自动开关均与进入时完全一致。

## 注意事项与适用边界

- `gc.collect` 返回的整数代表本次回收的对象数量，但进程内其他不可达对象可能同批被清掉，数值随运行环境波动；测试只应断言它是非负整数或用它判断大于零，不要把具体回收个数写死。
- `gc.disable()` 只关闭自动阈值调度，不会清掉循环垃圾也不会关闭手动 `collect`。如果线上服务为了压延迟长期禁用自动 GC，必须有外部周期任务显式调用 `gc.collect`，否则循环引用对象会持续堆积。
- 回调里执行复杂分配、格式化字符串或再次调用 `gc.collect` 容易引入额外 GC 轮次甚至重入风险，极端情况下会把未捕获异常打印到 stderr；最安全的写法是闭包捕获预建列表并只 append 基本类型小元组。
- `gc.get_stats()` 的计数器是解释器进程启动以来的累计统计，多测试用例共享一个进程时不能假设从某个固定数字起步；需要隔离累计差值时先记录基线再做差，或在新起子进程里跑统计实验。

