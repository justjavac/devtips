---
title: collections.abc.Sequence 混入方法：继承边界与终止协议
slug: python-collections-abc-sequence-mixin-methods
summary: 实现两个抽象方法即得五种混入能力，值相等与拼接需自行补充。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-25'
publishedAt: '2026-08-25'
tags:
- python
- collections-abc
- sequence
- mixin
---

本文用 collections.abc.Sequence 抽象基类实测「最小实现加继承混入」机制：只写 `__len__` 和 `__getitem__` 两个抽象方法，自动继承迭代、成员判断、反向迭代、查找与计数五个方法，并看清它刻意不提供的内容相等、拼接与终止边界。

在 Python 里自定义一个只读容器，很多人习惯直接继承内置 `list`，但继承 `list` 意味着你的对象天然带有排序、原地追加、原地扩展、切片赋值等一大堆可变语义，接口面一下子收不住。另一条更干净的路是继承 `collections.abc.Sequence`：它是一个表达「只读、可按整数下标访问的序列」语义的抽象基类。我们在源码层面核对过它的抽象方法集合，只有 `__abstractmethods__` 里列出的两个名字：按下标取值的 `__getitem__` 和报告元素个数的 `__len__`。只要子类把这两个方法补齐，实例化校验立即放行，同时基类直接给出五个现成的混入方法。实测通过函数对象身份比较 `is` 可以发现，子类继承到的这五个方法跟 `Sequence` 类字典里的函数对象是完全同一个对象，不需要子类任何额外声明。此外它沿方法解析顺序串起 `Reversible`、`Collection`、`Sized`、`Iterable`、`Container` 等基类，`isinstance` 和 `issubclass` 检查都会自然成立。

不过「免费套餐」的边界同样清晰，甚至有点反直觉。`Sequence` 根本没有重写 `__eq__`，子类拿到的相等比较仍是根基类 `object.__eq__`——按对象身份而不是按元素内容比较。所以两个装着完全相同元素的新实例用双等号比较会返回 `False`，跟普通 `list` 比内容也返回 `False`，直接写进单元测试断言必然误报失败。它同样没有提供 `__add__`，两个实例做加号拼接会直接抛 `TypeError`。切片方面，ABC 也不会替你包装返回类型：切片本质是把 `slice` 对象交给你的 `__getitem__`，你在方法里直接委托底层 `list` 返回切片，切出来的就是普通 `list` 而不是你的自定义类。想要链式调用自定义方法保留在切片结果上，或者想要值语义相等，都得自己显式写一小段代码。

最需要刻进脑子里的是底层遍历的终止协议。阅读标准库 `_collections_abc.py` 的源码可以看到：`Sequence` 的 `__iter__` 是一个生成器函数，从索引 0 开始无限递增调用 `self[i]`，唯一让它停下来的信号是捕获到 `IndexError`；`__contains__` 和 `count` 建立在遍历 `self` 之上，而 `index` 方法虽然自己直接循环 `self[i]`，默认情况下 `stop` 为 `None` 时也完全依赖 `IndexError` 跳出循环。换句话说，`__len__` 并不是迭代的硬上限！如果一个自定义 `__getitem__` 对越界正整数索引从来不抛 `IndexError`（例如取了模循环、或者总返回默认值），调用 `list()`、`tuple()`、`in` 查不存在的元素都会无限循环直到卡死超时。本文所有针对「不听话序列」的验证都只用固定上界的 `itertools.islice` 安全截取前几项，把机制证明清楚的同时确保零死循环风险。

## 操作与核心参数

下面这段核心代码全程在内存中定义两个自定义序列类，不读写文件也不访问网络，直接用 `python -X utf8` 即可执行。`MySeq` 只实现 `__init__`、`__getitem__` 与 `__len__`，展示免费继承来的遍历、反向遍历、`in`、`index`、`count` 以及切片返回底层 `list` 的真实行为；同时现场捕获找不到值的 `index` 报错与加号拼接报错，核对异常类名。

后半部分的 `NeverStopSeq` 模拟一个 `__len__` 返回 3 但 `__getitem__` 永不抛 `IndexError` 的实现。核心代码严格遵守安全红线：绝不把它传给无界 `list` 或 `in`，只用 `itertools.islice` 固定取前 5 项观察索引递增，打印结果精确为 `[0, 10, 20, 30, 40]`。整段代码固定输出 8 行文本，退出码为 0 且 stderr 为空。

```python
import itertools
from collections.abc import Sequence

class MySeq(Sequence):
    def __init__(self, data):
        self._data = list(data)
    def __getitem__(self, i):
        return self._data[i]
    def __len__(self):
        return len(self._data)

class NeverStopSeq(Sequence):
    def __getitem__(self, i):
        return i * 10
    def __len__(self):
        return 3

s = MySeq([10, 20, 30, 40])
print('abstract', sorted(Sequence.__abstractmethods__))
print('iter_reversed', list(s), list(reversed(s)))
print('in_index_count', 20 in s, 99 in s, s.index(30), s.count(10))
try:
    s.index(99)
except Exception as e:
    print('index_missing_err', type(e).__name__)
try:
    s + s
except Exception as e:
    print('plus_err', type(e).__name__)
print('eq_identity_only', s == s, s == MySeq([10, 20, 30, 40]))
print('slice_type', s[1:3], type(s[1:3]).__name__)
bad = NeverStopSeq()
print('islice_safe_only', list(itertools.islice(bad, 5)), len(bad))
```

