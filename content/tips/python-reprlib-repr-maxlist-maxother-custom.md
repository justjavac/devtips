---
title: reprlib 截断配额、maxstring 切分与递归防护实测
slug: python-reprlib-repr-maxlist-maxother-custom
summary: 实测 reprlib 容器配额、首尾截断公式与递归引用防护边界。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-24'
publishedAt: '2026-09-24'
tags:
- python
- reprlib
- repr
- stdlib
---

本文系统实测标准库 reprlib 中 Repr 的各容器配额、maxstring 与 maxother 截断公式、maxlevel 嵌套深度预算，以及 recursive_repr 装饰器防止自定义 __repr__ 无限递归的底层机制。

调试大型 Python 对象时，内置 repr() 会把几万个元素一股脑拼成巨型字符串，既撑爆终端又拖慢进程，还会顺着循环引用链或深层嵌套对象制造麻烦。reprlib 提供的是「有预算的 repr」：模块级 reprlib.repr 是模块内默认实例 Repr 单例 aRepr 的绑定方法，默认 maxlist 为 6、maxdict 为 4、maxstring 为 30、maxother 为 30，因此 8 个元素的列表默认只显示前 6 个再加省略号。实测各类容器的配额彼此独立，maxlist 只管列表，maxtuple 只管元组，maxdict 管字典键值对数量，maxarray 保留 array 的类型码构造器外壳。理解「每种容器各算各的额度」比死记一个最大长度重要得多。

最容易被误读的是字符串和对象的截断并不是简单取前 N 个字符加省略号。reprlib 的 repr_str 先对内建 repr 的结果（也就是带引号的字符串）做长度判断，再从带引号文本里按首尾片段切分并拼上 fillvalue；maxstring 设为 4 时甚至会出现只有省略号和结尾单引号的输出，拿去做 ast.literal_eval 会直接抛 SyntaxError。普通自定义对象和 bytes 走的是 repr_instance 和 maxother，跟 maxstring 毫无关系，这一点在实测中让很多凭直觉猜参数的人翻车。与此同时 maxlevel 只消耗在容器递归上，标量元素并不吃深度预算：maxlevel 为 1 时嵌套列表变成 […] 形式的纯 ASCII 省略结构，而列表里的字符串依然按 maxstring 格式化，不会整个变成省略号。

进阶部分把焦点放在 repr1 的方法分派表 _lookup 和 recursive_repr 装饰器上。实测在 Repr 子类里重写 repr_list 对内置 list 确实生效，但 list 的子类并不会自动继承这条钩子，因为分派依据的是精确类名加模块白名单校验，而不是 isinstance 继承关系。recursive_repr 源码也没有使用 functools.wraps 或 threading.local，而是手工复制名称与文档属性，并用一个元素为对象内存地址 id(self) 与当前线程标识 get_ident() 元组的集合记录正在递归的对象。本文会用多线程 Barrier 同步测试、异常中途抛出后的状态清理测试，以及非字符串 fillvalue 对照实验，逐条验证这些实现细节。

## 操作与核心参数

下面这段核心代码先打印默认列表截断和 maxdict、maxarray、maxdeque 三种配额的真实输出，让你直观看到字典按键排序截断、数组保留类型码前缀、双端队列保留插入顺序的差异；随后用同一个 15 字符字符串在 maxstring 取 10 到 4 时的输出，展示首尾省略随额度变小时的非线性变化，其中长度小于 3 的边界只用安全数值演示，输出统一用 ascii 表示以便看清内层引号。

接着演示自定义长 __repr__ 对象受 maxother 控制而 bytes 也走 maxother 的现象、maxlevel 截容器但不截标量的对比，以及自定义 repr_list 钩子对内置列表生效但对列表子类失效的对照。最后用两个对象互相引用的 Node 类和自环列表对比 recursive_repr 与 maxlevel 深度预算两种防递归方式的输出形态。代码全部在内存中执行，不读写当前目录文件。

```python
import array
import collections
import reprlib
from reprlib import Repr, recursive_repr

print('defaults repr 1..8:', reprlib.repr([1, 2, 3, 4, 5, 6, 7, 8]))
print('maxdict=2 sorted keys:', Repr(maxdict=2).repr({'c': 3, 'a': 1, 'b': 2}))
print('maxarray=2:', Repr(maxarray=2).repr(array.array('i', [10, 20, 30, 40])))
print('maxdeque=2:', Repr(maxdeque=2).repr(collections.deque([1, 2, 3, 4])))

s = 'abcdefghijklmno'
for n in (10, 8, 6, 5, 4):
    print(f'maxstring={n} ->', ascii(Repr(maxstring=n).repr(s)))

class Payload:
    def __repr__(self): return 'Z' * 40

print('maxother=10 custom repr:', Repr(maxother=10).repr(Payload()))
print('bytes follow maxother not maxstring:', Repr(maxother=10, maxstring=5).repr(b'abcdefghijklmno'))
print('maxlevel=1 nested containers:', Repr(maxlevel=1).repr([[1, 2], {'k': [3]}]))
print('maxlevel=1 strings still maxstring:', Repr(maxlevel=1, maxstring=8).repr([s]))
print('fillvalue=X nested:', Repr(maxlevel=1, fillvalue='X').repr([[1], (2,)]))

class SubList(list):
    pass

class MyRepr(Repr):
    def repr_list(self, x, level):
        return f'LIST_HOOK(len={len(x)}, level={level})'

print('custom repr_list builtin list:', MyRepr().repr([1, 2, 3]))
print('SubList bypasses repr_list hook:', MyRepr(maxother=15).repr(SubList(range(20))))

class Node:
    def __init__(self, name):
        self.name = name
        self.other = None
    @recursive_repr(fillvalue='...')
    def __repr__(self):
        return f'Node({self.name!r}, other={self.other!r})'

a, b = Node('a'), Node('b')
a.other = b
b.other = a
print('mutual cycle repr(a):', repr(a))
print('repeat repr identical:', repr(a) == repr(a))

self_list = []
self_list.append(self_list)
print('cyclic list via maxlevel=2:', Repr(maxlevel=2).repr(self_list))
```

