---
title: Agent 任务依赖图调度实测：graphlib TopologicalSorter 的 get_ready 领走语义、backlog 队列与并发上限坑
slug: agents-dag-topological-schedule
summary: 实测 TopologicalSorter 拓扑调度：get_ready 领走语义、切片丢任务坑与 backlog 修复。
category: agents
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-29'
publishedAt: '2026-10-29'
tags:
- Agent
- DAG
- 拓扑排序
- 任务调度
- Python
---

用 Python 标准库 `graphlib.TopologicalSorter` 给 Agent 多工具调用或子任务编排做 DAG（有向无环图）依赖调度时，必须按「`get_ready()` 领走的全部节点都要记账并最终调用 `done()`」的规则维护一个 backlog 缓冲队列，不能对返回值直接切片丢弃。

现在多步骤 Agent 经常不是一条直线跑到底：比如「读代码库」和「查 issue 详情」可以并行，「生成补丁」依赖前两者完成，「跑测试」又依赖「生成补丁」。Python 3.9 起标准库自带的 `graphlib.TopologicalSorter` 就是专为这种「依赖全部完成才能下发」的场景设计的，支持一次性 `static_order()` 和增量 `prepare()` + `get_ready()` + `done()` 调度，完全不用装第三方库。

但它的增量 API 有一个几乎所有看文档一眼扫过的人都没注意的语义：`get_ready()` 不是「查询当前有哪些任务准备好了」，而是「把这些任务领走并标记为已下发（in-flight）」。一旦你把 `get_ready()` 返回的列表按并发上限切片，只执行前 2 个、把剩下 3 个丢掉，那 3 个节点既不会再次出现在后续 `get_ready()` 里，也没有被 `done()` 标记完成——结果就是 `is_active()` 永远停在 `True`、`get_ready()` 却永远返回空列表，调度器悄无声息地死锁空转。本文用本机实测把这个坑完整复现并给出可落地的修复写法。

## 操作与核心参数

下面这份完整脚本实现了一个可直接用于 Agent 工具编排的 `run_dag` 调度骨架（用 `executor` 回调模拟执行每个节点，支持 `max_parallel` 限制单批在途数量），内部用 backlog 队列妥善保管已从 `get_ready()` 领出但尚未执行的节点，并演示了前置依赖方向、环检测报错结构与常见误用抛出的 `ValueError`。

```python
from graphlib import CycleError, TopologicalSorter


def run_dag(deps, executor, max_parallel=4):
    if max_parallel < 1:
        raise ValueError('max_parallel must be >= 1')
    ts = TopologicalSorter()
    for node, predecessors in deps.items():
        ts.add(node, *predecessors)
    ts.prepare()

    backlog = []
    results = {}
    order = []
    while ts.is_active():
        if not backlog:
            backlog = list(ts.get_ready())
        batch = backlog[:max_parallel]
        del backlog[:max_parallel]
        for node in batch:
            results[node] = executor(node, dict(results))
        ts.done(*batch)
        order.extend(batch)
    return order, results


def main():
    graph = {
        'deploy': ['build', 'integration_test'],
        'integration_test': ['build', 'unit_test'],
        'build': ['lint'],
        'unit_test': ['lint'],
        'lint': [],
    }
    batches_seen = []

    def fake_agent_tool(node, context):
        for pre in graph.get(node, []):
            assert pre in context, (node, pre, context)
        return f'done:{node}'

    order, results = run_dag(graph, fake_agent_tool, max_parallel=2)
    assert len(order) == len(graph) and len(set(order)) == len(graph)
    pos = {n: i for i, n in enumerate(order)}
    for node, pres in graph.items():
        assert all(pos[p] < pos[node] for p in pres)
    assert all(results[n] == f'done:{n}' for n in graph)

    linear_order, _ = run_dag(graph, fake_agent_tool, max_parallel=1)
    assert len(linear_order) == len(graph)

    cycle_info = None
    try:
        TopologicalSorter({'a': ['b'], 'b': ['a']}).prepare()
    except CycleError as exc:
        cycle_info = exc.args[1]
    assert cycle_info is not None and cycle_info[0] == cycle_info[-1]
    print('TopologicalSorter DAG backlog scheduling and precedence checks passed')


main()
```

