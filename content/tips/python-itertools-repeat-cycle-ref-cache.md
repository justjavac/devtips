---
title: itertools 的 repeat 与 cycle：引用共享、缓存与游标实测
slug: python-itertools-repeat-cycle-ref-cache
summary: repeat 重复同一对象引用，cycle 首轮边读边缓存；无限迭代一律用 islice 截取
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-23'
publishedAt: '2026-08-23'
tags:
- python
- itertools
- iterators
- stdlib
---

`itertools` 中 `count` 生成等差数列、`repeat` 重复同一个对象引用、`cycle` 循环重放并缓存序列元素，本篇专攻后两者的引用语义、内部缓存与游标行为。

很多教程把 `itertools.repeat` 和 `itertools.cycle` 简单归为「生成重复序列的小工具」，但在真实项目里最容易出问题的恰恰是这两个看似简单的接口。本机 Python 3.13.10 实测发现，`repeat` 的第二个参数 `times` 用方括号标注可选，却并不意味着可以显式传 `None`：省略第二参得到无限重复迭代器，传 `None` 则当场抛 `TypeError`；负数次数不会报错而是静默返回空迭代器。更关键的是，`repeat` 从不拷贝传入的对象，它保存的只是同一个引用的多份指针，用 `repeat([], 3)` 去初始化多行独立数组时，改其中一行会把所有行甚至原列表一起改掉。

`cycle` 的难点则集中在「内部缓存什么时候定型」与「迭代器游标是有状态的」这两件事上。很多人以为 `cycle(src)` 会在创建瞬间给 `src` 拍一张静态快照，再用独立副本循环播放；实测表明它是在第一轮迭代时边从源迭代器拉取元素、边把元素逐个追加进内部缓存列表，直到原迭代器抛出 `StopIteration` 后才切换为只遍历缓存重放。因此第一轮还没走完时往源列表追加元素，新元素会被收进缓存；而一旦已经越过第一轮进入缓存重放，再往源列表追加元素就不会出现在循环里。这一机制让 `cycle` 能把只能消费一次的生成器变成可无限重放的流，也决定了它对无限输入流有着致命的记忆累积风险。

第三个容易被忽视的事实是 `repeat` 和 `cycle` 返回的对象本身就是迭代器（`iter(it) is it` 为 True），不是可以反复从头遍历的列表容器。在同一个迭代器上连续两次调用 `islice` 或 `list`，第二次只会从上次停下的游标位置继续往后走，有限 `repeat` 耗尽后再取只能得到空列表。本篇用精确的列表相等断言把这些行为逐条固定下来，并补充了 `length_hint`、关键字参数、`__index__` 协议和部分消费后的剩余计数等实测边界，帮助你写出既省内存又行为可预期的迭代器组合代码。r

## 操作与核心参数

下面这份核心代码在纯内存中对比两组关键现象：前半部分演示 `repeat` 对可变列表的共享引用、`map(list, ...)` 浅拷贝带来的独立副本、`times` 为负数和 `None` 的不同处理，以及有限迭代器第二次物化得到空列表；后半部分连续在同一个 `cycle` 对象上先截取 8 项再截取 4 项，验证游标接续，并用两组「先取几项、再往原列表追加、再取几项」的对照展示缓存封存前后的差异。

输出的八行结果全部是固定的短字符串或布尔值，没有任何内存地址或随机内容。重点看最后两行 `cycle_phase_a`：`pa1` 取到 `x,y,x` 时已经跨过了第一轮进入缓存重放，所以之后 append 的 `'z'` 不会出现在后续 4 项里，与正文中缓存仍在增长阶段的场景 B 形成鲜明对照。r

```python
import itertools
from itertools import islice

base = ['orig']
shared = list(itertools.repeat(base, 3))
shared[0].append('mut')
indep = list(map(list, itertools.repeat(['clean'], 3)))
indep[0].append('only0')
it = itertools.repeat('Q', 2)
first_q = list(it)
second_q = list(it)
c = itertools.cycle(['a', 'b', 'c'])
cyc8 = list(islice(c, 8))
cyc_next4 = list(islice(c, 4))
src_a = ['x', 'y']
cy_a = itertools.cycle(src_a)
pa1 = list(islice(cy_a, 3))
src_a.append('z')
pa2 = list(islice(cy_a, 4))
none_err = ''
try:
    itertools.repeat('M', None)
except TypeError as exc:
    none_err = type(exc).__name__
assert shared == [['orig', 'mut']] * 3 and base == ['orig', 'mut']
assert indep == [['clean', 'only0'], ['clean'], ['clean']]
assert first_q == ['Q', 'Q'] and second_q == []
assert cyc8 == ['a', 'b', 'c', 'a', 'b', 'c', 'a', 'b'] and cyc_next4 == ['c', 'a', 'b', 'c']
assert pa1 == ['x', 'y', 'x'] and pa2 == ['y', 'x', 'y', 'x']
print('repeat_neg_times=' + str(list(itertools.repeat('A', -2))))
print('repeat_same_ref=' + str(shared[0] is base and shared[2] is base))
print('repeat_indep_copy=' + str(indep == [['clean', 'only0'], ['clean'], ['clean']]))
print('times_none_err=' + none_err)
print('repeat_second_list_empty=' + str(second_q == []))
print('cycle_first_8=' + ','.join(cyc8))
print('cycle_next_4=' + ','.join(cyc_next4))
print('cycle_cache_sealed=' + ','.join(pa1 + pa2))
```