| 实测行为与边界 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| `Repr` 的 `maxlist` 等容器配额 | list 默认 6、tuple 6、dict 4、set 6、array 5 | 各容器独立计额度；元素总数严格大于额度才追加省略号，相等时完整显示；空容器在 maxlevel 为 0 时仍显示空括号 |
| `maxstring` 字符串长度预算上限 | 默认 30，控制 repr_str 对字符串的截断 | 先取内建 repr 带引号文本再按首尾切分；预算小于等于 3 时只返回完整省略号；只管 str 不管 bytes |
| `maxother` 普通对象截断预算上限 | 默认 30，由 repr_instance 用于普通对象 | 对自定义对象 repr 文本左右对称切分且不加额外引号；bytes 无专用 repr_bytes 方法也走 maxother |
| `maxlevel` 与 `fillvalue` 配合 | maxlevel 默认 6，fillvalue 默认三个英文句点 | level 小于等于 0 且容器非空时内部填 fillvalue；标量不看 level；fillvalue 同时兼作溢出项的省略标记 |
| `Repr._lookup` 与 `repr1` 分派 | 类属性字典，记录内置类型名对应的预期模块名 | 先找 repr_ 加类名的方法；类名在 _lookup 中时还要求实例类的 __module__ 完全匹配，否则回退 repr_instance |
| `maxlong` 与 `indent` 格式参数 | maxlong 默认 40，indent 默认 None 不换行 | 超长整数 repr 按 maxlong 首尾截断；indent 传非负整数或字符串可缩进换行，负整数在非空容器上抛 ValueError |
| `recursive_repr(fillvalue=...)` | 方法装饰器工厂，默认 fillvalue 为三个英文句点 | 只装饰实例方法 __repr__；以对象 id 与线程标识元组为键防重入，异常退出也会经 finally 清理状态 |

## 调试日志里截断大型嵌套对象与循环引用

设想你在维护一个订单处理与图结构分析服务，排查线上问题需要在日志里打印任务上下文：里面有上千个订单号的列表、按仓库编码组织的字典、数组缓冲，以及相互引用形成环的缓存节点对象。如果直接写 `logger.info("ctx=%s", ctx)`，一旦上下文里某个对象图有数万节点，轻则日志文件瞬间膨胀几百兆，重则自定义 __repr__ 里互相调用 repr 把递归栈耗尽。你要做的不是把所有 repr 关掉，而是用 reprlib 在输出边界做一次可控格式化，同时保留关键字段便于定位。

具体落地时建议分成两层处理。第一层是对普通业务字典、列表与数组配置一个专属 Repr 实例，而不是直接改模块全局的 aRepr 单例——因为 `reprlib.repr` 就是全局单例的绑定方法，改 `reprlib.aRepr.maxlist` 会连带影响进程里所有使用默认实例的第三方库。推荐按需创建如 `Repr(maxlevel=3, maxlist=8, maxdict=6, maxstring=24, maxother=40)` 的实例存为模块常量调用其 `.repr` 方法。这里要把字符串和对象分开看：日志字段里的说明文本受 maxstring 约束，而自定义业务对象的 repr 长度受 maxother 约束；如果你把 maxstring 调得很小而忘了调 maxother，打印大对象时仍然会看到很长的内容。还要提醒团队：reprlib 输出的省略号文本只是给人看的展示字符串，绝对不能再喂给 eval 或解析器去还原数据。

第二层是处理自定义 `__repr__` 里的对象环。业务类自己的 `__repr__` 往往写成返回类名加各属性 `repr` 的格式，只要 `a.other` 指向 `b`、`b.other` 又指回 `a`，内建 repr 递归进入自定义对象时就会不断嵌套，内建列表字典自带的防环机制帮不上自定义属性引用的忙。这时在每个参与互引类的 `__repr__` 方法上叠加 `@recursive_repr()`（或指定字符串 fillvalue）就能只截断真正重入的那个活跃对象：实测两个节点互指时输出会在最内层重入处出现省略号，而非环的两级链式引用不会被误截断。写完格式化函数后务必在开发环境用「自环对象、双向互环对象、非环长链对象、连续重复格式化」四类样本各跑一次，确认没有残留状态，再接入日志管道。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import array
import collections
import reprlib
from reprlib import Repr


class BigZ:
    def __repr__(self):
        return 'Z' * 100


def check_default_limits_snapshot():
    try:
        r = Repr()
        expected = {
            'maxlevel': 6,
            'maxtuple': 6,
            'maxlist': 6,
            'maxarray': 5,
            'maxdict': 4,
            'maxset': 6,
            'maxfrozenset': 6,
            'maxdeque': 6,
            'maxstring': 30,
            'maxother': 30,
            'fillvalue': '...',
            'maxlong': 40,
            'indent': None,
        }
        got = {k: getattr(r, k) for k in expected}
        return (
            got == expected
            and reprlib.repr([1, 2, 3, 4, 5, 6, 7, 8]) == '[1, 2, 3, 4, 5, 6, ...]'
            and reprlib.repr.__self__ is reprlib.aRepr
            and isinstance(reprlib.aRepr, Repr)
        )
    except Exception:
        return False


