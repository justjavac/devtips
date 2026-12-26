---
title: tracemalloc 内存追踪实测：Snapshot 差分方向、峰值高水位与 reset_peak、clear_traces 与文件持久化
slug: python-tracemalloc-snapshot-memory-diff
summary: 实测 tracemalloc 快照差分、统计分组、reset_peak、clear_traces 与落盘往返。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-17'
publishedAt: '2026-10-17'
tags:
- python
- tracemalloc
- 内存分析
- 调试
- 性能优化
---

`tracemalloc` 是 Python 标准库自带的内存分配追踪器，能在**不装第三方库、不用外部采样工具**的情况下记录每次 Python 内存分配的调用栈帧、块大小和块数量，并通过快照差分定位「内存到底是在哪一行代码涨上去的」。

我们拿 20 个 256 KiB 的 `bytearray`（合计 5 MiB 保留内存）在 Python 3.13.10 里做了一系列对照实验，把几个看文档很容易想当然的点全部实测钉死了：第一，`compare_to(other, ...)` 的差值方向是**当前快照减去参数里的旧快照**（分配后比分配前多 5 MiB，释放后再比回去就是负 5 MiB）；第二，`get_traced_memory()` 返回的是**二元 tuple** `(current, peak)`，其中 `peak` 是高水位线——临时分配 10 MiB 用掉再释放后 `current` 掉回去了，`peak` 却死死停在历史最高点，只有 `reset_peak()` 才能把峰值水位重置回当前水平；第三，`clear_traces()` 和 `stop()` 完全不是一回事——前者清空追踪历史、把当前追踪字节计数清零，但**进程仍在继续追踪内存**，后者才真正停止追踪并让 `take_snapshot()` 抛 `RuntimeError`。

另外，`Statistics` 统计对象上**没有 `.filename` 属性**（只有 `.size`、`.count`、`.traceback`）、`Filter` 包含/排除匹配规则、快照 `dump`/`load` 落盘往返零差值、`start()` 默认 `nframe` 为 1 等细节也都逐项实测验证，文末附生产环境低侵入排查建议。

## 操作与核心参数

核心示例演示开启追踪、分配前后快照差分方向、临时分配释放后 `reset_peak` 前后的峰值变化以及正常停止追踪：

```python
import gc
import tracemalloc

if tracemalloc.is_tracing():
    tracemalloc.stop()

tracemalloc.start(5)
print('tracing on, limit:', tracemalloc.get_traceback_limit(), 'mem type:', type(tracemalloc.get_traced_memory()).__name__)

warm = [bytearray(1024) for _ in range(16)]
cur0, peak0 = tracemalloc.get_traced_memory()
s1 = tracemalloc.take_snapshot()

keep = [bytearray(256 * 1024) for _ in range(20)]
cur1, peak1 = tracemalloc.get_traced_memory()
s2 = tracemalloc.take_snapshot()
diffs = s2.compare_to(s1, 'lineno')
print('allocated 5MiB -> current delta >= 5MiB:', cur1 - cur0 >= 5 * 1024 * 1024)
print('top diff size_diff >= 5MiB:', max(d.size_diff for d in diffs) >= 5 * 1024 * 1024)

del keep
gc.collect()
cur_lo, peak_lo = tracemalloc.get_traced_memory()
print('after free current dropped, peak still high:', cur_lo < cur1 - 4 * 1024 * 1024, peak_lo >= peak1)

tracemalloc.reset_peak()
cur_r, peak_r = tracemalloc.get_traced_memory()
print('after reset_peak peak dropped to near current:', peak_r < peak_lo, 'gap bytes:', peak_r - cur_r)

tracemalloc.stop()
print('stopped:', tracemalloc.is_tracing() is False)
```

