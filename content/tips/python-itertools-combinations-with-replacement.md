---
title: combinations_with_replacement 池快照与索引序坑
slug: python-itertools-combinations-with-replacement
summary: cwr 构造时物化池、按下标产出组合；r 为 0 返回单个空元组，set(product) 不能去重排列。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-22'
publishedAt: '2026-08-22'
tags:
- python
- itertools
- stdlib
---

itertools.combinations_with_replacement 允许从池里可重复地选同一元素做组合，本文实测它的迭代器类型、池物化时机、下标顺序与边界参数行为，帮你避开 r 为零的空元组、生成器被提前抽干和用 set 对笛卡尔积去重这三类常见错误。

先划清边界：itertools.product、combinations、permutations 三者的基础对比以及 groupby、starmap、tee、batched、filterfalse 等经典配方已有专文讲解，本文不重复展开它们，只聚焦允许重复入选的组合函数 combinations_with_replacement（下文简称 cwr）本身。第一个反直觉事实是 cwr 不是普通函数而是一个迭代器类型：type(cwr) 就是 type，inspect.signature 签名是 (iterable, r)，其中 r 为必传参数不能省略，且支持位置参数与关键字参数混传。实例本身 iter(it) is it 成立，只能单趟消费，游标耗尽后再调 list 只会得到空列表。第二个关键认知是「惰性的是组合产出，不是输入池消费」：产出的组合元组确实逐个惰性给出，用 islice 取前几个很轻快；但在你写下 c = cwr(iterable, r) 完成构造的那一瞬间，整个 iterable 已经被完整物化成内部元组池——生成器的副作用在还没调用 next 时就全部触发。

参数与边界矩阵里也藏着几个容易写错断言的点。r 取 0 时返回的是长度为 1 的列表，里面装着唯一一个空元组 ()，而不是空列表 []；即便输入池本身是空字符串，cwr("", 0) 依然返回 [()]，而 cwr("", 2) 才返回 []。组合数量不受 r 必须小于等于池长度 n 的限制：池里只有 1 个字符时取 5 个位置照样给出唯一一种五连元组，池里只有 A 和 B 两个元素时取 500 个位置能给出 501 种组合。参数类型校验则很严格：r 为负整数抛 ValueError，浮点数、数字字符串和 None 都抛 TypeError；布尔值因属于 int 子类被当成 1 或 0 处理；关键字冲突或多余关键字同样抛 TypeError。

开发者最容易踩错的语义是「去重」和「顺序」。cwr 按池中的位置下标而非元素值工作：产出顺序是下标序列 i1 ≤ i2 ≤ … ≤ ir 的字典序，与元素本身能否比较大小毫无关系，所以字符串、整数、None 混排的池照样能组合；但池里若有重复值，不同下标会产出重复的组合值，cwr 不会替你按值去重。反过来，想用 product 加 set 去重模拟 cwr 也行不通：笛卡尔积里排列不同的元组作为 Python 元组并不相等，朴素 set(product) 一个都合并不了；必须先对每个元组内部 sorted 再 set 才行，而 sorted 又要求元素互相可比。理解这套按下标枚举与引用共享的机制后，你就能在多选配方、参数网格裁剪与组合计数场景里既写对结果又避免内存与性能陷阱。

## 操作与核心参数

下面这段核心代码按六组对照展示 cwr 的典型输出、空池与零元边界、池构造瞬间物化、快照后与原容器隔离、product 去重误区与 islice 惰性截取。其中生成器 gen 记录每次恢复执行的副作用事件，我们在只完成 cwr(gen(), 2) 构造、尚未调用 next 时就检查 events；另用 src 列表在构造后追加元素 Z，检验已构造迭代器的输出是否受原列表影响。

观察打印结果时注意三个数字组合：ABC_r0 打出 [()] 且 len 为 1，empty_r0_vs_r2 同时给出 [()] 和 []；pool_consumed_at_construct 与 snapshot_ignores_later_append 均为 True，证明池元组在构造时就已拍定；counts_product_set_dedup_cwr 一行依次打出 256、256、35、35——前两个数字揭示朴素 set(product) 完全没去重，只有按元组内排序归一后的集合去重（第三个数 35）才与 cwr 直接产出的条数（第四个数 35）一致，最后一行 islice 则展示无需展开全部 35 项就能依次拿到前三个组合。

```python
import itertools
import math
from itertools import islice

cwr = itertools.combinations_with_replacement
print('ABC_r2:', list(cwr('ABC', 2)))
print('ABC_r0:', list(cwr('ABC', 0)), 'len=', len(list(cwr('ABC', 0))))
print('empty_r0_vs_r2:', list(cwr('', 0)), list(cwr('', 2)))
print('single_pool_r5:', list(cwr('A', 5)))
print('index_order_CBA:', list(cwr('CBA', 2)))
print('mixed_pool_len:', len(list(cwr(['x', 1, None], 2))))

events = []
def gen():
    events.append('pull0')
    yield 'A'
    events.append('pull1')
    yield 'B'

it = cwr(gen(), 2)
print('pool_consumed_at_construct:', events == ['pull0', 'pull1'])
src = ['A', 'B']
snap = cwr(src, 2)
src.append('Z')
print('snapshot_ignores_later_append:', list(snap) == [('A', 'A'), ('A', 'B'), ('B', 'B')])

prod = list(itertools.product('ABCD', repeat=4))
dedup = sorted({tuple(sorted(t)) for t in prod})
direct = list(cwr('ABCD', 4))
print('counts_product_set_dedup_cwr:', len(prod), len(set(prod)), len(dedup), len(direct))
print('comb_formula_ok:', len(direct) == math.comb(4 + 4 - 1, 4) and dedup == direct)
print('islice_first3:', list(islice(cwr('ABCD', 4), 3)))
```