| 实测行为与边界 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| `itertools.repeat(obj, times)` | 按指定次数重复对象 obj，第二参可省略 | 省略第二参无限重复，times 为 0 或负数返回空迭代器，传 None 抛 `TypeError` |
| `itertools.repeat` 的关键字参数 | 支持 object 与 times 命名传参 | 实测 repeat('K', times=2) 与按 `object` 关键字传参均产出两个 `'K'` |
| `itertools.cycle(iterable)` | 循环重放可迭代对象的元素 | 第一轮边读边缓存进内部列表，源耗尽后只遍历缓存无限循环 |
| `itertools.islice(it, n)` | 截取迭代器前 n 个元素物化为列表 | 有界消费无限 repeat 或非空 cycle 的标准方式，不会触发无界内存增长 |
| `map(list, repeat(obj, n))` | 对每个重复引用做一层列表浅拷贝 | 生成 n 个独立外层列表，但嵌套在里面的子列表仍是共享引用 |
| `map(copy.deepcopy, repeat(obj, n))` | 对每个引用做深拷贝生成完全独立副本 | 只在 `times` 有限或外层有 `islice` 限界时物化，避免对无限迭代器裸调 `list` |
| `iter(it) is it` 与重复物化 | 判断返回对象是否自身就是迭代器 | 两者返回的都是一次性迭代器，连续两次 `list` 第二次为空或接续游标 |
| `operator.length_hint(it)` | 查询迭代器建议剩余长度提示 | 有限 repeat 返回剩余次数，无限 repeat 与 cycle 实测均返回 0 |

## 批量初始化独立配置行与生成固定周期信号

假设你在写一个图像处理或测试数据生成脚本，需要构造一个 100 行 3 列的初始参数矩阵，每一行初始值都是 `['idle', 0]`；同时还要给一组 12 个采样点按 `['A', 'B', 'C']` 的固定周期贴上标签。直觉上很多新手会写 `list(itertools.repeat(['idle', 0], 100))` 或 `list(itertools.repeat(0, 100))`：对于不可变的整数 0，`repeat` 共享引用完全无害且极省内存；但一旦元素换成列表 `['idle', 0]`，`repeat` 只是把这个列表的引用复制了 100 份指针放进外层列表，随后把第 0 行第 1 列改成 99 时，你会发现 `rows[1]` 到 `rows[99]` 的第二列也全变成了 99，因为它们指向的是同一个内层列表对象。

对「每个位置需要独立可变列表」的场景，正确写法是用 `map(list, itertools.repeat(template, 100))` 再物化——`repeat` 在这里提供 100 次对同一模板引用的迭代（迭代器本身只保存一个引用，内存开销是常数级），`map(list, ...)` 每次迭代调用一次 `list(...)` 浅拷贝生成新外层列表。如果模板里还嵌套了子列表（例如二维矩阵里每个格子又是列表），`map(list, ...)` 只复制最外层，内层仍然共享，这时应改用 `map(copy.deepcopy, itertools.repeat(template, 100))` 让每个元素做深拷贝。给周期信号贴标签时，用 `zip(samples, itertools.cycle(['A', 'B', 'C']))` 非常自然：`samples` 是有限列表，长度只有 12，`zip` 在消费完第 12 个采样点后就停止，不会让无限循环的 `cycle` 无界运行。

实际操作时还有三个必须养成的习惯。第一，永远用 `itertools.islice(cycle_it, count)` 截取有限条数再转列表，绝不对省略 `times` 的 `repeat` 或非空 `cycle` 直接调用无参 `list()`，也不要写不带 `break` 的 `for` 循环。第二，如果你只需要循环固定前缀，而数据源是一个可能很长的生成器（比如大文件逐行解析器的前若干行），可以先套一层有限的 `islice`（例如 `itertools.islice(stream, 20)`）再交给 `cycle`——这样 `cycle` 的第一轮在读完 20 项后就结束，缓存只保留 20 个元素，之后无限重放的就是这 20 项。第三，不要假设对 `cycle` 迭代器分段调用 `islice` 每次都会从周期起点开始：先取了 8 项再取 4 项时，第二次是从第 9 项的周期相位接着往后走，需要每次独立重放起点时应重新调用 `itertools.cycle(...)` 创建新迭代器。r

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import itertools
import sys
from itertools import islice


results = []
failures = []


def run_one(key, fn):
    try:
        ok = fn()
        results.append((key, ok is True))
        if ok is not True:
            failures.append((key, 'returned_non_true', repr(ok)))
    except Exception as exc:
        results.append((key, False))
        failures.append((key, type(exc).__name__, str(exc)))