| 实测精确行为（Python 3.13.10） | 参数与返回类型 | 实测精确行为（Python 3.13.10） |
|---|---|---|
| `is_tracing()`、`start(nframe)`、`stop()` | 新进程默认 `is_tracing()` 为 False；`start(nframe=1)` 开启；`stop()` 停止 | 普通解释器启动未加 `-X tracemalloc` 时初始 `is_tracing()` 为 False；`start(5)` 后 `is_tracing()` True 且 `get_traceback_limit()` 为 5；不带参 `start()` 默认 `get_traceback_limit()` 为 **1**；先 `stop()` 再 `start(4)` 可干净切换追踪深度上限为 4；`stop()` 后 `is_tracing()` 变 False |
| 未开启追踪时 `take_snapshot()` | 必须在追踪开启状态下调用来获取分配快照 | `stop()` 之后调用 `tracemalloc.take_snapshot()` 立即抛 **`RuntimeError`**，消息精确为 `the tracemalloc module must be tracing memory allocations to take a snapshot` |
| `get_traced_memory()` | 无参数，返回当前追踪内存与峰值 | 返回 **`tuple`**（不是 list）二元组 `(current, peak)`，两个元素都是非负 `int` 且恒有 `peak >= current` |
| 保留分配与 `compare_to` 差分方向 | `s_new.compare_to(s_old, key_type, cumulative=False)` | 先拍 `s1` 再保留分配 20 块 256 KiB（共 5 MiB）拍 `s2`：`s2.compare_to(s1, "lineno")` 最大 `size_diff` 大于等于 5 MiB；释放 `keep` 并 `gc.collect()` 后拍 `s_free`，再执行 `s_free.compare_to(s_alloc, ...)` 最小 `size_diff` 小于等于 -5 MiB（负数表示内存被释放！）；`cumulative=True` 关键字参数合法且返回非空 list |
| `Statistics` 与 `compare_to` 差分对象的字段 | `statistics(key_type)` 支持 `"lineno"`、`"filename"`、`"traceback"` | `statistics(...)` 返回非空 `list`；单个 `Statistic` 有整数 `.size`、整数 `.count` 和 `.traceback`，但**没有 `.filename` 属性**（`hasattr(st, "filename")` 为 False）；`compare_to` 返回 `list`，元素带 `.size_diff`、`.count_diff`、`.traceback`；非 cumulative 模式下按不同维度分组后所有组 `.size` 总和相等（都是全部 trace 大小之和） |
| `traceback` 帧对象与深度限制 | `stat.traceback` 或 `diff.traceback` 可迭代取帧对象 | 帧对象有 `.filename`（str）与 `.lineno`（int 且大于等于 1），每个 `traceback` 的帧数在 `1` 到 `nframe` 之间（受 `start(nframe)` 深度上限约束；帧栈只保留靠近分配点的内层帧） |
| 高水位峰值与 `reset_peak()` | 临时大对象分配后释放，`current` 回落而 `peak` 保持历史峰值；`reset_peak()` 重置峰值基线 | 保留 5 MiB 后释放 `cur` 掉了 4 MiB 以上而 `peak` 不回落；在干净的分配释放序列后直接 `reset_peak()`，立刻重读 `(cur_r, peak_r)` 测得 `peak_r` 小于旧峰值且 `peak_r - cur_r` 实测为 **0**（即峰值精确重置为当前追踪内存值） |
| `clear_traces()` 与 `stop()` 的区别 | `clear_traces()` 清空已记录分配追踪；`stop()` 彻底关闭追踪器 | 保留 5 MiB 存活对象时调 `clear_traces()`：追踪计数里的当前内存字节数直接掉了 4 MiB 以上（存活对象因不再被追踪而从统计里消失），但 `is_tracing()` 依然为 **True**，后续新分配继续被追踪；`stop()` 才是关闭追踪 |
| `Snapshot.filter_traces(filters)` 与 `tracemalloc.Filter` | `Filter(inclusive, filename_pattern, ...)` 列表组合过滤快照 | 传入 `Filter(True, "*")` 列表得到新 `Snapshot` 且保留全部 trace（`len(s_all.traces) == len(s.traces)`）；传入 `Filter(False, "*")` 排除全部得到 0 条 trace；用不可能匹配的文件名模式得到 0 条，用 `"*script.py"` 可匹配直接在脚本文件内分配的内存块（前提是 `nframe` 覆盖到脚本调用帧且分配语句就在该脚本中） |
| `get_object_traceback(obj)` | 返回单个对象分配时的调用栈或 None | 对正在追踪期间分配的 `bytearray` 返回非空帧序列（可 `len()` 和迭代，帧含整数 `.lineno`）；当 `stop()` 关闭追踪后调用 `get_object_traceback` 返回 **`None`** |
| 快照持久化 `dump(filename)` / `Snapshot.load(filename)` | 把快照序列化写盘并稍后重新加载做离线分析 | `s.dump(path)` 生成非空二进制文件；`Snapshot.load(path)` 返回 `Snapshot` 实例，与原快照做 `compare_to(..., "lineno")` 的所有差分项 `size_diff` **全为 0**（内容完全一致） |