| 本机 Python 3.13.10 实测行为 | 签名与规范语义 | 本机 Python 3.13.10 实测行为 |
|---|---|---|
| iterable 输入池来源与构造物化规则 | 任意有限可迭代对象，构造瞬间被完整消费并转成内部元组池快照 | 生成器在构造时即被抽干；后续对原列表增删或翻转均不改变已拍定的池 |
| 参数 r（选取个数）的类型与取值约束规则 | 必传参数，支持位置或关键字传入，无默认省略用法；接受整型索引值 | 负数抛 ValueError；浮点、字符串、None 抛 TypeError；布尔 True 视同 1、False 视同 0 |
| r 等于 0 时零元组合的返回值边界与断言要点 | 数学上零元多重集组合恰有一种「什么都不选」的方案 | 非空池与空池均返回单元素列表 [()]；空池取正数 r 时才返回空列表 [] |
| r 大于池长度 n 时的可重复组合能力对照 | 允许同一池元素重复入选，故 r 不受 r ≤ n 限制（下标非递减） | 池长 1 取 r 恒产 1 项；池长 2 取 r 产出 r 加 1 项；combinations 在 r 大于 n 时产 0 项 |
| 产出顺序按池下标字典序而非元素值排序的机制 | 按池下标非递减序列字典序枚举，最右下标变化最快，不比较元素值大小 | 池为 CBA 则先产 C 开头组合；字符串、整数、None 混排不报错且无需排序能力 |
| 元素对象引用共享与 length_hint 支持情况 | 池元组与结果元组均保存原元素引用不复制；实例不实现 __length_hint__ | 同一可变对象重复出现改一处即全变；operator.length_hint 只返回调用方给的默认值 |
| 迭代器单次消费生命周期与序列化游标变化行为 | 类型本身可调用构造实例，实例 iter(it) is it 为 True，单趟消费游标不回退 | 同一实例第二次 list 得空列表；pickle 或 deepcopy 虽能存游标但触发 3.14 移除警告 |

## 配置多选方案生成与组合裁剪实战

假设你在写一个部署参数生成器：用户可以从三类镜像通道（稳定、测试、夜间）里允许重复地挑选指定个数组成一组灰度批次，或者从若干特性开关集合中选出 k 个开关组成一个组合方案做兼容性验证。此时自然想到 combinations_with_replacement，但在真实项目里输入往往不是现成的列表，而是读配置或查接口封装出来的生成器，并且要同时生成 r 等于 1、2、3 的多组方案。如果直接把同一个生成器 gen 连续传给三次 cwr(gen, r)，第一次构造就会把整个生成器物化抽干，后两次拿到的池是空元组——表现出来就是 r 为 2、3 的方案列表全部莫名其妙变成空列表。

正确操作步骤是把池与组合迭代器分开管理：第一步先显式执行 pool = list(gen())（或保持已有列表不变），把输入池物化一次并由你自己持有这份列表；第二步根据业务需要去重需求决定是否对 pool 先做保序去重——如果多个槽位代表不同权重项但值重复时会造成重复方案，就用 list(dict.fromkeys(pool)) 先合并同值项；如果槽位确实按原始位置区分，则保留原顺序原长度。第三步对每个需要的 r 分别调用 cwr(pool, r)，因为每次传入的是同一个常驻列表，三次各自物化出内容相同的内部池元组，互不抢生成器游标。

第四步控制下游消费规模：组合总数是 C(n + r - 1, r)，n 和 r 稍大时增长极快（例如 n 为 30、r 为 4 就有四万多种），不要随手 list(cwr(...)) 全量展开。只需要前若干条候选时直接用 islice(cwr(pool, r), limit) 边取边用，需要过滤特定组合时用生成器表达式配合条件判断惰性筛出，预估总量展示在界面上时用 math.comb(n + r - 1, r)（确保 n 至少为 1，空池单独处理）。最后千万不要为了求可重复组合去写 set(itertools.product(pool, repeat=r))——那既没去掉不同排列，又枚举了 n 的 r 次方个有序序列，对大型池来说内存和耗时都会成倍放大；cwr 直接按下标非递减只产出目标组合本身。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import inspect
import itertools
import math
from itertools import islice

cwr = itertools.combinations_with_replacement


def check_is_iterator_type_with_signature():
    assert type(cwr) is type
    assert isinstance(cwr, type) is True
    assert cwr.__name__ == 'combinations_with_replacement'
    assert cwr.__module__ == 'itertools'
    assert issubclass(cwr, object) is True
    assert str(inspect.signature(cwr)) == '(iterable, r)'
    it = cwr('AB', 1)
    assert iter(it) is it
    first = next(it)
    assert isinstance(first, tuple) and first == ('A',)
    return True