def check_finite():
    return (
        list(itertools.repeat('A', 3)) == ['A', 'A', 'A']
        and list(itertools.repeat('A', 1)) == ['A']
        and list(itertools.repeat('A', 0)) == []
        and list(itertools.repeat('A', -2)) == []
        and list(itertools.repeat('A', -100)) == []
    )


def check_bad_times():
    flags = []
    for bad in (2.5, '3', None):
        try:
            itertools.repeat('A', bad)
            flags.append(False)
        except TypeError:
            flags.append(True)
        except Exception:
            flags.append(False)
    return flags == [True, True, True]


def check_omitted_times():
    four = list(islice(itertools.repeat('Z'), 4))
    fifty = list(islice(itertools.repeat('Z'), 50))
    none_obj = list(islice(itertools.repeat(None), 3))
    return (
        four == ['Z', 'Z', 'Z', 'Z']
        and len(fifty) == 50
        and all(x == 'Z' for x in fifty)
        and none_obj == [None, None, None]
    )


def check_shared_ref():
    base = ['orig']
    r = list(itertools.repeat(base, 3))
    same_ref = len(r) == 3 and r[0] is r[1] and r[1] is r[2] and len({id(x) for x in r}) == 1
    r[0].append('added')
    return (
        same_ref
        and r[2] == ['orig', 'added']
        and base == ['orig', 'added']
        and r == [['orig', 'added'], ['orig', 'added'], ['orig', 'added']]
    )


def check_map_list():
    src_b = ['clean']
    m = list(map(list, itertools.repeat(src_b, 3)))
    distinct = m[0] is not m[1] and m[1] is not m[2] and m[0] is not m[2]
    m[0].append('only0')
    return (
        distinct
        and m[0] == ['clean', 'only0']
        and m[1] == ['clean']
        and m[2] == ['clean']
        and src_b == ['clean']
    )


def check_exhaustion():
    it = itertools.repeat('Q', 2)
    self_iter = iter(it) is it
    first = list(it)
    second = list(it)
    fresh = list(itertools.repeat('Q', 2))
    return self_iter and first == ['Q', 'Q'] and second == [] and fresh == ['Q', 'Q']


def check_cycle_cursor():
    c = itertools.cycle(['a', 'b', 'c'])
    self_iter = iter(c) is c
    s1 = list(islice(c, 8))
    s2 = list(islice(c, 4))
    return (
        self_iter
        and s1 == ['a', 'b', 'c', 'a', 'b', 'c', 'a', 'b']
        and s2 == ['c', 'a', 'b', 'c']
    )


def check_cycle_empty_gen():
    empty_list = list(islice(itertools.cycle([]), 5))
    empty_direct = list(itertools.cycle([]))
    empty_tuple = list(islice(itertools.cycle(()), 3))
    gen_replay = list(islice(itertools.cycle((n for n in [1, 2])), 5))
    return (
        empty_list == []
        and empty_direct == []
        and empty_tuple == []
        and gen_replay == [1, 2, 1, 2, 1]
    )


def check_phase_a():
    src_a = ['x', 'y']
    cy_a = itertools.cycle(src_a)
    part_a1 = list(islice(cy_a, 3))
    src_a.append('z')
    part_a2 = list(islice(cy_a, 4))
    return part_a1 == ['x', 'y', 'x'] and part_a2 == ['y', 'x', 'y', 'x']


def check_phase_b():
    src_b = ['p', 'q']
    cy_b = itertools.cycle(src_b)
    part_b1 = list(islice(cy_b, 1))
    src_b.append('r')
    part_b2 = list(islice(cy_b, 5))
    return part_b1 == ['p'] and part_b2 == ['q', 'r', 'p', 'q', 'r']


