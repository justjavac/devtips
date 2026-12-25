---
title: Python timeit 实测：循环次数精确执行、setup 频次、自动 GC 关闭恢复与 autorange 1-2-5 步进
slug: python-timeit-autorange-gc-setup
summary: 实测 timeit 调用次数、setup 频次、GC 关闭与 autorange。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-03'
publishedAt: '2026-11-03'
tags:
- python
- timeit
- benchmark
- performance
- gc
---

写 Python 基准测试对比两段代码快慢时，很多人习惯用 `t0 = time.time(); ...; print(time.time() - t0)` 手动掐表。这种写法很容易被垃圾回收（GC）停顿、第一次运行的一次性初始化开销、系统调度和缓存预热干扰。标准库 `timeit` 是专门解决这些干扰的微基准工具，但它内部「循环体到底执行几次」「`setup` 执行几次」「GC 什么时候被关掉、测完有没有恢复」「`autorange()` 返回什么」都有精确规则。本篇在 Windows 上的 Python 3.13.10 中通过精确计数器而非不稳定的耗时比较，把这些机制全部实测钉死。

实测核心结论：

- **`timeit(number=N)` 严格只执行 `N` 次被测语句，返回一个非负 `float` 秒数；`number=0` 一次都不执行也正常返回浮点耗时**：本机用计数器函数 `tick()` 放进独立 `globals` 字典测试，`t.timeit(number=37)` 返回后计数器精确等于 **`37`**（返回类型为 `float` 且 `>= 0`）；紧接着调 `t.timeit(number=0)` 计数器保持 `0` 不变，返回 `float` 秒数（循环本身开销导致非负浮点）。所以**耗时数字是浮点秒数，执行次数完全由你传的 `number` 决定，不会偷偷四舍五入或多跑一次**。

- **`repeat(repeat=R, number=N)` 返回长度为 `R` 的 `float` 列表，被测语句总共执行 `R × N` 次**：本机 `t_tick.repeat(repeat=4, number=11)` 返回精确长度 `4` 的 `list`，4 个元素全部是 `float` 且 `>= 0`，计数器累计增加精确 **`44`**（`4 × 11`）次！模块级函数 `timeit.repeat(stmt=..., setup=..., repeat=3, number=2)` 同样返回长度为 `3` 的浮点列表，`timeit.timeit(...)` 模块函数返回单个浮点秒数。分析结果时通用经验是取 **`min(results)`（最小值）** 代表代码本身的最佳无干扰耗时，而不是平均值——因为系统中断只会让耗时就高不就低（本机验证 `min(rs)` 确实是列表最小元素，`sorted(rs)[0] == min(rs)`；具体取值取决于运行环境开销不在脚本里写死排序顺序）。

- **`setup` 在每次 `timeit()` 调用里只执行一次，在 `repeat()` 中按 `repeat` 轮数各执行一次（不是跟着循环体跑 `N` 次）**：本机计数验证 `setup='s_count[0] += 1'` 配 `stmt='m_count[0] += 1'`：调一次 `.timeit(number=5)` 后 `s_count` 精确为 `[1]`（setup 跑了 1 次）、`m_count` 精确为 `[5]`（stmt 跑了 5 次）；调 `.repeat(repeat=3, number=4)` 后 `s_count` 精确为 `[3]`（3 轮各跑一次 setup）、`m_count` 精确为 `[12]`（`3 × 4 = 12`）！另外若 `setup` 本身抛异常（如 `ValueError('setup-boom')`），异常直接向上传播且**被测语句一次都不会执行**（本机精确捕获 `'ValueError:setup-boom'` 且语句计数列表为空 `[]`）。

- **`timeit` 和 `timeit.repeat` 默认会在计时期间关闭循环 GC（垃圾回收），测完自动恢复原状态**：本机在 `stmt` 里记录 `gc.isenabled()` 返回值，实测 `number=3` 的三次执行中 `gc.isenabled()` 全部是 **`False`**（`[False, False, False]`），而 `timeit()` 返回后检查主程序 `gc.isenabled()` 已恢复为 **`True`**！`repeat` 中记录的 `2 × 2 = 4` 次也全部是 `False`（`[False, False, False, False]`），结束后同样恢复为 `True`。这一点在解释「为什么 timeit 比手动掐表稳定」时非常关键：它把循环中途随机触发分代 GC 回收扫堆的抖动排除了。但要注意如果你的被测代码本身依赖 GC 及时回收内存（比如大量循环引用临时对象），`timeit` 期间 GC 关闭可能让内存短暂上涨——测内存分配型代码时要有这个意识。