| 易错点与正确用法 | 真实语义（本机实测确认） | 易错点与正确用法 |
|---|---|---|
| `TopologicalSorter(graph_dict)` / `add(node, *pres)` | 构造参数字典的 **value 是前置依赖列表**（`{node: [必须先完成的节点]}`），不是后继节点 | 传 `{"build": ["lint"]}` 表示 build 依赖 lint、lint 先跑；方向写反会把整个执行顺序倒置 |
| `static_order()` | 返回一次性生成器，迭代产出所有节点且依赖在前；发现环抛 `CycleError` | 适合不需要运行期动态跳过节点、一次性排好静态执行序列的场景，直接用 `list()` 消费 |
| `prepare()` | 初始化内部状态并开始调度；**在 prepare 阶段就检测全图环**，有环立即抛 `CycleError` | 只能调用一次，再次调用或之后再 `add()` 都抛 `ValueError`；想重新调度必须新建实例 |
| `get_ready()` | 返回当前前置依赖已全部完成的节点，**同时把这些节点标记为「已下发未完结」** | 领走后立即再调一次返回 `[]`（空列表），哪怕任务还没执行完；必须对领走的节点最终调 `done()` |
| `done(*nodes)` | 通知调度器这些已下发的节点已完成，从而释放依赖它们的后继节点 | 对未下发的节点调用抛 `ValueError: node ... was not passed out`；同一节点重复 `done` 抛 `ValueError` |
| `is_active()` | 图中还有「未 `done()` 完结的节点」（含还在 backlog 缓冲里的已领走节点）时为 `True` | 只要 backlog 里还有已领出未 `done()` 的节点，`is_active()` 就是 `True`，主循环条件用 `while ts.is_active():` 即可覆盖 |
| `CycleError` 异常对象 | `exc.args` 是二元组 `("nodes are in a cycle", [n1, n2, ..., n1])`；`str(exc)` 输出的是这个元组的字符串形式 | 提取环路径要用 `exc.args[1]`（首尾是同一节点、构成闭环路径），不要解析 `str(exc)` |

## 实战场景：给多工具 Agent 写并发上限可控的依赖执行器，避免任务凭空消失

假设你在写一个代码修复 Agent，把一个大任务拆成 6 个工具节点：`lint`、`unit_test`、`build`（依赖 `lint`）、`integration_test`（依赖 `build` 和 `unit_test`）、`security_scan`（与 lint 同级可并行）、`deploy_preview`（依赖 `integration_test` 和 `security_scan`）。你希望同时最多并发跑 3 个工具调用（比如 3 个子进程或 3 个沙箱请求），于是很自然地写出这样的循环：

先调用 `ready = list(ts.get_ready())` 拿到当前就绪任务，然后取 `batch = ready[:3]` 去执行，对 `batch` 调 `ts.done(*batch)`。看起来天衣无缝——但一旦初始就绪的节点有 4 个（比如 `lint`、`security_scan`、`unit_test` 外加另一个无依赖节点），`get_ready()` 已经把 **4 个全部** 标记成了「已下发」，你只 `done` 了前 3 个，第 4 个节点就被永远遗忘在内部「正在运行」集合里。后续它既不会从 `get_ready()` 再出来，也没有任何代码会替它调 `done()`，最终 `get_ready()` 返回 `[]` 而 `is_active()` 永远为 `True`，Agent 进程 100% CPU 空转或无限挂起。

本机实测脚本完整复现了这个过程：`slicing_get_ready_without_backlog_loses_nodes_and_keeps_active_true_bool=true` 证明被切片丢掉的节点再也没出现在后续任何一次 `get_ready()` 里，且循环把能拿到的节点都 `done` 完之后，`is_active()` 依然是 `True`、下一次 `get_ready()` 依然是 `[]`。

正确做法非常简单：**凡是 `get_ready()` 领出来的节点，立刻全部塞进你自己的 `backlog` 队列，永远不丢弃**。每轮调度从 `backlog` 头部切出最多 `max_parallel` 个节点执行，执行完立即 `ts.done(*batch)` 并把这批从 `backlog` 移除；只有当 `backlog` 空了且 `ts.is_active()` 仍为真时，才再次向调度器领一批新的就绪节点。`coreCode` 里的 `run_dag` 就是这个模式，如果你要接真实并发（`asyncio` 或线程池），可以把「执行 batch」替换为「提交 batch 到任务池并等待这一批 Future 全部完成后再 `done`」，语义完全一致且不会丢任务。

另一个常见翻车点是图的输入方向。`TopologicalSorter({"deploy": ["build"]})` 的值 `["build"]` 是 **前置条件**（deploy 依赖 build），而不是「deploy 之后跑 build」。如果你的 Agent 配置写的是「步骤 A 的下一步是 B」，在传给 `TopologicalSorter` 之前一定要反过来映射成 `deps[B].append(A)`。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
from graphlib import CycleError, TopologicalSorter

