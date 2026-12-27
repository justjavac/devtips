---
title: graphlib 拓扑排序器实测：get_ready 消费式领取与环检测陷阱
slug: python-graphlib-topological-sorter-cycles
summary: graphlib 拓扑器：get_ready 领取即清空，done 只认在途节点，环路径在 args[1]
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-04'
publishedAt: '2026-09-04'
tags:
- python
- stdlib
- graphlib
- dag
---

Python 标准库 graphlib 的 TopologicalSorter 是一个边执行边汇报进度的依赖调度状态机，本文在 Python 3.13.10 上实测它的生命周期门禁、消费式领取语义、done 异常边界与 CycleError 负载结构。

很多脚本拿到「任务之间有先后依赖」的需求时，第一反应是自己写一遍 Kahn 算法，把入度为 0 的节点放进列表、循环弹出再削减后继入度，最后得到一个静态排好的顺序列表。这样做在一次性打印执行顺序时够用，但一旦任务需要并发交给多个 worker 执行、完成回调异步到达、或者执行中途需要判断「现在还有没有活可领、整体是否已经结束」，手写列表就开始失控。TopologicalSorter 把这些状态拆成了明确的方法契约：先用 add 或构造函数登记依赖图，调用 prepare 冻结图结构并做环检测，之后反复用 get_ready 领取当前可执行的批次、任务完成后调 done 汇报，期间用 is_active 判断状态机是否仍有进展。它的内部实现并不神秘，Python 3.13 源码里靠每个节点的 npredecessors 计数器加上两个特殊标记值（负一表示已派发未汇报，负二表示已完成）就能精确追踪每个节点的去向。

最容易踩坑的地方，是把 get_ready 当成「查询当前待办列表」的幂等接口。实测里第一次调用拿到就绪元组后，紧接着不调 done 再调一次，返回的是空元组，而 is_active 依然为真；在菱形依赖图里只完成了一半前置任务时，同样会出现 get_ready 为空但 is_active 为真的中间态。把 get_ready 的空返回值误读成「全部跑完了」，或者用 while get_ready 把消费动作塞进循环条件，都会导致任务被悄悄漏跑。另一个反直觉点是方法之间的隐含顺序约束：prepare 之前调 is_active、get_ready、done 全部抛 ValueError，prepare 之后连 add 新节点都会抛 ValueError，连看似无害的 bool(ts) 也会先检查是否 prepare 过。

环处理与一次性排序也有专门的契约细节。add 阶段完全不查环，互相依赖或自环都能安静登记成功，直到 prepare 或首次迭代 static_order 才抛 CycleError，而且 CycleError 是 ValueError 的子类，异常对象 args 的第二个元素不是消息文本而是闭合的环路径列表。本文只聚焦这个标准库类的状态机规则本身，通过纯内存图实验把这些边界逐条钉死，帮助你写出不漏节点、不死循环、遇到环能立刻定位依赖链的调度代码，并与全站偏业务编排的 Agent DAG 文章区分开来。

## 操作与核心参数

下面这段核心代码在纯内存里依次演示四件事：未 prepare 就访问状态接口抛 ValueError 的门禁，菱形依赖中 get_ready 第一次领走就绪节点后立刻变空、部分 done 不解锁汇合节点，以及三类错误 done 的异常捕获；最后演示 static_order 一次性拿顺序和 prepare 抛 CycleError 时从 args[1] 取环路径列表，输出均为固定英文节点与布尔值。

```python
from graphlib import TopologicalSorter, CycleError


def is_val_err(fn):
    try:
        fn()
        return False
    except ValueError:
        return True


g = {'a': [], 'b': ['a'], 'c': ['a'], 'd': ['b', 'c']}
ts = TopologicalSorter(g)
gate_ok = is_val_err(lambda: ts.is_active()) and is_val_err(lambda: ts.get_ready()) and is_val_err(lambda: ts.done('a'))
print('before_prepare_valueerror_gates:', gate_ok)

ts.prepare()
r1 = ts.get_ready()
r2 = ts.get_ready()
print('first_ready:', sorted(r1), 'immediate_second:', r2)

ts.done('a')
b2 = ts.get_ready()
print('after_done_a_batch:', sorted(b2))

ts.done('b')
print('only_b_done_active_and_ready:', ts.is_active(), ts.get_ready())

ts.done('c')
b3 = ts.get_ready()
ts.done(*b3)
print('all_done_active_and_ready:', ts.is_active(), ts.get_ready())

t2 = TopologicalSorter({'a': []})
t2.prepare()
t2.get_ready()
t2.done('a')
t3 = TopologicalSorter({'y': []})
t3.prepare()
misuse = is_val_err(lambda: t2.done('a')) and is_val_err(lambda: t2.done('zzz')) and is_val_err(lambda: t3.done('y'))
print('done_misuse_valueerrors:', misuse)

chain = {'build': [], 'test': ['build'], 'pack': ['test']}
print('static_order_chain:', list(TopologicalSorter(chain).static_order()))

cyc = TopologicalSorter({'a': ['b'], 'b': ['a']})
try:
    cyc.prepare()
except CycleError as e:
    print('cycle_error:', type(e).__name__, 'args_len:', len(e.args), 'path_is_list:', isinstance(e.args[1], list), 'ab_in_path:', 'a' in e.args[1] and 'b' in e.args[1])
```