- **`autorange()` 返回值是二元组 `(number, time_taken)`（不是单个整数），步进序列是 `1, 2, 5, 10, 20, 50...` 而不是纯 10 的幂**：很多教程写 `n = t.autorange()` 把返回值直接当整数，其实本机解包 `n_auto, t_auto = t.autorange()` 两个都拿到：第一个 `type(n_auto)` 精确是 `int`，第二个 `isinstance(t_auto, float)` 为 `True` 且 **`t_auto >= 0.2`**（源码逻辑是不断尝试 `i` 从 1 起乘 10，内层 `j` 依次取 `1, 2, 5`，直到某次 `timeit(number)` 耗时 `>= 0.2` 秒立即返回 `(number, time_taken)`，因此返回的 `number` 去掉末尾所有 `0` 后必然属于 `{1, 2, 5}`——本机用整数循环取模验证成立！本机单次探针返回如 `(20000000, 0.321...)` 就是 `2×10^7` 而非 10 的幂）。所以最稳的自动定循环次数用法是 `number, seconds = timer.autorange()` 再用 `number` 跑正式 `timeit(number=number)`。

- **`autorange(callback=cb)` 每轮试跑后回调 `callback(number, time_taken)`，函数本身依然返回 `(number, time_taken)` 元组**：本机传入回调把 `(n, sec)` 追加到列表后，`autorange` 返回值依然精确是长度 `2` 的 `tuple`，列表非空、最后一项回调记录的两个值与 `autorange` 返回元组的两个元素**完全相等**（`cb_trials[-1][0] == ret_cb[0]` 且 `cb_trials[-1][1] == ret_cb[1]`），且每次回调的 `n` 都是 `int`、`sec` 都是 `float`。利用这个回调可以实时打印每次倍增试跑耗时曲线做诊断。

- **自定义 `globals` 字典会被自动注入 `__builtins__`（`sorted` 等内建函数直接可用），其中可变的列表对象会被原地修改而不污染模块全局命名空间**：本机传 `globals={'val': 10, 'captured_vals': []}` 执行 `'captured_vals.append(val * 2)'` 三次后，字典里 `captured_vals` 变为 `[20, 20, 20]`，而脚本模块自身 `globals()` 中不存在 `'captured_vals'` 键！另一个测试 `globals={'acc': [], 'vals': [3, 1, 2]}` 里直接调 `sorted(vals)[0]` 运行 2 次，结果 `acc == [1, 1]`——不用手动往 `globals` 里塞 `sorted` 或 `__builtins__`。`timeit` 默认 `globals=None` 时用的是 `timeit` 自己模块的命名空间，若被测语句引用你自己的变量/函数必须显式传 `globals=`。此外 `timeit.Timer` 的 `stmt` 参数在本机 Python 3.13 中**除了字符串还直接接受可调用对象（callable）**：传函数 `stmt_callable` 给 `timeit.Timer(stmt_callable).timeit(number=6)` 精确调用该函数 `6` 次并返回浮点耗时（而字符串语句异常传播测试：`sometimes_fail` 在第 `3` 次调用抛 `RuntimeError` 时，`number=100` 的计时循环立即在第 3 次中断，异常原样向上抛、计数器停在 `3`）。

## 操作与核心参数

下面这份脚本演示用「固定计数断言 + 多次取样取最小值」的正确姿势做微基准测试（不对易受机器负载波动的绝对耗时大小做强断言），并使用 `autorange` 自动估算合理循环次数：