| 实测行为与边界 | 来源与签名约定 | 实测行为与边界 |
|---|---|---|
| `__getitem__` 抽象方法（子类必写） | 抽象契约项之一，接收整数下标或 `slice` 对象 | 越界整数必须抛 `IndexError`；切片返回什么类型完全由该方法的返回语句决定 |
| `__len__` 抽象方法（子类必写） | 抽象契约项之二，返回非负整数表示的元素总数 | 漏写时实例化直接抛 `TypeError`；迭代本身不靠它收尾，但 `__reversed__` 会用它 |
| `__iter__` 混入方法（基类提供） | `Sequence` 自带生成器函数，子类可免写 | 从索引 0 起无限递增调 `self[i]` 并 `yield`，只在捕获 `IndexError` 时结束生成器 |
| `__contains__` 与 `in` 成员判断 | `Sequence` 混入方法，遍历 `self` 查找目标 | 命中条件为 `is` 或 `==` 短路匹配；找不到返回纯 `bool` 值 `False` 而非抛出 `IndexError` |
| `index` 查找方法与起止范围参数选项 | 签名为 `(self, value, start=0, stop=None)` | 支持正负 `start` 与排他 `stop`；底层直接调 `self[i]`，找不到值抛 `ValueError` |
| `count` 与 `__reversed__` 反向迭代 | 二者都由 `Sequence` 直接混入提供 | `count` 全量遍历统计匹配次数；`__reversed__` 用 `reversed(range(len(self)))` 按长度倒序取 |
| 相等比较 `__eq__` 与加号 `__add__` | 均不由 `Sequence` 实现，需子类按需补充 | `==` 退化为 `object` 身份比较；`s + s` 抛 `TypeError` 且实例无 `__add__` 属性 |

## 实现只读分块配置序列与防死循环校验场景

设想你在写一个配置中心客户端，需要把后端下发的一组只读配置项包装成容器对象：外部模块希望像访问普通序列一样用 `len()`、下标、`for` 循环、`in`、`reversed()`、切片、`.index()` 和 `.count()` 来读取它，但你不希望调用方对容器做 `.append()`、`.sort()` 或切片赋值修改共享配置；同时容器底层可能是按页拉取的块结构，或者由规则实时计算得出，并不是简单包一个现成列表就能交代所有语义。这时 `collections.abc.Sequence` 是最合适的协议底座：继承它既向类型检查器和 `isinstance` 明确声明了「我是只读序列」，又省掉了五个常用方法的重复实现。

实际编码时第一步是把存储委托写稳。最省心的写法就像在最小示例里那样，在 `__init__` 中把输入复制成内部私有列表 `self._data = list(data)`，然后在 `__getitem__` 里直接 `return self._data[i]`：底层内置 `list` 会自动处理负整数下标、越界 `IndexError`、`slice` 对象以及步长切片，一行委托就同时满足了切片和索引边界契约。如果底层不是列表而是你自己管理的分块结构或公式计算序列（比如进阶脚本中的平方序列 `ManualSeq`），就必须手写三步边界逻辑：先处理 `slice` 类型（例如用 `range(*i.indices(len(self)))` 展开成合法下标范围逐项取值），再对非整数类型抛 `TypeError`，最后把负下标换算成 `i += len(self)` 并严格检查 `0 <= i < len(self)`，不满足条件立刻 `raise IndexError`。千万不要偷懒写 `i % len(self)` 取模循环——这会让越界访问永远有返回值，直接摧毁整个 Python 序列迭代协议的终止机制。

第二步是在写单元测试和调用方代码时绕开两个高频坑。第一个是相等断言坑：不要写 `assert my_seq == [1, 2, 3]`，因为默认继承的是对象身份比较，这个断言在元素完全相同时也必定失败。最稳妥的比内容写法是 `assert list(my_seq) == [1, 2, 3]`，先显式物化成普通 `list` 再比较元素值；如果确实希望自定义类支持双等号值比较，再按 `EqSeq` 示例实现 `__eq__`，并同步意识到 Python 会把未定义 `__hash__` 的新子类变成不可哈希对象，放进 `set` 或当字典键会抛 `TypeError`。第二个是未知自定义容器安全审查坑：在代码评审或沙盒里第一次拿到别人写的 `Sequence` 子类时，不要上来就 `list(seq)` 看全部内容，先用 `list(itertools.islice(seq, 10))` 截取前 10 项观察索引访问行为是否正常终止，确认越界索引确实会抛 `IndexError` 后再放心做全量遍历。同样地，切片后如果还要继续调用 `.index()` 或你的自定义方法，记得在 `__getitem__` 里为 `isinstance(i, slice)` 分支显式返回你自己的包装类实例。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import inspect
from collections.abc import Sequence


class MySeq(Sequence):
    def __init__(self, data):
        self._data = list(data)

    def __getitem__(self, i):
        return self._data[i]

    def __len__(self):
        return len(self._data)


class BadMissingLen(Sequence):
    def __getitem__(self, i):
        return i


class BadMissingGetitem(Sequence):
    def __len__(self):
        return 0


def err_name(fn):
    try:
        fn()
        return 'NO_ERR'
    except Exception as e:
        return type(e).__name__


def safe(fn):
    try:
        return bool(fn())
    except Exception:
        return False