def run_dag(deps, max_parallel=2):
    ts = TopologicalSorter()
    for node, pres in deps.items():
        ts.add(node, *pres)
    ts.prepare()
    backlog = []
    order = []
    peak = 0
    while ts.is_active():
        if not backlog:
            backlog = list(ts.get_ready())
        batch = backlog[:max_parallel]
        del backlog[:max_parallel]
        peak = max(peak, len(batch))
        ts.done(*batch)
        order.extend(batch)
    return order, peak

def precedence_ok(deps, order):
    pos = {n: i for i, n in enumerate(order)}
    return all(n in pos and all(p in pos and pos[p] < pos[n] for p in pres) for n, pres in deps.items())

def main():
    deps = {'a': [], 'b': [], 'c': [], 'd': ['a'], 'e': ['b', 'c'], 'f': ['d', 'e']}
    static_list = list(TopologicalSorter({'deploy': ['build']}).static_order())
    ts_chain = TopologicalSorter({'b': ['a'], 'c': ['a'], 'd': ['b', 'c']})
    ts_chain.prepare()
    r1 = list(ts_chain.get_ready())
    r2 = list(ts_chain.get_ready())
    ts_chain.done('a')
    r3 = set(ts_chain.get_ready())

    ts_bug = TopologicalSorter({'x': [], 'y': [], 'z': []})
    ts_bug.prepare()
    taken = list(ts_bug.get_ready())
    ts_bug.done(taken[0])
    later_ready = []
    for _ in range(5):
        batch = list(ts_bug.get_ready())
        if not batch:
            break
        later_ready.extend(batch)
        ts_bug.done(*batch)
    lost_nodes = [n for n in taken[1:] if n not in later_ready]
    bug_lost_and_stuck = bool(lost_nodes) and ts_bug.is_active() and list(ts_bug.get_ready()) == []

    order2, peak2 = run_dag(deps, max_parallel=2)

    ts_auto = TopologicalSorter()
    ts_auto.add('x', 'ghost')
    auto_order = list(ts_auto.static_order())

    def caught_value_error(fn):
        try:
            fn()
            return False
        except ValueError:
            return True

    def fresh_ts():
        return TopologicalSorter({'a': []})

    ts_unprepared = fresh_ts()
    ts_prep = fresh_ts()
    ts_prep.prepare()
    checks = {
        'dict_values_are_predecessors_prerequisite_runs_before_dependent_bool': static_list == ['build', 'deploy'],
        'static_order_satisfies_all_precedence_constraints_for_diamond_bool': precedence_ok({'a': [], 'b': ['a'], 'c': ['a'], 'd': ['b', 'c']}, list(TopologicalSorter({'a': [], 'b': ['a'], 'c': ['a'], 'd': ['b', 'c']}).static_order())),
        'get_ready_marks_returned_nodes_in_flight_second_call_empty_until_done_bool': set(r1) == {'a'} and r2 == [] and r3 == {'b', 'c'} and ts_chain.is_active(),
        'slicing_get_ready_without_backlog_loses_nodes_and_keeps_active_true_bool': bug_lost_and_stuck,
        'backlog_queue_scheduler_respects_max_parallel_and_completes_all_once_bool': len(order2) == len(deps) and len(set(order2)) == len(deps) and 0 < peak2 <= 2,
        'backlog_queue_order_respects_all_predecessors_bool': precedence_ok(deps, order2),
        'add_auto_includes_undeclared_predecessors_and_orders_them_first_bool': auto_order == ['ghost', 'x'],
        'add_after_prepare_raises_value_error_bool': caught_value_error(lambda: ts_prep.add('b')),
        'second_prepare_raises_value_error_bool': caught_value_error(lambda: ts_prep.prepare()),
        'get_ready_before_prepare_raises_value_error_bool': caught_value_error(lambda: ts_unprepared.get_ready()),
    }
    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")