```python
import gc
import timeit


def bench_sum_comprehension(n_items):
    return sum(x * x for x in range(n_items))


def bench_sum_loop(n_items):
    total = 0
    for x in range(n_items):
        total += x * x
    return total


def main():
    workload_size = 500
    # Verify correctness first: never benchmark two different results.
    assert bench_sum_comprehension(workload_size) == bench_sum_loop(workload_size)

    bench_globals = {
        "bench_sum_comprehension": bench_sum_comprehension,
        "bench_sum_loop": bench_sum_loop,
        "workload_size": workload_size,
    }
    t1 = timeit.Timer("bench_sum_comprehension(workload_size)", globals=bench_globals)
    t2 = timeit.Timer("bench_sum_loop(workload_size)", globals=bench_globals)

    # Use exact-count probe with a counting wrapper to prove loop counts.
    calls = {"a": 0, "b": 0}
    def wrap_a():
        calls["a"] += 1
        return bench_sum_comprehension(workload_size)
    def wrap_b():
        calls["b"] += 1
        return bench_sum_loop(workload_size)

    timeit.Timer(wrap_a, globals={"wrap_a": wrap_a}).timeit(number=13)
    timeit.Timer(wrap_b, globals={"wrap_b": wrap_b}).timeit(number=17)
    assert calls["a"] == 13 and calls["b"] == 17, calls
    assert gc.isenabled() is True

    samples1 = t1.repeat(repeat=5, number=200)
    samples2 = t2.repeat(repeat=5, number=200)
    assert len(samples1) == 5 and len(samples2) == 5
    best1, best2 = min(samples1), min(samples2)
    assert best1 >= 0.0 and best2 >= 0.0
    assert all(x >= 0.0 for x in samples1 + samples2)

    n_auto, t_spent = timeit.Timer("pass").autorange()
    m = n_auto
    while m % 10 == 0:
        m //= 10
    assert type(n_auto) is int and m in (1, 2, 5) and t_spent >= 0.2

    print(f"benchmark mechanism verified: best_comp={best1:.6f}s best_loop={best2:.6f}s auto_n={n_auto}")


main()
```

| 本机实测精确行为 | 执行语义与内部机制 | 本机实测精确行为 |
|---|---|---|
| `Timer.timeit(number=N)` 与 `timeit.timeit(...)` | 执行 setup 一次后循环执行 stmt 恰好 N 次，返回浮点秒数 | `number=37` 计数器精确增加 `37`，`number=0` 执行 0 次并返回非负 `float` |
| `Timer.repeat(repeat=R, number=N)` | 跑 `R` 轮，每轮先跑 setup 再循环 stmt N 次，返回 R 个浮点的列表 | `repeat=4, number=11` 返回长度 4 的浮点列表且累计调用精确 `44` 次；setup 执行 `3` 次（repeat=3 时） |
| 计时期间的 GC 状态 | 计时循环内部临时关闭循环 GC（`gc.disable`），结束后恢复原状态 | stmt 内 `gc.isenabled()` 记录为 `[False, False, False]` 或 4 个 False，结束后外部 `gc.isenabled()` 恢复为 `True` |
| `Timer.autorange(callback=None)` | 按 `1, 2, 5, 10, 20, 50...` 倍增试跑直到耗时 `>= 0.2` 秒，返回 `(number, time_taken)` | 返回 `(int, float)` 元组，`time_taken >= 0.2`，`number` 去尾零后属于 `{1, 2, 5}`；传 callback 仍返回该元组且末次回调参数与返回值相等 |
| `globals` 参数与 `stmt` 可调用对象 | 字符串 stmt 在指定 globals 中执行并自动获得内建函数；Python 3.13 也接受直接传 callable 作为 stmt | `globals` 字典列表原地变更且不写主模块 globals，`sorted` 直接用；传函数作 stmt 精确调用 N 次 |
| setup / stmt 异常传播 | setup 抛错则不跑 stmt；stmt 第 k 次抛错立即中断计时并向上抛原异常 | setup 抛 `ValueError` 时 stmt 计数为 `[]`；stmt 第 3 次抛 `RuntimeError` 时调用计数停在 `3` |

## 实战场景：写可靠的库性能对比与 CI 性能回归测试，避免常见假结论

