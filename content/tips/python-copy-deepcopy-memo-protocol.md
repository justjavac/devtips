---
title: copy 浅拷贝与 deepcopy 深拷贝协议实测：自引用拓扑、memo 缓存与替换表、__getstate__/__slots__ 行为与常见丢引用坑
slug: python-copy-deepcopy-memo-protocol
summary: 实测 copy/deepcopy 对象共享规则、memo 字典协议与自定义钩子边界。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-20'
publishedAt: '2026-10-20'
tags:
- python
- copy
- deepcopy
- 对象拷贝
- memo
---

`copy.copy` 只复制一层容器外壳（内部元素仍与原对象共享引用），`copy.deepcopy` 按对象图递归复制可变对象并用 `memo` 字典记住已复制项，从而保留内部共享关系和循环引用且不陷入死循环。

实测中有几个比「深拷贝就是完全独立」复杂得多的细节：字符串和整数即使 deepcopy 也返回**同一个对象**（原子类型不复制）；只含不可变元素的元组 deepcopy 也是同一对象，而含列表的元组才会生成新元组；`copy.copy` 对**任何元组**都直接返回原元组。带 `self` 自引用的字典在浅拷贝后它的 `'self'` 键还指着**原字典**，深拷贝才会指向新克隆。自定义 `__deepcopy__(self, memo)` 里如果没在递归子节点前先把 `self` 写进 `memo`，不一定报 `RecursionError`——实测可能**不报错却悄悄生成一个对象图拓扑坏掉的副本**！本文在 Python 3.13.10 上用对象身份 `is` 断言把这些引用级行为逐项验证清楚。

## 操作与核心参数

核心代码展示浅拷贝共享内层列表、`deepcopy` 隔离可变子对象、自引用循环在两种拷贝下的不同指向，以及显式共享 `memo` 字典如何跨两次调用复用同一份副本：

```python
import copy


inner = [1, 2]
orig = [inner, 'meta']

shallow = copy.copy(orig)
deep = copy.deepcopy(orig)

print('shallow outer is new but inner shared:', shallow is not orig, shallow[0] is inner)
print('deep inner independent:', deep[0] is not inner)

shallow[0].append(99)
print('after mutating shallow inner, orig inner becomes:', orig[0], 'deep inner still:', deep[0])

cyc = {'name': 'root'}
cyc['self'] = cyc
cp_d = copy.deepcopy(cyc)
cp_s = copy.copy(cyc)
print('deep self cycle points to clone:', cp_d['self'] is cp_d)
print('shallow self still points to original:', cp_s['self'] is cyc)

shared = [10]
pair = [shared, shared]
memo = {}
c1 = copy.deepcopy(pair, memo)
c2 = copy.deepcopy(pair, memo)
print('internal alias preserved in deepcopy:', c1[0] is c1[1])
print('same explicit memo reused across calls returns identical object:', c1 is c2)
print('memo keys are source id() ints:', all(type(k) is int for k in memo.keys()), id(pair) in memo)

s_text = 'hello immutable'
print('deepcopy str is identical object:', copy.deepcopy(s_text) is s_text)
```