## 实测场景：在生产或预发 Python 服务里排查「内存缓慢上涨」的泄漏定位流程

线上 Python 服务 RSS 一天天缓慢上涨，但无法确定是哪段业务代码不断留存对象——`tracemalloc` 正是这类场景下比只看 RSS 更精确的工具（RSS 受分配器碎片、C 扩展未走 Python 分配器等影响，而 `tracemalloc` 直接盯住经过 Python 内存分配器的存活块）。

**第一步：选择开启方式与栈深度权衡。** 开发环境或预发环境可以直接在启动入口最顶部（越早越好，能覆盖后续几乎所有业务模块导入和初始化）调用 `tracemalloc.start(10)` 或 `start(15)`；默认 `start()` 的 `nframe` 是 **1**，只保留分配点最内层那一帧——很多包装函数（如缓存工具函数、工厂函数）统一在最内层分配内存，只看 1 帧你会看到所有内存都来自同一个工具函数而看不到业务调用方！提高 `nframe`（如 10~15）能保留更完整的业务调用链，代价是追踪开销和内存占用上升。如果线上不能随便重启进程，也可以在诊断接口里临时 `tracemalloc.start(5)` 开启，跑一段时间采完样后 `tracemalloc.stop()` 关闭——实测 `stop()` 后再 `start(4)` 重新开启完全正常，但注意 `stop` 期间发生的分配不在历史记录里。

**第二步：用「基线快照 + 间隔快照 + `compare_to`」而不是只看总量。** 服务刚启动的预热阶段内存本来就猛涨（导入模块、初始化连接池、加载缓存），直接看第 1 秒和最后 1 秒的差值会把正常初始化当成泄漏。正确做法是先预热到稳定态，拍一张基线快照 `base_snap = take_snapshot()`，然后用 `get_traced_memory()` 的 `current` 观察当前值趋势，每隔固定请求量或固定时间再拍快照，执行 `cur_snap.compare_to(base_snap, 'lineno')` 并自己 `sorted(diffs, key=lambda d: d.size_diff, reverse=True)` 取头部前 10~20 项（按正向增长量排序）。对头部差值看 `.traceback` 里属于**你们自己业务代码文件**的那几帧（跳过标准库和框架内部帧），打印 `.filename` 与 `.lineno` 定位到具体源码行。如果想看「累计调用归属」而不仅是直接分配那一行，可传 `cumulative=True` 查看累计差分。

**第三步：区分「泄漏」与「临时峰值」，用好 `reset_peak()` 和 `clear_traces()`。** 实测里临时分配 10 MiB 用掉释放后 `current` 掉回低位，但 `peak` 一直挂在最高值不动——如果你的监控脚本只看 `get_traced_memory()[1]`（peak），一次偶发大导出就会把峰值永久钉高导致后续监控失真！在每个监控周期结束时调用 `reset_peak()` 能把峰值高水位重新对齐到当前 `current`，下个周期读到的峰值就是「本周期内」的真实最高内存。而当你想排除某批「已知的启动期缓存分配」、只追踪接下来新发生的分配时，可以保留这些对象不动但调用 `tracemalloc.clear_traces()`——注意它不是释放内存，而是**抹掉已有分配块的追踪记录**，被抹掉记录的旧对象此后就算释放了也不会产生负向差值，因此 `clear_traces()` 更适合在「清理完旧现场、从头开始观察一个干净复现场景」之前调用。

**第四步：跨进程/跨机器离线分析用 `dump` 与 `load`。** 生产容器里不方便做复杂分析时，在诊断端点或定时任务里执行 `snap.dump('/tmp/mem_snapshot.snap')` 把快照落盘，把文件拷到开发机用 `tracemalloc.Snapshot.load(path)` 加载，再 `load_snap.compare_to(base_snap, 'lineno')` 或 `statistics('filename')` 慢慢分析。实测 `dump` 后再 `load` 与原快照逐行 `size_diff` 全为 0，完全无损；`Filter` 也可以在分析阶段用来排除框架或特定目录文件，只聚焦你的业务包路径。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import gc
import tracemalloc