做算法或库函数性能对比（例如「正则解析 vs 字符串切分」「JSON 解析库 A vs 库 B」）时，最常见的假结论是**拿单次运行结果比大小**，或者**把耗时最长的离群值也算进平均值**导致结论反转。正确工程流程分四步：第一，**先断言两个被测函数输出结果完全一致**（正确性都没对齐就测性能毫无意义，代码里 A 多干了活当然慢）；第二，把一次性的导入、大输入数据生成、对象初始化放进 `setup`（本机实测 setup 每轮只跑一次，不占 `stmt` 循环耗时），保证被计时的 `stmt` 只有你要测的那几行核心代码；第三，用 `autorange()` 自动选一个让单轮耗时达到约 `0.2` 秒的 `number`（避免循环次数太小导致计时精度被时钟分辨率吃掉，也避免手动拍脑袋写 `1000000` 让慢函数跑半小时）；第四，用 `repeat(repeat=5, number=number)` 拿 5 个独立样本并比较 `min(samples)`，同时记录全部样本离散程度（如果 `max/min` 比值很大说明机器在忙或有后台负载，CI 环境就别轻易设紧阈值卡死）。

第二个大坑是**命名空间弄错导致报 `NameError` 或意外污染**：`timeit.Timer('my_func()', ...)` 默认在 `timeit` 模块的 globals 里找 `my_func`——你自己脚本里定义的 `my_func` 它根本找不到，会抛 `NameError: name 'my_func' is not defined`！解法有两种：传 `globals={'my_func': my_func, ...}` 显式注入（注意这种写法下 `__builtins__` 会自动注入所以内建函数照常可用），或者用 `setup='from __main__ import my_func'` 在 setup 字符串里导入（本机 `setup` 执行后的名字对同一 `Timer` 后续 `stmt` 循环可见）。在测试文件（非 `__main__` 模块）里用 `setup` 导入时写你的模块名而不是 `__main__`，或者统一用传 `globals` 字典方式最直观（还能复用外层准备好的只读测试数据对象引用，不用每次 setup 重新构造大对象）。

第三个容易忽视的点是**测量副作用与循环变量共享状态导致后续轮次测的不是同一件事**：比如测 `list.pop()`——第一轮循环把列表里的元素全 pop 光了，后面几万次循环 pop 的是空列表抛 `IndexError`（或者用了 `pop(0)` 越弹越慢复杂度都变了）！所以测试会消耗输入状态的语句时，正确做法是把「重置输入到初始状态」也放进被计时语句里且两边实现都包含同样重置成本（例如 `l = list(template); l.pop(0)` 一起作为 stmt 或用 `(l := template.copy())`），或者在 `globals` 中共享模板、每轮循环复制一份再操作（测出来的就是「复制+操作」成本，两边公平对比即可）。同时记住 `timeit` 会自动关闭循环 GC（本机实测确认内部 `gc.isenabled()` 为 False 且外部恢复 True），如果你对比的两个方案差异主要来自循环引用垃圾回收，建议额外用 `gc.enable()` 手动开启做一组对照实验再下结论。

最后关于断言：CI 里千万不要写 `assert t_fast < t_slow` 这种把墙钟耗时硬编码比较大小的单元测试——共享 CI runner 负载一高，2 倍差距都可能被调度抖动压平导致随机红绿。CI 单测适合断言 `timeit` 的调用次数、setup 次数、GC 恢复行为等**确定性机制**，或者只在宽松倍数（如慢实现慢 50 倍而允许 3 倍容差）下做冒烟验证，真正性能基准放到固定机器上用 `pyperf` 或 `timeit` 多轮统计输出报告人工审阅。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import gc
import timeit

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

counts = {'n': 0}
def tick():
    counts['n'] += 1

t_tick = timeit.Timer('tick()', setup='', globals={'tick': tick})
dt37 = t_tick.timeit(number=37)
after_37 = counts['n']
counts['n'] = 0
ret0 = t_tick.timeit(number=0)
out('timeit_number_37_calls_exactly_37_times_and_number_0_calls_zero_bool',
    isinstance(dt37, float) and dt37 >= 0 and after_37 == 37 and isinstance(ret0, float) and ret0 >= 0 and counts['n'] == 0)

counts['n'] = 0
reps = t_tick.repeat(repeat=4, number=11)
out('repeat_4x11_returns_list_of_4_floats_and_calls_exactly_44_times_bool',
    isinstance(reps, list) and len(reps) == 4 and all(isinstance(x, float) and x >= 0 for x in reps) and counts['n'] == 44)