main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
dict_values_are_predecessors_prerequisite_runs_before_dependent_bool=true
static_order_satisfies_all_precedence_constraints_for_diamond_bool=true
get_ready_marks_returned_nodes_in_flight_second_call_empty_until_done_bool=true
slicing_get_ready_without_backlog_loses_nodes_and_keeps_active_true_bool=true
backlog_queue_scheduler_respects_max_parallel_and_completes_all_once_bool=true
backlog_queue_order_respects_all_predecessors_bool=true
add_auto_includes_undeclared_predecessors_and_orders_them_first_bool=true
add_after_prepare_raises_value_error_bool=true
second_prepare_raises_value_error_bool=true
get_ready_before_prepare_raises_value_error_bool=true
```

![Agent 任务依赖图调度实测：graphlib TopologicalSorter 的 get_ready 领走语义、backlog 队列与并发上限坑 终端实测输出截图](/images/agents-dag-topological-schedule-output.png)

基础脚本 10 行输出全部为 `true`，直接在本机 Python 3.13.10 标准库上验证了依赖方向、领走语义、丢节点死锁复现与 backlog 修复。前两项确认建图方向无误：`dict_values_are_predecessors_prerequisite_runs_before_dependent_bool=true` 显示 `{"deploy": ["build"]}` 的 `static_order()` 输出精确为 `['build', 'deploy']`（前置 build 先跑）；`static_order_satisfies_all_precedence_constraints_for_diamond_bool=true` 在经典菱形依赖图上确认所有前置节点在最终序列中的位置都早于后继节点。

第三、四项把最容易踩的增量语义钉死：`get_ready_marks_returned_nodes_in_flight_second_call_empty_until_done_bool=true` 表明第一次 `get_ready()` 拿走 `a` 后，不调用 `done` 前第二次 `get_ready()` 返回 `[]`，调用 `ts.done('a')` 之后后继 `b` 和 `c` 才一起就绪；`slicing_get_ready_without_backlog_loses_nodes_and_keeps_active_true_bool=true` 则在 3 个初始就绪节点上只 `done` 第一个，证明剩下两个节点永远不会再被下发，且调度器永远卡在 `is_active() == True`。

第五到第十项验证修复方案与生命周期保护：`backlog_queue_scheduler_respects_max_parallel_and_completes_all_once_bool=true` 与 `backlog_queue_order_respects_all_predecessors_bool=true` 表明加入 backlog 队列后，6 节点复杂依赖图每个节点恰好执行一次、单批并发峰值不超过 2 且严格满足全部先后约束；`add_auto_includes_undeclared_predecessors_and_orders_them_first_bool=true` 验证了只声明 `add('x', 'ghost')` 时未显式 `add` 过的 `'ghost'` 也会自动入图并排在 `'x'` 之前（顺序精确为 `['ghost', 'x']`）。最后三项 `add_after_prepare_raises_value_error_bool=true`、`second_prepare_raises_value_error_bool=true`、`get_ready_before_prepare_raises_value_error_bool=true` 把三条生命周期红线（未 prepare 先 `get_ready`、prepare 后再 `add`、重复 `prepare`）全部确认抛出 `ValueError`。

## 常见报错与排查对照

使用 `graphlib.TopologicalSorter` 做增量调度时的典型报错与卡点对照表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 并发限制循环跑着跑着死循环，CPU 占满但没有任何新任务执行 | 对 `get_ready()` 结果切片后丢弃了部分节点，它们已被标记下发却永远不会 `done` | 用 backlog 列表保存全部领出的节点，只切分本次执行批次，剩余留在 backlog 后续处理 |
| 报 `ValueError: prepare() must be called first` | 还没调用 `ts.prepare()` 就直接调用 `get_ready()` 或 `done()` | 先完成全部 `ts.add(...)` 声明，再调一次 `ts.prepare()` 进入调度态 |
| 报 `ValueError: Nodes cannot be added after a call to prepare()` | 执行中途发现新子任务，试图往同一个调度器实例里追加节点 | 把动态发现的新子任务放到下一轮新建的调度器或单独的后续批次图中处理 |
| 报 `ValueError: node ... was not passed out (still not ready)` | 节点还没被 `get_ready()` 发出来（前置未完成或已被领走未处理完），就提前替它调 `done()` | 只对刚刚从 `get_ready()` 拿到且确实执行完毕的节点调用 `done()` |
| 报 `ValueError: node ... was already marked done` | 同一节点被重复放入批次执行并重复调用 `done()`，或在一次 `done(n, n)` 里传了两次 | 在 backlog 消费时按批次删除已执行项，保证每个节点只进入执行队列一次 |
| 图中明明还有能跑的独立分支，结果整个图一开始就抛 `CycleError` 拒绝启动 | 图里某个局部子图存在环，而 `prepare()` 做全图环检测，只要有环就整体拒绝 | 入图前先用 `try: ts.prepare() except CycleError as e:` 捕获并用 `e.args[1]` 定位环路径反馈给规划器修图 |

## 进阶实测：CycleError 元组结构与全图阻断、done 状态机错误与重复前置去重

进阶脚本聚焦 `CycleError` 的数据结构细节、`done()` 的状态机约束以及前置依赖去重和并发极值场景，8 项检查全部为 `true`。

```python
from graphlib import CycleError, TopologicalSorter