def main():
    run_one('repeat_finite_counts_exact', check_finite)
    run_one('repeat_bad_times_typeerror', check_bad_times)
    run_one('repeat_omitted_bounded_exact', check_omitted_times)
    run_one('repeat_shared_ref_mutates_all', check_shared_ref)
    run_one('repeat_map_list_independent', check_map_list)
    run_one('repeat_exhaustion_no_reset', check_exhaustion)
    run_one('cycle_cursor_continues_exact', check_cycle_cursor)
    run_one('cycle_empty_and_gen_replay', check_cycle_empty_gen)
    run_one('cycle_cache_sealed_phase_a', check_phase_a)
    run_one('cycle_cache_grows_phase_b', check_phase_b)

    if len(results) != 10 or not all(v is True for _, v in results):
        for item in failures:
            print('CHECK_FAIL', item, file=sys.stderr)
        sys.exit(1)
    for key, _ in results:
        print(f'{key}=true')


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
repeat_finite_counts_exact=true
repeat_bad_times_typeerror=true
repeat_omitted_bounded_exact=true
repeat_shared_ref_mutates_all=true
repeat_map_list_independent=true
repeat_exhaustion_no_reset=true
cycle_cursor_continues_exact=true
cycle_empty_and_gen_replay=true
cycle_cache_sealed_phase_a=true
cycle_cache_grows_phase_b=true
```

![itertools 的 repeat 与 cycle：引用共享、缓存与游标实测 终端实测输出截图](/images/python-itertools-repeat-cycle-ref-cache-output.png)

前三条断言把 `repeat` 的 `times` 参数规则测得明明白白。`repeat_finite_counts_exact=true` 验证 `repeat('A', 3)` 得到 `['A', 'A', 'A']`，`times` 为 1 得到单元素列表，为 0 得到空列表 `[]`，而传负整数 `-2` 甚至 `-100` 同样静默得到 `[]` 而不抛任何异常——C 实现内部把计数器与 0 比较，小于等于 0 直接结束迭代。`repeat_bad_times_typeerror=true` 则验证三种非法 `times` 都在调用构造函数那一刻抛 `TypeError`：浮点数 `2.5`（不做隐式取整）、数字字符串 `'3'`（不把字符串解析成整数），以及最容易误解的显式 `None`。注意我们测试非法参数时只在 `try` 里调用 `itertools.repeat` 构造函数本身，并不对无限迭代器调 `list()`，因为类型错误在 C 层解析参数阶段就已经抛出。`repeat_omitted_bounded_exact=true` 把「省略参数」与「显式传 None」的区别摆到了明处：只传第一个参数 `'Z'` 时，`islice` 截取 4 项得到 `['Z', 'Z', 'Z', 'Z']`，截取 50 项也精确得到 50 个 `'Z'`，证明它是安全的常数内存无限迭代器；而签名里的可选方括号 `[times]` 只代表「位置参数可以省略」，不代表接受 `None` 哨兵。同一项还验证了把 `None` 当作**第一个**参数 `repeat(None)` 完全合法（它是被重复的对象本身），`islice` 取 3 项得到 `[None, None, None]`——出问题的从来不是 `None` 这个对象，而是把它塞进 `times` 位置。

第四到第六条揭示引用共享与迭代器一次性身份。`repeat_shared_ref_mutates_all=true` 用 `base` 初始化为 `['orig']` 构造长度为 3 的列表 `r`，断言 `r[0] is r[1]`、`r[1] is r[2]` 全为 True 且 `id` 去重集合大小为 1（内存里只有 1 个列表对象地址）；随后对 `r[0].append('added')` 后，不仅 `r[2]` 变成 `['orig', 'added']`，连外部变量 `base` 本身也变成了 `['orig', 'added']`，`r` 中三个槽位全是新内容。`repeat_map_list_independent=true` 给出对症解法：用 `map(list, repeat(src_b, 3))` 时三个外层列表两两 `is not`，对 `m[0].append('only0')` 后只有 `m[0]` 变为 `['clean', 'only0']`，`m[1]`、`m[2]` 和原模板 `src_b` 都仍是 `['clean']`。`repeat_exhaustion_no_reset=true` 说明为什么复制引用不会重复拷贝数据却又能重复产出：`iter(it) is it` 为 True 表明 `repeat` 返回的对象自身就是迭代器，第一次 `list(it)` 消费掉 `'Q', 'Q'` 后内部剩余计数归零，紧接着第二次对同一个 `it` 调 `list(it)` 得到 `[]`；只有重新调用 `itertools.repeat('Q', 2)` 新建迭代器对象才又能拿到 `['Q', 'Q']`。

第七、八两条展示 `cycle` 的游标连续性与空/一次性输入。`cycle_cursor_continues_exact=true` 严格在同一个迭代器 `c`（元素为 a、b、c）上先执行 `islice(c, 8)`，再紧接着执行 `islice(c, 4)`：第一段精确为 a、b、c、a、b、c、a、b（第二轮走完 a 和 b），第二段精确为 `['c', 'a', 'b', 'c']`——它从第 9 项本该是 `'c'` 的位置继续，而不是重新从 `'a'` 开始。这种连续性说明 `cycle` 内部维护着持久游标状态，连续分段 `islice` 等价于在一条无限流上分段取水。`cycle_empty_and_gen_replay=true` 覆盖了边界与惰性来源：空列表 `cycle([])` 用 `islice` 取 5 项或直接 `list`（空输入只有 0 项，直接 `list` 安全）都得到 `[]`，空元组 `islice` 取 3 项也是 `[]`，空序列立即耗尽不会死循环；而一次性生成器 `(n for n in [1, 2])` 本身只能被消费一轮，`cycle` 却在 `islice` 取 5 项时精确产出 `[1, 2, 1, 2, 1]`，证明生成器里的 `1, 2` 已被缓存下来供后续循环重放。

最后两条 A/B 对照实验精确刻画了缓存「何时增长、何时封存」。`cycle_cache_sealed_phase_a=true` 对应初始 `['x', 'y']`：先取 3 项得到 `partA1` 为 `['x', 'y', 'x']`，第 3 项 `'x'` 来自缓存重放的第一项，说明原列表迭代器已经耗尽、`cycle` 已切换到只遍历内部缓存列表；此时再往 `srcA` append `'z'` 只改了外部原列表，后续 `islice(cyA, 4)` 得到的 `partA2` 精确为 `['y', 'x', 'y', 'x']`，完全是缓存 `['x', 'y']` 的接续，不含 `'z'`。`cycle_cache_grows_phase_b=true` 对应初始 `['p', 'q']`：这次只先取 1 项 `partB1` 为 `['p']`，第一轮源迭代器才走了一步还没耗尽；此时 append `'r'` 后，下一次迭代读取底层列表迭代器时读到了新元素 `'r'`，于是 `'q'` 和 `'r'` 先后被收进缓存，`partB2` 精确等于 `['q', 'r', 'p', 'q', 'r']`，循环周期已从两元素扩成三元素的 `['p', 'q', 'r']`。两组结果合起来一句话点透机制：`cycle` 并不是创建时拍死快照，而是动态地把第一轮拉到的元素攒进缓存列表，只有遇到 `StopIteration` 才封存缓存转入纯缓存循环。r

## 常见报错与排查对照

下面这张表整理了 `itertools.repeat` 与 `itertools.cycle` 在实际编码中最常见的异常、错误结果和性能陷阱，涵盖参数类型误传、可变引用误共享、无限迭代器物化失控与游标位置误判等场景，方便对照排查。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `TypeError`（`times` 传 `None`） | 把可省略参数误解为默认接收 None，显式传入第二参 None | 需要无限重复时只传第一个对象参数省略 times，不要写显式 None |
| `TypeError`（`times` 传小数或字符串） | 浮点 `2.5` 无 `__index__` 协议，字符串 `'3'` 不会被自动转成整数 | 传入真正的整数次数（`__index__` 返回整数的对象也可），先显式 `int` 转换字符串 |
| 改一行数据所有重复行都变了 | `repeat` 只复制对象引用不拷贝对象，所有槽位指向同一可变对象 | 改用 `map(list, repeat(obj, n))` 做浅拷贝，嵌套结构用 `map(copy.deepcopy, ...)` |
| 第二次遍历同一个迭代器得到空列表 | `repeat` 本身是一次性迭代器，游标与剩余计数耗尽后不会自动重置 | 需要重新遍历时重新调用 `repeat` 创建新迭代器，或先物化为可重入列表 |
| 对无限 `repeat` 或 `cycle` 调 `list` 卡死 | 无限流永不耗尽，物化成列表会无限分配内存直至内存耗尽 | 所有物化点统一套 `itertools.islice(it, 固定条数)` 只取有限前缀 |
| 对无限数据流用 `cycle` 内存持续上涨 | `cycle` 第一轮未结束前会把每个拉到的元素追加进内部缓存列表 | 先用有限 `islice` 截取固定窗口再交给 `cycle`，或改用其他滑动缓存结构 |
| 分段 `islice` 第二段没从头开始循环 | 同一 `cycle` 迭代器游标有状态，第二次 `islice` 从上次停止相位继续 | 需要独立周期起点时新建 `cycle` 实例，或先保存首个有限周期列表再按需循环 |
| 传给 `cycle` 的列表后续 append 行为不一致 | 第一轮是否结束决定新增元素能否进入内部缓存，依赖时序极脆弱 | 构造 `cycle` 前先定稿源序列，不要依赖运行期修改源列表的隐晦特性 |

## 缓存引用共享、浅深拷贝与惰性协议组合

basic 脚本验证了 `repeat` 次数规则、引用共享和 `cycle` 缓存封存边界，进阶脚本进一步下探 C 实现的参数解析与迭代协议细节：为什么 `inspect.signature` 对 `repeat` 和 `cycle` 给出不同结果；`operator.length_hint` 在无限 `repeat` 上返回什么，部分消费后提示值如何变化；把 `repeat` 放进 `zip`、星号解包和 `starmap` 组合时怎样保证有界安全；以及 `bool`、`__index__` 对象和已经消费过一部分的迭代器分别会怎样被这两个工具接受。

这些进阶断言同样全部在 Python 3.13.10 上真实跑通，且所有对无限迭代器的截取都严格通过 `islice` 或有限 `zip` 伙伴限界完成，没有任何无界 `list()` 调用。r

```python
import copy
import inspect
import itertools
import operator
import sys
from itertools import islice