def check_per_container_quotas_isolated():
    try:
        return (
            Repr(maxlist=3).repr([1, 2, 3, 4]) == '[1, 2, 3, ...]'
            and Repr(maxtuple=3).repr((1, 2, 3, 4)) == '(1, 2, 3, ...)'
            and Repr(maxdict=2).repr({'b': 2, 'c': 3, 'a': 1}) == "{'a': 1, 'b': 2, ...}"
            and Repr(maxset=2).repr({4, 3, 2, 1}) == '{1, 2, ...}'
            and Repr(maxfrozenset=2).repr(frozenset({4, 3, 2, 1})) == 'frozenset({1, 2, ...})'
            and Repr(maxdeque=2).repr(collections.deque([4, 3, 2, 1])) == 'deque([4, 3, ...])'
            and Repr(maxarray=2).repr(array.array('i', [4, 3, 2, 1])) == "array('i', [4, 3, ...])"
        )
    except Exception:
        return False


def check_quota_boundary_no_ellipsis_on_equal():
    try:
        return (
            Repr(maxlist=3).repr([1, 2, 3]) == '[1, 2, 3]'
            and Repr(maxlist=4).repr([1, 2, 3]) == '[1, 2, 3]'
            and Repr(maxdict=1).repr({'a': 1}) == "{'a': 1}"
            and Repr(maxlist=0).repr([1, 2]) == '[...]'
            and Repr(maxdict=0).repr({'a': 1}) == '{...}'
            and Repr(maxlevel=0).repr([]) == '[]'
            and Repr(maxlevel=0).repr({}) == '{}'
            and Repr(maxlevel=0).repr(set()) == 'set()'
            and Repr(maxlevel=0).repr(frozenset()) == 'frozenset()'
        )
    except Exception:
        return False