ns_s = {'s_count': [0], 'm_count': [0]}
timeit.Timer('m_count[0] += 1', setup='s_count[0] += 1', globals=ns_s).timeit(number=5)
ns_s2 = {'s_count': [0], 'm_count': [0]}
timeit.Timer('m_count[0] += 1', setup='s_count[0] += 1', globals=ns_s2).repeat(repeat=3, number=4)
out('setup_runs_once_per_timeit_and_once_per_repeat_round_bool',
    ns_s['s_count'] == [1] and ns_s['m_count'] == [5] and ns_s2['s_count'] == [3] and ns_s2['m_count'] == [12])

ns_gc = {'gc': gc, 'seen': []}
timeit.Timer('seen.append(gc.isenabled())', globals=ns_gc).timeit(number=3)
ns_gc2 = {'gc': gc, 'seen': []}
timeit.Timer('seen.append(gc.isenabled())', globals=ns_gc2).repeat(repeat=2, number=2)
out('timeit_and_repeat_disable_gc_during_measurement_and_restore_after_bool',
    ns_gc['seen'] == [False, False, False] and gc.isenabled() is True and ns_gc2['seen'] == [False, False, False, False] and gc.isenabled() is True)

n_auto, t_auto = timeit.Timer('x = x + 1', setup='x = 0').autorange()
m = n_auto
while m % 10 == 0:
    m //= 10
out('autorange_returns_int_number_and_float_time_tuple_on_1_2_5_sequence_above_0_2s_bool',
    type(n_auto) is int and isinstance(t_auto, float) and t_auto >= 0.2 and m in (1, 2, 5) and n_auto > 0)

cb_trials = []
ret_cb = timeit.Timer('pass').autorange(callback=lambda n, sec: cb_trials.append((n, sec)))
out('autorange_with_callback_still_returns_tuple_and_last_callback_matches_return_bool',
    isinstance(ret_cb, tuple) and len(ret_cb) == 2 and len(cb_trials) >= 1
    and cb_trials[len(cb_trials) - 1][0] == ret_cb[0] and cb_trials[len(cb_trials) - 1][1] == ret_cb[1]
    and all(isinstance(n, int) and isinstance(sec, float) for n, sec in cb_trials))

inj_ns = {'val': 10, 'captured_vals': []}
timeit.Timer('captured_vals.append(val * 2)', globals=inj_ns).timeit(number=3)
out('timer_uses_injected_globals_dict_and_mutates_its_lists_not_module_globals_bool',
    inj_ns['captured_vals'] == [20, 20, 20] and 'captured_vals' not in globals())