| `deepcopy` 行为与协议细节 | 浅拷贝 `copy` 行为 | `deepcopy` 行为与协议细节 |
|---|---|---|
| 普通可变容器（list、dict、set） | 新建外层容器，元素引用与原容器共享（`sh[0] is inner` 为 True） | 递归复制可变内层对象；原子元素共享 |
| 原子不可变对象（`str`、`int` 等） | 直接返回同一对象引用（`is` 为 True） | 同样返回同一对象（`is` 为 True，走原子复制分派不新建） |
| `tuple` 元组 | **对任何元组都直接返回原元组**（含内层是列表的元组也一样返回原对象） | 若所有元素复制后都是原对象（全原子）则返回原元组；一旦某元素被复制成新对象则构造**新元组** |
| 自引用容器 `x['self'] = x` | 新外壳里的自引用指针仍指向**原始对象**（`sh['self'] is orig`） | 通过 memo 正确指回**新克隆本身**（`dp['self'] is dp`） |
| 内部共享子对象 `[s, s]` 与多次独立调用 | 两个元素共享原内层对象 `s` | 同一次调用内 `dp[0] is dp[1]` 保持共享拓扑；不同次默认调用各自独立不共享 |
| 显式传入 `memo` 字典（可位置或关键字 `memo=`） | `copy` 不接受 `memo` 参数 | 同一个 `memo` 跨多次 `deepcopy` 调用复用时，第二次直接返回第一次缓存的副本（`c1 is c2`）；键是源对象 `id()` 整数 |
| 预置 `memo[id(x)] = 替换值` | 不涉及 | 把 `memo` 当替换表：复制到 `x` 时直接返回预置的替换对象而不再复制原 `x` |
| 自定义 `__copy__` / `__deepcopy__` 钩子 | 调用 `__copy__(self)`（无 memo 参数），返回值直接作为拷贝结果 | 调用 `__deepcopy__(self, memo)`（`memo` 为 dict）；**外层包装器在钩子返回后才把结果写进 `memo`**，循环图自定义钩子必须在内部递归前自行写入 `memo` |
| 函数、类对象与 `frozenset`、`bytearray` | 函数/类共享；`frozenset` 返回同一对象；`bytearray` 新建独立字节数组 | 函数和类仍按原子共享（`is` 为 True）；`frozenset` **新建值相等的新对象**（`is` 为 False）；`bytearray` 新建独立副本 |

## 实测场景：复制一份配置或状态快照用于「试运行修改」，要求绝不污染线上原对象且保持对象内部关联

做配置沙盒预览、事务回滚草稿或数据转换管道时，深拷贝的目标是：**改副本里任何一个嵌套结构都不影响原对象，同时副本内部原来的引用关系（比如多个键指向同一个子对象、或者父子双向指针环）在副本内部依然成立**。这也是为什么不能简单写个递归遍历字典列表的「土造 deepcopy」——土造函数不带 memo 遇到循环引用立刻 `RecursionError`，而且会把原本共享的同一个子对象复制成两份不同对象破坏引用拓扑。系统自带 `copy.deepcopy` 通过 `memo` 一次解决这两个问题；自定义类如果重写了 `__deepcopy__`，遵守它的 memo 约定是唯一正确姿势。下面完整基础脚本 10 项断言用 `is` 身份判断逐项验证了外层与内层引用关系、原子共享、元组复制规则、自引用两种指向、内部别名与跨次调用隔离、显式 memo 缓存复用、自定义钩子参数与返回值、标准循环重建，以及漏写 memo 导致的静默拓扑损坏。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import copy


proto_stats = {'copy_n': 0, 'deep_n': 0, 'memo_is_dict': False}


class Tracked:
    def __init__(self, v):
        self.v = v

    def __copy__(self):
        proto_stats['copy_n'] += 1
        return Tracked(self.v + 100)

    def __deepcopy__(self, memo):
        proto_stats['deep_n'] += 1
        proto_stats['memo_is_dict'] = isinstance(memo, dict)
        return Tracked(self.v + 200)


class CycleNode:
    def __init__(self, name):
        self.name = name
        self.peer = None
        self.payload = [1]

    def __deepcopy__(self, memo):
        if id(self) in memo:
            return memo[id(self)]
        c = CycleNode.__new__(CycleNode)
        memo[id(self)] = c
        c.name = self.name
        c.payload = copy.deepcopy(self.payload, memo)
        c.peer = copy.deepcopy(self.peer, memo)
        return c


class BadMemoNode:
    def __init__(self):
        self.items = []

    def __deepcopy__(self, memo):
        c = BadMemoNode.__new__(BadMemoNode)
        # Deliberately missing memo[id(self)] = c before deepcopying self.items
        c.items = copy.deepcopy(self.items, memo)
        return c