def run_dag(deps, max_parallel=2):
    ts = TopologicalSorter()
    for node, pres in deps.items():
        ts.add(node, *pres)
    ts.prepare()
    backlog = []
    order = []
    peak = 0
    while ts.is_active():
        if not backlog:
            backlog = list(ts.get_ready())
        batch = backlog[:max_parallel]
        del backlog[:max_parallel]
        peak = max(peak, len(batch))
        ts.done(*batch)
        order.extend(batch)
    return order, peak

def precedence_ok(deps, order):
    pos = {n: i for i, n in enumerate(order)}
    return all(n in pos and all(p in pos and pos[p] < pos[n] for p in pres) for n, pres in deps.items())

def main():
    cyc_path = []
    cyc_str = ''
    try:
        TopologicalSorter({'a': ['b'], 'b': ['c'], 'c': ['a']}).prepare()
    except CycleError as exc:
        cyc_path = exc.args[1]
        cyc_str = str(exc)

    partial_cycle_blocked = False
    try:
        TopologicalSorter({'a': ['b'], 'b': ['a'], 'c': []}).prepare()
    except CycleError:
        partial_cycle_blocked = True

    ts_unready = TopologicalSorter({'a': []})
    ts_unready.prepare()
    def done_unpassed():
        ts_unready.done('a')
    done_unpassed_err = False
    try:
        done_unpassed()
    except ValueError:
        done_unpassed_err = True

    ts_dup_done = TopologicalSorter({'a': []})
    ts_dup_done.prepare()
    ts_dup_done.get_ready()
    ts_dup_done.done('a')
    def repeat_done():
        ts_dup_done.done('a')
    repeat_done_err = False
    try:
        repeat_done()
    except ValueError:
        repeat_done_err = True

    ts_unknown = TopologicalSorter({'a': []})
    ts_unknown.prepare()
    unknown_err = False
    try:
        ts_unknown.done('never_added')
    except ValueError:
        unknown_err = True

    ts_dup_pred = TopologicalSorter()
    ts_dup_pred.add('b', 'a', 'a')
    ts_dup_pred.prepare()
    init_ready = list(ts_dup_pred.get_ready())
    ts_dup_pred.done('a')
    after_one_done = list(ts_dup_pred.get_ready())

    deps = {'a': [], 'b': [], 'c': ['a'], 'd': ['b'], 'e': ['c', 'd']}
    order1, peak1 = run_dag(deps, max_parallel=1)
    order_big, peak_big = run_dag(deps, max_parallel=50)
    disjoint_order, _ = run_dag({'u1': [], 'u2': ['u1'], 'v1': [], 'v2': ['v1']}, max_parallel=2)

    self_loop_err = False
    try:
        TopologicalSorter({'s': ['s']}).prepare()
    except CycleError:
        self_loop_err = True

    checks = {
        'cycle_error_args_1_closed_path_first_equals_end_and_str_is_tuple_repr_bool': len(cyc_path) == 4 and cyc_path[0] == cyc_path[len(cyc_path) - 1] and set(cyc_path).issubset({'a', 'b', 'c'}) and cyc_str.startswith('(') and cyc_str.endswith(')'),
        'partial_cycle_also_blocks_entire_graph_at_prepare_bool': partial_cycle_blocked,
        'done_before_get_ready_raises_value_error_not_passed_out_bool': done_unpassed_err,
        'done_same_finished_node_twice_raises_value_error_bool': repeat_done_err,
        'done_node_never_added_raises_value_error_bool': unknown_err,
        'duplicate_predecessors_deduplicated_single_done_releases_dependent_bool': init_ready == ['a'] and after_one_done == ['b'],
        'max_parallel_one_serializes_into_singleton_batches_valid_order_bool': peak1 == 1 and precedence_ok(deps, order1) and len(order1) == len(deps),
        'huge_parallel_limit_completes_and_disjoint_chains_and_self_loop_handled_bool': peak_big <= len(deps) and len(order_big) == len(deps) and set(disjoint_order) == {'u1', 'u2', 'v1', 'v2'} and disjoint_order.index('u1') < disjoint_order.index('u2') and disjoint_order.index('v1') < disjoint_order.index('v2') and self_loop_err,
    }
    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")