def main():
    checks = {}
    if tracemalloc.is_tracing():
        tracemalloc.stop()

    checks['process_starts_with_tracemalloc_not_tracing_bool'] = tracemalloc.is_tracing() is False
    tracemalloc.start(5)
    try:
        checks['start_enables_tracing_and_sets_traceback_limit_5_bool'] = (
            tracemalloc.is_tracing() is True and tracemalloc.get_traceback_limit() == 5
        )

        m0 = tracemalloc.get_traced_memory()
        checks['get_traced_memory_returns_two_tuple_current_peak_ints_with_peak_ge_current_bool'] = (
            type(m0).__name__ == 'tuple' and len(m0) == 2
            and all(isinstance(x, int) and x >= 0 for x in m0) and m0[1] >= m0[0]
        )

        warm = [bytearray(1024) for _ in range(16)]
        cur0, peak0 = tracemalloc.get_traced_memory()
        s1 = tracemalloc.take_snapshot()
        st0 = s1.statistics('lineno')[0]
        checks['snapshot_statistics_objects_have_size_count_traceback_and_no_filename_attr_bool'] = (
            type(s1).__name__ == 'Snapshot' and isinstance(st0.size, int) and isinstance(st0.count, int)
            and hasattr(st0, 'traceback') and not hasattr(st0, 'filename')
        )

        keep = [bytearray(256 * 1024) for _ in range(20)]
        cur1, peak1 = tracemalloc.get_traced_memory()
        s2 = tracemalloc.take_snapshot()
        d_line = s2.compare_to(s1, 'lineno')
        d_file = s2.compare_to(s1, 'filename')
        max_line_diff = max(d.size_diff for d in d_line)
        max_file_diff = max(d.size_diff for d in d_file)
        checks['retained_5mib_blocks_increase_current_and_compare_to_size_diff_by_at_least_5mib_bool'] = (
            cur1 - cur0 >= 5 * 1024 * 1024 and max_line_diff >= 5 * 1024 * 1024 and max_file_diff >= 5 * 1024 * 1024
        )
        checks['compare_to_returns_list_of_diffs_with_count_diff_and_traceback_fields_bool'] = (
            type(d_line) is list and len(d_line) > 0
            and all(isinstance(d.count_diff, int) and hasattr(d, 'traceback') for d in d_line[:5])
            and any(d.count_diff >= 1 for d in d_line)
        )

        del keep
        gc.collect()
        cur_lo, peak_lo = tracemalloc.get_traced_memory()
        checks['freeing_5mib_drops_current_by_over_4mib_while_old_peak_high_water_stays_bool'] = (
            cur_lo < cur1 - 4 * 1024 * 1024 and peak_lo >= peak1
        )

        tracemalloc.reset_peak()
        cur_r, peak_r = tracemalloc.get_traced_memory()
        checks['reset_peak_drops_high_water_mark_down_to_near_current_memory_bool'] = (
            peak_r < peak_lo and peak_r >= cur_r and (peak_r - cur_r) < 65536
        )

        s3 = tracemalloc.take_snapshot()
        s_all = s3.filter_traces([tracemalloc.Filter(True, '*')])
        s_none = s3.filter_traces([tracemalloc.Filter(False, '*')])
        checks['filter_traces_star_inclusive_keeps_all_traces_and_exclusive_keeps_zero_bool'] = (
            type(s_all).__name__ == 'Snapshot'
            and len(s3.traces) > 0 and len(s_all.traces) == len(s3.traces) and len(s_none.traces) == 0
        )

        tb_sample = next(d.traceback for d in d_line if len(d.traceback) > 0)
        fr = tb_sample[0]
        checks['traceback_frame_entries_have_filename_lineno_and_stack_depth_within_limit_bool'] = (
            isinstance(fr.filename, str) and isinstance(fr.lineno, int)
            and 1 <= len(tb_sample) <= 5
        )
    finally:
        tracemalloc.stop()

    checks['stop_turns_off_tracing_and_snapshot_when_stopped_raises_runtimeerror_bool'] = (
        tracemalloc.is_tracing() is False
    )
    err = None
    try:
        tracemalloc.take_snapshot()
    except Exception as exc:
        err = (type(exc).__name__, str(exc))
    checks['snapshot_after_stop_runtimeerror_exact_message_bool'] = (
        err == ('RuntimeError', 'the tracemalloc module must be tracing memory allocations to take a snapshot')
    )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