def check_exhausted_iterator_second_list_empty():
    it2 = cwr('XY', 2)
    first_pass = list(it2)
    second_pass = list(it2)
    assert first_pass == [('X', 'X'), ('X', 'Y'), ('Y', 'Y')], first_pass
    assert second_pass == [], second_pass
    assert next(cwr('Q', 1), 'NONE') == ('Q',)
    assert next(cwr('Q', 1), 'NONE') == ('Q',)
    it3 = cwr('AB', 1)
    assert next(it3) == ('A',)
    assert next(it3) == ('B',)
    try:
        next(it3)
        raise AssertionError('expected StopIteration')
    except StopIteration:
        pass
    return True


def check_exact_output_matrix_and_r0():
    got_r2 = list(cwr('ABC', 2))
    want_r2 = [('A', 'A'), ('A', 'B'), ('A', 'C'), ('B', 'B'), ('B', 'C'), ('C', 'C')]
    assert got_r2 == want_r2, got_r2
    got_r0 = list(cwr('ABC', 0))
    assert got_r0 == [()] and len(got_r0) == 1, got_r0
    got_r4 = list(cwr('ABC', 4))
    assert len(got_r4) == 15
    assert got_r4[0] == ('A', 'A', 'A', 'A')
    assert got_r4[-1] == ('C', 'C', 'C', 'C')
    assert len(list(itertools.combinations('ABC', 4))) == 0
    assert list(cwr('A', 5)) == [('A', 'A', 'A', 'A', 'A')]
    return True


def check_empty_pool_zero_vs_positive_r():
    assert list(cwr('', 2)) == []
    assert list(cwr('', 0)) == [()]
    assert list(cwr([], 0)) == [()]
    assert list(cwr([], 1)) == []
    assert list(cwr((), 3)) == []
    assert list(cwr(range(0), 0)) == [()]
    return True


def check_r_validation_bool_and_keyword_args():
    err_neg = ''
    try:
        cwr('ABC', -1)
    except Exception as exc:
        err_neg = type(exc).__name__
    assert err_neg == 'ValueError', err_neg

    for bad_r in (2.5, '2', None):
        err = ''
        try:
            cwr('ABC', bad_r)
        except Exception as exc:
            err = type(exc).__name__
        assert err == 'TypeError', (bad_r, err)

    assert list(cwr('AB', True)) == [('A',), ('B',)]
    assert list(cwr('AB', False)) == [()]
    assert list(cwr('AB', r=2)) == [('A', 'A'), ('A', 'B'), ('B', 'B')]
    assert list(cwr(iterable='AB', r=2)) == [('A', 'A'), ('A', 'B'), ('B', 'B')]
    for call_bad in (lambda: cwr('AB'), lambda: cwr('AB', 1, 2), lambda: cwr(None, 1)):
        err = ''
        try:
            call_bad()
        except Exception as exc:
            err = type(exc).__name__
        assert err == 'TypeError', err
    return True


def check_pool_materialized_eagerly_at_construct():
    events = []

    def gen():
        events.append('y0')
        yield 'A'
        events.append('y1')
        yield 'B'

    c = cwr(gen(), 2)
    assert events == ['y0', 'y1'], events
    assert list(c) == [('A', 'A'), ('A', 'B'), ('B', 'B')]

    src = ['A', 'B']
    c2 = cwr(src, 2)
    src.append('Z')
    src.clear()
    assert list(c2) == [('A', 'A'), ('A', 'B'), ('B', 'B')]
    return True


def check_single_shot_generator_second_cwr_gets_empty_pool():
    events = []

    def g():
        events.append('start')
        yield 'M'
        yield 'N'

    gen_obj = g()
    c1 = cwr(gen_obj, 1)
    assert events == ['start'], events
    c2 = cwr(gen_obj, 1)
    assert events == ['start'], events
    assert list(c1) == [('M',), ('N',)], list(c1)
    assert list(c2) == [], list(c2)
    return True


def check_shared_object_reference_not_copied():
    inner = [1]
    tup = list(cwr([inner], 2))[0]
    assert tup[0] is inner and tup[0] is tup[1]
    assert tup == ([1], [1])
    inner.append(2)
    assert tup == ([1, 2], [1, 2])
    assert tup[0] is inner and tup[1] is inner
    return True


def check_order_by_index_not_value_and_unorderable_ok():
    got_cba = list(cwr('CBA', 2))
    want_cba = [('C', 'C'), ('C', 'B'), ('C', 'A'), ('B', 'B'), ('B', 'A'), ('A', 'A')]
    assert got_cba == want_cba, got_cba
    mixed = list(cwr(['x', 1, None], 2))
    assert mixed == [
        ('x', 'x'), ('x', 1), ('x', None),
        (1, 1), (1, None), (None, None),
    ], mixed
    dup_pool = list(cwr('AA', 1))
    assert dup_pool == [('A',), ('A',)]
    return True