results = []
failures = []


def run_one(key, fn):
    try:
        ok = fn()
        results.append((key, ok is True))
        if ok is not True:
            failures.append((key, 'returned_non_true', repr(ok)))
    except Exception as exc:
        results.append((key, False))
        failures.append((key, type(exc).__name__, str(exc)))


def f3(a, b, c):
    return (a, b, c, a + b + c)


def check_kw_and_sig():
    kw1 = list(itertools.repeat('K', times=2)) == ['K', 'K']
    kw2 = list(itertools.repeat(object='K', times=2)) == ['K', 'K']
    rep_sig_err = False
    try:
        inspect.signature(itertools.repeat)
    except ValueError:
        rep_sig_err = True
    except Exception:
        rep_sig_err = False
    cycle_sig = str(inspect.signature(itertools.cycle)) == '(iterable, /)'
    return kw1 and kw2 and rep_sig_err and cycle_sig


def check_length_hint():
    r2 = itertools.repeat('z', 10)
    list(islice(r2, 3))
    return (
        operator.length_hint(itertools.repeat('a', 5)) == 5
        and operator.length_hint(itertools.repeat('a', 0)) == 0
        and operator.length_hint(itertools.repeat('a', -3)) == 0
        and operator.length_hint(itertools.repeat('a')) == 0
        and operator.length_hint(itertools.cycle([1, 2, 3])) == 0
        and operator.length_hint(itertools.cycle('abcd')) == 0
        and operator.length_hint(r2) == 7
    )