| 实测行为与边界 | 作用与默认行为 | 实测行为与边界 |
|---|---|---|
| `TopologicalSorter(graph)` | 构造函数接受可选字典，键为节点、值为前置依赖可迭代对象，省略时创建空图 | 默认 graph 参数为 None；内部逐个调用 `add`，前置依赖里的未登记节点也会自动进入图 |
| `add(node, *predecessors)` | 登记一个节点及它的零个或多个前置依赖，所有节点与前置都必须可哈希 | 返回 `None`；多次调用合并前置计数；传未解包列表会抛 `TypeError`；`prepare` 后调用抛 `ValueError` |
| `prepare()` | 冻结图结构，收集初始就绪节点并执行一次深度优先环检测 | 无环时返回 `None`；有环抛 `CycleError` 但已初始化就绪池；重复调用抛 `ValueError` |
| `get_ready()` | 打包返回当前全部就绪节点，返回类型固定为 `tuple` | 属于消费式领取：节点立即转入已派发状态，不汇报完成前再次调用返回空元组 `()` |
| `done(*nodes)` | 把一个或多个已由 `get_ready` 派发出去的节点标记为完成 | 返回 `None`；零参数调用不做事；重复、未知或未派发节点抛 `ValueError`；批量调用中途出错会留下部分生效结果 |
| `is_active()` | 判断状态机是否还有未完成任务或待领取节点，返回布尔值 | 未完成派发数大于已完成数或就绪池非空时为 `True`；`bool(ts)` 直接等价于它，未 `prepare` 均抛 `ValueError` |
| `static_order()` | 返回生成器，按拓扑先后关系惰性产出全部节点的迭代序列 | 内部自行调用 `prepare` 并驱动 `get_ready`/`done`；无需手动 `prepare`；已 `prepare` 的实例调用会抛 `ValueError` |
| `CycleError` | `ValueError` 的子类，在 `prepare` 或 `static_order` 检测到环时抛出 | `args` 长度恒为 2：`args[0]` 为英文描述文本，`args[1]` 为首尾节点重复的闭合环路径 `list` |

## 按依赖就绪批次驱动构建与测试流水线

设想你在写一个本地增量构建与检查脚本：步骤包括生成代码、编译核心包、运行静态检查、打包产物，依赖关系是静态检查与编译都依赖代码生成完成，打包必须等编译和静态检查两者都成功。用 TopologicalSorter 建模时，把每个步骤名作为节点、把它的前置步骤作为 predecessors 传入，add 完成后调用一次 prepare。随后进入调度主循环：只要 is_active 返回真，就调用 get_ready 取出当前可以启动的全部步骤名，把这些步骤提交给你的任务执行函数或工作线程池。注意这里循环条件必须写 is_active，绝不能写 while ts.get_ready，因为 get_ready 会把领到的任务从待领取池里一次性拿走，拿空了就返回空元组。

在单线程同步版本里，每次领到的批次可以逐个执行完立即调用 done 再进入下一轮，这正好对应源码里 static_order 的内部循环骨架。在异步或多线程 worker 版本里，当某一轮 get_ready 返回空元组而 is_active 仍为真时，说明还有已派发出去的任务正在别的线程里跑，此时正确动作是等待任务完成队列或事件通知，收到结果后再调用 done 并回到循环开头领取新解锁的节点，而不是空转 CPU 或直接 break 退出。如果任何环节可能拼错依赖形成循环，建议在 prepare 外层单独捕获 graphlib.CycleError，先打印 e.args[1] 里的闭合环路径定位是哪几个步骤互相卡住，然后中止本轮调度并重新建图排查，不要把除 CycleError 以外的普通 ValueError 也一起吞掉。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import inspect
import graphlib
from graphlib import TopologicalSorter, CycleError


def safe(fn):
    try:
        return bool(fn())
    except Exception:
        return False


def raises_exact(exc_type, fn, msg_part=None):
    try:
        fn()
    except Exception as e:
        if type(e) is not exc_type:
            return False
        if msg_part is not None and msg_part not in str(e):
            return False
        return True
    return False


def topo_respects(order, graph):
    pos = {n: i for i, n in enumerate(order)}
    for node, preds in graph.items():
        if node not in pos:
            return False
        for p in preds:
            if p not in pos or pos[p] >= pos[node]:
                return False
    return True


def check_api_types_and_signatures():
    return (
        issubclass(CycleError, ValueError)
        and issubclass(CycleError, Exception)
        and str(inspect.signature(TopologicalSorter.add)) == '(self, node, *predecessors)'
        and str(inspect.signature(TopologicalSorter)) == '(graph=None)'
        and str(inspect.signature(TopologicalSorter.__init__)) == '(self, graph=None)'
        and issubclass(CycleError, Exception)
    )


def check_add_returns_none_and_merges():
    ts = TopologicalSorter()
    r1 = ts.add('cook', 'buy')
    r2 = ts.add('eat', 'cook')
    r3 = ts.add('cook', 'shop')
    if not (r1 is None and r2 is None and r3 is None):
        return False
    ts.prepare()
    first = sorted(ts.get_ready())
    ts.done('buy', 'shop')
    second = ts.get_ready()
    ok_merge = (first == ['buy', 'shop'] and second == ('cook',))
    g = {'eat': ['cook'], 'cook': ['buy'], 'buy': []}
    order = tuple(TopologicalSorter(g).static_order())
    return ok_merge and len(order) == 3 and topo_respects(order, g)