def check_formula_and_product_dedup_comparison():
    checks = []
    for n in (1, 2, 3, 4, 5):
        for r in (0, 1, 2, 3, 5):
            count = sum(1 for _ in cwr(range(n), r))
            checks.append(count == math.comb(n + r - 1, r))
    assert len(checks) == 25 and all(checks)

    prod_all = list(itertools.product('ABCD', repeat=4))
    assert len(prod_all) == 256
    assert len(set(prod_all)) == 256
    dedup_sorted = sorted({tuple(sorted(t)) for t in prod_all})
    assert len(dedup_sorted) == 35
    assert dedup_sorted == list(cwr('ABCD', 4))
    assert len(list(cwr('ABCD', 4))) == math.comb(4 + 4 - 1, 4)
    assert list(islice(cwr('ABCD', 4), 3)) == [('A', 'A', 'A', 'A'), ('A', 'A', 'A', 'B'), ('A', 'A', 'A', 'C')]
    return True


def main():
    checks = [
        ('is_iterator_type_with_signature', check_is_iterator_type_with_signature),
        ('exhausted_iterator_second_list_empty', check_exhausted_iterator_second_list_empty),
        ('exact_output_matrix_and_r0', check_exact_output_matrix_and_r0),
        ('empty_pool_zero_vs_positive_r', check_empty_pool_zero_vs_positive_r),
        ('r_validation_bool_and_keyword_args', check_r_validation_bool_and_keyword_args),
        ('pool_materialized_eagerly_at_construct', check_pool_materialized_eagerly_at_construct),
        ('single_shot_generator_second_cwr_gets_empty_pool', check_single_shot_generator_second_cwr_gets_empty_pool),
        ('shared_object_reference_not_copied', check_shared_object_reference_not_copied),
        ('order_by_index_not_value_and_unorderable_ok', check_order_by_index_not_value_and_unorderable_ok),
        ('formula_and_product_dedup_comparison', check_formula_and_product_dedup_comparison),
    ]
    assert len(checks) == 10
    assert len({k for k, _ in checks}) == 10
    for key, fn in checks:
        ok = fn()
        assert ok is True, key
    for key, _ in checks:
        print(f'{key}=true')


if __name__ == '__main__':
    main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