def check_zip_and_unpack():
    z1 = list(zip(['x', 'y', 'z'], itertools.repeat(10))) == [('x', 10), ('y', 10), ('z', 10)]
    z2 = list(zip(itertools.repeat('L'), [1, 2, 3, 4])) == [('L', 1), ('L', 2), ('L', 3), ('L', 4)]
    unpack = f3(*itertools.repeat(5, 3)) == (5, 5, 5, 15)
    starmap_res = list(itertools.starmap(pow, zip([2, 3, 5], itertools.repeat(3)))) == [8, 27, 125]
    return z1 and z2 and unpack and starmap_res


def check_deep_vs_shallow():
    nested_src = [[0]]
    shallow = list(map(list, itertools.repeat(nested_src, 3)))
    outer_distinct = shallow[0] is not shallow[1]
    inner_shared = shallow[0][0] is shallow[1][0]
    shallow[0][0].append(9)
    shallow_ok = shallow == [[[0, 9]], [[0, 9]], [[0, 9]]] and nested_src == [[0, 9]]

    deep_src = [[0]]
    dlist = list(map(copy.deepcopy, itertools.repeat(deep_src, 3)))
    pre_ok = dlist == [[[0]], [[0]], [[0]]]
    dlist[0][0].append(7)
    post_ok = dlist == [[[0, 7]], [[0]], [[0]]] and deep_src == [[0]]
    return outer_distinct and inner_shared and shallow_ok and pre_ok and post_ok


def check_cycle_elem_refs():
    inner = [1]
    src = [inner, 2]
    cc = itertools.cycle(src)
    p1 = list(islice(cc, 2))
    pre_ok = p1 == [[1], 2]
    inner.append(9)
    p2 = list(islice(cc, 4))
    return (
        pre_ok
        and p1 == [[1, 9], 2]
        and p2 == [[1, 9], 2, [1, 9], 2]
        and p1[0] is inner
        and p1[0] is p2[0]
    )


def check_next_and_types():
    c = itertools.cycle('xyz')
    n1 = next(c)
    n2 = next(c)
    rest = list(islice(c, 4))
    r_range = list(islice(itertools.cycle(range(3)), 7))
    r_str = list(islice(itertools.cycle('xy'), 5))
    r_tuple = list(islice(itertools.cycle(('u', 'v')), 5))
    return (
        n1 == 'x' and n2 == 'y' and rest == ['z', 'x', 'y', 'z']
        and r_range == [0, 1, 2, 0, 1, 2, 0]
        and r_str == ['x', 'y', 'x', 'y', 'x']
        and r_tuple == ['u', 'v', 'u', 'v', 'u']
    )


def check_islice_composition():
    stride = list(islice(islice(itertools.cycle('ABCD'), 2, None, 3), 5))
    prefix = list(islice(itertools.cycle(islice((n * n for n in range(50)), 3)), 8))
    return stride == ['C', 'B', 'A', 'D', 'C'] and prefix == [0, 1, 4, 0, 1, 4, 0, 1]


def check_two_cycles():
    src_m = ['m', 'n']
    c1 = itertools.cycle(src_m)
    c2 = itertools.cycle(src_m)
    a1 = list(islice(c1, 5))
    a2 = list(islice(c2, 3))
    a3 = list(islice(c1, 2))
    return (
        c1 is not c2
        and a1 == ['m', 'n', 'm', 'n', 'm']
        and a2 == ['m', 'n', 'm']
        and a3 == ['n', 'm']
    )


def check_bool_index_partial():
    class Idx:
        def __index__(self):
            return 2

    bool_true = list(itertools.repeat('B', True)) == ['B']
    bool_false = list(itertools.repeat('B', False)) == []
    idx_ok = list(itertools.repeat('X', Idx())) == ['X', 'X']
    r = itertools.repeat('m', 10)
    head = list(islice(r, 3))
    rem = list(r)
    return bool_true and bool_false and idx_ok and head == ['m', 'm', 'm'] and rem == ['m'] * 7


def check_partial_iter_source():
    it = iter(['a', 'b', 'c'])
    first = next(it)
    cy = itertools.cycle(it)
    self_iter = iter(cy) is cy
    c4 = list(islice(cy, 4))
    other = list(islice(itertools.cycle(iter((10, 20, 30))), 5))
    return (
        first == 'a'
        and self_iter
        and c4 == ['b', 'c', 'b', 'c']
        and other == [10, 20, 30, 10, 20]
    )