def check_abstract_and_sig():
    am = Sequence.__abstractmethods__
    return (
        isinstance(am, frozenset)
        and sorted(am) == ['__getitem__', '__len__']
        and str(inspect.signature(Sequence.index)) == '(self, value, start=0, stop=None)'
    )


def check_mixin_identity():
    s = MySeq([10, 20, 30, 40])
    names = ['__iter__', '__contains__', '__reversed__', 'index', 'count']
    return (
        all(getattr(MySeq, m) is getattr(Sequence, m) for m in names)
        and all(m in Sequence.__dict__ for m in names)
        and MySeq.__eq__ is object.__eq__
        and MySeq.__hash__ is object.__hash__
        and isinstance(s, Sequence)
        and issubclass(MySeq, Sequence)
    )


def check_iter_inherited():
    s = MySeq([10, 20, 30, 40])
    return (
        '__iter__' not in MySeq.__dict__
        and len(s) == 4
        and list(s) == [10, 20, 30, 40]
        and tuple(s) == (10, 20, 30, 40)
        and [x * 2 for x in s] == [20, 40, 60, 80]
        and inspect.isgeneratorfunction(Sequence.__iter__)
        and type(iter(s)).__name__ == 'generator'
    )


def check_contains_and_reversed():
    s = MySeq([10, 20, 30, 40])
    return (
        (20 in s) is True
        and (99 in s) is False
        and type(99 in s) is bool
        and type(s.__contains__(20)) is bool
        and list(reversed(s)) == [40, 30, 20, 10]
        and '__contains__' not in MySeq.__dict__
        and '__reversed__' not in MySeq.__dict__
        and inspect.isgeneratorfunction(Sequence.__reversed__)
    )


def check_index_count():
    s = MySeq([10, 20, 30, 40])
    return (
        s.index(30) == 2
        and s.count(10) == 1
        and MySeq([10, 20, 10]).count(10) == 2
        and MySeq([10]).count(99) == 0
        and err_name(lambda: s.index(99)) == 'ValueError'
    )


def check_index_bounds():
    s = MySeq([10, 20, 30, 40])
    return (
        s.index(40, 1) == 3
        and s.index(30, 0, 3) == 2
        and s.index(30, start=0, stop=3) == 2
        and s.index(30, -3) == 2
        and s.index(30, 0, -1) == 2
        and err_name(lambda: s.index(10, 1)) == 'ValueError'
        and err_name(lambda: s.index(30, 0, 2)) == 'ValueError'
        and err_name(lambda: s.index(40, 0, -1)) == 'ValueError'
    )


def check_slice_list_type():
    s = MySeq([10, 20, 30, 40])
    return (
        s[-1] == 40
        and s[-4] == 10
        and s[1:3] == [20, 30]
        and type(s[1:3]) is list
        and type(s[:2]) is list
        and s[::2] == [10, 30]
        and s[::-1] == [40, 30, 20, 10]
        and err_name(lambda: s[-5]) == 'IndexError'
    )


def check_eq_identity():
    s = MySeq([10, 20, 30, 40])
    return (
        (s == s) is True
        and (s == MySeq([10, 20, 30, 40])) is False
        and (s == [10, 20, 30, 40]) is False
        and (s != MySeq([10, 20, 30, 40])) is True
        and list(s) == [10, 20, 30, 40]
    )


def check_no_add():
    s = MySeq([10, 20, 30, 40])
    return (
        err_name(lambda: s + s) == 'TypeError'
        and hasattr(s, '__add__') is False
        and '__add__' not in Sequence.__dict__
        and list(s) + list(s) == [10, 20, 30, 40, 10, 20, 30, 40]
    )


def check_missing_abstract_instantiation():
    return (
        err_name(lambda: BadMissingLen()) == 'TypeError'
        and err_name(lambda: BadMissingGetitem()) == 'TypeError'
        and err_name(lambda: Sequence()) == 'TypeError'
    )