t_mod = timeit.timeit('pass', number=10)
r_mod = timeit.repeat(stmt='pass', setup='pass', repeat=3, number=2)
out('module_level_timeit_and_repeat_functions_return_float_and_list_bool',
    isinstance(t_mod, float) and t_mod >= 0 and isinstance(r_mod, list) and len(r_mod) == 3 and all(isinstance(x, float) for x in r_mod))

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
timeit_number_37_calls_exactly_37_times_and_number_0_calls_zero_bool=true
repeat_4x11_returns_list_of_4_floats_and_calls_exactly_44_times_bool=true
setup_runs_once_per_timeit_and_once_per_repeat_round_bool=true
timeit_and_repeat_disable_gc_during_measurement_and_restore_after_bool=true
autorange_returns_int_number_and_float_time_tuple_on_1_2_5_sequence_above_0_2s_bool=true
autorange_with_callback_still_returns_tuple_and_last_callback_matches_return_bool=true
timer_uses_injected_globals_dict_and_mutates_its_lists_not_module_globals_bool=true
module_level_timeit_and_repeat_functions_return_float_and_list_bool=true
```

![Python timeit 实测：循环次数精确执行、setup 频次、自动 GC 关闭恢复与 autorange 1-2-5 步进 终端实测输出截图](/images/python-timeit-autorange-gc-setup-output.png)

基础脚本 8 行全部为 `true`（全部用精确调用计数、类型和状态布尔断言，不对机器相关的具体毫秒数做大小假设）。前 4 行验证执行次数、repeat 列表长度、setup 频次与 GC 行为：`timeit_number_37_calls_exactly_37_times_and_number_0_calls_zero_bool=true` 验证 37 次与 0 次的精确计数及非负 float 返回；`repeat_4x11_returns_list_of_4_floats_and_calls_exactly_44_times_bool=true` 确认长度 4 浮点列表与 44 次累计调用；`setup_runs_once_per_timeit_and_once_per_repeat_round_bool=true` 精确核对 setup 计数 `1` 和 `3` 对应语句计数 `5` 和 `12`；`timeit_and_repeat_disable_gc_during_measurement_and_restore_after_bool=true` 验证内部 `gc.isenabled()` 记录全 False（3 次与 4 次列表）而外部恢复 True。

后 4 行验证自动定循环数、回调、globals 注入与模块函数：`autorange_returns_int_number_and_float_time_tuple_on_1_2_5_sequence_above_0_2s_bool=true` 确认返回 `(int, float)` 元组、耗时 `>= 0.2` 且 `number` 去尾零属于 `{1, 2, 5}`；`autorange_with_callback_still_returns_tuple_and_last_callback_matches_return_bool=true` 验证传 callback 后仍返回元组、末次回调二元组与返回值两元素完全相等且参数类型正确；`timer_uses_injected_globals_dict_and_mutates_its_lists_not_module_globals_bool=true` 确认注入字典列表变为 `[20, 20, 20]` 且模块 `globals()` 无 `'captured_vals'`；`module_level_timeit_and_repeat_functions_return_float_and_list_bool=true` 验证模块级两函数的返回类型与列表长度 `3`。

## 常见报错与排查对照

使用 `timeit` 写基准测试时的常见困惑与原因，对照下表排查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `t = timer.autorange()` 后把 `t` 当整数传给 `range(t)` 报 `TypeError` | `autorange()` 返回的是 `(number, time_taken)` 二元组，不是单个整数 | 解包使用 `number, _ = timer.autorange()` 再传 `number=number` |
| 被测语句在普通 Python 里能跑，放进 `timeit.Timer('my_func()')` 却报 `NameError` | `Timer` 默认在 `timeit` 模块的 globals 中执行字符串，找不到调用方脚本的名字 | 显式传 `globals={'my_func': my_func}` 或在 `setup` 里写 import 语句 |
| 测 `list.pop(0)` 第二轮开始报 `IndexError` 或耗时越来越短 | 同一个列表被反复原地消费，后续循环弹的是被消耗后的剩余元素 | 在 stmt 内先复制输入或同时把「重置输入」计入双方 stmt 保持公平 |
| 计时内部 `gc.isenabled()` 变成 `False`，担心 timeit 把全局 GC 永久关掉了 | `timeit` 只在计时循环内关闭循环 GC，结束时会恢复原状态 | 本机实测 `timeit`/`repeat` 返回后外部 `gc.isenabled()` 为 `True`，无需手动恢复 |
| 循环体第几次就抛了异常，计时器却跑完后面所有循环才报错 | `timeit` 没有异常重试或跳过机制，stmt 抛异常会立即中断整个计时循环 | 在 stmt 外包函数自行处理预期内异常，或保证输入不会触发未预期异常 |
| 拿 `repeat` 结果的平均值对比两个函数，结论经常被离群慢样本带偏 | 平均值受 OS 调度、中断等正向抖动影响严重，最小值更接近无干扰真实成本 | 优先比较 `min(results)`，并检查样本离散度避免高负载环境误判 |

## 进阶实测：setup/stmt 异常中断边界、注入 builtins、min 语义与可调用 stmt

进阶脚本 5 项检查全部为 `true`，把异常传播中断位置、内建函数注入和 Python 3.13 可调用 stmt 行为钉死。

```python
import timeit

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

ran_stmt = []
def boom_setup():
    raise ValueError('setup-boom')
ns_bad = {'ran_stmt': ran_stmt, 'boom_setup': boom_setup}
err_s = ''
try:
    timeit.Timer('ran_stmt.append(1)', setup='boom_setup()', globals=ns_bad).timeit(number=5)
except Exception as e:
    err_s = type(e).__name__ + ':' + str(e)
out('setup_exception_propagates_and_prevents_statement_execution_bool',
    err_s == 'ValueError:setup-boom' and ran_stmt == [])

calls_before_err = {'n': 0}
def sometimes_fail():
    calls_before_err['n'] += 1
    if calls_before_err['n'] == 3:
        raise RuntimeError('third-call-fail')