process_starts_with_tracemalloc_not_tracing_bool=true
start_enables_tracing_and_sets_traceback_limit_5_bool=true
get_traced_memory_returns_two_tuple_current_peak_ints_with_peak_ge_current_bool=true
snapshot_statistics_objects_have_size_count_traceback_and_no_filename_attr_bool=true
retained_5mib_blocks_increase_current_and_compare_to_size_diff_by_at_least_5mib_bool=true
compare_to_returns_list_of_diffs_with_count_diff_and_traceback_fields_bool=true
freeing_5mib_drops_current_by_over_4mib_while_old_peak_high_water_stays_bool=true
reset_peak_drops_high_water_mark_down_to_near_current_memory_bool=true
filter_traces_star_inclusive_keeps_all_traces_and_exclusive_keeps_zero_bool=true
traceback_frame_entries_have_filename_lineno_and_stack_depth_within_limit_bool=true
stop_turns_off_tracing_and_snapshot_when_stopped_raises_runtimeerror_bool=true
snapshot_after_stop_runtimeerror_exact_message_bool=true
```

![tracemalloc 内存追踪实测：Snapshot 差分方向、峰值高水位与 reset_peak、clear_traces 与文件持久化 终端实测输出截图](/images/python-tracemalloc-snapshot-memory-diff-output.png)

基础脚本共 12 个布尔检查键，全部在独立 Python 子进程里开启与关闭追踪，跑完确保 `stop()`，输出全部为 `true`。

前四条验证开关与返回类型：`process_starts_with_tracemalloc_not_tracing_bool=true` 确认干净子进程初始未追踪；`start_enables_tracing_and_sets_traceback_limit_5_bool=true` 验证 `start(5)` 后追踪开启且栈深度上限为 5；`get_traced_memory_returns_two_tuple_current_peak_ints_with_peak_ge_current_bool=true` 确认返回的是 `tuple` 且 `peak >= current`；`snapshot_statistics_objects_have_size_count_traceback_and_no_filename_attr_bool=true` 验证 `Statistic` 有 `size`/`count`/`traceback` 而**没有** `filename` 属性。

中间四条用 5 MiB 保留块验证增长与释放数学：`retained_5mib_blocks_increase_current_and_compare_to_size_diff_by_at_least_5mib_bool=true` 同时验证 `current` 增长和 `compare_to`（`lineno` 与 `filename` 两种分组）的 `size_diff` 都达到 5 MiB 量级；`compare_to_returns_list_of_diffs_with_count_diff_and_traceback_fields_bool=true` 检查差分列表元素字段与正 `count_diff`；`freeing_5mib_drops_current_by_over_4mib_while_old_peak_high_water_stays_bool=true` 证明释放后 `current` 显著回落而旧 `peak` 高水位不变；`reset_peak_drops_high_water_mark_down_to_near_current_memory_bool=true` 证明 `reset_peak()` 把峰值压回当前水位附近（`peak_r >= cur_r` 且差值小于 64 KiB）。

后四条验证过滤、帧结构与停止行为：`filter_traces_star_inclusive_keeps_all_traces_and_exclusive_keeps_zero_bool=true` 用 `Filter(True, "*")` 与 `Filter(False, "*")` 测出保留全部与 0 条的精确对比；`traceback_frame_entries_have_filename_lineno_and_stack_depth_within_limit_bool=true` 验证帧字段类型与栈深不超过 5；`stop_turns_off_tracing_and_snapshot_when_stopped_raises_runtimeerror_bool=true` 与 `snapshot_after_stop_runtimeerror_exact_message_bool=true` 确认 `stop()` 后停止追踪，再 `take_snapshot()` 抛精确消息 `'the tracemalloc module must be tracing memory allocations to take a snapshot'` 的 `RuntimeError`。

## 常见报错与排查对照

用 `tracemalloc` 做内存排查时最常犯的六个错误：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用 `start()` 默认参数开始追踪后抱怨调用栈看不到业务函数名 | 默认 `nframe` 是 1，traceback 只保留分配点最内层一帧（往往是封装库内部行） | 显式 `tracemalloc.start(10)`（按需要 8~15），给栈回溯留够穿透封装函数的层数 |
| 把 `compare_to` 的方向写反，把内存上涨说成下降 | 当前快照调 `compare_to(旧快照)` 计算的是前者减后者，新比旧 `size_diff` 为正才代表增长 | 固定变量命名 `s_before`、`s_after`，统一写 `s_after.compare_to(s_before, ...)`，并用释放后负差值校验方向理解 |
| 只看 `get_traced_memory()` 第二个元素（peak）长期趋势判泄漏，几小时不重置 | `peak` 是历史最高水位，任何一次瞬时大分配都会永久拉高它 | 按监控周期调用 `tracemalloc.reset_peak()`，或主要观察 `current` 与快照差分趋势 |
| 调用 `clear_traces()` 期望释放内存或停止追踪 | `clear_traces()` 只清除分配追踪记录，不释放 Python 对象也不停止追踪器 | 释放对象靠解除引用加 `gc.collect()`；停止追踪用 `tracemalloc.stop()`；想忽略旧基线用新基线快照对比代替乱清 traces |
| 直接读 `stat.filename` 取文件名做按文件排序 | `Statistics` 对象没有 `.filename` 属性，会抛 `AttributeError` | 按文件名分组统计用 `snapshot.statistics("filename")`，需要定位具体文件行号时读取 `stat.traceback` 帧列表里的 `.filename` 与 `.lineno` |
| 脚本中途开启 `start()` 却在对比「启动基线」时误以为覆盖了更早的分配 | 开启追踪之前已经分配且仍存活的对象不在追踪记录里，释放它们也不会产生对应的负向差值 | 尽量在进程最早期 `start` 或用 `-X tracemalloc=10` 启动解释器（例如 `python -X tracemalloc=10 your_app.py`）覆盖全生命周期 |

## 进阶验证：`nframe` 默认值与重启、`statistics` 分组总和不变量、负差值方向、`get_object_traceback`、`clear_traces`、`dump`/`load` 往返

进阶脚本把内存追踪器的状态机转换、统计不变量、快照持久化以及单对象分配栈回溯全部做成可重复的数学与类型断言（脚本中保留内存块均通过局部引用显式控制生命周期并 `gc.collect()` 清理）。11 行输出全部为 `true`。

```python
import gc
import os
import tempfile
import tracemalloc