results = [
    ('abstract_methods_and_index_sig', safe(check_abstract_and_sig)),
    ('five_mixins_inherited_identity', safe(check_mixin_identity)),
    ('iter_tuple_list_comprehension_free', safe(check_iter_inherited)),
    ('contains_bool_and_reversed_order', safe(check_contains_and_reversed)),
    ('index_count_and_value_error', safe(check_index_count)),
    ('index_start_stop_slice_bounds', safe(check_index_bounds)),
    ('slice_type_follows_getitem_return', safe(check_slice_list_type)),
    ('eq_uses_identity_not_content', safe(check_eq_identity)),
    ('add_operator_not_provided_typeerror', safe(check_no_add)),
    ('missing_abstract_method_fails_at_new', safe(check_missing_abstract_instantiation)),
]
assert len(results) == 10 and all(v is True for _, v in results), [k for k, v in results if not v]
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
abstract_methods_and_index_sig=true
five_mixins_inherited_identity=true
iter_tuple_list_comprehension_free=true
contains_bool_and_reversed_order=true
index_count_and_value_error=true
index_start_stop_slice_bounds=true
slice_type_follows_getitem_return=true
eq_uses_identity_not_content=true
add_operator_not_provided_typeerror=true
missing_abstract_method_fails_at_new=true
```

![collections.abc.Sequence 混入方法：继承边界与终止协议 终端实测输出截图](/images/python-collections-abc-sequence-mixin-methods-output.png)

basic 前 3 行 `abstract_methods_and_index_sig=true`、`five_mixins_inherited_identity=true` 与 `iter_tuple_list_comprehension_free=true` 从类元数据和函数对象身份三个角度证明了「最小实现」的含金量。`Sequence.__abstractmethods__` 本身是 `frozenset` 集合，`sorted` 排序后精确为 `['__getitem__', '__len__']` 两个名字；`Sequence.index` 的签名经 `inspect.signature` 读取精确为 `(self, value, start=0, stop=None)`——注意这个继承来的 `index` 方法的 `start` 和 `stop` 是可以用关键字传的，不像前面统计函数的位置仅限数据参数。对只写了 `__getitem__` 和 `__len__` 的 `MySeq`，脚本检查 `__iter__`、`__contains__`、`__reversed__`、`index`、`count` 五个名字全部满足 `getattr(MySeq, m) is getattr(Sequence, m)` 且都在 `Sequence.__dict__` 里，说明子类一行都没重写就原样继承了基类函数对象。与此同时 `MySeq.__eq__ is object.__eq__` 和 `MySeq.__hash__ is object.__hash__` 都为真，`isinstance(s, Sequence)` 与 `issubclass(MySeq, Sequence)` 也都为真。最小实例 `s` 装着 `[10, 20, 30, 40]`，在没有定义 `__iter__` 的前提下，`len(s)` 精确为 4，`list(s)`、`tuple(s)` 和列表推导 `[x * 2 for x in s]` 分别精确得到 `[10, 20, 30, 40]`、`(10, 20, 30, 40)` 和 `[20, 40, 60, 80]`；`iter(s)` 返回对象的类型名是 `generator`，因为 `Sequence.__iter__` 源码就是一个带 `yield` 的生成器函数。

第 4、5、6 三行 `contains_bool_and_reversed_order=true`、`index_count_and_value_error=true` 与 `index_start_stop_slice_bounds=true` 逐项验证成员判断、反向迭代、查找和计数的精确契约。`20 in s` 返回 `True`，`99 in s` 返回 `False`，而且 `type(99 in s)` 精确是内置 `bool` 类型——底层 `__iter__` 在索引访问到末尾触发 `IndexError` 时自己捕获并正常结束生成器，外层 `for v in self` 循环因此自然耗尽，`__contains__` 走完循环后返回普通布尔 `False`，绝不会把 `IndexError` 泄漏给使用 `in` 的人。`list(reversed(s))` 精确得到 `[40, 30, 20, 10]`，`__contains__` 与 `__reversed__` 同样都不在 `MySeq.__dict__` 中而是继承自基类。查找与计数方面，`s.index(30)` 返回整数 2，`s.count(10)` 为 1，`[10, 20, 10]` 的 `count(10)` 为 2，`[10]` 里找 99 的 `count(99)` 为 0；而 `s.index(99)` 抛出的异常类名精确是 `ValueError`——`index` 内部自己捕获了末尾的 `IndexError` 并改抛 `ValueError`，与内置 `list.index` 的行为完全对齐。范围参数测试更是把边界语义跑清楚了：`index(40, 1)` 从下标 1 往后找得到 3；`index(30, 0, 3)` 的 `stop` 是排他上界所以下标 2 仍在搜索区间 `[0, 3)` 内，返回 2；`start` 和 `stop` 用关键字传入同样得到 2。反过来 `index(10, 1)` 因为起点跳过下标 0 的那个 10 而抛 `ValueError`，`index(30, 0, 2)` 因为 `stop` 为 2 排除了下标 2 而抛 `ValueError`。脚本还实测了负偏移换算：`index(30, -3)` 按 `max(4 - 3, 0)` 把起点归一为 1，返回 2；`index(30, 0, -1)` 把 `stop` 换算成 `-1 + 4 = 3` 仍包含下标 2 所以返回 2，而 `index(40, 0, -1)` 因目标 40 位于被排除的下标 3 而抛 `ValueError`。

第 7、8、9 三行 `slice_type_follows_getitem_return=true`、`eq_uses_identity_not_content=true` 和 `add_operator_not_provided_typeerror=true` 集中展示 ABC 刻意留白的三块行为。因为 `MySeq.__getitem__` 直接执行 `return self._data[i]`，负下标 `s[-1]` 和 `s[-4]` 分别返回 40 和 10，`s[-5]` 越界由底层列表抛出 `IndexError`；切片 `s[1:3]` 的值精确等于 `[20, 30]`，`type(s[1:3])` 是内置 `list` 而不是 `MySeq`，带步长的 `s[::2]` 得到 `[10, 30]`，反向切片 `s[::-1]` 得到 `[40, 30, 20, 10]`。这背后的机制很直白：Python 解析 `s[1:3]` 时只是构造一个 `slice(1, 3, None)` 对象传给 `__getitem__`，`Sequence` ABC 完全不拦截也不重新包装返回值，底层 `list` 切片返回什么就是什么。相等比较方面，同一个对象自己跟自己比 `(s == s)` 为 `True`，但 `s == MySeq([10, 20, 30, 40])` 是 `False`、`s == [10, 20, 30, 40]` 也是 `False`，用 `!=` 判断两个同内容新实例反而为 `True`——因为 `Sequence` 没有覆盖 `__eq__`，`object.__eq__` 只比较两个引用是不是同一个对象。拼接方面，`s + s` 抛出 `TypeError`，`hasattr(s, '__add__')` 为 `False` 且 `Sequence.__dict__` 里没有 `__add__` 方法；想拼新列表可以显式写 `list(s) + list(s)`，脚本验证结果精确为八元素列表。ABC 不替你实现 `__add__` 的合理性在于拼接需要构造新容器，而基类根本无法预知每个子类构造器的参数签名。

最后一行 `missing_abstract_method_fails_at_new=true` 验证抽象契约在「创建边界」上的前置强制力。脚本构造了只写 `__getitem__` 漏掉 `__len__` 的 `BadMissingLen`、只写 `__len__` 漏掉 `__getitem__` 的 `BadMissingGetitem`，以及直接调用基类 `Sequence()` 本身三种非法实例化动作，捕获到的异常类型全部精确是 `TypeError`。重点是错误发生的时机：不是等对象创建出来以后调用 `len()` 时才报 `AttributeError`，而是在执行 `类名()` 调用、ABC 元类执行实例构造流程的那一刻就立即拒绝——因为此时实例的 `__abstractmethods__` 非空，Python 根本不让你拿到一个残缺的序列实例。这就是为什么在接口边界上用 ABC 子类约束协作者实现时，缺方法的问题会在测试启动的第一秒暴露，而不会潜伏到生产流量跑起来后才炸出来。

## 常见报错与排查对照

下表整理自定义 `Sequence` 子类在设计、测试与日常调用中最常见的报错、断言失败和卡死现象，按触发根因给出对应的修改方式。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 实例化子类抛 `TypeError` 缺抽象方法 | `__len__` 或 `__getitem__` 未实现，`__abstractmethods__` 非空 | 补齐两个抽象方法的实现，或确认基类抽象契约已全部覆盖 |
| 单元测试 `assert s == [...]` 永远失败 | `Sequence` 不提供值语义 `__eq__`，默认按对象身份比较 | 改用 `list(s) == [...]` 比内容，或在子类显式实现 `__eq__` |
| 执行 `s1 + s2` 抛 `TypeError` | 实例和 `Sequence` 基类都没有 `__add__` 方法 | 显式写 `list(s1) + list(s2)` 或按构造器约定自定义 `__add__` |
| `index` 找不到目标抛 `ValueError` | 基类 `index` 捕获末尾 `IndexError` 后统一改抛 `ValueError` | 查找前先判 `in` 或用 `try/except ValueError` 接住未命中分支 |
| 切片结果变成普通 `list` 丢失方法链 | `__getitem__` 直接把底层列表切片原样返回未包装 | 在 `isinstance(i, slice)` 分支返回自定义类包装实例 |
| 切片 `s[1:3]` 自身抛 `TypeError` | `__getitem__` 对 `slice` 对象做整数算术如乘 10 而不支持切片 | 在 `__getitem__` 中委托底层列表处理切片或显式处理 `slice` |
| 实现 `__eq__` 后放进 `set` 报 `TypeError` | 定义 `__eq__` 而未定义 `__hash__` 时 Python 设 `__hash__` 为 `None` | 可变或值语义对象不要当哈希键；确需哈希时配套实现一致 `__hash__` |
| `list(s)` 或 `x in s` 卡死超时 | `__getitem__` 越界不抛 `IndexError`，`__iter__` 无限递增索引 | 修复 `__getitem__` 越界必抛 `IndexError`；排查未知类只用 `islice` |

## 索引访问日志、死循环边界对照与虚拟子类实证

进阶脚本在最小类基础上叠加五个专题变体：返回自定义类型切片的 `SliceSeq`、自定义值相等但失去可哈希性的 `EqSeq`、记录每次整数下标访问痕迹的 `RecordingSeq`、完全手撸存储边界检查的 `ManualSeq`，以及故意不抛 `IndexError` 的 `NeverStopSeq`。通过记录实际被请求的索引序列，我们把基类五个混入方法内部「先访问哪个下标、何时提前退出、异常在哪里转换」的行为变成看得见的数据。

```python
import itertools
from collections.abc import Sequence