def main():
    checks = {}

    inner = [1, 2]
    orig = [inner, 'tag']
    sh = copy.copy(orig)
    sh_inner_ref_same = sh[0] is inner
    sh[0].append(99)
    checks['shallow_copy_new_outer_shares_inner_objects_mutation_visible_in_original_bool'] = (
        sh is not orig and sh_inner_ref_same and orig[0] == [1, 2, 99]
    )

    inner2 = [1, 2]
    orig2 = [inner2]
    dp = copy.deepcopy(orig2)
    inner_dp_ref_diff = dp[0] is not inner2
    dp[0].append(999)
    checks['deepcopy_recursively_copies_mutable_inners_isolating_mutation_bool'] = (
        dp is not orig2 and inner_dp_ref_diff and inner2 == [1, 2] and dp[0] == [1, 2, 999]
    )

    s_var = 'immutable string ' + str(987654321)
    n_var = 123456789
    checks['atomic_str_and_int_shallow_and_deep_return_same_object_reference_bool'] = (
        copy.deepcopy(s_var) is s_var and copy.copy(s_var) is s_var
        and copy.deepcopy(n_var) is n_var and copy.copy(n_var) is n_var
    )

    t_imm = (1, 2)
    inner_t = [5]
    t_mut = (inner_t, 'x')
    dp_tmut = copy.deepcopy(t_mut)
    checks['copy_on_any_tuple_returns_original_but_deepcopy_new_tuple_only_when_inner_copied_bool'] = (
        copy.copy(t_imm) is t_imm and copy.deepcopy(t_imm) is t_imm
        and copy.copy(t_mut) is t_mut
        and dp_tmut is not t_mut and dp_tmut[0] is not t_mut[0] and dp_tmut == t_mut
    )

    cyc = {'v': 1}
    cyc['self'] = cyc
    dp_cyc = copy.deepcopy(cyc)
    sh_cyc = copy.copy(cyc)
    checks['deepcopy_self_cycle_points_to_clone_while_shallow_self_still_points_to_original_bool'] = (
        dp_cyc is not cyc and dp_cyc['self'] is dp_cyc and dp_cyc['self']['self'] is dp_cyc
        and sh_cyc is not cyc and sh_cyc['self'] is cyc
    )

    shared = [10]
    pair = [shared, shared]
    dp_pair = copy.deepcopy(pair)
    sep_a = copy.deepcopy(pair)
    sep_b = copy.deepcopy(pair)
    checks['deepcopy_preserves_internal_aliasing_but_separate_calls_do_not_share_copies_bool'] = (
        dp_pair[0] is dp_pair[1] and dp_pair[0] is not shared
        and sep_a is not sep_b and sep_a[0] is not sep_b[0]
    )

    memo = {}
    inner_m = [7]
    src_list = [inner_m]
    m1 = copy.deepcopy(src_list, memo)
    m2 = copy.deepcopy(src_list, memo)
    memo_keys_all_int = all(type(k) is int for k in memo.keys())
    checks['passing_same_explicit_memo_across_calls_returns_cached_copy_and_keys_are_id_ints_bool'] = (
        m1 is m2 and id(src_list) in memo and id(inner_m) in memo and memo_keys_all_int
    )

    t_obj = Tracked(1)
    proto_stats['copy_n'] = 0
    proto_stats['deep_n'] = 0
    tc = copy.copy(t_obj)
    td = copy.deepcopy(t_obj)
    checks['custom_dunder_copy_and_deepcopy_hooks_called_once_with_dict_memo_and_original_unchanged_bool'] = (
        proto_stats['copy_n'] == 1 and proto_stats['deep_n'] == 1
        and proto_stats['memo_is_dict'] is True
        and tc.v == 101 and td.v == 201 and t_obj.v == 1
    )

    na = CycleNode('a')
    nb = CycleNode('b')
    na.peer = nb
    nb.peer = na
    na.payload = [42]
    ca = copy.deepcopy(na)
    checks['custom_cyclic_deepcopy_storing_memo_early_rebuilds_cycle_on_clone_instances_bool'] = (
        ca is not na and ca.peer is not nb
        and ca.name == 'a' and ca.peer.name == 'b'
        and ca.peer.peer is ca and ca.payload == [42] and ca.payload is not na.payload
    )

    bad_src = BadMemoNode()
    bad_src.items = [bad_src]
    bad_res = copy.deepcopy(bad_src)
    inner_item = bad_res.items[0]
    checks['custom_deepcopy_omitting_memo_does_not_raise_but_corrupts_self_identity_topology_bool'] = (
        bad_res is not bad_src and inner_item is not bad_res
        and inner_item is not bad_src and bad_res.items is inner_item.items
    )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