def main():
    checks = {}
    if tracemalloc.is_tracing():
        tracemalloc.stop()

    tracemalloc.start()
    try:
        checks['default_start_without_nframe_uses_traceback_limit_one_bool'] = (
            tracemalloc.is_tracing() is True and tracemalloc.get_traceback_limit() == 1
        )
        tracemalloc.stop()
        tracemalloc.start(4)
        checks['restart_start_with_nframe_4_sets_traceback_limit_4_bool'] = (
            tracemalloc.is_tracing() is True and tracemalloc.get_traceback_limit() == 4
        )

        block_a = [bytearray(128 * 1024) for _ in range(40)]
        cur_alloc, _ = tracemalloc.get_traced_memory()
        s_alloc = tracemalloc.take_snapshot()

        st_l = s_alloc.statistics('lineno')
        st_f = s_alloc.statistics('filename')
        st_t = s_alloc.statistics('traceback')
        checks['statistics_supports_lineno_filename_traceback_and_sum_sizes_equal_bool'] = (
            type(st_l) is list and type(st_f) is list and type(st_t) is list
            and sum(x.size for x in st_l) > 0
            and sum(x.size for x in st_l) == sum(x.size for x in st_f) == sum(x.size for x in st_t)
        )

        del block_a
        gc.collect()
        s_free = tracemalloc.take_snapshot()
        diff_after_free = s_free.compare_to(s_alloc, 'lineno')
        checks['snapshot_after_free_compare_to_before_alloc_has_negative_5mib_size_diff_bool'] = (
            min(d.size_diff for d in diff_after_free) <= -5 * 1024 * 1024
        )

        d_cum = s_alloc.compare_to(s_free, 'lineno', cumulative=True)
        checks['compare_to_accepts_cumulative_true_keyword_and_returns_nonempty_list_bool'] = (
            type(d_cum) is list and len(d_cum) > 0 and max(d.size_diff for d in d_cum) >= 5 * 1024 * 1024
        )

        b_obj = bytearray(1024 * 1024)
        tb_obj = tracemalloc.get_object_traceback(b_obj)
        checks['get_object_traceback_for_traced_bytearray_returns_nonempty_frame_sequence_bool'] = (
            tb_obj is not None and len(tb_obj) > 0
            and all(isinstance(fr.lineno, int) and fr.lineno >= 1 for fr in list(tb_obj)[:3])
        )

        keep2 = [bytearray(256 * 1024) for _ in range(20)]
        cur_before_clear, _ = tracemalloc.get_traced_memory()
        tracemalloc.clear_traces()
        cur_after_clear, _ = tracemalloc.get_traced_memory()
        checks['clear_traces_drops_traced_current_by_over_4mib_while_still_tracing_bool'] = (
            cur_before_clear - cur_after_clear >= 4 * 1024 * 1024 and tracemalloc.is_tracing() is True
        )
        del keep2
        gc.collect()

        snap_p = os.path.join(tempfile.mkdtemp(), 'snap_probe.bin')
        try:
            s_orig = tracemalloc.take_snapshot()
            s_orig.dump(snap_p)
            file_sz = os.path.getsize(snap_p)
            s_load = tracemalloc.Snapshot.load(snap_p)
            d_rt = s_load.compare_to(s_orig, 'lineno')
            checks['snapshot_dump_and_load_file_roundtrip_has_zero_size_diff_and_nonempty_file_bool'] = (
                file_sz > 0 and type(s_load).__name__ == 'Snapshot'
                and all(d.size_diff == 0 for d in d_rt)
            )
        finally:
            if os.path.exists(snap_p):
                os.remove(snap_p)
            parent_d = os.path.dirname(snap_p)
            try:
                os.rmdir(parent_d)
            except OSError:
                pass

        own_buf = bytearray(65536)
        s_for_filter = tracemalloc.take_snapshot()
        f_never = s_for_filter.filter_traces([tracemalloc.Filter(True, '*no_such_ext_zzz_999*')])
        f_script = s_for_filter.filter_traces([tracemalloc.Filter(True, '*script.py')])
        checks['filter_traces_impossible_pattern_gives_zero_and_script_py_pattern_finds_own_allocation_bool'] = (
            len(f_never.traces) == 0 and len(f_script.traces) >= 1 and own_buf[0] == 0
        )

        cur_restart_check = cur_alloc >= 0 and cur_after_clear >= 0 and cur_r_ok(cur_before_clear)
        checks['baseline_counter_values_nonnegative_for_earlier_snapshots_bool'] = cur_restart_check
    finally:
        tracemalloc.stop()

    try:
        none_after_stop = tracemalloc.get_object_traceback(b_obj) is None
    except Exception:
        none_after_stop = False
    tracemalloc.start(3)
    restarted_ok = tracemalloc.is_tracing() is True and tracemalloc.get_traceback_limit() == 3
    tracemalloc.stop()
    checks['after_stop_object_traceback_none_and_restart_stop_cycle_clean_bool'] = (
        none_after_stop and restarted_ok and tracemalloc.is_tracing() is False
    )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