class MySeq(Sequence):
    def __init__(self, data):
        self._data = list(data)

    def __getitem__(self, i):
        return self._data[i]

    def __len__(self):
        return len(self._data)


class SliceSeq(MySeq):
    def __getitem__(self, i):
        if isinstance(i, slice):
            return SliceSeq(self._data[i])
        return self._data[i]


class EqSeq(MySeq):
    def __eq__(self, other):
        if isinstance(other, Sequence):
            return list(self) == list(other)
        return NotImplemented


class NeverStopSeq(Sequence):
    def __getitem__(self, i):
        if isinstance(i, slice):
            raise TypeError('int only')
        return i * 10

    def __len__(self):
        return 3


class RecordingSeq(Sequence):
    def __init__(self, data):
        self._d = list(data)
        self.seen = []

    def __getitem__(self, i):
        if isinstance(i, int):
            self.seen.append(i)
        return self._d[i]

    def __len__(self):
        return len(self._d)


class ManualSeq(Sequence):
    def __init__(self, n):
        self.n = n

    def __getitem__(self, i):
        if isinstance(i, slice):
            return [self[j] for j in range(*i.indices(len(self)))]
        if not isinstance(i, int):
            raise TypeError('int required')
        if i < 0:
            i += self.n
        if not (0 <= i < self.n):
            raise IndexError('manual seq index out of range')
        return i * i

    def __len__(self):
        return self.n


class MulSeq(Sequence):
    def __getitem__(self, i):
        return i * 10

    def __len__(self):
        return 4