def check_list_predecessor_typeerror_vs_unpack():
    bad_list = raises_exact(TypeError, lambda: TopologicalSorter().add('n', ['a', 'b']))
    bad_node = raises_exact(TypeError, lambda: TopologicalSorter().add(['n'], 'a'))
    ts = TopologicalSorter()
    ts.add('n', *['a', 'b'])
    ts.prepare()
    ready0 = sorted(ts.get_ready())
    ts.done(*ready0)
    ok_unpack = (ready0 == ['a', 'b'] and ts.get_ready() == ('n',))
    return bad_list and bad_node and ok_unpack


def check_prepare_gate_four_valueerrors():
    ts = TopologicalSorter()
    ts.add('a')
    return (
        raises_exact(ValueError, lambda: ts.is_active(), 'prepare() must be called first')
        and raises_exact(ValueError, lambda: ts.get_ready(), 'prepare() must be called first')
        and raises_exact(ValueError, lambda: ts.done('a'), 'prepare() must be called first')
        and raises_exact(ValueError, lambda: bool(ts), 'prepare() must be called first')
    )


def check_get_ready_consumes_tuple():
    ts = TopologicalSorter({'a': []})
    if ts.prepare() is not None:
        return False
    active0 = ts.is_active() and bool(ts)
    r1 = ts.get_ready()
    r2 = ts.get_ready()
    r3 = ts.get_ready()
    mid_active = ts.is_active()
    ts.done('a')
    return (
        active0
        and type(r1) is tuple and sorted(r1) == ['a']
        and r2 == () and type(r2) is tuple
        and r3 == ()
        and mid_active
        and (not ts.is_active())
        and ts.get_ready() == ()
    )


def check_diamond_partial_completion_waits():
    g = {'a': [], 'b': ['a'], 'c': ['a'], 'd': ['b', 'c']}
    ts = TopologicalSorter(g)
    ts.prepare()
    b1 = ts.get_ready()
    ts.done('a')
    b2 = ts.get_ready()
    empty_after_bc = ts.get_ready() == ()
    ts.done('b')
    mid_active = ts.is_active()
    mid_ready = ts.get_ready()
    ts.done('c')
    b_d = ts.get_ready()
    ts.done('d')
    return (
        sorted(b1) == ['a']
        and sorted(b2) == ['b', 'c']
        and empty_after_bc
        and mid_active and mid_ready == ()
        and b_d == ('d',)
        and (not ts.is_active()) and ts.get_ready() == ()
    )


def check_done_three_misuse_valueerrors():
    t1 = TopologicalSorter({'a': []})
    t1.prepare()
    got = t1.get_ready()
    t1.done('a')
    double_ok = got == ('a',) and raises_exact(ValueError, lambda: t1.done('a'), 'already marked done')

    t2 = TopologicalSorter({'a': []})
    t2.prepare()
    unknown_ok = raises_exact(ValueError, lambda: t2.done('zzz'), 'was not added using add()')

    t3 = TopologicalSorter({'solo': []})
    t3.prepare()
    not_fetched_ok = raises_exact(ValueError, lambda: t3.done('solo'), 'not passed out')

    t4 = TopologicalSorter({'b': ['a']})
    t4.prepare()
    t4.get_ready()
    dep_unfinished_ok = raises_exact(ValueError, lambda: t4.done('b'), 'not passed out')
    return double_ok and unknown_ok and not_fetched_ok and dep_unfinished_ok


def check_add_and_prepare_twice_locked_after_prepare():
    ts = TopologicalSorter({'b': ['a']})
    ts.prepare()
    return (
        raises_exact(ValueError, lambda: ts.add('c', 'b'), 'Nodes cannot be added after a call to prepare()')
        and raises_exact(ValueError, lambda: ts.prepare(), 'cannot prepare() more than once')
    )


def check_static_order_topology_and_consumption():
    g = {'build': [], 'lint': ['build'], 'test': ['build'], 'package': ['lint', 'test']}
    ts = TopologicalSorter(g)
    order = tuple(ts.static_order())
    pos = {n: i for i, n in enumerate(order)}
    ok_pos = pos['build'] < pos['lint'] < pos['package'] and pos['build'] < pos['test'] < pos['package']
    return (
        len(order) == 4 and len(set(order)) == 4
        and set(order) == {'build', 'lint', 'test', 'package'}
        and ok_pos
        and (not ts.is_active()) and ts.get_ready() == ()
        and raises_exact(ValueError, lambda: list(ts.static_order()), 'cannot prepare() more than once')
        and raises_exact(ValueError, lambda: ts.done('build'), 'already marked done')
    )


def check_cycle_add_ok_prepare_and_static_raise():
    cyc = TopologicalSorter()
    add_a = cyc.add('a', 'b')
    add_b = cyc.add('b', 'a')
    if not (add_a is None and add_b is None):
        return False
    try:
        cyc.prepare()
        return False
    except Exception as e:
        ok_cyc = (
            type(e) is CycleError
            and isinstance(e, CycleError)
            and isinstance(e, ValueError)
            and len(e.args) == 2
            and isinstance(e.args[0], str) and 'cycle' in e.args[0]
            and type(e.args[1]) is list
            and 'a' in e.args[1] and 'b' in e.args[1]
            and e.args[1][0] == e.args[1][-1]
        )
    self_cyc = TopologicalSorter()
    self_cyc.add('x', 'x')
    self_ok = False
    try:
        tuple(self_cyc.static_order())
    except CycleError as e2:
        self_ok = len(e2.args) == 2 and isinstance(e2.args[1], list) and 'x' in e2.args[1]
    return ok_cyc and self_ok