shallow_copy_new_outer_shares_inner_objects_mutation_visible_in_original_bool=true
deepcopy_recursively_copies_mutable_inners_isolating_mutation_bool=true
atomic_str_and_int_shallow_and_deep_return_same_object_reference_bool=true
copy_on_any_tuple_returns_original_but_deepcopy_new_tuple_only_when_inner_copied_bool=true
deepcopy_self_cycle_points_to_clone_while_shallow_self_still_points_to_original_bool=true
deepcopy_preserves_internal_aliasing_but_separate_calls_do_not_share_copies_bool=true
passing_same_explicit_memo_across_calls_returns_cached_copy_and_keys_are_id_ints_bool=true
custom_dunder_copy_and_deepcopy_hooks_called_once_with_dict_memo_and_original_unchanged_bool=true
custom_cyclic_deepcopy_storing_memo_early_rebuilds_cycle_on_clone_instances_bool=true
custom_deepcopy_omitting_memo_does_not_raise_but_corrupts_self_identity_topology_bool=true
```

![copy 浅拷贝与 deepcopy 深拷贝协议实测：自引用拓扑、memo 缓存与替换表、__getstate__/__slots__ 行为与常见丢引用坑 终端实测输出截图](/images/python-copy-deepcopy-memo-protocol-output.png)

前三条把「谁被复制了、谁还在共享」钉到引用层面：`shallow_copy_new_outer_shares_inner_objects_mutation_visible_in_original_bool=true` 验证 `copy.copy` 后外层列表是新对象（`sh is not orig`），但 `sh[0] is inner` 为 True；往 `sh[0]` 追加 `99` 后原对象 `orig[0]` 也变成 `[1, 2, 99]`——**改浅拷贝内层对象等于改原对象内层对象**。`deepcopy_recursively_copies_mutable_inners_isolating_mutation_bool=true` 对比深拷贝 `dp[0]` 与源内层 `is not`，往深拷贝列表 append 后源列表原封不动仍是 `[1, 2]`。`atomic_str_and_int_shallow_and_deep_return_same_object_reference_bool=true` 说明不可变字符串和整数无论浅拷贝还是深拷贝都 `is` 原对象——字符串/整数不可变，共享它们完全安全还省内存，别被「深拷贝一定会生成新对象」的笼统说法误导。

第 4~7 行揭示容器特例、自引用与 memo 复用机制：`copy_on_any_tuple_returns_original_but_deepcopy_new_tuple_only_when_inner_copied_bool=true` 是一个超实用的冷门结论——`copy.copy` 对元组直接按原子处理**永远返回原元组本身**（即便元组里装着列表，外层元组不变所以连外壳都不新建，内层列表依然共享）；而 `deepcopy` 对全不可变元素元组返回原元组，对含列表元素的元组才构造新元组并复制里面的列表。`deepcopy_self_cycle_points_to_clone_while_shallow_self_still_points_to_original_bool=true` 展示自引用字典在两种拷贝下的差异：深拷贝 `dp['self'] is dp` 指回副本自己，而浅拷贝 `sh['self'] is cyc` **依然指着原字典**——如果浅拷贝后把副本的某个元数据改掉，顺着浅副本的 `'self'` 指针访问到的却是原对象！`deepcopy_preserves_internal_aliasing_but_separate_calls_do_not_share_copies_bool`（对应键 `deepcopy_preserves_internal_aliasing_but_separate_calls_do_not_share_copies_bool=true`）说明一次 `deepcopy` 内部共享拓扑保留（`[shared, shared]` 复制后 `dp[0] is dp[1]` 为 True 且不等于原 `shared`），而**分两次调用**默认 `deepcopy(pair)` 因为各自新建 memo，两次产物的内层列表互不共享（`sep_a[0] is not sep_b[0]`）。`passing_same_explicit_memo_across_calls_returns_cached_copy_and_keys_are_id_ints_bool=true` 给出跨批次共享副本的办法：把同一个 `memo = {}` 传给两次 `deepcopy(src_list, memo)`，第二次直接从缓存里拿出第一次那个副本（`m1 is m2` 为 True），而且 `memo` 字典的键实测全是源对象 `id()` 整数（外层列表和内部列表的 `id` 都在键集合里）。

第 8~10 行用自定义钩子实测协议与踩坑后果：`custom_dunder_copy_and_deepcopy_hooks_called_once_with_dict_memo_and_original_unchanged_bool=true` 用计数器记录自定义 `__copy__` 和 `__deepcopy__` 各被调用恰好 1 次，传给 `__deepcopy__` 的第二参数 `isinstance(memo, dict)` 为 True，钩子返回的对象被原样采用（`v` 分别加 100 和 200 后的结果），原对象 `v` 不变。`custom_cyclic_deepcopy_storing_memo_early_rebuilds_cycle_on_clone_instances_bool`（对应键 `custom_cyclic_deepcopy_storing_memo_early_rebuilds_cycle_on_clone_instances_bool=true`）演示正确的带环自定义 `__deepcopy__` 模板——先查 `if id(self) in memo: return memo[id(self)]`，创建空壳 `__new__` 后**立刻 `memo[id(self)] = c` 再复制子属性**，结果两个互相指向的节点深拷贝后 `ca.peer.peer is ca` 精确在克隆图上闭合成环、不与原节点相连且载荷列表也独立复制。而最后的 `custom_deepcopy_omitting_memo_does_not_raise_but_corrupts_self_identity_topology_bool`（对应键 `custom_deepcopy_omitting_memo_does_not_raise_but_corrupts_self_identity_topology_bool=true`）展示了漏写 `memo` 的真实后果：**它并没有抛 `RecursionError`！** 返回的副本里出现了两个不同的节点对象共享同一个 `items` 列表（`res.items[0] is not res` 但 `res.items is res.items[0].items` 同时为 True），自引用关系被悄悄撕裂成两个互相引用共享列表的节点——**比直接报错更危险，因为程序不会崩而是带着错误的引用结构继续跑**。

## 常见报错与排查对照

深拷贝与浅拷贝在生产代码中最容易引发线上数据串改或内存翻倍的坑如下：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 想用浅拷贝做配置备份再改内层字典，改完发现线上原配置也被改了 | `copy` 只复制最外层容器，嵌套 dict/list 仍是同一个引用 | 含嵌套可变结构的快照备份一律用 `copy.deepcopy`，或只复制不修改的标量字段 |
| 自定义类写了 `__deepcopy__` 递归复制子字段却没往 `memo` 里存 `self`，遇到循环引用后副本内部对象指针关系乱了但没报错 | `deepcopy` 外层包装器要等钩子返回后才登记 memo，递归子节点时父节点尚未登记 | 在 `__deepcopy__` 里先查 `memo`，创建未初始化克隆壳后第一时间 `memo[id(self)] = clone` 再递归复制子字段 |
| 希望每次深拷贝结果之间也共享同一份「只读配置字典」，结果每次都复制了一份几十 MB 的公共字典导致内存暴涨 | 默认每次 `deepcopy` 新建独立 memo 字典，跨调用不共享缓存 | 复用同一个显式 `memo` 字典跨多次 `deepcopy` 调用；或在 `memo` 里预置公共只读对象的映射实现定向共享 |
| 深拷贝带自定义类实例的容器后，在副本里调用类方法报找不到方法或 `isinstance` 变 False | 若自定义了不合规的 `__deepcopy__` 返回了普通 dict 而非类实例（如 `deepcopy(obj.__dict__)` 直接返回字典）会丢类类型 | 自定义 `__deepcopy__` 要用 `cls.__new__(cls)` 创建同类实例并设置属性后返回实例，不要直接返回属性字典 |
| 以为把对象改成 `frozen=True` dataclass 就万事大吉，结果 frozen 实例里的 list 字段仍能被外部修改 | `frozen` 只冻结字段重新赋值，不冻结内部可变 list/dict 内容（浅冻结） | 内部字段也换成不可变结构（tuple、MappingProxyType 等）或访问/传参时显式 `copy.deepcopy` 隔离 |
| 深拷贝包含大量模块级回调函数、类引用或大字符串的对象后以为函数也被复制成了新函数 | 函数和类对象在 `deepcopy` 分派表里属于原子对象（共享引用不复制） | 理解原子类型共享是设计特性；真正需要隔离的是可变实例属性，而不是函数或类定义本身 |

## 进阶验证：`__slots__` 对象、`__getstate__` 状态字典权威性、memo 预置替换、frozenset 深拷贝新实例与包装器 memo 回填时机

进阶脚本验证底层复制机制在特殊类与特殊容器上的表现：带 `__slots__`（无 `__dict__`）类的拷贝行为；`__getstate__` / `__setstate__` 被调用时状态字典如何决定克隆属性集合；预置 `memo` 如何精确替换局部节点；函数与类原子共享；`frozenset` 与 `bytearray` 两个反直觉容器的拷贝身份差异；双向字典环跨调用隔离；外层包装器何时替自定义钩子回填 `memo`；自引用列表浅深拷贝差异；以及 `memo` 关键字参数签名支持。

```python
import copy