def err_name(fn):
    try:
        fn()
        return 'NO_ERR'
    except Exception as e:
        return type(e).__name__


def safe(fn):
    try:
        return bool(fn())
    except Exception:
        return False


def check_custom_slice_wrap():
    s2 = SliceSeq([10, 20, 30, 40])
    t = s2[1:3]
    return (
        type(t) is SliceSeq
        and isinstance(t, Sequence)
        and list(t) == [20, 30]
        and t.index(30) == 1
        and list(reversed(t)) == [30, 20]
        and type(s2[5:9]) is SliceSeq
        and list(s2[5:9]) == []
    )


def check_custom_eq_hash():
    se = EqSeq([10, 20, 30, 40])
    return (
        (se == EqSeq([10, 20, 30, 40])) is True
        and (se == MySeq([10, 20, 30, 40])) is True
        and (se == [10, 20, 30, 40]) is True
        and (MySeq([10, 20, 30, 40]) == [10, 20, 30, 40]) is False
        and issubclass(list, Sequence)
        and issubclass(tuple, Sequence)
        and issubclass(str, Sequence)
        and (se != EqSeq([10, 20, 30, 40])) is False
        and EqSeq.__hash__ is None
        and err_name(lambda: hash(se)) == 'TypeError'
        and err_name(lambda: set([se])) == 'TypeError'
        and isinstance(hash(MySeq([1, 2])), int)
    )


def check_never_stop_islice_bounded():
    bad = NeverStopSeq()
    return (
        bad[0] == 0
        and bad[3] == 30
        and len(bad) == 3
        and list(itertools.islice(bad, 5)) == [0, 10, 20, 30, 40]
        and list(itertools.islice(bad, 2, 6)) == [20, 30, 40, 50]
    )


def check_reversed_len_vs_iter_indexerror():
    bad = NeverStopSeq()
    rev = list(reversed(bad))
    head6 = list(itertools.islice(bad, 6))
    return (
        rev == [20, 10, 0]
        and head6 == [0, 10, 20, 30, 40, 50]
        and err_name(lambda: bad[1:3]) == 'TypeError'
    )


def check_iter_sentinel_probe_log():
    r1 = RecordingSeq([5, 6, 7])
    vals = list(r1)
    r6 = RecordingSeq([5, 6, 7])
    cnt = r6.count(6)
    return vals == [5, 6, 7] and r1.seen == [0, 1, 2, 3] and cnt == 1 and r6.seen == [0, 1, 2, 3]


def check_contains_index_short_circuit_log():
    r2 = RecordingSeq([5, 6, 7])
    a = (6 in r2)
    s2 = list(r2.seen)
    r3 = RecordingSeq([5, 6, 7])
    b = (99 in r3)
    s3 = list(r3.seen)
    r4 = RecordingSeq([5, 6, 7])
    c = r4.index(6)
    s4 = list(r4.seen)
    r5 = RecordingSeq([5, 6, 7])
    d = r5.index(6, 1)
    s5 = list(r5.seen)
    return a is True and s2 == [0, 1] and b is False and s3 == [0, 1, 2, 3] and c == 1 and s4 == [0, 1] and d == 1 and s5 == [1]


def check_manual_storage_bounds():
    ms = ManualSeq(5)
    return (
        list(ms) == [0, 1, 4, 9, 16]
        and ms[-1] == 16
        and ms[1:4] == [1, 4, 9]
        and type(ms[1:4]) is list
        and list(reversed(ms)) == [16, 9, 4, 1, 0]
        and ms.count(4) == 1
        and ms.index(16) == 4
        and (99 in ms) is False
        and err_name(lambda: ms[5]) == 'IndexError'
        and err_name(lambda: ms[-6]) == 'IndexError'
    )


def check_identity_or_eq_match():
    nan = float('nan')
    sn = MySeq([nan])
    return (
        (nan == nan) is False
        and (nan in sn) is True
        and sn.index(nan) == 0
        and sn.count(nan) == 1
        and err_name(lambda: MySeq([float('nan')]).index(float('nan'))) == 'ValueError'
    )


def check_slice_unsupported_arithmetic():
    m = MulSeq()
    return (
        m[1] == 10
        and err_name(lambda: m[1:3]) == 'TypeError'
        and list(itertools.islice(m, 3)) == [0, 10, 20]
    )


def check_islice_step_and_mro():
    bad = NeverStopSeq()
    stepped = list(itertools.islice(bad, 0, 7, 2))
    mro_names = [c.__name__ for c in MySeq.__mro__]
    return (
        stepped == [0, 20, 40, 60]
        and mro_names == ['MySeq', 'Sequence', 'Reversible', 'Collection', 'Sized', 'Iterable', 'Container', 'object']
    )