results = [
    ('api_types_and_signatures', safe(check_api_types_and_signatures)),
    ('add_returns_none_and_merges', safe(check_add_returns_none_and_merges)),
    ('list_predecessor_typeerror_vs_unpack', safe(check_list_predecessor_typeerror_vs_unpack)),
    ('prepare_gate_four_valueerrors', safe(check_prepare_gate_four_valueerrors)),
    ('get_ready_consumes_tuple', safe(check_get_ready_consumes_tuple)),
    ('diamond_partial_completion_waits', safe(check_diamond_partial_completion_waits)),
    ('done_three_misuse_valueerrors', safe(check_done_three_misuse_valueerrors)),
    ('add_and_prepare_locked_after_prepare', safe(check_add_and_prepare_twice_locked_after_prepare)),
    ('static_order_topology_consumption', safe(check_static_order_topology_and_consumption)),
    ('cycle_add_ok_prepare_static_raise', safe(check_cycle_add_ok_prepare_and_static_raise)),
]
assert len(results) == 10 and len({k for k, _ in results}) == 10
all_ok = all(v is True for _, v in results)
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
raise SystemExit(0 if all_ok else 1)
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
api_types_and_signatures=true
add_returns_none_and_merges=true
list_predecessor_typeerror_vs_unpack=true
prepare_gate_four_valueerrors=true
get_ready_consumes_tuple=true
diamond_partial_completion_waits=true
done_three_misuse_valueerrors=true
add_and_prepare_locked_after_prepare=true
static_order_topology_consumption=true
cycle_add_ok_prepare_static_raise=true
```

![graphlib 拓扑排序器实测：get_ready 消费式领取与环检测陷阱 终端实测输出截图](/images/python-graphlib-topological-sorter-cycles-output.png)

前三行分别锁定类型与签名、登记合并规则以及列表传参陷阱。`api_types_and_signatures=true` 确认 CycleError 同时是 ValueError 与 Exception 的子类，add 的签名精确为 `(self, node, *predecessors)`，类的签名默认 graph 参数为 None，`__init__` 签名含 self；因为 CycleError 继承 ValueError，宽口径写 `except ValueError` 也会把环错误一并抓走。`add_returns_none_and_merges=true` 验证连续对同一节点调用 add 不会报错而是追加前置条件：脚本先登记 cook 依赖 buy、再追加依赖 shop，prepare 后第一次 get_ready 必须同时交出 buy 和 shop 两个前置节点，只有两者都 done 之后 cook 才就绪，同时证明只出现在前置参数里、从未单独 add 过的 shop 也会被自动登记进图。`list_predecessor_typeerror_vs_unpack=true` 抓住星号解包细节：add 的第二个参数起是可变位置参数 `*predecessors`，直接把列表 `['a', 'b']` 作为第二个实参传进去，Python 会把整个列表当成一个前置节点对象去查哈希表，于是抛 `TypeError: unhashable type: 'list'`；写成 `ts.add` 配合 `*['a', 'b']` 星号展开才是合法的两个前置依赖，同理把列表当节点本身传入同样触发 TypeError。

接下来三行解释状态门禁与「领取即消费」的核心语义。`prepare_gate_four_valueerrors=true` 验证新建实例只 add 完节点但未调 prepare 时，`is_active()`、`get_ready()`、`done('a')` 以及 `bool(ts)` 四个入口全部抛出精确类型 `ValueError`（不是 CycleError 或其他子类），错误消息统一为 `'prepare() must be called first'`；源码里 `__bool__` 只是简单转调 `is_active`，因此布尔判断也受同一道门禁约束。`get_ready_consumes_tuple=true` 是最容易被误用的一条：prepare 后第一次 `get_ready()` 返回类型恰为 `tuple` 的就绪批次，紧接着不汇报完成连调两次都拿到 `()`，而 `is_active()` 仍为 True。原因在源码里一目了然：get_ready 把 `_ready_nodes` 列表打包成 tuple 后立即执行列表清空，并把每个节点的 `npredecessors` 改写为标记「已派发」的常量负一，同时累加已派发计数 `_npassedout`；这批节点在收到 `done` 之前绝不会再出现在任何一次 get_ready 返回里。`diamond_partial_completion_waits=true` 把这个机制放进菱形依赖图验证：a 完成后 b 和 c 同批解锁，只完成 b 而不完成 c 时，d 的前置计数还差一所以 get_ready 依旧为空，但 c 仍在途未完成使 is_active 保持 True；直到 `done('c')` 之后 get_ready 才精确返回单元素元组 `('d',)`，d 完成后 is_active 与 get_ready 才同时落入结束态。

第七与第八行集中检验 `done` 与 `prepare` 的非法调用边界。`done_three_misuse_valueerrors=true` 一次覆盖了四种典型误操作，全部抛出精确 `ValueError`：第一，对已经完成过的节点重复调用 done，消息含 `'already marked done'`，对应源码里 `npredecessors` 等于标记值负二的分支；第二，对从未出现在图里的未知节点调用 done，消息含 `'was not added using add()'`，因为内部字典查询直接返回 None；第三，节点已经加入图、甚至已经在初始就绪池里，但还没被任何一次 `get_ready()` 真正派发出去就提前调用 done，会命中 `npredecessors` 非负 分支抛出含 `'not passed out'` 的错误消息；第四，前置任务还没 done 的后继节点同样处于 `npredecessors` 非负 状态，提前 done 也会得到同一条 not passed out 错误。也就是说 done 唯一接受的节点状态，就是「被 get_ready 返回过且尚未被 done 标记完成」的在途节点。`add_and_prepare_locked_after_prepare=true` 则说明 prepare 是一条不可逆分界线：prepare 之后再 add 新节点抛 `'Nodes cannot be added after a call to prepare()'`，再调一次 prepare 抛 `'cannot prepare() more than once'`，两条都是精确 `ValueError`。源码实现上用 `_ready_nodes` 是否为 None 作为是否 prepare 过的唯一判据，这条判据在后面进阶脚本的异常后状态分析里还会再次出现。

最后两行覆盖批量排序与环检测。`static_order_topology_consumption=true` 用构建、静态检查、测试、打包四节点图验证一次性拓扑序列：返回的迭代结果转成元组后长度为 4 且去重后仍为 4，没有丢节点也没有重复产出；对并列分支不硬编码谁先谁后，而是建立 `pos` 位置字典检查每条依赖边的前置位置严格小于后继位置，这是对任意合法拓扑序都稳健的判断方式。该检查同时验证 `list(static_order())` 跑完后实例的 `is_active()` 已变 False、`get_ready()` 返回 `()`，再调一次 static_order 因内部重新 prepare 抛 `ValueError`，再对已完成节点 done 也抛 ValueError。`cycle_add_ok_prepare_static_raise=true` 验证环检测时机：先执行两条互相依赖的 add（a 依赖 b、b 依赖 a），两次都正常返回 None 不抛错，直到调用 prepare 才抛出精确 `graphlib.CycleError`；异常满足 `isinstance(e, ValueError)`，`e.args` 长度恰为 2，`args[0]` 是含 cycle 字样的描述串，`args[1]` 是包含 a 和 b 且首尾相等的列表。自环 `add('x', 'x')` 同样登记时不报错，而在消费 `static_order()` 时抛出 CycleError，说明 prepare 与 static_order 两条路径共用同一套 `_find_cycle` 深度优先环检测。

## 常见报错与排查对照

下面这张排查表汇总了在 Python 3.13.10 上使用 TopologicalSorter 时最常见的报错与静默逻辑错误，按异常类型或异常现象定位到对应的源码状态约束和处理方式。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `ValueError: prepare() must be called first` | 在调用 `prepare()` 前调用了 `is_active`、`get_ready`、`done` 或对实例做布尔判断 | 先完成所有 `add` 再显式调一次 `prepare()`，之后才能进入状态查询与领取循环 |
| `ValueError: Nodes cannot be added after a call to prepare()` | 调度已经开始后仍试图向原实例追加节点或前置依赖 | 建图阶段与调度阶段分离；依赖变更时用新图重新构建实例，不要改运行中的实例 |
| `ValueError: cannot prepare() more than once` | 手动 `prepare` 后又调用 `static_order()`，或对同一实例重复 `prepare` | `static_order()` 只用于新建未 prepare 的实例；已手动驱动的实例用 `get_ready` 与 `done` 收尾 |
| `TypeError: unhashable type: list` | 把前置列表未加星号直接作为单个 predecessor 传入，或节点本身用 list/dict | 前置列表用 `add(node, *preds)` 星号解包；节点本身改用字符串、整数或元组等可哈希值 |
| `done` 报 `was not passed out (still not ready)` | 节点尚未经 `get_ready()` 领取，或其前置依赖还没全部 `done` 就提前汇报完成 | 先调 `get_ready()` 拿到该节点再执行；并发回调里核对节点名与派发记录一致 |
| `done` 报 `was already marked done` 或 `was not added` | 重试逻辑重复汇报同一已完成节点，或汇报时拼错了节点名导致查不到键 | 为在途任务维护派发记录集合，回调时按唯一任务标识汇报，捕获前先检查异常分支顺序 |
| `CycleError` 被宽泛分支吞掉或漏掉环上节点 | 把 `except ValueError` 写在 `except CycleError` 前面，或捕获环错后忽略 args[1] 继续跑 | 先写 `except CycleError` 单独处理并打印 `args[1]` 环路径，再写普通 `ValueError` 分支 |
| `get_ready()` 返回空就误判全部完成 | 把消费式领取当成幂等查询，看到空元组直接退出循环导致在途或后续任务丢失 | 外层循环以 `is_active()` 为准；异步并发时遇空批次等待完成事件再 `done` 后重新领取 |

## 进阶：static_order 生成器与环错边界

基础脚本验证了常规调用顺序，进阶脚本进一步读取源码级行为：把 static_order 当生成器逐段消费、提前 close 后对实例的影响，done 的可变位置参数与批量部分生效特性，重复前置依赖在计数器里的真实处理，以及 prepare 抛 CycleError 后继续使用原实例的隐蔽后果。

全部用例在 Python 3.13.10 纯内存中执行，不涉及文件与随机数；对于环路径列表，断言重点是首末节点闭合、成员集合以及相邻节点在前置字典里的真实邻接关系，而不是依赖深度优先遍历起点来写死列表字面顺序，这样在不同插入顺序下依然稳健。

```python
import inspect
from graphlib import TopologicalSorter, CycleError