is_iterator_type_with_signature=true
exhausted_iterator_second_list_empty=true
exact_output_matrix_and_r0=true
empty_pool_zero_vs_positive_r=true
r_validation_bool_and_keyword_args=true
pool_materialized_eagerly_at_construct=true
single_shot_generator_second_cwr_gets_empty_pool=true
shared_object_reference_not_copied=true
order_by_index_not_value_and_unorderable_ok=true
formula_and_product_dedup_comparison=true
```

![combinations_with_replacement 池快照与索引序坑 终端实测输出截图](/images/python-itertools-combinations-with-replacement-output.png)

第一行 `is_iterator_type_with_signature=true` 确认 cwr 的类型身份与可迭代协议：type(cwr) 为 type，__module__ 是 itertools，签名精确为 (iterable, r)；实例化后 iter(it) is it 成立，第一次 next 返回一元元组。第 2 行 `exhausted_iterator_second_list_empty=true` 验证单次游标特性：cwr("XY", 2) 第一次 list 得到 [("X", "X"), ("X", "Y"), ("Y", "Y")] 三项，紧接着第二次 list 同一实例直接得到空列表；手动连续 next 消费完后再 next 则抛出 StopIteration。这说明「想再遍历一遍」必须重新调用 cwr 构造新迭代器，而不是对旧迭代器再套 list。第 3 行 `exact_output_matrix_and_r0=true` 把高频输出矩阵锁死：ABC 取 2 项精确等于 AA、AB、AC、BB、BC、CC 六对；取 0 项是 [()] 且长度为 1；ABC 取 4 项长度为 15，首项是四连 A、末项是四连 C，而对照组 itertools.combinations("ABC", 4) 长度是 0——因为 combinations 不允许重复选同一池位置，r 超过池长就无方案。

第 4 行 `empty_pool_zero_vs_positive_r=true` 专门区分空池与零元数的交叉情况：空字符串取 2 个位置是 []（没有东西可选来填两个槽位），但空字符串取 0 个位置仍是 [()]（不选任何元素也是一种完整方案）。第 5 行 `r_validation_bool_and_keyword_args=true` 覆盖了参数校验矩阵：r 为 -1 抛 ValueError，2.5、"2" 和 None 都抛 TypeError；r 传 True 等价于 1 得到 A 与 B 两个一元组，传 False 等价于 0 得到 [()]；关键字写法 cwr("AB", r=2) 与 cwr(iterable="AB", r=2) 都合法，而漏传 r、多传第三个位置参数或把 iterable 传 None 也都抛 TypeError。第 6 行 `pool_materialized_eagerly_at_construct=true` 给出了池物化时机的铁证：带副作用的生成器在只执行 c = cwr(gen(), 2) 这一行后，还没调用任何 next 或 list，events 列表就已经变成 ["y0", "y1"]；随后对原始列表 src 先 append("Z") 再 clear()，c2 的输出依然精确是 A 配 A、A 配 B、B 配 B 三项，不含 Z 也不受 clear 影响。

第 7 行 `single_shot_generator_second_cwr_gets_empty_pool=true` 进一步演示了一次性生成器被复用的后果：同一个生成器对象先构造 c1 再构造 c2，生成器函数体开头的 start 事件全程只触发了一次（c2 构造时生成器已耗尽，没有再产生新事件），结果 list(c1) 正常给出 M 与 N 两个一元组，list(c2) 却是空列表。第 8 行 `shared_object_reference_not_copied=true` 检验引用语义：池里只有一个列表对象 inner 时，产出的元组两个位置都指向同一个 inner（is 判断均为 True）；往 inner 里 append(2) 后，元组里两个位置的值同步变成 [1, 2]。这与 itertools.repeat 重复同一引用而不克隆对象的道理一致，处理不可变数字或字符串无感，处理可变对象批量组合时必须留意共享副作用。第 9 行 `order_by_index_not_value_and_unorderable_ok=true` 确认顺序由池下标决定：池传 "CBA" 时前三个组合依次是 CC、CB、CA，完全按 C 在前的池位置枚举，而不是按字母升序；池传混排的字符串、整数与 None 时正常产出六个组合且精确列表匹配，连重复值池 "AA" 取 1 项都照样产出两个相同的 ("A",)——位置不同就算不同选取。

第 10 行 `formula_and_product_dedup_comparison=true` 把计数公式与暴力替代方案放在一起做精确整数对账。对 n 从 1 到 5、r 取 0、1、2、3、5 的共 25 组组合，sum(1 for _ in cwr(range(n), r)) 与 math.comb(n + r - 1, r) 二十五次全部相等。再看替代写法：product("ABCD", repeat=4) 产出 4 的四次方即 256 个有序四元组，由于排列不同导致元组互不相等，朴素 len(set(product_all)) 竟然还是 256！只有先把每个元组内部排序归一（tuple(sorted(t))）再放进集合去重，数量才降到 35，且排序后的结果与池本身已有序的 list(cwr("ABCD", 4)) 逐项相等；最后用 islice 只取前三项，精确拿到全 A、AAB、AAC 三个四元组。

## 常见报错与排查对照

下表整理的是组合生成与参数校验中最典型的七类高频现象与异常，三列依次对应现象或报错类型、触发原因与可直接执行的处理方法。所有行为均在 Python 3.13.10 实测核实，覆盖 r 为 0 与空池误判、同一迭代器或生成器重复消费、参数类型与关键字冲突、池内重复值导致的假重复、以及用 product 加 set 或 sorted 替代 cwr 时出现的去重无效、排序崩溃与不可哈希报错。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| cwr 第二次 list 得到空列表 | 迭代器游标单趟消费已耗尽，iter(it) 返回自身不会重置进度 | 每次需要重新遍历时重新调用 cwr 构造新实例，不要复用已耗尽的迭代器 |
| r 为 0 时断言 [] 失败 | 零元组合在数学上恰有一个空组合方案，返回列表含一个空元组 () | 把期望写成含空元组的单元素列表 [()]，并用 len 等于 1 做校验 |
| ValueError（r 为负整数） | 组合个数参数 r 传了负数，解释器拒绝负长度选取语义 | 在调用前校验 r 为非负整数；若要表达不选请显式传 r 为 0 |
| TypeError（r 为字符串或浮点） | 把数字字符串或小数直接传给 r，cwr 不做隐式 int 转换 | 传入前显式转成 int 并确认语义；务必传非负整数或布尔以外的整型值 |
| 同一个输入生成器第二次组合结果为空 | cwr 构造时已把一次性生成器物化抽干，第二次构造拿到空池 | 先 pool = list(gen()) 手动物化一次，再让多个 cwr 共享这份列表池 |
| 输入池含重复值导致组合结果重复出现 | 输入池本身含重复值，cwr 按下标位置区分选取不按值去重 | 先用 list(dict.fromkeys(pool)) 对池值保序去重再传给 cwr |
| set(product) 数量仍是 n 的 r 次方 | 有序元组排列不同则不相等，set 无法合并顺序不同的组合 | 直接用 cwr 枚举；若元素可比也可先元组内 sorted 再 set 去重 |

## 深挖位置去重陷阱与序列化弃用警告

进阶脚本聚焦基础用法之外最容易在升级与生产环境踩雷的深层属性：cwr 对 length_hint 的支持程度究竟如何；在 Python 3.13.10 里对迭代中途的 cwr 实例做 pickle 或 copy.deepcopy 会发生什么（答案是状态能恢复但伴随指向 3.14 的弃用警告）；以及关键字参数绑定的边界冲突、池内重复值与异构不可比较、不可哈希元素在 cwr 和 product 两种路线下的截然不同命运。

同时我们还用精确序列断言检验了惰性游标推进规律（最右下标变化最快，跨进位时下标如何重置）、各元素频率的对称恒等式、r 远大于池长时的尾部元组排列，以及 r 为 2 时 cwr 恰好是「不重复组合 combinations 加上对角重复对」的不相交并集。下面结合 adv 的真实十行输出逐条解读这些规律背后的组合数学与解释器实现逻辑。

```python
import copy
import itertools
import math
import operator
import pickle
import warnings
from collections import Counter
from itertools import islice