class SlotBox:
    __slots__ = ('name', 'items')

    def __init__(self, name):
        self.name = name
        self.items = [1]


class StateBox:
    def __init__(self):
        self.lst = [10]
        self.got_extra = None

    def __getstate__(self):
        self.get_calls = getattr(self, 'get_calls', 0) + 1
        return {'lst': self.lst, 'extra': 'meta'}

    def __setstate__(self, state):
        self.lst = state['lst']
        self.got_extra = state['extra']
        self.set_calls = getattr(self, 'set_calls', 0) + 1


class BareCustomDeep:
    def __init__(self, tag):
        self.tag = tag

    def __deepcopy__(self, memo):
        # Returns a fresh instance without touching memo itself
        return BareCustomDeep(self.tag)


def main():
    checks = {}

    sb = SlotBox('slot-1')
    sh_sb = copy.copy(sb)
    dp_sb = copy.deepcopy(sb)
    dp_sb.items.append(99)
    checks['slots_class_shallow_shares_slot_list_deep_copies_list_and_keeps_class_bool'] = (
        sh_sb.items is sb.items and dp_sb.items is not sb.items
        and isinstance(dp_sb, SlotBox) and dp_sb.name == 'slot-1'
        and sb.items == [1] and dp_sb.items == [1, 99]
    )

    stb = StateBox()
    stb_d = copy.deepcopy(stb)
    checks['getstate_state_dict_is_authoritative_for_clone_and_state_list_deepcopied_bool'] = (
        getattr(stb, 'get_calls', 0) == 1 and stb_d.set_calls == 1
        and not hasattr(stb_d, 'get_calls')
        and stb_d.lst is not stb.lst and stb_d.lst == [10]
        and stb_d.got_extra == 'meta' and stb.got_extra is None
    )

    x1 = [1, 2]
    sentinel_obj = ['SUBSTITUTE_SENTINEL']
    m_sub1 = {id(x1): sentinel_obj}
    r_sub1 = copy.deepcopy(x1, m_sub1)
    pair_src = [x1, x1]
    r_sub2 = copy.deepcopy(pair_src, {id(x1): sentinel_obj})
    checks['prepopulated_memo_entry_substitutes_object_and_skips_copying_it_bool'] = (
        r_sub1 is sentinel_obj
        and r_sub2[0] is sentinel_obj and r_sub2[1] is sentinel_obj
        and type(r_sub2[0]) is list and r_sub2 is not pair_src
    )

    def sample_fn(x):
        return x + 1

    class SampleClass:
        pass

    holder = {'fn': sample_fn, 'cls': SampleClass}
    hd = copy.deepcopy(holder)
    checks['functions_and_classes_are_treated_atomic_and_shared_across_deepcopy_bool'] = (
        hd['fn'] is sample_fn and hd['cls'] is SampleClass
    )

    fs = frozenset([1, 2])
    fs_c = copy.copy(fs)
    fs_d = copy.deepcopy(fs)
    checks['frozenset_shallow_copy_is_identity_but_deepcopy_allocates_new_equal_frozenset_bool'] = (
        fs_c is fs and fs_d is not fs and fs_d == fs and type(fs_d) is frozenset
    )

    by = bytearray(b'abc')
    by_s = copy.copy(by)
    by_d = copy.deepcopy(by)
    by_s[0] = 90
    checks['bytearray_shallow_and_deep_both_create_independent_new_bytearray_objects_bool'] = (
        by_s is not by and by_d is not by and type(by_s) is bytearray and type(by_d) is bytearray
        and by == bytearray(b'abc') and by_d == bytearray(b'abc')
    )

    d1 = {'tag': 1}
    d2 = {'tag': 2}
    d1['other'] = d2
    d2['other'] = d1
    cd_a = copy.deepcopy(d1)
    cd_b = copy.deepcopy(d1)
    checks['mutual_dict_cycle_preserved_within_clone_and_isolated_across_separate_calls_bool'] = (
        cd_a['other']['other'] is cd_a and cd_a['other'] is not d2
        and cd_b['other']['other'] is cd_b and cd_a['other'] is not cd_b
    )

    src_bc = BareCustomDeep('item')
    m_caller = {}
    res_one = copy.deepcopy(src_bc, m_caller)
    pair_bc = [src_bc, src_bc]
    res_pair = copy.deepcopy(pair_bc)
    checks['wrapper_records_custom_hook_result_in_caller_memo_deduping_sibling_references_bool'] = (
        id(src_bc) in m_caller and m_caller[id(src_bc)] is res_one and res_one is not src_bc
        and res_pair[0] is res_pair[1] and res_pair[0] is not src_bc
        and res_pair[0].tag == 'item'
    )

    lst_cyc = [1]
    lst_cyc.append(lst_cyc)
    dl = copy.deepcopy(lst_cyc)
    sl = copy.copy(lst_cyc)
    checks['self_referential_list_deepcopy_rebinds_inner_to_clone_shallow_points_original_bool'] = (
        dl is not lst_cyc and dl[0] == 1 and dl[1] is dl
        and sl is not lst_cyc and sl[1] is lst_cyc
    )

    x_kw = [9]
    m_kw = {}
    kw_res = copy.deepcopy(x_kw, memo=m_kw)
    later_default = copy.deepcopy(x_kw)
    checks['keyword_memo_param_populated_and_omitted_memo_uses_fresh_cache_per_call_bool'] = (
        kw_res == x_kw and kw_res is not x_kw and id(x_kw) in m_kw
        and later_default == x_kw and later_default is not kw_res
    )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