def safe(fn):
    try:
        return bool(fn())
    except Exception:
        return False


def raises_exact(exc_type, fn, msg_part=None):
    try:
        fn()
    except Exception as e:
        if type(e) is not exc_type:
            return False
        if msg_part is not None and msg_part not in str(e):
            return False
        return True
    return False


def check_static_generator_lazy_prepare():
    ts = TopologicalSorter({'b': ['a']})
    gen = ts.static_order()
    is_gen = inspect.isgenerator(gen)
    not_started = raises_exact(ValueError, lambda: ts.is_active(), 'prepare() must be called first')
    first = next(gen)
    active_mid = ts.is_active()
    rest = list(gen)
    return is_gen and not_started and first == 'a' and active_mid and rest == ['b'] and (not ts.is_active())


def check_static_after_prepare_or_manual_ready_raises():
    t1 = TopologicalSorter({'b': ['a']})
    t1.prepare()
    e1 = raises_exact(ValueError, lambda: list(t1.static_order()), 'cannot prepare() more than once')

    t2 = TopologicalSorter({'b': ['a']})
    t2.prepare()
    first_batch = t2.get_ready()
    e2 = raises_exact(ValueError, lambda: list(t2.static_order()), 'cannot prepare() more than once')
    return e1 and e2 and first_batch == ('a',)