cwr = itertools.combinations_with_replacement


def check_length_hint_not_implemented_returns_default():
    it = cwr('ABC', 2)
    assert hasattr(it, '__length_hint__') is False
    assert operator.length_hint(it, 12345) == 12345
    assert operator.length_hint(it, -1) == -1
    assert operator.length_hint(it) == 0
    next(it)
    assert operator.length_hint(it, 777) == 777
    assert len(list(it)) == 5
    return True


def check_pickle_and_deepcopy_state_warns_for_314():
    it = cwr('ABC', 2)
    assert next(it) == ('A', 'A')
    want_rest = [('A', 'B'), ('A', 'C'), ('B', 'B'), ('B', 'C'), ('C', 'C')]

    with warnings.catch_warnings(record=True) as w1:
        warnings.simplefilter('always')
        blob = pickle.dumps(it)
        it2 = pickle.loads(blob)
    assert any(issubclass(x.category, DeprecationWarning) and '3.14' in str(x.message) for x in w1)
    assert list(it2) == want_rest
    assert list(it) == want_rest

    it_b = cwr('AB', 2)
    next(it_b)
    with warnings.catch_warnings(record=True) as w2:
        warnings.simplefilter('always')
        cp = copy.deepcopy(it_b)
    assert any(issubclass(x.category, DeprecationWarning) for x in w2)
    assert list(cp) == [('A', 'B'), ('B', 'B')]
    assert list(it_b) == [('A', 'B'), ('B', 'B')]
    return True


def check_keyword_binding_conflicts_raise_typeerror():
    assert list(cwr(r=2, iterable='AB')) == [('A', 'A'), ('A', 'B'), ('B', 'B')]
    for fn in (
        lambda: cwr('AB', iterable='CD', r=1),
        lambda: cwr('AB', 1, extra=2),
        lambda: cwr(Iterable='AB', r=1),
    ):
        err = ''
        try:
            fn()
        except Exception as exc:
            err = type(exc).__name__
        assert err == 'TypeError', err
    return True


def check_pool_positions_not_deduplicated_when_values_equal():
    assert list(cwr('AA', 1)) == [('A',), ('A',)]
    aa2 = list(cwr('AA', 2))
    assert aa2 == [('A', 'A'), ('A', 'A'), ('A', 'A')]
    assert len(aa2) == 3 and len(set(aa2)) == 1

    aba2 = list(cwr('ABA', 2))
    want_aba = [('A', 'A'), ('A', 'B'), ('A', 'A'), ('B', 'B'), ('B', 'A'), ('A', 'A')]
    assert aba2 == want_aba, aba2
    assert len(aba2) == 6 and len(set(aba2)) == 4

    dedup_pool = list(dict.fromkeys('ABA'))
    assert dedup_pool == ['A', 'B']
    assert list(cwr(dedup_pool, 2)) == [('A', 'A'), ('A', 'B'), ('B', 'B')]
    return True


def check_islice_cursor_and_rightmost_index_fastest():
    it = cwr('ABCD', 3)
    first4 = list(islice(it, 4))
    assert first4 == [('A', 'A', 'A'), ('A', 'A', 'B'), ('A', 'A', 'C'), ('A', 'A', 'D')], first4
    assert next(it) == ('A', 'B', 'B')

    big = cwr(range(100), 6)
    take3 = list(islice(big, 3))
    assert take3 == [(0, 0, 0, 0, 0, 0), (0, 0, 0, 0, 0, 1), (0, 0, 0, 0, 0, 2)]
    assert next(big) == (0, 0, 0, 0, 0, 3)
    return True