def check_maxstring_middle_ellipsis_formula():
    try:
        s = 'abcdefghijklmno'
        exact = {
            0: '...',
            3: '...',
            4: "...'",
            5: "'...'",
            6: "'...o'",
            7: "'a...o'",
            8: "'a...no'",
            10: "'ab...mno'",
        }
        for n, exp in exact.items():
            out = Repr(maxstring=n).repr(s)
            if out != exp or len(out) != (3 if n < 3 else n):
                return False
        long_s = 'abcdefghijklmnopqrstuvwxyz0123456789'
        for n in range(4, 26):
            r = Repr(maxstring=n)
            i = max(0, (n - 3) // 2)
            j = max(0, n - 3 - i)
            exp = repr(long_s[:i] + long_s[len(long_s) - j:])
            exp = exp[:i] + '...' + exp[len(exp) - j:]
            if r.repr(long_s) != exp or len(r.repr(long_s)) != n:
                return False
        return Repr(maxstring=30).repr(s) == "'abcdefghijklmno'"
    except Exception:
        return False


def check_maxother_symmetric_and_bytes():
    try:
        bobj = b'abcdefghijklmnopqrstuvwxyz'
        return (
            Repr(maxother=10).repr(BigZ()) == 'ZZZ...ZZZZ'
            and len(Repr(maxother=10).repr(BigZ())) == 10
            and Repr(maxother=4).repr(BigZ()) == '...Z'
            and Repr(maxother=5).repr(BigZ()) == 'Z...Z'
            and Repr(maxother=2).repr(BigZ()) == '...'
            and len(Repr(maxother=2).repr(BigZ())) == 3
            and Repr(maxother=10, maxstring=5).repr(bobj) == "b'a...xyz'"
            and len(Repr(maxother=10, maxstring=5).repr(bobj)) == 10
            and Repr(maxother=30, maxstring=5).repr(bobj) == "b'abcdefghijklmnopqrstuvwxyz'"
            and not hasattr(Repr(), 'repr_bytes')
        )
    except Exception:
        return False


def check_maxlevel_nested_vs_scalar():
    try:
        return (
            Repr(maxlevel=1).repr([[1, 2], [3]]) == '[[...], [...]]'
            and Repr(maxlevel=0).repr([[1, 2]]) == '[...]'
            and Repr(maxlevel=2).repr([[1, 2], [3]]) == '[[1, 2], [3]]'
            and Repr(maxlevel=1).repr({'a': [1, 2], 'b': 'x'}) == "{'a': [...], 'b': 'x'}"
            and Repr(maxlevel=0).repr({'a': [1, 2]}) == '{...}'
            and Repr(maxlevel=1).repr([123456]) == '[123456]'
            and Repr(maxlevel=1, maxstring=6).repr(['abcdefghijk']) == "['...k']"
            and Repr(maxlevel=0, maxstring=6).repr('abcdefghijk') == "'...k'"
        )
    except Exception:
        return False


def check_custom_fillvalue_and_formula_offset():
    try:
        rr = Repr(maxlevel=1, fillvalue='X')
        seven = list(range(1, 8))
        return (
            rr.repr([[1], (2,), {'a': 3}, {4}]) == '[[X], (X), {X}, {X}]'
            and rr.repr(seven) == '[1, 2, 3, 4, 5, 6, X]'
            and Repr(maxlevel=0, fillvalue='~').repr([1, 2]) == '[~]'
            and Repr(maxlevel=0, fillvalue='~').repr((1,)) == '(~)'
            and Repr(maxstring=8, fillvalue='~').repr('abcdefghijklmno') == "'a~no'"
            and len(Repr(maxstring=8, fillvalue='~').repr('abcdefghijklmno')) == 6
        )
    except Exception:
        return False


def check_maxlong_and_indent_behavior():
    try:
        big = int('1234567890' * 6)
        out_def = Repr().repr(big)
        neg_err = ''
        try:
            Repr(indent=-1).repr([1, 2])
        except ValueError as e:
            neg_err = str(e)
        pretty = Repr(indent=2, maxlevel=3, maxlist=3).repr([[1, 2], [3]])
        return (
            len(out_def) == 40
            and out_def == '123456789012345678...2345678901234567890'
            and Repr(maxlong=10).repr(big) == '123...7890'
            and Repr().repr(12345) == '12345'
            and neg_err == 'Repr.indent cannot be negative int (was -1)'
            and Repr(indent=-1).repr([]) == '[]'
            and '\n' in pretty
            and '  1' in pretty
            and Repr(indent='--', maxlevel=3).repr([[1]]) == '[\n--[\n----1,\n--],\n]'
        )
    except Exception:
        return False


def check_container_sorting_rules():
    try:
        mixed = {1, 'a', 'b'}
        mixed_out = Repr(maxset=2).repr(mixed)
        unsortable_dict = {'z': 1, 1: 2, 'a': 3}
        return (
            Repr(maxset=2).repr({3, 1, 2}) == '{1, 2, ...}'
            and Repr(maxdict=2).repr({'b': 2, 'c': 3, 'a': 1}) == "{'a': 1, 'b': 2, ...}"
            and Repr(maxdict=1).repr(unsortable_dict) == "{'z': 1, ...}"
            and isinstance(mixed_out, str)
            and mixed_out.startswith('{')
            and mixed_out.endswith('}')
            and mixed_out.count(',') == 2
            and len(mixed_out) < 30
        )
    except Exception:
        return False


def check_repr_does_not_mutate_and_lists_unsorted():
    try:
        lst = [8, 7, 6, 5, 4, 3, 2, 1]
        out = reprlib.repr(lst)
        dq = collections.deque([4, 3, 2, 1])
        dq_out = Repr(maxdeque=2).repr(dq)
        return (
            out == '[8, 7, 6, 5, 4, 3, ...]'
            and lst == [8, 7, 6, 5, 4, 3, 2, 1]
            and dq_out == 'deque([4, 3, ...])'
            and list(dq) == [4, 3, 2, 1]
            and chr(96) not in out
        )
    except Exception:
        return False


checks = [
    ('default_limits_snapshot', check_default_limits_snapshot),
    ('per_container_quotas_isolated', check_per_container_quotas_isolated),
    ('quota_boundary_no_ellipsis_on_equal', check_quota_boundary_no_ellipsis_on_equal),
    ('maxstring_middle_ellipsis_formula', check_maxstring_middle_ellipsis_formula),
    ('maxother_symmetric_and_bytes', check_maxother_symmetric_and_bytes),
    ('maxlevel_nested_vs_scalar', check_maxlevel_nested_vs_scalar),
    ('custom_fillvalue_and_formula_offset', check_custom_fillvalue_and_formula_offset),
    ('maxlong_and_indent_behavior', check_maxlong_and_indent_behavior),
    ('container_sorting_rules', check_container_sorting_rules),
    ('repr_does_not_mutate_and_lists_unsorted', check_repr_does_not_mutate_and_lists_unsorted),
]
results = []
for name, fn in checks:
    try:
        ok = bool(fn())
    except Exception:
        ok = False
    results.append((name, ok))

assert len(results) == 10
assert len({k for k, _ in results}) == 10
assert all(v is True for _, v in results), [k for k, v in results if not v]
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
default_limits_snapshot=true
per_container_quotas_isolated=true
quota_boundary_no_ellipsis_on_equal=true
maxstring_middle_ellipsis_formula=true
maxother_symmetric_and_bytes=true
maxlevel_nested_vs_scalar=true
custom_fillvalue_and_formula_offset=true
maxlong_and_indent_behavior=true
container_sorting_rules=true
repr_does_not_mutate_and_lists_unsorted=true
```

![reprlib 截断配额、maxstring 切分与递归防护实测 终端实测输出截图](/images/python-reprlib-repr-maxlist-maxother-custom-output.png)

先看默认配置与容器配额部分。`default_limits_snapshot=true` 一次性核对了 Repr 的十二个默认属性：除了常见的 maxlevel 为 6、maxlist 为 6、maxdict 为 4、maxstring 为 30、maxother 为 30、fillvalue 为三个句点之外，Python 3.13 的 Repr 还带 maxlong 为 40 和 indent 为 None 两个参数。模块级 `reprlib.repr` 的 `__self__` 正是全局单例 `aRepr`，对 1 到 8 的列表默认输出前 6 个元素加省略号。`per_container_quotas_isolated=true` 与 `quota_boundary_no_ellipsis_on_equal=true` 对照验证了额度独立性：maxlist 设为 3 只截断列表，maxdict 设为 2 时字典显示前两个键值对加省略号，maxarray 设为 2 输出形如 `array('i', [4, 3, ...])` 保留类型码构造外壳；并且只有元素数 `n` 严格大于额度时才追加 fillvalue，列表长度恰好等于 maxlist 时不会多一个省略号。空列表、空字典、空集合即使在 maxlevel 为 0 时也保持 `[]`、`{}`、`set()`、`frozenset()` 的原样，因为 `_repr_iterable` 的判断条件是 `level <= 0 and n`，空容器 `n` 为零不满足条件。

截断公式的细节由 `maxstring_middle_ellipsis_formula=true` 和 `maxother_symmetric_and_bytes=true` 精确覆盖。repr_str 源码先算 `builtins.repr(x[:maxstring])`，若结果长度超过 maxstring，就按硬编码常数 3 计算左片段长 `i = max(0, (maxstring - 3) // 2)` 和右片段长 `j = max(0, maxstring - 3 - i)`，重新取首尾字符做 repr 后，从带引号字符串里切下前 `i` 个与后 `j` 个字符拼上 fillvalue。所以在 15 字符字符串上，maxstring 为 8 得到带外层引号总长度恰为 8 的 `'a...no'`；降到 6 时变成 `'...o'` 这种引号、省略号、一个尾字符的组合；降到 5 时是两端各一个单引号夹着省略号；降到 4 时只剩省略号加一个右单引号；降到 3 或更小时干脆整体返回 fillvalue 本身。maxstring 取 4 时的输出实测用 `ast.literal_eval` 还原会直接抛 `SyntaxError`，因此截断后的 repr 绝不可当数据格式解析。相比之下 maxother 在 `repr_instance` 里是对不带额外包装引号的字符串直接做 `s[:i] + fillvalue + s[-j:]` 形式的首尾截取（i 与 j 同样由 maxother 减 3 算出），所以 100 个 Z 的自定义对象在 maxother 为 10 时得到长度恰为 10 的对称省略串；而 bytes 没有 `repr_bytes` 方法，完全走 maxother 预算，脚本里 maxother 为 10、maxstring 为 5 时字节串按 maxother 截成了 10 字符长度。

嵌套深度与 fillvalue 行为由 `maxlevel_nested_vs_scalar=true`、`custom_fillvalue_and_formula_offset=true` 验证。`repr` 入口把顶层对象的初始 level 设为 `self.maxlevel`，每次进入容器 `_repr_iterable` 或 `repr_dict` 的子元素时才把 level 减一传给 `repr1`；当某个容器自己拿到的 `level` 已经小于等于 0 且非空时，就不再遍历子元素而是直接填 fillvalue。因此 maxlevel 为 1 时顶层列表展开一层，里面的列表、元组、字典、集合都变成带各自括号外壳的 fillvalue，字典里嵌套的列表值变成省略结构，而键和标量值仍然可见。标量类型 `int` 和 `str` 的 `repr_int`、`repr_str` 完全不检查 level 参数，所以 maxlevel 为 1 时列表里的整数原样显示，列表里的长字符串仍按 maxstring 截断而不是变成 `[...]`。需要特别注意 fillvalue 的双重身份：它既用于 level 耗尽时的占位（在括号内部），也用于 `n > maxiter` 时的溢出标记——外层列表元素超过 maxlist 时，多出来的部分就是括号内最后一项孤零零的 fillvalue，没有自己的方括号。此外自定义 fillvalue 长度不是 3 时，maxstring 公式里硬编码的减 3 会让最终长度偏离预算，例如 maxstring 为 8、fillvalue 为单个波浪号时实测输出长度只有 6。

最后三组检查关注数字、缩进与排序不修改原对象。`maxlong_and_indent_behavior=true` 表明超长整数由 `repr_int` 按 maxlong 做同样的首尾切分（60 位整数默认截到 40 字符），indent 设为 2 时会输出多行缩进并在非空分支保留尾逗号，indent 传字符串时下划线式前缀按层级重复拼接；负整数 indent 只有在真正进入非空容器的 `_join` 拼接时才抛 `ValueError`，对空列表直接返回 `[]` 不会报错。`container_sorting_rules=true` 和 `repr_does_not_mutate_and_lists_unsorted=true` 把排序边界讲清楚了：只有 set、frozenset 和 dict 的键会经过 `_possibly_sorted` 先尝试 `sorted(x)`，一旦元素互相不可比抛出 `Exception` 就静默退回 `list(x)` 保留原有迭代顺序；列表、元组、deque、array 从不排序，且格式化过程只读不改动原容器内容。

## 常见报错与排查对照

使用 reprlib 时遇到的困惑大多不是崩溃，而是「输出长度和我想的不一样」或「我写的钩子没生效」。这类问题很少是库出 bug，而是对截断预算作用对象、分派时的模块校验或者装饰器使用位置理解偏差所致。下面这张对照表汇总了本机实测中能稳定复现的典型现象、背后机制与处理方法，包含报错信息和纯输出偏差两类情况，方便在日志排查时直接按症状定位。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| maxstring 调小后输出不是单纯前 N 个字加省略号 | repr_str 对带引号的内建 repr 文本按首尾片段切分并计入引号宽度 | 接受首尾对称省略形态；若需严格前缀预览改用普通切片 `s[:N]` 自行处理 |
| `ast.literal_eval` 解析截断字符串报 SyntaxError | maxstring 很小如取 4 时输出缺少左引号或只含省略号与引号碎片 | 只把 reprlib 结果当人类可读展示文本，绝不回传给 eval 或 literal_eval |
| 调了 maxstring 但 bytes 或自定义对象 repr 依旧很长 | bytes 没有 repr_bytes，与自定义对象一样走 repr_instance 用 maxother | 针对 bytes 和普通对象调整 `maxother`，字符串本身的截断才用 maxstring |
| 子类重写 repr_list 后自定义列表子类没走钩子 | 分派按 `type(x).__name__` 找 repr_ 加类名，子类名对应的是另一个钩子名 | 为子类单独实现 `repr_子类名`，或重写 `repr_instance` 统一处理未匹配类型 |
| 自定义类名恰好叫 list 时 repr_list 没被执行 | `Repr._lookup` 要求类名为 list 时 `__module__` 必须等于 builtins 防冒充 | 这是预期的防冒充保护；不要伪造 builtins 模块名，给自定义类起独立名字 |
| `@recursive_repr` 加上后自环没截断或报 TypeError | 装饰器用错位置套在类上、参数写错，或 fillvalue 传了非字符串类型 | 把装饰器放在实例的 `__repr__` 方法上，并确保 `fillvalue` 是普通字符串 |
| maxlevel 设为 1 时字符串元素没被替换成省略号 | level 预算只在容器递归时递减检查，repr_str 和 repr_int 不读取 level | 如需连标量一起隐藏应自定义 `repr_str` 或在业务层先脱敏再格式化 |

## repr1 分派防冒充与递归装饰器并发机制

进阶脚本深入到 reprlib 源码里两条最核心的执行路径。第一条是 `Repr.repr1` 的方法分派：它根据类型名称拼出 `repr_` 前缀方法名，再通过类属性 `_lookup` 白名单检查模块归属，最后用 `repr_instance` 兜底。我们会用同名假 `list` 类、列表子类 SubList、类名带空格的动态类型和重写 `repr_instance` 的子类来实测每一条分支的走向，并确认坏掉的 `__repr__` 抛出异常时默认兜底文本的形态。

第二条路径是 `recursive_repr` 的运行时状态管理。脚本验证自环与互环对象的精确字符串、内部异常抛出后集合清理是否彻底、装饰器手工复制的元数据属性、非字符串 fillvalue 在不同调用路径下的差异，并用四个线程同时穿过 Barrier 进入同一个自环对象的场景，验证线程标识确实参与防重入键的计算。最后还对比了内建容器自环在 maxlevel 预算下的表现，区分两种防递归思路的适用边界。

```python
import re
import threading
from reprlib import Repr, recursive_repr


class SubList(list):
    pass


class CycleNode:
    def __init__(self, name):
        self.name = name
        self.other = None

    @recursive_repr()
    def __repr__(self):
        'node repr doc'
        return f'Node({self.name!r}, other={self.other!r})'


class FlakyNode:
    def __init__(self):
        self.other = self
        self.fail_once = True

    @recursive_repr(fillvalue='<R>')
    def __repr__(self):
        if self.fail_once:
            self.fail_once = False
            raise ValueError('inner boom')
        return 'FN(' + repr(self.other) + ')'


def check_dispatch_lookup_blocks_fake_list():
    try:
        ns = {'__name__': 'fake_mod_0924'}
        exec(
            'class list:\n'
            '    def __len__(self): return 5\n'
            '    def __iter__(self): return iter([1, 2, 3, 4, 5])\n'
            '    def __repr__(self): return "FAKE_CLS_ORIG"\n',
            ns,
        )
        fake = ns['list']()
        r1 = Repr(maxlist=2, maxother=30)
        r2 = Repr(maxlist=2, maxother=6)
        lookup = Repr._lookup
        return (
            isinstance(lookup, dict)
            and lookup.get('list') == 'builtins'
            and lookup.get('int') == 'builtins'
            and lookup.get('array') == 'array'
            and lookup.get('deque') == 'collections'
            and 'Point' not in lookup
            and type(fake).__name__ == 'list'
            and type(fake).__module__ == 'fake_mod_0924'
            and r1.repr(fake) == 'FAKE_CLS_ORIG'
            and r2.repr(fake) == 'F...IG'
        )
    except Exception:
        return False


def check_subclass_dispatch_requires_named_hook():
    try:
        class R1(Repr):
            def repr_list(self, x, level):
                return 'OVERRIDDEN_LIST'

        class R2(Repr):
            def repr_SubList(self, x, level):
                return f'SUB_HOOK({level})'

        long_sub = SubList(range(50))
        out_sub = Repr(maxlist=2, maxother=20).repr(long_sub)
        return (
            R1().repr([1, 2]) == 'OVERRIDDEN_LIST'
            and R1().repr(SubList([1, 2])) == '[1, 2]'
            and R2().repr(SubList([1, 2])) == 'SUB_HOOK(6)'
            and R2().repr([1, 2]) == '[1, 2]'
            and len(out_sub) == 20
            and '...' in out_sub
            and out_sub != 'OVERRIDDEN_LIST'
            and out_sub.startswith('[')
        )
    except Exception:
        return False


def check_custom_hook_naming_and_level_arg():
    try:
        cls = type('My Kind', (), {})
        obj = cls()
        seen = []

        class R(Repr):
            def repr_My_Kind(self, x, level):
                seen.append((x is obj, level))
                return f'MK({level})'

            def repr_Point(self, x, level):
                return f'PT({level},{type(x).__name__})'

        class Point:
            pass

        r = R()
        r.maxlevel = 3
        top = r.repr(obj)
        nested = r.repr([obj])
        pt_out = r.repr(Point())
        return (
            top == 'MK(3)'
            and nested == '[MK(2)]'
            and pt_out == 'PT(3,Point)'
            and seen == [(True, 3), (True, 2)]
        )
    except Exception:
        return False


def check_repr_instance_override_and_broken_repr():
    try:
        class Point:
            pass

        class InterceptRepr(Repr):
            def repr_instance(self, x, level):
                return f'<{type(x).__name__}@{level}>'

        class Broken:
            def __repr__(self):
                raise RuntimeError('boom')

        ri = InterceptRepr(maxlevel=4)
        fallback = Repr().repr(Broken())
        list_out = ri.repr([1, 2])
        return (
            ri.repr(Point()) == '<Point@4>'
            and ri.repr(b'abc') == '<bytes@4>'
            and list_out == '[1, 2]'
            and isinstance(fallback, str)
            and re.fullmatch(r'<Broken instance at 0x[0-9a-f]+>', fallback) is not None
        )
    except Exception:
        return False


def check_recursive_repr_self_and_mutual_cycle():
    try:
        n = CycleNode('a')
        n.other = n
        a, b = CycleNode('a'), CycleNode('b')
        a.other = b
        b.other = a
        p, q = CycleNode('p'), CycleNode('q')
        p.other = q
        reps = [repr(n) for _ in range(3)]
        return (
            repr(n) == "Node('a', other=...)"
            and reps == ["Node('a', other=...)"] * 3
            and repr(a) == "Node('a', other=Node('b', other=...))"
            and repr(b) == "Node('b', other=Node('a', other=...))"
            and repr(p) == "Node('p', other=Node('q', other=None))"
        )
    except Exception:
        return False


def check_recursive_repr_state_cleanup_on_error():
    try:
        n = FlakyNode()
        caught = ''
        try:
            repr(n)
        except ValueError as e:
            caught = str(e)
        after1 = repr(n)
        after2 = repr(n)
        other_node = CycleNode('z')
        other_node.other = other_node
        return (
            caught == 'inner boom'
            and after1 == 'FN(<R>)'
            and after2 == 'FN(<R>)'
            and repr(other_node) == "Node('z', other=...)"
            and repr(n) == after1
        )
    except Exception:
        return False


def check_recursive_repr_wrapper_metadata():
    try:
        p = CycleNode('p')
        fn = CycleNode.__repr__
        via_wrapped = fn.__wrapped__(p)
        via_normal = fn(p)
        return (
            fn.__name__ == '__repr__'
            and fn.__qualname__ == 'CycleNode.__repr__'
            and fn.__doc__ == 'node repr doc'
            and fn.__wrapped__.__name__ == '__repr__'
            and fn.__wrapped__.__doc__ == 'node repr doc'
            and fn.__wrapped__ is not fn
            and via_wrapped == "Node('p', other=None)"
            and via_normal == via_wrapped
        )
    except Exception:
        return False


def check_recursive_repr_fillvalue_types_and_default():
    try:
        class BadStr:
            @recursive_repr(fillvalue=999)
            def __repr__(self):
                return 'B(' + repr(self.other) + ')'

        bs = BadStr()
        bs.other = bs
        err_msg = ''
        try:
            repr(bs)
        except TypeError as e:
            err_msg = str(e)

        seen_types = []

        class BadDirect:
            @recursive_repr(fillvalue=999)
            def __repr__(self):
                inner = self.__repr__()
                seen_types.append(type(inner))
                return 'len=' + str(inner)

        bd = BadDirect()
        ok_direct = repr(bd)
        return (
            err_msg == '__repr__ returned non-string (type int)'
            and ok_direct == 'len=999'
            and seen_types == [int]
        )
    except Exception:
        return False


def check_recursive_repr_thread_ident_in_key():
    try:
        barrier = threading.Barrier(4)
        results = []
        errors = []

        class SlowNode:
            @recursive_repr(fillvalue='...')
            def __repr__(self):
                barrier.wait(timeout=10)
                return 'Outer(' + repr(self.other) + ')'

        sn = SlowNode()
        sn.other = sn

        def worker():
            try:
                results.append(repr(sn))
            except Exception as e:
                errors.append(type(e).__name__ + ':' + str(e))

        threads = [threading.Thread(target=worker) for _ in range(4)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=15)
        return (
            not errors
            and len(results) == 4
            and all(r == 'Outer(...)' for r in results)
            and not any(t.is_alive() for t in threads)
        )
    except Exception:
        return False


def check_cyclic_container_depth_budget_vs_repr_guard():
    try:
        lst = []
        lst.append(lst)
        d1 = {}
        d1['self'] = d1
        return (
            Repr(maxlevel=2).repr(lst) == '[[[...]]]'
            and Repr(maxlevel=0).repr(lst) == '[...]'
            and Repr(maxlevel=1).repr(lst) == '[[...]]'
            and Repr(maxlevel=2).repr(d1) == "{'self': {'self': {...}}}"
            and repr(lst) != '[[[...]]]'
        )
    except Exception:
        return False


checks = [
    ('dispatch_lookup_blocks_fake_list', check_dispatch_lookup_blocks_fake_list),
    ('subclass_dispatch_requires_named_hook', check_subclass_dispatch_requires_named_hook),
    ('custom_hook_naming_and_level_arg', check_custom_hook_naming_and_level_arg),
    ('repr_instance_override_and_broken_repr', check_repr_instance_override_and_broken_repr),
    ('recursive_repr_self_and_mutual_cycle', check_recursive_repr_self_and_mutual_cycle),
    ('recursive_repr_state_cleanup_on_error', check_recursive_repr_state_cleanup_on_error),
    ('recursive_repr_wrapper_metadata', check_recursive_repr_wrapper_metadata),
    ('recursive_repr_fillvalue_types_and_default', check_recursive_repr_fillvalue_types_and_default),
    ('recursive_repr_thread_ident_in_key', check_recursive_repr_thread_ident_in_key),
    ('cyclic_container_depth_budget_vs_repr_guard', check_cyclic_container_depth_budget_vs_repr_guard),
]
results = []
for name, fn in checks:
    try:
        ok = bool(fn())
    except Exception:
        ok = False
    results.append((name, ok))

assert len(results) == 10
assert len({k for k, _ in results}) == 10
assert all(v is True for _, v in results), [k for k, v in results if not v]
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
dispatch_lookup_blocks_fake_list=true
subclass_dispatch_requires_named_hook=true
custom_hook_naming_and_level_arg=true
repr_instance_override_and_broken_repr=true
recursive_repr_self_and_mutual_cycle=true
recursive_repr_state_cleanup_on_error=true
recursive_repr_wrapper_metadata=true
recursive_repr_fillvalue_types_and_default=true
recursive_repr_thread_ident_in_key=true
cyclic_container_depth_budget_vs_repr_guard=true
```

分派机制的前四项断言推翻了两个常见直觉。`dispatch_lookup_blocks_fake_list=true` 构造了一个 `__name__` 也叫 `list`、具备 `__len__` 和 `__iter__` 的用户自定义类，结果 Repr 没有调用 `repr_list` 而是直接返回了它自己 `__repr__` 写的标记串，并在 maxother 设为 6 时按 maxother 截成 6 字符。原因是 `repr1` 虽然按 `type(x).__name__` 找到 `repr_list`，但 `_lookup` 里登记 `list` 对应的合法模块是 `builtins`，实例类的 `__module__` 是自定义模块名时不匹配，于是落入 `repr_instance`。`subclass_dispatch_requires_named_hook=true` 则说明子类情形：在 Repr 子类里重写 `repr_list` 对内置 `list` 生效（因为内置列表模块确实是 builtins），但 `list` 的子类 `SubList` 类型名是 `SubList`，默认没有 `repr_SubList` 方法，照样落到 `repr_instance` 调用内建 repr 并用 maxother 截断——实测 20 个元素的 SubList 在 maxlist 为 2、maxother 为 20 时输出了长度 20 的多元素截断串，完全没受 maxlist 限制。`custom_hook_naming_and_level_arg=true` 补充了细节：类名里的空格会被 `split` 后用下划线拼回，所以类名 My Kind 会匹配 `repr_My_Kind`；钩子的签名是 `(self, x, level)`，收到的 level 就是当前剩余的递归预算（顶层为 maxlevel，嵌套一层后减一）。

`repr_instance_override_and_broken_repr=true` 展示了统一拦截未匹配类型的做法：重写 `repr_instance(self, x, level)` 后，自定义 Point 类和没有专属 `repr_bytes` 的 bytes 都被拦截成自定义短标签（收到对应剩余 level），而内置列表因为有 `repr_list` 且模块匹配仍走正常列表格式化。同一项还验证了默认 `repr_instance` 对抛 `RuntimeError` 的坏 `__repr__` 的保护：源码用 `try ... except Exception` 包住 `builtins.repr(x)`，一旦子对象的 `__repr__` 出错就返回形如 `<Broken instance at 0x...>` 的占位文本，保证 reprlib 本身不会把调试流程搞崩（因此断言用正则匹配格式而绝不打印具体内存地址）。

中间四项检查把 `recursive_repr` 的防环与状态清理行为钉死了。`recursive_repr_self_and_mutual_cycle=true` 验证只有同一个对象实例在递归栈中重入时才被替换成 fillvalue：单对象自环得到一层省略号，两对象互指 `a` 与 `b` 各自格式化时都在对方嵌套的最内层出现省略号，而只有单向 `p` 指向 `q` 的非环链输出完整的两层节点和 `None`，完全没有省略号；连续格式化三次结果逐字节相同。`recursive_repr_state_cleanup_on_error=true` 进一步验证源码 `try ... finally: repr_running.discard(key)` 的作用：当第一次格式化在深层主动抛出 `ValueError` 后，活跃键已经被 finally 移除，紧接着再次 `repr` 不会误以为对象仍在递归中而直接返回 fillvalue，结果完全正常。`recursive_repr_wrapper_metadata=true` 核对了装饰器手工设置的属性：源码注释明确说明因为启动引导期限制不能用 `functools.wraps`，所以手工复制了 `__module__`、`__doc__`、`__name__`、`__qualname__`、`__annotations__` 并挂上 `__wrapped__` 指向原函数——实测 `__qualname__` 保持 `CycleNode.__repr__`、自定义文档字符串保留、调用 `__wrapped__` 可以绕开装饰器直接调用原始 `__repr__`（因此对自环对象绝不要直接调 `__wrapped__`，那会真的无限递归）。

最后三项揭示底层键设计和边界交互。`recursive_repr_fillvalue_types_and_default=true` 证明 `recursive_repr` 本身对 fillvalue 不做任何类型检查或字符串转换，原样 `return fillvalue`：非字符串 999 在通过内建 `repr(self.other)` 递归时，因为 Python 内建 `repr` 强制检查 `__repr__` 返回值必须是 str 而抛 `TypeError: __repr__ returned non-string (type int)`；但如果外层代码改用普通方法调用 `self.__repr__()` 绕过内建 `repr` 检查，内部拿到的返回值确确实实是 int 类型的 999，外层再用 `str` 拼成文本就能正常通过。`recursive_repr_thread_ident_in_key=true` 用 Barrier 让 4 个线程同时进入同一个对象的原始 `__repr__` 后才各自向内递归，若键里没有线程标识，后到的线程会在进入 Barrier 前就被当成重入而直接返回省略号，导致 Barrier 超时失败；实测 4 个线程全部顺利返回完整外层结构，证明 `(id(self), get_ident())` 元组键确实隔离了并发线程。`cyclic_container_depth_budget_vs_repr_guard=true` 则给出对照：内建列表自环本身就有容器防环，而在 reprlib 下靠 `level` 递减在 maxlevel 为 2 时得到三层方括号套省略号的固定深度结构，字典自环同理——容器环交给 maxlevel，自定义对象属性图环交给 `recursive_repr`，两者职责互补。

## 注意事项与适用边界

- 模块级 `reprlib.repr` 绑定在全局共享的 `aRepr` 实例上，修改它的属性会影响进程内所有默认调用方。业务代码应自行实例化独立的 `Repr(...)` 对象并封装自己的格式化入口。
- reprlib 的截断结果含省略号与可能残缺的引号片段，纯属展示文本。严禁把输出送入 `eval`、`ast.literal_eval` 或配置解析器；需要完整机器可读数据时请在格式化前显式序列化为 JSON。
- 自定义 `__repr__` 装饰 `@recursive_repr` 时，防重入状态保存在方法闭包的集合里。子类重写 `__repr__` 并重新装饰后，新旧方法各有独立集合，同一函数也不要重复多层套娃装饰。
- 本机基于 Python 3.13.10 实测。Python 3.11 及更早版本的 Repr 没有 `maxlong` 和 `indent` 参数，跨版本复制构造参数前请先核对目标解释器的支持情况。