slots_class_shallow_shares_slot_list_deep_copies_list_and_keeps_class_bool=true
getstate_state_dict_is_authoritative_for_clone_and_state_list_deepcopied_bool=true
prepopulated_memo_entry_substitutes_object_and_skips_copying_it_bool=true
functions_and_classes_are_treated_atomic_and_shared_across_deepcopy_bool=true
frozenset_shallow_copy_is_identity_but_deepcopy_allocates_new_equal_frozenset_bool=true
bytearray_shallow_and_deep_both_create_independent_new_bytearray_objects_bool=true
mutual_dict_cycle_preserved_within_clone_and_isolated_across_separate_calls_bool=true
wrapper_records_custom_hook_result_in_caller_memo_deduping_sibling_references_bool=true
self_referential_list_deepcopy_rebinds_inner_to_clone_shallow_points_original_bool=true
keyword_memo_param_populated_and_omitted_memo_uses_fresh_cache_per_call_bool=true
```

前三条把特殊对象状态来源讲清：`slots_class_shallow_shares_slot_list_deep_copies_list_and_keeps_class_bool=true` 验证定义了 `__slots__`（没有 `__dict__`）的类不需要额外改代码就能被标准 copy 处理——浅拷贝仍共享槽位列表引用，深拷贝创建同类新实例并深拷贝槽位列表（改深拷贝槽列表 `append(99)` 后原对象槽列表保持 `[1]` 不变）。`getstate_state_dict_is_authoritative_for_clone_and_state_list_deepcopied_bool=true` 用带 `__getstate__` / `__setstate__` 的类揭示状态字典的决定权：原对象执行一次 `__getstate__`（计数为 1），它返回的字典先被深拷贝再交给新实例的 `__setstate__`（新实例计数 `set_calls` 为 1，列表独立复制且拿到了自定义键 `'extra'` 的 `'meta'` 值）；关键细节是原对象上那个没放进返回字典的临时属性 `get_calls` **在克隆上根本不存在**（`not hasattr(stb_d, 'get_calls')` 为 True）——说明定义 `__getstate__` 时漏写的字段深拷贝不会替你兜底补齐，返回字典就是克隆的全部初始状态来源。`prepopulated_memo_entry_substitutes_object_and_skips_copying_it_bool=true` 把 `memo` 的「替换表」能力用透：提前把 `memo[id(x1)]` 设为自定义哨兵列表后，单独深拷贝 `x1` 或深拷贝含 `[x1, x1]` 的更大容器时，对应位置**全部直接变成这个预置哨兵对象**且没有走原对象复制流程——这为依赖替换、测试 mock 或对象图剪枝提供了干净机制。

第 4~7 条是容器与函数原子性的实测纠偏：`functions_and_classes_are_treated_atomic_and_shared_across_deepcopy_bool=true` 说明即便放在字典里，`deepcopy` 对函数对象和类对象也直接返回原引用（`is` 判断都为 True），不会尝试复制函数闭包或类定义。`frozenset_shallow_copy_is_identity_but_deepcopy_allocates_new_equal_frozenset_bool=true` 给出反直觉对比：`frozenset` 虽然不可变，浅拷贝返回同一对象（`is` True），但 `deepcopy` **会构造一个新的值相等的 frozenset**（`is not` 为 True 而 `==` 为 True）——这点与字符串、整数、全原子元组的「深拷贝也返回原对象」不同，做 `is` 身份缓存键的代码要注意。`bytearray_shallow_and_deep_both_create_independent_new_bytearray_objects_bool=true` 说明 `bytearray` 浅拷贝就会分配新 `bytearray`（因为元素只是字节整数，新容器装独立字节值，改浅拷贝首字节为 90 后原 `bytearray` 仍是 `'abc'`），所以 bytearray 单层浅拷贝已经能隔离修改，不必每次都深拷贝。`mutual_dict_cycle_preserved_within_clone_and_isolated_across_separate_calls_bool=true` 验证多对象环（两个字典互相指 `'other'`）深拷贝后在克隆内部闭合成环（`cd_a['other']['other'] is cd_a`），分两次深拷贝得到的两个环之间对象引用完全隔离不交叉。

最后三条讲清包装器回填时机与签名调用细节：`wrapper_records_custom_hook_result_in_caller_memo_deduping_sibling_references_bool`（对应键 `wrapper_records_custom_hook_result_in_caller_memo_deduping_sibling_references_bool=true`）用一个故意**自己不写 memo** 的自定义 `__deepcopy__` 类实测外层机制：单独调用 `deepcopy(src_bc, m_caller)` 后，外部传入的 `m_caller` 字典里出现了 `id(src_bc)` 键且值正是钩子返回的那个新实例（`m_caller[id(src_bc)] is res_one` 为 True）；更关键的是深拷贝 `[src_bc, src_bc]` 时，外层包装器在第一个元素钩子返回后就把它登记进了 memo，所以第二个元素直接命中缓存——`res_pair[0] is res_pair[1]` 为 True（兄弟重复引用依然只复制一次）！这就精确解释了前面「memo 回填发生在外层而非钩子里」的机制：兄弟节点间去重靠外层回填就够，只有**钩子内部尚未返回前就去递归自身相关子节点**（如自引用父字段）才要求钩子提前自登记。`self_referential_list_deepcopy_rebinds_inner_to_clone_shallow_points_original_bool=true` 和 `keyword_memo_param_populated_and_omitted_memo_uses_fresh_cache_per_call_bool=true` 最后确认：列表自引用深拷贝 `dl[1] is dl` 指回新列表而浅拷贝 `sl[1] is lst_cyc` 指回原列表；`memo` 参数支持关键字形式传参（`deepcopy(x, memo=m_kw)` 正常填充字典且结果为独立副本），省略 `memo` 时每次调用各自新建缓存所以后续默认深拷贝结果与之前 `kw_res` 不是同一对象。

## 注意事项与适用边界

- 默认 `copy.deepcopy` 每次调用新建 memo，若在大循环里反复深拷贝同一组大型只读基础结构会造成重复内存开销，可显式复用 memo 或改引用共享不可变配置。
- 对象图特别大或深度嵌套时，`deepcopy` 递归深度受 Python 解释器递归栈限制（自定义深层结构可遇到 `RecursionError`），超大结构考虑增量复制或迭代式深拷贝方案。
- 实现自定义 `__deepcopy__(self, memo)` 时务必先用参数里传进来的那个 `memo` 往下传给 `copy.deepcopy(child, memo)`，不要漏传让子树各自新建 memo 导致拓扑断裂。
- 如果只需要安全序列化传输纯 JSON 基本类型，有时先转纯 dict 再 JSON 序列化比深拷贝更合适（但元组会变 list、类型信息会丢，且循环引用 JSON 不支持，需按场景取舍）。