def check_early_close_strands_and_manual_rescue():
    ts = TopologicalSorter({'b': ['a'], 'c': ['b']})
    it = ts.static_order()
    first = next(it)
    close_ret = it.close()
    exhausted = list(it) == []
    active_after_close = ts.is_active()
    ready_after_close = ts.get_ready()
    ts.done(first)
    rescued = sorted(ts.get_ready())
    return (
        first == 'a' and close_ret is None and exhausted
        and active_after_close and ready_after_close == ()
        and rescued == ['b']
    )


def check_done_varargs_batch_and_zero_args():
    t0 = TopologicalSorter({'a': []})
    zero_before_prepare = raises_exact(ValueError, lambda: t0.done(), 'prepare() must be called first')

    ts = TopologicalSorter({'d': ['b', 'c'], 'b': ['a'], 'c': ['a'], 'a': []})
    ts.prepare()
    zero_ret = ts.done()
    still_ready = sorted(ts.get_ready())
    ts.done('a')
    batch_bc = ts.get_ready()
    multi_ret = ts.done('b', 'c')
    after = ts.get_ready()
    return (
        zero_before_prepare and zero_ret is None and still_ready == ['a']
        and sorted(batch_bc) == ['b', 'c'] and multi_ret is None
        and after == ('d',)
    )


def check_done_partial_failure_side_effect():
    ts = TopologicalSorter({'b': ['a']})
    ts.prepare()
    got = ts.get_ready()
    err_ok = raises_exact(ValueError, lambda: ts.done('a', 'zzz'), 'was not added using add()')
    b_ready_despite_err = ts.get_ready()
    second_err = raises_exact(ValueError, lambda: ts.done('a'), 'already marked done')
    return got == ('a',) and err_ok and b_ready_despite_err == ('b',) and second_err


def check_duplicate_predecessor_counter_semantics():
    ts = TopologicalSorter()
    ts.add('x', 'a')
    ts.add('x', 'a')
    ts.prepare()
    r0 = ts.get_ready()
    ts.done('a')
    r1 = ts.get_ready()
    ts.done('x')

    tm = TopologicalSorter()
    tm.add('x', 'a')
    tm.add('x', 'b')
    tm.prepare()
    m0 = sorted(tm.get_ready())
    tm.done('a')
    m1_after_a = tm.get_ready()
    tm.done('b')
    m2_after_b = tm.get_ready()
    return r0 == ('a',) and r1 == ('x',) and m0 == ['a', 'b'] and m1_after_a == () and m2_after_b == ('x',)


def check_cycle_args_closed_adjacency_path():
    g3 = {'b': ['a'], 'c': ['b'], 'a': ['c']}
    ts3 = TopologicalSorter(g3)
    ok3 = False
    try:
        ts3.prepare()
    except CycleError as e:
        path = e.args[1]
        adj = all(path[i] in g3[path[i + 1]] for i in range(len(path) - 1))
        ok3 = (
            len(e.args) == 2 and e.args[0] == 'nodes are in a cycle'
            and type(path) is list and len(path) == 4
            and path[0] == path[-1]
            and set(path) == {'a', 'b', 'c'}
            and adj
        )
    self_ok = False
    try:
        tuple(TopologicalSorter({'x': ['x']}).static_order())
    except CycleError as es:
        self_ok = es.args[1] == ['x', 'x']
    return ok3 and self_ok


def check_multiple_cycles_only_one_reported():
    g = {'a': ['b'], 'b': ['a'], 'c': ['d'], 'd': ['c'], 'solo': []}
    ts = TopologicalSorter(g)
    try:
        ts.prepare()
        return False
    except CycleError as e:
        path = e.args[1]
        fpath = frozenset(path)
        return (
            len(e.args) == 2
            and path[0] == path[-1]
            and fpath in (frozenset({'a', 'b'}), frozenset({'c', 'd'}))
        )


def check_cycle_error_drain_acyclic_prefix_hides_cycle():
    g = {'a': [], 'b': ['a'], 'x': ['y'], 'y': ['x']}
    ts = TopologicalSorter(g)
    caught = False
    try:
        ts.prepare()
    except CycleError as e:
        caught = 'x' in e.args[1] and 'y' in e.args[1] and e.args[1][0] == e.args[1][-1]
    if not caught:
        return False
    b1 = ts.get_ready()
    ts.done(*b1)
    b2 = ts.get_ready()
    ts.done(*b2)
    b3 = ts.get_ready()
    add_after_failed_prepare = raises_exact(ValueError, lambda: ts.add('q'), 'Nodes cannot be added after a call to prepare()')
    return (
        sorted(b1) == ['a'] and b2 == ('b',) and b3 == ()
        and (not ts.is_active()) and (not bool(ts))
        and add_after_failed_prepare
    )


