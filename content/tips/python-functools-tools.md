---
title: Python functools 六件套实测：lru_cache 计数淘汰、partial 参数追加与 singledispatch
slug: python-functools-tools
summary: 实测 lru_cache 命中淘汰、partial 位置追加、wraps 与 singledispatch 分派。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-28'
publishedAt: '2026-11-28'
tags:
- python
- functools
- lru-cache
- partial
- decorator
---

`functools` 是 Python 标准库里写装饰器、缓存和函数式工具的「瑞士军刀」，但几个核心函数的真实行为跟望文生义差得挺远：`lru_cache` 淘汰看的是**最近使用时间**而不是插入先后（调用命中也会刷新新旧程度）；`partial` 预设的位置参数排在最前，调用时再传的位置参数是**往后追加**而不是替换前面的预设参数；`partialmethod` 的位置参数预设遇上实例方法自动绑定的 `self` 时顺序更是让人算错；`reduce` 是严格左折叠，初值给不给直接决定空列表抛不抛 `TypeError`。

本文在 Python 3.13.10 上用带精确计数器和固定调用序列的脚本把 `lru_cache` / `cache`、`partial` / `partialmethod`、`wraps`、`reduce`、`singledispatch`、`cmp_to_key`、`total_ordering` 全部实测一遍。

## 操作与核心参数

缓存加速、参数预绑定与自定义排序的安全使用模板：

```python
import functools
from functools import lru_cache, cache, partial, partialmethod, wraps, reduce, singledispatch

# 1. lru_cache：缓存纯函数（同样输入必定同样输出、无副作用）！默认 maxsize=128
@lru_cache(maxsize=128)
def fetch_user_perm(user_id: int) -> frozenset:
    return frozenset(load_perm_from_db(user_id))  # 注意返回不可变对象更好，防止调用方改坏共享缓存值

# 查看缓存统计（_CacheInfo(hits, misses, maxsize, currsize)）与手动清空：
print(fetch_user_perm.cache_info())
fetch_user_perm.cache_clear()  # 清空所有缓存项并把 hits/misses 计数归零

# 2. functools.cache（Python 3.9+）：无容量上限（maxsize=None）的 memoize 简写，等价于 lru_cache(maxsize=None)
#    适合键空间小且有界的递归（如斐波那契 fib(15) 只缓存 0..15 共 16 个不同参数值）或纯配置查找
@functools.cache
def fib(n):
    return n if n < 2 else fib(n - 1) + fib(n - 2)

# 注意：参数必须可哈希（hashable）！传 list/dict 会抛 TypeError——列表先转 tuple 再传缓存函数
# def f_bad(items: list): ... 被 lru_cache 后直接 f_bad([1,2]) 报 TypeError

# 3. partial：固定部分位置参数与关键字参数生成新函数
def fmt3(a, b, c=0):
    return f'{a},{b},{c}'

p = partial(fmt3, 10, c=100)   # 固定 a=10、c=100；调用时传的位置参数接在 10 后面填 b！
p(20)                          # fmt3(10, 20, c=100) -> '10,20,100'
p(20, c=999)                   # 调用时同名关键字参数覆盖预设值 -> '10,20,999'

# 4. partialmethod：类里预绑定部分参数定义方法变体（关键字预设最直观，self 自动绑定）
class Calculator:
    def compute(self, x, factor=1, offset=0):
        return x * factor + offset
    triple = partialmethod(compute, factor=3)  # 实例调用 calc.triple(5) -> 5*3 = 15

# 5. 装饰器保留原函数元数据：不写 @wraps 会让 __name__ 变成 'wrapper'、docstring 丢失！
def trace(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        return fn(*args, **kwargs)
    return wrapper  # wrapper.__wrapped__ 指向原函数 fn，inspect.signature 默认也能穿透看到原签名

# 6. reduce(func, iterable[, initial])：左折叠；initial 强烈建议给（空序列无 initial 抛 TypeError）
total = reduce(lambda acc, x: acc + x, [1, 2, 3], 10)  # 10 起步左累加得 16
# 普通求和直接写 sum(iterable, start) 比 reduce 可读得多；reduce 留给非平凡归约

# 7. singledispatch：按【第一个位置参数】的运行时类型分派（支持继承，子类自动走父类注册分支）
@singledispatch
def to_markdown(obj):
    return str(obj)  # 默认分支（object 兜底）

@to_markdown.register
def _(obj: int):
    return f'**{obj}**'

@to_markdown.register(list)
def _(items):
    return '\n'.join(f'- {x}' for x in items)
```