t_err = timeit.Timer('sometimes_fail()', globals={'sometimes_fail': sometimes_fail})
err_t = ''
try:
    t_err.timeit(number=100)
except Exception as e:
    err_t = type(e).__name__
out('statement_exception_stops_timing_loop_and_propagates_after_3_calls_bool',
    err_t == 'RuntimeError' and calls_before_err['n'] == 3)

ns_builtin = {'acc': [], 'vals': [3, 1, 2]}
timeit.Timer('acc.append(sorted(vals)[0])', globals=ns_builtin).timeit(number=2)
out('injected_globals_automatically_gets_builtins_sorted_works_bool',
    ns_builtin['acc'] == [1, 1])

rs = timeit.Timer('pass').repeat(repeat=5, number=20)
out('repeat_returns_5_float_samples_and_min_is_smallest_element_bool',
    isinstance(rs, list) and len(rs) == 5 and all(isinstance(x, float) and x >= 0 for x in rs)
    and min(rs) in rs and sorted(rs)[0] == min(rs))

cnt_cb = [0]
def stmt_callable():
    cnt_cb[0] += 1
r_cal = timeit.Timer(stmt_callable).timeit(number=6)
out('timer_stmt_accepts_callable_directly_and_invokes_exact_number_times_bool',
    isinstance(r_cal, float) and cnt_cb[0] == 6)

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
setup_exception_propagates_and_prevents_statement_execution_bool=true
statement_exception_stops_timing_loop_and_propagates_after_3_calls_bool=true
injected_globals_automatically_gets_builtins_sorted_works_bool=true
repeat_returns_5_float_samples_and_min_is_smallest_element_bool=true
timer_stmt_accepts_callable_directly_and_invokes_exact_number_times_bool=true
```

`setup_exception_propagates_and_prevents_statement_execution_bool=true` 确认 `setup = 'boom_setup()'` 抛出 `ValueError` 时计时器原样向上抛出（异常字符串精确 `'ValueError:setup-boom'`）且被测语句列表计数为 `[]`（一次都没跑）。`statement_exception_stops_timing_loop_and_propagates_after_3_calls_bool=true` 让 `sometimes_fail` 在第 3 次调用时抛 `RuntimeError`，即使传了 `number = 100` 循环也立刻在第 3 次中止并向上抛 `RuntimeError`（调用计数精确 `3`）。

`injected_globals_automatically_gets_builtins_sorted_works_bool=true` 验证只传 `{'acc': [], 'vals': [3, 1, 2]}` 作为 `globals` 时 stmt 内仍可直接使用 `sorted` 内建函数（自动补入 `__builtins__`）并得到精确列表 `[1, 1]`。`repeat_returns_5_float_samples_and_min_is_smallest_element_bool=true` 确认 5 个样本均为非负 float 且 `min(rs)` 在样本中且等于排序后首元素。`timer_stmt_accepts_callable_directly_and_invokes_exact_number_times_bool=true` 确认 Python 3.13 中 `Timer` 的 `stmt` 位置直接传 Python 函数对象（非字符串）可用，`number = 6` 精确调用 6 次并返回 `float` 秒数。

## 注意事项与适用边界

- `timeit` 测量的耗时单位是**秒（float）**不是毫秒——打印报告或写文档时注意换算（乘 1000 才是 ms），比较两组数字前确认 `number` 基数一致（用 `秒 / number` 比较单次平均成本）。
- `autorange` 目标耗时 `>= 0.2` 秒是按单次调用 `timeit(number)` 计，跑完整个 `autorange` 累计要尝试多个倍增档位，比只调一次 `timeit` 多花约零点几秒到一秒多的时间，不要在超紧超时预算里反复调用很多次 `autorange`。
- 字符串 stmt 会被编译成字节码执行，而直接传 callable stmt 包了一层函数调用开销（Python 3.13 实测支持 callable，但比较两种写法微小时差时应保持同一种传参形式）。
- 不要用 `timeit` 测量涉及磁盘随机读写、网络请求、数据库连接池冷启动等外部 IO 的微秒级差异——这些外部变量远大于 GC 和循环开销，`min` 也救不了环境噪声，应做更大规模场景级压测。