def check_value_frequency_symmetry_and_r0_r1_identities():
    assert list(cwr('BAA', 1)) == [('B',), ('A',), ('A',)]
    assert list(cwr('BAA', 0)) == [()]
    for n in (1, 2, 3, 4):
        for r in (0, 1, 2, 4):
            combos = list(cwr(range(n), r))
            total_items = math.comb(n + r - 1, r)
            assert len(combos) == total_items
            for v in range(n):
                freq = sum(t.count(v) for t in combos)
                assert freq == (r * total_items // n), (n, r, v, freq)
            for t in combos:
                assert isinstance(t, tuple) and len(t) == r
            c_counter = Counter(len(t) for t in combos)
            assert c_counter == Counter({r: total_items})
    return True


def check_heterogeneous_unorderable_breaks_product_sort_dedup():
    mixed = ['cfg', 42, None]
    got = list(cwr(mixed, 2))
    want = [('cfg', 'cfg'), ('cfg', 42), ('cfg', None), (42, 42), (42, None), (None, None)]
    assert got == want, got
    assert len(list(itertools.product(mixed, repeat=2))) == 9
    assert len(set(itertools.product(mixed, repeat=2))) == 9
    err = ''
    try:
        _ = {tuple(sorted(t)) for t in itertools.product(mixed, repeat=2)}
    except Exception as exc:
        err = type(exc).__name__
    assert err == 'TypeError', err
    return True


def check_unhashable_pool_elements_work_in_cwr():
    a, b = [1], [2]
    res = list(cwr([a, b], 2))
    assert len(res) == 3
    assert res == [([1], [1]), ([1], [2]), ([2], [2])], res
    assert res[0][0] is a and res[0][1] is a
    assert res[1][0] is a and res[1][1] is b
    err = ''
    try:
        _ = set(itertools.product([a, b], repeat=2))
    except Exception as exc:
        err = type(exc).__name__
    assert err == 'TypeError', err
    return True


def check_pool_snapshot_survives_container_reorder_and_large_r():
    src = ['B', 'A', 'C']
    c = cwr(src, 2)
    src.reverse()
    src.append('D')
    src.pop(0)
    got = list(c)
    want = [('B', 'B'), ('B', 'A'), ('B', 'C'), ('A', 'A'), ('A', 'C'), ('C', 'C')]
    assert got == want, got
    assert type(c).__name__ == 'combinations_with_replacement'
    assert c.__class__ is cwr

    r = 500
    res500 = list(cwr('AB', r))
    assert len(res500) == 501 == math.comb(r + 1, r)
    assert res500[0] == ('A',) * r
    assert res500[1] == ('A',) * (r - 1) + ('B',)
    assert res500[len(res500) - 2] == ('A',) + ('B',) * (r - 1)
    assert res500[-1] == ('B',) * r
    return True


def check_cwr_equals_combinations_plus_diagonal_for_r2():
    c = list(cwr('ABCD', 2))
    no_rep = list(itertools.combinations('ABCD', 2))
    perm2 = list(itertools.permutations('ABCD', 2))
    assert len(c) == 10 and len(no_rep) == 6 and len(perm2) == 12
    diag = {(x, x) for x in 'ABCD'}
    assert set(no_rep).issubset(set(c))
    assert set(no_rep).isdisjoint(diag)
    assert set(c) == (set(no_rep) | diag)
    assert math.comb(5, 2) == math.comb(4, 2) + 4 == 10
    return True


def main():
    checks = [
        ('length_hint_not_implemented_returns_default', check_length_hint_not_implemented_returns_default),
        ('pickle_and_deepcopy_state_warns_for_314', check_pickle_and_deepcopy_state_warns_for_314),
        ('keyword_binding_conflicts_raise_typeerror', check_keyword_binding_conflicts_raise_typeerror),
        ('pool_positions_not_deduplicated_when_values_equal', check_pool_positions_not_deduplicated_when_values_equal),
        ('islice_cursor_and_rightmost_index_fastest', check_islice_cursor_and_rightmost_index_fastest),
        ('value_frequency_symmetry_and_r0_r1_identities', check_value_frequency_symmetry_and_r0_r1_identities),
        ('heterogeneous_unorderable_breaks_product_sort_dedup', check_heterogeneous_unorderable_breaks_product_sort_dedup),
        ('unhashable_pool_elements_work_in_cwr', check_unhashable_pool_elements_work_in_cwr),
        ('pool_snapshot_survives_container_reorder_and_large_r', check_pool_snapshot_survives_container_reorder_and_large_r),
        ('cwr_equals_combinations_plus_diagonal_for_r2', check_cwr_equals_combinations_plus_diagonal_for_r2),
    ]
    assert len(checks) == 10
    assert len({k for k, _ in checks}) == 10
    for key, fn in checks:
        ok = fn()
        assert ok is True, key
    for key, _ in checks:
        print(f'{key}=true')


if __name__ == '__main__':
    main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
length_hint_not_implemented_returns_default=true
pickle_and_deepcopy_state_warns_for_314=true
keyword_binding_conflicts_raise_typeerror=true
pool_positions_not_deduplicated_when_values_equal=true
islice_cursor_and_rightmost_index_fastest=true
value_frequency_symmetry_and_r0_r1_identities=true
heterogeneous_unorderable_breaks_product_sort_dedup=true
unhashable_pool_elements_work_in_cwr=true
pool_snapshot_survives_container_reorder_and_large_r=true
cwr_equals_combinations_plus_diagonal_for_r2=true
```

第一行 `length_hint_not_implemented_returns_default=true` 打破了一个想当然的预期：很多人以为 itertools 迭代器都能用 __length_hint__ 预估剩余条数，实测 cwr 实例上根本没有 __length_hint__ 属性，operator.length_hint(it, 12345) 原样返回调用方给的默认值 12345（不传默认则得 0），即便先 next 消费掉一项再测也一样。所以要预估组合条数必须自己用 math.comb(n + r - 1, r) 计算，不能靠 length_hint 做进度条或预分配依据。第二行 `pickle_and_deepcopy_state_warns_for_314=true` 是本机 3.13.10 特有的重要发现：我们先从 cwr("ABC", 2) 里 next 掉首项 AA，再用 pickle.dumps 序列化并反序列化出 it2，it2 继续 list 恰好得到剩下的五个组合，且原迭代器 it 自己 list 出来也是同样的五项（反序列化不会推进原游标）；copy.deepcopy 在中途状态下同样复制出独立的剩余游标。但两种操作在 warnings.catch_warnings(record=True) 里都捕获到了 DeprecationWarning，且消息里明确包含 3.14——解释器正在警告 pickle、copy、deepcopy 对 itertools 迭代器的支持将在 Python 3.14 移除！如果你的测试套件用 warnings.simplefilter("error") 或严格检查 stderr，未捕获这个警告会直接报错；工程上也不建议把 itertools 迭代器游标持久化到磁盘，改为持久化输入池与消费偏移量才是跨版本安全做法。

第三行 `keyword_binding_conflicts_raise_typeerror=true` 补齐参数绑定的反例：虽然关键字传参合法，但同时给位置和关键字传同一个 iterable（cwr("AB", iterable="CD", r=1)）会因同一参数多次赋值抛 TypeError；传入签名里不存在的 extra 关键字、或把关键字名大小写错写成 Iterable 同样抛 TypeError——关键字名称严格区分大小写。第四行 `pool_positions_not_deduplicated_when_values_equal=true` 把「按下标不按值」推向极端：池为 AA 时取 1 项得到两个完全一样的 ("A",)；取 2 项得到三个值完全相等的 ("A", "A") 元组，列表长度是 3（对应下标对 00、01、11），但放进 set 里只剩 1 个元素。池为 ABA 取 2 项时精确产出 (A,A)、(A,B)、(A,A)、(B,B)、(B,A)、(A,A) 共六项，去重后只有四种不同元组；如果先用 list(dict.fromkeys("ABA")) 把池保序去重成 A 和 B，再调 cwr 才得到干净的 AA、AB、BB 三种组合。

第 5、6 行 `islice_cursor_and_rightmost_index_fastest=true` 与 `value_frequency_symmetry_and_r0_r1_identities=true` 从序列推进和数学不变量两侧交叉印证算法。在 ABCD 取 3 项时，islice 拿走前四项 AAA、AAB、AAC、AAD 后，紧接着 next 出来的是 ABB 而不是 AAC 之类——因为枚举的是下标元组的字典序，最右下标先到顶（右下标从 0 涨到 3），随后倒数第二下标加一变成 B，右侧下标重置为相同下标 1 变成 B，于是进入 ABB。对 range(100) 取 6 元组时 islice 只拉前三项不会预展开全部组合，游标精确停在下一个 (0,0,0,0,0,3)。第 6 行还验证了 r 为 1 时输出就是原池逐项包成一元组（保持 BAA 的原始顺序和重复值），以及对称性恒等式：当池是 n 个互不相同元素（range(n)）时，每个元素在所有产出组合里出现的总频次完全相等，精确等于 r 乘总组合数再除以 n；而所有组合里元组长度分布的 Counter 只有一项——长度恰为 r、计数恰为 C(n+r-1, r)。

第 7、8 行 `heterogeneous_unorderable_breaks_product_sort_dedup=true` 和 `unhashable_pool_elements_work_in_cwr=true` 给出了 cwr 不可替代 product 去重的两个硬核场景。第一组池为 ["cfg", 42, None]：cwr 正常产出六个组合，而 product 产生九个有序二元组、朴素 set 也是九个；若尝试用 tuple(sorted(t)) 归一再去重，sorted 比较字符串和整数大小直接抛 TypeError！第二组池元素是两个列表对象 a 与 b：cwr 照常给出三个组合 ([1],[1])、([1],[2])、([2],[2])，并且第一个组合的左右两个元素 is a 为 True（保留对象身份引用），而 set(product([a, b], repeat=2)) 因元组里含不可哈希列表直接抛 TypeError。也就是说，只要池元素不可互相排序或不可哈希，product 去重路线就会崩溃，cwr 依然稳健工作。最后两行 `pool_snapshot_survives_container_reorder_and_large_r=true` 和 `cwr_equals_combinations_plus_diagonal_for_r2=true` 再确认快照隔离与组合恒等式：构造后把原列表 reverse、append("D") 又 pop(0)，池仍是 B、A、C，输出精确保持 BB、BA、BC、AA、AC、CC 六项；r 取 500 配两元素池时共 501 项，首项是 500 个 A，第二项是 499 个 A 后跟一个 B（最右位先变），倒数第二项则是 1 个 A 后跟 499 个 B（索引序列只剩最前一个 0）。而在 r 为 2 时，cwr 集合恰好等于 combinations 六对再加上四个对角重复对，满足 C(5,2) = C(4,2) + 4 即 n(n+1)/2 的精确拆解。

## 注意事项与适用边界

- 惰性的是组合产出而非输入消费：不要把无限迭代器（如 itertools.count 或无次数限制的 repeat）传给 cwr，构造函数会在物化池元组时无限拉取导致进程永久卡死。
- Python 3.13 中 pickle 或 deepcopy 迭代器虽能保留游标，却会发出 Python 3.14 移除该支持的弃用警告；开启警告即错误模式的环境应捕获处理或改存输入池与偏移量。
- cwr 按池下标位置区分元素而不按元素值去重；池内存在相等值时会产出值相同的多个组合，若只需不同取值的多重集组合请先对池做保序去重。
- 结果元组与池中的元素是引用共享关系而非深拷贝副本；对可变对象池反复组合时修改某个元素内部状态会同时改变所有引用它的组合位置。