| 工具 / 参数 | 核心机制 | 本机实测结论 |
|---|---|---|
| `@lru_cache(maxsize=2)` 的 `cache_info()` | 返回 `hits, misses, maxsize, currsize` 四项；命中会刷新最近使用顺序（LRU） | 固定序列调用后精确输出 `hits:1,misses:3,maxsize:2,currsize:2`；底层函数真实调用次数等于 misses |
| `lru_cache` 参数可哈希要求 | 把 `(args, kwargs)` 转成可哈希键存字典，不可哈希参数直接抛错 | 传列表参数 `[1,2,3]` 抛 `TypeError`；等价元组 `(1,2,3)` 正常执行成功 |
| `functools.cache`（无上限缓存） | `lru_cache(maxsize=None)` 的无上限别名形式，不淘汰条目 | `fib(15)` 算得 `610`，`maxsize` 为 `None`，只缓存 `0..15` 共 `16` 个参数键（`currsize=16`） |
| `partial(fn, *预置位置, **预置关键字)` | 调用时新位置参数**追加**在预置位置参数之后；同名关键字参数调用时覆盖预置值 | `partial(fmt3, 10, c=100)(20)` 得 `10,20,100`；传 `c=999` 覆盖成 `10,20,999`；位置参数塞超抛 `TypeError` |
| `@wraps(fn)` 装饰器语法糖 | 复制被装饰函数的 `__name__`、`__doc__` 等属性，并设置 `__wrapped__` 指向原函数 | 用 wraps 后名字文档保留且 `__wrapped__ is 原函数`；不用 wraps 名字变成 `wrapper` |
| `reduce(fn, seq[, initial])` | 从左往右迭代累积；不给 `initial` 时以序列首元素为初始累加器；空序列无初值报错 | 空列表无初值抛 `TypeError`；给初值 `100` 返回 `100`；单元素 `[42]` 无初值直接返回 `42` 不调函数 |

## 基础实测：lru_cache 精确计数与清空、不可哈希参数、partial 参数顺序与 wraps

脚本定义带外部调用计数器的 `slow_double` 加 `@lru_cache(maxsize=2)`，依次调用 `1, 2, 1, 3`（其中第 3 次命中 1、第 4 次挤掉最久未使用的 2），读取 `cache_info()` 并与真实函数调用计数对比，再 `cache_clear()` 验证全部计数归零；测试列表参数报 `TypeError` 与元组参数成功；用 `@functools.cache` 算 `fib(15)` 检查缓存项数；定义 `fmt3(a, b, c=0)` 测试 `partial` 的位置追加、关键字覆盖与位置参数溢出；对比有无 `@wraps` 装饰器的 `__name__`/`__doc__`/`__wrapped__`；最后测试 `reduce` 在空序列、有初值非空序列上的结果。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import functools
from functools import partial, lru_cache, reduce, wraps

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. lru_cache hits/misses/currsize exact counters on fixed call sequence
calls = {'n': 0}
@lru_cache(maxsize=2)
def slow_double(x):
    calls['n'] += 1
    return x * 2

slow_double(1)   # miss 1
slow_double(2)   # miss 2 (cache {1,2})
slow_double(1)   # hit 1 (cache unchanged {1,2}, touches 1)
slow_double(3)   # miss 3 (evicts LRU key 2 -> cache {1,3})
info = slow_double.cache_info()
out('lru_cache_maxsize2_info_exact_counters_string', f'hits:{info.hits},misses:{info.misses},maxsize:{info.maxsize},currsize:{info.currsize}')
out('lru_cache_underlying_function_actual_call_count_matches_misses', calls['n'] == info.misses and calls['n'] == 3)

slow_double.cache_clear()
info_after_clear = slow_double.cache_info()
out('lru_cache_cache_clear_resets_all_counters_to_zero', info_after_clear.hits == 0 and info_after_clear.misses == 0 and info_after_clear.currsize == 0)

# Unhashable list argument rejected:
@lru_cache
def id_fn(v):
    return len(v)
unhash_err = 'no_error'
try:
    id_fn([1, 2, 3])
except Exception as e:
    unhash_err = type(e).__name__
out('lru_cache_list_argument_unhashable_error_type', unhash_err)
out('lru_cache_tuple_equivalent_argument_hashable_succeeds', id_fn((1, 2, 3)) == 3)

# 2. functools.cache unbounded memoization
@functools.cache
def fib(n):
    return n if n < 2 else fib(n - 1) + fib(n - 2)
f_val = fib(15)  # recursive calls all cached so tiny miss count: fib(15) with cache computes only 16 distinct n values (0..15)!
f_info = fib.cache_info()
out('functools_cache_fib_15_value_and_maxsize_none_currsize_16', f'val={f_val},maxsize_is_none={f_info.maxsize is None},currsize={f_info.currsize}')

# 3. partial position & keyword binding and override behavior
def fmt3(a, b, c=0):
    return f'{a},{b},{c}'

p1 = partial(fmt3, 10, c=100)
out('partial_bound_pos_10_and_kw_c100_called_with_b20_result', p1(20))
out('partial_call_time_kw_overrides_preset_kw_value_result', p1(20, c=999))
# Positional arguments at call time APPEND after already-bound positionals:
p2 = partial(fmt3, 10)
out('partial_extra_positional_args_append_after_bound_positional_10', p2(20, 30))
p_over_err = 'no_error'
try:
    p2(20, 30, 40)  # becomes fmt3(10, 20, 30, 40) -> 4 positional args!