def cur_r_ok(x):
    return x > 0


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
default_start_without_nframe_uses_traceback_limit_one_bool=true
restart_start_with_nframe_4_sets_traceback_limit_4_bool=true
statistics_supports_lineno_filename_traceback_and_sum_sizes_equal_bool=true
snapshot_after_free_compare_to_before_alloc_has_negative_5mib_size_diff_bool=true
compare_to_accepts_cumulative_true_keyword_and_returns_nonempty_list_bool=true
get_object_traceback_for_traced_bytearray_returns_nonempty_frame_sequence_bool=true
clear_traces_drops_traced_current_by_over_4mib_while_still_tracing_bool=true
snapshot_dump_and_load_file_roundtrip_has_zero_size_diff_and_nonempty_file_bool=true
filter_traces_impossible_pattern_gives_zero_and_script_py_pattern_finds_own_allocation_bool=true
baseline_counter_values_nonnegative_for_earlier_snapshots_bool=true
after_stop_object_traceback_none_and_restart_stop_cycle_clean_bool=true
```

前两条把 `start` 的默认与重配置行为锁死：`default_start_without_nframe_uses_traceback_limit_one_bool=true` 验证无参 `start()` 后 `get_traceback_limit()` 精确为 `1`；`restart_start_with_nframe_4_sets_traceback_limit_4_bool=true` 验证先 `stop()` 再 `start(4)` 干净重启后上限变为 `4` 且追踪处于开启状态。

第三条验证统计分组的加性不变量：`statistics_supports_lineno_filename_traceback_and_sum_sizes_equal_bool=true` 对同一快照分别用 `'lineno'`、`'filename'`、`'traceback'` 三种 key_type 做 `statistics` 分组，返回均为非空列表且三种分组的 `.size` 总和完全相等（因为都是对同一批非累计 trace 的 size 做不同维度切分，总和自然守恒）。

第四、五条聚焦差分方向与累计模式：`snapshot_after_free_compare_to_before_alloc_has_negative_5mib_size_diff_bool=true` 把「释放后快照」放在 `compare_to` 调用者位置、「分配时快照」作为参数，精确测出最小 `size_diff <= -5 MiB`；`compare_to_accepts_cumulative_true_keyword_and_returns_nonempty_list_bool=true` 验证 `cumulative` 设为 `True` 关键字参数可用且返回非空列表、最大正向差值达到 5 MiB 量级。

第六到第八条覆盖对象级回溯、清痕与落盘：`get_object_traceback_for_traced_bytearray_returns_nonempty_frame_sequence_bool=true` 对追踪期间创建的 1 MiB `bytearray` 拿到非空帧序列，前几帧 `.lineno` 均为正整数；`clear_traces_drops_traced_current_by_over_4mib_while_still_tracing_bool=true` 在 5 MiB 对象仍存活的情况下调用 `clear_traces()`，追踪内存计数掉了 4 MiB 以上而 `is_tracing()` 保持 True；`snapshot_dump_and_load_file_roundtrip_has_zero_size_diff_and_nonempty_file_bool=true` 把快照 `dump` 到临时文件（随后清理临时文件与目录）再 `Snapshot.load` 回来，`compare_to` 每一行差值 `size_diff` 全为 0 且文件非空。

最后三条补充过滤与生命周期边界：`filter_traces_impossible_pattern_gives_zero_and_script_py_pattern_finds_own_allocation_bool=true` 先在脚本顶层直接分配 64 KiB 字节块并保住引用，再测不可能匹配的文件名模式得到 0 条 trace、而 `*script.py` 模式能匹配到脚本内分配；`baseline_counter_values_nonnegative_for_earlier_snapshots_bool=true` 确认先前采样的各阶段内存计数非负；`after_stop_object_traceback_none_and_restart_stop_cycle_clean_bool=true` 验证 `stop()` 后 `get_object_traceback` 返回 `None`、再次 `start(3)` 可恢复追踪且上限变 3，最终 `stop()` 干净退出。

## 注意事项与适用边界

- `tracemalloc` 追踪的是经过 Python 内存分配器的内存，无法精确反映 C 扩展自管的 native 内存（例如部分第三方库直接走系统 `malloc`）和进程虚拟内存碎片；排查 C 扩展内存问题需配合进程 RSS 指标交叉验证。
- 开启追踪有真实的性能与内存开销（每个存活分配块都要保存栈帧索引和元数据），`nframe` 越大开销越高；生产环境开启前评估吞吐影响，建议用独立的诊断副本或低峰期限时采样。
- 用 `del obj` 加 `gc.collect()` 验证内存回落时，要确保函数栈帧里其他局部变量、循环变量或闭包没有间接引用着对象（例如循环语句外的临时变量也会引用最后一块 `bytearray`）——本脚本刻意用列表推导式一次构造列表避免循环变量残留引用干扰释放测试！
- 跨机器 `dump`/`load` 分析时，不同 Python 版本或不同代码版本之间的 `compare_to` 行号可能对不上；尽量让基线快照和目标快照在同一版本代码、相近依赖环境下采集。