def main():
    run_one('repeat_kw_and_signature_quirk', check_kw_and_sig)
    run_one('length_hint_values_exact', check_length_hint)
    run_one('repeat_zip_star_unpack_bounded', check_zip_and_unpack)
    run_one('shallow_vs_deep_nested_exact', check_deep_vs_shallow)
    run_one('cycle_element_shallow_refs', check_cycle_elem_refs)
    run_one('cycle_next_and_container_types', check_next_and_types)
    run_one('cycle_islice_composition_exact', check_islice_composition)
    run_one('two_cycles_independent_cursor', check_two_cycles)
    run_one('repeat_bool_index_partial_exact', check_bool_index_partial)
    run_one('cycle_partial_iter_source_exact', check_partial_iter_source)

    if len(results) != 10 or not all(v is True for _, v in results):
        for item in failures:
            print('CHECK_FAIL', item, file=sys.stderr)
        sys.exit(1)
    for key, _ in results:
        print(f'{key}=true')


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
repeat_kw_and_signature_quirk=true
length_hint_values_exact=true
repeat_zip_star_unpack_bounded=true
shallow_vs_deep_nested_exact=true
cycle_element_shallow_refs=true
cycle_next_and_container_types=true
cycle_islice_composition_exact=true
two_cycles_independent_cursor=true
repeat_bool_index_partial_exact=true
cycle_partial_iter_source_exact=true
```

前两条结果揭示了内置 C 函数的签名元数据与长度提示细节。`repeat_kw_and_signature_quirk=true` 验证了一个容易误判的点：虽然 `inspect.signature(itertools.repeat)` 抛 `ValueError`（没有可供 `inspect` 解析的文本签名），但 `itertools.repeat` 的 C 参数解析器实际上支持关键字参数——repeat('K', times=2) 和 repeat(object='K', times=2) 都精确产出 `['K', 'K']`。相反 `itertools.cycle` 能用 `inspect.signature` 读出精确字符串 `(iterable, /)`，末尾的 `/` 明确表示它的 `iterable` 是仅限位置参数（positional-only），这也是 C 模块里不同函数声明方式不一致导致的差异：有的用关键字解析表但没有写 `__text_signature__`，有的声明了仅限位置的文本签名。`length_hint_values_exact=true` 测出的数字更值得记住：`repeat('a', 5)` 的 `operator.length_hint` 为 5，`times` 为 0 或 -3 时提示为 0，但**无限 `repeat` 的 length_hint 也是 0 而不是无穷大**（避免按长度提示预分配内存的容器拿到无限尺寸），`cycle` 的 `length_hint` 同样为 0（内部缓存长度不代表能消费多少项）；最有意思的是对 `repeat('z', 10)` 先用 `islice` 消费 3 项后再查 `length_hint`，返回值从 10 变成了精确的 **7**——它维护的是「剩余次数」计数器，会随着游标推进实时扣减。

`repeat_zip_star_unpack_bounded=true` 展示了安全使用无限 `repeat` 的黄金搭档——有限可迭代对象与 `zip` 或有限次数星号解包。`zip(['x', 'y', 'z'], repeat(10))` 精确得到三个 `('x', 10)`、`('y', 10)`、`('z', 10)` 元组，`zip(repeat('L'), [1, 2, 3, 4])` 也得到四个配对：因为 `zip` 在任一输入耗尽抛出 `StopIteration` 时立即停止（最多提前多取一个无害的重复元素），有限列表像闸门一样把无限 `repeat` 卡死在安全长度内——当然前提是另一个迭代器确实有限，两个无限迭代器进 `zip` 同样无限。固定参数调用 `f3(*repeat(5, 3))` 因为 times=3 有限，展开后精确得到 `(5, 5, 5, 15)`；经典的 `starmap(pow, zip([2, 3, 5], repeat(3)))` 则把三个底数 2、3、5 各自配上线性无穷的指数常量 3，经 `zip` 限长为 3 后 `starmap` 精确算出 `[8, 27, 125]`，这就是官方文档最爱用 `repeat` 配合 `starmap` 的原因。`repeat_bool_index_partial_exact=true` 补上了整数解析协议的底层证据：`times` 传 `True` 得到单元素 `['B']`、传 `False` 得到 `[]`（`bool` 是 `int` 子类，分别等价于 1 和 0），只实现了 `__index__` 方法返回 2 的自定义类 `Idx()` 也被接受产出 `['X', 'X']`——说明 C 层走的是 Python 标准 `__index__` 整数协议而不是简单的类型判断；而对 `repeat('m', 10)` 先 `islice` 拿 3 个再对剩余迭代器调 `list(r)`（原本 times=10 有限，剩余只有 7 项所以 `list` 有界安全），拿到精确的 7 个 `'m'`，再次印证迭代器内部维护的就是递减剩余计数。

中间两条关于可变嵌套与元素引用的检查揭示了「拷贝到哪一层」的区别。`shallow_vs_deep_nested_exact=true` 用嵌套列表 `nested_src` 初值为 `[[0]]` 对比两种 `map`：用 `map(list, repeat(nested_src, 3))` 时外层三个列表对象两两不同（`shallow[0] is not shallow[1]` 为 True），但 `shallow[0][0] is shallow[1][0]` 仍为 True——`list(...)` 只浅拷贝了外层这一层，里面的子列表还是同一个引用；于是对 `shallow[0][0].append(9)` 后，三行内容全部变成 `[0, 9]`，连 `nested_src` 自身也变成了 `[[0, 9]]`。换成 `map(copy.deepcopy, repeat(deep_src, 3))`（这里 times=3 有限，物化出 3 个独立深拷贝）后，修改第一个副本的内层列表只让它自己变成 `[0, 7]`，另外两个副本仍是 `[[0]]`，原始 `deep_src` 也完全不变。`cycle_element_shallow_refs=true` 则证明 `cycle` 的内部缓存列表同样只存**元素引用**而不深拷贝元素：用 `[inner, 2]`（其中 `inner` 初值为 `[1]`）构造 `cc` 后先取 2 项 `p1`（此刻内容为 `[[1], 2]`），随后对 `inner.append(9)`，不仅新取的 `p2` 是 `[[1, 9], 2, [1, 9], 2]`，连**之前**取出的 `p1` 也变成了 `[[1, 9], 2]`——因为 `p1[0]`、`p2[0]`、缓存槽位和 `inner` 全都指向同一个列表对象（`is` 比较全为 True）。所以「缓存已定型」只意味着元素槽位列表不再增删，并不意味着槽位指向的可变对象内容被冻结。

最后一组结果综合检验游标组合、多实例隔离与部分消费源。`cycle_next_and_container_types=true` 验证混用 `next` 与 `islice` 时游标严格共享：对 `cycle('xyz')` 连续 `next` 两次拿到 `'x'`、`'y'` 后，再 `islice(c, 4)` 得到 `['z', 'x', 'y', 'z']`；同时确认对 `range(3)`、`'xy'`、`('u', 'v')` 这些不同容器类型做 `cycle` 截取结果分别精确为 `[0, 1, 2, 0, 1, 2, 0]`、`['x', 'y', 'x', 'y', 'x']` 和 `['u', 'v', 'u', 'v', 'u']`，非空循环逻辑与容器类型无关。`cycle_islice_composition_exact=true` 演示两层 `islice` 的安全嵌套：内层 `islice(cycle('ABCD'), 2, None, 3)` 指定起点索引 2、终点 `None`（无穷）、步长 3，它本身仍是无限迭代器，外层再套 `islice(..., 5)` 限界物化后精确得到 `['C', 'B', 'A', 'D', 'C']`；而先对平方数生成器用 `islice(..., 3)` 截取有限前缀再交给 `cycle`，截取 8 项精确得到 `[0, 1, 4, 0, 1, 4, 0, 1]`，说明用有限 `islice` 预截源可以让 `cycle` 只缓存前 3 项后安全无限循环。`two_cycles_independent_cursor=true` 验证两个独立的 `cycle(src_m)` 调用各自持有独立的迭代游标与缓存：`c1` 先消费 5 项得到 `['m', 'n', 'm', 'n', 'm']`，`c2` 第一次消费 3 项仍从头拿到 `['m', 'n', 'm']`，随后 `c1` 再取 2 项从它自己停下的位置继续得到 `['n', 'm']`，互不影响。最后 `cycle_partial_iter_source_exact=true` 提醒我们 `cycle` 接收的是「迭代器当前剩余部分」而不是回溯历史：对 `iter(['a', 'b', 'c'])` 先 `next` 取走 `'a'` 后再交给 `cycle(it)`，它缓存的只有剩余迭代器拉出的 `'b'` 和 `'c'`，截取 4 项精确为 `['b', 'c', 'b', 'c']`，`'a'` 永远不会出现在循环里；对刚创建的 `iter((10, 20, 30))` 则截取 5 项得到 `[10, 20, 30, 10, 20]`。总结成一条实践准则：把迭代器传给 `cycle` 前先想清楚它是不是已经被消费过。r

## 注意事项与适用边界

- 对省略 `times` 的无限 `repeat` 或非空 `cycle` 绝不直接调用无参 `list`、`tuple`、`set`，也不做无 `break` 循环或 `in` 查找不存在元素；统一用 `islice` 指定有限条数截取。
- `cycle` 不要在无限数据流上直接调用：它必须等源耗尽才进入纯缓存重放，对无限源会一边消费一边无限扩张内部缓存直至耗尽内存。先经有限 `islice` 截取窗口再循环。
- `repeat` 保存的是同一对象引用，不拷贝可变对象；即使改用 `map(list, ...)` 也只是一层浅拷贝，嵌套子列表仍共享，需完全隔离时用 `map(copy.deepcopy, ...)`。
- 无限重复只写 `itertools.repeat(obj)` 省略第二参，不要显式把第二参写成 None（会抛 `TypeError`）；也不要依赖第一轮中途修改源列表来控制 `cycle` 缓存内容，构造前应定稿序列。