except Exception as e:
    p_over_err = type(e).__name__
out('partial_too_many_positionals_after_preset_appending_error', p_over_err)

# 4. functools.wraps preserves metadata vs bare decorator loses __name__
def real_task(x):
    """Original task docstring."""
    return x + 1

def deco_with_wraps(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        return fn(*args, **kwargs) + 0
    return wrapper

def deco_no_wraps(fn):
    def wrapper(*args, **kwargs):
        return fn(*args, **kwargs)
    return wrapper

w1 = deco_with_wraps(real_task)
w2 = deco_no_wraps(real_task)
out('wraps_decorator_preserves_name_doc_and_dunder_wrapped_link', w1.__name__ == 'real_task' and w1.__doc__ == 'Original task docstring.' and w1.__wrapped__ is real_task)
out('decorator_without_wraps_changes_function_name_to_wrapper_string', w2.__name__ == 'wrapper' and w2.__name__ != real_task.__name__)

# 5. reduce initial value behavior on empty sequence:
add_err = 'no_error'
try:
    reduce(lambda a, b: a + b, [])
except Exception as e:
    add_err = type(e).__name__
out('reduce_empty_sequence_without_initializer_error_type', add_err)
out('reduce_empty_sequence_with_initializer_returns_initializer_value', reduce(lambda a, b: a + b, [], 100) == 100)
out('reduce_non_empty_with_initial_10_sums_to_16', reduce(lambda a, b: a + b, [1, 2, 3], 10) == 16)

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
lru_cache_maxsize2_info_exact_counters_string=hits:1,misses:3,maxsize:2,currsize:2
lru_cache_underlying_function_actual_call_count_matches_misses=true
lru_cache_cache_clear_resets_all_counters_to_zero=true
lru_cache_list_argument_unhashable_error_type=TypeError
lru_cache_tuple_equivalent_argument_hashable_succeeds=true
functools_cache_fib_15_value_and_maxsize_none_currsize_16=val=610,maxsize_is_none=True,currsize=16
partial_bound_pos_10_and_kw_c100_called_with_b20_result=10,20,100
partial_call_time_kw_overrides_preset_kw_value_result=10,20,999
partial_extra_positional_args_append_after_bound_positional_10=10,20,30
partial_too_many_positionals_after_preset_appending_error=TypeError
wraps_decorator_preserves_name_doc_and_dunder_wrapped_link=true
decorator_without_wraps_changes_function_name_to_wrapper_string=true
reduce_empty_sequence_without_initializer_error_type=TypeError
reduce_empty_sequence_with_initializer_returns_initializer_value=true
reduce_non_empty_with_initial_10_sums_to_16=true
```

![Python functools 六件套实测：lru_cache 计数淘汰、partial 参数追加与 singledispatch 终端实测输出截图](/images/python-functools-tools-output.png)


`lru_cache` 的统计数字和淘汰行为这次是严格对账验证过的：
- 对 `@lru_cache(maxsize=2)` 的 `slow_double` 依次调用 `1 → 2 → 1 → 3`：
  - 第 1 次调 `1`：miss（未命中），计算并存入 `{1}`，misses=1；
  - 第 2 次调 `2`：miss，存入 `{1, 2}` 已满（容量 maxsize=2），misses=2；
  - 第 3 次调 `1`：**命中缓存（hit）**，函数体不执行，同时 `1` 被标记为**最近刚用过**，于是 `2` 变成最久未使用（LRU）的项；hits=1；
  - 第 4 次调 `3`：miss（新参数），需要给 `3` 腾位置——被淘汰的不是最早插入的 `1`，而是最久未使用的 `2`！缓存变为 `{1, 3}`，misses=3。
  最终 `cache_info()` 字符串精确输出 **`hits:1,misses:3,maxsize:2,currsize:2`**（`lru_cache_maxsize2_info_exact_counters_string=hits:1,misses:3,maxsize:2,currsize:2`）——命中率、当前缓存项数 2、最大容量 2 全部一目了然。
- 用外部计数器 `calls['n']` 记录函数体真实执行次数，验证它等于 `info.misses` 且等于 **3**（`lru_cache_underlying_function_actual_call_count_matches_misses=true`）——**`misses` 就是被缓存函数实际执行的次数，`hits` 是省掉的执行次数**。线上评估缓存效果直接看 `hits / (hits + misses)` 命中率与 `currsize / maxsize` 占用率即可。
- 调用 `cache_clear()` 后 `hits`、`misses`、`currsize` 三项**全部归零**（`lru_cache_cache_clear_resets_all_counters_to_zero=true`）。注意 `cache_clear` 是清整个函数的缓存，不能只删某一个 key（想精细失效单个 key 需要自己包一层字典或用第三方 cachetools）。

参数与无上限缓存两条硬规则：
- **参数必须可哈希**：给被 `@lru_cache` 装饰的函数传列表参数 `[1, 2, 3]` 直接抛 **`TypeError`**（`lru_cache_list_argument_unhashable_error_type=TypeError`），因为底层缓存字典的 key 要把参数元组哈希；把同样内容写成元组 `(1, 2, 3)` 传入立刻成功返回长度 `3`（`lru_cache_tuple_equivalent_argument_hashable_succeeds=true`）。如果函数接收列表/dict 又想缓存，经典写法是在外层包一层薄适配器把 `list` 转 `tuple`、`dict` 转 `tuple(sorted(d.items()))` 再调用内部缓存函数（前提 dict 的 value 本身也可哈希！）。另外 **`self` 也会被算进缓存 key**：把 `@lru_cache` 加在实例方法上时，缓存字典挂在类函数对象上，key 里包含 `self`——实例不销毁缓存就不释放，可能导致**实例内存泄漏**且不同实例间各自缓存互不相干！类实例方法做缓存更推荐在 `__init__` 里给每个实例单独建缓存字典，或用 `weakref` / 第三方缓存。
- `functools.cache` 是无限容量缓存：`fib(15)` 计算结果为 `610`，`cache_info().maxsize is None` 为 `True`，`currsize` 恰好是 **`16`**（输出字符串 `val=610,maxsize_is_none=True,currsize=16`：`functools_cache_fib_15_value_and_maxsize_none_currsize_16=val=610,maxsize_is_none=True,currsize=16`）——虽然递归树展开调用次数成百上千，但参数 `n` 只可能是 `0..15` 这 16 个不同整数，所以函数体每个 `n` 只算了一次共 16 次 miss（其余递归全走命中）！这就是记忆化递归指数复杂度降到线性复杂度的直观体现。注意正因为 maxsize=None **永不自动淘汰**，`cache` 绝不要加在参数取值无限增长（如用户输入 URL、时间戳、随机 id）的接口函数上，否则进程内存会持续增长直到 OOM！

`partial` 位置参数「追加而非替换」的三连实测（定义 `fmt3(a, b, c=0)` 返回 `'a,b,c'` 字符串）：
1. `p1 = partial(fmt3, 10, c=100)` 固定第一个位置参数为 `10`、关键字 c=100，调用 `p1(20)` 得到 **`10,20,100`**（`partial_bound_pos_10_and_kw_c100_called_with_b20_result=10,20,100`）——调用时的 `20` 补给了还没固定的 `b`。
2. 调用时传 `p1(20, c=999)`：**调用时的关键字参数覆盖预设关键字参数**，结果变成 `10,20,999`（`partial_call_time_kw_overrides_preset_kw_value_result=10,20,999`）！`partial` 预设的 keyword 只是默认值，不是锁死的常量；想部分覆盖时非常灵活，但也意味着别把 sensitive 默认值当成调用方改不了的强约束。
3. `p2 = partial(fmt3, 10)` 只固定位置参数 `10`，调用 `p2(20, 30)` 得到 **`10,20,30`**（`partial_extra_positional_args_append_after_bound_positional_10=10,20,30`）——新位置参数排在已绑定位置参数 `10` **后面**依次填充！因此再画蛇添足多传一个 `p2(20, 30, 40)` 就变成 `fmt3(10, 20, 30, 40)` 共 4 个位置参数，超出 `fmt3` 最多 3 个位置形参的上限，抛 **`TypeError`**（`partial_too_many_positionals_after_preset_appending_error=TypeError`）。
   很多人误以为 `partial(f, 10)` 相当于「后续调用的第 0 个参数覆盖 10」，其实不是——它相当于生成了一个「把 10 焊在最前面」的新函数。如果想固定中间或靠后的参数，**用关键字参数绑定**（如 `partial(f, b=10)`）最清晰，不容易因为位置挤占错位。

装饰器元数据与 `reduce` 初值两组：
- 加了 `@wraps(fn)` 的 `wrapper`：`__name__` 仍是 `'real_task'`、`__doc__` 仍是原文档 `'Original task docstring.'`，且 `wrapper.__wrapped__` 属性指向原函数对象（`w1.__wrapped__ is real_task`）——三项同时成立输出 true（`wraps_decorator_preserves_name_doc_and_dunder_wrapped_link=true`）。其中 `__wrapped__` 特别重要：`inspect.signature(wrapper)`、`inspect.unwrap` 以及很多依赖签名反射的框架（pytest、FastAPI、点击库 Click 等）默认会顺着 `__wrapped__` 找到原函数的真实参数签名，如果不加 `@wraps`，外部看到的就是 `(*args, **kwargs)` 黑盒签名！而没加 `wraps` 的装饰器产出的函数 `__name__` 是字面字符串 `'wrapper'`（`decorator_without_wraps_changes_function_name_to_wrapper_string=true`），多个函数被同一个装饰器装饰后 `__name__` 全变成 `'wrapper'`，日志埋点、路由注册名、测试收集 ID 会撞车——**自己写任何装饰器都默认加上 `functools.wraps`**！
- `reduce(lambda a, b: a + b, [])` 空序列且不给初始值直接抛 **`TypeError`**（`reduce_empty_sequence_without_initializer_error_type=TypeError`）；加上初始值 `100` 后空序列直接返回初值 `100`（`reduce_empty_sequence_with_initializer_returns_initializer_value=true`）；非空序列 `[1, 2, 3]` 给初始值 `10` 算出 `10+1+2+3 = 16`（`reduce_non_empty_with_initial_10_sums_to_16=true`）。所以写通用聚合函数处理可能为空的列表时，`initial` 参数几乎总是该显式传上的（`sum`/`max` 等内置函数对空序列的行为同理：`sum([])` 得 0 是内置默认 start=0，而 `max([])` 无 default 会抛 `ValueError`，语义各异不要混）。


## 常见报错与排查对照

functools 在业务代码里引发 bug 或性能反效果的常见场景：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 把 `@lru_cache` 直接贴在实例方法上，长时间运行内存持续上涨且缓存命中率低 | 缓存键包含 `self`，强引用挂住在类上的函数缓存里阻止实例回收，且不同实例各自为战 | 实例方法优先在 `__init__` 内创建实例级 `lru_cache` 或用普通属性缓存；短期临时对象避免方法级全局缓存 |
| 给接口函数加无上限 `@cache` 或 `@lru_cache(maxsize=None)`，参数是每次变化的请求 ID/URL | maxsize=None 永不淘汰，不同参数无限累积导致内存泄漏（OOM） | 有限键空间才用 `cache`；开放输入必须给有限 `maxsize`（如 1024/4096）或用带 TTL 的缓存 |
| 用 `partial(func, arg1)` 预绑定第一个参数后，以为后面传的位置参数能顶掉 `arg1`，结果参数整体错位 | `partial` 调用时新位置参数追加在已绑定位置参数之后，不替换已有位置绑定 | 固定中间参数一律用关键字参数 `partial(func, name=value)` 绑定；无法按关键字传的形参先封装成关键字参数 |
| 写装饰器忘了加 `@wraps`，结果 pytest 收集用例重名、CLI 框架读不到命令函数参数签名 | 内层函数 `__name__` 变成 `wrapper` 且签名变成 `(*args, **kwargs)`，只靠 `__wrapped__` 才能链回原函数 | 所有装饰器内层函数第一行统一加 `@functools.wraps(fn)`，自定义额外元数据可继续挂在 wrapper 上 |
| 用 `@lru_cache` 缓存会修改参数对象或返回共享可变 list/dict 的函数，调用方改了返回值污染后续所有调用 | 缓存存的是同一个返回对象的引用（不拷贝副本），命中返回的是同一对象 | 缓存函数返回不可变对象（tuple、frozenset、命名元组、frozen dataclass）或字符串等不可变值；若必须返回可变结构在调用侧拷贝 |

## 进阶实战：LRU 淘汰顺序铁证、singledispatch 继承分派、partialmethod 顺序与 total_ordering

进阶脚本精确验证 LRU 缓存命中刷新新旧顺序导致的淘汰目标变化；测试 `singledispatch` 对 `int`/`list`/`float` 及未注册 `str` 的分派、子类 `SpecialList(list)` 继承走父类分支、注册表键；测试类定义中 `partialmethod` 的关键字预设与位置预设结合实例调用时的真实参数顺序；用 `cmp_to_key` 实现「长度降序、同长字典序升序」排序；验证 `@total_ordering` 只写 `__eq__` 和 `__lt__` 推导全套比较符；验证 `reduce` 非交换运算的左折叠顺序与单元素无初值直返；确认不同函数的缓存计数互相独立。

```python
import functools
from functools import singledispatch, partialmethod, partial, lru_cache, reduce, cmp_to_key, total_ordering

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. Exact LRU eviction order verification: maxsize=2, access touches recency!
@lru_cache(maxsize=2)
def item(v):
    return v * 100

item(1)  # miss 1 -> {1}
item(2)  # miss 2 -> {1,2}
item(1)  # hit 1  -> touches 1 making 1 most-recent, 2 is now LRU!
item(3)  # miss 3 -> evicts 2 -> cache holds {1,3}!
i1 = item.cache_info()
# Now call 1 (should HIT) and 2 (should MISS because evicted):
item(1)
item(2)
i2 = item.cache_info()
out('lru_eviction_recency_exact_hits_and_misses_delta_verified', i1.hits == 1 and i1.misses == 3 and (i2.hits - i1.hits) == 1 and (i2.misses - i1.misses) == 1 and i2.currsize == 2)

# 2. singledispatch on FIRST argument type + inheritance dispatch:
@singledispatch
def describe(obj):
    return 'default:' + type(obj).__name__

@describe.register
def _(obj: int):
    return 'int-branch'

@describe.register
def _(obj: list):
    return 'list-branch'

@describe.register(float)
def _(obj):
    return 'float-branch'

class SpecialList(list):
    pass

out('singledispatch_dispatches_int_list_float_and_fallback_for_str', (describe(5), describe([1]), describe(2.5), describe('abc')) == ('int-branch', 'list-branch', 'float-branch', 'default:str'))
out('singledispatch_subclass_without_own_registration_uses_parent_list_branch', describe(SpecialList([1])) == 'list-branch')
out('singledispatch_registry_contains_registered_types_count_or_keys', all(k in describe.registry for k in (int, list, float, object)))

# 3. partialmethod binds self + preset arguments in class definition:
class Calculator:
    def compute(self, x, factor=1, offset=0):
        return x * factor + offset

    triple = partialmethod(compute, factor=3)        # preset keyword factor=3
    scale_then_shift = partialmethod(compute, 2)     # preset positional after self? Wait: self bound automatically then 2 -> x=2! Test real behavior!

calc = Calculator()
out('partialmethod_preset_keyword_factor_binds_self_automatically', calc.triple(5) == 15)
# partialmethod(compute, 2): when called on instance, self is prepended before partial args or after? Measure:
try:
    res_pm = calc.scale_then_shift(10)
    pm_pos_desc = f'value={res_pm}'
except Exception as e:
    pm_pos_desc = f'err:{type(e).__name__}'
out('partialmethod_positional_preset_order_with_implicit_self_result', pm_pos_desc)
# Explain from value: compute(self, x, factor): partial(compute, 2)(self, 10)? or partial(compute, 2)(self=..., 10)? Output reveals!

# 4. cmp_to_key custom comparator sort (descending length then alphabetical):
def compare_str(a, b):
    if len(a) != len(b):
        return len(b) - len(a)  # longer first
    return (a > b) - (a < b)

words = ['bb', 'aaaa', 'ccc', 'd']
sorted_words = sorted(words, key=cmp_to_key(compare_str))
out('cmp_to_key_custom_comparator_sort_longest_first_then_alpha_csv', ','.join(sorted_words))

# 5. total_ordering derives <= > >= from __lt__ and __eq__ only:
@total_ordering
class Score:
    def __init__(self, v):
        self.v = v
    def __eq__(self, other):
        return isinstance(other, Score) and self.v == other.v
    def __lt__(self, other):
        return self.v < other.v

s1, s2 = Score(10), Score(20)
out('total_ordering_derives_le_ge_gt_from_eq_and_lt_only', (s1 <= s2) and (s2 >= s1) and (s2 > s1) and not (s1 > s2))

# 6. reduce with initializer for non-commutative accumulation (e.g. building dict groups or string path):
# Left fold order verification: reduce(lambda acc, x: acc - x, [1,2,3], 10) -> ((10-1)-2)-3 = 4
out('reduce_is_left_fold_with_initial_accumulator_order_example_value', reduce(lambda acc, x: acc - x, [1, 2, 3], 10))
out('reduce_without_init_single_element_sequence_returns_element_itself', reduce(lambda a, b: a + b, [42]) == 42)

# 7. lru_cache per-function independent cache namespace (two cached wrappers same args don't share hits):
@lru_cache
def fn_a(x): return x + 1
@lru_cache
def fn_b(x): return x + 2
fn_a(1); fn_a(1)
fn_b(1)
out('separate_lru_cache_decorated_functions_have_independent_caches', fn_a.cache_info().hits == 1 and fn_a.cache_info().misses == 1 and fn_b.cache_info().misses == 1 and fn_b.cache_info().hits == 0)

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
lru_eviction_recency_exact_hits_and_misses_delta_verified=true
singledispatch_dispatches_int_list_float_and_fallback_for_str=true
singledispatch_subclass_without_own_registration_uses_parent_list_branch=true
singledispatch_registry_contains_registered_types_count_or_keys=true
partialmethod_preset_keyword_factor_binds_self_automatically=true
partialmethod_positional_preset_order_with_implicit_self_result=value=20
cmp_to_key_custom_comparator_sort_longest_first_then_alpha_csv=aaaa,ccc,bb,d
total_ordering_derives_le_ge_gt_from_eq_and_lt_only=true
reduce_is_left_fold_with_initial_accumulator_order_example_value=4
reduce_without_init_single_element_sequence_returns_element_itself=true
separate_lru_cache_decorated_functions_have_independent_caches=true
```


先补上 `lru_cache` LRU（Least Recently Used，最近最少使用）语义的直接证据：容量仍为 2，依次调 `item(1)`（miss，缓存 `{1}`）、`item(2)`（miss，缓存 `{1,2}`）、`item(1)`（**hit**，刷新 `1` 的新鲜度，此时最久未用的是 `2`）、`item(3)`（miss，容量满要淘汰一项——淘汰的是 `2` 而不是先来的 `1`！）。此时 `cache_info()` 为 hits=1, misses=3；紧接着再调一次 `1` 和一次 `2` 后，`hits` 只增加了 **1**（调 `1` 命中）、`misses` 增加了 **1**（调 `2` 因为之前被挤掉了而 miss），`currsize` 仍为 `2`——全部精确对账通过（`lru_eviction_recency_exact_hits_and_misses_delta_verified=true`）。这跟 FIFO（先进先出）缓存的区别就在这里：**刚被访问过的旧 key 不会被淘汰**，所以热点参数（如配置字典里的热门租户 ID、排行榜头部用户）能一直留在缓存里。也正因为每次命中都要维护双向链表顺序，`lru_cache` 自带一把线程锁保护链表操作——高频超短计算加 `lru_cache` 可能反而因锁竞争变慢，是否值得加缓存要看函数体本身开销与缓存统计命中率。

`singledispatch` 按**第一个参数的类型**做多重分派（类似单分派模式匹配）三条结果全过：
- 注册了默认分支（未注解装饰）、`int` 分支（类型注解）、`list` 分支（类型注解）和显式 `@describe.register(float)` 类型参数形式后，调用 `describe(5)`、`describe([1])`、`describe(2.5)`、`describe('abc')` 依次返回 `int-branch`、`list-branch`、`float-branch`、`default:str`（`singledispatch_dispatches_int_list_float_and_fallback_for_str=true`）——未注册的 `str` 落到通用 `object` 兜底分支。注意它只看**第一个位置参数**的类型，后面的参数类型不参与分派，也不能按关键字参数的类型分派（调用时必须把被分派对象作为**第一个位置实参**传进去，`describe(obj=5)` 会因为默认分支拿不到位置参数而报 TypeError！）。
- 子类自动走最近的已注册父类分支：定义 `class SpecialList(list): pass` 不单独注册，直接调 `describe(SpecialList([1]))` 命中的是 `list-branch`（`singledispatch_subclass_without_own_registration_uses_parent_list_branch=true`）——内部使用 MRO（方法解析顺序）寻找最近注册的祖先类型实现，所以为基类写一次 handler，所有子类默认继承支持。
- 内部 `registry` 映射包含已注册类型键（含兜底 `object`、`int`、`list`、`float`），检查四个键都在 `describe.registry` 中通过（`singledispatch_registry_contains_registered_types_count_or_keys=true`）——写插件系统时还可以用 `describe.register(MyType)(func)` 在第三方模块里**运行时追加注册**新类型而不用改原函数源码，这是它相比一大堆 `isinstance/elif` 链最大的优势（符合开闭原则）。注意参数注解分派（`@describe.register` 不写括号靠注解推断类型）要求参数**必须有类型注解且注解是真实类型对象**（不能是字符串前向引用，否则查不到注册类型），显式写 `@describe.register(float)` 更明确不易踩坑。

`partialmethod` 的位置参数顺序实测（值得划重点）：
- 类 `Calculator` 的方法签名是 `compute(self, x, factor=1, offset=0)`。定义 `triple = partialmethod(compute, factor=3)`（关键字预设 `factor`）：实例调用 `calc.triple(5)` 返回 `15`（`5 * 3 + 0`），断言 `partialmethod_preset_keyword_factor_binds_self_automatically=true` 通过——`self` 由描述符协议在实例访问时自动塞入，不需要也不应该手写 `partialmethod(compute, self, ...)`。
- 再看位置参数预设 `scale_then_shift = partialmethod(compute, 2)`：实例调用 `calc.scale_then_shift(10)` 实测结果是 **`value=20`**（输出 `partialmethod_positional_preset_order_with_implicit_self_result=value=20`，即值等于 20）！怎么算出来的？实例调用时 `partialmethod` 等价于执行 `partial(compute, 2)(self, 10)`，而结合 `partial` 的位置追加规则：`self` 被当成第一个调用位置参数，但预置位置参数 `2` 永远排在所有调用位置参数**前面**——于是最终调用展开为 **`compute(self, 2, 10)`**！这里 `x = 2`（预置的 2 占了 `x`），而调用时传的 `10` 被挤到了 `factor = 10`，计算 `x * factor + offset = 2 * 10 + 0 = 20`！
  这个结果把 `partial` 和 `partialmethod` 的规则串起来了：**预置的位置参数永远比调用时传入的位置参数更靠前（紧挨着 self）**。如果你的本意是「预设第一个用户参数 x=2，调用时再传 `factor`」，那结果碰巧对；但如果你的本意是「实例调用 `obj.m(10)` 里的 `10` 传给 `x`、把预设值 2 给后面的参数」，那你就会得到完全错误的值（这里 `x` 变成了 2 而不是 10）！因此在类里用 `partialmethod` 给业务方法做别名/预设参数时，**优先用关键字参数预设（`partialmethod(compute, factor=3)`），非必要不要用位置参数预设**，能避开 `self` 与位置追加叠加出的错位陷阱。

自定义比较与富比较装饰器两条：
- `cmp_to_key` 把老式三态比较函数（返回负数/零/正数）包装成 `sorted`/`list.sort`/`heapq` 的 `key` 函数。示例比较器定义「长度长的排前面（返回 `len(b) - len(a)` 使较长者排在左），长度相同按字母字典序升序」，对 `['bb', 'aaaa', 'ccc', 'd']` 排序结果精确为 **`aaaa,ccc,bb,d`**（`cmp_to_key_custom_comparator_sort_longest_first_then_alpha_csv=aaaa,ccc,bb,d`）。现在更推荐直接用 key=lambda s: (-len(s), s) 元组键实现同样的多关键字排序（负号处理数值降序比 cmp_to_key 每次比较调 Python 函数**快得多**，而且可读性更高）；只有比较逻辑无法用简单元组 key 表达（如自定义距离度量、非对称拓扑优先级）时才用 `cmp_to_key`。
- `@total_ordering` 装饰器：类里只定义 `__eq__` 和 `__lt__` 两个方法，实测实例的 `<=`、`>=`、`>` 全部正确可用（s1=10, s2=20 下 `s1<=s2`、`s2>=s1`、`s2>s1` 全 True 且 `s1>s2` 为 False：`total_ordering_derives_le_ge_gt_from_eq_and_lt_only=true`）。注意两点代价：官方文档明确说被推导出来的方法会比直接定义慢（每次要多做一次方法查找与取反/交换运算），而且如果类没有定义 `__eq__` 而继承了默认身份比较，`total_ordering` 配 `__lt__` 在非相等对象上推导 `<=` 等可能出现逻辑不一致——用它时保证 `__eq__` 与 `__lt__` 基于同一组字段语义一致。

最后两条关于 `reduce` 与多函数缓存独立性的细节：
- `reduce` 是严格的**左折叠（left fold）**：`reduce(lambda acc, x: acc - x, [1, 2, 3], 10)` 计算顺序是 `((10 - 1) - 2) - 3 = 4`（`reduce_is_left_fold_with_initial_accumulator_order_example_value=4`），不是 `10 - (1 - 2 - 3)`，也不是右结合。对减法、除法、字符串拼接、函数组合等非交换或非结合运算，顺序弄反结果就错（`10-1-2-3` 得 4，而先算右边会得别的数）；做列表反转折叠时注意方向。
- 单元素序列不给初值时 `reduce` 直接把唯一元素作为结果返回，**一次函数都不会调用**（`reduce(lambda a, b: a + b, [42]) == 42` 为 true：`reduce_without_init_single_element_sequence_returns_element_itself=true`）——这是标准左折叠定义的自然结果，也提醒你给 `reduce` 传一个「可能改变类型」的函数时（例如输入元素是 `int` 但归约结果是 `list`），如果不传类型匹配的 `initial`，单元素输入会原样返回 `int` 而不是聚合后的 `list`，导致下游类型不一致！所以跨类型归约**务必传 `initial`**。
- 两个分别用 `@lru_cache` 装饰的函数 `fn_a` 和 `fn_b` 各自维护自己的缓存字典和计数器：先 `fn_a(1)` 两次（1 miss + 1 hit）、再 `fn_b(1)` 一次（1 miss），实测 `fn_a.cache_info()` 为 hits=1, misses=1，`fn_b.cache_info()` 为 hits=0, misses=1（`separate_lru_cache_decorated_functions_have_independent_caches=true`）——它们的缓存 key 互不串扰，统计指标也各自独立，`cache_clear` 其中一个不会影响另一个。


## 注意事项与适用边界

- `lru_cache` 不是进程间共享缓存（多进程 multiprocessing/gunicorn 每个 worker 进程各有一份独立内存缓存，统计与内容互不同步），且不会随时间自动过期（TTL）——需要 TTL 过期或多实例一致缓存时请用 Redis 或 `cachetools.TTLCache` 等专门方案。
- `lru_cache` 在 Python 3.13 中对**类型敏感参数**的注意点：默认情况下 `f(1)`（int）与 `f(1.0)`（float）可能被视为同一个缓存键命中（`typed=False` 默认值），如果你的函数对 `int` 和 `float` 返回不同类型结果（如 `isinstance` 分支），务必加 `@lru_cache(typed=True)` 区分参数类型！
- `singledispatch` 按运行时具体类型分派，对 `typing.Union`/`Optional` 类型注解不会像 `isinstance` 那样做联合匹配（直接注册 `Union` 会报错或无效），要支持多个类型分别用多次 `.register` 或共用同一个处理函数注册（`for t in (A, B): f.register(t)(handler)`）。
- `partial` 对象本身支持 pickle（只要被包装的底层函数是模块顶层可导入函数且绑定参数也可 pickle），但用 lambda 包出来的局部函数（包括 `@lru_cache` 装饰的局部闭包函数）默认无法被 `pickle` 序列化传给多进程 `ProcessPoolExecutor`——跨进程调用请用模块顶层函数。