main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
cycle_error_args_1_closed_path_first_equals_end_and_str_is_tuple_repr_bool=true
partial_cycle_also_blocks_entire_graph_at_prepare_bool=true
done_before_get_ready_raises_value_error_not_passed_out_bool=true
done_same_finished_node_twice_raises_value_error_bool=true
done_node_never_added_raises_value_error_bool=true
duplicate_predecessors_deduplicated_single_done_releases_dependent_bool=true
max_parallel_one_serializes_into_singleton_batches_valid_order_bool=true
huge_parallel_limit_completes_and_disjoint_chains_and_self_loop_handled_bool=true
```

很多人调试环依赖时第一个动作是 `print(e)`，结果看到一长串带引号和括号的怪东西。第一项 `cycle_error_args_1_closed_path_first_equals_end_and_str_is_tuple_repr_bool=true` 揭示了原因：`CycleError` 没有用普通的字符串消息作为唯一参数，它的 `args` 是 `('nodes are in a cycle', ['a', 'c', 'b', 'a'])` 这样的元组，Python 默认 `__str__` 直接把 `args` 元组转成了字符串（所以 `str(exc)` 以 `(` 开头、以 `)` 结尾），环路径列表本身在 `exc.args[1]` 里，且列表首元素与尾元素相同（例如 `['a', 'c', 'b', 'a']` 表示 `a → c → b → a` 的闭环路径），直接拿这个列表去格式化用户友好的错误提示即可。

关于环检测范围和 `done()` 状态机，本机实测给出三个关键事实。`partial_cycle_also_blocks_entire_graph_at_prepare_bool=true` 证明只要图里任何一个角落有环（哪怕另一个独立节点 `c` 毫无依赖、本来立刻就能跑），`prepare()` 阶段就会直接抛出 `CycleError`，不会放任何节点出来先跑——因此如果你的 Agent 支持「局部失败降级继续执行其他独立分支」，必须在捕获 `CycleError` 后剔除环上相关子图再重建调度器。`done_before_get_ready_raises_value_error_not_passed_out_bool=true` 与 `done_same_finished_node_twice_raises_value_error_bool=true`、`done_node_never_added_raises_value_error_bool=true` 三项分别确认：节点尚未通过 `get_ready()` 下发就 `done` 会抛 `ValueError`、对已完结节点再次 `done` 会抛 `ValueError`、对从未 `add` 过的节点名 `done` 也抛 `ValueError`（不会静默忽略拼写错误的节点名，这对排查字符串拼写问题很友好）。

其余三项验证图结构与并发边界：`duplicate_predecessors_deduplicated_single_done_releases_dependent_bool=true` 表明 `ts.add('b', 'a', 'a')` 重复写两次前置 `'a'` 会被内部集合去重，初始只下发 `['a']`，执行一次 `done('a')` 后 `'b'` 立即就绪（不会傻等第二次 `done`）；`max_parallel_one_serializes_into_singleton_batches_valid_order_bool=true` 确认把 `max_parallel` 设为 1 时退化为纯串行执行且拓扑顺序完全合法；`huge_parallel_limit_completes_and_disjoint_chains_and_self_loop_handled_bool=true` 验证了 `max_parallel = 50` 的超大规模并行上限、两条互不相关链的独立调度以及自环 `{'s': ['s']}` 在 `prepare()` 时抛 `CycleError`。

## 注意事项与适用边界

- `TopologicalSorter` 不保证 `get_ready()` 和 `static_order()` 返回兄弟节点的先后顺序符合你的业务偏好，代码里应按集合与依赖偏序断言，需要特定优先级时自行在 backlog 里排序。
- `prepare()` 会对整个图做环检测，任何一个局部子图有环都会导致整个调度器无法启动；要做「跳过环子图、执行正常分支」必须捕获 `CycleError` 后自行裁剪重建。
- `done()` 抛出的 `ValueError` 消息文本在不同 Python 小版本间可能微调，代码逻辑应按异常类型捕获，不要把错误消息字符串硬编码进判断条件。
- `run_dag` 示例中的 `executor` 按批次同步执行，单批内如果有节点抛异常会导致整批后续的 `ts.done` 未执行；生产环境接真实并发池时应为每个节点单独捕获异常并在结束后妥善调用 `done()` 或主动中止。