def check_catch_order_and_unhashable_done():
    broad_caught_cycle = False
    try:
        TopologicalSorter({'m': ['n'], 'n': ['m']}).prepare()
    except ValueError as e:
        broad_caught_cycle = isinstance(e, CycleError)

    specific_first = None
    try:
        TopologicalSorter({'m': ['n'], 'n': ['m']}).prepare()
    except CycleError:
        specific_first = 'cycle'
    except ValueError:
        specific_first = 'value'

    non_cycle_value_still_value = False
    t = TopologicalSorter({'a': []})
    t.prepare()
    try:
        t.done('unknown')
    except CycleError:
        non_cycle_value_still_value = False
    except ValueError:
        non_cycle_value_still_value = True

    unhashable_done = raises_exact(TypeError, lambda: t.done(['a']))
    return (
        broad_caught_cycle and specific_first == 'cycle'
        and non_cycle_value_still_value and unhashable_done
    )


results = [
    ('adv_static_generator_lazy_prepare', safe(check_static_generator_lazy_prepare)),
    ('adv_static_after_prepare_raises', safe(check_static_after_prepare_or_manual_ready_raises)),
    ('adv_early_close_strands_rescue', safe(check_early_close_strands_and_manual_rescue)),
    ('adv_done_varargs_and_zero_args', safe(check_done_varargs_batch_and_zero_args)),
    ('adv_done_partial_failure_effect', safe(check_done_partial_failure_side_effect)),
    ('adv_duplicate_pred_counter_semantics', safe(check_duplicate_predecessor_counter_semantics)),
    ('adv_cycle_args_closed_adjacency', safe(check_cycle_args_closed_adjacency_path)),
    ('adv_multi_cycles_single_report', safe(check_multiple_cycles_only_one_reported)),
    ('adv_cycle_drain_hides_cycle_nodes', safe(check_cycle_error_drain_acyclic_prefix_hides_cycle)),
    ('adv_catch_order_unhashable_done', safe(check_catch_order_and_unhashable_done)),
]
assert len(results) == 10 and len({k for k, _ in results}) == 10
all_ok = all(v is True for _, v in results)
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
raise SystemExit(0 if all_ok else 1)
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_static_generator_lazy_prepare=true
adv_static_after_prepare_raises=true
adv_early_close_strands_rescue=true
adv_done_varargs_and_zero_args=true
adv_done_partial_failure_effect=true
adv_duplicate_pred_counter_semantics=true
adv_cycle_args_closed_adjacency=true
adv_multi_cycles_single_report=true
adv_cycle_drain_hides_cycle_nodes=true
adv_catch_order_unhashable_done=true
```

前三行把 static_order 的生成器本质与提前中断代价讲清楚。`adv_static_generator_lazy_prepare=true` 证实 `ts.static_order()` 调用后得到的对象满足 `inspect.isgenerator` 为真，而且调用动作本身并不会执行函数体：在第一次 `next(gen)` 之前对实例调 `is_active()` 依然抛 `'prepare() must be called first'`；第一次 `next` 触发函数体内的 `self.prepare()` 才完成冻结并产出首个无依赖节点 `'a'`，随后 `list(gen)` 取完剩余部分后 `is_active()` 变为 False。`adv_static_after_prepare_raises=true` 验证不管是刚 `prepare()` 完还没领任务，还是已经 `get_ready()` 领走首批节点，只要再调用 `list(ts.static_order())` 都会因为生成器内部第一句执行 `self.prepare()` 而抛 `'cannot prepare() more than once'`——源码第 244 行把 prepare 写死在生成器内部，所以它绝不能叠加在手动调度流程上。`adv_early_close_strands_rescue=true` 展示中途放弃的隐患：链式图 a→b→c 上先 `next(it)` 领出 `'a'`，此时生成器还停在 `yield from node_group` 这一行、尚未执行后面的 `self.done(*node_group)`；立刻调用 `it.close()` 后生成器永久耗尽，`list(it)` 为 `[]`，但实例里 `'a'` 已被标记为已派发状态负一且从未汇报完成，所以 `is_active()` 仍为 True 而 `get_ready()` 返回 `()`。好在 `'a'` 处于合法的在途标记状态，手动补调一次 `ts.done('a')` 仍然能把它正常核销并解锁后继 `'b'`，这也给出了一条明确的恢复路径：误关生成器后只能对已知已派发的节点手动补 done，不能指望再次遍历生成器找回它们。

中间三行聚焦 `done` 的可变参数签名与内部计数实现细节，修正文档表面措辞容易带来的误解。`adv_done_varargs_and_zero_args=true` 先看 `done(self, *nodes)` 的可变参数：在未 prepare 时即使一个参数都不传，仅调用 `ts.done()` 也会先命中 `_ready_nodes is None` 检查抛出 ValueError；而 prepare 之后零参数 `done()` 直接返回 None 且不改变任何状态，紧随其后的 `get_ready()` 照样能领到就绪节点。对于两个节点同时完成的情况，一次 `ts.done('b', 'c')` 即可在单步内汇报两个任务并返回 None，下一轮 get_ready 立即解锁共同后继 `'d'`。`adv_done_partial_failure_effect=true` 揭示了一个生产环境高危细节：done 内部是一个按顺序处理参数的普通 for 循环，没有事务回滚机制；当传入 `ts.done('a', 'zzz')` 且 `'a'` 合法在途、`'zzz'` 未知时，循环先把 `'a'` 标记为已完成并削减后继前置计数，处理到 `'zzz'` 才抛 ValueError。实测异常抛出后 `'a'` 对应的后继 `'b'` 已经能被 `get_ready()` 正常领出，再对 `'a'` 调 done 只会报 already marked done——批量汇报前务必先校验所有任务名合法，否则部分失败会留下已生效的一半副作用。`adv_duplicate_pred_counter_semantics=true` 对照源码验证了重复前置依赖：docstring 写了依赖集合的并集，但第 79 行实际是 `npredecessors` 直接累加 `len(predecessors)` 做累加而非去重集合，同时把节点重复 append 进前置节点的 successors 列表；神奇之处在于当同一前置被登记两次时，它在 successors 里也出现两次，因此一次 `done('a')` 遍历 successors 会连续两次给后继减一并恰好减到 0，`get_ready()` 随即交出 `'x'`。而登记两个不同前置 a、b 时则必须分别 done 才会解锁 x——理解成「多重边计数与对称递减」比死记「集合并集」更准确。

第七与第八行深入 `CycleError` 负载的精确结构规范。`adv_cycle_args_closed_adjacency=true` 用三节点环 `g3`（a 的前置是 c、b 的前置是 a、c 的前置是 b）触发 `prepare()`，断言 `args` 长度为 2 且 `args[0]` 精确等于 `'nodes are in a cycle'`；`args[1]` 是长度为 4 的列表，满足首元素 `path[0]` 与末元素 `path[-1]` 相等，集合去重后恰好是 `{'a', 'b', 'c'}`，最关键的是按相邻下标检查 `path[i] in g3[path[i + 1]]` 全部成立，即路径中前一个节点确实是后一个节点的前置依赖，与官方 docstring 描述的环路径定义完全一致。多出来的第 4 个元素就是为了让首尾闭合成环而重复写的起点节点，自环 `'x'` 对应的 `args[1]` 也因此精确等于两元素列表 `['x', 'x']` 而非单元素列表。`adv_multi_cycles_single_report=true` 在一张图里同时放入 `a↔b` 和 `c↔d` 两个互不相干的二元环以及一个孤立节点 solo，验证 docstring 开头声明的「若存在多个环，只报告其中一个不确定选择的环」：`prepare()` 只抛出一次 CycleError，`args[1]` 的首尾闭合关系成立，且节点集合恰好是 `{'a', 'b'}` 或 `{'c', 'd'}` 中的一个，绝不会把四个环节点拼进同一条路径。这提醒排查多环系统的人：修完 `args[1]` 指出的第一个环之后，必须重新构建新实例再跑一次 prepare，因为修掉一个环并不代表图里已经没有第二个环。

最后两行是本轮实测中最值得写进团队规范的两条结论。`adv_cycle_drain_hides_cycle_nodes=true` 利用了 `prepare()` 源码第 97 到 104 行的执行顺序：代码先把前置计数 `npredecessors` 为 0 的初始节点填进 `self._ready_nodes`，然后才调用 `_find_cycle()` 并抛出 CycleError，注释里明确写了故意这样安排是为了让用户捕获异常后仍能领取可推进的部分。实测在 `a→b` 正常链与 `x↔y` 环并存的图上捕获 CycleError 后继续使用同一实例，第一次 `get_ready()` 确实拿到 `['a']`，`done('a')` 后拿到 `('b',)`，但把 `b` 也 done 掉之后再调 `get_ready()` 返回空元组，而且 `is_active()` 和 `bool(ts)` 双双变成 **False**！此时 x 和 y 的前置计数从未降到 0、从未被派发也从未完成，状态机却宣告「不再活跃」，内部节点表里 x 的前置计数仍是正整数。换句话说，`is_active()` 判断的是「已派发未完成数与就绪池」，并不检查是否还有从未就绪过的遗留节点；捕获环错后继续跑而不中止，会静默漏掉整条环上的任务。此外因为 `_ready_nodes` 已经非 None，环错之后连再调 `add` 补节点也会抛 ValueError。`adv_catch_order_unhashable_done=true` 验证配套异常处理纪律：把 `except ValueError` 单独放在前面会直接把 CycleError 捕获走（因为继承关系），而把 `except CycleError` 放前面则精确分到 `'cycle'` 分支；普通未知节点 done 触发的 ValueError 不会被 `except CycleError` 误伤，依然落入 `except ValueError`；最后给 `done` 传一个列表节点 `['a']` 时，在内部字典执行 `.get(node)` 哈希查找的瞬间直接抛出 `TypeError`（不可哈希类型不是 ValueError），说明非法参数类型与状态逻辑错误需要分开捕获。

## 注意事项与适用边界

- 拓扑节点与前置依赖必须全部可哈希：把 list、dict 或 set 当节点传入会在哈希查找时直接抛 `TypeError`，建议统一用短字符串 ID 或元组标识任务节点，另建字典映射到具体参数对象。
- `static_order()` 内部自带 `prepare()`，只用于未手动 `prepare` 的新实例；要么完整消费完，要么改用 `get_ready`/`done` 手动调度，混用或提前关闭都会留下未核销的在途节点。
- 捕获 `CycleError` 后不要忽略错误继续复用该实例做正常调度：`is_active()` 在抽干无环节点后照样会变 False，但环上的节点从未执行；正确做法是记录 `args[1]` 环路径、终止本轮并另建新实例。
- 本文实测环境为 Python 3.13.10，节点间的相对先后顺序只保证依赖约束，不保证并列无依赖节点的固定输出顺序；断言拓扑正确性时请用位置不等式校验每条前置边，不要对整段列表硬编码相等。