results = [
    ('custom_slice_wraps_subclass_and_chains', safe(check_custom_slice_wrap)),
    ('custom_eq_semantics_and_unhashable_rule', safe(check_custom_eq_hash)),
    ('never_stop_islice_only_bounded_probe', safe(check_never_stop_islice_bounded)),
    ('reversed_uses_len_iter_uses_sentinel', safe(check_reversed_len_vs_iter_indexerror)),
    ('iter_probes_one_past_end_log', safe(check_iter_sentinel_probe_log)),
    ('contains_index_short_circuit_access_log', safe(check_contains_index_short_circuit_log)),
    ('manual_storage_explicit_indexerror_bounds', safe(check_manual_storage_bounds)),
    ('identity_or_eq_shortcut_on_nan_element', safe(check_identity_or_eq_match)),
    ('getitem_slice_type_must_be_handled', safe(check_slice_unsupported_arithmetic)),
    ('islice_step_and_exact_abc_mro', safe(check_islice_step_and_mro)),
]
assert len(results) == 10 and all(v is True for _, v in results), [k for k, v in results if not v]
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
custom_slice_wraps_subclass_and_chains=true
custom_eq_semantics_and_unhashable_rule=true
never_stop_islice_only_bounded_probe=true
reversed_uses_len_iter_uses_sentinel=true
iter_probes_one_past_end_log=true
contains_index_short_circuit_access_log=true
manual_storage_explicit_indexerror_bounds=true
identity_or_eq_shortcut_on_nan_element=true
getitem_slice_type_must_be_handled=true
islice_step_and_exact_abc_mro=true
```

进阶前两行 `custom_slice_wraps_subclass_and_chains=true` 与 `custom_eq_semantics_and_unhashable_rule=true` 演示了按需补齐切片类型和相等语义时会发生的确切连锁反应。`SliceSeq` 只重写了 `__getitem__`：当参数 `i` 满足 `isinstance(i, slice)` 时返回 `SliceSeq(self._data[i])`，否则仍返回单个元素 `self._data[i]`。对装着 `[10, 20, 30, 40]` 的实例切片 `s2[1:3]`，结果 `t` 的精确类型是 `SliceSeq` 本身、`isinstance(t, Sequence)` 为真，`list(t)` 元素为 `[20, 30]`；更重要的是因为继承了基类方法，`t.index(30)` 直接在切片结果上链式调用返回下标 1，`list(reversed(t))` 也得到 `[30, 20]`；越界空切片 `s2[5:9]` 同样被包装成 `SliceSeq` 实例且内容为空列表。第二行 `EqSeq` 实现 `__eq__` 时先检查对方 `isinstance(other, Sequence)`，满足就比较 `list(self) == list(other)`，否则返回 `NotImplemented`。结果它与同内容 `EqSeq` 比为 `True`、与未自定义 `__eq__` 的 `MySeq` 比也为 `True`，而且与内置列表 `[10, 20, 30, 40]` 比较竟然也是 `True`——这里脚本额外断言了 `issubclass(list, Sequence)`、`issubclass(tuple, Sequence)` 和 `issubclass(str, Sequence)` 全为真，因为内置 `list`、`tuple`、`str` 在标准库初始化时就被注册为 `Sequence` 的虚拟子类！与此同时普通 `MySeq` 实例与列表比较仍为 `False`（它用的是身份比较）。定义 `__eq__` 后 Python 自动按取反逻辑支持了 `!=`（自比不等判断为 `False`），但 `EqSeq.__hash__` 被解释器自动置为 `None`，调用 `hash(se)` 和构造 `set([se])` 都精确抛 `TypeError`；反观未定义 `__eq__` 的 `MySeq` 仍保留对象哈希，`hash(...)` 返回整数。

第 3、4 两行 `never_stop_islice_only_bounded_probe=true` 与 `reversed_uses_len_iter_uses_sentinel=true` 是全文最重要的安全边界实证。`NeverStopSeq` 的 `__len__` 固定返回 3，`__getitem__` 对整数下标永远返回 `i * 10`、对 `slice` 显式抛 `TypeError`，从不抛 `IndexError`。直接下标访问 `bad[0]` 和 `bad[3]` 分别得 0 和 30——下标 3 明明已经超过 `__len__` 报告的 3，但那是你自己写的取值函数没有拦它，`len(bad)` 也照样读回整数 3。在这种对象上，`list(itertools.islice(bad, 5))` 精确返回 `[0, 10, 20, 30, 40]`：这 5 个元素对应迭代器索引 0、1、2、3、4，第 4 和第 5 个元素来自下标 3 和下标 4，早已越过 `__len__` 声称的边界 3，迭代却照常推进。`islice` 之所以能 100% 安全瞬间完成，是因为 `islice` 内部只在达到指定停止个数后主动关闭迭代，不要求源迭代器自己结束。换成 `islice(bad, 2, 6)` 得到 `[20, 30, 40, 50]`，`islice(bad, 0, 7, 2)` 按步长 2 从迭代序列中选出 `[0, 20, 40, 60]`，全部只取有限小窗口。而第 4 行揭示了一个少有人注意的源码差异：对同一个 `NeverStopSeq` 调用 `list(reversed(bad))` 居然安全返回了 `[20, 10, 0]` 并正常终止！原因在基类源码里写得明明白白：`__reversed__` 的循环是 `for i in reversed(range(len(self))): yield self[i]`，它先读 `len(self)` 得到 `range(3)` 再倒序成 2、1、0，所以严格受 `__len__` 约束；而 `__iter__` 用的是 `i = 0` 加 `while True` 无限循环，根本不调用 `len()`。对 `NeverStopSeq` 做切片 `bad[1:3]` 则因为我们显式写了 slice 抛错分支而抛出 `TypeError`。

第 5、6 两行 `iter_probes_one_past_end_log=true` 与 `contains_index_short_circuit_access_log=true` 用 `RecordingSeq` 的 `seen` 访问日志把抽象协议变成了逐帧记录的证据。`RecordingSeq` 底层装的是三个元素的 `[5, 6, 7]`，每次 `__getitem__` 收到整数下标 `i` 就把 `i` 追加到 `self.seen` 列表里再交给底层列表取值（越界时由底层列表抛 `IndexError`）。实验一：执行 `list(r1)` 拿到值 `[5, 6, 7]` 后，`seen` 精确等于 `[0, 1, 2, 3]`——访问序列里赫然多出了下标 3！这直接证明 `Sequence.__iter__` 不是按 `range(len(self))` 跑到 2 就停，而是试探性地访问第 4 个下标 3、撞上 `IndexError` 后才捕获退出。同理 `r6.count(6)` 返回计数 1 后 `seen` 也是 `[0, 1, 2, 3]`，因为源码 `sum(1 for v in self if ...)` 必须遍历完整个迭代器才能数清全部匹配项。实验二看提前短路和起点直跳：用同一个列表查 `(6 in r2)` 返回 `True` 时 `seen` 只有 `[0, 1]`（找到下标 1 就立即 `return True`，根本没碰下标 2）；查不存在的 `99` 时返回 `False` 且 `seen` 是完整的 `[0, 1, 2, 3]`（必须探到 `IndexError` 才能确认不存在）；`index(6)` 返回 1 且 `seen` 为 `[0, 1]`；而调用 `index(6, 1)` 时 `seen` 精确等于 `[1]`——连下标 0 都没访问，直接 `i = start` 从 1 开始调 `self[i]` 并立即命中返回。再对比 `index` 与 `__iter__` 的区别：`index` 方法自己写 `try ... except IndexError: break` 循环直接调 `self[i]`，找到或越界由它自己处理，找到值返回下标，越界跳出后抛 `ValueError`。

第 7 行 `manual_storage_explicit_indexerror_bounds=true` 给出不用底层列表做下标兜底时的标准写法模板。`ManualSeq` 不存列表，只存元素个数 `n` 并用公式 `i * i` 计算元素：在 `__getitem__` 中先拦截 `slice` 用 `range(*i.indices(len(self)))` 生成规范化下标并递归调用自身取值组成列表，非整数输入抛 `TypeError`，负整数通过 `i += self.n` 归一化，最后不满足 `0 <= i < self.n` 的一律 `raise IndexError`。在 `n = 5` 上实测：`list(ms)` 得到平方序列 `[0, 1, 4, 9, 16]`，负下标 `ms[-1]` 是 16，切片 `ms[1:4]` 得到列表 `[1, 4, 9]`（切片分支用列表推导所以类型也是 `list`），`reversed` 得到 `[16, 9, 4, 1, 0]`，`count(4)` 为 1、`index(16)` 为 4、`99 in ms` 为 `False`，而下标 5 和下标 -6 都精确抛 `IndexError`——两个 `in` 找不到值、`count` 全量扫描和迭代终止全部正常，没有一处死循环。这正说明「越界必抛 `IndexError`」这一条契约一旦遵守，基类所有遍历型混入方法就会严丝合缝地协同工作。

最后 3 行 `identity_or_eq_shortcut_on_nan_element=true`、`getitem_slice_type_must_be_handled=true` 和 `islice_step_and_exact_abc_mro=true` 把细节打磨到位。`__contains__`、`index`、`count` 三个方法源码中的元素匹配条件都写成 `v is value or v == value`——先比身份再比值。用 IEEE 754 的 NaN 做这个实验最干净：`nan == nan` 自身比较都是 `False`，但因为底层列表里存的是同一个 `nan` 对象引用，`v is value` 提前为真，所以同一个 `nan` 在 `sn` 里 `in` 为 `True`、`index(nan)` 返回下标 0、`count(nan)` 为 1；而换成两个分别构造的不同 `float('nan')` 对象去 `index`，身份不等且值也不等，直接抛 `ValueError`。第 9 行的 `MulSeq` 偷懒写 `__getitem__` 只做 `return i * 10`：整数下标 `m[1]` 正常得 10，`islice(m, 3)` 因只传整数索引也得 `[0, 10, 20]`，但切片 `m[1:3]` 传入 `slice` 对象参与乘法立即抛 `TypeError`。最后 `NeverStopSeq` 的步长 `islice` 取到 `[0, 20, 40, 60]`，`MySeq` 的方法解析顺序类名列表精确为 `MySeq` 开头，依次经过 `Sequence`、`Reversible`、`Collection`、`Sized`、`Iterable`、`Container`，最后落在 `object`——完整解释了五个混入方法和迭代/容器协议分别从哪一层继承而来。

## 注意事项与适用边界

- 未确认会抛 `IndexError` 的自定义 `Sequence` 绝不直接跑 `list()` 或 `in`；排查未知实现只用固定停止上界的 `itertools.islice` 截前几项。
- 测试内容相等时默认写 `list(seq) == expected`；若自定义 `__eq__`，需留意 `isinstance(other, Sequence)` 会同时匹配内置 `list` 和 `tuple` 等虚拟子类。
- 定义了 `__eq__` 就会默认失去可哈希性，若实例还要放入 `set` 或作为 `dict` 键，必须显式配套实现与相等语义一致的 `__hash__`，否则哈希查找会不一致。
- 委托内置 `list` 实现 `__getitem__` 时切片返回 `list` 而非子类实例；自定义包装切片返回子类时，构造器必须能接收元素可迭代对象作为参数。

